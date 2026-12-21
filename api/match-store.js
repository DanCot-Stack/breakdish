import { LeagueStoreError } from "./league-store.js";
import { generateRoundRobin, roundRobinFixtureCount, scheduledAtForRound } from "./round-robin.js";
import { assertFormatFrameBudget, normalizeRaceFormat } from "./race-format.js";
import { resolveEventRaceTarget } from "./event-race-settings.js";
import { validateGuestDisplayName } from "./guest-opponent-policy.js";
import { resolveEventDrawEntry } from "./event-draw-progression.js";
import { eventMatchAttestationText, eventMatchConfirmationMode, eventMatchParticipantRows, normalizeEventMatchSides } from "./event-match-identity-policy.mjs";
import { preservesProgressionWinner, projectedFrameScoreWinner } from "./event-progression-correction.js";
import { acquireEventResultLock } from "./event-result-lock.mjs";
import { oneVisitClearanceCapabilityEnabled } from "./one-visit-clearance-capability.mjs";

const MATCH_TYPES = new Set([
  "team_league", "singles_league", "doubles_league", "tournament_flyer", "money_match", "practice", "casual_singles",
  "competitive_singles"
]);
const MATCH_STATUSES = new Set(["scheduled", "in_progress", "awaiting_confirmation", "disputed", "completed", "cancelled"]);
const ROUND_ROBIN_TYPES = new Set(["team_league", "singles_league", "doubles_league"]);
const MAX_ROUND_ROBIN_FIXTURES = 500;
const MATCH_SCOREBOARD_PROJECTION = `sb.match_id, sb.match_type, sb.status, sb.league_id, sb.season_id,
  sb.division_id, sb.home_team_id, sb.away_team_id, sb.tournament_event_id, sb.is_official,
  m.test_only, CASE WHEN m.match_type = 'tournament_flyer' THEN
    (SELECT fixture.round_number FROM tournament_event_draw_fixtures fixture WHERE fixture.match_id=m.id)
    ELSE m.round_number END AS round_number,
  sb.scheduled_at, sb.venue, sb.frames_total, sb.frames_completed, sb.frames_remaining,
  sb.home_score, sb.away_score, sb.winner_side, sb.created_at, sb.started_at, sb.completed_at`;

function eventGuestDatabaseEnabled() {
  return process.env.NODE_ENV !== "production" &&
    process.env.BREAKDISH_EVENT_GUEST_ENTRANTS_ENABLED === "true" &&
    process.env.BREAKDISH_EVENT_GUEST_MATCH_ENGINE_ENABLED === "true";
}

function eventMatchViewerAccessSql(eventAlias, viewerPlaceholder, { includePrivateShadow = false } = {}) {
  const creator = `${eventAlias}.created_by = ${viewerPlaceholder}`;
  const participant = `EXISTS (SELECT 1 FROM match_participants event_participant
    WHERE event_participant.match_id = sb.match_id AND event_participant.user_id = ${viewerPlaceholder})`;
  const eventResultManager = `(public.breakdish_event_has_permission(${eventAlias}.id,${viewerPlaceholder},'manage_draw')
    OR public.breakdish_event_has_permission(${eventAlias}.id,${viewerPlaceholder},'manage_disputes'))`;
  if (!includePrivateShadow) return `${creator} OR ${participant} OR ${eventResultManager}`;
  return `${creator}
    OR (${eventAlias}.event_mode = 'official' AND (${participant} OR ${eventResultManager}))
    OR (${eventAlias}.event_mode = 'shadow_test' AND (
      public.breakdish_event_has_permission(${eventAlias}.id,${viewerPlaceholder},'view_private') OR
      public.breakdish_event_has_permission(${eventAlias}.id,${viewerPlaceholder},'manage_event'))) `;
}

function invalid(message) {
  throw new LeagueStoreError(400, message);
}

function cleanUuid(value, label) {
  if (typeof value !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)) {
    invalid(`Enter a valid ${label}.`);
  }
  return value;
}

function cleanAccountId(value, label) {
  if (typeof value !== "string" || value.length < 1 || value.length > 128 || /[\u0000-\u001f\u007f]/u.test(value)) {
    invalid(`Enter a valid ${label}.`);
  }
  return value;
}

function reservationReason(value) {
  const reason = typeof value === "string" ? value.trim() : "";
  if (reason.length < 10 || reason.length > 1000 || /[\u0000-\u001f\u007f]/u.test(reason)) {
    invalid("Enter a visible table-booking reason between 10 and 1,000 characters.");
  }
  return reason;
}

function reservationDate(value, label) {
  if (!(typeof value === "string" || value instanceof Date)) invalid(`Enter a valid ${label}.`);
  const date = new Date(value);
  if (!Number.isFinite(date.valueOf())) invalid(`Enter a valid ${label}.`);
  return date;
}

function mapPhysicalTableReservation(row) {
  return {
    id: row.reservation_id,
    matchId: row.match_id,
    venueTableId: row.venue_table_id,
    leagueId: row.league_id,
    startsAt: row.starts_at,
    endsAt: row.ends_at,
    status: row.status,
    assignedAt: row.assigned_at ?? null,
    releasedAt: row.released_at ?? null
  };
}

function normalizeLeagueTableBooking(details) {
  if (!details || typeof details !== "object" || Array.isArray(details)) invalid("Provide the physical table booking details.");
  const venueTableId = cleanUuid(details.venueTableId, "physical table ID");
  const startsAt = reservationDate(details.startsAt, "booking start");
  const endsAt = reservationDate(details.endsAt, "booking end");
  if (endsAt.valueOf() <= startsAt.valueOf()) invalid("The table booking must end after it starts.");
  return {
    venueTableId,
    startsAt: startsAt.toISOString(),
    endsAt: endsAt.toISOString(),
    reason: reservationReason(details.reason)
  };
}

function normalizeLeagueTableAvailability(details) {
  if (!details || typeof details !== "object" || Array.isArray(details)) {
    invalid("Provide the physical table availability interval.");
  }
  const startsAt = reservationDate(details.startsAt, "booking start");
  const endsAt = reservationDate(details.endsAt, "booking end");
  if (endsAt.valueOf() <= startsAt.valueOf()) invalid("The table availability interval must end after it starts.");
  return { startsAt: startsAt.toISOString(), endsAt: endsAt.toISOString() };
}

function normalizeExpectedMatchRevision(value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" || !/^(0|[1-9]\d{0,18})$/u.test(value)) {
    invalid("Reload the saved match before submitting this scoreboard change.");
  }
  return value;
}

async function assertExpectedMatchRevision(client, matchId, value) {
  const expected = normalizeExpectedMatchRevision(value);
  if (expected === null) return;
  const current = await client.query(
    "SELECT coalesce(max(id), 0)::text AS revision FROM match_audit_events WHERE match_id = $1",
    [matchId]
  );
  if (current.rows[0]?.revision !== expected) {
    const error = new LeagueStoreError(409, "This match changed after you loaded it. Reload the saved scoreboard before continuing; this change was not applied.");
    error.clientCode = "MATCH_REVISION_CONFLICT";
    throw error;
  }
}

function mapDatabaseError(error) {
  if (error instanceof LeagueStoreError) return error;
  if (error.constraint === "match_frame_full_doubles_bye" || error.constraint === "match_frame_no_partial_bye") {
    return new LeagueStoreError(400, "A doubles Bye uses both player slots. Partial doubles Byes are not supported.");
  }
  if (error.constraint === "match_participant_team_eligibility" || error.constraint === "team_member_active_league_membership") {
    return new LeagueStoreError(409, "That player is not currently eligible for this side.");
  }
  if (error.constraint === "matches_both_sides_confirmed" || error.constraint === "matches_no_open_dispute" || error.constraint === "matches_all_frames_complete") {
    return new LeagueStoreError(409, error.message || "The match is not ready for final confirmation.");
  }
  if (error.constraint === "match_confirmation_distinct_users") {
    return new LeagueStoreError(409, "One person cannot confirm both sides of a match.");
  }
  if (error.constraint === "matches_round_number_allowed") {
    return new LeagueStoreError(400, "Round numbers can only be assigned to league fixtures.");
  }
  if (error.constraint === "matches_status_transition" || error.constraint === "matches_format_snapshot_required") {
    return new LeagueStoreError(409, "This match cannot move to that state yet.");
  }
  if (error.code === "23505") return new LeagueStoreError(409, "That match or player selection already exists.");
  if (error.code === "40001" && error.constraint === "match_scoring_control_stale_revision") {
    const conflict = new LeagueStoreError(409, "The saved match changed. Reload it before continuing; this action was not applied.");
    conflict.clientCode = "MATCH_REVISION_CONFLICT";
    return conflict;
  }
  if (error.code === "42501" && error.constraint === "match_scoring_control_permission") {
    return new LeagueStoreError(403, "You are not authorized to control or change this scoreboard.");
  }
  if (error.code === "42501" && error.constraint === "physical_table_reservation_authority") {
    return new LeagueStoreError(403, "Only an active league owner or administrator may manage this physical table booking.");
  }
  if (error.code === "42501" && error.constraint === "match_venue_mapping_authority") {
    return new LeagueStoreError(403, "Only an active league owner or administrator may map this fixture to a venue.");
  }
  if (error.code === "23P01" && error.constraint === "physical_table_reservation_overlap") {
    return new LeagueStoreError(409, "That physical table or one of the fixture's players is already booked during this time.");
  }
  if (error.code === "23505" && error.constraint === "physical_table_reservations_one_active_match") {
    return new LeagueStoreError(409, "This fixture already has an active physical table booking. Use the audited reassignment action.");
  }
  if (error.code === "55000" && error.constraint === "match_scoring_control_state") {
    return new LeagueStoreError(409, "The match state does not allow that scoring-control action.");
  }
  if (error.code === "23503") {
    const constraint = typeof error.constraint === "string"
      && /^[A-Za-z_][A-Za-z0-9_]{0,62}$/.test(error.constraint)
      ? error.constraint : null;
    console.error("BREAK DISH match foreign-key failure", {
      sqlstate: "23503",
      constraint
    });
    return new LeagueStoreError(404, "A referenced player, team, season or match could not be found.");
  }
  if (error.code === "23514") return new LeagueStoreError(409, error.message || "That change conflicts with the match rules.");
  return error;
}

async function withTransaction(database, actorId, work, { isolationLevel = null } = {}) {
  const client = await database.connect();
  try {
    const beginStatement = isolationLevel === "READ COMMITTED"
      ? "BEGIN ISOLATION LEVEL READ COMMITTED"
      : "BEGIN";
    await client.query(beginStatement);
    if (actorId) await client.query("SELECT set_config('breakdish.actor_user_id', $1, true)", [actorId]);
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    try { await client.query("ROLLBACK"); } catch { /* Keep the original error. */ }
    throw mapDatabaseError(error);
  } finally {
    client.release();
  }
}

async function withReadOnlyTransaction(database, work) {
  const client = await database.connect();
  try {
    await client.query("BEGIN READ ONLY");
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    try { await client.query("ROLLBACK"); } catch { /* Keep the original error. */ }
    throw mapDatabaseError(error);
  } finally {
    client.release();
  }
}

async function requireSuperAdminForUnscopedEventAdmin(client, actorId, { lockAssignment = false } = {}) {
  if (!actorId) throw new LeagueStoreError(403, "A Super Admin must authorize unscoped event administration.");
  const result = await client.query(
    `SELECT 1 FROM platform_roles
     WHERE user_id = $1 AND role = 'super_admin'
     LIMIT 1 ${lockAssignment ? "FOR SHARE" : ""}`,
    [cleanAccountId(actorId, "account ID")]
  );
  if (!result.rows[0]) throw new LeagueStoreError(403, "A Super Admin must authorize unscoped event administration.");
}

async function requireMatch(client, matchId, lock = false) {
  const result = await client.query(
    `SELECT m.id, m.match_type, m.status, m.league_id, m.season_id,
       m.home_team_id, m.away_team_id, m.tournament_event_id, m.is_official,
       m.created_by, m.test_only, m.confirmation_mode, m.scheduled_at, m.started_at
     FROM matches m
     WHERE m.id = $1 ${lock ? "FOR UPDATE OF m" : ""}`,
    [matchId]
  );
  if (!result.rows[0]) throw new LeagueStoreError(404, "This match could not be found.");
  return result.rows[0];
}

async function canOperateMatch(client, match, actorId, allowedStatuses = ["scheduled", "in_progress"], {
  lockEventPermission = false
} = {}) {
  if (!actorId || !allowedStatuses.includes(match.status)) return false;

  if (match.match_type === "team_league") {
    const result = await client.query(
      `SELECT 1 FROM team_registrations tr
       WHERE tr.user_id = $1 AND tr.league_id = $2 AND tr.season_id = $3
         AND tr.team_id = ANY($4::uuid[]) AND tr.ended_at IS NULL
         AND EXISTS (SELECT 1 FROM league_memberships lm
           WHERE lm.league_id = tr.league_id AND lm.user_id = tr.user_id AND lm.status = 'active')
       LIMIT 1 FOR SHARE OF tr`,
      [actorId, match.league_id, match.season_id, [match.home_team_id, match.away_team_id]]
    );
    return Boolean(result.rows[0]);
  }

  const result = await client.query(
    "SELECT 1 FROM match_participants WHERE match_id = $1 AND user_id = $2 LIMIT 1",
    [match.id, actorId]
  );
  if (result.rows[0]) return true;

  // Flyer managers with current event result authority can operate the shared
  // Match Engine scoreboard even when they are not entrants. The assignment
  // row is locked by mutation callers so a revocation takes effect before the
  // next scoring operation. Other match categories retain their existing
  // participant/operator rules.
  return match.match_type === "tournament_flyer" && Boolean(match.tournament_event_id)
    ? await hasMatchOrganizerPermission(client, match, actorId, lockEventPermission)
    : false;
}

async function hasEventResultPermission(client, eventId, actorId, permission, lock = false) {
  if (!actorId || !["manage_draw", "manage_disputes"].includes(permission)) return false;
  const result = await client.query(
    `SELECT 1 FROM tournament_event_assignments assignment_row
     WHERE assignment_row.event_id=$1 AND assignment_row.user_id=$2
       AND assignment_row.revoked_at IS NULL
       AND assignment_row.permissions -> $3::text = 'true'::jsonb
     ${lock ? "FOR SHARE OF assignment_row" : ""}`,
    [eventId, actorId, permission]
  );
  return Boolean(result.rows[0]);
}

async function hasMatchOrganizerPermission(client, match, actorId, lock = false) {
  if (!actorId) return false;
  if (match.league_id) {
    const result = await client.query(
      `SELECT 1 FROM league_memberships
       WHERE league_id = $1 AND user_id = $2 AND status = 'active' AND role IN ('owner', 'administrator')
       ${lock ? "FOR SHARE" : ""}`,
      [match.league_id, actorId]
    );
    return Boolean(result.rows[0]);
  }
  if (match.tournament_event_id) {
    const result = await client.query(
      `SELECT 1 FROM tournament_events WHERE id = $1 AND created_by = $2 ${lock ? "FOR SHARE" : ""}`,
      [match.tournament_event_id, actorId]
    );
    if (result.rows[0]) return true;
    // Draw managers need to run the saved event fixtures they are authorized
    // to create; dispute managers need access to the result workflow. Both
    // permissions remain scoped to this event and are rechecked on mutation.
    return await hasEventResultPermission(client, match.tournament_event_id, actorId, "manage_draw", lock)
      || await hasEventResultPermission(client, match.tournament_event_id, actorId, "manage_disputes", lock);
  }
  if (match.match_type === "money_match") {
    const result = await client.query(
      `SELECT 1 FROM money_match_terms WHERE match_id = $1 AND appointed_admin_id = $2 ${lock ? "FOR SHARE" : ""}`,
      [match.id, actorId]
    );
    return Boolean(result.rows[0]);
  }
  return match.created_by === actorId;
}

async function canFinalizeMatch(client, match, actorId, lockOrganizer = false) {
  if (!actorId || match.status !== "awaiting_confirmation") return false;
  // Event fixtures are not official until an authorized event organiser has
  // reviewed and finalized both sides' confirmed score. Entrants may submit
  // their confirmations, but cannot publish or advance their own Flyer result.
  if (match.match_type === "tournament_flyer" && match.tournament_event_id) {
    if (!await hasMatchOrganizerPermission(client, match, actorId, lockOrganizer)) return false;
    if (match.confirmation_mode === "event_organizer_attestation") {
      return await hasCurrentEventOrganizerAttestation(client, match, lockOrganizer);
    }
    return true;
  }
  return await canOperateMatch(client, match, actorId, ["awaiting_confirmation"])
    || await hasMatchOrganizerPermission(client, match, actorId, lockOrganizer);
}

async function hasCurrentEventOrganizerAttestation(client, match, lockOrganizer = false) {
  if (!match?.id || !match.tournament_event_id) return false;
  const confirmation = await client.query(
    `WITH latest_changes AS (
       SELECT
         (SELECT max(a.occurred_at) FROM match_audit_events a
           WHERE a.match_id=$1 AND a.action_type IN (
             'frame_result_entered','player_selection_changed','frame_decoration_changed','bye_entered',
             'frame_result_changed','admin_amendment','guest_name_updated','guest_name_corrected'
           )) AS latest_score_change,
         (SELECT max(r.created_at) FROM match_dispute_resolutions r
           JOIN match_disputes d ON d.id=r.dispute_id WHERE d.match_id=$1) AS latest_resolution
     ), latest AS (
         SELECT DISTINCT ON (side) side,action,confirmed_by,occurred_at
           FROM match_confirmations WHERE match_id=$1
          ORDER BY side,occurred_at DESC,id DESC
     ), evaluated AS (
       SELECT latest.side,latest.action,latest.confirmed_by,
              (latest.action='confirmed'
                AND (latest_changes.latest_score_change IS NULL OR latest.occurred_at>latest_changes.latest_score_change)
                AND (latest_changes.latest_resolution IS NULL OR latest.occurred_at>latest_changes.latest_resolution)) AS is_current
         FROM latest CROSS JOIN latest_changes
     )
     SELECT (SELECT action FROM evaluated WHERE side=1) AS action,
            (SELECT confirmed_by FROM evaluated WHERE side=1) AS confirmed_by,
            coalesce((SELECT is_current FROM evaluated WHERE side=1),false) AS is_current,
            (SELECT count(*)::integer FROM evaluated WHERE action='confirmed' AND is_current) AS current_confirmation_count`,
    [match.id]
  );
  const attestation = confirmation.rows?.[0];
  if (!attestation || attestation.action !== "confirmed" || attestation.is_current !== true ||
      Number(attestation.current_confirmation_count) !== 1 ||
      typeof attestation.confirmed_by !== "string" || !attestation.confirmed_by) return false;
  // The attester must still hold organizer authority at finalization time.
  // Lock its event/assignment row so a concurrent revocation cannot race this
  // check and leave an unauthorized attestation as the official result.
  return await hasMatchOrganizerPermission(client, match, attestation.confirmed_by, lockOrganizer);
}

async function canResolveFlyerDispute(client, match, actorId, {
  delegatedManagersEnabled = false,
  lock = false
} = {}) {
  if (!actorId || match.match_type !== "tournament_flyer" || !match.tournament_event_id
      || match.status !== "disputed") return false;
  const result = await client.query(
    `SELECT 1 FROM tournament_events WHERE id = $1 AND created_by = $2${lock ? " FOR SHARE" : ""}`,
    [match.tournament_event_id, actorId]
  );
  if (result.rows[0]) return true;
  if (!delegatedManagersEnabled) return false;
  // The forward Flyer candidate trigger permits only the exact event-scoped
  // manage_disputes capability. Lock the assignment row through the resolving
  // transaction so a concurrent revocation cannot race the audited insert.
  return hasEventResultPermission(client, match.tournament_event_id, actorId, "manage_disputes", lock);
}

async function hasReasonedFlyerFrameCorrectionCapability(client) {
  const result = await client.query(
    "SELECT to_regprocedure('public.breakdish_reasoned_frame_correction_capability()') IS NOT NULL AS available"
  );
  return result.rows[0]?.available === true;
}

async function canAmendFlyerResult(client, match, actorId) {
  if (!actorId || match.match_type !== "tournament_flyer" || !match.tournament_event_id ||
      !["completed", "disputed"].includes(match.status)) return false;
  const event = await client.query(
    "SELECT created_by FROM tournament_events WHERE id = $1",
    [match.tournament_event_id]
  );
  return event.rows[0]?.created_by === actorId ||
    await hasEventResultPermission(client, match.tournament_event_id, actorId, "manage_disputes");
}

async function canViewMatchAudit(client, match, actorId) {
  if (!actorId) return false;
  const authorized = await client.query(
    `SELECT 1 WHERE $2 = (SELECT created_by FROM matches WHERE id = $1)
     UNION SELECT 1 FROM match_participants WHERE match_id=$1 AND user_id=$2
     UNION SELECT 1 FROM league_memberships WHERE league_id=$3 AND user_id=$2 AND status='active' AND role IN ('owner','administrator')
     UNION SELECT 1 FROM tournament_events event_row WHERE event_row.id=$4
       AND (breakdish_event_has_permission(event_row.id,$2,'manage_draw') OR
            breakdish_event_has_permission(event_row.id,$2,'manage_disputes'))`,
    [match.id, actorId, match.league_id, match.tournament_event_id]
  );
  return Boolean(authorized.rows[0]);
}

async function requireMatchFinalizer(client, match, actorId) {
  if (!actorId || match.status !== "awaiting_confirmation") {
    throw new LeagueStoreError(403, "Only a match participant or authorised competition organiser can finalize this result.");
  }
  if (match.match_type === "tournament_flyer" && match.tournament_event_id) {
    if (!await hasMatchOrganizerPermission(client, match, actorId, true)) {
      throw new LeagueStoreError(403, "Only an authorised competition organiser can finalize this result.");
    }
    if (match.confirmation_mode === "event_organizer_attestation" &&
        !await hasCurrentEventOrganizerAttestation(client, match, true)) {
      throw new LeagueStoreError(409, "A currently authorized event organiser must attest the latest result before it can be finalized.");
    }
    return;
  }
  if (!await canFinalizeMatch(client, match, actorId, true)) {
    throw new LeagueStoreError(403, "Only a match participant or authorised competition organiser can finalize this result.");
  }
}

async function canConfirmForSide(client, match, actorId, side) {
  if (!actorId || ![1, 2].includes(Number(side))) return false;
  const sideNumber = Number(side);
  if (match.confirmation_mode === "event_organizer_attestation") {
    if (sideNumber !== 1 || !match.tournament_event_id) return false;
    return await hasMatchOrganizerPermission(client, match, actorId);
  }
  if (match.confirmation_mode === "owner_attestation") {
    if (sideNumber !== 1 || match.created_by !== actorId) return false;
    const owner = await client.query(
      "SELECT 1 FROM match_participants WHERE match_id = $1 AND side = 1 AND user_id = $2 LIMIT 1",
      [match.id, actorId]
    );
    return Boolean(owner.rows[0]);
  }
  if (match.match_type === "team_league") {
    const teamId = sideNumber === 1 ? match.home_team_id : match.away_team_id;
    const result = await client.query(
      `SELECT EXISTS (
         SELECT 1 FROM team_memberships
         WHERE team_id = $1 AND user_id = $2 AND role = 'captain' AND status = 'active'
       ) OR EXISTS (
         SELECT 1 FROM league_memberships
         WHERE league_id = $3 AND user_id = $2 AND role IN ('owner', 'administrator') AND status = 'active'
       ) AS authorised`,
      [teamId, actorId, match.league_id]
    );
    return result.rows[0]?.authorised === true;
  }
  const result = await client.query(
    "SELECT 1 FROM match_participants WHERE match_id = $1 AND user_id = $2 AND side = $3",
    [match.id, actorId, sideNumber]
  );
  return Boolean(result.rows[0]);
}

async function confirmationSideForActor(client, match, actorId, requestedSide, { strictRequestedSide = false } = {}) {
  if (!actorId) throw new LeagueStoreError(403, "Only an authorised match-side representative may change that confirmation.");
  let sideNumber = Number(requestedSide);
  if (match.confirmation_mode === "event_organizer_attestation") {
    if (!match.tournament_event_id || (requestedSide != null && sideNumber !== 1)
      || !await hasMatchOrganizerPermission(client, match, actorId, true)) {
      throw new LeagueStoreError(403, "Only an authorized organiser for this event can attest its result.");
    }
    return 1;
  }
  if (match.confirmation_mode === "owner_attestation") {
    const owner = await client.query(
      "SELECT 1 FROM match_participants WHERE match_id = $1 AND side = 1 AND user_id = $2 LIMIT 1",
      [match.id, actorId]
    );
    if (match.created_by !== actorId || !owner.rows[0]
      || (strictRequestedSide && requestedSide != null && sideNumber !== 1)
      || (requestedSide != null && sideNumber !== 1)) {
      throw new LeagueStoreError(403, "Only the registered match creator can attest a guest result.");
    }
    return 1;
  }
  if (match.match_type === "team_league") {
    const roles = await client.query(
      `SELECT tm.team_id FROM team_memberships tm
       WHERE tm.user_id = $1 AND tm.status = 'active' AND tm.role = 'captain'
         AND tm.team_id = ANY($2::uuid[])
       UNION SELECT NULL::uuid WHERE EXISTS (
         SELECT 1 FROM league_memberships lm WHERE lm.league_id = $3 AND lm.user_id = $1
           AND lm.status = 'active' AND lm.role IN ('owner','administrator')
       )`, [actorId, [match.home_team_id, match.away_team_id], match.league_id]
    );
    const captainSides = roles.rows
      .map((row) => row.team_id === match.home_team_id ? 1 : row.team_id === match.away_team_id ? 2 : null)
      .filter(Boolean);
    const isLeagueManager = roles.rows.some((row) => row.team_id === null);
    if (captainSides.length === 1) {
      if (strictRequestedSide && requestedSide != null && sideNumber !== captainSides[0]) {
        throw new LeagueStoreError(403, "A team captain may change confirmation only for the team they captain.");
      }
      sideNumber = captainSides[0];
    } else if (![1, 2].includes(sideNumber) || (!isLeagueManager && captainSides.length === 0)) {
      throw new LeagueStoreError(403, "Only a team captain or league administrator may change a side's confirmation.");
    }
  } else {
    const participant = await client.query(
      "SELECT side FROM match_participants WHERE match_id = $1 AND user_id = $2",
      [match.id, actorId]
    );
    if (!participant.rows[0]) {
      throw new LeagueStoreError(403, "Only a recorded match participant may change a side's confirmation.");
    }
    const participantSide = Number(participant.rows[0].side);
    if (strictRequestedSide && requestedSide != null && sideNumber !== participantSide) {
      throw new LeagueStoreError(403, "A player may change confirmation only for their recorded side.");
    }
    sideNumber = participantSide;
  }
  if (![1, 2].includes(sideNumber) || !await canConfirmForSide(client, match, actorId, sideNumber)) {
    throw new LeagueStoreError(403, "Only an authorised match-side representative may change that confirmation.");
  }
  return sideNumber;
}

async function hasConfirmedForOtherSide(client, matchId, actorId, side) {
  const result = await client.query(
    "SELECT 1 FROM match_confirmations WHERE match_id = $1 AND confirmed_by = $2 AND side <> $3 LIMIT 1",
    [matchId, actorId, side]
  );
  return Boolean(result.rows[0]);
}

async function requireMatchOperator(client, match, actorId, allowedStatuses) {
  if (!await canOperateMatch(client, match, actorId, allowedStatuses, { lockEventPermission: true })) {
    const message = match.match_type === "tournament_flyer"
      ? "Only a recorded match player or currently authorized event result manager can operate this scoreboard."
      : "Only a registered player on one of this match's competing sides can operate its scoreboard.";
    throw new LeagueStoreError(403, message);
  }
}

async function requireCurrentScoringAuthority(client, match, actorId, allowedStatuses) {
  if (await canOperateMatch(client, match, actorId, allowedStatuses, { lockEventPermission: true })) return;
  if (await hasMatchOrganizerPermission(client, match, actorId, true)) return;
  if (actorId) {
    // Match the shared lock to Migration 011's exclusive assignment guard.
    // These roles are immutable. The API must have no role UPDATE privilege.
    await client.query("SELECT pg_advisory_xact_lock_shared(1363351362, 10)");
    const platformRole = await client.query(
      `SELECT 1 FROM platform_roles
       WHERE user_id = $1 AND role = 'super_admin'
       LIMIT 1`,
      [actorId]
    );
    if (platformRole.rows[0]) return;
  }
  throw new LeagueStoreError(403, "You are no longer authorized to operate this match.");
}

async function requireLeagueManager(client, leagueId, actorId) {
  const result = await client.query(
    `SELECT role FROM league_memberships
     WHERE league_id = $1 AND user_id = $2 AND status = 'active' FOR UPDATE`,
    [leagueId, actorId]
  );
  if (!["owner", "administrator"].includes(result.rows[0]?.role)) {
    throw new LeagueStoreError(403, "Only an active league owner or administrator can manage this match or format.");
  }
}

async function requireLeagueManagerReadOnly(client, leagueId, actorId) {
  const result = await client.query(
    `SELECT role FROM league_memberships
     WHERE league_id = $1 AND user_id = $2 AND status = 'active'`,
    [leagueId, actorId]
  );
  if (!["owner", "administrator"].includes(result.rows[0]?.role)) {
    throw new LeagueStoreError(403, "Only an active league owner or administrator can generate league fixtures.");
  }
}

function roundRobinConfig(details) {
  const type = details.type;
  if (!ROUND_ROBIN_TYPES.has(type)) invalid("Choose Team, Singles or Doubles League fixtures.");
  const participantIds = details.participantIds;
  if (!Array.isArray(participantIds) || participantIds.length < 2 || participantIds.length > 64) {
    invalid("Choose between 2 and 64 eligible participants.");
  }
  if (participantIds.some((id) => typeof id !== "string" || !id.trim())
    || new Set(participantIds).size !== participantIds.length) {
    invalid("Choose each eligible participant once.");
  }
  const cleanIds = participantIds.map((id, index) => type === "singles_league"
    ? cleanAccountId(id, `participant ${index + 1} account ID`)
    : cleanUuid(id, `participant ${index + 1} ID`));
  const meetings = Number(details.meetings ?? 1);
  if (![1, 2].includes(meetings)) invalid("Choose to play each opponent once or twice.");
  const fixtureCount = roundRobinFixtureCount(cleanIds.length, meetings);
  if (fixtureCount > MAX_ROUND_ROBIN_FIXTURES) {
    invalid(`This schedule would create ${fixtureCount} fixtures. Select fewer participants (maximum ${MAX_ROUND_ROBIN_FIXTURES} fixtures).`);
  }
  const firstScheduledAt = typeof details.firstScheduledAt === "string" ? new Date(details.firstScheduledAt) : null;
  if (!firstScheduledAt || Number.isNaN(firstScheduledAt.getTime())) invalid("Choose a valid first fixture date and time.");
  const intervalDays = Number(details.intervalDays ?? 7);
  if (!Number.isInteger(intervalDays) || intervalDays < 1 || intervalDays > 365) {
    invalid("Round intervals must be from 1 to 365 days.");
  }
  const divisionId = details.divisionId ? cleanUuid(details.divisionId, "division ID") : null;
  const defaultVenue = details.defaultVenue == null ? null : details.defaultVenue;
  if (defaultVenue != null && (typeof defaultVenue !== "string" || defaultVenue.trim().length > 160)) {
    invalid("Default venue must be 160 characters or fewer.");
  }
  const omittedFixtureIndexes = details.omittedFixtureIndexes ?? [];
  const overrides = details.overrides ?? [];
  if (!Array.isArray(omittedFixtureIndexes) || omittedFixtureIndexes.length > fixtureCount
    || omittedFixtureIndexes.some((index) => !Number.isInteger(index) || index < 0 || index >= fixtureCount)
    || new Set(omittedFixtureIndexes).size !== omittedFixtureIndexes.length) {
    invalid("The preview contains an invalid removed fixture.");
  }
  if (!Array.isArray(overrides) || overrides.length > fixtureCount) invalid("The preview contains too many fixture edits.");
  const overrideIndexes = new Set();
  for (const override of overrides) {
    if (!Number.isInteger(override?.index) || override.index < 0 || override.index >= fixtureCount
      || overrideIndexes.has(override.index)) invalid("The preview contains an invalid or repeated fixture edit.");
    overrideIndexes.add(override.index);
    const date = new Date(override.scheduledAt);
    if (typeof override.scheduledAt !== "string" || Number.isNaN(date.getTime())) invalid("Enter a valid date and time for every edited fixture.");
    if (override.venue != null && (typeof override.venue !== "string" || override.venue.trim().length > 160)) {
      invalid("Fixture venues must be 160 characters or fewer.");
    }
  }
  if (omittedFixtureIndexes.some((index) => overrideIndexes.has(index))) {
    invalid("A removed fixture cannot also have preview edits.");
  }
  return {
    type, participantIds: cleanIds, meetings, fixtureCount, firstScheduledAt,
    intervalDays, divisionId, defaultVenue: defaultVenue?.trim() || null,
    omittedFixtureIndexes: new Set(omittedFixtureIndexes),
    overrides: new Map(overrides.map((override) => [override.index, override])),
    expectedFormatVersion: details.formatVersion == null ? null : Number(details.formatVersion)
  };
}

async function roundRobinParticipants(client, leagueId, seasonId, actorId, type, participantIds = null, divisionId = null, lock = false) {
  if (type === "team_league") {
    const values = [leagueId, seasonId];
    let where = "t.league_id = $1 AND t.season_id = $2 AND t.status = 'active'";
    if (divisionId) {
      values.push(divisionId);
      where += ` AND t.division_id = $${values.length}`;
    } else {
      where += " AND t.division_id IS NULL";
    }
    if (participantIds) {
      values.push(participantIds);
      where += ` AND t.id = ANY($${values.length}::uuid[])`;
    }
    const result = await client.query(
      `SELECT t.id, t.name AS label, t.home_venue AS "homeVenue", t.division_id AS "divisionId"
       FROM teams t WHERE ${where} ORDER BY lower(t.name), t.id ${lock ? "FOR UPDATE OF t" : ""}`,
      values
    );
    return result.rows;
  }

  if (lock) {
    const lockValues = [leagueId, seasonId];
    let selectedLockFilter = "";
    if (participantIds) {
      lockValues.push(participantIds);
      selectedLockFilter = type === "singles_league"
        ? " AND ep.user_id = ANY($3::text[])"
        : " AND ce.id = ANY($3::uuid[])";
    }
    const entryTypePlaceholder = participantIds ? "$4" : "$3";
    await client.query(
      `SELECT ce.id FROM competition_entries ce
       JOIN competition_entry_participants ep ON ep.entry_id = ce.id
       WHERE ce.entry_type = ${entryTypePlaceholder} AND ce.status = 'approved' AND ce.league_id = $1 AND ce.season_id = $2
         ${selectedLockFilter}
         AND (SELECT count(*) FROM competition_entry_participants all_ep WHERE all_ep.entry_id = ce.id) = ${type === "singles_league" ? 1 : 2}
       ORDER BY ce.id FOR UPDATE OF ce`,
      [leagueId, seasonId, ...(participantIds ? [participantIds] : []), type]
    );
  }

  if (type === "singles_league") {
    const values = [leagueId, seasonId];
    let selectedFilter = "";
    if (participantIds) {
      values.push(participantIds);
      selectedFilter = " AND ep.user_id = ANY($3::text[])";
    }
    const result = await client.query(
      `SELECT id, label FROM (
         SELECT DISTINCT ep.user_id AS id, coalesce(pp.display_name, u.name) AS label
         FROM competition_entries ce
         JOIN competition_entry_participants ep ON ep.entry_id = ce.id
         JOIN league_memberships lm ON lm.league_id = ce.league_id AND lm.user_id = ep.user_id AND lm.status = 'active'
         JOIN "user" u ON u.id = ep.user_id
         LEFT JOIN player_profiles pp ON pp.user_id = ep.user_id
         WHERE ce.entry_type = 'singles_league' AND ce.status = 'approved' AND ce.league_id = $1 AND ce.season_id = $2
           ${selectedFilter}
           AND (SELECT count(*) FROM competition_entry_participants all_ep WHERE all_ep.entry_id = ce.id) = 1
       ) eligible ORDER BY lower(label), id`,
      values
    );
    return result.rows;
  }

  const values = [leagueId, seasonId];
  let selectedFilter = "";
  if (participantIds) {
    values.push(participantIds);
    selectedFilter = " AND ce.id = ANY($4::uuid[])";
  }
  const entryType = type;
  const countRequired = 2;
  const result = await client.query(
    `SELECT ce.id,
       string_agg(coalesce(pp.display_name, u.name), ' / ' ORDER BY coalesce(pp.display_name, u.name), ep.user_id) AS label,
       array_agg(ep.user_id ORDER BY coalesce(pp.display_name, u.name), ep.user_id) AS "playerIds",
       jsonb_agg(jsonb_build_object('userId', ep.user_id, 'displayName', coalesce(pp.display_name, u.name))
         ORDER BY coalesce(pp.display_name, u.name), ep.user_id) AS players
     FROM competition_entries ce
     JOIN competition_entry_participants ep ON ep.entry_id = ce.id
     JOIN league_memberships lm ON lm.league_id = ce.league_id AND lm.user_id = ep.user_id AND lm.status = 'active'
     JOIN "user" u ON u.id = ep.user_id
     LEFT JOIN player_profiles pp ON pp.user_id = ep.user_id
     WHERE ce.entry_type = $3 AND ce.status = 'approved' AND ce.league_id = $1 AND ce.season_id = $2 ${selectedFilter}
       AND (SELECT count(*) FROM competition_entry_participants all_ep WHERE all_ep.entry_id = ce.id) = ${countRequired}
     GROUP BY ce.id
     HAVING count(*) = ${countRequired}
     ORDER BY lower(min(coalesce(pp.display_name, u.name))), ce.id`,
    [leagueId, seasonId, entryType, ...(participantIds ? [participantIds] : [])]
  );
  return result.rows.map((row) => ({ id: row.id, label: row.label, players: row.players, playerIds: row.playerIds }));
}

async function getLeagueRoundRobinFormat(client, leagueId) {
  const format = await client.query(
    `SELECT t.id, t.version, t.name, t.race_to FROM league_match_format_defaults d
     JOIN league_match_format_templates t ON t.id = d.template_id WHERE d.league_id = $1`, [leagueId]
  );
  if (!format.rows[0]) throw new LeagueStoreError(409, "Configure a league match format before generating fixtures.");
  if (format.rows[0].race_to == null) throw new LeagueStoreError(409, "Update the league format and set its Race-to target before generating new fixtures.");
  const raceTo = Number(format.rows[0].race_to);
  const frames = await client.query(
    "SELECT frame_number, frame_type FROM league_match_format_template_frames WHERE template_id = $1 ORDER BY frame_number",
    [format.rows[0].id]
  );
  if (!frames.rows.length) throw new LeagueStoreError(409, "The league match format does not contain any frames.");
  if (frames.rows.length !== (2 * raceTo - 1)) throw new LeagueStoreError(409, "The saved league format does not match its Race-to target. Update the format before generating fixtures.");
  return {
    id: format.rows[0].id,
    version: Number(format.rows[0].version),
    name: format.rows[0].name,
    raceTo,
    frames: frames.rows.map((row) => ({ frameNumber: Number(row.frame_number), type: row.frame_type }))
  };
}

function buildRoundRobinPlan(participants, config, format) {
  const generatedRounds = generateRoundRobin(participants, config.meetings);
  let fixtureIndex = 0;
  const rounds = generatedRounds.map((round) => ({
    roundNumber: round.roundNumber,
    scheduledAt: scheduledAtForRound(config.firstScheduledAt, round.roundNumber, config.intervalDays),
    bye: round.bye,
    fixtures: round.fixtures.map(({ sideOne, sideTwo }) => ({
      index: fixtureIndex++,
      roundNumber: round.roundNumber,
      sideOne,
      sideTwo,
      venue: config.type === "team_league" ? (sideOne.homeVenue || config.defaultVenue) : config.defaultVenue,
      scheduledAt: scheduledAtForRound(config.firstScheduledAt, round.roundNumber, config.intervalDays)
    }))
  }));
  const fixtures = rounds.flatMap((round) => round.fixtures);
  for (const fixture of fixtures) {
    if (config.type === "doubles_league") {
      const firstPlayers = fixture.sideOne.playerIds || [];
      const secondPlayers = new Set(fixture.sideTwo.playerIds || []);
      if (firstPlayers.some((playerId) => secondPlayers.has(playerId))) {
        invalid("The selected Doubles League pairs share a player, so they cannot all play one another.");
      }
    }
  }
  return {
    rounds,
    fixtures,
    byes: rounds.filter((round) => round.bye).map((round) => ({ roundNumber: round.roundNumber, participant: round.bye })),
    format: { version: format.version, name: format.name, raceTo: format.raceTo, possibleFrames: format.frames.length }
  };
}

function fixturesWithPreviewChanges(plan, config) {
  return plan.fixtures.filter((fixture) => !config.omittedFixtureIndexes.has(fixture.index)).map((fixture) => {
    const override = config.overrides.get(fixture.index);
    return {
      ...fixture,
      scheduledAt: override ? new Date(override.scheduledAt).toISOString() : fixture.scheduledAt,
      venue: override ? (override.venue?.trim() || null) : fixture.venue
    };
  });
}

function pairingKey(type, sideOneId, sideTwoId) {
  return `${type}:${[sideOneId, sideTwoId].sort().join(":")}`;
}

async function assertNoExistingRoundRobinCollisions(client, leagueId, seasonId, divisionId, type, fixtures) {
  let existing;
  if (type === "team_league") {
    existing = await client.query(
      `SELECT home_team_id AS side_one_id, away_team_id AS side_two_id, status
       FROM matches WHERE league_id = $1 AND season_id = $2 AND match_type = $3
         AND division_id IS NOT DISTINCT FROM $4::uuid`, [leagueId, seasonId, type, divisionId]
    );
  } else if (type === "singles_league") {
    existing = await client.query(
      `SELECT m.id, m.status, array_agg(mp.user_id ORDER BY mp.user_id) AS participant_ids
       FROM matches m JOIN match_participants mp ON mp.match_id = m.id
       WHERE m.league_id = $1 AND m.season_id = $2 AND m.match_type = $3
         AND m.division_id IS NOT DISTINCT FROM $4::uuid
       GROUP BY m.id, m.status HAVING count(mp.user_id) = 2`, [leagueId, seasonId, type, divisionId]
    );
    existing.rows = existing.rows.map((row) => ({
      side_one_id: row.participant_ids[0], side_two_id: row.participant_ids[1], status: row.status
    }));
  } else {
    existing = await client.query(
      `SELECT m.id, m.status, array_agg(s.entry_id ORDER BY s.entry_id) AS entry_ids
       FROM matches m JOIN match_doubles_league_sides s ON s.match_id = m.id
       WHERE m.league_id = $1 AND m.season_id = $2 AND m.match_type = $3
         AND m.division_id IS NOT DISTINCT FROM $4::uuid
       GROUP BY m.id, m.status HAVING count(s.entry_id) = 2`, [leagueId, seasonId, type, divisionId]
    );
    existing.rows = existing.rows.map((row) => ({
      side_one_id: row.entry_ids[0], side_two_id: row.entry_ids[1], status: row.status
    }));
  }
  const existingKeys = new Set(existing.rows.map((row) => pairingKey(type, row.side_one_id, row.side_two_id)));
  const collision = fixtures.some((fixture) => existingKeys.has(pairingKey(type, fixture.sideOne.id, fixture.sideTwo.id)));
  if (collision) {
    throw new LeagueStoreError(409, "This schedule overlaps an existing fixture for one or more pairings, including cancelled fixtures. No fixtures were saved; review the existing schedule first.");
  }
}

async function insertRoundRobinMatch(client, actorId, leagueId, seasonId, type, divisionId, fixture, format) {
  const homeTeamId = type === "team_league" ? fixture.sideOne.id : null;
  const awayTeamId = type === "team_league" ? fixture.sideTwo.id : null;
  const inserted = await client.query(
    `INSERT INTO matches(match_type, league_id, season_id, division_id, home_team_id, away_team_id,
       scheduled_at, venue, created_by, round_number)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`,
    [type, leagueId, seasonId, divisionId, homeTeamId, awayTeamId, fixture.scheduledAt, fixture.venue, actorId, fixture.roundNumber]
  );
  const matchId = inserted.rows[0].id;
  if (type === "singles_league") {
    for (const [side, participant] of [[1, fixture.sideOne], [2, fixture.sideTwo]]) {
      await client.query(
        "INSERT INTO match_participants(match_id,user_id,side,added_by) VALUES($1,$2,$3,$4)",
        [matchId, participant.id, side, actorId]
      );
    }
  } else if (type === "doubles_league") {
    for (const [side, participant] of [[1, fixture.sideOne], [2, fixture.sideTwo]]) {
      await client.query(
        "INSERT INTO match_doubles_league_sides(match_id,side,entry_id,assigned_by) VALUES($1,$2,$3,$4)",
        [matchId, side, participant.id, actorId]
      );
      for (const userId of participant.playerIds) {
        await client.query(
          "INSERT INTO match_participants(match_id,user_id,side,added_by) VALUES($1,$2,$3,$4)",
          [matchId, userId, side, actorId]
        );
      }
    }
  }
  const snapshot = await client.query(
    `INSERT INTO match_format_snapshots(match_id,template_id,template_version,name,race_to,created_by)
     VALUES($1,$2,$3,$4,$5,$6) RETURNING id`,
    [matchId, format.id, format.version, format.name, format.raceTo, actorId]
  );
  await insertSnapshotFrames(client, snapshot.rows[0].id, format.frames);
  return {
    id: matchId, type, status: "scheduled", leagueId, seasonId, divisionId,
    homeTeamId, awayTeamId, homeSideName: fixture.sideOne.label, awaySideName: fixture.sideTwo.label,
    roundNumber: fixture.roundNumber, scheduledAt: fixture.scheduledAt, venue: fixture.venue,
    formatVersion: format.version, formatName: format.name, raceTo: format.raceTo, frameCount: format.frames.length
  };
}

async function lockManagedLeagueMatch(client, matchId, actorId) {
  const id = cleanUuid(matchId, "match ID");
  const initial = await requireMatch(client, id);
  if (!initial.league_id) throw new LeagueStoreError(404, "This league fixture could not be found.");
  await requireLeagueManager(client, initial.league_id, actorId);
  const league = await client.query("SELECT id FROM leagues WHERE id = $1 FOR UPDATE", [initial.league_id]);
  if (!league.rows[0]) throw new LeagueStoreError(404, "This league could not be found.");
  return requireMatch(client, id, true);
}

async function assertFixtureSeasonEditable(client, match) {
  const result = await client.query("SELECT status FROM seasons WHERE id = $1", [match.season_id]);
  if (result.rows[0]?.status === "completed") {
    throw new LeagueStoreError(409, "Completed seasons keep their fixture history unchanged.");
  }
}

async function requireCompletedMatchAmendment(client, match, actorId, {
  allowSameWinnerLinkedFixtureCorrection = false
} = {}) {
  if (!new Set(["completed", "disputed"]).has(match.status)) return false;
  let dependentFixtures = [];
  if (match.league_id) {
    await requireLeagueManager(client, match.league_id, actorId);
  } else if (match.tournament_event_id) {
    const result = await client.query("SELECT created_by FROM tournament_events WHERE id = $1", [match.tournament_event_id]);
    if (result.rows[0]?.created_by !== actorId &&
        !await hasEventResultPermission(client, match.tournament_event_id, actorId, "manage_disputes", true)) {
      throw new LeagueStoreError(403, "Only the event owner or an authorized event dispute manager can amend this match.");
    }
    // A correction to a completed result must serialize with any consumer that
    // computes or commits event-wide results (including future award issuance).
    // The transaction-scoped advisory lock avoids requiring broader table grants.
    await acquireEventResultLock(client, match.tournament_event_id);
    // Resolve the full same-draw descendant closure, not only the immediate
    // next round. The recursive CTE's UNION deduplicates malformed cycles; the
    // outer SELECT locks every real fixture row returned before correction.
    const dependentMatches = await client.query(
      `WITH RECURSIVE descendant_fixture_ids(id,draw_id) AS (
         SELECT dependent_fixture.id,dependent_fixture.draw_id
           FROM tournament_event_draw_fixtures source_fixture
           JOIN tournament_event_draw_fixtures dependent_fixture
             ON dependent_fixture.draw_id=source_fixture.draw_id
            AND (dependent_fixture.side_one_source_fixture_id=source_fixture.id OR
                 dependent_fixture.side_two_source_fixture_id=source_fixture.id)
          WHERE source_fixture.match_id=$1
         UNION
         SELECT next_fixture.id,next_fixture.draw_id
           FROM descendant_fixture_ids prior_fixture
           JOIN tournament_event_draw_fixtures next_fixture
             ON next_fixture.draw_id=prior_fixture.draw_id
            AND (next_fixture.side_one_source_fixture_id=prior_fixture.id OR
                 next_fixture.side_two_source_fixture_id=prior_fixture.id)
       )
       SELECT dependent_fixture.id,dependent_fixture.match_id
         FROM descendant_fixture_ids descendant
         JOIN tournament_event_draw_fixtures dependent_fixture
           ON dependent_fixture.id=descendant.id AND dependent_fixture.draw_id=descendant.draw_id
        ORDER BY dependent_fixture.id
        FOR UPDATE OF dependent_fixture`,
      [match.id]
    );
    dependentFixtures = dependentMatches.rows.map((row) => ({
      id: row.id,
      matchId: row.match_id ?? null
    }));
    if (dependentFixtures.some((fixture) => fixture.matchId) && !allowSameWinnerLinkedFixtureCorrection) {
      throw new LeagueStoreError(409, "This confirmed event result already feeds a saved later match. This change is blocked until the downstream progression can be reconciled safely.");
    }
  } else if (match.match_type === "money_match") {
    const result = await client.query("SELECT appointed_admin_id FROM money_match_terms WHERE match_id = $1", [match.id]);
    if (result.rows[0]?.appointed_admin_id !== actorId) throw new LeagueStoreError(403, "Only the appointed Match Admin can amend this match.");
  } else {
    const result = await client.query(
      `SELECT created_by FROM matches WHERE id = $1`,
      [match.id]
    );
    if (result.rows[0]?.created_by !== actorId) throw new LeagueStoreError(403, "Only the match organiser can amend this result.");
  }
  await client.query("SELECT set_config('breakdish.allow_admin_amendment', 'on', true)");
  await client.query("SELECT set_config('breakdish.audit_action', 'admin_amendment', true)");
  return allowSameWinnerLinkedFixtureCorrection
    ? { authorized: true, dependentFixtures }
    : true;
}

function eventSinglesRaceFormat(rulesSnapshot, drawKind, roundNumber) {
  const raceTo = resolveEventRaceTarget(rulesSnapshot, { drawKind, roundNumber });
  if (!raceTo) {
    throw new LeagueStoreError(409, "Save a valid Singles Race-to-Frames target in the event rules before linking a fixture match.");
  }
  return { raceTo, framePattern: [{ type: "singles" }] };
}

function toMatch(row) {
  return {
    id: row.match_id,
    type: row.match_type,
    status: row.status,
    isOfficial: row.is_official,
    confirmationMode: row.confirmation_mode || "both_sides",
    attestationText: eventMatchAttestationText(row.confirmation_mode || "both_sides"),
    ownerAttestationText: row.confirmation_mode === "owner_attestation"
      ? "Attested by the registered player; guest not independently confirmed."
      : null,
    guestOpponent: row.guest_opponent_name ? {
      displayName: row.guest_opponent_name,
      recordedAt: row.guest_recorded_at ?? null
    } : null,
    testOnly: row.test_only === true,
    leagueId: row.league_id,
    seasonId: row.season_id,
    divisionId: row.division_id,
    homeTeamId: row.home_team_id,
    awayTeamId: row.away_team_id,
    homeTeam: row.home_team_name ?? null,
    awayTeam: row.away_team_name ?? null,
    homeSideName: row.home_side_name ?? null,
    awaySideName: row.away_side_name ?? null,
    leagueName: row.league_name ?? null,
    divisionName: row.division_name ?? null,
    tournamentEventId: row.tournament_event_id,
    tournamentName: row.tournament_name ?? null,
    tournamentEventStatus: row.tournament_event_status ?? null,
    ...(row.event_rules_snapshot?.ruleset && typeof row.event_rules_snapshot.ruleset.id === "string" &&
      typeof row.event_rules_snapshot.ruleset.version === "string"
      ? { eventRuleset: { id: row.event_rules_snapshot.ruleset.id, version: row.event_rules_snapshot.ruleset.version } }
      : {}),
    roundNumber: row.round_number == null ? null : Number(row.round_number),
    raceTo: row.race_to == null ? null : Number(row.race_to),
    scheduledAt: row.scheduled_at,
    venue: row.venue,
    framesTotal: Number(row.frames_total || 0),
    framesCompleted: Number(row.frames_completed || 0),
    framesRemaining: Number(row.frames_remaining || 0),
    homeScore: Number(row.home_score || 0),
    awayScore: Number(row.away_score || 0),
    // The scoreboard view's winner_side is a live frame leader; only a
    // completed match may expose it as the match winner.
    winnerSide: row.status === "completed" && row.winner_side !== null ? Number(row.winner_side) : null,
    createdAt: row.created_at,
    startedAt: row.started_at,
    completedAt: row.completed_at,
    lastSavedAt: row.last_saved_at ?? null,
    revision: row.match_revision == null ? null : String(row.match_revision),
    currentFrame: row.current_frame ? {
      ...row.current_frame,
      number: Number(row.current_frame.number),
      players: Array.isArray(row.current_frame.players) ? row.current_frame.players : []
    } : null
  };
}

async function readMatchDetails(client, matchId, viewerId, oneVisitClearanceEnabled) {
  const eventGuestEnabled = eventGuestDatabaseEnabled();
  const eventSideJoin = eventGuestEnabled ? `
     LEFT JOIN LATERAL (
       SELECT string_agg(coalesce(entry_row.guest_display_name,profile_row.display_name,user_row.name,entry_row.entry_label), ' / ' ORDER BY side_row.side) FILTER (WHERE side_row.side=1) AS side_one_name,
              string_agg(coalesce(entry_row.guest_display_name,profile_row.display_name,user_row.name,entry_row.entry_label), ' / ' ORDER BY side_row.side) FILTER (WHERE side_row.side=2) AS side_two_name
         FROM match_event_entry_sides side_row
         JOIN competition_entries entry_row ON entry_row.id=side_row.entry_id
         LEFT JOIN LATERAL (SELECT user_id FROM competition_entry_participants WHERE entry_id=entry_row.id ORDER BY user_id LIMIT 1) entry_player ON true
         LEFT JOIN "user" user_row ON user_row.id=entry_player.user_id
         LEFT JOIN player_profiles profile_row ON profile_row.user_id=entry_player.user_id
        WHERE side_row.match_id=sb.match_id
     ) event_sides ON true` : "";
  const eventSideOneName = eventGuestEnabled ? "event_sides.side_one_name" : "NULL::text";
  const eventSideTwoName = eventGuestEnabled ? "event_sides.side_two_name" : "NULL::text";
  const eventEntryId = eventGuestEnabled ? "fp.event_entry_id" : "NULL::uuid";
  const eventSideFrameJoin = eventGuestEnabled
    ? "LEFT JOIN competition_entries event_entry ON event_entry.id=fp.event_entry_id"
    : "";
  const eventGuestPlayerName = eventGuestEnabled ? "event_entry.guest_display_name" : "NULL::text";
  const isEventGuestPlayer = eventGuestEnabled
    ? "fp.guest_participant_id IS NOT NULL OR event_entry.guest_display_name IS NOT NULL"
    : "fp.guest_participant_id IS NOT NULL";
  const matchResult = await client.query(
    `SELECT ${MATCH_SCOREBOARD_PROJECTION}, m.confirmation_mode, fs.race_to,
       save_audit.match_revision, save_audit.last_saved_at, l.name AS league_name, d.name AS division_name, ht.name AS home_team_name,
       at.name AS away_team_name, te.name AS tournament_name, te.status AS tournament_event_status,
       te.rules_snapshot AS event_rules_snapshot,
       coalesce(hp.display_names,${eventSideOneName}) AS home_side_name,
       coalesce(ap.display_names,guest.display_name,${eventSideTwoName}) AS away_side_name,
       guest.display_name AS guest_opponent_name, guest.recorded_at AS guest_recorded_at
     FROM match_scoreboard sb
     JOIN matches m ON m.id = sb.match_id
     LEFT JOIN match_format_snapshots fs ON fs.match_id = sb.match_id
     LEFT JOIN leagues l ON l.id = sb.league_id
     LEFT JOIN divisions d ON d.id = sb.division_id
     LEFT JOIN teams ht ON ht.id = sb.home_team_id
     LEFT JOIN teams at ON at.id = sb.away_team_id
     LEFT JOIN tournament_events te ON te.id = sb.tournament_event_id
     LEFT JOIN LATERAL (
       SELECT string_agg(coalesce(pp.display_name, u.name),
         CASE WHEN sb.match_type = 'doubles_league' THEN ' / ' ELSE ' & ' END
         ORDER BY coalesce(pp.display_name, u.name)) AS display_names
       FROM match_participants mp JOIN "user" u ON u.id = mp.user_id
       LEFT JOIN player_profiles pp ON pp.user_id = mp.user_id
       WHERE mp.match_id = sb.match_id AND mp.side = 1
     ) hp ON true
     LEFT JOIN LATERAL (
       SELECT string_agg(coalesce(pp.display_name, u.name),
         CASE WHEN sb.match_type = 'doubles_league' THEN ' / ' ELSE ' & ' END
         ORDER BY coalesce(pp.display_name, u.name)) AS display_names
       FROM match_participants mp JOIN "user" u ON u.id = mp.user_id
       LEFT JOIN player_profiles pp ON pp.user_id = mp.user_id
       WHERE mp.match_id = sb.match_id AND mp.side = 2
     ) ap ON true
     LEFT JOIN match_guest_participants guest ON guest.match_id = sb.match_id
     LEFT JOIN LATERAL (
       SELECT max(a.occurred_at) AS last_saved_at, coalesce(max(a.id), 0)::text AS match_revision
       FROM match_audit_events a
       WHERE a.match_id = sb.match_id
     ) save_audit ON true
     ${eventSideJoin}
     WHERE sb.match_id = $1`,
    [matchId]
  );
  if (!matchResult.rows[0]) return null;
  const match = toMatch(matchResult.rows[0]);
  match.oneVisitClearanceEnabled = oneVisitClearanceEnabled;
  if (match.type === "money_match") {
    const wager = await client.query(
      "SELECT wager_amount::text AS wager_amount FROM money_match_terms WHERE match_id = $1",
      [matchId]
    );
    match.wagerAmount = wager.rows[0]?.wager_amount ?? null;
  }
  const canViewUpcomingSelections = match.status === "in_progress" && viewerId
    ? await canOperateMatch(client, matchResult.rows[0], viewerId, ["in_progress"])
    : false;
  const frameResult = await client.query(
    `SELECT f.match_id, f.frame_number, sf.frame_type, f.status, f.outcome_type,
       f.winner_side, f.forfeiting_side, f.completed_by, f.completed_at,
       CASE
         WHEN f.status = 'completed' AND f.frame_number = 1
           AND m.started_at IS NOT NULL AND f.completed_at >= m.started_at
           THEN extract(epoch FROM (f.completed_at - m.started_at)) * 1000
         WHEN f.status = 'completed' AND f.frame_number > 1
           AND previous_frame.status = 'completed'
           AND previous_frame.completed_at IS NOT NULL
           AND f.completed_at >= previous_frame.completed_at
           THEN extract(epoch FROM (f.completed_at - previous_frame.completed_at)) * 1000
         ELSE NULL
       END AS duration_milliseconds,
       CASE
         WHEN f.status <> 'completed' THEN 'pending'
         WHEN f.frame_number = 1 AND m.started_at IS NOT NULL AND f.completed_at >= m.started_at THEN 'recorded'
         WHEN f.frame_number > 1 AND previous_frame.status = 'completed'
           AND previous_frame.completed_at IS NOT NULL AND f.completed_at >= previous_frame.completed_at THEN 'recorded'
         ELSE 'unavailable'
       END AS timing_status,
       coalesce(jsonb_agg(jsonb_build_object(
         'side', fp.side, 'slot', fp.slot_number, 'userId', fp.user_id,
         'guestId', fp.guest_participant_id,
         'eventEntryId', ${eventEntryId}, 'eventGuestName', ${eventGuestPlayerName},
         'name', coalesce(pp.display_name, u.name, guest_player.display_name, ${eventGuestPlayerName}),
         'isGuest', ${isEventGuestPlayer}, 'isBye', fp.is_bye
       ) ORDER BY fp.side, fp.slot_number) FILTER (WHERE fp.match_id IS NOT NULL), '[]'::jsonb) AS players,
       jsonb_agg(DISTINCT jsonb_build_object('type', e.event_type, 'userId', e.user_id))
         FILTER (WHERE e.id IS NOT NULL) AS frame_events
     FROM match_frames f
     JOIN matches m ON m.id = f.match_id
     JOIN match_format_snapshots s ON s.match_id = f.match_id AND s.id = f.snapshot_id
     JOIN match_format_snapshot_frames sf ON sf.snapshot_id = s.id AND sf.frame_number = f.frame_number
     LEFT JOIN LATERAL (
       SELECT prior.status, prior.completed_at
       FROM match_frames prior
       WHERE prior.match_id = f.match_id AND prior.frame_number = f.frame_number - 1
     ) previous_frame ON true
     LEFT JOIN match_frame_players fp ON fp.match_id = f.match_id AND fp.frame_number = f.frame_number
     LEFT JOIN "user" u ON u.id = fp.user_id
     LEFT JOIN player_profiles pp ON pp.user_id = fp.user_id
     LEFT JOIN match_guest_participants guest_player
       ON guest_player.id = fp.guest_participant_id AND guest_player.match_id = fp.match_id
     ${eventSideFrameJoin}
     LEFT JOIN match_frame_events e ON e.match_id = f.match_id AND e.frame_number = f.frame_number
     WHERE f.match_id = $1
     GROUP BY f.match_id, f.frame_number, sf.frame_type, f.status, f.outcome_type,
       f.winner_side, f.forfeiting_side, f.completed_by, f.completed_at,
       m.started_at, previous_frame.status, previous_frame.completed_at
     ORDER BY f.frame_number`,
    [matchId]
  );
  const confirmationResult = await client.query(
    `WITH latest_changes AS (
       SELECT
         (SELECT max(a.occurred_at) FROM match_audit_events a
           WHERE a.match_id=$1 AND a.action_type IN (
             'frame_result_entered','player_selection_changed','frame_decoration_changed','bye_entered',
             'frame_result_changed','admin_amendment','guest_name_updated','guest_name_corrected'
           )) AS latest_score_change,
         (SELECT max(r.created_at) FROM match_dispute_resolutions r
           JOIN match_disputes d ON d.id=r.dispute_id WHERE d.match_id=$1) AS latest_resolution
     )
     SELECT DISTINCT ON (confirmation.side) confirmation.side, confirmation.action,
            confirmation.confirmed_by, confirmation.occurred_at,
            (confirmation.action='confirmed'
              AND (latest_changes.latest_score_change IS NULL OR confirmation.occurred_at>latest_changes.latest_score_change)
              AND (latest_changes.latest_resolution IS NULL OR confirmation.occurred_at>latest_changes.latest_resolution)) AS is_current
       FROM match_confirmations confirmation CROSS JOIN latest_changes
      WHERE confirmation.match_id=$1
      ORDER BY confirmation.side, confirmation.occurred_at DESC, confirmation.id DESC`,
    [matchId]
  );
  const disputeResult = await client.query(
    `SELECT d.id, d.frame_number, d.reason, d.raised_by, d.created_at,
       r.resolved_by, r.resolution, r.created_at AS resolved_at
     FROM match_disputes d LEFT JOIN match_dispute_resolutions r ON r.dispute_id = d.id
     WHERE d.match_id = $1 ORDER BY d.created_at`,
    [matchId]
  );
  const currentFrameNumber = match.status === "in_progress"
    ? Number(frameResult.rows.find((frame) => frame.status !== "completed")?.frame_number)
    : null;
  const frames = frameResult.rows.map((frame) => {
    const number = Number(frame.frame_number);
    const playersVisible = frame.status === "completed"
      || (match.status === "in_progress" && number === currentFrameNumber)
      || canViewUpcomingSelections;
    return {
      number,
      type: frame.frame_type,
      status: frame.status,
      outcome: frame.outcome_type,
      winnerSide: frame.winner_side === null ? null : Number(frame.winner_side),
      forfeitingSide: frame.forfeiting_side === null ? null : Number(frame.forfeiting_side),
      completedAt: frame.completed_at,
      durationMilliseconds: frame.duration_milliseconds == null ? null : Number(frame.duration_milliseconds),
      timingStatus: frame.timing_status,
      playersVisible,
      players: playersVisible ? frame.players : [],
      event: playersVisible ? frame.frame_events?.[0] ?? null : null
    };
  });
  return {
    match,
    frames,
    confirmations: confirmationResult.rows.map((row) => ({
      side: Number(row.side), action: row.action, userId: row.confirmed_by,
      occurredAt: row.occurred_at, isCurrent: row.is_current === true
    })),
    disputes: disputeResult.rows.map((row) => ({
      id: row.id, frameNumber: row.frame_number === null ? null : Number(row.frame_number),
      reason: row.reason, raisedBy: row.raised_by, createdAt: row.created_at,
      resolvedBy: row.resolved_by ?? null, resolution: row.resolution ?? null, resolvedAt: row.resolved_at ?? null
    }))
  };
}

function raceFormatFromDetails(details) {
  try {
    return normalizeRaceFormat(details);
  } catch (error) {
    invalid(error.message);
  }
}

function assertFrameMaterializationBudget(matchCount, framesPerMatch) {
  try {
    return assertFormatFrameBudget(matchCount, framesPerMatch);
  } catch (error) {
    invalid(error.message);
  }
}

function rejectBestOf(details) {
  if (Object.hasOwn(details, "bestOf")) {
    invalid("Best-of is not supported. Configure the number of frame wins required to win the match.");
  }
}

export function createMatchStore(database, options = {}) {
  // The guarded disposable integration fixture opts into narrowly scoped
  // SECURITY DEFINER correction functions when the API role has no direct
  // DELETE privilege. Production callers retain the established path until a
  // separately reviewed forward migration establishes that function contract.
  const useScopedCorrectionFunctions = options.scopedCorrectionFunctions === true;
  // Event guest lifecycle writes remain opt-in to a prepared isolated schema.
  // The HTTP factory does not set this option until database and browser
  // acceptance have passed, so the public route continues to fail closed.
  const eventGuestMatchLifecycleEnabled = options.eventGuestMatchLifecycle === true
    && process.env.NODE_ENV !== "production"
    && process.env.BREAKDISH_EVENT_GUEST_ENTRANTS_ENABLED === "true"
    && process.env.BREAKDISH_EVENT_GUEST_MATCH_ENGINE_ENABLED === "true";
  // Direct Competitive Singles challenges are invitation-backed and remain
  // disabled in production until their isolated schema and acceptance gates
  // have passed. Generic match creation can never open this capability.
  const competitiveSinglesInvitationsEnabled = options.competitiveSinglesInvitations === true
    && process.env.NODE_ENV !== "production"
    && process.env.BREAKDISH_COMPETITIVE_SINGLES_INVITATIONS_ENABLED === "true";
  const shadowFlyerModeEnabled = options.shadowFlyerModeEnabled === true && process.env.NODE_ENV !== "production";
  const delegatedFlyerDisputeResolutionEnabled = options.delegatedFlyerDisputeResolution === true &&
    process.env.NODE_ENV !== "production";
  const oneVisitClearanceEnabled = options.oneVisitClearanceEnabled === true && oneVisitClearanceCapabilityEnabled();
  const matchWithDetails = (client, matchId, viewerId) =>
    readMatchDetails(client, matchId, viewerId, oneVisitClearanceEnabled);
  const leagueTableReservationsEnabled = options.leagueTableReservationsEnabled === true && process.env.NODE_ENV !== "production";
  // Persistent single-operator scoring remains closed until its candidate SQL
  // and runtime-role execute grants have passed the separate DB acceptance.
  const scoringControlEnabled = options.scoringControlEnabled === true && process.env.NODE_ENV !== "production" &&
    process.env.BREAKDISH_MATCH_SCORING_CONTROL_ENABLED === "true";
  function requireScoringControlEnabled() {
    if (!scoringControlEnabled) {
      throw new LeagueStoreError(503, "Persistent scoring control is not enabled for this environment.");
    }
  }
  function requireLeagueTableReservationsEnabled() {
    if (!leagueTableReservationsEnabled) {
      throw new LeagueStoreError(503, "Persistent league table bookings are not enabled for this environment.");
    }
  }
  async function assertScoringOperator(client, match, actorId, expectedRevision) {
    if (!scoringControlEnabled) return;
    const expected = normalizeExpectedMatchRevision(expectedRevision);
    if (expected === null) invalid("Reload the saved match before changing the scoreboard.");
    await client.query(
      "SELECT public.breakdish_assert_match_scoring_operator($1,$2::bigint)",
      [match.id, expected]
    );
  }
  async function requireScoringActionOperator(client, match, actorId, allowedStatuses, expectedRevision) {
    if (!allowedStatuses.includes(match.status)) {
      await requireMatchOperator(client, match, actorId, allowedStatuses);
      return;
    }
    if (scoringControlEnabled && match.status === "in_progress") {
      // Recheck current participant/delegated administrator authority in the
      // same transaction. Event assignments, league roles and the global
      // platform role are locked so a concurrent revocation cannot race a
      // scoring write. The SQL boundary then verifies actor-bound control and
      // the saved revision.
      await requireCurrentScoringAuthority(client, match, actorId, allowedStatuses);
      await assertScoringOperator(client, match, actorId, expectedRevision);
      return;
    }
    await requireMatchOperator(client, match, actorId, allowedStatuses);
  }
  function mapScoringControl(row) {
    return {
      matchId: row.match_id,
      status: row.match_status,
      operatorUserId: row.operator_user_id || null,
      operatorDisplayName: row.operator_display_name || null,
      version: row.control_version == null ? null : String(row.control_version),
      heartbeatAt: row.heartbeat_at || null,
      leaseExpiresAt: row.lease_expires_at || null,
      expectedMatchRevision: row.expected_match_revision == null ? null : String(row.expected_match_revision),
      currentMatchRevision: row.current_match_revision == null ? null : String(row.current_match_revision),
      isCurrentOperator: row.actor_is_operator === true,
      canScore: row.actor_can_score === true
    };
  }
  return {
    capabilities: Object.freeze({
      databaseInvitationClock: useScopedCorrectionFunctions && process.env.NODE_ENV === "test" &&
        process.env.BREAKDISH_COORDINATED_DB_01_04_ONLY === "1",
      eventGuestMatchLifecycleAvailable: eventGuestMatchLifecycleEnabled
    }),
    async listHistoricResultLeagues() {
      return withReadOnlyTransaction(database, async (client) => {
        const result = await client.query(
          `SELECT l.id, l.name, l.slug, l.location,
             count(DISTINCT s.id)::integer AS season_count,
             count(DISTINCT m.id)::integer AS result_count
           FROM leagues l
           JOIN seasons s ON s.league_id = l.id AND s.status = 'completed'
           JOIN matches m ON m.league_id = l.id AND m.season_id = s.id
             AND m.status = 'completed' AND m.is_official = true
             AND m.match_type IN ('team_league', 'singles_league', 'doubles_league')
           WHERE l.status IN ('open', 'active')
           GROUP BY l.id
           ORDER BY lower(l.name), l.id`
        );
        return result.rows.map((row) => ({
          id: row.id, name: row.name, slug: row.slug, location: row.location,
          seasonCount: Number(row.season_count), resultCount: Number(row.result_count)
        }));
      });
    },

    async listHistoricResultSeasons(leagueId) {
      const leagueKey = cleanUuid(leagueId, "league ID");
      return withReadOnlyTransaction(database, async (client) => {
        const result = await client.query(
          `SELECT s.id, s.name, s.starts_on, s.ends_on,
             count(DISTINCT m.id)::integer AS result_count
           FROM leagues l
           JOIN seasons s ON s.league_id = l.id AND s.status = 'completed'
           JOIN matches m ON m.league_id = l.id AND m.season_id = s.id
             AND m.status = 'completed' AND m.is_official = true
             AND m.match_type IN ('team_league', 'singles_league', 'doubles_league')
           WHERE l.id = $1 AND l.status IN ('open', 'active')
           GROUP BY s.id
           ORDER BY s.starts_on DESC NULLS LAST, s.created_at DESC, s.id`,
          [leagueKey]
        );
        return result.rows.map((row) => ({
          id: row.id, name: row.name, startsOn: row.starts_on, endsOn: row.ends_on,
          resultCount: Number(row.result_count)
        }));
      });
    },

    async listMatches(filters = {}, viewerId = null, options = {}) {
      const queryMatches = async (client) => {
        const eventGuestEnabled = eventGuestDatabaseEnabled();
        const values = [];
        const clauses = [];
        for (const [key, value, column] of [
          ["leagueId", filters.leagueId, "sb.league_id"],
          ["seasonId", filters.seasonId, "sb.season_id"],
          ["tournamentEventId", filters.tournamentEventId, "sb.tournament_event_id"]
        ]) {
          if (value !== undefined) {
            values.push(cleanUuid(value, key));
            clauses.push(`${column} = $${values.length}`);
          }
        }
        let viewerPlaceholder = null;
        if (viewerId) {
          values.push(viewerId);
          viewerPlaceholder = `$${values.length}`;
          clauses.push(`(
            (sb.match_type = 'casual_singles' AND m.created_by = ${viewerPlaceholder})
            OR (sb.match_type = 'competitive_singles' AND EXISTS (
              SELECT 1 FROM match_participants competitive_participant
              WHERE competitive_participant.match_id = sb.match_id
                AND competitive_participant.user_id = ${viewerPlaceholder}
            ))
            OR (sb.match_type = 'practice' AND (m.created_by = ${viewerPlaceholder} OR EXISTS (
              SELECT 1 FROM match_participants mp WHERE mp.match_id = sb.match_id AND mp.user_id = ${viewerPlaceholder}
            )))
            OR (sb.match_type = 'money_match' AND (m.created_by = ${viewerPlaceholder} OR EXISTS (
              SELECT 1 FROM match_participants mp WHERE mp.match_id = sb.match_id AND mp.user_id = ${viewerPlaceholder}
            ) OR EXISTS (SELECT 1 FROM money_match_terms mt WHERE mt.match_id = sb.match_id AND mt.appointed_admin_id = ${viewerPlaceholder})))
            OR sb.match_type NOT IN ('practice', 'money_match', 'casual_singles', 'competitive_singles')
          )`);
        } else {
          clauses.push("sb.match_type NOT IN ('practice', 'money_match', 'casual_singles', 'competitive_singles')");
        }
        // Event matches remain private until an explicit publication state exists.
        // Current scoped event result managers can also discover their event's
        // private scoreboard; Shadow/Test visibility remains separately gated.
        clauses.push(viewerId
          ? `(sb.match_type <> 'tournament_flyer' OR EXISTS (
               SELECT 1 FROM tournament_events event_visibility
               WHERE event_visibility.id = sb.tournament_event_id
                 AND (event_visibility.created_by = ${viewerPlaceholder}
                   OR ${shadowFlyerModeEnabled ? "(event_visibility.event_mode='official' AND " : ""}EXISTS (SELECT 1 FROM match_participants event_participant
                     WHERE event_participant.match_id = sb.match_id AND event_participant.user_id = ${viewerPlaceholder})${shadowFlyerModeEnabled ? ")" : ""}
                   OR (${shadowFlyerModeEnabled ? "event_visibility.event_mode='official' AND " : ""}public.breakdish_event_has_permission(event_visibility.id,${viewerPlaceholder},'manage_draw'))
                   OR (${shadowFlyerModeEnabled ? "event_visibility.event_mode='official' AND " : ""}public.breakdish_event_has_permission(event_visibility.id,${viewerPlaceholder},'manage_disputes'))
                   ${shadowFlyerModeEnabled ? `OR (event_visibility.event_mode='shadow_test' AND (
                     public.breakdish_event_has_permission(event_visibility.id,${viewerPlaceholder},'view_private') OR
                     public.breakdish_event_has_permission(event_visibility.id,${viewerPlaceholder},'manage_event')))`:""}
             ))`
          : `sb.match_type <> 'tournament_flyer'`);
        if (filters.type !== undefined) {
          if (!MATCH_TYPES.has(filters.type)) invalid("Choose a supported match category.");
          values.push(filters.type); clauses.push(`sb.match_type = $${values.length}`);
        }
        if (filters.status !== undefined) {
          if (!MATCH_STATUSES.has(filters.status)) invalid("Choose a supported match status.");
          values.push(filters.status); clauses.push(`sb.status = $${values.length}`);
        }
        if (options.excludeTestOnly === true) clauses.push("m.test_only = false");
        if (options.publicLatestResults === true) {
          clauses.push("sb.status = 'completed'");
          clauses.push("sb.is_official = true");
          clauses.push("m.test_only = false");
          clauses.push("sb.match_type IN ('team_league', 'singles_league', 'doubles_league')");
        }
        if (options.historicResults === true) {
          clauses.push(`sb.status = 'completed'
            AND sb.is_official = true
            AND sb.match_type IN ('team_league', 'singles_league', 'doubles_league')
            AND EXISTS (
              SELECT 1 FROM seasons historic_season
              JOIN leagues historic_league ON historic_league.id = historic_season.league_id
              WHERE historic_season.id = sb.season_id
                AND historic_season.league_id = sb.league_id
                AND historic_season.status = 'completed'
                AND historic_league.status IN ('open', 'active')
            )`);
        }
        // The public live feed is a minimal scoreboard. Only a viewer with a
        // match-scoped or competition-organiser relationship may receive the
        // frame/event projection. Keep the identity decision in SQL so a
        // caller cannot infer it from request-supplied role data.
        const viewerCanSeeMatchDetails = viewerId ? `(
          m.created_by = ${viewerPlaceholder}
          OR EXISTS (SELECT 1 FROM match_participants mp
            WHERE mp.match_id = sb.match_id AND mp.user_id = ${viewerPlaceholder})
          OR EXISTS (SELECT 1 FROM league_memberships lm
            WHERE lm.league_id = sb.league_id AND lm.user_id = ${viewerPlaceholder}
              AND lm.status = 'active' AND lm.role IN ('owner', 'administrator'))
          OR EXISTS (SELECT 1 FROM tournament_events te_view
            WHERE te_view.id = sb.tournament_event_id AND (
              te_view.created_by = ${viewerPlaceholder}
              OR (${shadowFlyerModeEnabled ? "te_view.event_mode='official' AND " : ""}public.breakdish_event_has_permission(te_view.id,${viewerPlaceholder},'manage_draw'))
              OR (${shadowFlyerModeEnabled ? "te_view.event_mode='official' AND " : ""}public.breakdish_event_has_permission(te_view.id,${viewerPlaceholder},'manage_disputes'))
            ))
          OR EXISTS (SELECT 1 FROM money_match_terms mt
            WHERE mt.match_id = sb.match_id AND mt.appointed_admin_id = ${viewerPlaceholder})
          OR (sb.match_type = 'team_league' AND EXISTS (
            SELECT 1 FROM team_registrations tr
            WHERE tr.user_id = ${viewerPlaceholder} AND tr.league_id = sb.league_id AND tr.season_id = sb.season_id
              AND tr.team_id IN (sb.home_team_id, sb.away_team_id) AND tr.ended_at IS NULL
              AND EXISTS (SELECT 1 FROM league_memberships active_lm
                WHERE active_lm.league_id = tr.league_id AND active_lm.user_id = tr.user_id
                  AND active_lm.status = 'active')
          ))
        )` : "false";
        const viewerCanOperateLiveMatch = viewerId ? `(
          EXISTS (SELECT 1 FROM match_participants mp
            WHERE mp.match_id = sb.match_id AND mp.user_id = ${viewerPlaceholder})
          OR (sb.match_type = 'team_league' AND EXISTS (
            SELECT 1 FROM team_registrations tr
            WHERE tr.user_id = ${viewerPlaceholder} AND tr.league_id = sb.league_id AND tr.season_id = sb.season_id
              AND tr.team_id IN (sb.home_team_id, sb.away_team_id) AND tr.ended_at IS NULL
              AND EXISTS (SELECT 1 FROM league_memberships active_lm
                WHERE active_lm.league_id = tr.league_id AND active_lm.user_id = tr.user_id
                  AND active_lm.status = 'active')
          ))
        )` : "false";
        const currentFrameSelect = options.includeCurrentFrame
          ? `current_frame.current_frame, ${viewerCanSeeMatchDetails} AS viewer_can_view_details`
          : "NULL::jsonb AS current_frame";
        const currentFrameJoin = options.includeCurrentFrame ? `
           LEFT JOIN LATERAL (
             SELECT jsonb_build_object(
               'number', f.frame_number,
               'type', sf.frame_type,
               'status', f.status,
               'outcome', f.outcome_type,
               'winnerSide', f.winner_side,
               'players', coalesce((
                 SELECT jsonb_agg(jsonb_build_object(
                   'side', fp.side, 'slot', fp.slot_number, 'userId', fp.user_id,
                   'guestId', fp.guest_participant_id,
                   'name', coalesce(pp.display_name, u.name, gp.display_name, ${eventGuestEnabled ? "event_entry.guest_display_name" : "NULL::text"}),
                   'isGuest', ${eventGuestEnabled ? "fp.guest_participant_id IS NOT NULL OR event_entry.guest_display_name IS NOT NULL" : "fp.guest_participant_id IS NOT NULL"}, 'isBye', fp.is_bye
                 ) ORDER BY fp.side, fp.slot_number)
                 FROM match_frame_players fp
                 LEFT JOIN "user" u ON u.id = fp.user_id
                 LEFT JOIN player_profiles pp ON pp.user_id = fp.user_id
                 LEFT JOIN match_guest_participants gp ON gp.id = fp.guest_participant_id AND gp.match_id = fp.match_id
                 ${eventGuestEnabled ? "LEFT JOIN competition_entries event_entry ON event_entry.id=fp.event_entry_id" : ""}
                 WHERE fp.match_id = f.match_id AND fp.frame_number = f.frame_number
               ), '[]'::jsonb),
               'event', (
                 SELECT jsonb_build_object('type', e.event_type, 'userId', e.user_id)
                 FROM match_frame_events e
                 WHERE e.match_id = f.match_id AND e.frame_number = f.frame_number
                 ORDER BY e.recorded_at DESC, e.id DESC LIMIT 1
               )
             ) AS current_frame
             FROM match_frames f
             JOIN match_format_snapshots s ON s.match_id = f.match_id AND s.id = f.snapshot_id
             JOIN match_format_snapshot_frames sf ON sf.snapshot_id = s.id AND sf.frame_number = f.frame_number
             WHERE f.match_id = sb.match_id AND f.status <> 'completed'
               AND ${viewerCanOperateLiveMatch}
             ORDER BY f.frame_number LIMIT 1
           ) current_frame ON true` : "";
        const limitClause = options.publicLatestResults === true ? "LIMIT 5" : options.unlimited === true ? "" : "LIMIT 100";
        const orderClause = options.publicLatestResults === true
          ? "ORDER BY sb.completed_at DESC NULLS LAST, sb.match_id"
          : "ORDER BY sb.scheduled_at NULLS LAST, sb.created_at DESC";
        const eventSideJoin = eventGuestEnabled ? `
           LEFT JOIN LATERAL (
             SELECT string_agg(coalesce(entry_row.guest_display_name,profile_row.display_name,user_row.name,entry_row.entry_label), ' / ' ORDER BY side_row.side) FILTER (WHERE side_row.side=1) AS side_one_name,
                    string_agg(coalesce(entry_row.guest_display_name,profile_row.display_name,user_row.name,entry_row.entry_label), ' / ' ORDER BY side_row.side) FILTER (WHERE side_row.side=2) AS side_two_name
               FROM match_event_entry_sides side_row
               JOIN competition_entries entry_row ON entry_row.id=side_row.entry_id
               LEFT JOIN LATERAL (SELECT user_id FROM competition_entry_participants WHERE entry_id=entry_row.id ORDER BY user_id LIMIT 1) entry_player ON true
               LEFT JOIN "user" user_row ON user_row.id=entry_player.user_id
               LEFT JOIN player_profiles profile_row ON profile_row.user_id=entry_player.user_id
              WHERE side_row.match_id=sb.match_id
           ) event_sides ON true` : "";
        const eventSideOneName = eventGuestEnabled ? "event_sides.side_one_name" : "NULL::text";
        const eventSideTwoName = eventGuestEnabled ? "event_sides.side_two_name" : "NULL::text";
        const result = await client.query(
          `SELECT ${MATCH_SCOREBOARD_PROJECTION}, m.confirmation_mode, fs.race_to, ${currentFrameSelect},
             l.name AS league_name, d.name AS division_name, ht.name AS home_team_name,
             at.name AS away_team_name, te.name AS tournament_name, te.status AS tournament_event_status,
             te.rules_snapshot AS event_rules_snapshot,
             coalesce(hp.display_names,${eventSideOneName}) AS home_side_name,
             coalesce(ap.display_names,guest.display_name,${eventSideTwoName}) AS away_side_name,
             guest.display_name AS guest_opponent_name, guest.recorded_at AS guest_recorded_at
           FROM match_scoreboard sb
           JOIN matches m ON m.id = sb.match_id
           LEFT JOIN match_format_snapshots fs ON fs.match_id = sb.match_id
           LEFT JOIN leagues l ON l.id = sb.league_id
           LEFT JOIN divisions d ON d.id = sb.division_id
           LEFT JOIN teams ht ON ht.id = sb.home_team_id
           LEFT JOIN teams at ON at.id = sb.away_team_id
           LEFT JOIN tournament_events te ON te.id = sb.tournament_event_id
           LEFT JOIN LATERAL (
             SELECT string_agg(coalesce(pp.display_name, u.name),
               CASE WHEN sb.match_type = 'doubles_league' THEN ' / ' ELSE ' & ' END
               ORDER BY coalesce(pp.display_name, u.name)) AS display_names
             FROM match_participants mp JOIN "user" u ON u.id = mp.user_id
             LEFT JOIN player_profiles pp ON pp.user_id = mp.user_id
             WHERE mp.match_id = sb.match_id AND mp.side = 1
           ) hp ON true
           LEFT JOIN LATERAL (
             SELECT string_agg(coalesce(pp.display_name, u.name),
               CASE WHEN sb.match_type = 'doubles_league' THEN ' / ' ELSE ' & ' END
               ORDER BY coalesce(pp.display_name, u.name)) AS display_names
             FROM match_participants mp JOIN "user" u ON u.id = mp.user_id
             LEFT JOIN player_profiles pp ON pp.user_id = mp.user_id
             WHERE mp.match_id = sb.match_id AND mp.side = 2
           ) ap ON true
           LEFT JOIN match_guest_participants guest ON guest.match_id = sb.match_id
           ${eventSideJoin}
           ${currentFrameJoin}
           ${clauses.length ? `WHERE ${clauses.join(" AND ")}` : ""}
           ${orderClause} ${limitClause}`,
          values
        );
        return result.rows.map((row) => {
          const match = toMatch(row);
          return options.includeCurrentFrame
            ? { ...match, viewerCanViewDetails: row.viewer_can_view_details === true }
            : match;
        });
      };
      return options.historicResults === true || options.publicLatestResults === true
        ? withReadOnlyTransaction(database, queryMatches)
        : withTransaction(database, null, queryMatches);
    },

    async listPublicNearbyMatches(kind) {
      if (!new Set(["live", "upcoming"]).has(kind)) invalid("Choose live or upcoming public matches.");
      const status = kind === "live" ? "in_progress" : "scheduled";
      return withReadOnlyTransaction(database, async (client) => {
        const result = await client.query(
          `SELECT m.id, sb.match_type, sb.status, sb.is_official, m.test_only,
             sb.home_team_id, sb.away_team_id, ht.name AS home_team_name, at.name AS away_team_name,
             hp.display_names AS home_side_name, ap.display_names AS away_side_name,
             sb.home_score, sb.away_score, sb.scheduled_at,
             venue_location.venue_name, venue_location.venue_town, venue_location.venue_postcode,
             venue_location.latitude, venue_location.longitude
           FROM matches m
           JOIN match_scoreboard sb ON sb.match_id=m.id
           LEFT JOIN teams ht ON ht.id=sb.home_team_id
           LEFT JOIN teams at ON at.id=sb.away_team_id
           LEFT JOIN LATERAL (
             SELECT string_agg(coalesce(pp.display_name,u.name),
               CASE WHEN sb.match_type='doubles_league' THEN ' / ' ELSE ' & ' END
               ORDER BY coalesce(pp.display_name,u.name)) AS display_names
             FROM match_participants mp JOIN "user" u ON u.id=mp.user_id
             LEFT JOIN player_profiles pp ON pp.user_id=mp.user_id
             WHERE mp.match_id=m.id AND mp.side=1
           ) hp ON true
           LEFT JOIN LATERAL (
             SELECT string_agg(coalesce(pp.display_name,u.name),
               CASE WHEN sb.match_type='doubles_league' THEN ' / ' ELSE ' & ' END
               ORDER BY coalesce(pp.display_name,u.name)) AS display_names
             FROM match_participants mp JOIN "user" u ON u.id=mp.user_id
             LEFT JOIN player_profiles pp ON pp.user_id=mp.user_id
             WHERE mp.match_id=m.id AND mp.side=2
           ) ap ON true
           LEFT JOIN LATERAL (
             SELECT v.name AS venue_name, v.town AS venue_town, v.postcode AS venue_postcode,
                    latest.latitude, latest.longitude
             FROM venues v
             JOIN LATERAL (
               SELECT status, latitude, longitude FROM venue_location_verification_events
                WHERE venue_id=v.id ORDER BY id DESC LIMIT 1
             ) latest ON latest.status='verified'
             WHERE v.id=m.venue_id AND v.verification_status='verified'
           ) venue_location ON true
           WHERE sb.match_type IN ('team_league','singles_league','doubles_league')
             AND sb.is_official=true AND m.test_only=false AND sb.status=$1
           ORDER BY sb.scheduled_at NULLS LAST, sb.created_at DESC, m.id`,
          [status]
        );
        return result.rows.map((row) => ({
          id: row.id,
          type: row.match_type,
          status: row.status === "in_progress" ? "live" : "scheduled",
          isOfficial: row.is_official === true,
          testOnly: row.test_only === true,
          homeTeam: row.home_team_name ?? null,
          awayTeam: row.away_team_name ?? null,
          homeSideName: row.home_side_name ?? null,
          awaySideName: row.away_side_name ?? null,
          homeScore: Number(row.home_score || 0),
          awayScore: Number(row.away_score || 0),
          scheduledAt: row.scheduled_at,
          publicSummary: true,
          venueLocation: row.latitude == null || row.longitude == null ? null : {
            name: row.venue_name,
            town: row.venue_town,
            postcode: row.venue_postcode,
            latitude: Number(row.latitude),
            longitude: Number(row.longitude),
            verificationStatus: "verified",
            publiclyAccessible: true,
            precision: "approximate_postcode"
          }
        }));
      });
    },

    async listMatchVenueMappingHistory(actorId, matchId) {
      const actor = cleanAccountId(actorId, "account ID");
      const matchKey = cleanUuid(matchId, "match ID");
      return withTransaction(database, actor, async (client) => {
        await requireSuperAdminForUnscopedEventAdmin(client, actor);
        const result = await client.query(
          `SELECT id,match_id,old_venue_id,new_venue_id,actor_user_id,reason,occurred_at
             FROM match_venue_mapping_events WHERE match_id=$1 ORDER BY id`, [matchKey]
        );
        return result.rows.map((row) => ({
          id: row.id, matchId: row.match_id, previousVenueId: row.old_venue_id,
          venueId: row.new_venue_id, actorUserId: row.actor_user_id,
          reason: row.reason, occurredAt: row.occurred_at
        }));
      });
    },

    async mapMatchVenue(actorId, matchId, venueId, reason) {
      const actor = cleanAccountId(actorId, "account ID");
      const matchKey = cleanUuid(matchId, "match ID");
      const venueKey = venueId == null ? null : cleanUuid(venueId, "venue ID");
      if (typeof reason !== "string" || !reason.trim() || reason.trim().length > 1000) {
        invalid("Provide a mapping reason of up to 1000 characters.");
      }
      return withTransaction(database, actor, async (client) => {
        await requireSuperAdminForUnscopedEventAdmin(client, actor, { lockAssignment: true });
        const match = await requireMatch(client, matchKey, true);
        if (!ROUND_ROBIN_TYPES.has(match.match_type) || match.is_official !== true || match.test_only === true) {
          throw new LeagueStoreError(409, "Only a public competitive match can be associated with a verified venue.");
        }
        await client.query("SELECT set_config('breakdish.allow_admin_amendment', 'on', true)");
        await client.query("SELECT set_config('breakdish.audit_action', $1, true)", [venueKey ? "venue_mapped" : "venue_unmapped"]);
        await client.query("SELECT set_config('breakdish.venue_mapping_reason', $1, true)", [reason.trim()]);
        const updated = await client.query(
          "UPDATE matches SET venue_id=$2 WHERE id=$1 RETURNING id, venue_id",
          [matchKey, venueKey]
        );
        return { matchId: updated.rows[0].id, venueId: updated.rows[0].venue_id };
      });
    },

    async getMatch(matchId, viewerId = null) {
      return withTransaction(database, viewerId, async (client) => {
        const match = await requireMatch(client, cleanUuid(matchId, "match ID"));
        let privateViewerPermitted = false;
        let isShadowFlyerMatch = false;
        if (shadowFlyerModeEnabled && match.match_type === "tournament_flyer" && match.tournament_event_id) {
          const visibility = await client.query(
            `SELECT event_mode,created_by FROM tournament_events WHERE id=$1`, [match.tournament_event_id]
          );
          if (visibility.rows[0]?.event_mode === "shadow_test") {
            isShadowFlyerMatch = true;
            if (!viewerId) throw new LeagueStoreError(404,"This match could not be found.");
            const permitted = visibility.rows[0].created_by === viewerId || (await client.query(
              `SELECT public.breakdish_event_has_permission($1,$2,'view_private') OR
                      public.breakdish_event_has_permission($1,$2,'manage_event') AS permitted`,
              [match.tournament_event_id,viewerId]
            )).rows[0]?.permitted === true;
            if (!permitted) throw new LeagueStoreError(404,"This match could not be found.");
            privateViewerPermitted = true;
          }
        }
        if (match.match_type === "casual_singles" || match.confirmation_mode === "owner_attestation") {
          if (!viewerId) throw new LeagueStoreError(401, "Sign in to view this private match.");
          if (match.created_by !== viewerId) throw new LeagueStoreError(404, "This match could not be found.");
          privateViewerPermitted = true;
        } else if (["practice", "money_match", "competitive_singles"].includes(match.match_type)) {
          if (!viewerId) throw new LeagueStoreError(401, "Sign in to view this private match.");
          const permitted = await client.query(
            `SELECT 1 FROM matches m WHERE m.id = $1 AND (m.created_by = $2 OR EXISTS (
               SELECT 1 FROM match_participants mp WHERE mp.match_id = m.id AND mp.user_id = $2
             ) OR EXISTS (
               SELECT 1 FROM money_match_terms mt WHERE mt.match_id = m.id AND mt.appointed_admin_id = $2
             ))`,
            [match.id, viewerId]
          );
          if (!permitted.rows[0]) throw new LeagueStoreError(403, "Only a recorded participant or an authorized match administrator can view this private match.");
          privateViewerPermitted = true;
        }
        const details = await matchWithDetails(client, match.id, viewerId);
        if (isShadowFlyerMatch) details.match.eventMode = "shadow_test";
        const canCorrectFlyerFrameResults = Boolean(viewerId && match.match_type === "tournament_flyer" &&
          match.tournament_event_id && match.is_official === true && match.test_only !== true &&
          ["completed", "disputed"].includes(match.status) &&
          await hasReasonedFlyerFrameCorrectionCapability(client) &&
          await canAmendFlyerResult(client, match, viewerId));
        const canOperate = await canOperateMatch(client, match, viewerId);
        let scoringControl = null;
        let canAdministerScoringControl = false;
        if (scoringControlEnabled && viewerId && match.status === "in_progress") {
          canAdministerScoringControl = await hasMatchOrganizerPermission(client, match, viewerId);
          if (!canAdministerScoringControl) {
            const platformRole = await client.query(
              "SELECT 1 FROM platform_roles WHERE user_id=$1 AND role='super_admin' LIMIT 1", [viewerId]
            );
            canAdministerScoringControl = Boolean(platformRole.rows[0]);
          }
        }
        if (scoringControlEnabled && viewerId && (canOperate || canAdministerScoringControl) && match.status === "in_progress") {
          const control = await client.query(
            "SELECT * FROM public.breakdish_get_match_scoring_control($1)", [match.id]
          );
          if (control.rows[0]) scoringControl = mapScoringControl(control.rows[0]);
        }
        const canConfirm = ["awaiting_confirmation", "disputed"].includes(match.status);
        const confirmableSides = [];
        if (viewerId && canConfirm) {
          for (const side of [1, 2]) {
            const latest = details.confirmations.find((confirmation) => confirmation.side === side);
            if (latest?.action !== "confirmed" || latest.isCurrent !== true) {
              if (await canConfirmForSide(client, match, viewerId, side)) confirmableSides.push(side);
            }
          }
        }
        const canViewAudit = await canViewMatchAudit(client, match, viewerId);
        const canViewDetails = privateViewerPermitted || canOperate || canViewAudit || canAdministerScoringControl
          || await hasMatchOrganizerPermission(client, match, viewerId);
        const retractableSides = [];
        if (viewerId && ["awaiting_confirmation", "disputed"].includes(match.status)) {
          for (const confirmation of details.confirmations) {
            if (confirmation.action !== "confirmed" || confirmation.isCurrent !== true) continue;
            const side = confirmation.side;
            if (await canConfirmForSide(client, match, viewerId, side)
              && !await hasConfirmedForOtherSide(client, match.id, viewerId, side)) {
              retractableSides.push(side);
            }
          }
        }
        return {
          ...details,
          match: { ...details.match, scoringControl },
          permissions: {
            canOperate,
            canViewDetails,
            canStart: match.status === "scheduled" && canOperate,
            canScore: match.status === "in_progress" && (canOperate || canAdministerScoringControl) &&
              (!scoringControlEnabled || scoringControl?.canScore === true),
            canManageScoringControl: scoringControlEnabled && match.status === "in_progress" &&
              (canOperate || canAdministerScoringControl),
            canAdministerScoringControl,
            canEndEarly: match.status === "in_progress" &&
              ["practice", "casual_singles"].includes(match.match_type) && canOperate,
            canRaiseDispute: canConfirm && await canOperateMatch(client, match, viewerId, ["awaiting_confirmation", "disputed"]),
            canResolveDispute: await canResolveFlyerDispute(client, match, viewerId, {
              delegatedManagersEnabled: delegatedFlyerDisputeResolutionEnabled
            }),
            canCorrectFrameResults: canCorrectFlyerFrameResults,
            canCorrectGuestName: Boolean(match.confirmation_mode === "owner_attestation" && match.created_by === viewerId),
            confirmableSides,
            canFinalize: await canFinalizeMatch(client, match, viewerId),
            canViewAudit,
            retractableSides
          }
        };
      });
    },

    async createTournamentEvent(actorId, details) {
      const name = typeof details.name === "string" ? details.name.trim() : "";
      if (!name || name.length > 160) invalid("Enter a tournament or flyer name up to 160 characters.");
      return withTransaction(database, actorId, async (client) => {
        await requireSuperAdminForUnscopedEventAdmin(client, actorId, { lockAssignment: true });
        const created = await client.query(
          `INSERT INTO tournament_events(name, description, venue, starts_at, created_by)
           VALUES($1, $2, $3, $4, $5) RETURNING id, name, description, venue, starts_at, status`,
          [name, details.description ?? null, details.venue ?? null, details.startsAt ?? null, actorId]
        );
        return created.rows[0];
      });
    },

    async listTournamentEvents(actorId) {
      return withReadOnlyTransaction(database, async (client) => {
        await requireSuperAdminForUnscopedEventAdmin(client, actorId);
        const result = await client.query(
          `SELECT id, name, description, venue, starts_at, status
           FROM tournament_events WHERE status <> 'cancelled' ORDER BY starts_at NULLS LAST, created_at DESC LIMIT 100`
        );
        return result.rows;
      });
    },

    async listPublicTournamentEvents() {
      return withReadOnlyTransaction(database, async (client) => {
        // Lifecycle values are not publication consent; this schema has no independent
        // publication state or publish action, so public listing fails closed.
        const result = await client.query(
          `SELECT id, name, description, venue, starts_at, status
           FROM tournament_events
           WHERE false
           ORDER BY starts_at NULLS LAST, created_at DESC LIMIT 100`
        );
        return result.rows;
      });
    },

    async getLeagueFormat(leagueId) {
      return withTransaction(database, null, async (client) => {
        const result = await client.query(
          `SELECT t.id, t.league_id, t.version, t.name, t.race_to, t.created_at
           FROM league_match_format_defaults d
           JOIN league_match_format_templates t ON t.id = d.template_id
           WHERE d.league_id = $1`,
          [cleanUuid(leagueId, "league ID")]
        );
        if (!result.rows[0]) return null;
        const frameRows = await client.query(
          `SELECT frame_number, frame_type FROM league_match_format_template_frames
           WHERE template_id = $1 ORDER BY frame_number`,
          [result.rows[0].id]
        );
        return {
          id: result.rows[0].id, leagueId: result.rows[0].league_id,
          version: Number(result.rows[0].version), name: result.rows[0].name,
          raceTo: result.rows[0].race_to == null ? null : Number(result.rows[0].race_to),
          frames: frameRows.rows.map((frame) => ({ number: Number(frame.frame_number), type: frame.frame_type }))
        };
      });
    },

    async listApprovedDoublesEntries(leagueId, seasonId, actorId) {
      return withTransaction(database, actorId, async (client) => {
        const leagueKey = cleanUuid(leagueId, "league ID");
        const seasonKey = cleanUuid(seasonId, "season ID");
        await requireLeagueManager(client, leagueKey, actorId);
        const season = await client.query("SELECT id FROM seasons WHERE id = $1 AND league_id = $2", [seasonKey, leagueKey]);
        if (!season.rows[0]) throw new LeagueStoreError(404, "This season could not be found in the selected league.");
        const result = await client.query(
          `SELECT ce.id,
             string_agg(pair.display_name, ' / ' ORDER BY pair.display_name, pair.user_id) AS display_name,
             jsonb_agg(jsonb_build_object('userId', pair.user_id, 'displayName', pair.display_name)
               ORDER BY pair.display_name, pair.user_id) AS players
           FROM competition_entries ce
           CROSS JOIN LATERAL (
             SELECT ep.user_id, coalesce(pp.display_name, u.name) AS display_name
             FROM competition_entry_participants ep
             JOIN league_memberships lm ON lm.league_id = ce.league_id AND lm.user_id = ep.user_id AND lm.status = 'active'
             JOIN "user" u ON u.id = ep.user_id
             LEFT JOIN player_profiles pp ON pp.user_id = ep.user_id
             WHERE ep.entry_id = ce.id
           ) pair
           WHERE ce.entry_type = 'doubles_league' AND ce.status = 'approved'
             AND ce.league_id = $1 AND ce.season_id = $2
             AND (SELECT count(*) FROM competition_entry_participants ep WHERE ep.entry_id = ce.id) = 2
           GROUP BY ce.id
           HAVING count(*) = 2
           ORDER BY display_name, ce.id`, [leagueKey, seasonKey]
        );
        return result.rows.map((row) => ({ id: row.id, displayName: row.display_name, players: row.players }));
      });
    },

    async listRoundRobinParticipants(leagueId, seasonId, actorId) {
      const leagueKey = cleanUuid(leagueId, "league ID");
      const seasonKey = cleanUuid(seasonId, "season ID");
      return withReadOnlyTransaction(database, async (client) => {
        await requireLeagueManagerReadOnly(client, leagueKey, actorId);
        const season = await client.query("SELECT status FROM seasons WHERE id = $1 AND league_id = $2", [seasonKey, leagueKey]);
        if (!season.rows[0]) throw new LeagueStoreError(404, "This season could not be found in the selected league.");
        if (season.rows[0].status === "completed") throw new LeagueStoreError(409, "Completed seasons cannot receive new fixtures.");
        const teams = await client.query(
          `SELECT id, name AS label, home_venue AS "homeVenue", division_id AS "divisionId"
           FROM teams WHERE league_id = $1 AND season_id = $2 AND status = 'active'
           ORDER BY lower(name), id`, [leagueKey, seasonKey]
        );
        const singles = await roundRobinParticipants(client, leagueKey, seasonKey, actorId, "singles_league");
        const doubles = await roundRobinParticipants(client, leagueKey, seasonKey, actorId, "doubles_league");
        const divisionRows = await client.query(
          "SELECT id, name FROM divisions WHERE season_id = $1 ORDER BY lower(name), id", [seasonKey]
        );
        return {
          teams: teams.rows,
          singles,
          doubles,
          divisions: divisionRows.rows.map((row) => ({ id: row.id, name: row.name }))
        };
      });
    },

    async previewRoundRobin(leagueId, seasonId, actorId, details) {
      const leagueKey = cleanUuid(leagueId, "league ID");
      const seasonKey = cleanUuid(seasonId, "season ID");
      const config = roundRobinConfig(details);
      return withReadOnlyTransaction(database, async (client) => {
        await requireLeagueManagerReadOnly(client, leagueKey, actorId);
        const season = await client.query("SELECT status FROM seasons WHERE id = $1 AND league_id = $2", [seasonKey, leagueKey]);
        if (!season.rows[0]) throw new LeagueStoreError(404, "This season could not be found in the selected league.");
        if (season.rows[0].status === "completed") throw new LeagueStoreError(409, "Completed seasons cannot receive new fixtures.");
        if (config.divisionId) {
          const division = await client.query("SELECT id FROM divisions WHERE id = $1 AND season_id = $2", [config.divisionId, seasonKey]);
          if (!division.rows[0]) invalid("Choose a division from the selected season.");
        }
        const candidates = await roundRobinParticipants(
          client, leagueKey, seasonKey, actorId, config.type, config.participantIds, config.divisionId
        );
        if (candidates.length !== config.participantIds.length) {
          throw new LeagueStoreError(409, "One or more selected teams or approved entries are no longer eligible. Refresh the participants and try again.");
        }
        const byId = new Map(candidates.map((participant) => [participant.id, participant]));
        const participants = config.participantIds.map((id) => byId.get(id));
        const format = await getLeagueRoundRobinFormat(client, leagueKey);
        const plan = buildRoundRobinPlan(participants, config, format);
        return {
          type: config.type,
          divisionId: config.divisionId,
          meetings: config.meetings,
          intervalDays: config.intervalDays,
          fixtureCount: plan.fixtures.length,
          roundCount: plan.rounds.length,
          rounds: plan.rounds.map((round) => ({ roundNumber: round.roundNumber, scheduledAt: round.scheduledAt,
            bye: round.bye ? { id: round.bye.id, label: round.bye.label } : null,
            fixtures: round.fixtures.map((fixture) => ({
              index: fixture.index, roundNumber: fixture.roundNumber, scheduledAt: fixture.scheduledAt,
              sideOne: { id: fixture.sideOne.id, label: fixture.sideOne.label },
              sideTwo: { id: fixture.sideTwo.id, label: fixture.sideTwo.label }, venue: fixture.venue
            }))
          })),
          format: plan.format
        };
      });
    },

    async saveRoundRobin(leagueId, seasonId, actorId, details) {
      const leagueKey = cleanUuid(leagueId, "league ID");
      const seasonKey = cleanUuid(seasonId, "season ID");
      const config = roundRobinConfig(details);
      if (!Number.isInteger(config.expectedFormatVersion) || config.expectedFormatVersion < 1) {
        invalid("Generate a fresh preview before saving fixtures.");
      }
      return withTransaction(database, actorId, async (client) => {
        await requireLeagueManager(client, leagueKey, actorId);
        const season = await client.query(
          "SELECT status FROM seasons WHERE id = $1 AND league_id = $2 FOR UPDATE", [seasonKey, leagueKey]
        );
        if (!season.rows[0]) throw new LeagueStoreError(404, "This season could not be found in the selected league.");
        if (season.rows[0].status === "completed") throw new LeagueStoreError(409, "Completed seasons cannot receive new fixtures.");
        if (config.divisionId) {
          const division = await client.query("SELECT id FROM divisions WHERE id = $1 AND season_id = $2", [config.divisionId, seasonKey]);
          if (!division.rows[0]) invalid("Choose a division from the selected season.");
        }
        const candidates = await roundRobinParticipants(
          client, leagueKey, seasonKey, actorId, config.type, config.participantIds, config.divisionId, true
        );
        if (candidates.length !== config.participantIds.length) {
          throw new LeagueStoreError(409, "One or more selected teams or approved entries are no longer eligible. Generate a fresh preview.");
        }
        const byId = new Map(candidates.map((participant) => [participant.id, participant]));
        const participants = config.participantIds.map((id) => byId.get(id));
        const format = await getLeagueRoundRobinFormat(client, leagueKey);
        if (format.version !== config.expectedFormatVersion) {
          throw new LeagueStoreError(409, "The league match format changed after this preview. Generate a fresh preview before saving.");
        }
        const plan = buildRoundRobinPlan(participants, config, format);
        const fixtures = fixturesWithPreviewChanges(plan, config);
        if (!fixtures.length) invalid("Keep at least one fixture in the preview before saving.");
        assertFrameMaterializationBudget(fixtures.length, format.frames.length);
        await assertNoExistingRoundRobinCollisions(client, leagueKey, seasonKey, config.divisionId, config.type, fixtures);
        const created = [];
        for (const fixture of fixtures) {
          created.push(await insertRoundRobinMatch(
            client, actorId, leagueKey, seasonKey, config.type, config.divisionId, fixture, format
          ));
        }
        return {
          matches: created,
          savedCount: created.length,
          removedCount: plan.fixtures.length - created.length,
          roundCount: plan.rounds.length,
          byeCount: plan.byes.length,
          formatVersion: format.version
        };
      });
    },

    async setLeagueFormat(leagueId, actorId, details) {
      rejectBestOf(details);
      const name = typeof details.name === "string" && details.name.trim() ? details.name.trim().slice(0, 120) : "Standard league format";
      const { frames, raceTo } = raceFormatFromDetails(details);
      return withTransaction(database, actorId, async (client) => {
        await requireLeagueManager(client, leagueId, actorId);
        const league = await client.query("SELECT id FROM leagues WHERE id = $1 FOR UPDATE", [leagueId]);
        if (!league.rows[0]) throw new LeagueStoreError(404, "This league could not be found.");
        const latest = await client.query("SELECT coalesce(max(version), 0)::integer AS version FROM league_match_format_templates WHERE league_id = $1", [leagueId]);
        const version = Number(latest.rows[0].version) + 1;
        const inserted = await client.query(
          `INSERT INTO league_match_format_templates(league_id, version, name, race_to, created_by)
           VALUES($1, $2, $3, $4, $5) RETURNING id`, [leagueId, version, name, raceTo, actorId]
        );
        const templateId = inserted.rows[0].id;
        await insertTemplateFrames(client, templateId, frames);
        await client.query(
          `INSERT INTO league_match_format_defaults(league_id, template_id, changed_by)
           VALUES($1, $2, $3)
           ON CONFLICT(league_id) DO UPDATE SET template_id = EXCLUDED.template_id,
             changed_by = EXCLUDED.changed_by, changed_at = now()`, [leagueId, templateId, actorId]
        );
        let updatedMatches = 0;
        if (details.applyToFuture === true) {
          const fixtures = await client.query(
            `SELECT m.id, s.id AS snapshot_id FROM matches m
             JOIN match_format_snapshots s ON s.match_id = m.id
             JOIN seasons sea ON sea.id = m.season_id
             WHERE m.league_id = $1 AND m.status = 'scheduled' AND m.started_at IS NULL
               AND sea.status <> 'completed'
               AND m.scheduled_at > now()
               AND NOT EXISTS (SELECT 1 FROM match_frame_players fp WHERE fp.match_id = m.id)
             FOR UPDATE OF m, s`, [leagueId]
          );
          assertFrameMaterializationBudget(fixtures.rowCount + 1, frames.length); // include the new league template
          for (const fixture of fixtures.rows) {
            await replaceSnapshotFrames(client, fixture.id, fixture.snapshot_id, templateId, version, name, raceTo, actorId, useScopedCorrectionFunctions);
            updatedMatches++;
          }
        }
        return { id: templateId, leagueId, version, name, raceTo, frames: frames.map((frame) => ({ number: frame.frameNumber, type: frame.type })), updatedMatches };
      });
    },

    async applyLeagueFormatToMatch(matchId, actorId) {
      return withTransaction(database, actorId, async (client) => {
        const match = await lockManagedLeagueMatch(client, matchId, actorId);
        if (!match.league_id || match.status !== "scheduled" || !match.scheduled_at || new Date(match.scheduled_at) <= new Date()) {
          throw new LeagueStoreError(409, "Only a future, unstarted league fixture can receive the current default format.");
        }
        await assertFixtureSeasonEditable(client, match);
        const current = await client.query(
          `SELECT t.id, t.version, t.name, t.race_to FROM league_match_format_defaults d
           JOIN league_match_format_templates t ON t.id = d.template_id WHERE d.league_id = $1`, [match.league_id]
        );
        if (!current.rows[0]) throw new LeagueStoreError(409, "This league has not configured a match format yet.");
        if (current.rows[0].race_to == null) throw new LeagueStoreError(409, "Update the league format and set its Race-to target before applying it to a fixture.");
        const snapshot = await client.query("SELECT id FROM match_format_snapshots WHERE match_id = $1", [match.id]);
        if (!snapshot.rows[0]) throw new LeagueStoreError(409, "This fixture has no match-format snapshot.");
        await replaceSnapshotFrames(client, match.id, snapshot.rows[0].id, current.rows[0].id, current.rows[0].version, current.rows[0].name, Number(current.rows[0].race_to), actorId, useScopedCorrectionFunctions);
        return matchWithDetails(client, match.id, actorId);
      });
    },

    async setMatchFormat(matchId, actorId, details) {
      rejectBestOf(details);
      const name = typeof details.name === "string" && details.name.trim()
        ? details.name.trim().slice(0, 120) : "Agreed match format";
      const { frames, raceTo } = raceFormatFromDetails(details);
      return withTransaction(database, actorId, async (client) => {
        const match = await lockManagedLeagueMatch(client, matchId, actorId);
        if (!match.league_id || match.status !== "scheduled" || match.started_at) {
          throw new LeagueStoreError(409, "Only an unstarted scheduled league fixture can have its format changed.");
        }
        await assertFixtureSeasonEditable(client, match);
        const selections = await client.query("SELECT 1 FROM match_frame_players WHERE match_id = $1 LIMIT 1", [match.id]);
        if (selections.rows.length) throw new LeagueStoreError(409, "This fixture already has player selections and its format is locked.");
        const latest = await client.query("SELECT coalesce(max(version), 0)::integer AS version FROM league_match_format_templates WHERE league_id = $1", [match.league_id]);
        const version = Number(latest.rows[0].version) + 1;
        const inserted = await client.query(
          `INSERT INTO league_match_format_templates(league_id, version, name, race_to, created_by)
           VALUES($1, $2, $3, $4, $5) RETURNING id`, [match.league_id, version, name, raceTo, actorId]
        );
        const templateId = inserted.rows[0].id;
        await insertTemplateFrames(client, templateId, frames);
        if (details.makeDefault === true) {
          await client.query(
            `INSERT INTO league_match_format_defaults(league_id, template_id, changed_by)
             VALUES($1, $2, $3)
             ON CONFLICT(league_id) DO UPDATE SET template_id = EXCLUDED.template_id,
               changed_by = EXCLUDED.changed_by, changed_at = now()`, [match.league_id, templateId, actorId]
          );
        }
        const snapshot = await client.query("SELECT id FROM match_format_snapshots WHERE match_id = $1", [match.id]);
        if (!snapshot.rows[0]) throw new LeagueStoreError(409, "This fixture has no match-format snapshot.");
        await replaceSnapshotFrames(client, match.id, snapshot.rows[0].id, templateId, version, name, raceTo, actorId, useScopedCorrectionFunctions);
        return matchWithDetails(client, match.id, actorId);
      });
    },

    async assignLeaguePhysicalTable(matchId, actorId, details) {
      requireLeagueTableReservationsEnabled();
      const id = cleanUuid(matchId, "match ID"), actor = cleanAccountId(actorId, "account ID");
      const booking = normalizeLeagueTableBooking(details);
      return withTransaction(database, actor, async (client) => {
        const match = await lockManagedLeagueMatch(client, id, actor);
        if (!match.league_id || match.tournament_event_id || !["team_league", "singles_league", "doubles_league"].includes(match.match_type) ||
            match.status !== "scheduled" || match.started_at) {
          throw new LeagueStoreError(409, "Only an unstarted scheduled league fixture can receive a physical table booking.");
        }
        await assertFixtureSeasonEditable(client, match);
        if (!match.scheduled_at || new Date(match.scheduled_at).valueOf() !== Date.parse(booking.startsAt)) {
          throw new LeagueStoreError(409, "The booking start must match the fixture schedule. Reschedule the fixture before assigning a table.");
        }
        const result = await client.query(
          `SELECT * FROM public.breakdish_candidate_assign_league_table($1,$2,$3,$4,$5)`,
          [match.id, booking.venueTableId, booking.startsAt, booking.endsAt, booking.reason]
        );
        if (!result.rows[0]) throw new LeagueStoreError(409, "The physical table booking was not saved.");
        return mapPhysicalTableReservation(result.rows[0]);
      });
    },

    async listLeagueFixtureVenues(matchId, actorId, details = {}) {
      requireLeagueTableReservationsEnabled();
      const id = cleanUuid(matchId, "match ID"), actor = cleanAccountId(actorId, "account ID");
      if (!details || typeof details !== "object" || Array.isArray(details)) invalid("Provide league fixture venue search details.");
      const query = cleanText(details.query, "Venue search", 120, { required: true });
      if (query.length < 2) invalid("Enter at least two characters to search eligible venues.");
      return withTransaction(database, actor, async (client) => {
        const match = await lockManagedLeagueMatch(client, id, actor);
        if (!match.league_id || match.tournament_event_id || !["team_league", "singles_league", "doubles_league"].includes(match.match_type) ||
            match.status !== "scheduled" || match.started_at) {
          throw new LeagueStoreError(409, "Only an unstarted scheduled league fixture can choose a venue.");
        }
        await assertFixtureSeasonEditable(client, match);
        const result = await client.query(
          `SELECT venue_row.id,venue_row.name,venue_row.address_lines,venue_row.town,venue_row.postcode
             FROM public.venues venue_row
             JOIN LATERAL (
               SELECT verification_row.status
                 FROM public.venue_location_verification_events verification_row
                WHERE verification_row.venue_id=venue_row.id
                ORDER BY verification_row.id DESC LIMIT 1
             ) location_row ON location_row.status='verified'
            WHERE venue_row.verification_status='verified'
              AND EXISTS (SELECT 1 FROM public.venue_tables table_row
                           WHERE table_row.venue_id=venue_row.id AND table_row.active)
              AND (position(lower($1) in lower(venue_row.name))>0 OR
                   position(lower($1) in lower(venue_row.town))>0 OR
                   position(replace(upper($1),' ','') in replace(upper(venue_row.postcode),' ',''))>0)
            ORDER BY lower(venue_row.name),venue_row.id LIMIT 50`, [query]
        );
        return result.rows.map((row) => ({
          id: row.id,
          name: row.name,
          addressLines: Array.isArray(row.address_lines) ? row.address_lines : [],
          town: row.town,
          postcode: row.postcode,
          verificationStatus: "verified"
        }));
      });
    },

    async mapLeagueFixtureVenue(matchId, actorId, details) {
      requireLeagueTableReservationsEnabled();
      const id = cleanUuid(matchId, "match ID"), actor = cleanAccountId(actorId, "account ID");
      if (!details || typeof details !== "object" || Array.isArray(details)) invalid("Provide the league fixture venue details.");
      const venueId = cleanUuid(details.venueId, "venue ID");
      const reason = reservationReason(details.reason);
      return withTransaction(database, actor, async (client) => {
        const match = await lockManagedLeagueMatch(client, id, actor);
        if (!match.league_id || match.tournament_event_id || !["team_league", "singles_league", "doubles_league"].includes(match.match_type) ||
            match.status !== "scheduled" || match.started_at) {
          throw new LeagueStoreError(409, "Only an unstarted scheduled league fixture can be assigned a canonical venue.");
        }
        await assertFixtureSeasonEditable(client, match);
        const mapped = await client.query(
          "SELECT * FROM public.breakdish_candidate_map_league_venue($1,$2,$3)", [match.id, venueId, reason]
        );
        if (!mapped.rows[0]) throw new LeagueStoreError(409, "The canonical venue mapping was not saved.");
        return { matchId: mapped.rows[0].match_id, venueId: mapped.rows[0].venue_id };
      });
    },

    async listAvailableLeaguePhysicalTables(matchId, actorId, details) {
      requireLeagueTableReservationsEnabled();
      const id = cleanUuid(matchId, "match ID"), actor = cleanAccountId(actorId, "account ID");
      const interval = normalizeLeagueTableAvailability(details);
      return withTransaction(database, actor, async (client) => {
        const match = await lockManagedLeagueMatch(client, id, actor);
        if (!match.league_id || match.tournament_event_id || !["team_league", "singles_league", "doubles_league"].includes(match.match_type) ||
            match.status !== "scheduled" || match.started_at || !match.scheduled_at ||
            new Date(match.scheduled_at).valueOf() !== Date.parse(interval.startsAt)) {
          throw new LeagueStoreError(409, "Table availability requires a saved, unstarted fixture and its exact scheduled start time.");
        }
        await assertFixtureSeasonEditable(client, match);
        const result = await client.query(
          "SELECT * FROM public.breakdish_candidate_list_available_league_tables($1,$2,$3)",
          [match.id, interval.startsAt, interval.endsAt]
        );
        // The candidate projection intentionally ignores a reservation owned
        // by this match so a booked fixture can still inspect its venue.
        // Do not present that already-reserved table as a fresh destination:
        // the caller must use the separate audited move workflow instead.
        const existingBooking = await client.query(
          "SELECT * FROM public.breakdish_candidate_get_league_table_booking($1)", [match.id]
        );
        const reservedTableId = existingBooking.rows[0]?.venue_table_id ?? null;
        return result.rows.filter((row) => row.venue_table_id !== reservedTableId).map((row) => ({
          venueTableId: row.venue_table_id,
          tableNumber: row.table_number,
          tableLabel: row.table_label,
          manufacturer: row.table_manufacturer ?? null,
          model: row.table_model ?? null
        }));
      });
    },

    async getLeaguePhysicalTableBooking(matchId, actorId) {
      requireLeagueTableReservationsEnabled();
      const id = cleanUuid(matchId, "match ID"), actor = cleanAccountId(actorId, "account ID");
      return withTransaction(database, actor, async (client) => {
        const match = await lockManagedLeagueMatch(client, id, actor);
        if (!match.league_id || match.tournament_event_id || !["team_league", "singles_league", "doubles_league"].includes(match.match_type) ||
            match.status !== "scheduled" || match.started_at) {
          throw new LeagueStoreError(409, "Only an unstarted scheduled league fixture can show a table booking.");
        }
        await assertFixtureSeasonEditable(client, match);
        const result = await client.query(
          "SELECT * FROM public.breakdish_candidate_get_league_table_booking($1)", [match.id]
        );
        const row = result.rows[0];
        if (!row) return null;
        return {
          reservationId: row.reservation_id,
          venueTableId: row.venue_table_id,
          venueId: row.venue_id,
          tableNumber: row.table_number == null ? null : Number(row.table_number),
          tableLabel: row.table_label,
          manufacturer: row.table_manufacturer ?? null,
          model: row.table_model ?? null,
          startsAt: row.starts_at,
          endsAt: row.ends_at
        };
      });
    },

    async releaseLeaguePhysicalTable(matchId, actorId, reason) {
      requireLeagueTableReservationsEnabled();
      const id = cleanUuid(matchId, "match ID"), actor = cleanAccountId(actorId, "account ID");
      const releaseReason = reservationReason(reason);
      return withTransaction(database, actor, async (client) => {
        const match = await lockManagedLeagueMatch(client, id, actor);
        if (!match.league_id || match.tournament_event_id || match.status !== "scheduled" || match.started_at) {
          throw new LeagueStoreError(409, "Only a reserved, unstarted league fixture can be manually released.");
        }
        await assertFixtureSeasonEditable(client, match);
        const result = await client.query(
          `SELECT * FROM public.breakdish_candidate_release_league_table($1,$2)`, [match.id, releaseReason]
        );
        if (!result.rows[0]) throw new LeagueStoreError(404, "This fixture has no active physical table booking.");
        return mapPhysicalTableReservation(result.rows[0]);
      });
    },

    async moveLeaguePhysicalTable(matchId, actorId, details) {
      requireLeagueTableReservationsEnabled();
      const id = cleanUuid(matchId, "match ID"), actor = cleanAccountId(actorId, "account ID");
      const booking = normalizeLeagueTableBooking(details);
      return withTransaction(database, actor, async (client) => {
        const match = await lockManagedLeagueMatch(client, id, actor);
        if (!match.league_id || match.tournament_event_id || !["team_league", "singles_league", "doubles_league"].includes(match.match_type) ||
            match.status !== "scheduled" || match.started_at) {
          throw new LeagueStoreError(409, "Only an unstarted scheduled league fixture can move to another physical table.");
        }
        await assertFixtureSeasonEditable(client, match);
        if (!match.scheduled_at || new Date(match.scheduled_at).valueOf() !== Date.parse(booking.startsAt)) {
          throw new LeagueStoreError(409, "The booking start must match the fixture schedule. Reschedule the fixture before moving its table.");
        }
        const released = await client.query(
          `SELECT * FROM public.breakdish_candidate_release_league_table($1,$2)`,
          [match.id, `Reassigned: ${booking.reason}`.slice(0, 1000)]
        );
        if (!released.rows[0]) throw new LeagueStoreError(404, "This fixture has no active physical table booking to move.");
        const assigned = await client.query(
          `SELECT * FROM public.breakdish_candidate_assign_league_table($1,$2,$3,$4,$5)`,
          [match.id, booking.venueTableId, booking.startsAt, booking.endsAt, booking.reason]
        );
        if (!assigned.rows[0]) throw new LeagueStoreError(409, "The replacement physical table booking was not saved.");
        return mapPhysicalTableReservation(assigned.rows[0]);
      });
    },

    async updateScheduledMatch(matchId, actorId, details) {
      const scheduledAt = details.scheduledAt == null || details.scheduledAt === "" ? null : new Date(details.scheduledAt);
      if (!scheduledAt || Number.isNaN(scheduledAt.getTime())) invalid("Enter a valid fixture date and time.");
      if (details.venue != null && (typeof details.venue !== "string" || details.venue.trim().length > 160)) {
        invalid("Venue must be 160 characters or fewer.");
      }
      const venue = typeof details.venue === "string" ? details.venue.trim() || null : null;
      return withTransaction(database, actorId, async (client) => {
        const match = await lockManagedLeagueMatch(client, matchId, actorId);
        if (!match.league_id || match.status !== "scheduled" || match.started_at) {
          throw new LeagueStoreError(409, "Only an unstarted scheduled league fixture can be edited.");
        }
        await assertFixtureSeasonEditable(client, match);
        await client.query("UPDATE matches SET scheduled_at = $2, venue = $3, updated_at = now() WHERE id = $1", [match.id, scheduledAt, venue]);
        return matchWithDetails(client, match.id, actorId);
      });
    },

    async cancelScheduledMatch(matchId, actorId) {
      return withTransaction(database, actorId, async (client) => {
        const match = await lockManagedLeagueMatch(client, matchId, actorId);
        if (!match.league_id || match.status !== "scheduled" || match.started_at) {
          throw new LeagueStoreError(409, "Only an unstarted scheduled league fixture can be cancelled.");
        }
        await assertFixtureSeasonEditable(client, match);
        if (leagueTableReservationsEnabled) {
          await client.query(
            `SELECT * FROM public.breakdish_candidate_release_league_table($1,$2)`,
            [match.id, "League fixture cancelled by an authorized administrator."]
          );
        }
        await client.query("UPDATE matches SET status = 'cancelled', updated_at = now() WHERE id = $1", [match.id]);
        return matchWithDetails(client, match.id, actorId);
      });
    },

    async endCasualMatchEarly(matchId, actorId, details = {}) {
      const reason = typeof details.reason === "string" ? details.reason.trim() : "";
      if (!reason || reason.length > 500 || /[\u0000-\u001f\u007f]/u.test(reason)) {
        invalid("Explain why this match is ending early in 500 characters or fewer.");
      }
      const expectedRevision = normalizeExpectedMatchRevision(details.expectedRevision);
      if (expectedRevision === null) invalid("Reload the saved match before ending it early.");
      return withTransaction(database, actorId, async (client) => {
        const match = await requireMatch(client, cleanUuid(matchId, "match ID"), true);
        if (!["practice", "casual_singles"].includes(match.match_type)) {
          throw new LeagueStoreError(409, "Early ending is currently available only for standalone Practice and Casual Singles matches.");
        }
        if (match.status !== "in_progress") {
          throw new LeagueStoreError(409, "Only an active match can be ended early. A final or disputed result is unchanged.");
        }
        await requireMatchOperator(client, match, actorId, ["in_progress"]);
        await assertExpectedMatchRevision(client, match.id, expectedRevision);
        await assertScoringOperator(client, match, actorId, expectedRevision);
        const score = await client.query(
          `SELECT home_score, away_score, frames_completed
             FROM match_scoreboard WHERE match_id=$1`, [match.id]
        );
        const savedScore = score.rows[0];
        if (!savedScore) throw new LeagueStoreError(409, "The saved match score is unavailable; no change was made.");
        await client.query("SELECT set_config('breakdish.audit_action', 'match_ended_early', true)");
        const ended = await client.query(
          `UPDATE matches SET status='cancelled', updated_at=clock_timestamp()
            WHERE id=$1 AND status='in_progress' RETURNING id`, [match.id]
        );
        if (ended.rowCount !== 1) throw new LeagueStoreError(409, "This match changed before the early ending could be saved. Reload the match.");
        await client.query(
          `INSERT INTO match_audit_events(match_id,actor_user_id,action_type,previous_value,new_value)
           VALUES($1,$2,'match_ended_early',$3::jsonb,$4::jsonb)`,
          [match.id, actorId,
            JSON.stringify({ homeScore: Number(savedScore.home_score), awayScore: Number(savedScore.away_score),
              framesCompleted: Number(savedScore.frames_completed) }),
            JSON.stringify({ status: "cancelled", winnerSide: null, reason })]
        );
        return Object.freeze({
          matchId: match.id,
          status: "cancelled",
          winnerSide: null,
          reason,
          preservedScore: Object.freeze({
            homeScore: Number(savedScore.home_score),
            awayScore: Number(savedScore.away_score),
            framesCompleted: Number(savedScore.frames_completed)
          })
        });
      });
    },

    async createMatch(actorId, details, options = {}) {
      const type = details.type;
      rejectBestOf(details);
      if (!MATCH_TYPES.has(type)) invalid("Choose a supported match category.");
      const eventFixtureMode = options.eventFixture === true;
      if (options.eventFixture !== undefined && typeof options.eventFixture !== "boolean") {
        invalid("Event fixture match creation must use the guarded event workflow.");
      }
      if (eventFixtureMode && type !== "tournament_flyer") {
        invalid("A draw fixture can create only its own Tournament or Flyer match.");
      }
      if (Object.hasOwn(details, "drawFixtureId") && !eventFixtureMode) {
        invalid("Draw fixture links are assigned only by the authenticated event fixture workflow.");
      }
      if (Object.hasOwn(details, "practiceInvitationId")) invalid("Practice invitation references are assigned by the server.");
      if (Object.hasOwn(details, "competitiveSinglesInvitationId")) invalid("Competitive Singles invitation references are assigned by the server.");
      if (["guestDisplayName", "guestOpponentId", "guestParticipantId", "confirmationMode", "ownerAttestation"].some((key) => Object.hasOwn(details, key))) {
        invalid("Guest identity and confirmation mode are assigned only by the authenticated guest-match workflow.");
      }
      if (Object.hasOwn(details, "testOnly") || Object.hasOwn(details, "testRequestKey")) {
        invalid("Test-only matches must be created through the Super Admin test-practice endpoint.");
      }
      let guestOpponentName = null;
      if (options.guestOpponentName !== undefined) {
        try { guestOpponentName = validateGuestDisplayName(options.guestOpponentName); }
        catch (error) { invalid(error.message); }
      }
      const hasGuestOpponent = guestOpponentName !== null;
      if (type === "casual_singles" && !hasGuestOpponent) {
        throw new LeagueStoreError(403, "Casual Singles matches require one match-scoped guest opponent.");
      }
      if (hasGuestOpponent && !["casual_singles", "practice"].includes(type)) {
        throw new LeagueStoreError(403, "Guest opponents are available only in Casual Singles and Practice matches.");
      }
      if (hasGuestOpponent && (Array.isArray(details.participants) || options.practiceInvitationId != null
        || options.testOnly === true || options.testRequestKey != null || options.idempotencyKey != null)) {
        invalid("A guest match has one authenticated creator and one guest; registered participants, invitations and test-only controls are not accepted.");
      }
      const testOnly = options.testOnly === true;
      if (testOnly && type !== "practice") invalid("Only a Practice Match can be marked test-only.");
      const practiceInvitationId = options.practiceInvitationId == null
        ? null : cleanUuid(options.practiceInvitationId, "Practice invitation ID");
      const competitiveSinglesInvitationId = options.competitiveSinglesInvitationId == null
        ? null : cleanUuid(options.competitiveSinglesInvitationId, "Competitive Singles invitation ID");
      if (type === "competitive_singles" && !competitiveSinglesInvitationsEnabled) {
        throw new LeagueStoreError(503, "Invitation-based Competitive Singles is not enabled for this environment.");
      }
      if ((type === "competitive_singles" && (!competitiveSinglesInvitationId || !options.transactionClient?.query)) ||
          (competitiveSinglesInvitationId && type !== "competitive_singles") ||
          (options.transactionClient && !practiceInvitationId && !competitiveSinglesInvitationId)) {
        invalid("A Competitive Singles match can only be created by confirming its accepted invitation in the same transaction.");
      }
      if (type === "practice" && !testOnly && !practiceInvitationId && !hasGuestOpponent) {
        throw new LeagueStoreError(403, "Ordinary Practice Matches must be created through a confirmed player invitation.");
      }
      if ((practiceInvitationId && (type !== "practice" || testOnly || !options.transactionClient?.query)) ||
          (options.transactionClient && !practiceInvitationId && !competitiveSinglesInvitationId)) {
        invalid("A Practice invitation can only be confirmed within its locked creation transaction.");
      }
      const testRequestKey = testOnly ? cleanUuid(options.idempotencyKey, "idempotency key") : null;
      if (!testOnly && options.idempotencyKey != null) invalid("An idempotency key is reserved for Super Admin test-only Practice Matches.");
      let scheduledAt = details.scheduledAt === undefined || details.scheduledAt === null || details.scheduledAt === ""
        ? null : new Date(details.scheduledAt);
      if (scheduledAt && Number.isNaN(scheduledAt.getTime())) invalid("Enter a valid fixture date and time.");
      if (details.venue != null && (typeof details.venue !== "string" || details.venue.trim().length > 160)) {
        invalid("Venue must be 160 characters or fewer.");
      }
      const venue = typeof details.venue === "string" ? details.venue.trim() || null : null;

      const createWithinTransaction = async (client) => {
        if (testOnly) {
          const superAdmin = await client.query(
            "SELECT 1 FROM platform_roles WHERE user_id = $1 AND role = 'super_admin'",
            [actorId]
          );
          if (!superAdmin.rows[0]) throw new LeagueStoreError(403, "Only a verified BREAK DISH Super Admin can create a test-only Practice Match.");
        }
        let leagueId = details.leagueId ? cleanUuid(details.leagueId, "league ID") : null;
        let seasonId = details.seasonId ? cleanUuid(details.seasonId, "season ID") : null;
        let divisionId = details.divisionId ? cleanUuid(details.divisionId, "division ID") : null;
        let homeTeamId = details.homeTeamId ? cleanUuid(details.homeTeamId, "home team ID") : null;
        let awayTeamId = details.awayTeamId ? cleanUuid(details.awayTeamId, "away team ID") : null;
        let tournamentEventId = details.tournamentEventId ? cleanUuid(details.tournamentEventId, "tournament event ID") : null;
        if (testOnly && (leagueId || seasonId || divisionId || homeTeamId || awayTeamId || tournamentEventId)) {
          invalid("Test-only Practice Matches must be standalone and cannot link to a competition or team.");
        }
        let template = null;
        let frameList;
        let raceTo;
        let doublesEntries = null;
        let fixtureLink = null;
        let fixtureEntrantSides = null;
        let eventGuestEntrantSides = null;
        let fixtureLinkPersisted = false;
        let eventParticipantsPersisted = false;
        let participantsForInsert = Array.isArray(details.participants) ? details.participants : null;

        let invitation = null;
        if (practiceInvitationId) {
          const selectedInvitation = await client.query(
            `SELECT creator_user_id, claimant_user_id, status, race_to, frames, format_name,
               expires_at > clock_timestamp() AS not_expired
             FROM practice_invitations WHERE id = $1 FOR UPDATE`, [practiceInvitationId]
          );
          invitation = selectedInvitation.rows[0];
          const suppliedParticipants = Array.isArray(details.participants) ? details.participants : [];
          if (!invitation || invitation.creator_user_id !== actorId ||
              invitation.status !== "accepted_pending_creator" ||
              invitation.not_expired !== true ||
              invitation.claimant_user_id === actorId || suppliedParticipants.length !== 2 ||
              suppliedParticipants[0]?.userId !== actorId || Number(suppliedParticipants[0]?.side) !== 1 ||
              suppliedParticipants[1]?.userId !== invitation.claimant_user_id || Number(suppliedParticipants[1]?.side) !== 2 ||
              details.raceTo !== Number(invitation.race_to) || details.formatName !== invitation.format_name) {
            throw new LeagueStoreError(409, "This Practice invitation is no longer valid for match creation.");
          }
          const storedFrames = Array.isArray(invitation.frames) ? invitation.frames : JSON.parse(invitation.frames);
          const expectedFrames = storedFrames.map((frame, index) => ({
            frameNumber: Number(frame.frameNumber ?? index + 1), type: frame.type
          }));
          const suppliedFormat = raceFormatFromDetails(details);
          if (JSON.stringify(expectedFrames) !== JSON.stringify(suppliedFormat.frames)) {
            throw new LeagueStoreError(409, "The accepted Practice format no longer matches this invitation.");
          }
        }

        if (competitiveSinglesInvitationId) {
          const selectedInvitation = await client.query(
            `SELECT creator_user_id, opponent_user_id, status, race_to, frames, format_name,
               expires_at > clock_timestamp() AS not_expired
             FROM competitive_singles_invitations WHERE id=$1 FOR UPDATE`,
            [competitiveSinglesInvitationId]
          );
          const invitation = selectedInvitation.rows[0];
          const suppliedParticipants = Array.isArray(details.participants) ? details.participants : [];
          if (!invitation || invitation.creator_user_id !== actorId ||
              invitation.status !== "accepted_pending_creator" || invitation.not_expired !== true ||
              !invitation.opponent_user_id || invitation.opponent_user_id === invitation.creator_user_id ||
              suppliedParticipants.length !== 2 ||
              suppliedParticipants[0]?.userId !== invitation.creator_user_id || Number(suppliedParticipants[0]?.side) !== 1 ||
              suppliedParticipants[1]?.userId !== invitation.opponent_user_id || Number(suppliedParticipants[1]?.side) !== 2 ||
              details.raceTo !== Number(invitation.race_to) || details.formatName !== invitation.format_name) {
            throw new LeagueStoreError(409, "This Competitive Singles invitation is no longer valid for match creation.");
          }
          const storedFrames = Array.isArray(invitation.frames) ? invitation.frames : JSON.parse(invitation.frames);
          const expectedFrames = storedFrames.map((frame, index) => ({
            frameNumber: Number(frame.frameNumber ?? index + 1), type: frame.type
          }));
          const suppliedFormat = raceFormatFromDetails(details);
          if (JSON.stringify(expectedFrames) !== JSON.stringify(suppliedFormat.frames)) {
            throw new LeagueStoreError(409, "The accepted Competitive Singles format no longer matches this invitation.");
          }
          // The immutable invitation is authoritative for both registered sides.
          participantsForInsert = [
            { userId: invitation.creator_user_id, side: 1 },
            { userId: invitation.opponent_user_id, side: 2 }
          ];
        }

        if (["team_league", "singles_league", "doubles_league"].includes(type)) {
          if (!leagueId || !seasonId) invalid("Select the league and season for this league match.");
          await requireLeagueManager(client, leagueId, actorId);
          const season = await client.query("SELECT status FROM seasons WHERE id = $1 AND league_id = $2 FOR UPDATE", [seasonId, leagueId]);
          if (!season.rows[0]) throw new LeagueStoreError(404, "This season could not be found in the selected league.");
          if (season.rows[0].status === "completed") throw new LeagueStoreError(409, "Completed seasons cannot receive new matches.");
          if (!scheduledAt) invalid("Choose a scheduled date and time for a league fixture.");
          if (type === "team_league") {
            if (!homeTeamId || !awayTeamId || homeTeamId === awayTeamId) invalid("Choose different home and away teams.");
            const teams = await client.query("SELECT id FROM teams WHERE league_id = $1 AND season_id = $2 AND id = ANY($3::uuid[]) AND status = 'active' FOR UPDATE", [leagueId, seasonId, [homeTeamId, awayTeamId]]);
            if (teams.rowCount !== 2) throw new LeagueStoreError(404, "Both selected teams must be active in this league season.");
          } else if (homeTeamId || awayTeamId) {
            invalid("Singles and Doubles League matches do not use team sides.");
          }
          if (type === "singles_league") {
            const participants = Array.isArray(details.participants) ? details.participants : [];
            const sides = participants.map((participant) => Number(participant?.side));
            const players = participants.map((participant) => participant?.userId);
            if (participants.length !== 2 || sides.some((side) => ![1, 2].includes(side))
              || new Set(sides).size !== 2 || players.some((id) => typeof id !== "string" || !id.trim())
              || new Set(players).size !== 2) {
              invalid("A Singles League fixture needs one different registered player on each side.");
            }
          } else if (type === "doubles_league") {
            const rawEntryIds = details.doublesEntryIds;
            if (!Array.isArray(rawEntryIds) || rawEntryIds.length !== 2) {
              invalid("Choose one approved Doubles League pair for each side.");
            }
            const entryIds = rawEntryIds.map((entryId, index) => cleanUuid(entryId, `Doubles League side ${index + 1} entry ID`));
            if (new Set(entryIds).size !== 2) invalid("A Doubles League entry cannot play against itself.");
            if (Array.isArray(details.participants)) {
              invalid("Doubles League sides must be selected from approved pair entries.");
            }
            const entries = await client.query(
              `SELECT id, entry_type, status, league_id, season_id FROM competition_entries
               WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE`, [entryIds]
            );
            if (entries.rowCount !== 2) throw new LeagueStoreError(404, "One or both approved Doubles League pairs could not be found.");
            const entryById = new Map(entries.rows.map((entry) => [entry.id, entry]));
            doublesEntries = [];
            const playerIds = [];
            for (const entryId of entryIds) {
              const entry = entryById.get(entryId);
              if (entry.entry_type !== "doubles_league" || entry.status !== "approved"
                || entry.league_id !== leagueId || entry.season_id !== seasonId) {
                throw new LeagueStoreError(409, "Choose two different approved Doubles League pairs from this league season.");
              }
              const total = await client.query(
                "SELECT count(*)::integer AS count FROM competition_entry_participants WHERE entry_id = $1", [entryId]
              );
              const players = await client.query(
                `SELECT ep.user_id, coalesce(pp.display_name, u.name) AS display_name
                 FROM competition_entry_participants ep
                 JOIN league_memberships lm ON lm.league_id = $2 AND lm.user_id = ep.user_id AND lm.status = 'active'
                 JOIN "user" u ON u.id = ep.user_id
                 LEFT JOIN player_profiles pp ON pp.user_id = ep.user_id
                 WHERE ep.entry_id = $1 ORDER BY ep.user_id FOR SHARE OF lm`, [entryId, leagueId]
              );
              if (Number(total.rows[0]?.count) !== 2 || players.rowCount !== 2) {
                throw new LeagueStoreError(409, "Each selected pair must contain exactly two active members of this league.");
              }
              playerIds.push(...players.rows.map((player) => player.user_id));
              doublesEntries.push({ id: entryId, players: players.rows });
            }
            if (new Set(playerIds).size !== 4) {
              invalid("A player cannot be registered on both sides of the same Doubles League fixture.");
            }
          }
          if (divisionId) {
            const division = await client.query("SELECT id FROM divisions WHERE id = $1 AND season_id = $2", [divisionId, seasonId]);
            if (!division.rows[0]) invalid("Choose a division from the selected season.");
          }
          const format = await client.query(
            `SELECT t.id, t.version, t.name, t.race_to FROM league_match_format_defaults d
             JOIN league_match_format_templates t ON t.id = d.template_id WHERE d.league_id = $1`, [leagueId]
          );
          if (!format.rows[0]) throw new LeagueStoreError(409, "Configure a league match format before creating a fixture.");
          template = format.rows[0];
          if (template.race_to == null) throw new LeagueStoreError(409, "Update the league format and set its Race-to target before creating new fixtures.");
          raceTo = Number(template.race_to);
          const rows = await client.query("SELECT frame_number, frame_type FROM league_match_format_template_frames WHERE template_id = $1 ORDER BY frame_number", [template.id]);
          frameList = rows.rows.map((row) => ({ frameNumber: Number(row.frame_number), type: row.frame_type }));
          if (!frameList.length) throw new LeagueStoreError(409, "The league match format does not contain any frames.");
          raceFormatFromDetails({ raceTo, frames: frameList });
        } else if (type === "tournament_flyer") {
          if (!tournamentEventId) invalid("Select a tournament or flyer event.");
          const event = await client.query(
            "SELECT id, created_by, status, registration_status, competition_type, rules_snapshot, venue FROM tournament_events WHERE id = $1 FOR UPDATE",
            [tournamentEventId]
          );
          if (!event.rows[0]) throw new LeagueStoreError(404, "This tournament or flyer could not be found.");
          if (eventFixtureMode) {
            const drawId = cleanUuid(details.drawId, "draw ID");
            const fixtureId = cleanUuid(details.drawFixtureId, "draw fixture ID");
            const permission = await client.query(
              "SELECT breakdish_event_has_permission($1,$2,'manage_draw') AS permitted",
              [tournamentEventId, actorId]
            );
            if (permission.rows[0]?.permitted !== true) {
              throw new LeagueStoreError(403, "Draw-management permission is required to create an event fixture match.");
            }
            if (event.rows[0].competition_type !== "singles" || event.rows[0].status === "cancelled"
                || event.rows[0].status === "completed" || event.rows[0].registration_status !== "closed") {
              throw new LeagueStoreError(409, "A saved fixture match requires a closed-registration, active Singles event.");
            }
            const fixtureResult = await client.query(
              `SELECT fixture_row.draw_kind, fixture_row.round_number, fixture_row.match_id, fixture_row.scheduled_at,
                      fixture_row.side_one_entry_id, fixture_row.side_one_source_fixture_id,
                      fixture_row.side_one_source_outcome, fixture_row.side_two_entry_id,
                      fixture_row.side_two_source_fixture_id, fixture_row.side_two_source_outcome,
                      draw_row.event_id, draw_row.status AS draw_status,
                      draw_row.competition_format,
                      EXISTS (SELECT 1 FROM tournament_event_draws replacement_row
                               WHERE replacement_row.event_id=draw_row.event_id
                                 AND replacement_row.supersedes_draw_id=draw_row.id
                                 AND replacement_row.status='confirmed') AS is_superseded
                 FROM tournament_event_draw_fixtures fixture_row
                 JOIN tournament_event_draws draw_row ON draw_row.id=fixture_row.draw_id
                WHERE fixture_row.id=$1 AND fixture_row.draw_id=$2 AND draw_row.event_id=$3
                FOR UPDATE OF draw_row, fixture_row`,
              [fixtureId, drawId, tournamentEventId]
            );
            const fixture = fixtureResult.rows[0];
            if (!fixture || fixture.draw_status !== "confirmed" || !["main", "plate"].includes(fixture.draw_kind)) {
              throw new LeagueStoreError(404, "This confirmed event draw fixture could not be found.");
            }
            if (fixture.is_superseded === true) {
              throw new LeagueStoreError(409, "This draw version has been replaced; create matches from the current confirmed draw.");
            }
            if (fixture.match_id) throw new LeagueStoreError(409, "This draw fixture already has its saved match.");
            // A persisted draw owns the fixture schedule; client input cannot replace it.
            scheduledAt = fixture.scheduled_at ?? null;
            const roundNumber = Number(fixture.round_number);
            if (!Number.isInteger(roundNumber) || roundNumber < 1 || roundNumber > 64) {
              throw new LeagueStoreError(409, "The confirmed draw fixture has no valid saved round.");
            }
            const sideOne = await resolveEventDrawEntry(client, tournamentEventId, drawId,
              fixture.side_one_entry_id, fixture.side_one_source_fixture_id, fixture.side_one_source_outcome,
              { targetDrawKind: fixture.draw_kind, guestEntrantsEnabled: eventGuestMatchLifecycleEnabled });
            const sideTwo = await resolveEventDrawEntry(client, tournamentEventId, drawId,
              fixture.side_two_entry_id, fixture.side_two_source_fixture_id, fixture.side_two_source_outcome,
              { targetDrawKind: fixture.draw_kind, guestEntrantsEnabled: eventGuestMatchLifecycleEnabled });
            if (sideOne?.identityKind === "guest" || sideTwo?.identityKind === "guest") {
              if (!eventGuestMatchLifecycleEnabled) {
              throw new LeagueStoreError(409, "This Flyer draw includes an organizer-managed guest. Guest-side Match Engine scoring and result confirmation are not enabled until the event-entry match schema and acceptance gates are complete.");
              }
            }
            if (!sideOne || !sideTwo) {
              throw new LeagueStoreError(409, "A saved Singles match needs two different resolved entrants.");
            }
            if (sideOne.identityKind === "guest" || sideTwo.identityKind === "guest") {
              try {
                eventGuestEntrantSides = normalizeEventMatchSides([
                  { ...sideOne, side: 1 }, { ...sideTwo, side: 2 }
                ]);
              } catch (error) { throw new LeagueStoreError(409, error.message); }
              if (eventGuestEntrantSides.length !== 2) throw new LeagueStoreError(409, "A Flyer fixture needs two distinct event entrants.");
            } else if (sideOne.entryId === sideTwo.entryId || sideOne.userId === sideTwo.userId) {
              throw new LeagueStoreError(409, "A saved Singles match needs two different resolved entrants.");
            }
            const eventFormat = eventSinglesRaceFormat(event.rows[0].rules_snapshot, fixture.draw_kind, roundNumber);
            ({ frames: frameList, raceTo } = raceFormatFromDetails(eventFormat));
            participantsForInsert = eventGuestEntrantSides
              ? eventMatchParticipantRows(eventGuestEntrantSides)
              : [sideOne, sideTwo].map((side, index) => ({ userId: side.userId, side: index + 1 }));
            fixtureLink = { drawId, fixtureId, eventId: tournamentEventId };
            fixtureEntrantSides = [sideOne,sideTwo];
          } else {
            if (event.rows[0].created_by !== actorId) throw new LeagueStoreError(403, "Only the event owner can create an unlinked event match.");
            ({ frames: frameList, raceTo } = raceFormatFromDetails(details));
          }
        } else {
          ({ frames: frameList, raceTo } = raceFormatFromDetails(details));
          if ((type === "practice" || type === "money_match" || type === "competitive_singles") && !hasGuestOpponent) {
            if (!Array.isArray(details.participants) || details.participants.length !== 2 || new Set(details.participants.map((p) => p.side)).size !== 2) {
              invalid("Record one registered player on each side before creating this match.");
            }
          }
          if (type === "money_match") {
            if (!details.moneyTerms || typeof details.moneyTerms !== "object") invalid("Money Match terms must be recorded when the match is created.");
            const participantIds = new Set(details.participants.map((p) => p.userId));
            if (!participantIds.has(actorId)) throw new LeagueStoreError(403, "A Money Match must be created by one of its players.");
          }
          if (leagueId || seasonId || divisionId || homeTeamId || awayTeamId) invalid("Standalone matches do not accept league or team links.");
        }

        const matchInsertValues = [type, leagueId, seasonId, divisionId, homeTeamId, awayTeamId, tournamentEventId,
          scheduledAt, venue, actorId, testOnly, testRequestKey, practiceInvitationId,
          eventGuestEntrantSides ? eventMatchConfirmationMode(eventGuestEntrantSides) : hasGuestOpponent ? "owner_attestation" : "both_sides",
          // Migration 009 reserves matches.round_number for leagues. The linked draw owns Flyer rounds.
          null];
        const insert = competitiveSinglesInvitationId
          ? await client.query(
            `INSERT INTO matches(match_type, league_id, season_id, division_id, home_team_id, away_team_id,
               tournament_event_id, scheduled_at, venue, created_by, test_only, test_request_key, practice_invitation_id,
               confirmation_mode, round_number, competitive_singles_invitation_id)
             VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16) RETURNING id`,
            [...matchInsertValues, competitiveSinglesInvitationId]
          )
          : await client.query(
            `INSERT INTO matches(match_type, league_id, season_id, division_id, home_team_id, away_team_id,
               tournament_event_id, scheduled_at, venue, created_by, test_only, test_request_key, practice_invitation_id,
               confirmation_mode, round_number)
             VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) RETURNING id`,
            matchInsertValues
          );
        const matchId = insert.rows[0].id;
        if (eventGuestEntrantSides && fixtureLink) {
          const linked = await client.query(
            `UPDATE tournament_event_draw_fixtures SET match_id=$3
              WHERE id=$1 AND draw_id=$2 AND match_id IS NULL RETURNING id`,
            [fixtureLink.fixtureId, fixtureLink.drawId, matchId]
          );
          if (linked.rowCount !== 1) throw new LeagueStoreError(409, "The draw fixture changed before its match link could be saved.");
          fixtureLinkPersisted = true;
          for (const side of eventGuestEntrantSides) {
            await client.query(
              `INSERT INTO match_event_entry_sides(match_id,event_id,draw_id,draw_fixture_id,side,entry_id,created_by)
               VALUES($1,$2,$3,$4,$5,$6,$7)`,
              [matchId,fixtureLink.eventId,fixtureLink.drawId,fixtureLink.fixtureId,side.side,side.entryId,actorId]
            );
          }
          for (const participant of participantsForInsert ?? []) {
            await client.query(
              `INSERT INTO match_participants(match_id,user_id,side,added_by)
               VALUES($1,$2,$3,$4)`, [matchId,participant.userId,participant.side,actorId]
            );
          }
          eventParticipantsPersisted = true;
        }
        let guestParticipantId = null;
        if (hasGuestOpponent) {
          const ownerId = cleanAccountId(actorId, "account ID");
          await client.query(
            `INSERT INTO match_participants(match_id, user_id, side, added_by)
             VALUES($1,$2,1,$2)`, [matchId, ownerId]
          );
          const guest = await client.query(
            `INSERT INTO match_guest_participants(match_id, side, display_name, recorded_by)
             VALUES($1,2,$2,$3) RETURNING id`, [matchId, guestOpponentName, ownerId]
          );
          guestParticipantId = guest.rows[0].id;
        }
        if (type === "doubles_league") {
          for (let index = 0; index < doublesEntries.length; index++) {
            await client.query(
              `INSERT INTO match_doubles_league_sides(match_id, side, entry_id, assigned_by)
               VALUES($1,$2,$3,$4)`, [matchId, index + 1, doublesEntries[index].id, actorId]
            );
          }
          for (let index = 0; index < doublesEntries.length; index++) {
            for (const player of doublesEntries[index].players) {
              await client.query(
                `INSERT INTO match_participants(match_id, user_id, side, added_by)
                 VALUES($1,$2,$3,$4)`, [matchId, player.user_id, index + 1, actorId]
              );
            }
          }
        }
        const snapshot = await client.query(
          `INSERT INTO match_format_snapshots(match_id, template_id, template_version, name, race_to, created_by)
           VALUES($1,$2,$3,$4,$5,$6) RETURNING id`,
          [matchId, template?.id ?? null, template?.version ?? null, template?.name ?? String(details.formatName || "Agreed match format").slice(0, 120), raceTo, actorId]
        );
        await insertSnapshotFrames(client, snapshot.rows[0].id, frameList);
        // The snapshot trigger creates the parent frames for every selected player.
        if (eventGuestEntrantSides) {
          if (frameList.some((frame) => frame.type !== "singles")) invalid("Guest Flyer fixtures use persisted Singles Race-to-Frames only.");
          for (const frame of frameList) {
            for (const side of eventGuestEntrantSides) {
              if (side.identityKind === "guest") {
                await client.query(
                  `INSERT INTO match_frame_players(match_id,frame_number,side,slot_number,user_id,guest_participant_id,event_entry_id,is_bye,selected_by)
                   VALUES($1,$2,$3,1,NULL,NULL,$4,false,$5)`,
                  [matchId,frame.frameNumber,side.side,side.entryId,actorId]
                );
              } else {
                await client.query(
                  `INSERT INTO match_frame_players(match_id,frame_number,side,slot_number,user_id,guest_participant_id,is_bye,selected_by)
                   VALUES($1,$2,$3,1,$4,NULL,false,$5)`,
                  [matchId,frame.frameNumber,side.side,side.userId,actorId]
                );
              }
            }
          }
        }
        if (hasGuestOpponent) {
          if (frameList.some((frame) => frame.type !== "singles")) {
            invalid("Guest matches use persisted Singles Race-to-Frames only.");
          }
          for (const frame of frameList) {
            await client.query(
              `INSERT INTO match_frame_players(match_id, frame_number, side, slot_number, user_id, guest_participant_id, is_bye, selected_by)
               VALUES($1,$2,1,1,$3,NULL,false,$3), ($1,$2,2,1,NULL,$4,false,$3)`,
              [matchId, frame.frameNumber, actorId, guestParticipantId]
            );
          }
        }
        if (Array.isArray(participantsForInsert) && !eventParticipantsPersisted) {
          for (const participant of participantsForInsert) {
            const userId = typeof participant.userId === "string" ? participant.userId.trim() : "";
            const side = Number(participant.side);
            if (!userId || ![1, 2].includes(side)) invalid("Each match participant needs an account and side.");
            let registrationId = null;
            if (type === "team_league") {
              const teamId = side === 1 ? homeTeamId : awayTeamId;
              const registration = await client.query(
                `SELECT id FROM team_registrations WHERE team_id = $1 AND league_id = $2 AND season_id = $3
                 AND user_id = $4 AND ended_at IS NULL FOR UPDATE`, [teamId, leagueId, seasonId, userId]
              );
              registrationId = registration.rows[0]?.id;
              if (!registrationId) throw new LeagueStoreError(409, "A team-match participant must be currently registered to that team.");
            } else if (["singles_league", "doubles_league"].includes(type)) {
              const member = await client.query("SELECT 1 FROM league_memberships WHERE league_id = $1 AND user_id = $2 AND status = 'active'", [leagueId, userId]);
              if (!member.rows[0]) throw new LeagueStoreError(409, "League-match participants must be active league members.");
            }
            await client.query(
              `INSERT INTO match_participants(match_id, user_id, side, team_registration_id, added_by)
               VALUES($1,$2,$3,$4,$5)`, [matchId, userId, side, registrationId, actorId]
            );
          }
        }
        if (type === "money_match") {
          const terms = details.moneyTerms;
          const playerA = details.participants.find((participant) => Number(participant.side) === 1)?.userId;
          const playerB = details.participants.find((participant) => Number(participant.side) === 2)?.userId;
          const wager = Number(terms.wagerAmount);
          if (!Number.isFinite(wager) || wager <= 0 || wager > 1000000) invalid("Enter a valid positive Money Match stake amount in pounds.");
          await client.query(
            `INSERT INTO money_match_terms(match_id, player_a_id, player_b_id, wager_amount,
               appointed_admin_id, format_snapshot_id, created_by)
             VALUES($1,$2,$3,$4,$5,$6,$7)`,
            [matchId, playerA, playerB, wager.toFixed(2), cleanAccountId(terms.adminUserId, "Match Admin account ID"), snapshot.rows[0].id, actorId]
          );
        }
        if (fixtureLink && !fixtureLinkPersisted) {
          const linked = await client.query(
            `UPDATE tournament_event_draw_fixtures SET match_id=$3
              WHERE id=$1 AND draw_id=$2 AND match_id IS NULL
              RETURNING id`,
            [fixtureLink.fixtureId, fixtureLink.drawId, matchId]
          );
          if (linked.rowCount !== 1) throw new LeagueStoreError(409, "The draw fixture changed before its match link could be saved.");
        }
        if (fixtureLink && fixtureEntrantSides && !eventGuestEntrantSides
            && process.env.BREAKDISH_EVENT_GUEST_ENTRANTS_ENABLED === "true") {
          for (let index=0;index<fixtureEntrantSides.length;index++) {
            await client.query(
              `INSERT INTO match_event_entry_sides(match_id,event_id,draw_id,draw_fixture_id,side,entry_id,created_by)
               VALUES($1,$2,$3,$4,$5,$6,$7)`,
              [matchId,fixtureLink.eventId,fixtureLink.drawId,fixtureLink.fixtureId,index+1,fixtureEntrantSides[index].entryId,actorId]
            );
          }
        }
        return matchWithDetails(client, matchId, actorId);
      };
      return practiceInvitationId || competitiveSinglesInvitationId
        ? createWithinTransaction(options.transactionClient)
        : withTransaction(database, actorId, createWithinTransaction);
    },

    async updateGuestOpponentName(matchId, actorId, details) {
      let displayName;
      try { displayName = validateGuestDisplayName(details.displayName); }
      catch (error) { invalid(error.message); }
      const reason = typeof details.reason === "string" ? details.reason.trim() : "";
      if (reason.length > 1000) invalid("The correction reason must be 1,000 characters or fewer.");
      return withTransaction(database, actorId, async (client) => {
        const match = await requireMatch(client, cleanUuid(matchId, "match ID"), true);
        if (!actorId || match.created_by !== actorId
          || !["casual_singles", "practice"].includes(match.match_type)
          || match.confirmation_mode !== "owner_attestation") {
          throw new LeagueStoreError(403, "Only the registered creator can update this private guest opponent.");
        }
        await assertExpectedMatchRevision(client, match.id, details.expectedRevision);
        const started = match.started_at != null;
        if (started && !reason) invalid("Enter a reason for a guest-name correction after the match has started.");
        if (["completed", "disputed"].includes(match.status)) {
          await requireCompletedMatchAmendment(client, match, actorId);
        } else if (started) {
          await client.query("SELECT set_config('breakdish.allow_admin_amendment', 'on', true)");
          await client.query("SELECT set_config('breakdish.audit_action', 'guest_name_corrected', true)");
        } else {
          await client.query("SELECT set_config('breakdish.audit_action', 'guest_name_updated', true)");
        }
        if (started) await client.query("SELECT set_config('breakdish.guest_name_correction_reason', $1, true)", [reason]);
        const updated = await client.query(
          "UPDATE match_guest_participants SET display_name = $2 WHERE match_id = $1 RETURNING id",
          [match.id, displayName]
        );
        if (!updated.rows[0]) throw new LeagueStoreError(404, "This guest opponent could not be found.");
        return matchWithDetails(client, match.id, actorId);
      });
    },

    async getScoringControl(matchId, actorId) {
      requireScoringControlEnabled();
      return withTransaction(database, actorId, async (client) => {
        const match = await requireMatch(client, cleanUuid(matchId, "match ID"));
        const control = await client.query(
          "SELECT * FROM public.breakdish_get_match_scoring_control($1)", [match.id]
        );
        if (!control.rows[0]) throw new LeagueStoreError(404, "This match could not be found.");
        return mapScoringControl(control.rows[0]);
      });
    },

    async transitionScoringControl(matchId, actorId, details = {}) {
      requireScoringControlEnabled();
      const allowedTransitions = new Set([
        "recovery_claim", "voluntary_transfer", "opponent_takeover", "event_admin_takeover", "operator_recovery"
      ]);
      if (!allowedTransitions.has(details.action)) invalid("Choose a supported scoring-control action.");
      const expectedRevision = normalizeExpectedMatchRevision(details.expectedRevision);
      if (expectedRevision === null) invalid("Reload the saved match before changing scoring control.");
      const target = details.action === "voluntary_transfer"
        ? cleanAccountId(details.targetOperatorUserId, "registered match player ID")
        : actorId;
      const reason = details.action === "voluntary_transfer"
        ? (typeof details.reason === "string" ? details.reason.trim() : "Voluntary scoring handover")
        : (typeof details.reason === "string" ? details.reason.trim() : "");
      if (reason.length > 500 || /[\u0000-\u001f\u007f]/u.test(reason)) invalid("Enter a valid scoring-control reason.");
      if (details.action !== "voluntary_transfer" && !reason) invalid("Enter a short reason for this scoring takeover.");
      return withTransaction(database, actorId, async (client) => {
        const match = await requireMatch(client, cleanUuid(matchId, "match ID"), true);
        const result = await client.query(
          "SELECT * FROM public.breakdish_transition_match_scoring_control($1,$2,$3,$4,$5::bigint)",
          [match.id, target, details.action, reason, expectedRevision]
        );
        const revision = await client.query(
          "SELECT coalesce(max(id),0)::text AS revision FROM match_audit_events WHERE match_id=$1", [match.id]
        );
        return {
          match: await matchWithDetails(client, match.id, actorId),
          control: result.rows[0] ? mapScoringControl({
            ...result.rows[0], match_status: match.status,
            current_match_revision: revision.rows[0]?.revision || "0",
            actor_is_operator: result.rows[0].operator_user_id === actorId,
            actor_can_score: result.rows[0].operator_user_id === actorId
          }) : null
        };
      });
    },

    async heartbeatScoringControl(matchId, actorId, expectedRevision) {
      requireScoringControlEnabled();
      const expected = normalizeExpectedMatchRevision(expectedRevision);
      if (expected === null) invalid("Reload the saved match before continuing the scoreboard.");
      return withTransaction(database, actorId, async (client) => {
        const match = await requireMatch(client, cleanUuid(matchId, "match ID"), true);
        // Heartbeats keep the current operator's lease alive, so they must
        // observe current participant/administrator authority just like score
        // writes. Lock revocable event/role assignments in this transaction so
        // a permission removal cannot race a lease extension.
        await requireCurrentScoringAuthority(client, match, actorId, ["in_progress"]);
        const result = await client.query(
          "SELECT * FROM public.breakdish_heartbeat_match_scoring_control($1,$2::bigint)", [match.id, expected]
        );
        return {
          match: await matchWithDetails(client, match.id, actorId),
          control: result.rows[0] ? mapScoringControl({
            ...result.rows[0], match_status: match.status,
            current_match_revision: expected, actor_is_operator: true, actor_can_score: true
          }) : null
        };
      });
    },

    async startMatch(matchId, actorId, expectedRevision) {
      return withTransaction(database, actorId, async (client) => {
        const match = await requireMatch(client, cleanUuid(matchId, "match ID"), true);
        await requireMatchOperator(client, match, actorId, [match.status]);
        await assertExpectedMatchRevision(client, match.id, expectedRevision);
        if (match.status !== "scheduled") throw new LeagueStoreError(409, "Only a scheduled match can be started.");
        if (match.match_type === "money_match") {
          const acknowledgements = await client.query(
            `SELECT count(DISTINCT acknowledgement_type) AS total FROM money_match_acknowledgements
             WHERE match_id = $1 AND acknowledgement_type IN ('player_a_terms','player_b_terms','admin_role','admin_stake_confirmed','player_a_winner_takes_wager','player_b_winner_takes_wager')`, [match.id]
          );
          if (Number(acknowledgements.rows[0].total) < 6) throw new LeagueStoreError(409, "Both players and the Match Admin must accept the terms and manual stake confirmation before the match starts.");
        }
        await client.query("SELECT set_config('breakdish.audit_action', 'match_started', true)");
        await client.query("UPDATE matches SET status = 'in_progress', updated_at = now() WHERE id = $1", [match.id]);
        if (scoringControlEnabled) {
          const revision = await client.query(
            "SELECT coalesce(max(id),0)::text AS revision FROM match_audit_events WHERE match_id=$1", [match.id]
          );
          await client.query(
            "SELECT * FROM public.breakdish_transition_match_scoring_control($1,$2,'recovery_claim',$3,$4::bigint)",
            [match.id, actorId, "Initial scoring operator", revision.rows[0]?.revision || "0"]
          );
        }
        return matchWithDetails(client, match.id, actorId);
      });
    },

    async eligiblePlayers(matchId, side, actorId) {
      if (![1, 2].includes(Number(side))) invalid("Choose a valid match side.");
      return withTransaction(database, actorId, async (client) => {
        const match = await requireMatch(client, cleanUuid(matchId, "match ID"));
        await requireMatchOperator(client, match, actorId);
        const sideNumber = Number(side);
        if (match.match_type === "team_league") {
          const teamId = sideNumber === 1 ? match.home_team_id : match.away_team_id;
          const result = await client.query(
            `SELECT tr.user_id, tr.id AS team_registration_id, coalesce(pp.display_name, u.name) AS display_name
             FROM team_registrations tr JOIN "user" u ON u.id = tr.user_id
             LEFT JOIN player_profiles pp ON pp.user_id = tr.user_id
             WHERE tr.team_id = $1 AND tr.league_id = $2 AND tr.season_id = $3 AND tr.ended_at IS NULL
               AND EXISTS (SELECT 1 FROM league_memberships lm WHERE lm.league_id = tr.league_id AND lm.user_id = tr.user_id AND lm.status = 'active')
             ORDER BY display_name, tr.user_id`, [teamId, match.league_id, match.season_id]
          );
          return result.rows.map((row) => ({ userId: row.user_id, displayName: row.display_name, registrationId: row.team_registration_id }));
        }
        if (["singles_league", "doubles_league"].includes(match.match_type)) {
          if (match.match_type === "doubles_league") {
            const result = await client.query(
              `SELECT mp.user_id, coalesce(pp.display_name, u.name) AS display_name
               FROM match_participants mp JOIN "user" u ON u.id = mp.user_id
               LEFT JOIN player_profiles pp ON pp.user_id = mp.user_id
               WHERE mp.match_id = $1 AND mp.side = $2 ORDER BY display_name, mp.user_id`, [match.id, sideNumber]
            );
            return result.rows.map((row) => ({ userId: row.user_id, displayName: row.display_name, registrationId: null }));
          }
          const result = await client.query(
            `SELECT mp.user_id, coalesce(pp.display_name, u.name) AS display_name
             FROM match_participants mp JOIN "user" u ON u.id = mp.user_id
             LEFT JOIN player_profiles pp ON pp.user_id = mp.user_id
             WHERE mp.match_id = $1 AND mp.side = $2 ORDER BY display_name, mp.user_id`, [match.id, sideNumber]
          );
          return result.rows.map((row) => ({ userId: row.user_id, displayName: row.display_name, registrationId: null }));
        }
        const result = await client.query(
          `SELECT mp.user_id, coalesce(pp.display_name, u.name) AS display_name
           FROM match_participants mp JOIN "user" u ON u.id = mp.user_id
           LEFT JOIN player_profiles pp ON pp.user_id = mp.user_id
           WHERE mp.match_id = $1 AND mp.side = $2 ORDER BY display_name`, [match.id, sideNumber]
        );
        return result.rows.map((row) => ({ userId: row.user_id, displayName: row.display_name, registrationId: null }));
      });
    },

    async setFramePlayers(matchId, frameNumber, actorId, details) {
      const side = Number(details.side);
      if (![1, 2].includes(side)) invalid("Choose a valid side.");
      return withTransaction(database, actorId, async (client) => {
        const match = await requireMatch(client, cleanUuid(matchId, "match ID"), true);
        if (["owner_attestation", "event_organizer_attestation"].includes(match.confirmation_mode)) {
          throw new LeagueStoreError(403, "Guest match participants are fixed when the match is created.");
        }
        const amendment = await requireCompletedMatchAmendment(client, match, actorId);
        if (match.status !== "in_progress" && !amendment) {
          throw new LeagueStoreError(409, "Player selections can be changed only while the scoreboard is active.");
        }
        if (!amendment && match.status === "in_progress") {
          await requireScoringActionOperator(client, match, actorId, [match.status], details.expectedRevision);
        } else if (!amendment) await requireMatchOperator(client, match, actorId);
        await assertExpectedMatchRevision(client, match.id, details.expectedRevision);
        const frame = await client.query(
          `SELECT f.frame_number, f.status, sf.frame_type FROM match_frames f
           JOIN match_format_snapshot_frames sf ON sf.snapshot_id = f.snapshot_id AND sf.frame_number = f.frame_number
           WHERE f.match_id = $1 AND f.frame_number = $2 FOR UPDATE OF f`, [match.id, frameNumber]
        );
        if (!frame.rows[0]) throw new LeagueStoreError(404, "This frame could not be found.");
        if (frame.rows[0].status === "completed" && !amendment) {
          throw new LeagueStoreError(409, "Completed frame selections can only be changed through an authorised amendment.");
        }
        const slotCount = frame.rows[0].frame_type === "singles" ? 1 : 2;
        const isBye = details.bye === true;
        const players = Array.isArray(details.players) ? details.players : [];
        if (isBye && players.length) invalid("Choose players or Bye for a side, not both.");
        if (players.length > slotCount || (isBye && slotCount === 2 && details.partialBye)) {
          invalid("A doubles Bye uses both player slots; partial doubles Byes are not supported.");
        }
        if (match.match_type === "doubles_league" && !isBye && players.length !== slotCount) {
          invalid(frame.rows[0].frame_type === "doubles"
            ? "A Doubles League frame needs both registered players from the selected pair."
            : "A Singles frame in a Doubles League fixture needs one player from the selected pair.");
        }
        if (new Set(players).size !== players.length) invalid("A player cannot occupy two slots in the same frame.");
        await client.query("SELECT set_config('breakdish.audit_action', $1, true)", [amendment ? "admin_amendment" : "player_selection_changed"]);
        await deleteFramePlayers(client, match.id, frameNumber, side, useScopedCorrectionFunctions);
        if (isBye) {
          for (let slot = 1; slot <= slotCount; slot++) {
            await client.query(
              `INSERT INTO match_frame_players(match_id, frame_number, side, slot_number, user_id, is_bye, selected_by)
               VALUES($1,$2,$3,$4,NULL,true,$5)`, [match.id, frameNumber, side, slot, actorId]
            );
          }
        } else {
          for (let index = 0; index < players.length; index++) {
            const userId = typeof players[index] === "string" ? players[index] : "";
            if (!userId || userId.length > 128) invalid("Choose a valid registered player.");
            if (match.match_type === "team_league") {
              const teamId = side === 1 ? match.home_team_id : match.away_team_id;
              const registration = await client.query(
                `SELECT id FROM team_registrations WHERE user_id = $1 AND team_id = $2 AND league_id = $3 AND season_id = $4 AND ended_at IS NULL FOR UPDATE`,
                [userId, teamId, match.league_id, match.season_id]
              );
              if (!registration.rows[0]) throw new LeagueStoreError(409, "Choose only a player currently registered to this team.");
              await client.query(
                `INSERT INTO match_participants(match_id, user_id, side, team_registration_id, added_by)
                 VALUES($1,$2,$3,$4,$5) ON CONFLICT(match_id,user_id) DO NOTHING`,
                [match.id, userId, side, registration.rows[0].id, actorId]
              );
            } else if (match.match_type === "doubles_league") {
              const participant = await client.query(
                "SELECT 1 FROM match_participants WHERE match_id = $1 AND user_id = $2 AND side = $3",
                [match.id, userId, side]
              );
              if (!participant.rows[0]) throw new LeagueStoreError(409, "Choose a player from the approved pair recorded for this side.");
            } else if (match.match_type !== "singles_league") {
              const participant = await client.query("SELECT 1 FROM match_participants WHERE match_id = $1 AND user_id = $2 AND side = $3", [match.id, userId, side]);
              if (!participant.rows[0]) throw new LeagueStoreError(403, "Choose a player already recorded on this match side.");
            } else {
              const participant = await client.query(
                "SELECT 1 FROM match_participants WHERE match_id = $1 AND user_id = $2 AND side = $3",
                [match.id, userId, side]
              );
              if (!participant.rows[0]) throw new LeagueStoreError(409, "Choose only the registered player recorded for this Singles side.");
            }
            await client.query(
              `INSERT INTO match_frame_players(match_id, frame_number, side, slot_number, user_id, is_bye, selected_by)
               VALUES($1,$2,$3,$4,$5,false,$6)`, [match.id, frameNumber, side, index + 1, userId, actorId]
            );
          }
        }
        return matchWithDetails(client, match.id, actorId);
      });
    },

    async completeFrame(matchId, frameNumber, actorId, details) {
      const supportedFrameEvents = oneVisitClearanceEnabled
        ? ["dish", "counter_dish", "one_visit_clearance"]
        : ["dish", "counter_dish"];
      if (details.dishEvent != null && details.dishEvent !== "" && !supportedFrameEvents.includes(details.dishEvent)) {
        if (details.dishEvent === "one_visit_clearance") invalid("One-Visit Clearance is not enabled for this match.");
        invalid(oneVisitClearanceEnabled
          ? "Choose Normal Win, Dish, Counter Dish, One Visit Clearance or neither."
          : "Choose Dish, Counter Dish or neither.");
      }
      return withTransaction(database, actorId, async (client) => {
        const match = await requireMatch(client, cleanUuid(matchId, "match ID"), true);
        const amendment = await requireCompletedMatchAmendment(client, match, actorId, {
          allowSameWinnerLinkedFixtureCorrection: true
        });
        // Check match-side authority before returning lifecycle conflicts so a private
        // match's state is not disclosed to an unrelated authenticated account.
        if (!amendment && match.status === "in_progress") {
          await requireScoringActionOperator(client, match, actorId, [match.status], details.expectedRevision);
        } else if (!amendment) await requireMatchOperator(client, match, actorId, [match.status]);
        await assertExpectedMatchRevision(client, match.id, details.expectedRevision);
        if (match.status === "disputed" && !amendment) throw new LeagueStoreError(409, "Resolve the active dispute before changing the scoreboard.");
        if (match.status !== "in_progress" && !amendment) throw new LeagueStoreError(409, "Start the match before entering a frame result.");
        const existing = await client.query(
          `SELECT f.status, f.outcome_type, f.winner_side, f.forfeiting_side,
             sf.frame_type, fe.event_type AS saved_event_type,
             fe.user_id AS saved_event_user_id
           FROM match_frames f
           JOIN match_format_snapshot_frames sf ON sf.snapshot_id = f.snapshot_id AND sf.frame_number = f.frame_number
           LEFT JOIN match_frame_events fe ON fe.match_id = f.match_id AND fe.frame_number = f.frame_number
           WHERE f.match_id = $1 AND f.frame_number = $2 FOR UPDATE OF f`, [match.id, frameNumber]
        );
        if (!existing.rows[0]) throw new LeagueStoreError(404, "This frame could not be found.");
        const outcome = details.outcome === "bye" ? "bye" : details.outcome === "forfeit" ? "forfeit" : "played";
        let winnerSide = Number(details.winnerSide);
        let forfeitingSide = null;
        if (outcome === "bye") {
          const slots = await client.query("SELECT side, bool_and(is_bye) AS all_bye FROM match_frame_players WHERE match_id = $1 AND frame_number = $2 GROUP BY side", [match.id, frameNumber]);
          const byeSide = slots.rows.find((row) => row.all_bye === true)?.side;
          if (![1, 2].includes(Number(byeSide))) throw new LeagueStoreError(400, "Mark one full side as Bye before recording a Bye win.");
          winnerSide = 3 - Number(byeSide);
          details = { ...details, dishEvent: null, dishPlayerId: null };
        } else if (outcome === "forfeit") {
          forfeitingSide = Number(details.forfeitingSide);
          if (![1, 2].includes(forfeitingSide)) invalid("Choose the side that forfeited.");
          winnerSide = 3 - forfeitingSide;
        } else if (![1, 2].includes(winnerSide)) {
          invalid("Choose the frame winner.");
        }
        if (match.status === "completed" && !amendment) throw new LeagueStoreError(403, "An administrator amendment is required to change a final result.");
        const eventType = outcome === "played" && supportedFrameEvents.includes(details.dishEvent) ? details.dishEvent : null;
        const eventUserId = eventType
          ? cleanText(details.dishPlayerId, "registered player on the winning side")
          : null;
        if (eventType) {
          await requireWinningFrameAchievementPlayer(client, match.id, frameNumber, winnerSide, eventUserId);
        }
        const previous = existing.rows[0];
        const sameResult = previous.status === "completed"
          && previous.outcome_type === outcome
          && Number(previous.winner_side) === winnerSide
          && Number(previous.forfeiting_side || 0) === Number(forfeitingSide || 0)
          && (previous.saved_event_type ?? null) === eventType
          && (!eventType || previous.saved_event_user_id === eventUserId);
        if (sameResult) return matchWithDetails(client, match.id, actorId);
        if (match.match_type === "tournament_flyer" && match.tournament_event_id &&
            match.is_official === true && match.test_only !== true &&
            ["completed", "disputed"].includes(match.status) && previous.status === "completed") {
          if (!await hasReasonedFlyerFrameCorrectionCapability(client)) {
            throw new LeagueStoreError(409, "Reasoned score-correction auditing is not available for this Flyer yet.");
          }
          const correctionReason = cleanScoreCorrectionReason(details.correctionReason);
          await client.query("SELECT set_config('breakdish.score_correction_reason', $1, true)", [correctionReason]);
        }
        if (amendment?.dependentFixtures?.some((fixture) => fixture.matchId)) {
          const currentScore = await client.query(
            `SELECT scoreboard.home_score,scoreboard.away_score,scoreboard.winner_side,snapshot.race_to
               FROM match_scoreboard scoreboard
               LEFT JOIN match_format_snapshots snapshot ON snapshot.match_id=scoreboard.match_id
              WHERE scoreboard.match_id=$1`,
            [match.id]
          );
          const score = currentScore.rows[0];
          if (match.match_type === "tournament_flyer" && score?.race_to == null) {
            throw new LeagueStoreError(409, "The saved Flyer Race-to target could not be verified. This correction was not applied.");
          }
          const projectedWinner = score && projectedFrameScoreWinner({
            homeScore: score.home_score,
            awayScore: score.away_score,
            previousMatchWinnerSide: score.winner_side,
            previousStatus: previous.status,
            previousWinnerSide: previous.winner_side,
            nextWinnerSide: winnerSide,
            raceTo: score.race_to
          });
          if (!score || !projectedWinner) {
            throw new LeagueStoreError(409, "This frame correction would leave the saved Race-to match without exactly one side at target; the result was not changed.");
          }
          if (!preservesProgressionWinner(score.winner_side, projectedWinner)) {
            throw new LeagueStoreError(409, "This result already feeds a saved later fixture. Correct the frame only if the source match winner remains unchanged; changing the winner needs a new audited draw version and downstream match reconciliation.");
          }
        }
        const action = amendment ? "admin_amendment" : existing.rows[0].status === "completed" ? "frame_result_changed" : outcome === "bye" ? "bye_entered" : "frame_result_entered";
        await client.query("SELECT set_config('breakdish.audit_action', $1, true)", [action]);
        await client.query(
          `UPDATE match_frames SET status = 'completed', outcome_type = $3, winner_side = $4,
             forfeiting_side = $5, completed_by = $6,
             completed_at = CASE WHEN status = 'completed' THEN completed_at ELSE clock_timestamp() END,
             updated_at = now()
           WHERE match_id = $1 AND frame_number = $2`,
          [match.id, frameNumber, outcome, winnerSide, forfeitingSide, actorId]
        );
        if (eventType) {
          await client.query("SELECT set_config('breakdish.audit_action', 'frame_decoration_changed', true)");
          await client.query(
            `INSERT INTO match_frame_events(match_id, frame_number, user_id, event_type, recorded_by)
             VALUES($1,$2,$3,$4,$5)
             ON CONFLICT(match_id,frame_number) DO UPDATE SET user_id = EXCLUDED.user_id,
               event_type = EXCLUDED.event_type, recorded_by = EXCLUDED.recorded_by, recorded_at = now()`,
            [match.id, frameNumber, eventUserId, eventType, actorId]
          );
        } else {
          await deleteFrameEvent(client, match.id, frameNumber, useScopedCorrectionFunctions);
        }
        return matchWithDetails(client, match.id, actorId);
      });
    },

    async retractFrameResult(matchId, frameNumber, actorId, expectedRevision) {
      return withTransaction(database, actorId, async (client) => {
        const match = await requireMatch(client, cleanUuid(matchId, "match ID"), true);
        if (match.status !== "in_progress") {
          throw new LeagueStoreError(409, "A frame result can be retracted only while the match is in progress.");
        }
        const activeDispute = await client.query(
          `SELECT 1 FROM match_disputes d WHERE d.match_id = $1
           AND NOT EXISTS (SELECT 1 FROM match_dispute_resolutions r WHERE r.dispute_id = d.id) LIMIT 1`,
          [match.id]
        );
        if (activeDispute.rows[0]) {
          throw new LeagueStoreError(409, "Resolve the active dispute before changing the scoreboard.");
        }
        await requireScoringActionOperator(client, match, actorId, ["in_progress"], expectedRevision);
        await assertExpectedMatchRevision(client, match.id, expectedRevision);
        const existing = await client.query(
          "SELECT status, outcome_type FROM match_frames WHERE match_id = $1 AND frame_number = $2 FOR UPDATE",
          [match.id, frameNumber]
        );
        if (!existing.rows[0]) throw new LeagueStoreError(404, "This frame could not be found.");
        if (existing.rows[0].status !== "completed" || existing.rows[0].outcome_type !== "played") {
          throw new LeagueStoreError(409, "Only a completed played frame can be retracted with the scoreboard control.");
        }
        await client.query("SELECT set_config('breakdish.audit_action', 'frame_result_changed', true)");
        await client.query(
          `UPDATE match_frames
           SET status = 'scheduled', outcome_type = NULL, winner_side = NULL,
             forfeiting_side = NULL, completed_by = NULL, completed_at = NULL, updated_at = now()
           WHERE match_id = $1 AND frame_number = $2`,
          [match.id, frameNumber]
        );
        await client.query("SELECT set_config('breakdish.audit_action', 'frame_decoration_changed', true)");
        await deleteFrameEvent(client, match.id, frameNumber, useScopedCorrectionFunctions);
        return matchWithDetails(client, match.id, actorId);
      });
    },

    async setFrameEvent(matchId, frameNumber, actorId, details) {
      const eventType = details.type === null || details.type === "" ? null : details.type;
      const supportedFrameEvents = oneVisitClearanceEnabled
        ? ["dish", "counter_dish", "one_visit_clearance"]
        : ["dish", "counter_dish"];
      if (eventType !== null && !supportedFrameEvents.includes(eventType)) {
        if (eventType === "one_visit_clearance") invalid("One-Visit Clearance is not enabled for this match.");
        invalid(oneVisitClearanceEnabled
          ? "Choose Dish, Counter Dish, One Visit Clearance or neither."
          : "Choose Dish, Counter Dish or neither.");
      }
      return withTransaction(database, actorId, async (client) => {
        const match = await requireMatch(client, cleanUuid(matchId, "match ID"), true);
        const amendment = await requireCompletedMatchAmendment(client, match, actorId);
        if (match.status === "cancelled") throw new LeagueStoreError(409, "Cancelled matches cannot be changed.");
        if (match.status === "disputed" && !amendment) throw new LeagueStoreError(409, "Resolve the active dispute before changing frame events.");
        if (!amendment && match.status === "in_progress") {
          await requireScoringActionOperator(client, match, actorId, ["in_progress"], details.expectedRevision);
        } else if (!amendment) await requireMatchOperator(client, match, actorId, ["in_progress", "awaiting_confirmation"]);
        await assertExpectedMatchRevision(client, match.id, details.expectedRevision);
        const frame = await client.query("SELECT status, outcome_type, winner_side FROM match_frames WHERE match_id = $1 AND frame_number = $2 FOR UPDATE", [match.id, frameNumber]);
        if (!frame.rows[0]) throw new LeagueStoreError(404, "This frame could not be found.");
        if (frame.rows[0].status !== "completed" || frame.rows[0].outcome_type !== "played") {
          throw new LeagueStoreError(409, "Frame achievements are available only on a completed played frame.");
        }
        if (match.status === "completed" && !amendment) throw new LeagueStoreError(403, "An administrator amendment is required to change a final result.");
        await client.query("SELECT set_config('breakdish.audit_action', $1, true)", [amendment ? "admin_amendment" : "frame_decoration_changed"]);
        if (!eventType) {
          await deleteFrameEvent(client, match.id, frameNumber, useScopedCorrectionFunctions);
        } else {
          const userId = cleanText(details.userId, "registered player on the winning side");
          await requireWinningFrameAchievementPlayer(client, match.id, frameNumber, frame.rows[0].winner_side, userId);
          await client.query(
            `INSERT INTO match_frame_events(match_id, frame_number, user_id, event_type, recorded_by)
             VALUES($1,$2,$3,$4,$5)
             ON CONFLICT(match_id,frame_number) DO UPDATE SET user_id=EXCLUDED.user_id,
               event_type=EXCLUDED.event_type, recorded_by=EXCLUDED.recorded_by, recorded_at=now()`,
            [match.id, frameNumber, userId, eventType, actorId]
          );
        }
        return matchWithDetails(client, match.id, actorId);
      });
    },

    async confirmSide(matchId, actorId, side = null, expectedRevision) {
      return withTransaction(database, actorId, async (client) => {
        const match = await requireMatch(client, cleanUuid(matchId, "match ID"), true);
        const sideNumber = await confirmationSideForActor(client, match, actorId, side);
        await assertExpectedMatchRevision(client, match.id, expectedRevision);
        await client.query("SELECT set_config('breakdish.audit_action', 'confirmation_confirmed', true)");
        await client.query("INSERT INTO match_confirmations(match_id, side, action, confirmed_by) VALUES($1,$2,'confirmed',$3)", [match.id, sideNumber, actorId]);
        return matchWithDetails(client, match.id, actorId);
      });
    },

    async retractConfirmation(matchId, actorId, side, expectedRevision) {
      return withTransaction(database, actorId, async (client) => {
        const match = await requireMatch(client, cleanUuid(matchId, "match ID"), true);
        if (!["awaiting_confirmation", "disputed"].includes(match.status)) {
          throw new LeagueStoreError(409, "A confirmation can only be retracted while awaiting confirmation or under dispute.");
        }
        const sideNumber = await confirmationSideForActor(client, match, actorId, side, { strictRequestedSide: true });
        await assertExpectedMatchRevision(client, match.id, expectedRevision);
        if (await hasConfirmedForOtherSide(client, match.id, actorId, sideNumber)) {
          throw new LeagueStoreError(409, "One person cannot act for both sides of a match.");
        }
        const latest = await client.query(
          "SELECT action FROM match_confirmations WHERE match_id = $1 AND side = $2 ORDER BY occurred_at DESC, id DESC LIMIT 1",
          [match.id, sideNumber]
        );
        if (latest.rows[0]?.action !== "confirmed") {
          throw new LeagueStoreError(409, "There is no current confirmation from this side to retract.");
        }
        await client.query("SELECT set_config('breakdish.audit_action', 'confirmation_retracted', true)");
        await client.query("INSERT INTO match_confirmations(match_id, side, action, confirmed_by) VALUES($1,$2,'retracted',$3)", [match.id, sideNumber, actorId]);
        return matchWithDetails(client, match.id, actorId);
      });
    },

    async raiseDispute(matchId, actorId, details) {
      const reason = typeof details.reason === "string" ? details.reason.trim() : "";
      if (!reason || reason.length > 1000) invalid("Explain the result dispute in 1,000 characters or fewer.");
      const frameInput = details.frameNumber;
      const frameText = typeof frameInput === "string" ? frameInput.trim() : null;
      const frameNumber = frameInput == null || frameInput === "" ? null : Number(frameInput);
      if (frameNumber !== null && (
        (typeof frameInput !== "number" && typeof frameInput !== "string") ||
        (frameText !== null && !/^\d{1,5}$/u.test(frameText)) ||
        !Number.isSafeInteger(frameNumber) || frameNumber < 1 || frameNumber > 32767
      )) {
        invalid("Choose a valid frame number for this dispute.");
      }
      return withTransaction(database, actorId, async (client) => {
        const match = await requireMatch(client, cleanUuid(matchId, "match ID"), true);
        await requireMatchOperator(client, match, actorId, ["awaiting_confirmation", "disputed"]);
        await assertExpectedMatchRevision(client, match.id, details.expectedRevision);
        await client.query("SELECT set_config('breakdish.audit_action', 'dispute_raised', true)");
        await client.query("INSERT INTO match_disputes(match_id, frame_number, raised_by, reason) VALUES($1,$2,$3,$4)", [match.id, frameNumber, actorId, reason]);
        return matchWithDetails(client, match.id, actorId);
      });
    },

    async resolveDispute(matchId, disputeId, actorId, resolution, expectedRevision) {
      const text = typeof resolution === "string" ? resolution.trim() : "";
      if (!text || text.length > 1000) invalid("Enter a dispute resolution in 1,000 characters or fewer.");
      const targetDisputeId = cleanUuid(disputeId, "dispute ID");
      return withTransaction(database, actorId, async (client) => {
        const match = await requireMatch(client, cleanUuid(matchId, "match ID"), true);
        await requireCompletedMatchAmendment(client, match, actorId);
        if (match.match_type === "tournament_flyer" && !await canResolveFlyerDispute(client, match, actorId, {
          delegatedManagersEnabled: delegatedFlyerDisputeResolutionEnabled,
          lock: true
        })) {
          throw new LeagueStoreError(403, "An authorized event dispute manager is required to resolve this Flyer dispute.");
        }
        await assertExpectedMatchRevision(client, match.id, expectedRevision);
        if (match.status !== "disputed") throw new LeagueStoreError(409, "Only an active dispute can be resolved.");
        const targetDispute = await client.query(
          `SELECT id FROM match_disputes
            WHERE id=$1 AND match_id=$2
            FOR UPDATE`,
          [targetDisputeId, match.id]
        );
        if (!targetDispute.rows[0]) throw new LeagueStoreError(404, "This dispute could not be found.");
        // Read resolutions in a separate READ COMMITTED statement after taking
        // the dispute-row lock. A concurrent resolver that waited on that lock
        // must observe the first resolver's committed row before deciding.
        const existingResolution = await client.query(
          "SELECT 1 FROM match_dispute_resolutions WHERE dispute_id=$1 LIMIT 1",
          [targetDisputeId]
        );
        if (existingResolution.rows[0]) {
          throw new LeagueStoreError(409, "This dispute has already been resolved; no additional resolution was recorded.");
        }
        await client.query("SELECT set_config('breakdish.audit_action', 'dispute_resolved', true)");
        const resolved = await client.query("INSERT INTO match_dispute_resolutions(dispute_id, resolved_by, resolution) SELECT id,$2,$3 FROM match_disputes WHERE id=$1 AND match_id=$4 RETURNING id", [targetDisputeId, actorId, text, match.id]);
        if (!resolved.rows[0]) throw new LeagueStoreError(404, "This dispute could not be found.");
        return matchWithDetails(client, match.id, actorId);
      }, { isolationLevel: "READ COMMITTED" });
    },

    async finalizeMatch(matchId, actorId, expectedRevision) {
      return withTransaction(database, actorId, async (client) => {
        const match = await requireMatch(client, cleanUuid(matchId, "match ID"), true);
        // A completion response can be lost after the transaction commits (for
        // example, during a mobile reconnect). Let a still-authorized viewer
        // recover the authoritative saved result without replaying any writes.
        if (match.status === "completed") {
          if (!await canViewMatchAudit(client, match, actorId)) {
            throw new LeagueStoreError(404, "This match could not be found.");
          }
          return matchWithDetails(client, match.id, actorId);
        }
        if (match.status !== "awaiting_confirmation") throw new LeagueStoreError(409, "All frames must be complete and the match must be awaiting confirmation.");
        await requireMatchFinalizer(client, match, actorId);
        await assertExpectedMatchRevision(client, match.id, expectedRevision);
        await client.query("SELECT set_config('breakdish.audit_action', 'match_finalized', true)");
        await client.query("UPDATE matches SET status = 'completed', updated_at = now() WHERE id = $1", [match.id]);
        if (leagueTableReservationsEnabled && match.league_id) {
          await client.query(
            `SELECT * FROM public.breakdish_candidate_complete_league_table($1,$2)`,
            [match.id, "League match completed; physical table booking completed."]
          );
        }
        if (match.match_type === "tournament_flyer" && match.tournament_event_id) {
          await client.query("SELECT set_config('breakdish.automatic_match_table_release', 'on', true)");
          const released = await client.query(
            `UPDATE tournament_table_assignments
                SET status='released', released_by=$3, released_at=clock_timestamp(),
                    release_reason='Match completed; assignment released automatically.'
              WHERE match_id=$1 AND event_id=$2 AND status='reserved'
              RETURNING id`,
            [match.id, match.tournament_event_id, actorId]
          );
          if (released.rowCount > 1) {
            throw new LeagueStoreError(409, "The completed event match has more than one active table assignment.");
          }
          await client.query("SELECT set_config('breakdish.automatic_match_table_release', 'off', true)");
        }
        return matchWithDetails(client, match.id, actorId);
      });
    },

    async acknowledgeMoneyMatch(matchId, actorId, acknowledgementType) {
      const allowed = new Set([
        "player_a_terms", "player_b_terms", "admin_role", "admin_stake_confirmed",
        "player_a_winner_takes_wager", "player_b_winner_takes_wager",
        "player_a_result", "player_b_result", "admin_final_confirmation"
      ]);
      if (!allowed.has(acknowledgementType)) invalid("Choose a supported Money Match acknowledgement.");
      return withTransaction(database, actorId, async (client) => {
        const match = await requireMatch(client, cleanUuid(matchId, "match ID"), true);
        await client.query("SELECT set_config('breakdish.audit_action', 'money_terms_acknowledged', true)");
        await client.query(
          "INSERT INTO money_match_acknowledgements(match_id, acknowledgement_type, acknowledged_by) VALUES($1,$2,$3)",
          [match.id, acknowledgementType, actorId]
        );
        return matchWithDetails(client, match.id, actorId);
      });
    },

    async getAudit(matchId, actorId) {
      return withTransaction(database, actorId, async (client) => {
        const match = await requireMatch(client, cleanUuid(matchId, "match ID"));
        if (!await canViewMatchAudit(client, match, actorId)) {
          throw new LeagueStoreError(403, "Only a match participant or competition manager can view its audit history.");
        }
        const canViewUpcomingSelections = await canOperateMatch(client, match, actorId, ["in_progress"]);
        const result = await client.query(
          `SELECT a.id, a.frame_number, a.actor_user_id, a.action_type,
              coalesce(actor_profile.display_name, actor_user.name, 'Authorized account') AS actor_display_name,
              CASE WHEN a.action_type = 'player_selection_changed' AND NOT $2::boolean AND COALESCE(NOT (
               f.status = 'completed' OR (m.status = 'in_progress' AND f.frame_number = (
                 SELECT min(current_frame.frame_number) FROM match_frames current_frame
                 WHERE current_frame.match_id = m.id AND current_frame.status <> 'completed'
               ))
             ), true) THEN NULL ELSE a.previous_value END AS previous_value,
              CASE WHEN a.action_type = 'player_selection_changed' AND NOT $2::boolean AND COALESCE(NOT (
               f.status = 'completed' OR (m.status = 'in_progress' AND f.frame_number = (
                 SELECT min(current_frame.frame_number) FROM match_frames current_frame
                 WHERE current_frame.match_id = m.id AND current_frame.status <> 'completed'
               ))
             ), true) THEN NULL ELSE a.new_value END AS new_value,
             a.new_value ->> 'correction_reason' AS reason,
             a.occurred_at
           FROM match_audit_events a
           JOIN matches m ON m.id = a.match_id
           LEFT JOIN "user" actor_user ON actor_user.id = a.actor_user_id
           LEFT JOIN player_profiles actor_profile ON actor_profile.user_id = a.actor_user_id
           LEFT JOIN match_frames f ON f.match_id = a.match_id AND f.frame_number = a.frame_number
            WHERE a.match_id=$1 ORDER BY a.occurred_at, a.id`, [match.id, canViewUpcomingSelections]
        );
        return result.rows;
      });
    }
  };
}

function cleanText(value, label) {
  if (typeof value !== "string" || !value.trim() || value.length > 128) invalid(`Enter a valid ${label}.`);
  return value.trim();
}

function cleanScoreCorrectionReason(value) {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text || text.length > 1000) invalid("Enter a score correction reason in 1,000 characters or fewer.");
  return text;
}

async function deleteFramePlayers(client, matchId, frameNumber, side, scoped) {
  if (scoped) {
    await client.query("SELECT public.breakdish_delete_match_frame_players($1,$2,$3)", [matchId, frameNumber, side]);
    return;
  }
  await client.query(
    "DELETE FROM match_frame_players WHERE match_id = $1 AND frame_number = $2 AND side = $3",
    [matchId, frameNumber, side]
  );
}

async function requireWinningFrameAchievementPlayer(client, matchId, frameNumber, winnerSide, userId) {
  if (typeof userId !== "string" || !userId.trim()) {
    invalid("A guest entrant has no registered account for a personal frame achievement.");
  }
  const winningSide = Number(winnerSide);
  if (![1, 2].includes(winningSide)) {
    throw new LeagueStoreError(409, "A frame achievement can only be credited after a valid winning side is saved.");
  }
  const selected = await client.query(
    `SELECT 1 FROM match_frame_players
      WHERE match_id=$1 AND frame_number=$2 AND user_id=$3 AND side=$4 AND is_bye=false LIMIT 1`,
    [matchId, frameNumber, userId, winningSide]
  );
  if (!selected.rows[0]) {
    throw new LeagueStoreError(409, "A frame achievement can only be attributed to a registered player selected on the winning side.");
  }
}

async function deleteFrameEvent(client, matchId, frameNumber, scoped) {
  if (scoped) {
    await client.query("SELECT public.breakdish_delete_match_frame_event($1,$2)", [matchId, frameNumber]);
    return;
  }
  await client.query("DELETE FROM match_frame_events WHERE match_id = $1 AND frame_number = $2", [matchId, frameNumber]);
}

async function replaceSnapshotFrames(client, matchId, snapshotId, templateId, templateVersion, name, raceTo, actorId, scoped) {
  await client.query("SELECT set_config('breakdish.audit_action', 'format_snapshot_changed', true)");
  await client.query("UPDATE match_format_snapshots SET template_id=$2, template_version=$3, name=$4, race_to=$5 WHERE match_id=$1", [matchId, templateId, templateVersion, name, raceTo]);
  if (scoped) {
    await client.query("SELECT public.breakdish_delete_match_snapshot_frames($1,$2)", [matchId, snapshotId]);
  } else {
    await client.query("DELETE FROM match_format_snapshot_frames WHERE snapshot_id=$1", [snapshotId]);
  }
  const copied = await client.query(
    `INSERT INTO match_format_snapshot_frames(snapshot_id, frame_number, frame_type)
     SELECT $1, frame_number, frame_type FROM league_match_format_template_frames
     WHERE template_id=$2 ORDER BY frame_number RETURNING frame_number`, [snapshotId, templateId]
  );
  if (!copied.rowCount) throw new LeagueStoreError(409, "The league match format does not contain any frames.");
}

async function insertTemplateFrames(client, templateId, frames) {
  await client.query(
    `INSERT INTO league_match_format_template_frames(template_id, frame_number, frame_type)
     SELECT $1, input.frame_number, input.frame_type
     FROM unnest($2::smallint[], $3::text[]) AS input(frame_number, frame_type)`,
    [templateId, frames.map((frame) => frame.frameNumber), frames.map((frame) => frame.type)]
  );
}

async function insertSnapshotFrames(client, snapshotId, frames) {
  await client.query(
    `INSERT INTO match_format_snapshot_frames(snapshot_id, frame_number, frame_type)
     SELECT $1, input.frame_number, input.frame_type
     FROM unnest($2::smallint[], $3::text[]) AS input(frame_number, frame_type)`,
    [snapshotId, frames.map((frame) => frame.frameNumber), frames.map((frame) => frame.type)]
  );
}
