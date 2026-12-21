import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readdir } from "node:fs/promises";
import { Pool } from "pg";
import { createMatchStore } from "./match-store.js";
import { createStatisticsStore } from "./statistics-store.js";
import { createPracticeInvitationStore } from "./practice-invitation-store.js";
import { isExpectedLoopbackServerAddress } from "./postgres-loopback-address.js";
import { selectMigrationIntegrationMode } from "./migration-integration-selector.js";
import {
  assertMatchRuntimeTestPermissionBoundary,
  installMatchRuntimeTestPermissionBaseline
} from "./match-runtime-test-permission-baseline.js";

const integrationMode = selectMigrationIntegrationMode();
const run019 = integrationMode === "migration019";
const run020 = integrationMode === "migration020";
const runCoordinatedDb0104 = integrationMode === "coordinatedDb0104";
const runEventEngine025 = integrationMode === "eventEngine001To025" || runCoordinatedDb0104;
const expectedDatabase = runEventEngine025 ? "breakdish_event_engine_025_test"
  : run020 ? "breakdish_guest_opponents_020_test" : "breakdish_guest_opponents_test";
const expectedVenueAuditFunctionOwner = run020 || runEventEngine025
  ? "breakdish_profile_fn_owner" : "breakdish_profile_migration_test";
const baseMigrationNames = [
  "001_initial_profiles_and_leagues", "002_league_membership_workflow",
  "003_seasons_divisions_teams", "004_auditable_team_signings",
  "005_protect_registration_history", "006_require_official_start_for_signings",
  "007_match_categories_and_practice_stats", "008_doubles_league_match_sides",
  "009_fixture_round_numbers", "010_platform_roles", "011_backup_super_admin",
  "012_test_only_practice_matches", "013_race_to_match_formats",
  "014_versioned_league_standings", "015_persisted_tournament_events",
  "016_practice_invitations", "017_verified_match_venues",
  "018_super_admin_player_profile_audit", "019_guest_opponents_and_casual_singles"
];
const migration020Names = [...baseMigrationNames, "020_match_venue_audit_noop"];
const eventEngineMigrationNames = [
  ...migration020Names,
  "021_event_creator_ownership", "022_owner_managed_event_administrators",
  "023_event_fixture_match_link", "024_event_table_auto_release", "025_persisted_event_match_queue"
];
const selectedMigrationNames = runEventEngine025 ? eventEngineMigrationNames
  : run020 ? migration020Names : baseMigrationNames;
const expectedMigrationNames = selectedMigrationNames;
const adminUrl = process.env.TEST_DATABASE_URL?.trim() || "";
const runtimeUrl = process.env.RUNTIME_DATABASE_URL?.trim() || "";
const runScenario = integrationMode !== "none";
let admin;
let runtime;
let matchStore;
let statisticsStore;
let practiceInvitationStore;
let ownerId;
let otherPlayerId;

function parseExpectedTarget(value, role) {
  try {
    const url = new URL(value);
    return url.protocol === "postgresql:" && url.hostname === "127.0.0.1" &&
      Number.isInteger(Number(url.port)) && Number(url.port) > 0 &&
      decodeURIComponent(url.pathname.slice(1)) === expectedDatabase &&
      decodeURIComponent(url.username) === role && url.password === "" &&
      url.searchParams.get("sslmode") === "verify-full" && Boolean(url.searchParams.get("sslrootcert"))
      ? url : null;
  } catch { return null; }
}

function syntheticAccount(label) {
  const id = `guest-migration-019-${label}-${randomUUID()}`;
  return { id, name: `Synthetic ${label}`, email: `${id}@example.test` };
}

async function insertSyntheticAccount(account) {
  await admin.query(
    `INSERT INTO public."user"(id,name,email,"emailVerified","createdAt","updatedAt")
     VALUES($1,$2,$3,true,pg_catalog.clock_timestamp(),pg_catalog.clock_timestamp())`,
    [account.id, account.name, account.email]
  );
  await admin.query(
    `INSERT INTO public.player_profiles(user_id,display_name) VALUES($1,$2)`, [account.id, account.name]
  );
}

async function runM020VenueAuditAssertions() {
  const existingSuperAdmins = await admin.query(
    "SELECT count(*)::integer AS count FROM public.platform_roles WHERE role='super_admin'"
  );
  assert.equal(existingSuperAdmins.rows[0].count, 0,
    "The fresh disposable database must have no pre-existing Super Admin fixture.");

  const authority = await admin.connect();
  try {
    await authority.query("BEGIN");
    await authority.query(
      `INSERT INTO public.platform_roles(user_id,role,assignment_type,granted_by)
       VALUES($1,'super_admin','founder',NULL)`, [ownerId]
    );
    await authority.query(
      `INSERT INTO public.platform_role_events(target_user_id,role,action,actor_user_id,assignment_type)
       VALUES($1,'super_admin','bootstrap',NULL,NULL)`, [ownerId]
    );
    await authority.query("COMMIT");
  } catch (error) {
    await authority.query("ROLLBACK");
    throw error;
  } finally {
    authority.release();
  }

  const fixtureKey = randomUUID().replaceAll("-", "");
  const league = await admin.query(
    `INSERT INTO public.leagues(name,slug,created_by)
     VALUES($1,$2,$3) RETURNING id`,
    [`Migration 020 venue fixture ${fixtureKey}`, `m020-${fixtureKey}`, ownerId]
  );
  const season = await admin.query(
    `INSERT INTO public.seasons(league_id,name,status,created_by)
     VALUES($1,$2,'active',$3) RETURNING id`,
    [league.rows[0].id, `Migration 020 season ${fixtureKey}`, ownerId]
  );

  const locationAdmin = await admin.connect();
  const venueIds = [];
  try {
    await locationAdmin.query("BEGIN");
    await locationAdmin.query("SELECT pg_catalog.set_config('breakdish.actor_user_id',$1,true)", [ownerId]);
    for (const [name, postcode, easting, northing, latitude, longitude] of [
      [`Migration 020 venue one ${fixtureKey}`, "SW1A 1AA", 530000, 180000, 51.5, -0.1],
      [`Migration 020 venue two ${fixtureKey}`, "E1 6AN", 533000, 181000, 51.51, -0.05]
    ]) {
      await locationAdmin.query("SELECT pg_catalog.set_config('breakdish.venue_verification_reason',$1,true)", [
        "Synthetic Migration 020 venue suggestion submitted for review."
      ]);
      const venue = await locationAdmin.query(
        `INSERT INTO public.venues(name,town,postcode,verification_status,submitted_by,verified_by,verified_at)
         VALUES($1,'London',$2,'pending',$3,NULL,NULL) RETURNING id`,
        [name, postcode, ownerId]
      );
      venueIds.push(venue.rows[0].id);
      await locationAdmin.query("SELECT pg_catalog.set_config('breakdish.venue_verification_reason',$1,true)", [
        "Synthetic Migration 020 Super Admin venue approval."
      ]);
      const approved = await locationAdmin.query(
        `UPDATE public.venues SET verification_status='verified',verified_by=$2,verified_at=pg_catalog.clock_timestamp()
          WHERE id=$1 AND verification_status='pending' RETURNING id`,
        [venue.rows[0].id, ownerId]
      );
      assert.equal(approved.rowCount, 1, "The isolated Super Admin may approve only the submitted pending venue.");
      const venueHistory = await locationAdmin.query(
        `SELECT old_status,new_status,actor_user_id FROM public.venue_verification_events
          WHERE venue_id=$1 ORDER BY id`, [venue.rows[0].id]
      );
      assert.deepEqual(venueHistory.rows, [
        { old_status: null, new_status: "pending", actor_user_id: ownerId },
        { old_status: "pending", new_status: "verified", actor_user_id: ownerId }
      ], "Synthetic venue submission and approval remain separate audited transitions.");
      await locationAdmin.query(
        `INSERT INTO public.venue_location_verification_events(
           venue_id,status,source,source_version,source_postcode,grid_easting,grid_northing,
           latitude,longitude,coordinate_transform,public_address_confirmed,actor_user_id,reason
         ) VALUES($1,'verified','ordnance_survey_code_point_open_gb','synthetic-m020',$2,$3,$4,$5,$6,
                  'OSTN15/OSGM15',true,$7,'Synthetic disposable Migration 020 venue verification')`,
        [venue.rows[0].id, postcode, easting, northing, latitude, longitude, ownerId]
      );
    }
    await locationAdmin.query("COMMIT");
  } catch (error) {
    await locationAdmin.query("ROLLBACK");
    throw error;
  } finally {
    locationAdmin.release();
  }

  async function insertSinglesLeagueMatch(venueId = null) {
    const client = await admin.connect();
    try {
      await client.query("BEGIN");
      if (venueId !== null) {
        await client.query("SELECT pg_catalog.set_config('breakdish.actor_user_id',$1,true)", [ownerId]);
        await client.query("SELECT pg_catalog.set_config('breakdish.venue_mapping_reason',$1,true)", [
          "Synthetic initial venue mapping"
        ]);
      }
      const result = await client.query(
        `INSERT INTO public.matches(match_type,league_id,season_id,created_by,venue_id)
         VALUES('singles_league',$1,$2,$3,$4) RETURNING id,is_official,venue_id`,
        [league.rows[0].id, season.rows[0].id, ownerId, venueId]
      );
      await client.query("COMMIT");
      return result.rows[0];
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async function updateMatchVenue(matchId, venueId, { actor = ownerId, reason = "Synthetic venue mapping change" } = {}) {
    const client = await admin.connect();
    try {
      await client.query("BEGIN");
      if (actor !== null) await client.query("SELECT pg_catalog.set_config('breakdish.actor_user_id',$1,true)", [actor]);
      if (reason !== null) await client.query("SELECT pg_catalog.set_config('breakdish.venue_mapping_reason',$1,true)", [reason]);
      await client.query("UPDATE public.matches SET venue_id=$2 WHERE id=$1", [matchId, venueId]);
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  const noVenueMatch = await insertSinglesLeagueMatch();
  assert.equal(noVenueMatch.is_official, true);
  assert.equal(noVenueMatch.venue_id, null);
  const noVenueEvents = await admin.query(
    "SELECT count(*)::integer AS count FROM public.match_venue_mapping_events WHERE match_id=$1", [noVenueMatch.id]
  );
  assert.equal(noVenueEvents.rows[0].count, 0,
    "A new match without a venue must not create a null-to-null audit row.");

  const mappedMatch = await insertSinglesLeagueMatch(venueIds[0]);
  assert.equal(mappedMatch.is_official, true);
  await updateMatchVenue(mappedMatch.id, venueIds[1], { reason: "Synthetic venue reassignment" });
  await updateMatchVenue(mappedMatch.id, null, { reason: "Synthetic venue removal" });
  // An unchanged mapping needs no venue reason. Migration 007 still requires
  // an authenticated actor for the underlying UPDATE, even for a no-op.
  await updateMatchVenue(mappedMatch.id, null, { reason: null });
  await assert.rejects(
    updateMatchVenue(mappedMatch.id, null, { actor: null, reason: null }),
    (error) => error.code === "23514" && /authenticated audit actor/.test(error.message)
  );

  await assert.rejects(
    updateMatchVenue(noVenueMatch.id, venueIds[0], { actor: null, reason: "Missing actor probe" }),
    (error) => error.code === "23514" && error.constraint === "match_venue_mapping_super_admin"
  );
  await assert.rejects(
    updateMatchVenue(noVenueMatch.id, venueIds[0], { reason: "   " }),
    (error) => error.code === "23514" && error.constraint === "match_venue_mapping_actor_reason_required"
  );

  const expectedAudit = await admin.query(
    `SELECT old_venue_id,new_venue_id,actor_user_id,reason
       FROM public.match_venue_mapping_events WHERE match_id=$1 ORDER BY id`, [mappedMatch.id]
  );
  assert.deepEqual(expectedAudit.rows, [
    { old_venue_id: null, new_venue_id: venueIds[0], actor_user_id: ownerId, reason: "Synthetic initial venue mapping" },
    { old_venue_id: venueIds[0], new_venue_id: venueIds[1], actor_user_id: ownerId, reason: "Synthetic venue reassignment" },
    { old_venue_id: venueIds[1], new_venue_id: null, actor_user_id: ownerId, reason: "Synthetic venue removal" }
  ]);
  const failedMatchAudit = await admin.query(
    "SELECT count(*)::integer AS count FROM public.match_venue_mapping_events WHERE match_id=$1", [noVenueMatch.id]
  );
  assert.equal(failedMatchAudit.rows[0].count, 0, "Rejected mappings must leave no partial audit event.");

  async function expectAppendOnlyFailure(statement, parameters = []) {
    const client = await admin.connect();
    let error = null;
    try {
      await client.query("BEGIN");
      await client.query("SAVEPOINT m020_append_only_probe");
      try { await client.query(statement, parameters); } catch (caught) { error = caught; }
      assert.ok(error, "The venue mapping audit table must reject mutation.");
      assert.equal(error.code, "55000");
      await client.query("ROLLBACK TO SAVEPOINT m020_append_only_probe");
      await client.query("ROLLBACK");
    } finally {
      client.release();
    }
  }
  await expectAppendOnlyFailure(
    "UPDATE public.match_venue_mapping_events SET reason='tampered' WHERE match_id=$1", [mappedMatch.id]
  );
  await expectAppendOnlyFailure(
    "DELETE FROM public.match_venue_mapping_events WHERE match_id=$1", [mappedMatch.id]
  );
  await expectAppendOnlyFailure("TRUNCATE public.match_venue_mapping_events");
  const preservedHistory = await admin.query(
    "SELECT count(*)::integer AS count FROM public.match_venue_mapping_events WHERE match_id=$1", [mappedMatch.id]
  );
  assert.equal(preservedHistory.rows[0].count, 3, "Rejected update/delete/truncate attempts preserve audit history.");
}

before(async () => {
  if (!runScenario) return;
  assert.equal([run019, run020, runEventEngine025].filter(Boolean).length, 1,
    "Exactly one guest/event migration selector must be active.");
  assert.equal(process.env.NODE_ENV, "test");
  assert.equal(process.env.BREAKDISH_HARNESS_TEST_DATABASE_NAME, expectedDatabase);
  assert.equal(parseExpectedTarget(adminUrl, "postgres") !== null, true,
    "The fixture connection must use the exact TLS-verified disposable loopback database.");
  const adminTarget = parseExpectedTarget(adminUrl, "postgres");
  const runtimeTarget = parseExpectedTarget(runtimeUrl, "breakdish_api_runtime_test");
  assert.ok(runtimeTarget, "The application store must use its dedicated TLS-verified runtime role.");
  assert.equal(runtimeTarget.port, adminTarget.port);
  assert.equal(runtimeTarget.searchParams.get("sslrootcert"), adminTarget.searchParams.get("sslrootcert"));

  const sourceMigrationNames = (await readdir(new URL("./migrations/", import.meta.url)))
    .filter((name) => /^\d{3}_[a-z][a-z0-9_]*\.js$/u.test(name))
    .map((name) => name.slice(0, -3)).sort();
  assert.deepEqual(sourceMigrationNames, eventEngineMigrationNames,
    "The repository source register must remain the exact contiguous migration register through 025.");
  assert.deepEqual(sourceMigrationNames.slice(0, selectedMigrationNames.length), selectedMigrationNames,
    "A selected test profile must be an exact prefix of the complete migration source register.");

  admin = new Pool({ connectionString: adminUrl, max: 2, connectionTimeoutMillis: 5000 });
  runtime = new Pool({ connectionString: runtimeUrl, max: 3, connectionTimeoutMillis: 5000 });
  const target = await admin.query(`
    SELECT current_database() AS database_name, session_user::text AS session_role,
      inet_server_addr()::text AS server_address,
      (SELECT count(*)::integer FROM public.breakdish_app_migrations) AS migration_count,
      (SELECT array_agg(name ORDER BY id) FROM public.breakdish_app_migrations) AS migration_names,
      (SELECT count(*)::integer FROM public.breakdish_app_migrations WHERE name = $1) AS migration_019_count,
      (SELECT count(*)::integer FROM public.breakdish_app_migrations WHERE name = $2) AS migration_020_count
  `, ["019_guest_opponents_and_casual_singles", "020_match_venue_audit_noop"]);
  assert.equal(target.rows[0].database_name, expectedDatabase);
  assert.equal(target.rows[0].session_role, "postgres");
  assert.equal(isExpectedLoopbackServerAddress(target.rows[0].server_address), true);
  assert.equal(target.rows[0].migration_count, selectedMigrationNames.length);
  assert.deepEqual(target.rows[0].migration_names, selectedMigrationNames);
  assert.equal(target.rows[0].migration_019_count, 1,
    "Migration 019 must occur exactly once in the verified ledger.");
  assert.equal(target.rows[0].migration_020_count, run020 || runEventEngine025 ? 1 : 0,
    "Migration 020 must occur exactly once in the 020-only and combined 001–025 selector ledgers.");

  const runtimeIdentity = await runtime.query(`
    SELECT current_database() AS database_name, session_user::text AS session_role,
      current_user::text AS effective_role, inet_server_addr()::text AS server_address
  `);
  assert.equal(runtimeIdentity.rows[0].database_name, expectedDatabase);
  assert.equal(runtimeIdentity.rows[0].session_role, "breakdish_api_runtime_test");
  assert.equal(runtimeIdentity.rows[0].effective_role, "breakdish_api_runtime_test");
  assert.equal(isExpectedLoopbackServerAddress(runtimeIdentity.rows[0].server_address), true);
  // Every scenario establishes or verifies its own baseline; it does not rely
  // on whichever Node test process the runner happened to launch first.
  await installMatchRuntimeTestPermissionBaseline(admin, runtime, expectedDatabase, selectedMigrationNames);
  // PostgreSQL checks these joins even for standalone matches whose league
  // foreign keys are null. Exercise the actual login, returning no data.
  const projection = await runtime.query(`
    SELECT l.id,l.name,d.id,d.name,t.id,t.name,s.id,s.name,tr.league_id,tr.season_id,
           lm.league_id,lm.user_id,lm.status,lm.role
      FROM public.leagues l,public.divisions d,public.teams t,public.seasons s,
           public.team_registrations tr,public.league_memberships lm
     WHERE false
  `);
  assert.equal(projection.rowCount, 0);
  const projectionBoundary = await runtime.query(`
    SELECT count(*)::integer AS checked,
           bool_and(NOT pg_catalog.has_table_privilege(oid,'SELECT')
                AND NOT pg_catalog.has_any_column_privilege(oid,'INSERT,UPDATE')
                AND NOT pg_catalog.has_table_privilege(oid,'DELETE,TRUNCATE')) AS read_only_columns
      FROM pg_catalog.pg_class WHERE oid IN (
        'public.leagues'::regclass,'public.divisions'::regclass,'public.teams'::regclass,
        'public.seasons'::regclass,'public.team_registrations'::regclass,'public.league_memberships'::regclass
      )
  `);
  assert.deepEqual(projectionBoundary.rows[0], { checked: 6, read_only_columns: true });
  const guestGuardFunction = await admin.query(`
    SELECT owner_role.rolname AS owner_name, p.prosecdef AS is_security_definer,
      pg_catalog.array_to_string(p.proconfig,';') AS function_config,
      pg_catalog.pg_get_functiondef(p.oid) AS definition
    FROM pg_catalog.pg_proc p
    JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace
    JOIN pg_catalog.pg_roles owner_role ON owner_role.oid=p.proowner
    WHERE n.nspname='public' AND p.proname='breakdish_guard_guest_participant'
  `);
  assert.equal(guestGuardFunction.rowCount, 1);
  assert.equal(guestGuardFunction.rows[0].owner_name, 'breakdish_guest_lock_owner_test');
  assert.equal(guestGuardFunction.rows[0].is_security_definer, true);
  assert.equal(guestGuardFunction.rows[0].function_config, 'search_path=pg_catalog, public, pg_temp');
  assert.match(guestGuardFunction.rows[0].definition,
    /SELECT id,created_by,match_type,confirmation_mode,started_at\s+INTO match_row FROM public\.matches WHERE id = NEW\.match_id FOR UPDATE;/iu,
    "The trigger locks the match row against concurrent changes to guest attribution.");
  assert.doesNotMatch(guestGuardFunction.rows[0].definition, /FOR KEY SHARE/iu,
    "The candidate must replace Migration 019's weaker lock before testing guest writes.");
  assert.match(guestGuardFunction.rows[0].definition,
    /actor_id IS DISTINCT FROM match_row\.created_by[\s\S]*?NEW\.recorded_by IS DISTINCT FROM match_row\.created_by/iu);

  const guestIdentityConcurrencyBoundary = await admin.query(`
    SELECT
      pg_catalog.has_table_privilege(owner_role.oid,'public.matches','UPDATE') AS function_owner_has_table_update,
      pg_catalog.has_column_privilege(owner_role.oid,'public.matches','id','UPDATE') AS function_owner_can_lock_match_row,
      pg_catalog.has_column_privilege(owner_role.oid,'public.matches','created_by','UPDATE') AS function_owner_can_rewrite_creator,
      EXISTS (SELECT 1 FROM pg_catalog.pg_attribute a
        WHERE a.attrelid='public.matches'::regclass AND a.attnum>0 AND NOT a.attisdropped
          AND a.attname<>'id' AND pg_catalog.has_column_privilege(owner_role.oid,'public.matches',a.attname,'UPDATE'))
        AS function_owner_has_other_column_update,
      NOT pg_catalog.has_column_privilege('breakdish_api_runtime_test','public.matches','created_by','UPDATE') AS runtime_cannot_rewrite_creator,
      EXISTS (SELECT 1 FROM pg_catalog.pg_constraint fk
        WHERE fk.conrelid='public.match_guest_participants'::regclass
          AND fk.confrelid='public.matches'::regclass AND fk.contype='f' AND fk.confdeltype='r'
          AND (SELECT a.attname FROM pg_catalog.pg_attribute a
            WHERE a.attrelid=fk.conrelid AND a.attnum=fk.conkey[1])='match_id') AS parent_delete_restricted,
      (SELECT count(*)::integer FROM pg_catalog.pg_trigger t
        JOIN pg_catalog.pg_class c ON c.oid=t.tgrelid
        WHERE NOT t.tgisinternal AND t.tgdeferrable AND t.tginitdeferred AND
          ((c.oid='public.matches'::regclass AND t.tgname='matches_guest_identity_consistency') OR
           (c.oid='public.match_guest_participants'::regclass AND t.tgname='match_guest_participants_identity_consistency'))
      ) AS deferred_guest_identity_guard_count
    FROM pg_catalog.pg_roles owner_role WHERE owner_role.rolname='breakdish_guest_lock_owner_test'
  `);
  assert.deepEqual(guestIdentityConcurrencyBoundary.rows[0], {
    function_owner_has_table_update: false,
    function_owner_can_lock_match_row: true,
    function_owner_can_rewrite_creator: false,
    function_owner_has_other_column_update: false,
    runtime_cannot_rewrite_creator: true,
    parent_delete_restricted: true,
    deferred_guest_identity_guard_count: 2
  }, "The no-login guard owner has only the key-column lock privilege; neither it nor the API can rewrite creator attribution.");

  const constraints = await admin.query(`
    SELECT conname, pg_catalog.pg_get_constraintdef(oid) AS definition
      FROM pg_catalog.pg_constraint WHERE conrelid IN
        ('public.matches'::regclass, 'public.match_guest_participants'::regclass,
         'public.match_frame_players'::regclass)
  `);
  const constraintNames = new Set(constraints.rows.map((row) => row.conname));
  for (const name of [
    "matches_match_type_check", "matches_casual_category_scope_check",
    "matches_owner_attestation_scope_check", "match_guest_display_name_valid",
    "match_frame_players_identity_check", "match_frame_players_guest_identity_fk"
  ]) assert.ok(constraintNames.has(name), `Migration 019 must install ${name}.`);
  const matchTypes = constraints.rows.find((row) => row.conname === "matches_match_type_check")?.definition || "";
  for (const type of ["team_league", "singles_league", "doubles_league", "tournament_flyer", "money_match", "practice", "casual_singles"]) {
    assert.ok(matchTypes.includes(type), `The existing category ${type} remains permitted.`);
  }

  const indexes = await admin.query(`
    SELECT indexname FROM pg_catalog.pg_indexes WHERE schemaname = 'public'
      AND indexname IN ('match_frame_players_one_guest_slot_per_frame')
  `);
  assert.equal(indexes.rows.length, 1, "Guest frame identity has a unique partial index.");
  const frameIdentityTrigger = await admin.query(`
    SELECT t.tgname, t.tgdeferrable, t.tginitdeferred,
      (t.tgtype::integer & 4) <> 0 AS after_insert,
      (t.tgtype::integer & 8) <> 0 AS after_delete,
      (t.tgtype::integer & 16) <> 0 AS after_update,
      (t.tgtype::integer & 2) = 0 AS is_after
      FROM pg_catalog.pg_trigger t JOIN pg_catalog.pg_class c ON c.oid=t.tgrelid
      JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
     WHERE n.nspname='public' AND c.relname='match_frame_players' AND NOT t.tgisinternal
       AND t.tgname='match_frame_players_guest_identity_consistency'
  `);
  assert.equal(frameIdentityTrigger.rowCount, 1);
  assert.deepEqual(frameIdentityTrigger.rows[0], {
    tgname: "match_frame_players_guest_identity_consistency",
    tgdeferrable: true,
    tginitdeferred: true,
    after_insert: true,
    after_delete: true,
    after_update: true,
    is_after: true
  });

  const roleBoundary = await admin.query(`
    SELECT owner.rolcanlogin, owner.rolsuper, owner.rolcreatedb, owner.rolcreaterole,
      executor.rolsuper AS executor_superuser, executor.rolcreaterole AS executor_createrole,
      profile_api.rolcanlogin AS profile_api_can_login,
      profile_api.rolsuper AS profile_api_superuser,
      pg_catalog.pg_has_role(executor.oid, owner.oid, 'SET') AS executor_can_set_owner,
      pg_catalog.pg_has_role(executor.oid, owner.oid, 'USAGE') AS executor_can_inherit_owner,
      pg_catalog.pg_has_role(executor.oid, owner.oid, 'MEMBER WITH ADMIN OPTION') AS executor_has_admin_option,
      pg_catalog.has_schema_privilege(owner.rolname,'public','CREATE') AS owner_can_create_public,
      pg_catalog.pg_has_role(runtime_role.oid, owner.oid, 'MEMBER') AS runtime_member,
      pg_catalog.pg_has_role(runtime_role.oid, 'breakdish_profile_fn_owner', 'MEMBER') AS profile_fn_owner_member,
      pg_catalog.pg_has_role(profile_api.oid, 'breakdish_profile_fn_owner', 'MEMBER') AS profile_api_fn_owner_member,
      EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members WHERE member = runtime_role.oid) AS runtime_has_any_membership,
      EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members WHERE member = profile_api.oid) AS profile_api_has_any_membership,
      pg_catalog.has_table_privilege(runtime_role.rolname,'public.match_guest_participants','DELETE') AS guest_delete,
      pg_catalog.has_table_privilege(runtime_role.rolname,'public.match_guest_participants','TRUNCATE') AS guest_truncate,
      (SELECT c.relowner = runtime_role.oid FROM pg_catalog.pg_class c
        WHERE c.oid = 'public.player_profiles'::regclass) AS runtime_owns_profile_table,
      EXISTS (
        SELECT 1 FROM pg_catalog.pg_class c
        CROSS JOIN LATERAL pg_catalog.aclexplode(c.relacl) AS acl
        WHERE c.oid = 'public.player_profiles'::regclass AND acl.grantee = runtime_role.oid
      ) AS runtime_profile_direct_table_acl,
      EXISTS (
        SELECT 1 FROM pg_catalog.pg_class c
        CROSS JOIN LATERAL pg_catalog.aclexplode(c.relacl) AS acl
        WHERE c.oid = 'public.player_profiles'::regclass AND acl.grantee = 0
      ) OR EXISTS (
        SELECT 1 FROM pg_catalog.pg_attribute a
        CROSS JOIN LATERAL pg_catalog.aclexplode(a.attacl) AS acl
        WHERE a.attrelid = 'public.player_profiles'::regclass AND a.attnum > 0 AND NOT a.attisdropped
          AND acl.grantee = 0
      ) AS runtime_profile_public_acl,
      (SELECT count(DISTINCT a.attname)::integer
         FROM pg_catalog.pg_attribute a
         CROSS JOIN LATERAL pg_catalog.aclexplode(a.attacl) AS acl
        WHERE a.attrelid = 'public.player_profiles'::regclass AND a.attnum > 0 AND NOT a.attisdropped
          AND acl.grantee = runtime_role.oid AND acl.privilege_type = 'SELECT'
          AND a.attname IN ('user_id','display_name')) AS runtime_profile_direct_select_column_count,
      EXISTS (
        SELECT 1 FROM pg_catalog.pg_attribute a
        CROSS JOIN LATERAL pg_catalog.aclexplode(a.attacl) AS acl
        WHERE a.attrelid = 'public.player_profiles'::regclass AND a.attnum > 0 AND NOT a.attisdropped
          AND acl.grantee = runtime_role.oid
          AND (acl.privilege_type <> 'SELECT' OR a.attname NOT IN ('user_id','display_name') OR acl.is_grantable)
      ) AS runtime_profile_unexpected_direct_column_acl,
      pg_catalog.has_column_privilege(runtime_role.oid,'public.player_profiles','user_id','SELECT') AS runtime_profile_user_id_select,
      pg_catalog.has_column_privilege(runtime_role.oid,'public.player_profiles','display_name','SELECT') AS runtime_profile_display_name_select,
      EXISTS (
        SELECT 1 FROM pg_catalog.pg_attribute a
        WHERE a.attrelid = 'public.player_profiles'::regclass AND a.attnum > 0 AND NOT a.attisdropped
          AND a.attname NOT IN ('user_id','display_name')
          AND pg_catalog.has_column_privilege(runtime_role.oid, a.attrelid, a.attname, 'SELECT')
      ) AS runtime_profile_other_column_select,
      (pg_catalog.has_table_privilege(runtime_role.rolname,'public.player_profiles','INSERT') OR
       pg_catalog.has_table_privilege(runtime_role.rolname,'public.player_profiles','UPDATE') OR
       pg_catalog.has_table_privilege(runtime_role.rolname,'public.player_profiles','DELETE') OR
       pg_catalog.has_table_privilege(runtime_role.rolname,'public.player_profiles','TRUNCATE') OR
       pg_catalog.has_table_privilege(runtime_role.rolname,'public.player_profiles','REFERENCES') OR
       pg_catalog.has_table_privilege(runtime_role.rolname,'public.player_profiles','TRIGGER') OR
       pg_catalog.has_any_column_privilege(runtime_role.rolname,'public.player_profiles','INSERT') OR
       pg_catalog.has_any_column_privilege(runtime_role.rolname,'public.player_profiles','UPDATE') OR
       pg_catalog.has_any_column_privilege(runtime_role.rolname,'public.player_profiles','REFERENCES')) AS runtime_profile_any_write,
      (pg_catalog.has_table_privilege(profile_api.rolname,'public.player_profiles','SELECT') OR
       pg_catalog.has_table_privilege(profile_api.rolname,'public.player_profiles','INSERT') OR
       pg_catalog.has_table_privilege(profile_api.rolname,'public.player_profiles','UPDATE') OR
       pg_catalog.has_table_privilege(profile_api.rolname,'public.player_profiles','DELETE') OR
       pg_catalog.has_table_privilege(profile_api.rolname,'public.player_profiles','TRUNCATE') OR
       pg_catalog.has_table_privilege(profile_api.rolname,'public.player_profiles','REFERENCES') OR
       pg_catalog.has_table_privilege(profile_api.rolname,'public.player_profiles','TRIGGER') OR
       pg_catalog.has_any_column_privilege(profile_api.rolname,'public.player_profiles','SELECT') OR
       pg_catalog.has_any_column_privilege(profile_api.rolname,'public.player_profiles','INSERT') OR
       pg_catalog.has_any_column_privilege(profile_api.rolname,'public.player_profiles','UPDATE') OR
       pg_catalog.has_any_column_privilege(profile_api.rolname,'public.player_profiles','REFERENCES')) AS profile_api_profile_any_effective,
      (pg_catalog.has_table_privilege(runtime_role.rolname,'public.super_admin_player_profile_events','SELECT') OR
       pg_catalog.has_table_privilege(runtime_role.rolname,'public.super_admin_player_profile_events','INSERT') OR
       pg_catalog.has_table_privilege(runtime_role.rolname,'public.super_admin_player_profile_events','UPDATE') OR
       pg_catalog.has_table_privilege(runtime_role.rolname,'public.super_admin_player_profile_events','DELETE') OR
       pg_catalog.has_table_privilege(runtime_role.rolname,'public.super_admin_player_profile_events','TRUNCATE') OR
       pg_catalog.has_table_privilege(runtime_role.rolname,'public.super_admin_player_profile_events','REFERENCES') OR
       pg_catalog.has_any_column_privilege(runtime_role.rolname,'public.super_admin_player_profile_events','SELECT') OR
       pg_catalog.has_any_column_privilege(runtime_role.rolname,'public.super_admin_player_profile_events','INSERT') OR
       pg_catalog.has_any_column_privilege(runtime_role.rolname,'public.super_admin_player_profile_events','UPDATE') OR
       pg_catalog.has_sequence_privilege(runtime_role.rolname,'public.super_admin_player_profile_events_id_seq','USAGE') OR
       pg_catalog.has_sequence_privilege(runtime_role.rolname,'public.super_admin_player_profile_events_id_seq','SELECT') OR
       pg_catalog.has_sequence_privilege(runtime_role.rolname,'public.super_admin_player_profile_events_id_seq','UPDATE')) AS audit_any_effective
    FROM pg_catalog.pg_roles owner CROSS JOIN pg_catalog.pg_roles runtime_role
      CROSS JOIN pg_catalog.pg_roles executor
      CROSS JOIN pg_catalog.pg_roles profile_api
    WHERE owner.rolname='breakdish_guest_match_fn_owner'
      AND runtime_role.rolname='breakdish_api_runtime_test'
      AND executor.rolname='breakdish_profile_migration_test'
      AND profile_api.rolname='breakdish_super_admin_profile_test'
  `);
  assert.equal(roleBoundary.rowCount, 1);
  const boundary = roleBoundary.rows[0];
  assert.equal(boundary.rolcanlogin, false);
  assert.equal(boundary.rolsuper, false);
  assert.equal(boundary.rolcreatedb, false);
  assert.equal(boundary.rolcreaterole, false);
  assert.equal(boundary.executor_superuser, false);
  assert.equal(boundary.executor_createrole, true);
  assert.equal(boundary.profile_api_can_login, true);
  assert.equal(boundary.profile_api_superuser, false);
  assert.equal(boundary.executor_can_set_owner, false);
  assert.equal(boundary.executor_can_inherit_owner, false);
  assert.equal(boundary.executor_has_admin_option, true,
    "The trusted CREATEROLE executor retains the documented ADMIN authority to restore membership options.");
  assert.equal(boundary.owner_can_create_public, false);
  assert.equal(boundary.runtime_member, false,
    "The API role cannot inherit the isolated trigger owner through transitive membership.");
  assert.equal(boundary.profile_fn_owner_member, false,
    "The API role cannot inherit the Super Admin profile function owner's grants.");
  assert.equal(boundary.profile_api_fn_owner_member, false,
    "The dedicated Super Admin profile API role must reach profile data only through its SECURITY DEFINER functions.");
  assert.equal(boundary.profile_api_has_any_membership, false,
    "The dedicated Super Admin profile API role has no role-membership path to profile-table privileges.");
  assert.equal(boundary.profile_api_profile_any_effective, false,
    "The dedicated Super Admin profile API role has no direct or inherited player-profile table privileges.");
  assert.equal(boundary.runtime_has_any_membership, false,
    "The general runtime role has no role-membership path that could explain its profile reads.");
  assert.equal(boundary.guest_delete, false);
  assert.equal(boundary.guest_truncate, false);
  assert.equal(boundary.runtime_owns_profile_table, false);
  assert.equal(boundary.runtime_profile_direct_table_acl, false);
  assert.equal(boundary.runtime_profile_public_acl, false,
    "The allowed display-column reads are not supplied through a PUBLIC table or column grant.");
  assert.equal(boundary.runtime_profile_direct_select_column_count, 2,
    "Migration 015 intentionally grants the general API role SELECT on user_id and display_name only.");
  assert.equal(boundary.runtime_profile_unexpected_direct_column_acl, false,
    "The general API role has no direct profile-column grant beyond Migration 015's two display fields.");
  assert.equal(boundary.runtime_profile_user_id_select, true);
  assert.equal(boundary.runtime_profile_display_name_select, true);
  assert.equal(boundary.runtime_profile_other_column_select, false,
    "The general API role cannot read location, biography or any other profile column.");
  assert.equal(boundary.runtime_profile_any_write, false,
    "The general API role cannot insert, update, delete, truncate, reference or trigger profile rows.");
  assert.equal(boundary.audit_any_effective, false,
    "The API runtime role has no effective profile-audit table or sequence privileges.");

  const venueAuditBoundary = await admin.query(`
    SELECT function_owner.rolname AS function_owner,
      table_owner.rolname AS table_owner,
      function_row.prosecdef AS is_security_definer,
      function_row.proconfig @> ARRAY['search_path=pg_catalog, public, pg_temp']::text[] AS hardened_search_path,
      pg_catalog.has_table_privilege(function_owner.oid, audit_table.oid, 'INSERT') AS owner_table_insert,
      EXISTS (
        SELECT 1 FROM pg_catalog.pg_class relation
        CROSS JOIN LATERAL pg_catalog.aclexplode(relation.relacl) acl
        WHERE relation.oid = audit_table.oid AND acl.grantee = function_owner.oid
          AND acl.privilege_type = 'INSERT'
      ) AS owner_direct_table_insert_acl,
      (SELECT count(DISTINCT attribute.attname)::integer
         FROM pg_catalog.pg_attribute attribute
         CROSS JOIN LATERAL pg_catalog.aclexplode(attribute.attacl) acl
        WHERE attribute.attrelid = audit_table.oid AND attribute.attnum > 0 AND NOT attribute.attisdropped
          AND acl.grantee = function_owner.oid AND acl.privilege_type = 'INSERT' AND NOT acl.is_grantable
      ) AS owner_direct_insert_column_count,
      pg_catalog.has_column_privilege(function_owner.oid, audit_table.oid, 'match_id', 'INSERT') AS owner_match_insert,
      pg_catalog.has_column_privilege(function_owner.oid, audit_table.oid, 'old_venue_id', 'INSERT') AS owner_old_venue_insert,
      pg_catalog.has_column_privilege(function_owner.oid, audit_table.oid, 'new_venue_id', 'INSERT') AS owner_new_venue_insert,
      pg_catalog.has_column_privilege(function_owner.oid, audit_table.oid, 'actor_user_id', 'INSERT') AS owner_actor_insert,
      pg_catalog.has_column_privilege(function_owner.oid, audit_table.oid, 'reason', 'INSERT') AS owner_reason_insert,
      pg_catalog.has_column_privilege(function_owner.oid, audit_table.oid, 'id', 'INSERT') OR
        pg_catalog.has_column_privilege(function_owner.oid, audit_table.oid, 'occurred_at', 'INSERT') AS owner_other_column_insert,
      pg_catalog.has_table_privilege(function_owner.oid, audit_table.oid, 'SELECT') OR
        pg_catalog.has_any_column_privilege(function_owner.oid, audit_table.oid, 'SELECT') AS owner_any_read,
      pg_catalog.has_table_privilege(function_owner.oid, audit_table.oid, 'UPDATE') OR
        pg_catalog.has_any_column_privilege(function_owner.oid, audit_table.oid, 'UPDATE') OR
        pg_catalog.has_table_privilege(function_owner.oid, audit_table.oid, 'DELETE') OR
        pg_catalog.has_table_privilege(function_owner.oid, audit_table.oid, 'TRUNCATE') AS owner_other_write,
      pg_catalog.has_table_privilege(runtime_role.oid, audit_table.oid, 'INSERT') OR
        pg_catalog.has_any_column_privilege(runtime_role.oid, audit_table.oid, 'INSERT') OR
        pg_catalog.has_table_privilege(runtime_role.oid, audit_table.oid, 'UPDATE') OR
        pg_catalog.has_any_column_privilege(runtime_role.oid, audit_table.oid, 'UPDATE') OR
        pg_catalog.has_table_privilege(runtime_role.oid, audit_table.oid, 'DELETE') OR
        pg_catalog.has_table_privilege(runtime_role.oid, audit_table.oid, 'TRUNCATE') AS runtime_any_write,
      EXISTS (
        SELECT 1 FROM pg_catalog.pg_class relation
        CROSS JOIN LATERAL pg_catalog.aclexplode(relation.relacl) acl
        WHERE relation.oid = audit_table.oid AND acl.grantee = runtime_role.oid
          AND acl.privilege_type IN ('INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER')
      ) OR EXISTS (
        SELECT 1 FROM pg_catalog.pg_attribute attribute
        CROSS JOIN LATERAL pg_catalog.aclexplode(attribute.attacl) acl
        WHERE attribute.attrelid = audit_table.oid AND attribute.attnum > 0 AND NOT attribute.attisdropped
          AND acl.grantee = runtime_role.oid AND acl.privilege_type IN ('INSERT','UPDATE','REFERENCES')
      ) AS runtime_direct_write_acl,
      pg_catalog.pg_has_role(runtime_role.oid, function_owner.oid, 'MEMBER') AS runtime_member_of_function_owner,
      EXISTS (
        SELECT 1 FROM pg_catalog.pg_auth_members membership
        WHERE membership.member = runtime_role.oid
      ) AS runtime_has_any_membership,
      EXISTS (
        SELECT 1 FROM pg_catalog.pg_class relation
        CROSS JOIN LATERAL pg_catalog.aclexplode(relation.relacl) acl
        WHERE relation.oid = audit_table.oid AND acl.grantee = 0
          AND acl.privilege_type IN ('INSERT','UPDATE','DELETE','TRUNCATE')
      ) OR EXISTS (
        SELECT 1 FROM pg_catalog.pg_attribute attribute
        CROSS JOIN LATERAL pg_catalog.aclexplode(attribute.attacl) acl
        WHERE attribute.attrelid = audit_table.oid AND attribute.attnum > 0 AND NOT attribute.attisdropped
          AND acl.grantee = 0 AND acl.privilege_type IN ('INSERT','UPDATE','DELETE','REFERENCES')
      ) AS public_audit_write
    FROM pg_catalog.pg_proc function_row
    JOIN pg_catalog.pg_namespace function_schema ON function_schema.oid = function_row.pronamespace
    JOIN pg_catalog.pg_roles function_owner ON function_owner.oid = function_row.proowner
    JOIN pg_catalog.pg_class audit_table ON audit_table.oid = 'public.match_venue_mapping_events'::regclass
    JOIN pg_catalog.pg_roles table_owner ON table_owner.oid = audit_table.relowner
    JOIN pg_catalog.pg_roles runtime_role ON runtime_role.rolname = 'breakdish_api_runtime_test'
    WHERE function_schema.nspname = 'public'
      AND function_row.proname = 'breakdish_record_match_venue_mapping'
      AND pg_catalog.pg_get_function_identity_arguments(function_row.oid) = ''
      AND function_owner.rolname = $1
  `, [expectedVenueAuditFunctionOwner]);
  assert.equal(venueAuditBoundary.rowCount, 1);
  const venueBoundary = venueAuditBoundary.rows[0];
  assert.notEqual(venueBoundary.table_owner, venueBoundary.function_owner,
    "The disposable fixture exercises a function owner that receives a narrow grant rather than table ownership.");
  assert.notEqual(venueBoundary.table_owner, "breakdish_api_runtime_test");
  assert.equal(venueBoundary.is_security_definer, true);
  assert.equal(venueBoundary.hardened_search_path, true);
  assert.equal(venueBoundary.owner_table_insert, false);
  assert.equal(venueBoundary.owner_direct_table_insert_acl, false);
  assert.equal(venueBoundary.owner_direct_insert_column_count, 5);
  assert.equal(venueBoundary.owner_any_read, false);
  for (const key of ["owner_match_insert", "owner_old_venue_insert", "owner_new_venue_insert", "owner_actor_insert", "owner_reason_insert"]) {
    assert.equal(venueBoundary[key], true, `The SECURITY DEFINER owner has the required narrow ${key} grant.`);
  }
  assert.equal(venueBoundary.owner_other_column_insert, false);
  assert.equal(venueBoundary.owner_other_write, false);
  assert.equal(venueBoundary.runtime_any_write, false,
    "The ordinary API runtime role has no direct or inherited venue-audit write privilege.");
  assert.equal(venueBoundary.runtime_direct_write_acl, false);
  assert.equal(venueBoundary.runtime_member_of_function_owner, false);
  assert.equal(venueBoundary.runtime_has_any_membership, false);
  assert.equal(venueBoundary.public_audit_write, false);

  const practiceGuard = await admin.query(
    "SELECT pg_catalog.pg_get_functiondef('public.breakdish_guard_practice_match_invitation()'::regprocedure) AS definition"
  );
  assert.match(practiceGuard.rows[0].definition, /accepted_pending_creator/);
  assert.match(practiceGuard.rows[0].definition, /confirmation_mode = 'owner_attestation'/,
    "Guest Practice remains an isolated exception; registered invitation consent remains in the trigger.");

  const owner = syntheticAccount("owner");
  const other = syntheticAccount("other");
  await insertSyntheticAccount(owner);
  await insertSyntheticAccount(other);
  ownerId = owner.id;
  otherPlayerId = other.id;
  matchStore = createMatchStore(runtime, { scopedCorrectionFunctions: true });
  statisticsStore = createStatisticsStore(runtime);
  practiceInvitationStore = createPracticeInvitationStore(runtime, matchStore);
});

after(async () => {
  await runtime?.end();
  await admin?.end();
});

test(runEventEngine025
  ? "guarded Migrations 001–025: venue audit and persisted guest Casual Singles/Practice regression workflow"
  : run020
    ? "guarded Migrations 001–020: venue audit and persisted guest Casual Singles/Practice workflow"
  : "guarded Migration 019: schema, persisted guest Casual Singles/Practice, attestation, privacy, audit and statistics separation", {
  skip: runScenario ? false : "Requires the owner-authorized, TLS-verified disposable 001–019 selector target."
}, async () => {
  if (!runScenario) return;
  const officialCategoryProbe = await admin.query(`
    SELECT category, category NOT IN ('practice','casual_singles') AS is_official
      FROM unnest(ARRAY['team_league','singles_league','doubles_league','tournament_flyer',
        'money_match','practice','casual_singles']::text[]) AS categories(category)
  `);
  const classification = new Map(officialCategoryProbe.rows.map((row) => [row.category, row.is_official]));
  for (const type of ["team_league", "singles_league", "doubles_league", "tournament_flyer", "money_match"]) {
    assert.equal(classification.get(type), true, `${type} retains its pre-019 official classification.`);
  }
  assert.equal(classification.get("practice"), false);
  assert.equal(classification.get("casual_singles"), false);

  const officialSetter = await admin.query(`
    SELECT pg_catalog.pg_get_functiondef('public.breakdish_set_match_official()'::regprocedure) AS definition,
      EXISTS (
        SELECT 1 FROM pg_catalog.pg_trigger t
        JOIN pg_catalog.pg_class c ON c.oid=t.tgrelid
        JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
        WHERE n.nspname='public' AND c.relname='matches' AND NOT t.tgisinternal
          AND t.tgname='matches_set_official'
      ) AS trigger_installed
  `);
  assert.equal(officialSetter.rows[0].trigger_installed, true);
  const officialSetterDefinition = officialSetter.rows[0].definition.replace(/\s+/gu, " ");
  assert.match(officialSetterDefinition,
    /NEW\.is_official\s*:=\s*NEW\.match_type\s+NOT\s+IN\s*\(\s*'practice'\s*,\s*'casual_singles'\s*\)/iu,
    "The installed function must retain Migration 019's base Practice and Casual Singles exclusion.");
  if (/event_mode\s*=\s*'shadow_test'/iu.test(officialSetterDefinition)) {
    assert.match(officialSetterDefinition,
      /NOT\s+EXISTS\s*\(\s*SELECT\s+1\s+FROM\s+public\.tournament_events[\s\S]*?event_mode\s*=\s*'shadow_test'/iu,
      "When the Flyer candidate is installed, Shadow Test matches must remain excluded from official results.");
  }
  const officialProbe = await admin.connect();
  try {
    await officialProbe.query("BEGIN");
    await officialProbe.query("SELECT pg_catalog.set_config('breakdish.actor_user_id', $1, true)", [ownerId]);
    const legacyOfficial = await officialProbe.query(
      "INSERT INTO public.matches(match_type, created_by) VALUES ('money_match', $1) RETURNING is_official",
      [ownerId]
    );
    assert.equal(legacyOfficial.rows[0].is_official, true,
      "A legacy official category is classified by the installed trigger, not just a copied test expression.");
  } finally {
    await officialProbe.query("ROLLBACK");
    officialProbe.release();
  }

  const createGuest = (type, displayName) => matchStore.createMatch(ownerId, {
    type, raceTo: 1, frames: [{ type: "singles" }], formatName: `Migration 019 ${type}`
  }, { guestOpponentName: displayName });
  const { match: casual } = await createGuest("casual_singles", "Synthetic Casual Guest");
  assert.equal(casual.type, "casual_singles");
  assert.equal(casual.isOfficial, false);
  assert.equal(casual.confirmationMode, "owner_attestation");
  assert.equal(casual.ownerAttestationText, "Attested by the registered player; guest not independently confirmed.");
  assert.equal(casual.guestOpponent.displayName, "Synthetic Casual Guest");

  // The guest trigger's parent lock must serialize a competing creator change.
  // The first transaction updates the guest row and holds FOR UPDATE on its
  // match; the second transaction must time out waiting for that same row.
  // After the guest transaction commits, the existing deferred consistency
  // trigger must reject the creator reattribution.
  const guestUpdate = await admin.connect();
  const concurrentCreatorChange = await admin.connect();
  let guestUpdateOpen = false;
  let concurrentCreatorChangeOpen = false;
  try {
    await guestUpdate.query("BEGIN");
    guestUpdateOpen = true;
    await guestUpdate.query("SELECT pg_catalog.set_config('breakdish.actor_user_id',$1,true)", [ownerId]);
    await guestUpdate.query(
      "UPDATE public.match_guest_participants SET display_name=$2 WHERE match_id=$1",
      [casual.id, "Serialized Guest Identity"]
    );

    await concurrentCreatorChange.query("BEGIN");
    concurrentCreatorChangeOpen = true;
    await concurrentCreatorChange.query("SET LOCAL lock_timeout='500ms'");
    await concurrentCreatorChange.query("SELECT pg_catalog.set_config('breakdish.actor_user_id',$1,true)", [ownerId]);
    await assert.rejects(
      concurrentCreatorChange.query("UPDATE public.matches SET created_by=$2 WHERE id=$1", [casual.id, otherPlayerId]),
      (error) => error.code === "55P03",
      "Creator reattribution must wait for the guest identity guard's parent-row lock."
    );
    await concurrentCreatorChange.query("ROLLBACK");
    concurrentCreatorChangeOpen = false;
    await guestUpdate.query("COMMIT");
    guestUpdateOpen = false;
  } finally {
    if (guestUpdateOpen) await guestUpdate.query("ROLLBACK").catch(() => {});
    if (concurrentCreatorChangeOpen) await concurrentCreatorChange.query("ROLLBACK").catch(() => {});
    await Promise.allSettled([guestUpdate.release(), concurrentCreatorChange.release()]);
  }
  const serializedIdentity = await admin.query(`
    SELECT m.created_by,guest.recorded_by,guest.display_name
      FROM public.matches m JOIN public.match_guest_participants guest ON guest.match_id=m.id
     WHERE m.id=$1
  `, [casual.id]);
  assert.deepEqual(serializedIdentity.rows[0], {
    created_by: ownerId, recorded_by: ownerId, display_name: "Serialized Guest Identity"
  });

  // The runtime role must not rewrite match ownership. A privileged test
  // executor can attempt it, but the deferred guest identity guard must reject
  // any creator change that would detach the immutable guest provenance.
  await assert.rejects(
    runtime.query("UPDATE public.matches SET created_by=$2 WHERE id=$1", [casual.id, otherPlayerId]),
    (error) => error.code === "42501",
    "The runtime role cannot change the match creator used for guest attribution."
  );
  const creatorCorrection = await admin.connect();
  let creatorCorrectionOpen = false;
  let creatorCorrectionError = null;
  try {
    await creatorCorrection.query("BEGIN");
    creatorCorrectionOpen = true;
    await creatorCorrection.query("SELECT pg_catalog.set_config('breakdish.actor_user_id',$1,true)", [ownerId]);
    await creatorCorrection.query("UPDATE public.matches SET created_by=$2 WHERE id=$1", [casual.id, otherPlayerId]);
    try {
      await creatorCorrection.query("COMMIT");
      creatorCorrectionOpen = false;
    } catch (error) {
      creatorCorrectionError = error;
    }
  } finally {
    if (creatorCorrectionOpen) await creatorCorrection.query("ROLLBACK").catch(() => {});
    creatorCorrection.release();
  }
  assert.equal(creatorCorrectionError?.code, "23514");
  assert.equal(creatorCorrectionError?.constraint, "match_guest_exactly_two_sides");
  const preservedGuestAttribution = await admin.query(`
    SELECT m.created_by, guest.recorded_by
      FROM public.matches m JOIN public.match_guest_participants guest ON guest.match_id=m.id
     WHERE m.id=$1
  `, [casual.id]);
  assert.deepEqual(preservedGuestAttribution.rows[0], { created_by: ownerId, recorded_by: ownerId },
    "Rejected creator changes cannot reattribute or detach the event-scoped guest record.");

  await assert.rejects(matchStore.getMatch(casual.id), (error) => error.status === 401);
  await assert.rejects(matchStore.getMatch(casual.id, otherPlayerId), (error) => error.status === 404);
  await matchStore.startMatch(casual.id, ownerId);
  await matchStore.updateGuestOpponentName(casual.id, ownerId, {
    displayName: "Corrected Casual Guest", reason: "Synthetic audit correction"
  });
  const awaitingCasual = await matchStore.completeFrame(casual.id, 1, ownerId, { outcome: "played", winnerSide: 1 });
  assert.equal(awaitingCasual.match.status, "awaiting_confirmation");
  await matchStore.confirmSide(casual.id, ownerId, 1);
  const completedCasual = await matchStore.finalizeMatch(casual.id, ownerId);
  assert.equal(completedCasual.match.status, "completed");
  assert.equal(completedCasual.match.winnerSide, 1);
  const casualAudit = await matchStore.getAudit(casual.id, ownerId);
  assert.ok(casualAudit.some((event) => event.action_type === "guest_name_corrected"));
  assert.ok(casualAudit.some((event) => event.action_type === "confirmation_confirmed"));
  const persistedCasual = await runtime.query(`
    SELECT m.match_type, m.is_official, m.confirmation_mode, g.display_name,
      (SELECT count(*)::integer FROM match_participants p WHERE p.match_id=m.id) AS registered_participants,
      (SELECT count(*)::integer FROM match_guest_participants gp WHERE gp.match_id=m.id) AS guests,
      (SELECT count(*)::integer FROM match_frame_players fp WHERE fp.match_id=m.id AND fp.guest_participant_id IS NOT NULL) AS guest_frame_slots
    FROM matches m JOIN match_guest_participants g ON g.match_id=m.id WHERE m.id=$1
  `, [casual.id]);
  assert.deepEqual(persistedCasual.rows[0], {
    match_type: "casual_singles", is_official: false, confirmation_mode: "owner_attestation",
    display_name: "Corrected Casual Guest", registered_participants: 1, guests: 1, guest_frame_slots: 1
  });

  const { match: practice } = await createGuest("practice", "Synthetic Practice Guest");
  assert.equal(practice.type, "practice");
  assert.equal(practice.isOfficial, false);
  await assert.rejects(matchStore.createMatch(ownerId, {
    type: "practice", raceTo: 1, frames: [{ type: "singles" }], formatName: "Missing registered invitation"
  }), (error) => error.status === 403 && /confirmed player invitation/.test(error.message));
  await matchStore.startMatch(practice.id, ownerId);
  const awaitingPractice = await matchStore.completeFrame(practice.id, 1, ownerId, { outcome: "played", winnerSide: 2 });
  assert.equal(awaitingPractice.match.status, "awaiting_confirmation");
  await matchStore.confirmSide(practice.id, ownerId, 1);
  const completedPractice = await matchStore.finalizeMatch(practice.id, ownerId);
  assert.equal(completedPractice.match.status, "completed");
  assert.equal(completedPractice.match.winnerSide, 2);
  // Both private guest categories conceal the existence of the match.
  await assert.rejects(matchStore.getMatch(practice.id, otherPlayerId), (error) => error.status === 404);

  const registeredPracticeInvite = await practiceInvitationStore.create(ownerId, {
    raceTo: 1, frames: [{ type: "singles" }], formatName: "Registered Practice regression"
  });
  await practiceInvitationStore.respond(otherPlayerId, registeredPracticeInvite.shareToken, "accept");
  const registeredPracticeResult = await practiceInvitationStore.confirm(ownerId, registeredPracticeInvite.invitation.id);
  const registeredPracticeId = registeredPracticeResult.match.match.id;
  const registeredPracticeRow = await admin.query(`
    SELECT m.match_type, m.is_official, m.confirmation_mode, m.practice_invitation_id,
      (SELECT count(*)::integer FROM match_participants p WHERE p.match_id=m.id) AS registered_participants,
      (SELECT count(*)::integer FROM match_guest_participants g WHERE g.match_id=m.id) AS guests
    FROM matches m WHERE m.id=$1
  `, [registeredPracticeId]);
  assert.deepEqual(registeredPracticeRow.rows[0], {
    match_type: "practice", is_official: false, confirmation_mode: "both_sides",
    practice_invitation_id: registeredPracticeInvite.invitation.id, registered_participants: 2, guests: 0
  }, "Migration 019 preserves the existing two-registered-player Practice invitation and confirmation path.");

  const outsider = syntheticAccount("outsider");
  await insertSyntheticAccount(outsider);
  await assert.rejects(matchStore.getMatch(registeredPracticeId, outsider.id), (error) => error.status === 403);

  // Migration 007 allows format changes only before play and selection.
  // Roll back the positive and negative probes on their own connections.
  const snapshot = await runtime.query("SELECT id FROM public.match_format_snapshots WHERE match_id=$1", [registeredPracticeId]);
  assert.equal(snapshot.rowCount, 1);
  async function probeSnapshotCorrection() {
    const client = await runtime.connect();
    try {
      await client.query("BEGIN");
      try {
        await client.query("SELECT pg_catalog.set_config('breakdish.actor_user_id',$1,true)", [ownerId]);
        await client.query("SELECT pg_catalog.set_config('breakdish.audit_action','format_snapshot_changed',true)");
        const removed = await client.query(
          "SELECT public.breakdish_delete_match_snapshot_frames($1,$2) AS removed",
          [registeredPracticeId, snapshot.rows[0].id]
        );
        return Number(removed.rows[0].removed);
      } finally {
        await client.query("ROLLBACK");
      }
    } finally {
      client.release();
    }
  }
  assert.equal(await probeSnapshotCorrection(), 1,
    "The scoped snapshot function deletes only the selected match snapshot frames.");
  // Use the same Match Store correction paths as the API, without granting
  // the runtime direct DELETE or audit-table write access.
  const started = await matchStore.startMatch(registeredPracticeId, ownerId);
  assert.equal(started.match.status, "in_progress");
  assert.equal(started.frames.length, 1);
  await assert.rejects(probeSnapshotCorrection(),
    (error) => error.code === "23514" && error.constraint === "match_snapshot_unplayed_only");
  await matchStore.setFramePlayers(registeredPracticeId, 1, ownerId, { side: 1, players: [ownerId] });
  await matchStore.setFramePlayers(registeredPracticeId, 1, ownerId, { side: 1, players: [] });
  await matchStore.setFramePlayers(registeredPracticeId, 1, ownerId, { side: 1, players: [ownerId] });
  await matchStore.setFramePlayers(registeredPracticeId, 1, ownerId, { side: 2, players: [otherPlayerId] });
  const scored = await matchStore.completeFrame(registeredPracticeId, 1, ownerId, {
    outcome: "played", winnerSide: 1, dishEvent: "dish", dishPlayerId: ownerId
  });
  assert.equal(scored.match.status, "awaiting_confirmation");
  assert.equal(scored.frames[0].event.type, "dish");
  const corrected = await matchStore.setFrameEvent(registeredPracticeId, 1, ownerId, { type: null });
  assert.equal(corrected.frames[0].event, null);
  await matchStore.confirmSide(registeredPracticeId, ownerId, 1);
  await matchStore.confirmSide(registeredPracticeId, otherPlayerId, 2);
  const confirmed = await matchStore.finalizeMatch(registeredPracticeId, ownerId);
  assert.equal(confirmed.match.status, "completed");
  assert.equal(confirmed.match.winnerSide, 1);
  const correctionEvidence = await admin.query(`
    SELECT (SELECT count(*)::integer FROM public.match_format_snapshot_frames WHERE snapshot_id=snapshot_row.id) AS frames,
      (SELECT count(*)::integer FROM public.match_audit_events WHERE match_id=snapshot_row.match_id
        AND action_type IN ('player_selection_changed','frame_decoration_changed','format_snapshot_frame_changed')) AS correction_audit_events
    FROM public.match_format_snapshots snapshot_row WHERE snapshot_row.match_id=$1
  `, [registeredPracticeId]);
  assert.equal(correctionEvidence.rows[0].frames, 1,
    "The deliberately rolled-back snapshot test preserves the persisted scoring format.");
  assert.ok(correctionEvidence.rows[0].correction_audit_events >= 4,
    "Player and frame-event corrections remain auditable under the restricted runtime role.");

  const casualHistory = await statisticsStore.getPersonalMatchHistory(ownerId, { type: "casual_singles" });
  const practiceHistory = await statisticsStore.getPersonalMatchHistory(ownerId, { type: "practice" });
  assert.equal(casualHistory.matches.some((match) => match.id === casual.id), true);
  assert.equal(practiceHistory.matches.some((match) => match.id === practice.id), true);
  const statistics = await statisticsStore.getPersonalStatistics(ownerId);
  assert.equal(statistics.casualSingles.matchesPlayed, 1);
  assert.equal(statistics.practice.matchesPlayed, 2);
  assert.equal(statistics.practice.matchesWon, 1);
  assert.equal(statistics.practice.matchesLost, 1);
  assert.equal(statistics.practice.dishes, 0);
  const opponent = await statisticsStore.getPersonalStatistics(otherPlayerId);
  assert.equal(opponent.practice.matchesPlayed, 1);
  assert.equal(opponent.practice.matchesLost, 1);
  assert.equal(opponent.casualSingles.matchesPlayed, 0);
  assert.equal(statistics.competitive.matchesPlayed, 0);
  assert.equal(statistics.capability.casualStatistics, "separate");

  if (run020 || runEventEngine025) await runM020VenueAuditAssertions();
});
