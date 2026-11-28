import assert from "node:assert/strict";
import test from "node:test";
import { generateSingleElimination } from "../competition-engine.mjs";
import { generatePersistedPlateFixtures } from "./event-plate-draw.js";

function mainFixtures(entrantCount) {
  const entrants = Array.from({ length: entrantCount }, (_, index) => ({ id: `entry-${index + 1}`, name: `Player ${index + 1}` }));
  const bracket = generateSingleElimination(entrants);
  const ids = new Map(bracket.rounds.flatMap((round) => round.matches).map((fixture) => [fixture.id, `main-${fixture.id}`]));
  return bracket.rounds.flatMap((round) => round.matches.map((fixture, index) => ({
    id: ids.get(fixture.id), roundNumber: round.roundNumber, fixtureNumber: index + 1, stage: "knockout",
    sideOneEntryId: fixture.sideOneId?.startsWith("entry-") ? fixture.sideOneId : null,
    sideTwoEntryId: fixture.sideTwoId?.startsWith("entry-") ? fixture.sideTwoId : null,
    sideOneSourceFixtureId: fixture.sideOneId?.startsWith("entry-") ? null : fixture.sourceMatchIds?.[0] ? ids.get(fixture.sourceMatchIds[0]) : null,
    sideTwoSourceFixtureId: fixture.sideTwoId?.startsWith("entry-") ? null : fixture.sourceMatchIds?.[1] ? ids.get(fixture.sourceMatchIds[1]) : null
  })));
}

test("Plate fixtures source first-round entrants only from two-sided Main matches and then Plate winners", () => {
  const fixtures = mainFixtures(8);
  const ids = Array.from({ length: 20 }, (_, index) => `plate-${index + 1}`);
  const plate = generatePersistedPlateFixtures(fixtures, 1, () => ids.shift());
  assert.equal(plate.length, 3);
  const qualifyingMain = fixtures.filter((row) => row.roundNumber === 1 && row.sideOneEntryId && row.sideTwoEntryId);
  assert.equal(qualifyingMain.length, 4);
  const opening = plate.filter((row) => row.roundNumber === 1);
  assert.equal(opening.length, 2);
  const loserSources = opening.flatMap((row) => [
    row.sideOneSourceFixtureId && row.sideOneSourceOutcome === "loser" ? row.sideOneSourceFixtureId : null,
    row.sideTwoSourceFixtureId && row.sideTwoSourceOutcome === "loser" ? row.sideTwoSourceFixtureId : null
  ]).filter(Boolean);
  assert.deepEqual(new Set(loserSources), new Set(qualifyingMain.map((row) => row.id)));
  const final = plate.find((row) => row.roundNumber === 2);
  assert.equal(final.sideOneSourceOutcome, "winner");
  assert.equal(final.sideTwoSourceOutcome, "winner");
  assert.ok(plate.every((row) => row.drawKind === "plate" && !row.sideOneEntryId && !row.sideTwoEntryId));
});

test("Plate brackets automatically represent a single qualifier bye as a source-fed advancement", () => {
  const plate = generatePersistedPlateFixtures(mainFixtures(7), 1, (() => { let id = 0; return () => `plate-${++id}`; })());
  assert.equal(plate.length, 3);
  const opening = plate.filter((fixture) => fixture.roundNumber === 1);
  assert.equal(opening.length, 2);
  assert.ok(opening.some((fixture) => Number(Boolean(fixture.sideOneSourceFixtureId))
    + Number(Boolean(fixture.sideTwoSourceFixtureId)) === 1), "One Plate side advances automatically from a bye.");
  assert.ok(plate.every((fixture) => [fixture.sideOneSourceOutcome, fixture.sideTwoSourceOutcome].filter(Boolean)
    .every((outcome) => ["loser", "winner"].includes(outcome))));
});

test("Plate preparation rejects invalid rounds, unsupported source rounds, and fewer than two actual matches", () => {
  const fixtures = mainFixtures(8);
  assert.throws(() => generatePersistedPlateFixtures(fixtures, 0, () => "unused"), /qualifying round/);
  assert.throws(() => generatePersistedPlateFixtures(fixtures, 4, () => "unused"), /qualifying round/);
  assert.throws(() => generatePersistedPlateFixtures(fixtures.filter((row) => row.roundNumber === 1).slice(0, 1), 1, () => "unused"), /at least two actual matches/);
});
