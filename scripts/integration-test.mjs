/**
 * Local end-to-end check against `npx wrangler dev`.
 * Usage: node scripts/integration-test.mjs
 *
 * Starts a mock PayPal API on 127.0.0.1:8901 (the Worker reaches it through
 * PAYPAL_API_BASE in .dev.vars). Never run this against production.
 */
import assert from "node:assert/strict";
import { createServer } from "node:http";

const BASE_URL = process.env.BASE_URL ?? "http://127.0.0.1:8787";
const GAME_ID_PATTERN = /^[a-f0-9]{32}$/;

// ---------------------------------------------------------------------------
// Mock PayPal API
// ---------------------------------------------------------------------------
let mockOrderCounter = 0;
const mockRunPrefix = Date.now().toString(36).toUpperCase();

function nextOrderId() {
  mockOrderCounter += 1;
  return `MOCK${mockRunPrefix}${String(mockOrderCounter).padStart(3, "0")}`;
}

function mockCapturePayload(orderId) {
  return {
    id: orderId,
    status: "COMPLETED",
    purchase_units: [
      {
        payments: {
          captures: [
            {
              id: `CAP${orderId}`,
              status: "COMPLETED",
              amount: { value: "1.00", currency_code: "USD" },
            },
          ],
        },
      },
    ],
  };
}

const paypalMock = createServer((req, res) => {
  let body = "";
  req.on("data", (chunk) => {
    body += chunk;
  });
  req.on("end", () => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1:8901");
    res.setHeader("Content-Type", "application/json");

    if (url.pathname === "/v1/oauth2/token") {
      res.end(JSON.stringify({ access_token: "mock-access-token", expires_in: 3600 }));
      return;
    }

    if (url.pathname === "/v2/checkout/orders" && req.method === "POST") {
      const orderId = nextOrderId();
      res.end(
        JSON.stringify({
          id: orderId,
          status: "PAYER_ACTION_REQUIRED",
          links: [
            { rel: "self", href: `http://127.0.0.1:8901/v2/checkout/orders/${orderId}` },
            {
              rel: "payer-action",
              href: `https://www.sandbox.paypal.com/checkoutnow?token=${orderId}`,
            },
          ],
        }),
      );
      return;
    }

    const captureMatch = /^\/v2\/checkout\/orders\/([A-Z0-9]+)\/capture$/.exec(url.pathname);
    if (captureMatch) {
      res.end(JSON.stringify(mockCapturePayload(captureMatch[1])));
      return;
    }

    const orderMatch = /^\/v2\/checkout\/orders\/([A-Z0-9]+)$/.exec(url.pathname);
    if (orderMatch) {
      res.end(JSON.stringify(mockCapturePayload(orderMatch[1])));
      return;
    }

    if (url.pathname === "/v1/notifications/verify-webhook-signature") {
      let verified = true;
      try {
        const parsed = JSON.parse(body);
        verified = parsed.transmission_sig !== "bad-signature";
      } catch {
        verified = false;
      }
      res.end(JSON.stringify({ verification_status: verified ? "SUCCESS" : "FAILURE" }));
      return;
    }

    res.statusCode = 404;
    res.end(JSON.stringify({ error: "mock route not found" }));
  });
});

await new Promise((resolve) => paypalMock.listen(8901, "127.0.0.1", resolve));

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
async function jsonFetch(path, options = {}) {
  const response = await fetch(`${BASE_URL}${path}`, options);
  let body = null;
  try {
    body = await response.json();
  } catch {
    body = null;
  }
  return { response, body };
}

function jsonHeaders(extra = {}) {
  return { "Content-Type": "application/json", ...extra };
}

const results = [];
function pass(name) {
  results.push(name);
  console.log(`✔ ${name}`);
}

// 1. Static assets -----------------------------------------------------------
{
  const response = await fetch(`${BASE_URL}/`);
  assert.equal(response.status, 200);
  const html = await response.text();
  assert.ok(html.includes("GOMOKU"));
  assert.ok(html.includes("buyPaypalBtn"));
  assert.ok(!html.includes("buyPassBtn"));
  pass("static index.html is served (PayPal only)");
}

// 1b. Anonymous player profile ----------------------------------------------
let playerId = "";
{
  const initialized = await jsonFetch("/api/player/init", {
    method: "POST",
    headers: jsonHeaders(),
    body: JSON.stringify({ legacyStreak: 2, legacyBest: 5 }),
  });
  assert.equal(initialized.response.status, 200);
  assert.match(initialized.body.playerId, GAME_ID_PATTERN);
  assert.equal(initialized.body.profile.streak, 2);
  assert.equal(initialized.body.profile.bestStreak, 5);
  playerId = initialized.body.playerId;

  const again = await jsonFetch("/api/player/init", {
    method: "POST",
    headers: jsonHeaders(),
    body: JSON.stringify({ playerId, legacyStreak: 99 }),
  });
  assert.equal(again.body.playerId, playerId);
  assert.equal(again.body.profile.streak, 2);

  const state = await jsonFetch("/api/player/state", {
    method: "POST",
    headers: jsonHeaders(),
    body: JSON.stringify({ playerId }),
  });
  assert.equal(state.body.profile.bestStreak, 5);

  const restoreWithoutPass = await jsonFetch("/api/player/restore", {
    method: "POST",
    headers: jsonHeaders(),
    body: JSON.stringify({ playerId }),
  });
  assert.equal(restoreWithoutPass.response.status, 401);
  pass("anonymous player profile persists and restore requires a pass");
}

// 2. Free game is server-authoritative ---------------------------------------
let freeGameId = "";
{
  const started = await jsonFetch("/api/game/start", {
    method: "POST",
    headers: jsonHeaders(),
    body: JSON.stringify({ playerId }),
  });
  assert.equal(started.response.status, 200);
  assert.equal(started.body.passActive, false);
  assert.match(started.body.gameId, GAME_ID_PATTERN);
  assert.equal(started.body.ply, 0);
  assert.equal(started.body.board.length, 15);
  freeGameId = started.body.gameId;

  const moved = await jsonFetch("/api/move", {
    method: "POST",
    headers: jsonHeaders(),
    body: JSON.stringify({ gameId: freeGameId, move: { row: 7, col: 7 }, ply: 0 }),
  });
  assert.equal(moved.response.status, 200);
  assert.equal(moved.body.board[7][7], 1);
  assert.ok(moved.body.aiMove);
  assert.equal(moved.body.board[moved.body.aiMove.row][moved.body.aiMove.col], 2);
  assert.equal(moved.body.hintMove, null);
  assert.equal(moved.body.ply, 1);

  const replay = await jsonFetch("/api/move", {
    method: "POST",
    headers: jsonHeaders(),
    body: JSON.stringify({ gameId: freeGameId, move: { row: 8, col: 8 }, ply: 0 }),
  });
  assert.equal(replay.response.status, 409);

  const undone = await jsonFetch("/api/game/undo", {
    method: "POST",
    headers: jsonHeaders(),
    body: JSON.stringify({ gameId: freeGameId }),
  });
  assert.equal(undone.response.status, 200);
  assert.equal(undone.body.ply, 0);
  assert.equal(undone.body.board.flat().filter((cell) => cell !== 0).length, 0);
  assert.equal(undone.body.freeUndoUsed, true);

  const secondUndo = await jsonFetch("/api/game/undo", {
    method: "POST",
    headers: jsonHeaders(),
    body: JSON.stringify({ gameId: freeGameId }),
  });
  assert.equal(secondUndo.response.status, 409);

  const resumed = await jsonFetch("/api/game/start", {
    method: "POST",
    headers: jsonHeaders(),
    body: JSON.stringify({ resume: true, gameId: freeGameId }),
  });
  assert.equal(resumed.body.gameId, freeGameId);
  assert.equal(resumed.body.freeUndoUsed, true);
  pass("free game: server board, replay rejection, one undo, resume");
}

// 3. Malformed session payloads ---------------------------------------------
{
  const malformed = await jsonFetch("/api/move", {
    method: "POST",
    headers: jsonHeaders(),
    body: "{not json",
  });
  assert.equal(malformed.response.status, 400);

  const missingId = await jsonFetch("/api/move", {
    method: "POST",
    headers: jsonHeaders(),
    body: JSON.stringify({ move: { row: 7, col: 7 }, ply: 0 }),
  });
  assert.equal(missingId.response.status, 400);

  const badCoordinate = await jsonFetch("/api/move", {
    method: "POST",
    headers: jsonHeaders(),
    body: JSON.stringify({ gameId: freeGameId, move: { row: -1, col: 0 }, ply: 0 }),
  });
  assert.equal(badCoordinate.response.status, 400);

  const stalePly = await jsonFetch("/api/move", {
    method: "POST",
    headers: jsonHeaders(),
    body: JSON.stringify({ gameId: freeGameId, move: { row: 7, col: 7 }, ply: 99 }),
  });
  assert.equal(stalePly.response.status, 409);
  pass("malformed gameId, coordinate and stale ply rejected");
}

// 3b. Daily puzzle is a server-seeded free game -----------------------------
{
  const started = await jsonFetch("/api/puzzle/start", {
    method: "POST",
    headers: jsonHeaders(),
    body: "{}",
  });
  assert.equal(started.response.status, 200);
  assert.match(started.body.gameId, GAME_ID_PATTERN);
  assert.match(started.body.puzzleDate, /^\d{4}-\d{2}-\d{2}$/);
  assert.ok(started.body.ply >= 4);
  assert.equal(started.body.undoFloor, started.body.ply * 2);
  assert.equal(
    started.body.board.flat().filter((cell) => cell !== 0).length,
    started.body.undoFloor,
  );

  let puzzleMove = null;
  for (let row = 0; row < 15 && !puzzleMove; row += 1) {
    for (let col = 0; col < 15; col += 1) {
      if (started.body.board[row][col] === 0) {
        puzzleMove = { row, col };
        break;
      }
    }
  }
  assert.ok(puzzleMove);

  const moved = await jsonFetch("/api/move", {
    method: "POST",
    headers: jsonHeaders(),
    body: JSON.stringify({
      gameId: started.body.gameId,
      move: puzzleMove,
      ply: started.body.ply,
    }),
  });
  assert.equal(moved.response.status, 200);
  assert.ok(moved.body.aiMove);

  const undone = await jsonFetch("/api/game/undo", {
    method: "POST",
    headers: jsonHeaders(),
    body: JSON.stringify({ gameId: started.body.gameId }),
  });
  assert.equal(undone.response.status, 200);
  assert.equal(undone.body.ply, started.body.ply);

  const belowFloor = await jsonFetch("/api/game/undo", {
    method: "POST",
    headers: jsonHeaders(),
    body: JSON.stringify({ gameId: started.body.gameId }),
  });
  assert.equal(belowFloor.response.status, 409);
  pass("daily puzzle: server-seeded board and undo floor");
}

// 4. PayPal: create -> capture -> pass ---------------------------------------
let paypalOrderId = "";
let token = "";
{
  const created = await jsonFetch("/api/paypal/create-order", {
    method: "POST",
    headers: jsonHeaders(),
    body: "{}",
  });
  assert.equal(created.response.status, 200);
  assert.match(created.body.approveUrl, /^https:\/\/www\.sandbox\.paypal\.com\//);
  paypalOrderId = created.body.orderId;

  const captured = await jsonFetch("/api/paypal/capture", {
    method: "POST",
    headers: jsonHeaders(),
    body: JSON.stringify({ orderId: paypalOrderId }),
  });
  assert.equal(captured.response.status, 200);
  assert.equal(captured.body.remainingGames, 3);
  token = captured.body.token;
  pass("PayPal order creation and capture issue a pass token");
}

// 5. Pass game: Durable Object session, hint, replay bypass, undo -----------
let passGameId = "";
{
  const auth = jsonHeaders({ Authorization: `Bearer ${token}` });
  const first = await jsonFetch("/api/game/start", {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ playerId }),
  });
  assert.equal(first.body.passActive, true);
  assert.equal(first.body.remainingGames, 2);
  assert.match(first.body.gameId, GAME_ID_PATTERN);
  assert.equal(first.body.ply, 0);
  passGameId = first.body.gameId;

  const second = await jsonFetch("/api/game/start", {
    method: "POST",
    headers: auth,
    body: "{}",
  });
  assert.equal(second.body.gameId, passGameId);
  assert.equal(second.body.remainingGames, 2);

  const moved = await jsonFetch("/api/move", {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ gameId: passGameId, move: { row: 7, col: 7 }, ply: 0 }),
  });
  assert.equal(moved.response.status, 200);
  assert.equal(moved.body.passActive, true);
  assert.equal(moved.body.remainingGames, 2);
  assert.equal(moved.body.ply, 1);
  assert.equal(moved.body.board[7][7], 1);
  assert.ok(moved.body.aiMove);
  assert.ok(moved.body.hintMove);

  const replay = await jsonFetch("/api/move", {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ gameId: passGameId, move: { row: 8, col: 8 }, ply: 0 }),
  });
  assert.equal(replay.response.status, 409);

  const boardBypass = await jsonFetch("/api/move", {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ board: first.body.board, lastMove: { row: 7, col: 7 } }),
  });
  assert.equal(boardBypass.response.status, 400);

  const noAuthUndo = await jsonFetch("/api/game/undo", {
    method: "POST",
    headers: jsonHeaders(),
    body: JSON.stringify({ gameId: passGameId }),
  });
  assert.notEqual(noAuthUndo.response.status, 200);

  const undone = await jsonFetch("/api/game/undo", {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ gameId: passGameId }),
  });
  assert.equal(undone.response.status, 200);
  assert.equal(undone.body.ply, 0);
  assert.equal(undone.body.board.flat().filter((cell) => cell !== 0).length, 0);

  const restored = await jsonFetch("/api/player/restore", {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ playerId }),
  });
  assert.equal(restored.response.status, 200);
  pass("pass game: DO session, golden hint, replay/board bypass rejected, undo synced");
}

// 6. Abandoning the active pass game consumes the next game -----------------
{
  const auth = jsonHeaders({ Authorization: `Bearer ${token}` });
  const abandoned = await jsonFetch("/api/game/start", {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ abandon: true }),
  });
  assert.equal(abandoned.body.passActive, true);
  assert.equal(abandoned.body.remainingGames, 1);
  assert.notEqual(abandoned.body.gameId, passGameId);
  passGameId = abandoned.body.gameId;
  pass("abandoning an active game consumes the next pass game");
}

// 7. Duplicate capture is idempotent ----------------------------------------
{
  const { body } = await jsonFetch("/api/paypal/capture", {
    method: "POST",
    headers: jsonHeaders(),
    body: JSON.stringify({ orderId: paypalOrderId }),
  });
  assert.equal(body.remainingGames, 1);
  pass("PayPal capture is idempotent");
}

// 8. PayPal webhook: verification, idempotency, rejection -------------------
{
  const created = await jsonFetch("/api/paypal/create-order", {
    method: "POST",
    headers: jsonHeaders(),
    body: "{}",
  });
  const orderId = created.body.orderId;
  const event = {
    id: `WH-${Date.now()}`,
    event_type: "PAYMENT.CAPTURE.COMPLETED",
    resource: {
      id: `CAP${orderId}`,
      status: "COMPLETED",
      amount: { value: "1.00", currency_code: "USD" },
      supplementary_data: { related_ids: { order_id: orderId } },
    },
  };
  const headers = {
    "Content-Type": "application/json",
    "paypal-transmission-id": "tx-1",
    "paypal-transmission-time": new Date().toISOString(),
    "paypal-cert-url": "https://api.paypal.com/cert.pem",
    "paypal-auth-algo": "SHA256withRSA",
    "paypal-transmission-sig": "mock-signature",
  };

  const first = await jsonFetch("/api/paypal/webhook", {
    method: "POST",
    headers,
    body: JSON.stringify(event),
  });
  assert.equal(first.response.status, 200);

  const duplicate = await jsonFetch("/api/paypal/webhook", {
    method: "POST",
    headers,
    body: JSON.stringify(event),
  });
  assert.equal(duplicate.body.duplicate, true);

  const rejected = await jsonFetch("/api/paypal/webhook", {
    method: "POST",
    headers: { ...headers, "paypal-transmission-sig": "bad-signature" },
    body: JSON.stringify({ ...event, id: `${event.id}-bad` }),
  });
  assert.equal(rejected.response.status, 400);

  const capture = await jsonFetch("/api/paypal/capture", {
    method: "POST",
    headers: jsonHeaders(),
    body: JSON.stringify({ orderId }),
  });
  assert.equal(capture.response.status, 200);
  assert.equal(capture.body.remainingGames, 3);
  pass("PayPal webhook verifies, is idempotent and rejects bad signatures");
}

// 9. CORS ------------------------------------------------------------------
{
  const evil = await fetch(`${BASE_URL}/api/pass/status`, {
    headers: { Origin: "https://evil.example" },
  });
  assert.equal(evil.status, 403);

  const local = await fetch(`${BASE_URL}/api/pass/status`, {
    headers: { Origin: "http://localhost:8787" },
  });
  assert.equal(local.status, 200);
  assert.equal(local.headers.get("access-control-allow-origin"), "http://localhost:8787");

  const sameOrigin = await fetch(`${BASE_URL}/api/pass/status`, {
    headers: { Origin: BASE_URL },
  });
  assert.equal(sameOrigin.status, 200);
  assert.equal(sameOrigin.headers.get("access-control-allow-origin"), BASE_URL);

  const preflight = await fetch(`${BASE_URL}/api/move`, {
    method: "OPTIONS",
    headers: {
      Origin: "http://localhost:8787",
      "Access-Control-Request-Method": "POST",
      "Access-Control-Request-Headers": "authorization,content-type",
    },
  });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get("access-control-allow-origin"), "http://localhost:8787");
  pass("strict CORS: evil origin 403, localhost/same-origin allowed, preflight 204");
}

await new Promise((resolve) => paypalMock.close(resolve));

console.log(`\n${results.length} integration checks passed`);
