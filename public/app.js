/**
 * Gomoku Victory Pass client.
 * Rendering: Canvas 2D (wood board, stones, pulsing golden hint).
 * Sound: Web Audio API oscillators only (no external assets).
 * Authority: the Worker decides wins, AI moves, hints and pass balance.
 */
const SIZE = 15;
const EMPTY = 0;
const PLAYER = 1;
const AI = 2;
const TOKEN_KEY = "gomoku_pass_token";
const TRIAL_KEY = "gomoku_free_hint_used";
const FREE_GAME_KEY = "gomoku_free_game_id";
const STREAK_KEY = "gomoku_streak";
const BEST_STREAK_KEY = "gomoku_best_streak";
const PENDING_STREAK_KEY = "gomoku_pending_streak";
const DAILY_DONE_KEY = "gomoku_daily_done";
const PLAYER_ID_KEY = "gomoku_player_id";
const PENDING_STREAK_TTL_MS = 24 * 60 * 60 * 1000;
const PAD = 44;
const DIRECTIONS = [
  [0, 1],
  [1, 0],
  [1, 1],
  [1, -1],
];

const canvas = document.getElementById("boardCanvas");
if (!(canvas instanceof HTMLCanvasElement)) {
  throw new Error("boardCanvas is missing");
}
const ctx = canvas.getContext("2d");
if (!ctx) {
  throw new Error("Canvas 2D is not supported");
}

const statusBanner = document.getElementById("statusBanner");
const passBadge = document.getElementById("passBadge");
const passCounterText = document.getElementById("passCounterText");
const hintToggle = document.getElementById("hintToggle");
const undoLeftEl = document.getElementById("undoLeft");
const undoBtn = document.getElementById("undoBtn");
const resetBtn = document.getElementById("resetBtn");
const buyPaypalBtn = document.getElementById("buyPaypalBtn");
const toast = document.getElementById("toast");
const passSlots = Array.from(document.querySelectorAll("#passSlots .slot"));
const slotCountText = document.getElementById("slotCountText");
const freeHintBtn = document.getElementById("freeHintBtn");
const freeHintLabel = document.getElementById("freeHintLabel");
const freeHintLeftEl = document.getElementById("freeHintLeft");
const upsellToast = document.getElementById("upsellToast");
const upsellTitle = document.getElementById("upsellTitle");
const upsellDesc = document.getElementById("upsellDesc");
const upsellCtaBtn = document.getElementById("upsellCtaBtn");
const upsellDismissBtn = document.getElementById("upsellDismissBtn");
const confirmMoveBtn = document.getElementById("confirmMoveBtn");
const tierBadge = document.getElementById("tierBadge");
const streakChip = document.getElementById("streakChip");
const streakText = document.getElementById("streakText");
const bestStreakText = document.getElementById("bestStreakText");
const dailyPuzzleBtn = document.getElementById("dailyPuzzleBtn");
const shareBtn = document.getElementById("shareBtn");
const shareModal = document.getElementById("shareModal");
const shareCanvas = document.getElementById("shareCanvas");
const shareCloseBtn = document.getElementById("shareCloseBtn");
const shareNativeBtn = document.getElementById("shareNativeBtn");
const copyLinkBtn = document.getElementById("copyLinkBtn");
const saveCardBtn = document.getElementById("saveCardBtn");
const shareHint = document.getElementById("shareHint");

if (
  !statusBanner ||
  !passBadge ||
  !passCounterText ||
  !hintToggle ||
  !undoLeftEl ||
  !undoBtn ||
  !resetBtn ||
  !buyPaypalBtn ||
  !toast ||
  passSlots.length !== 3 ||
  !slotCountText ||
  !freeHintBtn ||
  !freeHintLabel ||
  !freeHintLeftEl ||
  !upsellToast ||
  !upsellTitle ||
  !upsellDesc ||
  !upsellCtaBtn ||
  !upsellDismissBtn ||
  !confirmMoveBtn ||
  !tierBadge ||
  !streakChip ||
  !streakText ||
  !bestStreakText ||
  !dailyPuzzleBtn ||
  !shareBtn ||
  !shareModal ||
  !(shareCanvas instanceof HTMLCanvasElement) ||
  !shareCloseBtn ||
  !shareNativeBtn ||
  !copyLinkBtn ||
  !saveCardBtn ||
  !shareHint
) {
  throw new Error("Required UI element is missing");
}

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------
let board = createBoard();
let history = [];
let hoverPos = null;
let hintMove = null;
let winningLine = null;
let gameOver = false;
let isLocked = false;
let passActive = false;
let remainingGames = 0;
let freeUndoUsed = false;
let gameGeneration = 0;
let pulseQueued = false;
let toastTimer = 0;
let audioContext = null;
let pendingPos = null;
let trialHintMove = null;
let freeHintLeft = 1;
let lastPointerType = "mouse";
let upsellCount = 0;
let lastUpsellPly = -100;
let isResetting = false;
let isBootstrapping = true;
let gameId = null;
let ply = 0;
let undoFloor = 0;
let playerId = readStored(PLAYER_ID_KEY) ?? "";
let currentStreak = readStoredNumber(STREAK_KEY, 0);
let bestStreak = readStoredNumber(BEST_STREAK_KEY, 0);
let pendingStreak = readPendingStreak();
let dailyDone = readStored(DAILY_DONE_KEY);
let resultRecorded = false;
let isDailyPuzzle = false;
let dailyPuzzleDate = null;

try {
  freeHintLeft = localStorage.getItem(TRIAL_KEY) === "1" ? 0 : 1;
} catch {
  freeHintLeft = 1;
}

function createBoard() {
  return Array.from({ length: SIZE }, () => Array(SIZE).fill(EMPTY));
}

// ---------------------------------------------------------------------------
// Storage
// ---------------------------------------------------------------------------
function getToken() {
  try {
    return localStorage.getItem(TOKEN_KEY) ?? "";
  } catch {
    return "";
  }
}

function setToken(token) {
  try {
    if (token) localStorage.setItem(TOKEN_KEY, token);
    else localStorage.removeItem(TOKEN_KEY);
  } catch {
    // Private browsing / storage disabled: the in-memory flow still works.
  }
}

// ---------------------------------------------------------------------------
// Sound (Web Audio API synthesis only)
// ---------------------------------------------------------------------------
function getAudioContext() {
  const AudioCtor = window.AudioContext || window.webkitAudioContext;
  if (!AudioCtor) return null;
  if (!audioContext) audioContext = new AudioCtor();
  if (audioContext.state === "suspended") {
    void audioContext.resume();
  }
  return audioContext;
}

function playTone(frequency, duration, type, delay = 0, volume = 0.14) {
  const ac = getAudioContext();
  if (!ac) return;
  const start = ac.currentTime + delay;
  const osc = ac.createOscillator();
  const gain = ac.createGain();
  osc.type = type;
  osc.frequency.setValueAtTime(frequency, start);
  gain.gain.setValueAtTime(0.0001, start);
  gain.gain.exponentialRampToValueAtTime(volume, start + 0.012);
  gain.gain.exponentialRampToValueAtTime(0.0001, start + duration);
  osc.connect(gain);
  gain.connect(ac.destination);
  osc.start(start);
  osc.stop(start + duration + 0.03);
}

function playStoneSound(isAi = false) {
  const ac = getAudioContext();
  if (!ac) return;
  const start = ac.currentTime;
  const osc = ac.createOscillator();
  const gain = ac.createGain();
  osc.type = "sine";
  osc.frequency.setValueAtTime(isAi ? 230 : 310, start);
  osc.frequency.exponentialRampToValueAtTime(70, start + 0.08);
  gain.gain.setValueAtTime(0.22, start);
  gain.gain.exponentialRampToValueAtTime(0.0001, start + 0.09);
  osc.connect(gain);
  gain.connect(ac.destination);
  osc.start(start);
  osc.stop(start + 0.1);
}

function playWinSound() {
  [523.25, 659.25, 783.99, 1046.5].forEach((frequency, index) => {
    playTone(frequency, 0.3, "triangle", index * 0.09, 0.16);
  });
}

function playLoseSound() {
  [311.13, 246.94, 196.0].forEach((frequency, index) => {
    playTone(frequency, 0.22, "sine", index * 0.11, 0.1);
  });
}

// ---------------------------------------------------------------------------
// API
// ---------------------------------------------------------------------------
async function postJson(path, body, useAuth = true) {
  const headers = { "Content-Type": "application/json" };
  const token = getToken();
  if (useAuth && token) headers.Authorization = `Bearer ${token}`;

  const response = await fetch(path, {
    method: "POST",
    headers,
    body: JSON.stringify(body ?? {}),
  });

  let data = null;
  try {
    data = await response.json();
  } catch {
    data = null;
  }

  if (!response.ok) {
    const message =
      data && typeof data.error === "string" ? data.error : `요청 실패 (${response.status})`;
    throw new Error(message);
  }
  return data ?? {};
}

async function getPassStatus() {
  const token = getToken();
  if (!token) return null;
  const response = await fetch("/api/pass/status", {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!response.ok) return null;
  try {
    return await response.json();
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// UI helpers
// ---------------------------------------------------------------------------
function setStatus(message, tone = "") {
  statusBanner.textContent = message;
  statusBanner.classList.remove("win", "lose", "draw");
  if (tone) statusBanner.classList.add(tone);
}

function showToast(message, isError = false) {
  toast.textContent = message;
  toast.classList.toggle("error", isError);
  toast.classList.add("visible");
  window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => toast.classList.remove("visible"), 3800);
}

function updatePassUI() {
  const filled = Math.max(0, Math.min(3, remainingGames));
  passSlots.forEach((slot, index) => {
    slot.classList.toggle("filled", index < filled);
  });
  slotCountText.textContent = passActive && remainingGames === 0 ? "마지막 판" : `${filled}/3`;

  if (passActive) {
    passBadge.classList.add("active");
    passBadge.textContent =
      remainingGames > 0 ? `🏆 승리 패스 · 추가 ${remainingGames}판` : "🏆 마지막 패스 게임";
    passCounterText.textContent =
      remainingGames > 0
        ? `미사용 ${remainingGames}판 · 힌트 + 무제한 무르기`
        : "마지막 패스 게임 진행 중";
    undoLeftEl.textContent = "∞";
  } else {
    passBadge.classList.remove("active");
    passBadge.textContent = "일반 AI 모드";
    passCounterText.textContent = "보유 패스: 없음";
    undoLeftEl.textContent = freeUndoUsed ? "0" : "1";
  }

  if (passActive) {
    freeHintBtn.disabled = true;
    freeHintLabel.textContent = "🏆 패스 활성 · 황금 수 자동 표시";
    freeHintLeftEl.textContent = "무제한";
  } else if (freeHintLeft > 0) {
    freeHintBtn.disabled = gameOver;
    freeHintLabel.textContent = "✨ 무료 황금 수 맛보기";
    freeHintLeftEl.textContent = `${freeHintLeft}회`;
  } else {
    freeHintBtn.disabled = true;
    freeHintLabel.textContent = "🔒 맛보기 사용 완료";
    freeHintLeftEl.textContent = "패스 전용";
  }
}

function getStoredFreeGameId() {
  try {
    return localStorage.getItem(FREE_GAME_KEY) ?? "";
  } catch {
    return "";
  }
}

function storeFreeGameId(id) {
  try {
    if (id) localStorage.setItem(FREE_GAME_KEY, id);
    else localStorage.removeItem(FREE_GAME_KEY);
  } catch {
    // Storage disabled: free games simply restart after a reload.
  }
}

// ---------------------------------------------------------------------------
// Retention: streak, tier and loss-aversion state
// ---------------------------------------------------------------------------
function readStored(key) {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function readStoredNumber(key, fallback) {
  const raw = readStored(key);
  const value = raw === null ? Number.NaN : Number(raw);
  return Number.isFinite(value) && value >= 0 ? Math.floor(value) : fallback;
}

function writeStored(key, value) {
  try {
    localStorage.setItem(key, value);
  } catch {
    // Storage disabled: retention resets on reload.
  }
}

function readPendingStreak() {
  const raw = readStored(PENDING_STREAK_KEY);
  if (!raw) return null;
  try {
    const value = JSON.parse(raw);
    if (
      !value ||
      typeof value.streak !== "number" ||
      typeof value.lostAt !== "number" ||
      value.streak < 2 ||
      Date.now() - value.lostAt > PENDING_STREAK_TTL_MS
    ) {
      localStorage.removeItem(PENDING_STREAK_KEY);
      return null;
    }
    return { streak: Math.floor(value.streak), lostAt: value.lostAt };
  } catch {
    return null;
  }
}

function savePendingStreak(streak) {
  const value = { streak, lostAt: Date.now() };
  pendingStreak = value;
  writeStored(PENDING_STREAK_KEY, JSON.stringify(value));
}

function clearPendingStreak() {
  pendingStreak = null;
  try {
    localStorage.removeItem(PENDING_STREAK_KEY);
  } catch {
    // Ignore storage failures.
  }
}

function getTier(streak) {
  if (streak >= 10) return { label: "👑 오목왕", key: "king" };
  if (streak >= 5) return { label: "🔥 고수", key: "master" };
  if (streak >= 2) return { label: "⚡ 중수", key: "skilled" };
  return { label: "🌱 입문자", key: "starter" };
}

function kstDateString() {
  return new Date(Date.now() + 9 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

function updateRetentionUI() {
  const tier = getTier(currentStreak);
  tierBadge.textContent = tier.label;
  tierBadge.dataset.tier = tier.key;
  streakText.textContent = `${currentStreak}연승`;
  bestStreakText.textContent = `${bestStreak}연승`;
  streakChip.classList.toggle("hot", currentStreak >= 2);
  dailyPuzzleBtn.textContent =
    dailyDone === kstDateString() ? "✓ 오늘의 퍼즐 완료" : "🧩 오늘의 퍼즐";
}

function applyPlayerProfile(profile) {
  if (!profile || typeof profile !== "object") return;
  if (typeof profile.streak === "number" && profile.streak >= 0) {
    currentStreak = Math.floor(profile.streak);
  }
  if (typeof profile.bestStreak === "number" && profile.bestStreak >= 0) {
    bestStreak = Math.floor(profile.bestStreak);
  }
  dailyDone = typeof profile.dailyDone === "string" ? profile.dailyDone : null;
  pendingStreak =
    typeof profile.pendingStreak === "number"
      ? { streak: profile.pendingStreak, lostAt: Date.now() }
      : null;

  writeStored(STREAK_KEY, String(currentStreak));
  writeStored(BEST_STREAK_KEY, String(bestStreak));
  if (dailyDone) {
    writeStored(DAILY_DONE_KEY, dailyDone);
  } else {
    try {
      localStorage.removeItem(DAILY_DONE_KEY);
    } catch {
      // Ignore storage failures.
    }
  }
  updateRetentionUI();
}

async function initPlayer() {
  const storedId = readStored(PLAYER_ID_KEY) ?? "";
  const legacyStreak = readStoredNumber(STREAK_KEY, 0);
  const legacyBest = readStoredNumber(BEST_STREAK_KEY, 0);
  const payload = { legacyStreak, legacyBest };
  if (storedId) payload.playerId = storedId;

  try {
    const data = await postJson("/api/player/init", payload, false);
    if (data && typeof data.playerId === "string") {
      playerId = data.playerId;
      writeStored(PLAYER_ID_KEY, playerId);
    }
    if (data && data.profile) applyPlayerProfile(data.profile);
  } catch {
    // Offline: keep the cached HUD.
  }
}

async function refreshPlayerProfile() {
  if (!playerId) return;
  try {
    const data = await postJson("/api/player/state", { playerId }, false);
    if (data && data.profile) applyPlayerProfile(data.profile);
  } catch {
    // Keep the cached HUD.
  }
}

function handleGameEnd(status, profile = null) {
  if (resultRecorded) return;
  resultRecorded = true;
  const previousStreak = currentStreak;

  if (profile) {
    applyPlayerProfile(profile);
  } else if (status === "player_win") {
    currentStreak += 1;
    bestStreak = Math.max(bestStreak, currentStreak);
    writeStored(STREAK_KEY, String(currentStreak));
    writeStored(BEST_STREAK_KEY, String(bestStreak));
    if (isDailyPuzzle && dailyPuzzleDate) {
      dailyDone = dailyPuzzleDate;
      writeStored(DAILY_DONE_KEY, dailyDone);
    }
    updateRetentionUI();
  } else if (status === "ai_win") {
    const lost = currentStreak;
    currentStreak = 0;
    writeStored(STREAK_KEY, "0");
    if (lost >= 2) savePendingStreak(lost);
    updateRetentionUI();
  }

  if (status === "player_win") {
    setStatus(`🎉 승리! ${currentStreak}연승 달성 (${getTier(currentStreak).label})`, "win");
    return;
  }

  if (status === "ai_win") {
    setStatus("AI가 승리했습니다. 승리 패스로 설욕해 보세요!", "lose");
    if (previousStreak >= 2 && !passActive) {
      showUpsell(
        `🔥 ${previousStreak}연승 기록이 끊겼습니다!`,
        "$1.00 승리 패스를 열면 연승 기록을 복구하고 설욕전 3판을 플레이할 수 있습니다.",
        "🔥 연승 지키기",
      );
    } else {
      showUpsell(
        "아깝습니다! 한 수 차이였습니다",
        "$1.00 승리 패스로 AI 방어력을 낮추고 황금 수 힌트를 받아 다음 판을 가져오세요.",
        "🏆 승리 패스",
      );
    }
  }
}

/** Applies a /api/game/start response from either a pass or a free room. */
function applyGameStart(data, { remember = true } = {}) {
  const sameGame = Boolean(data && typeof data.gameId === "string" && data.gameId === gameId);
  if (!sameGame) {
    resultRecorded = false;
    isDailyPuzzle = false;
    dailyPuzzleDate = null;
  }

  passActive = Boolean(data && data.passActive);
  remainingGames =
    data && Number.isInteger(data.remainingGames) && data.remainingGames >= 0
      ? data.remainingGames
      : 0;

  if (data && typeof data.gameId === "string" && Array.isArray(data.board)) {
    gameId = data.gameId;
    ply = Number.isInteger(data.ply) && data.ply >= 0 ? data.ply : 0;
    undoFloor = Number.isInteger(data.undoFloor) && data.undoFloor >= 0 ? data.undoFloor : 0;
    board = data.board;
    history = [];
    hintMove = null;
    winningLine = null;
    gameOver = false;
    pendingPos = null;
    trialHintMove = null;
    freeUndoUsed = data.freeUndoUsed === true;
    confirmMoveBtn.classList.add("hidden");
    hideUpsell();
    if (remember) storeFreeGameId(passActive ? "" : gameId);
  } else {
    gameId = null;
    ply = 0;
    undoFloor = 0;
    if (remember && passActive) storeFreeGameId("");
  }
  updatePassUI();
}

async function requestGame(body, useAuth = true, options = {}) {
  const payload = { ...body };
  if (playerId) payload.playerId = playerId;
  const data = await postJson("/api/game/start", payload, useAuth);
  applyGameStart(data, options);
  return data;
}

async function startFreeGame({ resume = true } = {}) {
  const body = { resume };
  if (resume) {
    const stored = getStoredFreeGameId();
    if (stored) body.gameId = stored;
  }
  return requestGame(body, false);
}

function showUpsell(title, desc, ctaLabel = "🏆 승리 패스") {
  if (passActive) return;
  upsellTitle.textContent = title;
  upsellDesc.textContent = desc;
  upsellCtaBtn.textContent = ctaLabel;
  upsellToast.classList.remove("hidden");
}

function hideUpsell() {
  upsellToast.classList.add("hidden");
}

// ---------------------------------------------------------------------------
// Local heuristics for the free trial hint and contextual upsell
// ---------------------------------------------------------------------------
function countRun(row, col, dr, dc, target) {
  let count = 0;
  for (let step = 1; step < SIZE; step += 1) {
    const r = row + dr * step;
    const c = col + dc * step;
    if (r < 0 || r >= SIZE || c < 0 || c >= SIZE || board[r][c] !== target) break;
    count += 1;
  }
  return count;
}

function hasOpenEnd(row, col, dr, dc, target) {
  for (let step = 1; step < SIZE; step += 1) {
    const r = row + dr * step;
    const c = col + dc * step;
    if (r < 0 || r >= SIZE || c < 0 || c >= SIZE) return false;
    const value = board[r][c];
    if (value === target) continue;
    return value === EMPTY;
  }
  return false;
}

function wouldWinAt(row, col, target) {
  if (board[row]?.[col] !== EMPTY) return false;
  for (const [dr, dc] of DIRECTIONS) {
    const run = 1 + countRun(row, col, dr, dc, target) + countRun(row, col, -dr, -dc, target);
    if (run >= 5) return true;
  }
  return false;
}

function scorePoint(row, col, target) {
  let score = 0;
  for (const [dr, dc] of DIRECTIONS) {
    const run = 1 + countRun(row, col, dr, dc, target) + countRun(row, col, -dr, -dc, target);
    const openEnds =
      (hasOpenEnd(row, col, dr, dc, target) ? 1 : 0) +
      (hasOpenEnd(row, col, -dr, -dc, target) ? 1 : 0);

    if (run >= 5) score += 1_000_000;
    else if (run === 4) score += openEnds === 2 ? 50_000 : openEnds === 1 ? 8_000 : 0;
    else if (run === 3) score += openEnds === 2 ? 4_000 : openEnds === 1 ? 500 : 0;
    else if (run === 2) score += openEnds === 2 ? 220 : 30;
    else score += openEnds === 2 ? 8 : 2;
  }
  score += Math.max(0, 14 - (Math.abs(row - 7) + Math.abs(col - 7)));
  return score;
}

function computeLocalTrialHint() {
  let best = null;
  let bestScore = -1;
  for (let row = 0; row < SIZE; row += 1) {
    for (let col = 0; col < SIZE; col += 1) {
      if (board[row][col] !== EMPTY) continue;
      const score = scorePoint(row, col, PLAYER) * 1.4 + scorePoint(row, col, AI) * 1.1;
      if (score > bestScore) {
        bestScore = score;
        best = { row, col };
      }
    }
  }
  return best;
}

function hasNeighbor(row, col, radius) {
  for (let dr = -radius; dr <= radius; dr += 1) {
    for (let dc = -radius; dc <= radius; dc += 1) {
      if (dr === 0 && dc === 0) continue;
      const r = row + dr;
      const c = col + dc;
      if (r < 0 || r >= SIZE || c < 0 || c >= SIZE) continue;
      if (board[r][c] !== EMPTY) return true;
    }
  }
  return false;
}

function countWinningPoints(target) {
  let count = 0;
  for (let row = 0; row < SIZE; row += 1) {
    for (let col = 0; col < SIZE; col += 1) {
      if (board[row][col] === EMPTY && wouldWinAt(row, col, target)) count += 1;
    }
  }
  return count;
}

function detectAiThreat() {
  const direct = countWinningPoints(AI);
  if (direct >= 2) return 3;
  if (direct === 1) return 2;

  for (let row = 0; row < SIZE; row += 1) {
    for (let col = 0; col < SIZE; col += 1) {
      if (board[row][col] !== EMPTY || !hasNeighbor(row, col, 2)) continue;
      board[row][col] = AI;
      const followUps = countWinningPoints(AI);
      board[row][col] = EMPTY;
      if (followUps >= 2) return 1;
    }
  }
  return 0;
}

function maybeShowThreatUpsell() {
  if (passActive || gameOver || history.length < 8) return;
  if (upsellCount >= 2 || history.length - lastUpsellPly < 8) return;

  const level = detectAiThreat();
  if (level === 0) return;

  if (level >= 3) {
    showUpsell(
      "⚡ AI가 이중 위협을 만들었습니다",
      "지금 막지 않으면 2수 안에 패배합니다. 황금 수 힌트로 역전하세요.",
    );
  } else if (level === 2) {
    showUpsell(
      "⚡ AI가 4목을 완성했습니다",
      "다음 수를 막지 못하면 패배합니다. 승리 패스의 황금 수가 정답을 알려드립니다.",
    );
  } else {
    showUpsell(
      "⚡ AI가 위협을 키우고 있습니다",
      "수비가 필요한 순간입니다. 승리 패스로 최적의 수를 확인하세요.",
    );
  }

  upsellCount += 1;
  lastUpsellPly = history.length;
}

// ---------------------------------------------------------------------------
// Canvas rendering
// ---------------------------------------------------------------------------
function gridStep() {
  return (canvas.width - PAD * 2) / (SIZE - 1);
}

function drawBoard(time = performance.now()) {
  const width = canvas.width;
  const step = gridStep();

  // Warm wood gradient.
  const wood = ctx.createLinearGradient(0, 0, width, width);
  wood.addColorStop(0, "#e2b66d");
  wood.addColorStop(0.5, "#d5a257");
  wood.addColorStop(1, "#c08a3f");
  ctx.fillStyle = wood;
  ctx.fillRect(0, 0, width, width);

  // Subtle wood grain.
  ctx.save();
  ctx.globalAlpha = 0.08;
  ctx.strokeStyle = "#5b3a12";
  ctx.lineWidth = 1;
  for (let i = 0; i < 16; i += 1) {
    const y = ((i + 0.5) * width) / 16;
    ctx.beginPath();
    ctx.moveTo(0, y);
    for (let x = 0; x <= width; x += 24) {
      ctx.lineTo(x, y + Math.sin(x / 64 + i * 0.9) * 2.4);
    }
    ctx.stroke();
  }
  ctx.restore();

  // Grid.
  ctx.strokeStyle = "rgba(74, 50, 20, 0.9)";
  ctx.lineWidth = 1.2;
  for (let i = 0; i < SIZE; i += 1) {
    const pos = PAD + i * step;
    ctx.beginPath();
    ctx.moveTo(PAD, pos);
    ctx.lineTo(width - PAD, pos);
    ctx.stroke();

    ctx.beginPath();
    ctx.moveTo(pos, PAD);
    ctx.lineTo(pos, width - PAD);
    ctx.stroke();
  }

  // Outer frame.
  ctx.strokeStyle = "rgba(58, 37, 12, 0.9)";
  ctx.lineWidth = 2;
  ctx.strokeRect(PAD, PAD, width - PAD * 2, width - PAD * 2);

  // Coordinates + star points.
  ctx.fillStyle = "rgba(58, 37, 12, 0.6)";
  ctx.font = "600 10px -apple-system, BlinkMacSystemFont, sans-serif";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  for (let i = 0; i < SIZE; i += 1) {
    ctx.fillText(String.fromCharCode(65 + i), PAD + i * step, width - PAD / 2);
    ctx.fillText(String(i + 1), PAD / 2, PAD + i * step);
  }

  const stars = [
    [3, 3],
    [3, 11],
    [7, 7],
    [11, 3],
    [11, 11],
  ];
  ctx.fillStyle = "rgba(58, 37, 12, 0.95)";
  for (const [row, col] of stars) {
    ctx.beginPath();
    ctx.arc(PAD + col * step, PAD + row * step, 4, 0, Math.PI * 2);
    ctx.fill();
  }

  // Golden hint halo (pulsing).
  const activeHint = getActiveHint();
  if (activeHint && !gameOver) {
    const hx = PAD + activeHint.col * step;
    const hy = PAD + activeHint.row * step;
    const pulse = (Math.sin(time / 300) + 1) / 2;
    const radius = step * (0.34 + pulse * 0.16);

    const halo = ctx.createRadialGradient(hx, hy, 2, hx, hy, radius * 1.75);
    halo.addColorStop(0, "rgba(255, 240, 160, 0.95)");
    halo.addColorStop(0.45, "rgba(245, 185, 66, 0.5)");
    halo.addColorStop(1, "rgba(245, 185, 66, 0)");
    ctx.fillStyle = halo;
    ctx.beginPath();
    ctx.arc(hx, hy, radius * 1.75, 0, Math.PI * 2);
    ctx.fill();

    ctx.strokeStyle = `rgba(255, 244, 190, ${0.55 + pulse * 0.45})`;
    ctx.lineWidth = 2.5;
    ctx.beginPath();
    ctx.arc(hx, hy, radius, 0, Math.PI * 2);
    ctx.stroke();

    ctx.fillStyle = "rgba(255, 250, 220, 0.95)";
    ctx.beginPath();
    ctx.arc(hx, hy, 3.2, 0, Math.PI * 2);
    ctx.fill();

    queuePulse();
  }

  // Hover / touch-confirm preview.
  const preview = pendingPos ?? hoverPos;
  if (preview && !gameOver && !isLocked && board[preview.row]?.[preview.col] === EMPTY) {
    const px = PAD + preview.col * step;
    const py = PAD + preview.row * step;
    ctx.beginPath();
    ctx.arc(px, py, step * 0.42, 0, Math.PI * 2);
    ctx.fillStyle = pendingPos ? "rgba(16, 185, 129, 0.45)" : "rgba(15, 23, 42, 0.3)";
    ctx.fill();
    if (pendingPos) {
      ctx.lineWidth = 2;
      ctx.strokeStyle = "#10b981";
      ctx.stroke();
    }
  }

  // Stones.
  for (let row = 0; row < SIZE; row += 1) {
    for (let col = 0; col < SIZE; col += 1) {
      const value = board[row][col];
      if (value === EMPTY) continue;

      const cx = PAD + col * step;
      const cy = PAD + row * step;
      const radius = step * 0.43;

      const stone = ctx.createRadialGradient(
        cx - radius * 0.32,
        cy - radius * 0.34,
        radius * 0.1,
        cx,
        cy,
        radius,
      );
      if (value === PLAYER) {
        stone.addColorStop(0, "#5a677c");
        stone.addColorStop(0.55, "#1c2434");
        stone.addColorStop(1, "#05080f");
      } else {
        stone.addColorStop(0, "#ffffff");
        stone.addColorStop(0.65, "#e2e8f0");
        stone.addColorStop(1, "#b7c3d4");
      }

      ctx.save();
      ctx.shadowColor = "rgba(0, 0, 0, 0.4)";
      ctx.shadowBlur = 4;
      ctx.shadowOffsetY = 2;
      ctx.beginPath();
      ctx.arc(cx, cy, radius, 0, Math.PI * 2);
      ctx.fillStyle = stone;
      ctx.fill();
      ctx.restore();

      ctx.strokeStyle = value === PLAYER ? "rgba(148, 163, 184, 0.35)" : "rgba(100, 116, 139, 0.45)";
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.arc(cx, cy, radius, 0, Math.PI * 2);
      ctx.stroke();
    }
  }

  // Last move marker.
  const last = history[history.length - 1];
  if (last) {
    ctx.fillStyle = last.player === PLAYER ? "#f5b942" : "#1f2937";
    ctx.beginPath();
    ctx.arc(PAD + last.col * step, PAD + last.row * step, 4, 0, Math.PI * 2);
    ctx.fill();
  }

  // Winning line.
  if (winningLine && winningLine.length >= 5) {
    const first = winningLine[0];
    const end = winningLine[winningLine.length - 1];
    ctx.save();
    ctx.strokeStyle = "rgba(245, 185, 66, 0.95)";
    ctx.lineWidth = 5;
    ctx.lineCap = "round";
    ctx.shadowColor = "rgba(245, 185, 66, 0.7)";
    ctx.shadowBlur = 12;
    ctx.beginPath();
    ctx.moveTo(PAD + first.col * step, PAD + first.row * step);
    ctx.lineTo(PAD + end.col * step, PAD + end.row * step);
    ctx.stroke();
    ctx.restore();
  }
}

function getActiveHint() {
  if (!hintToggle.checked) return null;
  if (passActive && hintMove) return hintMove;
  return trialHintMove;
}

function shouldPulse() {
  return getActiveHint() !== null && !gameOver;
}

function queuePulse() {
  if (pulseQueued || !shouldPulse()) return;
  pulseQueued = true;
  requestAnimationFrame((time) => {
    pulseQueued = false;
    if (shouldPulse()) drawBoard(time);
  });
}

// ---------------------------------------------------------------------------
// Input
// ---------------------------------------------------------------------------
function getGridCoord(event) {
  const rect = canvas.getBoundingClientRect();
  if (rect.width === 0 || rect.height === 0) return null;
  const scaleX = canvas.width / rect.width;
  const scaleY = canvas.height / rect.height;
  const x = (event.clientX - rect.left) * scaleX;
  const y = (event.clientY - rect.top) * scaleY;
  const step = gridStep();
  const col = Math.round((x - PAD) / step);
  const row = Math.round((y - PAD) / step);
  if (row < 0 || row >= SIZE || col < 0 || col >= SIZE) return null;
  // Reject clicks far from an intersection (more than half a cell).
  if (Math.abs(x - (PAD + col * step)) > step * 0.55) return null;
  if (Math.abs(y - (PAD + row * step)) > step * 0.55) return null;
  return { row, col };
}

async function placeStone(coord) {
  if (isBootstrapping || gameOver || isLocked) return;
  if (!coord || board[coord.row]?.[coord.col] !== EMPTY) return;

  const hasPassToken = getToken().length > 0;

  // Lazily create the session if none is loaded yet.
  if (gameId === null) {
    try {
      if (hasPassToken && passActive) {
        await requestGame({});
        if (gameId === null && !passActive) {
          await startFreeGame({ resume: false });
        }
      } else {
        await startFreeGame({ resume: false });
      }
    } catch (error) {
      showToast(error instanceof Error ? error.message : "게임을 시작하지 못했습니다.", true);
      return;
    }
    if (gameId === null) {
      showToast("게임 세션을 시작하지 못했습니다.", true);
      return;
    }
    if (board[coord.row]?.[coord.col] !== EMPTY) {
      setStatus("이전 게임을 불러왔습니다. 다른 자리에 두세요");
      drawBoard();
      return;
    }
  }

  const usePassSession = hasPassToken && passActive;
  const expectedPly = ply;

  pendingPos = null;
  confirmMoveBtn.classList.add("hidden");
  trialHintMove = null;
  hideUpsell();

  const generation = gameGeneration;
  isLocked = true;
  board[coord.row][coord.col] = PLAYER;
  history.push({ row: coord.row, col: coord.col, player: PLAYER });
  hintMove = null;
  winningLine = null;
  playStoneSound(false);
  setStatus("서버에서 수를 검증 중입니다…");
  drawBoard();

  try {
    const data = await postJson(
      "/api/move",
      { gameId, move: coord, ply: expectedPly },
      usePassSession,
    );
    if (generation !== gameGeneration) return;
    applyMoveResponse(data);
  } catch (error) {
    if (generation !== gameGeneration) return;
    try {
      if (usePassSession) {
        await requestGame({ resume: true });
      } else if (gameId) {
        await requestGame({ gameId, resume: true }, false, { remember: false });
      } else {
        await startFreeGame({ resume: true });
      }
    } catch {
      board[coord.row][coord.col] = EMPTY;
      const last = history[history.length - 1];
      if (last && last.row === coord.row && last.col === coord.col && last.player === PLAYER) {
        history.pop();
      }
    }
    showToast(error instanceof Error ? error.message : "요청에 실패했습니다.", true);
    setStatus("다시 시도해 주세요. 흑돌(당신) 차례입니다");
  } finally {
    if (generation === gameGeneration) {
      isLocked = false;
      drawBoard();
    }
  }
}

function applyMoveResponse(data) {
  passActive = Boolean(data && data.passActive);
  remainingGames =
    data && Number.isInteger(data.remainingGames) && data.remainingGames >= 0
      ? data.remainingGames
      : 0;
  if (passActive) hideUpsell();

  const serverBoard = data && Array.isArray(data.board) ? data.board : null;
  if (serverBoard) {
    board = serverBoard;
    history = [];
    if (
      data.playerMove &&
      Number.isInteger(data.playerMove.row) &&
      Number.isInteger(data.playerMove.col)
    ) {
      history.push({ row: data.playerMove.row, col: data.playerMove.col, player: PLAYER });
    }
    if (data.aiMove && Number.isInteger(data.aiMove.row) && Number.isInteger(data.aiMove.col)) {
      history.push({ row: data.aiMove.row, col: data.aiMove.col, player: AI });
      playStoneSound(true);
    }
  } else if (
    data &&
    data.aiMove &&
    Number.isInteger(data.aiMove.row) &&
    Number.isInteger(data.aiMove.col) &&
    board[data.aiMove.row]?.[data.aiMove.col] === EMPTY
  ) {
    board[data.aiMove.row][data.aiMove.col] = AI;
    history.push({ row: data.aiMove.row, col: data.aiMove.col, player: AI });
    playStoneSound(true);
  }

  if (data && Number.isInteger(data.ply) && data.ply >= 0) ply = data.ply;

  hintMove = data && data.hintMove ? data.hintMove : null;
  winningLine = data && Array.isArray(data.winningLine) ? data.winningLine : null;

  if (data && data.status === "player_win") {
    gameOver = true;
    playWinSound();
    hideUpsell();
    handleGameEnd("player_win", (data && data.profile) || null);
  } else if (data && data.status === "ai_win") {
    gameOver = true;
    playLoseSound();
    handleGameEnd("ai_win", (data && data.profile) || null);
  } else if (data && data.status === "draw") {
    gameOver = true;
    hideUpsell();
    setStatus("무승부입니다!", "draw");
    handleGameEnd("draw", (data && data.profile) || null);
  } else {
    setStatus("흑돌(당신) 차례입니다");
    maybeShowThreatUpsell();
  }

  updatePassUI();
}

canvas.addEventListener("pointerdown", (event) => {
  lastPointerType = event.pointerType || "mouse";
});

canvas.addEventListener("pointermove", (event) => {
  if (event.pointerType === "touch") return;
  hoverPos = getGridCoord(event);
  drawBoard();
});

canvas.addEventListener("pointerleave", () => {
  hoverPos = null;
  drawBoard();
});

canvas.addEventListener("click", (event) => {
  const coord = getGridCoord(event);
  if (!coord || gameOver || isLocked || board[coord.row][coord.col] !== EMPTY) return;

  // Touch devices: first tap previews, second tap (or the confirm button) commits.
  if (lastPointerType === "touch") {
    if (pendingPos && pendingPos.row === coord.row && pendingPos.col === coord.col) {
      void placeStone(coord);
    } else {
      pendingPos = coord;
      confirmMoveBtn.classList.remove("hidden");
      setStatus(
        `(${coord.row + 1}, ${coord.col + 1})에 착수할까요? 한 번 더 탭하거나 버튼을 누르세요`,
      );
      drawBoard();
    }
    return;
  }

  void placeStone(coord);
});

confirmMoveBtn.addEventListener("click", () => {
  if (pendingPos) void placeStone(pendingPos);
});

canvas.addEventListener("keydown", (event) => {
  const keys = ["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"];
  if (keys.includes(event.key)) {
    event.preventDefault();
    const current = hoverPos ?? { row: 7, col: 7 };
    const next = {
      row: Math.min(SIZE - 1, Math.max(0, current.row + (event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0))),
      col: Math.min(SIZE - 1, Math.max(0, current.col + (event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0))),
    };
    hoverPos = next;
    drawBoard();
    return;
  }
  if (event.key === "Enter" || event.key === " ") {
    event.preventDefault();
    if (hoverPos) void placeStone(hoverPos);
  }
});

// ---------------------------------------------------------------------------
// Undo / reset / purchase
// ---------------------------------------------------------------------------
async function undoMove() {
  if (isBootstrapping || isLocked || gameOver || gameId === null) return;
  if (ply * 2 <= undoFloor && history.length === 0) return;
  if (!passActive && freeUndoUsed) {
    showToast("일반 모드에서는 무르기를 1회만 사용할 수 있습니다. 승리 패스를 구매하면 무제한입니다!");
    return;
  }

  pendingPos = null;
  confirmMoveBtn.classList.add("hidden");
  trialHintMove = null;
  hideUpsell();
  isLocked = true;

  try {
    const data = await postJson("/api/game/undo", { gameId }, passActive);
    if (data && Array.isArray(data.board)) board = data.board;
    if (data && Number.isInteger(data.ply) && data.ply >= 0) ply = data.ply;
    if (data && Number.isInteger(data.undoFloor) && data.undoFloor >= 0) {
      undoFloor = data.undoFloor;
    }
    if (data && typeof data.freeUndoUsed === "boolean") freeUndoUsed = data.freeUndoUsed;
    else if (!passActive) freeUndoUsed = true;
    history = [];
    hintMove = null;
    winningLine = null;
    setStatus("무르기 완료. 흑돌(당신) 차례입니다");
    updatePassUI();
  } catch (error) {
    showToast(error instanceof Error ? error.message : "무르기에 실패했습니다.", true);
  } finally {
    isLocked = false;
    drawBoard();
  }
}

async function resetGame() {
  if (isBootstrapping || isResetting) return;

  const wasGameOver = gameOver;
  const hadMoves = ply > 0 || history.length > 0;

  if (passActive && !wasGameOver && gameId && hadMoves) {
    const message =
      remainingGames > 0
        ? "진행 중인 패스 게임을 포기하고 새 게임을 시작할까요?\n새 게임에 승리 패스 1판이 사용됩니다."
        : "마지막 패스 게임을 포기하고 새 게임을 시작할까요?\n남은 패스가 없어 일반 모드로 진행됩니다.";
    if (!window.confirm(message)) return;
  }

  gameGeneration += 1;
  board = createBoard();
  history = [];
  hoverPos = null;
  hintMove = null;
  trialHintMove = null;
  pendingPos = null;
  winningLine = null;
  gameOver = false;
  isLocked = false;
  freeUndoUsed = false;
  upsellCount = 0;
  lastUpsellPly = -100;
  confirmMoveBtn.classList.add("hidden");
  hideUpsell();
  setStatus("새 게임! 흑돌(당신) 차례입니다");
  updatePassUI();
  drawBoard();

  isResetting = true;
  resetBtn.disabled = true;
  try {
    if (passActive) {
      if (gameId && (wasGameOver || hadMoves)) {
        const data = await requestGame({ abandon: true });
        if (!data.gameId && !data.passActive) {
          await startFreeGame({ resume: false });
        }
      }
      // No session yet (or no moves): keep the pass and let the first move consume it.
    } else {
      await startFreeGame({ resume: false });
    }
  } catch (error) {
    showToast(error instanceof Error ? error.message : "게임을 시작하지 못했습니다.", true);
  } finally {
    isResetting = false;
    resetBtn.disabled = false;
  }
}

async function buyWithPayPal() {
  if (buyPaypalBtn.disabled) return;
  const original = buyPaypalBtn.textContent;
  buyPaypalBtn.disabled = true;
  buyPaypalBtn.textContent = "PayPal로 이동 중…";
  try {
    const data = await postJson("/api/paypal/create-order", {}, false);
    if (!data || typeof data.approveUrl !== "string") {
      throw new Error("PayPal 주문을 생성하지 못했습니다.");
    }
    window.location.assign(data.approveUrl);
  } catch (error) {
    showToast(error instanceof Error ? error.message : "PayPal 결제를 시작하지 못했습니다.", true);
    buyPaypalBtn.disabled = false;
    buyPaypalBtn.textContent = original;
  }
}

/** Stores an issued pass token, then starts/refreshes the covered game. */
async function applyPassToken(data) {
  if (!data || typeof data.token !== "string" || data.token.length === 0) return false;
  setToken(data.token);
  passActive = Number(data.remainingGames) > 0;
  remainingGames = Number.isInteger(data.remainingGames) ? data.remainingGames : 0;
  updatePassUI();

  try {
    await requestGame({});
    if (playerId) {
      const hadPending = pendingStreak !== null;
      try {
        const restored = await postJson("/api/player/restore", { playerId });
        if (restored && restored.profile) {
          applyPlayerProfile(restored.profile);
          if (hadPending && restored.profile.pendingStreak === null && currentStreak > 0) {
            showToast(`🔥 ${currentStreak}연승 기록이 복구되었습니다!`);
          }
        }
      } catch {
        // Fallback to the locally cached pending streak.
        if (pendingStreak && Date.now() - pendingStreak.lostAt <= PENDING_STREAK_TTL_MS) {
          currentStreak = pendingStreak.streak;
          bestStreak = Math.max(bestStreak, currentStreak);
          writeStored(STREAK_KEY, String(currentStreak));
          writeStored(BEST_STREAK_KEY, String(bestStreak));
          clearPendingStreak();
          updateRetentionUI();
        }
      }
    }
  } catch {
    // The first /api/move will lazily start the pass game instead.
    updatePassUI();
  }
  return true;
}

// ---------------------------------------------------------------------------
// Daily puzzle, share card and cross-tab retention sync
// ---------------------------------------------------------------------------
async function startDailyPuzzle() {
  if (isBootstrapping || isLocked || isResetting) return;
  isLocked = true;
  try {
    const data = await postJson("/api/puzzle/start", playerId ? { playerId } : {}, false);
    applyGameStart(data, { remember: false });
    isDailyPuzzle = true;
    dailyPuzzleDate = typeof data.puzzleDate === "string" ? data.puzzleDate : kstDateString();
    setStatus(`🧩 오늘의 퍼즐 · ${data.puzzleTitle ?? "중반 국면"} — 5목을 완성하세요!`);
    drawBoard();
  } catch (error) {
    showToast(error instanceof Error ? error.message : "퍼즐을 불러오지 못했습니다.", true);
  } finally {
    isLocked = false;
  }
}

function shareChallengeUrl() {
  return `${window.location.origin}/?challenge=${Math.max(1, bestStreak)}`;
}

function shareChallengeText() {
  if (bestStreak <= 0) return "GOMOKU PRO 오목 AI에 도전! 내 기록 깰 수 있어?";
  return `GOMOKU PRO에서 ${bestStreak}연승(${getTier(bestStreak).label}) 달성! 내 기록 깰 수 있어?`;
}

function drawShareCard() {
  const cardCtx = shareCanvas.getContext("2d");
  if (!cardCtx) return;
  const width = shareCanvas.width;
  const height = shareCanvas.height;

  const background = cardCtx.createLinearGradient(0, 0, width, height);
  background.addColorStop(0, "#0b1220");
  background.addColorStop(0.55, "#16213a");
  background.addColorStop(1, "#221d18");
  cardCtx.fillStyle = background;
  cardCtx.fillRect(0, 0, width, height);

  // Board motif.
  cardCtx.save();
  cardCtx.globalAlpha = 0.18;
  cardCtx.strokeStyle = "#f5b942";
  cardCtx.lineWidth = 2;
  const step = 54;
  const startX = width - 430;
  const startY = 120;
  for (let index = 0; index < 6; index += 1) {
    cardCtx.beginPath();
    cardCtx.moveTo(startX, startY + index * step);
    cardCtx.lineTo(startX + step * 5, startY + index * step);
    cardCtx.stroke();
    cardCtx.beginPath();
    cardCtx.moveTo(startX + index * step, startY);
    cardCtx.lineTo(startX + index * step, startY + step * 5);
    cardCtx.stroke();
  }
  const motif = [
    [2, 2, "#05080f"],
    [3, 3, "#f8fafc"],
    [2, 3, "#05080f"],
    [3, 2, "#f8fafc"],
    [1, 2, "#05080f"],
  ];
  for (const [row, col, color] of motif) {
    cardCtx.beginPath();
    cardCtx.arc(startX + col * step, startY + row * step, 22, 0, Math.PI * 2);
    cardCtx.fillStyle = color;
    cardCtx.fill();
  }
  cardCtx.restore();

  cardCtx.strokeStyle = "rgba(245, 185, 66, 0.75)";
  cardCtx.lineWidth = 6;
  cardCtx.strokeRect(26, 26, width - 52, height - 52);

  cardCtx.textAlign = "left";
  cardCtx.textBaseline = "alphabetic";
  cardCtx.fillStyle = "#f5b942";
  cardCtx.font = "800 34px -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif";
  cardCtx.fillText("GOMOKU PRO", 72, 112);

  cardCtx.fillStyle = "#94a3b8";
  cardCtx.font = "600 24px -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif";
  cardCtx.fillText("VICTORY PASS · 15×15", 72, 152);

  cardCtx.fillStyle = "#f8fafc";
  cardCtx.font = "800 110px -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif";
  cardCtx.fillText(`${bestStreak}연승`, 72, 300);

  cardCtx.fillStyle = "#fde68a";
  cardCtx.font = "800 44px -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif";
  cardCtx.fillText(getTier(bestStreak).label, 72, 372);

  cardCtx.fillStyle = "#cbd5e1";
  cardCtx.font = "600 26px -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif";
  cardCtx.fillText(`현재 ${currentStreak}연승 · 최고 ${bestStreak}연승`, 72, 430);

  cardCtx.fillStyle = "#94a3b8";
  cardCtx.font = "500 22px -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif";
  cardCtx.fillText("이 기록을 깰 수 있어?", 72, 500);

  cardCtx.fillStyle = "#f5b942";
  cardCtx.font = "700 24px -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif";
  cardCtx.fillText(shareChallengeUrl(), 72, 552);
}

function openShareModal() {
  drawShareCard();
  shareHint.textContent = "";
  shareModal.classList.remove("hidden");
  shareCloseBtn.focus();
}

function closeShareModal() {
  shareModal.classList.add("hidden");
}

async function copyChallengeLink() {
  const value = `${shareChallengeText()}\n${shareChallengeUrl()}`;
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(value);
    } else {
      const area = document.createElement("textarea");
      area.value = value;
      area.setAttribute("readonly", "");
      document.body.appendChild(area);
      area.select();
      document.execCommand("copy");
      area.remove();
    }
    shareHint.textContent = "도전장 링크가 복사되었습니다.";
    showToast("📤 도전장 링크가 복사되었습니다!");
  } catch {
    shareHint.textContent = `복사하지 못했습니다: ${shareChallengeUrl()}`;
  }
}

async function shareChallenge() {
  const text = shareChallengeText();
  const url = shareChallengeUrl();

  try {
    if (navigator.share) {
      if (navigator.canShare && shareCanvas.toBlob) {
        const blob = await new Promise((resolve) => shareCanvas.toBlob(resolve, "image/png"));
        if (blob) {
          const file = new File([blob], "gomoku-challenge.png", { type: "image/png" });
          if (navigator.canShare({ files: [file] })) {
            await navigator.share({ title: "GOMOKU PRO 도전장", text, url, files: [file] });
            return;
          }
        }
      }
      await navigator.share({ title: "GOMOKU PRO 도전장", text, url });
      return;
    }
  } catch {
    // Cancelled or unsupported: fall back to copying the link.
  }
  await copyChallengeLink();
}

function saveShareCard() {
  const link = document.createElement("a");
  link.download = `gomoku-${bestStreak}streak.png`;
  link.href = shareCanvas.toDataURL("image/png");
  link.click();
}

function checkChallengeParam() {
  const target = Number(new URLSearchParams(window.location.search).get("challenge") || 0);
  if (Number.isFinite(target) && target > 0) {
    setStatus(`⚔️ 도전장 도착! 친구의 ${Math.floor(target)}연승 기록을 깨보세요!`);
  }
}

dailyPuzzleBtn.addEventListener("click", () => {
  if (new URLSearchParams(window.location.search).get("puzzle") === "1") {
    void startDailyPuzzle();
    return;
  }
  const puzzleUrl = `${window.location.origin}/?puzzle=1`;
  const opened = window.open(puzzleUrl, "_blank");
  if (opened) {
    try {
      opened.opener = null;
    } catch {
      // Cross-origin restrictions may reject this; the tab is already open.
    }
  } else {
    window.location.assign(puzzleUrl);
  }
});
shareBtn.addEventListener("click", openShareModal);
shareCloseBtn.addEventListener("click", closeShareModal);
shareModal.addEventListener("click", (event) => {
  if (event.target === shareModal) closeShareModal();
});
shareNativeBtn.addEventListener("click", () => {
  void shareChallenge();
});
copyLinkBtn.addEventListener("click", () => {
  void copyChallengeLink();
});
saveCardBtn.addEventListener("click", saveShareCard);
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && !shareModal.classList.contains("hidden")) closeShareModal();
});

window.addEventListener("storage", (event) => {
  if (event.key !== null && !event.key.startsWith("gomoku_")) return;
  currentStreak = readStoredNumber(STREAK_KEY, 0);
  bestStreak = readStoredNumber(BEST_STREAK_KEY, 0);
  pendingStreak = readPendingStreak();
  dailyDone = readStored(DAILY_DONE_KEY);
  updateRetentionUI();
});
window.addEventListener("focus", () => {
  currentStreak = readStoredNumber(STREAK_KEY, 0);
  bestStreak = readStoredNumber(BEST_STREAK_KEY, 0);
  dailyDone = readStored(DAILY_DONE_KEY);
  updateRetentionUI();
  void refreshPlayerProfile();
});

undoBtn.addEventListener("click", undoMove);
resetBtn.addEventListener("click", () => {
  void resetGame();
});
buyPaypalBtn.addEventListener("click", () => {
  void buyWithPayPal();
});
upsellCtaBtn.addEventListener("click", () => {
  void buyWithPayPal();
});
upsellDismissBtn.addEventListener("click", hideUpsell);
freeHintBtn.addEventListener("click", () => {
  if (passActive || freeHintLeft <= 0 || gameOver) return;
  const hint = computeLocalTrialHint();
  if (!hint) return;

  trialHintMove = hint;
  freeHintLeft = 0;
  try {
    localStorage.setItem(TRIAL_KEY, "1");
  } catch {
    // Storage disabled: the trial still lasts for this page view.
  }
  updatePassUI();
  setStatus("✨ 무료 맛보기 황금 수가 표시되었습니다. 이 수를 두어 보세요!");
  drawBoard();
});
hintToggle.addEventListener("change", () => {
  drawBoard();
});

window.addEventListener(
  "pointerdown",
  () => {
    getAudioContext();
  },
  { once: true },
);

// ---------------------------------------------------------------------------
// Bootstrap
// ---------------------------------------------------------------------------
async function initSession() {
  const params = new URLSearchParams(window.location.search);
  const paypalReturn = params.get("paypal_return");
  const paypalOrderId = params.get("token");
  const paypalCanceled = params.get("paypal_canceled");

  await initPlayer();

  if (params.get("puzzle") === "1") {
    document.title = "GOMOKU PRO — 오늘의 퍼즐";
    isBootstrapping = false;
    await startDailyPuzzle();
    updateRetentionUI();
    return;
  }

  if (paypalReturn && paypalOrderId) {
    setStatus("PayPal 결제 확인 중…");
    try {
      const data = await postJson("/api/paypal/capture", { orderId: paypalOrderId }, false);
      if (await applyPassToken(data)) {
        setStatus("🏆 승리 패스 활성화 완료! 첫 수를 두세요.");
      }
    } catch (error) {
      showToast(error instanceof Error ? error.message : "PayPal 결제 확인에 실패했습니다.", true);
      setStatus("PayPal 결제를 확인하지 못했습니다. 다시 시도해 주세요.");
    }
    window.history.replaceState({}, "", "/");
    isBootstrapping = false;
    updatePassUI();
    drawBoard();
    return;
  }

  if (paypalCanceled) {
    showToast("PayPal 결제가 취소되었습니다.");
    window.history.replaceState({}, "", "/");
  }

  try {
    if (getToken()) {
      const data = await getPassStatus();
      if (data) {
        passActive = Boolean(data.passActive);
        remainingGames = Number.isInteger(data.remainingGames) ? data.remainingGames : 0;
      }
      if (data && data.passActive) {
        const resumed = await requestGame({ resume: true });
        if (resumed && resumed.gameId) {
          setStatus("이전 패스 게임을 이어갑니다. 흑돌(당신) 차례입니다");
        }
      } else {
        await startFreeGame({ resume: true });
      }
    } else {
      await startFreeGame({ resume: true });
    }
  } catch (error) {
    // Offline or expired token: the first move will retry the session start.
    showToast(error instanceof Error ? error.message : "게임을 불러오지 못했습니다.", true);
  }

  isBootstrapping = false;
  checkChallengeParam();
  updatePassUI();
  drawBoard();
}

updateRetentionUI();
updatePassUI();
drawBoard();
void initSession();
