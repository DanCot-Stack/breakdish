import { resolvePlayerProMembership } from "./player-pro-entitlement-policy.mjs";

const MEMBERSHIP_SELECT = `
  SELECT * FROM public.breakdish_player_pro_membership($1, $2)`;
const ADMIN_MEMBERSHIP_SELECT = `
  SELECT * FROM public.breakdish_player_pro_membership_admin($1, $2, $3)`;
const FLYER_ALLOWANCE_SELECT = `
  SELECT * FROM public.breakdish_player_flyer_allowance($1, $2)`;
const GRANT_COMPLIMENTARY_MONTHS = `
  SELECT * FROM public.breakdish_player_pro_grant_months($1, $2, $3, $4, $5, $6, $7)`;
const REVOKE_MEMBERSHIP = `
  SELECT * FROM public.breakdish_player_pro_revoke($1, $2::uuid, $3, $4, $5, $6)`;

function validUserId(value) {
  return typeof value === "string" && value.trim() !== "" && value.length <= 128 && !/[\u0000-\u001f\u007f]/u.test(value);
}

function requiredText(value, field, maxLength) {
  if (typeof value !== "string" || !value.trim() || value.trim().length > maxLength || /[\u0000-\u001f\u007f]/u.test(value)) {
    throw new PlayerProEntitlementInputError(`${field} is invalid.`);
  }
  return value.trim();
}

export class PlayerProEntitlementInputError extends Error {
  constructor(message) {
    super(message);
    this.name = "PlayerProEntitlementInputError";
    this.status = 400;
  }
}

export class PlayerProEntitlementConflictError extends Error {
  constructor(message = "This membership operation conflicts with an existing record.") {
    super(message);
    this.name = "PlayerProEntitlementConflictError";
    this.status = 409;
  }
}

export class PlayerProEntitlementPermissionError extends Error {
  constructor() {
    super("An authorised Super Admin is required for this membership action.");
    this.name = "PlayerProEntitlementPermissionError";
    this.status = 403;
  }
}

function assertUserId(value, field) {
  if (!validUserId(value)) throw new PlayerProEntitlementInputError(`${field} is invalid.`);
  return value.trim();
}

function checkedInstant(value, field) {
  const instant = value instanceof Date ? new Date(value.getTime()) : new Date(value);
  if (!Number.isFinite(instant.getTime())) throw new TypeError(`${field} returned an invalid timestamp.`);
  return instant;
}

function addUtcMonthsClamped(value, monthCount) {
  const source = checkedInstant(value, "Grant start");
  const targetMonth = source.getUTCMonth() + monthCount;
  const firstOfTarget = new Date(Date.UTC(source.getUTCFullYear(), targetMonth, 1));
  const lastDay = new Date(Date.UTC(firstOfTarget.getUTCFullYear(), firstOfTarget.getUTCMonth() + 1, 0)).getUTCDate();
  firstOfTarget.setUTCDate(Math.min(source.getUTCDate(), lastDay));
  firstOfTarget.setUTCHours(source.getUTCHours(), source.getUTCMinutes(), source.getUTCSeconds(), source.getUTCMilliseconds());
  return firstOfTarget;
}

function membershipLockKey(scope, userId) {
  return `breakdish:player-pro:${scope}:${userId}`;
}

function grantCommandResult(row, created) {
  const durationMonths = safeLedgerInteger(row.duration_months, "Grant duration");
  const startsAt = checkedInstant(row.starts_at, "Grant start");
  const expiresAt = checkedInstant(row.expires_at, "Grant expiry");
  if (expiresAt.getTime() !== addUtcMonthsClamped(startsAt, durationMonths).getTime()) {
    throw new Error("Membership grant function returned an expiry inconsistent with its duration.");
  }
  return Object.freeze({
    id: row.id,
    userId: row.user_id,
    product: row.product_key,
    source: row.source,
    environmentScope: row.environment_scope,
    durationMonths,
    sourceReference: row.source_reference ?? null,
    grantedBy: row.granted_by,
    reason: row.reason,
    startsAt: startsAt.toISOString(),
    expiresAt: expiresAt.toISOString(),
    created
  });
}

function revocationCommandResult(row, created) {
  return Object.freeze({
    id: row.id,
    entitlementId: row.entitlement_id,
    environmentScope: row.environment_scope,
    revokedBy: row.revoked_by,
    reason: row.reason,
    revokedAt: checkedInstant(row.revoked_at, "Revocation time").toISOString(),
    created
  });
}

async function withMembershipWrite(database, scope, userId, work, { transactionClient = null } = {}) {
  const ownsTransaction = transactionClient === null;
  const client = ownsTransaction ? await database.connect() : transactionClient;
  if (!client || typeof client.query !== "function") {
    if (ownsTransaction) client?.release?.();
    throw new TypeError("A membership write transaction client is required.");
  }
  let began = false;
  try {
    if (ownsTransaction) {
      await client.query("BEGIN");
      began = true;
    }
    await client.query("SET LOCAL statement_timeout = '3000ms'");
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [membershipLockKey(scope, userId)]);
    const result = await work(client);
    if (ownsTransaction) {
      await client.query("COMMIT");
      began = false;
    }
    return result;
  } catch (error) {
    if (ownsTransaction && began) {
      try { await client.query("ROLLBACK"); } catch { /* Preserve the original failure. */ }
    }
    if (error?.code === "23505") throw new PlayerProEntitlementConflictError();
    if (error?.code === "23503") throw new PlayerProEntitlementInputError("The selected account or membership record does not exist.");
    if (error?.code === "P0002") throw new PlayerProEntitlementInputError("The selected account or membership record does not exist.");
    if (error?.code === "42501") throw new PlayerProEntitlementPermissionError();
    throw error;
  } finally {
    if (ownsTransaction) client.release();
  }
}

function publicMembership(membership, { includeEntitlementReferences = false, includeAuditDetails = false } = {}) {
  return Object.freeze({
    status: membership.status,
    isPlayerPro: membership.isPlayerPro,
    membershipType: membership.membershipType,
    membershipSources: membership.membershipSources,
    activationDate: membership.activationDate,
    expiryDate: membership.expiryDate,
    history: Object.freeze(membership.history.map((item) => Object.freeze({
      product: item.product,
      source: item.source,
      durationMonths: item.durationMonths,
      startsAt: item.startsAt,
      expiresAt: item.expiresAt,
      state: item.state,
      ...(includeAuditDetails ? {
        grantedBy: item.grantedBy,
        grantReason: item.grantReason,
        sourceReference: item.sourceReference,
        revokedBy: item.revokedBy,
        revocationReason: item.revocationReason,
        revokedAt: item.revokedAt
      } : {}),
      ...(includeEntitlementReferences ? { reference: item.id } : {})
    })))
  });
}

async function readMembershipRows(database, userId, scope, { adminActorId = null } = {}) {
  const client = await database.connect();
  let began = false;
  try {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    began = true;
    await client.query("SET LOCAL statement_timeout = '3000ms'");
    const transactionMode = await client.query("SHOW transaction_read_only");
    if (transactionMode.rows?.[0]?.transaction_read_only !== "on") {
      throw new Error("Membership read transaction was not confirmed read-only.");
    }
    const query = adminActorId === null ? MEMBERSHIP_SELECT : ADMIN_MEMBERSHIP_SELECT;
    const values = adminActorId === null ? [userId, scope] : [userId, adminActorId, scope];
    const result = await client.query(query, values);
    if (!Array.isArray(result.rows)) throw new Error("Membership query returned no row collection.");
    await client.query("COMMIT");
    began = false;
    return result.rows;
  } catch (error) {
    if (began) {
      try { await client.query("ROLLBACK"); } catch { /* Preserve the original failure. */ }
    }
    if (adminActorId !== null && error?.code === "42501") throw new PlayerProEntitlementPermissionError();
    throw error;
  } finally {
    client.release();
  }
}

function safeLedgerInteger(value, field) {
  let parsed;
  if (typeof value === "number" && Number.isSafeInteger(value)) parsed = value;
  else if (typeof value === "string" && /^-?(?:0|[1-9]\d*)$/u.test(value)) {
    const big = BigInt(value);
    if (big < BigInt(Number.MIN_SAFE_INTEGER) || big > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new TypeError(`${field} is outside the supported integer range.`);
    }
    parsed = Number(big);
  } else throw new TypeError(`${field} returned an invalid integer.`);
  return parsed;
}

async function readFlyerAllowanceRow(database, userId, scope) {
  const client = await database.connect();
  let began = false;
  try {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    began = true;
    await client.query("SET LOCAL statement_timeout = '3000ms'");
    const transactionMode = await client.query("SHOW transaction_read_only");
    if (transactionMode.rows?.[0]?.transaction_read_only !== "on") {
      throw new Error("Flyer allowance read transaction was not confirmed read-only.");
    }
    const result = await client.query(FLYER_ALLOWANCE_SELECT, [userId, scope]);
    if (!Array.isArray(result.rows) || result.rows.length !== 1) {
      throw new Error("Flyer allowance function returned an invalid result.");
    }
    const row = result.rows[0];
    if (row.ledger_consistent !== true) {
      await client.query("COMMIT");
      began = false;
      return Object.freeze({ status: "unavailable", reason: "ledger_inconsistent" });
    }
    const allowance = Object.freeze({
      status: "available",
      granted: safeLedgerInteger(row.granted, "Flyer allowance grant total"),
      adjustments: safeLedgerInteger(row.adjustments, "Flyer allowance adjustment total"),
      consumed: safeLedgerInteger(row.consumed, "Flyer allowance consumption total"),
      reserved: safeLedgerInteger(row.reserved, "Flyer allowance reservation total"),
      available: safeLedgerInteger(row.available, "Flyer allowance available total")
    });
    if (Object.values(allowance).some((value) => typeof value === "number" && !Number.isSafeInteger(value)) ||
        allowance.granted < 0 || allowance.consumed < 0 || allowance.reserved < 0 || allowance.available < 0) {
      throw new TypeError("Flyer allowance function returned an invalid balance.");
    }
    const reconciledAvailable = allowance.granted + allowance.adjustments - allowance.consumed - allowance.reserved;
    if (!Number.isSafeInteger(reconciledAvailable) || reconciledAvailable < 0 || allowance.available !== reconciledAvailable) {
      throw new TypeError("Flyer allowance function returned an inconsistent balance.");
    }
    await client.query("COMMIT");
    began = false;
    return allowance;
  } catch (error) {
    if (began) {
      try { await client.query("ROLLBACK"); } catch { /* Preserve the original failure. */ }
    }
    throw error;
  } finally {
    client.release();
  }
}

async function projectMembership(database, scope, clock, userId, { adminActorId = null } = {}) {
  const rows = await readMembershipRows(database, userId, scope, { adminActorId });
  const grants = rows.map((row) => ({
    id: row.id,
    user_id: row.user_id,
    product_key: row.product_key,
    source: row.source,
    environment_scope: row.environment_scope,
    duration_months: row.duration_months,
    starts_at: row.starts_at,
    expires_at: row.expires_at
  }));
  const revocations = rows.filter((row) => row.revoked === true).map((row) => ({
    entitlement_id: row.id,
    environment_scope: row.environment_scope
  }));
  const resolved = resolvePlayerProMembership({
    grants,
    revocations,
    scope,
    userId,
    now: clock()
  });
  if (adminActorId === null) return publicMembership(resolved);
  const auditByGrant = new Map(rows.map((row) => [row.id, row]));
  const audited = {
    ...resolved,
    history: resolved.history.map((item) => {
      const row = auditByGrant.get(item.id);
      return {
        ...item,
        grantedBy: row?.granted_by ?? null,
        grantReason: row?.grant_reason ?? null,
        sourceReference: row?.source_reference ?? null,
        revokedBy: row?.revoked_by ?? null,
        revocationReason: row?.revocation_reason ?? null,
        revokedAt: row?.revoked_at ? checkedInstant(row.revoked_at, "Revocation time").toISOString() : null
      };
    })
  };
  return publicMembership(audited, { includeEntitlementReferences: true, includeAuditDetails: true });
}

/** Read-only membership projection. Scope must be selected by trusted server configuration. */
export function createPlayerProEntitlementStore(database, { scope, clock = () => new Date() } = {}) {
  if (!database || typeof database.connect !== "function") throw new TypeError("A PostgreSQL pool is required.");
  if (scope !== "test" && scope !== "production") throw new TypeError("A trusted membership scope is required.");
  if (typeof clock !== "function") throw new TypeError("A membership clock is required.");

  const appendComplimentaryMonths = async ({ userId: targetUserId, grantedBy: actorUserId, reason: rawReason,
    sourceReference: rawSourceReference = null, idempotencyKey: rawIdempotencyKey } = {}, rawDurationMonths,
  { transactionClient = null } = {}) => {
    const userId = assertUserId(targetUserId, "Player account");
    const grantedBy = assertUserId(actorUserId, "Granting administrator");
    const reason = requiredText(rawReason, "Reason", 500);
    const sourceReference = rawSourceReference === null ? null : requiredText(rawSourceReference, "Award reference", 160);
    const idempotencyKey = requiredText(rawIdempotencyKey, "Idempotency key", 160);
    if (!Number.isInteger(rawDurationMonths) || ![3, 6, 12, 18].includes(rawDurationMonths)) {
      throw new PlayerProEntitlementInputError("Membership duration must be 3, 6, 12 or 18 calendar months.");
    }
    return withMembershipWrite(database, scope, userId, async (client) => {
      const result = await client.query(GRANT_COMPLIMENTARY_MONTHS,
        [userId, rawDurationMonths, grantedBy, reason, sourceReference, idempotencyKey, scope]);
      if (!Array.isArray(result.rows) || result.rows.length !== 1) throw new Error("Membership grant function returned an invalid result.");
      const row = result.rows[0];
      const expectedSource = scope === "test" ? "test" : "complimentary";
      if (typeof row.id !== "string" || row.user_id !== userId || row.granted_by !== grantedBy ||
          row.reason !== reason || row.environment_scope !== scope || row.product_key !== "player_pro" ||
          row.source !== expectedSource || safeLedgerInteger(row.duration_months, "Grant duration") !== rawDurationMonths ||
          (row.source_reference ?? null) !== sourceReference ||
          typeof row.created !== "boolean") {
        throw new Error("Membership grant function returned an out-of-scope result.");
      }
      return grantCommandResult(row, row.created);
    }, { transactionClient });
  };

  return Object.freeze({
    async getMembership(authenticatedUserId) {
      if (!validUserId(authenticatedUserId)) throw new TypeError("A valid authenticated player account is required.");
      return projectMembership(database, scope, clock, authenticatedUserId);
    },

    /** Read only the authenticated player's bounded, reconciled Flyer allowance projection. */
    async getFlyerAllowance(authenticatedUserId) {
      if (!validUserId(authenticatedUserId)) throw new TypeError("A valid authenticated player account is required.");
      return readFlyerAllowanceRow(database, authenticatedUserId, scope);
    },

    /** Super Admin-only projection; the API must authenticate and authorize before calling. */
    async getMembershipForSuperAdmin(targetUserId, authenticatedSuperAdminId) {
      if (!validUserId(targetUserId)) throw new TypeError("A valid player account is required.");
      if (!validUserId(authenticatedSuperAdminId)) throw new TypeError("A valid authenticated Super Admin account is required.");
      return projectMembership(database, scope, clock, targetUserId, { adminActorId: authenticatedSuperAdminId });
    },

    /** Internal bounded primitive for approved complimentary 3/6/12/18-month entitlements. */
    async grantComplimentaryMonths(command = {}, options = {}) {
      const { durationMonths, ...grantCommand } = command;
      return appendComplimentaryMonths(grantCommand, durationMonths, options);
    },

    /** Existing Super Admin control remains fixed at twelve calendar months. */
    async grantComplimentaryTwelveMonths(command = {}, options = {}) {
      return appendComplimentaryMonths(command, 12, options);
    },

    /** Append an audited revocation. Existing history is never edited or deleted. */
    async revokeMembership({ userId: targetUserId, entitlementId: rawEntitlementId, revokedBy: actorUserId, reason: rawReason, idempotencyKey: rawIdempotencyKey } = {},
      { transactionClient = null } = {}) {
      const userId = assertUserId(targetUserId, "Player account");
      const entitlementId = requiredText(rawEntitlementId, "Membership reference", 128);
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(entitlementId)) {
        throw new PlayerProEntitlementInputError("The selected Player Pro membership reference is invalid.");
      }
      const revokedBy = assertUserId(actorUserId, "Revoking administrator");
      const reason = requiredText(rawReason, "Reason", 500);
      const idempotencyKey = requiredText(rawIdempotencyKey, "Idempotency key", 160);

      return withMembershipWrite(database, scope, userId, async (client) => {
        const result = await client.query(REVOKE_MEMBERSHIP, [userId, entitlementId, revokedBy, reason, idempotencyKey, scope]);
        if (!Array.isArray(result.rows) || result.rows.length !== 1) throw new Error("Membership revocation function returned an invalid result.");
        const row = result.rows[0];
        if (typeof row.id !== "string" || row.environment_scope !== scope || row.entitlement_id !== entitlementId ||
            row.revoked_by !== revokedBy || row.reason !== reason || typeof row.created !== "boolean") {
          throw new Error("Membership revocation function returned an out-of-scope result.");
        }
        return revocationCommandResult(row, row.created);
      }, { transactionClient });
    }
  });
}

export {
  GRANT_COMPLIMENTARY_MONTHS,
  ADMIN_MEMBERSHIP_SELECT,
  FLYER_ALLOWANCE_SELECT,
  MEMBERSHIP_SELECT,
  REVOKE_MEMBERSHIP,
  addUtcMonthsClamped
};
