/**
 * Gomoku rules and AI.
 *
 * Win rule (documented explicitly): freestyle Gomoku on 15x15, five OR MORE
 * consecutive stones in any of the four directions win for both colors.
 * Overlines (6+) are therefore wins, not forbidden moves.
 *
 * The AI is a deterministic heuristic: every empty point is scored by
 * pattern windows that include the hypothetical stone, in all four directions.
 * Normal mode defends strongly; Victory Pass mode deliberately discounts
 * defense and returns a golden hint for the player.
 */
import type { BoardState, CellValue, Coordinate, MoveRequest } from "./types";

export const BOARD_SIZE = 15;

const CENTER = 7;
const PLAYER: CellValue = 1;
const AI: CellValue = 2;

const DIRECTIONS: readonly (readonly [number, number])[] = [
  [0, 1], // horizontal
  [1, 0], // vertical
  [1, 1], // diagonal down-right
  [1, -1], // diagonal down-left
];

const WIN_SCORE = 1_000_000;
const OPEN_FOUR_SCORE = 50_000;
const FOUR_SCORE = 8_000;
const OPEN_THREE_SCORE = 4_000;
const THREE_SCORE = 500;

export type MoveValidation =
  | { valid: true; move: MoveRequest }
  | { valid: false; error: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isCoordinate(value: unknown): value is Coordinate {
  return (
    isRecord(value) &&
    typeof value.row === "number" &&
    Number.isInteger(value.row) &&
    typeof value.col === "number" &&
    Number.isInteger(value.col)
  );
}

function inBounds(row: number, col: number): boolean {
  return row >= 0 && row < BOARD_SIZE && col >= 0 && col < BOARD_SIZE;
}

/**
 * Parses and validates an untrusted /api/move body.
 * Enforces 15x15 shape, 0|1|2 cells, black = white + 1 (player just moved),
 * a legal lastMove and a non-terminal board.
 */
export function validateMovePayload(payload: unknown): MoveValidation {
  if (!isRecord(payload)) {
    return { valid: false, error: "Body must be a JSON object" };
  }

  const { board, lastMove } = payload;
  if (!Array.isArray(board) || board.length !== BOARD_SIZE) {
    return { valid: false, error: `Board must have ${BOARD_SIZE} rows` };
  }

  const parsedBoard: BoardState = [];
  let playerStones = 0;
  let aiStones = 0;

  for (let row = 0; row < BOARD_SIZE; row += 1) {
    const sourceRow: unknown = board[row];
    if (!Array.isArray(sourceRow) || sourceRow.length !== BOARD_SIZE) {
      return { valid: false, error: `Row ${row} must have ${BOARD_SIZE} cells` };
    }

    const parsedRow: CellValue[] = [];
    for (let col = 0; col < BOARD_SIZE; col += 1) {
      const cell: unknown = sourceRow[col];
      if (cell !== 0 && cell !== 1 && cell !== 2) {
        return { valid: false, error: `Invalid cell value at ${row},${col}` };
      }
      if (cell === PLAYER) playerStones += 1;
      if (cell === AI) aiStones += 1;
      parsedRow.push(cell);
    }
    parsedBoard.push(parsedRow);
  }

  // The player (black) moves first, so after the player's move black has one extra stone.
  if (playerStones !== aiStones + 1) {
    return {
      valid: false,
      error: "Invalid stone count: player must have exactly one more stone than AI",
    };
  }

  if (!isCoordinate(lastMove)) {
    return { valid: false, error: "lastMove must be {row: integer, col: integer}" };
  }
  if (!inBounds(lastMove.row, lastMove.col)) {
    return { valid: false, error: "lastMove is out of bounds" };
  }
  if (parsedBoard[lastMove.row]?.[lastMove.col] !== PLAYER) {
    return { valid: false, error: "lastMove must point at a player stone" };
  }

  const aiWin = findAnyWin(parsedBoard, AI);
  if (aiWin) {
    return { valid: false, error: "AI has already won this board" };
  }
  const playerWin = findAnyWin(parsedBoard, PLAYER);
  if (playerWin && !playerWin.some((p) => p.row === lastMove.row && p.col === lastMove.col)) {
    return { valid: false, error: "Player has already won before lastMove" };
  }

  return {
    valid: true,
    move: { board: parsedBoard, lastMove: { row: lastMove.row, col: lastMove.col } },
  };
}

/**
 * Returns the complete winning line through (row, col), or null.
 * The line may be longer than five (overline); the caller may highlight all of it.
 */
export function checkWin(
  board: BoardState,
  row: number,
  col: number,
  player: CellValue,
): Coordinate[] | null {
  if (player === 0 || !inBounds(row, col) || board[row]?.[col] !== player) return null;

  for (const [dr, dc] of DIRECTIONS) {
    const line: Coordinate[] = [{ row, col }];

    for (let step = 1; step < BOARD_SIZE; step += 1) {
      const r = row + dr * step;
      const c = col + dc * step;
      if (!inBounds(r, c) || board[r]?.[c] !== player) break;
      line.push({ row: r, col: c });
    }
    for (let step = 1; step < BOARD_SIZE; step += 1) {
      const r = row - dr * step;
      const c = col - dc * step;
      if (!inBounds(r, c) || board[r]?.[c] !== player) break;
      line.unshift({ row: r, col: c });
    }

    if (line.length >= 5) return line;
  }

  return null;
}

function findAnyWin(board: BoardState, player: CellValue): Coordinate[] | null {
  for (let row = 0; row < BOARD_SIZE; row += 1) {
    for (let col = 0; col < BOARD_SIZE; col += 1) {
      if (board[row]?.[col] !== player) continue;
      const line = checkWin(board, row, col, player);
      if (line) return line;
    }
  }
  return null;
}

export function isBoardFull(board: BoardState): boolean {
  for (let row = 0; row < BOARD_SIZE; row += 1) {
    for (let col = 0; col < BOARD_SIZE; col += 1) {
      if (board[row]?.[col] === 0) return false;
    }
  }
  return true;
}

function countStones(board: BoardState, player: CellValue): number {
  let count = 0;
  for (let row = 0; row < BOARD_SIZE; row += 1) {
    for (let col = 0; col < BOARD_SIZE; col += 1) {
      if (board[row]?.[col] === player) count += 1;
    }
  }
  return count;
}

/** True if placing `player` at the empty point immediately makes five or more. */
function isWinningMove(
  board: BoardState,
  row: number,
  col: number,
  player: CellValue,
): boolean {
  if (board[row]?.[col] !== 0) return false;
  for (const [dr, dc] of DIRECTIONS) {
    let count = 1;
    for (let step = 1; step < BOARD_SIZE; step += 1) {
      const r = row + dr * step;
      const c = col + dc * step;
      if (!inBounds(r, c) || board[r]?.[c] !== player) break;
      count += 1;
    }
    for (let step = 1; step < BOARD_SIZE; step += 1) {
      const r = row - dr * step;
      const c = col - dc * step;
      if (!inBounds(r, c) || board[r]?.[c] !== player) break;
      count += 1;
    }
    if (count >= 5) return true;
  }
  return false;
}

/**
 * Scores one direction for a hypothetical stone at (row, col) owned by `target`.
 * Every length-5 window containing the point contributes, so broken patterns
 * such as X.XX are valued as well as contiguous ones.
 */
function scoreDirection(
  board: BoardState,
  row: number,
  col: number,
  dr: number,
  dc: number,
  target: CellValue,
): number {
  // 2 = target stone, 1 = empty, 0 = blocked (opponent or wall).
  const line: number[] = [];
  for (let offset = -4; offset <= 4; offset += 1) {
    if (offset === 0) {
      line.push(2);
      continue;
    }
    const r = row + dr * offset;
    const c = col + dc * offset;
    if (!inBounds(r, c)) {
      line.push(0);
      continue;
    }
    const value = board[r]?.[c] ?? 0;
    if (value === target) line.push(2);
    else if (value === 0) line.push(1);
    else line.push(0);
  }

  let score = 0;
  for (let start = 0; start <= 4; start += 1) {
    let stones = 0;
    let blocked = false;
    for (let i = start; i < start + 5; i += 1) {
      const value = line[i] ?? 0;
      if (value === 0) {
        blocked = true;
        break;
      }
      if (value === 2) stones += 1;
    }
    if (blocked) continue;

    if (stones >= 5) score += WIN_SCORE;
    else if (stones === 4) score += 15_000;
    else if (stones === 3) score += 1_200;
    else if (stones === 2) score += 80;
    else if (stones === 1) score += 4;
  }

  // Contiguous run through the point plus open-end bonuses.
  let run = 1;
  let openEnds = 0;

  for (const sign of [1, -1] as const) {
    let step = 1;
    while (true) {
      const r = row + dr * step * sign;
      const c = col + dc * step * sign;
      if (!inBounds(r, c) || board[r]?.[c] !== target) break;
      run += 1;
      step += 1;
    }
    const endR = row + dr * step * sign;
    const endC = col + dc * step * sign;
    if (inBounds(endR, endC) && board[endR]?.[endC] === 0) openEnds += 1;
  }

  if (run >= 5) score += WIN_SCORE * 2;
  else if (run === 4) score += openEnds === 2 ? OPEN_FOUR_SCORE : openEnds === 1 ? FOUR_SCORE : 0;
  else if (run === 3) score += openEnds === 2 ? OPEN_THREE_SCORE : openEnds === 1 ? THREE_SCORE : 0;
  else if (run === 2) score += openEnds === 2 ? 220 : 30;

  return score;
}

/** Heuristic value of an empty point for `target` (higher is better). */
function evaluatePoint(
  board: BoardState,
  row: number,
  col: number,
  target: CellValue,
): number {
  let score = 0;
  for (const [dr, dc] of DIRECTIONS) {
    score += scoreDirection(board, row, col, dr, dc, target);
  }
  // Prefer the center early on, without overriding tactical patterns.
  score += Math.max(0, 14 - (Math.abs(row - CENTER) + Math.abs(col - CENTER)));
  return score;
}

function centerDistance(move: Coordinate): number {
  return Math.abs(move.row - CENTER) + Math.abs(move.col - CENTER);
}

function isBetter(
  candidate: Coordinate,
  candidateScore: number,
  best: Coordinate | null,
  bestScore: number,
): boolean {
  if (best === null) return true;
  if (candidateScore > bestScore) return true;
  if (candidateScore < bestScore) return false;
  const candidateDistance = centerDistance(candidate);
  const bestDistance = centerDistance(best);
  if (candidateDistance !== bestDistance) return candidateDistance < bestDistance;
  if (candidate.row !== best.row) return candidate.row < best.row;
  return candidate.col < best.col;
}

interface Candidate {
  move: Coordinate;
  attack: number;
  defense: number;
}

function collectCandidates(board: BoardState): Candidate[] {
  const candidates: Candidate[] = [];
  for (let row = 0; row < BOARD_SIZE; row += 1) {
    for (let col = 0; col < BOARD_SIZE; col += 1) {
      if (board[row]?.[col] !== 0) continue;
      candidates.push({
        move: { row, col },
        attack: evaluatePoint(board, row, col, AI),
        defense: evaluatePoint(board, row, col, PLAYER),
      });
    }
  }
  return candidates;
}

function pickImmediateWin(board: BoardState, candidates: Candidate[], player: CellValue): Coordinate | null {
  let best: Coordinate | null = null;
  for (const candidate of candidates) {
    const { row, col } = candidate.move;
    if (!isWinningMove(board, row, col, player)) continue;
    if (best === null || isBetter(candidate.move, 0, best, 0)) best = candidate.move;
  }
  return best;
}

/** Best follow-up for the player after the AI's hinted move. */
function computeHint(boardAfterAi: BoardState): Coordinate | null {
  let best: Coordinate | null = null;
  let bestScore = -1;

  // A forced win always beats a heuristic suggestion.
  for (let row = 0; row < BOARD_SIZE; row += 1) {
    for (let col = 0; col < BOARD_SIZE; col += 1) {
      if (boardAfterAi[row]?.[col] !== 0) continue;
      if (!isWinningMove(boardAfterAi, row, col, PLAYER)) continue;
      const move = { row, col };
      if (isBetter(move, 0, best, 0)) {
        best = move;
        bestScore = 0;
      }
    }
  }
  if (best !== null) return best;

  for (let row = 0; row < BOARD_SIZE; row += 1) {
    for (let col = 0; col < BOARD_SIZE; col += 1) {
      if (boardAfterAi[row]?.[col] !== 0) continue;
      const attack = evaluatePoint(boardAfterAi, row, col, PLAYER);
      const defense = evaluatePoint(boardAfterAi, row, col, AI);
      const score = attack * 1.35 + defense * 0.65;
      const move = { row, col };
      if (isBetter(move, score, best, bestScore)) {
        best = move;
        bestScore = score;
      }
    }
  }
  return best;
}

/**
 * Selects the AI move and, in Victory Pass mode, the player's best reply.
 * Deterministic for a given board and mode.
 */
export function computeAiAndHint(
  board: BoardState,
  passActive: boolean,
): { aiMove: Coordinate | null; hintMove: Coordinate | null } {
  const candidates = collectCandidates(board);
  if (candidates.length === 0) return { aiMove: null, hintMove: null };

  // The AI always takes a win that is already available.
  const winningMove = pickImmediateWin(board, candidates, AI);
  if (winningMove !== null) {
    return { aiMove: winningMove, hintMove: null };
  }

  // In normal mode, block a player's immediate win. In pass mode this is
  // intentionally skipped (the paid handicap), except when nothing else exists.
  const playerWinningMoves = candidates.filter((candidate) => {
    const { row, col } = candidate.move;
    return isWinningMove(board, row, col, PLAYER);
  });

  let aiMove: Coordinate | null = null;

  if (!passActive && playerWinningMoves.length > 0) {
    let bestBlock: Coordinate | null = null;
    for (const candidate of playerWinningMoves) {
      if (isBetter(candidate.move, 0, bestBlock, 0)) bestBlock = candidate.move;
    }
    aiMove = bestBlock;
  } else {
    const attackWeight = passActive ? 0.7 : 1.0;
    const defenseWeight = passActive ? 0.15 : 1.15;

    let best: Coordinate | null = null;
    let bestScore = -1;

    for (const candidate of candidates) {
      const { move, attack, defense } = candidate;

      // In pass mode, avoid occupying a point where the player wins now,
      // unless there is no alternative.
      if (passActive && playerWinningMoves.some((m) => m.move.row === move.row && m.move.col === move.col)) {
        continue;
      }

      const score = attack * attackWeight + defense * defenseWeight;
      if (isBetter(move, score, best, bestScore)) {
        best = move;
        bestScore = score;
      }
    }

    if (best === null) {
      // Every alternative blocked a winning point; take the least bad one.
      for (const candidate of candidates) {
        const score = candidate.attack * attackWeight + candidate.defense * defenseWeight;
        if (isBetter(candidate.move, score, best, bestScore)) {
          best = candidate.move;
          bestScore = score;
        }
      }
    }
    aiMove = best;
  }

  if (aiMove === null) {
    aiMove = { row: CENTER, col: CENTER };
    if (board[CENTER]?.[CENTER] !== 0) {
      aiMove = candidates[0]?.move ?? null;
    }
  }

  let hintMove: Coordinate | null = null;
  if (passActive && aiMove !== null) {
    const simulated: BoardState = board.map((row) => row.slice());
    simulated[aiMove.row]![aiMove.col] = AI;
    hintMove = computeHint(simulated);
  }

  return { aiMove, hintMove };
}

/** Exposed for diagnostics/tests: number of black and white stones. */
export function stoneCounts(board: BoardState): { player: number; ai: number } {
  return { player: countStones(board, PLAYER), ai: countStones(board, AI) };
}
