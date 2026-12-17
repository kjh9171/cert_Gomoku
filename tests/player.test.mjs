import test from "node:test";
import assert from "node:assert/strict";

import {
  applyPlayerEvent,
  createPlayerState,
  publicProfile,
} from "../src/worker/playerRoom.ts";

test("legacy streak is imported and wins keep the best record", () => {
  let state = createPlayerState("a".repeat(32), 2, 5);
  state = applyPlayerEvent(state, { type: "win", dailyDate: "2026-12-17" }, 1000);
  assert.equal(state.streak, 3);
  assert.equal(state.bestStreak, 5);
  assert.equal(state.dailyDone, "2026-12-17");
});

test("a loss stores a restorable streak", () => {
  let state = createPlayerState("b".repeat(32), 4, 4);
  state = applyPlayerEvent(state, { type: "loss" }, 1000);
  assert.equal(state.streak, 0);
  assert.equal(publicProfile(state, 1000).pendingStreak, 4);
});

test("restore requires a pass and respects the 24h window", () => {
  let state = createPlayerState("c".repeat(32), 4, 4);
  state = applyPlayerEvent(state, { type: "loss" }, 1000);

  const withoutPass = applyPlayerEvent(state, { type: "restore", passActive: false }, 2000);
  assert.equal(withoutPass.streak, 0);

  const restored = applyPlayerEvent(state, { type: "restore", passActive: true }, 2000);
  assert.equal(restored.streak, 4);
  assert.equal(restored.pendingStreak, null);

  const expired = applyPlayerEvent(
    state,
    { type: "restore", passActive: true },
    1000 + 25 * 60 * 60 * 1000,
  );
  assert.equal(expired.streak, 0);
  assert.equal(expired.pendingStreak, null);
});

test("a win clears a pending streak", () => {
  let state = createPlayerState("d".repeat(32), 3, 3);
  state = applyPlayerEvent(state, { type: "loss" }, 1000);
  state = applyPlayerEvent(state, { type: "win" }, 2000);
  assert.equal(state.streak, 1);
  assert.equal(state.pendingStreak, null);
});
