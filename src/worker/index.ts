/**
 * Cloudflare Worker API for Gomoku Victory Pass.
 *
 * Routes under /api/* are handled here; everything else falls through to
 * Static Assets (public/). All paid-feature decisions (AI difficulty, hints,
 * pass balance) are made server-side from the signed JWT + KV record.
 */
import {
  checkWin,
  computeAiAndHint,
  isBoardFull,
  validateMovePayload,
} from "./gomokuEngine";
import { signPassToken, verifyPassToken } from "./jwt";
import {
  capturePayPalOrder,
  createPayPalOrder,
  isVictoryPassCapture,
  parsePayPalWebhookEvent,
  parseWebhookCapture,
  readPayPalWebhookHeaders,
  resolvePayPalApiBase,
  verifyPayPalWebhookSignature,
} from "./paypal";
import type { PayPalCapture, PayPalConfig } from "./paypal";
import {
  createStripeCheckoutSession,
  isPaidVictoryPassSession,
  parseStripeCheckoutSession,
  retrieveStripeSession,
  verifyStripeWebhookSignature,
} from "./stripe";
import type {
  CheckoutResponse,
  Env,
  ErrorResponse,
  ExchangeResponse,
  GameStartResponse,
  MoveResponse,
  PassRecord,
  PassStatusResponse,
  PayPalCreateOrderResponse,
} from "./types";

const PASS_TTL_SECONDS = 60 * 60 * 24 * 7;
const ACTIVE_GAME_TTL_SECONDS = 60 * 60 * 6;
const EVENT_TTL_SECONDS = 60 * 60 * 24 * 7;
const GAMES_PER_PASS = 3;
const MAX_JSON_BYTES = 64 * 1024;
const MAX_WEBHOOK_BYTES = 256 * 1024;
const SESSION_ID_PATTERN = /^cs_[A-Za-z0-9_]{10,200}$/;
const PAYPAL_ORDER_ID_PATTERN = /^[A-Z0-9]{8,40}$/i;
const PAYPAL_ORDER_PREFIX = "pp_order:";
const PAYPAL_ORDER_TTL_SECONDS = 60 * 60 * 2;

interface ResolvedPass {
  passId: string;
  record: PassRecord;
}

interface Coverage {
  record: PassRecord;
  covered: boolean;
}

interface CorsResult {
  origin: string | null;
  allowed: boolean;
}

interface PayPalOrderMarker {
  origin: string;
  createdAt: number;
  amountCents: number;
}

class HttpError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "HttpError";
    this.status = status;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

// ---------------------------------------------------------------------------
// HTTP helpers
// ---------------------------------------------------------------------------

function jsonResponse(data: unknown, status: number, origin: string | null): Response {
  const headers = new Headers({
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    Vary: "Origin",
  });

  if (origin) {
    headers.set("Access-Control-Allow-Origin", origin);
    headers.set("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    headers.set("Access-Control-Allow-Headers", "Authorization, Content-Type");
  }

  return new Response(JSON.stringify(data), { status, headers });
}

function errorResponse(message: string, status: number, origin: string | null): Response {
  const body: ErrorResponse = { error: message };
  return jsonResponse(body, status, origin);
}

function methodNotAllowed(allow: string, origin: string | null): Response {
  const response = errorResponse("Method not allowed", 405, origin);
  response.headers.set("Allow", allow);
  return response;
}

function isLocalHostname(hostname: string): boolean {
  return (
    hostname === "localhost" ||
    hostname === "127.0.0.1" ||
    hostname === "::1" ||
    hostname === "[::1]"
  );
}

function isLocalOrigin(origin: string): boolean {
  try {
    const parsed = new URL(origin);
    return (
      (parsed.protocol === "http:" || parsed.protocol === "https:") &&
      isLocalHostname(parsed.hostname)
    );
  } catch {
    return false;
  }
}

function normalizeOrigin(value: string): string | null {
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

/**
 * Strict CORS: ALLOWED_ORIGIN and the Worker's own origin may read API
 * responses. The same-origin exception is required because browsers send an
 * Origin header on same-origin POST requests, and workers.dev/custom domains
 * are not known until deploy time. localhost is tolerated only when the
 * request itself targets a local hostname (dev).
 */
function resolveCors(request: Request, env: Env, url: URL): CorsResult {
  const configured = normalizeOrigin(env.ALLOWED_ORIGIN.trim());
  const allowedOrigin = configured ?? url.origin;
  const requestOrigin = request.headers.get("Origin");

  if (!requestOrigin) {
    // Non-browser clients (Stripe webhooks, curl) do not send Origin.
    return { origin: allowedOrigin, allowed: true };
  }
  if (requestOrigin === allowedOrigin || requestOrigin === url.origin) {
    return { origin: requestOrigin, allowed: true };
  }
  if (isLocalHostname(url.hostname) && isLocalOrigin(requestOrigin)) {
    return { origin: requestOrigin, allowed: true };
  }
  return { origin: null, allowed: false };
}

function preflightResponse(origin: string | null): Response {
  const headers = new Headers({
    "Cache-Control": "no-store",
    Vary: "Origin",
    "Access-Control-Max-Age": "86400",
  });
  if (origin) {
    headers.set("Access-Control-Allow-Origin", origin);
    headers.set("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    headers.set("Access-Control-Allow-Headers", "Authorization, Content-Type");
  }
  return new Response(null, { status: 204, headers });
}

async function readBodyText(request: Request): Promise<string> {
  const contentLength = Number(request.headers.get("Content-Length") ?? "0");
  if (Number.isFinite(contentLength) && contentLength > MAX_JSON_BYTES) {
    throw new HttpError(413, "Request body too large");
  }
  const text = await request.text();
  if (text.length > MAX_JSON_BYTES) {
    throw new HttpError(413, "Request body too large");
  }
  return text;
}

async function readJsonBody(request: Request): Promise<unknown> {
  const contentType = (request.headers.get("Content-Type") ?? "").toLowerCase();
  if (!contentType.includes("application/json")) {
    throw new HttpError(415, "Content-Type must be application/json");
  }
  const text = await readBodyText(request);
  if (text.trim().length === 0) {
    throw new HttpError(400, "Empty request body");
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new HttpError(400, "Malformed JSON");
  }
}

async function readOptionalJsonBody(request: Request): Promise<unknown> {
  const text = await readBodyText(request);
  if (text.trim().length === 0) return {};
  const contentType = (request.headers.get("Content-Type") ?? "").toLowerCase();
  if (!contentType.includes("application/json")) {
    throw new HttpError(415, "Content-Type must be application/json");
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new HttpError(400, "Malformed JSON");
  }
}

// ---------------------------------------------------------------------------
// Pass state (KV)
// ---------------------------------------------------------------------------

function parsePassRecord(raw: string): PassRecord | null {
  let value: unknown;
  try {
    value = JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
  if (!isRecord(value)) return null;

  const { remainingGames, paymentReference, stripeSessionId, expiresAt, activeGameStartedAt } =
    value;
  if (
    typeof remainingGames !== "number" ||
    !Number.isInteger(remainingGames) ||
    remainingGames < 0 ||
    remainingGames > GAMES_PER_PASS
  ) {
    return null;
  }
  // `stripeSessionId` is the legacy field name; accept it for existing records.
  const reference =
    typeof paymentReference === "string"
      ? paymentReference
      : typeof stripeSessionId === "string"
        ? stripeSessionId
        : null;
  if (!reference || reference.length === 0) return null;
  if (typeof expiresAt !== "number" || !Number.isFinite(expiresAt)) return null;

  let active: number | null = null;
  if (activeGameStartedAt !== undefined && activeGameStartedAt !== null) {
    if (typeof activeGameStartedAt !== "number" || !Number.isFinite(activeGameStartedAt)) {
      return null;
    }
    active = activeGameStartedAt;
  }

  return {
    remainingGames,
    paymentReference: reference,
    expiresAt: Math.floor(expiresAt),
    activeGameStartedAt: active === null ? null : Math.floor(active),
  };
}

function createPassRecord(paymentReference: string, now = nowSeconds()): PassRecord {
  return {
    remainingGames: GAMES_PER_PASS,
    paymentReference,
    expiresAt: now + PASS_TTL_SECONDS,
    activeGameStartedAt: null,
  };
}

/**
 * Intentionally no expirationTtl: an expired record must stay visible so a
 * paid Stripe session cannot be exchanged for a fresh pass after expiry.
 * Expiry is enforced from PassRecord.expiresAt.
 */
async function writePass(passId: string, record: PassRecord, env: Env): Promise<void> {
  await env.PASS_KV.put(`pass:${passId}`, JSON.stringify(record));
}

async function issuePassToken(passId: string, record: PassRecord, env: Env): Promise<string> {
  const ttl = Math.max(60, record.expiresAt - nowSeconds());
  return signPassToken(passId, env.JWT_SECRET, ttl);
}

function parsePayPalOrderMarker(raw: string): PayPalOrderMarker | null {
  let value: unknown;
  try {
    value = JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
  if (!isRecord(value)) return null;
  const { origin, createdAt, amountCents } = value;
  if (typeof origin !== "string" || origin.length === 0) return null;
  if (typeof createdAt !== "number" || !Number.isFinite(createdAt)) return null;
  if (amountCents !== 100) return null;
  return { origin, createdAt: Math.floor(createdAt), amountCents };
}

function isActiveGame(record: PassRecord, now: number): boolean {
  const startedAt = record.activeGameStartedAt;
  if (startedAt === null) return false;
  if (startedAt > now + 60) return false; // reject clock-skewed/future markers
  return now - startedAt < ACTIVE_GAME_TTL_SECONDS;
}

/** Returns the pass when the bearer token is valid and the KV record is live. */
async function resolvePass(request: Request, env: Env): Promise<ResolvedPass | null> {
  const authorization = request.headers.get("Authorization");
  if (!authorization) return null;

  const match = /^Bearer\s+(\S+)$/i.exec(authorization.trim());
  const token = match?.[1];
  if (!token) return null;

  const payload = await verifyPassToken(token, env.JWT_SECRET);
  if (!payload) return null;

  const raw = await env.PASS_KV.get(`pass:${payload.passId}`);
  if (raw === null) return null;

  const record = parsePassRecord(raw);
  if (!record || record.expiresAt <= nowSeconds()) return null;

  return { passId: payload.passId, record };
}

/**
 * Makes sure one paid game is covered. A game is consumed on first use and
 * stays covered for ACTIVE_GAME_TTL_SECONDS, so the third game still works
 * after remainingGames reaches 0.
 */
async function ensureCoveredGame(
  pass: ResolvedPass,
  env: Env,
  abandonActive: boolean,
): Promise<Coverage> {
  const now = nowSeconds();
  let record = pass.record;

  if (abandonActive && record.activeGameStartedAt !== null) {
    record = { ...record, activeGameStartedAt: null };
    await writePass(pass.passId, record, env);
  }

  if (isActiveGame(record, now)) {
    return { record, covered: true };
  }

  if (record.remainingGames > 0) {
    record = {
      ...record,
      remainingGames: record.remainingGames - 1,
      activeGameStartedAt: now,
    };
    await writePass(pass.passId, record, env);
    return { record, covered: true };
  }

  return { record, covered: false };
}

async function endCoveredGame(pass: ResolvedPass, record: PassRecord, env: Env): Promise<void> {
  if (record.activeGameStartedAt === null) return;
  try {
    await writePass(pass.passId, { ...record, activeGameStartedAt: null }, env);
  } catch (error) {
    // The game result is already decided; do not fail the response for cleanup.
    console.error("Failed to clear active pass game", error);
  }
}

// ---------------------------------------------------------------------------
// Endpoint handlers
// ---------------------------------------------------------------------------

function getPublicOrigin(url: URL): string {
  // Always return to the origin the checkout was initiated from. A stale or
  // placeholder ALLOWED_ORIGIN must never redirect a paying user elsewhere.
  return url.origin;
}

async function handleCheckout(env: Env, url: URL, origin: string | null): Promise<Response> {
  try {
    const session = await createStripeCheckoutSession(
      env.STRIPE_SECRET_KEY,
      getPublicOrigin(url),
    );
    const body: CheckoutResponse = { url: session.url, sessionId: session.id };
    return jsonResponse(body, 200, origin);
  } catch (error) {
    // Never leak Stripe error details (which can include key fragments) to clients.
    console.error("Checkout session creation failed", error);
    return errorResponse("Unable to create checkout session", 502, origin);
  }
}

interface ParsedWebhookEvent {
  id: string;
  type: string;
  object: unknown;
}

function parseWebhookEvent(value: unknown): ParsedWebhookEvent | null {
  if (!isRecord(value)) return null;
  const { id, type, data } = value;
  if (typeof id !== "string" || id.length === 0 || id.length > 200) return null;
  if (typeof type !== "string" || type.length === 0 || type.length > 200) return null;
  if (!isRecord(data) || !("object" in data)) return null;
  return { id, type, object: data["object"] };
}

async function handleWebhook(request: Request, env: Env, origin: string | null): Promise<Response> {
  const rawBody = new Uint8Array(await request.arrayBuffer());
  if (rawBody.length === 0) return errorResponse("Empty request body", 400, origin);
  if (rawBody.length > MAX_WEBHOOK_BYTES) return errorResponse("Payload too large", 413, origin);

  const signature = request.headers.get("Stripe-Signature");
  let validSignature = false;
  try {
    validSignature = await verifyStripeWebhookSignature(
      rawBody,
      signature,
      env.STRIPE_WEBHOOK_SECRET,
    );
  } catch (error) {
    console.error("Stripe signature verification failed", error);
    return errorResponse("Webhook verification failed", 500, origin);
  }
  if (!validSignature) return errorResponse("Invalid Stripe signature", 400, origin);

  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(rawBody)) as unknown;
  } catch {
    return errorResponse("Malformed event JSON", 400, origin);
  }

  const event = parseWebhookEvent(parsed);
  if (!event) return errorResponse("Malformed Stripe event", 400, origin);

  const eventKey = `evt:${event.id}`;
  const alreadyProcessed = await env.USED_EVENTS_KV.get(eventKey);
  if (alreadyProcessed !== null) {
    return jsonResponse({ received: true, duplicate: true }, 200, origin);
  }

  if (event.type === "checkout.session.completed") {
    const session = parseStripeCheckoutSession(event.object);
    if (session && isPaidVictoryPassSession(session)) {
      const passId = `pass_${session.id}`;
      const existing = await env.PASS_KV.get(`pass:${passId}`);
      if (existing === null) {
        await writePass(passId, createPassRecord(session.id), env);
      }
    } else {
      console.warn("Ignoring checkout.session.completed that is not a paid Victory Pass");
    }
  }

  // Idempotency marker. KV is eventually consistent; the pass write above is
  // keyed by session and only done when absent, so duplicate deliveries cannot
  // increase the balance. See README for strict-atomicity notes.
  await env.USED_EVENTS_KV.put(eventKey, "1", { expirationTtl: EVENT_TTL_SECONDS });
  return jsonResponse({ received: true }, 200, origin);
}

async function handleExchange(request: Request, env: Env, origin: string | null): Promise<Response> {
  const payload = await readJsonBody(request);
  if (!isRecord(payload) || typeof payload.sessionId !== "string") {
    return errorResponse("sessionId is required", 400, origin);
  }
  const sessionId = payload.sessionId;
  if (!SESSION_ID_PATTERN.test(sessionId)) {
    return errorResponse("Invalid sessionId", 400, origin);
  }

  const now = nowSeconds();
  const passId = `pass_${sessionId}`;
  const raw = await env.PASS_KV.get(`pass:${passId}`);
  let record: PassRecord | null = raw === null ? null : parsePassRecord(raw);

  if (raw !== null && record === null) {
    return errorResponse("Pass record is corrupted", 500, origin);
  }

  if (record === null) {
    // Webhook may be delayed: verify directly with Stripe before granting.
    let session = null;
    try {
      session = await retrieveStripeSession(env.STRIPE_SECRET_KEY, sessionId);
    } catch (error) {
      console.error("Stripe session lookup failed", error);
      return errorResponse("Payment verification unavailable", 502, origin);
    }
    if (!session || !isPaidVictoryPassSession(session)) {
      return errorResponse("Payment not verified", 402, origin);
    }
    record = createPassRecord(sessionId, now);
    await writePass(passId, record, env);
  }

  if (record.expiresAt <= now) {
    return errorResponse("Victory Pass has expired", 410, origin);
  }
  if (record.remainingGames <= 0 && !isActiveGame(record, now)) {
    return errorResponse("Victory Pass has no games remaining", 410, origin);
  }

  const token = await issuePassToken(passId, record, env);
  const body: ExchangeResponse = { token, remainingGames: record.remainingGames };
  return jsonResponse(body, 200, origin);
}

function getPayPalConfig(env: Env): PayPalConfig | null {
  const clientId = env.PAYPAL_CLIENT_ID.trim();
  const clientSecret = env.PAYPAL_CLIENT_SECRET.trim();
  if (clientId.length === 0 || clientSecret.length === 0) return null;
  return {
    clientId,
    clientSecret,
    apiBase: resolvePayPalApiBase(env.PAYPAL_ENV, env.PAYPAL_API_BASE),
  };
}

async function handlePayPalCreateOrder(
  env: Env,
  url: URL,
  origin: string | null,
): Promise<Response> {
  const config = getPayPalConfig(env);
  if (!config) return errorResponse("PayPal is not configured", 503, origin);

  try {
    const order = await createPayPalOrder(config, url.origin);
    const marker: PayPalOrderMarker = {
      origin: url.origin,
      createdAt: nowSeconds(),
      amountCents: 100,
    };
    await env.PASS_KV.put(
      `${PAYPAL_ORDER_PREFIX}${order.id}`,
      JSON.stringify(marker),
      { expirationTtl: PAYPAL_ORDER_TTL_SECONDS },
    );
    const body: PayPalCreateOrderResponse = {
      orderId: order.id,
      approveUrl: order.approveUrl,
    };
    return jsonResponse(body, 200, origin);
  } catch (error) {
    console.error("PayPal order creation failed", error);
    return errorResponse("Unable to create PayPal order", 502, origin);
  }
}

async function handlePayPalCapture(
  request: Request,
  env: Env,
  origin: string | null,
): Promise<Response> {
  const payload = await readJsonBody(request);
  if (
    !isRecord(payload) ||
    typeof payload.orderId !== "string" ||
    !PAYPAL_ORDER_ID_PATTERN.test(payload.orderId)
  ) {
    return errorResponse("Invalid orderId", 400, origin);
  }

  const orderId = payload.orderId;
  const passId = `pass_pp_${orderId}`;
  const now = nowSeconds();
  const raw = await env.PASS_KV.get(`pass:${passId}`);
  let record: PassRecord | null = raw === null ? null : parsePassRecord(raw);
  if (raw !== null && record === null) {
    return errorResponse("Pass record is corrupted", 500, origin);
  }

  // Capture is idempotent: a retry returns a fresh token for the same pass.
  if (record !== null) {
    if (record.expiresAt <= now) return errorResponse("Victory Pass has expired", 410, origin);
    const token = await issuePassToken(passId, record, env);
    const body: ExchangeResponse = { token, remainingGames: record.remainingGames };
    return jsonResponse(body, 200, origin);
  }

  const config = getPayPalConfig(env);
  if (!config) return errorResponse("PayPal is not configured", 503, origin);

  const markerRaw = await env.PASS_KV.get(`${PAYPAL_ORDER_PREFIX}${orderId}`);
  if (markerRaw === null || parsePayPalOrderMarker(markerRaw) === null) {
    return errorResponse("Unknown PayPal order", 400, origin);
  }

  let capture: PayPalCapture;
  try {
    capture = await capturePayPalOrder(config, orderId);
  } catch (error) {
    console.error("PayPal capture failed", error);
    return errorResponse("PayPal capture failed", 502, origin);
  }

  if (!isVictoryPassCapture(capture)) {
    return errorResponse("Payment amount does not match", 402, origin);
  }

  record = createPassRecord(orderId, now);
  await writePass(passId, record, env);

  const token = await issuePassToken(passId, record, env);
  const body: ExchangeResponse = { token, remainingGames: record.remainingGames };
  return jsonResponse(body, 200, origin);
}

async function handlePayPalWebhook(
  request: Request,
  env: Env,
  origin: string | null,
): Promise<Response> {
  const rawBody = new Uint8Array(await request.arrayBuffer());
  if (rawBody.length === 0) return errorResponse("Empty request body", 400, origin);
  if (rawBody.length > MAX_WEBHOOK_BYTES) return errorResponse("Payload too large", 413, origin);

  const config = getPayPalConfig(env);
  if (!config) return errorResponse("PayPal is not configured", 503, origin);
  const webhookId = env.PAYPAL_WEBHOOK_ID?.trim() ?? "";
  if (webhookId.length === 0) {
    return errorResponse("PayPal webhook is not configured", 503, origin);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(rawBody)) as unknown;
  } catch {
    return errorResponse("Malformed event JSON", 400, origin);
  }

  const event = parsePayPalWebhookEvent(parsed);
  if (!event) return errorResponse("Malformed PayPal event", 400, origin);

  const headers = readPayPalWebhookHeaders(request.headers);
  if (!headers) return errorResponse("Missing PayPal signature headers", 400, origin);

  let verified = false;
  try {
    verified = await verifyPayPalWebhookSignature(config, webhookId, headers, parsed);
  } catch (error) {
    console.error("PayPal webhook verification failed", error);
    return errorResponse("Webhook verification failed", 500, origin);
  }
  if (!verified) return errorResponse("Invalid PayPal signature", 400, origin);

  const eventKey = `pp_evt:${event.id}`;
  if ((await env.USED_EVENTS_KV.get(eventKey)) !== null) {
    return jsonResponse({ received: true, duplicate: true }, 200, origin);
  }

  if (event.eventType === "PAYMENT.CAPTURE.COMPLETED") {
    const capture = parseWebhookCapture(event.resource);
    if (capture && isVictoryPassCapture(capture)) {
      const marker = await env.PASS_KV.get(`${PAYPAL_ORDER_PREFIX}${capture.orderId}`);
      if (marker !== null) {
        const passId = `pass_pp_${capture.orderId}`;
        const existing = await env.PASS_KV.get(`pass:${passId}`);
        if (existing === null) {
          await writePass(passId, createPassRecord(capture.orderId), env);
        }
      }
    }
  }

  await env.USED_EVENTS_KV.put(eventKey, "1", { expirationTtl: EVENT_TTL_SECONDS });
  return jsonResponse({ received: true }, 200, origin);
}

async function handlePassStatus(request: Request, env: Env, origin: string | null): Promise<Response> {
  const pass = await resolvePass(request, env);
  const now = nowSeconds();
  const record = pass?.record ?? null;
  const active =
    record !== null && (record.remainingGames > 0 || isActiveGame(record, now));
  const body: PassStatusResponse = {
    passActive: active,
    remainingGames: record?.remainingGames ?? 0,
  };
  return jsonResponse(body, 200, origin);
}

async function handleGameStart(request: Request, env: Env, origin: string | null): Promise<Response> {
  const payload = await readOptionalJsonBody(request);
  const abandon = isRecord(payload) && payload.abandon === true;

  const pass = await resolvePass(request, env);
  if (!pass) {
    const body: GameStartResponse = { passActive: false, remainingGames: 0 };
    return jsonResponse(body, 200, origin);
  }

  const coverage = await ensureCoveredGame(pass, env, abandon);
  const body: GameStartResponse = {
    passActive: coverage.covered,
    remainingGames: coverage.record.remainingGames,
  };
  return jsonResponse(body, 200, origin);
}

async function handleMove(request: Request, env: Env, origin: string | null): Promise<Response> {
  const payload = await readJsonBody(request);
  const validation = validateMovePayload(payload);
  if (!validation.valid) {
    return errorResponse(validation.error, 400, origin);
  }
  const { board, lastMove } = validation.move;

  const pass = await resolvePass(request, env);
  const coverage = pass ? await ensureCoveredGame(pass, env, false) : null;
  const covered = coverage?.covered === true;
  const remainingGames = coverage?.record.remainingGames ?? 0;

  const playerWinLine = checkWin(board, lastMove.row, lastMove.col, 1);
  if (playerWinLine) {
    if (pass && coverage) await endCoveredGame(pass, coverage.record, env);
    const body: MoveResponse = {
      status: "player_win",
      aiMove: null,
      hintMove: null,
      winningLine: playerWinLine,
      passActive: covered,
      remainingGames,
    };
    return jsonResponse(body, 200, origin);
  }

  if (isBoardFull(board)) {
    if (pass && coverage) await endCoveredGame(pass, coverage.record, env);
    const body: MoveResponse = {
      status: "draw",
      aiMove: null,
      hintMove: null,
      winningLine: null,
      passActive: covered,
      remainingGames,
    };
    return jsonResponse(body, 200, origin);
  }

  const { aiMove, hintMove } = computeAiAndHint(board, covered);
  if (aiMove === null || board[aiMove.row]?.[aiMove.col] !== 0) {
    return errorResponse("AI could not produce a legal move", 500, origin);
  }
  board[aiMove.row]![aiMove.col] = 2;

  const aiWinLine = checkWin(board, aiMove.row, aiMove.col, 2);
  if (aiWinLine) {
    if (pass && coverage) await endCoveredGame(pass, coverage.record, env);
    const body: MoveResponse = {
      status: "ai_win",
      aiMove,
      hintMove: null,
      winningLine: aiWinLine,
      passActive: covered,
      remainingGames,
    };
    return jsonResponse(body, 200, origin);
  }

  const status = isBoardFull(board) ? "draw" : "playing";
  if (status === "draw" && pass && coverage) {
    await endCoveredGame(pass, coverage.record, env);
  }

  const body: MoveResponse = {
    status,
    aiMove,
    hintMove: covered ? hintMove : null,
    winningLine: null,
    passActive: covered,
    remainingGames,
  };
  return jsonResponse(body, 200, origin);
}

// ---------------------------------------------------------------------------
// Router
// ---------------------------------------------------------------------------

async function routeApi(
  request: Request,
  env: Env,
  url: URL,
  origin: string | null,
): Promise<Response> {
  switch (url.pathname) {
    case "/api/checkout":
      if (request.method !== "POST") return methodNotAllowed("POST, OPTIONS", origin);
      return handleCheckout(env, url, origin);

    case "/api/webhook/stripe":
      if (request.method !== "POST") return methodNotAllowed("POST", origin);
      return handleWebhook(request, env, origin);

    case "/api/session/exchange":
      if (request.method !== "POST") return methodNotAllowed("POST, OPTIONS", origin);
      return handleExchange(request, env, origin);

    case "/api/paypal/create-order":
      if (request.method !== "POST") return methodNotAllowed("POST, OPTIONS", origin);
      return handlePayPalCreateOrder(env, url, origin);

    case "/api/paypal/capture":
      if (request.method !== "POST") return methodNotAllowed("POST, OPTIONS", origin);
      return handlePayPalCapture(request, env, origin);

    case "/api/paypal/webhook":
      if (request.method !== "POST") return methodNotAllowed("POST", origin);
      return handlePayPalWebhook(request, env, origin);

    case "/api/pass/status":
      if (request.method !== "GET") return methodNotAllowed("GET, OPTIONS", origin);
      return handlePassStatus(request, env, origin);

    case "/api/game/start":
      if (request.method !== "POST") return methodNotAllowed("POST, OPTIONS", origin);
      return handleGameStart(request, env, origin);

    case "/api/move":
      if (request.method !== "POST") return methodNotAllowed("POST, OPTIONS", origin);
      return handleMove(request, env, origin);

    default:
      return errorResponse("API route not found", 404, origin);
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const cors = resolveCors(request, env, url);
    const isApi = url.pathname.startsWith("/api/");

    if (isApi && !cors.allowed) {
      return errorResponse("Origin not allowed", 403, null);
    }

    if (isApi && request.method === "OPTIONS") {
      return preflightResponse(cors.origin);
    }

    try {
      if (isApi) {
        return await routeApi(request, env, url, cors.origin);
      }
      return await env.ASSETS.fetch(request);
    } catch (error) {
      if (error instanceof HttpError) {
        return errorResponse(error.message, error.status, cors.origin);
      }
      console.error("Unhandled request error", error);
      return isApi
        ? errorResponse("Internal server error", 500, cors.origin)
        : new Response("Internal server error", { status: 500 });
    }
  },
} satisfies ExportedHandler<Env>;
