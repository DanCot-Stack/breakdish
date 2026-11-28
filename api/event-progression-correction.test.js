import test from "node:test";
import assert from "node:assert/strict";
import { preservesProgressionWinner, projectedFrameScoreWinner } from "./event-progression-correction.js";

test("a correction may change frame details while preserving the linked fixture winner", () => {
  assert.equal(projectedFrameScoreWinner({
    homeScore: 2, awayScore: 1, previousStatus: "completed", previousWinnerSide: 1, nextWinnerSide: 1
  }), 1);
  assert.equal(preservesProgressionWinner(1, 1), true);
});

test("a correction that changes the winner selected by a saved later fixture is rejected", () => {
  const projected = projectedFrameScoreWinner({
    homeScore: 2, awayScore: 1, previousStatus: "completed", previousWinnerSide: 1, nextWinnerSide: 2
  });
  assert.equal(projected, 2);
  assert.equal(preservesProgressionWinner(1, projected), false);
});

test("incomplete or inconsistent score evidence fails closed", () => {
  assert.equal(projectedFrameScoreWinner({
    homeScore: 0, awayScore: 1, previousStatus: "completed", previousWinnerSide: 1, nextWinnerSide: 2
  }), null);
  assert.equal(projectedFrameScoreWinner({
    homeScore: "unknown", awayScore: 0, previousStatus: "scheduled", previousWinnerSide: null, nextWinnerSide: 1
  }), null);
  assert.equal(preservesProgressionWinner(null, 1), false);
  assert.equal(preservesProgressionWinner(1, null), false);
});
