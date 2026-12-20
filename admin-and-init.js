"use strict";

/* ==========================================================================
   BETTING INFO, HISTORY & APP INITIALIZATION
   ========================================================================== */

let arenaInitialized = false;
let arenaVisibilityBound = false;

function normalizeMaxCardsSetting(value) {
  const num = Number(value);
  if (!Number.isFinite(num) || num < 1) return null;
  return Math.floor(num);
}

function applyWinnerModalTheme(outcome) {
  const modalEl = document.querySelector("#winnerModal .modal");
  if (!modalEl) return;
  modalEl.classList.remove("winner-modal-win", "winner-modal-loss");
  if (outcome === "win") {
    modalEl.classList.add("winner-modal-win");
  } else if (outcome === "loss") {
    modalEl.classList.add("winner-modal-loss");
  }
}

function openBettingInfo() {
  const defaultBet = Number(settings?.bet) || GAME_CONFIG.defaultCardBet;
  const otherBet = Number(settings?.otherPlayerBet) || GAME_CONFIG.otherPlayerBet;
  const winPct = Number(settings?.winnerPercent) || GAME_CONFIG.winnerPercent;
  const maxAllowed = typeof getMaxCardsForCurrentPlayers === "function"
    ? getMaxCardsForCurrentPlayers()
    : 3;

  showNotice(
    `Bet: ${formatCurrency(defaultBet)}/card · Your limit: ${maxAllowed} cards/game · Winner pool: ${winPct}% · Bot bet: ${formatCurrency(otherBet)}`,
    5500
  );
}

function renderWinnerModalRecord(record, winner = null) {
  if (!record) return false;

  const detailsEl = document.getElementById("winnerDetails");
  if (!detailsEl) return false;

  const selfId = typeof getSelfPlayerId === "function" ? getSelfPlayerId() : "";
  const isCurrentUserWinner =
    winner?.type === "user" &&
    (!winner.winnerId || String(winner.winnerId).toUpperCase() === String(selfId || "").toUpperCase());

  const hasOutcome =
    record.winnerType === "user" ||
    record.winnerType === "other" ||
    record.winnerType === "simulated";
  applyWinnerModalTheme(!hasOutcome ? "none" : (isCurrentUserWinner ? "win" : "loss"));

  const winnerTitle = isCurrentUserWinner
    ? "YOU WON!"
    : (record.winnerType === "other" || record.winnerType === "simulated")
      ? "OTHER PLAYER WON"
      : (record.winnerType === "user")
        ? (record.username ? `${record.username} WON` : "OTHER PLAYER WON")
        : "NO WINNER";

  const drawnList = Array.isArray(record.drawnNumbers) ? record.drawnNumbers : [];

  detailsEl.innerHTML = `
    <div class="winner-card">
      <p><strong>${safe(winnerTitle)}</strong></p>
      <p>Game number: ${safe(record.gameNumber)}</p>
      <p>Winning card: ${record.winnerCard ? "#" + safe(record.winnerCard) : "None"}</p>
      <p>Total pool: ${formatCurrency(record.totalPool)}</p>
      <p>Prize: ${formatCurrency(record.prize)}</p>
      <p>House share: ${formatCurrency(record.houseCut)}</p>
    </div>
    ${winningCardBlock(record.winnerCard, drawnList, "WINNING CARD")}
    <p>Numbers drawn (${drawnList.length} / ${MAX_DRAWS_PER_GAME}): ${safe(drawnList.map(formatBingoBall).join(", "))}</p>
  `;
  return true;
}

function showPreviousGame() {
  const record = previousGame || gameHistory[0] || null;
  if (!record) {
    showNotice("No finished game recorded yet.");
    return;
  }

  renderWinnerModalRecord(record, currentWinner);
  openModal("winnerModal");
  if (typeof scheduleWinnerModalAutoClose === "function") {
    scheduleWinnerModalAutoClose(5000);
  }
}

function showHistory() {
  const box = document.getElementById("historyDetails");
  if (box) {
    const items = Array.isArray(gameHistory) ? gameHistory : [];
    box.innerHTML = items.length
      ? items.map(g => {
          const winnerLabel = g.username || g.winnerType || "none";
          const cardLabel = g.winnerCard ? `Card #${safe(g.winnerCard)}` : "No card";
          const dateLabel = g.date ? new Date(g.date).toLocaleString() : "";
          return `
            <div class="history-item">
              <strong>Game #${safe(g.gameNumber)}</strong> · Winner: <strong>${safe(winnerLabel)}</strong> (${cardLabel})
              <div class="muted">Pool: ${formatCurrency(g.totalPool)} · Prize: ${formatCurrency(g.prize)} · House: ${formatCurrency(g.houseCut)}</div>
              ${dateLabel ? `<div class="muted">${safe(dateLabel)}</div>` : ""}
            </div>
          `;
        }).join("")
      : '<div class="empty">No game history yet.</div>';
  }
  openModal("historyModal");
}

async function loadSettingsFromSupabase() {
  if (!db) return settings;

  try {
    const { data, error } = await db
      .from(TABLES.settings)
      .select("*")
      .limit(1)
      .maybeSingle();

    if (error || !data) return settings;

    const configuredMaxCards = normalizeMaxCardsSetting(
      data.max_cards_per_player ?? data.maxCardsPerPlayer ?? settings.maxCardsPerPlayer
    );

    settings = {
      ...DEFAULT_SETTINGS,
      ...settings,
      countdown: Number(data.countdown ?? data.countdown_seconds ?? settings.countdown) || GAME_CONFIG.countdownSeconds,
      drawInterval: Number(data.draw_interval ?? data.draw_interval_ms ?? settings.drawInterval) || GAME_CONFIG.drawIntervalMs,
      bet: Number(data.bet ?? data.default_card_bet ?? settings.bet) || GAME_CONFIG.defaultCardBet,
      otherPlayerBet: Number(data.other_player_bet ?? settings.otherPlayerBet) || GAME_CONFIG.otherPlayerBet,
      winnerPercent: Number(data.winner_percent ?? settings.winnerPercent) || GAME_CONFIG.winnerPercent,
      minWithdrawAmount: Number(data.min_withdraw_amount ?? settings.minWithdrawAmount ?? 200) || 200,
      maxCardsPerPlayer: configuredMaxCards
    };
  } catch (err) {
    console.warn("Failed to load settings from Supabase:", err);
  }

  return settings;
}

async function leaveSharedArenaRoom() {
  const ch = arenaRoomChannel;
  arenaRoomSubscribed = false;
  if (!ch) return;
  try {
    if (typeof ch.untrack === "function") await ch.untrack();
  } catch (_) {}
  try {
    if (db && typeof db.removeChannel === "function") db.removeChannel(ch);
  } catch (_) {}
}

function bindModalDismissHandlers() {
  document.querySelectorAll(".modal-bg").forEach(bg => {
    if (bg.dataset.dismissBound === "1") return;
    bg.dataset.dismissBound = "1";

    bg.addEventListener("click", event => {
      if (event.target !== bg) return;
      if (bg.id === "referralPromptModal") {
        cancelReferralOnboarding();
        return;
      }
      if (bg.id === "winnerModal" && typeof clearWinnerModalAutoClose === "function") {
        clearWinnerModalAutoClose();
      }
      bg.classList.remove("show");
    });
  });

  if (!arenaVisibilityBound) {
    arenaVisibilityBound = true;

    document.addEventListener("keydown", event => {
      if (event.key !== "Escape") return;
      const openModals = Array.from(document.querySelectorAll(".modal-bg.show"));
      const topModal = openModals[openModals.length - 1];
      if (!topModal) return;

      if (topModal.id === "referralPromptModal") {
        cancelReferralOnboarding();
      } else {
        if (topModal.id === "winnerModal" && typeof clearWinnerModalAutoClose === "function") {
          clearWinnerModalAutoClose();
        }
        topModal.classList.remove("show");
      }
    });

    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible" && getAccount()) {
        void syncApprovedRequests();
        void tickRoomLoop();
      }
    });

    window.addEventListener("pagehide", () => {
      void leaveSharedArenaRoom();
    });
    window.addEventListener("beforeunload", () => {
      void leaveSharedArenaRoom();
    });
  }
}

async function initBingoArena() {
  if (arenaInitialized) return;
  arenaInitialized = true;

  const tg = window.Telegram && window.Telegram.WebApp;
  if (tg) {
    try {
      if (typeof tg.ready === "function") tg.ready();
      if (typeof tg.expand === "function") tg.expand();
      if (typeof tg.disableVerticalSwipes === "function") tg.disableVerticalSwipes();
    } catch (_) {}
  }

  const savedTheme = loadSavedTheme();
  applyTheme(savedTheme || THEME_CFG);

  bindModalDismissHandlers();
  populateViewCardSelect();
  updateHeaderReference();
  updateAccountUI();
  renderBoard();
  renderMyCards();
  resetDrawnNumbersDisplay();

  await loadSettingsFromSupabase();
  if (typeof loadRemoteConfigFromApi === "function") {
    await loadRemoteConfigFromApi();
  }

  gameNumber = await loadGameNumber();
  renderCountdownUI(settings.countdown, "WAITING", "NEXT GAME IN");

  const authResult = await ensureTelegramAccountAutoLogin();
  const user = getAccount();

  if (!user) {
    const statusEl = document.getElementById("gameStatus");
    const countEl = document.getElementById("countdown");
    if (statusEl) statusEl.textContent = authResult?.reason === "suspended" ? "SUSPENDED" : "TELEGRAM ONLY";
    if (countEl) countEl.textContent = "--";
    if (authResult?.reason === "suspended") {
      showNotice("This account is currently suspended.", 6000);
    }
    return;
  }

  await syncApprovedRequests();
  await loadGameHistoryFromSupabase(20);
  updateAccountUI();

  if (!lobbyEndsAt) {
    startCountdownPhase(gameNumber || 1, settings.countdown, false);
  }
  beginLobby();
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", () => {
    void initBingoArena();
  });
} else {
  void initBingoArena();
}