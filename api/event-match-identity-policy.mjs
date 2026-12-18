/** Validate the immutable identity shape resolved from a confirmed event draw. */
export function normalizeEventMatchSides(sides) {
  if (!Array.isArray(sides) || sides.length !== 2) {
    throw new TypeError("An event Singles match needs exactly two resolved entrants.");
  }
  const normalized = sides.map((side, index) => {
    const sideNumber = Number(side?.side ?? index + 1);
    if (sideNumber !== index + 1) throw new TypeError("Event entrant sides must be ordered as side one and side two.");
    if (typeof side.entryId !== "string" || !side.entryId.trim()) throw new TypeError("Each event entrant needs a persisted entry identity.");
    if (side.identityKind === "guest") {
      if (side.userId != null || typeof side.displayName !== "string" || !side.displayName.trim()) {
        throw new TypeError("A guest event entry must remain unlinked to an account and have a display name.");
      }
      return { side: sideNumber, entryId: side.entryId, identityKind: "guest", displayName: side.displayName.trim() };
    }
    if (side.identityKind !== "registered" || typeof side.userId !== "string" || !side.userId.trim()) {
      throw new TypeError("A registered event entry must resolve to its registered account.");
    }
    return { side: sideNumber, entryId: side.entryId, identityKind: "registered", userId: side.userId.trim() };
  });
  if (normalized[0].entryId === normalized[1].entryId) throw new TypeError("An entrant cannot play against itself.");
  const registeredIds = normalized.filter((side) => side.identityKind === "registered").map((side) => side.userId);
  if (new Set(registeredIds).size !== registeredIds.length) throw new TypeError("A registered player cannot occupy both event match sides.");
  return normalized;
}

export function eventMatchConfirmationMode(sides) {
  const normalized = normalizeEventMatchSides(sides);
  return normalized.some((side) => side.identityKind === "guest")
    ? "event_organizer_attestation"
    : "both_sides";
}

/** Only registered entrants become account-linked Match Store participants. */
export function eventMatchParticipantRows(sides) {
  return normalizeEventMatchSides(sides)
    .filter((side) => side.identityKind === "registered")
    .map((side) => ({ userId: side.userId, side: side.side }));
}

export function eventMatchAttestationText(mode) {
  return mode === "event_organizer_attestation"
    ? "Attested by the authorized event organiser; guest entrants are not independently confirmed."
    : null;
}
