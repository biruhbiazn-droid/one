"use strict";

let pendingTelegramOnboarding = null;
let syncRequestsPromise = null;
let requestsLoading = false;
let requestsError = "";

async function hashPassword(plainPassword) {
  const text = String(plainPassword || "");
  if (typeof crypto === "undefined" || !crypto.subtle || typeof TextEncoder === "undefined") {
    return "";
  }
  const bytes = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest("SHA-256", bytes); // Web Crypto SubtleCrypto SHA-256 digest
  return Array.from(new Uint8Array(digest))
    .map(b => b.toString(16).padStart(2, "0"))
    .join("");
}

function clearAccountLocalStorage(user) {
  if (typeof window === "undefined" || !window.localStorage) return;

  const markers = [user?.uniqueId, user?.telegramId, user?.username, user?.accountKey]
    .map(v => String(v || "").trim().toLowerCase())
    .filter(Boolean);

  const keysToRemove = [];
  for (let i = 0; i < window.localStorage.length; i++) {
    const key = window.localStorage.key(i);
    if (!key || key === THEME_STORAGE_KEY) continue;
    const lowerKey = key.toLowerCase();
    const rawVal = String(window.localStorage.getItem(key) || "").toLowerCase();
    if (
      markers.some(m => lowerKey.includes(m) || rawVal.includes(m)) ||
      lowerKey.startsWith("bingo_") ||
      lowerKey.includes("referral") ||
      lowerKey.includes("wallet") ||
      lowerKey.includes("account")
    ) {
      keysToRemove.push(key);
    }
  }

  keysToRemove.forEach(k => window.localStorage.removeItem(k));
  window.sessionStorage?.clear();
}

async function finalizeNewTelegramRegistration(tg, referralCode = "") {
  const cleanRef = String(referralCode || "").trim().toUpperCase();
  const selfId = String(tg.uniqueId || "").trim().toUpperCase();
  let referrerCode = null;

  if (cleanRef) {
    if (cleanRef === selfId) {
      throw new Error("You cannot use your own Telegram ID as a referral code.");
    }
    const { data: refRow, error: refErr } = await db
      .from(TABLES.users)
      .select("unique_id")
      .eq("unique_id", cleanRef)
      .maybeSingle();
    if (refErr) throw new Error(`Could not verify referral ID: ${refErr.message}`);
    if (!refRow?.unique_id) throw new Error("Referral Player ID not found. Check the ID or click SKIP & START.");
    referrerCode = refRow.unique_id;
  }

  const newUser = normalizeUserRecord({
    telegramId: tg.telegramId,
    username: tg.username,
    uniqueId: tg.uniqueId,
    referredBy: referrerCode,
    referralBonusPaid: !referrerCode,
    referralRewardClaimed: !referrerCode,
    gamesPlayed: 0,
    totalBetAmount: 0,
    recentGameTimestamps: [],
    passwordHash: "",
    balance: STARTING_BALANCE,
    suspended: false,
    transactions: [],
    appliedRequestIds: []
  });

  addTransaction(newUser, "WELCOME BONUS", STARTING_BALANCE, "Starting virtual BIRR");
  const syncedUser = await syncUserWithSupabase(newUser);
  if (!syncedUser) throw new Error("Failed to create your account in Supabase.");

  activeAccount = syncedUser;
  updateHeaderReference(activeAccount.uniqueId);
  updateAccountUI();
  showNotice(
    `Welcome ${activeAccount.username}!` +
    (referrerCode ? ` Linked to referrer ${referrerCode} (+${formatCurrency(REFERRAL_BONUS)} bonus after ${REFERRAL_GAMES_REQUIRED} games).` : ""),
    5000
  );
  return activeAccount;
}

async function confirmNewAccountReferral(skip = false) {
  const msgEl = document.getElementById("referralPromptMessage");
  const inputEl = document.getElementById("newAccountReferralInput");
  const applyBtn = document.getElementById("applyReferralBtn");
  const skipBtn = document.getElementById("skipReferralBtn");

  if (!pendingTelegramOnboarding) {
    closeModal("referralPromptModal");
    return;
  }

  const { tg, resolve } = pendingTelegramOnboarding;
  const code = skip ? "" : (inputEl ? inputEl.value.trim().toUpperCase() : "");

  if (msgEl) msgEl.textContent = "";
  if (applyBtn) applyBtn.disabled = true;
  if (skipBtn) skipBtn.disabled = true;

  try {
    const user = await finalizeNewTelegramRegistration(tg, code);
    pendingTelegramOnboarding = null;
    closeModal("referralPromptModal");
    resolve({ ok: true, user, isNew: true });
  } catch (err) {
    if (msgEl) msgEl.textContent = err.message || "Could not create account.";
  } finally {
    if (applyBtn) applyBtn.disabled = false;
    if (skipBtn) skipBtn.disabled = false;
  }
}

function cancelReferralOnboarding() {
  if (!pendingTelegramOnboarding) {
    closeModal("referralPromptModal");
    return;
  }
  const { resolve } = pendingTelegramOnboarding;
  pendingTelegramOnboarding = null;
  closeModal("referralPromptModal");
  resolve({ ok: false, reason: "cancelled" });
}

function promptForReferralBeforeCreatingAccount(tg, prefillCode = "") {
  return new Promise(resolve => {
    pendingTelegramOnboarding = { tg, resolve };
    const inputEl = document.getElementById("newAccountReferralInput");
    const msgEl = document.getElementById("referralPromptMessage");
    if (inputEl) inputEl.value = prefillCode;
    if (msgEl) msgEl.textContent = "";
    openModal("referralPromptModal");
  });
}

async function ensureTelegramAccountAutoLogin() {
  const tg = getTelegramUserData();
  if (!tg) return { ok: false, reason: "not_telegram" };
  if (!db) return { ok: false, reason: "no_db" };

  try {
    let user = await fetchUserFromSupabase(tg.uniqueId);
    if (!user) {
      const startParam = String(window.Telegram?.WebApp?.initDataUnsafe?.start_param || "").trim().toUpperCase();
      const selfId = String(tg.uniqueId || "").trim().toUpperCase();
      const prefill = (startParam && startParam !== selfId) ? startParam : "";

      if (document.getElementById("referralPromptModal")) {
        return await promptForReferralBeforeCreatingAccount(tg, prefill);
      }
      user = await finalizeNewTelegramRegistration(tg, prefill);
      return { ok: true, user, isNew: true };
    }

    user = await syncUserWithSupabase(user);
    if (!user) return { ok: false, reason: "sync_failed" };
    if (user.suspended) {
      activeAccount = null;
      return { ok: false, reason: "suspended", user };
    }

    activeAccount = user;
    await processPendingReferralBonus(activeAccount);
    updateHeaderReference(activeAccount.uniqueId);
    updateAccountUI();
    return { ok: true, user: activeAccount, isNew: false };
  } catch (err) {
    console.error("Telegram auto-account check failed:", err);
    return { ok: false, reason: "error", error: err };
  }
}

async function openAccount() {
  openModal("accountModal");
  const msgEl = document.getElementById("accountMessage");
  const actionsEl = document.getElementById("loggedInActions");
  const titleEl = document.getElementById("accountTitle");
  const subtitleEl = document.getElementById("accountSubtitle");

  if (msgEl) msgEl.textContent = "";

  let u = getAccount();
  if (!u) {
    const authRes = await ensureTelegramAccountAutoLogin();
    u = authRes.user || getAccount();
  }

  if (u) {
    u = await syncUserWithSupabase(u);
    activeAccount = u;
    await processPendingReferralBonus(u);
    await syncApprovedRequests();

    const played = Number(u.gamesPlayed) || 0;
    const refStatus = u.referredBy
      ? (u.referralBonusPaid
          ? `Referral bonus paid (${played}/${REFERRAL_GAMES_REQUIRED} games)`
          : `Referral bonus pending: ${played}/${REFERRAL_GAMES_REQUIRED} games`)
      : "No referrer";

    if (titleEl) titleEl.textContent = "Your Account";
    if (subtitleEl) subtitleEl.textContent = "Connected automatically via Telegram.";
    if (actionsEl) actionsEl.classList.remove("hidden");

    const myIdEl = document.getElementById("myUniqueId");
    if (myIdEl) myIdEl.textContent = u.uniqueId;

    const detailsEl = document.getElementById("accountDetails");
    if (detailsEl) detailsEl.textContent = `Account: ${u.username} · Telegram ID: ${u.uniqueId} · ${refStatus}`;
    renderAccountDetails();
  } else {
    if (titleEl) titleEl.textContent = "Telegram Required";
    if (subtitleEl) subtitleEl.textContent = "";
    if (actionsEl) actionsEl.classList.add("hidden");
    if (msgEl) msgEl.textContent = "Please open this app inside Telegram to load your account automatically.";
  }
}

async function verifyAdminDeletePassword(plainPassword) {
  const input = String(plainPassword || "");
  if (!input) return false;
  const expectedHash = String(ADMIN_CONFIG?.deleteAccountPasswordSha256 || "").trim().toLowerCase();
  if (expectedHash) {
    const digest = await hashPassword(input);
    return Boolean(digest) && digest.toLowerCase() === expectedHash;
  }
  const expectedPlain = String(ADMIN_CONFIG?.deleteAccountPassword || "");
  return Boolean(expectedPlain) && input === expectedPlain;
}

function openDeleteAccountConfirm() {
  if (!getAccount()) return openAccount();
  const inputEl = document.getElementById("adminDeletePasswordInput");
  const msgEl = document.getElementById("deleteConfirmMessage");
  if (inputEl) inputEl.value = "";
  if (msgEl) msgEl.textContent = "";
  openModal("deleteConfirmModal");
}

async function confirmDeleteAccountWithAdmin() {
  const user = getAccount();
  const inputEl = document.getElementById("adminDeletePasswordInput");
  const msgEl = document.getElementById("deleteConfirmMessage");
  const confirmBtn = document.getElementById("confirmDeleteAccountBtn");

  if (!user) {
    closeModal("deleteConfirmModal");
    return openAccount();
  }

  if (!(await verifyAdminDeletePassword(inputEl ? inputEl.value : ""))) {
    if (msgEl) msgEl.textContent = "Invalid admin password.";
    return;
  }

  const uniqueId = user.uniqueId ? String(user.uniqueId).trim().toUpperCase() : "";
  const username = String(user.username || "").trim();
  if (confirmBtn) confirmBtn.disabled = true;

  try {
    if (!db) {
      if (msgEl) msgEl.textContent = "Database connection unavailable.";
      return;
    }

    const res = uniqueId
      ? await db.from(TABLES.users).delete().eq("unique_id", uniqueId)
      : await db.from(TABLES.users).delete().ilike("username", username);

    if (res.error) {
      if (msgEl) msgEl.textContent = `Could not delete account in database: ${res.error.message}`;
      return;
    }

    if (username) {
      await db.from(TABLES.requests).delete().ilike("username", username);
    }

    clearAccountLocalStorage(user);
    activeAccount = null;
    myCards = [];
    cardBets = {};
    appliedRequestIds = new Set();
    closeModal("deleteConfirmModal");
    closeModal("accountModal");

    try {
      const recreated = await ensureTelegramAccountAutoLogin();
      if (recreated.ok) {
        showNotice("Account deleted and recreated fresh from your Telegram ID.", 4500);
        if (typeof beginLobby === "function") beginLobby();
      }
    } catch (_) {
      showNotice("Account deleted. Reopen inside Telegram to recreate.", 5000);
    }
  } finally {
    if (confirmBtn) confirmBtn.disabled = false;
  }
}

function getMinWithdrawLimit() {
  return Math.max(1, Number(settings.minWithdrawAmount) || GAME_CONFIG.minWithdrawAmount || 200);
}

async function loadRemoteRequests(username = null) {
  if (!db) {
    moneyRequests = [];
    return moneyRequests;
  }
  if (requestsLoading) return moneyRequests;
  requestsLoading = true;

  try {
    let q = db.from(TABLES.requests).select("*").order("created_at", { ascending: false });
    if (username) q = q.ilike("username", String(username).trim());
    const { data, error } = await q;
    if (error) throw error;

    moneyRequests = (data || []).map(r => ({
      id: String(r.id),
      username: r.username,
      type: r.request_type,
      amount: Number(r.amount),
      note: r.note || "",
      status: r.status,
      createdAt: r.created_at,
      reviewedAt: r.reviewed_at
    }));
    requestsError = "";
  } catch (e) {
    requestsError = e.message || "Unable to load wallet requests.";
    console.warn("Unable to load wallet requests:", requestsError);
  } finally {
    requestsLoading = false;
  }
  return moneyRequests;
}

async function syncApprovedRequests() {
  if (syncRequestsPromise) return syncRequestsPromise;
  syncRequestsPromise = (async () => {
    const user = getAccount();
    if (!user || !db) return;
    await loadRemoteRequests(user.username);

    const appliedSet = new Set((user.appliedRequestIds || []).map(String));
    let changed = false;
    const target = String(user.username || "").trim().toLowerCase();

    for (const req of moneyRequests) {
      if (!req || req.status !== "approved") continue;
      if (String(req.username || "").trim().toLowerCase() !== target) continue;
      const reqId = String(req.id);
      if (appliedSet.has(reqId)) continue;

      const amt = Math.max(0, Number(req.amount || 0));
      if (amt > 0) {
        if (req.type === "deposit") {
          user.balance = Number(user.balance || 0) + amt;
          addTransaction(user, "DEPOSIT APPROVED", amt, req.note ? `Ref: ${req.note}` : "Deposit approved");
          changed = true;
        } else if (req.type === "withdraw") {
          user.balance = Math.max(0, Number(user.balance || 0) - amt);
          addTransaction(user, "WITHDRAW APPROVED", -amt, req.note ? `Ref: ${req.note}` : "Withdrawal approved");
          changed = true;
        }
      }
      appliedSet.add(reqId);
    }

    if (changed) {
      user.appliedRequestIds = [...appliedSet];
      const synced = await syncUserWithSupabase(user);
      if (synced) activeAccount = synced;
      updateAccountUI();
    }
  })().finally(() => {
    syncRequestsPromise = null;
  });
  return syncRequestsPromise;
}

function openMoneyRequest(type) {
  moneyRequestType = type === "withdraw" ? "withdraw" : "deposit";
  const setText = (id, t) => { const el = document.getElementById(id); if (el) el.textContent = t; };
  const setVal = (id, v) => { const el = document.getElementById(id); if (el) el.value = v; };

  setText("moneyRequestMessage", "");
  setVal("moneyRequestAmount", "");
  setVal("moneyRequestNote", "");

  if (moneyRequestType === "deposit") {
    setText("moneyRequestTitle", "Deposit Request");
    setText("moneyRequestDescription", `Send to ${DEPOSIT_ACCOUNT_NAME} (${DEPOSIT_ACCOUNT_NUMBER}), then submit your transaction reference.`);
    setText("moneyRequestAmountLabel", "Deposit Amount (BIRR)");
    setText("moneyRequestDetailLabel", "Transaction Number");
  } else {
    setText("moneyRequestTitle", "Withdraw Request");
    setText("moneyRequestDescription", `Minimum withdrawal is ${formatCurrency(getMinWithdrawLimit())}. Requested funds stay reserved while pending.`);
    setText("moneyRequestAmountLabel", "Withdraw Amount (BIRR)");
    setText("moneyRequestDetailLabel", "Payout Phone / Account");
  }
  openModal("moneyRequestModal");
}

async function submitMoneyRequest() {
  const user = getAccount();
  const msgEl = document.getElementById("moneyRequestMessage");
  const amtInputEl = document.getElementById("moneyRequestAmount");
  const noteInputEl = document.getElementById("moneyRequestNote");
  const submitBtn = document.getElementById("submitMoneyRequestButton");

  if (!user) return openAccount();
  if (!db) {
    if (msgEl) msgEl.textContent = "Database connection unavailable.";
    return;
  }

  const amount = Number(amtInputEl ? amtInputEl.value : 0);
  const note = noteInputEl ? noteInputEl.value.trim() : "";

  if (!Number.isSafeInteger(amount) || amount < 1) {
    if (msgEl) msgEl.textContent = "Enter a valid whole number amount.";
    return;
  }
  if (moneyRequestType === "withdraw") {
    const minLimit = getMinWithdrawLimit();
    if (amount < minLimit) {
      if (msgEl) msgEl.textContent = `Minimum withdrawal is ${formatCurrency(minLimit)}.`;
      return;
    }
    if (amount > getAvailableBalance(user)) {
      if (msgEl) msgEl.textContent = "Amount exceeds your available balance.";
      return;
    }
  }
  if (!note) {
    if (msgEl) {
      msgEl.textContent = moneyRequestType === "deposit"
        ? "Enter your transaction reference number."
        : "Enter your payout phone or account number.";
    }
    return;
  }

  if (submitBtn) submitBtn.disabled = true;
  try {
    const { error } = await db
      .from(TABLES.requests)
      .insert([{ username: user.username, request_type: moneyRequestType, amount, note, status: "pending" }])
      .select("*")
      .maybeSingle();

    if (error) {
      if (msgEl) msgEl.textContent = `Could not submit request: ${error.message}`;
      return;
    }
    await loadRemoteRequests(user.username);
    updateAccountUI();
    renderAccountDetails();
    closeModal("moneyRequestModal");
    showNotice(`${moneyRequestType === "deposit" ? "Deposit" : "Withdraw"} request submitted.`);
  } finally {
    if (submitBtn) submitBtn.disabled = false;
  }
}