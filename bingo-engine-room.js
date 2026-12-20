"use strict";

let winnerModalAutoCloseTimer = null;

function clearWinnerModalAutoClose() {
  if (winnerModalAutoCloseTimer) {
    clearTimeout(winnerModalAutoCloseTimer);
    winnerModalAutoCloseTimer = null;
  }
}

function scheduleWinnerModalAutoClose(delayMs = 5000) {
  clearWinnerModalAutoClose();
  winnerModalAutoCloseTimer = setTimeout(() => {
    winnerModalAutoCloseTimer = null;
    const bg = document.getElementById("winnerModal");
    if (bg && bg.classList.contains("show")) {
      closeModal("winnerModal");
    }
  }, delayMs);
}

async function startNextRound(nextRoundNum = null, shouldBroadcast = false) {
  clearWinnerModalAutoClose();
  closeModal("winnerModal");
  startCountdownPhase(Number(nextRoundNum) || (Number(gameNumber) + 1), settings.countdown, shouldBroadcast);
}

function applyRemoteBallDraw(payload) {
  if (!payload || Number(payload.gameNumber) !== Number(gameNumber)) return;
  if (winnerFound || finishedRoundNumber === gameNumber) return;
  const ball = Number(payload.ball);
  if (!ball || drawnSet.has(ball)) return;

  gameRunning = true;
  drawnSet.add(ball);
  drawnNumbers.push(ball);
  liveRoomState.phase = "running";
  liveRoomState.drawnNumbers = [...drawnNumbers];
  renderDrawnBallUI(ball, Boolean(payload.silent));
}

function renderDrawnBallUI(n, silent = false) {
  const formattedBall = formatBingoBall(n);
  const ballEl = document.getElementById("currentBall");
  const currentLabelEl = document.getElementById("currentLabel");
  const countEl = document.getElementById("drawCount");
  const mirrorEl = document.getElementById("drawCountMirror");
  const drawnContainer = document.getElementById("drawnNumbers");

  if (ballEl) ballEl.textContent = formattedBall;
  if (currentLabelEl) currentLabelEl.textContent = "Called " + formattedBall;
  if (!silent) {
    playBallDrawSound();
    speakBingoBall(n);
  }
  if (countEl) countEl.textContent = `${drawnNumbers.length} / ${MAX_DRAWS_PER_GAME}`;
  if (mirrorEl) mirrorEl.textContent = `${drawnNumbers.length} / ${MAX_DRAWS_PER_GAME}`;

  if (drawnContainer) {
    drawnContainer.innerHTML = drawnNumbers.map((v, i) =>
      `<span class="ball ${i === drawnNumbers.length - 1 ? "latest" : ""}">${formatBingoBall(v)}</span>`
    ).join("");
    drawnContainer.scrollLeft = drawnContainer.scrollWidth;
  }

  renderCountdownUI(0, "GAME RUNNING", "LIVE");
  const countDisplayEl = document.getElementById("countdown");
  if (countDisplayEl) countDisplayEl.textContent = "LIVE";
  renderMyCards();
}

function applyRemoteRoomState(payload) {
  if (!payload || !payload.gameNumber) return;
  if (payload.leaderId) currentLeaderId = String(payload.leaderId);

  const remoteRound = Number(payload.gameNumber);
  if (remoteRound > Number(gameNumber)) {
    clearWinnerModalAutoClose();
    closeModal("winnerModal");
    startCountdownPhase(remoteRound, settings.countdown, false);
  }
  if (payload.lobbyEndsAt) {
    lobbyEndsAt = Number(payload.lobbyEndsAt);
    localLobbyEndsAt = lobbyEndsAt;
  }
  if (Number.isFinite(Number(payload.activePool))) activePool = Number(payload.activePool);
  if (Number.isFinite(Number(payload.activeUserPool))) activeUserPool = Number(payload.activeUserPool);
  if (Number.isFinite(Number(payload.activeOtherPool))) activeOtherPool = Number(payload.activeOtherPool);

  if (payload.phase === "running" && Array.isArray(payload.drawnNumbers)) {
    gameRunning = true;
    winnerFound = false;
    drawnNumbers = [];
    drawnSet.clear();
    for (const v of payload.drawnNumbers) {
      const n = Number(v);
      if (n && !drawnSet.has(n)) {
        drawnSet.add(n);
        drawnNumbers.push(n);
      }
    }
    liveRoomState.phase = "running";
    liveRoomState.drawnNumbers = [...drawnNumbers];
    if (drawnNumbers.length) renderDrawnBallUI(drawnNumbers[drawnNumbers.length - 1], true);
    ensureLeaderDrawLoop();
  } else if (payload.phase === "lobby") {
    const remSec = lobbyEndsAt ? Math.max(0, Math.ceil((lobbyEndsAt - Date.now()) / 1000)) : settings.countdown;
    renderCountdownUI(remSec, "WAITING", "NEXT GAME IN");
  }
}

function connectSharedArenaRoom() {
  if (!db) return;

  const playerId = getSelfPlayerId() || `GUEST-${Math.random().toString(36).slice(2, 8)}`;
  if (arenaRoomChannel && typeof db.removeChannel === "function") {
    db.removeChannel(arenaRoomChannel);
  }

  arenaRoomSubscribed = false;
  remotePlayerCardsMap.clear();
  remotePlayerBetsMap.clear();

  const channel = db.channel("bingo-live-arena", {
    config: { presence: { key: playerId }, broadcast: { self: false } }
  });

  channel
    .on("presence", { event: "sync" }, () => {
      electRoomLeader();
      syncPresenceCardsToBoard();
      updateStats();
      ensureLeaderDrawLoop();
    })
    .on("presence", { event: "leave" }, () => {
      electRoomLeader();
      syncPresenceCardsToBoard();
      updateStats();
      ensureLeaderDrawLoop();
    })
    .on("broadcast", { event: "room_state" }, ({ payload }) => applyRemoteRoomState(payload))
    .on("broadcast", { event: "card_selection" }, ({ payload }) => applyRemotePlayerSelection(payload))
    .on("broadcast", { event: "ball_drawn" }, ({ payload }) => applyRemoteBallDraw(payload))
    .on("broadcast", { event: "round_finished" }, async ({ payload }) => {
      if (!payload || Number(payload.gameNumber) !== Number(gameNumber)) return;
      await handleSharedRoundFinished(payload.winner, payload.record, false);
    })
    .on("broadcast", { event: "next_round" }, async ({ payload }) => {
      if (!payload || !payload.gameNumber) return;
      if (payload.leaderId) currentLeaderId = String(payload.leaderId);
      const incomingRound = Number(payload.gameNumber);
      if (incomingRound <= Number(gameNumber) && !winnerFound) return;
      const remSec = payload.lobbyEndsAt
        ? Math.max(1, Math.ceil((Number(payload.lobbyEndsAt) - Date.now()) / 1000))
        : settings.countdown;
      clearWinnerModalAutoClose();
      closeModal("winnerModal");
      startCountdownPhase(incomingRound, remSec, false);
    })
    .subscribe(async status => {
      if (status === "SUBSCRIBED") {
        arenaRoomSubscribed = true;
        if (typeof channel.track === "function") {
          await channel.track({
            playerId,
            username: getAccount()?.username || playerId,
            gameNumber,
            cards: myCards,
            bets: getSerializedCardBets()
          });
        }
        electRoomLeader();
        await loadRemoteCardsForRound(gameNumber);
        ensureOtherPlayerCardsForRound(gameNumber);
        syncPresenceCardsToBoard();
        broadcastMySelectedCards("cards_update");
        ensureLeaderDrawLoop();
        void tickRoomLoop();
      }
    });

  arenaRoomChannel = channel;
}

async function tickRoomLoop() {
  if (clockSyncInFlight || roundTransitionLock || !getAccount()) return;
  clockSyncInFlight = true;

  try {
    electRoomLeader();
    if (gameRunning && !winnerFound) {
      ensureLeaderDrawLoop();
      return;
    }
    if (winnerFound) return;

    if (!lobbyEndsAt) {
      startCountdownPhase(gameNumber || 1, settings.countdown, isCurrentUserLeader());
      return;
    }

    const remainingSec = Math.max(0, Math.ceil((lobbyEndsAt - Date.now()) / 1000));
    renderCountdownUI(remainingSec, "WAITING", "NEXT GAME IN");

    if (remainingSec <= 0 && isCurrentUserLeader()) {
      roundTransitionLock = true;
      try {
        await beginGame();
        ensureLeaderDrawLoop();
      } finally {
        roundTransitionLock = false;
      }
    }
  } finally {
    clockSyncInFlight = false;
  }
}

async function syncToGlobalClock() {
  await tickRoomLoop();
}

async function beginGame() {
  if (
    gameRunning ||
    beginningGameInProgress ||
    winnerFound ||
    finishedRoundNumber === gameNumber ||
    betDeductedRoundNumber === gameNumber
  ) return;

  const user = getAccount();
  if (!user) return openAccount();

  beginningGameInProgress = true;
  try {
    ensureOtherPlayerCardsForRound(gameNumber);
    const totalBet = myCards.reduce((s, n) => s + Number(cardBets[n] || 0), 0);
    if (totalBet > getAvailableBalance(user)) {
      myCards = [];
      cardBets = {};
      rebuildOtherCardsSet();
      renderBoard();
      renderMyCards();
      updateStats();
      showNotice("Insufficient balance for selected cards; spectating this round.");
      return;
    }

    const activeBet = totalBet;
    const remotePlayerBets = typeof getRemotePlayersPoolTotal === "function" ? getRemotePlayersPoolTotal() : 0;
    activeUserPool = activeBet;
    activeOtherPool =
      remotePlayerBets +
      otherPlayerCards.length * (Number(settings.otherPlayerBet ?? GAME_CONFIG.otherPlayerBet) || 0);
    activePool = activeUserPool + activeOtherPool;

    const prevBalance = Number(user.balance || 0);
    const prevBetTotal = Number(user.totalBetAmount || 0);
    const prevTx = Array.isArray(user.transactions) ? [...user.transactions] : [];

    if (activeBet > 0 && betDeductedRoundNumber !== gameNumber) {
      user.balance = Math.max(0, prevBalance - activeBet);
      addCumulativeBetAmount(activeBet, user);
      addTransaction(user, "GAME BET", -activeBet, "Bets for game " + gameNumber);
      const synced = await syncUserWithSupabase(user);
      if (!synced) {
        user.balance = prevBalance;
        user.totalBetAmount = prevBetTotal;
        user.transactions = prevTx;
        showNotice("Could not sync bet with server; spectating this round.");
        updateAccountUI();
        return;
      }
      betDeductedRoundNumber = gameNumber;
    }

    if (myCards.length > 0) {
      recordUserGamePlayed(user);
      await processPendingReferralBonus(user);
      await syncUserWithSupabase(user);
    }

    updateAccountUI();

    if (winnerFound || finishedRoundNumber === gameNumber) {
      gameRunning = false;
      setLiveAreaWaitingForNextGame();
      return;
    }

    gameRunning = true;
    winnerFound = false;
    liveRoomState = { gameNumber, phase: "running", countdown: 0, drawnNumbers: [...drawnNumbers], winner: null, record: null };

    renderCountdownUI(0, "GAME RUNNING", "LIVE");
    const countEl = document.getElementById("countdown");
    if (countEl) countEl.textContent = "LIVE";

    if (!drawnNumbers.length) {
      const ballEl = document.getElementById("currentBall");
      const currentLabelEl = document.getElementById("currentLabel");
      if (ballEl) ballEl.textContent = "--";
      if (currentLabelEl) currentLabelEl.textContent = "Waiting for first number";
      resetDrawnNumbersDisplay();
    }

    renderMyCards();
    renderBoard();
    broadcastRoomStateSnapshot();
  } finally {
    beginningGameInProgress = false;
  }
}

function drawNumber(silent = false) {
  if (!isCurrentUserLeader()) return;
  if (!gameRunning || winnerFound || finishedRoundNumber === gameNumber || drawnNumbers.length >= MAX_DRAWS_PER_GAME) {
    clearInterval(roomDrawInterval);
    clearInterval(drawInterval);
    roomDrawInterval = null;
    drawInterval = null;
    return;
  }

  if (!globalDrawOrder.length) globalDrawOrder = getGlobalRandomDrawOrder(gameNumber);
  const n = globalDrawOrder[drawnNumbers.length];
  if (!n || drawnSet.has(n)) return;

  drawnSet.add(n);
  drawnNumbers.push(n);
  liveRoomState.drawnNumbers = [...drawnNumbers];
  renderDrawnBallUI(n, silent);

  if (drawnNumbers.length > lastBroadcastDrawCount) {
    lastBroadcastDrawCount = drawnNumbers.length;
    broadcastArenaEvent("ball_drawn", { leaderId: currentLeaderId, gameNumber, ball: n, drawIndex: drawnNumbers.length, silent });
  }

  const userWinners = myCards.filter(card => hasBingo(card, drawnNumbers));
  if (userWinners.length > 0) {
    const rand = mulberry32((gameNumber * 7919) + drawnNumbers.length);
    return finishGame({ type: "user", card: userWinners[Math.floor(rand() * userWinners.length)], winnerId: getSelfPlayerId(), username: getAccount()?.username || null });
  }

  const otherWinners = otherPlayerCards.filter(card => hasBingo(card, drawnNumbers));
  if (otherWinners.length > 0) {
    const rand = mulberry32((gameNumber * 104729) + drawnNumbers.length);
    return finishGame({ type: "other", card: otherWinners[Math.floor(rand() * otherWinners.length)], winnerId: "other", username: "other" });
  }

  if (drawnNumbers.length >= MAX_DRAWS_PER_GAME) {
    finishGame({ type: "none", card: null, winnerId: null, username: null });
  }
}

async function finishGame(winner) {
  if (!isCurrentUserLeader() || !gameRunning || winnerFound || finishedRoundNumber === gameNumber) return;

  gameRunning = false;
  winnerFound = true;
  finishedRoundNumber = gameNumber;
  clearInterval(roomDrawInterval);
  clearInterval(drawInterval);
  roomDrawInterval = null;
  drawInterval = null;

  const total = activePool;
  const prize = Math.floor(total * (Number(settings.winnerPercent) || GAME_CONFIG.winnerPercent) / 100);
  const houseCut = total - prize;

  const record = {
    gameNumber,
    drawnNumbers: [...drawnNumbers],
    winnerType: winner.type,
    winnerCard: winner.card,
    totalPool: total,
    prize,
    houseCut,
    date: new Date().toISOString(),
    username: winner.type === "other" ? "other" : (winner.username || (winner.type === "user" ? getAccount()?.username : null)),
    winnerId: winner.winnerId || (winner.type === "user" ? getSelfPlayerId() : null)
  };

  broadcastArenaEvent("round_finished", { leaderId: currentLeaderId, gameNumber, winner, record });
  await handleSharedRoundFinished(winner, record, true);
}

async function handleSharedRoundFinished(winner, record, persistToDb = false) {
  if (finishedRoundNumber === record.gameNumber && winnerFound && liveRoomState.phase === "finished") return;

  finishedRoundNumber = record.gameNumber;
  winnerFound = true;
  gameRunning = false;
  clearInterval(roomDrawInterval);
  clearInterval(drawInterval);
  roomDrawInterval = null;
  drawInterval = null;

  liveRoomState.phase = "finished";
  liveRoomState.winner = winner;
  liveRoomState.record = record;
  currentWinner = winner;
  previousGame = record;
  houseBalance += Number(record.houseCut || 0);

  const selfId = getSelfPlayerId();
  const isCurrentUserWinner =
    winner?.type === "user" &&
    (!winner.winnerId || String(winner.winnerId).toUpperCase() === String(selfId || "").toUpperCase());

  if (persistToDb) {
    try {
      const user = getAccount();
      if (isCurrentUserWinner && user) {
        user.balance = Number(user.balance || 0) + Number(record.prize || 0);
        addTransaction(user, "GAME WIN", Number(record.prize || 0), "Won game " + record.gameNumber);
      }
      if (user) await syncUserWithSupabase(user);
      await saveGameRecordToSupabase(record);
      await loadGameHistoryFromSupabase(20);
    } catch (err) {
      console.warn("Error persisting finished round:", err);
    }
  }

  updateAccountUI();
  renderMyCards();

  const detailsEl = document.getElementById("winnerDetails");
  const winnerTitle = isCurrentUserWinner
    ? "YOU WON!"
    : (winner?.type === "other" || winner?.type === "simulated")
      ? "OTHER PLAYER WON"
      : (winner?.type === "user")
        ? (record.username ? `${record.username} WON` : "OTHER PLAYER WON")
        : "NO WINNER";

  if (detailsEl) {
    detailsEl.innerHTML = `
      <div class="winner-card">
        <p><strong>${safe(winnerTitle)}</strong></p>
        <p>Game number: ${safe(record.gameNumber)}</p>
        <p>Winning card: ${record.winnerCard ? "#" + safe(record.winnerCard) : "None"}</p>
        <p>Total pool: ${formatCurrency(record.totalPool)}</p>
        <p>Prize: ${formatCurrency(record.prize)}</p>
        <p>House share: ${formatCurrency(record.houseCut)}</p>
      </div>
      ${winningCardBlock(record.winnerCard, record.drawnNumbers, "WINNING CARD")}
      <p>Numbers drawn (${record.drawnNumbers.length} / ${MAX_DRAWS_PER_GAME}): ${safe(record.drawnNumbers.map(formatBingoBall).join(", "))}</p>`;
  }

  const hasOutcome = winner?.type === "user" || winner?.type === "other" || winner?.type === "simulated";
  if (typeof applyWinnerModalTheme === "function") {
    applyWinnerModalTheme(!hasOutcome ? "none" : (isCurrentUserWinner ? "win" : "loss"));
  }
  openModal("winnerModal");
  scheduleWinnerModalAutoClose(5000);
  startCountdownPhase(Number(record.gameNumber) + 1, settings.countdown, isCurrentUserLeader());
}

function beginLobby() {
  if (!getAccount()) {
    const statusEl = document.getElementById("gameStatus");
    const countEl = document.getElementById("countdown");
    if (statusEl) statusEl.textContent = "TELEGRAM ONLY";
    if (countEl) countEl.textContent = "--";
    return;
  }

  if (!arenaRoomChannel) connectSharedArenaRoom();
  clearAllRoomTimers();
  electRoomLeader();

  if (!lobbyEndsAt) startCountdownPhase(gameNumber || 1, settings.countdown, false);
  else void tickRoomLoop();

  lobbyTickInterval = setInterval(() => void tickRoomLoop(), 500);
  leaderHeartbeatInterval = setInterval(() => {
    if (isCurrentUserLeader()) broadcastRoomStateSnapshot();
  }, 2000);
}