/**
 * Durable Object storing one anonymous player's retention profile.
 *
 * The player id is a random 128-bit value kept in the browser. It is not an
 * account: it carries only streak/tier/daily-puzzle state, never paid value.
 * Game results are recorded by GameRoom (the authoritative game), not by the
 * browser, so streaks cannot be inflated with a forged win response.
 */
const STATE_KEY = "player";
const PLAYER_ID_PATTERN = /^[a-f0-9]{32}$/;
const PENDING_STREAK_TTL_MS = 24 * 60 * 60 * 1000;
const PROFILE_IDLE_TTL_MS = 365 * 24 * 60 * 60 * 1000;

export interface PlayerProfile {
  playerId: string;
  streak: number;
  bestStreak: number;
  dailyDone: string | null;
  /** Lost streak that can be restored by buying a Victory Pass. */
  pendingStreak: number | null;
}

interface PendingStreak {
  streak: number;
  lostAt: number;
}

interface PlayerState {
  playerId: string;
  streak: number;
  bestStreak: number;
  dailyDone: string | null;
  pendingStreak: PendingStreak | null;
  updatedAt: number;
}

export type PlayerEvent =
  | { type: "win"; dailyDate?: string | null }
  | { type: "loss" }
  | { type: "draw" }
  | { type: "restore"; passActive: boolean };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

function sanitizeDate(value: unknown): string | null {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : null;
}

function clampLegacy(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.min(9999, Math.max(0, Math.floor(value)))
    : 0;
}

export function createPlayerState(
  playerId: string,
  legacyStreak = 0,
  legacyBest = 0,
): PlayerState {
  return {
    playerId,
    streak: legacyStreak,
    bestStreak: Math.max(legacyStreak, legacyBest),
    dailyDone: null,
    pendingStreak: null,
    updatedAt: nowSeconds(),
  };
}

export function applyPlayerEvent(
  state: PlayerState,
  event: PlayerEvent,
  now = Date.now(),
): PlayerState {
  const next: PlayerState = {
    ...state,
    pendingStreak: state.pendingStreak ? { ...state.pendingStreak } : null,
    updatedAt: Math.floor(now / 1000),
  };

  if (event.type === "win") {
    next.streak += 1;
    next.bestStreak = Math.max(next.bestStreak, next.streak);
    next.pendingStreak = null;
    const daily = sanitizeDate(event.dailyDate);
    if (daily) next.dailyDone = daily;
  } else if (event.type === "loss") {
    const lost = next.streak;
    next.streak = 0;
    if (lost >= 2) next.pendingStreak = { streak: lost, lostAt: now };
  } else if (event.type === "restore") {
    const pending = next.pendingStreak;
    if (event.passActive && pending && now - pending.lostAt <= PENDING_STREAK_TTL_MS) {
      next.streak = pending.streak;
      next.bestStreak = Math.max(next.bestStreak, next.streak);
      next.pendingStreak = null;
    }
  }

  if (next.pendingStreak && now - next.pendingStreak.lostAt > PENDING_STREAK_TTL_MS) {
    next.pendingStreak = null;
  }
  return next;
}

export function publicProfile(state: PlayerState, now = Date.now()): PlayerProfile {
  const pending =
    state.pendingStreak && now - state.pendingStreak.lostAt <= PENDING_STREAK_TTL_MS
      ? state.pendingStreak.streak
      : null;
  return {
    playerId: state.playerId,
    streak: state.streak,
    bestStreak: state.bestStreak,
    dailyDone: state.dailyDone,
    pendingStreak: pending,
  };
}

function parseEvent(value: unknown): PlayerEvent | null {
  if (!isRecord(value)) return null;
  if (value.type === "win") return { type: "win", dailyDate: sanitizeDate(value.dailyDate) };
  if (value.type === "loss") return { type: "loss" };
  if (value.type === "draw") return { type: "draw" };
  if (value.type === "restore") return { type: "restore", passActive: value.passActive === true };
  return null;
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
  });
}

async function readJson(request: Request): Promise<Record<string, unknown> | null> {
  try {
    const value = (await request.json()) as unknown;
    return isRecord(value) ? value : null;
  } catch {
    return null;
  }
}

export class PlayerRoom implements DurableObject {
  private readonly ctx: DurableObjectState;

  constructor(ctx: DurableObjectState) {
    this.ctx = ctx;
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    try {
      switch (url.pathname) {
        case "/init":
          return await this.handleInit(request);
        case "/state":
          return await this.handleState(request);
        case "/record":
          return await this.handleRecord(request);
        case "/restore":
          return await this.handleRestore(request);
        default:
          return json({ error: "Not found" }, 404);
      }
    } catch (error) {
      console.error("PlayerRoom request failed", error);
      return json({ error: "Internal error" }, 500);
    }
  }

  async alarm(): Promise<void> {
    await this.ctx.storage.deleteAll();
  }

  private async load(): Promise<PlayerState | null> {
    return (await this.ctx.storage.get<PlayerState>(STATE_KEY)) ?? null;
  }

  private async save(state: PlayerState): Promise<void> {
    await this.ctx.storage.put(STATE_KEY, state);
    await this.ctx.storage.setAlarm(Date.now() + PROFILE_IDLE_TTL_MS);
  }

  private async handleInit(request: Request): Promise<Response> {
    const body = await readJson(request);
    if (!body || typeof body.playerId !== "string" || !PLAYER_ID_PATTERN.test(body.playerId)) {
      return json({ error: "Invalid playerId" }, 400);
    }
    const playerId = body.playerId;

    return await this.ctx.blockConcurrencyWhile(async () => {
      let state = await this.load();
      if (!state) {
        state = createPlayerState(
          playerId,
          clampLegacy(body.legacyStreak),
          clampLegacy(body.legacyBest),
        );
        await this.save(state);
      }
      if (state.playerId !== playerId) return json({ error: "Player mismatch" }, 409);
      return json({ playerId, profile: publicProfile(state) });
    });
  }

  private async handleState(request: Request): Promise<Response> {
    const body = await readJson(request);
    if (!body || typeof body.playerId !== "string") {
      return json({ error: "Invalid playerId" }, 400);
    }
    return await this.ctx.blockConcurrencyWhile(async () => {
      const state = await this.load();
      if (!state || state.playerId !== body.playerId) {
        return json({ error: "Player not found" }, 404);
      }
      return json({ profile: publicProfile(state) });
    });
  }

  private async handleRecord(request: Request): Promise<Response> {
    const body = await readJson(request);
    if (!body || typeof body.playerId !== "string" || !PLAYER_ID_PATTERN.test(body.playerId)) {
      return json({ error: "Invalid playerId" }, 400);
    }
    const event = parseEvent(body.event);
    if (!event) return json({ error: "Invalid event" }, 400);
    const playerId = body.playerId;

    return await this.ctx.blockConcurrencyWhile(async () => {
      const state = (await this.load()) ?? createPlayerState(playerId);
      const next = applyPlayerEvent(state, event);
      await this.save(next);
      return json({ profile: publicProfile(next) });
    });
  }

  private async handleRestore(request: Request): Promise<Response> {
    const body = await readJson(request);
    if (!body || typeof body.playerId !== "string") {
      return json({ error: "Invalid playerId" }, 400);
    }
    if (body.passActive !== true) {
      return json({ error: "Active Victory Pass required" }, 403);
    }

    return await this.ctx.blockConcurrencyWhile(async () => {
      const state = await this.load();
      if (!state || state.playerId !== body.playerId) {
        return json({ error: "Player not found" }, 404);
      }
      const next = applyPlayerEvent(state, { type: "restore", passActive: true });
      await this.save(next);
      return json({ profile: publicProfile(next) });
    });
  }
}
