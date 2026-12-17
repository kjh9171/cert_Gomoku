/**
 * Daily puzzle catalogue.
 *
 * Positions are balanced mid-game boards (black to move) that are rotated or
 * mirrored deterministically by date, so every day gets a different setup
 * without shipping hundreds of hand-written boards.
 *
 * The GameRoom Durable Object re-validates every seeded move (bounds,
 * alternation, duplicate cells, no existing five) before creating the game.
 */
import type { SessionMove } from "./types";

export interface DailyPuzzle {
  /** KST calendar date, e.g. 2026-12-17. */
  date: string;
  title: string;
  moves: SessionMove[];
}

interface Preset {
  title: string;
  moves: Array<[row: number, col: number, player: 1 | 2]>;
}

const CENTER = 7;

const PRESETS: Preset[] = [
  {
    title: "중앙 공방",
    moves: [
      [7, 7, 1],
      [6, 7, 2],
      [7, 8, 1],
      [8, 8, 2],
      [6, 8, 1],
      [8, 6, 2],
      [5, 9, 1],
      [7, 6, 2],
    ],
  },
  {
    title: "열린 삼의 기로",
    moves: [
      [7, 7, 1],
      [7, 6, 2],
      [7, 8, 1],
      [8, 7, 2],
      [8, 9, 1],
      [6, 9, 2],
      [6, 6, 1],
      [9, 8, 2],
    ],
  },
  {
    title: "대각선 압박",
    moves: [
      [7, 7, 1],
      [8, 7, 2],
      [6, 7, 1],
      [5, 7, 2],
      [5, 6, 1],
      [7, 8, 2],
      [8, 8, 1],
      [9, 9, 2],
    ],
  },
  {
    title: "양면 수비",
    moves: [
      [7, 7, 1],
      [6, 6, 2],
      [8, 6, 1],
      [8, 8, 2],
      [6, 8, 1],
      [9, 7, 2],
      [5, 7, 1],
      [9, 9, 2],
    ],
  },
  {
    title: "외곽 전환",
    moves: [
      [7, 7, 1],
      [7, 8, 2],
      [8, 7, 1],
      [8, 8, 2],
      [6, 6, 1],
      [9, 9, 2],
      [5, 5, 1],
      [10, 10, 2],
    ],
  },
];

/** YYYY-MM-DD in Korea Standard Time (UTC+9). */
export function kstDate(now = Date.now()): string {
  return new Date(now + 9 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

function transform(row: number, col: number, variant: number): [number, number] {
  const dr = row - CENTER;
  const dc = col - CENTER;
  switch (variant % 8) {
    case 1:
      return [CENTER + dc, CENTER - dr];
    case 2:
      return [CENTER - dr, CENTER - dc];
    case 3:
      return [CENTER - dc, CENTER + dr];
    case 4:
      return [CENTER + dr, CENTER - dc];
    case 5:
      return [CENTER - dr, CENTER + dc];
    case 6:
      return [CENTER + dc, CENTER + dr];
    case 7:
      return [CENTER - dc, CENTER - dr];
    default:
      return [CENTER + dr, CENTER + dc];
  }
}

export function getDailyPuzzle(now = Date.now()): DailyPuzzle {
  const date = kstDate(now);
  const day = Math.floor(Date.parse(`${date}T00:00:00Z`) / 86_400_000);
  const preset = PRESETS[day % PRESETS.length]!;
  const variant = Math.floor(day / PRESETS.length) % 8;

  const moves: SessionMove[] = preset.moves.map(([row, col, player]) => {
    const [nextRow, nextCol] = transform(row, col, variant);
    return { row: nextRow, col: nextCol, player };
  });

  return { date, title: preset.title, moves };
}
