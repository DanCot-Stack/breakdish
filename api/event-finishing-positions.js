/** Derive tied elimination finishing ranges only from a complete saved knockout. */
export function deriveEventFinishingPositions({ competitionFormat, drawStatus, entrants, fixtures }) {
  if (competitionFormat !== "single_elimination" || drawStatus !== "confirmed"
      || !Array.isArray(entrants) || !Array.isArray(fixtures) || entrants.length < 2) return null;
  const mainEntries = entrants.filter((entry) => entry?.type === "main" && typeof entry.entryId === "string");
  if (mainEntries.length !== entrants.length || mainEntries.length < 2) return null;
  const entryIds = new Set(mainEntries.map((entry) => entry.entryId));
  if (entryIds.size !== mainEntries.length) return null;
  const mainFixtures = fixtures.filter((fixture) => fixture?.type === "main");
  if (!mainFixtures.length || mainFixtures.some((fixture) => fixture.matchId
      ? fixture.matchStatus !== "completed" || ![1, 2].includes(Number(fixture.result?.winnerSide))
        || !entryIds.has(fixture.sideOneEntryId) || !entryIds.has(fixture.sideTwoEntryId)
        || fixture.sideOneEntryId === fixture.sideTwoEntryId
      : Number(fixture.sideOneResolved) + Number(fixture.sideTwoResolved) !== 1)) return null;

  const expectedMatches = mainEntries.length - 1;
  const played = mainFixtures.filter((fixture) => fixture.matchId);
  if (played.length !== expectedMatches) return null;
  const losingFixtureByEntry = new Map();
  let championEntryId = null;
  const finalRound = Math.max(...mainFixtures.map((fixture) => Number(fixture.round)));
  for (const fixture of played) {
    const winnerId = Number(fixture.result.winnerSide) === 1 ? fixture.sideOneEntryId : fixture.sideTwoEntryId;
    const loserId = Number(fixture.result.winnerSide) === 1 ? fixture.sideTwoEntryId : fixture.sideOneEntryId;
    if (losingFixtureByEntry.has(loserId)) return null;
    losingFixtureByEntry.set(loserId, Number(fixture.round));
    if (Number(fixture.round) === finalRound) {
      if (championEntryId) return null;
      championEntryId = winnerId;
    }
  }
  if (!championEntryId || losingFixtureByEntry.has(championEntryId)
      || losingFixtureByEntry.size !== mainEntries.length - 1) return null;

  const labelById = new Map(mainEntries.map((entry) => [entry.entryId, entry.label]));
  const positions = [{ entryId: championEntryId, label: labelById.get(championEntryId), positionStart: 1, positionEnd: 1 }];
  let nextPosition = 2;
  const rounds = [...new Set(losingFixtureByEntry.values())].filter((round) => round < finalRound).sort((a, b) => b - a);
  const finalLoser = [...losingFixtureByEntry].find(([, round]) => round === finalRound)?.[0];
  if (!finalLoser) return null;
  positions.push({ entryId: finalLoser, label: labelById.get(finalLoser), positionStart: 2, positionEnd: 2 });
  nextPosition = 3;
  for (const round of rounds) {
    const eliminated = [...losingFixtureByEntry].filter(([, lostRound]) => lostRound === round).map(([id]) => id);
    if (!eliminated.length) continue;
    const positionEnd = nextPosition + eliminated.length - 1;
    for (const entryId of eliminated) {
      positions.push({ entryId, label: labelById.get(entryId), positionStart: nextPosition, positionEnd });
    }
    nextPosition = positionEnd + 1;
  }
  if (nextPosition !== mainEntries.length + 1) return null;
  return positions.sort((left, right) => left.positionStart - right.positionStart || left.entryId.localeCompare(right.entryId))
    // Keep the event-local participant key with the placement so downstream
    // audited rewards/results can resolve the entrant without matching names.
    // Callers must redact it from public/non-draw-manager projections.
    .map(({ entryId, label, positionStart, positionEnd }) => ({ entryId, label, positionStart, positionEnd }));
}
