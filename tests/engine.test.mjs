import test from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";

import {
  BOARD_SIZE,
  checkWin,
  computeAiAndHint,
  isBoardFull,
  validateMovePayload,
} from "../src/worker/gomokuEngine.ts";
import { signPassToken, verifyPassToken } from "../src/worker/jwt.ts";
import { verifyStripeWebhookSignature } from "../src/worker/stripe.ts";

function emptyBoard() {
  return Array.from({ length: BOARD_SIZE }, () => Array(BOARD_SIZE).fill(0));
}

function put(board, row, col, value) {
  board[row][col] = value;
  return board;
}

/** Player has an open four on row 7 (cols 4-7); AI has three scattered stones. */
function openFourBoard() {
  const board = emptyBoard();
  for (const col of [4, 5, 6, 7]) put(board, 7, col, 1);
  put(board, 0, 0, 2);
  put(board, 0, 2, 2);
  put(board, 0, 4, 2);
  return board;
}

test("checkWin detects five, overline and white wins", () => {
  const five = emptyBoard();
  for (let col = 3; col < 8; col += 1) put(five, 5, col, 1);
  assert.equal(checkWin(five, 5, 5, 1)?.length, 5);

  const overline = emptyBoard();
  for (let col = 3; col < 9; col += 1) put(overline, 5, col, 1);
  assert.equal(checkWin(overline, 5, 6, 1)?.length, 6);

  const white = emptyBoard();
  for (let row = 4; row < 9; row += 1) put(white, row, 9, 2);
  assert.equal(checkWin(white, 6, 9, 2)?.length, 5);
  assert.equal(checkWin(white, 6, 9, 1), null);
});

test("validateMovePayload accepts a legal player move", () => {
  const board = put(emptyBoard(), 7, 7, 1);
  put(board, 7, 8, 2);
  put(board, 7, 9, 1);
  const result = validateMovePayload({ board, lastMove: { row: 7, col: 9 } });
  assert.equal(result.valid, true);
});

test("validateMovePayload rejects malformed and inconsistent boards", () => {
  const legal = put(emptyBoard(), 7, 7, 1);
  put(legal, 7, 8, 2);

  assert.equal(validateMovePayload(null).valid, false);
  assert.equal(validateMovePayload({ board: legal }).valid, false);
  assert.equal(
    validateMovePayload({ board: legal, lastMove: { row: 7, col: 8 } }).valid,
    false,
  );
  assert.equal(
    validateMovePayload({ board: legal, lastMove: { row: -1, col: 0 } }).valid,
    false,
  );

  const equalCounts = put(emptyBoard(), 7, 7, 1);
  put(equalCounts, 7, 8, 2);
  assert.equal(
    validateMovePayload({ board: equalCounts, lastMove: { row: 7, col: 7 } }).valid,
    false,
  );

  const badCell = put(emptyBoard(), 7, 7, 1);
  badCell[0][0] = 9;
  assert.equal(
    validateMovePayload({ board: badCell, lastMove: { row: 7, col: 7 } }).valid,
    false,
  );
});

test("normal AI blocks the player's open four", () => {
  const board = openFourBoard();
  const { aiMove, hintMove } = computeAiAndHint(board, false);
  assert.ok(aiMove);
  assert.equal(aiMove.row, 7);
  assert.ok(aiMove.col === 3 || aiMove.col === 8);
  assert.equal(hintMove, null);
});

test("pass AI avoids the block and returns a winning golden hint", () => {
  const board = openFourBoard();
  const { aiMove, hintMove } = computeAiAndHint(board, true);
  assert.ok(aiMove);
  assert.ok(!(aiMove.row === 7 && (aiMove.col === 3 || aiMove.col === 8)));
  assert.ok(hintMove);
  assert.equal(hintMove.row, 7);
  assert.ok(hintMove.col === 3 || hintMove.col === 8);

  const after = board.map((row) => [...row]);
  after[aiMove.row][aiMove.col] = 2;
  after[hintMove.row][hintMove.col] = 1;
  assert.ok(checkWin(after, hintMove.row, hintMove.col, 1));
});

test("AI takes an immediate win", () => {
  const board = emptyBoard();
  for (const col of [4, 5, 6, 7]) put(board, 7, col, 2);
  for (const col of [4, 5, 6]) put(board, 8, col, 1);
  put(board, 8, 7, 1);
  // Last move was the player's, counts: 4 black, 4 white -> invalid as an API
  // payload, but the engine itself must still see the AI win.
  const { aiMove } = computeAiAndHint(board, false);
  assert.ok(aiMove);
  assert.equal(aiMove.row, 7);
  assert.ok(aiMove.col === 3 || aiMove.col === 8);
});

test("isBoardFull", () => {
  const full = Array.from({ length: BOARD_SIZE }, () => Array(BOARD_SIZE).fill(2));
  assert.equal(isBoardFull(full), true);
  assert.equal(isBoardFull(emptyBoard()), false);
});

test("JWT roundtrip and tamper rejection", async () => {
  const secret = "test-secret-that-is-long-enough";
  const token = await signPassToken("pass_cs_test_123", secret, 120);
  const payload = await verifyPassToken(token, secret);
  assert.ok(payload);
  assert.equal(payload.passId, "pass_cs_test_123");

  assert.equal(await verifyPassToken(token, "another-secret"), null);
  const parts = token.split(".");
  const tampered = `${parts[0]}.${parts[1]}.${"A".repeat(parts[2].length)}`;
  assert.equal(await verifyPassToken(tampered, secret), null);
  assert.equal(await verifyPassToken("not-a-jwt", secret), null);
});

test("Stripe webhook signature verification", async () => {
  const secret = "whsec_test_secret";
  const rawBody = new TextEncoder().encode('{"id":"evt_1","type":"checkout.session.completed"}');
  const now = Math.floor(Date.now() / 1000);
  const hmac = createHmac("sha256", secret);
  hmac.update(`${now}.`);
  hmac.update(rawBody);
  const signature = hmac.digest("hex");
  const header = `t=${now},v1=${signature}`;

  assert.equal(await verifyStripeWebhookSignature(rawBody, header, secret), true);
  assert.equal(await verifyStripeWebhookSignature(rawBody, header, "wrong"), false);
  assert.equal(
    await verifyStripeWebhookSignature(rawBody, `t=${now + 400},v1=${signature}`, secret, 300),
    false,
  );

  const tamperedBody = new TextEncoder().encode('{"id":"evt_2","type":"checkout.session.completed"}');
  assert.equal(await verifyStripeWebhookSignature(tamperedBody, header, secret), false);
  assert.equal(await verifyStripeWebhookSignature(rawBody, null, secret), false);
  assert.equal(await verifyStripeWebhookSignature(rawBody, "t=abc,v1=zz", secret), false);
});
