export const GUEST_DISPLAY_NAME_MAX_CODE_POINTS = 80;

/**
 * Normalise the only identity data collected for a guest opponent.
 * Guest names are display snapshots, never account identifiers.
 */
export function validateGuestDisplayName(value) {
  if (typeof value !== "string") {
    throw new TypeError("Enter a guest display name.");
  }
  if (/\p{Cc}/u.test(value)) {
    throw new TypeError("Guest names must be 1 to 80 visible characters and cannot contain control characters.");
  }
  const displayName = value.trim();
  const length = Array.from(displayName).length;
  if (length < 1 || length > GUEST_DISPLAY_NAME_MAX_CODE_POINTS) {
    throw new TypeError("Guest names must be 1 to 80 visible characters and cannot contain control characters.");
  }
  return displayName;
}

export function isGuestMatchCategory(type) {
  return type === "casual_singles" || type === "practice";
}

export function isOwnerAttestationMode(mode) {
  return mode === "owner_attestation";
}
