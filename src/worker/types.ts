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

/** KV record stored under `pass:<passId>`. */
export interface PassRecord {
  /** Number of fully unused games left. Decremented when a pass game starts. */
  remainingGames: number;
  /** PayPal Order ID that funded this pass (legacy Stripe session IDs are also read). */
  paymentReference: string;
  /** Unix seconds. */
  expiresAt: number;
  /**
   * Unix seconds when the currently covered game started, or null.
   * A game stays covered for ACTIVE_GAME_TTL_SECONDS so the last paid game
   * remains playable after remainingGames reaches 0.
   */
  activeGameStartedAt: number | null;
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

/** Response of POST /api/move. */
export interface MoveResponse {
  status: GameStatus;
  aiMove: Coordinate | null;
  hintMove: Coordinate | null;
  winningLine: Coordinate[] | null;
  /** True when the current game is covered by a Victory Pass. */
  passActive: boolean;
  /** Unused games left after this request (0 when no pass is active). */
  remainingGames: number;
}

export interface PassStatusResponse {
  passActive: boolean;
  remainingGames: number;
}

export interface GameStartRequest {
  /** Discard an in-progress pass game before starting a new one. */
  abandon?: boolean;
}

export interface GameStartResponse {
  passActive: boolean;
  remainingGames: number;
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
