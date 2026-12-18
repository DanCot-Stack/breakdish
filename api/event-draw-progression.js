import { LeagueStoreError } from "./league-store.js";
import { normalizeFlyerGuestName } from "./event-entrant-policy.js";

const DRAW_KINDS = new Set(["main", "plate"]);
const MAX_PROGRESS_DEPTH = 64;
const UNRESOLVED_ENTRANT_MESSAGE = "Each event fixture side must resolve to exactly one approved Singles entrant: a confirmed registered player or a valid event-scoped guest.";

/** Resolve a saved event-draw side only from its entry or immutable source chain. */
export async function resolveEventDrawEntry(client, eventId, drawId, entryId, sourceFixtureId, sourceOutcome, {
  allowPending = false, targetDrawKind = "main", visited = new Set(),
  guestEntrantsEnabled = process.env.BREAKDISH_EVENT_GUEST_ENTRANTS_ENABLED === "true"
} = {}) {
  if (!DRAW_KINDS.has(targetDrawKind)) throw new LeagueStoreError(409, "This fixture has an unsupported saved draw category.");
  if (entryId && sourceFixtureId) throw new LeagueStoreError(409, "This draw side has conflicting saved entry sources.");
  if (!entryId && !sourceFixtureId) return null;

  if (entryId) {
    const result = await client.query(guestEntrantsEnabled
      ? `SELECT entry_row.id AS entry_id,entry_row.event_entrant_identity_kind AS identity_kind,
                entry_row.guest_display_name,participant_row.user_id,participant_row.confirmation_status
           FROM competition_entries entry_row
           LEFT JOIN competition_entry_participants participant_row ON participant_row.entry_id=entry_row.id
           JOIN tournament_event_draw_entries draw_entry
             ON draw_entry.entry_id=entry_row.id AND draw_entry.draw_id=$3 AND draw_entry.draw_kind=$4
          WHERE entry_row.id=$1 AND entry_row.tournament_event_id=$2
            AND entry_row.event_entry_type='singles' AND entry_row.status='approved'
            AND ((entry_row.event_entrant_identity_kind='registered' AND participant_row.user_id IS NOT NULL)
              OR (entry_row.event_entrant_identity_kind='guest' AND entry_row.guest_display_name IS NOT NULL))`
      : `SELECT entry_row.id AS entry_id, participant_row.user_id,
                participant_row.confirmation_status
           FROM competition_entries entry_row
           JOIN competition_entry_participants participant_row ON participant_row.entry_id=entry_row.id
           JOIN tournament_event_draw_entries draw_entry
             ON draw_entry.entry_id=entry_row.id AND draw_entry.draw_id=$3 AND draw_entry.draw_kind=$4
          WHERE entry_row.id=$1 AND entry_row.tournament_event_id=$2
            AND entry_row.event_entry_type='singles' AND entry_row.status='approved'`,
      [entryId, eventId, drawId, targetDrawKind]);
    return requireResolvedEntrant(result.rows);
  }

  if (!new Set(["winner", "loser"]).has(sourceOutcome)) {
    throw new LeagueStoreError(409, "This draw side has no supported saved result source.");
  }
  if (visited.size >= MAX_PROGRESS_DEPTH || visited.has(sourceFixtureId)) {
    throw new LeagueStoreError(409, "This draw progression contains a cycle or exceeds the safe source depth.");
  }
  const nextVisited = new Set(visited);
  nextVisited.add(sourceFixtureId);
  const source = await client.query(
    `SELECT source_fixture.id AS fixture_id,source_fixture.draw_kind,source_fixture.round_number,
            source_fixture.match_id,source_fixture.side_one_entry_id,source_fixture.side_two_entry_id,
            source_fixture.side_one_source_fixture_id,source_fixture.side_one_source_outcome,
            source_fixture.side_two_source_fixture_id,source_fixture.side_two_source_outcome,
            source_draw.status AS draw_status,source_draw.plate_enabled,source_draw.plate_qualifying_round,
            match_row.id AS linked_match_id,match_row.tournament_event_id AS match_event_id,
            match_row.match_type,match_row.status,score_row.winner_side
       FROM tournament_event_draw_fixtures source_fixture
       JOIN tournament_event_draws source_draw ON source_draw.id=source_fixture.draw_id
       LEFT JOIN matches match_row ON match_row.id=source_fixture.match_id
       LEFT JOIN match_scoreboard score_row ON score_row.match_id=match_row.id
      WHERE source_fixture.id=$1 AND source_fixture.draw_id=$2 AND source_draw.event_id=$3
      ${allowPending ? "" : "FOR KEY SHARE OF source_fixture"}`,
    [sourceFixtureId, drawId, eventId]
  );
  const sourceRow = source.rows[0];
  if (!sourceRow || sourceRow.draw_status !== "confirmed") {
    return pendingOrReject(allowPending, "This fixture is waiting for an authorized, confirmed draw source.");
  }
  const validSource = targetDrawKind === "main"
    ? sourceRow.draw_kind === "main" && sourceOutcome === "winner"
    : sourceRow.plate_enabled === true && (
      (sourceRow.draw_kind === "main" && sourceOutcome === "loser"
        && Number(sourceRow.round_number) === 1 && Number(sourceRow.plate_qualifying_round) === 1)
      || (sourceRow.draw_kind === "plate" && sourceOutcome === "winner")
    );
  if (!validSource) throw new LeagueStoreError(409, "This result source is outside the confirmed Main or Plate progression rules.");

  const hasLinkedMatch = sourceRow.match_id != null;
  if (hasLinkedMatch) {
    if (sourceRow.linked_match_id !== sourceRow.match_id || sourceRow.match_event_id !== eventId
        || sourceRow.match_type !== "tournament_flyer") {
      throw new LeagueStoreError(409, "This fixture is linked to a match outside its verified event scope.");
    }
    if (sourceRow.status !== "completed" || ![1, 2].includes(Number(sourceRow.winner_side))) {
      return pendingOrReject(allowPending, "This fixture is waiting for an authorized, completed source match result.");
    }
    const winnerSide = Number(sourceRow.winner_side);
    const selectedSide = sourceOutcome === "winner" ? winnerSide : (winnerSide === 1 ? 2 : 1);
    if (guestEntrantsEnabled) {
      const eventSide = await client.query(
        `SELECT entry_id FROM match_event_entry_sides
         WHERE match_id=$1 AND event_id=$2 AND draw_fixture_id=$3 AND side=$4`,
        [sourceRow.match_id,eventId,sourceFixtureId,selectedSide]
      );
      if (eventSide.rows.length > 1) throw new LeagueStoreError(409,"A completed fixture has ambiguous saved entrant-side identity.");
      if (eventSide.rows[0]) return resolveEventDrawEntry(client,eventId,drawId,eventSide.rows[0].entry_id,null,null,{
        // Generated Plate slots follow source results. Only the original
        // Main roster has persisted draw entries for these competitors.
        allowPending,targetDrawKind:"main",visited:nextVisited,guestEntrantsEnabled
      });
    }
    const result = await client.query(
      `SELECT DISTINCT entry_row.id AS entry_id, participant_row.user_id,
              participant_row.confirmation_status
         FROM match_participants match_participant
         JOIN competition_entry_participants participant_row ON participant_row.user_id=match_participant.user_id
         JOIN competition_entries entry_row ON entry_row.id=participant_row.entry_id
        WHERE match_participant.match_id=$1 AND match_participant.side=$2
          AND entry_row.tournament_event_id=$3 AND entry_row.event_entry_type='singles'
          AND entry_row.status='approved'`,
      [sourceRow.match_id, selectedSide, eventId]
    );
    return requireResolvedEntrant(result.rows);
  }

  const sourceSides = [
    { entryId: sourceRow.side_one_entry_id, fixtureId: sourceRow.side_one_source_fixture_id, outcome: sourceRow.side_one_source_outcome },
    { entryId: sourceRow.side_two_entry_id, fixtureId: sourceRow.side_two_source_fixture_id, outcome: sourceRow.side_two_source_outcome }
  ];
  const populated = sourceSides.filter((side) => side.entryId || side.fixtureId);
  if (populated.length === 1 && sourceOutcome === "winner") {
    const side = populated[0];
    return resolveEventDrawEntry(client, eventId, drawId, side.entryId, side.fixtureId, side.outcome, {
      allowPending, targetDrawKind: sourceRow.draw_kind, visited: nextVisited, guestEntrantsEnabled
    });
  }
  if (populated.length === 1 && sourceOutcome === "loser") {
    return pendingOrReject(allowPending, "A bye has no losing entrant to advance.");
  }
  return pendingOrReject(allowPending, "This fixture is waiting for an authorized, completed source match result.");
}

function pendingOrReject(allowPending, message) {
  if (allowPending) return null;
  throw new LeagueStoreError(409, message);
}

function requireResolvedEntrant(rows) {
  if (!Array.isArray(rows) || rows.length !== 1) {
    throw new LeagueStoreError(409, UNRESOLVED_ENTRANT_MESSAGE);
  }
  const row=rows[0];
  if(row.identity_kind==="guest"){
    let displayName;
    try { displayName=normalizeFlyerGuestName(row.guest_display_name); }
    catch { throw new LeagueStoreError(409,"The approved guest entrant has an invalid saved display name."); }
    if(row.user_id!=null||row.confirmation_status!=null) throw new LeagueStoreError(409,"A guest entrant cannot be linked to a registered account.");
    return {entryId:row.entry_id,userId:null,identityKind:"guest",displayName};
  }
  if(rows[0].confirmation_status!=="confirmed") {
    throw new LeagueStoreError(409, UNRESOLVED_ENTRANT_MESSAGE);
  }
  // Keep the identity kind explicit when this saved entry is combined with a
  // guest side for the shared Match Store. The guest-enabled fixture query
  // already established the registered-entry branch and its confirmed user.
  return { entryId: row.entry_id, userId: row.user_id, identityKind: "registered" };
}
