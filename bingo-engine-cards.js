"use strict";

const MAX_CARDS_PER_PLAYER = 3;
const cardGridCache = new Map();
let globalDrawOrder = [];
let finishedRoundNumber = null;
let betDeductedRoundNumber = null;
let beginningGameInProgress = false;
let clockSyncInFlight = false;
let roundTransitionLock = false;
let localLobbyEndsAt = 0;
let lobbyEndsAt = 0;
let lobbyTickInterval = null;
let leaderHeartbeatInterval = null;
let postWinCountdownInterval = null;
let postWinEndsAt = 0;
let currentLeaderId = null;
let lastBroadcastDrawCount = 0;
let remoteBetBroadcastTimer = null;

function getSelfPlayerId() {
  return String(getCurrentPlayerSyncId() || "").trim();
}

function isCurrentUserLeader() {
  const selfId = getSelfPlayerId();
  if (!selfId || !currentLeaderId) return Boolean(isRoomLeader);
  return String(currentLeaderId).toUpperCase() === selfId.toUpperCase();
}

function getActivePlayerCount() {
  return Math.max(1, Number(getPresencePlayerCount()) || 1);
}

function getMaxCardsForCurrentPlayers() {
  return MAX_CARDS_PER_PLAYER;
}

function setMaxCardsPerPlayer(nextLimit) {
  const parsed = Number(nextLimit);
  if (
    nextLimit === null ||
    nextLimit === "" ||
    nextLimit === "auto" ||
    !Number.isFinite(parsed) ||
    parsed < 1
  ) {
    settings.maxCardsPerPlayer = null;
  } else {
    settings.maxCardsPerPlayer = Math.floor(parsed);
  }

  const maxAllowed = getMaxCardsForCurrentPlayers();
  if (!gameRunning && myCards.length > maxAllowed) {
    const removed = myCards.splice(maxAllowed);
    for (const cardNo of removed) {
      delete cardBets[cardNo];
    }
    rebuildOtherCardsSet();
    broadcastMySelectedCards("cards_update");
  }

  renderBoard();
  renderMyCards();
  renderCardViewer();
  updateStats();
  return maxAllowed;
}

function clearPostWinCountdown() {
  if (postWinCountdownInterval) {
    clearInterval(postWinCountdownInterval);
    postWinCountdownInterval = null;
  }
  postWinEndsAt = 0;
}

function clearLobbyTimers() {
  clearInterval(lobbyTickInterval);
  clearInterval(leaderHeartbeatInterval);
  clearInterval(roomDrawInterval);
  clearInterval(drawInterval);
  clearTimeout(roomNextTimeout);
  clearTimeout(nextGameTimeout);
  clearTimeout(remoteBetBroadcastTimer);
  clearPostWinCountdown();

  lobbyTickInterval = null;
  leaderHeartbeatInterval = null;
  roomDrawInterval = null;
  drawInterval = null;
  roomNextTimeout = null;
  nextGameTimeout = null;
  remoteBetBroadcastTimer = null;
}

function scheduleRemoteBetBroadcast() {
  if (gameRunning) return;
  clearTimeout(remoteBetBroadcastTimer);
  remoteBetBroadcastTimer = setTimeout(() => {
    remoteBetBroadcastTimer = null;
    if (!gameRunning) broadcastMySelectedCards("bets_update");
  }, 180);
}

function renderCountdownUI(seconds, statusText, labelText = "NEXT GAME IN") {
  const safeSec = Math.max(0, Math.ceil(Number(seconds) || 0));
  countdownSeconds = safeSec;
  liveRoomState.countdown = safeSec;

  const setText = (id, v) => { const el = document.getElementById(id); if (el) el.textContent = String(v); };
  setText("gameNumber", gameNumber);
  setText("gameStatus", statusText);
  setText("countLabel", labelText);
  setText("countdown", safeSec);

  const liveBadgeEl = document.getElementById("liveBadge") || document.getElementById("liveIndicator");
  if (liveBadgeEl) liveBadgeEl.textContent = labelText;
}

function getDailySeedValue(dailyVariation = false) {
  if (!dailyVariation) return 0;
  const now = new Date();
  const dateStr = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
  let hash = 2166136261;
  for (let i = 0; i < dateStr.length; i++) {
    hash ^= dateStr.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0) % 1000000007;
}

function makeCardNumbers(cardNo, dailyVariation = false) {
  const key = `${Number(cardNo)}:${Boolean(dailyVariation)}`;
  if (cardGridCache.has(key)) return cardGridCache.get(key);

  const dailySeed = getDailySeedValue(dailyVariation);
  let seed = ((Number(cardNo) * 7919) + (dailySeed * 104729) + 17) >>> 0;
  const rand = max => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor((seed / 4294967296) * max);
  };

  const ranges = [[1, 15], [16, 30], [31, 45], [46, 60], [61, 75]];
  const columns = ranges.map(([min, _max]) => {
    const nums = [];
    while (nums.length < 5) {
      const n = min + rand(15);
      if (!nums.includes(n)) nums.push(n);
    }
    return nums.sort((a, b) => a - b);
  });

  const rows = Array.from({ length: 5 }, (_, r) => columns.map(col => col[r]));
  rows[2][2] = "FREE";
  cardGridCache.set(key, rows);
  return rows;
}

function getWinningCells(cardNo, numbers, dailyVariation = false) {
  const nums = makeCardNumbers(cardNo, dailyVariation);
  const marked = new Set(numbers);
  marked.add("FREE");
  const winSet = new Set();

  for (let r = 0; r < 5; r++) {
    if (nums[r].every(v => marked.has(v))) {
      for (let c = 0; c < 5; c++) winSet.add(`${r},${c}`);
    }
  }
  for (let c = 0; c < 5; c++) {
    if (nums.every(row => marked.has(row[c]))) {
      for (let r = 0; r < 5; r++) winSet.add(`${r},${c}`);
    }
  }
  if ([0, 1, 2, 3, 4].every(i => marked.has(nums[i][i]))) {
    for (let i = 0; i < 5; i++) winSet.add(`${i},${i}`);
  }
  if ([0, 1, 2, 3, 4].every(i => marked.has(nums[i][4 - i]))) {
    for (let i = 0; i < 5; i++) winSet.add(`${i},${4 - i}`);
  }
  const corners = [[0, 0], [0, 4], [4, 0], [4, 4]];
  if (corners.every(([r, c]) => marked.has(nums[r][c]))) {
    for (const [r, c] of corners) winSet.add(`${r},${c}`);
  }
  return winSet;
}

function cardHtml(cardNo, marked = [], highlightWin = false, dailyVariation = false) {
  const nums = makeCardNumbers(cardNo, dailyVariation);
  const winCells = highlightWin ? getWinningCells(cardNo, marked, dailyVariation) : new Set();
  let html = '<table class="bingo"><thead><tr>';
  for (const l of ["B", "I", "N", "G", "O"]) html += `<th>${l}</th>`;
  html += "</tr></thead><tbody>";

  for (let r = 0; r < 5; r++) {
    html += "<tr>";
    for (let c = 0; c < 5; c++) {
      const v = nums[r][c];
      const isFree = v === "FREE";
      const isMarked = isFree || marked.includes(v);
      const isWin = winCells.has(`${r},${c}`);
      const cls = [];
      if (isFree) cls.push("free");
      if (isMarked) cls.push("marked");
      if (isWin) cls.push("win");
      html += `<td class="${cls.join(" ")}">${v}</td>`;
    }
    html += "</tr>";
  }
  return `${html}</tbody></table>`;
}

function winningCardBlock(cardNo, drawnList, label = "WINNING CARD", dailyVariation = false) {
  if (!cardNo) return "";
  return `
    <div class="winning-card-wrap">
      <h3>${safe(label)} · CARD #${safe(cardNo)}</h3>
      ${cardHtml(Number(cardNo), drawnList || [], true, dailyVariation)}
    </div>
  `;
}

function hasBingo(cardNo, numbers, dailyVariation = false) {
  return getWinningCells(cardNo, numbers, dailyVariation).size > 0;
}

function populateViewCardSelect() {
  const selectEl = document.getElementById("viewCardSelect");
  if (!selectEl || selectEl.options.length === TOTAL_CARDS) return;
  let optionsHtml = "";
  for (let i = 1; i <= TOTAL_CARDS; i++) optionsHtml += `<option value="${i}">Card #${i}</option>`;
  selectEl.innerHTML = optionsHtml;
}

function openCardViewer(cardNo = null) {
  populateViewCardSelect();
  const mainInput = document.getElementById("cardInput");
  const fallbackNo = Number(cardNo ?? (mainInput && mainInput.value) ?? (myCards[0] || 1));
  const validNo = (Number.isInteger(fallbackNo) && fallbackNo >= 1 && fallbackNo <= TOTAL_CARDS) ? fallbackNo : 1;

  const numInput = document.getElementById("viewCardNumberInput");
  const selectEl = document.getElementById("viewCardSelect");
  if (numInput) numInput.value = validNo;
  if (selectEl) selectEl.value = String(validNo);

  renderCardViewer();
  openModal("cardViewModal");
}

function stepViewCard(delta) {
  const numInput = document.getElementById("viewCardNumberInput");
  if (!numInput) return;
  let next = (Number(numInput.value) || 1) + Number(delta);
  if (next < 1) next = TOTAL_CARDS;
  if (next > TOTAL_CARDS) next = 1;
  numInput.value = next;
  const selectEl = document.getElementById("viewCardSelect");
  if (selectEl) selectEl.value = String(next);
  renderCardViewer();
}

function syncViewCardFromSelect() {
  const selectEl = document.getElementById("viewCardSelect");
  const numInput = document.getElementById("viewCardNumberInput");
  if (!selectEl || !numInput) return;
  numInput.value = selectEl.value;
  renderCardViewer();
}

function renderCardViewer() {
  const numInput = document.getElementById("viewCardNumberInput");
  const previewEl = document.getElementById("cardViewPreview");
  const statusEl = document.getElementById("cardViewStatus");
  const addBtn = document.getElementById("viewCardAddBtn");
  const selectEl = document.getElementById("viewCardSelect");
  if (!numInput || !previewEl) return;

  const raw = Number(numInput.value);
  if (!Number.isInteger(raw) || raw < 1 || raw > TOTAL_CARDS) {
    previewEl.innerHTML = `<div class="empty">Enter a card number between 1 and ${TOTAL_CARDS}.</div>`;
    if (statusEl) statusEl.textContent = "";
    if (addBtn) addBtn.disabled = true;
    return;
  }

  if (selectEl) selectEl.value = String(raw);
  previewEl.innerHTML = `<h3>CARD #${raw}</h3>${cardHtml(raw, drawnNumbers, true)}`;

  const maxAllowed = getMaxCardsForCurrentPlayers();
  const alreadyMine = myCards.includes(raw);
  const takenByOther = otherCards.has(raw);
  const canAdd = !gameRunning && !alreadyMine && !takenByOther && myCards.length < maxAllowed;

  if (statusEl) {
    if (alreadyMine) statusEl.textContent = "Status: Already in your selected cards.";
    else if (takenByOther) statusEl.textContent = "Status: Currently taken by another player.";
    else if (gameRunning) statusEl.textContent = "Status: Available (game in progress, cannot add right now).";
    else if (myCards.length >= maxAllowed) statusEl.textContent = `Status: Limit of ${maxAllowed} cards per game reached.`;
    else statusEl.textContent = "Status: Available to select.";
  }
  if (addBtn) addBtn.disabled = !canAdd;
}

function addViewedCard() {
  const numInput = document.getElementById("viewCardNumberInput");
  if (!numInput) return;
  addCard(Number(numInput.value));
  renderCardViewer();
}

function addCard(number = null) {
  if (!getAccount()) return openAccount();
  if (gameRunning) {
    showNotice("You cannot change cards while a game is running.");
    return;
  }

  const inputEl = document.getElementById("cardInput");
  const n = Number(number ?? (inputEl ? inputEl.value : 0));
  const maxAllowed = getMaxCardsForCurrentPlayers();

  if (!Number.isInteger(n) || n < 1 || n > TOTAL_CARDS) {
    showNotice(`Enter a card number from 1 to ${TOTAL_CARDS}.`);
    return;
  }
  if (myCards.includes(n)) {
    showNotice(`Card #${n} is already selected.`);
    return;
  }
  if (myCards.length >= maxAllowed) {
    showNotice(`You can select at most ${maxAllowed} cards per game.`);
    return;
  }
  if (otherCards.has(n)) {
    showNotice(`Card #${n} is currently taken by another player.`);
    return;
  }

  myCards.push(n);
  cardBets[n] = Number(settings.bet) || GAME_CONFIG.defaultCardBet;
  if (inputEl && number === null) inputEl.value = "";

  rebuildOtherCardsSet();
  broadcastMySelectedCards("cards_update");
  renderBoard();
  renderMyCards();
  updateStats();
}

function removeCard(n) {
  if (gameRunning) return;
  myCards = myCards.filter(x => x !== n);
  delete cardBets[n];
  rebuildOtherCardsSet();
  broadcastMySelectedCards("cards_update");
  renderBoard();
  renderMyCards();
  updateStats();
}

function removeLastCard() {
  if (myCards.length) removeCard(myCards[myCards.length - 1]);
}

function renderBoard() {
  const board = document.getElementById("board");
  if (!board) return;

  if (board.children.length !== TOTAL_CARDS) {
    let html = "";
    for (let i = 1; i <= TOTAL_CARDS; i++) {
      html += `<button type="button" class="tile" data-card-no="${i}" onclick="addCard(${i})">${i}</button>`;
    }
    board.innerHTML = html;
  }

  const tiles = board.children;
  for (let i = 0; i < TOTAL_CARDS; i++) {
    const cardNo = i + 1;
    const tile = tiles[i];
    if (!tile) continue;
    const selected = myCards.includes(cardNo);
    const takenByOther = !selected && otherCards.has(cardNo);
    tile.classList.toggle("selected", selected);
    tile.classList.toggle("other-selected", takenByOther);
    tile.disabled = Boolean(takenByOther || gameRunning);
  }

  const statusEl = document.getElementById("boardStatus");
  if (statusEl) statusEl.textContent = `${Math.max(0, TOTAL_CARDS - otherCards.size)} available`;
}

function renderMyCards() {
  const box = document.getElementById("myCards");
  if (!box) return;

  const maxAllowed = getMaxCardsForCurrentPlayers();
  const slotCount = Math.max(maxAllowed, myCards.length);
  const slots = [];

  for (let i = 0; i < slotCount; i++) {
    const n = myCards[i];
    if (n !== undefined) {
      const currentBet = cardBets[n] ?? settings.bet ?? GAME_CONFIG.defaultCardBet;
      slots.push(`
        <div class="card-box">
          <div class="card-top">
            <strong>CARD #${n}</strong>
            <button type="button" class="remove" onclick="removeCard(${n})" aria-label="Remove card ${n}">×</button>
          </div>
          ${cardHtml(n, drawnNumbers)}
          <div class="bet-row">
            <label for="betInput_${n}">BET</label>
            <input id="betInput_${n}" type="number" min="1" step="1" value="${currentBet}"
              ${gameRunning ? "disabled" : ""}
              oninput="previewCardBet(${n}, this.value)"
              onchange="setCardBet(${n}, this.value)">
          </div>
        </div>
      `);
    } else if (i < maxAllowed) {
      slots.push(`<div class="card-box empty-slot"><span>SLOT ${i + 1} · EMPTY</span></div>`);
    }
  }

  box.innerHTML = slots.length ? slots.join("") : '<div class="empty">Choose a card to join.</div>';

  const total = myCards.reduce((s, n) => s + Number(cardBets[n] || 0), 0);
  const betTotalEl = document.getElementById("betTotal");
  if (betTotalEl) betTotalEl.textContent = "Bet: " + formatCurrency(total);
}

function previewCardBet(n, value) {
  const amount = Math.floor(Number(value));
  if (!Number.isSafeInteger(amount) || amount < 1) return;
  cardBets[n] = amount;
  const total = myCards.reduce((s, cardId) => s + Number(cardBets[cardId] || 0), 0);
  const betTotalEl = document.getElementById("betTotal");
  if (betTotalEl) betTotalEl.textContent = "Bet: " + formatCurrency(total);
  updateStats();
  scheduleRemoteBetBroadcast();
}

function setCardBet(n, value) {
  const amount = Math.floor(Number(value));
  if (!Number.isSafeInteger(amount) || amount < 1) {
    showNotice("Enter a valid bet of at least 1 BIRR.");
    cardBets[n] = Number(settings.bet) || GAME_CONFIG.defaultCardBet;
    renderMyCards();
    updateStats();
    scheduleRemoteBetBroadcast();
    return;
  }
  cardBets[n] = amount;
  renderMyCards();
  updateStats();
  scheduleRemoteBetBroadcast();
}

function getRemotePlayersPoolTotal() {
  const fallbackBet = Math.max(1, Number(settings.bet ?? GAME_CONFIG.defaultCardBet) || 1);
  let total = 0;

  for (const [pid, cardSet] of remotePlayerCardsMap.entries()) {
    if (!cardSet || cardSet.size === 0) continue;
    const betMap = remotePlayerBetsMap.get(pid);
    for (const cardNo of cardSet) {
      const bet = betMap?.get(cardNo);
      total += Math.max(1, Number(bet) || fallbackBet);
    }
  }

  return total;
}

function updateStats() {
  if (finishedRoundNumber !== gameNumber) ensureOtherPlayerCardsForRound(gameNumber);

  const otherCount = otherPlayerCards.length;
  const remoteCardCount = Array.from(remotePlayerCardsMap.values())
    .reduce((sum, set) => sum + (set ? set.size : 0), 0);
  const totalActiveCards = myCards.length + otherCount + remoteCardCount;
  const maxAllowed = getMaxCardsForCurrentPlayers();

  const limitLabelEl = document.getElementById("cardLimitLabel");
  if (limitLabelEl) limitLabelEl.textContent = `Max ${maxAllowed} / game`;

  const myCardCountEl = document.getElementById("myCardCount");
  if (myCardCountEl) myCardCountEl.textContent = `${myCards.length} / ${maxAllowed} (${totalActiveCards} total)`;

  const payoutLabelEl = document.getElementById("payoutStatLabel");
  if (payoutLabelEl && typeof UI_CONFIG !== "undefined") payoutLabelEl.textContent = UI_CONFIG.payoutStatLabel;

  const payoutEl = document.getElementById("payoutDisplay");
  if (payoutEl) {
    const userBets = myCards.reduce((sum, cardNo) => sum + Number(cardBets[cardNo] || 0), 0);
    const remotePlayerBets = getRemotePlayersPoolTotal();
    const simulatedOtherBets = otherCount * (Number(settings.otherPlayerBet ?? GAME_CONFIG.otherPlayerBet) || 0);
    const winPct = Number(settings.winnerPercent) || GAME_CONFIG.winnerPercent;
    const totalPool = userBets + remotePlayerBets + simulatedOtherBets;
    payoutEl.textContent = formatCurrency(Math.floor((totalPool * winPct) / 100));
  }
}

function stopOtherPlayers() {
  otherPlayerPickTimers.forEach(t => clearTimeout(t));
  otherPlayerPickTimers = [];
}

function clearAllRoomTimers() {
  stopOtherPlayers();
  clearLobbyTimers();
  clearInterval(roomTickInterval);
  clearInterval(countdownInterval);
  roomTickInterval = null;
  countdownInterval = null;
}

function stopLobby() {
  clearAllRoomTimers();
}

function setLiveAreaWaitingForNextGame() {
  const remainingSec = lobbyEndsAt ? Math.max(0, Math.ceil((lobbyEndsAt - Date.now()) / 1000)) : 0;
  renderCountdownUI(remainingSec, "WAITING", "NEXT GAME IN");
}

function resetDrawnNumbersDisplay() {
  const container = document.getElementById("drawnNumbers");
  const countEl = document.getElementById("drawCount");
  const mirrorEl = document.getElementById("drawCountMirror");
  if (container) container.innerHTML = '<span class="muted">Numbers will appear here.</span>';
  if (countEl) countEl.textContent = `0 / ${MAX_DRAWS_PER_GAME}`;
  if (mirrorEl) mirrorEl.textContent = `0 / ${MAX_DRAWS_PER_GAME}`;
}

function ensureLeaderDrawLoop() {
  if (!isCurrentUserLeader()) {
    if (roomDrawInterval) {
      clearInterval(roomDrawInterval);
      roomDrawInterval = null;
    }
    return;
  }

  if (!gameRunning || winnerFound || finishedRoundNumber === gameNumber) return;

  if (drawnNumbers.length >= MAX_DRAWS_PER_GAME) {
    if (typeof finishGame === "function") {
      void finishGame({ type: "none", card: null, winnerId: null, username: null });
    }
    return;
  }

  if (roomDrawInterval) return;

  const drawMs = Math.max(500, Number(settings.drawInterval) || GAME_CONFIG.drawIntervalMs);
  if (drawnNumbers.length === 0 && typeof drawNumber === "function") {
    drawNumber(false);
  }
  if (gameRunning && !winnerFound && !roomDrawInterval && typeof drawNumber === "function") {
    roomDrawInterval = setInterval(() => drawNumber(false), drawMs);
  }
}

function broadcastRoomStateSnapshot() {
  if (!isCurrentUserLeader()) return;
  broadcastArenaEvent("room_state", {
    leaderId: currentLeaderId,
    gameNumber,
    phase: liveRoomState.phase || (gameRunning ? "running" : "lobby"),
    lobbyEndsAt,
    drawnNumbers: [...drawnNumbers],
    activePool: Number(activePool) || 0,
    activeUserPool: Number(activeUserPool) || 0,
    activeOtherPool: Number(activeOtherPool) || 0,
    winner: liveRoomState.winner || null,
    record: liveRoomState.record || null
  });
}

function startCountdownPhase(targetGameNumber, durationSec = null, broadcast = false) {
  clearInterval(roomDrawInterval);
  clearInterval(drawInterval);
  clearTimeout(roomNextTimeout);
  clearTimeout(nextGameTimeout);
  clearTimeout(remoteBetBroadcastTimer);
  roomDrawInterval = null;
  drawInterval = null;
  roomNextTimeout = null;
  nextGameTimeout = null;
  remoteBetBroadcastTimer = null;

  gameNumber = Math.max(1, Number(targetGameNumber) || (Number(gameNumber) + 1));
  finishedRoundNumber = null;
  betDeductedRoundNumber = null;
  beginningGameInProgress = false;
  winnerFound = false;
  gameRunning = false;
  lastBroadcastDrawCount = 0;
  activePool = 0;
  activeUserPool = 0;
  activeOtherPool = 0;

  const sec = Math.max(1, Number(durationSec ?? settings.countdown ?? GAME_CONFIG.countdownSeconds));
  lobbyEndsAt = Date.now() + sec * 1000;
  localLobbyEndsAt = lobbyEndsAt;

  myCards = [];
  cardBets = {};
  remotePlayerCardsMap.clear();
  remotePlayerBetsMap.clear();
  otherPlayerCards = generateOtherPlayerCardsForRound(gameNumber);
  rebuildOtherCardsSet();
  globalDrawOrder = getGlobalRandomDrawOrder(gameNumber);
  drawnNumbers = [];
  drawnSet.clear();

  liveRoomState = { gameNumber, phase: "lobby", countdown: sec, drawnNumbers: [], winner: null, record: null };

  resetDrawnNumbersDisplay();
  const ballEl = document.getElementById("currentBall");
  const currentLabelEl = document.getElementById("currentLabel");
  if (ballEl) ballEl.textContent = "--";
  if (currentLabelEl) currentLabelEl.textContent = "Waiting for game";

  renderBoard();
  renderMyCards();
  updateStats();
  void loadRemoteCardsForRound(gameNumber);
  broadcastMySelectedCards("cards_update");
  renderCountdownUI(sec, "WAITING", "NEXT GAME IN");

  if (broadcast && isCurrentUserLeader()) {
    broadcastArenaEvent("next_round", { leaderId: currentLeaderId, gameNumber, lobbyEndsAt });
  }
}