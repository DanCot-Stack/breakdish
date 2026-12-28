import { LeagueStoreError } from "./league-store.js";
import { randomInt, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { generateSingleElimination, generateSingleEliminationFromPairings, generateRoundRobinSchedule } from "../competition-engine.mjs";
import { resolveEventDrawEntry } from "./event-draw-progression.js";
import { generatePersistedPlateFixtures } from "./event-plate-draw.js";
import { deriveEventFinishingPositions } from "./event-finishing-positions.js";
import { chooseRotationSafeEventTable } from "./event-table-allocation.js";
import { scheduledAtForRound } from "./round-robin.js";
import { isSelectableRulesetReference, resolveRulesetReference, RULESET_CATALOG } from "../rules-library-catalog.mjs";
import { normalizeShadowFlyerMode, shadowFlyerMayBePublished } from "./shadow-flyer-policy.mjs";
import { normalizeEventRoundRaceTargets } from "./event-race-settings.js";
import { assessFlyerCapacity, flyerCapacityPolicy, validateFlyerCapacityConfiguration } from "../flyer-capacity-policy.mjs";
import {
  assertGuestEntrantEditable,
  normalizeFlyerGuestName,
  normalizePhysicalTableLabel,
  normalizeVenueTableMode
} from "./event-entrant-policy.js";
import {
  normalizeEventQueuePriority,
  normalizeEventQueueReason,
  normalizeQueuedMatchInterval,
  promoteEventQueueCandidates
} from "./event-match-queue.js";

const EVENT_KINDS = new Set(["tournament", "flyer"]);
const COMPETITION_TYPES = new Set(["singles", "doubles", "teams"]);
const EVENT_RULE_SNAPSHOT_KEYS = new Set(["raceTo", "roundRaceTo", "entryFeePence", "ruleset", "availableTableIds"]);
const EVENT_TABLE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;

function normalizeAvailableTableIds(value) {
  if (value == null) return [];
  if (!Array.isArray(value) || value.length > 500) invalid("Choose no more than 500 physical tables for this event.");
  const ids = value.map((id) => {
    if (typeof id !== "string" || !EVENT_TABLE_ID.test(id)) invalid("The event table selection contains an invalid physical table.");
    return id.toLowerCase();
  });
  if (new Set(ids).size !== ids.length) invalid("Remove duplicate physical tables from the event selection.");
  return ids.sort();
}

function validatedRulesSnapshot(value, competitionType, { retainedRulesetReference = null, catalog = RULESET_CATALOG, defaultEntryFeePence = false } = {}) {
  let serialized;
  try { serialized = JSON.stringify(value); } catch { invalid("Rules must be valid structured data."); }
  if (!value || typeof value !== "object" || Array.isArray(value) || typeof serialized !== "string" || Buffer.byteLength(serialized) > 24000) {
    invalid("Rules must be a small JSON object.");
  }
  if (Object.keys(value).some((key) => !EVENT_RULE_SNAPSHOT_KEYS.has(key))) {
    invalid("Rules contain a setting this event workflow does not support.");
  }
  const unchangedRetainedReference = retainedRulesetReference?.id === value.ruleset?.id &&
    retainedRulesetReference?.version === value.ruleset?.version;
  const ruleset = isSelectableRulesetReference(value.ruleset, { competitionType, catalog }) || unchangedRetainedReference
    ? resolveRulesetReference(value.ruleset, { competitionType, catalog }) : null;
  if (!ruleset) invalid("Choose a published and active ruleset from the Rules Library.");
  let roundRaceTo;
  if (Object.hasOwn(value, "roundRaceTo")) {
    try { roundRaceTo = normalizeEventRoundRaceTargets(value.roundRaceTo); }
    catch (error) { invalid(error.message); }
  }
  if (Object.hasOwn(value, "entryFeePence") &&
      (!Number.isSafeInteger(value.entryFeePence) || value.entryFeePence < 0 || value.entryFeePence > 1_000_000)) {
    invalid("Entry fee must be recorded as a whole number of GBP pence from 0 to 1,000,000.");
  }
  const availableTableIds = normalizeAvailableTableIds(value.availableTableIds);
  if (Object.hasOwn(value, "entryFeePence") &&
      (!Number.isSafeInteger(value.entryFeePence) || value.entryFeePence < 0 || value.entryFeePence > 1_000_000)) {
    invalid("Entry fee must be recorded as a whole number of GBP pence from 0 to 1,000,000.");
  }
  return {
    ...value,
    ...(roundRaceTo === undefined ? {} : { roundRaceTo }),
    ...(!Object.hasOwn(value, "entryFeePence") && defaultEntryFeePence ? { entryFeePence: 0 } : {}),
    availableTableIds,
    ruleset: { id: ruleset.id, version: ruleset.version }
  };
}
const EVENT_PERMISSIONS = new Set([
  "view_private", "manage_event", "manage_entries", "manage_draw", "manage_tables",
  "manage_publication", "manage_disputes"
]);
// Group-stage knockout remains disabled until its qualification and progression API exists.
const DRAW_FORMATS = new Set(["single_elimination", "round_robin", "double_round_robin"]);
const MAX_EVENT_DRAW_FIXTURE_ROWS = 1000;
const UK_POSTCODE_PATTERN = /^(?:GIR\s?0AA|(?:[A-Z]{1,2}\d[A-Z\d]?\s?\d[A-Z]{2}))$/i;

function invalid(message) { throw new LeagueStoreError(400, message); }
function requireFeature(enabled, description) {
  if (!enabled) throw new LeagueStoreError(503, `${description} is unavailable until its database schema has passed acceptance.`);
}
function normalizedGuestName(value) {
  try { return normalizeFlyerGuestName(value); }
  catch (error) { invalid(error.message); }
}
function normalizedTableLabel(value) {
  try { return normalizePhysicalTableLabel(value); }
  catch (error) { invalid(error.message); }
}
function normalizedTableMetadata(value, label) {
  const text = cleanText(value, label, 120);
  if (text && /[\u0000-\u001f\u007f]/u.test(text)) invalid(`${label} must contain visible characters only.`);
  return text;
}
function cleanId(value, label) {
  if (typeof value !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)) {
    invalid(`Enter a valid ${label}.`);
  }
  return value;
}
function cleanGuestActionKey(value) {
  return cleanId(value, "guest action idempotency key");
}
function cleanActor(value) {
  if (typeof value !== "string" || !value.trim() || value.length > 128 || /[\u0000-\u001f\u007f]/u.test(value)) {
    throw new LeagueStoreError(401, "Sign in to continue.");
  }
  return value.trim();
}
function cleanText(value, label, maximum, { required = false } = {}) {
  if (value == null && !required) return null;
  if (typeof value !== "string") invalid(`${label} must be text.`);
  const text = value.trim();
  if ((!text && required) || text.length > maximum) invalid(`${label} is required and must be ${maximum} characters or fewer.`);
  return text || null;
}
function validDate(value, label, nullable = true) {
  if (value == null && nullable) return null;
  const parsed = new Date(value);
  if (!(value instanceof Date) && typeof value !== "string") invalid(`Enter a valid ${label}.`);
  if (!Number.isFinite(parsed.valueOf())) invalid(`Enter a valid ${label}.`);
  return parsed.toISOString();
}
function cleanPostcode(value) {
  const postcode = cleanText(value, "UK postcode", 16, { required: true }).toUpperCase().replace(/\s+/g, " ");
  if (!UK_POSTCODE_PATTERN.test(postcode)) invalid("Enter a valid UK postcode.");
  return postcode;
}
function cleanAddressLines(value) {
  if (!Array.isArray(value) || value.length < 1 || value.length > 5) invalid("Provide between 1 and 5 venue address lines.");
  return value.map((line, index) => cleanText(line, `Address line ${index + 1}`, 140, { required: true }));
}
function cleanVenueSource(value) {
  if (value == null) return {};
  if (typeof value !== "object" || Array.isArray(value)) invalid("Venue source details must be an object.");
  const allowed = new Set(["sourceType", "sourceUrl", "notes"]);
  if (Object.keys(value).some((key) => !allowed.has(key))) invalid("Venue source details contain unsupported fields.");
  const sourceType = value.sourceType == null ? "manual" : cleanText(value.sourceType, "Source type", 24, { required: true });
  if (!new Set(["manual", "owner", "player", "official_site", "other"]).has(sourceType)) invalid("Choose a supported venue source type.");
  let sourceUrl = null;
  if (value.sourceUrl != null && value.sourceUrl !== "") {
    sourceUrl = cleanText(value.sourceUrl, "Source URL", 500, { required: true });
    let parsed;
    try { parsed = new URL(sourceUrl); } catch { invalid("Enter a valid venue source URL."); }
    if (!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password) invalid("Venue source URLs must be HTTP(S) links without embedded credentials.");
  }
  const notes = cleanText(value.notes, "Source notes", 1000);
  return { sourceType, sourceUrl, notes };
}
function mapVenue(row) {
  return {
    id: row.id,
    name: row.name,
    addressLines: row.address_lines,
    town: row.town,
    postcode: row.postcode,
    verificationStatus: row.verification_status,
    ...(row.created_at ? { submittedAt: row.created_at } : {}),
    ...(row.verified_at ? { verifiedAt: row.verified_at } : {})
  };
}
function normalizePostcode(value) {
  return typeof value === "string" ? value.toUpperCase().replace(/\s+/g, "") : "";
}
function permissionObject(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) invalid("Supply explicit event permissions.");
  const result = {};
  for (const [key, enabled] of Object.entries(value)) {
    if (!EVENT_PERMISSIONS.has(key) || typeof enabled !== "boolean") invalid("Event permissions contain an unsupported value.");
    result[key] = enabled;
  }
  return result;
}
function mapEvent(row, { privateView = false, includeOutstandingActions = false } = {}) {
  const rulesSnapshot = row.rules_snapshot ?? {};
  const mayViewTableAvailability = privateView && row.can_manage_tables === true;
  const publicRulesSnapshot = mayViewTableAvailability ? rulesSnapshot : Object.fromEntries(
    Object.entries(rulesSnapshot).filter(([key]) => key !== "availableTableIds")
  );
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    eventKind: row.event_kind,
    competitionType: row.competition_type,
    eventMode: row.event_mode === undefined ? "official" : row.event_mode,
    lifecycleStatus: row.status,
    publicationStatus: row.publication_status,
    registrationStatus: row.registration_status,
    startsAt: row.starts_at,
    endsAt: row.ends_at,
    registrationDeadline: row.registration_deadline,
    capacity: row.capacity == null ? null : Number(row.capacity),
    venue: row.venue,
    rulesSnapshot: publicRulesSnapshot,
    ...(privateView ? {
      canManageEvent: row.can_manage_event === true,
      canManageEntries: row.can_manage_entries === true,
      canManageDraw: row.can_manage_draw === true,
      canManageTables: row.can_manage_tables === true,
      canManagePublication: row.can_manage_publication === true,
      canManageDisputes: row.can_manage_disputes === true,
      canManageEventAdministrators: row.can_manage_event_administrators === true,
      ...(includeOutstandingActions && privateView &&
        (row.can_manage_entries === true || row.can_manage_draw === true || row.can_manage_disputes === true) ? {
        outstandingActions: Object.freeze({
          ...(row.can_manage_entries === true && Number.isInteger(row.pending_entry_count) && row.pending_entry_count >= 0
            ? { pendingEntries: row.pending_entry_count } : {}),
          ...(row.can_manage_draw === true && Number.isInteger(row.draft_draw_count) && row.draft_draw_count >= 0
            ? { draftDraws: row.draft_draw_count } : {}),
          ...((row.can_manage_draw === true || row.can_manage_disputes === true) &&
            Number.isInteger(row.result_review_count) && row.result_review_count >= 0
            ? { resultReviews: row.result_review_count } : {})
        })
      } : {})
    } : {})
  };
}
function mapEntry(row) {
  return {
    id: row.id,
    eventId: row.tournament_event_id,
    type: row.event_entry_type,
    label: row.entry_label ?? null,
    status: row.status,
    createdAt: row.created_at,
    teamId: row.event_team_id ?? null,
    ...(row.event_entrant_identity_kind === "guest" ? { identityKind: "guest", guestDisplayName: row.guest_display_name } : {}),
    participants: row.participants ?? []
  };
}
function mapFlyerEligibilitySnapshot(row) {
  return {
    eventId: row.event_id,
    version: Number(row.snapshot_version),
    eligibleEntryIds: Array.isArray(row.eligible_entry_ids) ? row.eligible_entry_ids : [],
    frozenBy: row.created_by,
    reason: row.reason,
    frozenAt: row.created_at
  };
}
function secureShuffle(items) {
  const result=[...items];
  for(let i=result.length-1;i>0;i--){const j=randomInt(i+1);[result[i],result[j]]=[result[j],result[i]];}
  return result;
}
export function estimatePersistedDrawFixtureRows(format, entrantCount, { plateEnabled = false, plateQualifyingRound = null } = {}) {
  if (!DRAW_FORMATS.has(format) || !Number.isInteger(entrantCount) || entrantCount < 2 || entrantCount > 512) {
    invalid("Choose a supported event draw and between 2 and 512 approved entrants.");
  }
  if (typeof plateEnabled !== "boolean") invalid("Choose whether this draw includes a Plate.");
  if (plateEnabled && (format !== "single_elimination" || plateQualifyingRound !== 1)) {
    invalid("A Plate accepts only eligible first-round losers from a Single Elimination draw.");
  }
  if (!plateEnabled && plateQualifyingRound != null) invalid("Select a qualifying round only when the Plate is enabled.");
  let rows;
  if (format === "single_elimination") {
    const bracketSize = 2 ** Math.ceil(Math.log2(entrantCount));
    rows = bracketSize - 1;
    if (plateEnabled) {
      // Conservative upper bound. The generated bracket can contain fewer real
      // matches in the selected round where entrant counts produce byes.
      const maximumQualifiers = bracketSize / (2 ** plateQualifyingRound);
      if (maximumQualifiers < 2) invalid("The selected qualifying round cannot produce a two-entrant Plate.");
      rows += (2 ** Math.ceil(Math.log2(maximumQualifiers))) - 1;
    }
  } else {
    const meetings = format === "double_round_robin" ? 2 : 1;
    const matchRows = meetings * entrantCount * (entrantCount - 1) / 2;
    const byeRows = entrantCount % 2 ? meetings * entrantCount : 0;
    rows = matchRows + byeRows;
  }
  if (!Number.isSafeInteger(rows) || rows > MAX_EVENT_DRAW_FIXTURE_ROWS) {
    invalid(`This draw would create more than ${MAX_EVENT_DRAW_FIXTURE_ROWS.toLocaleString("en-GB")} fixture records.`);
  }
  return rows;
}
function mapManagedEvent(row, { canManageEvent = false } = {}) {
  return { ...mapEvent(row,{privateView:true}), canManageEvent };
}

async function transact(database, actorId, work, { readOnly = false, onStage = null } = {}) {
  onStage?.("database-connect");
  const client = await database.connect();
  let discard = false;
  try {
    onStage?.("transaction-begin");
    await client.query(readOnly ? "BEGIN READ ONLY" : "BEGIN");
    if (actorId) {
      onStage?.("actor-context");
      await client.query("SELECT set_config('breakdish.actor_user_id',$1,true)", [actorId]);
    }
    onStage?.("database-query");
    const value = await work(client);
    onStage?.("transaction-commit");
    await client.query("COMMIT");
    return value;
  } catch (error) {
    // Never return an uncertain transaction or its actor context to the pool.
    try { await client.query("ROLLBACK"); } catch { discard = true; }
    if (error instanceof LeagueStoreError) throw error;
    if (error.code === "23505") throw new LeagueStoreError(409, "This event action conflicts with an existing registration or record.");
    if (error.code === "23P01") throw new LeagueStoreError(409, "A shared physical table or registered player is already reserved during this time.");
    if (error.code === "23503") throw new LeagueStoreError(404, "A referenced event, account, team or match could not be found.");
    if (error.code === "23514" || error.code === "55000") throw new LeagueStoreError(409, "This event action conflicts with its current state or permissions.");
    throw error;
  } finally {
    client.release(discard);
  }
}

async function lockEventMatchParticipants(client, matchId, { guestEventEntrantsEnabled = false } = {}) {
  const result = await client.query(
    "SELECT user_id,side FROM match_participants WHERE match_id=$1 ORDER BY user_id,side", [matchId]
  );
  const players = [...new Set(result.rows.map((row) => row.user_id).filter((id) => typeof id === "string"))].sort();
  for (const userId of players) {
    // Stable per-player transaction locks serialize cross-event allocations too.
    await client.query("SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended($1,0))", [userId]);
  }
  let eventEntryRows = [];
  let guestEntryIds = [];
  if (guestEventEntrantsEnabled) {
    const eventEntries = await client.query(
      `SELECT side_row.event_id,side_row.side,side_row.entry_id,entry_row.event_entrant_identity_kind
         FROM match_event_entry_sides side_row
         JOIN competition_entries entry_row ON entry_row.id=side_row.entry_id
        WHERE side_row.match_id=$1 ORDER BY side_row.side`, [matchId]
    );
    eventEntryRows = eventEntries.rows;
    if (eventEntryRows.length) {
      const sides = eventEntryRows.map((row) => Number(row.side));
      const entryIds = eventEntryRows.map((row) => row.entry_id);
      const registeredSides = eventEntryRows
        .filter((row) => row.event_entrant_identity_kind === "registered")
        .map((row) => Number(row.side)).sort();
      const participantSides = result.rows.map((row) => Number(row.side)).sort();
      if (eventEntryRows.length !== 2 || new Set(sides).size !== 2 ||
          sides.some((side) => ![1, 2].includes(side)) || new Set(entryIds).size !== 2 ||
          eventEntryRows.some((row) => !["registered", "guest"].includes(row.event_entrant_identity_kind)) ||
          registeredSides.length !== participantSides.length ||
          registeredSides.some((side, index) => side !== participantSides[index]) || players.length !== result.rows.length) {
        throw new LeagueStoreError(409, "The saved Flyer match has incomplete or conflicting registered and guest entrant identities.");
      }
      guestEntryIds = eventEntryRows
        .filter((row) => row.event_entrant_identity_kind === "guest")
        .map((row) => row.entry_id).sort();
    }
  }
  return { rows: result.rows, players, eventEntryRows, guestEntryIds };
}

function hasSchedulableEventMatchIdentities(state) {
  if (state.eventEntryRows?.length) return state.eventEntryRows.length === 2;
  return state.rows.length === 2 && state.players.length === 2 &&
    state.rows.some((row) => Number(row.side) === 1) && state.rows.some((row) => Number(row.side) === 2);
}

async function assertNoAssignedPlayerOverlap(client, matchId, players, startsAt, endsAt, guestEntryIds = []) {
  if (players.length) {
    const overlap = await client.query(
      `SELECT 1
         FROM tournament_table_assignments assignment_row
         JOIN match_participants participant_row ON participant_row.match_id=assignment_row.match_id
        WHERE assignment_row.status='reserved' AND assignment_row.match_id<>$1
          AND assignment_row.starts_at<$3 AND $2<assignment_row.ends_at
          AND participant_row.user_id=ANY($4::text[])
        LIMIT 1`, [matchId, startsAt, endsAt, players]
    );
    if (overlap.rows[0]) throw new LeagueStoreError(409, "A registered player already has an assigned match during this time.");
    const queuedOverlap = await client.query(
      `SELECT 1
         FROM tournament_event_match_queue queue_row
         JOIN match_participants participant_row ON participant_row.match_id=queue_row.match_id
        WHERE queue_row.status='queued' AND queue_row.match_id<>$1
          AND queue_row.requested_starts_at<$3 AND $2<queue_row.requested_ends_at
          AND participant_row.user_id=ANY($4::text[])
        LIMIT 1`, [matchId, startsAt, endsAt, players]
    );
    if (queuedOverlap.rows[0]) throw new LeagueStoreError(409, "A registered player already has a queued match during this time.");
  }
  if (guestEntryIds.length) {
    const overlap = await client.query(
      `SELECT 1
         FROM tournament_table_assignments assignment_row
         JOIN match_event_entry_sides event_side ON event_side.match_id=assignment_row.match_id
        WHERE assignment_row.status='reserved' AND assignment_row.match_id<>$1
          AND assignment_row.starts_at<$3 AND $2<assignment_row.ends_at
          AND event_side.entry_id=ANY($4::uuid[])
        LIMIT 1`, [matchId, startsAt, endsAt, guestEntryIds]
    );
    if (overlap.rows[0]) throw new LeagueStoreError(409, "A guest Flyer entrant already has an assigned match during this time.");
    const queuedOverlap = await client.query(
      `SELECT 1
         FROM tournament_event_match_queue queue_row
         JOIN match_event_entry_sides event_side ON event_side.match_id=queue_row.match_id
        WHERE queue_row.status='queued' AND queue_row.match_id<>$1
          AND queue_row.requested_starts_at<$3 AND $2<queue_row.requested_ends_at
          AND event_side.entry_id=ANY($4::uuid[])
        LIMIT 1`, [matchId, startsAt, endsAt, guestEntryIds]
    );
    if (queuedOverlap.rows[0]) throw new LeagueStoreError(409, "A guest Flyer entrant already has a queued match during this time.");
  }
}

function safeDatabaseErrorCategory(error) {
  const sqlState = typeof error?.code === "string" && /^[0-9A-Z]{5}$/.test(error.code)
    ? error.code
    : null;
  if (!sqlState) return "unexpected";
  if (sqlState === "42501") return "permission-denied";
  if (sqlState.startsWith("08")) return "database-connection";
  if (sqlState.startsWith("42")) return "database-schema-or-query";
  if (sqlState.startsWith("23")) return "data-integrity";
  if (sqlState.startsWith("25")) return "transaction-state";
  return "database-error";
}

function safeDatabaseSqlState(error) {
  return typeof error?.code === "string" && /^[0-9A-Z]{5}$/.test(error.code)
    ? error.code
    : null;
}

export function createTournamentStore(database, {
  diagnosticLogger = console.error,
  guestEventEntrantsEnabled: guestEventEntrantsRequested = process.env.BREAKDISH_EVENT_GUEST_ENTRANTS_ENABLED === "true",
  flyerAttendanceEnabled = false,
  textPhysicalTableIdentitiesEnabled: textPhysicalTableIdentitiesRequested = process.env.BREAKDISH_TEXT_TABLE_IDENTITIES_ENABLED === "true",
  venueTableMetadataEnabled: venueTableMetadataRequested = process.env.BREAKDISH_VENUE_TABLE_METADATA_ENABLED === "true",
  shadowFlyerModeEnabled = false,
  rulesetCatalog = RULESET_CATALOG
} = {}) {
  const guestEventEntrantsEnabled = process.env.NODE_ENV !== "production" && guestEventEntrantsRequested === true;
  const eventAttendanceEnabled = process.env.NODE_ENV !== "production" && flyerAttendanceEnabled === true;
  const textPhysicalTableIdentitiesEnabled = process.env.NODE_ENV !== "production" && textPhysicalTableIdentitiesRequested === true;
  const venueTableMetadataEnabled = process.env.NODE_ENV !== "production" && venueTableMetadataRequested === true && textPhysicalTableIdentitiesEnabled;
  async function requireSuperAdmin(client, actorId) {
    const result = await client.query("SELECT 1 FROM platform_roles WHERE user_id=$1 AND role='super_admin'", [actorId]);
    if (!result.rows[0]) throw new LeagueStoreError(403, "Only a verified Super Admin can perform this event action.");
  }
  async function requireEventOwnerOrSuperAdmin(client, eventId, actorId, { lock = true } = {}) {
    let event;
    if (lock) {
      event = await requireEvent(client, eventId, true);
    } else {
      const result = await client.query("SELECT * FROM tournament_events WHERE id=$1", [eventId]);
      if (!result.rows[0]) throw new LeagueStoreError(404, "This Tournament or Flyer could not be found.");
      event = result.rows[0];
    }
    if (event.created_by !== actorId) await requireSuperAdmin(client, actorId);
    return event;
  }
  async function requireEvent(client, eventId, lock = false) {
    const result = await client.query(
      `SELECT * FROM tournament_events WHERE id=$1 ${lock === "readOnly" ? "" : lock ? "FOR UPDATE" : "FOR KEY SHARE"}`,
      [eventId]
    );
    if (!result.rows[0]) throw new LeagueStoreError(404, "This Tournament or Flyer could not be found.");
    return result.rows[0];
  }
  async function requirePermission(client, eventId, actorId, permission) {
    const result = await client.query(
      "SELECT breakdish_event_has_permission($1,$2,$3) AS permitted", [eventId, actorId, permission]
    );
    if (result.rows[0]?.permitted !== true) throw new LeagueStoreError(403, "You are not authorised for this event action.");
  }
  async function resolveGuestAction(client, eventId, operationKey, action, entryId, displayName, reason) {
    const result = await client.query(
      `SELECT result_action,result_entry_id,result_status,result_display_name,same_request
         FROM public.breakdish_candidate_resolve_guest_entry_action($1,$2,$3,$4,$5,$6)`,
      [eventId, operationKey, action, entryId, displayName, reason]
    );
    const recorded = result.rows[0];
    if (!recorded) return null;
    if (recorded.same_request !== true) {
      throw new LeagueStoreError(409, "This saved guest action key belongs to a different request. Re-enter the original action details to resume it.");
    }
    return recorded;
  }
  async function readGuestEntryForReplay(client, eventId, entryId) {
    const result = await client.query(
      `SELECT id,tournament_event_id,event_entry_type,status,entry_label,event_team_id,created_at,
              event_entrant_identity_kind,guest_display_name
         FROM competition_entries WHERE id=$1 AND tournament_event_id=$2`, [entryId,eventId]
    );
    if (!result.rows[0] || result.rows[0].event_entrant_identity_kind !== "guest") {
      throw new LeagueStoreError(409, "The recorded guest action no longer has a readable event entry.");
    }
    return result.rows[0];
  }
  async function countCapacity(client, eventId, excludeEntryId = null) {
    const result = await client.query(
      `SELECT count(*)::integer AS count FROM competition_entries
       WHERE tournament_event_id=$1 AND status IN ('pending','payment_confirmed','approved')
         AND ($2::uuid IS NULL OR id<>$2)`, [eventId, excludeEntryId]
    );
    return Number(result.rows[0]?.count || 0);
  }
  async function readFlyerPopulation(client, event, excludeEntryId = null) {
    let policy;
    try {
      policy = flyerCapacityPolicy(event.event_kind, event.competition_type);
      validateFlyerCapacityConfiguration({
        eventKind: event.event_kind, competitionType: event.competition_type, capacity: event.capacity
      });
    } catch {
      throw new LeagueStoreError(409,"This Flyer does not meet the current format and capacity limits. Correct its setup before publication, registration or start.");
    }
    if (!policy) return null;
    const guestCount = guestEventEntrantsEnabled
      ? "count(DISTINCT ce.id) FILTER (WHERE ce.event_entrant_identity_kind='guest')"
      : "0::bigint";
    const result = await client.query(
      `SELECT count(DISTINCT ce.id) FILTER (WHERE ce.status IN ('pending','payment_confirmed','approved'))::integer AS active_entry_count,
              count(DISTINCT ce.id) FILTER (WHERE ce.status IN ('pending','payment_confirmed','approved','waitlisted'))::integer AS entry_count,
              (count(ep.user_id) FILTER (WHERE ce.status IN ('pending','payment_confirmed','approved','waitlisted'))+
                ${guestCount})::integer AS individual_count
         FROM competition_entries ce
         LEFT JOIN competition_entry_participants ep ON ep.entry_id=ce.id
        WHERE ce.tournament_event_id=$1 AND ce.status IN ('pending','payment_confirmed','approved','waitlisted')
          AND ($2::uuid IS NULL OR ce.id<>$2::uuid)`,[event.id,excludeEntryId]
    );
    return {
      ...policy,
      capacity: event.capacity == null ? null : Number(event.capacity),
      activeEntryCount: Number(result.rows[0]?.active_entry_count || 0),
      entryCount: Number(result.rows[0]?.entry_count || 0),
      individualCount: Number(result.rows[0]?.individual_count || 0)
    };
  }
  function assertFlyerPopulationFits(population, {
    additionalEntries = 0, additionalIndividuals = 0, requireConfiguredCapacity = false
  } = {}) {
    if (!population) return;
    const productLimit = assessFlyerCapacity({
      eventKind:"flyer",competitionType:population.format,capacity:null,
      entryCount:population.entryCount,individualCount:population.individualCount,
      additionalEntries,additionalIndividuals
    });
    const configuredLimit = population.capacity == null ? population.entrants : population.capacity;
    const configuredCount = population.activeEntryCount + additionalEntries;
    if (!productLimit.allowed || (requireConfiguredCapacity && configuredCount > configuredLimit)) {
      throw new LeagueStoreError(409,"Flyer capacity is exceeded. Singles Flyers allow up to 32 players; Doubles Flyers allow up to 32 pairs (64 players). Use a Tournament for a larger competition.");
    }
  }
  async function assertFlyerEventReady(client,event) {
    const population=await readFlyerPopulation(client,event);
    if (!population) return null;
    assertFlyerPopulationFits(population,{requireConfiguredCapacity:true});
    return population;
  }
  async function assertFlyerTablesReady(client,event) {
    if (event.event_kind!=="flyer") return;
    const selectedTableIds=normalizeAvailableTableIds(event.rules_snapshot?.availableTableIds);
    if (!selectedTableIds.length) {
      throw new LeagueStoreError(409,"Select at least one verified physical table for this Flyer before preparing its draw.");
    }
    const verifiedTables=await client.query(
      `SELECT venue_table_row.id
         FROM tournament_event_venues event_venue_row
         JOIN venues venue_row ON venue_row.id=event_venue_row.venue_id
         JOIN venue_tables venue_table_row ON venue_table_row.venue_id=event_venue_row.venue_id
        WHERE event_venue_row.event_id=$1
          AND venue_table_row.id=ANY($2::uuid[])
          AND venue_table_row.active=true
          AND venue_row.verification_status='verified'
        ORDER BY venue_table_row.id
        FOR SHARE OF venue_table_row`,
      [event.id,selectedTableIds]
    );
    if (!Array.isArray(verifiedTables.rows) || verifiedTables.rows.length!==selectedTableIds.length ||
        new Set(verifiedTables.rows.map((row)=>String(row.id).toLowerCase())).size!==selectedTableIds.length) {
      throw new LeagueStoreError(409,"One or more Flyer tables are no longer active at a verified event venue. Review the event table selection before continuing.");
    }
  }
  async function entryParticipants(client, entryId) {
    const result = await client.query(
      `SELECT ep.user_id AS "userId", ep.confirmation_status AS "confirmationStatus",
              ep.confirmed_at AS "confirmedAt", coalesce(pp.display_name,u.name) AS "displayName"
       FROM competition_entry_participants ep JOIN "user" u ON u.id=ep.user_id
       LEFT JOIN player_profiles pp ON pp.user_id=u.id WHERE ep.entry_id=$1 ORDER BY ep.added_at,ep.user_id`, [entryId]
    );
    return result.rows;
  }

  return {
    capabilities: Object.freeze({
      shadowFlyerModeAvailable: shadowFlyerModeEnabled,
      guestEventEntrantsAvailable: guestEventEntrantsEnabled,
      flyerAttendanceAvailable: eventAttendanceEnabled
    }),
    async listVerifiedVenues({ postcode = null, town = null, query = null, limit = 50, offset = 0 } = {}) {
      const postcodeKey = postcode == null || postcode === "" ? null : cleanPostcode(postcode).replace(/\s/g, "");
      const townFilter = town == null || town === "" ? null : cleanText(town, "Town", 120, { required: true });
      const searchText = query == null || query === "" ? null : cleanText(query, "Venue search", 120, { required: true });
      if (!Number.isInteger(Number(limit)) || Number(limit) < 1 || Number(limit) > 100) invalid("Venue page size must be 1 to 100.");
      if (!Number.isInteger(Number(offset)) || Number(offset) < 0 || Number(offset) > 10000) invalid("Venue page offset is invalid.");
      return transact(database, null, async (client) => {
        const result = await client.query(
          `SELECT id,name,address_lines,town,postcode,verification_status,created_at,verified_at
           FROM venues WHERE verification_status='verified'
             AND ($1::text IS NULL OR replace(upper(postcode),' ','')=$1)
             AND ($2::text IS NULL OR lower(town)=lower($2))
             AND ($3::text IS NULL OR position(lower($3) in lower(name))>0 OR
                  position(lower($3) in lower(town))>0 OR
                  position(replace(upper($3),' ','') in replace(upper(postcode),' ',''))>0)
           ORDER BY lower(name),id LIMIT $4 OFFSET $5`,
          [postcodeKey, townFilter, searchText, Number(limit), Number(offset)]
        );
        return result.rows.map(mapVenue);
      }, { readOnly: true });
    },

    async getVerifiedVenue(venueId) {
      const venue = cleanId(venueId, "venue ID");
      return transact(database, null, async (client) => {
        const result = await client.query(
          `SELECT id,name,address_lines,town,postcode,verification_status,created_at,verified_at
           FROM venues WHERE id=$1 AND verification_status='verified'`, [venue]
        );
        if (!result.rows[0]) throw new LeagueStoreError(404, "This verified venue could not be found.");
        return mapVenue(result.rows[0]);
      }, { readOnly: true });
    },

    async listSelectableVenueTables(actorId, venueId) {
      const actor = cleanActor(actorId), venue = cleanId(venueId, "venue ID");
      return transact(database, actor, async (client) => {
        const result = await client.query(
          `SELECT table_row.id,table_row.venue_id,table_row.table_number,
                  ${textPhysicalTableIdentitiesEnabled ? "table_row.table_label" : "NULL::varchar"} AS table_label,
                  table_row.table_type,
                  ${venueTableMetadataEnabled ? "table_row.table_manufacturer" : "NULL::varchar"} AS table_manufacturer,
                  ${venueTableMetadataEnabled ? "table_row.table_model" : "NULL::varchar"} AS table_model
             FROM venue_tables table_row JOIN venues venue_row ON venue_row.id=table_row.venue_id
            WHERE table_row.venue_id=$1 AND table_row.active=true AND venue_row.verification_status='verified'
            ORDER BY (table_row.table_number IS NULL),table_row.table_number,
                     lower(coalesce(${textPhysicalTableIdentitiesEnabled ? "table_row.table_label" : "NULL::varchar"},'')),table_row.id`,
          [venue]
        );
        return result.rows;
      }, { readOnly: true });
    },

    async recordVenueLocation(actorId, venueId, details) {
      const actor = cleanActor(actorId);
      const venue = cleanId(venueId, "venue ID");
      if (!details || typeof details !== "object" || Array.isArray(details)) invalid("Supply verified public venue coordinates.");
      const status = details.status;
      if (!new Set(["verified", "revoked"]).has(status)) invalid("Choose verified or revoked venue coordinates.");
      const sourceVersion = cleanText(details.sourceVersion, "Code-Point Open source version", 80, { required: true });
      const sourcePostcode = cleanPostcode(details.sourcePostcode);
      if (normalizePostcode(sourcePostcode).startsWith("BT")) invalid("Northern Ireland postcode coordinates are not included in this source.");
      const reason = cleanText(details.reason, "Verification reason", 1000, { required: true });
      let gridEasting = null;
      let gridNorthing = null;
      let latitude = null;
      let longitude = null;
      let coordinateTransform = null;
      if (status === "verified") {
        if (details.publicAddressConfirmed !== true) invalid("Confirm that this is a verified public venue address.");
        gridEasting = details.gridEasting;
        gridNorthing = details.gridNorthing;
        latitude = details.latitude;
        longitude = details.longitude;
        coordinateTransform = details.coordinateTransform;
        if (typeof gridEasting !== "number" || !Number.isInteger(gridEasting) || gridEasting < 0 || gridEasting > 700000
          || typeof gridNorthing !== "number" || !Number.isInteger(gridNorthing) || gridNorthing < 0 || gridNorthing > 1300000
          || typeof latitude !== "number" || !Number.isFinite(latitude) || latitude < 49 || latitude > 61
          || typeof longitude !== "number" || !Number.isFinite(longitude) || longitude < -9 || longitude > 3
          || coordinateTransform !== "OSTN15/OSGM15") {
          invalid("Provide verified Code-Point Open grid values and their OSTN15/OSGM15 WGS84 transformation.");
        }
      }
      return transact(database, actor, async (client) => {
        await requireSuperAdmin(client, actor);
        const current = await client.query(
          "SELECT postcode,verification_status FROM venues WHERE id=$1 FOR UPDATE", [venue]
        );
        if (!current.rows[0] || current.rows[0].verification_status !== "verified") {
          throw new LeagueStoreError(409, "Only a separately verified venue can receive location verification.");
        }
        if (normalizePostcode(current.rows[0].postcode) !== normalizePostcode(sourcePostcode)) {
          invalid("The location source postcode must match the verified venue postcode.");
        }
        const inserted = await client.query(
          `INSERT INTO venue_location_verification_events
             (venue_id,status,source,source_version,source_postcode,grid_easting,grid_northing,
              latitude,longitude,coordinate_transform,public_address_confirmed,actor_user_id,reason)
           VALUES($1,$2,'ordnance_survey_code_point_open_gb',$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
           RETURNING id,venue_id,status,source,source_version,source_postcode,grid_easting,grid_northing,
             latitude,longitude,coordinate_transform,actor_user_id,reason,occurred_at`,
          [venue,status,sourceVersion,sourcePostcode,gridEasting,gridNorthing,latitude,longitude,
            coordinateTransform,status === "verified",actor,reason]
        );
        const row = inserted.rows[0];
        return {
          id: row.id,
          venueId: row.venue_id,
          status: row.status,
          source: row.source,
          sourceVersion: row.source_version,
          sourcePostcode: row.source_postcode,
          gridEasting: row.grid_easting,
          gridNorthing: row.grid_northing,
          latitude: row.latitude,
          longitude: row.longitude,
          coordinateTransform: row.coordinate_transform,
          verifiedAt: row.occurred_at
        };
      });
    },

    async listVenueLocationHistory(actorId, venueId) {
      const actor = cleanActor(actorId);
      const venue = cleanId(venueId, "venue ID");
      return transact(database, actor, async (client) => {
        await requireSuperAdmin(client, actor);
        const result = await client.query(
          `SELECT id,venue_id,status,source,source_version,source_postcode,grid_easting,grid_northing,
                  latitude,longitude,coordinate_transform,actor_user_id,reason,occurred_at
             FROM venue_location_verification_events WHERE venue_id=$1 ORDER BY id`, [venue]
        );
        return result.rows.map((row) => ({
          id: row.id, venueId: row.venue_id, status: row.status, source: row.source,
          sourceVersion: row.source_version, sourcePostcode: row.source_postcode,
          gridEasting: row.grid_easting, gridNorthing: row.grid_northing,
          latitude: row.latitude, longitude: row.longitude, coordinateTransform: row.coordinate_transform,
          actorUserId: row.actor_user_id, reason: row.reason, occurredAt: row.occurred_at
        }));
      }, { readOnly: true });
    },

    async submitVenueSuggestion(actorId, details) {
      const actor = cleanActor(actorId);
      const name = cleanText(details.name, "Venue name", 160, { required: true });
      const addressLines = cleanAddressLines(details.addressLines);
      const town = cleanText(details.town, "Town", 120, { required: true });
      const postcode = cleanPostcode(details.postcode);
      const source = cleanVenueSource(details.sourceDetails);
      const duplicateKey = `${name.toLocaleLowerCase("en-GB")}|${postcode.replace(/\s/g, "")}`;
      return transact(database, actor, async (client) => {
        await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [duplicateKey]);
        const duplicate = await client.query(
          `SELECT 1 FROM venues WHERE lower(name)=lower($1) AND replace(upper(postcode),' ','')=replace(upper($2),' ','')
             AND verification_status<>'rejected' LIMIT 1`, [name, postcode]
        );
        if (duplicate.rows[0]) throw new LeagueStoreError(409, "A matching pending or verified venue already exists; ask an administrator to review it.");
        const result = await client.query(
          `INSERT INTO venues(name,address_lines,town,postcode,source_details,submitted_by)
           VALUES($1,$2::jsonb,$3,$4,$5::jsonb,$6)
           RETURNING id,name,address_lines,town,postcode,verification_status,created_at`,
          [name, JSON.stringify(addressLines), town, postcode, JSON.stringify(source), actor]
        );
        return mapVenue(result.rows[0]);
      });
    },

    async listVenueSuggestions(actorId, { limit = 100 } = {}) {
      const actor = cleanActor(actorId);
      if (!Number.isInteger(Number(limit)) || Number(limit) < 1 || Number(limit) > 200) invalid("Venue review page size must be 1 to 200.");
      return transact(database, actor, async (client) => {
        await requireSuperAdmin(client, actor);
        const result = await client.query(
          `SELECT id,name,address_lines,town,postcode,verification_status,source_details,created_at,verified_at
           FROM venues WHERE verification_status='pending' ORDER BY created_at,id LIMIT $1`, [Number(limit)]
        );
        return result.rows.map((row) => ({ ...mapVenue(row), sourceDetails: row.source_details ?? {} }));
      }, { readOnly: true });
    },

    async reviewVenueSuggestion(actorId, venueId, decision, reason) {
      const actor = cleanActor(actorId), venue = cleanId(venueId, "venue ID");
      if (!new Set(["verified", "rejected"]).has(decision)) invalid("Choose verified or rejected.");
      const why = cleanText(reason, "Review reason", 1000, { required: true });
      if (why.length < 10) invalid("Give a review reason of at least 10 characters.");
      return transact(database, actor, async (client) => {
        await requireSuperAdmin(client, actor);
        await client.query("SELECT set_config('breakdish.venue_verification_reason',$1,true)", [why]);
        const result = await client.query(
          `UPDATE venues SET verification_status=$2::varchar,
             verified_by=CASE WHEN $2::varchar='verified' THEN $3::text ELSE NULL END,
             verified_at=CASE WHEN $2::varchar='verified' THEN clock_timestamp() ELSE NULL END
           WHERE id=$1 AND verification_status='pending'
           RETURNING id,name,address_lines,town,postcode,verification_status,created_at,verified_at`, [venue, decision, actor]
        );
        if (!result.rows[0]) throw new LeagueStoreError(404, "No pending venue suggestion was found.");
        return mapVenue(result.rows[0]);
      });
    },

    async listVenueTables(actorId, venueId) {
      const actor = cleanActor(actorId), venue = cleanId(venueId, "venue ID");
      return transact(database, actor, async (client) => {
        await requireSuperAdmin(client, actor);
        const result = await client.query(textPhysicalTableIdentitiesEnabled
          ? `SELECT t.id,t.venue_id,t.table_number,t.table_label,coalesce(s.mode,'multi_table') AS table_inventory_mode,
                    t.table_type,${venueTableMetadataEnabled ? "t.table_manufacturer,t.table_model," : ""}t.active,t.created_at
             FROM venue_tables t LEFT JOIN venue_table_inventory_settings s ON s.venue_id=t.venue_id
             WHERE t.venue_id=$1
             ORDER BY (t.table_number IS NULL),t.table_number,lower(coalesce(t.table_label,'')),t.id`
          : `SELECT id,venue_id,table_number,table_type,active,created_at
             FROM venue_tables WHERE venue_id=$1 ORDER BY table_number,id`, [venue]);
        return result.rows;
      }, { readOnly: true });
    },

    async addVenueTable(actorId, venueId, { tableNumber, tableLabel = null, tableType = null, tableManufacturer = null, tableModel = null, reason } = {}) {
      const actor = cleanActor(actorId), venue = cleanId(venueId, "venue ID");
      if (tableNumber != null && tableLabel != null) invalid("Choose either a numeric table number or a free-text table label.");
      const manufacturer = normalizedTableMetadata(tableManufacturer, "Table manufacturer");
      const model = normalizedTableMetadata(tableModel, "Table model");
      if ((manufacturer || model) && !venueTableMetadataEnabled) requireFeature(false, "Physical table manufacturer and model details");
      if (tableNumber == null && tableLabel != null) {
        requireFeature(textPhysicalTableIdentitiesEnabled, "Text-labeled physical tables");
        const { label } = normalizedTableLabel(tableLabel);
        const type = tableType == null ? null : cleanText(tableType, "Table type", 24, { required: true });
        const why = cleanText(reason, "Inventory reason", 1000, { required: true });
        if (why.length < 10) invalid("Give an inventory reason of at least 10 characters.");
        return transact(database, actor, async (client) => {
          await requireSuperAdmin(client, actor);
          const result = await client.query(
            `SELECT * FROM public.breakdish_candidate_register_venue_table($1,NULL,$2,$3,$4,$5,$6)`,
            [venue, label, type, manufacturer, model, why]
          );
          if (!result.rows[0]) throw new LeagueStoreError(404, "The venue could not be found or is not verified.");
          return result.rows[0];
        });
      }
      const number = Number(tableNumber);
      if (!Number.isSafeInteger(number) || number < 1 || number > 10000) invalid("Table number must be a whole number from 1 to 10,000.");
      const type = tableType == null ? null : cleanText(tableType, "Table type", 24, { required: true });
      const why = cleanText(reason, "Inventory reason", 1000, { required: true });
      if (why.length < 10) invalid("Give an inventory reason of at least 10 characters.");
      return transact(database, actor, async (client) => {
        await requireSuperAdmin(client, actor);
        if (textPhysicalTableIdentitiesEnabled) {
          const result = await client.query(
            `SELECT * FROM public.breakdish_candidate_register_venue_table($1,$2,$3,$4,$5,$6,$7)`,
            [venue, number, String(number), type, manufacturer, model, why]
          );
          if (!result.rows[0]) throw new LeagueStoreError(404, "The venue could not be found or is not verified.");
          return result.rows[0];
        }
        await client.query("SELECT set_config('breakdish.venue_table_reason',$1,true)", [why]);
        const result = await client.query(
          `INSERT INTO venue_tables(venue_id,table_number,table_type,created_by)
           VALUES($1,$2,$3,$4) RETURNING id,venue_id,table_number,table_type,active,created_at`,
          [venue, number, type, actor]
        );
        return result.rows[0];
      });
    },

    async updateVenueTableMetadata(actorId, venueId, tableId, { tableManufacturer = null, tableModel = null, reason } = {}) {
      requireFeature(venueTableMetadataEnabled, "Physical table manufacturer and model details");
      const actor = cleanActor(actorId), venue = cleanId(venueId, "venue ID"), table = cleanId(tableId, "table ID");
      const manufacturer = normalizedTableMetadata(tableManufacturer, "Table manufacturer");
      const model = normalizedTableMetadata(tableModel, "Table model");
      const why = cleanText(reason, "Metadata correction reason", 1000, { required: true });
      if (why.length < 10 || /[\u0000-\u001f\u007f]/u.test(why)) invalid("Give a valid metadata correction reason of at least 10 characters.");
      return transact(database, actor, async (client) => {
        await requireSuperAdmin(client, actor);
        const result = await client.query(
          `SELECT * FROM public.breakdish_candidate_update_venue_table_metadata($1,$2,$3,$4,$5)`,
          [venue, table, manufacturer, model, why]
        );
        if (!result.rows[0]) throw new LeagueStoreError(404, "No active physical table was found for this venue.");
        return result.rows[0];
      });
    },

    async setVenueTableInventoryMode(actorId, venueId, mode, reason) {
      requireFeature(textPhysicalTableIdentitiesEnabled, "Venue table modes");
      const actor = cleanActor(actorId), venue = cleanId(venueId, "venue ID");
      let selectedMode;
      try { selectedMode = normalizeVenueTableMode(mode); }
      catch (error) { invalid(error.message); }
      const why = cleanText(reason, "Inventory reason", 1000, { required: true });
      if (why.length < 10) invalid("Give an inventory reason of at least 10 characters.");
      return transact(database, actor, async (client) => {
        await requireSuperAdmin(client, actor);
        const result = await client.query(
          `SELECT * FROM public.breakdish_candidate_set_venue_table_inventory_mode($1,$2,$3)`,
          [venue, selectedMode, why]
        );
        if (!result.rows[0]) throw new LeagueStoreError(404, "The venue could not be found or is not verified.");
        return result.rows[0];
      });
    },

    async deactivateVenueTable(actorId, venueId, tableId, reason) {
      const actor = cleanActor(actorId), venue = cleanId(venueId, "venue ID"), table = cleanId(tableId, "table ID");
      const why = cleanText(reason, "Deactivation reason", 1000, { required: true });
      if (why.length < 10) invalid("Give a deactivation reason of at least 10 characters.");
      return transact(database, actor, async (client) => {
        await requireSuperAdmin(client, actor);
        if (textPhysicalTableIdentitiesEnabled) {
          const result = await client.query(
            `SELECT * FROM public.breakdish_candidate_deactivate_venue_table($1,$2,$3)`,
            [venue, table, why]
          );
          if (!result.rows[0]) throw new LeagueStoreError(404, "No active physical table was found for this venue.");
          return result.rows[0];
        }
        await client.query("SELECT set_config('breakdish.venue_table_reason',$1,true)", [why]);
        const result = await client.query(
          `UPDATE venue_tables SET active=false WHERE id=$1 AND venue_id=$2 AND active=true
           RETURNING id,venue_id,table_number,active`, [table, venue]
        );
        if (!result.rows[0]) throw new LeagueStoreError(404, "No active venue table was found.");
        return result.rows[0];
      });
    },

    async addEventVenue(actorId, eventId, venueId) {
      const actor = cleanActor(actorId), event = cleanId(eventId, "event ID"), venue = cleanId(venueId, "venue ID");
      return transact(database, actor, async (client) => {
        const current = await requireEvent(client, event, true);
        await requirePermission(client, event, actor, "manage_tables");
        if (current.status === "completed" || current.status === "cancelled") throw new LeagueStoreError(409, "A completed or cancelled event cannot change venue links.");
        const result = await client.query(
          `INSERT INTO tournament_event_venues(event_id,venue_id,added_by) VALUES($1,$2,$3)
           RETURNING event_id,venue_id,added_at`, [event, venue, actor]
        );
        return result.rows[0];
      });
    },

    async listEventVenues(actorId, eventId) {
      const actor = actorId == null ? null : cleanActor(actorId), event = cleanId(eventId, "event ID");
      return transact(database, actor, async (client) => {
        const access = await client.query(
          `SELECT publication_status,status,
             ($2::text IS NOT NULL AND (created_by=$2 OR breakdish_event_has_permission(id,$2,'view_private') OR
               breakdish_event_has_permission(id,$2,'manage_tables'))) AS permitted
           FROM tournament_events WHERE id=$1`, [event, actor]
        );
        if (!access.rows[0]) throw new LeagueStoreError(404, "This event could not be found.");
        if (!(access.rows[0].publication_status === "published" && access.rows[0].status !== "cancelled") && access.rows[0].permitted !== true) {
          throw new LeagueStoreError(404, "This event could not be found.");
        }
        const result = await client.query(
          `SELECT v.id,v.name,v.address_lines,v.town,v.postcode,v.verification_status
           FROM tournament_event_venues ev JOIN venues v ON v.id=ev.venue_id
           WHERE ev.event_id=$1 AND v.verification_status='verified' ORDER BY lower(v.name),v.id`, [event]
        );
        return result.rows.map(mapVenue);
      }, { readOnly: true });
    },

    async assignEventTable(actorId, eventId, { matchId, venueId, venueTableId, startsAt, endsAt } = {}) {
      const actor = cleanActor(actorId), event = cleanId(eventId, "event ID");
      const match = cleanId(matchId, "match ID"), venue = cleanId(venueId, "venue ID"), table = cleanId(venueTableId, "table ID");
      const start = validDate(startsAt, "table booking start", false), end = validDate(endsAt, "table booking end", false);
      if (Date.parse(end) <= Date.parse(start)) invalid("The table booking must end after it starts.");
      return transact(database, actor, async (client) => {
        const current = await requireEvent(client, event, true);
        await requirePermission(client, event, actor, "manage_tables");
        if (current.status === "completed" || current.status === "cancelled") throw new LeagueStoreError(409, "A completed or cancelled event cannot add a table booking.");
        const matchResult = await client.query(
          `SELECT match_row.id,match_row.status,match_row.started_at,match_row.scheduled_at,
                  fixture_row.id AS fixture_id,fixture_row.draw_kind,draw_row.status AS draw_status
             FROM matches match_row
             JOIN tournament_event_draw_fixtures fixture_row ON fixture_row.match_id=match_row.id
             JOIN tournament_event_draws draw_row ON draw_row.id=fixture_row.draw_id
            WHERE match_row.id=$1 AND match_row.tournament_event_id=$2
              AND match_row.match_type='tournament_flyer' AND draw_row.event_id=$2
            FOR UPDATE OF match_row`, [match, event]
        );
        const savedMatch = matchResult.rows[0];
        if (!savedMatch || savedMatch.draw_status !== "confirmed" || !["main", "plate"].includes(savedMatch.draw_kind)) {
          throw new LeagueStoreError(404, "A confirmed fixture for this event could not be found.");
        }
        if (savedMatch.status !== "scheduled" || savedMatch.started_at) {
          throw new LeagueStoreError(409, "Only an unstarted scheduled event match can receive a table assignment.");
        }
        if (!savedMatch.scheduled_at || new Date(savedMatch.scheduled_at).valueOf() !== Date.parse(start)) {
          throw new LeagueStoreError(409, "The table booking start must match the saved fixture schedule. Reschedule the fixture first.");
        }
        const existingAssignment = await client.query(
          `SELECT id FROM tournament_table_assignments
            WHERE event_id=$1 AND match_id=$2 AND status='reserved' FOR UPDATE`, [event, match]
        );
        if (existingAssignment.rows[0]) throw new LeagueStoreError(409, "This match already has a reserved physical table. Use the audited move control to reassign it.");
        const participantState = await lockEventMatchParticipants(client, match, { guestEventEntrantsEnabled });
        if (!hasSchedulableEventMatchIdentities(participantState)) {
          throw new LeagueStoreError(409, "A table assignment requires two distinct saved Flyer entrants.");
        }
        await assertNoAssignedPlayerOverlap(client, match, participantState.players, start, end, participantState.guestEntryIds);
        // Lock the physical inventory row in a separate statement before checking
        // overlaps. This makes concurrent manual and automatic reservations see
        // the latest committed booking under READ COMMITTED.
        const lockedTable = await client.query(
          `SELECT table_row.id FROM tournament_event_venues event_venue_row
             JOIN venues venue_row ON venue_row.id=event_venue_row.venue_id AND venue_row.verification_status='verified'
             JOIN venue_tables table_row ON table_row.venue_id=venue_row.id AND table_row.active
            WHERE event_venue_row.event_id=$1 AND event_venue_row.venue_id=$2 AND table_row.id=$3
              AND table_row.id=ANY($4::uuid[])
            FOR UPDATE OF table_row`, [event, venue, table, normalizeAvailableTableIds(current.rules_snapshot?.availableTableIds)]
        );
        if (!lockedTable.rows[0]) throw new LeagueStoreError(404, "Choose a table explicitly made available to this event at a verified venue.");
        const tableOverlap = await client.query(
          `SELECT 1 FROM tournament_table_assignments
            WHERE venue_table_id=$1 AND status='reserved' AND starts_at<$3 AND $2<ends_at LIMIT 1`, [table, start, end]
        );
        if (tableOverlap.rows[0]) throw new LeagueStoreError(409, "The physical table is already reserved during this time.");
        const result = await client.query(
          `INSERT INTO tournament_table_assignments(event_id,match_id,venue_id,venue_table_id,starts_at,ends_at,assigned_by)
           VALUES($1,$2,$3,$4,$5,$6,$7)
           RETURNING id,event_id,match_id,venue_id,venue_table_id,starts_at,ends_at,status,assigned_at`,
          [event, match, venue, table, start, end, actor]
        );
        return result.rows[0];
      });
    },

    async allocateEventMatchTable(actorId, eventId, { matchId, startsAt, endsAt } = {}) {
      const actor = cleanActor(actorId), event = cleanId(eventId, "event ID"), match = cleanId(matchId, "match ID");
      let interval;
      try { interval = normalizeQueuedMatchInterval(startsAt, endsAt); }
      catch (error) { invalid(error.message); }
      const start = interval.startsAt, end = interval.endsAt;
      if (Date.parse(end) <= Date.parse(start)) invalid("The table booking must end after it starts.");
      return transact(database, actor, async (client) => {
        const current = await requireEvent(client, event, true);
        await requirePermission(client, event, actor, "manage_tables");
        if (["completed", "cancelled"].includes(current.status)) throw new LeagueStoreError(409, "A completed or cancelled event cannot schedule a match.");
        const matchResult = await client.query(
          `SELECT match_row.id,match_row.status,match_row.started_at,match_row.scheduled_at,
                  fixture_row.id AS fixture_id,fixture_row.draw_kind,draw_row.status AS draw_status
             FROM matches match_row
             JOIN tournament_event_draw_fixtures fixture_row ON fixture_row.match_id=match_row.id
             JOIN tournament_event_draws draw_row ON draw_row.id=fixture_row.draw_id
            WHERE match_row.id=$1 AND match_row.tournament_event_id=$2
              AND match_row.match_type='tournament_flyer' AND draw_row.event_id=$2
            FOR UPDATE OF match_row`, [match, event]
        );
        const savedMatch = matchResult.rows[0];
        if (!savedMatch || savedMatch.draw_status !== "confirmed" || !["main", "plate"].includes(savedMatch.draw_kind)) {
          throw new LeagueStoreError(404, "A confirmed event fixture match could not be found.");
        }
        if (savedMatch.status !== "scheduled" || savedMatch.started_at) {
          throw new LeagueStoreError(409, "Only an unstarted scheduled event match can be assigned a table.");
        }
        const previousAssignment = await client.query(
          `SELECT assignment_row.id,assignment_row.event_id,assignment_row.match_id,assignment_row.venue_id,
                  assignment_row.venue_table_id,table_row.table_number,assignment_row.starts_at,assignment_row.ends_at,
                  assignment_row.status,assignment_row.assigned_at
             FROM tournament_table_assignments assignment_row
             JOIN venue_tables table_row ON table_row.id=assignment_row.venue_table_id
            WHERE assignment_row.event_id=$1 AND assignment_row.match_id=$2 AND assignment_row.status='reserved'
            FOR UPDATE OF assignment_row`, [event, match]
        );
        if (previousAssignment.rows[0]) {
          const existing = previousAssignment.rows[0];
          if (new Date(existing.starts_at).valueOf() !== Date.parse(start) || new Date(existing.ends_at).valueOf() !== Date.parse(end)) {
            throw new LeagueStoreError(409, "This match already has a different active table assignment.");
          }
          return { ...existing, reused: true };
        }
        const queuedResult = await client.query(
          `SELECT id,event_id,match_id,priority,requested_starts_at,requested_ends_at,requested_by,
                  queue_reason,status,created_at
             FROM tournament_event_match_queue
            WHERE event_id=$1 AND match_id=$2 AND status='queued'
            FOR UPDATE`, [event, match]
        );
        const queued = queuedResult.rows[0] ?? null;
        if (queued && (new Date(queued.requested_starts_at).valueOf() !== Date.parse(start) ||
                       new Date(queued.requested_ends_at).valueOf() !== Date.parse(end))) {
          throw new LeagueStoreError(409, "This match is already queued for a different time interval.");
        }
        const enqueue = async (reason) => {
          if (queued) return { ...queued, status: "queued", allocationMode: "queued", reused: true };
          const insertedQueue = await client.query(
            `INSERT INTO tournament_event_match_queue(
               event_id,match_id,priority,requested_starts_at,requested_ends_at,requested_by,
               queue_reason,last_changed_by,last_change_reason
             ) VALUES($1,$2,100,$3,$4,$5,$6,$5,$6)
             RETURNING id,event_id,match_id,priority,requested_starts_at,requested_ends_at,
                       requested_by,queue_reason,status,created_at`,
            [event, match, start, end, actor, reason]
          );
          return { ...insertedQueue.rows[0], allocationMode: "queued", reused: false };
        };
        if (savedMatch.scheduled_at && new Date(savedMatch.scheduled_at).valueOf() !== Date.parse(start)) {
          throw new LeagueStoreError(409, "The requested start time differs from the saved fixture schedule.");
        }
        const participantState = await lockEventMatchParticipants(client, match, { guestEventEntrantsEnabled });
        if (!hasSchedulableEventMatchIdentities(participantState)) {
          throw new LeagueStoreError(409, "Automatic allocation requires two distinct saved Flyer entrants.");
        }
        await assertNoAssignedPlayerOverlap(client, match, participantState.players, start, end, participantState.guestEntryIds);
        const lastUsed = await client.query(
          `SELECT DISTINCT ON (participant_row.user_id) participant_row.user_id,assignment_row.venue_table_id
             FROM tournament_table_assignments assignment_row
             JOIN matches prior_match ON prior_match.id=assignment_row.match_id
             JOIN match_participants participant_row ON participant_row.match_id=prior_match.id
            WHERE assignment_row.event_id=$1 AND assignment_row.match_id<>$2
              AND assignment_row.starts_at<$3 AND prior_match.started_at IS NOT NULL
              AND participant_row.user_id=ANY($4::text[])
            ORDER BY participant_row.user_id,prior_match.started_at DESC,assignment_row.starts_at DESC,
                     assignment_row.assigned_at DESC,assignment_row.id DESC`,
          [event, match, start, participantState.players]
        );
        const lastUsedTableIds = new Set(lastUsed.rows.map((row) => row.venue_table_id));
        if (participantState.guestEntryIds.length) {
          const guestLastUsed = await client.query(
            `SELECT DISTINCT ON (side_row.entry_id) side_row.entry_id,assignment_row.venue_table_id
               FROM tournament_table_assignments assignment_row
               JOIN matches prior_match ON prior_match.id=assignment_row.match_id
               JOIN match_event_entry_sides side_row ON side_row.match_id=prior_match.id
               JOIN competition_entries entry_row ON entry_row.id=side_row.entry_id
              WHERE assignment_row.event_id=$1 AND assignment_row.match_id<>$2
                AND assignment_row.starts_at<$3 AND prior_match.started_at IS NOT NULL
                AND entry_row.event_entrant_identity_kind='guest' AND side_row.entry_id=ANY($4::uuid[])
              ORDER BY side_row.entry_id,prior_match.started_at DESC,assignment_row.starts_at DESC,
                       assignment_row.assigned_at DESC,assignment_row.id DESC`,
            [event, match, start, participantState.guestEntryIds]
          );
          for (const row of guestLastUsed.rows) lastUsedTableIds.add(row.venue_table_id);
        }
        const candidateResult = await client.query(
          `SELECT event_venue_row.venue_id,venue_table_row.id AS venue_table_id,venue_table_row.table_number
             FROM tournament_event_venues event_venue_row
             JOIN venues venue_row ON venue_row.id=event_venue_row.venue_id AND venue_row.verification_status='verified'
             JOIN venue_tables venue_table_row ON venue_table_row.venue_id=venue_row.id AND venue_table_row.active
            WHERE event_venue_row.event_id=$1
              AND venue_table_row.id=ANY($5::uuid[])
              AND NOT (venue_table_row.id=ANY($2::uuid[]))
              AND NOT EXISTS (
                SELECT 1 FROM tournament_table_assignments active_assignment
                 WHERE active_assignment.venue_table_id=venue_table_row.id AND active_assignment.status='reserved'
                   AND active_assignment.starts_at<$4 AND $3<active_assignment.ends_at
              )
            ORDER BY event_venue_row.venue_id,venue_table_row.table_number,venue_table_row.id
            LIMIT 1 FOR UPDATE OF venue_table_row SKIP LOCKED`, [event, [...lastUsedTableIds], start, end,
            normalizeAvailableTableIds(current.rules_snapshot?.availableTableIds)]
        );
        const candidate = chooseRotationSafeEventTable(
          candidateResult.rows.map((row) => ({ id: row.venue_table_id, ...row })), lastUsedTableIds
        );
        if (!candidate) {
          if (!savedMatch.scheduled_at) {
            await client.query(
              "UPDATE matches SET scheduled_at=$2,updated_at=clock_timestamp() WHERE id=$1 AND status='scheduled' AND started_at IS NULL",
              [match, start]
            );
          }
          return enqueue("No compliant active table is currently available.");
        }
        await client.query("SAVEPOINT flyer_shared_reservation_attempt");
        let created;
        try {
          if (!savedMatch.scheduled_at) {
            await client.query(
              "UPDATE matches SET scheduled_at=$2,updated_at=clock_timestamp() WHERE id=$1 AND status='scheduled' AND started_at IS NULL",
              [match, start]
            );
          }
          created = await client.query(
            `INSERT INTO tournament_table_assignments(event_id,match_id,venue_id,venue_table_id,starts_at,ends_at,assigned_by)
             VALUES($1,$2,$3,$4,$5,$6,$7)
             RETURNING id,event_id,match_id,venue_id,venue_table_id,starts_at,ends_at,status,assigned_at`,
            [event, match, candidate.venue_id, candidate.venue_table_id, start, end, actor]
          );
        } catch (error) {
          await client.query("ROLLBACK TO SAVEPOINT flyer_shared_reservation_attempt");
          await client.query("RELEASE SAVEPOINT flyer_shared_reservation_attempt");
          if (error.code !== "23P01") throw error;
          return enqueue("A shared physical table or registered player is already reserved during this interval.");
        }
        await client.query("RELEASE SAVEPOINT flyer_shared_reservation_attempt");
        if (queued) {
          await client.query(
            `UPDATE tournament_event_match_queue
                SET status='promoted',promoted_assignment_id=$2,promoted_at=clock_timestamp(),
                    last_changed_by=$3,last_changed_at=clock_timestamp(),
                    last_change_reason='A compliant shared event table became available.'
              WHERE id=$1 AND status='queued'`,
            [queued.id, created.rows[0].id, actor]
          );
        }
        return { ...created.rows[0], tableNumber: candidate.table_number, allocationMode: "automatic", reused: false };
      });
    },

    async listEventMatchQueue(actorId, eventId, { status = "queued", limit = 100 } = {}) {
      const actor = cleanActor(actorId), event = cleanId(eventId, "event ID");
      if (!new Set(["queued", "promoted", "cancelled", "all"]).has(status)) invalid("Choose a supported event queue status.");
      if (!Number.isInteger(Number(limit)) || Number(limit) < 1 || Number(limit) > 200) invalid("Queue page size must be 1 to 200.");
      return transact(database, actor, async (client) => {
        await requireEvent(client, event);
        await requirePermission(client, event, actor, "manage_tables");
        const result = await client.query(
          `SELECT queue_row.id,queue_row.event_id,queue_row.match_id,queue_row.priority,
                  queue_row.requested_starts_at,queue_row.requested_ends_at,queue_row.requested_by,
                  queue_row.queue_reason,queue_row.status,queue_row.promoted_assignment_id,
                  queue_row.promoted_at,queue_row.cancelled_at,queue_row.cancellation_reason,
                  queue_row.created_at,queue_row.updated_at,
                  fixture_row.round_number,fixture_row.draw_kind,
                  coalesce(home_side.display_names,'Player 1') AS side_one_name,
                  coalesce(away_side.display_names,'Player 2') AS side_two_name
             FROM tournament_event_match_queue queue_row
             JOIN matches match_row ON match_row.id=queue_row.match_id AND match_row.tournament_event_id=queue_row.event_id
             JOIN tournament_event_draw_fixtures fixture_row ON fixture_row.match_id=match_row.id
             LEFT JOIN LATERAL (
               SELECT string_agg(coalesce(profile.display_name,account.name),' & ' ORDER BY participant.user_id) AS display_names
                 FROM match_participants participant JOIN "user" account ON account.id=participant.user_id
                 LEFT JOIN player_profiles profile ON profile.user_id=participant.user_id
                WHERE participant.match_id=match_row.id AND participant.side=1
             ) home_side ON true
             LEFT JOIN LATERAL (
               SELECT string_agg(coalesce(profile.display_name,account.name),' & ' ORDER BY participant.user_id) AS display_names
                 FROM match_participants participant JOIN "user" account ON account.id=participant.user_id
                 LEFT JOIN player_profiles profile ON profile.user_id=participant.user_id
                WHERE participant.match_id=match_row.id AND participant.side=2
             ) away_side ON true
            WHERE queue_row.event_id=$1 AND ($2='all' OR queue_row.status=$2)
            ORDER BY CASE WHEN queue_row.status='queued' THEN 0 ELSE 1 END,queue_row.priority,
                     queue_row.created_at,queue_row.id LIMIT $3`, [event, status, Number(limit)]
        );
        return result.rows;
      });
    },

    async changeEventMatchQueuePriority(actorId, eventId, queueId, priorityValue, reasonValue) {
      const actor = cleanActor(actorId), event = cleanId(eventId, "event ID"), queue = cleanId(queueId, "queue item ID");
      let priority, reason;
      try {
        priority = normalizeEventQueuePriority(priorityValue, { fallback: null });
        reason = normalizeEventQueueReason(reasonValue);
      } catch (error) { invalid(error.message); }
      return transact(database, actor, async (client) => {
        await requireEvent(client, event, true);
        await requirePermission(client, event, actor, "manage_tables");
        const result = await client.query(
          `UPDATE tournament_event_match_queue
              SET priority=$3,last_changed_by=$4,last_change_reason=$5,last_changed_at=clock_timestamp()
            WHERE id=$1 AND event_id=$2 AND status='queued'
            RETURNING id,event_id,match_id,priority,requested_starts_at,requested_ends_at,status,created_at,updated_at`,
          [queue, event, priority, actor, reason]
        );
        if (!result.rows[0]) throw new LeagueStoreError(404, "No active queued event match was found.");
        return result.rows[0];
      });
    },

    async cancelEventMatchQueue(actorId, eventId, queueId, reasonValue) {
      const actor = cleanActor(actorId), event = cleanId(eventId, "event ID"), queue = cleanId(queueId, "queue item ID");
      let reason;
      try { reason = normalizeEventQueueReason(reasonValue); } catch (error) { invalid(error.message); }
      return transact(database, actor, async (client) => {
        await requireEvent(client, event, true);
        await requirePermission(client, event, actor, "manage_tables");
        const result = await client.query(
          `UPDATE tournament_event_match_queue
              SET status='cancelled',cancelled_by=$3,cancelled_at=clock_timestamp(),cancellation_reason=$4,
                  last_changed_by=$3,last_changed_at=clock_timestamp(),last_change_reason=$4
            WHERE id=$1 AND event_id=$2 AND status='queued'
            RETURNING id,event_id,match_id,priority,status,cancelled_at,cancellation_reason`,
          [queue, event, actor, reason]
        );
        if (!result.rows[0]) throw new LeagueStoreError(404, "No active queued event match was found.");
        return result.rows[0];
      });
    },

    async promoteAvailableEventMatchQueue(eventId, actorId, { limit = 20 } = {}) {
      const actor = cleanActor(actorId), event = cleanId(eventId, "event ID");
      if (!Number.isInteger(Number(limit)) || Number(limit) < 1 || Number(limit) > 100) invalid("Queue promotion limit must be 1 to 100.");
      const queued = await transact(database, actor, async (client) => {
        const visibleEvent = await client.query("SELECT id FROM tournament_events WHERE id=$1", [event]);
        if (!visibleEvent.rows[0]) throw new LeagueStoreError(404, "This Tournament or Flyer could not be found.");
        await requirePermission(client, event, actor, "manage_tables");
        const result = await client.query(
          `SELECT id,match_id,requested_starts_at,requested_ends_at
             FROM tournament_event_match_queue WHERE event_id=$1 AND status='queued'
            ORDER BY priority,created_at,id LIMIT $2`, [event, Number(limit)]
        );
        return result.rows;
      }, { readOnly: true });
      return promoteEventQueueCandidates(queued, (item) =>
        this.allocateEventMatchTable(actor, event, {
            matchId: item.match_id, startsAt: item.requested_starts_at, endsAt: item.requested_ends_at
          })
      );
    },

    async releaseEventTable(actorId, eventId, assignmentId, reason) {
      const actor = cleanActor(actorId), event = cleanId(eventId, "event ID"), assignment = cleanId(assignmentId, "table assignment ID");
      const why = cleanText(reason, "Release reason", 500, { required: true });
      if (why.length < 10) invalid("Give a release reason of at least 10 characters.");
      return transact(database, actor, async (client) => {
        await requireEvent(client, event, true);
        await requirePermission(client, event, actor, "manage_tables");
        const result = await client.query(
          `UPDATE tournament_table_assignments SET status='released',released_by=$3,released_at=clock_timestamp(),release_reason=$4
           WHERE id=$1 AND event_id=$2 AND status='reserved'
           RETURNING id,event_id,match_id,venue_id,venue_table_id,starts_at,ends_at,status,released_at,release_reason`,
          [assignment, event, actor, why]
        );
        if (!result.rows[0]) throw new LeagueStoreError(404, "No active table assignment was found.");
        return result.rows[0];
      });
    },

    async listEventTableAssignments(actorId, eventId) {
      const actor = cleanActor(actorId), event = cleanId(eventId, "event ID");
      return transact(database, actor, async (client) => {
        await requireEvent(client, event, "readOnly");
        await requirePermission(client, event, actor, "manage_tables");
        const result = await client.query(
          `SELECT a.id,a.event_id,a.match_id,a.venue_id,v.name AS venue_name,
             a.venue_table_id,t.table_number,${textPhysicalTableIdentitiesEnabled ? "t.table_label" : "NULL::varchar"} AS table_label,
             a.starts_at,a.ends_at,a.status,a.assigned_at,a.released_at,a.release_reason
           FROM tournament_table_assignments a JOIN venues v ON v.id=a.venue_id JOIN venue_tables t ON t.id=a.venue_table_id
           WHERE a.event_id=$1 ORDER BY a.starts_at,a.id`, [event]
        );
        return result.rows;
      }, { readOnly: true });
    },

    async listEventTableInventory(actorId,eventId) {
      const actor=cleanActor(actorId),event=cleanId(eventId,"event ID");
      return transact(database,actor,async(client)=>{
        const current=await requireEvent(client, event, "readOnly");
        await requirePermission(client,event,actor,"manage_tables");
        const result=await client.query(
          `SELECT event_venue_row.venue_id,venue_row.name AS venue_name,
                  table_row.id AS venue_table_id,table_row.table_number,
                  ${textPhysicalTableIdentitiesEnabled ? "table_row.table_label" : "NULL::varchar"} AS table_label,
                  (table_row.id=ANY($2::uuid[])) AS available_for_event
             FROM tournament_event_venues event_venue_row
             JOIN venues venue_row ON venue_row.id=event_venue_row.venue_id AND venue_row.verification_status='verified'
             JOIN venue_tables table_row ON table_row.venue_id=venue_row.id AND table_row.active
            WHERE event_venue_row.event_id=$1
            ORDER BY lower(venue_row.name),(table_row.table_number IS NULL),table_row.table_number,
                     lower(coalesce(${textPhysicalTableIdentitiesEnabled ? "table_row.table_label" : "NULL::varchar"},'')),table_row.id`,
          [event, normalizeAvailableTableIds(current.rules_snapshot?.availableTableIds)]
        );
        return result.rows;
      },{readOnly:true});
    },

    async moveEventTable(actorId,eventId,assignmentId,{venueId,venueTableId,reason}={}) {
      const actor=cleanActor(actorId),event=cleanId(eventId,"event ID"),assignment=cleanId(assignmentId,"table assignment ID");
      const venue=cleanId(venueId,"venue ID"),table=cleanId(venueTableId,"table ID");
      const why=cleanText(reason,"Table movement reason",400,{required:true});
      if(why.length<10) invalid("Give a table-movement reason of at least 10 characters.");
      return transact(database,actor,async(client)=>{
        const currentEvent=await requireEvent(client,event,true);
        await requirePermission(client,event,actor,"manage_tables");
        if(["completed","cancelled"].includes(currentEvent.status)) throw new LeagueStoreError(409,"A completed or cancelled event cannot move a table assignment.");
        const current=await client.query(
          `SELECT assignment_row.id,assignment_row.event_id,assignment_row.match_id,assignment_row.venue_id,
                  assignment_row.venue_table_id,assignment_row.starts_at,assignment_row.ends_at,assignment_row.status,
                  match_row.status AS match_status,match_row.started_at,match_row.scheduled_at,
                  table_row.table_number,${textPhysicalTableIdentitiesEnabled ? "table_row.table_label" : "NULL::varchar"} AS table_label,
                  venue_row.name AS venue_name
             FROM tournament_table_assignments assignment_row
             JOIN matches match_row ON match_row.id=assignment_row.match_id AND match_row.tournament_event_id=assignment_row.event_id
             JOIN tournament_event_draw_fixtures fixture_row ON fixture_row.match_id=match_row.id
             JOIN tournament_event_draws draw_row ON draw_row.id=fixture_row.draw_id AND draw_row.event_id=assignment_row.event_id
             JOIN venue_tables table_row ON table_row.id=assignment_row.venue_table_id
             JOIN venues venue_row ON venue_row.id=assignment_row.venue_id
            WHERE assignment_row.id=$1 AND assignment_row.event_id=$2 AND assignment_row.status='reserved'
              AND fixture_row.draw_kind IN ('main','plate') AND draw_row.status='confirmed'
            FOR UPDATE OF assignment_row,match_row`,[assignment,event]
        );
        const existing=current.rows[0];
        if(!existing) throw new LeagueStoreError(404,"No active confirmed event-fixture table assignment was found.");
        if(existing.match_status!=="scheduled"||existing.started_at||!existing.scheduled_at
            ||new Date(existing.scheduled_at).valueOf()!==new Date(existing.starts_at).valueOf()) {
          throw new LeagueStoreError(409,"Only an unstarted, scheduled event fixture can move to another table.");
        }
        if(existing.venue_id===venue&&existing.venue_table_id===table) return {...existing,reused:true};
        const participantState=await lockEventMatchParticipants(client,existing.match_id,{guestEventEntrantsEnabled});
        if(!hasSchedulableEventMatchIdentities(participantState)) {
          throw new LeagueStoreError(409,"A table movement requires two distinct saved Flyer entrants.");
        }
        await assertNoAssignedPlayerOverlap(client,existing.match_id,participantState.players,existing.starts_at,existing.ends_at,
          participantState.guestEntryIds);
        const lockedTable=await client.query(
          `SELECT table_row.id FROM tournament_event_venues event_venue_row
             JOIN venues venue_row ON venue_row.id=event_venue_row.venue_id AND venue_row.verification_status='verified'
             JOIN venue_tables table_row ON table_row.venue_id=venue_row.id AND table_row.active
            WHERE event_venue_row.event_id=$1 AND event_venue_row.venue_id=$2 AND table_row.id=$3
              AND table_row.id=ANY($4::uuid[])
            FOR UPDATE OF table_row`,[event,venue,table,
            normalizeAvailableTableIds(currentEvent.rules_snapshot?.availableTableIds)]
        );
        if(!lockedTable.rows[0]) throw new LeagueStoreError(404,"The selected table has not been made available to this event.");
        const overlap=await client.query(
          `SELECT 1 FROM tournament_table_assignments
            WHERE venue_table_id=$1 AND status='reserved' AND id<>$2
              AND starts_at<$4 AND $3<ends_at LIMIT 1`,[table,assignment,existing.starts_at,existing.ends_at]
        );
        if(overlap.rows[0]) throw new LeagueStoreError(409,"The selected physical table is already reserved during this match.");
        const released=await client.query(
          `UPDATE tournament_table_assignments
              SET status='released',released_by=$3,released_at=clock_timestamp(),release_reason=$4
            WHERE id=$1 AND event_id=$2 AND status='reserved' RETURNING id`,
          [assignment,event,actor,`Manual table move: ${why}`]
        );
        if(released.rowCount!==1) throw new LeagueStoreError(409,"The table assignment changed before the movement could be saved.");
        const inserted=await client.query(
          `INSERT INTO tournament_table_assignments(event_id,match_id,venue_id,venue_table_id,starts_at,ends_at,assigned_by)
           VALUES($1,$2,$3,$4,$5,$6,$7)
           RETURNING id,event_id,match_id,venue_id,venue_table_id,starts_at,ends_at,status,assigned_at`,
          [event,existing.match_id,venue,table,existing.starts_at,existing.ends_at,actor]
        );
        return {...inserted.rows[0],previousAssignmentId:assignment,allocationMode:"manual-move",reused:false};
      });
    },

    async createEvent(actorId, details) {
      const actor = cleanActor(actorId);
      const name = cleanText(details.name, "Event name", 160, { required: true });
      const description = cleanText(details.description, "Description", 2000);
      const eventKind = details.eventKind;
      const competitionType = details.competitionType;
      if (!EVENT_KINDS.has(eventKind)) invalid("Choose Tournament or Flyer.");
      if (!COMPETITION_TYPES.has(competitionType)) invalid("Choose Singles, Doubles or Teams.");
      let eventMode;
      try { eventMode = normalizeShadowFlyerMode(details.eventMode, { enabled: shadowFlyerModeEnabled, eventKind, competitionType }); }
      catch (error) { invalid(error.message); }
      const startsAt = validDate(details.startsAt, "start date");
      const endsAt = validDate(details.endsAt, "end date");
      const registrationDeadline = validDate(details.registrationDeadline, "registration deadline");
      const capacity = details.capacity == null ? null : Number(details.capacity);
      if (capacity !== null && (!Number.isSafeInteger(capacity) || capacity < 1 || capacity > 10000)) invalid("Capacity must be a whole number from 1 to 10,000.");
      try { validateFlyerCapacityConfiguration({ eventKind, competitionType, capacity }); }
      catch (error) { invalid(error.message); }
      const venueId = details.venueId == null || details.venueId === "" ? null : cleanId(details.venueId, "venue ID");
      let venue = cleanText(details.venue, "Venue", 160);
      const rules = validatedRulesSnapshot(details.rulesSnapshot, competitionType, {
        catalog: rulesetCatalog, defaultEntryFeePence: eventKind === "flyer"
      });
      const selectedTableIds = rules.availableTableIds;
      const tableAvailabilityReason = cleanText(details.tableAvailabilityReason, "Table availability reason", 1000);
      if (selectedTableIds.length && !venueId) invalid("Select a verified venue before choosing event tables.");
      if (selectedTableIds.length && (!tableAvailabilityReason || tableAvailabilityReason.length < 10)) {
        invalid("Give a table availability reason of at least 10 characters.");
      }
      const serializedRules = JSON.stringify(rules);
      if (startsAt && endsAt && Date.parse(endsAt) < Date.parse(startsAt)) invalid("The event end must not be before it starts.");
      if (registrationDeadline && startsAt && Date.parse(registrationDeadline) > Date.parse(startsAt)) invalid("Registration must close by the event start.");
      return transact(database, actor, async (client) => {
        if (venueId) {
          const selectedVenue = await client.query(
            "SELECT id,name FROM venues WHERE id=$1 AND verification_status='verified' FOR KEY SHARE", [venueId]
          );
          if (!selectedVenue.rows[0]) throw new LeagueStoreError(404, "Choose a currently verified venue.");
          venue = selectedVenue.rows[0].name;
        }
        if (selectedTableIds.length) {
          const selectedTables = await client.query(
            `SELECT id FROM venue_tables
              WHERE venue_id=$1 AND id=ANY($2::uuid[]) AND active=true
              ORDER BY id FOR UPDATE`, [venueId, selectedTableIds]
          );
          if (selectedTables.rows.length !== selectedTableIds.length) {
            throw new LeagueStoreError(409, "One or more selected tables are no longer active at the selected venue. Refresh the inventory before saving.");
          }
          await client.query("SELECT set_config('breakdish.event_table_availability_reason',$1,true)", [tableAvailabilityReason]);
        }
        const result = await client.query(shadowFlyerModeEnabled
          ? `INSERT INTO tournament_events(name,description,venue,starts_at,created_by,event_kind,competition_type,event_mode,
               publication_status,registration_status,ends_at,registration_deadline,capacity,rules_snapshot)
             VALUES($1,$2,$3,$4,$5,$6,$7,$8,'unpublished','closed',$9,$10,$11,$12::jsonb)
             RETURNING *`
          : `INSERT INTO tournament_events(name,description,venue,starts_at,created_by,event_kind,competition_type,
               publication_status,registration_status,ends_at,registration_deadline,capacity,rules_snapshot)
             VALUES($1,$2,$3,$4,$5,$6,$7,'unpublished','closed',$8,$9,$10,$11::jsonb)
             RETURNING *`,
          shadowFlyerModeEnabled
            ? [name,description,venue,startsAt,actor,eventKind,competitionType,eventMode,endsAt,registrationDeadline,capacity,serializedRules]
            : [name,description,venue,startsAt,actor,eventKind,competitionType,endsAt,registrationDeadline,capacity,serializedRules]
        );
        if (venueId) {
          const permission = await client.query(
            "SELECT breakdish_event_has_permission($1,$2,'manage_tables') AS permitted", [result.rows[0].id, actor]
          );
          if (permission.rows[0]?.permitted !== true) {
            throw new LeagueStoreError(403, "You are not authorised to add a verified venue to this event.");
          }
          await client.query(
            `INSERT INTO tournament_event_venues(event_id,venue_id,added_by)
             VALUES($1,$2,$3)`, [result.rows[0].id, venueId, actor]
          );
        }
        if (selectedTableIds.length) {
          await client.query(
            `INSERT INTO tournament_event_audit(event_id,actor_user_id,action,entity_type,reason,details)
             VALUES($1,$2,'event_table_availability_changed','physical_table_selection',$3,$4::jsonb)`,
            [result.rows[0].id, actor, tableAvailabilityReason,
              JSON.stringify({ venueId, availableTableIds: selectedTableIds })]
          );
        }
        // Migration 021 grants the immutable database creator event-scoped
        // authority through created_by. Do not forge an assignment: the
        // assignment audit remains reserved for authorized Super Admin acts.
        return mapManagedEvent(result.rows[0], { canManageEvent: true });
      });
    },

    async listVisibleEvents(actorId = null) {
      const actor = actorId == null ? null : cleanActor(actorId);
      let failureStage = "database-connect";
      try {
        return await transact(database, actor, async (client) => {
          const result = await client.query(
            `SELECT e.*,
               (e.created_by=$1 OR breakdish_event_has_permission(e.id,$1,'manage_event')) AS can_manage_event,
               (e.created_by=$1 OR breakdish_event_has_permission(e.id,$1,'manage_entries')) AS can_manage_entries,
               (e.created_by=$1 OR breakdish_event_has_permission(e.id,$1,'manage_draw')) AS can_manage_draw,
               (e.created_by=$1 OR breakdish_event_has_permission(e.id,$1,'manage_tables')) AS can_manage_tables,
               (e.created_by=$1 OR breakdish_event_has_permission(e.id,$1,'manage_publication')) AS can_manage_publication,
               (e.created_by=$1 OR breakdish_event_has_permission(e.id,$1,'manage_disputes')) AS can_manage_disputes,
               (e.created_by=$1 OR EXISTS (SELECT 1 FROM platform_roles pr
                 WHERE pr.user_id=$1 AND pr.role='super_admin')) AS can_manage_event_administrators,
               CASE WHEN e.created_by=$1 OR breakdish_event_has_permission(e.id,$1,'manage_entries')
                 THEN (SELECT count(*)::integer FROM competition_entries ce
                       WHERE ce.tournament_event_id=e.id AND ce.status='pending') END AS pending_entry_count,
               CASE WHEN e.created_by=$1 OR breakdish_event_has_permission(e.id,$1,'manage_draw')
                 THEN (SELECT count(*)::integer FROM tournament_event_draws d
                       WHERE d.event_id=e.id AND d.status='draft'
                         AND d.version=(SELECT max(latest.version) FROM tournament_event_draws latest WHERE latest.event_id=e.id))
                 END AS draft_draw_count,
               CASE WHEN e.created_by=$1 OR breakdish_event_has_permission(e.id,$1,'manage_draw') OR
                    breakdish_event_has_permission(e.id,$1,'manage_disputes')
                 THEN (SELECT count(*)::integer FROM matches m
                       WHERE m.tournament_event_id=e.id AND m.status IN ('awaiting_confirmation','disputed'))
                 END AS result_review_count
             FROM tournament_events e
             WHERE ((e.status <> 'cancelled' AND e.publication_status='published') OR
               ($1 IS NOT NULL AND (e.created_by=$1 OR breakdish_event_has_permission(e.id,$1,'view_private') OR
                 breakdish_event_has_permission(e.id,$1,'manage_event') OR
                 breakdish_event_has_permission(e.id,$1,'manage_entries') OR
                 breakdish_event_has_permission(e.id,$1,'manage_draw') OR
                 breakdish_event_has_permission(e.id,$1,'manage_tables') OR
                 breakdish_event_has_permission(e.id,$1,'manage_publication') OR
                 breakdish_event_has_permission(e.id,$1,'manage_disputes') OR
                 EXISTS (SELECT 1 FROM competition_entry_participants ep WHERE ep.tournament_event_id=e.id AND ep.user_id=$1) OR
                 EXISTS (SELECT 1 FROM competition_entries ce JOIN tournament_event_team_members tm ON tm.event_team_id=ce.event_team_id
                   WHERE ce.tournament_event_id=e.id AND tm.user_id=$1))))
               ${shadowFlyerModeEnabled ? `AND (e.event_mode='official' OR (e.event_mode='shadow_test' AND $1 IS NOT NULL AND (e.created_by=$1 OR
                 breakdish_event_has_permission(e.id,$1,'view_private') OR breakdish_event_has_permission(e.id,$1,'manage_event'))))` : ""}
             ORDER BY e.starts_at NULLS LAST,e.created_at DESC LIMIT 200`, [actor]
          );
          return result.rows.map((row) => mapEvent(row, {
            privateView: Boolean(actor), includeOutstandingActions: true
          }));
        }, { readOnly: true, onStage: (stage) => { failureStage = stage; } });
      } catch (error) {
        try {
          diagnosticLogger(JSON.stringify({
            event: "tournament-public-event-list-failed",
            stage: failureStage,
            category: safeDatabaseErrorCategory(error),
            sqlState: safeDatabaseSqlState(error)
          }));
        } catch { /* Diagnostics must never replace the original application error. */ }
        throw error;
      }
    },

    async getEvent(actorId, eventId) {
      const actor = actorId == null ? null : cleanActor(actorId);
      const event = cleanId(eventId, "event ID");
      return transact(database, actor, async (client) => {
        const result = await client.query(
          `SELECT e.*,
             (e.created_by=$2 OR breakdish_event_has_permission(e.id,$2,'manage_event')) AS can_manage_event,
             (e.created_by=$2 OR breakdish_event_has_permission(e.id,$2,'manage_entries')) AS can_manage_entries,
             (e.created_by=$2 OR breakdish_event_has_permission(e.id,$2,'manage_draw')) AS can_manage_draw,
             (e.created_by=$2 OR breakdish_event_has_permission(e.id,$2,'manage_tables')) AS can_manage_tables,
             (e.created_by=$2 OR breakdish_event_has_permission(e.id,$2,'manage_publication')) AS can_manage_publication,
             (e.created_by=$2 OR breakdish_event_has_permission(e.id,$2,'manage_disputes')) AS can_manage_disputes,
             (e.created_by=$2 OR EXISTS (SELECT 1 FROM platform_roles pr
               WHERE pr.user_id=$2 AND pr.role='super_admin')) AS can_manage_event_administrators
           FROM tournament_events e WHERE e.id=$1 AND ((e.publication_status='published' AND e.status <> 'cancelled')
             OR ($2::text IS NOT NULL AND (
               e.created_by=$2 OR breakdish_event_has_permission(e.id,$2,'view_private') OR
               breakdish_event_has_permission(e.id,$2,'manage_event') OR
               breakdish_event_has_permission(e.id,$2,'manage_entries') OR
               breakdish_event_has_permission(e.id,$2,'manage_draw') OR
               breakdish_event_has_permission(e.id,$2,'manage_tables') OR
               breakdish_event_has_permission(e.id,$2,'manage_publication') OR
               breakdish_event_has_permission(e.id,$2,'manage_disputes') OR
               EXISTS (SELECT 1 FROM competition_entry_participants ep WHERE ep.tournament_event_id=e.id AND ep.user_id=$2) OR
               EXISTS (SELECT 1 FROM competition_entries ce JOIN tournament_event_team_members tm ON tm.event_team_id=ce.event_team_id
                 WHERE ce.tournament_event_id=e.id AND tm.user_id=$2))))
             ${shadowFlyerModeEnabled ? `AND (e.event_mode='official' OR (e.event_mode='shadow_test' AND $2 IS NOT NULL AND (e.created_by=$2 OR
               breakdish_event_has_permission(e.id,$2,'view_private') OR breakdish_event_has_permission(e.id,$2,'manage_event'))))` : ""}`, [event,actor]
        );
        if (!result.rows[0]) throw new LeagueStoreError(404, "This event could not be found.");
        return mapEvent(result.rows[0], { privateView: Boolean(actor) });
      }, { readOnly: true });
    },

    async updateEvent(actorId, eventId, updates) {
      const actor = cleanActor(actorId); const event = cleanId(eventId,"event ID");
      const allowed = new Set(["name","description","venue","venueId","startsAt","endsAt","registrationDeadline","capacity","rulesSnapshot","eventKind","competitionType","tableAvailabilityReason"]);
      const keys = Object.keys(updates || {});
      if (!keys.length || keys.some((key) => !allowed.has(key))) invalid("Provide only editable event details.");
      return transact(database, actor, async (client) => {
        const current = await requireEvent(client,event,true);
        await requirePermission(client,event,actor,"manage_event");
        const values = {
          name: current.name, description: current.description, venue: current.venue,
          startsAt: current.starts_at, endsAt: current.ends_at,
          registrationDeadline: current.registration_deadline, capacity: current.capacity,
          rulesSnapshot: current.rules_snapshot, eventKind: current.event_kind, competitionType: current.competition_type
        };
        if ("eventKind" in updates) {
          if (!EVENT_KINDS.has(updates.eventKind)) invalid("Choose Tournament or Flyer.");
          values.eventKind = updates.eventKind;
        }
        if ("competitionType" in updates) {
          if (!COMPETITION_TYPES.has(updates.competitionType)) invalid("Choose Singles, Doubles or Teams.");
          values.competitionType = updates.competitionType;
        }
        if ("name" in updates) values.name = cleanText(updates.name,"Event name",160,{required:true});
        if ("description" in updates) values.description = cleanText(updates.description,"Description",2000);
        if ("venue" in updates) values.venue = cleanText(updates.venue,"Venue",160);
        let selectedVenueId = null;
        if ("venueId" in updates && updates.venueId != null && updates.venueId !== "") {
          selectedVenueId = cleanId(updates.venueId, "venue ID");
          const selectedVenue = await client.query(
            "SELECT id,name FROM venues WHERE id=$1 AND verification_status='verified' FOR KEY SHARE", [selectedVenueId]
          );
          if (!selectedVenue.rows[0]) throw new LeagueStoreError(404, "Choose a currently verified venue.");
          await requirePermission(client, event, actor, "manage_tables");
          values.venue = selectedVenue.rows[0].name;
        }
        if ("startsAt" in updates) values.startsAt = validDate(updates.startsAt,"start date");
        if ("endsAt" in updates) values.endsAt = validDate(updates.endsAt,"end date");
        if ("registrationDeadline" in updates) values.registrationDeadline = validDate(updates.registrationDeadline,"registration deadline");
        if ("capacity" in updates) {
          if(current.status!=="draft") {
            throw new LeagueStoreError(409,"Event capacity cannot be changed after the event starts. Preserve its historical configuration.");
          }
          const value = updates.capacity == null ? null : Number(updates.capacity);
          if (value !== null && (!Number.isSafeInteger(value) || value < 1 || value > 10000)) invalid("Capacity must be a whole number from 1 to 10,000.");
          values.capacity = value;
        }
        if ("eventKind" in updates || "competitionType" in updates) {
          if (values.eventKind !== current.event_kind || values.competitionType !== current.competition_type) {
            if (current.status !== "draft" || current.publication_status !== "unpublished") {
              throw new LeagueStoreError(409,"An event's product type or format cannot be changed after publication or start.");
            }
            const existingEntries=await client.query("SELECT 1 FROM competition_entries WHERE tournament_event_id=$1 LIMIT 1",[event]);
            const existingDraw=await client.query("SELECT 1 FROM tournament_event_draws WHERE event_id=$1 LIMIT 1",[event]);
            if (existingEntries.rows[0] || existingDraw.rows[0]) {
              throw new LeagueStoreError(409,"An event with entrants or a draw cannot be silently converted. Preserve its history and use an authorised reviewed transition.");
            }
          }
        }
        if ("eventKind" in updates || "competitionType" in updates || "capacity" in updates) {
          const nextEvent={
            ...current,
            event_kind:values.eventKind??current.event_kind,
            competition_type:values.competitionType??current.competition_type,
            capacity:values.capacity
          };
          try {
            validateFlyerCapacityConfiguration({
              eventKind:nextEvent.event_kind,competitionType:nextEvent.competition_type,capacity:nextEvent.capacity
            });
          } catch(error) { invalid(error.message); }
          const population=await readFlyerPopulation(client,nextEvent);
          if (population) assertFlyerPopulationFits(population,{requireConfiguredCapacity:true});
        }
        if ("rulesSnapshot" in updates) {
          values.rulesSnapshot = validatedRulesSnapshot(updates.rulesSnapshot, values.competitionType, {
            retainedRulesetReference: current.rules_snapshot?.ruleset ?? null,
            catalog: rulesetCatalog
          });
          const previousTableIds = normalizeAvailableTableIds(current.rules_snapshot?.availableTableIds);
          const nextTableIds = values.rulesSnapshot.availableTableIds;
          const tableAvailabilityChanged = !isDeepStrictEqual(previousTableIds, nextTableIds);
          let tableAvailabilityReason = null;
          if (tableAvailabilityChanged) {
            await requirePermission(client, event, actor, "manage_tables");
            tableAvailabilityReason = cleanText(updates.tableAvailabilityReason, "Table availability reason", 1000, { required: true });
            if (tableAvailabilityReason.length < 10) invalid("Give a table availability reason of at least 10 characters.");
            const linkedTables = await client.query(
              `SELECT table_row.id
                 FROM venue_tables table_row JOIN venues venue_row ON venue_row.id=table_row.venue_id
                WHERE table_row.id=ANY($2::uuid[]) AND table_row.active=true AND venue_row.verification_status='verified'
                  AND (EXISTS (SELECT 1 FROM tournament_event_venues event_venue
                                WHERE event_venue.event_id=$1 AND event_venue.venue_id=table_row.venue_id)
                       OR table_row.venue_id=$3)
                ORDER BY table_row.id FOR UPDATE OF table_row`,
              [event, nextTableIds, selectedVenueId]
            );
            if (linkedTables.rows.length !== nextTableIds.length) {
              throw new LeagueStoreError(409, "One or more selected tables are not active at a verified venue linked to this event.");
            }
            if (previousTableIds.length) {
              const stillBooked = await client.query(
                `SELECT 1 FROM tournament_table_assignments
                  WHERE event_id=$1 AND status='reserved' AND NOT (venue_table_id=ANY($2::uuid[])) LIMIT 1`,
                [event, nextTableIds]
              );
              if (stillBooked.rows[0]) {
                throw new LeagueStoreError(409, "Release or reassign active bookings before removing their tables from this event's available inventory.");
              }
            }
            await client.query("SELECT set_config('breakdish.event_table_availability_reason',$1,true)", [tableAvailabilityReason]);
          }
          const previousEntryFee = current.rules_snapshot?.entryFeePence;
          const nextEntryFee = values.rulesSnapshot.entryFeePence;
          if (previousEntryFee !== nextEntryFee &&
              (Object.hasOwn(current.rules_snapshot ?? {}, "entryFeePence") || Object.hasOwn(values.rulesSnapshot, "entryFeePence"))) {
            const existingEntry = await client.query(
              "SELECT 1 FROM competition_entries WHERE tournament_event_id=$1 LIMIT 1", [event]
            );
            if (existingEntry.rows[0]) {
              throw new LeagueStoreError(409,
                "An event entry already exists. The saved entry fee cannot be changed without an authorised, audited participant notice and resolution.");
            }
          }
          const previousRulesSnapshot = {
            ...(current.rules_snapshot ?? {}),
            availableTableIds: normalizeAvailableTableIds(current.rules_snapshot?.availableTableIds)
          };
          const rulesSnapshotChanged = !isDeepStrictEqual(values.rulesSnapshot, previousRulesSnapshot);
          if (rulesSnapshotChanged) {
            const persistedDraw = await client.query(
              "SELECT 1 FROM tournament_event_draws WHERE event_id=$1 LIMIT 1", [event]
            );
            const persistedMatch = await client.query(
              "SELECT 1 FROM matches WHERE tournament_event_id=$1 LIMIT 1", [event]
            );
            if (persistedDraw.rows[0] || persistedMatch.rows[0]) {
              throw new LeagueStoreError(409,
                "Event scoring rules cannot be changed after a draw or event match is created. Preserve the published scoring configuration and use an audited transition.");
            }
          }
          const previousRuleset = current.rules_snapshot?.ruleset;
          const nextRuleset = values.rulesSnapshot.ruleset;
          const rulesetChanged = previousRuleset?.id !== nextRuleset.id || previousRuleset?.version !== nextRuleset.version;
          const eventHasStarted = ["in_progress", "completed", "cancelled"].includes(current.status) ||
            (current.starts_at && Number.isFinite(Date.parse(current.starts_at)) && Date.parse(current.starts_at) <= Date.now());
          if (rulesetChanged && eventHasStarted) {
            throw new LeagueStoreError(409, "An event ruleset cannot be changed after the event starts; the audited participant-notification workflow is not available yet.");
          }
        }
        if (values.startsAt && values.endsAt && Date.parse(values.endsAt) < Date.parse(values.startsAt)) invalid("The event end must not be before it starts.");
        const result = await client.query(
          `UPDATE tournament_events SET name=$2,description=$3,venue=$4,starts_at=$5,ends_at=$6,
             registration_deadline=$7,capacity=$8,rules_snapshot=$9::jsonb,event_kind=$10,competition_type=$11
           WHERE id=$1 RETURNING *`,
          [event,values.name,values.description,values.venue,values.startsAt,values.endsAt,values.registrationDeadline,values.capacity,JSON.stringify(values.rulesSnapshot),values.eventKind ?? current.event_kind,values.competitionType ?? current.competition_type]
        );
        if (selectedVenueId) {
          await client.query(
            `INSERT INTO tournament_event_venues(event_id,venue_id,added_by)
             VALUES($1,$2,$3) ON CONFLICT(event_id,venue_id) DO NOTHING`, [event, selectedVenueId, actor]
          );
        }
        if ("rulesSnapshot" in updates && !isDeepStrictEqual(
          normalizeAvailableTableIds(current.rules_snapshot?.availableTableIds),
          values.rulesSnapshot.availableTableIds
        )) {
          const tableAvailabilityReason = cleanText(updates.tableAvailabilityReason, "Table availability reason", 1000, { required: true });
          await client.query(
            `INSERT INTO tournament_event_audit(event_id,actor_user_id,action,entity_type,reason,details)
             VALUES($1,$2,'event_table_availability_changed','physical_table_selection',$3,$4::jsonb)`,
            [event, actor, tableAvailabilityReason, JSON.stringify({
              previousAvailableTableIds: normalizeAvailableTableIds(current.rules_snapshot?.availableTableIds),
              availableTableIds: values.rulesSnapshot.availableTableIds
            })]
          );
        }
        return mapManagedEvent(result.rows[0], { canManageEvent: true });
      });
    },

    async listEventAdministratorCandidates(actorId,eventId,search) {
      const actor=cleanActor(actorId), event=cleanId(eventId,"event ID");
      const term=cleanText(search,"Player name search",80,{required:true});
      if(term.length<2) invalid("Enter at least two characters to find a registered account.");
      const escaped=term.replace(/[\\%_]/gu,"\\$&");
      return transact(database,actor,async(client)=>{
          const eventRow=await requireEventOwnerOrSuperAdmin(client,event,actor,{lock:false});
        const result=await client.query(
          `SELECT account.id,
                  coalesce(nullif(trim(profile.display_name),''),account.name) AS display_name
             FROM "user" AS account
             LEFT JOIN player_profiles AS profile ON profile.user_id=account.id
            WHERE account.id<>$2 AND account.id<>$3
              AND coalesce(nullif(trim(profile.display_name),''),account.name) ILIKE $1 ESCAPE '\\'
              AND NOT EXISTS (SELECT 1 FROM tournament_event_assignments active_assignment
                WHERE active_assignment.event_id=$4 AND active_assignment.user_id=account.id
                  AND active_assignment.revoked_at IS NULL)
            ORDER BY lower(coalesce(nullif(trim(profile.display_name),''),account.name)),account.id
            LIMIT 15`,[`%${escaped}%`,actor,eventRow.created_by,event]);
        return result.rows.filter(row=>typeof row.display_name==="string"&&row.display_name.trim()).map(row=>({
          id:row.id,
          displayName:row.display_name.trim(),
          accountHint:typeof row.id==="string"?row.id.slice(-6):""
        }));
      },{readOnly:true});
    },

    async listEventAdministrators(actorId,eventId) {
      const actor=cleanActor(actorId), event=cleanId(eventId,"event ID");
      return transact(database,actor,async(client)=>{
          await requireEventOwnerOrSuperAdmin(client,event,actor,{lock:false});
        const [active,history]=await Promise.all([
          client.query(
            `SELECT assignment.id,assignment.role,assignment.permissions,assignment.granted_at,
                    coalesce(nullif(trim(target_profile.display_name),''),target.name) AS display_name,
                    coalesce(nullif(trim(actor_profile.display_name),''),grantor.name) AS granted_by_name
               FROM tournament_event_assignments AS assignment
               JOIN "user" AS target ON target.id=assignment.user_id
               JOIN "user" AS grantor ON grantor.id=assignment.granted_by
               LEFT JOIN player_profiles AS target_profile ON target_profile.user_id=target.id
               LEFT JOIN player_profiles AS actor_profile ON actor_profile.user_id=grantor.id
              WHERE assignment.event_id=$1 AND assignment.revoked_at IS NULL
              ORDER BY lower(coalesce(nullif(trim(target_profile.display_name),''),target.name)),assignment.id`,[event]),
          client.query(
            `SELECT audit.action,audit.occurred_at,audit.reason,assignment.role,
                    coalesce(nullif(trim(target_profile.display_name),''),target.name) AS target_display_name,
                    coalesce(nullif(trim(actor_profile.display_name),''),actor.name) AS actor_display_name
               FROM tournament_event_audit AS audit
               JOIN tournament_event_assignments AS assignment
                 ON assignment.id=audit.entity_id AND assignment.event_id=audit.event_id
               JOIN "user" AS target ON target.id=assignment.user_id
               JOIN "user" AS actor ON actor.id=audit.actor_user_id
               LEFT JOIN player_profiles AS target_profile ON target_profile.user_id=target.id
               LEFT JOIN player_profiles AS actor_profile ON actor_profile.user_id=actor.id
              WHERE audit.event_id=$1 AND audit.entity_type='assignment'
                AND audit.action IN ('access_granted','access_revoked')
              ORDER BY audit.occurred_at DESC,audit.id DESC LIMIT 200`,[event])
        ]);
        return {
          administrators:active.rows.map(row=>({
            assignmentId:row.id,displayName:row.display_name,role:row.role,permissions:row.permissions,
            appointedAt:row.granted_at,appointedBy:row.granted_by_name
          })),
          history:history.rows.map(row=>({
            action:row.action,occurredAt:row.occurred_at,reason:row.reason,role:row.role,
            targetDisplayName:row.target_display_name,actorDisplayName:row.actor_display_name
          }))
        };
      },{readOnly:true});
    },

    async assignRole(actorId,eventId,input={}) {
      if(!input||typeof input!=="object"||Array.isArray(input)||Object.keys(input).some(key=>!["userId","role","permissions"].includes(key))) {
        invalid("Provide only a registered account, event-scoped role and explicit permission set.");
      }
      const {userId,role,permissions}=input;
      const actor=cleanActor(actorId), event=cleanId(eventId,"event ID"), target=cleanActor(userId);
      if (!new Set(["organiser","official"]).has(role)) invalid("Choose an event organiser or official.");
      if(target===actor) throw new LeagueStoreError(403,"You cannot appoint your own account as an event administrator.");
      const access=permissionObject(permissions);
      return transact(database,actor,async(client)=>{
        const eventRow=await requireEventOwnerOrSuperAdmin(client,event,actor);
        if(target===eventRow.created_by) invalid("Event ownership is already protected and cannot be reassigned as an administrator role.");
        const result=await client.query(
          `INSERT INTO tournament_event_assignments(event_id,user_id,role,permissions,granted_by)
           VALUES($1,$2,$3,$4::jsonb,$5) RETURNING id,event_id,user_id,role,permissions,granted_at,granted_by`,
          [event,target,role,JSON.stringify(access),actor]
        );
        const assignment=result.rows[0];
        return {
          id:assignment.id,eventId:assignment.event_id,role:assignment.role,
          permissions:assignment.permissions,appointedAt:assignment.granted_at
        };
      });
    },

    async revokeRole(actorId,eventId,assignmentId,reason) {
      const actor=cleanActor(actorId),event=cleanId(eventId,"event ID"),assignment=cleanId(assignmentId,"assignment ID");
      const why=cleanText(reason,"Revocation reason",500,{required:true});
      return transact(database,actor,async(client)=>{
        await requireEventOwnerOrSuperAdmin(client,event,actor);
        const result=await client.query(
          `UPDATE tournament_event_assignments SET revoked_by=$3,revoked_at=clock_timestamp(),revocation_reason=$4
           WHERE id=$1 AND event_id=$2 AND revoked_at IS NULL RETURNING id,role,revoked_at`,[assignment,event,actor,why]
        );
        if (!result.rows[0]) throw new LeagueStoreError(404,"The active event assignment could not be found.");
        return result.rows[0];
      });
    },

    async setRegistrationStatus(actorId,eventId,status,{confirmed=false,reason=null}={}) {
      const actor=cleanActor(actorId),event=cleanId(eventId,"event ID");
      if (!new Set(["open","closed"]).has(status)) invalid("Choose registration open or closed.");
      if (status==="closed" && confirmed!==true) invalid("Confirm that registration should close before continuing.");
      const why=reason==null?null:cleanText(reason,"Reason",1000);
      if (status==="open" && confirmed!==true) invalid("Confirm registration reopening before continuing.");
      if (status==="open" && !why) invalid("Provide a reason for reopening registration.");
      return transact(database,actor,async(client)=>{
        const current=await requireEvent(client,event,true);
        await requirePermission(client,event,actor,"manage_entries");
        if (current.status==="cancelled" || current.status==="completed") throw new LeagueStoreError(409,"Registration cannot change for a cancelled or completed event.");
        if (status==="open" && current.registration_deadline && Date.parse(current.registration_deadline)<=Date.now()) throw new LeagueStoreError(409,"The registration deadline has passed.");
        if (status==="open") {
          await assertFlyerEventReady(client,current);
          const draw=await client.query("SELECT 1 FROM tournament_event_draws WHERE event_id=$1 LIMIT 1",[event]);
          if (draw.rows[0]) throw new LeagueStoreError(409,"Registration cannot reopen after a draw version exists. Start a reviewed new event version first.");
        }
        if (current.registration_status===status) return mapManagedEvent(current);
        if (status === "closed") {
          const incompleteParticipantCondition=`((ce.event_entry_type IN ('singles','doubles') AND (
               SELECT count(*) FROM competition_entry_participants ep WHERE ep.entry_id=ce.id AND ep.confirmation_status='confirmed'
             ) <> CASE ce.event_entry_type WHEN 'singles' THEN 1 ELSE 2 END) OR
             (ce.event_entry_type='teams' AND (
               SELECT count(*) FROM tournament_event_team_members tm WHERE tm.event_team_id=ce.event_team_id AND tm.confirmation_status='confirmed'
             ) < 2 OR EXISTS (SELECT 1 FROM tournament_event_team_members tm WHERE tm.event_team_id=ce.event_team_id AND tm.confirmation_status<>'confirmed')))`;
          const incompleteCondition=guestEventEntrantsEnabled
            ? `ce.event_entrant_identity_kind IS DISTINCT FROM 'guest' AND ${incompleteParticipantCondition}`
            : incompleteParticipantCondition;
          const incomplete = await client.query(
            `SELECT 1 FROM competition_entries ce WHERE ce.tournament_event_id=$1 AND ce.status='approved'
               AND (${incompleteCondition}) LIMIT 1`, [event]
          );
          if (incomplete.rows[0]) throw new LeagueStoreError(409,"Approved entries must have complete participant confirmations before registration closes.");
        }
        const result=await client.query("UPDATE tournament_events SET registration_status=$2 WHERE id=$1 RETURNING *",[event,status]);
        if (why) await client.query(
          "INSERT INTO tournament_event_audit(event_id,actor_user_id,action,reason) VALUES($1,$2,'registration_reason_recorded',$3)",[event,actor,why]
        );
        return mapManagedEvent(result.rows[0]);
      });
    },

    async listFlyerAttendance(actorId,eventId) {
      requireFeature(eventAttendanceEnabled,"Flyer attendance and check-in");
      const actor=cleanActor(actorId),event=cleanId(eventId,"event ID");
      return transact(database,actor,async(client)=>{
        const current=await requireEvent(client, event, "readOnly");
        await requirePermission(client,event,actor,"manage_entries");
        if(current.event_kind!=="flyer"||current.competition_type!=="singles") {
          throw new LeagueStoreError(409,"Attendance listing is available only for Singles Flyers.");
        }
        const result=await client.query(
          `SELECT ce.id,ce.event_entry_type,ce.status,${guestEventEntrantsEnabled
            ? "ce.event_entrant_identity_kind,ce.guest_display_name"
            : "'registered'::text AS event_entrant_identity_kind,NULL::text AS guest_display_name"},
             attendance.attendance_status,attendance.reason AS attendance_reason,attendance.recorded_at
           FROM competition_entries ce
           LEFT JOIN tournament_event_entry_attendance attendance
             ON attendance.event_id=ce.tournament_event_id AND attendance.entry_id=ce.id
           WHERE ce.tournament_event_id=$1 AND ce.status='approved' ORDER BY ce.id`,[event]
        );
        const entries=[];
        for(const row of result.rows) {
          const participants=row.event_entrant_identity_kind==="guest"?[]:await entryParticipants(client,row.id);
          entries.push({
            entryId:row.id,
            identityKind:row.event_entrant_identity_kind,
            displayName:row.event_entrant_identity_kind==="guest"
              ?normalizedGuestName(row.guest_display_name)
              :participants.map((person)=>person.displayName).filter(Boolean).join(" / ")||"Registered player",
            attendanceStatus:row.attendance_status??null,
            reason:row.attendance_reason??null,
            recordedAt:row.recorded_at??null
          });
        }
        return entries;
      },{readOnly:true});
    },

    async recordFlyerEntryAttendance(actorId,eventId,entryId,{status,reason}={}) {
      requireFeature(eventAttendanceEnabled,"Flyer attendance and check-in");
      const actor=cleanActor(actorId),event=cleanId(eventId,"event ID"),entry=cleanId(entryId,"entrant ID");
      if(!new Set(["checked_in","no_show","withdrawn"]).has(status)) invalid("Choose checked in, no-show or withdrawn.");
      const why=cleanText(reason,"Attendance record reason",1000,{required:true});
      if(why.length<10) invalid("An attendance record reason must be at least 10 characters.");
      return transact(database,actor,async(client)=>{
        const current=await requireEvent(client,event,true);
        await requirePermission(client,event,actor,"manage_entries");
        if(current.event_kind!=="flyer"||current.registration_status!=="closed"||current.status!=="draft") {
          throw new LeagueStoreError(409,"Flyer attendance can be recorded only after registration closes and before the event starts.");
        }
        const selected=await client.query(
          `SELECT id,status FROM competition_entries WHERE id=$1 AND tournament_event_id=$2 FOR UPDATE`,[entry,event]
        );
        if(!selected.rows[0]) throw new LeagueStoreError(404,"This Flyer entrant could not be found.");
        if(selected.rows[0].status!=="approved") throw new LeagueStoreError(409,"Only an approved Flyer entrant can be checked in or marked absent.");
        const existing=await client.query(
          `SELECT attendance_status,recorded_by,recorded_at FROM tournament_event_entry_attendance
           WHERE event_id=$1 AND entry_id=$2 FOR UPDATE`,[event,entry]
        );
        if(existing.rows[0]?.attendance_status===status) return {
          eventId:event,entryId:entry,attendanceStatus:status,recordedBy:existing.rows[0].recorded_by,
          recordedAt:existing.rows[0].recorded_at,unchanged:true
        };
        const frozen=await client.query("SELECT 1 FROM tournament_event_eligibility_snapshots WHERE event_id=$1",[event]);
        if(frozen.rows[0]) throw new LeagueStoreError(409,"The final Flyer eligibility snapshot is frozen; attendance can no longer change.");
        const draws=await client.query("SELECT 1 FROM tournament_event_draws WHERE event_id=$1 LIMIT 1",[event]);
        if(draws.rows[0]) throw new LeagueStoreError(409,"Attendance must be finalized before the event draw is prepared.");
        const saved=await client.query(
          `INSERT INTO tournament_event_entry_attendance(event_id,entry_id,attendance_status,reason,recorded_by)
           VALUES($1,$2,$3,$4,$5)
           ON CONFLICT(event_id,entry_id) DO UPDATE SET attendance_status=EXCLUDED.attendance_status,
             reason=EXCLUDED.reason,recorded_by=EXCLUDED.recorded_by
           WHERE tournament_event_entry_attendance.attendance_status IS DISTINCT FROM EXCLUDED.attendance_status
           RETURNING event_id,entry_id,attendance_status,recorded_by,recorded_at`,[event,entry,status,why,actor]
        );
        if(!saved.rows[0]) throw new LeagueStoreError(409,"Attendance changed concurrently; reload the event before continuing.");
        await client.query(
          `INSERT INTO tournament_event_audit(event_id,actor_user_id,action,entity_type,entity_id,reason,details)
           VALUES($1,$2,'entry_reviewed','flyer_attendance',$3,$4,jsonb_build_object('attendanceStatus',$5::text))`,
          [event,actor,entry,why,status]
        );
        return {eventId:saved.rows[0].event_id,entryId:saved.rows[0].entry_id,attendanceStatus:saved.rows[0].attendance_status,
          recordedBy:saved.rows[0].recorded_by,recordedAt:saved.rows[0].recorded_at,unchanged:false};
      });
    },

    async freezeFlyerEligibility(actorId,eventId,{reason}={}) {
      requireFeature(eventAttendanceEnabled,"Flyer attendance and check-in");
      const actor=cleanActor(actorId),event=cleanId(eventId,"event ID");
      const why=cleanText(reason,"Eligibility freeze reason",1000,{required:true});
      if(why.length<10) invalid("An eligibility freeze reason must be at least 10 characters.");
      return transact(database,actor,async(client)=>{
        const current=await requireEvent(client,event,true);
        await requirePermission(client,event,actor,"manage_draw");
        if(current.event_kind!=="flyer"||current.registration_status!=="closed"||current.status!=="draft") {
          throw new LeagueStoreError(409,"Freeze Flyer eligibility only after registration closes and before the event starts.");
        }
        await assertFlyerEventReady(client,current);
        const existing=await client.query(
          `SELECT event_id,snapshot_version,eligible_entry_ids,created_by,reason,created_at
           FROM tournament_event_eligibility_snapshots WHERE event_id=$1`,[event]
        );
        if(existing.rows[0]) return mapFlyerEligibilitySnapshot(existing.rows[0]);
        const draws=await client.query("SELECT 1 FROM tournament_event_draws WHERE event_id=$1 LIMIT 1",[event]);
        if(draws.rows[0]) throw new LeagueStoreError(409,"Freeze the final eligible entrant list before preparing the event draw.");
        const entries=await client.query(
          `SELECT ce.id,ce.status,attendance.attendance_status
             FROM competition_entries ce
             LEFT JOIN tournament_event_entry_attendance attendance
               ON attendance.event_id=ce.tournament_event_id AND attendance.entry_id=ce.id
            WHERE ce.tournament_event_id=$1 AND ce.status IN ('approved','pending')
            ORDER BY ce.id FOR UPDATE OF ce`,[event]
        );
        if(entries.rows.some((row)=>row.status==="pending")) {
          throw new LeagueStoreError(409,"Resolve all pending Flyer entries before freezing eligibility.");
        }
        const approved=entries.rows.filter((row)=>row.status==="approved");
        if(approved.some((row)=>!new Set(["checked_in","no_show","withdrawn"]).has(row.attendance_status))) {
          throw new LeagueStoreError(409,"Record attendance for every approved Flyer entrant before freezing eligibility.");
        }
        const eligible=approved.filter((row)=>row.attendance_status==="checked_in").map((row)=>row.id);
        if(eligible.length<2) throw new LeagueStoreError(409,"At least two checked-in entrants are required to prepare a Flyer draw.");
        const inserted=await client.query(
          `INSERT INTO tournament_event_eligibility_snapshots(event_id,snapshot_version,eligible_entry_ids,created_by,reason)
           VALUES($1,1,$2::uuid[],$3,$4)
           RETURNING event_id,snapshot_version,eligible_entry_ids,created_by,reason,created_at`,[event,eligible,actor,why]
        );
        return mapFlyerEligibilitySnapshot(inserted.rows[0]);
      });
    },

    async getFlyerEligibilitySnapshot(actorId,eventId) {
      requireFeature(eventAttendanceEnabled,"Flyer attendance and check-in");
      const actor=cleanActor(actorId),event=cleanId(eventId,"event ID");
      return transact(database,actor,async(client)=>{
        await requireEvent(client, event, "readOnly");
        await requirePermission(client,event,actor,"manage_draw");
        const result=await client.query(
          `SELECT event_id,snapshot_version,eligible_entry_ids,created_by,reason,created_at
           FROM tournament_event_eligibility_snapshots WHERE event_id=$1`,[event]
        );
        return result.rows[0]?mapFlyerEligibilitySnapshot(result.rows[0]):null;
      },{readOnly:true});
    },

    async setLifecycleStatus(actorId,eventId,status,{reason=null}={}) {
      const actor=cleanActor(actorId),event=cleanId(eventId,"event ID");
      if (!new Set(["in_progress","completed","cancelled"]).has(status)) invalid("Choose a valid event lifecycle state.");
      const why=reason==null?null:cleanText(reason,"Reason",1000,{required:true});
      if (status==="cancelled" && !why) invalid("Provide a reason for cancelling the event.");
      return transact(database,actor,async(client)=>{
        const current=await requireEvent(client,event,true);
        await requirePermission(client,event,actor,"manage_event");
        if (status==="in_progress" && current.registration_status!=="closed") throw new LeagueStoreError(409,"Close and validate registration before starting the event.");
        if (status==="in_progress" && current.status!=="in_progress") {
          await assertFlyerEventReady(client,current);
          await assertFlyerTablesReady(client,current);
          const draw=await client.query("SELECT status FROM tournament_event_draws WHERE event_id=$1 ORDER BY version DESC LIMIT 1",[event]);
          if (draw.rows[0]?.status!=="confirmed") throw new LeagueStoreError(409,"The latest reviewed event draw must be confirmed before the event starts.");
        }
        if (status==="completed") {
          const unfinished=await client.query("SELECT 1 FROM matches WHERE tournament_event_id=$1 AND status NOT IN ('completed','cancelled') LIMIT 1",[event]);
          const any=await client.query("SELECT 1 FROM matches WHERE tournament_event_id=$1 LIMIT 1",[event]);
          if (!any.rows[0] || unfinished.rows[0]) throw new LeagueStoreError(409,"Every event fixture must be completed or cancelled before the event is completed.");
        }
        const result=await client.query("UPDATE tournament_events SET status=$2 WHERE id=$1 RETURNING *",[event,status]);
        if (why) await client.query("INSERT INTO tournament_event_audit(event_id,actor_user_id,action,reason) VALUES($1,$2,'event_reason_recorded',$3)",[event,actor,why]);
        return mapManagedEvent(result.rows[0], { canManageEvent: true });
      });
    },

    async setPublicationStatus(actorId,eventId,status) {
      const actor=cleanActor(actorId),event=cleanId(eventId,"event ID");
      if (!new Set(["published","unpublished"]).has(status)) invalid("Choose published or unpublished.");
      return transact(database,actor,async(client)=>{
        const current=await requireEvent(client,event,true);
        await requirePermission(client,event,actor,"manage_publication");
        if (!shadowFlyerMayBePublished(current.event_mode ?? "official") && status === "published") {
          throw new LeagueStoreError(409,"A private Shadow/Test Flyer cannot be published or shared.");
        }
        if (status==="published" && (current.status==="cancelled" || !current.competition_type)) throw new LeagueStoreError(409,"A cancelled or incomplete legacy event cannot be published.");
        if (status==="published" && current.status==="draft") await assertFlyerEventReady(client,current);
        const result=await client.query("UPDATE tournament_events SET publication_status=$2 WHERE id=$1 RETURNING *",[event,status]);
        return mapManagedEvent(result.rows[0]);
      });
    },

    async getGuestEventEntrantActionStatus(actorId,eventId,idempotencyKey) {
      requireFeature(guestEventEntrantsEnabled,"Organiser-managed guest entrants");
      const actor=cleanActor(actorId),event=cleanId(eventId,"event ID"),operationKey=cleanGuestActionKey(idempotencyKey);
      return transact(database,actor,async(client)=>{
        await requireEvent(client, event, "readOnly");
        await requirePermission(client,event,actor,"manage_entries");
        // Reuse the audited resolver in a read-only transaction. The sentinel
        // payload deliberately cannot match a write; only the minimal state
        // below is returned, never a guest name or audit reason.
        const result=await client.query(
          `SELECT result_action,result_entry_id,result_status,same_request
             FROM public.breakdish_candidate_resolve_guest_entry_action($1,$2,$3,$4,$5,$6)`,
          [event,operationKey,"__status_probe__",null,null,null]
        );
        const recorded=result.rows[0];
        if(!recorded) return {state:"not_recorded"};
        const actionByAuditName={added:"add",name_corrected:"correct_name",withdrawn:"withdraw"};
        const action=actionByAuditName[recorded.result_action];
        if(!action||typeof recorded.result_entry_id!=="string") return {state:"conflict"};
        return {state:"committed",action,entryId:recorded.result_entry_id,status:recorded.result_status};
      },{readOnly:true});
    },

    async addGuestEventEntrant(actorId,eventId,{displayName}={},idempotencyKey) {
      requireFeature(guestEventEntrantsEnabled,"Organiser-managed guest entrants");
      const actor=cleanActor(actorId),event=cleanId(eventId,"event ID"),name=normalizedGuestName(displayName);
      const operationKey=cleanGuestActionKey(idempotencyKey);
      const actionReason="Guest entrant added by authorized event manager.";
      return transact(database,actor,async(client)=>{
        const current=await requireEvent(client,event,true);
        await requirePermission(client,event,actor,"manage_entries");
        const replay=await resolveGuestAction(client,event,operationKey,"add",null,name,actionReason);
        if(replay) return mapEntry({...await readGuestEntryForReplay(client,event,replay.result_entry_id),
          guest_display_name:replay.result_display_name,participants:[]});
        if(current.event_kind!=="flyer"||current.competition_type!=="singles"
            || !["draft","registration_open"].includes(current.status)) {
          throw new LeagueStoreError(409,"Organiser-managed guests are available only in an unstarted Singles Flyer.");
        }
        if(current.registration_status==="open"&&current.registration_deadline&&Date.parse(current.registration_deadline)<=Date.now()) {
          throw new LeagueStoreError(409,"The registration deadline has passed.");
        }
        const draw=await client.query("SELECT 1 FROM tournament_event_draws WHERE event_id=$1 LIMIT 1",[event]);
        if(draw.rows[0]) throw new LeagueStoreError(409,"Guest entrants must be recorded before the first draw is prepared.");
        const population=await readFlyerPopulation(client,current);
        assertFlyerPopulationFits(population,{additionalEntries:1,additionalIndividuals:1});
        const configuredLimit=population.capacity==null?population.entrants:population.capacity;
        if(population.activeEntryCount>=configuredLimit) throw new LeagueStoreError(409,"The Flyer is at capacity; no guest entry was added.");
        await client.query("SELECT set_config('breakdish.guest_entry_action_reason',$1,true)",[actionReason]);
        await client.query("SELECT set_config('breakdish.guest_entry_operation_key',$1,true)",[operationKey]);
        const inserted=await client.query(
          `INSERT INTO competition_entries(entry_type,status,tournament_event_id,event_entry_type,
             event_entrant_identity_kind,guest_display_name,guest_recording_provenance,created_by)
           VALUES('tournament_flyer','pending',$1,'singles','guest',$2,'organizer_entered',$3)
           RETURNING id,tournament_event_id,event_entry_type,status,entry_label,event_team_id,created_at,
             event_entrant_identity_kind,guest_display_name`,[event,name,actor]
        );
        const entry=inserted.rows[0];
        return mapEntry({...entry,participants:[]});
      });
    },

    async updateGuestEventEntrant(actorId,eventId,entryId,{displayName,reason}={},idempotencyKey) {
      requireFeature(guestEventEntrantsEnabled,"Organiser-managed guest entrants");
      const actor=cleanActor(actorId),event=cleanId(eventId,"event ID"),entry=cleanId(entryId,"entrant ID");
      const name=normalizedGuestName(displayName),why=cleanText(reason,"Correction reason",1000,{required:true});
      const operationKey=cleanGuestActionKey(idempotencyKey);
      if(why.length<10) invalid("A guest-name correction reason must be at least 10 characters.");
      return transact(database,actor,async(client)=>{
        const current=await requireEvent(client,event,true);
        await requirePermission(client,event,actor,"manage_entries");
        const replay=await resolveGuestAction(client,event,operationKey,"correct_name",entry,name,why);
        if(replay) return mapEntry({...await readGuestEntryForReplay(client,event,entry),
          guest_display_name:replay.result_display_name,participants:[]});
        if(eventAttendanceEnabled&&current.event_kind==="flyer") {
          const frozen=await client.query("SELECT 1 FROM tournament_event_eligibility_snapshots WHERE event_id=$1",[event]);
          if(frozen.rows[0]) throw new LeagueStoreError(409,"Flyer guest details cannot change after the final eligibility snapshot is frozen.");
        }
        const selected=await client.query(
          `SELECT id,event_entrant_identity_kind,guest_display_name,status FROM competition_entries
           WHERE id=$1 AND tournament_event_id=$2 FOR UPDATE`,[entry,event]
        );
        if(!selected.rows[0]||selected.rows[0].event_entrant_identity_kind!=="guest") throw new LeagueStoreError(404,"This guest entrant could not be found.");
        const draw=await client.query("SELECT 1 FROM tournament_event_draw_entries WHERE entry_id=$1 LIMIT 1",[entry]);
        const linked=await client.query("SELECT 1 FROM tournament_event_draw_fixtures WHERE side_one_entry_id=$1 OR side_two_entry_id=$1 LIMIT 1",[entry]);
        try { assertGuestEntrantEditable({eventStatus:current.status,entryStatus:selected.rows[0].status,hasDraw:Boolean(draw.rows[0]),hasLinkedMatch:Boolean(linked.rows[0])}); }
        catch(error) { throw new LeagueStoreError(409,error.message); }
        await client.query("SELECT set_config('breakdish.guest_entry_correction_reason',$1,true)",[why]);
        await client.query("SELECT set_config('breakdish.guest_entry_action_reason',$1,true)",[why]);
        await client.query("SELECT set_config('breakdish.guest_entry_operation_key',$1,true)",[operationKey]);
        const changed=await client.query(
          `UPDATE competition_entries SET guest_display_name=$3,updated_at=clock_timestamp()
           WHERE id=$1 AND tournament_event_id=$2 RETURNING id,tournament_event_id,event_entry_type,status,
             entry_label,event_team_id,created_at,event_entrant_identity_kind,guest_display_name`,[entry,event,name]
        );
        await client.query(
          `INSERT INTO tournament_event_audit(event_id,actor_user_id,action,entity_type,entity_id,reason,details)
           VALUES($1,$2,'entry_reviewed','guest_entry',$3,$4,jsonb_build_object('change','guest_name_corrected'))`,
          [event,actor,entry,why]
        );
        return mapEntry({...changed.rows[0],participants:[]});
      });
    },

    async withdrawGuestEventEntrant(actorId,eventId,entryId,reason,idempotencyKey) {
      requireFeature(guestEventEntrantsEnabled,"Organiser-managed guest entrants");
      const actor=cleanActor(actorId),event=cleanId(eventId,"event ID"),entry=cleanId(entryId,"entrant ID");
      const why=cleanText(reason,"Withdrawal reason",1000,{required:true});
      const operationKey=cleanGuestActionKey(idempotencyKey);
      if(why.length<10) invalid("A guest withdrawal reason must be at least 10 characters.");
      return transact(database,actor,async(client)=>{
        const current=await requireEvent(client,event,true);
        await requirePermission(client,event,actor,"manage_entries");
        const replay=await resolveGuestAction(client,event,operationKey,"withdraw",entry,null,why);
        if(replay) return {id:replay.result_entry_id,status:replay.result_status};
        const selected=await client.query(
          `SELECT id,event_entrant_identity_kind,guest_display_name,status FROM competition_entries
           WHERE id=$1 AND tournament_event_id=$2 FOR UPDATE`,[entry,event]
        );
        if(!selected.rows[0]||selected.rows[0].event_entrant_identity_kind!=="guest") throw new LeagueStoreError(404,"This guest entrant could not be found.");
        const draw=await client.query("SELECT 1 FROM tournament_event_draw_entries WHERE entry_id=$1 LIMIT 1",[entry]);
        const linked=await client.query("SELECT 1 FROM tournament_event_draw_fixtures WHERE side_one_entry_id=$1 OR side_two_entry_id=$1 LIMIT 1",[entry]);
        try { assertGuestEntrantEditable({eventStatus:current.status,entryStatus:selected.rows[0].status,hasDraw:Boolean(draw.rows[0]),hasLinkedMatch:Boolean(linked.rows[0])}); }
        catch(error) { throw new LeagueStoreError(409,error.message); }
        await client.query("SELECT set_config('breakdish.guest_entry_action_reason',$1,true)",[why]);
        await client.query("SELECT set_config('breakdish.guest_entry_operation_key',$1,true)",[operationKey]);
        const updated=await client.query(
          `UPDATE competition_entries SET status='withdrawn',updated_at=clock_timestamp()
           WHERE id=$1 AND tournament_event_id=$2 RETURNING id,status`,[entry,event]
        );
        await client.query(
          `INSERT INTO tournament_event_audit(event_id,actor_user_id,action,entity_type,entity_id,reason,details)
           VALUES($1,$2,'entry_reviewed','guest_entry',$3,$4,jsonb_build_object('change','guest_withdrawn'))`,
          [event,actor,entry,why]
        );
        return updated.rows[0];
      });
    },

    async registerEntry(actorId,eventId,{type,partnerUserId=null,pairName=null,eventTeamId=null}) {
      const actor=cleanActor(actorId),event=cleanId(eventId,"event ID");
      if (!COMPETITION_TYPES.has(type)) invalid("Choose Singles, Doubles or Teams.");
      if (type==="doubles" && !partnerUserId) invalid("A Doubles entry requires the other registered player.");
      if (type!=="doubles" && partnerUserId) invalid("A partner is accepted only for a Doubles entry.");
      if (type==="teams" && !eventTeamId) invalid("Choose a registered event team.");
      if (type!=="teams" && eventTeamId) invalid("An event team is accepted only for a Teams event.");
      const partner=partnerUserId==null?null:cleanActor(partnerUserId);
      if (partner===actor) invalid("A Doubles pair must contain two different accounts.");
      const label=type==="doubles"?cleanText(pairName,"Pair name",120):null;
      const team=eventTeamId==null?null:cleanId(eventTeamId,"event team ID");
      let failureStage="database-connect";
      try {
        return await transact(database,actor,async(client)=>{
        failureStage="event-state-read";
        const current=await requireEvent(client,event,true);
        if (current.publication_status!=="published" || current.registration_status!=="open" || current.status==="cancelled" || current.status==="completed") throw new LeagueStoreError(409,"Registration is not open for this event.");
        if (current.registration_deadline && Date.parse(current.registration_deadline)<=Date.now()) throw new LeagueStoreError(409,"The registration deadline has passed.");
        if (current.competition_type!==type) throw new LeagueStoreError(409,"This entrant type does not match the event format.");
        if (type==="singles" || type==="doubles") {
          const participantIds=type==="doubles"?[actor,partner]:[actor];
          const alreadyEntered=await client.query(
            `SELECT 1 FROM competition_entry_participants existing
              WHERE existing.tournament_event_id=$1 AND existing.user_id=ANY($2::text[]) LIMIT 1`,
            [event,participantIds]
          );
          if(alreadyEntered.rows[0]) throw new LeagueStoreError(409,"A player can only be registered once in this event.");
        }
        if (type==="teams") {
          failureStage="event-team-read";
          const teamResult=await client.query("SELECT id,captain_user_id FROM tournament_event_teams WHERE id=$1 AND event_id=$2 FOR UPDATE",[team,event]);
          if (!teamResult.rows[0]) throw new LeagueStoreError(404,"The event team could not be found.");
          if (teamResult.rows[0].captain_user_id!==actor) await requirePermission(client,event,actor,"manage_entries");
          failureStage="event-team-roster-read";
          const roster=await client.query("SELECT count(*)::int AS total,count(*) FILTER (WHERE confirmation_status='confirmed')::int AS confirmed FROM tournament_event_team_members WHERE event_team_id=$1",[team]);
          if (Number(roster.rows[0]?.total)<2 || Number(roster.rows[0]?.total)!==Number(roster.rows[0]?.confirmed)) throw new LeagueStoreError(409,"Every event team member must confirm before team registration.");
        }
        failureStage="capacity-read";
        let entryStatus="pending";
        if(current.event_kind==="flyer") {
          const population=await readFlyerPopulation(client,current);
          const additionalIndividuals=type==="singles"?1:type==="doubles"?2:0;
          assertFlyerPopulationFits(population,{additionalEntries:1,additionalIndividuals});
          const configuredLimit=population.capacity==null?population.entrants:population.capacity;
          if(population.activeEntryCount>=configuredLimit) entryStatus="waitlisted";
        } else {
          const total=await countCapacity(client,event);
          entryStatus=current.capacity!=null && total>=Number(current.capacity)?"waitlisted":"pending";
        }
        failureStage="entry-insert-and-status-history";
        const inserted=await client.query(
          `INSERT INTO competition_entries(entry_type,status,tournament_event_id,event_entry_type,event_team_id,entry_label,created_by)
           VALUES('tournament_flyer',$1,$2,$3,$4,$5,$6) RETURNING id,tournament_event_id,event_entry_type,status,entry_label,event_team_id,created_at`,
          [entryStatus,event,type,team,label,actor]
        );
        const entry=inserted.rows[0];
        if (type==="singles" || type==="doubles") {
          if (type === "doubles") {
            failureStage="doubles-partner-read";
            const partnerExists = await client.query(`SELECT 1 FROM "user" WHERE id=$1`,[partner]);
            if (!partnerExists.rows[0]) throw new LeagueStoreError(404,"The invited account could not be found.");
          }
          const people=[{id:actor,state:"confirmed"},...(partner?[{id:partner,state:"pending"}]:[])];
          for (const person of people) {
            failureStage="participant-insert-and-event-audit";
            await client.query(
              `INSERT INTO competition_entry_participants(entry_id,user_id,added_by,tournament_event_id,
                 confirmation_status,confirmed_by,confirmed_at)
               VALUES($1,$2,$3,$4,$5::varchar(12),$6,
                 CASE WHEN $5::varchar(12)='confirmed' THEN clock_timestamp() END)`,
              [entry.id,person.id,actor,event,person.state,person.state==="confirmed"?actor:null]
            );
          }
        }
        failureStage="participant-projection-read";
        const participants=type==="teams"?[]:await entryParticipants(client,entry.id);
        return mapEntry({...entry,participants});
        },{onStage:(stage)=>{
          if(stage!=="database-query") failureStage=stage;
        }});
      } catch(error) {
        if(process.env.NODE_ENV==="test"&&process.env.BREAKDISH_TOURNAMENT_ENTRY_DIAGNOSTICS==="1") {
          try {
            diagnosticLogger(JSON.stringify({
              event:"tournament-entry-registration-failed",
              stage:failureStage,
              category:safeDatabaseErrorCategory(error),
              sqlState:safeDatabaseSqlState(error)
            }));
          } catch { /* Diagnostics must never replace the original application error. */ }
        }
        throw error;
      }
    },

    async confirmEntryParticipation(actorId,eventId,entryId) {
      const actor=cleanActor(actorId),event=cleanId(eventId,"event ID"),entry=cleanId(entryId,"entry ID");
      return transact(database,actor,async(client)=>{
        await requireEvent(client,event,true);
        const result=await client.query(
          `UPDATE competition_entry_participants ep SET confirmation_status='confirmed',confirmed_by=$3,confirmed_at=clock_timestamp()
           FROM competition_entries ce
           WHERE ep.tournament_event_id=$1 AND ep.entry_id=$2 AND ep.user_id=$3 AND ep.confirmation_status='pending'
             AND ce.id=ep.entry_id AND ce.tournament_event_id=$1 AND ce.status NOT IN ('rejected','withdrawn')
           RETURNING entry_id`,[event,entry,actor]
        );
        if (!result.rows[0]) throw new LeagueStoreError(404,"No pending participation confirmation was found for this account.");
        return {eventId:event,entryId:entry,confirmed:true};
      });
    },

    async createEventTeam(actorId,eventId,{name,sourceTeamId=null}) {
      const actor=cleanActor(actorId),event=cleanId(eventId,"event ID");
      const teamName=cleanText(name,"Event team name",120,{required:true});
      const source=sourceTeamId==null?null:cleanId(sourceTeamId,"registered team ID");
      return transact(database,actor,async(client)=>{
        const current=await requireEvent(client,event,true);
        if (current.competition_type!=="teams" || current.registration_status!=="open" || current.publication_status!=="published") throw new LeagueStoreError(409,"Teams can be formed only for a published event with open registration.");
        let registrationId=null;
        if (source) {
          const registration=await client.query(`SELECT id FROM team_registrations WHERE team_id=$1 AND user_id=$2 AND ended_at IS NULL FOR KEY SHARE`,[source,actor]);
          if (!registration.rows[0]) throw new LeagueStoreError(403,"A source-team captain must be an eligible current registered member.");
          registrationId=registration.rows[0].id;
        }
        const inserted=await client.query(
          `INSERT INTO tournament_event_teams(event_id,name,source_team_id,captain_user_id,created_by)
           VALUES($1,$2,$3,$4,$4) RETURNING id,event_id,name,source_team_id,captain_user_id,created_at`,[event,teamName,source,actor]
        );
        const row=inserted.rows[0];
        await client.query(
          `INSERT INTO tournament_event_team_members(event_team_id,event_id,user_id,source_registration_id,
             confirmation_status,confirmed_at,added_by)
           VALUES($1,$2,$3,$4,'confirmed',clock_timestamp(),$3)`,[row.id,event,actor,registrationId]
        );
        return {...row,members:[{userId:actor,confirmationStatus:"confirmed"}]};
      });
    },

    async inviteEventTeamMember(actorId,eventId,teamId,userId) {
      const actor=cleanActor(actorId),event=cleanId(eventId,"event ID"),team=cleanId(teamId,"event team ID"),target=cleanActor(userId);
      if (actor===target) invalid("The team captain is already included in this event team.");
      return transact(database,actor,async(client)=>{
        const current=await requireEvent(client,event,true);
        if (current.registration_status!=="open" || current.publication_status!=="published") throw new LeagueStoreError(409,"Invitations require a published event with open registration.");
        const teamRow=await client.query("SELECT id,event_id,source_team_id,captain_user_id FROM tournament_event_teams WHERE id=$1 AND event_id=$2 FOR UPDATE",[team,event]);
        if (!teamRow.rows[0]) throw new LeagueStoreError(404,"The event team could not be found.");
        if (teamRow.rows[0].captain_user_id!==actor) await requirePermission(client,event,actor,"manage_entries");
        let registrationId=null;
        if (teamRow.rows[0].source_team_id) {
          const registration=await client.query("SELECT id FROM team_registrations WHERE team_id=$1 AND user_id=$2 AND ended_at IS NULL",[teamRow.rows[0].source_team_id,target]);
          if (!registration.rows[0]) throw new LeagueStoreError(409,"Only currently registered source-team players may be invited.");
          registrationId=registration.rows[0].id;
        }
        const targetExists=await client.query(`SELECT 1 FROM "user" WHERE id=$1`,[target]);
        if (!targetExists.rows[0]) throw new LeagueStoreError(404,"The invited account could not be found.");
        await client.query(
          `INSERT INTO tournament_event_team_members(event_team_id,event_id,user_id,source_registration_id,added_by)
           VALUES($1,$2,$3,$4,$5)`,[team,event,target,registrationId,actor]
        );
        return {eventId:event,teamId:team,invited:true};
      });
    },

    async confirmEventTeamInvitation(actorId,eventId,teamId) {
      const actor=cleanActor(actorId),event=cleanId(eventId,"event ID"),team=cleanId(teamId,"event team ID");
      return transact(database,actor,async(client)=>{
        const result=await client.query(
          `UPDATE tournament_event_team_members SET confirmation_status='confirmed',confirmed_at=clock_timestamp()
           WHERE event_id=$1 AND event_team_id=$2 AND user_id=$3 AND confirmation_status='pending'
           RETURNING event_team_id`,[event,team,actor]
        );
        if (!result.rows[0]) throw new LeagueStoreError(404,"No pending event-team invitation was found for this account.");
        return {eventId:event,teamId:team,confirmed:true};
      });
    },

    async listEventTeams(actorId,eventId) {
      const actor=cleanActor(actorId),event=cleanId(eventId,"event ID");
      return transact(database,actor,async(client)=>{
        await requireEvent(client, event, "readOnly");
        const manager=await client.query("SELECT breakdish_event_has_permission($1,$2,'manage_entries') AS allowed",[event,actor]);
        const result=await client.query(
          `SELECT t.id,t.name,t.source_team_id,t.captain_user_id,
             jsonb_agg(jsonb_build_object('userId',m.user_id,'confirmationStatus',m.confirmation_status) ORDER BY m.added_at) AS members
           FROM tournament_event_teams t JOIN tournament_event_team_members m ON m.event_team_id=t.id
           WHERE t.event_id=$1 AND ($2::boolean OR m.user_id=$3)
           GROUP BY t.id ORDER BY lower(t.name),t.id`,[event,manager.rows[0]?.allowed===true,actor]
        );
        if (!manager.rows[0]?.allowed && !result.rows.length) throw new LeagueStoreError(403,"You cannot view private event teams.");
        return result.rows;
      },{readOnly:true});
    },

    async listEntries(actorId,eventId) {
      const actor=cleanActor(actorId),event=cleanId(eventId,"event ID");
      let failureStage="database-connect";
      try {
        return await transact(database,actor,async(client)=>{
          failureStage="event-read";
          const current = await requireEvent(client, event, "readOnly");
          if (shadowFlyerModeEnabled && current.event_mode === "shadow_test") {
            const access = await client.query(
              `SELECT ($2=$1 OR breakdish_event_has_permission($1,$2,'view_private') OR
                       breakdish_event_has_permission($1,$2,'manage_event') OR
                       breakdish_event_has_permission($1,$2,'manage_entries')) AS permitted`,
              [event,actor]
            );
            if (access.rows[0]?.permitted !== true) throw new LeagueStoreError(404,"This event could not be found.");
          }
          failureStage="permission-check";
          const manage=await client.query("SELECT breakdish_event_has_permission($1,$2,'manage_entries') AS allowed",[event,actor]);
          failureStage="entry-visibility-query";
          const result=await client.query(
            `SELECT ce.id,ce.tournament_event_id,ce.event_entry_type,ce.status,ce.entry_label,ce.event_team_id,ce.created_at,
               ${guestEventEntrantsEnabled ? "ce.event_entrant_identity_kind,ce.guest_display_name," : "'registered'::text AS event_entrant_identity_kind,NULL::text AS guest_display_name,"}
               coalesce(jsonb_agg(jsonb_build_object('userId',ep.user_id,
                 'displayName',coalesce(pp.display_name,u.name,'Registered player'),
                 'confirmationStatus',ep.confirmation_status)
                 ORDER BY ep.added_at) FILTER (WHERE ep.user_id IS NOT NULL),'[]'::jsonb) AS participants
             FROM competition_entries ce LEFT JOIN competition_entry_participants ep ON ep.entry_id=ce.id
             LEFT JOIN "user" u ON u.id=ep.user_id
             LEFT JOIN player_profiles pp ON pp.user_id=ep.user_id
             WHERE ce.tournament_event_id=$1 AND ($2::boolean OR EXISTS (
               SELECT 1 FROM competition_entry_participants own WHERE own.entry_id=ce.id AND own.user_id=$3
             ) OR EXISTS (SELECT 1 FROM tournament_event_team_members tm WHERE tm.event_team_id=ce.event_team_id AND tm.user_id=$3))
             GROUP BY ce.id ORDER BY ce.created_at,ce.id`,[event,manage.rows[0]?.allowed===true,actor]
          );
          if (!manage.rows[0]?.allowed && result.rows.length===0) {
            failureStage="participant-scope-check";
            const participant=await client.query("SELECT 1 FROM competition_entry_participants WHERE tournament_event_id=$1 AND user_id=$2 UNION ALL SELECT 1 FROM tournament_event_teams t JOIN tournament_event_team_members tm ON tm.event_team_id=t.id WHERE t.event_id=$1 AND tm.user_id=$2 LIMIT 1",[event,actor]);
            if (!participant.rows[0]) throw new LeagueStoreError(403,"You cannot view private entries for this event.");
          }
          failureStage="entry-projection";
          return result.rows.map(mapEntry);
        },{readOnly:true,onStage:(stage)=>{
          if(stage!=="database-query") failureStage=stage;
        }});
      } catch(error) {
        if(process.env.NODE_ENV==="test"&&process.env.BREAKDISH_TOURNAMENT_ENTRY_DIAGNOSTICS==="1") {
          try {
            diagnosticLogger(JSON.stringify({
              event:"tournament-private-entry-list-failed",
              stage:failureStage,
              category:safeDatabaseErrorCategory(error),
              sqlState:safeDatabaseSqlState(error)
            }));
          } catch { /* Diagnostics must never replace the original application error. */ }
        }
        throw error;
      }
    },

    async reviewEntry(actorId,eventId,entryId,decision,reason) {
      const actor=cleanActor(actorId),event=cleanId(eventId,"event ID"),entry=cleanId(entryId,"entry ID");
      if (!new Set(["approved","rejected","waitlisted","withdrawn"]).has(decision)) invalid("Choose approve, reject, waitlist or withdraw.");
      const why=cleanText(reason,"Decision reason",1000,{required:true});
      if(decision==="withdrawn"&&why.length<10) invalid("A withdrawal reason must be at least 10 characters.");
      return transact(database,actor,async(client)=>{
        const current=await requireEvent(client,event,true);
        await requirePermission(client,event,actor,"manage_entries");
        if(eventAttendanceEnabled&&current.event_kind==="flyer"&&decision!=="withdrawn") {
          const frozen=await client.query("SELECT 1 FROM tournament_event_eligibility_snapshots WHERE event_id=$1",[event]);
          if(frozen.rows[0]) throw new LeagueStoreError(409,"Flyer entries cannot be reviewed after the final eligibility snapshot is frozen.");
        }
        const selected=await client.query("SELECT * FROM competition_entries WHERE id=$1 AND tournament_event_id=$2 FOR UPDATE",[entry,event]);
        if (!selected.rows[0]) throw new LeagueStoreError(404,"The event entry could not be found.");
        if(decision==="withdrawn") {
          const existing=selected.rows[0];
          if(existing.event_entrant_identity_kind==="guest") {
            throw new LeagueStoreError(409,"Use the audited guest-entry withdrawal control for this entrant.");
          }
          if(existing.status==="withdrawn") return {id:entry,status:"withdrawn"};
          if(eventAttendanceEnabled&&current.event_kind==="flyer") {
            const frozen=await client.query("SELECT 1 FROM tournament_event_eligibility_snapshots WHERE event_id=$1",[event]);
            if(frozen.rows[0]) throw new LeagueStoreError(409,"Flyer entries cannot be withdrawn after the final eligibility snapshot is frozen.");
          }
          if(!["draft","registration_open"].includes(current.status)) {
            throw new LeagueStoreError(409,"After the event starts, record a withdrawal as a fixture no-show or walkover.");
          }
          if(!["pending","payment_confirmed","approved","waitlisted"].includes(existing.status)) {
            throw new LeagueStoreError(409,"This entry cannot be withdrawn from its current status.");
          }
          const draw=await client.query("SELECT 1 FROM tournament_event_draws WHERE event_id=$1 LIMIT 1",[event]);
          if(draw.rows[0]) {
            throw new LeagueStoreError(409,"A draw already exists. Record this as a fixture no-show or walkover so the bracket history is preserved.");
          }
          const changed=await client.query(
            "UPDATE competition_entries SET status='withdrawn',updated_at=clock_timestamp() WHERE id=$1 AND tournament_event_id=$2 RETURNING id,status",
            [entry,event]
          );
          if(!changed.rows[0]||changed.rows[0].status!=="withdrawn") {
            throw new LeagueStoreError(409,"The event entry changed before withdrawal could be confirmed.");
          }
          await client.query(
            "INSERT INTO tournament_event_audit(event_id,actor_user_id,action,entity_type,entity_id,reason,details) VALUES($1,$2,'entry_reviewed','entry',$3,$4,jsonb_build_object('change','entry_withdrawn'))",
            [event,actor,entry,why]
          );
          return changed.rows[0];
        }
        if (decision==="approved") {
          const isGuest=selected.rows[0].event_entrant_identity_kind==="guest";
          if (isGuest) {
            requireFeature(guestEventEntrantsEnabled,"Organiser-managed guest entrants");
            if(current.event_kind!=="flyer"||current.competition_type!=="singles"
                ||selected.rows[0].event_entry_type!=="singles"||!selected.rows[0].guest_display_name) {
              throw new LeagueStoreError(409,"This guest entry does not meet the Flyer Singles identity rules.");
            }
            normalizedGuestName(selected.rows[0].guest_display_name);
            const people=await client.query("SELECT 1 FROM competition_entry_participants WHERE entry_id=$1 LIMIT 1",[entry]);
            if(people.rows[0]) throw new LeagueStoreError(409,"Guest entrants cannot be attached to registered player accounts.");
          } else if (selected.rows[0].event_entry_type==="singles" || selected.rows[0].event_entry_type==="doubles") {
            const people=await client.query("SELECT confirmation_status FROM competition_entry_participants WHERE entry_id=$1",[entry]);
            const required=selected.rows[0].event_entry_type==="singles"?1:2;
            if (people.rowCount!==required || people.rows.some((person)=>person.confirmation_status!=="confirmed")) throw new LeagueStoreError(409,"Every listed participant must confirm before approval.");
          }
          if (selected.rows[0].event_entry_type==="teams") {
            const roster=await client.query("SELECT count(*)::int AS total,count(*) FILTER (WHERE confirmation_status='confirmed')::int AS confirmed FROM tournament_event_team_members WHERE event_team_id=$1",[selected.rows[0].event_team_id]);
            if (Number(roster.rows[0]?.total)<2 || Number(roster.rows[0]?.total)!==Number(roster.rows[0]?.confirmed)) throw new LeagueStoreError(409,"Every event team member must confirm before approval.");
          }
          if(selected.rows[0].status!=="approved") {
            if(current.event_kind==="flyer") {
              const population=await readFlyerPopulation(client,current,entry);
              const people=selected.rows[0].event_entrant_identity_kind==="guest"
                ? 1
                : Number((await client.query("SELECT count(*)::int AS count FROM competition_entry_participants WHERE entry_id=$1",[entry])).rows[0]?.count||0);
              assertFlyerPopulationFits(population,{additionalEntries:1,additionalIndividuals:people,requireConfiguredCapacity:true});
            } else if(current.capacity!=null && await countCapacity(client,event,entry)>=Number(current.capacity)) {
              throw new LeagueStoreError(409,"The event capacity is full; keep this entry waitlisted.");
            }
          }
        }
        const result=await client.query("UPDATE competition_entries SET status=$3,updated_at=clock_timestamp() WHERE id=$1 AND tournament_event_id=$2 RETURNING id,status",[entry,event,decision]);
        await client.query("INSERT INTO tournament_event_audit(event_id,actor_user_id,action,entity_type,entity_id,reason) VALUES($1,$2,'entry_reviewed','entry',$3,$4)",[event,actor,entry,why]);
        return result.rows[0];
      });
    },

    async prepareDraw(actorId,eventId,{selectionMode,competitionFormat,entrantOrder,manualPairings=null,manualFixtureSchedules=null,firstScheduledAt,intervalDays,roundMinutes=null,plateEnabled=false,plateQualifyingRound=null,supersedesDrawId=null,reason=null}={}) {
      const actor=cleanActor(actorId),event=cleanId(eventId,"event ID");
      if(!new Set(["random","manual"]).has(selectionMode)) invalid("Choose a random or manual draw.");
      if(!DRAW_FORMATS.has(competitionFormat)) invalid("This competition format is not available for persisted event draws yet.");
      if(typeof plateEnabled!=="boolean") invalid("Choose whether this draw includes a Plate.");
      if(plateEnabled && (competitionFormat!=="single_elimination" || (plateQualifyingRound!==1 && plateQualifyingRound!=="1"))) invalid("A Plate accepts only eligible first-round losers from a Single Elimination draw.");
      if(!plateEnabled && plateQualifyingRound!=null) invalid("Select a qualifying round only when the Plate is enabled.");
      if(manualPairings!=null && (selectionMode!=="manual"||competitionFormat!=="single_elimination")) {
        invalid("Manual opponent selection is available only for a manual Single Elimination draw.");
      }
      if(manualFixtureSchedules!=null && (selectionMode!=="manual"||competitionFormat!=="single_elimination"
          ||!Array.isArray(manualPairings)||!Array.isArray(manualFixtureSchedules)
          ||manualFixtureSchedules.length!==manualPairings.length)) {
        invalid("Manual fixture schedules must align with a complete manual Single Elimination draw.");
      }
      const manualScheduleTimes=manualFixtureSchedules==null?null:manualFixtureSchedules.map((value,index)=>{
        if(value==null||value==="") return null;
        if(!Array.isArray(manualPairings[index])||manualPairings[index].length!==2
            ||manualPairings[index].some((entryId)=>entryId==null)) invalid("Only a played first-round fixture can have a manual schedule.");
        return validDate(value,`Round 1 fixture ${index+1} time`,false);
      });
      const qualifyingRound=plateEnabled?Number(plateQualifyingRound):null;
      const supersedes=supersedesDrawId==null?null:cleanId(supersedesDrawId,"previous draw ID");
      const supersedeReason=reason==null?null:cleanText(reason,"Replacement reason",1000,{required:true});
      if(supersedes && (!supersedeReason || supersedeReason.length<10)) invalid("A replacement draw needs a reason of at least 10 characters.");
      if(!supersedes && reason!=null) invalid("A replacement reason requires a previous draw version.");
      if(roundMinutes!==null && (intervalDays!==undefined||competitionFormat!=="single_elimination"||
          !Number.isSafeInteger(roundMinutes)||roundMinutes<1||roundMinutes>1440)) {
        invalid("Choose one Flyer round interval of 1 to 1440 whole minutes.");
      }
      const interval=intervalDays===undefined?7:Number(intervalDays);
      if(!Number.isInteger(interval)||interval<1||interval>365) invalid("Fixture intervals must be 1 to 365 days.");
      const startAt=validDate(firstScheduledAt,"first fixture time",false);
      if(selectionMode==="manual" && !Array.isArray(entrantOrder)) invalid("Provide the exact approved entrant order for a manual draw.");
      return transact(database,actor,async(client)=>{
        const current=await requireEvent(client,event,true);
        await requirePermission(client,event,actor,"manage_draw");
        if(roundMinutes!==null && current.event_kind!=="flyer") invalid("Minute intervals are only available for knockout Flyers.");
        const scheduleRound = round => roundMinutes===null
          ? scheduledAtForRound(startAt,round,interval)
          : new Date(Date.parse(startAt)+(round-1)*roundMinutes*60000).toISOString();
        if(current.registration_status!=="closed" || current.status==="cancelled" || current.status==="completed") throw new LeagueStoreError(409,"Close registration before preparing an event draw.");
        if(current.status==="draft") await assertFlyerEventReady(client,current);
        await assertFlyerTablesReady(client,current);
        const latest=await client.query("SELECT id,version,status FROM tournament_event_draws WHERE event_id=$1 ORDER BY version DESC LIMIT 1 FOR UPDATE",[event]);
        if(latest.rows[0]?.status==="draft") throw new LeagueStoreError(409,"A draft draw already exists; confirm it or ask an administrator to resolve it before preparing another version.");
        if(latest.rows[0] && (!supersedes || supersedes.toLowerCase()!==String(latest.rows[0].id).toLowerCase())) throw new LeagueStoreError(409,"Replacing a confirmed draw requires its exact ID and a reason.");
        if(!latest.rows[0] && supersedes) throw new LeagueStoreError(404,"The previous draw could not be found.");
        if(supersedes){
          const linkedFixtures=await client.query(
            `SELECT id,match_id FROM tournament_event_draw_fixtures
              WHERE draw_id=$1 ORDER BY id FOR UPDATE`,[latest.rows[0].id]
          );
          if(linkedFixtures.rows.some((fixture)=>fixture.match_id!=null)) {
            throw new LeagueStoreError(409,"A draw with saved matches cannot be replaced; use the audited match correction workflow for an active or completed fixture.");
          }
        }
        let eligibleEntryIds=null;
        if(eventAttendanceEnabled && current.event_kind==="flyer") {
          const snapshot=await client.query(
            `SELECT eligible_entry_ids FROM tournament_event_eligibility_snapshots WHERE event_id=$1`,[event]
          );
          if(!snapshot.rows[0]) throw new LeagueStoreError(409,"Freeze and review the checked-in Flyer entrants before preparing the draw.");
          const frozenIds=snapshot.rows[0].eligible_entry_ids??[];
          eligibleEntryIds=new Set(frozenIds.map((id)=>String(id).toLowerCase()));
          if(eligibleEntryIds.size!==frozenIds.length || eligibleEntryIds.size<2) {
            throw new LeagueStoreError(409,"The frozen Flyer eligibility snapshot is incomplete or contains duplicate entrants.");
          }
        }
        const approved=await client.query(
          `SELECT id,event_entry_type,event_team_id,entry_label
             ${guestEventEntrantsEnabled ? ",event_entrant_identity_kind,guest_display_name" : ", 'registered'::text AS event_entrant_identity_kind,NULL::text AS guest_display_name"}
           FROM competition_entries
           WHERE tournament_event_id=$1 AND status='approved' ORDER BY id FOR UPDATE`,[event]
        );
        const eligibleRows=eligibleEntryIds===null?approved.rows:approved.rows.filter((row)=>eligibleEntryIds.has(String(row.id).toLowerCase()));
        if(eligibleEntryIds!==null && eligibleRows.length!==eligibleEntryIds.size) {
          throw new LeagueStoreError(409,"The frozen Flyer eligibility snapshot no longer matches the approved entrants; ask an event administrator to review it.");
        }
        if(eligibleRows.length<2 || eligibleRows.length>512) throw new LeagueStoreError(409,"A persisted draw requires between 2 and 512 eligible approved entrants.");
        estimatePersistedDrawFixtureRows(competitionFormat, eligibleRows.length,{plateEnabled,plateQualifyingRound:qualifyingRound});
        const entrants=[];
        for(const row of eligibleRows){
          let label;
          if(row.event_entry_type==="teams"){
            const team=await client.query("SELECT name FROM tournament_event_teams WHERE id=$1 AND event_id=$2",[row.event_team_id,event]);
            const members=await client.query("SELECT count(*)::int AS total,count(*) FILTER (WHERE confirmation_status='confirmed')::int AS confirmed FROM tournament_event_team_members WHERE event_team_id=$1",[row.event_team_id]);
            if(!team.rows[0]||Number(members.rows[0]?.total)<2||Number(members.rows[0]?.total)!==Number(members.rows[0]?.confirmed)) throw new LeagueStoreError(409,"Every approved team needs a fully confirmed event roster before a draw.");
            label=team.rows[0].name;
          }else if(row.event_entrant_identity_kind==="guest"){
            requireFeature(guestEventEntrantsEnabled,"Organiser-managed guest entrants");
            if(current.event_kind!=="flyer"||current.competition_type!=="singles"||row.event_entry_type!=="singles") {
              throw new LeagueStoreError(409,"Guest entrants are supported only in Singles Flyers.");
            }
            const people=await client.query("SELECT 1 FROM competition_entry_participants WHERE entry_id=$1 LIMIT 1",[row.id]);
            if(people.rows[0]) throw new LeagueStoreError(409,"A guest entry cannot contain registered player accounts.");
            label=normalizedGuestName(row.guest_display_name);
          }else{
            const people=await entryParticipants(client,row.id);
            const required=row.event_entry_type==="singles"?1:2;
            if(people.length!==required||people.some((person)=>person.confirmationStatus!=="confirmed")) throw new LeagueStoreError(409,"Every approved Singles or Doubles entrant needs confirmed participants before a draw.");
            label=people.map((person)=>person.displayName).join(" / ");
            if(row.entry_label) label=`${row.entry_label} (${label})`;
          }
          entrants.push({id:row.id,name:label,identityKind:row.event_entrant_identity_kind||"registered"});
        }
        let ordered;
        if(selectionMode==="manual"){
          if(entrantOrder.length!==entrants.length) invalid("Manual order must include every approved entrant exactly once.");
          const requested=entrantOrder.map((value)=>cleanId(value,"entrant ID").toLowerCase());
          const expected=new Set(entrants.map((row)=>row.id.toLowerCase()));
          if(new Set(requested).size!==expected.size||requested.some((id)=>!expected.has(id))) invalid("Manual order must include every approved entrant exactly once.");
          const byId=new Map(entrants.map((row)=>[row.id.toLowerCase(),row]));
          ordered=requested.map((id)=>byId.get(id));
        }else ordered=secureShuffle(entrants);
        let generated=[];
        if(competitionFormat==="single_elimination"){
          let bracket;
          try {
            const canonicalEntryId=new Map(ordered.map((row)=>[row.id.toLowerCase(),row.id]));
            const canonicalPairings=manualPairings==null?null:manualPairings.map((pair)=>Array.isArray(pair)
              ?pair.map((entryId)=>typeof entryId==="string"?(canonicalEntryId.get(entryId.toLowerCase())??entryId):entryId)
              :pair);
            bracket=manualPairings==null
              ?generateSingleElimination(ordered)
              :generateSingleEliminationFromPairings(ordered,canonicalPairings);
          } catch(error) {
            if(error instanceof TypeError) invalid(error.message);
            throw error;
          }
          const fixtureIdByEngineId=new Map(bracket.rounds.flatMap((round)=>round.matches).map((fixture)=>[fixture.id,randomUUID()]));
          generated=bracket.rounds.flatMap((round)=>round.matches.map((fixture,index)=>({
            id:fixtureIdByEngineId.get(fixture.id),roundNumber:round.roundNumber,fixtureNumber:index+1,stage:"knockout",
            sideOneEntryId:fixture.sideOneId??null,sideTwoEntryId:fixture.sideTwoId??null,
            sideOneSourceFixtureId:!fixture.sideOneId&&fixture.sourceMatchIds?.[0]?fixtureIdByEngineId.get(fixture.sourceMatchIds[0]):null,
            sideOneSourceOutcome:!fixture.sideOneId&&fixture.sourceMatchIds?.[0]?"winner":null,
            sideTwoSourceFixtureId:!fixture.sideTwoId&&fixture.sourceMatchIds?.[1]?fixtureIdByEngineId.get(fixture.sourceMatchIds[1]):null,
            sideTwoSourceOutcome:!fixture.sideTwoId&&fixture.sourceMatchIds?.[1]?"winner":null,
            scheduledAt:round.roundNumber===1&&manualScheduleTimes?.[index]
              ?manualScheduleTimes[index]:scheduleRound(round.roundNumber)
          })));
        }else{
          const schedule=generateRoundRobinSchedule(ordered,{meetings:competitionFormat==="double_round_robin"?2:1,firstScheduledAt:startAt,intervalDays,reverseHomeAway:true});
          generated=schedule.flatMap((round)=>[
            ...round.fixtures.map((fixture,index)=>({id:randomUUID(),roundNumber:round.roundNumber,fixtureNumber:index+1,stage:"round_robin",sideOneEntryId:fixture.sideOne.id,sideTwoEntryId:fixture.sideTwo.id,scheduledAt:fixture.scheduledAt})),
            ...(round.bye?[{id:randomUUID(),roundNumber:round.roundNumber,fixtureNumber:round.fixtures.length+1,stage:"round_robin",sideOneEntryId:round.bye,sideTwoEntryId:null,scheduledAt:null}]:[])
          ]);
        }
        const generatedPlate=plateEnabled?generatePersistedPlateFixtures(generated,qualifyingRound,randomUUID)
          .map((fixture)=>({...fixture,scheduledAt:scheduleRound(qualifyingRound+fixture.roundNumber)})):[];
        if(roundMinutes!==null) {
          const schedule=[...generated,...generatedPlate];
          if(schedule.some(f=>(current.starts_at && Date.parse(f.scheduledAt)<Date.parse(current.starts_at)) ||
              (current.ends_at && Date.parse(f.scheduledAt)>=Date.parse(current.ends_at)))) {
            invalid("All scheduled rounds must start within the Flyer event window.");
          }
          const scheduleById=new Map(schedule.map(f=>[f.id,Date.parse(f.scheduledAt)]));
          for (const row of schedule) {
            for (const source of [row.sideOneSourceFixtureId,row.sideTwoSourceFixtureId]) {
              if(source && !(scheduleById.get(source)<scheduleById.get(row.id))) {
                invalid("Each knockout fixture must start after the fixtures that supply its players.");
              }
            }
          }
        }
        estimatePersistedDrawFixtureRows(competitionFormat,eligibleRows.length,{plateEnabled,plateQualifyingRound:qualifyingRound});
        const version=Number(latest.rows[0]?.version||0)+1;
        const inserted=await client.query(
          `INSERT INTO tournament_event_draws(event_id,version,selection_mode,competition_format,plate_enabled,
             plate_qualifying_round,status,supersedes_draw_id,supersede_reason,created_by)
           VALUES($1,$2,$3,$4,$5,$6,'draft',$7,$8,$9)
           RETURNING id,event_id,version,selection_mode,competition_format,plate_enabled,plate_qualifying_round,status,created_at`,
          [event,version,selectionMode,competitionFormat,plateEnabled,qualifyingRound,supersedes,supersedeReason,actor]
        );
        const draw=inserted.rows[0];
        for(let index=0;index<ordered.length;index++) await client.query(
          `INSERT INTO tournament_event_draw_entries(draw_id,entry_id,draw_kind,position,added_by)
           VALUES($1,$2,'main',$3,$4)`,[draw.id,ordered[index].id,index+1,actor]
        );
        for(const fixture of [...generated.map((row)=>({...row,drawKind:"main"})),...generatedPlate]) await client.query(
          `INSERT INTO tournament_event_draw_fixtures(id,draw_id,draw_kind,stage,round_number,fixture_number,
             side_one_entry_id,side_two_entry_id,side_one_source_fixture_id,side_one_source_outcome,
             side_two_source_fixture_id,side_two_source_outcome,scheduled_at)
           VALUES($1,$2,$13,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
          [fixture.id,draw.id,fixture.stage,fixture.roundNumber,fixture.fixtureNumber,fixture.sideOneEntryId??null,
            fixture.sideTwoEntryId??null,fixture.sideOneSourceFixtureId??null,fixture.sideOneSourceOutcome??null,
            fixture.sideTwoSourceFixtureId??null,fixture.sideTwoSourceOutcome??null,fixture.scheduledAt??null,fixture.drawKind]
        );
        return {id:draw.id,eventId:event,version:Number(draw.version),selectionMode:draw.selection_mode,competitionFormat:draw.competition_format,
          plate:{enabled:draw.plate_enabled,qualifyingRound:draw.plate_qualifying_round},status:draw.status,createdAt:draw.created_at,
          entrants:ordered.map((row,index)=>({position:index+1,label:row.name,identityKind:row.identityKind})),fixtures:generated.map((row)=>({round:row.roundNumber,number:row.fixtureNumber,
            sideOne:row.sideOneEntryId?ordered.find((entry)=>entry.id===row.sideOneEntryId)?.name??null:null,
            sideTwo:row.sideTwoEntryId?ordered.find((entry)=>entry.id===row.sideTwoEntryId)?.name??null:null,
            awaitsWinners:Boolean(row.sideOneSourceFixtureId||row.sideTwoSourceFixtureId),scheduledAt:row.scheduledAt??null,...(row.drawKind?{type:row.drawKind}:{})})).concat(generatedPlate.map((row)=>({
              round:row.roundNumber,number:row.fixtureNumber,type:"plate",sideOne:null,sideTwo:null,
              awaitsWinners:true,scheduledAt:row.scheduledAt??null
            })))};
      });
    },

    async rescheduleDrawFixture(actorId,eventId,drawId,fixtureId,{scheduledAt,reason}={}) {
      const actor=cleanActor(actorId),event=cleanId(eventId,"event ID"),draw=cleanId(drawId,"draw ID"),fixture=cleanId(fixtureId,"fixture ID");
      const startsAt=validDate(scheduledAt,"fixture date and time",false);
      const why=cleanText(reason,"Rescheduling reason",800,{required:true});
      if(why.length<10) invalid("A fixture rescheduling reason must be at least 10 characters.");
      return transact(database,actor,async(client)=>{
        const current=await requireEvent(client,event,true);
        await requirePermission(client,event,actor,"manage_draw");
        if(current.status==="cancelled"||current.status==="completed") {
          throw new LeagueStoreError(409,"Fixtures in a completed or cancelled event cannot be rescheduled.");
        }
        const selectedDraw=await client.query(
          `SELECT id,event_id,version,selection_mode,competition_format,plate_enabled,plate_qualifying_round,status
             FROM tournament_event_draws
            WHERE id=$1 AND event_id=$2 FOR UPDATE`,[draw,event]
        );
        if(!selectedDraw.rows[0]||selectedDraw.rows[0].status!=="confirmed") {
          throw new LeagueStoreError(404,"This confirmed event draw could not be found.");
        }
        const latestDraw=await client.query(
          `SELECT id,status,version FROM tournament_event_draws WHERE event_id=$1
            ORDER BY version DESC LIMIT 1 FOR UPDATE`,[event]
        );
        if(latestDraw.rows[0]?.id!==draw || latestDraw.rows[0]?.status!=="confirmed") {
          throw new LeagueStoreError(409,"Only the current confirmed draw can be rescheduled; resolve any existing draft first.");
        }
        const fixtureRows=await client.query(
          `SELECT id,draw_kind,stage,group_label,round_number,fixture_number,
                  side_one_entry_id,side_two_entry_id,side_one_source_fixture_id,side_one_source_outcome,
                  side_two_source_fixture_id,side_two_source_outcome,match_id,scheduled_at
             FROM tournament_event_draw_fixtures WHERE draw_id=$1
            ORDER BY draw_kind,round_number,fixture_number FOR UPDATE`,[draw]
        );
        const rows=fixtureRows.rows;
        const row=rows.find((candidate)=>candidate.id===fixture);
        if(!row) throw new LeagueStoreError(404,"This event fixture could not be found.");
        const hasSideOne=row.side_one_entry_id!=null||row.side_one_source_fixture_id!=null;
        const hasSideTwo=row.side_two_entry_id!=null||row.side_two_source_fixture_id!=null;
        if(!hasSideOne||!hasSideTwo) {
          throw new LeagueStoreError(409,"A bye or incomplete fixture cannot receive a match schedule.");
        }
        if(row.scheduled_at && new Date(row.scheduled_at).toISOString()===startsAt && !row.match_id) {
          throw new LeagueStoreError(409,"This fixture already has that scheduled time.");
        }
        if(row.match_id) {
          const linked=await client.query(
            `SELECT id,tournament_event_id,match_type,status,started_at,scheduled_at
               FROM matches WHERE id=$1 AND tournament_event_id=$2 FOR UPDATE`,[row.match_id,event]
          );
          const match=linked.rows[0];
          if(!match||match.match_type!=="tournament_flyer") throw new LeagueStoreError(409,"The saved fixture match does not match this Flyer.");
          if(match.status!=="scheduled"||match.started_at) throw new LeagueStoreError(409,"Only a saved fixture match that has not started can be rescheduled.");
          const previousTime=match.scheduled_at?new Date(match.scheduled_at).toISOString():row.scheduled_at?new Date(row.scheduled_at).toISOString():"unscheduled";
          if(previousTime===startsAt) throw new LeagueStoreError(409,"This fixture already has that scheduled time.");
          const historyReason=`Fixture schedule corrected in draw v${selectedDraw.rows[0].version}; changed ${previousTime} to ${startsAt}. Organizer reason: ${why}`;
          if(historyReason.length>1000) invalid("The rescheduling reason is too long to preserve in the audit history.");
          const assignmentRows=await client.query(
            `SELECT id,event_id,match_id,venue_id,venue_table_id,starts_at,ends_at,status
               FROM tournament_table_assignments
              WHERE event_id=$1 AND match_id=$2 AND status='reserved' ORDER BY id FOR UPDATE`,[event,match.id]
          );
          if(assignmentRows.rows.length>1) throw new LeagueStoreError(409,"The saved fixture has more than one active physical-table reservation.");
          const assignment=assignmentRows.rows[0]??null;
          let newEndsAt=null;
          if(assignment) {
            const duration=Date.parse(assignment.ends_at)-Date.parse(assignment.starts_at);
            if(!Number.isFinite(duration)||duration<=0) throw new LeagueStoreError(409,"The existing table reservation has no valid saved duration and cannot be moved safely.");
            newEndsAt=new Date(Date.parse(startsAt)+duration).toISOString();
            const participantState=await lockEventMatchParticipants(client,match.id,{guestEventEntrantsEnabled});
            if(!hasSchedulableEventMatchIdentities(participantState)) {
              throw new LeagueStoreError(409,"A rescheduled Flyer table booking requires two distinct saved entrants.");
            }
            await assertNoAssignedPlayerOverlap(client,match.id,participantState.players,startsAt,newEndsAt,
              participantState.guestEntryIds);
            const lockedTable=await client.query("SELECT id FROM venue_tables WHERE id=$1 AND venue_id=$2 FOR UPDATE",[assignment.venue_table_id,assignment.venue_id]);
            if(!lockedTable.rows[0]) throw new LeagueStoreError(409,"The assigned physical table is no longer available at its saved venue.");
            const tableOverlap=await client.query(
              `SELECT 1 FROM tournament_table_assignments
                WHERE venue_table_id=$1 AND status='reserved' AND match_id<>$2
                  AND starts_at<$4 AND $3<ends_at LIMIT 1`,
              [assignment.venue_table_id,match.id,startsAt,newEndsAt]
            );
            if(tableOverlap.rows[0]) throw new LeagueStoreError(409,"The assigned physical table is already reserved during the corrected time.");
            const released=await client.query(
              `UPDATE tournament_table_assignments
                  SET status='released',released_by=$3,released_at=clock_timestamp(),release_reason=$4
                WHERE id=$1 AND event_id=$2 AND status='reserved' RETURNING id`,
              [assignment.id,event,actor,`Schedule correction: ${why.slice(0,450)}`]
            );
            if(released.rowCount!==1) throw new LeagueStoreError(409,"The table reservation changed before the schedule correction could be saved.");
          }
          const updated=await client.query(
            `UPDATE matches SET scheduled_at=$2,updated_at=clock_timestamp()
              WHERE id=$1 AND tournament_event_id=$3 AND status='scheduled' AND started_at IS NULL
              RETURNING id,scheduled_at`,[match.id,startsAt,event]
          );
          if(!updated.rows[0]) throw new LeagueStoreError(409,"The fixture started or changed before the schedule correction could be saved.");
          if(assignment) {
            const inserted=await client.query(
              `INSERT INTO tournament_table_assignments(event_id,match_id,venue_id,venue_table_id,starts_at,ends_at,assigned_by)
               VALUES($1,$2,$3,$4,$5,$6,$7)
               RETURNING id,event_id,match_id,venue_id,venue_table_id,starts_at,ends_at,status,assigned_at`,
              [event,match.id,assignment.venue_id,assignment.venue_table_id,startsAt,newEndsAt,actor]
            );
            if(!inserted.rows[0]) throw new LeagueStoreError(409,"The corrected table reservation could not be saved.");
          }
          await client.query(
            `INSERT INTO tournament_event_draw_events(draw_id,event_type,actor_user_id,reason)
             VALUES($1,'corrected',$2,$3)`,[draw,actor,historyReason]
          );
          return {
            eventId:event,
            draw:{id:draw,eventId:event,version:Number(selectedDraw.rows[0].version),status:"confirmed"},
            fixture:{id:fixture,scheduledAt:startsAt},
            match:{id:match.id,scheduledAt:startsAt},
            tableAssignment:assignment?{previousAssignmentId:assignment.id,startsAt,endsAt:newEndsAt}:null,
            correction:"saved",
            confirmationRequired:false
          };
        }
        if(rows.some((candidate)=>candidate.match_id!=null)) {
          throw new LeagueStoreError(409,"A confirmed draw with other saved matches cannot be replaced; reschedule an unstarted linked match or finish the active matches first.");
        }
        const previousTime=row.scheduled_at?new Date(row.scheduled_at).toISOString():"unscheduled";
        const historyReason=`Fixture schedule corrected from draw v${selectedDraw.rows[0].version}; changed ${previousTime} to ${startsAt}. Organizer reason: ${why}`;
        if(historyReason.length>1000) invalid("The rescheduling reason is too long to preserve in the audit history.");
        const entriesResult=await client.query(
          `SELECT entry_id,draw_kind,position,origin_fixture_id,origin_round
             FROM tournament_event_draw_entries WHERE draw_id=$1 ORDER BY draw_kind,position FOR UPDATE`,[draw]
        );
        const inserted=await client.query(
          `INSERT INTO tournament_event_draws(event_id,version,selection_mode,competition_format,plate_enabled,
             plate_qualifying_round,status,supersedes_draw_id,supersede_reason,created_by)
           VALUES($1,$2,$3,$4,$5,$6,'draft',$7,$8,$9)
           RETURNING id,event_id,version,status,selection_mode,competition_format,plate_enabled,plate_qualifying_round,created_at`,
          [event,Number(latestDraw.rows[0].version)+1,selectedDraw.rows[0].selection_mode,selectedDraw.rows[0].competition_format,
            selectedDraw.rows[0].plate_enabled,selectedDraw.rows[0].plate_qualifying_round,draw,historyReason,actor]
        );
        const replacement=inserted.rows[0];
        if(!replacement?.id) throw new LeagueStoreError(409,"The corrected draw version could not be saved.");
        const fixtureIdMap=new Map(rows.map((candidate)=>[candidate.id,randomUUID()]));
        for(const entry of entriesResult.rows.filter((candidate)=>candidate.draw_kind==="main")) {
          await client.query(
            `INSERT INTO tournament_event_draw_entries(draw_id,entry_id,draw_kind,position,origin_fixture_id,origin_round,added_by)
             VALUES($1,$2,$3,$4,NULL,NULL,$5)`,[replacement.id,entry.entry_id,entry.draw_kind,entry.position,actor]
          );
        }
        const copyFixture=async(candidate)=>{
          const id=fixtureIdMap.get(candidate.id);
          const sourceOne=candidate.side_one_source_fixture_id==null?null:fixtureIdMap.get(candidate.side_one_source_fixture_id);
          const sourceTwo=candidate.side_two_source_fixture_id==null?null:fixtureIdMap.get(candidate.side_two_source_fixture_id);
          if((candidate.side_one_source_fixture_id!=null&&!sourceOne)||(candidate.side_two_source_fixture_id!=null&&!sourceTwo)) {
            throw new LeagueStoreError(409,"The saved bracket contains a broken progression link and cannot be copied safely.");
          }
          const newScheduledAt=candidate.id===fixture?startsAt:candidate.scheduled_at;
          await client.query(
            `INSERT INTO tournament_event_draw_fixtures(id,draw_id,draw_kind,stage,group_label,round_number,fixture_number,
               side_one_entry_id,side_two_entry_id,side_one_source_fixture_id,side_one_source_outcome,
               side_two_source_fixture_id,side_two_source_outcome,scheduled_at)
             VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
            [id,replacement.id,candidate.draw_kind,candidate.stage,candidate.group_label,candidate.round_number,candidate.fixture_number,
              candidate.side_one_entry_id,candidate.side_two_entry_id,sourceOne,candidate.side_one_source_outcome,
              sourceTwo,candidate.side_two_source_outcome,newScheduledAt]
          );
        };
        for(const candidate of rows.filter((item)=>item.draw_kind==="main")) await copyFixture(candidate);
        for(const entry of entriesResult.rows.filter((candidate)=>candidate.draw_kind==="plate")) {
          const origin=fixtureIdMap.get(entry.origin_fixture_id);
          if(!origin) throw new LeagueStoreError(409,"The saved Plate bracket has a broken origin link and cannot be copied safely.");
          await client.query(
            `INSERT INTO tournament_event_draw_entries(draw_id,entry_id,draw_kind,position,origin_fixture_id,origin_round,added_by)
             VALUES($1,$2,$3,$4,$5,$6,$7)`,
            [replacement.id,entry.entry_id,entry.draw_kind,entry.position,origin,entry.origin_round,actor]
          );
        }
        for(const candidate of rows.filter((item)=>item.draw_kind==="plate")) await copyFixture(candidate);
        await client.query(
          `INSERT INTO tournament_event_draw_events(draw_id,event_type,actor_user_id,reason)
           VALUES($1,'corrected',$2,$3)`,[replacement.id,actor,historyReason]
        );
        return {
          eventId:event,previousDrawId:draw,
          draw:{id:replacement.id,eventId:event,version:Number(replacement.version),status:replacement.status},
          fixture:{id:fixtureIdMap.get(fixture),supersedesFixtureId:fixture,scheduledAt:startsAt},
          confirmationRequired:true
        };
      });
    },

    async confirmDraw(actorId,eventId,drawId,{confirmed=false}={}) {
      const actor=cleanActor(actorId),event=cleanId(eventId,"event ID"),draw=cleanId(drawId,"draw ID");
      if(confirmed!==true) invalid("Confirm that this reviewed draw should be published to the event participants.");
      return transact(database,actor,async(client)=>{
        await requireEvent(client,event,true);
        await requirePermission(client,event,actor,"manage_draw");
        const current=await client.query("SELECT id,status,version,supersedes_draw_id FROM tournament_event_draws WHERE id=$1 AND event_id=$2 FOR UPDATE",[draw,event]);
        if(!current.rows[0]||current.rows[0].status!=="draft") throw new LeagueStoreError(404,"No draft draw was found for confirmation.");
        const latest=await client.query("SELECT id FROM tournament_event_draws WHERE event_id=$1 ORDER BY version DESC LIMIT 1",[event]);
        if(latest.rows[0]?.id!==draw) throw new LeagueStoreError(409,"Only the latest draw version can be confirmed.");
        if(current.rows[0].supersedes_draw_id){
          const previous=await client.query(
            "SELECT id FROM tournament_event_draws WHERE id=$1 AND event_id=$2 AND status='confirmed' FOR UPDATE",
            [current.rows[0].supersedes_draw_id,event]
          );
          if(!previous.rows[0]) throw new LeagueStoreError(409,"The draw being replaced is no longer the confirmed event draw.");
          const linkedFixtures=await client.query(
            `SELECT id,match_id FROM tournament_event_draw_fixtures
              WHERE draw_id=$1 ORDER BY id FOR UPDATE`,[previous.rows[0].id]
          );
          if(linkedFixtures.rows.some((fixture)=>fixture.match_id!=null)) {
            throw new LeagueStoreError(409,"The previous draw has saved matches and cannot be replaced.");
          }
        }
        const result=await client.query("UPDATE tournament_event_draws SET status='confirmed',confirmed_by=$2,confirmed_at=clock_timestamp() WHERE id=$1 RETURNING id,event_id,version,status,confirmed_at",[draw,actor]);
        return result.rows[0];
      });
    },

    async listDraws(actorId,eventId) {
      const actor=actorId==null?null:cleanActor(actorId),event=cleanId(eventId,"event ID");
      return transact(database,actor,async(client)=>{
        const entrantAccess = shadowFlyerModeEnabled
          ? `(e.event_mode='official' AND (EXISTS (
               SELECT 1 FROM competition_entry_participants ep WHERE ep.tournament_event_id=e.id AND ep.user_id=$2
             ) OR EXISTS (
               SELECT 1 FROM competition_entries ce JOIN tournament_event_team_members tm ON tm.event_team_id=ce.event_team_id
               WHERE ce.tournament_event_id=e.id AND tm.user_id=$2
             )))`
          : `(EXISTS (SELECT 1 FROM competition_entry_participants ep WHERE ep.tournament_event_id=e.id AND ep.user_id=$2)
             OR EXISTS (SELECT 1 FROM competition_entries ce JOIN tournament_event_team_members tm ON tm.event_team_id=ce.event_team_id
               WHERE ce.tournament_event_id=e.id AND tm.user_id=$2))`;
        const scope=await client.query(
          `SELECT e.publication_status,e.status,${shadowFlyerModeEnabled ? "e.event_mode," : "'official'::text AS event_mode,"}
             ($2::text IS NOT NULL AND (e.created_by=$2 OR breakdish_event_has_permission(e.id,$2,'view_private') OR
               breakdish_event_has_permission(e.id,$2,'manage_event') OR breakdish_event_has_permission(e.id,$2,'manage_draw') OR
               breakdish_event_has_permission(e.id,$2,'manage_tables') OR
               breakdish_event_has_permission(e.id,$2,'manage_disputes') OR ${entrantAccess})) AS permitted,
             ($2::text IS NOT NULL AND (e.created_by=$2 OR breakdish_event_has_permission(e.id,$2,'manage_draw'))) AS can_manage_draw
           FROM tournament_events e WHERE e.id=$1`,[event,actor]
        );
        if(!scope.rows[0]) throw new LeagueStoreError(404,"This event could not be found.");
        const isPublic=(!shadowFlyerModeEnabled||scope.rows[0].event_mode==="official")&&
          scope.rows[0].publication_status==="published"&&scope.rows[0].status!=="cancelled";
        if(!isPublic&&scope.rows[0].permitted!==true) throw new LeagueStoreError(404,"This event could not be found.");
        const canManageDraw=scope.rows[0].can_manage_draw===true;
        const draws=await client.query(
          `SELECT d.id,d.version,d.selection_mode,d.competition_format,d.plate_enabled,d.plate_qualifying_round,
                  d.status,d.created_at,d.confirmed_at
           FROM tournament_event_draws d
           WHERE d.event_id=$1 AND ($3::boolean OR (
             d.status='confirmed' AND (NOT $2::boolean OR NOT EXISTS (
               SELECT 1 FROM tournament_event_draws replacement
               WHERE replacement.event_id=d.event_id AND replacement.supersedes_draw_id=d.id
                 AND replacement.status='confirmed'
             ))
           )) ORDER BY d.version DESC`,[event,isPublic,canManageDraw]
        );
        const output=[];
        for(const draw of draws.rows){
          const guestNameProjection=guestEventEntrantsEnabled?"ce.guest_display_name":"NULL::text";
          const identityProjection=guestEventEntrantsEnabled?"ce.event_entrant_identity_kind":"'registered'::text";
          const entries=await client.query(
            `SELECT de.entry_id,de.draw_kind,de.position,${identityProjection} AS identity_kind,
               coalesce(et.name,ce.entry_label,${guestNameProjection},
               (SELECT string_agg(coalesce(pp.display_name,u.name),' / ' ORDER BY ep.added_at)
                FROM competition_entry_participants ep JOIN "user" u ON u.id=ep.user_id
                LEFT JOIN player_profiles pp ON pp.user_id=u.id WHERE ep.entry_id=ce.id)) AS label
             FROM tournament_event_draw_entries de JOIN competition_entries ce ON ce.id=de.entry_id
             LEFT JOIN tournament_event_teams et ON et.id=ce.event_team_id
             WHERE de.draw_id=$1 ORDER BY de.draw_kind,de.position`,[draw.id]
          );
          const labels=new Map(entries.rows.map((row)=>[row.entry_id,row.label]));
          const fixtures=await client.query(
            `SELECT fixture_row.id,fixture_row.match_id,fixture_row.round_number,fixture_row.fixture_number,
                    fixture_row.draw_kind,fixture_row.stage,fixture_row.group_label,
                    fixture_row.side_one_entry_id,fixture_row.side_two_entry_id,
                    fixture_row.side_one_source_fixture_id,fixture_row.side_one_source_outcome,
                    fixture_row.side_two_source_fixture_id,fixture_row.side_two_source_outcome,
                    coalesce(match_row.scheduled_at,fixture_row.scheduled_at) AS scheduled_at,
                    match_row.status AS match_status,score_row.home_score,score_row.away_score,score_row.winner_side
             FROM tournament_event_draw_fixtures fixture_row
             LEFT JOIN matches match_row ON match_row.id=fixture_row.match_id
             LEFT JOIN match_scoreboard score_row ON score_row.match_id=fixture_row.match_id
             WHERE fixture_row.draw_id=$1 ORDER BY fixture_row.draw_kind,fixture_row.round_number,fixture_row.fixture_number`,[draw.id]
          );
          const projectedFixtures=[];
          for(const row of fixtures.rows){
            const [sideOne,sideTwo]=await Promise.all([
              resolveEventDrawEntry(client,event,draw.id,row.side_one_entry_id,row.side_one_source_fixture_id,row.side_one_source_outcome,{allowPending:true,targetDrawKind:row.draw_kind,guestEntrantsEnabled:guestEventEntrantsEnabled}),
              resolveEventDrawEntry(client,event,draw.id,row.side_two_entry_id,row.side_two_source_fixture_id,row.side_two_source_outcome,{allowPending:true,targetDrawKind:row.draw_kind,guestEntrantsEnabled:guestEventEntrantsEnabled})
            ]);
            projectedFixtures.push({
              id:row.id,matchId:row.match_id??null,round:row.round_number,number:row.fixture_number,type:row.draw_kind,stage:row.stage,group:row.group_label,
              sideOneEntryId:sideOne?.entryId??null,sideTwoEntryId:sideTwo?.entryId??null,
              sideOneIdentityKind:sideOne?.identityKind??null,sideTwoIdentityKind:sideTwo?.identityKind??null,
              sideOne:(sideOne&&labels.get(sideOne.entryId))??(row.side_one_entry_id?labels.get(row.side_one_entry_id)??null:null),
              sideTwo:(sideTwo&&labels.get(sideTwo.entryId))??(row.side_two_entry_id?labels.get(row.side_two_entry_id)??null:null),
              sideOneResolved:Boolean(sideOne),sideTwoResolved:Boolean(sideTwo),
              sideOneOutcome:row.side_one_source_outcome??null,sideTwoOutcome:row.side_two_source_outcome??null,
              awaitsWinners:Boolean(row.side_one_source_fixture_id||row.side_two_source_fixture_id),
              scheduledAt:row.scheduled_at,matchStatus:row.match_status??null,
              liveScore:row.match_status==="in_progress"&&Number.isSafeInteger(row.home_score)&&row.home_score>=0&&
                Number.isSafeInteger(row.away_score)&&row.away_score>=0?[row.home_score,row.away_score]:null,
              provisionalScore:row.match_status==="awaiting_confirmation"&&Number.isSafeInteger(row.home_score)&&row.home_score>=0&&
                Number.isSafeInteger(row.away_score)&&row.away_score>=0?[row.home_score,row.away_score]:null,
              result:row.match_status==="completed"&&[1,2].includes(Number(row.winner_side))?{
                score:[Number(row.home_score),Number(row.away_score)],winnerSide:Number(row.winner_side)
              }:null
            });
          }
          const plateEntrants=[];
          const seenPlateEntries=new Set();
          for(const fixture of projectedFixtures.filter((row)=>row.type==="plate"&&row.round===1)){
            for(const entryId of [fixture.sideOneEntryId,fixture.sideTwoEntryId]){
              if(entryId&&!seenPlateEntries.has(entryId)){
                seenPlateEntries.add(entryId);
                plateEntrants.push({type:"plate",position:plateEntrants.length+1,label:labels.get(entryId)??"Confirmed Plate entrant"});
              }
            }
          }
          const mainEntrants=entries.rows.filter((row)=>row.draw_kind==="main").map((row)=>({
            type:"main",entryId:row.entry_id,position:row.position,label:row.label,identityKind:row.identity_kind
          }));
          const finishingPositions=deriveEventFinishingPositions({
            competitionFormat:draw.competition_format,drawStatus:draw.status,entrants:mainEntrants,fixtures:projectedFixtures
          });
          const visibleFinishingPositions=canManageDraw?finishingPositions:finishingPositions?.map(({entryId,...position})=>position);
          output.push({id:draw.id,version:Number(draw.version),selectionMode:draw.selection_mode,competitionFormat:draw.competition_format,
            plate:{enabled:draw.plate_enabled,qualifyingRound:draw.plate_qualifying_round},status:draw.status,createdAt:draw.created_at,confirmedAt:draw.confirmed_at,
            entrants:[...mainEntrants.map(({entryId,...entry})=>entry),...plateEntrants],
            fixtures:projectedFixtures,finishingPositions:visibleFinishingPositions});
        }
        return output;
      },{readOnly:true});
    },

    async listAudit(actorId,eventId,{limit=100}={}) {
      const actor=cleanActor(actorId),event=cleanId(eventId,"event ID");
      if (!Number.isInteger(limit)||limit<1||limit>200) invalid("Audit page size must be from 1 to 200.");
      return transact(database,actor,async(client)=>{
        await requirePermission(client,event,actor,"view_private").catch(async(error)=>{
          if (error.status!==403) throw error;
          await requirePermission(client,event,actor,"manage_event");
        });
        const rows=await client.query(
          `SELECT id,action,entity_type,entity_id,reason,details,occurred_at
           FROM tournament_event_audit WHERE event_id=$1 ORDER BY occurred_at DESC,id DESC LIMIT $2`,[event,limit]
        );
        return rows.rows;
      },{readOnly:true});
    }
  };
}

export { EVENT_KINDS, COMPETITION_TYPES, EVENT_PERMISSIONS, DRAW_FORMATS };
