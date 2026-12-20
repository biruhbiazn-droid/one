"use strict";

/* ==========================================================================
   SUPABASE-BACKED STATE, REALTIME ROOM SYNC, REFERRALS & THEME
   ========================================================================== */

const MAX_DRAWS_PER_GAME = 45;
const THEME_STORAGE_KEY = "bingo_arena_theme_rgb_v1";

const THEME_CFG = DEFAULT_THEME;
const GAME_CFG = GAME_CONFIG;
const AUDIO_CFG = AUDIO_CONFIG;

let activeAccount = null;
let gameHistory = [];
let houseBalance = 0;
let settings = { ...DEFAULT_SETTINGS };

let moneyRequests = [];
let appliedRequestIds = new Set();
let myCards = [];
let cardBets = {};
let otherCards = new Set();
let otherPlayerCards = [];
let drawnNumbers = [];
let drawnSet = new Set();
let otherPlayerPickTimers = [];
let deviceBlockedOnStartup = false;

let countdownSeconds = Number(settings.countdown) || GAME_CFG.countdownSeconds;
let countdownInterval = null;
let drawInterval = null;
let nextGameTimeout = null;
let gameRunning = false;
let winnerFound = false;
let activePool = 0;
let activeUserPool = 0;
let activeOtherPool = 0;
let soundEnabled = AUDIO_CFG.soundEnabledDefault;
let moneyRequestType = "deposit";
let previousGame = null;
let currentWinner = null;

let arenaRoomChannel = null;
let arenaRoomSubscribed = false;
let liveRoomState = {
  gameNumber: 1,
  phase: "lobby",
  countdown: GAME_CFG.countdownSeconds,
  drawnNumbers: [],
  winner: null,
  record: null
};
let roomTickInterval = null;
let roomDrawInterval = null;
let roomNextTimeout = null;
let isRoomLeader = false;
const remotePlayerCardsMap = new Map();
const remotePlayerBetsMap = new Map();

var currentTheme = { ...DEFAULT_THEME };

function getGlobalRoundClock(nowMs = Date.now()) {
  const countdownSec = Math.max(1, Number(settings.countdown) || GAME_CFG.countdownSeconds);
  const drawMs = Math.max(500, Number(settings.drawInterval) || GAME_CFG.drawIntervalMs);
  const lobbyMs = countdownSec * 1000;
  const drawPhaseMs = MAX_DRAWS_PER_GAME * drawMs;
  const roundDurationMs = Math.max(Number(GAME_CFG.gameIntervalMs) || 0, lobbyMs + drawPhaseMs);
  const epochMs = Number(GAME_CFG.gameEpochUtc) || Date.UTC(2026, 0, 1, 0, 0, 0);

  const elapsed = Math.max(0, nowMs - epochMs);
  const roundNumber = Math.floor(elapsed / roundDurationMs) + 1;
  const offsetMs = elapsed % roundDurationMs;

  if (offsetMs < lobbyMs) {
    return {
      roundNumber,
      phase: "lobby",
      remainingSeconds: Math.max(0, Math.ceil((lobbyMs - offsetMs) / 1000)),
      expectedDrawCount: 0,
      nextBallInMs: lobbyMs - offsetMs
    };
  }

  const drawElapsedMs = Math.min(drawPhaseMs - 1, offsetMs - lobbyMs);
  return {
    roundNumber,
    phase: "running",
    remainingSeconds: 0,
    expectedDrawCount: Math.min(MAX_DRAWS_PER_GAME, Math.floor(drawElapsedMs / drawMs) + 1),
    nextBallInMs: drawMs - (drawElapsedMs % drawMs)
  };
}

function mulberry32(seed) {
  let a = (Number(seed) >>> 0) || 1;
  return function () {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function getGlobalRandomDrawOrder(roundNum) {
  const rand = mulberry32((Number(roundNum) || 1) * 2654435761);
  const numbers = Array.from({ length: 75 }, (_, i) => i + 1);
  for (let i = numbers.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [numbers[i], numbers[j]] = [numbers[j], numbers[i]];
  }
  return numbers.slice(0, MAX_DRAWS_PER_GAME);
}

function generateOtherPlayerCardsForRound(roundNum = gameNumber) {
  const minCount = 15;
  const maxCount = 30;
  const rand = mulberry32(((Number(roundNum) || 1) * 9187) + 424242);
  const targetCount = Math.min(
    TOTAL_CARDS,
    minCount + Math.floor(rand() * (maxCount - minCount + 1))
  );

  const reserved = new Set(myCards.map(n => Number(n?.number ?? n)));
  for (const cardSet of remotePlayerCardsMap.values()) {
    for (const n of cardSet) reserved.add(Number(n));
  }

  const picked = [];
  const used = new Set();
  let safety = 0;

  while (picked.length < targetCount && safety < TOTAL_CARDS * 5) {
    safety++;
    const candidate = Math.floor(rand() * TOTAL_CARDS) + 1;
    if (!reserved.has(candidate) && !used.has(candidate)) {
      used.add(candidate);
      picked.push(candidate);
    }
  }

  picked.sort((a, b) => a - b);
  return picked;
}

function ensureOtherPlayerCardsForRound(roundNum = gameNumber, forceRegenerate = false) {
  if (forceRegenerate || !Array.isArray(otherPlayerCards) || otherPlayerCards.length === 0) {
    otherPlayerCards = generateOtherPlayerCardsForRound(roundNum);
  }
  rebuildOtherCardsSet();
  return otherPlayerCards;
}

function getTelegramUserData() {
  const tg = window.Telegram && window.Telegram.WebApp;
  if (!tg) return null;

  try {
    if (typeof tg.ready === "function") tg.ready();
    if (typeof tg.expand === "function") tg.expand();
    if (typeof tg.disableVerticalSwipes === "function") tg.disableVerticalSwipes();
  } catch (err) {
    console.warn("Telegram WebApp initialization warning:", err);
  }

  const user = tg.initDataUnsafe && tg.initDataUnsafe.user;
  if (!user || !user.id) return null;

  const telegramId = String(user.id).trim();
  const uniqueId = `TG-${telegramId}`;
  const rawName = String(user.username || user.first_name || `tg_${telegramId}`).trim();
  const sanitized = rawName.replace(/[^a-zA-Z0-9_]/g, "_").slice(0, 20);
  const username = sanitized.length >= 3 ? sanitized : `tg_${telegramId}`;

  return {
    telegramId,
    uniqueId,
    username,
    accountKey: uniqueId.toLowerCase(),
    initData: tg.initData || ""
  };
}

function getCurrentPlayerSyncId() {
  const u = getAccount();
  if (u?.uniqueId) return String(u.uniqueId).trim().toUpperCase();
  const tg = getTelegramUserData();
  if (tg?.uniqueId) return String(tg.uniqueId).trim().toUpperCase();
  return null;
}

function getPresencePlayerCount() {
  if (!arenaRoomChannel || typeof arenaRoomChannel.presenceState !== "function") {
    return 1;
  }
  const state = arenaRoomChannel.presenceState();
  return Math.max(1, Object.keys(state || {}).length);
}

function rebuildOtherCardsSet() {
  const nextSet = new Set();

  for (const n of otherPlayerCards) {
    const num = Number(n);
    if (Number.isInteger(num) && num >= 1 && num <= TOTAL_CARDS) nextSet.add(num);
  }
  for (const cardSet of remotePlayerCardsMap.values()) {
    for (const n of cardSet) {
      const num = Number(n);
      if (Number.isInteger(num) && num >= 1 && num <= TOTAL_CARDS) nextSet.add(num);
    }
  }
  for (const mine of myCards) {
    nextSet.delete(Number(mine?.number ?? mine));
  }

  otherCards = nextSet;
}

function getSerializedCardBets() {
  const fallbackBet = Math.max(1, Number(settings.bet ?? GAME_CONFIG.defaultCardBet) || 1);
  const bets = {};
  for (const cardNo of myCards) {
    const n = Number(cardNo?.number ?? cardNo);
    if (Number.isInteger(n) && n >= 1 && n <= TOTAL_CARDS) {
      bets[n] = Math.max(1, Number(cardBets[n] ?? fallbackBet) || fallbackBet);
    }
  }
  return bets;
}

async function persistSelectedCardsToSupabase(roundNum, cardsList) {
  if (!db) return;
  const playerId = getCurrentPlayerSyncId();
  if (!playerId) return;

  const targetRound = Number(roundNum) || Number(gameNumber) || 1;
  const cleanCards = (Array.isArray(cardsList) ? cardsList : [])
    .map(c => Number(c?.number ?? c))
    .filter(n => Number.isInteger(n) && n >= 1 && n <= TOTAL_CARDS);

  try {
    const { error } = await db
      .from("bingo_round_cards")
      .upsert([{
        game_number: targetRound,
        player_id: playerId,
        username: getAccount()?.username || playerId,
        selected_cards: cleanCards,
        updated_at: new Date().toISOString()
      }], { onConflict: "game_number,player_id" });

    if (error) console.warn("Supabase round card upsert failed:", error.message);
  } catch (err) {
    console.warn("Unexpected error persisting selected cards:", err);
  }
}

async function loadRemoteCardsForRound(roundNum) {
  if (!db) return;
  const targetRound = Number(roundNum) || Number(gameNumber) || 1;
  const selfId = getCurrentPlayerSyncId();
  const fallbackBet = Math.max(1, Number(settings.bet ?? GAME_CONFIG.defaultCardBet) || 1);

  try {
    const { data, error } = await db
      .from("bingo_round_cards")
      .select("player_id, selected_cards")
      .eq("game_number", targetRound);

    if (error) {
      console.warn("Supabase round card load failed:", error.message);
      return;
    }

    remotePlayerCardsMap.clear();
    remotePlayerBetsMap.clear();
    for (const row of (data || [])) {
      const pid = String(row.player_id || "").trim().toUpperCase();
      if (!pid || (selfId && pid === selfId)) continue;
      const cards = (Array.isArray(row.selected_cards) ? row.selected_cards : [])
        .map(n => Number(n))
        .filter(n => Number.isInteger(n) && n >= 1 && n <= TOTAL_CARDS);
      remotePlayerCardsMap.set(pid, new Set(cards));
      const betMap = new Map();
      for (const n of cards) betMap.set(n, fallbackBet);
      remotePlayerBetsMap.set(pid, betMap);
    }

    rebuildOtherCardsSet();
    if (typeof renderBoard === "function") renderBoard();
    if (typeof updateStats === "function") updateStats();
  } catch (err) {
    console.warn("Unexpected error loading remote cards:", err);
  }
}

function broadcastArenaEvent(eventName, payload) {
  if (!arenaRoomChannel || !arenaRoomSubscribed) return;
  arenaRoomChannel.send({ type: "broadcast", event: eventName, payload }).catch(() => {});
}

function broadcastMySelectedCards(type = "cards_update") {
  const playerId = getCurrentPlayerSyncId();
  if (!playerId) return;

  const cards = myCards
    .map(c => Number(c?.number ?? c))
    .filter(n => Number.isInteger(n) && n >= 1 && n <= TOTAL_CARDS);
  const bets = getSerializedCardBets();

  void persistSelectedCardsToSupabase(gameNumber, cards);

  if (arenaRoomChannel && arenaRoomSubscribed && typeof arenaRoomChannel.track === "function") {
    arenaRoomChannel.track({
      playerId,
      username: getAccount()?.username || playerId,
      gameNumber,
      cards,
      bets
    }).catch(() => {});
  }

  broadcastArenaEvent("card_selection", { type, playerId, gameNumber, cards, bets });
}

function applyRemotePlayerSelection(payload) {
  if (!payload || !payload.playerId) return;
  if (Number(payload.gameNumber) !== Number(gameNumber)) return;

  const selfId = getCurrentPlayerSyncId();
  const pid = String(payload.playerId).trim().toUpperCase();
  if (selfId && pid === selfId) return;

  const cards = (Array.isArray(payload.cards) ? payload.cards : [])
    .map(n => Number(n?.number ?? n))
    .filter(n => Number.isInteger(n) && n >= 1 && n <= TOTAL_CARDS);

  remotePlayerCardsMap.set(pid, new Set(cards));

  const fallbackBet = Math.max(1, Number(settings.bet ?? GAME_CONFIG.defaultCardBet) || 1);
  const betMap = new Map();
  for (const n of cards) {
    const rawBet = payload.bets && (payload.bets[n] ?? payload.bets[String(n)]);
    betMap.set(n, Math.max(1, Number(rawBet) || fallbackBet));
  }
  remotePlayerBetsMap.set(pid, betMap);

  rebuildOtherCardsSet();
  if (typeof renderBoard === "function") renderBoard();
  if (typeof updateStats === "function") updateStats();
}

function syncPresenceCardsToBoard() {
  if (!arenaRoomChannel || typeof arenaRoomChannel.presenceState !== "function") return;
  const selfId = getCurrentPlayerSyncId();
  const state = arenaRoomChannel.presenceState();
  const fallbackBet = Math.max(1, Number(settings.bet ?? GAME_CONFIG.defaultCardBet) || 1);
  const activeRemoteIds = new Set();

  for (const [key, metas] of Object.entries(state || {})) {
    const latest = Array.isArray(metas) && metas.length ? metas[metas.length - 1] : null;
    const pid = String(latest?.playerId || key || "").trim().toUpperCase();
    if (!pid || (selfId && pid === selfId)) continue;
    activeRemoteIds.add(pid);
    if (latest && Number(latest.gameNumber) === Number(gameNumber)) {
      const cards = (Array.isArray(latest.cards) ? latest.cards : [])
        .map(n => Number(n))
        .filter(n => Number.isInteger(n) && n >= 1 && n <= TOTAL_CARDS);
      remotePlayerCardsMap.set(pid, new Set(cards));

      const betMap = new Map();
      for (const n of cards) {
        const rawBet = latest.bets && (latest.bets[n] ?? latest.bets[String(n)]);
        betMap.set(n, Math.max(1, Number(rawBet) || fallbackBet));
      }
      remotePlayerBetsMap.set(pid, betMap);
    }
  }

  for (const pid of Array.from(remotePlayerCardsMap.keys())) {
    if (!activeRemoteIds.has(pid)) {
      remotePlayerCardsMap.delete(pid);
      remotePlayerBetsMap.delete(pid);
    }
  }

  rebuildOtherCardsSet();
  if (typeof renderBoard === "function") renderBoard();
  if (typeof updateStats === "function") updateStats();
}

function electRoomLeader() {
  const selfId = getCurrentPlayerSyncId();
  if (!arenaRoomChannel || typeof arenaRoomChannel.presenceState !== "function") {
    currentLeaderId = selfId || null;
    isRoomLeader = true;
    return currentLeaderId;
  }

  const state = arenaRoomChannel.presenceState();
  const ids = new Set();
  if (selfId) ids.add(String(selfId).toUpperCase());

  for (const [key, metas] of Object.entries(state || {})) {
    const latest = Array.isArray(metas) && metas.length ? metas[metas.length - 1] : null;
    const pid = String(latest?.playerId || key || "").trim().toUpperCase();
    if (pid) ids.add(pid);
  }

  const sorted = Array.from(ids).sort((a, b) => a.localeCompare(b));
  const prevLeader = currentLeaderId;
  currentLeaderId = sorted[0] || selfId || null;
  isRoomLeader = Boolean(currentLeaderId && selfId && currentLeaderId === String(selfId).toUpperCase());

  if (prevLeader !== currentLeaderId && isRoomLeader) {
    if (typeof broadcastRoomStateSnapshot === "function") broadcastRoomStateSnapshot();
    if (typeof ensureLeaderDrawLoop === "function") ensureLeaderDrawLoop();
  }

  return currentLeaderId;
}

function calculateGameNumber() {
  return getGlobalRoundClock().roundNumber;
}

async function loadGameNumber() {
  return getGlobalRoundClock().roundNumber;
}

let gameNumber = calculateGameNumber();

async function loadGameHistoryFromSupabase(limit = 20) {
  if (!db) {
    gameHistory = [];
    previousGame = null;
    return gameHistory;
  }

  try {
    const { data, error } = await db
      .from(TABLES.games)
      .select("*")
      .order("game_number", { ascending: false })
      .limit(limit);

    if (error) {
      console.warn("Supabase game history load failed:", error.message);
      return gameHistory;
    }

    gameHistory = (data || []).map(row => ({
      gameNumber: Number(row.game_number),
      drawnNumbers: Array.isArray(row.drawn_numbers) ? row.drawn_numbers : [],
      winnerType: row.winner_type || "none",
      winnerCard: row.winner_card ?? null,
      totalPool: Number(row.total_pool) || 0,
      prize: Number(row.prize) || 0,
      houseCut: Number(row.house_cut) || 0,
      date: row.created_at || row.date || null,
      username: row.winner_username || null
    }));

    previousGame = gameHistory[0] || null;
    return gameHistory;
  } catch (err) {
    console.warn("Unexpected error loading game history:", err);
    return gameHistory;
  }
}

async function saveGameRecordToSupabase(record) {
  if (!db) return false;
  try {
    const { error } = await db.from(TABLES.games).insert([{
      game_number: record.gameNumber,
      drawn_numbers: record.drawnNumbers,
      winner_type: record.winnerType,
      winner_card: record.winnerCard,
      total_pool: record.totalPool,
      prize: record.prize,
      house_cut: record.houseCut,
      winner_username: record.username
    }]);
    if (error) {
      console.warn("Supabase game record insert failed:", error.message);
      return false;
    }
    return true;
  } catch (err) {
    console.warn("Unexpected error saving game record:", err);
    return false;
  }
}

function getAccount() {
  return activeAccount;
}

function addTransaction(user, type, amount, description) {
  if (!user) return;
  if (!Array.isArray(user.transactions)) user.transactions = [];
  user.transactions.unshift({
    type,
    amount: Number(amount),
    description,
    date: new Date().toISOString()
  });
  user.transactions = user.transactions.slice(0, 300);
}

function getRecentGameTimestamps(user, nowMs = Date.now()) {
  const cutoff = nowMs - ACTIVE_USER_WINDOW_MS;
  const rawList = Array.isArray(user?.recentGameTimestamps) ? user.recentGameTimestamps : [];
  return rawList
    .map(ts => (typeof ts === "number" ? ts : new Date(ts).getTime()))
    .filter(ms => Number.isFinite(ms) && ms >= cutoff && ms <= nowMs + 60000);
}

function getActiveGamesLast24h(user, nowMs = Date.now()) {
  return getRecentGameTimestamps(user, nowMs).length;
}

function isUserActive(user, nowMs = Date.now()) {
  return getActiveGamesLast24h(user, nowMs) >= ACTIVE_USER_MIN_GAMES;
}

function recordUserGamePlayed(user, playedAtMs = Date.now()) {
  if (!user) return { activeGames24h: 0, isActiveUser: false };
  const timestamps = getRecentGameTimestamps(user, playedAtMs);
  timestamps.push(playedAtMs);
  user.recentGameTimestamps = timestamps;
  user.gamesPlayed = (Number(user.gamesPlayed) || 0) + 1;
  user.activeGames24h = timestamps.length;
  user.isActiveUser = timestamps.length >= ACTIVE_USER_MIN_GAMES;
  return { activeGames24h: user.activeGames24h, isActiveUser: user.isActiveUser };
}

function getCumulativeBetAmount(user = getAccount()) {
  return user ? Math.max(0, Number(user.totalBetAmount) || 0) : 0;
}

function addCumulativeBetAmount(amount, user = getAccount()) {
  const added = Math.max(0, Number(amount) || 0);
  if (!user || added <= 0) return getCumulativeBetAmount(user);
  user.totalBetAmount = getCumulativeBetAmount(user) + added;
  return user.totalBetAmount;
}

function getDynamicOtherPlayersMax(user = getAccount()) {
  const baseMax = Number(GAME_CFG.otherPlayersMax) || 30;
  const totalBet = getCumulativeBetAmount(user);
  if (totalBet > 1000) return Math.max(baseMax, 150);
  if (totalBet > 300) return Math.max(baseMax, 60);
  return baseMax;
}

function normalizeUserRecord(user, fallbackUsername = "") {
  const tg = getTelegramUserData();
  const telegramId = String(user?.telegramId || tg?.telegramId || "").trim() || null;
  const uniqueId = tg?.uniqueId
    || (telegramId ? `TG-${telegramId}` : String(user?.uniqueId || "").trim().toUpperCase())
    || null;
  const username = String(user?.username || tg?.username || fallbackUsername || "").trim();
  const referredBy = user?.referredBy ? String(user.referredBy).trim().toUpperCase() : null;
  const recentGameTimestamps = getRecentGameTimestamps(user);
  const activeGames24h = recentGameTimestamps.length;
  const referralBonusPaid = Boolean(
    user?.referralBonusPaid ?? user?.referralRewardClaimed ?? !referredBy
  );
  const appliedIds = Array.isArray(user?.appliedRequestIds)
    ? Array.from(new Set(user.appliedRequestIds.map(String)))
    : [];

  return {
    accountKey: uniqueId ? uniqueId.toLowerCase() : username.toLowerCase(),
    telegramId,
    username,
    uniqueId,
    referredBy,
    referralBonusPaid,
    referralBonusPaidAt: user?.referralBonusPaidAt || null,
    referralRewardClaimed: referralBonusPaid,
    gamesPlayed: Math.max(0, Number(user?.gamesPlayed) || 0),
    totalBetAmount: Math.max(0, Number(user?.totalBetAmount) || 0),
    balance: Math.max(0, Number(user?.balance ?? STARTING_BALANCE) || 0),
    recentGameTimestamps,
    activeGames24h,
    isActiveUser: activeGames24h >= ACTIVE_USER_MIN_GAMES,
    passwordHash: user?.passwordHash || "",
    deviceId: user?.deviceId || null,
    suspended: Boolean(user?.suspended),
    transactions: Array.isArray(user?.transactions) ? user.transactions : [],
    appliedRequestIds: appliedIds
  };
}

function mapRemoteRowToLocalUser(row, existing = {}) {
  const referredBy = row.referred_by ? String(row.referred_by).trim().toUpperCase() : null;
  const referralBonusPaid = Boolean(
    row.referral_bonus_paid ?? row.referral_reward_claimed ?? !referredBy
  );
  const remoteApplied = Array.isArray(row.applied_request_ids) ? row.applied_request_ids : [];
  const existingApplied = Array.isArray(existing.appliedRequestIds) ? existing.appliedRequestIds : [];

  return normalizeUserRecord({
    telegramId: row.telegram_id ?? existing.telegramId ?? null,
    username: row.username ?? existing.username,
    uniqueId: row.unique_id ?? existing.uniqueId,
    referredBy,
    referralBonusPaid,
    referralRewardClaimed: referralBonusPaid,
    gamesPlayed: Number(row.games_played) || 0,
    totalBetAmount: Number(row.total_bet_amount) || 0,
    balance: row.balance !== undefined && row.balance !== null ? Number(row.balance) : STARTING_BALANCE,
    recentGameTimestamps: Array.isArray(row.recent_game_timestamps) ? row.recent_game_timestamps : [],
    passwordHash: row.password_hash || "",
    deviceId: row.device_id || null,
    suspended: Boolean(row.suspended),
    transactions: Array.isArray(row.transactions) ? row.transactions : (existing.transactions || []),
    appliedRequestIds: Array.from(new Set([...remoteApplied, ...existingApplied].map(String)))
  });
}

async function fetchUserFromSupabase(uniqueId) {
  if (!db || !uniqueId) return null;
  const { data, error } = await db
    .from(TABLES.users)
    .select("*")
    .eq("unique_id", String(uniqueId).trim().toUpperCase())
    .maybeSingle();
  if (error) throw error;
  return data ? mapRemoteRowToLocalUser(data, activeAccount || {}) : null;
}

async function syncUserWithSupabase(userRecord) {
  const normalized = normalizeUserRecord(userRecord);
  if (!normalized.uniqueId && !normalized.username) return null;
  if (!db) {
    activeAccount = normalized;
    return normalized;
  }

  try {
    let existingRow = null;
    if (normalized.uniqueId) {
      const { data, error } = await db
        .from(TABLES.users)
        .select("*")
        .eq("unique_id", normalized.uniqueId)
        .maybeSingle();
      if (error) {
        console.warn("Supabase account lookup failed:", error.message);
        return activeAccount || normalized;
      }
      existingRow = data;
    }

    if (!existingRow) {
      const { data: inserted, error: insertError } = await db
        .from(TABLES.users)
        .insert([{
          telegram_id: normalized.telegramId,
          username: normalized.username,
          unique_id: normalized.uniqueId,
          referred_by: normalized.referredBy,
          referral_bonus_paid: normalized.referralBonusPaid,
          referral_reward_claimed: normalized.referralBonusPaid,
          games_played: normalized.gamesPlayed,
          total_bet_amount: normalized.totalBetAmount,
          balance: normalized.balance,
          is_active_user: normalized.isActiveUser,
          active_games_24h: normalized.activeGames24h,
          recent_game_timestamps: normalized.recentGameTimestamps,
          password_hash: normalized.passwordHash,
          device_id: normalized.deviceId,
          suspended: normalized.suspended,
          transactions: normalized.transactions,
          applied_request_ids: normalized.appliedRequestIds
        }])
        .select("*")
        .maybeSingle();

      if (insertError) {
        console.warn("Supabase account insert failed:", insertError.message);
        return activeAccount || normalized;
      }
      const synced = inserted ? mapRemoteRowToLocalUser(inserted, normalized) : normalized;
      if (activeAccount && activeAccount.uniqueId === synced.uniqueId) activeAccount = synced;
      return synced;
    }

    const { data: updated, error: updateError } = await db
      .from(TABLES.users)
      .update({
        username: normalized.username || existingRow.username,
        referred_by: existingRow.referred_by || normalized.referredBy,
        referral_bonus_paid: normalized.referralBonusPaid,
        referral_reward_claimed: normalized.referralBonusPaid,
        games_played: normalized.gamesPlayed,
        total_bet_amount: normalized.totalBetAmount,
        balance: normalized.balance,
        is_active_user: normalized.isActiveUser,
        active_games_24h: normalized.activeGames24h,
        recent_game_timestamps: normalized.recentGameTimestamps,
        transactions: normalized.transactions,
        applied_request_ids: normalized.appliedRequestIds
      })
      .eq("unique_id", existingRow.unique_id)
      .select("*")
      .maybeSingle();

    if (updateError) console.warn("Supabase account update failed:", updateError.message);

    const finalUser = updated
      ? normalizeUserRecord({
          ...mapRemoteRowToLocalUser(updated, normalized),
          balance: normalized.balance,
          totalBetAmount: normalized.totalBetAmount,
          gamesPlayed: normalized.gamesPlayed,
          recentGameTimestamps: normalized.recentGameTimestamps,
          transactions: normalized.transactions
        })
      : normalized;

    if (activeAccount && activeAccount.uniqueId === finalUser.uniqueId) activeAccount = finalUser;
    return finalUser;
  } catch (err) {
    console.warn("Unexpected error syncing user with Supabase:", err);
    return activeAccount || normalized;
  }
}

async function processPendingReferralBonus(user) {
  if (!user || !user.referredBy || user.referralBonusPaid) return false;
  if ((Number(user.gamesPlayed) || 0) < REFERRAL_GAMES_REQUIRED || !db) return false;

  const refCode = String(user.referredBy || "").trim().toUpperCase();
  if (!refCode || refCode === String(user.uniqueId || "").trim().toUpperCase()) return false;

  try {
    const { data: refRow, error } = await db
      .from(TABLES.users)
      .select("*")
      .eq("unique_id", refCode)
      .maybeSingle();

    if (error || !refRow) return false;

    const refTxs = Array.isArray(refRow.transactions) ? [...refRow.transactions] : [];
    refTxs.unshift({
      type: "REFERRAL REWARD",
      amount: REFERRAL_BONUS,
      description: `Bonus for ${user.username} completing ${REFERRAL_GAMES_REQUIRED} games`,
      date: new Date().toISOString()
    });

    const { error: updateErr } = await db
      .from(TABLES.users)
      .update({
        balance: Number(refRow.balance || 0) + REFERRAL_BONUS,
        transactions: refTxs.slice(0, 300)
      })
      .eq("unique_id", refCode);

    if (updateErr) return false;

    user.referralBonusPaid = true;
    user.referralRewardClaimed = true;
    user.referralBonusPaidAt = new Date().toISOString();
    await syncUserWithSupabase(user);
    updateAccountUI();
    showNotice(`Referral bonus (${formatCurrency(REFERRAL_BONUS)}) paid to ${refCode}.`, 4000);
    return true;
  } catch (err) {
    console.warn("Unexpected error processing referral bonus:", err);
    return false;
  }
}

function updateHeaderReference(refValue = null) {
  const refEl = document.getElementById("headerRefNumber");
  if (!refEl) return;
  if (refValue !== null && String(refValue).trim() !== "") {
    refEl.textContent = String(refValue).trim().toUpperCase();
    return;
  }
  const tg = getTelegramUserData();
  if (tg?.uniqueId) {
    refEl.textContent = tg.uniqueId;
    return;
  }
  const user = getAccount();
  refEl.textContent = user?.uniqueId ? String(user.uniqueId).toUpperCase() : "NONE";
}

function clampRgb(val) {
  return Math.max(0, Math.min(255, Math.round(Number(val) || 0)));
}

function loadSavedTheme() {
  try {
    const raw = window.localStorage?.getItem(THEME_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return null;
    return { red: clampRgb(parsed.red), green: clampRgb(parsed.green), blue: clampRgb(parsed.blue) };
  } catch (_) {
    return null;
  }
}

function persistThemeToStorage(theme) {
  try {
    window.localStorage?.setItem(THEME_STORAGE_KEY, JSON.stringify({
      red: clampRgb(theme.red),
      green: clampRgb(theme.green),
      blue: clampRgb(theme.blue)
    }));
  } catch (_) {}
}

function applyTheme(theme) {
  const r = clampRgb(theme?.red);
  const g = clampRgb(theme?.green);
  const b = clampRgb(theme?.blue);
  const bgColor = `rgb(${r},${g},${b})`;
  const isLightBg = (r * 0.299 + g * 0.587 + b * 0.114) > 145;

  document.documentElement.style.setProperty("--bg", bgColor);
  document.documentElement.style.setProperty("--panel", `rgb(${clampRgb(r + 14)},${clampRgb(g + 16)},${clampRgb(b + 24)})`);
  document.documentElement.style.setProperty("--panel2", `rgb(${clampRgb(r + 24)},${clampRgb(g + 28)},${clampRgb(b + 40)})`);
  document.documentElement.style.setProperty("--text", isLightBg ? "#0c1322" : "#f1f5ff");
  document.documentElement.style.setProperty("--muted", isLightBg ? "#334155" : "#91a0bb");
  document.body.style.background = bgColor;
  currentTheme = { red: r, green: g, blue: b };
}

function openTheme() {
  openModal("themeModal");
  const rEl = document.getElementById("redSlider");
  const gEl = document.getElementById("greenSlider");
  const bEl = document.getElementById("blueSlider");
  if (rEl) rEl.value = currentTheme.red;
  if (gEl) gEl.value = currentTheme.green;
  if (bEl) bEl.value = currentTheme.blue;
  updateThemePreview();
}

function updateThemePreview() {
  const rEl = document.getElementById("redSlider");
  const gEl = document.getElementById("greenSlider");
  const bEl = document.getElementById("blueSlider");
  if (!rEl || !gEl || !bEl) return;

  const r = clampRgb(rEl.value);
  const g = clampRgb(gEl.value);
  const b = clampRgb(bEl.value);
  const color = `rgb(${r},${g},${b})`;

  const setText = (id, val) => {
    const el = document.getElementById(id);
    if (el) el.textContent = String(val);
  };
  setText("redValue", r);
  setText("greenValue", g);
  setText("blueValue", b);
  setText("rgbValue", `RGB (${r}, ${g}, ${b})`);

  const previewEl = document.getElementById("themePreview");
  if (previewEl) {
    previewEl.style.background = color;
    previewEl.style.color = (r * 0.299 + g * 0.587 + b * 0.114) > 145 ? "#0c1322" : "#f1f5ff";
  }
}

function saveTheme() {
  const theme = {
    red: clampRgb(document.getElementById("redSlider")?.value),
    green: clampRgb(document.getElementById("greenSlider")?.value),
    blue: clampRgb(document.getElementById("blueSlider")?.value)
  };
  applyTheme(theme);
  persistThemeToStorage(theme);
  showNotice("Theme saved on this device.");
  closeModal("themeModal");
}

function resetTheme() {
  applyTheme(THEME_CFG);
  try {
    window.localStorage?.removeItem(THEME_STORAGE_KEY);
  } catch (_) {}
  const rEl = document.getElementById("redSlider");
  const gEl = document.getElementById("greenSlider");
  const bEl = document.getElementById("blueSlider");
  if (rEl) rEl.value = THEME_CFG.red;
  if (gEl) gEl.value = THEME_CFG.green;
  if (bEl) bEl.value = THEME_CFG.blue;
  updateThemePreview();
}

function getPendingWithdrawals(username) {
  const target = String(username || "").toLowerCase();
  if (!target) return 0;
  return moneyRequests
    .filter(r => String(r.username || "").toLowerCase() === target && r.type === "withdraw" && r.status === "pending")
    .reduce((sum, r) => sum + Math.max(0, Number(r.amount || 0)), 0);
}

function getAvailableBalance(user = getAccount()) {
  if (!user) return 0;
  return Math.max(0, Math.max(0, Number(user.balance || 0)) - getPendingWithdrawals(user.username));
}

function updateAccountUI() {
  const u = getAccount();
  const userNameEl = document.getElementById("userName");
  const balanceEl = document.getElementById("balanceDisplay");
  if (userNameEl) userNameEl.textContent = u ? u.username : "Guest";
  if (balanceEl) balanceEl.textContent = u ? formatCurrency(getAvailableBalance(u)) : formatCurrency(0);
  updateHeaderReference();
  if (typeof updateStats === "function") updateStats();
}

function renderAccountDetails() {
  const user = getAccount();
  if (!user) return;

  const reserved = getPendingWithdrawals(user.username);
  const available = getAvailableBalance(user);
  const activeGames = getActiveGamesLast24h(user);

  const setText = (id, text) => {
    const el = document.getElementById(id);
    if (el) el.textContent = text;
  };
  setText("walletBalance", formatCurrency(user.balance));
  setText("reservedBalance", formatCurrency(reserved));
  setText("availableBalance", formatCurrency(available));
  setText("totalBetStat", formatCurrency(getCumulativeBetAmount(user)));
  setText("maxOpponentsStat", String(getDynamicOtherPlayersMax(user)));
  setText("activeUserStatus", `${isUserActive(user) ? "ACTIVE" : "INACTIVE"} (${activeGames}/${ACTIVE_USER_MIN_GAMES} games)`);

  const target = String(user.username || "").trim().toLowerCase();
  const reqBox = document.getElementById("myRequestHistory");
  if (reqBox) {
    const mine = moneyRequests.filter(r => String(r.username || "").trim().toLowerCase() === target);
    reqBox.innerHTML = mine.length
      ? mine.map(r => {
          const statusCls = r.status === "approved" ? "status-approved" : (r.status === "rejected" ? "status-rejected" : "status-pending");
          const dt = r.createdAt ? new Date(r.createdAt).toLocaleString() : "";
          return `
            <div class="request-card">
              <strong>${safe(String(r.type || "").toUpperCase())}</strong> · ${formatCurrency(r.amount)} · <span class="${statusCls}">${safe(String(r.status || "").toUpperCase())}</span>
              ${r.note ? `<div class="muted">Ref: ${safe(r.note)}</div>` : ""}
              ${dt ? `<div class="muted">${safe(dt)}</div>` : ""}
            </div>
          `;
        }).join("")
      : '<div class="muted">No requests yet.</div>';
  }

  const txBox = document.getElementById("myAccountTransactions");
  if (txBox) {
    const txs = Array.isArray(user.transactions) ? user.transactions : [];
    txBox.innerHTML = txs.length
      ? txs.slice(0, 25).map(t => {
          const amt = Number(t.amount || 0);
          const sign = amt >= 0 ? "+" : "-";
          const cls = amt >= 0 ? "positive" : "negative";
          const dt = t.date ? new Date(t.date).toLocaleString() : "";
          return `
            <div class="request-card">
              <strong>${safe(t.type)}</strong> · <span class="${cls}">${sign}${formatCurrency(Math.abs(amt))}</span>
              ${t.description ? `<div class="muted">${safe(t.description)}</div>` : ""}
              ${dt ? `<div class="muted">${safe(dt)}</div>` : ""}
            </div>
          `;
        }).join("")
      : '<div class="muted">No transactions yet.</div>';
  }
}