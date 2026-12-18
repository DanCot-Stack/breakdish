const PERSISTED_FRAME_STATUSES = new Set(["scheduled", "in_progress", "completed"]);

/**
 * Projects a Race-to winner after changing one saved frame result.
 * Return null for incomplete or inconsistent evidence so callers can fail closed.
 */
export function projectedFrameScoreWinner({
  homeScore,
  awayScore,
  previousStatus,
  previousWinnerSide,
  previousMatchWinnerSide,
  nextWinnerSide,
  raceTo = null
}) {
  if (!PERSISTED_FRAME_STATUSES.has(previousStatus)) return null;
  const home = Number(homeScore);
  const away = Number(awayScore);
  const target = Number(raceTo);
  const savedMatchWinner = Number(previousMatchWinnerSide);
  const next = Number(nextWinnerSide);
  if (!Number.isSafeInteger(home) || home < 0 || !Number.isSafeInteger(away) || away < 0
      || !Number.isSafeInteger(target) || target < 1 || target > 250
      || ![1, 2].includes(savedMatchWinner) || ![1, 2].includes(next)
      || home > target || away > target) return null;
  if ((savedMatchWinner === 1 && (home !== target || away >= target)) ||
      (savedMatchWinner === 2 && (away !== target || home >= target))) return null;
  let projectedHome = home;
  let projectedAway = away;
  if (previousStatus === "completed") {
    const previous = Number(previousWinnerSide);
    if (![1, 2].includes(previous)) return null;
    if (previous === 1) projectedHome--; else projectedAway--;
  } else if (previousWinnerSide !== null) {
    // Persisted unfinished frames have no winner. Do not project from
    // contradictory score/result evidence.
    return null;
  }
  if (projectedHome < 0 || projectedAway < 0) return null;
  if (next === 1) projectedHome++; else projectedAway++;
  if (projectedHome > target || projectedAway > target) return null;
  const homeReachedTarget = projectedHome === target;
  const awayReachedTarget = projectedAway === target;
  if (homeReachedTarget === awayReachedTarget) return null;
  return homeReachedTarget ? 1 : 2;
}

/** A linked fixture may keep its source only while the selected entrant is unchanged. */
export function preservesProgressionWinner(currentWinnerSide, projectedWinnerSide) {
  const current = Number(currentWinnerSide);
  const projected = Number(projectedWinnerSide);
  return [1, 2].includes(current) && projected === current;
}

const CORRECTION_MATCH_STATUSES = new Set([
  "scheduled", "in_progress", "awaiting_confirmation", "disputed", "completed", "cancelled"
]);

function correctionCount(value) {
  const count = Number(value);
  return Number.isSafeInteger(count) && count >= 0 ? count : null;
}

/**
 * Build a fail-closed plan for a winner-changing Flyer correction.
 *
 * Only an untouched scheduled descendant may be cancelled and rebuilt. A
 * completed or active descendant remains an immutable sporting result and
 * blocks the correction. Matches in other branches are carried forward so a
 * replacement draw can preserve their history and any live operation.
 * This function only plans; its caller must apply cancellation, draw versioning
 * and audit writes atomically in the same database transaction.
 */
export function planFlyerProgressionCorrection(matches) {
  if (!Array.isArray(matches)) return { status: "blocked", reason: "invalid_evidence" };

  const seen = new Set();
  const seenFixtures = new Set();
  const cancelMatchIds = [];
  const preserveMatchIds = [];
  const preserveCancelledMatchIds = [];

  for (const match of matches) {
    if (!match || typeof match !== "object" || typeof match.isDescendant !== "boolean") {
      return { status: "blocked", reason: "invalid_evidence" };
    }
    if (typeof match.fixtureId !== "string" || match.fixtureId.length < 1 || match.fixtureId.length > 128 ||
        /[\u0000-\u001f\u007f]/u.test(match.fixtureId)) {
      return { status: "blocked", reason: "invalid_evidence" };
    }
    if (seenFixtures.has(match.fixtureId)) return { status: "blocked", reason: "duplicate_fixture_reference" };
    seenFixtures.add(match.fixtureId);
    if (match.matchId == null) {
      if (match.status != null) return { status: "blocked", reason: "invalid_evidence" };
      continue;
    }
    if (typeof match.matchId !== "string" || match.matchId.length < 1 || match.matchId.length > 128 ||
        /[\u0000-\u001f\u007f]/u.test(match.matchId)) {
      return { status: "blocked", reason: "invalid_evidence" };
    }
    if (seen.has(match.matchId)) return { status: "blocked", reason: "duplicate_match_reference" };
    seen.add(match.matchId);
    if (!CORRECTION_MATCH_STATUSES.has(match.status)) {
      return { status: "blocked", reason: "unknown_match_state" };
    }

    if (match.status === "cancelled") {
      preserveCancelledMatchIds.push(match.matchId);
      continue;
    }
    if (match.status === "completed") {
      if (match.isDescendant) return { status: "blocked", reason: "descendant_result_is_final" };
      preserveMatchIds.push(match.matchId);
      continue;
    }
    if (match.status !== "scheduled") {
      if (match.isDescendant) return { status: "blocked", reason: "descendant_match_has_started" };
      preserveMatchIds.push(match.matchId);
      continue;
    }

    const scoreHome = correctionCount(match.homeScore);
    const scoreAway = correctionCount(match.awayScore);
    const framesCompleted = correctionCount(match.framesCompleted);
    const completedFrameCount = correctionCount(match.completedFrameCount);
    const frameEventCount = correctionCount(match.frameEventCount);
    const confirmationCount = correctionCount(match.confirmationCount);
    const disputeCount = correctionCount(match.disputeCount);
    const disputeResolutionCount = correctionCount(match.disputeResolutionCount);
    const started = match.startedAt == null ? false :
      (typeof match.startedAt === "string" || match.startedAt instanceof Date) &&
      Number.isFinite(new Date(match.startedAt).getTime());
    const counts = [scoreHome, scoreAway, framesCompleted, completedFrameCount, frameEventCount,
      confirmationCount, disputeCount, disputeResolutionCount];
    if (counts.some((count) => count === null) || (match.startedAt != null && !started)) {
      return { status: "blocked", reason: "invalid_evidence" };
    }
    const untouched = !started && scoreHome === 0 && scoreAway === 0 && framesCompleted === 0 &&
      completedFrameCount === 0 && frameEventCount === 0 && confirmationCount === 0 &&
      disputeCount === 0 && disputeResolutionCount === 0;
    if (match.isDescendant) {
      if (!untouched) return { status: "blocked", reason: "scheduled_descendant_has_activity" };
      cancelMatchIds.push(match.matchId);
    } else {
      preserveMatchIds.push(match.matchId);
    }
  }

  return {
    status: "ready_for_atomic_draw_reconciliation",
    cancelMatchIds: cancelMatchIds.sort(),
    preserveMatchIds: preserveMatchIds.sort(),
    preserveCancelledMatchIds: preserveCancelledMatchIds.sort()
  };
}
