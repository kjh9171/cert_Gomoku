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
const SIZE = 15;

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
function emptyBoard() {
  return Array.from({ length: SIZE }, () => Array(SIZE).fill(0));
}

function put(board, row, col, value) {
  board[row][col] = value;
  return board;
}

/** Player has an open four on row 7 (cols 4-7); AI has three scattered stones. */
function openFourBoard() {
  const board = emptyBoard();
  for (const col of [4, 5, 6, 7]) put(board, 7, col, 1);
  put(board, 0, 0, 2);
  put(board, 0, 2, 2);
  put(board, 0, 4, 2);
  return board;
}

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

// 2. Normal mode: no hint, AI blocks -----------------------------------------
{
  const { response, body } = await jsonFetch("/api/move", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ board: openFourBoard(), lastMove: { row: 7, col: 7 } }),
  });
  assert.equal(response.status, 200);
  assert.equal(body.hintMove, null);
  assert.equal(body.passActive, false);
  assert.equal(body.aiMove.row, 7);
  assert.ok(body.aiMove.col === 3 || body.aiMove.col === 8);
  pass("normal mode: hint null and AI blocks");
}

// 3. Malformed and unbalanced payloads --------------------------------------
{
  const malformed = await jsonFetch("/api/move", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{not json",
  });
  assert.equal(malformed.response.status, 400);

  const board = put(emptyBoard(), 7, 7, 1);
  put(board, 7, 8, 2);
  const unbalanced = await jsonFetch("/api/move", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ board, lastMove: { row: 7, col: 7 } }),
  });
  assert.equal(unbalanced.response.status, 400);
  pass("malformed JSON and unbalanced board -> 400");
}

// 4. Terminal positions ------------------------------------------------------
{
  const board = emptyBoard();
  for (const col of [3, 4, 5, 6, 7]) put(board, 7, col, 1);
  for (const col of [0, 1, 2, 3]) put(board, 0, col, 2);
  const playerWin = await jsonFetch("/api/move", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ board, lastMove: { row: 7, col: 7 } }),
  });
  assert.equal(playerWin.body.status, "player_win");
  assert.equal(playerWin.body.aiMove, null);
  assert.equal(playerWin.body.hintMove, null);
  assert.equal(playerWin.body.winningLine.length, 5);

  const aiBoard = emptyBoard();
  for (const col of [0, 1, 2, 3]) put(aiBoard, 0, col, 2);
  for (const [row, col] of [
    [7, 7],
    [9, 9],
    [11, 4],
    [5, 2],
    [3, 12],
  ]) {
    put(aiBoard, row, col, 1);
  }
  const aiWin = await jsonFetch("/api/move", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ board: aiBoard, lastMove: { row: 7, col: 7 } }),
  });
  assert.equal(aiWin.body.status, "ai_win");
  assert.deepEqual(aiWin.body.aiMove, { row: 0, col: 4 });
  pass("player_win and ai_win termination");
}

// 5. PayPal: create -> capture -> pass ---------------------------------------
let paypalOrderId = "";
let token = "";
{
  const created = await jsonFetch("/api/paypal/create-order", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{}",
  });
  assert.equal(created.response.status, 200);
  assert.match(created.body.approveUrl, /^https:\/\/www\.sandbox\.paypal\.com\//);
  paypalOrderId = created.body.orderId;

  const captured = await jsonFetch("/api/paypal/capture", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ orderId: paypalOrderId }),
  });
  assert.equal(captured.response.status, 200);
  assert.equal(captured.body.remainingGames, 3);
  token = captured.body.token;
  pass("PayPal order creation and capture issue a pass token");
}

// 6. Game start consumes exactly one game ------------------------------------
{
  const auth = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
  const first = await jsonFetch("/api/game/start", { method: "POST", headers: auth, body: "{}" });
  assert.equal(first.body.passActive, true);
  assert.equal(first.body.remainingGames, 2);

  const second = await jsonFetch("/api/game/start", { method: "POST", headers: auth, body: "{}" });
  assert.equal(second.body.remainingGames, 2);
  pass("game start consumes one game and is idempotent while active");
}

// 7. Pass mode: golden hint, AI avoids the block -----------------------------
{
  const { response, body } = await jsonFetch("/api/move", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify({ board: openFourBoard(), lastMove: { row: 7, col: 7 } }),
  });
  assert.equal(response.status, 200);
  assert.equal(body.passActive, true);
  assert.equal(body.remainingGames, 2);
  assert.ok(body.hintMove);
  assert.equal(body.hintMove.row, 7);
  assert.ok(body.hintMove.col === 3 || body.hintMove.col === 8);
  assert.ok(!(body.aiMove.row === 7 && (body.aiMove.col === 3 || body.aiMove.col === 8)));
  pass("pass mode: golden hint returned and AI avoids the block");
}

// 8. Duplicate capture is idempotent -----------------------------------------
{
  const { body } = await jsonFetch("/api/paypal/capture", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ orderId: paypalOrderId }),
  });
  assert.equal(body.remainingGames, 2);
  pass("PayPal capture is idempotent");
}

// 9. PayPal webhook: verification, idempotency, rejection --------------------
{
  const created = await jsonFetch("/api/paypal/create-order", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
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
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ orderId }),
  });
  assert.equal(capture.response.status, 200);
  assert.equal(capture.body.remainingGames, 3);
  pass("PayPal webhook verifies, is idempotent and rejects bad signatures");
}

// 10. CORS ------------------------------------------------------------------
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
