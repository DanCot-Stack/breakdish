const CONTROL_CHARACTERS = /[\p{Cc}\p{Cf}]/u;

/** Guest identities are event-scoped names only; callers must not turn them into accounts. */
export function normalizeFlyerGuestName(value) {
  if (typeof value !== "string") throw new TypeError("Enter a guest display name.");
  const name = value.normalize("NFC").trim();
  const visibleLength = Array.from(name).length;
  if (!visibleLength || visibleLength > 80 || CONTROL_CHARACTERS.test(name)) {
    throw new TypeError("Guest names must be 1 to 80 visible characters and contain no control characters.");
  }
  return name;
}

/** Keep the original label for display and return a stable comparison key for uniqueness checks. */
export function normalizePhysicalTableLabel(value) {
  if (typeof value !== "string") throw new TypeError("Enter a physical table label.");
  if (CONTROL_CHARACTERS.test(value)) throw new TypeError("Table labels must not contain control characters.");
  const label = value.normalize("NFKC").trim().replace(/\s+/gu, " ");
  if (!label || Array.from(label).length > 80) {
    throw new TypeError("Table labels must be 1 to 80 visible characters and contain no control characters.");
  }
  return { label, comparisonKey: label.toLocaleLowerCase("en-GB") };
}

export function normalizeVenueTableMode(value) {
  if (value !== "single_table" && value !== "multi_table") {
    throw new TypeError("Choose a single-table or multi-table venue.");
  }
  return value;
}

/** Prevent name edits or withdrawals once a draw has captured the entrant identity. */
export function assertGuestEntrantEditable({ eventStatus, entryStatus, hasDraw, hasLinkedMatch }) {
  if (!["draft", "registration_open"].includes(eventStatus) || hasDraw || hasLinkedMatch
      || ["rejected", "withdrawn"].includes(entryStatus)) {
    throw new TypeError("This entrant can no longer be changed before an audited event correction.");
  }
}
