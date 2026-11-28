import test from "node:test";
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { MigrationBuilder } from "./node_modules/node-pg-migrate/dist/legacy/migrationBuilder.js";
import * as initialMigration from "./migrations/001_initial_profiles_and_leagues.js";
import * as workflowMigration from "./migrations/002_league_membership_workflow.js";
import * as competitionMigration from "./migrations/003_seasons_divisions_teams.js";
import * as signingMigration from "./migrations/004_auditable_team_signings.js";
import * as signingHistoryMigration from "./migrations/005_protect_registration_history.js";
import * as signingStartMigration from "./migrations/006_require_official_start_for_signings.js";
import * as matchClassificationMigration from "./migrations/007_match_categories_and_practice_stats.js";
import * as doublesLeagueSidesMigration from "./migrations/008_doubles_league_match_sides.js";
import * as fixtureRoundNumbersMigration from "./migrations/009_fixture_round_numbers.js";
import * as platformRolesMigration from "./migrations/010_platform_roles.js";
import * as backupSuperAdminMigration from "./migrations/011_backup_super_admin.js";
import * as testOnlyPracticeMatchesMigration from "./migrations/012_test_only_practice_matches.js";
import * as raceToMatchFormatsMigration from "./migrations/013_race_to_match_formats.js";
import * as versionedStandingsMigration from "./migrations/014_versioned_league_standings.js";
import * as persistedTournamentEventsMigration from "./migrations/015_persisted_tournament_events.js";
import * as practiceInvitationsMigration from "./migrations/016_practice_invitations.js";
import * as verifiedMatchVenuesMigration from "./migrations/017_verified_match_venues.js";
import * as guestOpponentsMigration from "./migrations/019_guest_opponents_and_casual_singles.js";
import * as venueAuditNoopMigration from "./migrations/020_match_venue_audit_noop.js";
import * as eventCreatorOwnershipMigration from "./migrations/021_event_creator_ownership.js";
import * as ownerManagedEventAdministratorsMigration from "./migrations/022_owner_managed_event_administrators.js";
import * as eventFixtureMatchLinkMigration from "./migrations/023_event_fixture_match_link.js";
import * as eventTableAutoReleaseMigration from "./migrations/024_event_table_auto_release.js";
import * as persistedEventMatchQueueMigration from "./migrations/025_persisted_event_match_queue.js";

function captureSqlStatements(migration,direction,apiRole="breakdish_api_migration_syntax_test") {
  const previousRole=process.env.API_DATABASE_ROLE;
  process.env.API_DATABASE_ROLE=apiRole;
  const statements=[];
  try {
    migration[direction](new Proxy({}, {
      get: (_target,operation) => (...args) => {
        if(operation==="sql") statements.push(String(args[0]));
      }
    }));
  } finally {
    if(previousRole===undefined) delete process.env.API_DATABASE_ROLE;
    else process.env.API_DATABASE_ROLE=previousRole;
  }
  return statements.join("\n");
}

test("soft-test migration dependencies remain ordered without skipping the contiguous ledger", async () => {
  const migrationDirectory = new URL("./migrations/", import.meta.url);
  const files = (await readdir(migrationDirectory))
    .filter((name) => /^\d{3}_[a-z][a-z0-9_]*\.js$/.test(name))
    .sort();
  const expectedPrefix = [
    "013_race_to_match_formats.js",
    "014_versioned_league_standings.js",
    "015_persisted_tournament_events.js",
    "016_practice_invitations.js",
    "017_verified_match_venues.js",
    "018_super_admin_player_profile_audit.js",
    "019_guest_opponents_and_casual_singles.js",
    "020_match_venue_audit_noop.js",
    "021_event_creator_ownership.js",
    "022_owner_managed_event_administrators.js",
    "023_event_fixture_match_link.js",
    "024_event_table_auto_release.js",
    "025_persisted_event_match_queue.js"
  ];
  assert.deepEqual(files.slice(12, 25), expectedPrefix,
    "The ordered migration register preserves 013–024 and appends forward-only migration 025.");

  const [practice, venues, profileAudit] = await Promise.all([
    readFile(new URL("./migrations/016_practice_invitations.js", import.meta.url), "utf8"),
    readFile(new URL("./migrations/017_verified_match_venues.js", import.meta.url), "utf8"),
    readFile(new URL("./migrations/018_super_admin_player_profile_audit.js", import.meta.url), "utf8")
  ]);
  assert.match(practice, /CREATE TABLE practice_invitations[\s\S]*?race_to smallint NOT NULL/,
    "Private Practice invitation formats are persisted by migration 016.");
  assert.match(profileAudit, /breakdish_guard_venue_location_verification[\s\S]*?SET search_path/,
    "Migration 018's profile-audit owner hardening retains its direct dependency on migration 017 functions.");
  assert.match(venues, /CREATE FUNCTION breakdish_guard_venue_location_verification/,
    "The migration-018 hardening target must remain defined by migration 017.");
});

test("migration 021 grants event-scoped creator authority without weakening administrator or lifecycle guards", () => {
  const up = captureSqlStatements(eventCreatorOwnershipMigration, "up");
  const down = captureSqlStatements(eventCreatorOwnershipMigration, "down");
  assert.match(up, /permission_key IN \([\s\S]*?'manage_disputes'[\s\S]*?\)/,
    "Creator authority is limited to the existing explicit event permission vocabulary.");
  assert.match(up, /coalesce\(permission_key IN \([\s\S]*?\),false\) AND user_key IS NOT NULL/,
    "Null actors and permission names fail closed as false, rather than producing SQL NULL at permission checks.");
  assert.match(up, /permission_function_owner IS DISTINCT FROM current_role_oid[\s\S]*?event_guard_owner IS DISTINCT FROM current_role_oid[\s\S]*?audit_guard_owner IS DISTINCT FROM current_role_oid/,
    "The preflight requires ownership of each existing function being replaced, unless the executor is a superuser.");
  assert.match(up, /permission_function_is_definer IS DISTINCT FROM false[\s\S]*?event_guard_is_definer IS DISTINCT FROM false[\s\S]*?audit_guard_is_definer IS DISTINCT FROM false/,
    "Migration 021 refuses to replace an unexpected SECURITY DEFINER version of the invoker-only event authorization functions.");
  assert.match(up, /event_row\.id=event_key AND event_row\.created_by=user_key/,
    "Creator authority is scoped to the exact event's immutable creator field.");
  assert.match(up, /assignment\.event_id=event_key AND assignment\.user_id=user_key[\s\S]*?assignment\.revoked_at IS NULL/,
    "Existing active event assignments continue to grant only their configured event permissions.");
  assert.match(up, /role='super_admin'/,
    "Existing Super Admin authority remains supported.");
  assert.match(up, /NEW\.created_by IS DISTINCT FROM actor_id/,
    "The database trigger derives event ownership from the authenticated transaction actor.");
  assert.match(up, /NEW\.publication_status := 'unpublished'[\s\S]*?NEW\.registration_status := 'closed'/,
    "Every newly created event remains private and closed until explicit authorized actions.");
  assert.match(up, /NEW\.created_by IS DISTINCT FROM OLD\.created_by/,
    "Event creator identity remains immutable.");
  assert.match(up, /tournament_event_identity_frozen[\s\S]*?tournament_event_lifecycle_transition[\s\S]*?tournament_event_draw_required[\s\S]*?tournament_event_fixtures_incomplete/,
    "Existing event identity, lifecycle, confirmed-draw and completion safeguards are retained.");
  assert.match(up, /access_granted[\s\S]*?role='super_admin'/,
    "Event administrator assignment and revocation audits remain reserved to Super Admin actions.");
  assert.doesNotMatch(up, /CREATE OR REPLACE FUNCTION public\.breakdish_validate_event_assignment/,
    "Migration 021 does not loosen the existing event-assignment guard.");
  assert.match(down, /RAISE EXCEPTION 'Migration 021 is forward-only/);
  assert.doesNotMatch(down, /\b(?:ALTER|CREATE|DROP|GRANT|REVOKE)\s+(?:TABLE|COLUMN|FUNCTION|TRIGGER|ROLE|INDEX|VIEW|SEQUENCE|SCHEMA|INSERT|UPDATE|DELETE|EXECUTE|ALL)\b/i,
    "Migration 021 rollback fails closed before attempting a destructive reverse transformation.");
});

test("Migration 021 resolves the exact three Migration 015 functions without display-text signature matching", async () => {
  const migration015 = await readFile(new URL("./migrations/015_persisted_tournament_events.js", import.meta.url), "utf8");
  const migration018 = await readFile(new URL("./migrations/018_super_admin_player_profile_audit.js", import.meta.url), "utf8");
  const migration019 = await readFile(new URL("./migrations/019_guest_opponents_and_casual_singles.js", import.meta.url), "utf8");
  const migration020 = await readFile(new URL("./migrations/020_match_venue_audit_noop.js", import.meta.url), "utf8");
  const migration021 = captureSqlStatements(eventCreatorOwnershipMigration, "up");
  const runner = await readFile(new URL("../tools/test-migration-runner-local.ps1", import.meta.url), "utf8");

  assert.match(migration015, /CREATE FUNCTION breakdish_event_has_permission\(event_key uuid, user_key text, permission_key text\)\s+RETURNS boolean LANGUAGE sql STABLE/);
  assert.match(migration015, /CREATE FUNCTION breakdish_validate_tournament_event_audit\(\) RETURNS trigger LANGUAGE plpgsql/);
  assert.match(migration015, /CREATE FUNCTION breakdish_guard_tournament_event\(\) RETURNS trigger LANGUAGE plpgsql/);
  assert.match(migration015, /REVOKE ALL ON FUNCTION breakdish_event_has_permission\(uuid,text,text\) FROM PUBLIC/);
  assert.match(migration015, /GRANT EXECUTE ON FUNCTION breakdish_event_has_permission\(uuid,text,text\) TO \$\{apiRoleIdentifier\}/,
    "Migration 015 grants the permission helper only to the configured API role after revoking PUBLIC access.");
  for (const source of [migration018, migration019, migration020]) {
    assert.doesNotMatch(source, /\b(?:DROP|ALTER|CREATE OR REPLACE) FUNCTION\s+(?:public\.)?breakdish_(?:event_has_permission|guard_tournament_event|validate_tournament_event_audit)\b/i,
      "Migrations 018–020 do not remove, replace or transfer the three Migration 015 prerequisites.");
  }
  for (const signature of [
    "public.breakdish_event_has_permission(uuid,text,text)",
    "public.breakdish_guard_tournament_event()",
    "public.breakdish_validate_tournament_event_audit()"
  ]) {
    const escapedSignature = signature.replace(/[.()]/gu, "\\$&");
    const exactQualifiedLookup = new RegExp(`pg_catalog\\.to_regprocedure\\(\\s*'${escapedSignature}'\\s*\\)`);
    assert.match(migration021, exactQualifiedLookup,
      `Migration 021 resolves the exact qualified signature ${signature}.`);
    assert.match(runner, exactQualifiedLookup,
      `The preflight uses the same exact qualified signature ${signature}.`);
  }
  assert.match(migration021, /permission_function_is_definer IS DISTINCT FROM false[\s\S]*?event_guard_is_definer IS DISTINCT FROM false[\s\S]*?audit_guard_is_definer IS DISTINCT FROM false/);
  assert.match(migration021, /current_role_is_superuser IS DISTINCT FROM true AND[\s\S]*?permission_function_owner IS DISTINCT FROM current_role_oid/,
    "The correction keeps the original non-superuser ownership requirement unchanged.");
  assert.match(runner, /migration-required-function-contract-mismatch/,
    "A missing or altered function is reported separately from executor authority failure.");
});

test("migration 022 delegates event administrator appointments only to immutable owners or Super Admins",()=>{
  const up=captureSqlStatements(ownerManagedEventAdministratorsMigration,"up");
  const down=captureSqlStatements(ownerManagedEventAdministratorsMigration,"down");
  assert.match(up,/022_event_admin_preflight/);
  assert.match(up,/event_row\.created_by=user_key/,
    "Migration 022 requires the installed Migration 021 creator-scoped permission function before changing assignment authority.");
  assert.match(up,/assignment_guard_is_definer IS DISTINCT FROM false[\s\S]*?audit_guard_is_definer IS DISTINCT FROM false/,
    "The invoker-only trigger ownership boundary remains fail-closed.");
  assert.match(up,/current_role_is_superuser IS DISTINCT FROM true[\s\S]*?assignment_audit_owner IS DISTINCT FROM current_role_oid/,
    "A non-superuser executor must own every function it replaces.");
  assert.match(up,/assignment_trigger_count<>1 OR audit_trigger_count<>1 OR\s+assignment_audit_trigger_count<>1/,
    "All assignment and audit enforcement triggers must exist and be enabled before replacement.");
  assert.equal((up.match(/JOIN pg_catalog\.pg_namespace function_schema ON function_schema\.oid=function_row\.pronamespace/g)||[]).length,3,
    "Each expected enforcement trigger must reference a public-schema function rather than a same-named routine elsewhere.");
  assert.equal((up.match(/function_row\.oid = pg_catalog\.to_regprocedure\(/g)||[]).length,3,
    "Each expected trigger must reference its exact qualified function identity in the preflight.");
  assert.doesNotMatch(up, /pg_catalog\.pg_get_function_identity_arguments/,
    "Migration 022 does not depend on display-text signature formatting for prerequisite discovery.");
  for (const signature of [
    "public.breakdish_event_has_permission(uuid,text,text)",
    "public.breakdish_validate_event_assignment()",
    "public.breakdish_validate_tournament_event_audit()",
    "public.breakdish_audit_event_assignment()"
  ]) {
    assert.ok(up.includes(`'${signature}'`), `Migration 022 resolves exact function identity ${signature}.`);
  }
  assert.match(up,/actor_id IS DISTINCT FROM event_owner_id AND NOT actor_is_super_admin/,
    "Only the exact immutable event creator or platform Super Admin can appoint or revoke event administrators.");
  assert.match(up,/actor_id IS DISTINCT FROM coalesce\(NEW\.revoked_by, NEW\.granted_by\)/,
    "The recorded grantor or revoker must match the authenticated transaction actor.");
  assert.match(up,/NEW\.user_id=actor_id OR NEW\.user_id=event_owner_id/,
    "Self-appointment and event-owner role substitution are rejected.");
  assert.match(up,/OLD\.event_id IS DISTINCT FROM NEW\.event_id[\s\S]*?OLD\.revoked_at IS NOT NULL OR NEW\.revoked_at IS NULL/,
    "Assignments remain immutable and can only transition once from active to revoked.");
  assert.match(up,/tournament_event_assignment_immutable/);
  assert.match(up,/NEW\.entity_type IS DISTINCT FROM 'assignment'[\s\S]*?assignment\.granted_by=actor_id[\s\S]*?assignment\.revoked_by=actor_id/,
    "Grant and revoke audit records must correspond to the authenticated actor and same event-scoped assignment.");
  assert.match(up,/INSERT INTO public\.tournament_event_audit[\s\S]*?NEW\.revocation_reason[\s\S]*?'targetUserId',NEW\.user_id/,
    "The append-only event audit retains target, role, actor, timestamp and revocation reason details.");
  assert.doesNotMatch(up,/GRANT .*tournament_event_assignments|GRANT .*tournament_event_audit|SUPER_ADMIN.*event owner/i,
    "Migration 022 does not broaden table grants or grant platform roles through event assignment.");
  assert.match(down,/RAISE EXCEPTION 'Migration 022 is forward-only/);
  assert.doesNotMatch(down,/\b(?:ALTER|CREATE|DROP|GRANT|REVOKE)\s+(?:TABLE|COLUMN|FUNCTION|TRIGGER|ROLE|INDEX|VIEW|SEQUENCE|SCHEMA|INSERT|UPDATE|DELETE|EXECUTE|ALL)\b/i);
});

test("migration 019 preserves old match classification and adds guest-only deferred identity guards", () => {
  const up = captureSqlStatements(guestOpponentsMigration, "up");
  const down = captureSqlStatements(guestOpponentsMigration, "down");
  const migration007 = captureSqlStatements(matchClassificationMigration, "up");
  assert.match(migration007, /is_official boolean GENERATED ALWAYS AS \(match_type <> 'practice'\) STORED/);
  assert.match(up, /ALTER TABLE matches ALTER COLUMN is_official DROP EXPRESSION/);
  assert.match(up, /NEW\.is_official := NEW\.match_type NOT IN \('practice', 'casual_singles'\)/,
    "The replacement trigger preserves the official flag for every pre-019 category and adds only Casual Singles to the non-official set.");
  assert.match(up, /BEFORE INSERT OR UPDATE OF match_type, is_official ON matches[\s\S]*?EXECUTE FUNCTION breakdish_set_match_official/);
  assert.match(up, /CREATE TABLE match_guest_participants[\s\S]*?display_name varchar\(80\)[\s\S]*?recorded_by text NOT NULL REFERENCES "user"/);
  assert.match(up, /guest_participant_id uuid/);
  assert.match(up, /match_type IN \('money_match', 'practice', 'casual_singles'\)/);
  assert.match(up, /confirmation_mode = 'owner_attestation'/);
  assert.match(up, /matches_owner_attestation_required/);
  assert.match(up, /Every guest match frame must contain exactly its registered owner and match-scoped guest/);
  assert.match(up, /CREATE ROLE breakdish_guest_match_fn_owner[\s\S]*?NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS/);
  for (const functionName of [
    "breakdish_guard_guest_participant",
    "breakdish_audit_guest_participant",
    "breakdish_verify_guest_match_identity"
  ]) {
    assert.match(up, new RegExp(`CREATE FUNCTION ${functionName}\\(\\) RETURNS trigger[\\s\\S]*?SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp`));
    assert.match(up, new RegExp(`ALTER FUNCTION public\\.${functionName}\\(\\) OWNER TO breakdish_guest_match_fn_owner`));
  }
  assert.match(up, /GRANT INSERT \(confirmation_mode\) ON public\.matches/);
  assert.match(up, /GRANT INSERT \(guest_participant_id\) ON public\.match_frame_players/);
  assert.match(up, /GRANT UPDATE \(display_name\) ON public\.match_guest_participants/);
  assert.match(up, /REVOKE DELETE, TRUNCATE ON public\.match_guest_participants/);
  assert.doesNotMatch(up, /CREATE OR REPLACE VIEW casual_singles_player_statistics/,
    "Casual Singles stats remain available only through the authenticated self-scoped statistics API, not an all-player DB view.");
  for (const securedFunction of up.matchAll(/LANGUAGE plpgsql SECURITY DEFINER SET search_path = ([^ ]+(?: [^ ]+){0,2})/g)) {
    assert.match(securedFunction[1], /pg_temp$/, "Every 019 SECURITY DEFINER search path must explicitly put pg_temp last.");
  }
  const upState = up.slice(up.indexOf("CREATE OR REPLACE FUNCTION breakdish_match_state_transition"), up.indexOf("CREATE OR REPLACE FUNCTION breakdish_guard_practice_match_invitation"));
  assert.match(upState, /race_to INTO race_target/);
  assert.match(upState, /Exactly one side must reach the configured Race-to target/);
  assert.match(upState, /breakdish\.allow_race_reopen/);
  assert.match(upState, /Every legacy snapshotted frame must be complete before confirmation/);
  assert.match(upState, /guest_name_updated', 'guest_name_corrected/);
  assert.match(upState, /matches_owner_attestation_required/);
  assert.match(up, /CREATE CONSTRAINT TRIGGER match_frame_players_guest_identity_consistency\s+AFTER INSERT OR UPDATE OR DELETE ON match_frame_players DEFERRABLE INITIALLY DEFERRED[\s\S]*?EXECUTE FUNCTION breakdish_verify_guest_match_identity/,
    "Identity consistency is rechecked when any frame-player row is inserted, changed or removed.");
  assert.match(down, /RAISE EXCEPTION 'Migration 019 is forward-only/,
    "Rollback fails before mutating schema because PostgreSQL cannot restore the old generated-column form in place.");
  assert.doesNotMatch(down, /\b(?:ALTER|CREATE|DROP|GRANT|REVOKE)\s+(?:TABLE|COLUMN|FUNCTION|TRIGGER|ROLE|INDEX|VIEW|SEQUENCE|SCHEMA|INSERT|UPDATE|DELETE|EXECUTE|ALL)\b/i,
    "The forward-only down migration contains no schema or privilege changes before the exception.");
});

test("migration 019 PL/pgSQL functions have one declaration section per function", () => {
  const sql = captureSqlStatements(guestOpponentsMigration, "up");
  const bodies = [...sql.matchAll(/CREATE(?:\s+OR\s+REPLACE)?\s+FUNCTION\s+([^\s(]+)[\s\S]*?\bAS\s*\$\$([\s\S]*?)\$\$/gi)];
  assert.ok(bodies.length > 0);
  for (const [, functionName, body] of bodies) {
    const declarationSections = [...body.matchAll(/\bDECLARE\b/gi)];
    assert.ok(declarationSections.length <= 1, `Migration 019 up function ${functionName} must use one DECLARE section.`);
  }
  assert.match(captureSqlStatements(guestOpponentsMigration, "down"), /DO \$migration_019_forward_only\$[\s\S]*?RAISE EXCEPTION[\s\S]*?END \$migration_019_forward_only\$/);
});

test("migrations 013-016 use valid single PL/pgSQL declaration sections", () => {
  const migrations=[
    ["013",raceToMatchFormatsMigration],
    ["014",versionedStandingsMigration],
    ["015",persistedTournamentEventsMigration],
    ["016",practiceInvitationsMigration]
  ];
  for(const [name,migration] of migrations) {
    for(const direction of ["up","down"]) {
      const sql=captureSqlStatements(migration,direction);
      const bodies=[...sql.matchAll(/CREATE(?:\s+OR\s+REPLACE)?\s+FUNCTION\s+([^\s(]+)[\s\S]*?\bAS\s*\$\$([\s\S]*?)\$\$/gi)];
      if(bodies.length===0) {
        assert.doesNotMatch(sql,/CREATE(?:\s+OR\s+REPLACE)?\s+FUNCTION\b/i,
          `Migration ${name} ${direction} has no unvalidated PL/pgSQL function definitions.`);
        continue;
      }
      for(const [,functionName,body] of bodies) {
        const declarationSections=[...body.matchAll(/\bDECLARE\b/gi)];
        assert.ok(declarationSections.length<=1,
          `Migration ${name} ${direction} function ${functionName} must use one PL/pgSQL declaration section.`);
      }
    }
  }
});

test("migration 017 keeps legacy venues unlinked and requires audited, verified public mappings", () => {
  const up = captureSqlStatements(verifiedMatchVenuesMigration, "up");
  const down = captureSqlStatements(verifiedMatchVenuesMigration, "down");
  assert.match(up, /ALTER TABLE matches ADD COLUMN venue_id uuid REFERENCES venues\(id\) ON DELETE RESTRICT/);
  assert.doesNotMatch(up, /UPDATE matches SET venue_id/i, "Legacy free-text venue names are never auto-matched.");
  assert.match(up, /source = 'ordnance_survey_code_point_open_gb'/);
  assert.match(up, /NEW\.public_address_confirmed IS NOT TRUE/);
  assert.match(up, /upper\(NEW\.source_postcode\) LIKE 'BT%'/);
  assert.match(up, /role='super_admin'/);
  assert.match(up, /match_venue_mapping_events/);
  assert.match(up, /NEW\.test_only IS TRUE/);
  assert.match(up, /BEFORE INSERT OR UPDATE OF venue_id ON matches/);
  assert.match(up, /FUNCTION breakdish_record_match_venue_mapping\(\) RETURNS trigger\s+LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public/i,
    "The audit trigger writes with controlled owner privileges while the API role has read-only audit-history access.");
  assert.match(up, /REVOKE ALL ON FUNCTION breakdish_record_match_venue_mapping\(\) FROM PUBLIC/);
  const mappingGuard = up.slice(up.indexOf("CREATE FUNCTION breakdish_guard_match_venue_mapping"), up.indexOf("CREATE FUNCTION breakdish_record_match_venue_mapping"));
  assert.ok(mappingGuard.indexOf("role='super_admin'") < mappingGuard.indexOf("IF NEW.venue_id IS NULL THEN RETURN NEW"),
    "Unmapping an existing venue requires the same Super Admin and reason checks as mapping.");
  assert.match(down, /Cannot roll back migration 017 after verified venue locations or match mappings have been recorded/);
  assert.match(down, /GRANT|REVOKE/);
});

test("migration 017 rejects unsafe API role names before SQL interpolation", () => {
  const previousRole = process.env.API_DATABASE_ROLE;
  process.env.API_DATABASE_ROLE = "bad-role;DROP TABLE matches";
  try {
    assert.throws(() => verifiedMatchVenuesMigration.up({ sql() {} }), /role identifier/);
  } finally {
    if (previousRole === undefined) delete process.env.API_DATABASE_ROLE;
    else process.env.API_DATABASE_ROLE = previousRole;
  }
});

test("initial schema migration defines profiles, league roles, statuses and automatic creator ownership", () => {
  const calls = [];
  const pgm = new Proxy({}, {
    get: (_target, operation) => (...args) => calls.push({ operation, args })
  });

  initialMigration.up(pgm);
  const createdTables = calls.filter(({ operation }) => operation === "createTable").map(({ args }) => args[0]);
  assert.deepEqual(createdTables, ["player_profiles", "leagues", "league_memberships"]);

  const constraints = calls.filter(({ operation }) => operation === "addConstraint");
  assert.ok(constraints.some(({ args }) => args[0] === "league_memberships" && args[2].check?.includes("'owner'")));
  assert.ok(constraints.some(({ args }) => args[0] === "league_memberships" && args[2].check?.includes("'pending'")));
  assert.ok(constraints.some(({ args }) => args[0] === "league_memberships" && args[2].unique?.includes("user_id")));

  const ownerGuard = calls.find(({ operation, args }) => operation === "createIndex" && args[2]?.name === "league_memberships_single_owner");
  assert.ok(ownerGuard);
  assert.equal(ownerGuard.args[2].unique, true);
  assert.equal(ownerGuard.args[2].where, "role = 'owner'");

  const ownerTrigger = calls.find(({ operation, args }) => operation === "sql" && /leagues_assign_owner_after_insert/.test(args[0]));
  assert.ok(ownerTrigger);
  assert.match(ownerTrigger.args[0], /NEW\.created_by, 'owner', 'active'/);

  const downCalls = [];
  initialMigration.down(new Proxy({}, {
    get: (_target, operation) => (...args) => downCalls.push({ operation, args })
  }));
  assert.deepEqual(downCalls.filter(({ operation }) => operation === "dropTable").map(({ args }) => args[0]), [
    "league_memberships", "leagues", "player_profiles"
  ]);
});

test("league workflow migration adds policy, decline state and active-owner guards without dropping data", () => {
  const calls = [];
  const pgm = new Proxy({}, {
    get: (_target, operation) => (...args) => calls.push({ operation, args })
  });

  workflowMigration.up(pgm);
  assert.ok(calls.some(({ operation, args }) => operation === "addColumn" &&
    args[0] === "leagues" && args[1].join_policy.default === "approval"));
  assert.ok(calls.some(({ operation, args }) => operation === "addConstraint" &&
    args[0] === "league_memberships" && args[2].check.includes("'declined'")));
  const sql = calls.filter(({ operation }) => operation === "sql").map(({ args }) => args[0]).join("\n");
  assert.match(sql, /league_memberships_preserve_active_owner/);
  assert.match(sql, /leagues_require_active_owner/);
  assert.match(sql, /Cannot install league owner protection/);

  const downCalls = [];
  workflowMigration.down(new Proxy({}, {
    get: (_target, operation) => (...args) => downCalls.push({ operation, args })
  }));
  assert.ok(downCalls.some(({ operation, args }) => operation === "dropColumn" && args[1] === "join_policy"));
  assert.ok(downCalls.some(({ operation, args }) => operation === "addConstraint" &&
    args[0] === "league_memberships" && !args[2].check.includes("'declined'")));
  assert.match(downCalls.find(({ operation }) => operation === "sql").args[0], /Cannot roll back.*declined memberships/);
});

test("competition migration creates historical seasons, optional divisions, season-scoped teams and eligible rosters", () => {
  const calls = [];
  competitionMigration.up(new Proxy({}, {
    get: (_target, operation) => (...args) => calls.push({ operation, args })
  }));
  const createdTables = calls.filter(({ operation }) => operation === "createTable").map(({ args }) => args[0]);
  assert.deepEqual(createdTables, ["seasons", "divisions", "teams", "team_memberships"]);
  assert.ok(calls.some(({ operation, args }) => operation === "addConstraint" &&
    args[0] === "seasons" && args[1] === "seasons_status_allowed"));
  assert.ok(calls.some(({ operation, args }) => operation === "addConstraint" &&
    args[0] === "team_memberships" && args[1] === "team_memberships_captain_active"));
  const sql = calls.filter(({ operation }) => operation === "sql").map(({ args }) => args[0]).join("\n");
  assert.match(sql, /seasons_status_transition_guard/);
  assert.match(sql, /draft.*active.*completed/s);
  const teamsTable = calls.find(({ operation, args }) => operation === "createTable" && args[0] === "teams");
  const teamForeignKeys = teamsTable.args[2].constraints.foreignKeys;
  assert.ok(teamForeignKeys.some(({ referencesConstraintName }) => referencesConstraintName === "teams_season_league_fk"));
  assert.ok(teamForeignKeys.some(({ referencesConstraintName }) => referencesConstraintName === "teams_division_season_fk"));
  assert.match(sql, /team_memberships_single_active_captain/);
  assert.match(sql, /team_member_active_league_membership/);
});

test("team signing migration backfills an auditable registration ledger and enforces signing rules", () => {
  const calls = [];
  signingMigration.up(new Proxy({}, {
    get: (_target, operation) => (...args) => calls.push({ operation, args })
  }));
  const createdTables = calls.filter(({ operation }) => operation === "createTable").map(({ args }) => args[0]);
  assert.deepEqual(createdTables, ["team_registrations", "team_registration_events"]);
  assert.ok(calls.some(({ operation, args }) => operation === "addConstraint" &&
    args[0] === "team_registrations" && args[1] === "team_registrations_dates_ordered"));
  const sql = calls.filter(({ operation }) => operation === "sql").map(({ args }) => args[0]).join("\n");
  assert.match(sql, /one_active_per_competition/);
  assert.match(sql, /team_poststart_signing_limit/);
  assert.match(sql, /NEW\.started_at := clock_timestamp\(\)/);
  assert.match(sql, /Original author and reason were not recorded/);
  assert.match(sql, /team_registration_events_append_only/);
  assert.match(sql, /season_start_date_frozen/);
  assert.match(sql, /status_changed_by/);
  assert.match(sql, /team_membership_registration_required/);
  const downCalls = [];
  signingMigration.down(new Proxy({}, {
    get: (_target, operation) => (...args) => downCalls.push({ operation, args })
  }));
  const downSql = downCalls.filter(({ operation }) => operation === "sql").map(({ args }) => args[0]).join("\n");
  assert.match(downSql, /Cannot roll back migration 004 while team registration history exists/);
});

test("registration history protection prevents deleting registration records", () => {
  const calls = [];
  signingHistoryMigration.up(new Proxy({}, {
    get: (_target, operation) => (...args) => calls.push({ operation, args })
  }));
  const sql = calls.filter(({ operation }) => operation === "sql").map(({ args }) => args[0]).join("\n");
  assert.match(sql, /BEFORE DELETE ON team_registrations/);
  assert.match(sql, /Team registration history cannot be deleted/);
});

test("team registrations require a frozen official season start date", () => {
  const calls = [];
  signingStartMigration.up(new Proxy({}, {
    get: (_target, operation) => (...args) => calls.push({ operation, args })
  }));
  const sql = calls.filter(({ operation }) => operation === "sql").map(({ args }) => args[0]).join("\n");
  assert.match(sql, /unfinished season has team registration history but no official start date/);
  assert.match(sql, /season_start_required_for_signing/);
  assert.match(sql, /BEFORE INSERT ON team_registrations/);
});

test("migration 007 defines auditable match formats, lifecycle, frame model, competition entries and separated statistics", () => {
  const upCalls = [];
  matchClassificationMigration.up(new Proxy({}, {
    get: (_target, operation) => (...args) => upCalls.push({ operation, args })
  }));
  const sql = upCalls.filter(({ operation }) => operation === "sql").map(({ args }) => args[0]).join("\n");

  for (const category of ["team_league", "singles_league", "doubles_league", "tournament_flyer", "money_match", "practice"]) {
    assert.ok(sql.includes(`'${category}'`), `missing match category ${category}`);
  }
  for (const table of [
    "tournament_events", "matches", "league_match_format_templates", "league_match_format_template_frames",
    "league_match_format_defaults", "match_format_snapshots", "match_format_snapshot_frames", "match_frames",
    "match_participants", "match_frame_players", "match_frame_events", "match_confirmations",
    "match_disputes", "match_dispute_resolutions", "competition_entries", "competition_entry_participants",
    "competition_entry_events", "money_match_terms", "money_match_acknowledgements", "match_audit_events"
  ]) assert.match(sql, new RegExp(`CREATE TABLE ${table}\\s*\\(`), `missing ${table}`);

  assert.match(sql, /is_official boolean GENERATED ALWAYS AS \(match_type <> 'practice'\) STORED/);
  assert.match(sql, /matches_identity_immutable/);
  assert.match(sql, /matches_status_transition/);
  assert.match(sql, /matches_format_snapshot_required/);
  assert.match(sql, /breakdish_auto_await_confirmation/);
  assert.match(sql, /matches_both_sides_confirmed/);
  assert.match(sql, /matches_no_open_dispute/);
  assert.match(sql, /max\(r\.created_at\) INTO latest_resolution/);
  assert.match(sql, /match_dispute_resolution_permission/);
  assert.match(sql, /match_snapshot_unplayed_only/);
  assert.match(sql, /match_participant_team_eligibility/);
  assert.match(sql, /match_frame_singles_slots/);
  assert.match(sql, /match_frame_doubles_slots/);
  assert.match(sql, /match_frame_full_doubles_bye/);
  assert.match(sql, /match_frame_no_partial_bye/);
  assert.match(sql, /match_frame_no_decoration_on_bye/);
  assert.match(sql, /match_audit_events_append_only/);
  assert.match(sql, /CREATE VIEW match_scoreboard AS/);
  assert.match(sql, /CREATE VIEW match_player_statistics AS/);
  assert.match(sql, /CREATE VIEW practice_player_statistics AS[\s\S]*WHERE match_type = 'practice'/);
  assert.match(sql, /practice_win_percentage/);
  assert.match(sql, /CREATE VIEW official_competitive_player_statistics AS[\s\S]*WHERE is_official/);
  assert.match(sql, /counter_dishes/);

  const downCalls = [];
  matchClassificationMigration.down(new Proxy({}, {
    get: (_target, operation) => (...args) => downCalls.push({ operation, args })
  }));
  const downSql = downCalls.filter(({ operation }) => operation === "sql").map(({ args }) => args[0]).join("\n");
  assert.match(downSql, /Cannot roll back migration 007 while match, event, template or entry history exists/);
  assert.match(downSql, /ALTER TABLE team_registrations DROP CONSTRAINT team_registrations_match_identity_unique/);
});

test("migration 008 links Doubles League match sides to approved entries and protects player snapshots", () => {
  const upCalls = [];
  doublesLeagueSidesMigration.up(new Proxy({}, {
    get: (_target, operation) => (...args) => upCalls.push({ operation, args })
  }));
  const sql = upCalls.filter(({ operation }) => operation === "sql").map(({ args }) => args[0]).join("\n");
  assert.match(sql, /CREATE TABLE match_doubles_league_sides/);
  assert.match(sql, /UNIQUE \(match_id, entry_id\)/);
  assert.match(sql, /entry_record\.entry_type <> 'doubles_league'/);
  assert.match(sql, /entry_record\.status <> 'approved'/);
  assert.match(sql, /entry_record\.league_id IS DISTINCT FROM match_record\.league_id/);
  assert.match(sql, /entry_record\.season_id IS DISTINCT FROM match_record\.season_id/);
  assert.match(sql, /roster_count <> 2/);
  assert.match(sql, /match_doubles_exactly_two_sides/);
  assert.match(sql, /match_doubles_exactly_two_participants_per_side/);
  assert.match(sql, /match_doubles_participants_immutable/);
  assert.match(sql, /competition_entry_doubles_identity_immutable/);
  assert.match(sql, /existing Doubles League matches before assigning entry sides/);

  const downCalls = [];
  doublesLeagueSidesMigration.down(new Proxy({}, {
    get: (_target, operation) => (...args) => downCalls.push({ operation, args })
  }));
  const downSql = downCalls.filter(({ operation }) => operation === "sql").map(({ args }) => args[0]).join("\n");
  assert.match(downSql, /Cannot roll back migration 008 while Doubles League fixture history exists/);
});

test("migration 009 adds optional positive league fixture round numbers without backfilling", () => {
  const upCalls = [];
  fixtureRoundNumbersMigration.up(new Proxy({}, {
    get: (_target, operation) => (...args) => upCalls.push({ operation, args })
  }));
  const upSql = upCalls.filter(({ operation }) => operation === "sql").map(({ args }) => args[0]).join("\n");
  assert.match(upSql, /ALTER TABLE matches ADD COLUMN round_number smallint/);
  assert.match(upSql, /round_number IS NULL OR/);
  assert.match(upSql, /round_number > 0/);
  assert.match(upSql, /match_type IN \('team_league', 'singles_league', 'doubles_league'\)/);
  assert.doesNotMatch(upSql, /UPDATE matches SET round_number/i, "Historical matches keep a null round number.");
  assert.match(upSql, /matches_league_round_lookup/);
  assert.match(upSql, /matches_round_number_immutable/);
  assert.match(upSql, /A fixture round number is immutable once recorded/);

  const downCalls = [];
  fixtureRoundNumbersMigration.down(new Proxy({}, {
    get: (_target, operation) => (...args) => downCalls.push({ operation, args })
  }));
  const downSql = downCalls.filter(({ operation }) => operation === "sql").map(({ args }) => args[0]).join("\n");
  assert.match(downSql, /Cannot roll back migration 009 while fixture round history exists/);
});

test("migration 010 separates current platform roles from append-only role history", () => {
  const upCalls = [];
  platformRolesMigration.up(new Proxy({}, {
    get: (_target, operation) => (...args) => upCalls.push({ operation, args })
  }));
  const tables = upCalls.filter(({ operation }) => operation === "createTable").map(({ args }) => args[0]);
  assert.deepEqual(tables, ["platform_roles", "platform_role_events"]);
  const indexes = upCalls.filter(({ operation }) => operation === "createIndex");
  assert.ok(indexes.some(({ args }) => args[0] === "platform_roles" && args[1] === "role" &&
    args[2].unique && args[2].where === "role = 'super_admin'"),
  "A partial unique index must prevent concurrent active Super Admin assignments.");
  const sql = upCalls.filter(({ operation }) => operation === "sql").map(({ args }) => args[0]).join("\n");
  assert.match(sql, /BEFORE UPDATE OR DELETE ON platform_role_events/);
  assert.match(sql, /BEFORE TRUNCATE ON platform_role_events/);
  assert.match(sql, /Platform role history is append-only/);
  const roleChecks = upCalls.filter(({ operation, args }) => operation === "addConstraint" && args[0] === "platform_role_events");
  assert.ok(roleChecks.some(({ args }) => args[2].check.includes("'bootstrap'")));
  assert.ok(roleChecks.some(({ args }) => args[2].check.includes("'grant'") && args[2].check.includes("'revoke'")));

  const downCalls = [];
  platformRolesMigration.down(new Proxy({}, {
    get: (_target, operation) => (...args) => downCalls.push({ operation, args })
  }));
  const downSql = downCalls.filter(({ operation }) => operation === "sql").map(({ args }) => args[0]).join("\n");
  assert.match(downSql, /Cannot roll back migration 010 while platform role assignments or history exist/);
});

test("migration 011 preserves the founder and enforces one auditable recovery Super Admin slot", () => {
  const upCalls = [];
  backupSuperAdminMigration.up(new Proxy({}, {
    get: (_target, operation) => (...args) => upCalls.push({ operation, args })
  }));
  assert.ok(upCalls.some(({ operation, args }) => operation === "addColumn" &&
    args[0] === "platform_roles" && args[1].assignment_type));
  assert.ok(upCalls.some(({ operation, args }) => operation === "addColumn" &&
    args[0] === "platform_role_events" && args[1].assignment_type));
  const allowedAssignmentType = upCalls.find(({ operation, args }) => operation === "addConstraint" &&
    args[0] === "platform_roles" && args[1] === "platform_roles_assignment_type_allowed");
  assert.match(allowedAssignmentType.args[2].check,
    /assignment_type IS NOT NULL AND assignment_type IN \('founder', 'recovery'\)/,
    "A Super Admin cannot use a NULL assignment slot that would evade PostgreSQL's unique index semantics.");
  assert.ok(upCalls.some(({ operation, args }) => operation === "sql" &&
    args[0].includes("UPDATE platform_roles SET assignment_type = 'founder'")),
  "The existing active Super Admin is migrated in place as founder.");
  const indexes = upCalls.filter(({ operation }) => operation === "createIndex");
  assert.ok(indexes.some(({ args }) => args[0] === "platform_roles" &&
    args[1].join(",") === "role,assignment_type" && args[2].unique &&
    args[2].where === "role = 'super_admin'"));
  const sql = upCalls.filter(({ operation }) => operation === "sql").map(({ args }) => args[0]).join("\n");
  assert.match(sql, /pg_advisory_xact_lock\(1363351362, 10\)/);
  assert.match(sql, /active_count <> 1 OR founder_count <> 1/);
  assert.match(sql, /NEW\.granted_by IS DISTINCT FROM founder_user_id/);
  assert.match(sql, /NEW\.assignment_type IS NULL OR NEW\.assignment_type NOT IN/,
    "The database trigger rejects unclassified Super Admin assignments before counting slots.");
  assert.match(sql, /platform_roles_super_admin_guard/);
  assert.match(sql, /platform_role_events_super_admin_guard/);
  assert.match(sql, /A Super Admin audit event must match an active assignment/);
  assert.match(sql, /DEFERRABLE INITIALLY DEFERRED/);
  assert.match(sql, /A Super Admin assignment requires its matching audit event/);
  assert.match(sql, /Super Admin removal requires a separately reviewed recovery procedure/);

  const downCalls = [];
  backupSuperAdminMigration.down(new Proxy({}, {
    get: (_target, operation) => (...args) => downCalls.push({ operation, args })
  }));
  const downSql = downCalls.filter(({ operation }) => operation === "sql").map(({ args }) => args[0]).join("\n");
  assert.match(downSql, /Cannot roll back migration 011 after a recovery Super Admin assignment has been recorded/);
  assert.match(downSql, /platform_roles WHERE role = 'super_admin' AND assignment_type = 'recovery'[\s\S]*?platform_role_events WHERE role = 'super_admin' AND action = 'recovery_grant'/,
    "Both an active recovery assignment and its retained grant event block rollback.");
  assert.ok(downSql.indexOf("Cannot roll back migration 011") < downSql.indexOf("DROP TRIGGER"),
    "The recovery guard runs before any migration-011 schema teardown.");
  assert.match(downSql, /CREATE UNIQUE INDEX platform_roles_single_super_admin/);
});

test("integration reaches migration 011 before asserting recovery-assignment rollback protection", async () => {
  const source = await readFile(new URL("./server.integration.test.js", import.meta.url), "utf8");
  const migration014Check = source.indexOf('assert.equal(standingsMigration.rows[0].name, "014_versioned_league_standings"');
  const recoveryAssignment = source.indexOf("const recoveryAttempts = await Promise.allSettled(");
  const protectedRollback = source.indexOf('const migration011Rollback = runLatestApplicationMigration("down");');
  assert.ok(migration014Check >= 0 && recoveryAssignment > migration014Check && protectedRollback > recoveryAssignment,
    "The recovery rollback scenario runs after migration 014 is confirmed and after an assignment is recorded.");

  const successfulDowns = source.slice(recoveryAssignment, protectedRollback)
    .match(/await runLatestApplicationMigration\("down"\);/g) ?? [];
  assert.equal(successfulDowns.length, 3,
    "From migration 014, the test must first roll back 014, 013 and 012; the following down then targets 011.");

  const guardedSequence = source.slice(protectedRollback, source.indexOf("const retainedRoleHistory", protectedRollback));
  assert.match(guardedSequence,
    /await assert\.rejects\([\s\S]*?migration011Rollback[\s\S]*?Cannot roll back migration 011 after a recovery Super Admin assignment has been recorded/);
  assert.match(guardedSequence, /latestMigration\.rows\[0\]\.name, \/\^011_backup_super_admin\$\//,
    "A rejected migration-011 rollback leaves migration 011 at the top of the ledger.");
  assert.match(guardedSequence, /recoveryAssignmentsAfterRollback\.rows, recoveryAssignmentsBeforeRollback\.rows/,
    "The integration check compares active founder/recovery assignment records across the refused rollback.");
  assert.match(guardedSequence, /recoveryEventsAfterRollback\.rows, recoveryEventsBeforeRollback\.rows/,
    "The integration check compares immutable Super Admin audit history across the refused rollback.");
  assert.match(guardedSequence, /migration011ProtectionSchema\.rows, \[\{[\s\S]*?assignment_columns: 2,[\s\S]*?protection_triggers: 3,[\s\S]*?slot_index: true,[\s\S]*?guard_functions: 3/,
    "The integration check verifies migration-011 protection objects survive the rejected rollback.");
  const restore014Block = guardedSequence.slice(0, guardedSequence.indexOf("const eventDataBeforeMigration"));
  assert.equal((restore014Block.match(/await runLatestApplicationMigration\("up"\);/g) ?? []).length, 3,
    "Before the event-migration checks, the test reapplies migrations 012–014 after the protected 011 rollback attempt.");
  const migration015DownAt = guardedSequence.indexOf('await runLatestApplicationMigration("down");');
  const post015DownBlock = guardedSequence.slice(migration015DownAt);
  assert.ok(migration015DownAt > guardedSequence.indexOf("const eventDataBeforeMigration"));
  assert.match(post015DownBlock, /migrationAfter015Down\.rows\[0\]\.name,"014_versioned_league_standings"/);
  assert.match(post015DownBlock, /const reappliedEventMigration[\s\S]*?name,"015_persisted_tournament_events"/);
  assert.match(post015DownBlock, /const practiceInvitationMigration[\s\S]*?name,"016_practice_invitations"/,
    "Migration 016 is applied only after the isolated Migration 015 ACL rollback and reapplication checks.");
});

test("integration covers a permitted migration-011 rollback before recovery history exists", async () => {
  const source = await readFile(new URL("./server.integration.test.js", import.meta.url), "utf8");
  const rollbackTo011 = source.indexOf('await runLatestApplicationMigration("down", 4);');
  const safeRollback = source.indexOf('await runLatestApplicationMigration("down");', rollbackTo011);
  const reapply011 = source.indexOf('await runLatestApplicationMigration("up");', safeRollback);
  const apply012 = source.indexOf('await runLatestApplicationMigration("up");', reapply011 + 1);
  assert.ok(rollbackTo011 >= 0 && safeRollback > rollbackTo011 && reapply011 > safeRollback && apply012 > reapply011);

  const safeSequence = source.slice(rollbackTo011, apply012);
  assert.match(safeSequence, /latestAfterPermitted011Rollback\.rows\[0\]\.name, "010_platform_roles"/);
  assert.match(safeSequence, /founderAfterPermittedRollback\.rows, \[\{ user_id: superAdminUserId \}\]/,
    "The founder role survives a permitted 011 downgrade.");
  assert.match(safeSequence, /founderEventAfterPermittedRollback\.rows, \[\{ action: "bootstrap", actor_user_id: null \}\]/,
    "The immutable bootstrap audit event survives a permitted 011 downgrade.");
  assert.match(safeSequence, /assignmentColumnsAfterPermittedRollback\.rows\[0\]\.count, 0/,
    "Migration-011-only classification columns are removed by the permitted downgrade.");
  assert.match(safeSequence, /latestAfterReapplying011\.rows\[0\]\.name, "011_backup_super_admin"/);
  assert.match(safeSequence, /founderAfterReapplying011\.rows, \[\{ user_id: superAdminUserId, assignment_type: "founder" \}\]/,
    "Reapplying 011 restores founder classification without duplicating the assignment.");
});

test("migration 012 protects immutable Super Admin-only test Practice Matches and excludes them from statistics", () => {
  const upCalls = [];
  testOnlyPracticeMatchesMigration.up(new Proxy({}, {
    get: (_target, operation) => (...args) => upCalls.push({ operation, args })
  }));
  assert.ok(upCalls.some(({ operation, args }) => operation === "addColumn" && args[0] === "matches"
    && args[1].test_only?.default === false && args[1].test_only?.notNull === true),
  "Existing matches default to normal, non-test history.");
  assert.ok(upCalls.some(({ operation, args }) => operation === "addConstraint"
    && args[0] === "matches" && args[1] === "matches_test_only_practice_only"
    && args[2].check.includes("match_type = 'practice'")));
  assert.ok(upCalls.some(({ operation, args }) => operation === "createIndex"
    && args[0] === "matches" && args[2].unique && args[2].where === "test_only"),
  "Test request keys are unique to prevent concurrent or repeated duplicate test creation.");
  const upSql = upCalls.filter(({ operation }) => operation === "sql").map(({ args }) => args[0]).join("\n");
  assert.match(upSql, /role = 'super_admin'/);
  assert.match(upSql, /matches_test_only_immutable/);
  assert.match(upSql, /m\.test_only = false/);
  assert.match(upSql, /JOIN matches m ON m\.id = mp\.match_id AND m\.test_only = false/);
  assert.doesNotMatch(upSql, /\bDROP\s+VIEW\b/i,
    "Migration 012 must not drop views, because that would discard existing ownership and grants.");
  for (const view of [
    "match_scoreboard",
    "match_player_statistics",
    "practice_player_statistics",
    "official_competitive_player_statistics"
  ]) {
    assert.match(upSql, new RegExp(`CREATE OR REPLACE VIEW ${view} AS`),
      `${view} must be replaced in place so the API role's SELECT permissions survive.`);
  }
  assert.match(upSql, /CREATE OR REPLACE VIEW match_scoreboard AS[\s\S]*m\.test_only/);

  const downCalls = [];
  testOnlyPracticeMatchesMigration.down(new Proxy({}, {
    get: (_target, operation) => (...args) => downCalls.push({ operation, args })
  }));
  const downSql = downCalls.filter(({ operation }) => operation === "sql").map(({ args }) => args[0]).join("\n");
  assert.match(downSql, /Cannot roll back migration 012 while test-only match records exist/,
    "Rollback must retain test match records and their audit history.");
  assert.match(downSql, /CREATE VIEW match_scoreboard AS/);
});

test("migration 013 adds Race-to without inventing targets for legacy formats", () => {
  const upCalls = [];
  raceToMatchFormatsMigration.up(new Proxy({}, {
    get: (_target, operation) => (...args) => upCalls.push({ operation, args })
  }));

  for (const table of ["league_match_format_templates", "match_format_snapshots"]) {
    const added = upCalls.find(({ operation, args }) => operation === "addColumn" && args[0] === table);
    assert.equal(added?.args[1].race_to?.type, "smallint");
    assert.equal(added.args[1].race_to?.notNull, undefined,
      "Legacy templates and snapshots remain NULL rather than receiving an invented target.");
    const range = upCalls.find(({ operation, args }) => operation === "addConstraint" && args[0] === table);
    assert.match(range.args[2].check, /race_to IS NULL OR race_to BETWEEN 1 AND 250/);
  }

  const sql = upCalls.filter(({ operation }) => operation === "sql").map(({ args }) => args[0]).join("\n");
  assert.match(sql, /New match formats require a Race-to target/);
  assert.match(sql, /match_format_race_frame_count/);
  assert.match(sql, /2 \* target - 1/);
  assert.match(sql, /Exactly one side must reach the configured Race-to target/);
  assert.match(sql, /A Race-to match can reopen only when no side has reached its target/);
  assert.match(sql, /coalesce\(current_setting\('breakdish\.allow_race_reopen', true\) = 'on', false\)/,
    "A missing transaction-local reopen flag is an explicit denial, not SQL NULL.");
  assert.match(sql, /CREATE OR REPLACE FUNCTION breakdish_auto_await_confirmation/);
  assert.match(sql, /CREATE OR REPLACE FUNCTION breakdish_resolve_dispute/);
  assert.match(sql, /New match formats require a Race-to target from 1 to 250 \(at most 499 possible frames\)/);
  assert.match(sql, /CREATE CONSTRAINT TRIGGER match_frames_final_race_winner[\s\S]*DEFERRABLE INITIALLY DEFERRED/);

  const downCalls = [];
  raceToMatchFormatsMigration.down(new Proxy({}, {
    get: (_target, operation) => (...args) => downCalls.push({ operation, args })
  }));
  const downSql = downCalls.filter(({ operation }) => operation === "sql").map(({ args }) => args[0]).join("\n");
  assert.match(downSql, /Cannot roll back Race-to migration 013 after Race-to formats or match snapshots have been created/);
  assert.match(downSql, /CREATE OR REPLACE FUNCTION breakdish_match_state_transition/);
});

test("migration 014 adds versioned, audited standings history without rewriting match records", () => {
  const originalRole = process.env.API_DATABASE_ROLE;
  const calls = [];
  try {
    process.env.API_DATABASE_ROLE = "breakdish_api_standings_test";
    versionedStandingsMigration.up(new Proxy({}, {
      get: (_target, operation) => (...args) => calls.push({ operation, args })
    }));
  } finally {
    if (originalRole === undefined) delete process.env.API_DATABASE_ROLE;
    else process.env.API_DATABASE_ROLE = originalRole;
  }

  const sql = calls.filter(({ operation }) => operation === "sql").map(({ args }) => args[0]).join("\n");
  for (const table of [
    "league_standings_rule_versions", "league_standings_rule_events", "league_standings_result_decisions"
  ]) assert.match(sql, new RegExp(`CREATE TABLE ${table}\\s*\\(`));
  assert.match(sql, /UNIQUE \(league_id, season_id, competition_type, version\)/);
  assert.match(sql, /FOREIGN KEY \(season_id, league_id\) REFERENCES seasons\(id, league_id\)/);
  assert.match(sql, /league_standings_rule_versions_validate/);
  assert.match(sql, /active' AND lm\.role IN \('owner', 'administrator'\)/);
  assert.match(sql, /league_standings_rule_versions_immutable/);
  assert.match(sql, /league_standings_rule_events_immutable/);
  assert.match(sql, /league_standings_result_decisions_immutable/);
  assert.match(sql, /BEFORE TRUNCATE ON league_standings_rule_versions/);
  assert.match(sql, /BEFORE TRUNCATE ON league_standings_rule_events/);
  assert.match(sql, /BEFORE TRUNCATE ON league_standings_result_decisions/);
  assert.match(sql, /CREATE TRIGGER league_standings_result_decisions_audit/);
  assert.match(sql, /NEW\.match_id, NEW\.decided_by, 'standings_result_decided'/);
  assert.match(sql, /SELECT \* INTO rule_row FROM league_standings_rule_versions\s+WHERE id = NEW\.rule_version_id;/,
    "Publication validation reads the immutable rule row without requiring UPDATE privilege.");
  assert.match(sql, /SELECT e\.id, e\.event_type INTO latest_version_id, latest_event_type\s+FROM league_standings_rule_events e\s+JOIN league_standings_rule_versions v ON v\.id = e\.rule_version_id/,
    "The publication trigger qualifies columns shared by both joined history tables.");
  assert.doesNotMatch(sql, /SELECT id, event_type INTO latest_version_id, latest_event_type/,
    "Publication trigger SQL must not leave the shared id column ambiguous.");
  assert.match(sql, /PERFORM 1 FROM seasons WHERE id = rule_row\.season_id AND league_id = rule_row\.league_id FOR UPDATE/,
    "Season-level serialization still orders rule publication against new rule versions.");
  assert.doesNotMatch(sql, /SELECT \* INTO rule_row FROM league_standings_rule_versions\s+WHERE id = NEW\.rule_version_id FOR UPDATE/,
    "The API's read/insert-only rule-version grant remains sufficient for publication validation.");
  assert.match(sql, /A Race-to fixture cannot receive a draw decision/);
  assert.doesNotMatch(sql, /\b(?:UPDATE|DELETE)\s+(?:matches|match_frames)\b/i,
    "The additive standings migration never rewrites match or frame history.");
  assert.match(sql, /GRANT SELECT, INSERT ON league_standings_rule_versions/);
  assert.doesNotMatch(sql, /GRANT [^;]* TO PUBLIC/i,
    "The migration never grants protected standings data to PUBLIC.");

  const downCalls = [];
  versionedStandingsMigration.down(new Proxy({}, {
    get: (_target, operation) => (...args) => downCalls.push({ operation, args })
  }));
  const downSql = downCalls.filter(({ operation }) => operation === "sql").map(({ args }) => args[0]).join("\n");
  assert.match(downSql, /Cannot roll back standings migration after configuration, publication or decision history exists/);
  assert.match(downSql, /DROP TRIGGER league_standings_result_decisions_no_truncate/);
});

test("migration 014 parenthesizes the CASE condition at the reported PostgreSQL syntax-error position", () => {
  const originalRole = process.env.API_DATABASE_ROLE;
  let emittedSql;
  try {
    delete process.env.API_DATABASE_ROLE;
    const builder = new MigrationBuilder({ query: async () => undefined }, [], false, {
      debug() {}, info() {}, warn() {}
    });
    versionedStandingsMigration.up(builder);
    emittedSql = builder.getSqlSteps();
  } finally {
    if (originalRole === undefined) delete process.env.API_DATABASE_ROLE;
    else process.env.API_DATABASE_ROLE = originalRole;
  }

  assert.ok(emittedSql.length > 0);
  assert.ok(emittedSql.every((statement) => typeof statement === "string"));
  const statement = emittedSql.find((step) => step.includes("CREATE FUNCTION breakdish_validate_standings_rule_version"));
  assert.ok(statement, "the exact submitted DDL/function statement is captured");
  assert.equal([...statement].length, 13_472,
    "the corrected submitted DDL includes the CASE fix, least-privilege trigger read and qualified history columns");
  assert.match(statement,
    /IF \(CASE WHEN jsonb_typeof\(NEW\.tie_breakers\) = 'array' THEN[\s\S]*?ELSE true END\) THEN/,
    "the CASE expression is parenthesized so PL/pgSQL does not treat its THEN as the IF terminator");
  assert.doesNotMatch(statement, /\bIF\s+CASE\b/i,
    "migration 014 must not leave an ambiguous unparenthesized CASE directly after IF");

  const reconstructedFailingSql = statement
    .replace("IF (CASE WHEN jsonb_typeof(NEW.tie_breakers) = 'array' THEN", "IF CASE WHEN jsonb_typeof(NEW.tie_breakers) = 'array' THEN")
    .replace("ELSE true END) THEN", "ELSE true END THEN");
  assert.equal([...reconstructedFailingSql].length, 13_470,
    "reconstructing the pre-CASE-fix statement accounts for the separate trigger corrections");
  assert.equal(reconstructedFailingSql[4_806], " ",
    "one-based PostgreSQL position 4807 lands at the CASE's inner THEN in the reconstructed submitted statement");
  assert.equal(reconstructedFailingSql.slice(4_806, 4_811), " THEN");
  const failingConditionIndex = reconstructedFailingSql.indexOf("IF CASE WHEN jsonb_typeof(NEW.tie_breakers)");
  assert.ok(failingConditionIndex > 0);
  assert.match(reconstructedFailingSql.slice(failingConditionIndex, failingConditionIndex + 110),
    /IF CASE WHEN jsonb_typeof\(NEW\.tie_breakers\) = 'array' THEN/);

  for (const [name, migration] of [
    ["013", raceToMatchFormatsMigration],
    ["014", versionedStandingsMigration],
    ["015", persistedTournamentEventsMigration],
    ["016", practiceInvitationsMigration]
  ]) {
    const migrationSql = captureSqlStatements(migration, "up");
    assert.doesNotMatch(migrationSql, /\bIF\s+CASE\b/i,
      `migration ${name} must parenthesize CASE expressions used as IF conditions`);
  }
});

test("Migration 016 requires a consumed, audited invitation for every new ordinary Practice Match", () => {
  const originalRole = process.env.API_DATABASE_ROLE;
  const calls = [];
  try {
    process.env.API_DATABASE_ROLE = "breakdish_api_practice_test";
    practiceInvitationsMigration.up(new Proxy({}, {
      get: (_target, operation) => (...args) => calls.push({ operation, args })
    }));
  } finally {
    if (originalRole === undefined) delete process.env.API_DATABASE_ROLE;
    else process.env.API_DATABASE_ROLE = originalRole;
  }
  const sql = calls.filter(({ operation }) => operation === "sql").map(({ args }) => args[0]).join("\n");
  assert.match(sql, /token_digest bytea NOT NULL UNIQUE CHECK \(octet_length\(token_digest\) = 32\)/);
  assert.match(sql, /CHECK \(jsonb_array_length\(frames\) = \(2 \* race_to - 1\)\)/);
  const practiceMatchGuardStart = sql.indexOf("CREATE FUNCTION breakdish_guard_practice_match_invitation()");
  const practiceMatchGuardEnd = sql.indexOf("REVOKE ALL ON FUNCTION breakdish_guard_practice_match_invitation()", practiceMatchGuardStart);
  const practiceMatchGuard = sql.slice(practiceMatchGuardStart, practiceMatchGuardEnd);
  assert.match(practiceMatchGuard, /IF NEW\.match_type <> 'practice' OR NEW\.test_only/);
  assert.match(practiceMatchGuard, /NEW\.practice_invitation_id IS NULL/,
    "Only new ordinary Practice matches require a valid invitation link; other match categories remain on their existing path.");
  assert.match(sql, /CREATE TRIGGER matches_practice_invitation_guard[\s\S]*?EXECUTE FUNCTION breakdish_guard_practice_match_invitation/);
  assert.match(sql, /CREATE CONSTRAINT TRIGGER matches_practice_invitation_consistency/);
  assert.match(sql, /CREATE CONSTRAINT TRIGGER practice_invitations_transition_audited/);
  assert.match(sql, /CREATE TRIGGER practice_invitation_events_append_only/);
  assert.match(sql, /BEFORE TRUNCATE ON practice_invitation_events/);
  assert.match(sql, /NEW\.claimant_user_id IS DISTINCT FROM OLD\.claimant_user_id[\s\S]*?practice_invitation_claimant_immutable/);
  assert.match(sql, /Only the creator can confirm the accepted Practice invitation/);
  assert.match(sql, /The invitation can only be consumed by its linked private Practice Match/);
  for (const timestamp of ["accepted_at", "declined_at", "cancelled_at", "expired_at", "consumed_at"]) {
    assert.match(sql, new RegExp(`NEW\\.${timestamp} := clock_timestamp\\(\\)`),
      `The database trigger assigns ${timestamp} from its own clock during the corresponding transition.`);
    assert.doesNotMatch(sql, new RegExp(`NEW\\.${timestamp} IS NULL`),
      `Callers are not required to pre-supply ${timestamp} before the trigger can assign it.`);
  }
  assert.match(sql, /GRANT INSERT \(creator_user_id, token_digest, format_name, race_to, frames\)/);
  assert.match(sql, /GRANT INSERT \(practice_invitation_id\) ON matches/,
    "The API role gets only the new link column required by the existing Match Engine insert.");
  assert.match(sql, /GRANT UPDATE \(claimant_user_id, status, match_id\)/);
  assert.doesNotMatch(sql, /GRANT EXECUTE ON FUNCTION breakdish_record_practice_invitation_event/);
  const downCalls = [];
  practiceInvitationsMigration.down(new Proxy({}, {
    get: (_target, operation) => (...args) => downCalls.push({ operation, args })
  }));
  const downSql = downCalls.filter(({ operation }) => operation === "sql").map(({ args }) => args[0]).join("\n");
  assert.match(downSql, /Cannot roll back migration 016 while Practice invitation history or linked matches exist/);
  assert.match(sql, /WHEN 'expired' THEN 'expired'/,
    "Invitation expiry transitions produce the append-only audit event through the database trigger.");
  assert.doesNotMatch(downSql, /DROP TABLE IF EXISTS practice_invitations CASCADE/);
});

test("Tournament/Flyer persistence migration is additive, private by default and event-scoped", () => {
  const upCalls=[];
  const originalRole = process.env.API_DATABASE_ROLE;
  try {
    process.env.API_DATABASE_ROLE = "breakdish_api_event_test";
    persistedTournamentEventsMigration.up(new Proxy({}, { get: (_target,operation) => (...args)=>upCalls.push({operation,args}) }));
  } finally {
    if (originalRole === undefined) delete process.env.API_DATABASE_ROLE;
    else process.env.API_DATABASE_ROLE = originalRole;
  }
  const sql=upCalls.filter(({operation})=>operation==="sql").map(({args})=>args[0]).join("\n");
  assert.match(sql,/CREATE TABLE public\.breakdish_migration_015_acl_snapshot/,
    "Migration 015 stores a pre-change privilege snapshot in a migration-owned table.");
  assert.match(sql,/aclexplode\(COALESCE\(c\.relacl, acldefault\('r', c\.relowner\)\)\)/,
    "The snapshot records effective relation ACL entries rather than relying on null ACL storage.");
  assert.match(sql,/x\.grantor::text, x\.grantee::text,[\s\S]*?x\.is_grantable/,
    "The privilege snapshot retains grantor identity and grant-option state.");
  assert.match(sql,/SET after_acl_state = current_acl_state/,
    "The migration records the exact post-grant state for fail-closed rollback comparison.");
  assert.match(sql,/Migration 015 observed an unrelated or over-privileged ACL change/,
    "The UP operation aborts if the recorded ACL delta exceeds the API grants it intentionally adds.");
  assert.match(sql,/Migration 015 ACL snapshot must remain inaccessible to the API_DATABASE_ROLE/);
  for(const table of ["tournament_event_assignments","tournament_event_audit","tournament_event_teams","tournament_event_team_members","tournament_event_draws","tournament_event_draw_entries","tournament_event_draw_fixtures","tournament_event_draw_events","venues","venue_tables","venue_verification_events","venue_table_events","tournament_event_venues","tournament_table_assignments"]){
    assert.match(sql,new RegExp(`CREATE TABLE ${table}\\s*\\(`),`${table} is prepared as an additive table`);
  }
  assert.match(sql,/publication_status varchar\(16\) NOT NULL DEFAULT 'unpublished'/);
  assert.match(sql,/SET registration_status = CASE WHEN status = 'registration_open' THEN 'open' ELSE 'closed' END/);
  assert.match(sql,/NEW\.publication_status := 'unpublished'/);
  assert.match(sql,/NEW\.registration_status := 'closed'/);
  assert.match(sql,/publication_status IS DISTINCT FROM OLD\.publication_status AND[\s\S]*?manage_publication/);
  assert.match(sql,/registration_status IS DISTINCT FROM OLD\.registration_status AND[\s\S]*?manage_entries/);
  assert.match(sql,/status IS DISTINCT FROM OLD\.status\)[\s\S]*?manage_event/);
  assert.match(sql,/tournament_event_draw_required/);
  assert.match(sql,/tournament_table_overlap/);
  assert.match(sql,/tournament_table_assignments_one_active_fixture/);
  assert.match(sql,/Only a Super Admin can make an audited decision on an unchanged pending venue suggestion/);
  assert.match(sql,/tournament_event_team_member_one_active_event/);
  assert.match(sql,/NEW\.action='participant_added'[\s\S]*?ep\.added_by=actor_id[\s\S]*?manage_entries/,
    "A registering player may add a Doubles partner while confirmation changes remain self-authorized.");
  assert.match(sql,/NEW\.action='participant_confirmation_changed'[\s\S]*?ep\.user_id=actor_id/);
  assert.match(sql,/status<>'draft'/);
  assert.match(sql,/competition_format IN \([\s\S]*?'single_elimination','round_robin','double_round_robin'\s*\)/);
  assert.doesNotMatch(sql,/competition_format IN \([\s\S]*?group_stage_knockout/,
    "Unimplemented Group Stage + Knockout cannot be inserted through direct database writes.");
  assert.match(sql,/competition_entries.*status='approved'/s);
  assert.match(sql,/FOREIGN KEY \(supersedes_draw_id,event_id\)/);
  assert.match(sql,/FOREIGN KEY \(origin_fixture_id,draw_id\) REFERENCES tournament_event_draw_fixtures\(id,draw_id\)/,
    "The historical Plate-entry origin remains linked to its source fixture in the UP schema.");
  assert.match(sql,/BEFORE TRUNCATE ON tournament_event_audit/);
  assert.match(sql,/REVOKE ALL ON FUNCTION breakdish_event_has_permission\(uuid,text,text\) FROM PUBLIC/);
  assert.match(sql,/GRANT SELECT, INSERT, UPDATE ON tournament_events, tournament_event_assignments[\s\S]*?tournament_event_team_members[\s\S]*?TO "breakdish_api_event_test"/,
    "A separately configured API runtime role receives the event and roster privileges used by the persisted APIs.");
  assert.match(sql,/GRANT SELECT \(user_id,role\) ON platform_roles/);
  assert.match(sql,/GRANT SELECT \(id,tournament_event_id,status,scheduled_at\) ON matches/);
  assert.match(sql,/FROM matches WHERE id=NEW\.match_id FOR SHARE/,
    "Table assignment validation locks a fixture without requiring UPDATE on canonical match records.");
  assert.match(sql,/GRANT USAGE, SELECT ON SEQUENCE tournament_event_audit_id_seq[\s\S]*?TO "breakdish_api_event_test"/);
  assert.match(sql,/IF TG_OP='UPDATE' THEN[\s\S]*?RETURN NEW;[\s\S]*?SELECT tournament_event_id,status,scheduled_at INTO match_event,match_status,match_scheduled_at\s+FROM matches WHERE id=NEW\.match_id FOR SHARE/,
    "An authorised release preserves reserved identity and does not revalidate a started fixture as a new booking.");
  assert.doesNotMatch(sql,/GRANT [^;]* TO PUBLIC/i);
  assert.doesNotMatch(sql,/\b(?:UPDATE|DELETE)\s+(?:matches|match_frames)\b/i,
    "The migration never rewrites existing match or frame records.");

  const plpgsqlBodies=[...sql.matchAll(/CREATE(?: OR REPLACE)? FUNCTION\b[\s\S]*?AS \$\$([\s\S]*?)\$\$(?:\s+LANGUAGE\s+plpgsql)?\s*;/gi)];
  assert.ok(plpgsqlBodies.length>=20,"The migration's PL/pgSQL functions are included in the static syntax contract.");
  for(const [,body] of plpgsqlBodies){
    if(/\bBEGIN\b/i.test(body)&&/\bDECLARE\b/i.test(body)){
      assert.equal([...body.matchAll(/^\s*DECLARE\b/gim)].length,1,
        "Each PL/pgSQL body uses one DECLARE section for all local variables.");
    }
  }

  const downCalls=[];
  persistedTournamentEventsMigration.down(new Proxy({}, { get: (_target,operation)=>(...args)=>downCalls.push({operation,args}) }));
  const downSql=downCalls.filter(({operation})=>operation==="sql").map(({args})=>args[0]).join("\n");
  assert.match(downSql,/current_acl_state IS DISTINCT FROM saved_snapshot\.after_acl_state/,
    "Rollback stops if affected ACLs or object identities changed after migration 015.");
  assert.match(downSql,/current_acl_state IS DISTINCT FROM saved_snapshot\.before_acl_state/,
    "Rollback verifies exact restoration of the pre-migration relation and column ACL state.");
  assert.match(downSql,/pg_has_role\(session_role_oid,grantor_oid,'SET'\)/,
    "Rollback verifies it can act as each original PostgreSQL grantor before changing any ACL.");
  assert.match(downSql,/REVOKE %s \(%I\) ON TABLE %I\.%I FROM %I/,
    "Column grants are restored at their original column scope.");
  assert.match(downSql,/REVOKE %s ON TABLE %I\.%I FROM %I/,
    "Relation grants are restored at their original table scope.");
  assert.match(downSql,/Migration 015 privilege snapshot is missing or incomplete/);
  assert.match(downSql,/Migration 015 privilege snapshot contains a non-migration or grant-option ACL change/);
  assert.doesNotMatch(downSql,/REVOKE\s+ALL|\bCASCADE\b/i,
    "Rollback never broadly revokes unrelated privileges or cascades into grants outside migration 015.");
  assert.doesNotMatch(`${sql}\n${downSql}`,/GRANT\s+[^;]*\bON\s+SCHEMA\b|ALTER\s+DEFAULT\s+PRIVILEGES/i,
    "Migration 015 does not change schema ACLs or default privileges that would need separate snapshots.");
  assert.match(downSql,/Cannot roll back persisted Tournament\/Flyer event history/);
  assert.match(downSql,/competition_entry_participants WHERE tournament_event_id IS NOT NULL/);
  assert.match(downSql,/CREATE OR REPLACE FUNCTION breakdish_entry_status_history/);
  assert.match(downSql,/DROP CONSTRAINT tournament_events_registration_deadline_order/);
  assert.match(downSql,/DROP INDEX tournament_table_assignments_one_active_fixture/);
  assert.doesNotMatch(downSql,/DROP\s+CASCADE/i,
    "Rollback removes known dependencies explicitly instead of cascading through unknown objects.");
  const ownedEventTables = [
    "tournament_event_assignments", "tournament_event_audit", "tournament_event_teams",
    "tournament_event_team_members", "tournament_event_draws", "tournament_event_draw_entries",
    "tournament_event_draw_fixtures", "tournament_event_draw_events", "venues", "venue_tables",
    "venue_verification_events", "venue_table_events", "tournament_event_venues",
    "tournament_table_assignments", "breakdish_migration_015_acl_snapshot"
  ].sort();
  const droppedTables = [...downSql.matchAll(/^\s*DROP TABLE (?:public\.)?([a-z0-9_]+);/gim)]
    .map(([, table]) => table.toLowerCase()).sort();
  assert.deepEqual(droppedTables, ownedEventTables,
    "Rollback drops exactly the tables owned by migration 015 and no pre-existing application tables.");
  const dropPosition = (table) => {
    const match = new RegExp(`DROP TABLE ${table};`, "i").exec(downSql);
    assert.ok(match, `Migration 015 DOWN drops owned table ${table}.`);
    return match.index;
  };
  const dependentBeforeReferenced = [
    ["tournament_table_assignments", "tournament_event_venues"],
    ["tournament_table_assignments", "venue_tables"],
    ["tournament_table_assignments", "venues"],
    ["tournament_event_venues", "venues"],
    ["venue_table_events", "venue_tables"],
    ["venue_tables", "venues"],
    ["venue_verification_events", "venues"],
    ["tournament_event_draw_events", "tournament_event_draws"],
    ["tournament_event_draw_entries", "tournament_event_draw_fixtures"],
    ["tournament_event_draw_entries", "tournament_event_draws"],
    ["tournament_event_draw_fixtures", "tournament_event_draws"],
    ["tournament_event_team_members", "tournament_event_teams"]
  ];
  for (const [dependent, referenced] of dependentBeforeReferenced) {
    assert.ok(dropPosition(dependent) < dropPosition(referenced),
      `${dependent} is removed before referenced table ${referenced}.`);
  }
  assert.match(downSql,/Cannot roll back persisted Tournament\/Flyer event history/);
  assert.match(downSql,/EXISTS \(SELECT 1 FROM tournament_event_draw_entries\)/);
  assert.match(downSql,/EXISTS \(SELECT 1 FROM tournament_event_draw_fixtures\)/);
  assert.match(downSql,/EXISTS \(SELECT 1 FROM tournament_event_draw_events\)/);
  assert.doesNotMatch(downSql,/DROP TABLE (?:matches|match_frames|match_audit_events|breakdish_app_migrations);/i,
    "Rollback retains unrelated match history and the migration ledger.");
  assert.ok(downSql.indexOf("DROP COLUMN entry_label, DROP COLUMN event_team_id, DROP COLUMN event_entry_type") <
    dropPosition("tournament_event_teams"),
    "Existing competition-entry links are removed before their new event-team target table.");
  assert.ok(downSql.indexOf("DROP COLUMN confirmed_at, DROP COLUMN confirmed_by") <
    downSql.indexOf("DROP COLUMN event_kind, DROP COLUMN competition_type"),
    "Existing participant references are removed before tournament-event columns are rolled back.");
});

test("Migration 015 snapshots absent column ACLs without passing empty arrays to aclexplode", () => {
  for (const direction of ["up", "down"]) {
    const sql = captureSqlStatements(persistedTournamentEventsMigration, direction);
    assert.match(sql,
      /'acl', CASE\s+WHEN a\.attacl IS NULL OR cardinality\(a\.attacl\) = 0 THEN '\[\]'::jsonb\s+ELSE COALESCE\(\([\s\S]*?FROM aclexplode\(a\.attacl\) AS x[\s\S]*?\), '\[\]'::jsonb\)\s+END/,
      `Migration 015 ${direction} serializes absent column ACLs as an empty JSON list and expands only non-empty ACLs.`);
    assert.doesNotMatch(sql,
      /aclexplode\(\s*COALESCE\(a\.attacl,\s*ARRAY\[\]::aclitem\[\]\)\s*\)/,
      `Migration 015 ${direction} does not pass a zero-dimensional empty array to aclexplode.`);
    assert.equal((sql.match(/FROM aclexplode\(a\.attacl\) AS x/g) || []).length, 2,
      `Migration 015 ${direction} applies the guarded ACL snapshot at both comparison points.`);
  }
  assert.doesNotMatch(captureSqlStatements(raceToMatchFormatsMigration, "up"), /\baclexplode\s*\(/i);
  assert.doesNotMatch(captureSqlStatements(versionedStandingsMigration, "up"), /\baclexplode\s*\(/i);
});

test("Tournament/Flyer migration rejects an unsafe API_DATABASE_ROLE before emitting SQL",()=>{
  const originalRole=process.env.API_DATABASE_ROLE;
  const calls=[];
  try{
    process.env.API_DATABASE_ROLE='api_role"; DROP TABLE tournament_events; --';
    assert.throws(()=>persistedTournamentEventsMigration.up(new Proxy({}, {
      get:(_target,operation)=>(...args)=>calls.push({operation,args})
    })),/API_DATABASE_ROLE must be a PostgreSQL role identifier/);
    assert.deepEqual(calls,[],"Unsafe role configuration is rejected before any migration SQL is emitted.");
  }finally{
    if(originalRole===undefined) delete process.env.API_DATABASE_ROLE;
    else process.env.API_DATABASE_ROLE=originalRole;
  }
});

test("Migration 023 permits only an audited one-time match link on an immutable confirmed fixture",()=>{
  const originalRole=process.env.API_DATABASE_ROLE;
  process.env.API_DATABASE_ROLE="breakdish_api_migration_syntax_test";
  let up="";
  let down="";
  try {
    up=captureSqlStatements(eventFixtureMatchLinkMigration,"up");
    down=captureSqlStatements(eventFixtureMatchLinkMigration,"down");
  } finally {
    if(originalRole===undefined) delete process.env.API_DATABASE_ROLE;
    else process.env.API_DATABASE_ROLE=originalRole;
  }
  assert.match(up,/fixture_relation_owner IS DISTINCT FROM current_role_oid OR immutable_function_owner IS DISTINCT FROM current_role_oid/,
    "The migration requires ownership of the existing fixture table and immutable-history guard unless run by a superuser.");
  assert.match(up,/OLD\.match_id IS NULL AND NEW\.match_id IS NOT NULL/,
    "A fixture can be linked once and cannot be unlinked or replaced.");
  assert.match(up,/\(to_jsonb\(NEW\)-'match_id'\)=\(to_jsonb\(OLD\)-'match_id'\)/,
    "Every original immutable draw field is preserved when the match link is added.");
  assert.match(up,/WHERE id=NEW\.draw_id AND status='confirmed'[\s\S]*?breakdish_event_has_permission\(fixture_event_id,actor_id,'manage_draw'\)[\s\S]*?match_row\.match_type='tournament_flyer'[\s\S]*?match_row\.status='scheduled'/,
    "The linked match must be scheduled, event-scoped, and attached to a confirmed draw by a draw-authorized actor.");
  assert.match(up,/CREATE TABLE public\.tournament_event_fixture_match_events[\s\S]*?UNIQUE \(fixture_id\)[\s\S]*?FOREIGN KEY \(fixture_id,draw_id\)/,
    "The immutable fixture link receives one append-only record scoped to its unique fixture and matching draw.");
  assert.match(up,/match_id uuid NOT NULL UNIQUE REFERENCES public\.matches\(id\)/,
    "A saved match can be linked to no more than one fixture.");
  assert.match(up,/REVOKE ALL ON TABLE public\.tournament_event_fixture_match_events FROM [\s\S]*?GRANT SELECT, INSERT ON TABLE public\.tournament_event_fixture_match_events/,
    "The runtime role receives only read/append access to linkage history.");
  assert.match(up,/has_table_privilege\(api_role_oid,'public\.tournament_event_fixture_match_events','UPDATE'\)[\s\S]*?has_table_privilege\(api_role_oid,'public\.tournament_event_fixture_match_events','DELETE'\)/,
    "Effective runtime update and delete permissions are checked after grants.");
  assert.match(down,/Migration 023 is forward-only/);
  assert.doesNotMatch(down,/\b(?:ALTER|CREATE|DROP|GRANT|REVOKE)\s+(?:TABLE|COLUMN|FUNCTION|TRIGGER|ROLE|INDEX|VIEW|SEQUENCE|SCHEMA|INSERT|UPDATE|DELETE|EXECUTE|ALL)\b/i);
});

test("Migration 023 refuses missing or unsafe API runtime role configuration before SQL emission",()=>{
  const originalRole=process.env.API_DATABASE_ROLE;
  const calls=[];
  try {
    delete process.env.API_DATABASE_ROLE;
    assert.throws(()=>eventFixtureMatchLinkMigration.up(new Proxy({}, {
      get:(_target,operation)=>(...args)=>calls.push({operation,args})
    })),/API_DATABASE_ROLE is required/);
    process.env.API_DATABASE_ROLE='api_role"; DROP TABLE tournament_events; --';
    assert.throws(()=>eventFixtureMatchLinkMigration.up(new Proxy({}, {
      get:(_target,operation)=>(...args)=>calls.push({operation,args})
    })),/API_DATABASE_ROLE must be a PostgreSQL role identifier/);
    assert.deepEqual(calls,[]);
  } finally {
    if(originalRole===undefined) delete process.env.API_DATABASE_ROLE;
    else process.env.API_DATABASE_ROLE=originalRole;
  }
});

test("Migration 024 releases only an authorized completed event match table and preserves event audit guards",()=>{
  const up=captureSqlStatements(eventTableAutoReleaseMigration,"up");
  const down=captureSqlStatements(eventTableAutoReleaseMigration,"down");
  assert.match(up,/024_event_table_release_preflight[\s\S]*?assignment_trigger_count<>1 OR event_audit_trigger_count<>1/);
  assert.match(up,/assignment_function_is_definer IS DISTINCT FROM false OR event_audit_function_is_definer IS DISTINCT FROM false/,
    "The migration will only replace invoker trigger functions.");
  assert.match(up,/function_row\.proowner IS DISTINCT FROM current_role_oid/,
    "A non-superuser migration executor must own both replaced functions.");
  assert.match(up,/CREATE OR REPLACE FUNCTION public\.breakdish_validate_tournament_table_assignment\(\)[\s\S]*?SET search_path=pg_catalog,public,pg_temp/);
  assert.match(up,/current_setting\('breakdish\.automatic_match_table_release',true\)='on'[\s\S]*?current_setting\('breakdish\.audit_action',true\)='match_finalized'/,
    "Automatic release requires both transaction-local finalization markers.");
  assert.match(up,/match_row\.match_type='tournament_flyer' AND match_row\.status='completed'[\s\S]*?scoreboard_row\.winner_side IN \(1,2\)/,
    "The fixture must already be a completed event match with a persisted winner.");
  assert.match(up,/event_row\.id=OLD\.event_id AND event_row\.created_by=actor_id[\s\S]*?participant_row\.user_id=actor_id[\s\S]*?permissions -> 'manage_disputes' = 'true'::jsonb/,
    "Database release authority matches the existing event finalizer: event creator, participant or active dispute manager.");
  assert.match(up,/public\.breakdish_event_has_permission\(NEW\.event_id,actor_id,'manage_tables'\)/,
    "Ordinary manual assignments and releases continue to require event-scoped table authority.");
  assert.match(up,/FROM public\.matches WHERE id=NEW\.match_id FOR SHARE/,
    "New reservations preserve the existing saved-match row lock.");
  assert.match(up,/OLD\.status<>'reserved' OR NEW\.status<>'released'[\s\S]*?NEW\.release_reason IS NULL[\s\S]*?RETURN NEW;/);
  assert.match(up,/access_granted[\s\S]*?assignment\.granted_by=actor_id[\s\S]*?assignment\.revoked_by=actor_id/,
    "The Migration 022 owner/Super Admin appointment and revocation audit checks remain intact.");
  assert.match(up,/CREATE OR REPLACE FUNCTION public\.breakdish_validate_tournament_event_audit\(\)[\s\S]*?SET search_path=pg_catalog,public,pg_temp/);
  assert.match(up,/Migration 024 could not verify the guarded automatic-release trigger boundary/);
  assert.doesNotMatch(up,/GRANT\s+[^;]*\b(?:INSERT|UPDATE|DELETE|ALL)\b[^;]*\b(?:tournament_event_audit|tournament_table_assignments)\b/i,
    "Migration 024 does not widen runtime table or audit privileges.");
  assert.match(down,/Migration 024 is forward-only/);
  assert.doesNotMatch(down,/\b(?:ALTER|CREATE|DROP|GRANT|REVOKE)\s+(?:TABLE|COLUMN|FUNCTION|TRIGGER|ROLE|INDEX|VIEW|SEQUENCE|SCHEMA|INSERT|UPDATE|DELETE|EXECUTE|ALL)\b/i);
});

test("Migration 025 adds a private, reasoned queue with append-only audit and bounded runtime grants",()=>{
  const up=captureSqlStatements(persistedEventMatchQueueMigration,"up");
  const down=captureSqlStatements(persistedEventMatchQueueMigration,"down");
  assert.match(up,/025_event_queue_preflight/);
  assert.match(up,/api_is_superuser IS DISTINCT FROM false OR api_oid=executor_oid/);
  assert.match(up,/audit_function_is_definer IS DISTINCT FROM false/);
  assert.match(up,/CREATE TABLE public\.tournament_event_match_queue/);
  assert.match(up,/priority BETWEEN 1 AND 1000/);
  assert.match(up,/status IN \('queued','promoted','cancelled'\)/);
  assert.match(up,/tournament_event_match_queue_one_active/);
  assert.match(up,/tournament_event_match_queue_order/);
  assert.match(up,/requested_ends_at > requested_starts_at/);
  assert.match(up,/CREATE TABLE public\.tournament_event_match_queue_audit/);
  assert.match(up,/CREATE FUNCTION public\.breakdish_guard_tournament_event_match_queue\(\)[\s\S]*?SET search_path=pg_catalog,public,pg_temp/);
  assert.match(up,/CREATE FUNCTION public\.breakdish_audit_tournament_event_match_queue\(\)[\s\S]*?SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp/,
    "Only the hardened migration-owned trigger writer can append queue audit rows; the runtime role cannot forge audit history directly.");
  assert.match(up,/audit_writer_owner IS DISTINCT FROM current_role_oid/);
  assert.match(up,/breakdish_event_has_permission\(NEW\.event_id,actor_id,'manage_tables'\)/);
  assert.match(up,/draw_row\.status='confirmed'[\s\S]*?draw_row\.draw_kind IN \('main','plate'\)/);
  assert.match(up,/Only a confirmed, saved, unstarted event fixture can enter the table queue/);
  assert.match(up,/Only a queue entry can only|A queue entry can only change priority or move once to a terminal state/);
  assert.match(up,/status='reserved'[\s\S]*?starts_at=NEW\.requested_starts_at AND assignment_row\.ends_at=NEW\.requested_ends_at/);
  assert.match(up,/CREATE TRIGGER tournament_event_match_queue_audit_no_truncate/);
  assert.match(up,/REVOKE ALL ON public\.tournament_event_match_queue,public\.tournament_event_match_queue_audit FROM PUBLIC/);
  assert.match(up,/REVOKE ALL ON public\.tournament_event_match_queue,public\.tournament_event_match_queue_audit FROM "breakdish_api_migration_syntax_test"/,
    "Default privileges or pre-existing role grants cannot leave the API with inherited direct audit access.");
  assert.match(up,/GRANT SELECT,INSERT,UPDATE ON public\.tournament_event_match_queue TO/);
  assert.match(up,/GRANT SELECT ON public\.tournament_event_match_queue_audit TO/);
  assert.match(up,/has_table_privilege\(api_oid,'public\.tournament_event_match_queue_audit','INSERT'\)/);
  assert.match(up,/has_any_column_privilege\(api_oid,'public\.tournament_event_match_queue_audit','INSERT'\)/,
    "The postflight rejects column-level audit INSERT grants that table-level checks alone miss.");
  assert.match(up,/acl\.grantee IN \(0,api_oid\)[\s\S]*?acl\.privilege_type IN \('INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER'\)/,
    "The postflight checks PUBLIC and direct API grants on the audit relation.");
  assert.match(up,/has_table_privilege\(api_oid,'public\.tournament_event_match_queue','DELETE'\)/);
  assert.match(up,/has_table_privilege\(api_oid,'public\.tournament_event_match_queue_audit','UPDATE'\)/);
  assert.match(up,/has_sequence_privilege\(api_oid,'public\.tournament_event_match_queue_audit_id_seq','USAGE'\)/);
  assert.match(down,/Migration 025 is forward-only/);
  assert.doesNotMatch(down,/\b(?:ALTER|CREATE|DROP|GRANT|REVOKE)\s+(?:TABLE|COLUMN|FUNCTION|TRIGGER|ROLE|INDEX|VIEW|SEQUENCE|SCHEMA|INSERT|UPDATE|DELETE|EXECUTE|ALL)\b/i);
});

test("Migration 025 refuses missing or unsafe API runtime role configuration before emitting SQL",()=>{
  const originalRole=process.env.API_DATABASE_ROLE;
  const calls=[];
  try {
    delete process.env.API_DATABASE_ROLE;
    assert.throws(()=>persistedEventMatchQueueMigration.up(new Proxy({}, {
      get:(_target,operation)=>(...args)=>calls.push({operation,args})
    })),/API_DATABASE_ROLE is required/);
    process.env.API_DATABASE_ROLE='api_role"; DROP TABLE tournament_events; --';
    assert.throws(()=>persistedEventMatchQueueMigration.up(new Proxy({}, {
      get:(_target,operation)=>(...args)=>calls.push({operation,args})
    })),/API_DATABASE_ROLE must be a PostgreSQL role identifier/);
    assert.deepEqual(calls,[]);
  } finally {
    if(originalRole===undefined) delete process.env.API_DATABASE_ROLE;
    else process.env.API_DATABASE_ROLE=originalRole;
  }
});

test("Tournament/Flyer integration applies migration 015 before public listing and verifies ACL rollback", async () => {
  const integration = await readFile(new URL("./server.integration.test.js", import.meta.url), "utf8");
  const migrationApplied = integration.indexOf(
    'assert.equal(persistedEventMigration.rows[0].name,"015_persisted_tournament_events")'
  );
  const firstPublicListing = integration.indexOf('fetchFromSite("/api/tournaments")');
  assert.ok(migrationApplied >= 0 && firstPublicListing > migrationApplied,
    "The migration ledger check precedes the first migration-015-dependent public event listing.");
  assert.match(integration,/Anonymous visitors can query the public event projection/);
  assert.match(integration,/A draft event is not exposed in the public projection/);
  assert.match(integration,/Migration 015 DOWN refuses an ACL changed after its snapshot/,
    "The integration suite verifies fail-closed rollback after unexpected ACL drift.");
  assert.match(integration,/Migration 015 DOWN removes only its own grants and preserves prior grants and grant options/,
    "The integration suite verifies a clean ACL round-trip before creating event data.");
  const driftGrant = integration.indexOf("GRANT DELETE ON public.matches", migrationApplied);
  const rejectedDown = integration.indexOf('assert.rejects(runLatestApplicationMigration("down")', driftGrant);
  const driftRevoke = integration.indexOf("REVOKE DELETE ON public.matches", rejectedDown);
  const cleanDown = integration.indexOf('await runLatestApplicationMigration("down");', driftRevoke);
  const cleanAclAssertion = integration.indexOf("Migration 015 DOWN removes only its own grants and preserves prior grants and grant options", cleanDown);
  const reapply = integration.indexOf('await runLatestApplicationMigration("up");', cleanAclAssertion);
  const reapplyAssertion = integration.indexOf("Migration 015 is reapplied after its empty-schema rollback regression", reapply);
  assert.ok(driftGrant >= 0 && rejectedDown > driftGrant && driftRevoke > rejectedDown &&
    cleanDown > driftRevoke && cleanAclAssertion > cleanDown && reapply > cleanAclAssertion &&
    reapplyAssertion > reapply,
  "The negative ACL-drift refusal is followed by removal of only the injected grant, a clean rollback/ACL check, and UP reapplication.");
});
