const PLAYER_PRO_PRODUCT = "player_pro";
const VALID_SCOPES = new Set(["production", "test"]);
const VALID_SOURCES = new Set(["purchase", "complimentary", "promotion", "owner_grant", "test"]);
const VALID_MEMBERSHIP_STATES = new Set(["free", "player_pro"]);
const VALID_COMPETITIVE_GRANT_DURATIONS = new Set([3, 6, 12, 18]);
const VALID_PURCHASE_DURATIONS = new Set([1, 12]);

function toInstant(value, name) {
  const date = value instanceof Date ? new Date(value.getTime()) : new Date(value);
  if (!Number.isFinite(date.getTime())) throw new TypeError(`${name} must be a valid timestamp.`);
  return date;
}

function addUtcMonthsClamped(value, monthCount) {
  const source = toInstant(value, "grant starts_at");
  const result = new Date(source.getTime());
  const originalDay = source.getUTCDate();
  result.setUTCDate(1);
  result.setUTCMonth(result.getUTCMonth() + monthCount);
  const lastDay = new Date(Date.UTC(result.getUTCFullYear(), result.getUTCMonth() + 1, 0)).getUTCDate();
  result.setUTCDate(Math.min(originalDay, lastDay));
  return result;
}

function requireString(value, name) {
  if (typeof value !== "string" || value.trim() === "") throw new TypeError(`${name} is required.`);
  return value.trim();
}

/**
 * Resolve the player-facing status from immutable grant and revocation rows.
 * `scope` must come from trusted server configuration, and `userId` must come
 * from the authenticated server-side identity, never directly from the request.
 */
export function resolvePlayerProMembership({ grants, revocations, scope, userId, now = new Date() }) {
  if (!Array.isArray(grants) || !Array.isArray(revocations)) {
    throw new TypeError("Membership grants and revocations must be arrays.");
  }
  if (!VALID_SCOPES.has(scope)) throw new TypeError("A trusted membership environment scope is required.");
  const authenticatedUserId = requireString(userId, "authenticated player id");
  const at = toInstant(now, "now");
  const grantsById = new Map();
  const history = [];
  for (const grant of grants) {
    if (!VALID_SCOPES.has(grant?.environment_scope)) throw new TypeError("Unsupported entitlement environment scope.");
    if (grant?.environment_scope !== scope) continue;
    const id = requireString(grant.id, "grant id");
    if (grantsById.has(id)) throw new TypeError("Duplicate entitlement grant.");
    const ownerId = requireString(grant.user_id, "grant user_id");
    if (ownerId !== authenticatedUserId) throw new TypeError("Entitlement grant is outside the authenticated player scope.");
    if (grant.product_key !== PLAYER_PRO_PRODUCT) throw new TypeError("Unsupported entitlement product.");
    if (!VALID_SOURCES.has(grant.source)) throw new TypeError("Unsupported entitlement source.");
    if ((grant.source === "test") !== (scope === "test")) {
      throw new TypeError("Test entitlements cannot cross environment boundaries.");
    }
    const startsAt = toInstant(grant.starts_at, "grant starts_at");
    const expiresAt = toInstant(grant.expires_at, "grant expires_at");
    if (expiresAt <= startsAt) throw new TypeError("Grant expiry must be after its start.");
    const durationMonths = Number(grant.duration_months);
    const durationAllowed = grant.source === "purchase"
      ? VALID_PURCHASE_DURATIONS.has(durationMonths)
      : VALID_COMPETITIVE_GRANT_DURATIONS.has(durationMonths);
    if (!Number.isInteger(durationMonths) || !durationAllowed) {
      throw new TypeError("Grant duration is not valid for its Player Pro entitlement source.");
    }
    if (expiresAt.getTime() !== addUtcMonthsClamped(startsAt, durationMonths).getTime()) {
      throw new TypeError("Grant expiry does not match its UTC calendar-month duration.");
    }
    const record = {
      id,
      product: PLAYER_PRO_PRODUCT,
      source: grant.source,
      durationMonths,
      startsAt: startsAt.toISOString(),
      expiresAt: expiresAt.toISOString()
    };
    grantsById.set(id, record);
  }

  const scopedRevocations = new Set();
  for (const event of revocations) {
    if (!VALID_SCOPES.has(event?.environment_scope)) throw new TypeError("Unsupported revocation environment scope.");
    if (event.environment_scope !== scope) continue;
    const id = requireString(event.entitlement_id, "revocation entitlement_id");
    if (scopedRevocations.has(id)) throw new TypeError("Duplicate revocation record.");
    if (!grantsById.has(id)) throw new TypeError("Revocation does not match a grant for the authenticated player and environment.");
    scopedRevocations.add(id);
  }

  for (const [id, record] of grantsById) {
    const startsAt = Date.parse(record.startsAt);
    const expiresAt = Date.parse(record.expiresAt);
    const state = scopedRevocations.has(id) ? "revoked" : at < startsAt ? "scheduled" : at >= expiresAt ? "expired" : "active";
    history.push({ ...record, state });
  }

  history.sort((a, b) => Date.parse(b.startsAt) - Date.parse(a.startsAt) || a.id.localeCompare(b.id));
  const active = history.filter((item) => item.state === "active");
  const sources = [...new Set(active.map((item) => item.source))].sort();
  const activeFrom = active.length
    ? new Date(Math.min(...active.map((item) => Date.parse(item.startsAt)))).toISOString()
    : null;
  let continuousExpiry = active.length
    ? Math.max(...active.map((item) => Date.parse(item.expiresAt)))
    : null;
  if (continuousExpiry !== null) {
    const scheduled = history
      .filter((item) => item.state === "scheduled")
      .sort((a, b) => Date.parse(a.startsAt) - Date.parse(b.startsAt));
    let extended = true;
    while (extended) {
      extended = false;
      for (const item of scheduled) {
        const start = Date.parse(item.startsAt);
        const end = Date.parse(item.expiresAt);
        if (start <= continuousExpiry && end > continuousExpiry) {
          continuousExpiry = end;
          extended = true;
        }
      }
    }
  }
  const expiresAt = continuousExpiry === null ? null : new Date(continuousExpiry).toISOString();

  return Object.freeze({
    status: active.length ? "player_pro" : "free",
    isPlayerPro: active.length > 0,
    membershipType: active.length ? PLAYER_PRO_PRODUCT : "free",
    membershipSources: Object.freeze(sources),
    activationDate: activeFrom,
    expiryDate: expiresAt,
    history: Object.freeze(history.map((item) => Object.freeze(item)))
  });
}

/** Unknown or unreviewed features fail closed; this module does not invent a Pro catalogue. */
export function canUseMembershipFeature({ membershipStatus, featureKey, featureTiers }) {
  if (!VALID_MEMBERSHIP_STATES.has(membershipStatus) || typeof featureKey !== "string" || !featureKey.trim()) return false;
  if (!featureTiers || typeof featureTiers !== "object" || Array.isArray(featureTiers)) return false;
  const requiredTier = featureTiers[featureKey];
  if (!VALID_MEMBERSHIP_STATES.has(requiredTier)) return false;
  return requiredTier === "free" || membershipStatus === "player_pro";
}
