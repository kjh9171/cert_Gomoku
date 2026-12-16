/**
 * Local end-to-end check against `npx wrangler dev`.
 * Usage: node scripts/integration-test.mjs
 *
 * It uses the local-only webhook secret from .dev.vars. Never run this
 * against production with a real Stripe secret.
 */
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { createServer } from "node:http";

const BASE_URL = process.env.BASE_URL ?? "http://127.0.0.1:8787";
const WEBHOOK_SECRET = process.env.STRIPE_WEBHOOK_SECRET ?? "whsec_local_test_secret";
const SIZE = 15;

// ---------------------------------------------------------------------------
// Mock PayPal API (the Worker points at it via PAYPAL_API_BASE in .dev.vars)
// ---------------------------------------------------------------------------
let mockOrderCounter = 0;

function nextOrderId() {
  mockOrderCounter += 1;
  return `MOCKORDER${String(mockOrderCounter).padStart(4, "0")}`;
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


function emptyBoard() {
  return Array.from({ length: SIZE }, () => Array(SIZE).fill(0));
}

function put(board, row, col, value) {
  board[row][col] = value;
  return board;
}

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

function signedHeader(rawBody, timestamp, secret = WEBHOOK_SECRET) {
  const hmac = createHmac("sha256", secret);
  hmac.update(`${timestamp}.`);
  hmac.update(rawBody);
  return `t=${timestamp},v1=${hmac.digest("hex")}`;
}

const results = [];
function pass(name) {
  results.push(name);
  console.log(`✔ ${name}`);
}

const sessionId = `cs_test_${Date.now()}`;
const eventId = `evt_test_${Date.now()}`;

// 1. Static assets -----------------------------------------------------------
{
  const response = await fetch(`${BASE_URL}/`);
  assert.equal(response.status, 200);
  const html = await response.text();
  assert.ok(html.includes("GOMOKU"));
  pass("static index.html is served");
}

// 2. Invalid Stripe signature -> 400 -----------------------------------------
{
  const body = JSON.stringify({ id: eventId, type: "checkout.session.completed", data: { object: {} } });
  const { response } = await jsonFetch("/api/webhook/stripe", {
    method: "POST",
    headers: { "Content-Type": "application/json", "Stripe-Signature": "t=1,v1=deadbeef" },
    body,
  });
  assert.equal(response.status, 400);
  pass("tampered Stripe signature -> 400");
}

// 3. Stale timestamp -> 400 ---------------------------------------------------
{
  const body = JSON.stringify({ id: eventId, type: "checkout.session.completed", data: { object: {} } });
  const old = Math.floor(Date.now() / 1000) - 400;
  const { response } = await jsonFetch("/api/webhook/stripe", {
    method: "POST",
    headers: { "Content-Type": "application/json", "Stripe-Signature": signedHeader(body, old) },
    body,
  });
  assert.equal(response.status, 400);
  pass("stale webhook timestamp -> 400");
}

// 4. Valid webhook grants the pass, duplicate is idempotent ------------------
const eventBody = JSON.stringify({
  id: eventId,
  type: "checkout.session.completed",
  data: {
    object: {
      id: sessionId,
      object: "checkout.session",
      mode: "payment",
      payment_status: "paid",
      status: "complete",
      amount_total: 100,
      currency: "usd",
      metadata: { product: "gomoku_victory_pass", version: "1" },
    },
  },
});
{
  const now = Math.floor(Date.now() / 1000);
  const { response, body } = await jsonFetch("/api/webhook/stripe", {
    method: "POST",
    headers: { "Content-Type": "application/json", "Stripe-Signature": signedHeader(eventBody, now) },
    body: eventBody,
  });
  assert.equal(response.status, 200);
  assert.equal(body.received, true);
  pass("signed webhook is accepted");
}
{
  const now = Math.floor(Date.now() / 1000);
  const { response, body } = await jsonFetch("/api/webhook/stripe", {
    method: "POST",
    headers: { "Content-Type": "application/json", "Stripe-Signature": signedHeader(eventBody, now) },
    body: eventBody,
  });
  assert.equal(response.status, 200);
  assert.equal(body.duplicate, true);
  pass("duplicate webhook is idempotent");
}

// 5. Exchange the session for a JWT ------------------------------------------
let token = "";
{
  const { response, body } = await jsonFetch("/api/session/exchange", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ sessionId }),
  });
  assert.equal(response.status, 200);
  assert.equal(typeof body.token, "string");
  token = body.token;
  pass("session exchange returns a JWT");
}

// 6. Game start consumes exactly one game ------------------------------------
{
  const auth = { Authorization: `Bearer ${token}` };
  const first = await jsonFetch("/api/game/start", {
    method: "POST",
    headers: { ...auth, "Content-Type": "application/json" },
    body: "{}",
  });
  assert.equal(first.response.status, 200);
  assert.equal(first.body.passActive, true);
  assert.equal(first.body.remainingGames, 2);

  const second = await jsonFetch("/api/game/start", {
    method: "POST",
    headers: { ...auth, "Content-Type": "application/json" },
    body: "{}",
  });
  assert.equal(second.body.remainingGames, 2);
  pass("game start consumes one game and is idempotent while active");
}

// 7. Move without a pass: no hint, AI blocks --------------------------------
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

// 8. Move with a pass: golden hint, AI avoids the block ----------------------
{
  const { response, body } = await jsonFetch("/api/move", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify({ board: openFourBoard(), lastMove: { row: 7, col: 7 } }),
  });
  assert.equal(response.status, 200);
  assert.equal(body.passActive, true);
  assert.ok(body.hintMove);
  assert.equal(body.hintMove.row, 7);
  assert.ok(body.hintMove.col === 3 || body.hintMove.col === 8);
  assert.ok(!(body.aiMove.row === 7 && (body.aiMove.col === 3 || body.aiMove.col === 8)));
  pass("pass mode: golden hint returned and AI avoids the block");
}

// 9. Player already completed five: no AI move ------------------------------
{
  const board = emptyBoard();
  for (const col of [3, 4, 5, 6, 7]) put(board, 7, col, 1);
  for (const col of [0, 1, 2, 3]) put(board, 0, col, 2);
  const { response, body } = await jsonFetch("/api/move", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ board, lastMove: { row: 7, col: 7 } }),
  });
  assert.equal(response.status, 200);
  assert.equal(body.status, "player_win");
  assert.equal(body.aiMove, null);
  assert.equal(body.hintMove, null);
  assert.equal(body.winningLine.length, 5);
  pass("player five returns player_win without an AI move");
}

// 10. AI wins on its reply ---------------------------------------------------
{
  const board = emptyBoard();
  for (const col of [0, 1, 2, 3]) put(board, 0, col, 2);
  for (const [row, col] of [
    [7, 7],
    [9, 9],
    [11, 4],
    [5, 2],
    [3, 12],
  ]) {
    put(board, row, col, 1);
  }
  const { response, body } = await jsonFetch("/api/move", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ board, lastMove: { row: 7, col: 7 } }),
  });
  assert.equal(response.status, 200);
  assert.equal(body.status, "ai_win");
  assert.deepEqual(body.aiMove, { row: 0, col: 4 });
  assert.equal(body.winningLine.length, 5);
  pass("AI completes five and returns ai_win");
}

// 11. Malformed JSON -> 400 --------------------------------------------------
{
  const { response } = await jsonFetch("/api/move", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{not json",
  });
  assert.equal(response.status, 400);
  pass("malformed JSON -> 400");
}

// 12. Invalid board -> 400 ---------------------------------------------------
{
  const board = put(emptyBoard(), 7, 7, 1);
  put(board, 7, 8, 2);
  const { response } = await jsonFetch("/api/move", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ board, lastMove: { row: 7, col: 7 } }),
  });
  assert.equal(response.status, 400);
  pass("unbalanced board -> 400");
}

// 13. PayPal create -> capture -> pass --------------------------------------
let paypalOrderId = "";
let paypalToken = "";
{
  const { response, body } = await jsonFetch("/api/paypal/create-order", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{}",
  });
  assert.equal(response.status, 200);
  assert.equal(typeof body.approveUrl, "string");
  assert.match(body.approveUrl, /^https:\/\/www\.sandbox\.paypal\.com\//);
  paypalOrderId = body.orderId;
  pass("PayPal order creation returns an approval URL");
}
{
  const { response, body } = await jsonFetch("/api/paypal/capture", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ orderId: paypalOrderId }),
  });
  assert.equal(response.status, 200);
  assert.equal(typeof body.token, "string");
  assert.equal(body.remainingGames, 3);
  paypalToken = body.token;
  pass("PayPal capture issues a pass token");
}
{
  const { body } = await jsonFetch("/api/game/start", {
    method: "POST",
    headers: { Authorization: `Bearer ${paypalToken}`, "Content-Type": "application/json" },
    body: "{}",
  });
  assert.equal(body.passActive, true);
  assert.equal(body.remainingGames, 2);
  pass("PayPal pass covers a game");
}
{
  const { body } = await jsonFetch("/api/paypal/capture", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ orderId: paypalOrderId }),
  });
  assert.equal(body.remainingGames, 2);
  pass("PayPal capture is idempotent");
}

// 14. PayPal webhook signature + idempotency --------------------------------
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

// 15. CORS ------------------------------------------------------------------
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
