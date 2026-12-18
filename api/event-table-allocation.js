/**
 * Selects the first deterministic candidate that is not either player's latest
 * actually-used table. An empty result means the caller must leave the match
 * unallocated; the rotation rule is never silently relaxed.
 */
export function chooseRotationSafeEventTable(candidates, lastUsedTableIds) {
  if (!Array.isArray(candidates) || !(lastUsedTableIds instanceof Set)) {
    throw new TypeError("Table candidates and last-used table identities are required.");
  }
  return candidates.find((candidate) => candidate && typeof candidate.id === "string"
    && !lastUsedTableIds.has(candidate.id)) ?? null;
}

/**
 * Evaluate a proposed shared table/player reservation against the complete set
 * supplied by the persistent scheduling layer. Intervals use [start,end), so
 * a match may begin exactly when another reservation ends.
 */
export function findSharedScheduleConflict(proposed, existingReservations) {
  if (!proposed || typeof proposed !== "object" || !Array.isArray(existingReservations)) {
    throw new TypeError("A proposed reservation and existing reservation list are required.");
  }
  const start = Date.parse(proposed.startsAt);
  const end = Date.parse(proposed.endsAt);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) {
    throw new TypeError("A reservation needs a valid positive time interval.");
  }
  if (typeof proposed.physicalTableId !== "string" || !proposed.physicalTableId.trim()) {
    throw new TypeError("A canonical physical table identity is required.");
  }
  if (!Array.isArray(proposed.playerIds)
      || proposed.playerIds.some((id) => typeof id !== "string" || !id.trim())
      || new Set(proposed.playerIds).size !== proposed.playerIds.length) {
    throw new TypeError("Unique registered player identities are required for schedule checks.");
  }

  for (const reservation of existingReservations) {
    if (!reservation || typeof reservation.id !== "string" || typeof reservation.physicalTableId !== "string"
        || !Array.isArray(reservation.playerIds)) {
      throw new TypeError("Existing reservations must have stable table, match and player identities.");
    }
    const otherStart = Date.parse(reservation.startsAt);
    const otherEnd = Date.parse(reservation.endsAt);
    if (!Number.isFinite(otherStart) || !Number.isFinite(otherEnd) || otherEnd <= otherStart) {
      throw new TypeError("Existing reservation intervals must be valid.");
    }
    if (reservation.active === false || start >= otherEnd || otherStart >= end) continue;
    if (reservation.physicalTableId === proposed.physicalTableId) {
      return { kind: "physical_table", reservationId: reservation.id };
    }
    const sharedPlayer = proposed.playerIds.find((id) => reservation.playerIds.includes(id));
    if (sharedPlayer) return { kind: "player", reservationId: reservation.id, playerId: sharedPlayer };
  }
  return null;
}
