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
const PAD = 44;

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
const buyPassBtn = document.getElementById("buyPassBtn");
const buyPaypalBtn = document.getElementById("buyPaypalBtn");
const toast = document.getElementById("toast");

if (
  !statusBanner ||
  !passBadge ||
  !passCounterText ||
  !hintToggle ||
  !undoLeftEl ||
  !undoBtn ||
  !resetBtn ||
  !buyPassBtn ||
  !buyPaypalBtn ||
  !toast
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
function setStatus(message) {
  statusBanner.textContent = message;
}

function showToast(message, isError = false) {
  toast.textContent = message;
  toast.classList.toggle("error", isError);
  toast.classList.add("visible");
  window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => toast.classList.remove("visible"), 3800);
}

function updatePassUI() {
  if (passActive) {
    passBadge.classList.add("active");
    passBadge.textContent =
      remainingGames > 0 ? `🏆 승리 패스 · 추가 ${remainingGames}판` : "🏆 마지막 패스 게임";
    passCounterText.textContent =
      remainingGames > 0
        ? `사용 가능: ${remainingGames}판 (힌트 + 무제한 무르기)`
        : "마지막 패스 게임 진행 중";
    undoLeftEl.textContent = "∞";
  } else {
    passBadge.classList.remove("active");
    passBadge.textContent = "일반 AI 모드";
    passCounterText.textContent = "보유 패스: 없음";
    undoLeftEl.textContent = freeUndoUsed ? "0" : "1";
  }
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
  if (passActive && hintToggle.checked && hintMove && !gameOver) {
    const hx = PAD + hintMove.col * step;
    const hy = PAD + hintMove.row * step;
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

  // Hover preview.
  if (hoverPos && !gameOver && !isLocked && board[hoverPos.row]?.[hoverPos.col] === EMPTY) {
    ctx.beginPath();
    ctx.arc(PAD + hoverPos.col * step, PAD + hoverPos.row * step, step * 0.42, 0, Math.PI * 2);
    ctx.fillStyle = "rgba(15, 23, 42, 0.3)";
    ctx.fill();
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

function shouldPulse() {
  return passActive && hintToggle.checked && hintMove !== null && !gameOver;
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
  if (gameOver || isLocked) return;
  if (!coord || board[coord.row]?.[coord.col] !== EMPTY) return;

  const generation = gameGeneration;
  isLocked = true;
  board[coord.row][coord.col] = PLAYER;
  history.push({ row: coord.row, col: coord.col, player: PLAYER });
  hintMove = null;
  winningLine = null;
  playStoneSound(false);
  setStatus("AI가 다음 수를 계산 중입니다…");
  drawBoard();

  try {
    const data = await postJson("/api/move", { board, lastMove: coord });
    if (generation !== gameGeneration) return;
    applyMoveResponse(data);
  } catch (error) {
    if (generation !== gameGeneration) return;
    board[coord.row][coord.col] = EMPTY;
    const last = history[history.length - 1];
    if (last && last.row === coord.row && last.col === coord.col && last.player === PLAYER) {
      history.pop();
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
  updatePassUI();

  if (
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

  hintMove = data && data.hintMove ? data.hintMove : null;
  winningLine = data && Array.isArray(data.winningLine) ? data.winningLine : null;

  if (data && data.status === "player_win") {
    gameOver = true;
    playWinSound();
    setStatus("🎉 축하합니다! 당신이 승리했습니다!");
  } else if (data && data.status === "ai_win") {
    gameOver = true;
    playLoseSound();
    setStatus("AI가 승리했습니다. 승리 패스로 설욕해 보세요!");
  } else if (data && data.status === "draw") {
    gameOver = true;
    setStatus("무승부입니다!");
  } else {
    setStatus("흑돌(당신) 차례입니다");
  }
}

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
  void placeStone(getGridCoord(event));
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
function undoMove() {
  if (isLocked || gameOver || history.length === 0) return;
  if (!passActive && freeUndoUsed) {
    showToast("일반 모드에서는 무르기를 1회만 사용할 수 있습니다. 승리 패스를 구매하면 무제한입니다!");
    return;
  }

  const last = history[history.length - 1];
  if (!last) return;

  if (last.player === AI) {
    board[last.row][last.col] = EMPTY;
    history.pop();
    const previous = history[history.length - 1];
    if (previous && previous.player === PLAYER) {
      board[previous.row][previous.col] = EMPTY;
      history.pop();
    }
  } else {
    board[last.row][last.col] = EMPTY;
    history.pop();
  }

  if (!passActive) freeUndoUsed = true;
  hintMove = null;
  winningLine = null;
  setStatus("흑돌(당신) 차례입니다");
  updatePassUI();
  drawBoard();
}

async function resetGame() {
  gameGeneration += 1;
  board = createBoard();
  history = [];
  hoverPos = null;
  hintMove = null;
  winningLine = null;
  gameOver = false;
  isLocked = false;
  freeUndoUsed = false;
  setStatus("새 게임! 흑돌(당신) 차례입니다");
  updatePassUI();
  drawBoard();

  if (getToken()) {
    try {
      const data = await postJson("/api/game/start", {});
      passActive = Boolean(data.passActive);
      remainingGames = Number.isInteger(data.remainingGames) ? data.remainingGames : 0;
      updatePassUI();
    } catch (error) {
      showToast(error instanceof Error ? error.message : "패스 상태를 확인하지 못했습니다.", true);
    }
  }
}

async function buyPass() {
  if (buyPassBtn.disabled) return;
  const original = buyPassBtn.textContent;
  buyPassBtn.disabled = true;
  buyPassBtn.textContent = "Stripe 결제창으로 이동 중…";
  try {
    const response = await fetch("/api/checkout", { method: "POST" });
    let data = null;
    try {
      data = await response.json();
    } catch {
      data = null;
    }
    if (!response.ok || !data || typeof data.url !== "string") {
      const message =
        data && typeof data.error === "string" ? data.error : "결제 세션을 생성하지 못했습니다.";
      throw new Error(message);
    }
    window.location.assign(data.url);
  } catch (error) {
    showToast(error instanceof Error ? error.message : "결제를 시작하지 못했습니다.", true);
    buyPassBtn.disabled = false;
    buyPassBtn.textContent = original;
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
    const started = await postJson("/api/game/start", {});
    passActive = Boolean(started.passActive);
    remainingGames = Number.isInteger(started.remainingGames) ? started.remainingGames : 0;
    updatePassUI();
  } catch {
    // The first /api/move will lazily cover the game instead.
  }
  return true;
}

undoBtn.addEventListener("click", undoMove);
resetBtn.addEventListener("click", () => {
  void resetGame();
});
buyPassBtn.addEventListener("click", () => {
  void buyPass();
});
buyPaypalBtn.addEventListener("click", () => {
  void buyWithPayPal();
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
  const stripeSessionId = params.get("session_id");
  const stripeCanceled = params.get("canceled");
  const paypalReturn = params.get("paypal_return");
  const paypalOrderId = params.get("token");
  const paypalCanceled = params.get("paypal_canceled");

  if (stripeSessionId) {
    setStatus("결제 승인 확인 중…");
    try {
      const data = await postJson("/api/session/exchange", { sessionId: stripeSessionId }, false);
      if (await applyPassToken(data)) {
        setStatus("🏆 승리 패스 활성화 완료! 첫 수를 두세요.");
      }
    } catch (error) {
      showToast(error instanceof Error ? error.message : "결제 확인에 실패했습니다.", true);
      setStatus("결제를 확인하지 못했습니다. 다시 시도해 주세요.");
    }
    window.history.replaceState({}, "", "/");
  } else if (paypalReturn && paypalOrderId) {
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
  } else if (stripeCanceled) {
    showToast("결제가 취소되었습니다.");
    window.history.replaceState({}, "", "/");
  } else if (paypalCanceled) {
    showToast("PayPal 결제가 취소되었습니다.");
    window.history.replaceState({}, "", "/");
  } else if (getToken()) {
    try {
      const data = await getPassStatus();
      if (data) {
        passActive = Boolean(data.passActive);
        remainingGames = Number.isInteger(data.remainingGames) ? data.remainingGames : 0;
      }
    } catch {
      // Offline or expired token: keep playing in normal mode.
    }
  }

  updatePassUI();
  drawBoard();
}

updatePassUI();
drawBoard();
void initSession();
