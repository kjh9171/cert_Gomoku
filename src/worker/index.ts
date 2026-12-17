/**
 * Cloudflare Worker API for Gomoku Victory Pass.
 *
 * Routes under /api/* are handled here; everything else falls through to
 * Static Assets (public/). All mutable game and pass state lives in the
 * GameRoom Durable Object, so consume/move/undo transitions are serialized
 * and the board is always server-authoritative.
 */
import { signPassToken, verifyPassToken } from "./jwt";
import { getDailyPuzzle } from "./puzzles";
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
import type {
  Env,
  ErrorResponse,
  ExchangeResponse,
  PassStatusResponse,
  PayPalCreateOrderResponse,
} from "./types";

export { GameRoom } from "./gameRoom";
export { PlayerRoom } from "./playerRoom";

const EVENT_TTL_SECONDS = 60 * 60 * 24 * 7;
const MAX_JSON_BYTES = 64 * 1024;
const MAX_WEBHOOK_BYTES = 256 * 1024;
const PAYPAL_ORDER_ID_PATTERN = /^[A-Z0-9]{8,40}$/i;
const PAYPAL_ORDER_PREFIX = "pp_order:";
const PAYPAL_ORDER_TTL_SECONDS = 60 * 60 * 2;
const GAME_ID_PATTERN = /^[a-f0-9]{32}$/;
const PLAYER_ID_PATTERN = /^[a-f0-9]{32}$/;

interface CorsResult {
  origin: string | null;
  allowed: boolean;
}

interface PayPalOrderMarker {
  origin: string;
  createdAt: number;
  amountCents: number;
}

interface RoomResult {
  status: number;
  data: unknown;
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
    // Non-browser clients (PayPal webhooks, curl) do not send Origin.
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
// Durable Object access
// ---------------------------------------------------------------------------

function passRoomStub(env: Env, passId: string): DurableObjectStub {
  return env.GAME_ROOMS.get(env.GAME_ROOMS.idFromName(`pass:${passId}`));
}

function freeRoomStub(env: Env, gameId: string): DurableObjectStub {
  return env.GAME_ROOMS.get(env.GAME_ROOMS.idFromName(`free:${gameId}`));
}

function playerRoomStub(env: Env, playerId: string): DurableObjectStub {
  return env.PLAYERS.get(env.PLAYERS.idFromName(`player:${playerId}`));
}

async function callRoom(
  stub: DurableObjectStub,
  path: string,
  payload: unknown,
): Promise<RoomResult> {
  const response = await stub.fetch(`https://room${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload ?? {}),
  });
  let data: unknown = null;
  try {
    data = await response.json();
  } catch {
    data = null;
  }
  return { status: response.status, data };
}

function roomResponse(result: RoomResult, origin: string | null): Response {
  return jsonResponse(result.data ?? { error: "Empty room response" }, result.status, origin);
}

async function resolvePassId(request: Request, env: Env): Promise<string | null> {
  const authorization = request.headers.get("Authorization");
  if (!authorization) return null;

  const match = /^Bearer\s+(\S+)$/i.exec(authorization.trim());
  const token = match?.[1];
  if (!token) return null;

  const payload = await verifyPassToken(token, env.JWT_SECRET);
  return payload ? payload.passId : null;
}

async function issuePassToken(passId: string, expiresAt: number, env: Env): Promise<string> {
  const ttl = Math.max(60, expiresAt - nowSeconds());
  return signPassToken(passId, env.JWT_SECRET, ttl);
}

/**
 * Returns the pass Durable Object, migrating a legacy KV pass/session record
 * once. KV is only a migration source now; the Durable Object is authoritative.
 */
const importedPassIds = new Set<string>();

async function getPassRoom(passId: string, env: Env): Promise<DurableObjectStub> {
  const stub = passRoomStub(env, passId);
  if (importedPassIds.has(passId)) return stub;

  const raw = await env.PASS_KV.get(`pass:${passId}`);
  if (raw === null) {
    importedPassIds.add(passId);
    return stub;
  }

  let record: unknown;
  try {
    record = JSON.parse(raw) as unknown;
  } catch {
    return stub;
  }

  let legacyGame: unknown = null;
  const legacyGameId =
    isRecord(record) && typeof record.activeGameId === "string" && GAME_ID_PATTERN.test(record.activeGameId)
      ? record.activeGameId
      : null;
  if (legacyGameId) {
    const gameRaw = await env.PASS_KV.get(`game:${legacyGameId}`);
    if (gameRaw !== null) {
      try {
        legacyGame = JSON.parse(gameRaw) as unknown;
      } catch {
        legacyGame = null;
      }
    }
  }

  const imported = await callRoom(stub, "/pass/import", {
    passId,
    record,
    game: legacyGame,
  });
  if (imported.status === 200) {
    importedPassIds.add(passId);
    try {
      await env.PASS_KV.delete(`pass:${passId}`);
    } catch {
      // The import is idempotent; a failed delete only retries next time.
    }
    if (legacyGameId) {
      try {
        await env.PASS_KV.delete(`game:${legacyGameId}`);
      } catch {
        // Same as above.
      }
    }
  }
  return stub;
}

// ---------------------------------------------------------------------------
// Endpoint handlers
// ---------------------------------------------------------------------------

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
  const stub = await getPassRoom(passId, env);

  // Idempotent path: capture or a verified webhook already created the pass.
  const info = await callRoom(stub, "/pass/info", { passId });
  if (info.status === 200 && isRecord(info.data) && info.data.exists === true) {
    const expiresAt = info.data.expiresAt;
    const remainingGames = info.data.remainingGames;
    if (typeof expiresAt !== "number" || expiresAt <= nowSeconds()) {
      return errorResponse("Victory Pass has expired", 410, origin);
    }
    const token = await issuePassToken(passId, expiresAt, env);
    const body: ExchangeResponse = {
      token,
      remainingGames: typeof remainingGames === "number" ? remainingGames : 0,
    };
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

  const created = await callRoom(stub, "/pass/create", {
    passId,
    paymentReference: orderId,
  });
  if (created.status !== 200 || !isRecord(created.data)) {
    return errorResponse("Unable to store Victory Pass", 502, origin);
  }
  if (created.data.expired === true) {
    return errorResponse("Victory Pass has expired", 410, origin);
  }
  const expiresAt = created.data.expiresAt;
  const remainingGames = created.data.remainingGames;
  if (typeof expiresAt !== "number") {
    return errorResponse("Unable to store Victory Pass", 502, origin);
  }

  const token = await issuePassToken(passId, expiresAt, env);
  const body: ExchangeResponse = {
    token,
    remainingGames: typeof remainingGames === "number" ? remainingGames : 0,
  };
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
        const stub = await getPassRoom(passId, env);
        await callRoom(stub, "/pass/create", {
          passId,
          paymentReference: capture.orderId,
        });
      }
    }
  }

  await env.USED_EVENTS_KV.put(eventKey, "1", { expirationTtl: EVENT_TTL_SECONDS });
  return jsonResponse({ received: true }, 200, origin);
}

async function handlePassStatus(
  request: Request,
  env: Env,
  origin: string | null,
): Promise<Response> {
  const passId = await resolvePassId(request, env);
  if (!passId) {
    const body: PassStatusResponse = { passActive: false, remainingGames: 0 };
    return jsonResponse(body, 200, origin);
  }

  const stub = await getPassRoom(passId, env);
  const result = await callRoom(stub, "/pass/status", { passId });
  if (result.status !== 200 || !isRecord(result.data)) {
    return errorResponse("Unable to read pass status", 502, origin);
  }
  const body: PassStatusResponse = {
    passActive: result.data.passActive === true,
    remainingGames:
      typeof result.data.remainingGames === "number" ? result.data.remainingGames : 0,
  };
  return jsonResponse(body, 200, origin);
}

async function handleGameStart(
  request: Request,
  env: Env,
  origin: string | null,
): Promise<Response> {
  const payload = await readOptionalJsonBody(request);
  const abandon = isRecord(payload) && payload.abandon === true;
  const resume = isRecord(payload) && payload.resume === true;
  const playerId =
    isRecord(payload) &&
    typeof payload.playerId === "string" &&
    PLAYER_ID_PATTERN.test(payload.playerId)
      ? payload.playerId
      : null;
  const passId = await resolvePassId(request, env);

  if (passId) {
    const stub = await getPassRoom(passId, env);
    const result = await callRoom(stub, "/pass/start", { passId, abandon, resume, playerId });
    return roomResponse(result, origin);
  }

  const requestedGameId =
    isRecord(payload) && typeof payload.gameId === "string" && GAME_ID_PATTERN.test(payload.gameId)
      ? payload.gameId
      : crypto.randomUUID().replace(/-/g, "");
  const stub = freeRoomStub(env, requestedGameId);
  const result = await callRoom(stub, "/free/start", {
    gameId: requestedGameId,
    resume,
    playerId,
  });
  return roomResponse(result, origin);
}

async function handlePuzzleStart(
  request: Request,
  env: Env,
  origin: string | null,
): Promise<Response> {
  const payload = await readOptionalJsonBody(request);
  const playerId =
    isRecord(payload) &&
    typeof payload.playerId === "string" &&
    PLAYER_ID_PATTERN.test(payload.playerId)
      ? payload.playerId
      : null;
  const puzzle = getDailyPuzzle();
  const gameId = crypto.randomUUID().replace(/-/g, "");
  const stub = freeRoomStub(env, gameId);
  const result = await callRoom(stub, "/free/puzzle", {
    gameId,
    moves: puzzle.moves,
    puzzleDate: puzzle.date,
    playerId,
  });
  if (result.status !== 200 || !isRecord(result.data)) {
    return roomResponse(result, origin);
  }
  return jsonResponse(
    { ...result.data, puzzleDate: puzzle.date, puzzleTitle: puzzle.title },
    result.status,
    origin,
  );
}

async function handleMove(
  request: Request,
  env: Env,
  origin: string | null,
): Promise<Response> {
  const payload = await readJsonBody(request);
  if (!isRecord(payload) || typeof payload.gameId !== "string" || !GAME_ID_PATTERN.test(payload.gameId)) {
    return errorResponse("Invalid gameId", 400, origin);
  }
  const gameId = payload.gameId;
  const passId = await resolvePassId(request, env);

  if (passId) {
    const stub = await getPassRoom(passId, env);
    const result = await callRoom(stub, "/game/move", {
      passId,
      gameId,
      move: payload.move,
      ply: payload.ply,
    });
    return roomResponse(result, origin);
  }

  const stub = freeRoomStub(env, gameId);
  const result = await callRoom(stub, "/game/move", {
    gameId,
    move: payload.move,
    ply: payload.ply,
  });
  return roomResponse(result, origin);
}

async function handleGameUndo(
  request: Request,
  env: Env,
  origin: string | null,
): Promise<Response> {
  const payload = await readJsonBody(request);
  if (!isRecord(payload) || typeof payload.gameId !== "string" || !GAME_ID_PATTERN.test(payload.gameId)) {
    return errorResponse("Invalid gameId", 400, origin);
  }
  const gameId = payload.gameId;
  const passId = await resolvePassId(request, env);

  if (passId) {
    const stub = await getPassRoom(passId, env);
    const result = await callRoom(stub, "/game/undo", { passId, gameId });
    return roomResponse(result, origin);
  }

  const stub = freeRoomStub(env, gameId);
  const result = await callRoom(stub, "/game/undo", { gameId });
  return roomResponse(result, origin);
}

async function handlePlayerInit(
  request: Request,
  env: Env,
  origin: string | null,
): Promise<Response> {
  const payload = await readOptionalJsonBody(request);
  const playerId =
    isRecord(payload) &&
    typeof payload.playerId === "string" &&
    PLAYER_ID_PATTERN.test(payload.playerId)
      ? payload.playerId
      : crypto.randomUUID().replace(/-/g, "");
  const legacyStreak =
    isRecord(payload) && typeof payload.legacyStreak === "number" ? payload.legacyStreak : 0;
  const legacyBest =
    isRecord(payload) && typeof payload.legacyBest === "number" ? payload.legacyBest : 0;

  const stub = playerRoomStub(env, playerId);
  const result = await callRoom(stub, "/init", { playerId, legacyStreak, legacyBest });
  if (result.status !== 200 || !isRecord(result.data)) {
    return roomResponse(result, origin);
  }
  return jsonResponse({ playerId, profile: result.data.profile }, 200, origin);
}

async function handlePlayerState(
  request: Request,
  env: Env,
  origin: string | null,
): Promise<Response> {
  const payload = await readJsonBody(request);
  if (
    !isRecord(payload) ||
    typeof payload.playerId !== "string" ||
    !PLAYER_ID_PATTERN.test(payload.playerId)
  ) {
    return errorResponse("Invalid playerId", 400, origin);
  }
  const stub = playerRoomStub(env, payload.playerId);
  const result = await callRoom(stub, "/state", { playerId: payload.playerId });
  if (result.status !== 200 || !isRecord(result.data)) {
    return roomResponse(result, origin);
  }
  return jsonResponse({ profile: result.data.profile }, 200, origin);
}

async function handlePlayerRestore(
  request: Request,
  env: Env,
  origin: string | null,
): Promise<Response> {
  const passId = await resolvePassId(request, env);
  if (!passId) return errorResponse("Victory Pass required", 401, origin);

  const payload = await readJsonBody(request);
  if (
    !isRecord(payload) ||
    typeof payload.playerId !== "string" ||
    !PLAYER_ID_PATTERN.test(payload.playerId)
  ) {
    return errorResponse("Invalid playerId", 400, origin);
  }
  const stub = playerRoomStub(env, payload.playerId);
  const result = await callRoom(stub, "/restore", {
    playerId: payload.playerId,
    passActive: true,
  });
  if (result.status !== 200 || !isRecord(result.data)) {
    return roomResponse(result, origin);
  }
  return jsonResponse({ profile: result.data.profile }, 200, origin);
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

    case "/api/game/undo":
      if (request.method !== "POST") return methodNotAllowed("POST, OPTIONS", origin);
      return handleGameUndo(request, env, origin);

    case "/api/puzzle/start":
      if (request.method !== "POST") return methodNotAllowed("POST, OPTIONS", origin);
      return handlePuzzleStart(request, env, origin);

    case "/api/player/init":
      if (request.method !== "POST") return methodNotAllowed("POST, OPTIONS", origin);
      return handlePlayerInit(request, env, origin);

    case "/api/player/state":
      if (request.method !== "POST") return methodNotAllowed("POST, OPTIONS", origin);
      return handlePlayerState(request, env, origin);

    case "/api/player/restore":
      if (request.method !== "POST") return methodNotAllowed("POST, OPTIONS", origin);
      return handlePlayerRestore(request, env, origin);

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
