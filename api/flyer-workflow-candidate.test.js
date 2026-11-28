import assert from "node:assert/strict";
import test from "node:test";
import { readFile, readdir } from "node:fs/promises";

const candidateUrl = new URL("./schema-candidates/flyer-workflow-candidate.sql", import.meta.url);
const candidate = await readFile(candidateUrl, "utf8");
const migrationDir = new URL("./migrations/", import.meta.url);
const migrationNames = await readdir(migrationDir);
const matchStore = await readFile(new URL("./match-store.js", import.meta.url), "utf8");
const server = await readFile(new URL("./server.js", import.meta.url), "utf8");
const tournamentStore = await readFile(new URL("./tournament-store.js", import.meta.url), "utf8");
const eventEngineIntegration = await readFile(new URL("./event-engine-migrations-001-025.integration.test.js", import.meta.url), "utf8");

test("Flyer candidate schema is executable test-only source outside active migration discovery", () => {
  assert.equal(candidateUrl.pathname.includes("/migrations/"), false);
  assert.equal(migrationNames.some((name) => /^026_/.test(name)), false);
  assert.match(candidate, /TEST-ONLY CANDIDATE — NOT A DEPLOYMENT MIGRATION/);
  assert.match(candidate, /current_database\(\) <> 'breakdish_event_engine_025_test'/);
  assert.match(candidate, /session_user <> 'postgres'/);
  assert.match(candidate, /exact ordered 001–025 migration ledger/);
  assert.match(candidate, /one-shot/);
  assert.match(candidate, /SET LOCAL lock_timeout/);
  assert.match(candidate, /SET LOCAL statement_timeout/);
  assert.match(candidate, /COMMIT;/);
});

test("candidate database acceptance proves transactional rollback before applying candidate DDL", () => {
  assert.match(eventEngineIntegration, /async function applyFlyerCandidateWithRollbackProof\(\)/);
  assert.match(eventEngineIntegration, /candidateSchema\.replace\(insertionPoint, `SELECT 1\/0;/);
  assert.match(eventEngineIntegration, /error\.code === "22012"/);
  assert.match(eventEngineIntegration, /await client\.query\("ROLLBACK"\)/);
  assert.match(eventEngineIntegration, /writer_role: false, guest_audit_table: false, reservation_table: false/);
  assert.match(eventEngineIntegration, /migration_names: expectedMigrations/);
  assert.ok(eventEngineIntegration.indexOf("assert.deepEqual(rolledBack.rows[0]")
    < eventEngineIntegration.indexOf("await apply.query(candidateSchema)"),
  "candidate schema applies only after the exact baseline and absent-object rollback proof");
});

test("event integration schedule fixture normalizes to the scheduler's minute precision", () => {
  assert.match(eventEngineIntegration, /startAtDate\.setUTCSeconds\(0, 0\);\s*const startsAt = startAtDate\.toISOString\(\);/);
  assert.match(eventEngineIntegration, /scheduled_at\?\.toISOString\?\.\(\) === startsAt/);
});

test("guest Flyer identity remains account-free, scoped, reasoned and database-audited", () => {
  assert.match(candidate, /event_entrant_identity_kind IN \('registered','guest'\)/);
  assert.match(candidate, /guest_recording_provenance='organizer_entered'/);
  assert.match(candidate, /event_entry_type='singles'/);
  assert.match(candidate, /guest_display_name !~ '\[\[:cntrl:\]\]'/);
  assert.match(candidate, /competition_entry_participants_no_guest_link/);
  assert.match(candidate, /breakdish_candidate_record_guest_entry_event/);
  assert.match(candidate, /guest_entry_action_reason/);
  assert.match(candidate, /FOREIGN KEY\s*\(match_id,side,event_entry_id\)/);
  assert.match(candidate, /event_guest_identity_immutable/);
  assert.doesNotMatch(tournamentStore, /INSERT INTO tournament_event_guest_entry_events/);
  assert.match(tournamentStore, /set_config\('breakdish\.guest_entry_correction_reason'/);
  assert.match(tournamentStore, /set_config\('breakdish\.guest_entry_action_reason'/);
  assert.match(matchStore, /Guest-side Match Engine scoring and result confirmation are not enabled/);
});

test("organizer-attested Flyer match identity validates every saved frame and exact registered account projection", () => {
  const verifier = candidate.match(/CREATE FUNCTION public\.breakdish_candidate_verify_event_guest_match\(\)[\s\S]*?CREATE CONSTRAINT TRIGGER matches_candidate_event_guest_identity/);
  assert.ok(verifier, "The deferred event-guest identity verifier is installed in the candidate schema.");
  assert.match(verifier[0], /side_count<>2 OR entry_count<>2 OR guest_count<1/);
  assert.match(verifier[0], /frame_count<>\(2\*race_target-1\)/);
  assert.match(verifier[0], /match_format_snapshot_frames[\s\S]*?CROSS JOIN \(VALUES\(1\),\(2\)\)/,
    "Every Race-to-Frames slot is checked for both saved sides.");
  assert.match(verifier[0], /registered_identity\.participant_count<>0/,
    "Guest entries must not have account participants.");
  assert.match(verifier[0], /registered_identity\.participant_count<>1/,
    "Registered Singles entries must resolve to exactly one account.");
  assert.match(verifier[0], /frame_player\.event_entry_id IS DISTINCT FROM entry_row\.id/);
  assert.match(verifier[0], /frame_player\.user_id IS DISTINCT FROM registered_identity\.user_id/);
  assert.match(verifier[0], /SELECT count\(\*\) FROM public\.match_participants participant WHERE participant\.match_id=match_key/);
  assert.match(verifier[0], /registered_row\.user_id=participant\.user_id/,
    "The match participant rows must equal the registered entries, with no fabricated or extra accounts.");
});

test("private Shadow/Test Flyer events cannot publish or affect official player records", () => {
  assert.match(candidate, /tournament_events_mode_allowed CHECK \(event_mode IN \('official','shadow_test'\)\)/);
  assert.match(candidate, /event_mode='shadow_test'[\s\S]*?publication_status<>'unpublished'/,
    "Shadow records are inserted unpublished and remain private.");
  assert.match(candidate, /NEW\.is_official := NEW\.match_type NOT IN \('practice','casual_singles'\) AND NOT EXISTS[\s\S]*?event_row\.event_mode='shadow_test'/,
    "Shadow Flyers are excluded at the persisted match classification boundary.");
  assert.match(candidate, /matches_event_organizer_attestation_scope_check[\s\S]*?test_only=false/);
  assert.match(candidate, /event_mode IS DISTINCT FROM OLD\.event_mode/,
    "An event's official versus shadow classification is immutable after creation.");
});

test("candidate dispute resolution preserves each category boundary while admitting manage_disputes event managers", () => {
  const resolver = candidate.match(/CREATE OR REPLACE FUNCTION public\.breakdish_resolve_dispute\(\)[\s\S]*?REVOKE ALL ON FUNCTION public\.breakdish_resolve_dispute\(\) FROM PUBLIC;/);
  assert.ok(resolver, "A forward-only candidate override addresses the migration-007 trigger contract.");
  assert.match(resolver[0], /SECURITY INVOKER SET search_path=pg_catalog,public,pg_temp/);
  assert.match(resolver[0], /match_row\.created_by=NEW\.resolved_by OR[\s\S]*?breakdish_event_has_permission\(match_row\.tournament_event_id,NEW\.resolved_by,'manage_disputes'\)/);
  assert.match(resolver[0], /league_memberships[\s\S]*?role IN \('owner','administrator'\)/);
  assert.match(resolver[0], /money_match_terms[\s\S]*?appointed_admin_id=NEW\.resolved_by/);
  assert.match(resolver[0], /ELSE\s+authorized := match_row\.created_by=NEW\.resolved_by/,
    "Standalone dispute resolution remains restricted to its creator.");
  assert.match(resolver[0], /UPDATE public\.matches SET status='awaiting_confirmation'/,
    "Resolution reopens confirmation so the authorised event organiser must attest after resolution.");
  assert.match(resolver[0], /CONSTRAINT='match_dispute_resolution_permission'/);
  assert.match(resolver[0], /FOR UPDATE OF match_record/,
    "The disputed match is locked while authorization and resolution state are applied.");
});

test("event fixture identity is linked only after the immutable fixture match link and includes the draw", () => {
  const linkPosition = matchStore.indexOf("UPDATE tournament_event_draw_fixtures SET match_id");
  const sideInsertPosition = matchStore.indexOf("INSERT INTO match_event_entry_sides");
  assert.ok(linkPosition >= 0);
  assert.ok(sideInsertPosition > linkPosition);
  assert.match(matchStore, /match_id,event_id,draw_id,draw_fixture_id,side,entry_id,created_by/);
  assert.match(candidate, /fixture_row\.match_id IS DISTINCT FROM NEW\.match_id/);
  assert.match(candidate, /FOREIGN KEY\(draw_fixture_id,draw_id\)/);
});

test("shared tables retain free-text identity, single-table mode and serialized global overlap checks", () => {
  assert.match(candidate, /table_label varchar\(80\)/);
  assert.match(candidate, /table_label_normalized/);
  assert.match(candidate, /lower\(regexp_replace\(btrim\(table_label\)/);
  assert.match(candidate, /venue_tables_venue_label_unique/);
  assert.match(candidate, /mode IN \('single_table','multi_table'\)/);
  assert.match(candidate, /venue_single_table_inventory_count/);
  assert.match(candidate, /physical_table_reservations/);
  assert.match(candidate, /pg_advisory_xact_lock/);
  assert.match(candidate, /physical_table_reservation_overlap/);
  const reservationGuard = candidate.match(/CREATE FUNCTION public\.breakdish_candidate_guard_reservation\(\)[\s\S]*?\$\$;/)?.[0] || "";
  assert.match(reservationGuard, /NEW\.league_id IS NOT NULL AND match_row\.venue_id IS DISTINCT FROM table_row\.venue_id/,
    "A league reservation must use the canonical verified venue already associated with its saved match.");
  assert.match(candidate, /a\.starts_at<b\.ends_at AND b\.starts_at<a\.ends_at/);
  assert.match(candidate, /Existing event table reservations contain a registered-player overlap/);
  assert.match(candidate, /A table with an active shared reservation cannot be deactivated/);
});

test("shared reservation completion is gated by the non-production schema flag and preserves production behavior", () => {
  assert.match(server, /sharedPhysicalTableReservations:\s*process\.env\.NODE_ENV !== "production" &&\s*process\.env\.BREAKDISH_SHARED_PHYSICAL_TABLE_RESERVATIONS_ENABLED === "true"/);
  assert.match(matchStore, /options\.sharedPhysicalTableReservations === true[\s\S]*?process\.env\.NODE_ENV !== "production"[\s\S]*?process\.env\.BREAKDISH_SHARED_PHYSICAL_TABLE_RESERVATIONS_ENABLED === "true"/);
  assert.match(matchStore, /UPDATE physical_table_reservations[\s\S]*?status='completed'[\s\S]*?released_by=\$2[\s\S]*?WHERE match_id=\$1 AND status='reserved'/);
  assert.match(matchStore, /more than one active shared physical-table reservation/);
});

test("candidate protects audit writes through a no-login SECURITY DEFINER writer", () => {
  assert.match(candidate, /CREATE ROLE breakdish_flyer_state_writer NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS/);
  assert.match(candidate, /REVOKE %I FROM %I/);
  assert.match(candidate, /SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp/);
  assert.match(candidate, /ALTER FUNCTION public\.breakdish_candidate_record_guest_entry_event\(\) OWNER TO breakdish_flyer_state_writer/);
  assert.match(candidate, /ALTER FUNCTION public\.breakdish_candidate_record_inventory_event\(\) OWNER TO breakdish_flyer_state_writer/);
  assert.match(candidate, /GRANT INSERT ON public\.tournament_event_guest_entry_events,public\.venue_table_inventory_mode_events/);
  assert.match(candidate, /GRANT INSERT ON public\.physical_table_reservation_events/);
  assert.match(candidate, /append-only audit mutation to the API runtime role/);
  assert.doesNotMatch(candidate, /GRANT (?:ALL|INSERT,\s*UPDATE,\s*DELETE)[^;]*TO (?:PUBLIC|breakdish_api_runtime_test)/i);
  assert.match(candidate, /CREATE TRIGGER physical_table_reservation_events_immutable/);
});

