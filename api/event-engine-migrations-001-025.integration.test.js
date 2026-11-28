import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Pool } from "pg";
import { createMatchStore } from "./match-store.js";
import { createTournamentStore } from "./tournament-store.js";
import { isExpectedLoopbackServerAddress } from "./postgres-loopback-address.js";
import { selectMigrationIntegrationMode } from "./migration-integration-selector.js";
import {
  assertMatchRuntimeTestPermissionBoundary,
  installMatchRuntimeTestPermissionBaseline
} from "./match-runtime-test-permission-baseline.js";

const enabled = selectMigrationIntegrationMode() === "eventEngine001To025";
const databaseName = "breakdish_event_engine_025_test";
const adminUrl = process.env.TEST_DATABASE_URL?.trim() || "";
const runtimeUrl = process.env.RUNTIME_DATABASE_URL?.trim() || "";
const expectedMigrations = [
  "001_initial_profiles_and_leagues", "002_league_membership_workflow",
  "003_seasons_divisions_teams", "004_auditable_team_signings",
  "005_protect_registration_history", "006_require_official_start_for_signings",
  "007_match_categories_and_practice_stats", "008_doubles_league_match_sides",
  "009_fixture_round_numbers", "010_platform_roles", "011_backup_super_admin",
  "012_test_only_practice_matches", "013_race_to_match_formats",
  "014_versioned_league_standings", "015_persisted_tournament_events",
  "016_practice_invitations", "017_verified_match_venues",
  "018_super_admin_player_profile_audit", "019_guest_opponents_and_casual_singles",
  "020_match_venue_audit_noop", "021_event_creator_ownership",
  "022_owner_managed_event_administrators", "023_event_fixture_match_link",
  "024_event_table_auto_release", "025_persisted_event_match_queue"
];
const candidateSchema = await readFile(
  new URL("./schema-candidates/flyer-workflow-candidate.sql", import.meta.url), "utf8"
);

let admin;
let runtime;
let eventStore;
let matchStore;

function expectedTarget(value, role) {
  try {
    const url = new URL(value);
    return url.protocol === "postgresql:" && url.hostname === "127.0.0.1" &&
      Number.isInteger(Number(url.port)) && Number(url.port) > 0 &&
      decodeURIComponent(url.pathname.slice(1)) === databaseName &&
      decodeURIComponent(url.username) === role && url.password === "" &&
      url.searchParams.get("sslmode") === "verify-full" && Boolean(url.searchParams.get("sslrootcert"))
      ? url : null;
  } catch { return null; }
}

function syntheticAccount(label) {
  const id = `event-engine-025-${label}-${randomUUID()}`;
  return { id, name: `Synthetic ${label}`, email: `${id}@example.test` };
}

async function insertAccount(account) {
  await admin.query(
    `INSERT INTO public."user"(id,name,email,"emailVerified","createdAt","updatedAt")
     VALUES($1,$2,$3,true,pg_catalog.clock_timestamp(),pg_catalog.clock_timestamp())`,
    [account.id, account.name, account.email]
  );
  await admin.query("INSERT INTO public.player_profiles(user_id,display_name) VALUES($1,$2)", [account.id, account.name]);
}

async function createFixtureMatch(eventId, drawId, fixtureId, actorId) {
  return matchStore.createMatch(actorId, {
    type: "tournament_flyer", tournamentEventId: eventId, drawId, drawFixtureId: fixtureId
  }, { eventFixture: true });
}

async function completeFixtureMatch(matchId) {
  const participantRows = await admin.query(
    "SELECT user_id,side FROM public.match_participants WHERE match_id=$1 ORDER BY side,user_id", [matchId]
  );
  assert.equal(participantRows.rowCount, 2, "A Singles event fixture has two registered players.");
  await matchStore.startMatch(matchId, participantRows.rows[0].user_id);
  await matchStore.completeFrame(matchId, 1, participantRows.rows[0].user_id, {
    outcome: "played", winnerSide: 1
  });
  for (const participant of participantRows.rows) {
    await matchStore.confirmSide(matchId, participant.user_id, Number(participant.side));
  }
  const completed = await matchStore.finalizeMatch(matchId, participantRows.rows[0].user_id);
  assert.equal(completed.status, "completed");
  return completed;
}

async function applyFlyerCandidateWithRollbackProof() {
  const insertionPoint = "ALTER TABLE public.competition_entries\n";
  assert.ok(candidateSchema.includes(insertionPoint), "The failure injection point is a known candidate DDL boundary.");
  const failedCandidate = candidateSchema.replace(insertionPoint, `SELECT 1/0;\n${insertionPoint}`);
  const client = await admin.connect();
  try {
    await assert.rejects(client.query(failedCandidate), (error) => error.code === "22012");
    await client.query("ROLLBACK");
  } finally { client.release(); }

  const rolledBack = await admin.query(`
    SELECT EXISTS(SELECT 1 FROM pg_catalog.pg_roles WHERE rolname='breakdish_flyer_state_writer') AS writer_role,
      to_regclass('public.tournament_event_guest_entry_events') IS NOT NULL AS guest_audit_table,
      to_regclass('public.physical_table_reservations') IS NOT NULL AS reservation_table,
      EXISTS(SELECT 1 FROM pg_catalog.pg_attribute WHERE attrelid='public.competition_entries'::regclass
        AND attname='event_entrant_identity_kind' AND NOT attisdropped) AS guest_identity_column,
      (SELECT array_agg(name ORDER BY id) FROM public.breakdish_app_migrations) AS migration_names
  `);
  assert.deepEqual(rolledBack.rows[0], {
    writer_role: false, guest_audit_table: false, reservation_table: false,
    guest_identity_column: false, migration_names: expectedMigrations
  }, "An injected transactional DDL failure leaves the exact 001–025 baseline unchanged.");

  const apply = await admin.connect();
  try {
    await apply.query(candidateSchema);
  } catch (error) {
    await apply.query("ROLLBACK").catch(() => {});
    throw error;
  } finally { apply.release(); }
}

before(async () => {
  if (!enabled) return;
  assert.equal(process.env.NODE_ENV, "test");
  assert.equal(process.env.BREAKDISH_HARNESS_TEST_DATABASE_NAME, databaseName);
  const adminTarget = expectedTarget(adminUrl, "postgres");
  const runtimeTarget = expectedTarget(runtimeUrl, "breakdish_api_runtime_test");
  assert.ok(adminTarget, "The fixture must use the exact TLS-verified disposable loopback database.");
  assert.ok(runtimeTarget, "The app store must use its dedicated TLS-verified runtime role.");
  assert.equal(runtimeTarget.port, adminTarget.port);
  assert.equal(runtimeTarget.searchParams.get("sslrootcert"), adminTarget.searchParams.get("sslrootcert"));

  admin = new Pool({ connectionString: adminUrl, max: 3, connectionTimeoutMillis: 5000 });
  runtime = new Pool({ connectionString: runtimeUrl, max: 5, connectionTimeoutMillis: 5000 });
  eventStore = createTournamentStore(runtime);
  matchStore = createMatchStore(runtime, { scopedCorrectionFunctions: true });

  const target = await admin.query(`
    SELECT current_database() AS database_name,session_user::text AS session_role,
      inet_server_addr()::text AS server_address,inet_server_port() AS server_port,
      (SELECT count(*)::integer FROM public.breakdish_app_migrations) AS migration_count,
      (SELECT array_agg(name ORDER BY id) FROM public.breakdish_app_migrations) AS migration_names
  `);
  assert.equal(target.rows[0].database_name, databaseName);
  assert.equal(target.rows[0].session_role, "postgres");
  assert.equal(isExpectedLoopbackServerAddress(target.rows[0].server_address), true);
  assert.equal(Number(target.rows[0].server_port), Number(adminTarget.port));
  assert.equal(target.rows[0].migration_count, 25);
  assert.deepEqual(target.rows[0].migration_names, expectedMigrations);

  const roles = await admin.query(`
    SELECT runtime.rolsuper,runtime.rolcreatedb,runtime.rolcreaterole,
      pg_catalog.has_table_privilege(runtime.oid,'public.tournament_event_match_queue','SELECT') AS queue_select,
      pg_catalog.has_table_privilege(runtime.oid,'public.tournament_event_match_queue','INSERT') AS queue_insert,
      pg_catalog.has_table_privilege(runtime.oid,'public.tournament_event_match_queue','UPDATE') AS queue_update,
      pg_catalog.has_table_privilege(runtime.oid,'public.tournament_event_match_queue','DELETE') AS queue_delete,
      pg_catalog.has_table_privilege(runtime.oid,'public.tournament_event_match_queue_audit','SELECT') AS audit_select,
      pg_catalog.has_table_privilege(runtime.oid,'public.tournament_event_match_queue_audit','INSERT') OR
        pg_catalog.has_any_column_privilege(runtime.oid,'public.tournament_event_match_queue_audit','INSERT') AS audit_insert,
      pg_catalog.has_table_privilege(runtime.oid,'public.tournament_event_match_queue_audit','UPDATE') OR
        pg_catalog.has_any_column_privilege(runtime.oid,'public.tournament_event_match_queue_audit','UPDATE') AS audit_update,
      pg_catalog.has_table_privilege(runtime.oid,'public.tournament_event_match_queue_audit','DELETE') AS audit_delete,
      pg_catalog.pg_has_role(runtime.oid,owner.oid,'MEMBER') AS profile_function_owner_member,
      pg_catalog.pg_has_role(runtime.oid,executor.oid,'MEMBER') AS migration_executor_member
    FROM pg_catalog.pg_roles runtime
    JOIN pg_catalog.pg_roles owner ON owner.rolname='breakdish_profile_fn_owner'
    JOIN pg_catalog.pg_roles executor ON executor.rolname='breakdish_profile_migration_test'
    WHERE runtime.rolname='breakdish_api_runtime_test'
  `);
  assert.equal(roles.rowCount, 1);
  assert.deepEqual(roles.rows[0], {
    rolsuper: false, rolcreatedb: false, rolcreaterole: false,
    queue_select: true, queue_insert: true, queue_update: true, queue_delete: false,
    audit_select: true, audit_insert: false, audit_update: false, audit_delete: false,
    profile_function_owner_member: false, migration_executor_member: false
  });

  // Establish or verify the baseline in this scenario itself. Node's test-file
  // process scheduling must never decide whether required correction
  // functions exist in the selected disposable database.
  await installMatchRuntimeTestPermissionBaseline(admin, runtime, databaseName, expectedMigrations);
  await assertMatchRuntimeTestPermissionBoundary(admin, runtime);
  // Candidate DDL and its rollback injection run before the event workflow so
  // an earlier event-registration or Match Store failure cannot skip them.
  await applyFlyerCandidateWithRollbackProof();
  // Recheck the complete boundary after candidate DDL; the ensure helper will
  // only reuse an existing baseline after its exact catalog contract passes.
  await installMatchRuntimeTestPermissionBaseline(admin, runtime, databaseName, expectedMigrations);
  await assertMatchRuntimeTestPermissionBoundary(admin, runtime);
  const eventRuntimeRights = await admin.query(`
    SELECT pg_catalog.has_column_privilege('breakdish_api_runtime_test','public.match_event_entry_sides','match_id','INSERT') AS side_insert,
      pg_catalog.has_table_privilege('breakdish_api_runtime_test','public.match_event_entry_sides','DELETE') AS side_delete,
      pg_catalog.has_column_privilege('breakdish_api_runtime_test','public.venue_table_inventory_settings','mode','UPDATE') AS inventory_update,
      pg_catalog.has_table_privilege('breakdish_api_runtime_test','public.venue_table_inventory_settings','INSERT') AS inventory_insert
  `);
  assert.deepEqual(eventRuntimeRights.rows[0], {
    side_insert: false, side_delete: false, inventory_update: false, inventory_insert: false
  });
  await admin.query(`
    GRANT SELECT (match_id,event_id,draw_id,draw_fixture_id,side,entry_id,created_by,created_at),
      INSERT (match_id,event_id,draw_id,draw_fixture_id,side,entry_id,created_by)
      ON public.match_event_entry_sides TO breakdish_api_runtime_test;
    GRANT SELECT (venue_id,mode), UPDATE (mode,updated_by,updated_at)
      ON public.venue_table_inventory_settings TO breakdish_api_runtime_test
  `);
  await assertMatchRuntimeTestPermissionBoundary(admin, runtime);
});

after(async () => {
  await runtime?.end();
  await admin?.end();
});

test("guarded Migrations 001–025: event owners, saved fixtures, Main/Plate results and shared table queue", {
  skip: enabled ? false : "Requires the exact owner-authorized, TLS-verified disposable 001–025 selector target."
}, async () => {
  if (!enabled) return;
  const [owner, ...players] = [
    syntheticAccount("owner"), syntheticAccount("player-2"),
    syntheticAccount("player-3"), syntheticAccount("player-4")
  ];
  for (const account of [owner, ...players]) await insertAccount(account);

  const roleGrant = await admin.connect();
  try {
    await roleGrant.query("BEGIN");
    await roleGrant.query("SELECT pg_catalog.set_config('breakdish.actor_user_id',$1,true)", [owner.id]);
    await roleGrant.query(
      `INSERT INTO public.platform_roles(user_id,role,assignment_type,granted_by)
       VALUES($1,'super_admin','founder',NULL)`, [owner.id]
    );
    await roleGrant.query(
      `INSERT INTO public.platform_role_events(target_user_id,role,action,actor_user_id,assignment_type)
       VALUES($1,'super_admin','bootstrap',NULL,NULL)`, [owner.id]
    );
    await roleGrant.query("COMMIT");
  } catch (error) {
    await roleGrant.query("ROLLBACK");
    throw error;
  } finally { roleGrant.release(); }

  const startAtDate = new Date(Date.now() + 48 * 60 * 60 * 1000);
  startAtDate.setUTCSeconds(0, 0);
  const startsAt = startAtDate.toISOString();
  const endsAt = new Date(Date.parse(startsAt) + 7 * 24 * 60 * 60 * 1000).toISOString();
  const registrationDeadline = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
  const event = await eventStore.createEvent(owner.id, {
    name: `Synthetic 001–025 event ${randomUUID()}`,
    description: "Disposable event-engine integration fixture.",
    eventKind: "flyer", competitionType: "singles", startsAt, endsAt,
    registrationDeadline, capacity: 4, rulesSnapshot: { raceTo: 1, ruleset: { id: "international-eightball", version: "epa-v2d-2026-01" } }
  });
  await eventStore.setPublicationStatus(owner.id, event.id, "published");
  await eventStore.setRegistrationStatus(owner.id, event.id, "open", {
    confirmed: true,
    reason: "Synthetic integration registration reopening."
  });

  const participants = [owner, ...players];
  const entries = [];
  for (const participant of participants) {
    entries.push(await eventStore.registerEntry(participant.id, event.id, { type: "singles" }));
  }
  for (const entry of entries) await eventStore.reviewEntry(owner.id, event.id, entry.id, "approved", "Synthetic integration approval.");

  const eventAdmin = players[2];
  const appointment = await eventStore.assignRole(owner.id, event.id, {
    userId: eventAdmin.id,
    role: "organiser",
    permissions: { manage_entries: true, manage_draw: true, manage_tables: true, manage_event: true }
  });
  const replacementTableAdmin = players[1];
  const replacementAppointment = await eventStore.assignRole(owner.id, event.id, {
    userId: replacementTableAdmin.id,
    role: "organiser",
    permissions: { manage_draw: true, manage_tables: true }
  });
  assert.equal(appointment.eventId, event.id);
  assert.equal(replacementAppointment.eventId, event.id);
  const administrators = await eventStore.listEventAdministrators(owner.id, event.id);
  assert.equal(administrators.administrators.some((row) => row.assignmentId === appointment.id), true);
  assert.equal(administrators.history.some((row) => row.action === "access_granted"), true);
  await assert.rejects(eventStore.assignRole(eventAdmin.id, event.id, {
    userId: players[0].id, role: "official", permissions: { manage_draw: true }
  }), (error) => error.status === 403);

  await eventStore.setRegistrationStatus(owner.id, event.id, "closed", { confirmed: true });
  const draw = await eventStore.prepareDraw(eventAdmin.id, event.id, {
    selectionMode: "manual", competitionFormat: "single_elimination",
    entrantOrder: entries.map((entry) => entry.id), firstScheduledAt: startsAt, intervalDays: 1,
    plateEnabled: true, plateQualifyingRound: 1
  });
  await eventStore.confirmDraw(eventAdmin.id, event.id, draw.id, { confirmed: true });

  const fixtureRows = await admin.query(`
    SELECT id,draw_kind,round_number,fixture_number,side_one_entry_id,side_two_entry_id,scheduled_at,
      side_one_source_fixture_id,side_two_source_fixture_id
    FROM public.tournament_event_draw_fixtures WHERE draw_id=$1
    ORDER BY draw_kind,round_number,fixture_number,id
  `, [draw.id]);
  const mainRoundOne = fixtureRows.rows.filter((row) => row.draw_kind === "main" && Number(row.round_number) === 1);
  const mainFinal = fixtureRows.rows.find((row) => row.draw_kind === "main" && Number(row.round_number) === 2);
  const plateFirst = fixtureRows.rows.find((row) => row.draw_kind === "plate");
  assert.equal(mainRoundOne.length, 2);
  assert.equal(mainRoundOne.every((row) => row.scheduled_at?.toISOString?.() === startsAt), true);
  assert.ok(mainFinal);
  assert.ok(plateFirst);

  const venueKey = randomUUID().replaceAll("-", "");
  const venueClient = await admin.connect();
  let venueId;
  try {
    await venueClient.query("BEGIN");
    await venueClient.query("SELECT pg_catalog.set_config('breakdish.actor_user_id',$1,true)", [owner.id]);
    const venue = await venueClient.query(
      `INSERT INTO public.venues(name,town,postcode,verification_status,submitted_by,verified_by,verified_at)
       VALUES($1,'London','SW1A 1AA','verified',$2,$2,pg_catalog.clock_timestamp()) RETURNING id`,
      [`Synthetic event venue ${venueKey}`, owner.id]
    );
    venueId = venue.rows[0].id;
    await venueClient.query(
      `INSERT INTO public.venue_location_verification_events(
        venue_id,status,source,source_version,source_postcode,grid_easting,grid_northing,latitude,longitude,
        coordinate_transform,public_address_confirmed,actor_user_id,reason
       ) VALUES($1,'verified','ordnance_survey_code_point_open_gb','synthetic-001-025','SW1A 1AA',530000,180000,
        51.5,-0.1,'OSTN15/OSGM15',true,$2,'Synthetic isolated event verification fixture')`,
      [venueId, owner.id]
    );
    await venueClient.query("COMMIT");
  } catch (error) {
    await venueClient.query("ROLLBACK");
    throw error;
  } finally { venueClient.release(); }
  await eventStore.addVenueTable(owner.id, venueId, { tableNumber: 1, reason: "Synthetic table inventory fixture." });
  await eventStore.addEventVenue(eventAdmin.id, event.id, venueId);

  const matchIntervalStart = new Date(mainRoundOne[0].scheduled_at).toISOString();
  const matchIntervalEnd = new Date(Date.parse(matchIntervalStart) + 90 * 60 * 1000).toISOString();
  const mainMatches = [];
  const racedCreates = await Promise.allSettled([
    createFixtureMatch(event.id, draw.id, mainRoundOne[0].id, eventAdmin.id),
    createFixtureMatch(event.id, draw.id, mainRoundOne[0].id, eventAdmin.id)
  ]);
  const raceWinners = racedCreates.filter((result) => result.status === "fulfilled");
  const raceLosers = racedCreates.filter((result) => result.status === "rejected");
  assert.equal(raceWinners.length, 1, "Concurrent requests can link exactly one saved match to a fixture.");
  assert.equal(raceLosers.length, 1);
  assert.equal(raceLosers[0].reason.status, 409, "A duplicate fixture link is rejected as a conflict.");
  mainMatches.push(raceWinners[0].value);
  mainMatches.push(await createFixtureMatch(event.id, draw.id, mainRoundOne[1].id, eventAdmin.id));
  assert.equal(mainMatches.every((match) => match.type === "tournament_flyer" && match.isOfficial === true), true);
  const links = await admin.query(
    `SELECT count(*)::integer AS count FROM public.tournament_event_fixture_match_events
      WHERE event_id=$1 AND draw_id=$2`, [event.id, draw.id]
  );
  assert.equal(links.rows[0].count, 2, "Each genuine Match Engine fixture has one immutable event link.");

  const firstAssignment = await eventStore.allocateEventMatchTable(eventAdmin.id, event.id, {
    matchId: mainMatches[0].id, startsAt: matchIntervalStart, endsAt: matchIntervalEnd
  });
  assert.equal(firstAssignment.allocationMode, "automatic");
  const queued = await eventStore.allocateEventMatchTable(eventAdmin.id, event.id, {
    matchId: mainMatches[1].id, startsAt: matchIntervalStart, endsAt: matchIntervalEnd
  });
  assert.equal(queued.status, "queued");
  assert.equal(queued.allocationMode, "queued");

  await completeFixtureMatch(mainMatches[0].id);
  const autoPromoted = await eventStore.promoteAvailableEventMatchQueue(event.id, eventAdmin.id);
  assert.equal(autoPromoted.length, 1);
  assert.equal(autoPromoted[0].match_id, mainMatches[1].id);
  await completeFixtureMatch(mainMatches[1].id);

  const finalMatch = await createFixtureMatch(event.id, draw.id, mainFinal.id, eventAdmin.id);
  const plateMatch = await createFixtureMatch(event.id, draw.id, plateFirst.id, eventAdmin.id);
  assert.equal(plateMatch.type, "tournament_flyer");
  assert.equal(plateMatch.isOfficial, true);
  const plateParticipants = await admin.query(
    `SELECT count(*)::integer AS count FROM public.match_participants WHERE match_id=$1`, [plateMatch.id]
  );
  assert.equal(plateParticipants.rows[0].count, 2, "Plate entrants resolve from actual losing Main results.");
  assert.ok(plateFirst.scheduled_at, "Saved Plate fixtures carry a planned time after their qualifying Main round.");
  const finalIntervalStart = new Date(mainFinal.scheduled_at).toISOString();
  const finalIntervalEnd = new Date(Date.parse(finalIntervalStart) + 90 * 60 * 1000).toISOString();
  const finalAssignment = await eventStore.allocateEventMatchTable(eventAdmin.id, event.id, {
    matchId: finalMatch.id, startsAt: finalIntervalStart, endsAt: finalIntervalEnd
  });
  assert.equal(finalAssignment.allocationMode, "automatic");
  const queuedPlate = await eventStore.allocateEventMatchTable(eventAdmin.id, event.id, {
    matchId: plateMatch.id, startsAt: finalIntervalStart, endsAt: finalIntervalEnd
  });
  assert.equal(queuedPlate.allocationMode, "queued", "Main and Plate consume the same saved event table inventory.");
  await completeFixtureMatch(finalMatch.id);
  const immutableOwner = await admin.connect();
  try {
    await immutableOwner.query("BEGIN");
    await immutableOwner.query("SELECT pg_catalog.set_config('breakdish.actor_user_id',$1,true)", [eventAdmin.id]);
    await assert.rejects(
      immutableOwner.query("UPDATE public.tournament_events SET created_by=$2 WHERE id=$1", [event.id, eventAdmin.id]),
      (error) => error.code === "55000" || error.code === "23514"
    );
    await immutableOwner.query("ROLLBACK");
  } finally { immutableOwner.release(); }

  await eventStore.revokeRole(owner.id, event.id, appointment.id, "Replace the table manager before queue promotion.");
  const promotedPlate = await eventStore.promoteAvailableEventMatchQueue(event.id, replacementTableAdmin.id);
  assert.equal(promotedPlate.length, 1);
  assert.equal(promotedPlate[0].match_id, plateMatch.id);
  await completeFixtureMatch(plateMatch.id);
  const queueAudit = await admin.query(
    `SELECT action,actor_user_id FROM public.tournament_event_match_queue_audit WHERE event_id=$1 ORDER BY id`, [event.id]
  );
  assert.deepEqual(queueAudit.rows.map((row) => row.action), ["queued", "promoted", "queued", "promoted"]);
  assert.equal(queueAudit.rows[3].actor_user_id, replacementTableAdmin.id,
    "A current table manager can promote a former manager's queued match, with the current actor in the audit trail.");
  const assignmentState = await admin.query(
    `SELECT match_id,status FROM public.tournament_table_assignments WHERE event_id=$1 ORDER BY assigned_at,id`, [event.id]
  );
  assert.equal(assignmentState.rows.some((row) => row.match_id === mainMatches[0].id && row.status === "released"), true,
    "The Migration 024 result trigger automatically releases the completed match table.");
  assert.equal(assignmentState.rows.some((row) => row.match_id === mainMatches[1].id && row.status === "released"), true,
    "The promoted Main fixture releases the same physical table after completion.");
  assert.equal(assignmentState.rows.some((row) => row.match_id === finalMatch.id && row.status === "released"), true);
  assert.equal(assignmentState.rows.some((row) => row.match_id === plateMatch.id && row.status === "released"), true);

  const byeEvent = await eventStore.createEvent(owner.id, {
    name: `Synthetic bye event ${randomUUID()}`, description: "Persisted bye progression fixture.",
    eventKind: "flyer", competitionType: "singles", startsAt, endsAt, registrationDeadline,
    capacity: 3, rulesSnapshot: { raceTo: 1, ruleset: { id: "international-eightball", version: "epa-v2d-2026-01" } }
  });
  const byeAppointment = await eventStore.assignRole(owner.id, byeEvent.id, {
    userId: eventAdmin.id, role: "organiser", permissions: { manage_draw: true }
  });
  assert.equal(byeAppointment.eventId, byeEvent.id);
  await eventStore.setRegistrationStatus(owner.id, byeEvent.id, "open", {
    confirmed: true,
    reason: "Synthetic bye-event registration reopening."
  });
  const byeEntries = [];
  for (const participant of [owner, players[0], players[1]]) {
    byeEntries.push(await eventStore.registerEntry(participant.id, byeEvent.id, { type: "singles" }));
  }
  for (const entry of byeEntries) await eventStore.reviewEntry(owner.id, byeEvent.id, entry.id, "approved", "Synthetic bye-entry approval.");
  await eventStore.setRegistrationStatus(owner.id, byeEvent.id, "closed", { confirmed: true });
  const byeDraw = await eventStore.prepareDraw(eventAdmin.id, byeEvent.id, {
    selectionMode: "manual", competitionFormat: "single_elimination",
    entrantOrder: byeEntries.map((entry) => entry.id), firstScheduledAt: startsAt, intervalDays: 1
  });
  await eventStore.confirmDraw(eventAdmin.id, byeEvent.id, byeDraw.id, { confirmed: true });
  const byeRows = await admin.query(
    `SELECT id,round_number,side_one_entry_id,side_two_entry_id,match_id
       FROM public.tournament_event_draw_fixtures WHERE draw_id=$1 AND draw_kind='main' ORDER BY round_number,fixture_number`,
    [byeDraw.id]
  );
  const byeRow = byeRows.rows.find((row) => Number(row.round_number) === 1
    && Boolean(row.side_one_entry_id) !== Boolean(row.side_two_entry_id));
  assert.ok(byeRow, "The persisted three-entry bracket contains a saved one-sided bye fixture.");
  assert.equal(byeRow.match_id, null, "A bye does not fabricate a scored Match Engine record.");
  const byeProjection = await eventStore.listDraws(eventAdmin.id, byeEvent.id);
  const projectedBye = byeProjection[0].fixtures.find((fixture) => fixture.id === byeRow.id);
  const projectedFinal = byeProjection[0].fixtures.find((fixture) => Number(fixture.round) === 2);
  assert.equal(Boolean(projectedBye.sideOneResolved) !== Boolean(projectedBye.sideTwoResolved), true,
    "The bye entrant resolves from the saved entry while the empty side stays absent.");
  assert.equal(Boolean(projectedFinal.sideOneResolved) !== Boolean(projectedFinal.sideTwoResolved), true,
    "The bye advances to the next saved fixture without inventing a match result.");
  const byeMatchCount = await admin.query("SELECT count(*)::integer AS count FROM public.matches WHERE tournament_event_id=$1", [byeEvent.id]);
  assert.equal(byeMatchCount.rows[0].count, 0);

  await assert.rejects(eventStore.prepareDraw(eventAdmin.id, event.id, {
    selectionMode: "random", competitionFormat: "single_elimination", firstScheduledAt: startsAt,
    plateEnabled: false
  }), (error) => error.status === 403);
  const preservedHistory = await eventStore.listEventAdministrators(owner.id, event.id);
  assert.equal(preservedHistory.administrators.some((row) => row.assignmentId === appointment.id), false);
  assert.equal(preservedHistory.history.some((row) => row.action === "access_revoked"), true);

  const linkedMatches = await admin.query(`
    SELECT count(*)::integer AS matches,
      count(*) FILTER (WHERE link.match_id IS NOT NULL)::integer AS linked
    FROM public.matches match_row
    LEFT JOIN public.tournament_event_fixture_match_events link ON link.match_id=match_row.id
    WHERE match_row.tournament_event_id=$1 AND match_row.match_type='tournament_flyer'
  `, [event.id]);
  assert.equal(linkedMatches.rows[0].matches, 4);
  assert.equal(linkedMatches.rows[0].linked, 4);

  const candidatePermissions = await admin.query(`
    SELECT pg_catalog.has_table_privilege('breakdish_api_runtime_test','public.physical_table_reservations','INSERT') AS api_reservation_insert,
      pg_catalog.has_table_privilege('breakdish_api_runtime_test','public.physical_table_reservation_events','INSERT') AS api_audit_insert,
      pg_catalog.has_table_privilege('breakdish_api_runtime_test','public.tournament_event_guest_entry_events','INSERT') AS api_guest_audit_insert,
      pg_catalog.pg_has_role('breakdish_profile_migration_test','breakdish_flyer_state_writer','MEMBER') AS migration_member_of_writer
  `);
  assert.deepEqual(candidatePermissions.rows[0], {
    api_reservation_insert: false, api_audit_insert: false, api_guest_audit_insert: false,
    migration_member_of_writer: false
  });

  const candidateStore = createTournamentStore(runtime, {
    guestEventEntrantsEnabled: true, textPhysicalTableIdentitiesEnabled: true
  });

  const guestEvent = await candidateStore.createEvent(owner.id, {
    name: `Synthetic candidate guest Flyer ${randomUUID()}`, description: "Candidate guest identity fixture.",
    eventKind: "flyer", competitionType: "singles", startsAt, endsAt, registrationDeadline,
    capacity: 2, rulesSnapshot: { raceTo: 1, ruleset: { id: "international-eightball", version: "epa-v2d-2026-01" } }
  });
  await candidateStore.setPublicationStatus(owner.id, guestEvent.id, "published");
  await candidateStore.setRegistrationStatus(owner.id, guestEvent.id, "open", { confirmed: true });
  const guest = await candidateStore.addGuestEventEntrant(owner.id, guestEvent.id, { displayName: "Visitor One" });
  await candidateStore.updateGuestEventEntrant(owner.id, guestEvent.id, guest.id, {
    displayName: "Visitor One Corrected", reason: "Correct a synthetic guest display-name typo."
  });
  const guestEntrantCount = await admin.query(`
    SELECT count(*)::integer AS participants FROM public.competition_entry_participants WHERE entry_id=$1;
  `, [guest.id]);
  assert.equal(guestEntrantCount.rows[0].participants, 0, "Guest identity never fabricates a registered account participant.");
  const guestHistory = await admin.query(`
    SELECT action,actor_user_id,reason,previous_display_name,new_display_name
      FROM public.tournament_event_guest_entry_events WHERE event_id=$1 ORDER BY id
  `, [guestEvent.id]);
  assert.deepEqual(guestHistory.rows.map((row) => row.action), ["added", "name_corrected"]);
  assert.ok(guestHistory.rows.every((row) => row.actor_user_id === owner.id && row.reason.length >= 10));
  assert.deepEqual(guestHistory.rows.map((row) => row.new_display_name), ["Visitor One", "Visitor One Corrected"]);

  const guestPlayerEntry = await candidateStore.registerEntry(players[0].id, guestEvent.id, { type: "singles" });
  await candidateStore.reviewEntry(owner.id, guestEvent.id, guest.id, "approved", "Approve synthetic guest entry.");
  await candidateStore.reviewEntry(owner.id, guestEvent.id, guestPlayerEntry.id, "approved", "Approve synthetic registered entry.");
  await candidateStore.setRegistrationStatus(owner.id, guestEvent.id, "closed", { confirmed: true });
  const guestDraw = await candidateStore.prepareDraw(owner.id, guestEvent.id, {
    selectionMode: "manual", competitionFormat: "single_elimination",
    entrantOrder: [guest.id, guestPlayerEntry.id], firstScheduledAt: startsAt
  });
  await candidateStore.confirmDraw(owner.id, guestEvent.id, guestDraw.id, { confirmed: true });
  const guestFixture = (await admin.query(
    `SELECT id FROM public.tournament_event_draw_fixtures WHERE draw_id=$1 AND draw_kind='main' AND round_number=1`,
    [guestDraw.id]
  )).rows[0];
  await assert.rejects(createFixtureMatch(guestEvent.id, guestDraw.id, guestFixture.id, owner.id),
    (error) => error.status === 409 && /Guest-side Match Engine scoring/.test(error.message));
  const guestMatchCount = await admin.query("SELECT count(*)::integer AS count FROM public.matches WHERE tournament_event_id=$1", [guestEvent.id]);
  assert.equal(guestMatchCount.rows[0].count, 0, "Guest fixtures stay fail-closed until guest scoring and confirmation are implemented.");
  await assert.rejects(candidateStore.updateGuestEventEntrant(owner.id, guestEvent.id, guest.id, {
    displayName: "Late Guest Rename", reason: "This post-draw correction is intentionally blocked."
  }), (error) => error.status === 409);

  const linkAttempt = await admin.connect();
  try {
    await linkAttempt.query("BEGIN");
    await linkAttempt.query("SELECT pg_catalog.set_config('breakdish.actor_user_id',$1,true)", [owner.id]);
    await assert.rejects(linkAttempt.query(
      `INSERT INTO public.competition_entry_participants(entry_id,user_id,added_by) VALUES($1,$2,$2)`, [guest.id, owner.id]
    ), (error) => error.code === "23514");
    await linkAttempt.query("ROLLBACK");
  } finally { linkAttempt.release(); }

  const syntheticVenue = await candidateStore.submitVenueSuggestion(owner.id, {
    name: `Synthetic Candidate Venue ${randomUUID()}`, addressLines: ["Disposable test address"],
    town: "Stockport", postcode: "SK1 1AA", sourceDetails: {}
  });
  await candidateStore.reviewVenueSuggestion(owner.id, syntheticVenue.id, "verified", "Verify synthetic venue for candidate acceptance.");
  const tableAlpha = await candidateStore.addVenueTable(owner.id, syntheticVenue.id, {
    tableLabel: "Table Alpha", reason: "Register synthetic free-text table alpha."
  });
  const tableBeta = await candidateStore.addVenueTable(owner.id, syntheticVenue.id, {
    tableLabel: "Table Beta", reason: "Register a distinct synthetic free-text table beta."
  });
  assert.notEqual(tableAlpha.id, tableBeta.id, "Distinct free-text labels preserve distinct physical table identities.");
  await assert.rejects(candidateStore.addVenueTable(owner.id, syntheticVenue.id, {
    tableLabel: "  table   alpha ", reason: "Reject a duplicate normalized physical table identity."
  }), (error) => error.status === 409);
  await candidateStore.deactivateVenueTable(owner.id, syntheticVenue.id, tableBeta.id, "Deactivate the spare synthetic test table.");
  await candidateStore.setVenueTableInventoryMode(owner.id, syntheticVenue.id, "single_table", "Set this synthetic venue to one table.");
  const modeAudit = await admin.query(
    `SELECT old_mode,new_mode,reason FROM public.venue_table_inventory_mode_events WHERE venue_id=$1`, [syntheticVenue.id]
  );
  assert.deepEqual(modeAudit.rows.map((row) => [row.old_mode,row.new_mode]), [["multi_table","single_table"]]);
  const singleModeInsert = await admin.connect();
  try {
    await singleModeInsert.query("BEGIN");
    await singleModeInsert.query("SELECT pg_catalog.set_config('breakdish.actor_user_id',$1,true)", [owner.id]);
    await assert.rejects(singleModeInsert.query(
      `INSERT INTO public.venue_tables(venue_id,table_number,table_label,table_label_normalized,created_by)
       VALUES($1,NULL,'Table Gamma','table gamma',$2)`, [syntheticVenue.id, owner.id]
    ), (error) => error.code === "23514");
    await singleModeInsert.query("ROLLBACK");
  } finally { singleModeInsert.release(); }

  const reservationEvent = await candidateStore.createEvent(owner.id, {
    name: `Synthetic concurrent reservation Flyer ${randomUUID()}`, description: "Concurrent shared table fixture.",
    eventKind: "flyer", competitionType: "singles", startsAt, endsAt, registrationDeadline,
    capacity: 4, rulesSnapshot: { raceTo: 1, ruleset: { id: "international-eightball", version: "epa-v2d-2026-01" } }
  });
  await candidateStore.addEventVenue(owner.id, reservationEvent.id, syntheticVenue.id);
  await candidateStore.setPublicationStatus(owner.id, reservationEvent.id, "published");
  await candidateStore.setRegistrationStatus(owner.id, reservationEvent.id, "open", { confirmed: true });
  const reservationEntries = [];
  for (const player of [owner, ...players]) {
    reservationEntries.push(await candidateStore.registerEntry(player.id, reservationEvent.id, { type: "singles" }));
  }
  for (const entry of reservationEntries) {
    await candidateStore.reviewEntry(owner.id, reservationEvent.id, entry.id, "approved", "Approve synthetic reservation entrant.");
  }
  await candidateStore.setRegistrationStatus(owner.id, reservationEvent.id, "closed", { confirmed: true });
  const reservationDraw = await candidateStore.prepareDraw(owner.id, reservationEvent.id, {
    selectionMode: "manual", competitionFormat: "single_elimination",
    entrantOrder: reservationEntries.map((entry) => entry.id), firstScheduledAt: startsAt
  });
  await candidateStore.confirmDraw(owner.id, reservationEvent.id, reservationDraw.id, { confirmed: true });
  const reservationMatches = await admin.query(`
    SELECT id,scheduled_at FROM public.tournament_event_draw_fixtures
     WHERE draw_id=$1 AND draw_kind='main' AND round_number=1 ORDER BY fixture_number
  `, [reservationDraw.id]);
  assert.equal(reservationMatches.rowCount, 2);
  const fixtureMatches = [];
  for (const fixture of reservationMatches.rows) fixtureMatches.push(
    await createFixtureMatch(reservationEvent.id, reservationDraw.id, fixture.id, owner.id)
  );
  const matchIds = fixtureMatches.map((match) => match.id);
  const sharedStart = new Date(reservationMatches.rows[0].scheduled_at).toISOString();
  assert.equal(new Date(reservationMatches.rows[1].scheduled_at).toISOString(), sharedStart);
  const reservationSql = `
    INSERT INTO public.physical_table_reservations(match_id,venue_table_id,event_id,starts_at,ends_at,
      assigned_by,reason)
    VALUES($1,$2,$3,$4,$5,$6,'Concurrent synthetic acceptance reservation.') RETURNING id
  `;
  const firstReservation = await admin.connect();
  const secondReservation = await admin.connect();
  let firstOpen = false;
  let secondOpen = false;
  try {
    await firstReservation.query("BEGIN"); firstOpen = true;
    await firstReservation.query("SELECT pg_catalog.set_config('breakdish.actor_user_id',$1,true)", [owner.id]);
    await firstReservation.query(reservationSql, [matchIds[0],tableAlpha.id,reservationEvent.id,sharedStart,
      new Date(Date.parse(sharedStart)+60*60*1000).toISOString(),owner.id]);
    await secondReservation.query("BEGIN"); secondOpen = true;
    await secondReservation.query("SELECT pg_catalog.set_config('breakdish.actor_user_id',$1,true)", [owner.id]);
    const competingInsert = secondReservation.query(reservationSql, [matchIds[1],tableAlpha.id,reservationEvent.id,sharedStart,
      new Date(Date.parse(sharedStart)+60*60*1000).toISOString(),owner.id]).then(
        (value) => ({ result:value }), (error) => ({ error })
      );
    const concurrentState = await Promise.race([
      competingInsert.then((value) => ({ state:"finished", ...value })),
      new Promise((resolve) => setTimeout(() => resolve({ state:"waiting" }), 100))
    ]);
    assert.equal(concurrentState.state, "waiting", "The second reservation waits on the canonical table lock.");
    await firstReservation.query("COMMIT"); firstOpen = false;
    const competingResult = await competingInsert;
    assert.equal(competingResult.error?.code, "23P01", "After lock release the second concurrent reservation is rejected by the database.");
    await secondReservation.query("ROLLBACK"); secondOpen = false;
  } finally {
    if (firstOpen) await firstReservation.query("ROLLBACK").catch(() => {});
    if (secondOpen) await secondReservation.query("ROLLBACK").catch(() => {});
    firstReservation.release(); secondReservation.release();
  }
  const reservationEvidence = await admin.query(`
    SELECT count(*)::integer AS active_reservations FROM public.physical_table_reservations
     WHERE event_id=$1 AND status='reserved';
  `, [reservationEvent.id]);
  assert.equal(reservationEvidence.rows[0].active_reservations, 1,
    "A simultaneous same-table request cannot create two overlapping reservations.");
  const reservationEvents = await admin.query(`
    SELECT count(*)::integer AS count FROM public.physical_table_reservation_events event_row
    JOIN public.physical_table_reservations reservation_row ON reservation_row.id=event_row.reservation_id
    WHERE reservation_row.event_id=$1 AND event_row.action='reserved'
  `, [reservationEvent.id]);
  assert.equal(reservationEvents.rows[0].count, 1, "Only the committed reservation has append-only history.");
});
