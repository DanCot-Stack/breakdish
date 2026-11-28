import { generateSingleElimination } from "../competition-engine.mjs";

/**
 * Build immutable Plate fixtures whose entrants are sourced from the losers
 * of actual fixtures in a persisted Main knockout round. No guest identities
 * or speculative player records are created.
 */
export function generatePersistedPlateFixtures(mainFixtures, qualifyingRound, idFactory) {
  if (!Array.isArray(mainFixtures)) throw new TypeError("Persisted Main fixtures are required for Plate qualification.");
  if (!Number.isInteger(qualifyingRound) || qualifyingRound < 1 || qualifyingRound > 3) {
    throw new TypeError("The Plate qualifying round must be from 1 to 3.");
  }
  if (typeof idFactory !== "function") throw new TypeError("A saved fixture identifier generator is required.");

  const qualifiers = mainFixtures.filter((fixture) => fixture.roundNumber === qualifyingRound
    && fixture.stage === "knockout"
    && hasEntrantSource(fixture, "sideOne") && hasEntrantSource(fixture, "sideTwo"));
  if (qualifiers.length < 2) {
    throw new TypeError("The selected Main round needs at least two actual matches to produce a playable Plate draw.");
  }
  const sourceByToken = new Map(qualifiers.map((fixture, index) => [`plate-source-${index + 1}`, fixture]));
  const bracket = generateSingleElimination(qualifiers.map((_fixture, index) => ({
    id: `plate-source-${index + 1}`, name: `Main round ${qualifyingRound} loser ${index + 1}`
  })));
  const engineFixtures = bracket.rounds.flatMap((round) => round.matches);
  const fixtureIdByEngineId = new Map(engineFixtures.map((fixture) => [fixture.id, idFactory()]));

  return bracket.rounds.flatMap((round) => round.matches.map((fixture, index) => {
    const sourceForSide = (entrantId, sourceMatchId) => {
      if (entrantId && sourceByToken.has(entrantId)) {
        return { fixtureId: sourceByToken.get(entrantId).id, outcome: "loser" };
      }
      if (!entrantId && sourceMatchId) {
        return { fixtureId: fixtureIdByEngineId.get(sourceMatchId), outcome: "winner" };
      }
      return null;
    };
    const sideOne = sourceForSide(fixture.sideOneId, fixture.sourceMatchIds?.[0]);
    const sideTwo = sourceForSide(fixture.sideTwoId, fixture.sourceMatchIds?.[1]);
    if (!sideOne && !sideTwo) throw new TypeError("A Plate fixture must preserve at least one saved progression source.");
    return {
      id: fixtureIdByEngineId.get(fixture.id), drawKind: "plate", stage: "knockout",
      roundNumber: round.roundNumber, fixtureNumber: index + 1,
      sideOneEntryId: null, sideTwoEntryId: null,
      sideOneSourceFixtureId: sideOne?.fixtureId ?? null,
      sideOneSourceOutcome: sideOne?.outcome ?? null,
      sideTwoSourceFixtureId: sideTwo?.fixtureId ?? null,
      sideTwoSourceOutcome: sideTwo?.outcome ?? null,
      scheduledAt: null
    };
  }));
}

function hasEntrantSource(fixture, side) {
  return Boolean(fixture[`${side}EntryId`] || fixture[`${side}SourceFixtureId`]);
}
