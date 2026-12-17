/**
 * Durable Object that owns all mutable game and pass state.
 *
 * One instance is used per pass (`pass:<passId>`) or per free game
 * (`free:<gameId>`). Durable Objects process requests one at a time, so
 * consume/move/undo transitions are strictly serialized instead of racing
 * through eventually-consistent KV writes.
 *
 * The board is always server-authoritative: clients send a game id, one
 * coordinate and the expected ply. They never submit a board.
 */
import { BOARD_SIZE, checkWin, computeAiAndHint, isBoardFull } from "./gomokuEngine";
import type { BoardState, Coordinate, Env, GameStatus, SessionMove } from "./types";

const ACTIVE_GAME_TTL_SECONDS = 60 * 60 * 6;
const PASS_TTL_SECONDS = 60 * 60 * 24 * 7;
const GAMES_PER_PASS = 3;
const GAME_ID_PATTERN = /^[a-f0-9]{32}$/;
const PLAYER_ID_PATTERN = /^[a-f0-9]{32}$/;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const FREE_GAME_TTL_MS = ACTIVE_GAME_TTL_SECONDS * 1000;
const STATE_KEY = "room";

interface PassState {
  passId: string;
  remainingGames: number;
  paymentReference: string;
  expiresAt: number;
  activeGameStartedAt: number | null;
  activeGameId: string | null;
}

interface GameState {
  gameId: string;
  passId: string | null;
  board: BoardState;
  ply: number;
  moves: SessionMove[];
  /** Seeded moves (daily puzzle) cannot be undone below this many stones. */
  undoFloor: number;
  freeUndoUsed: boolean;
  status: GameStatus;
  /** Anonymous retention profile to credit when this game ends. */
  playerId: string | null;
  /** Set for daily puzzle games so a win marks that day complete. */
  dailyDate: string | null;
  createdAt: number;
  updatedAt: number;
}

interface RoomState {
  pass: PassState | null;
  game: GameState | null;
}

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

function emptyBoard(): BoardState {
  return Array.from({ length: BOARD_SIZE }, () => Array<0 | 1 | 2>(BOARD_SIZE).fill(0));
}

function newGameId(): string {
  return crypto.randomUUID().replace(/-/g, "");
}

function isActiveGame(pass: PassState, now: number): boolean {
  const startedAt = pass.activeGameStartedAt;
  if (startedAt === null) return false;
  if (startedAt > now + 60) return false;
  return now - startedAt < ACTIVE_GAME_TTL_SECONDS;
}

function createGame(
  passId: string | null,
  gameId = newGameId(),
  playerId: string | null = null,
): GameState {
  const now = nowSeconds();
  return {
    gameId,
    passId,
    board: emptyBoard(),
    ply: 0,
    moves: [],
    undoFloor: 0,
    freeUndoUsed: false,
    status: "playing",
    playerId,
    dailyDate: null,
    createdAt: now,
    updatedAt: now,
  };
}

function publicPass(pass: PassState): {
  passActive: boolean;
  remainingGames: number;
  expiresAt: number;
} {
  const now = nowSeconds();
  return {
    passActive: pass.expiresAt > now && (pass.remainingGames > 0 || isActiveGame(pass, now)),
    remainingGames: pass.remainingGames,
    expiresAt: pass.expiresAt,
  };
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parsePlayerId(value: unknown): string | null {
  return typeof value === "string" && PLAYER_ID_PATTERN.test(value) ? value : null;
}

function parseDate(value: unknown): string | null {
  return typeof value === "string" && DATE_PATTERN.test(value) ? value : null;
}

async function readJson(request: Request): Promise<Record<string, unknown> | null> {
  try {
    const value = (await request.json()) as unknown;
    return isRecord(value) ? value : null;
  } catch {
    return null;
  }
}

function isBoard(value: unknown): value is BoardState {
  if (!Array.isArray(value) || value.length !== BOARD_SIZE) return false;
  return value.every(
    (row) =>
      Array.isArray(row) &&
      row.length === BOARD_SIZE &&
      row.every((cell) => cell === 0 || cell === 1 || cell === 2),
  );
}

function parseCoordinate(value: unknown): Coordinate | null {
  if (!isRecord(value)) return null;
  const { row, col } = value;
  if (typeof row !== "number" || !Number.isInteger(row)) return null;
  if (typeof col !== "number" || !Number.isInteger(col)) return null;
  if (row < 0 || row >= BOARD_SIZE || col < 0 || col >= BOARD_SIZE) return null;
  return { row, col };
}

function parseSessionMove(value: unknown): SessionMove | null {
  const coordinate = parseCoordinate(value);
  if (!coordinate || !isRecord(value)) return null;
  const player = value.player;
  if (player !== 1 && player !== 2) return null;
  return { ...coordinate, player };
}

function parseStatus(value: unknown): GameStatus | null {
  return value === "playing" || value === "player_win" || value === "ai_win" || value === "draw"
    ? value
    : null;
}

function parseLegacyPass(value: unknown, passId: string): PassState | null {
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
  const reference =
    typeof paymentReference === "string"
      ? paymentReference
      : typeof stripeSessionId === "string"
        ? stripeSessionId
        : null;
  if (!reference || reference.length === 0) return null;
  if (typeof expiresAt !== "number" || !Number.isFinite(expiresAt)) return null;

  let activeStartedAt: number | null = null;
  if (activeGameStartedAt !== undefined && activeGameStartedAt !== null) {
    if (typeof activeGameStartedAt !== "number" || !Number.isFinite(activeGameStartedAt)) {
      return null;
    }
    activeStartedAt = Math.floor(activeGameStartedAt);
  }

  let activeGameId: string | null = null;
  if (value.activeGameId !== undefined && value.activeGameId !== null) {
    if (typeof value.activeGameId !== "string" || !GAME_ID_PATTERN.test(value.activeGameId)) {
      return null;
    }
    activeGameId = value.activeGameId;
  }

  return {
    passId,
    remainingGames,
    paymentReference: reference,
    expiresAt: Math.floor(expiresAt),
    activeGameStartedAt: activeStartedAt,
    activeGameId,
  };
}

function parseLegacyGame(value: unknown, passId: string): GameState | null {
  if (!isRecord(value)) return null;
  const { gameId, board, ply, moves, freeUndoUsed, createdAt, updatedAt } = value;
  if (typeof gameId !== "string" || !GAME_ID_PATTERN.test(gameId)) return null;
  if (!isBoard(board)) return null;
  if (typeof ply !== "number" || !Number.isInteger(ply) || ply < 0) return null;
  if (!Array.isArray(moves)) return null;
  const status = parseStatus(value.status);
  if (!status) return null;
  if (typeof createdAt !== "number" || !Number.isFinite(createdAt)) return null;
  if (typeof updatedAt !== "number" || !Number.isFinite(updatedAt)) return null;

  const parsedMoves: SessionMove[] = [];
  let playerMoves = 0;
  for (const entry of moves) {
    const move = parseSessionMove(entry);
    if (!move) return null;
    if (board[move.row]?.[move.col] !== move.player) return null;
    if (move.player === 1) playerMoves += 1;
    parsedMoves.push(move);
  }
  if (playerMoves !== ply) return null;

  let stones = 0;
  for (const row of board) {
    for (const cell of row) if (cell !== 0) stones += 1;
  }
  if (stones !== parsedMoves.length) return null;

  return {
    gameId,
    passId,
    board,
    ply,
    moves: parsedMoves,
    undoFloor: 0,
    freeUndoUsed: freeUndoUsed === true,
    status,
    playerId: null,
    dailyDate: null,
    createdAt: Math.floor(createdAt),
    updatedAt: Math.floor(updatedAt),
  };
}

export class GameRoom implements DurableObject {
  private readonly ctx: DurableObjectState;
  private readonly env: Env;

  constructor(ctx: DurableObjectState, env: Env) {
    this.ctx = ctx;
    this.env = env;
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    try {
      switch (url.pathname) {
        case "/pass/create":
          return await this.handlePassCreate(request);
        case "/pass/import":
          return await this.handlePassImport(request);
        case "/pass/status":
          return await this.handlePassStatus(request);
        case "/pass/info":
          return await this.handlePassInfo(request);
        case "/pass/start":
          return await this.handlePassStart(request);
        case "/game/move":
          return await this.handleGameMove(request);
        case "/game/undo":
          return await this.handleGameUndo(request);
        case "/free/start":
          return await this.handleFreeStart(request);
        case "/free/puzzle":
          return await this.handleFreePuzzle(request);
        default:
          return json({ error: "Not found" }, 404);
      }
    } catch (error) {
      console.error("GameRoom request failed", error);
      return json({ error: "Internal error" }, 500);
    }
  }

  async alarm(): Promise<void> {
    await this.ctx.storage.deleteAll();
  }

  private async load(): Promise<RoomState> {
    return (await this.ctx.storage.get<RoomState>(STATE_KEY)) ?? { pass: null, game: null };
  }

  private async save(state: RoomState): Promise<void> {
    await this.ctx.storage.put(STATE_KEY, state);
  }

  private async handlePassCreate(request: Request): Promise<Response> {
    const body = await readJson(request);
    if (!body) return json({ error: "Invalid JSON" }, 400);
    const passId = body.passId;
    const paymentReference = body.paymentReference;
    if (typeof passId !== "string" || passId.length === 0) {
      return json({ error: "Invalid passId" }, 400);
    }
    if (typeof paymentReference !== "string" || paymentReference.length === 0) {
      return json({ error: "Invalid paymentReference" }, 400);
    }

    return await this.ctx.blockConcurrencyWhile(async () => {
      const state = await this.load();
      if (state.pass) {
        return json({
          created: false,
          expired: state.pass.expiresAt <= nowSeconds(),
          ...publicPass(state.pass),
        });
      }
      const now = nowSeconds();
      state.pass = {
        passId,
        remainingGames: GAMES_PER_PASS,
        paymentReference,
        expiresAt: now + PASS_TTL_SECONDS,
        activeGameStartedAt: null,
        activeGameId: null,
      };
      await this.save(state);
      await this.ctx.storage.setAlarm((state.pass.expiresAt + 86_400) * 1000);
      return json({ created: true, ...publicPass(state.pass) });
    });
  }

  private async handlePassImport(request: Request): Promise<Response> {
    const body = await readJson(request);
    if (!body) return json({ error: "Invalid JSON" }, 400);
    const passId = body.passId;
    if (typeof passId !== "string" || passId.length === 0) {
      return json({ error: "Invalid passId" }, 400);
    }
    const pass = parseLegacyPass(body.record, passId);
    if (!pass) return json({ error: "Invalid legacy pass" }, 400);
    const legacyGame = body.game === undefined ? null : parseLegacyGame(body.game, passId);

    return await this.ctx.blockConcurrencyWhile(async () => {
      const state = await this.load();
      if (state.pass) return json({ imported: false });

      if (legacyGame && legacyGame.gameId === pass.activeGameId) {
        state.game = legacyGame;
      } else {
        // Keep activeGameStartedAt so the paid game is adopted as an empty board
        // instead of being charged again.
        pass.activeGameId = null;
      }
      state.pass = pass;
      await this.save(state);
      await this.ctx.storage.setAlarm((pass.expiresAt + 86_400) * 1000);
      return json({ imported: true });
    });
  }

  private async handlePassStatus(request: Request): Promise<Response> {
    const body = await readJson(request);
    if (!body || typeof body.passId !== "string") {
      return json({ error: "Invalid passId" }, 400);
    }
    return await this.ctx.blockConcurrencyWhile(async () => {
      const state = await this.load();
      if (!state.pass || state.pass.passId !== body.passId) {
        return json({ passActive: false, remainingGames: 0 });
      }
      return json(publicPass(state.pass));
    });
  }

  private async handlePassInfo(request: Request): Promise<Response> {
    const body = await readJson(request);
    if (!body || typeof body.passId !== "string") {
      return json({ error: "Invalid passId" }, 400);
    }
    return await this.ctx.blockConcurrencyWhile(async () => {
      const state = await this.load();
      if (!state.pass || state.pass.passId !== body.passId) {
        return json({ exists: false, passActive: false, remainingGames: 0 });
      }
      return json({ exists: true, ...publicPass(state.pass) });
    });
  }

  private async handlePassStart(request: Request): Promise<Response> {
    const body = await readJson(request);
    if (!body || typeof body.passId !== "string") {
      return json({ error: "Invalid passId" }, 400);
    }
    const passId = body.passId;
    const abandon = body.abandon === true;
    const resume = body.resume === true;
    const playerId = parsePlayerId(body.playerId);

    return await this.ctx.blockConcurrencyWhile(async () => {
      const state = await this.load();
      const pass = state.pass;
      if (!pass || pass.passId !== passId) {
        return json({ passActive: false, remainingGames: 0 });
      }
      const now = nowSeconds();
      if (pass.expiresAt <= now) {
        return json({ passActive: false, remainingGames: 0, expired: true });
      }

      if (abandon && (pass.activeGameId !== null || pass.activeGameStartedAt !== null)) {
        pass.activeGameId = null;
        pass.activeGameStartedAt = null;
        state.game = null;
      } else if (pass.activeGameStartedAt !== null && !isActiveGame(pass, now)) {
        pass.activeGameId = null;
        pass.activeGameStartedAt = null;
        state.game = null;
      }

      if (isActiveGame(pass, now)) {
        if (!state.game || state.game.gameId !== pass.activeGameId) {
          state.game = createGame(passId, undefined, playerId);
          pass.activeGameId = state.game.gameId;
        } else if (playerId && state.game.playerId === null) {
          state.game.playerId = playerId;
        }
        await this.save(state);
        return json({
          passActive: true,
          remainingGames: pass.remainingGames,
          gameId: state.game.gameId,
          board: state.game.board,
          ply: state.game.ply,
        });
      }

      if (resume) {
        await this.save(state);
        return json({ passActive: pass.remainingGames > 0, remainingGames: pass.remainingGames });
      }

      if (pass.remainingGames <= 0) {
        await this.save(state);
        return json({ passActive: false, remainingGames: 0 });
      }

      pass.remainingGames -= 1;
      pass.activeGameStartedAt = now;
      state.game = createGame(passId, undefined, playerId);
      pass.activeGameId = state.game.gameId;
      await this.save(state);
      return json({
        passActive: true,
        remainingGames: pass.remainingGames,
        gameId: state.game.gameId,
        board: state.game.board,
        ply: state.game.ply,
      });
    });
  }

  private async handleGameMove(request: Request): Promise<Response> {
    const body = await readJson(request);
    if (!body) return json({ error: "Invalid JSON" }, 400);
    const gameId = body.gameId;
    const move = parseCoordinate(body.move);
    const ply = body.ply;
    const passId = typeof body.passId === "string" ? body.passId : null;
    if (typeof gameId !== "string" || !GAME_ID_PATTERN.test(gameId)) {
      return json({ error: "Invalid gameId" }, 400);
    }
    if (!move) return json({ error: "Invalid move" }, 400);
    if (typeof ply !== "number" || !Number.isInteger(ply) || ply < 0) {
      return json({ error: "Invalid ply" }, 400);
    }

    return await this.ctx.blockConcurrencyWhile(async () => {
      const state = await this.load();
      const isPassRoom = passId !== null;

      if (isPassRoom) {
        const pass = state.pass;
        const now = nowSeconds();
        if (!pass || pass.passId !== passId) return json({ error: "Pass not found" }, 404);
        if (
          pass.expiresAt <= now ||
          pass.activeGameId !== gameId ||
          !isActiveGame(pass, now)
        ) {
          return json({ error: "Pass game is not active" }, 409);
        }
      } else if (state.pass) {
        return json({ error: "Wrong room" }, 409);
      }

      const game = state.game;
      if (!game || game.gameId !== gameId) return json({ error: "Game not found" }, 404);
      if (game.status !== "playing") return json({ error: "Game is already over" }, 409);
      if (game.ply !== ply) return json({ error: "Stale move: refresh the game state" }, 409);
      if (game.board[move.row]?.[move.col] !== 0) {
        return json({ error: "Cell is occupied" }, 400);
      }

      const board: BoardState = game.board.map((row) => row.slice());
      const moves: SessionMove[] = game.moves.slice();
      board[move.row]![move.col] = 1;
      moves.push({ row: move.row, col: move.col, player: 1 });
      const nextPly = game.ply + 1;
      const remainingGames = state.pass?.remainingGames ?? 0;

      const playerWinLine = checkWin(board, move.row, move.col, 1);
      if (playerWinLine) {
        const profile = await this.recordPlayerResult(game, "player_win");
        const response = {
          status: "player_win",
          board,
          playerMove: move,
          aiMove: null,
          hintMove: null,
          winningLine: playerWinLine,
          passActive: isPassRoom,
          remainingGames,
          ply: nextPly,
          undoAvailable: false,
          profile,
        };
        await this.finishGame(state, isPassRoom);
        return json(response);
      }

      if (isBoardFull(board)) {
        const profile = await this.recordPlayerResult(game, "draw");
        const response = {
          status: "draw",
          board,
          playerMove: move,
          aiMove: null,
          hintMove: null,
          winningLine: null,
          passActive: isPassRoom,
          remainingGames,
          ply: nextPly,
          undoAvailable: false,
          profile,
        };
        await this.finishGame(state, isPassRoom);
        return json(response);
      }

      const { aiMove, hintMove } = computeAiAndHint(board, isPassRoom);
      if (!aiMove || board[aiMove.row]?.[aiMove.col] !== 0) {
        return json({ error: "AI could not produce a legal move" }, 500);
      }
      board[aiMove.row]![aiMove.col] = 2;
      moves.push({ row: aiMove.row, col: aiMove.col, player: 2 });

      const aiWinLine = checkWin(board, aiMove.row, aiMove.col, 2);
      if (aiWinLine) {
        const profile = await this.recordPlayerResult(game, "ai_win");
        const response = {
          status: "ai_win",
          board,
          playerMove: move,
          aiMove,
          hintMove: null,
          winningLine: aiWinLine,
          passActive: isPassRoom,
          remainingGames,
          ply: nextPly,
          undoAvailable: false,
          profile,
        };
        await this.finishGame(state, isPassRoom);
        return json(response);
      }

      const status = isBoardFull(board) ? "draw" : "playing";
      if (status === "draw") {
        const profile = await this.recordPlayerResult(game, "draw");
        const response = {
          status,
          board,
          playerMove: move,
          aiMove,
          hintMove: null,
          winningLine: null,
          passActive: isPassRoom,
          remainingGames,
          ply: nextPly,
          undoAvailable: false,
          profile,
        };
        await this.finishGame(state, isPassRoom);
        return json(response);
      }

      game.board = board;
      game.moves = moves;
      game.ply = nextPly;
      game.updatedAt = nowSeconds();
      await this.save(state);
      if (!isPassRoom) await this.ctx.storage.setAlarm(Date.now() + FREE_GAME_TTL_MS);

      return json({
        status,
        board,
        playerMove: move,
        aiMove,
        hintMove,
        winningLine: null,
        passActive: isPassRoom,
        remainingGames,
        ply: nextPly,
        undoAvailable: true,
      });
    });
  }

  private async handleGameUndo(request: Request): Promise<Response> {
    const body = await readJson(request);
    if (!body) return json({ error: "Invalid JSON" }, 400);
    const gameId = body.gameId;
    const passId = typeof body.passId === "string" ? body.passId : null;
    if (typeof gameId !== "string" || !GAME_ID_PATTERN.test(gameId)) {
      return json({ error: "Invalid gameId" }, 400);
    }

    return await this.ctx.blockConcurrencyWhile(async () => {
      const state = await this.load();
      const isPassRoom = passId !== null;

      if (isPassRoom) {
        const pass = state.pass;
        const now = nowSeconds();
        if (!pass || pass.passId !== passId) return json({ error: "Pass not found" }, 404);
        if (
          pass.expiresAt <= now ||
          pass.activeGameId !== gameId ||
          !isActiveGame(pass, now)
        ) {
          return json({ error: "Pass game is not active" }, 409);
        }
      } else if (state.pass) {
        return json({ error: "Wrong room" }, 409);
      }

      const game = state.game;
      if (!game || game.gameId !== gameId) return json({ error: "Game not found" }, 404);
      if (game.status !== "playing") return json({ error: "Game is already over" }, 409);
      if (game.moves.length <= game.undoFloor) return json({ error: "Nothing to undo" }, 409);
      if (!isPassRoom && game.freeUndoUsed) {
        return json({ error: "Free undo already used" }, 409);
      }

      const moves = game.moves.slice();
      while (moves.length > game.undoFloor) {
        const last = moves.pop();
        if (last?.player === 1) break;
      }

      const board = emptyBoard();
      for (const move of moves) board[move.row]![move.col] = move.player;
      const ply = moves.reduce((count, move) => count + (move.player === 1 ? 1 : 0), 0);

      game.board = board;
      game.moves = moves;
      game.ply = ply;
      game.updatedAt = nowSeconds();
      if (!isPassRoom) game.freeUndoUsed = true;
      await this.save(state);
      if (!isPassRoom) await this.ctx.storage.setAlarm(Date.now() + FREE_GAME_TTL_MS);

      return json({
        board,
        ply,
        passActive: isPassRoom,
        remainingGames: state.pass?.remainingGames ?? 0,
        undoAvailable: moves.length > game.undoFloor,
        undoFloor: game.undoFloor,
        freeUndoUsed: isPassRoom ? false : game.freeUndoUsed,
      });
    });
  }

  private async handleFreeStart(request: Request): Promise<Response> {
    const body = await readJson(request);
    if (!body) return json({ error: "Invalid JSON" }, 400);
    const gameId = body.gameId;
    if (typeof gameId !== "string" || !GAME_ID_PATTERN.test(gameId)) {
      return json({ error: "Invalid gameId" }, 400);
    }
    const resume = body.resume === true;
    const playerId = parsePlayerId(body.playerId);

    return await this.ctx.blockConcurrencyWhile(async () => {
      const state = await this.load();
      if (state.pass) return json({ error: "Wrong room" }, 409);

      if (resume && state.game && state.game.gameId === gameId && state.game.status === "playing") {
        if (playerId && state.game.playerId === null) state.game.playerId = playerId;
        await this.save(state);
        await this.ctx.storage.setAlarm(Date.now() + FREE_GAME_TTL_MS);
        return json({
          passActive: false,
          remainingGames: 0,
          gameId,
          board: state.game.board,
          ply: state.game.ply,
          freeUndoUsed: state.game.freeUndoUsed,
        });
      }

      state.game = createGame(null, gameId, playerId);
      await this.save(state);
      await this.ctx.storage.setAlarm(Date.now() + FREE_GAME_TTL_MS);
      return json({
        passActive: false,
        remainingGames: 0,
        gameId,
        board: state.game.board,
        ply: state.game.ply,
        freeUndoUsed: false,
      });
    });
  }

  private async handleFreePuzzle(request: Request): Promise<Response> {
    const body = await readJson(request);
    if (!body) return json({ error: "Invalid JSON" }, 400);
    const gameId = body.gameId;
    const playerId = parsePlayerId(body.playerId);
    const puzzleDate = parseDate(body.puzzleDate);
    if (typeof gameId !== "string" || !GAME_ID_PATTERN.test(gameId)) {
      return json({ error: "Invalid gameId" }, 400);
    }
    if (
      !Array.isArray(body.moves) ||
      body.moves.length === 0 ||
      body.moves.length > 100 ||
      body.moves.length % 2 !== 0
    ) {
      return json({ error: "Invalid puzzle moves" }, 400);
    }

    const moves: SessionMove[] = [];
    const board = emptyBoard();
    const seen = new Set<string>();
    let expectedPlayer: 1 | 2 = 1;
    for (const entry of body.moves) {
      const move = parseSessionMove(entry);
      if (!move || move.player !== expectedPlayer) {
        return json({ error: "Invalid puzzle move order" }, 400);
      }
      const key = `${move.row}:${move.col}`;
      if (seen.has(key) || board[move.row]?.[move.col] !== 0) {
        return json({ error: "Duplicate puzzle move" }, 400);
      }
      seen.add(key);
      board[move.row]![move.col] = move.player;
      moves.push(move);
      expectedPlayer = expectedPlayer === 1 ? 2 : 1;
    }

    for (const move of moves) {
      if (checkWin(board, move.row, move.col, move.player)) {
        return json({ error: "Puzzle already contains a win" }, 400);
      }
    }

    return await this.ctx.blockConcurrencyWhile(async () => {
      const state = await this.load();
      if (state.pass || state.game) return json({ error: "Puzzle room is not empty" }, 409);

      const game = createGame(null, gameId, playerId);
      game.board = board;
      game.moves = moves;
      game.ply = moves.reduce((count, move) => count + (move.player === 1 ? 1 : 0), 0);
      game.undoFloor = moves.length;
      game.dailyDate = puzzleDate;
      state.game = game;
      await this.save(state);
      await this.ctx.storage.setAlarm(Date.now() + FREE_GAME_TTL_MS);

      return json({
        passActive: false,
        remainingGames: 0,
        gameId,
        board: game.board,
        ply: game.ply,
        undoFloor: game.undoFloor,
        freeUndoUsed: false,
      });
    });
  }

  /** Credits a finished game to the anonymous player profile (best effort). */
  private async recordPlayerResult(
    game: GameState,
    status: GameStatus,
  ): Promise<unknown | null> {
    if (!game.playerId) return null;
    const event =
      status === "player_win"
        ? { type: "win", dailyDate: game.dailyDate }
        : status === "ai_win"
          ? { type: "loss" }
          : { type: "draw" };

    try {
      const stub = this.env.PLAYERS.get(
        this.env.PLAYERS.idFromName(`player:${game.playerId}`),
      );
      const response = await stub.fetch("https://room/record", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ playerId: game.playerId, event }),
      });
      if (!response.ok) return null;
      const data = (await response.json()) as unknown;
      return isRecord(data) && isRecord(data.profile) ? data.profile : null;
    } catch (error) {
      console.error("Failed to record player result", error);
      return null;
    }
  }

  private async finishGame(state: RoomState, isPassRoom: boolean): Promise<void> {
    if (isPassRoom && state.pass) {
      state.pass.activeGameId = null;
      state.pass.activeGameStartedAt = null;
    }
    state.game = null;
    await this.save(state);
  }
}
