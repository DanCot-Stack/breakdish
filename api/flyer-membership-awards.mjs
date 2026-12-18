const APPROVED_EIGHT_PLAYER_PLACES = Object.freeze([
  Object.freeze({ start: 1, end: 1, months: 18 }),
  Object.freeze({ start: 2, end: 2, months: 12 }),
  Object.freeze({ start: 3, end: 4, months: 6 }),
  Object.freeze({ start: 5, end: 8, months: 3 })
]);
const APPROVED_PROGRAMME_KEY = "december-2026-eight-player-test-flyer";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;

function unavailable(status, reasonCode) {
  return Object.freeze({ status, reasonCode, awards: Object.freeze([]), revocations: Object.freeze([]) });
}

function validId(value) {
  return typeof value === "string" && UUID.test(value);
}

function validAccountId(value) {
  return typeof value === "string" && value.trim() !== "" && value.length <= 128 &&
    !/[\u0000-\u001f\u007f]/u.test(value);
}

function parseAwardReference(value, eventId) {
  const legacyPrefix = `test-flyer-placement:v1:${eventId}:`;
  if (typeof value !== "string") return null;
  if (value.startsWith(legacyPrefix)) {
    const entryId = value.slice(legacyPrefix.length);
    return validId(entryId) ? { entryId, version: 1, revision: null } : null;
  }
  const currentPrefix = `test-flyer-placement:v2:${eventId}:`;
  if (!value.startsWith(currentPrefix)) return null;
  const match = value.slice(currentPrefix.length).match(/^([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}):r([1-9][0-9]*)$/iu);
  if (!match) return null;
  const revision = Number(match[2]);
  if (!Number.isSafeInteger(revision)) return null;
  return { entryId: match[1], version: 2, revision };
}

function freezeResult(status, awards, metadata = {}, revocations = []) {
  return Object.freeze({ ...metadata, status, reasonCode: null,
    awards: Object.freeze(awards.map((award) => Object.freeze(award))),
    revocations: Object.freeze(revocations.map((command) => Object.freeze(command))) });
}

function placeMonths(position) {
  return APPROVED_EIGHT_PLAYER_PLACES.find(({ start, end }) =>
    position.positionStart === start && position.positionEnd === end)?.months ?? null;
}

export class FlyerAwardApplicationError extends Error {
  constructor({ stage, completedEntryIds = [], failedEntryId = null } = {}) {
    super("The Flyer award operation did not complete. Review the saved membership history before retrying.");
    this.name = "FlyerAwardApplicationError";
    this.stage = stage;
    this.completedEntryIds = Object.freeze([...completedEntryIds]);
    this.failedEntryId = failedEntryId;
  }
}

/**
 * Apply a previously prepared, server-derived award plan through the audited
 * membership store. The caller must load the event/results/award history on
 * the server and authorize the current actor; this function never accepts a
 * client-supplied plan as evidence that an event is eligible. Each write is
 * idempotent. When supplied, transactionClient makes the complete correction
 * or award batch atomic in the event-result transaction. Without it, each
 * membership-store command retains its own transaction boundary.
 */
export async function applyEightPlayerTestFlyerAwardPlan({
  plan,
  actorUserId,
  membershipStore,
  authorizeSuperAdmin,
  transactionClient = null
} = {}) {
  if (!validAccountId(actorUserId)) throw new TypeError("An authenticated Super Admin account is required.");
  if (!membershipStore || typeof membershipStore.grantComplimentaryMonths !== "function") {
    throw new TypeError("The audited membership store is unavailable.");
  }
  if (transactionClient !== null && (!transactionClient || typeof transactionClient.query !== "function")) {
    throw new TypeError("The event-result transaction is unavailable.");
  }
  if (typeof authorizeSuperAdmin !== "function") throw new TypeError("Server-side Super Admin authorization is required.");
  try {
    if (await authorizeSuperAdmin(actorUserId) !== true) throw new Error("denied");
  } catch {
    throw new FlyerAwardApplicationError({ stage: "authorization" });
  }
  if (!plan || !["ready", "reconciliation_ready", "already_applied"].includes(plan.status) ||
      !Array.isArray(plan.awards) || !Array.isArray(plan.revocations ?? [])) {
    return Object.freeze({ status: "not_applied", reasonCode: "award_plan_is_not_ready", awardsCreated: 0, awardsAlreadyRecorded: 0 });
  }
  if (plan.status === "already_applied") {
    if (plan.awards.length !== 0 || (plan.revocations?.length ?? 0) !== 0) {
      throw new TypeError("An already-applied plan cannot contain membership commands.");
    }
    return Object.freeze({ status: "already_applied", awardsCreated: 0, awardsAlreadyRecorded: 8,
      revocationsCreated: 0, revocationsAlreadyRecorded: 0 });
  }
  if (!validId(plan.eventId) || !Number.isSafeInteger(plan.resultRevision) || plan.resultRevision < 1 ||
      plan.awards.length < 1 || plan.awards.length > 8 ||
      (plan.status === "reconciliation_ready" && (plan.revocations?.length ?? 0) < 1) ||
      (plan.status === "ready" && (plan.revocations?.length ?? 0) !== 0)) {
    throw new TypeError("The server-derived Flyer award plan is invalid.");
  }

  const entryIds = new Set();
  const userIds = new Set();
  const revocationIds = new Set();
  const revocationEntryIds = new Set();
  for (const command of plan.revocations ?? []) {
    const parsedReference = command ? parseAwardReference(command.sourceReference, plan.eventId) : null;
    if (!command || !validId(command.entryId) || !validId(command.entitlementId) ||
        !validAccountId(command.userId) || revocationIds.has(command.entitlementId) ||
        revocationEntryIds.has(command.entryId) || parsedReference?.entryId !== command.entryId ||
        (parsedReference.version === 2 && parsedReference.revision >= plan.resultRevision) ||
        command.idempotencyKey !== `test-flyer-award-revocation:v1:${plan.eventId}:${command.entryId}:r${plan.resultRevision}:g${command.entitlementId}` ||
        command.reason !== `Corrected confirmed Test Flyer result revision ${plan.resultRevision}`) {
      throw new TypeError("The server-derived Flyer award plan contains an invalid revocation command.");
    }
    revocationIds.add(command.entitlementId);
    revocationEntryIds.add(command.entryId);
  }
  for (const award of plan.awards) {
    if (!award || !validId(award.entryId) || !validAccountId(award.userId) || entryIds.has(award.entryId) ||
        userIds.has(award.userId) || ![3, 6, 12, 18].includes(award.durationMonths) ||
        award.sourceReference !== `test-flyer-placement:v2:${plan.eventId}:${award.entryId}:r${plan.resultRevision}` ||
        award.idempotencyKey !== `test-flyer-award:v2:${plan.eventId}:${award.entryId}:r${plan.resultRevision}` ||
        typeof award.reason !== "string" || award.reason.length < 1 || award.reason.length > 500 ||
        /[\u0000-\u001f\u007f]/u.test(award.reason)) {
      throw new TypeError("The server-derived Flyer award plan contains an invalid grant command.");
    }
    entryIds.add(award.entryId);
    userIds.add(award.userId);
  }

  const completedEntryIds = [];
  const completedForFailure = () => transactionClient ? [] : completedEntryIds;
  let awardsCreated = 0;
  let awardsAlreadyRecorded = 0;
  let revocationsCreated = 0;
  let revocationsAlreadyRecorded = 0;
  if ((plan.revocations?.length ?? 0) > 0 && typeof membershipStore.revokeMembership !== "function") {
    throw new TypeError("The audited membership revocation store is unavailable.");
  }
  // Revoke superseded grants before issuing replacements. Every write is
  // idempotent and sequential. With the shared transaction client, any failure
  // aborts the enclosing event-result operation and rolls back the whole batch.
  for (const command of plan.revocations ?? []) {
    let revocation;
    try {
      revocation = await membershipStore.revokeMembership({
        userId: command.userId,
        entitlementId: command.entitlementId,
        revokedBy: actorUserId,
        reason: command.reason,
        idempotencyKey: command.idempotencyKey
      }, transactionClient ? { transactionClient } : undefined);
    } catch {
      throw new FlyerAwardApplicationError({ stage: "revoke", completedEntryIds: completedForFailure(), failedEntryId: command.entryId });
    }
    if (!revocation || typeof revocation.created !== "boolean") {
      throw new FlyerAwardApplicationError({ stage: "revoke_response", completedEntryIds: completedForFailure(), failedEntryId: command.entryId });
    }
    if (revocation.created) revocationsCreated += 1;
    else revocationsAlreadyRecorded += 1;
    completedEntryIds.push(command.entryId);
  }
  for (const award of plan.awards) {
    let grant;
    try {
      grant = await membershipStore.grantComplimentaryMonths({
        userId: award.userId,
        grantedBy: actorUserId,
        durationMonths: award.durationMonths,
        reason: award.reason,
        sourceReference: award.sourceReference,
        idempotencyKey: award.idempotencyKey
      }, transactionClient ? { transactionClient } : undefined);
    } catch {
      throw new FlyerAwardApplicationError({ stage: "grant", completedEntryIds: completedForFailure(), failedEntryId: award.entryId });
    }
    if (!grant || typeof grant.created !== "boolean") {
      throw new FlyerAwardApplicationError({ stage: "grant_response", completedEntryIds: completedForFailure(), failedEntryId: award.entryId });
    }
    if (grant.created) awardsCreated += 1;
    else awardsAlreadyRecorded += 1;
    completedEntryIds.push(award.entryId);
  }
  const status = revocationsCreated || awardsCreated
    ? (revocationsCreated ? "reconciled" : "applied")
    : "already_applied";
  return Object.freeze({
    status,
    awardsCreated,
    awardsAlreadyRecorded,
    revocationsCreated,
    revocationsAlreadyRecorded
  });
}

/**
 * Prepare (but never issue) the approved eight-player Test Flyer Player Pro awards.
 * Call only with event, draw, confirmation and entitlement rows loaded by trusted
 * server-side stores. `programmeKey` must come from trusted server-side event
 * configuration; never accept it from a request body. The returned account identifiers are private commands and
 * must never be included in public event projections or sent to guest entrants.
 * This policy does not create accounts or access persistence. It prepares a
 * Super-Admin-only correction plan from authoritative result and grant history.
 */
export function planEightPlayerTestFlyerAwards({
  eventId,
  programmeKey,
  competitionType,
  competitionFormat,
  eventStatus,
  drawStatus,
  allResultsConfirmed,
  resultRevision,
  entrants,
  finishingPositions,
  existingAwards = []
} = {}) {
  if (!validId(eventId)) throw new TypeError("A canonical Flyer event id is required.");
  if (!Number.isSafeInteger(resultRevision) || resultRevision < 1) {
    throw new TypeError("A positive saved result revision is required.");
  }
  if (!Array.isArray(entrants) || !Array.isArray(finishingPositions) || !Array.isArray(existingAwards)) {
    throw new TypeError("Saved entrants, finishing positions and award history are required.");
  }
  if (eventStatus !== "completed" || drawStatus !== "confirmed" || allResultsConfirmed !== true) {
    return unavailable("not_ready", "final_results_not_confirmed");
  }
  if (programmeKey !== APPROVED_PROGRAMME_KEY) return unavailable("not_eligible", "not_the_approved_test_programme");
  if (competitionType !== "singles" || competitionFormat !== "single_elimination" || entrants.length !== 8) {
    return unavailable("not_eligible", "not_the_approved_eight_player_singles_flyer");
  }

  const entrantById = new Map();
  const accountIds = new Set();
  for (const entrant of entrants) {
    if (!entrant || !validId(entrant.entryId) || entrantById.has(entrant.entryId)) {
      return unavailable("identity_review_required", "entrant_identity_is_missing_or_duplicated");
    }
    if (entrant.identityKind !== "registered" || !validAccountId(entrant.userId)) {
      return unavailable("identity_review_required", "all_award_recipients_must_be_registered_players");
    }
    const userId = entrant.userId.trim();
    if (accountIds.has(userId)) return unavailable("identity_review_required", "one_account_is_linked_to_multiple_entries");
    accountIds.add(userId);
    entrantById.set(entrant.entryId, userId);
  }

  if (finishingPositions.length !== 8) return unavailable("not_ready", "final_positions_are_incomplete");
  const positionByEntry = new Map();
  for (const position of finishingPositions) {
    if (!position || !entrantById.has(position.entryId) || positionByEntry.has(position.entryId)) {
      return unavailable("not_ready", "final_positions_do_not_match_saved_entrants");
    }
    const months = placeMonths(position);
    if (months === null) return unavailable("not_ready", "finishing_place_group_is_not_supported");
    positionByEntry.set(position.entryId, { ...position, months });
  }
  if (positionByEntry.size !== entrantById.size) return unavailable("not_ready", "a_saved_entrant_has_no_final_position");

  const placeCounts = new Map(APPROVED_EIGHT_PLAYER_PLACES.map(({ start, end }) => [`${start}-${end}`, 0]));
  for (const position of positionByEntry.values()) {
    const key = `${position.positionStart}-${position.positionEnd}`;
    placeCounts.set(key, (placeCounts.get(key) ?? 0) + 1);
  }
  if ([...placeCounts].some(([key, count]) => count !== (key === "1-1" || key === "2-2" ? 1 : key === "3-4" ? 2 : 4))) {
    return unavailable("not_ready", "final_position_groups_are_inconsistent");
  }

  const relevantReferencePrefixes = [
    `test-flyer-placement:v1:${eventId}:`,
    `test-flyer-placement:v2:${eventId}:`
  ];
  const awardsByEntry = new Map();
  const knownEntryIds = new Set(entrantById.keys());
  for (const prior of existingAwards) {
    if (typeof prior?.sourceReference !== "string") continue;
    const belongsToEvent = relevantReferencePrefixes.some((prefix) => prior.sourceReference.startsWith(prefix));
    if (!belongsToEvent) continue;
    const parsedReference = parseAwardReference(prior.sourceReference, eventId);
    const entryId = parsedReference?.entryId;
    if (!validId(entryId) || !knownEntryIds.has(entryId) || !validAccountId(prior.userId) ||
        ![3, 6, 12, 18].includes(Number(prior.durationMonths)) || typeof prior.revoked !== "boolean" ||
        (parsedReference.version === 2 && !validId(prior.id)) ||
        (parsedReference.version === 2 && parsedReference.revision > resultRevision)) {
      return unavailable("reconciliation_required", "existing_event_award_history_is_ambiguous");
    }
    if (prior.revoked === true) {
      const correction = typeof prior.revocationReason === "string"
        ? prior.revocationReason.match(/^Corrected confirmed Test Flyer result revision ([1-9][0-9]*)$/u)
        : null;
      const correctionRevision = correction ? Number(correction[1]) : NaN;
      if (parsedReference.version !== 2 || !Number.isSafeInteger(correctionRevision) ||
          correctionRevision <= parsedReference.revision || correctionRevision > resultRevision) {
        return unavailable("reconciliation_required", "revoked_event_award_requires_manual_review");
      }
    }
    const records = awardsByEntry.get(entryId) ?? [];
    records.push(prior);
    awardsByEntry.set(entryId, records);
  }

  const commands = [];
  const revocations = [];
  for (const [entryId, userId] of entrantById) {
    const position = positionByEntry.get(entryId);
    const history = awardsByEntry.get(entryId) ?? [];
    if (history.some((existing) => existing.userId !== userId)) {
      return unavailable("reconciliation_required", "award_recipient_identity_changed_requires_review");
    }
    const active = history.filter((existing) => existing.revoked === false);
    if (active.length > 1) return unavailable("reconciliation_required", "duplicate_active_event_awards_require_review");
    const sourceReference = `test-flyer-placement:v2:${eventId}:${entryId}:r${resultRevision}`;
    if (active.length === 1) {
      if (active[0].sourceReference === sourceReference && Number(active[0].durationMonths) !== position.months) {
        return unavailable("reconciliation_required", "current_revision_award_conflicts_with_final_position");
      }
      if (Number(active[0].durationMonths) === position.months) continue;
    }
    if (active.length === 1) {
      if (!validId(active[0].id)) return unavailable("reconciliation_required", "superseded_award_identity_is_missing");
      revocations.push({
        entryId,
        userId,
        entitlementId: active[0].id,
        sourceReference: active[0].sourceReference,
        idempotencyKey: `test-flyer-award-revocation:v1:${eventId}:${entryId}:r${resultRevision}:g${active[0].id}`,
        reason: `Corrected confirmed Test Flyer result revision ${resultRevision}`
      });
    }

    commands.push({
      entryId,
      userId,
      durationMonths: position.months,
      sourceReference,
      idempotencyKey: `test-flyer-award:v2:${eventId}:${entryId}:r${resultRevision}`,
      reason: `Confirmed eight-player Test Flyer finishing position ${position.positionStart}${position.positionStart === position.positionEnd ? "" : `-${position.positionEnd}`}`
    });
  }

  const status = revocations.length ? "reconciliation_ready" : commands.length ? "ready" : "already_applied";
  return freezeResult(status, commands, { eventId, resultRevision }, revocations);
}

export { APPROVED_EIGHT_PLAYER_PLACES, APPROVED_PROGRAMME_KEY };
