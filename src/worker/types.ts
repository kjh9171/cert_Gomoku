/**
 * Shared types for the Gomoku Victory Pass Worker.
 *
 * The public API never accepts `any`: every request body is parsed from
 * `unknown` and narrowed before it reaches the game engine.
 */

/** 0 = empty, 1 = player (black), 2 = AI (white). */
export type CellValue = 0 | 1 | 2;

/** 15x15 board, indexed as board[row][col]. */
export type BoardState = CellValue[][];

export interface Coordinate {
  row: number;
  col: number;
}

/** Claims inside the HMAC-SHA256 pass JWT. */
export interface JwtPassPayload {
  /** Opaque pass id, currently `pass_pp_<paypal order id>`. */
  passId: string;
  /** Issued at, Unix seconds. */
  iat: number;
  /** Expiry, Unix seconds. */
  exp: number;
}

/** Validated body of POST /api/move. */
export interface MoveRequest {
  board: BoardState;
  lastMove: Coordinate;
}

export type GameStatus = "playing" | "player_win" | "ai_win" | "draw";

export interface PassStatusResponse {
  passActive: boolean;
  remainingGames: number;
}

/** One stone in a server-side game session, in play order. */
export interface SessionMove extends Coordinate {
  player: 1 | 2;
}

export interface ExchangeResponse {
  token: string;
  remainingGames: number;
}

/** Response of POST /api/paypal/create-order. */
export interface PayPalCreateOrderResponse {
  orderId: string;
  approveUrl: string;
}

/** Body of POST /api/paypal/capture. */
export interface PayPalCaptureRequest {
  orderId: string;
}

export interface ErrorResponse {
  error: string;
}

/** Bindings and configuration available to the Worker. */
export interface Env {
  ASSETS: Fetcher;
  /** Authoritative pass and game state (one Durable Object per pass or free game). */
  GAME_ROOMS: DurableObjectNamespace;
  /** Anonymous retention profiles (streak, tier, daily puzzle completion). */
  PLAYERS: DurableObjectNamespace;
  /** PayPal order markers plus legacy pass/session records during migration. */
  PASS_KV: KVNamespace;
  USED_EVENTS_KV: KVNamespace;
  JWT_SECRET: string;
  ALLOWED_ORIGIN: string;
  PAYPAL_CLIENT_ID: string;
  PAYPAL_CLIENT_SECRET: string;
  /** "sandbox" (default) or "live". */
  PAYPAL_ENV: string;
  /** Required only for POST /api/paypal/webhook verification. */
  PAYPAL_WEBHOOK_ID?: string;
  /** Optional override, used by local tests to point at a mock PayPal API. */
  PAYPAL_API_BASE?: string;
}
