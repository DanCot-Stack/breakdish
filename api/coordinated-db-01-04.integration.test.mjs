import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { Pool } from "pg";
import { createMatchStore } from "./match-store.js";
import { acquireEventResultLock, withEventResultLock } from "./event-result-lock.mjs";
import { createPracticeInvitationStore } from "./practice-invitation-store.js";
import { createCompetitiveSinglesInvitationStore } from "./competitive-singles-invitation-store.js";
import { createStatisticsStore } from "./statistics-store.js";
import { createPlayerProEntitlementStore, PlayerProEntitlementPermissionError } from "./player-pro-entitlement-store.js";
import {
  APPROVED_PROGRAMME_KEY,
  applyEightPlayerTestFlyerAwardPlan,
  planEightPlayerTestFlyerAwards
} from "./flyer-membership-awards.mjs";
import { createTestFlyerMembershipAwardService } from "./flyer-membership-award-service.mjs";
import { createTournamentStore } from "./tournament-store.js";
import { isExpectedLoopbackServerAddress } from "./postgres-loopback-address.js";
import { selectMigrationIntegrationMode } from "./migration-integration-selector.js";
import {
  assertMatchRuntimeTestPermissionBoundary,
  ensureFlyerWorkflowTestCandidate,
  installMatchRuntimeTestPermissionBaseline
} from "./match-runtime-test-permission-baseline.js";

const mode = selectMigrationIntegrationMode();
const enabled = mode === "coordinatedDb0104";
const databaseName = "breakdish_event_engine_025_test";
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
const candidateFiles = [
  "schema-candidates/player-pro-entitlements-candidate.sql",
  "schema-candidates/match-scoring-control-candidate.sql",
  "schema-candidates/flyer-attendance-candidate.sql",
  "schema-candidates/problem-reporting-notification-candidate.sql",
  "schema-candidates/frame-one-visit-clearance-candidate.sql",
  "schema-candidates/competitive-singles-invitations-candidate.sql"
];
const candidateGroups = [
  ["player_membership_entitlement_grants", "player_membership_entitlement_revocations", "player_flyer_allowance_events"],
  ["match_scoring_controls", "match_scoring_handover_events"],
  ["tournament_event_entry_attendance", "tournament_event_entry_attendance_events", "tournament_event_eligibility_snapshots"],
  ["breakdish_problem_reports", "breakdish_problem_report_events", "breakdish_notification_outbox", "breakdish_notification_attempts"],
  [],
  ["competitive_singles_invitations", "competitive_singles_invitation_events"]
];

function syntheticAccount(label) {
  const id = `coordinated-db-01-04-${label}-${randomUUID()}`;
  return { id, name: `Synthetic ${label}`, email: `${id}@example.test` };
}

async function insertAccount(admin, account) {
  await admin.query(
    `INSERT INTO public."user"(id,name,email,"emailVerified","createdAt","updatedAt")
     VALUES($1,$2,$3,true,pg_catalog.clock_timestamp(),pg_catalog.clock_timestamp())`,
    [account.id, account.name, account.email]
  );
  await admin.query("INSERT INTO public.player_profiles(user_id,display_name) VALUES($1,$2)",
    [account.id, account.name]);
}

async function grantSyntheticTestSuperAdmin(admin, accountId) {
  const client = await admin.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_catalog.set_config('breakdish.actor_user_id',$1,true)", [accountId]);
    await client.query(
      `INSERT INTO public.platform_roles(user_id,role,assignment_type,granted_by)
       VALUES($1,'super_admin','founder',NULL)`, [accountId]
    );
    await client.query(
      `INSERT INTO public.platform_role_events(target_user_id,role,action,actor_user_id,assignment_type)
       VALUES($1,'super_admin','bootstrap',NULL,NULL)`, [accountId]
    );
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

function verifiedTarget(value, username) {
  try {
    const url = new URL(value);
    return url.protocol === "postgresql:" && url.hostname === "127.0.0.1" &&
      Number.isInteger(Number(url.port)) && Number(url.port) > 0 &&
      decodeURIComponent(url.pathname.slice(1)) === databaseName &&
      decodeURIComponent(url.username) === username && url.password === "" &&
      url.searchParams.get("sslmode") === "verify-full" &&
      Boolean(url.searchParams.get("sslrootcert")) ? url : null;
  } catch { return null; }
}

async function assertCandidateRolledBack(admin, sql, candidateName, marker) {
  const isolatedSql = sql.includes("BEGIN;")
    ? sql.replace("BEGIN;", `BEGIN;\nSELECT 1/0; -- ${marker}\n`)
    : `BEGIN;\nSELECT 1/0; -- ${marker}\n${sql}\nCOMMIT;`;
  const client = await admin.connect();
  try {
    await assert.rejects(client.query(isolatedSql), (error) => error.code === "22012",
      `${candidateName} must fail at the injected transaction boundary.`);
    await client.query("ROLLBACK");
  } finally { client.release(); }
}

async function statisticsViewContract(admin) {
  const result = await admin.query(`
    SELECT c.oid, c.relname, c.relowner, c.relacl::text AS grants,
           pg_catalog.pg_get_viewdef(c.oid, false) AS definition
      FROM pg_catalog.pg_class c
     WHERE c.relnamespace='public'::regnamespace AND c.relkind='v'
       AND c.relname IN ('match_player_statistics','practice_player_statistics',
                         'official_competitive_player_statistics')
     ORDER BY c.relname`);
  assert.equal(result.rowCount, 3, "All three statistics projections must be present");
  return result.rows;
}

async function assertOneVisitClearanceCandidateRolledBack(admin, sql) {
  const injectionPoint = "ALTER TABLE public.match_frame_events\n  DROP CONSTRAINT match_frame_events_event_type_check;";
  const injectedSql = sql.replace(injectionPoint,
    `${injectionPoint}\nSELECT 1/0; -- one-visit-candidate-after-drop-rollback-proof`);
  assert.notEqual(injectedSql, sql, "One-Visit Clearance rollback injection point must remain explicit.");
  const client = await admin.connect();
  try {
    await assert.rejects(client.query(injectedSql), (error) => error.code === "22012",
      "The One-Visit Clearance candidate must roll back after dropping its existing check constraint.");
    await client.query("ROLLBACK");
  } finally { client.release(); }
  const afterRollback = await admin.query(`
    SELECT pg_catalog.format_type(attribute_row.atttypid,attribute_row.atttypmod) AS event_type_format,
      pg_catalog.pg_get_constraintdef(constraint_row.oid,true) AS event_type_check
    FROM pg_catalog.pg_attribute attribute_row
    JOIN pg_catalog.pg_constraint constraint_row ON constraint_row.conrelid=attribute_row.attrelid
      AND constraint_row.conname='match_frame_events_event_type_check' AND constraint_row.contype='c'
    WHERE attribute_row.attrelid='public.match_frame_events'::regclass
      AND attribute_row.attname='event_type' AND NOT attribute_row.attisdropped
  `);
  assert.equal(afterRollback.rows[0]?.event_type_format, "character varying(16)");
  assert.match(afterRollback.rows[0]?.event_type_check || "", /dish/);
  assert.match(afterRollback.rows[0]?.event_type_check || "", /counter_dish/);
  assert.doesNotMatch(afterRollback.rows[0]?.event_type_check || "", /one_visit_clearance/,
    "The candidate transaction must restore Migration 007's event check after a mid-DDL failure.");
}

async function assertCompetitiveSinglesCandidateRolledBack(admin, sql) {
  const injectionPoint = `ALTER TABLE public.matches
  ADD COLUMN competitive_singles_invitation_id uuid UNIQUE
    REFERENCES public.competitive_singles_invitations(id) ON DELETE RESTRICT;`;
  const injectedSql = sql.replace(injectionPoint,
    `${injectionPoint}\nSELECT 1/0; -- competitive-singles-candidate-after-match-column-rollback-proof`);
  assert.notEqual(injectedSql, sql,
    "Competitive Singles rollback injection point must remain after its first persistent match change.");
  const client = await admin.connect();
  try {
    await assert.rejects(client.query(injectedSql), (error) => error.code === "22012",
      "Competitive Singles candidate DDL must roll back after adding its match link.");
    await client.query("ROLLBACK");
  } finally { client.release(); }
  const afterRollback = await admin.query(`
    SELECT to_regclass('public.competitive_singles_invitations') AS invitations,
      to_regclass('public.competitive_singles_invitation_events') AS audit_events,
      EXISTS (SELECT 1 FROM pg_catalog.pg_attribute
        WHERE attrelid='public.matches'::regclass AND attname='competitive_singles_invitation_id'
          AND NOT attisdropped) AS match_link_exists
  `);
  assert.deepEqual(afterRollback.rows[0], {
    invitations: null, audit_events: null, match_link_exists: false
  }, "The forced mid-DDL failure leaves no Competitive Singles objects or match-column change.");
}

async function assertRuntimeEventResultLock(runtime) {
  const eventId = randomUUID();
  const first = await runtime.connect();
  const second = await runtime.connect();
  let firstTransactionOpen = false;
  let secondTransactionOpen = false;
  try {
    await first.query("BEGIN");
    firstTransactionOpen = true;
    await acquireEventResultLock(first, eventId);

    await second.query("BEGIN");
    secondTransactionOpen = true;
    await second.query("SET LOCAL lock_timeout = '250ms'");
    await assert.rejects(
      acquireEventResultLock(second, eventId),
      (error) => error?.code === "55P03",
      "The restricted runtime role must observe the same transaction-scoped event lock."
    );
    await second.query("ROLLBACK");
    secondTransactionOpen = false;
    await first.query("COMMIT");
    firstTransactionOpen = false;
  } finally {
    if (secondTransactionOpen) await second.query("ROLLBACK").catch(() => {});
    if (firstTransactionOpen) await first.query("ROLLBACK").catch(() => {});
    second.release();
    first.release();
  }
}

test("guarded coordinated DB-01–04 candidate schemas apply transactionally on the exact 001–025 disposable target", {
  skip: !enabled
}, async () => {
  assert.equal(process.env.NODE_ENV, "test");
  assert.equal(process.env.BREAKDISH_HARNESS_TEST_DATABASE_NAME, databaseName);
  assert.equal(process.env.BREAKDISH_COORDINATED_DB_01_04_ONLY, "1");

  const adminUrl = process.env.TEST_DATABASE_URL?.trim() || "";
  const runtimeUrl = process.env.RUNTIME_DATABASE_URL?.trim() || "";
  const adminTarget = verifiedTarget(adminUrl, "postgres");
  const runtimeTarget = verifiedTarget(runtimeUrl, "breakdish_api_runtime_test");
  assert.ok(adminTarget, "Admin connection must be TLS verified and loopback only.");
  assert.ok(runtimeTarget, "Runtime connection must be TLS verified and loopback only.");
  assert.equal(runtimeTarget.port, adminTarget.port);
  assert.equal(runtimeTarget.searchParams.get("sslrootcert"), adminTarget.searchParams.get("sslrootcert"));

  const admin = new Pool({ connectionString: adminUrl, max: 2, connectionTimeoutMillis: 5000 });
  const runtime = new Pool({ connectionString: runtimeUrl, max: 2, connectionTimeoutMillis: 5000 });
  const previousScoringControlFlag = process.env.BREAKDISH_MATCH_SCORING_CONTROL_ENABLED;
const previousOneVisitClearanceFlag = process.env.BREAKDISH_ONE_VISIT_CLEARANCE_ENABLED;
  const previousCompetitiveSinglesFlag = process.env.BREAKDISH_COMPETITIVE_SINGLES_INVITATIONS_ENABLED;
  try {
    const target = await admin.query(`
      SELECT current_database() AS database_name, session_user AS login_role,
             current_user AS effective_role, inet_server_addr() AS server_address,
             inet_server_port() AS server_port,
             (SELECT ssl FROM pg_catalog.pg_stat_ssl WHERE pid=pg_catalog.pg_backend_pid()) AS tls_active,
             (SELECT array_agg(name ORDER BY id) FROM public.breakdish_app_migrations) AS migrations
    `);
    assert.equal(target.rows[0].database_name, databaseName);
    assert.equal(target.rows[0].login_role, "postgres");
    assert.equal(target.rows[0].effective_role, "postgres");
    assert.equal(isExpectedLoopbackServerAddress(target.rows[0].server_address), true);
    assert.equal(target.rows[0].server_port, Number(adminTarget.port));
    assert.equal(target.rows[0].tls_active, true);
    assert.deepEqual(target.rows[0].migrations, expectedMigrations);

    // The API runtime must be able to use the same narrow event-result lock as
    // completed-result corrections, and a concurrent transaction must wait.
    await assertRuntimeEventResultLock(runtime);

    // The coordinated scenario owns its Match Store correction baseline and
    // Flyer predecessor setup. It does not depend on another test file's
    // committed fixtures or candidate side effects.
    await installMatchRuntimeTestPermissionBaseline(admin, runtime, databaseName, expectedMigrations);
    await assertMatchRuntimeTestPermissionBoundary(admin, runtime);
    await ensureFlyerWorkflowTestCandidate(admin, databaseName, expectedMigrations);
    await assertMatchRuntimeTestPermissionBoundary(admin, runtime);

    console.log("BD_STEP schema");
    const allCandidateObjects = candidateGroups.flat();
    const existing = await admin.query(`
      SELECT name FROM unnest($1::text[]) AS objects(name)
       WHERE to_regclass('public.'||name) IS NOT NULL
    `, [allCandidateObjects]);
    assert.deepEqual(existing.rows, [], "Candidate tables must not already exist on this fresh disposable database.");

    const statisticsBefore = await statisticsViewContract(admin);
    for (const [index, file] of candidateFiles.entries()) {
      const sql = await readFile(new URL(file, import.meta.url), "utf8");
      if (file === "schema-candidates/frame-one-visit-clearance-candidate.sql") {
        await assertOneVisitClearanceCandidateRolledBack(admin, sql);
        assert.deepEqual(await statisticsViewContract(admin), statisticsBefore,
          "Injected failure must restore the original view definitions, identities, owners and grants");
      } else if (file === "schema-candidates/competitive-singles-invitations-candidate.sql") {
        await assertCompetitiveSinglesCandidateRolledBack(admin, sql);
      } else {
        await assertCandidateRolledBack(admin, sql, file, `coordinated-db-0${index + 1}`);
      }
      const rollbackObjects = await admin.query(`
        SELECT name FROM unnest($1::text[]) AS objects(name)
         WHERE to_regclass('public.'||name) IS NOT NULL
      `, [candidateGroups[index]]);
      assert.deepEqual(rollbackObjects.rows, [], `${file} must leave no candidate objects after the injected rollback.`);
      const client = await admin.connect();
      let discard = false;
      let step = "begin";
      try {
        if (!sql.includes("BEGIN;")) await client.query("BEGIN");
        step = "apply";
        await client.query(sql);
        step = "commit";
        if (!sql.includes("COMMIT;")) await client.query("COMMIT");
      } catch (error) {
        let rollback = "unverified";
        try {
          const result = await client.query("ROLLBACK");
          if (result.command === "ROLLBACK") rollback = "acknowledged";
        } catch { discard = true; }
        // No SQL, identifiers, messages, paths or connection values in the hosted log.
        const state = /^(?:0A000|2BP01|(?:[0-9]{2}|P0|XX|BD|HV|F0)[A-Z0-9]{3})$/u.test(error?.code)
          ? error.code : "unknown";
        const pos = Number(error?.position);
        const at = Number.isInteger(pos) && pos > 0 && pos <= Array.from(sql).length
          ? Array.from(sql).slice(0,pos-1).filter(c=>c==="\n").length+1 : 0;
        const block = Number(error?.where?.match(/\bline (\d{1,4}) at /u)?.[1] ?? 0);
        console.error(`BD_CANDIDATE_FAILURE ${index+1} ${step} ${state} ${at} ${block} ${rollback}`);
        throw error;
      } finally { client.release(discard); }
      if (file === "schema-candidates/frame-one-visit-clearance-candidate.sql") {
        assert.deepEqual(await statisticsViewContract(admin), statisticsBefore,
          "Widening the achievement type must preserve all statistics views and their authority");
      }
    }

    const oneVisitCandidatePostcondition = await admin.query(`
      SELECT pg_catalog.format_type(attribute_row.atttypid,attribute_row.atttypmod) AS event_type_format,
        pg_catalog.pg_get_constraintdef(constraint_row.oid,true) AS event_type_check
      FROM pg_catalog.pg_attribute attribute_row
      JOIN pg_catalog.pg_constraint constraint_row ON constraint_row.conrelid=attribute_row.attrelid
        AND constraint_row.conname='match_frame_events_event_type_check' AND constraint_row.contype='c'
      WHERE attribute_row.attrelid='public.match_frame_events'::regclass
        AND attribute_row.attname='event_type' AND NOT attribute_row.attisdropped
    `);
    assert.equal(oneVisitCandidatePostcondition.rows[0]?.event_type_format, "character varying(32)");
    assert.match(oneVisitCandidatePostcondition.rows[0]?.event_type_check || "", /one_visit_clearance/);

    const installed = await admin.query(`
      SELECT name, to_regclass('public.'||name) IS NOT NULL AS present
        FROM unnest($1::text[]) AS objects(name) ORDER BY name
    `, [allCandidateObjects]);
    assert.deepEqual(installed.rows, [...allCandidateObjects].sort().map((name) => ({ name, present: true })));

    const writer = await admin.query(`
      SELECT rolcanlogin, rolsuper, rolcreatedb, rolcreaterole, rolinherit, rolreplication, rolbypassrls
        FROM pg_catalog.pg_roles WHERE rolname='breakdish_db04_audit_writer'
    `);
    assert.deepEqual(writer.rows[0], {
      rolcanlogin: false, rolsuper: false, rolcreatedb: false,
      rolcreaterole: false, rolinherit: false, rolreplication: false, rolbypassrls: false
    });
    const writerMemberships = await admin.query(`
      SELECT count(*)::integer AS count FROM pg_catalog.pg_auth_members
       WHERE roleid=(SELECT oid FROM pg_catalog.pg_roles WHERE rolname='breakdish_db04_audit_writer')
          OR member=(SELECT oid FROM pg_catalog.pg_roles WHERE rolname='breakdish_db04_audit_writer')
    `);
    assert.equal(writerMemberships.rows[0].count, 0);

    const membershipBoundary = await admin.query(`
      SELECT writer.rolcanlogin,writer.rolsuper,writer.rolcreatedb,writer.rolcreaterole,
             writer.rolinherit,writer.rolreplication,writer.rolbypassrls,
             pg_catalog.has_schema_privilege(writer.oid,'public','CREATE') AS writer_can_create,
             pg_catalog.has_any_column_privilege('breakdish_api_runtime_test',
               'public.player_membership_entitlement_grants','SELECT') AS direct_grant_read,
             pg_catalog.has_any_column_privilege('breakdish_api_runtime_test',
               'public.player_membership_entitlement_grants','INSERT') AS direct_grant_insert,
             pg_catalog.has_any_column_privilege('breakdish_api_runtime_test',
               'public.player_membership_entitlement_revocations','SELECT') AS direct_revocation_read,
             pg_catalog.has_any_column_privilege('breakdish_api_runtime_test',
               'public.player_membership_entitlement_revocations','INSERT') AS direct_revocation_insert,
             pg_catalog.has_any_column_privilege('breakdish_api_runtime_test',
               'public.player_flyer_allowance_events','SELECT') AS direct_allowance_read,
             pg_catalog.has_any_column_privilege('breakdish_api_runtime_test',
               'public.player_flyer_allowance_events','INSERT') AS direct_allowance_insert,
             pg_catalog.has_function_privilege('breakdish_api_runtime_test',
               'public.breakdish_player_pro_membership(text,text)','EXECUTE') AS can_read_function,
             pg_catalog.has_function_privilege('breakdish_api_runtime_test',
               'public.breakdish_player_pro_grant_months(text,smallint,text,text,text,text,text)','EXECUTE') AS can_grant_function,
             pg_catalog.has_function_privilege('breakdish_api_runtime_test',
               'public.breakdish_player_pro_revoke(text,uuid,text,text,text,text)','EXECUTE') AS can_revoke_function
        FROM pg_catalog.pg_roles writer WHERE writer.rolname='breakdish_player_pro_writer'
    `);
    assert.deepEqual(membershipBoundary.rows[0], {
      rolcanlogin: false, rolsuper: false, rolcreatedb: false, rolcreaterole: false,
      rolinherit: false, rolreplication: false, rolbypassrls: false, writer_can_create: false,
      direct_grant_read: false, direct_grant_insert: false,
      direct_revocation_read: false, direct_revocation_insert: false,
      direct_allowance_read: false, direct_allowance_insert: false,
      can_read_function: true, can_grant_function: true, can_revoke_function: true
    });
    const membershipWriterMemberships = await admin.query(`
      SELECT count(*)::integer AS count FROM pg_catalog.pg_auth_members
       WHERE roleid=(SELECT oid FROM pg_catalog.pg_roles WHERE rolname='breakdish_player_pro_writer')
          OR member=(SELECT oid FROM pg_catalog.pg_roles WHERE rolname='breakdish_player_pro_writer')
    `);
    assert.equal(membershipWriterMemberships.rows[0].count, 0);

    for (const relation of ["player_membership_entitlement_grants", "player_membership_entitlement_revocations", "player_flyer_allowance_events", "match_scoring_controls", "breakdish_problem_reports"]) {
      await assert.rejects(runtime.query(`SELECT * FROM public.${relation} LIMIT 0`),
        (error) => error.code === "42501", `${relation} must not become public to the runtime role without an approved grant contract.`);
    }
    const attendancePrivileges = await admin.query(`
      SELECT pg_catalog.has_column_privilege('breakdish_api_runtime_test',
        'public.tournament_event_entry_attendance','attendance_status','SELECT') AS select_status,
        pg_catalog.has_column_privilege('breakdish_api_runtime_test',
        'public.tournament_event_entry_attendance','attendance_status','UPDATE') AS update_status,
        pg_catalog.has_table_privilege('breakdish_api_runtime_test',
        'public.tournament_event_entry_attendance','DELETE') AS delete_attendance,
        pg_catalog.has_any_column_privilege('breakdish_api_runtime_test',
        'public.tournament_event_entry_attendance_events','INSERT') AS insert_history
    `);
    assert.deepEqual(attendancePrivileges.rows[0], {
      select_status: true, update_status: true, delete_attendance: false, insert_history: false
    });

    console.log("BD_STEP membership");
    const player = syntheticAccount("player");
    const membershipPlayer = syntheticAccount("membership-player");
    const prizePlayer = syntheticAccount("prize-player");
    const adminAccount = syntheticAccount("admin");
    for (const account of [player, membershipPlayer, prizePlayer, adminAccount]) await insertAccount(admin, account);
    await grantSyntheticTestSuperAdmin(admin, adminAccount.id);

    // DB-01: append-only entitlement and allowance ledgers, test-scope identity,
    // one-year expiry and idempotency are verified with synthetic identities.
    const entitlement = await admin.query(`
      INSERT INTO public.player_membership_entitlement_grants(
        user_id,product_key,source,environment_scope,duration_months,starts_at,expires_at,granted_by,
        reason,idempotency_key
      ) VALUES($1,'player_pro','test','test',12,pg_catalog.statement_timestamp(),
        ((pg_catalog.statement_timestamp() AT TIME ZONE 'UTC')+interval '12 months') AT TIME ZONE 'UTC',
        $2,'Disposable schema acceptance','db01-'||$3)
      RETURNING id,duration_months=12 AND expires_at =
        ((starts_at AT TIME ZONE 'UTC')+interval '12 months') AT TIME ZONE 'UTC' AS twelve_months
    `, [player.id, adminAccount.id, randomUUID()]);
    assert.equal(entitlement.rows[0].twelve_months, true,
      "A one-year interval uses PostgreSQL calendar-month semantics, including leap years.");
    await assert.rejects(admin.query(
      "UPDATE public.player_membership_entitlement_grants SET reason='changed' WHERE id=$1", [entitlement.rows[0].id]
    ), (error) => error.code === "55000");
    const allowance = await admin.query(`
      INSERT INTO public.player_flyer_allowance_events(
        user_id,entitlement_id,environment_scope,event_type,source,quantity,actor_user_id,reason,idempotency_key
      ) VALUES($1,$2,'test','grant','test',1,$3,'Disposable allowance schema acceptance','db01-allowance-'||$4)
      RETURNING id
    `, [player.id, entitlement.rows[0].id, adminAccount.id, randomUUID()]);
    await assert.rejects(admin.query(
      "DELETE FROM public.player_flyer_allowance_events WHERE id=$1", [allowance.rows[0].id]
    ), (error) => error.code === "55000");

    // The runtime contract exposes the Player Pro ledgers only through bounded
    // candidate functions. It cannot read or mutate the ledger tables directly.
    const entitlementStore = createPlayerProEntitlementStore(runtime, { scope: "test" });
    assert.equal((await entitlementStore.getMembership(player.id)).status, "player_pro");
    const grantCommand = {
      userId: membershipPlayer.id, grantedBy: adminAccount.id,
      reason: "Synthetic DB-01 grant acceptance", idempotencyKey: `db01-grant-${randomUUID()}`
    };
    const runtimeGrant = await entitlementStore.grantComplimentaryTwelveMonths(grantCommand);
    const grantRetry = await entitlementStore.grantComplimentaryTwelveMonths(grantCommand);
    assert.equal(runtimeGrant.created, true);
    assert.equal(runtimeGrant.source, "test");
    assert.equal(grantRetry.created, false);
    const playerMembership = await entitlementStore.getMembership(membershipPlayer.id);
    assert.equal(playerMembership.status, "player_pro");
    assert.equal(playerMembership.history.length, 1);
    assert.equal(Object.hasOwn(playerMembership.history[0], "reference"), false,
      "The player projection omits opaque entitlement identifiers.");
    assert.equal(Object.hasOwn(playerMembership.history[0], "grantedBy"), false,
      "The player projection never exposes administrator audit identity.");
    assert.equal(Object.hasOwn(playerMembership.history[0], "grantReason"), false,
      "The player projection never exposes private administrator audit notes.");
    const adminMembership = await entitlementStore.getMembershipForSuperAdmin(membershipPlayer.id, adminAccount.id);
    assert.equal(adminMembership.history.length, 1);
    assert.equal(adminMembership.history[0].reference, runtimeGrant.id);
    assert.equal(adminMembership.history[0].grantedBy, adminAccount.id);
    assert.equal(adminMembership.history[0].grantReason, grantCommand.reason);

    // The candidate entitlement ledger's bounded duration/reference behavior
    // is exercised with synthetic award-like references; no result-derived or
    // production award is issued by this DB scenario.
    const awardEventReference = `test-flyer:${randomUUID()}`;
    console.log("BD_STEP awards");
    const prizeGrants = [];
    for (const [durationMonths, place] of [[3, 5], [6, 3], [18, 1]]) {
      const command = {
        userId: prizePlayer.id, grantedBy: adminAccount.id, durationMonths,
        reason: `Synthetic confirmed finishing-place award ${place}`,
        sourceReference: `${awardEventReference}:place-${place}`,
        idempotencyKey: `${awardEventReference}:place-${place}:${prizePlayer.id}`
      };
      const first = await entitlementStore.grantComplimentaryMonths(command);
      const retry = await entitlementStore.grantComplimentaryMonths(command);
      assert.equal(first.durationMonths, durationMonths);
      assert.equal(first.sourceReference, command.sourceReference);
      assert.equal(first.created, true);
      assert.equal(retry.created, false);
      prizeGrants.push(first);
    }
    assert.deepEqual(prizeGrants.map((grant) => grant.durationMonths), [3, 6, 18]);
    assert.equal(prizeGrants[1].startsAt, prizeGrants[0].expiresAt);
    assert.equal(prizeGrants[2].startsAt, prizeGrants[1].expiresAt);
    await assert.rejects(entitlementStore.grantComplimentaryMonths({
      userId: prizePlayer.id, grantedBy: adminAccount.id, durationMonths: 6,
      reason: "Synthetic confirmed finishing-place award 5",
      sourceReference: `${awardEventReference}:place-5`,
      idempotencyKey: `${awardEventReference}:place-5:${prizePlayer.id}`
    }), (error) => error.status === 409,
    "A result/prize idempotency key cannot be reused for a different duration.");
    const publicPrizeHistory = await entitlementStore.getMembership(prizePlayer.id);
    assert.equal(publicPrizeHistory.history.length, 3);
    assert.equal(Object.hasOwn(publicPrizeHistory.history[0], "sourceReference"), false);
    const auditedPrizeHistory = await entitlementStore.getMembershipForSuperAdmin(prizePlayer.id, adminAccount.id);
    assert.deepEqual(auditedPrizeHistory.history.map((entry) => entry.sourceReference).sort(),
      prizeGrants.map((grant) => grant.sourceReference).sort());

    const stackedGrant = await entitlementStore.grantComplimentaryTwelveMonths({
      ...grantCommand, reason: "Synthetic DB-01 consecutive grant acceptance",
      idempotencyKey: `db01-grant-stack-${randomUUID()}`
    });
    assert.equal(stackedGrant.created, true);
    assert.equal(stackedGrant.startsAt, runtimeGrant.expiresAt,
      "A later complimentary year starts after existing unrevoked time rather than replacing it.");
    const stackedMembership = await entitlementStore.getMembershipForSuperAdmin(membershipPlayer.id, adminAccount.id);
    assert.deepEqual(stackedMembership.history.map((entry) => entry.state).sort(), ["active", "scheduled"]);
    await assert.rejects(entitlementStore.grantComplimentaryTwelveMonths({
      ...grantCommand, grantedBy: player.id, idempotencyKey: `db01-unauthorized-${randomUUID()}`
    }), PlayerProEntitlementPermissionError);
    const revocationCommand = {
      userId: membershipPlayer.id, entitlementId: runtimeGrant.id, revokedBy: adminAccount.id,
      reason: "Synthetic DB-01 revocation acceptance", idempotencyKey: `db01-revoke-${randomUUID()}`
    };
    assert.equal((await entitlementStore.revokeMembership(revocationCommand)).created, true);
    assert.equal((await entitlementStore.revokeMembership(revocationCommand)).created, false);
    assert.equal((await entitlementStore.getMembership(membershipPlayer.id)).status, "free");
    const revokedMembership = await entitlementStore.getMembershipForSuperAdmin(membershipPlayer.id, adminAccount.id);
    assert.deepEqual(revokedMembership.history.map((entry) => entry.state).sort(), ["revoked", "scheduled"]);
    assert.equal(revokedMembership.history.find((entry) => entry.reference === runtimeGrant.id)?.revokedBy, adminAccount.id);
    await assert.rejects(runtime.query("INSERT INTO public.player_membership_entitlement_grants DEFAULT VALUES"),
      (error) => error.code === "42501");
    await assert.rejects(runtime.query(
      "UPDATE public.player_membership_entitlement_grants SET reason='changed' WHERE id=$1", [runtimeGrant.id]
    ), (error) => error.code === "42501");
    await assert.rejects(runtime.query("DELETE FROM public.player_membership_entitlement_revocations WHERE id IS NULL"),
      (error) => error.code === "42501");
    await assert.rejects(runtime.query("INSERT INTO public.player_flyer_allowance_events DEFAULT VALUES"),
      (error) => error.code === "42501");
    await assert.rejects(runtime.query("TRUNCATE public.player_membership_entitlement_grants"),
      (error) => error.code === "42501");

    // Exercise the approved eight-player award planner against the actual
    // disposable entitlement candidate. The result snapshot and all accounts
    // here are synthetic; authoritative event-result orchestration remains a
    // separate acceptance requirement and no real membership is granted.
    const awardEventId = randomUUID();
    const awardEntrants = [];
    const initialAwardIdempotencyKeys = new Set();
    for (let index = 0; index < 8; index += 1) {
      const account = syntheticAccount(`pilot-award-player-${index + 1}`);
      await insertAccount(admin, account);
      const entry = { entryId: randomUUID(), identityKind: "registered", userId: account.id };
      awardEntrants.push(entry);
      const idempotencyKey = `db01-pilot-initial:${awardEventId}:${entry.entryId}`;
      initialAwardIdempotencyKeys.add(idempotencyKey);
      const initialMembership = await entitlementStore.grantComplimentaryTwelveMonths({
        userId: account.id,
        grantedBy: adminAccount.id,
        reason: "Synthetic eight-player pilot initial membership",
        idempotencyKey
      });
      assert.equal(initialMembership.created, true);
      assert.equal(initialMembership.durationMonths, 12);
      assert.equal(initialMembership.source, "test");
    }
    assert.equal(initialAwardIdempotencyKeys.size, 8);
    const awardPositions = awardEntrants.map((entry, index) => ({
      entryId: entry.entryId,
      positionStart: index === 0 ? 1 : index === 1 ? 2 : index < 4 ? 3 : 5,
      positionEnd: index === 0 ? 1 : index === 1 ? 2 : index < 4 ? 4 : 8
    }));
    const awardSnapshot = {
      eventId: awardEventId,
      programmeKey: APPROVED_PROGRAMME_KEY,
      competitionType: "singles",
      competitionFormat: "single_elimination",
      eventStatus: "completed",
      drawStatus: "confirmed",
      allResultsConfirmed: true,
      resultRevision: 1,
      entrants: awardEntrants,
      finishingPositions: awardPositions
    };
    const loadAwardHistory = async () => {
      const history = [];
      for (const entrant of awardEntrants) {
        const membership = await entitlementStore.getMembershipForSuperAdmin(entrant.userId, adminAccount.id);
        for (const item of membership.history) {
          if (typeof item.sourceReference !== "string" ||
              !item.sourceReference.startsWith(`test-flyer-placement:v1:${awardEventId}:`) &&
              !item.sourceReference.startsWith(`test-flyer-placement:v2:${awardEventId}:`)) continue;
          history.push({
            id: item.reference,
            userId: entrant.userId,
            sourceReference: item.sourceReference,
            durationMonths: item.durationMonths,
            revoked: item.state === "revoked",
            revocationReason: item.revocationReason
          });
        }
      }
      return history;
    };
    const authorizeAwardAdmin = async (actorUserId) => {
      if (actorUserId !== adminAccount.id) return false;
      await entitlementStore.getMembershipForSuperAdmin(awardEntrants[0].userId, actorUserId);
      return true;
    };
    const firstAwardPlan = planEightPlayerTestFlyerAwards(awardSnapshot);
    assert.equal(firstAwardPlan.status, "ready");
    assert.deepEqual(firstAwardPlan.awards.map((award) => award.durationMonths), [18, 12, 6, 6, 3, 3, 3, 3]);
    const firstAwardApplication = await applyEightPlayerTestFlyerAwardPlan({
      plan: firstAwardPlan,
      actorUserId: adminAccount.id,
      membershipStore: entitlementStore,
      authorizeSuperAdmin: authorizeAwardAdmin
    });
    assert.equal(firstAwardApplication.status, "applied");
    assert.equal(firstAwardApplication.awardsCreated, 8);
    assert.equal(firstAwardApplication.revocationsCreated, 0);
    const replayedAwardApplication = await applyEightPlayerTestFlyerAwardPlan({
      plan: firstAwardPlan,
      actorUserId: adminAccount.id,
      membershipStore: entitlementStore,
      authorizeSuperAdmin: authorizeAwardAdmin
    });
    assert.equal(replayedAwardApplication.status, "already_applied");
    assert.equal(replayedAwardApplication.awardsCreated, 0);
    assert.equal(replayedAwardApplication.awardsAlreadyRecorded, 8);

    const correctedPositions = awardPositions.map((position) => ({ ...position }));
    correctedPositions[0] = { ...correctedPositions[0], positionStart: 2, positionEnd: 2 };
    correctedPositions[1] = { ...correctedPositions[1], positionStart: 1, positionEnd: 1 };
    const correctedAwardPlan = planEightPlayerTestFlyerAwards({
      ...awardSnapshot,
      resultRevision: 2,
      finishingPositions: correctedPositions,
      existingAwards: await loadAwardHistory()
    });
    assert.equal(correctedAwardPlan.status, "reconciliation_ready");
    assert.equal(correctedAwardPlan.revocations.length, 2);
    assert.deepEqual(correctedAwardPlan.awards.map((award) => award.durationMonths), [12, 18]);
    const correctedAwardApplication = await applyEightPlayerTestFlyerAwardPlan({
      plan: correctedAwardPlan,
      actorUserId: adminAccount.id,
      membershipStore: entitlementStore,
      authorizeSuperAdmin: authorizeAwardAdmin
    });
    assert.equal(correctedAwardApplication.status, "reconciled");
    assert.equal(correctedAwardApplication.revocationsCreated, 2);
    assert.equal(correctedAwardApplication.awardsCreated, 2);
    const expectedTotalsAfterCorrection = [24, 30, 18, 18, 15, 15, 15, 15];
    for (const [index, entrant] of awardEntrants.entries()) {
      const membership = await entitlementStore.getMembershipForSuperAdmin(entrant.userId, adminAccount.id);
      const activeGrantMonths = membership.history
        .filter((item) => item.state !== "revoked")
        .reduce((total, item) => total + item.durationMonths, 0);
      assert.equal(activeGrantMonths, expectedTotalsAfterCorrection[index],
        "The initial twelve months remain stacked with the corrected placement reward.");
      const flyerAwardHistory = membership.history.filter((item) =>
        item.sourceReference?.startsWith(`test-flyer-placement:v1:${awardEventId}:`) ||
        item.sourceReference?.startsWith(`test-flyer-placement:v2:${awardEventId}:`));
      assert.equal(flyerAwardHistory.filter((item) => item.state === "revoked").length, index < 2 ? 1 : 0,
        "Only the two superseded placement grants are audited as revoked.");
      assert.equal(flyerAwardHistory.filter((item) => item.state !== "revoked").length, 1,
        "Each entrant retains exactly one current placement award.");
    }
    const afterCorrectionPlan = planEightPlayerTestFlyerAwards({
      ...awardSnapshot,
      resultRevision: 2,
      finishingPositions: correctedPositions,
      existingAwards: await loadAwardHistory()
    });
    assert.equal(afterCorrectionPlan.status, "already_applied");
    assert.deepEqual(afterCorrectionPlan.awards, []);
    assert.deepEqual(afterCorrectionPlan.revocations, []);

    // DB-02: create a dedicated test-only Practice fixture here so the
    // handover acceptance does not depend on another scenario's committed
    // match. Test-only Practice rows are excluded from real-player statistics.
    // The feature is test-only opt-in. The accepted production candidate has
    // no runtime EXECUTE grants and remains closed by default.
    process.env.BREAKDISH_MATCH_SCORING_CONTROL_ENABLED = "true";
    process.env.BREAKDISH_ONE_VISIT_CLEARANCE_ENABLED = "true";
    process.env.BREAKDISH_COMPETITIVE_SINGLES_INVITATIONS_ENABLED = "true";
    console.log("BD_STEP handover");
    const scoringStore = createMatchStore(runtime, {
      scopedCorrectionFunctions: true,
      scoringControlEnabled: true,
      oneVisitClearanceEnabled: true,
      competitiveSinglesInvitations: true
    });
    const scorer = syntheticAccount("scoring-control");
    await insertAccount(admin, scorer);
    const controlFixture = await scoringStore.createMatch(adminAccount.id, {
      type: "practice",
      raceTo: 1,
      formatName: "DB-02 disposable scoring-control fixture",
      frames: [{ type: "singles" }],
      participants: [
        { userId: scorer.id, side: 1 },
        { userId: player.id, side: 2 }
      ]
    }, { testOnly: true, idempotencyKey: randomUUID() });
    const matchIdentity = await admin.query(`
      SELECT $1::uuid AS id,
        coalesce((SELECT max(audit_row.id) FROM public.match_audit_events audit_row
                   WHERE audit_row.match_id=$1),0)::text AS score_revision
    `, [controlFixture.match.id]);
    assert.equal(matchIdentity.rowCount, 1, "DB-02 creates its own isolated registered-player match fixture.");
    assert.equal(controlFixture.match.testOnly, true);
    assert.equal(controlFixture.match.revision, matchIdentity.rows[0].score_revision,
      "Match creation returns the audit revision required to start the saved scoreboard.");
    const participantRows = await admin.query(`
      SELECT user_id FROM public.match_participants WHERE match_id=$1 ORDER BY side,user_id LIMIT 2
    `, [matchIdentity.rows[0].id]);
    assert.equal(participantRows.rowCount, 2);
    const controlMatchId = matchIdentity.rows[0].id;
    const firstOperator = participantRows.rows[0].user_id;
    const secondOperator = participantRows.rows[1].user_id;
    assert.notEqual(firstOperator, secondOperator);
    for (const signature of [
      "public.breakdish_get_match_scoring_control(uuid)",
      "public.breakdish_transition_match_scoring_control(uuid,text,character varying,character varying,bigint)",
      "public.breakdish_heartbeat_match_scoring_control(uuid,bigint)",
      "public.breakdish_assert_match_scoring_operator(uuid,bigint)"
    ]) {
      await admin.query(`GRANT EXECUTE ON FUNCTION ${signature} TO breakdish_api_runtime_test`);
    }
    await assertMatchRuntimeTestPermissionBoundary(admin, runtime);
    const started = await scoringStore.startMatch(controlMatchId, firstOperator, controlFixture.match.revision);
    assert.equal(started.match.status, "in_progress");
    const savedStart = await runtime.query(`
      SELECT max(id)::text AS revision, max(occurred_at) AS saved_at
      FROM public.match_audit_events WHERE match_id=$1
    `, [controlMatchId]);
    assert.ok(savedStart.rows[0].saved_at instanceof Date);
    assert.equal(started.match.revision, savedStart.rows[0].revision);
    assert.deepEqual(started.match.lastSavedAt, savedStart.rows[0].saved_at);
    assert.ok(BigInt(started.match.revision) > BigInt(controlFixture.match.revision));
    assert.equal((await scoringStore.getScoringControl(controlMatchId, firstOperator)).canScore, true,
      "The starting participant receives the initial persisted scoring lease.");
    const heartbeat = await scoringStore.heartbeatScoringControl(
      controlMatchId, firstOperator, started.match.revision
    );
    assert.equal(heartbeat.control.canScore, true,
      "The current scorer can extend its lease without changing the match revision.");
    assert.equal(heartbeat.match.match.revision, started.match.revision);
    const afterHeartbeat = await admin.query(
      "SELECT count(*)::integer AS count FROM public.match_scoring_handover_events WHERE match_id=$1",
      [controlMatchId]
    );
    assert.equal(afterHeartbeat.rows[0].count, 1,
      "A heartbeat renews the lease without creating a control transition or audit record.");

    // A current operator must still hold match authority when extending its
    // lease. Exercise both the application check and the SQL boundary with an
    // unrelated synthetic account so a revoked role cannot pin the scoreboard.
    const unrelatedScorer = syntheticAccount("scoring-control-unrelated");
    await insertAccount(admin, unrelatedScorer);
    const scoringAdministrator = adminAccount;
    assert.equal(firstOperator, scorer.id);
    assert.ok(![firstOperator, secondOperator].includes(scoringAdministrator.id));
    await assert.rejects(
      scoringStore.transitionScoringControl(controlMatchId, unrelatedScorer.id, {
        action: "event_admin_takeover",
        targetOperatorUserId: unrelatedScorer.id,
        reason: "Synthetic DB-02 unauthorized takeover",
        expectedRevision: started.match.revision
      }),
      (error) => error.status === 403,
      "A nonparticipant without an authorized administrator role cannot take over scoring."
    );
    await assert.rejects(
      scoringStore.heartbeatScoringControl(controlMatchId, unrelatedScorer.id, started.match.revision),
      (error) => error.status === 403,
      "The application store rejects a lease renewal by a nonparticipant."
    );
    for (const statement of [
      "SELECT * FROM public.breakdish_heartbeat_match_scoring_control($1,$2::bigint)",
      "SELECT public.breakdish_assert_match_scoring_operator($1,$2::bigint)"
    ]) {
      const outsiderClient = await runtime.connect();
      try {
        await outsiderClient.query("BEGIN");
        await outsiderClient.query("SELECT pg_catalog.set_config('breakdish.actor_user_id',$1,true)", [unrelatedScorer.id]);
        await assert.rejects(
          outsiderClient.query(statement, [controlMatchId, started.match.revision]),
          (error) => error.code === "42501",
          "The database boundary rejects a lease or scoring assertion by a nonparticipant."
        );
      } finally {
        await outsiderClient.query("ROLLBACK").catch(() => {});
        outsiderClient.release();
      }
    }

    let currentRevision = started.match.revision;
    const transition = async (actorId, action, targetOperatorUserId, reason) => {
      const result = await scoringStore.transitionScoringControl(controlMatchId, actorId, {
        action, targetOperatorUserId, reason, expectedRevision: currentRevision
      });
      assert.equal(result.control.operatorUserId, targetOperatorUserId);
      assert.equal(result.control.currentMatchRevision, result.match.match.revision);
      assert.ok(BigInt(result.match.match.revision) > BigInt(currentRevision));
      currentRevision = result.match.match.revision;
      return result;
    };
    await transition(firstOperator, "voluntary_transfer", secondOperator, "Synthetic DB-02 voluntary handover");
    await transition(secondOperator, "voluntary_transfer", firstOperator, "Synthetic DB-02 return handover");

    // Advance the disposable fixture's lease clock instead of waiting for the
    // production 90-second lease. This admin-only mutation is test setup and
    // does not change the operator or version; the app transition is still
    // performed through the runtime role and guarded function.
    await admin.query(`
      UPDATE public.match_scoring_controls
         SET heartbeat_at=pg_catalog.clock_timestamp()-interval '2 minutes',
             lease_expires_at=pg_catalog.clock_timestamp()-interval '1 minute'
       WHERE match_id=$1
    `, [controlMatchId]);
    await transition(secondOperator, "opponent_takeover", secondOperator, "Synthetic DB-02 disconnected operator takeover");
    await transition(scoringAdministrator.id, "event_admin_takeover", scoringAdministrator.id,
      "Synthetic DB-02 authorized nonparticipant administrator takeover");
    await admin.query(`
      UPDATE public.match_scoring_controls
         SET heartbeat_at=pg_catalog.clock_timestamp()-interval '2 minutes',
             lease_expires_at=pg_catalog.clock_timestamp()-interval '1 minute'
       WHERE match_id=$1
    `, [controlMatchId]);
    const recoveryReason = "Synthetic DB-02 returning administrator recovery";
    await transition(scoringAdministrator.id, "operator_recovery", scoringAdministrator.id, recoveryReason);
    const recoveryAudit = await admin.query(`
      SELECT actor_user_id,operator_user_id,reason FROM public.match_scoring_handover_events
       WHERE match_id=$1 AND transition_type='operator_recovery'
    `, [controlMatchId]);
    assert.deepEqual(recoveryAudit.rows, [{
      actor_user_id: scoringAdministrator.id, operator_user_id: scoringAdministrator.id, reason: recoveryReason
    }], "Recovery records its reason and actor exactly once.");
    const reopened = await scoringStore.getMatch(controlMatchId, secondOperator);
    assert.equal(reopened.match.revision, currentRevision);
    assert.equal(reopened.match.scoringControl.operatorUserId, scoringAdministrator.id);
    assert.equal(reopened.permissions.canScore, false, "The previous scorer reopens in read-only mode.");

    await assert.rejects(scoringStore.setFramePlayers(controlMatchId, 1, firstOperator, {
      side: 1, players: [firstOperator], expectedRevision: started.match.revision
    }), (error) => error.status === 409,
    "A stale device is rejected after one or more audited control revisions.");
    await assert.rejects(scoringStore.setFramePlayers(controlMatchId, 1, secondOperator, {
      side: 2, players: [secondOperator], expectedRevision: currentRevision
    }), (error) => error.status === 403,
    "The previous scoring operator is denied even when it supplies the latest revision.");

    await transition(scoringAdministrator.id, "voluntary_transfer", firstOperator,
      "Synthetic DB-02 return to first player after administrator recovery");
    assert.equal((await scoringStore.getScoringControl(controlMatchId, firstOperator)).canScore, true);
    let scoring = await scoringStore.setFramePlayers(controlMatchId, 1, firstOperator, {
      side: 1, players: [firstOperator], expectedRevision: currentRevision
    });
    currentRevision = scoring.match.revision;
    scoring = await scoringStore.setFramePlayers(controlMatchId, 1, firstOperator, {
      side: 2, players: [secondOperator], expectedRevision: currentRevision
    });
    currentRevision = scoring.match.revision;
    const completedFrame = await scoringStore.completeFrame(controlMatchId, 1, firstOperator, {
      outcome: "played", winnerSide: 2, dishEvent: "one_visit_clearance", dishPlayerId: secondOperator,
      expectedRevision: currentRevision
    });
    assert.equal(completedFrame.match.awayScore, 1,
      "The current operator can persist a scored frame for both registered opponents.");
    assert.equal(completedFrame.match.framesCompleted, 1);
    assert.equal(completedFrame.match.oneVisitClearanceEnabled, true);
    const persistedOneVisit = await admin.query(
      "SELECT event_type,user_id FROM public.match_frame_events WHERE match_id=$1 AND frame_number=1",
      [controlMatchId]
    );
    assert.deepEqual(persistedOneVisit.rows, [{ event_type: "one_visit_clearance", user_id: secondOperator }],
      "The authorized synthetic Practice result persists exactly one One Visit Clearance for the winning registered player.");

    // A separate invitation-backed Practice match proves the normal registered
    // player journey, rather than the Super Admin test-only fixture, updates
    // both players' independent statistics after bilateral confirmation. One
    // operator records both sides; only confirmed, completed play is counted.
    console.log("BD_STEP practice");
    const practiceInvitations = createPracticeInvitationStore(runtime, scoringStore);
    const invitation = await practiceInvitations.create(firstOperator, {
      formatName: "Synthetic DB-02 statistics acceptance",
      raceTo: 1,
      frames: [{ frameNumber: 1, type: "singles" }]
    });
    assert.equal(invitation.invitation.status, "pending");
    assert.ok(invitation.shareToken, "The synthetic invitation token exists only in the disposable test process.");
    const acceptedInvitation = await practiceInvitations.respond(secondOperator, invitation.shareToken, "accept");
    assert.equal(acceptedInvitation.status, "accepted_pending_creator");
    const confirmedInvitation = await practiceInvitations.confirm(firstOperator, invitation.invitation.id);
    const statisticsMatchId = confirmedInvitation.match.match.id;
    assert.notEqual(statisticsMatchId, controlMatchId,
      "The non-test statistics match is distinct from the isolated handover fixture.");

    let statisticsScoring = await scoringStore.startMatch(statisticsMatchId, firstOperator);
    assert.equal(statisticsScoring.match.status, "in_progress");
    let statisticsRevision = statisticsScoring.match.revision;
    statisticsScoring = await scoringStore.setFramePlayers(statisticsMatchId, 1, firstOperator, {
      side: 1, players: [firstOperator], expectedRevision: statisticsRevision
    });
    statisticsRevision = statisticsScoring.match.revision;
    statisticsScoring = await scoringStore.setFramePlayers(statisticsMatchId, 1, firstOperator, {
      side: 2, players: [secondOperator], expectedRevision: statisticsRevision
    });
    statisticsRevision = statisticsScoring.match.revision;
    statisticsScoring = await scoringStore.completeFrame(statisticsMatchId, 1, firstOperator, {
      outcome: "played", winnerSide: 2, dishEvent: "one_visit_clearance", dishPlayerId: secondOperator,
      expectedRevision: statisticsRevision
    });
    assert.equal(statisticsScoring.match.status, "awaiting_confirmation");
    statisticsRevision = statisticsScoring.match.revision;

    const statisticsStore = createStatisticsStore(runtime, { oneVisitClearanceEnabled: true });
    const pendingFirstStatistics = await statisticsStore.getPersonalStatistics(firstOperator);
    const pendingSecondStatistics = await statisticsStore.getPersonalStatistics(secondOperator);
    for (const pending of [pendingFirstStatistics, pendingSecondStatistics]) {
      assert.equal(pending.practice.matchesPlayed, 0,
        "An unconfirmed Practice result is not yet recorded as a completed match.");
      assert.equal(pending.practice.framesPlayed, 1,
        "The confirmed server-side played frame remains visible before the match outcome is finalized.");
      assert.equal(pending.competitive.matchesPlayed, 0,
        "Practice scoring never contaminates competitive match statistics.");
    }

    const firstSideConfirmation = await scoringStore.confirmSide(
      statisticsMatchId, firstOperator, 1, statisticsRevision
    );
    statisticsRevision = firstSideConfirmation.match.revision;
    const secondSideConfirmation = await scoringStore.confirmSide(
      statisticsMatchId, secondOperator, 2, statisticsRevision
    );
    statisticsRevision = secondSideConfirmation.match.revision;
    const finalizedStatisticsMatch = await scoringStore.finalizeMatch(
      statisticsMatchId, firstOperator, statisticsRevision
    );
    assert.equal(finalizedStatisticsMatch.match.status, "completed");

    const firstPlayerStatistics = await statisticsStore.getPersonalStatistics(firstOperator);
    const secondPlayerStatistics = await statisticsStore.getPersonalStatistics(secondOperator);
    assert.deepEqual({
      matchesPlayed: firstPlayerStatistics.practice.matchesPlayed,
      matchesWon: firstPlayerStatistics.practice.matchesWonActual,
      matchesLost: firstPlayerStatistics.practice.matchesLostActual,
      framesPlayed: firstPlayerStatistics.practice.framesPlayed,
      framesWon: firstPlayerStatistics.practice.framesWon,
      framesLost: firstPlayerStatistics.practice.framesLost,
      oneVisitClearances: firstPlayerStatistics.practice.oneVisitClearances
    }, { matchesPlayed: 1, matchesWon: 0, matchesLost: 1, framesPlayed: 1,
      framesWon: 0, framesLost: 1, oneVisitClearances: 0 },
    "The losing registered player receives their own confirmed Practice match and frame totals.");
    assert.deepEqual({
      matchesPlayed: secondPlayerStatistics.practice.matchesPlayed,
      matchesWon: secondPlayerStatistics.practice.matchesWonActual,
      matchesLost: secondPlayerStatistics.practice.matchesLostActual,
      framesPlayed: secondPlayerStatistics.practice.framesPlayed,
      framesWon: secondPlayerStatistics.practice.framesWon,
      framesLost: secondPlayerStatistics.practice.framesLost,
      oneVisitClearances: secondPlayerStatistics.practice.oneVisitClearances
    }, { matchesPlayed: 1, matchesWon: 1, matchesLost: 0, framesPlayed: 1,
      framesWon: 1, framesLost: 0, oneVisitClearances: 1 },
    "The winning registered player receives the match, frame and One Visit Clearance credit exactly once.");
    for (const playerStatistics of [firstPlayerStatistics, secondPlayerStatistics]) {
      assert.equal(playerStatistics.competitive.matchesPlayed, 0);
      assert.equal(playerStatistics.competitive.framesPlayed, 0);
      assert.equal(playerStatistics.practiceHeadToHead.length, 1);
      assert.equal(playerStatistics.practiceHeadToHead[0].matchesPlayed, 1);
    }

    // The same DB-02 acceptance now exercises the registered-player
    // Competitive Singles consent path against its review-only candidate:
    // creator issues, opponent previews and accepts, creator confirms, then
    // both sides score-confirm. No direct match creation bypass is available.
    console.log("BD_STEP singles");
    const competitiveInvitations = createCompetitiveSinglesInvitationStore(runtime, scoringStore);
    await assert.rejects(
      scoringStore.createMatch(firstOperator, {
        type: "competitive_singles",
        formatName: "Synthetic bypass attempt",
        raceTo: 1,
        frames: [{ frameNumber: 1, type: "singles" }],
        participants: [
          { userId: firstOperator, side: 1 }, { userId: secondOperator, side: 2 }
        ]
      }),
      (error) => error.status === 400,
      "Generic match creation cannot bypass registered opponent consent."
    );
    const competitiveChallenge = await competitiveInvitations.create(firstOperator, {
      formatName: "Synthetic DB-02 Competitive Singles",
      raceTo: 1,
      frames: [{ frameNumber: 1, type: "singles" }]
    });
    assert.equal(competitiveChallenge.invitation.status, "pending");
    const challengePreview = await competitiveInvitations.preview(secondOperator, competitiveChallenge.shareToken);
    assert.equal(challengePreview.invitation.creatorName, "Synthetic scoring-control");
    assert.equal(challengePreview.invitation.raceTo, 1);
    const challengeAcceptance = await competitiveInvitations.respond(
      secondOperator, competitiveChallenge.shareToken, "accept"
    );
    assert.equal(challengeAcceptance.status, "accepted_pending_creator");
    const competitiveMatch = await competitiveInvitations.confirm(firstOperator, competitiveChallenge.invitation.id);
    const competitiveMatchId = competitiveMatch.match.match.id;
    assert.equal(competitiveMatch.match.match.type, "competitive_singles");
    const competitiveIdentity = await admin.query(`
      SELECT match.match_type,match.test_only,match.confirmation_mode,
        match.competitive_singles_invitation_id::text AS invitation_id,
        invitation.status,pg_catalog.octet_length(invitation.token_digest)::integer AS digest_bytes
      FROM public.matches match
      JOIN public.competitive_singles_invitations invitation
        ON invitation.id=match.competitive_singles_invitation_id
      WHERE match.id=$1
    `, [competitiveMatchId]);
    assert.deepEqual(competitiveIdentity.rows[0], {
      match_type: "competitive_singles",
      test_only: false,
      confirmation_mode: "both_sides",
      invitation_id: competitiveChallenge.invitation.id,
      status: "consumed",
      digest_bytes: 32
    }, "The persistent competitive match links to the accepted invitation and stores no raw invitation token.");
    const competitiveParticipants = await admin.query(
      "SELECT user_id,side FROM public.match_participants WHERE match_id=$1 ORDER BY side", [competitiveMatchId]
    );
    assert.deepEqual(competitiveParticipants.rows, [
      { user_id: firstOperator, side: 1 }, { user_id: secondOperator, side: 2 }
    ], "The invitation fixes the registered participants and their sides.");
    await assert.rejects(
      competitiveInvitations.confirm(firstOperator, competitiveChallenge.invitation.id),
      (error) => error.status === 409,
      "A consumed challenge cannot create a duplicate Competitive Singles match."
    );

    let competitiveScoring = await scoringStore.startMatch(competitiveMatchId, firstOperator);
    let competitiveRevision = competitiveScoring.match.revision;
    competitiveScoring = await scoringStore.setFramePlayers(competitiveMatchId, 1, firstOperator, {
      side: 1, players: [firstOperator], expectedRevision: competitiveRevision
    });
    competitiveRevision = competitiveScoring.match.revision;
    competitiveScoring = await scoringStore.setFramePlayers(competitiveMatchId, 1, firstOperator, {
      side: 2, players: [secondOperator], expectedRevision: competitiveRevision
    });
    competitiveRevision = competitiveScoring.match.revision;
    competitiveScoring = await scoringStore.completeFrame(competitiveMatchId, 1, firstOperator, {
      outcome: "played", winnerSide: 1, expectedRevision: competitiveRevision
    });
    competitiveRevision = competitiveScoring.match.revision;
    competitiveRevision = (await scoringStore.confirmSide(
      competitiveMatchId, firstOperator, 1, competitiveRevision
    )).match.revision;
    competitiveRevision = (await scoringStore.confirmSide(
      competitiveMatchId, secondOperator, 2, competitiveRevision
    )).match.revision;
    await scoringStore.finalizeMatch(competitiveMatchId, firstOperator, competitiveRevision);
    const competitiveFirstStatistics = await statisticsStore.getPersonalStatistics(firstOperator);
    const competitiveSecondStatistics = await statisticsStore.getPersonalStatistics(secondOperator);
    assert.deepEqual({
      matchesPlayed: competitiveFirstStatistics.competitive.matchesPlayed,
      matchesWon: competitiveFirstStatistics.competitive.matchesWonActual,
      framesPlayed: competitiveFirstStatistics.competitive.framesPlayed,
      framesWon: competitiveFirstStatistics.competitive.framesWon,
      framesLost: competitiveFirstStatistics.competitive.framesLost
    }, { matchesPlayed: 1, matchesWon: 1, framesPlayed: 1, framesWon: 1, framesLost: 0 });
    assert.deepEqual({
      matchesPlayed: competitiveSecondStatistics.competitive.matchesPlayed,
      matchesLost: competitiveSecondStatistics.competitive.matchesLostActual,
      framesPlayed: competitiveSecondStatistics.competitive.framesPlayed,
      framesWon: competitiveSecondStatistics.competitive.framesWon,
      framesLost: competitiveSecondStatistics.competitive.framesLost
    }, { matchesPlayed: 1, matchesLost: 1, framesPlayed: 1, framesWon: 0, framesLost: 1 });
    assert.equal(competitiveFirstStatistics.practice.matchesPlayed, 1,
      "Competitive Singles completion does not remove the separate Practice record.");
    assert.equal(competitiveSecondStatistics.practice.matchesPlayed, 1,
      "Competitive Singles completion does not contaminate or replace Practice totals.");
    const competitiveHistory = await competitiveInvitations.list(firstOperator);
    assert.equal(competitiveHistory.invitations.find((item) => item.id === competitiveChallenge.invitation.id)?.matchId,
      competitiveMatchId, "The creator can recover the consumed challenge and linked match from history.");
    const competitiveAudit = await admin.query(`
      SELECT new_status FROM public.competitive_singles_invitation_events
       WHERE invitation_id=$1 ORDER BY id
    `, [competitiveChallenge.invitation.id]);
    assert.deepEqual(competitiveAudit.rows.map((row) => row.new_status),
      ["pending", "accepted_pending_creator", "consumed"],
      "Every invitation transition is durably audited exactly once.");

    const handover = await admin.query(
      "SELECT count(*)::integer AS count FROM public.match_scoring_handover_events WHERE match_id=$1", [controlMatchId]
    );
    assert.equal(handover.rows[0].count, 7,
      "Initial claim, three voluntary transfers, opponent takeover, administrator takeover and recovery are audited once each.");
    await assert.rejects(admin.query(
      "DELETE FROM public.match_scoring_handover_events WHERE match_id=$1", [controlMatchId]
    ), (error) => error.code === "55000");

    // DB-03: event-store creates a complete eight-player Flyer journey. Runtime
    // persists registration, attendance, eligibility, draw, ten Match Engine
    // results, bilateral player confirmations, organiser finalisation,
    // progression, final positions and event completion.
    console.log("BD_STEP flyer");
    const owner = adminAccount;
    const entrant = syntheticAccount("flyer-entrant");
    await insertAccount(admin, entrant);
    assert.deepEqual((await admin.query(
      "SELECT user_id FROM public.platform_roles WHERE role='super_admin' AND assignment_type='founder'"
    )).rows, [{ user_id:owner.id }]);

    const eventStore = createTournamentStore(runtime, { flyerAttendanceEnabled: true,
      textPhysicalTableIdentitiesEnabled: true, venueTableMetadataEnabled: true });
    const startsAt = new Date(Date.now() + 48 * 60 * 60 * 1000).toISOString();
    // Two tables shared by the Main and first-round-loser Plate.
    const endsAt = new Date(Date.parse(startsAt) + 8 * 60 * 60 * 1000).toISOString();
    const registrationDeadline = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
    const syntheticFlyerVenue = await eventStore.submitVenueSuggestion(owner.id, {
      name: `Synthetic DB-03 Flyer Venue ${randomUUID()}`,
      addressLines: ["Disposable DB-03 test address"], town: "Synthetic Town", postcode: "SK1 1AA",
      sourceDetails: { sourceType: "manual", notes: "Synthetic disposable DB-03 venue." }
    });
    await eventStore.reviewVenueSuggestion(owner.id, syntheticFlyerVenue.id, "verified",
      "Verify synthetic venue for disposable DB-03 Flyer acceptance.");
    const syntheticFlyerTables = [];
    for (let tableNumber = 1; tableNumber <= 4; tableNumber += 1) {
      syntheticFlyerTables.push(await eventStore.addVenueTable(owner.id, syntheticFlyerVenue.id, {
        tableNumber, reason: `Register disposable DB-03 physical table ${tableNumber}.`
      }));
    }
    // A row lock is required by 024 and by manual and automatic allocations.
    // It must never permit a direct write, even one that sets id to itself.
    const firstTable = syntheticFlyerTables[0].id;
    assert.equal((await runtime.query("SELECT id FROM public.venue_tables WHERE id=$1 FOR UPDATE", [firstTable])).rowCount, 1);
    await assert.rejects(runtime.query("UPDATE public.venue_tables SET id=id WHERE id=$1", [firstTable]),
      error => error.code === "55000");
    await assert.rejects(runtime.query("UPDATE public.venue_tables SET active=false WHERE id=$1", [firstTable]),
      error => error.code === "42501");
    await assert.rejects(runtime.query("INSERT INTO public.venue_table_events DEFAULT VALUES"),
      error => error.code === "42501");
    assert.equal((await admin.query("SELECT count(*)::int AS n FROM public.venue_table_events WHERE venue_table_id=$1 AND action='added'",[firstTable])).rows[0].n, 1);
    // The event explicitly selects only a subset of the venue inventory. The
    // remaining tables are intentionally unavailable to this Flyer.
    const flyerAvailableTables = syntheticFlyerTables.slice(0, 2);
    const event = await eventStore.createEvent(owner.id, {
      name: `Synthetic DB-03 Flyer ${randomUUID()}`, description: "Coordinated disposable Flyer acceptance.",
      eventKind: "flyer", competitionType: "singles", startsAt, endsAt, registrationDeadline,
      venueId: syntheticFlyerVenue.id,
      capacity: 8,
      tableAvailabilityReason: "Select two synthetic tables for disposable DB-03 Flyer acceptance.",
      rulesSnapshot: {
        raceTo: 1,
        ruleset: { id: "international-eightball", version: "epa-v2d-2026-01" },
        availableTableIds: flyerAvailableTables.map((table) => table.id)
      }
    });
    await eventStore.setPublicationStatus(owner.id, event.id, "published");
    await eventStore.setRegistrationStatus(owner.id, event.id, "open", {
      confirmed: true, reason: "Open the approved synthetic roster for eight individual entries."
    });
    // The founder administers this event. Only the eight registered competitors
    // receive the synthetic participation grants and result-derived awards.
    const flyerPlayers = [entrant];
    for (let index = 2; index <= 8; index++) {
      const player = syntheticAccount(`flyer-entrant-${index}`);
      await insertAccount(admin, player);
      flyerPlayers.push(player);
    }
    const flyerEntryById = new Map();
    const flyerAccountByEntryId = new Map();
    for (const player of flyerPlayers) {
      assert.notEqual(player.id, owner.id);
      const entry = await eventStore.registerEntry(player.id, event.id, { type: "singles" });
      flyerEntryById.set(entry.id, entry);
      flyerAccountByEntryId.set(entry.id, player);
      await eventStore.reviewEntry(owner.id, event.id, entry.id, "approved", "Synthetic entrant approval for DB-03.");
    }
    await eventStore.setRegistrationStatus(owner.id, event.id, "closed", { confirmed: true });
    for (const entry of flyerEntryById.values()) {
      await eventStore.recordFlyerEntryAttendance(owner.id, event.id, entry.id, {
        status: "checked_in", reason: "Synthetic checked-in attendance acceptance."
      });
    }
    const snapshotRights = await runtime.query(`
      SELECT has_table_privilege(current_user,'public.tournament_event_eligibility_snapshots','DELETE,TRUNCATE')
          OR has_any_column_privilege(current_user,'public.tournament_event_eligibility_snapshots','UPDATE') AS mutable`);
    assert.equal(snapshotRights.rows[0].mutable,false);
    const freezeRoster=()=>eventStore.freezeFlyerEligibility(owner.id, event.id, {
      reason: "Synthetic exact-roster eligibility freeze acceptance."
    });
    const freezes=await Promise.allSettled([freezeRoster(),freezeRoster()]);
    for(const result of freezes) if(result.status==="rejected") throw result.reason;
    const frozen=freezes[0].value;
    assert.deepEqual(freezes[1].value,frozen,"Concurrent eligibility freezes must return the same immutable snapshot.");
    assert.equal((await runtime.query(
      "SELECT count(*)::int AS n FROM public.tournament_event_eligibility_snapshots WHERE event_id=$1",[event.id]
    )).rows[0].n,1);
    assert.equal(flyerEntryById.size, 8);
    assert.deepEqual([...frozen.eligibleEntryIds].sort(), [...flyerEntryById.keys()].sort());
    assert.deepEqual(await eventStore.getFlyerEligibilitySnapshot(owner.id, event.id), frozen,
      "Read-only retrieval returns the exact frozen roster using scoped runtime privileges.");
    assert.deepEqual(await eventStore.freezeFlyerEligibility(owner.id, event.id, {
      reason: "Retry the same synthetic eligibility freeze."
    }), frozen, "A repeated freeze preserves the original snapshot.");
    const attendanceAudit = await admin.query(
      "SELECT count(*)::integer AS count FROM public.tournament_event_entry_attendance_events WHERE event_id=$1", [event.id]
    );
    assert.equal(attendanceAudit.rows[0].count, 8);

    const draftedDraw = await eventStore.prepareDraw(owner.id, event.id, {
      selectionMode: "random", competitionFormat: "single_elimination", firstScheduledAt: startsAt, roundMinutes: 180,
      plateEnabled:true, plateQualifyingRound:1
    });
    assert.equal(draftedDraw.fixtures.length, 10);
    assert.equal(draftedDraw.fixtures.filter(item=>item.type!=="plate").length, 7);
    assert.deepEqual(draftedDraw.plate,{enabled:true,qualifyingRound:1});
    const confirmedDraw = await eventStore.confirmDraw(owner.id, event.id, draftedDraw.id, { confirmed: true });
    assert.equal(confirmedDraw.status, "confirmed");
    await eventStore.setLifecycleStatus(owner.id, event.id, "in_progress");

    // The candidate trigger is the sole writer that mirrors legacy event
    // assignments into the protected shared reservation ledger. The Match
    // Store changes only the authorized event assignment; its status trigger
    // records and later releases the mirrored reservation transactionally.
    const flyerMatchStore = createMatchStore(runtime, { scopedCorrectionFunctions: true });
    const expectedFlyerStatistics = new Map(flyerPlayers.map((player) => [player.id, {
      matchesPlayed: 0, matchesWon: 0, matchesLost: 0, framesWon: 0, framesLost: 0
    }]));
    let playedFlyerMatches = 0;
    const qualifiers = new Set();
    const winners = new Map();
    const completedIds = new Set();
    for (const [kind, round, fixtureCount] of [
      ["main",1,4],["main",2,2],["plate",1,2],["plate",2,1],["main",3,1]
    ]) {
      const [currentDraw] = await eventStore.listDraws(owner.id, event.id);
      const roundFixtures = currentDraw.fixtures.filter((fixture) =>
        fixture.type === kind && fixture.round === round
      );
      assert.equal(roundFixtures.length,fixtureCount);
      const roundEntries=roundFixtures.flatMap(f=>[f.sideOneEntryId,f.sideTwoEntryId]);
      assert.equal(new Set(roundEntries).size,fixtureCount*2);
      const expectedRound=round===1 ? (kind==="main" ? new Set(flyerEntryById.keys()) : qualifiers)
        : winners.get(kind);
      assert.deepEqual(new Set(roundEntries),expectedRound,
        "Only confirmed quarter-final losers may enter the Plate, then only winners advance within each bracket.");
      winners.set(kind,new Set());
      for (const [fixtureIndex, fixture] of roundFixtures.entries()) {
        assert.ok(fixture.sideOneResolved && fixture.sideTwoResolved,
          `Round ${round} fixture ${fixture.number} resolves both sides from approved entrants or confirmed predecessors.`);
        assert.equal(fixture.matchId, null, "A fixture starts without an existing linked match.");
        const sideOnePlayer = flyerAccountByEntryId.get(fixture.sideOneEntryId);
        const sideTwoPlayer = flyerAccountByEntryId.get(fixture.sideTwoEntryId);
        assert.ok(sideOnePlayer && sideTwoPlayer && sideOnePlayer.id !== sideTwoPlayer.id);

        const created = await flyerMatchStore.createMatch(owner.id, {
          type: "tournament_flyer", tournamentEventId: event.id,
          drawId: currentDraw.id, drawFixtureId: fixture.id
        }, { eventFixture: true });
        assert.equal(created.match.type, "tournament_flyer");
        const savedSchedule = await admin.query(
          "SELECT scheduled_at FROM public.matches WHERE id=$1 AND tournament_event_id=$2",
          [created.match.id, event.id]
        );
        assert.equal(savedSchedule.rowCount, 1);
        assert.ok(savedSchedule.rows[0].scheduled_at, "Each match has its saved event schedule before table allocation.");
        const tableStart = new Date(savedSchedule.rows[0].scheduled_at).toISOString();
        const scheduleIndex=round-1+(kind==="plate"?1:0);
        assert.equal(Date.parse(tableStart), Date.parse(startsAt) + scheduleIndex * 180 * 60000,
          "The persisted knockout schedule uses the organiser's same-day interval.");
        const tableEnd = new Date(Date.parse(tableStart) + 90 * 60 * 1000).toISOString();
        const physicalTable = flyerAvailableTables[fixtureIndex % flyerAvailableTables.length];
        if (playedFlyerMatches === 0) {
          await assert.rejects(
            eventStore.assignEventTable(owner.id, event.id, {
              matchId: created.match.id, venueId: syntheticFlyerVenue.id,
              venueTableId: syntheticFlyerTables[2].id, startsAt: tableStart, endsAt: tableEnd
            }),
            (error) => error?.status === 404 && /Choose a table explicitly made available/u.test(error.message),
            "A venue table outside the Flyer allowlist cannot be booked."
          );
        }
        const assignment = await eventStore.assignEventTable(owner.id, event.id, {
          matchId: created.match.id, venueId: syntheticFlyerVenue.id, venueTableId: physicalTable.id,
          startsAt: tableStart, endsAt: tableEnd
        });
        assert.equal(assignment.status, "reserved");
        assert.equal(assignment.venue_id, syntheticFlyerVenue.id,
          "The Flyer table booking stays attached to the event's verified venue.");
        assert.equal(assignment.venue_table_id, physicalTable.id);
        const sharedReservation = await admin.query(
          `SELECT reservation_row.status,reservation_row.venue_table_id,reservation_row.event_id
             FROM public.physical_table_reservations reservation_row
            WHERE reservation_row.source_event_assignment_id=$1`, [assignment.id]
        );
        assert.deepEqual(sharedReservation.rows[0], {
          status: "reserved", venue_table_id: physicalTable.id, event_id: event.id
        }, "The saved Flyer table assignment is atomically mirrored to the canonical shared reservation ledger.");
        let saved = await flyerMatchStore.startMatch(created.match.id, owner.id, created.match.revision);
        assert.equal(saved.match.status, "in_progress");
        saved = await flyerMatchStore.setFramePlayers(created.match.id, 1, owner.id, {
          side: 1, players: [sideOnePlayer.id], expectedRevision: saved.match.revision
        });
        saved = await flyerMatchStore.setFramePlayers(created.match.id, 1, owner.id, {
          side: 2, players: [sideTwoPlayer.id], expectedRevision: saved.match.revision
        });
        const winnerSide = fixture.number % 2 === 0 ? 2 : 1;
        for (const [side, player] of [[1, sideOnePlayer], [2, sideTwoPlayer]]) {
          const expected = expectedFlyerStatistics.get(player.id);
          expected.matchesPlayed++;
          if (side === winnerSide) {
            expected.matchesWon++;
            expected.framesWon++;
          } else {
            expected.matchesLost++;
            expected.framesLost++;
          }
        }
        saved = await flyerMatchStore.completeFrame(created.match.id, 1, owner.id, {
          outcome: "played", winnerSide, expectedRevision: saved.match.revision
        });
        assert.equal(saved.match.status, "awaiting_confirmation");
        const firstConfirmationPlayer = winnerSide === 1 ? sideOnePlayer : sideTwoPlayer;
        const secondConfirmationPlayer = winnerSide === 1 ? sideTwoPlayer : sideOnePlayer;
        const firstConfirmationSide = winnerSide;
        const secondConfirmationSide = winnerSide === 1 ? 2 : 1;
        saved = await flyerMatchStore.confirmSide(created.match.id, firstConfirmationPlayer.id,
          firstConfirmationSide, saved.match.revision);
        saved = await flyerMatchStore.confirmSide(created.match.id, secondConfirmationPlayer.id,
          secondConfirmationSide, saved.match.revision);
        const retryExpectedRevision = saved.match.revision;
        saved = await flyerMatchStore.finalizeMatch(created.match.id, owner.id, saved.match.revision);
        assert.equal(saved.match.status, "completed");
        assert.equal(saved.match.winnerSide,winnerSide);
        assert.ok(!completedIds.has(saved.match.id));
        completedIds.add(saved.match.id);
        const sides=[fixture.sideOneEntryId,fixture.sideTwoEntryId];
        winners.get(kind).add(sides[winnerSide-1]);
        if(kind==="main" && round===1) qualifiers.add(sides[2-winnerSide]);
        const releasedReservation = await admin.query(
          `SELECT status,released_by,release_reason FROM public.physical_table_reservations
            WHERE source_event_assignment_id=$1`, [assignment.id]
        );
        assert.deepEqual(releasedReservation.rows[0], {
          status: "released", released_by: owner.id,
          release_reason: "Match completed; assignment released automatically."
        }, "The completed match releases its reservation through the audited event-assignment trigger, without a direct runtime ledger write.");
        const auditBeforeRetry = await admin.query(
          "SELECT count(*)::integer AS count FROM public.match_audit_events WHERE match_id=$1",
          [created.match.id]
        );
        const statisticsBeforeRetry = await Promise.all([sideOnePlayer, sideTwoPlayer].map(async (player) => {
          const statistics = await statisticsStore.getPersonalStatistics(player.id);
          return {
            playerId: player.id,
            matchesPlayed: statistics.competitive.matchesPlayed,
            matchesWon: statistics.competitive.matchesWonActual,
            matchesLost: statistics.competitive.matchesLostActual,
            framesPlayed: statistics.competitive.framesPlayed,
            framesWon: statistics.competitive.framesWon,
            framesLost: statistics.competitive.framesLost
          };
        }));
        const recoveredResult = await flyerMatchStore.finalizeMatch(
          created.match.id, owner.id, retryExpectedRevision
        );
        assert.equal(recoveredResult.match.status, "completed");
        assert.equal(recoveredResult.match.winnerSide, winnerSide);
        assert.equal(recoveredResult.match.revision, saved.match.revision,
          "A stale finalization retry recovers the current authoritative result revision.");
        const auditAfterRetry = await admin.query(
          "SELECT count(*)::integer AS count FROM public.match_audit_events WHERE match_id=$1",
          [created.match.id]
        );
        assert.deepEqual(auditAfterRetry.rows, auditBeforeRetry.rows,
          "A lost-response retry does not append a second completion audit or statistics event.");
        const statisticsAfterRetry = await Promise.all([sideOnePlayer, sideTwoPlayer].map(async (player) => {
          const statistics = await statisticsStore.getPersonalStatistics(player.id);
          return {
            playerId: player.id,
            matchesPlayed: statistics.competitive.matchesPlayed,
            matchesWon: statistics.competitive.matchesWonActual,
            matchesLost: statistics.competitive.matchesLostActual,
            framesPlayed: statistics.competitive.framesPlayed,
            framesWon: statistics.competitive.framesWon,
            framesLost: statistics.competitive.framesLost
          };
        }));
        assert.deepEqual(statisticsAfterRetry, statisticsBeforeRetry,
          "Retrying completion cannot double-count either player's competitive match or frame statistics.");
        const reservationAfterRetry = await admin.query(
          "SELECT status,released_by,release_reason FROM public.physical_table_reservations WHERE source_event_assignment_id=$1",
          [assignment.id]
        );
        assert.deepEqual(reservationAfterRetry.rows, releasedReservation.rows,
          "A lost-response retry cannot repeat or change the physical table release.");
        playedFlyerMatches++;
      }
    }
    assert.equal(playedFlyerMatches, 10);
    const [completedDraw] = await eventStore.listDraws(owner.id, event.id);
    assert.deepEqual(new Set(completedDraw.fixtures.map(f=>f.matchId)),completedIds);
    for(const [kind,count] of [["main",7],["plate",3]]) {
      const fixtures=completedDraw.fixtures.filter(f=>f.type===kind);
      assert.equal(fixtures.length,count);
      assert.ok(fixtures.every(f=>f.matchStatus==="completed" && [1,2].includes(f.result?.winnerSide)));
      const final=fixtures.find(f=>f.round===(kind==="main"?3:2));
      const champion=[final.sideOneEntryId,final.sideTwoEntryId][final.result.winnerSide-1];
      assert.deepEqual(winners.get(kind),new Set([champion]));
      assert.equal(qualifiers.has(champion),kind==="plate");
      if(kind==="main") assert.equal(completedDraw.finishingPositions[0].entryId,champion);
    }
    assert.equal(completedDraw.finishingPositions.length, 8,
      "A fully confirmed eight-player draw publishes all finishing positions.");
    assert.deepEqual(completedDraw.finishingPositions[0].positionStart, 1);
    assert.deepEqual(completedDraw.finishingPositions[1].positionStart, 2);
    assert.ok(completedDraw.finishingPositions.slice(2).every((position) => position.positionStart >= 3));
    const flyerMatchRows = await admin.query(
      `SELECT count(*)::integer AS total,
              count(*) FILTER (WHERE status='completed')::integer AS completed
         FROM public.matches WHERE tournament_event_id=$1`, [event.id]
    );
    assert.deepEqual(flyerMatchRows.rows[0], { total: 10, completed: 10 });
    const completedEvent = await eventStore.setLifecycleStatus(owner.id, event.id, "completed");
    assert.equal(completedEvent.lifecycleStatus, "completed");
    assert.equal((await runtime.query("SELECT status FROM public.tournament_events WHERE id=$1",
      [event.id])).rows[0].status, "completed", "The organiser's completion is visible in persisted event state.");
    for (const player of flyerPlayers) {
      const actual = await statisticsStore.getPersonalStatistics(player.id);
      const expected = expectedFlyerStatistics.get(player.id);
      assert.deepEqual({
        matchesPlayed: actual.competitive.matchesPlayed,
        matchesWon: actual.competitive.matchesWonActual,
        matchesLost: actual.competitive.matchesLostActual,
        framesPlayed: actual.competitive.framesPlayed,
        framesWon: actual.competitive.framesWon,
        framesLost: actual.competitive.framesLost,
        practiceMatches: actual.practice.matchesPlayed
      }, {
        ...expected,
        framesPlayed: expected.framesWon + expected.framesLost,
        practiceMatches: 0
      }, "Confirmed Flyer results update each registered player's competitive record once and remain outside Practice.");
    }

    // Exercise the real saved-event award preview and its lock-coordinated,
    // idempotent application against only these disposable synthetic players.
    for (const player of flyerPlayers) {
      const entry = [...flyerEntryById.values()].find((candidate) =>
        flyerAccountByEntryId.get(candidate.id)?.id === player.id);
      assert.ok(entry);
      const initial = await entitlementStore.grantComplimentaryTwelveMonths({
        userId: player.id, grantedBy: owner.id,
        reason: "Synthetic DB-03 initial Player Pro pilot membership",
        idempotencyKey: `db03-pilot-initial:${event.id}:${entry.id}`
      });
      assert.equal(initial.created, true);
      assert.equal(initial.durationMonths, 12);
    }
    const authorizeFlyerAwardAdmin = async (actorUserId) => {
      if (actorUserId !== owner.id) return false;
      try {
        await entitlementStore.getMembershipForSuperAdmin(flyerPlayers[0].id, actorUserId);
        return true;
      } catch { return false; }
    };
    const flyerAwardService = createTestFlyerMembershipAwardService({
      approvedEventId: event.id,
      eventStore,
      matchStore: flyerMatchStore,
      membershipStore: entitlementStore,
      authorizeSuperAdmin: authorizeFlyerAwardAdmin,
      withEventResultLock: (eventId, operation) => withEventResultLock(runtime, eventId, operation),
      enableApplication: true
    });
    const awardPreview = await flyerAwardService.preview(owner.id, event.id);
    assert.equal(awardPreview.status, "ready");
    assert.deepEqual(awardPreview.awards.map((award) => award.durationMonths).sort((a, b) => a - b),
      [3, 3, 3, 3, 6, 6, 12, 18]);
    assert.ok(awardPreview.awards.every((award) =>
      !Object.hasOwn(award, "userId") && !Object.hasOwn(award, "email")),
    "The Super Admin display projection omits account IDs and email addresses.");

    // Inject one failure after the fourth grant function has written inside the
    // event-result transaction. The lock helper must roll back the whole batch,
    // including the write whose response failed, before a clean application is
    // allowed to proceed.
    let attemptedGrants = 0;
    const failingMembershipStore = {
      getMembershipForSuperAdmin: (...args) => entitlementStore.getMembershipForSuperAdmin(...args),
      revokeMembership: (...args) => entitlementStore.revokeMembership(...args),
      async grantComplimentaryMonths(command, options) {
        const result = await entitlementStore.grantComplimentaryMonths(command, options);
        attemptedGrants += 1;
        if (attemptedGrants === 4) throw new Error("synthetic post-write failure");
        return result;
      }
    };
    const failingFlyerAwardService = createTestFlyerMembershipAwardService({
      approvedEventId: event.id,
      eventStore,
      matchStore: flyerMatchStore,
      membershipStore: failingMembershipStore,
      authorizeSuperAdmin: authorizeFlyerAwardAdmin,
      withEventResultLock: (eventId, operation) => withEventResultLock(runtime, eventId, operation),
      enableApplication: true
    });
    await assert.rejects(failingFlyerAwardService.apply(owner.id, event.id), (error) => {
      assert.equal(error?.name, "FlyerAwardApplicationError");
      assert.deepEqual(error.completedEntryIds, [],
        "Uncommitted award writes are not labelled completed when the event transaction rolls back.");
      return true;
    });
    assert.equal(attemptedGrants, 4, "The injected failure occurs only after four candidate grants were issued.");
    for (const player of flyerPlayers) {
      const afterRollback = await entitlementStore.getMembershipForSuperAdmin(player.id, owner.id);
      assert.equal(afterRollback.history.filter((item) =>
        item.sourceReference?.startsWith(`test-flyer-placement:v2:${event.id}:`)).length, 0,
      "A failed event award batch leaves no partially committed placement grants.");
    }

    const appliedFlyerAwards = await flyerAwardService.apply(owner.id, event.id);
    assert.deepEqual(appliedFlyerAwards, {
      status: "applied", awardsCreated: 8, awardsAlreadyRecorded: 0,
      revocationsCreated: 0, revocationsAlreadyRecorded: 0
    });
    const replayedFlyerAwards = await flyerAwardService.apply(owner.id, event.id);
    assert.equal(replayedFlyerAwards.status, "already_applied");
    assert.equal(replayedFlyerAwards.awardsCreated, 0);
    assert.equal(replayedFlyerAwards.awardsAlreadyRecorded, 8);
    const awardMonthsByEntry = new Map(awardPreview.awards.map((award) => [award.entryId, award.durationMonths]));
    for (const [entryId, player] of flyerAccountByEntryId) {
      const membership = await entitlementStore.getMembershipForSuperAdmin(player.id, owner.id);
      const activeMonths = membership.history.filter((item) => item.state !== "revoked")
        .reduce((total, item) => total + item.durationMonths, 0);
      assert.equal(activeMonths, 12 + awardMonthsByEntry.get(entryId),
        "The initial complimentary year stacks with one persisted result-derived placement award.");
    }

    // DB-04: event report creation with a bounded narrative, scoped administrator
    // notice, immutable report content, status audit and reporter notice use synthetic accounts.
    console.log("BD_STEP report");
    const reportClient = await admin.connect();
    let reportId;
    const reportKey = `db04-${randomUUID()}`;
    try {
      await reportClient.query("BEGIN");
      await reportClient.query("SELECT pg_catalog.set_config('breakdish.actor_user_id',$1,true)", [entrant.id]);
      const report = await reportClient.query(`
        INSERT INTO public.breakdish_problem_reports(
          report_kind,reporter_user_id,event_id,summary_code,severity,description,idempotency_key
        ) VALUES('event_incident',$1,$2,'event-administration','warning',
          'The published fixture shows a different venue from the organiser notice.',$3)
        RETURNING id,description
      `, [entrant.id, event.id, reportKey]);
      reportId = report.rows[0].id;
      assert.equal(report.rows[0].description,
        "The published fixture shows a different venue from the organiser notice.");
      await reportClient.query("COMMIT");
    } catch (error) {
      await reportClient.query("ROLLBACK").catch(() => {});
      throw error;
    } finally { reportClient.release(); }
    const adminNotice = await admin.query(`
      SELECT count(*)::integer AS count FROM public.breakdish_notification_outbox
       WHERE report_id=$1 AND template_code='problem-reported' AND event_id=$2
    `, [reportId, event.id]);
    assert.ok(adminNotice.rows[0].count >= 1);
    await assert.rejects(admin.query(
      "UPDATE public.breakdish_problem_reports SET description='Changed after submission.' WHERE id=$1", [reportId]
    ), (error) => error.code === "55000");
    const duplicateClient = await admin.connect();
    try {
      await duplicateClient.query("BEGIN");
      await duplicateClient.query("SELECT pg_catalog.set_config('breakdish.actor_user_id',$1,true)", [entrant.id]);
      await assert.rejects(duplicateClient.query(`
        INSERT INTO public.breakdish_problem_reports(
          report_kind,reporter_user_id,event_id,summary_code,severity,description,idempotency_key
        ) VALUES('event_incident',$1,$2,'event-administration','warning',
          'The published fixture shows a different venue from the organiser notice.',$3)
      `, [entrant.id, event.id, reportKey]), (error) => error.code === "23505");
    } finally {
      try { assert.equal((await duplicateClient.query("ROLLBACK")).command, "ROLLBACK"); }
      finally { duplicateClient.release(); }
    }
    const statusClient = await admin.connect();
    try {
      await statusClient.query("BEGIN");
      await statusClient.query("SELECT pg_catalog.set_config('breakdish.actor_user_id',$1,true)", [owner.id]);
      await statusClient.query(
        "UPDATE public.breakdish_problem_reports SET status='acknowledged' WHERE id=$1", [reportId]
      );
      await statusClient.query("COMMIT");
    } catch (error) {
      await statusClient.query("ROLLBACK").catch(() => {});
      throw error;
    } finally { statusClient.release(); }
    const reporterNotice = await admin.query(`
      SELECT count(*)::integer AS count FROM public.breakdish_notification_outbox
       WHERE report_id=$1 AND template_code='problem-status-changed' AND recipient_user_id=$2
    `, [reportId, entrant.id]);
    assert.equal(reporterNotice.rows[0].count, 1);
    await assert.rejects(admin.query(
      "UPDATE public.breakdish_problem_report_events SET action='resolved' WHERE report_id=$1", [reportId]
    ), (error) => error.code === "55000");

    for (const relation of ["player_membership_entitlement_grants", "match_scoring_controls", "breakdish_problem_reports"]) {
      await assert.rejects(runtime.query(`SELECT * FROM public.${relation} LIMIT 0`),
        (error) => error.code === "42501", `${relation} must remain inaccessible until its separately reviewed runtime grant contract is applied.`);
    }

    // Reuse only the verified runtime pool. No superuser, connection string or
    // environment-derived credentials are passed to the application probes.
    const { verifySavedPilotJourney } = await import("./pilot-saved-journey.mjs");
    console.log("BD_STEP recovery");
    await verifySavedPilotJourney(runtime, { firstOperator, secondOperator, eventId: event.id });
    const baselineAfter = await admin.query("SELECT array_agg(name ORDER BY id) AS migrations FROM public.breakdish_app_migrations");
    assert.deepEqual(baselineAfter.rows[0].migrations, expectedMigrations,
      "Candidate schema work must not add or alter numbered migration records.");
  } finally {
    if (previousScoringControlFlag === undefined) delete process.env.BREAKDISH_MATCH_SCORING_CONTROL_ENABLED;
    else process.env.BREAKDISH_MATCH_SCORING_CONTROL_ENABLED = previousScoringControlFlag;
    if (previousOneVisitClearanceFlag === undefined) delete process.env.BREAKDISH_ONE_VISIT_CLEARANCE_ENABLED;
    else process.env.BREAKDISH_ONE_VISIT_CLEARANCE_ENABLED = previousOneVisitClearanceFlag;
    if (previousCompetitiveSinglesFlag === undefined) delete process.env.BREAKDISH_COMPETITIVE_SINGLES_INVITATIONS_ENABLED;
    else process.env.BREAKDISH_COMPETITIVE_SINGLES_INVITATIONS_ENABLED = previousCompetitiveSinglesFlag;
    await Promise.allSettled([runtime.end(), admin.end()]);
  }
});
