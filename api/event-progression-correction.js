/**
 * Projects a Race-to-Frames winner after changing one saved frame result.
 * Return null for incomplete or inconsistent evidence so callers can fail closed.
 */
export function projectedFrameScoreWinner({
  homeScore,
  awayScore,
  previousStatus,
  previousWinnerSide,
  nextWinnerSide
}) {
  let home = Number(homeScore);
  let away = Number(awayScore);
  const next = Number(nextWinnerSide);
  if (!Number.isSafeInteger(home) || home < 0 || !Number.isSafeInteger(away) || away < 0
      || ![1, 2].includes(next)) return null;
  if (previousStatus === "completed") {
    const previous = Number(previousWinnerSide);
    if (![1, 2].includes(previous)) return null;
    if (previous === 1) home--; else away--;
  }
  if (home < 0 || away < 0) return null;
  if (next === 1) home++; else away++;
  return home === away ? null : home > away ? 1 : 2;
}

/** A linked fixture may keep its source only while the selected entrant is unchanged. */
export function preservesProgressionWinner(currentWinnerSide, projectedWinnerSide) {
  const current = Number(currentWinnerSide);
  const projected = Number(projectedWinnerSide);
  return [1, 2].includes(current) && projected === current;
}
