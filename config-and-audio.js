"use strict";

/* ==========================================================================
   CONFIGURATION, CONSTANTS, SUPABASE CLIENT, API & AUDIO
   ========================================================================== */

const SUPABASE_URL = "https://eagqiaupvqmwhgaaoqio.supabase.co";
const SUPABASE_PUBLISHABLE_KEY = "sb_publishable_ZqgPcggqaC7SwbgYPriUQw_q--IC4EW";

const SUPABASE_CONFIG = Object.freeze({
  url: SUPABASE_URL,
  anonKey: SUPABASE_PUBLISHABLE_KEY
});

const API_CONFIG = Object.freeze({
  baseUrl: "https://YOUR_API_BASE_URL", // e.g. https://api.yourdomain.com or /api
  timeoutMs: 8000,
  endpoints: Object.freeze({
    config: "/v1/config",
    roundResult: "/v1/rounds/result",
    walletRequest: "/v1/wallet/requests"
  })
});

const TABLES = Object.freeze({
  users: "bingo_users",
  games: "bingo_games",
  requests: "bingo_money_requests",
  walletRequests: "bingo_money_requests",
  settings: "bingo_settings"
});

const TOTAL_CARDS = 600;
const MAX_MY_CARDS = 3;
const STARTING_BALANCE = 0;

const REFERRAL_GAMES_REQUIRED = 5;
const REFERRAL_BONUS = 30;

const ACTIVE_USER_MIN_GAMES = 5;
const ACTIVE_USER_WINDOW_MS = 24 * 60 * 60 * 1000;

const DEFAULT_THEME = Object.freeze({
  red: 53,
  green: 0,
  blue: 66
});

const GAME_CONFIG = Object.freeze({
  countdownSeconds: 45,
  drawIntervalMs: 2200,
  gameIntervalMs: 0,
  gameEpochUtc: Date.UTC(2026, 0, 1, 0, 0, 0),
  defaultCardBet: 10,
  otherPlayerBet: 10,
  otherPlayersMax: 30,
  winnerPercent: 80
});

const DEFAULT_SETTINGS = Object.freeze({
  countdown: GAME_CONFIG.countdownSeconds,
  drawInterval: GAME_CONFIG.drawIntervalMs,
  bet: GAME_CONFIG.defaultCardBet,
  otherPlayerBet: GAME_CONFIG.otherPlayerBet,
  winnerPercent: GAME_CONFIG.winnerPercent
});

const UI_CONFIG = Object.freeze({
  currencyLabel: "BIRR",
  payoutStatLabel: "EST. PAYOUT"
});

const AUDIO_CONFIG = Object.freeze({
  soundEnabledDefault: true,
  speechLang: "en-US",
  speechRate: 1.0,
  speechPitch: 1.0
});

/* ==========================================================================
   SUPABASE CLIENT INITIALIZATION
   ========================================================================== */

const db = (() => {
  try {
    const sdk = window.supabase;
    if (!sdk || typeof sdk.createClient !== "function") return null;
    if (!SUPABASE_CONFIG.url || SUPABASE_CONFIG.url.includes("YOUR_PROJECT_REF")) return null;
    if (!SUPABASE_CONFIG.anonKey || SUPABASE_CONFIG.anonKey.includes("YOUR_SUPABASE_ANON_KEY")) return null;
    return sdk.createClient(SUPABASE_CONFIG.url, SUPABASE_CONFIG.anonKey);
  } catch (err) {
    console.warn("Supabase client initialization failed:", err);
    return null;
  }
})();

/* ==========================================================================
   REST / TELEGRAM MINI APP API CLIENT
   ========================================================================== */

function getApiAuthHeaders() {
  const headers = { "Content-Type": "application/json" };
  const initData = window.Telegram?.WebApp?.initData;
  if (initData) {
    headers["X-Telegram-Init-Data"] = initData;
  }
  return headers;
}

function isApiConfigured() {
  return Boolean(API_CONFIG.baseUrl) && !API_CONFIG.baseUrl.includes("YOUR_API_BASE_URL");
}

async function apiRequest(path, options = {}) {
  if (!isApiConfigured()) {
    return { ok: false, status: 0, data: null, error: "API base URL not configured" };
  }

  const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
  const timer = controller
    ? setTimeout(() => controller.abort(), Number(options.timeoutMs) || API_CONFIG.timeoutMs)
    : null;

  try {
    const cleanBase = API_CONFIG.baseUrl.replace(/\/+$/, "");
    const cleanPath = String(path || "").startsWith("/") ? path : `/${path}`;
    const response = await fetch(`${cleanBase}${cleanPath}`, {
      method: options.method || "GET",
      headers: {
        ...getApiAuthHeaders(),
        ...(options.headers || {})
      },
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
      signal: controller ? controller.signal : undefined
    });

    let data = null;
    const contentType = response.headers.get("content-type") || "";
    if (contentType.includes("application/json")) {
      data = await response.json();
    } else {
      data = await response.text();
    }

    return {
      ok: response.ok,
      status: response.status,
      data,
      error: response.ok ? null : `HTTP ${response.status}`
    };
  } catch (err) {
    return {
      ok: false,
      status: 0,
      data: null,
      error: err?.name === "AbortError" ? "Request timed out" : String(err?.message || err)
    };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function loadRemoteConfigFromApi() {
  if (!isApiConfigured()) return null;
  const res = await apiRequest(API_CONFIG.endpoints.config);
  if (!res.ok || !res.data || typeof res.data !== "object") return null;

  if (res.data.settings && typeof settings !== "undefined") {
    settings = { ...settings, ...res.data.settings };
  }
  return res.data;
}

async function submitGameResultToApi(record) {
  if (!isApiConfigured()) {
    return { ok: false, status: 0, data: null, error: "API base URL not configured" };
  }
  return apiRequest(API_CONFIG.endpoints.roundResult, {
    method: "POST",
    body: { record }
  });
}

/* ==========================================================================
   SHARED FORMATTING & NOTIFICATION HELPERS
   ========================================================================== */

let audioCtx = null;
let noticeTimeout = null;
let cachedSpeechVoices = [];

function safe(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function formatCurrency(amount) {
  const num = Math.floor(Number(amount) || 0);
  return `${num.toLocaleString()} ${UI_CONFIG.currencyLabel}`;
}

function getBingoLetter(number) {
  const n = Number(number);
  if (n <= 15) return "B";
  if (n <= 30) return "I";
  if (n <= 45) return "N";
  if (n <= 60) return "G";
  return "O";
}

function formatBingoBall(number) {
  const n = Number(number);
  if (!Number.isFinite(n) || n < 1) return "--";
  return `${getBingoLetter(n)}-${n}`;
}

function showNotice(message, durationMs = 3000) {
  const el = document.getElementById("arenaNotice");
  if (!el) return;

  el.textContent = String(message ?? "");
  el.classList.remove("hidden");

  if (noticeTimeout) clearTimeout(noticeTimeout);
  if (durationMs > 0) {
    noticeTimeout = setTimeout(() => {
      el.classList.add("hidden");
    }, durationMs);
  }
}

/* ==========================================================================
   MODAL HELPERS
   ========================================================================== */

function openModal(modalId) {
  const el = document.getElementById(modalId);
  if (el) el.classList.add("show");
}

function closeModal(modalId) {
  const el = document.getElementById(modalId);
  if (el) el.classList.remove("show");
}

/* ==========================================================================
   AUDIO & SPEECH CALLOUTS
   ========================================================================== */

function getSoundEnabledState() {
  if (typeof soundEnabled === "boolean") return soundEnabled;
  return Boolean(AUDIO_CONFIG.soundEnabledDefault);
}

function toggleSound() {
  const nextState = !getSoundEnabledState();
  if (typeof soundEnabled === "boolean") {
    soundEnabled = nextState;
  }
  const btn = document.getElementById("soundButton");
  if (btn) btn.textContent = nextState ? "SOUND: ON" : "SOUND: OFF";
  if (!nextState && typeof window !== "undefined" && "speechSynthesis" in window) {
    try {
      window.speechSynthesis.cancel();
    } catch (_) {}
  }
}

function refreshSpeechVoices() {
  if (typeof window === "undefined" || !("speechSynthesis" in window)) return [];
  try {
    const voices = window.speechSynthesis.getVoices() || [];
    cachedSpeechVoices = voices;
    return voices;
  } catch (_) {
    return cachedSpeechVoices;
  }
}

if (typeof window !== "undefined" && "speechSynthesis" in window) {
  try {
    refreshSpeechVoices();
    if (typeof window.speechSynthesis.addEventListener === "function") {
      window.speechSynthesis.addEventListener("voiceschanged", refreshSpeechVoices);
    }
  } catch (_) {}
}

function playBallDrawSound() {
  if (!getSoundEnabledState()) return;
  try {
    const AudioContextClass = window.AudioContext || window.webkitAudioContext;
    if (!AudioContextClass) return;
    if (!audioCtx) audioCtx = new AudioContextClass();
    if (audioCtx.state === "suspended") void audioCtx.resume();

    const now = audioCtx.currentTime;
    const osc = audioCtx.createOscillator();
    const gain = audioCtx.createGain();
    osc.type = "triangle";
    osc.frequency.setValueAtTime(580, now);
    osc.frequency.exponentialRampToValueAtTime(880, now + 0.09);

    gain.gain.setValueAtTime(0.001, now);
    gain.gain.exponentialRampToValueAtTime(0.08, now + 0.015);
    gain.gain.exponentialRampToValueAtTime(0.001, now + 0.14);

    osc.connect(gain);
    gain.connect(audioCtx.destination);
    osc.start(now);
    osc.stop(now + 0.15);
  } catch (_) {}
}

function speakBingoBall(number) {
  if (!getSoundEnabledState()) return;
  if (typeof window === "undefined" || !("speechSynthesis" in window)) return;
  try {
    window.speechSynthesis.cancel();
    const utterance = new SpeechSynthesisUtterance(`${getBingoLetter(number)} ${number}`);
    utterance.lang = AUDIO_CONFIG.speechLang;
    utterance.rate = AUDIO_CONFIG.speechRate;
    utterance.pitch = AUDIO_CONFIG.speechPitch;

    const voices = cachedSpeechVoices.length ? cachedSpeechVoices : refreshSpeechVoices();
    const matchedVoice = voices.find(v =>
      String(v.lang || "").toLowerCase().startsWith(String(AUDIO_CONFIG.speechLang || "en").toLowerCase().slice(0, 2))
    );
    if (matchedVoice) utterance.voice = matchedVoice;

    window.speechSynthesis.speak(utterance);
  } catch (_) {}
}