import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const allowedTestDatabases = new Set([
  "breakdish_guest_opponents_test",
  "breakdish_guest_opponents_020_test",
  "breakdish_event_engine_025_test"
]);
const baselineSql = await readFile(
  new URL("./schema-candidates/match-runtime-test-permission-baseline.sql", import.meta.url),
  "utf8"
);

/**
 * Prepare the single-use permission baseline only after the caller verifies the
 * disposable loopback target. The advisory lock and exact postflight make this
 * safe when integration files are launched in separate Node test processes or
 * in an unspecified order against the same isolated database.
 */
export async function installMatchRuntimeTestPermissionBaseline(
  adminPool, runtimePool, expectedDatabase, expectedMigrations
) {
  assert.ok(allowedTestDatabases.has(expectedDatabase), "Only the named disposable BREAK DISH test databases are allowed.");
  assert.ok(Array.isArray(expectedMigrations) && expectedMigrations.length >= 19 && expectedMigrations.length <= 25,
    "The exact selector migration ledger is required before installing test permissions.");
  const client = await adminPool.connect();
  let transactionOpen = false;
  let installed = false;
  try {
    await client.query("BEGIN");
    transactionOpen = true;
    await client.query("SET LOCAL lock_timeout='5s'; SET LOCAL statement_timeout='30s'");
    await client.query("SELECT pg_catalog.pg_advisory_xact_lock(1886417004,25)");
    const identity = await client.query(`
      SELECT current_database() AS database_name,session_user::text AS session_role,
        current_user::text AS effective_role,
        (SELECT array_agg(name ORDER BY id) FROM public.breakdish_app_migrations) AS migration_names
    `);
    assert.equal(identity.rows[0]?.database_name, expectedDatabase);
    assert.equal(identity.rows[0]?.session_role, "postgres");
    assert.equal(identity.rows[0]?.effective_role, "postgres");
    assert.deepEqual(identity.rows[0]?.migration_names, expectedMigrations,
      "The migration ledger must match the complete expected selector before permission setup.");

    const existingWriters = await client.query(`
      SELECT count(*)::integer AS count FROM pg_catalog.pg_roles
      WHERE rolname IN ('breakdish_match_audit_writer_test','breakdish_match_correction_writer_test')
    `);
    if (existingWriters.rows[0]?.count === 0) {
      await client.query(baselineSql);
      installed = true;
    } else {
      assert.equal(existingWriters.rows[0]?.count, 2,
        "A partial pre-existing permission baseline is ambiguous and must fail closed.");
      await verifyExistingBaseline(client);
    }
    await client.query("COMMIT");
    transactionOpen = false;
  } catch (error) {
    if (transactionOpen) await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
  await assertMatchRuntimeTestPermissionBoundary(adminPool, runtimePool);
  return { installed };
}

async function verifyExistingBaseline(client) {
  const result = await client.query(`
    WITH writer_roles AS (
      SELECT r.* FROM pg_catalog.pg_roles r
      WHERE r.rolname IN ('breakdish_match_audit_writer_test','breakdish_match_correction_writer_test')
    ), protected_functions AS (
      SELECT p.*,n.nspname,owner_role.rolname AS owner_name
      FROM pg_catalog.pg_proc p
      JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace
      JOIN pg_catalog.pg_roles owner_role ON owner_role.oid=p.proowner
      WHERE n.nspname='public' AND p.proname IN (
        'breakdish_match_audit_row','breakdish_audit_dispute_resolution','breakdish_audit_money_match_row',
        'breakdish_delete_match_frame_players','breakdish_delete_match_frame_event',
        'breakdish_delete_match_snapshot_frames'
      )
    )
    SELECT
      (SELECT count(*)::integer FROM writer_roles) AS writer_count,
      (SELECT count(*)::integer FROM writer_roles r WHERE
        NOT r.rolcanlogin AND NOT r.rolsuper AND NOT r.rolcreatedb AND NOT r.rolcreaterole AND
        NOT r.rolreplication AND NOT r.rolbypassrls AND NOT r.rolinherit AND
        NOT pg_catalog.has_schema_privilege(r.oid,'public','CREATE') AND
        NOT EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members m WHERE m.member=r.oid OR m.roleid=r.oid) AND
        NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class c WHERE c.relowner=r.oid) AND
        NOT EXISTS (SELECT 1 FROM pg_catalog.pg_namespace n WHERE n.nspowner=r.oid) AND
        NOT EXISTS (SELECT 1 FROM pg_catalog.pg_proc p WHERE p.proowner=r.oid AND p.oid NOT IN
          (SELECT f.oid FROM protected_functions f))
      ) AS safe_writer_count,
      (SELECT count(*)::integer FROM protected_functions) AS function_count,
      (SELECT count(*)::integer FROM protected_functions p WHERE p.prosecdef AND
        pg_catalog.array_to_string(p.proconfig,';') LIKE '%search_path=pg_catalog, public, pg_temp%' AND
        p.owner_name=CASE WHEN p.proname IN (
          'breakdish_match_audit_row','breakdish_audit_dispute_resolution','breakdish_audit_money_match_row'
        ) THEN 'breakdish_match_audit_writer_test' ELSE 'breakdish_match_correction_writer_test' END
      ) AS safe_function_count,
      (SELECT count(*)::integer FROM pg_catalog.pg_proc p
        WHERE p.oid=pg_catalog.to_regprocedure('public.breakdish_delete_match_frame_players(uuid,smallint,smallint)')
          OR p.oid=pg_catalog.to_regprocedure('public.breakdish_delete_match_frame_event(uuid,smallint)')
          OR p.oid=pg_catalog.to_regprocedure('public.breakdish_delete_match_snapshot_frames(uuid,uuid)')
      ) AS exact_correction_signature_count,
      (SELECT count(*)::integer FROM pg_catalog.pg_trigger t
        JOIN pg_catalog.pg_proc p ON p.oid=t.tgfoid
        JOIN pg_catalog.pg_class c ON c.oid=t.tgrelid
        JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
        WHERE n.nspname='public' AND NOT t.tgisinternal AND t.tgenabled='O' AND p.proname='breakdish_match_audit_row'
      ) AS row_audit_trigger_count,
      (SELECT count(*)::integer FROM pg_catalog.pg_trigger t JOIN pg_catalog.pg_proc p ON p.oid=t.tgfoid
        JOIN pg_catalog.pg_class c ON c.oid=t.tgrelid JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
        WHERE n.nspname='public' AND NOT t.tgisinternal AND t.tgenabled='O' AND p.proname='breakdish_audit_dispute_resolution'
      ) AS dispute_trigger_count,
      (SELECT count(*)::integer FROM pg_catalog.pg_trigger t JOIN pg_catalog.pg_proc p ON p.oid=t.tgfoid
        JOIN pg_catalog.pg_class c ON c.oid=t.tgrelid JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
        WHERE n.nspname='public' AND NOT t.tgisinternal AND t.tgenabled='O' AND p.proname='breakdish_audit_money_match_row'
      ) AS money_trigger_count,
      NOT pg_catalog.has_table_privilege('breakdish_match_audit_writer_test','public.match_audit_events','INSERT') AND
        (SELECT count(*)::integer FROM pg_catalog.pg_attribute a
         WHERE a.attrelid='public.match_audit_events'::regclass AND a.attnum>0 AND NOT a.attisdropped
           AND pg_catalog.has_column_privilege('breakdish_match_audit_writer_test','public.match_audit_events',a.attname,'INSERT'))=6 AND
        NOT EXISTS (SELECT 1 FROM pg_catalog.pg_attribute a
         WHERE a.attrelid='public.match_audit_events'::regclass AND a.attnum>0 AND NOT a.attisdropped
           AND a.attname NOT IN ('match_id','frame_number','actor_user_id','action_type','previous_value','new_value')
           AND pg_catalog.has_column_privilege('breakdish_match_audit_writer_test','public.match_audit_events',a.attname,'INSERT')) AS audit_writer_insert_columns_exact,
      NOT pg_catalog.has_table_privilege('breakdish_match_audit_writer_test','public.match_audit_events','UPDATE') AND
        NOT pg_catalog.has_any_column_privilege('breakdish_match_audit_writer_test','public.match_audit_events','UPDATE') AND
        NOT pg_catalog.has_table_privilege('breakdish_match_audit_writer_test','public.match_audit_events','DELETE') AND
        NOT pg_catalog.has_table_privilege('breakdish_match_audit_writer_test','public.match_audit_events','TRUNCATE') AND
        pg_catalog.has_sequence_privilege('breakdish_match_audit_writer_test','public.match_audit_events_id_seq','USAGE') AND
        pg_catalog.has_sequence_privilege('breakdish_match_audit_writer_test','public.match_audit_events_id_seq','SELECT') AS audit_writer_append_only,
      pg_catalog.has_table_privilege('breakdish_match_correction_writer_test','public.match_frame_players','DELETE') AND
        NOT pg_catalog.has_table_privilege('breakdish_match_correction_writer_test','public.match_frame_players','INSERT') AND
        NOT pg_catalog.has_any_column_privilege('breakdish_match_correction_writer_test','public.match_frame_players','INSERT') AND
        NOT pg_catalog.has_table_privilege('breakdish_match_correction_writer_test','public.match_frame_players','UPDATE') AND
        NOT pg_catalog.has_any_column_privilege('breakdish_match_correction_writer_test','public.match_frame_players','UPDATE') AND
        NOT pg_catalog.has_table_privilege('breakdish_match_correction_writer_test','public.match_frame_players','SELECT') AND
        pg_catalog.has_column_privilege('breakdish_match_correction_writer_test','public.match_frame_players','match_id','SELECT') AND
        pg_catalog.has_column_privilege('breakdish_match_correction_writer_test','public.match_frame_players','frame_number','SELECT') AND
        pg_catalog.has_column_privilege('breakdish_match_correction_writer_test','public.match_frame_players','side','SELECT') AND
        NOT EXISTS (SELECT 1 FROM pg_catalog.pg_attribute a
          WHERE a.attrelid='public.match_frame_players'::regclass AND a.attnum>0 AND NOT a.attisdropped
            AND a.attname NOT IN ('match_id','frame_number','side') AND
            pg_catalog.has_column_privilege('breakdish_match_correction_writer_test','public.match_frame_players',a.attname,'SELECT')) AS player_correction_scope_exact,
      pg_catalog.has_table_privilege('breakdish_match_correction_writer_test','public.match_frame_events','DELETE') AND
        NOT pg_catalog.has_table_privilege('breakdish_match_correction_writer_test','public.match_frame_events','INSERT') AND
        NOT pg_catalog.has_any_column_privilege('breakdish_match_correction_writer_test','public.match_frame_events','INSERT') AND
        NOT pg_catalog.has_table_privilege('breakdish_match_correction_writer_test','public.match_frame_events','UPDATE') AND
        NOT pg_catalog.has_any_column_privilege('breakdish_match_correction_writer_test','public.match_frame_events','UPDATE') AND
        NOT pg_catalog.has_table_privilege('breakdish_match_correction_writer_test','public.match_frame_events','SELECT') AND
        pg_catalog.has_column_privilege('breakdish_match_correction_writer_test','public.match_frame_events','match_id','SELECT') AND
        pg_catalog.has_column_privilege('breakdish_match_correction_writer_test','public.match_frame_events','frame_number','SELECT') AND
        NOT EXISTS (SELECT 1 FROM pg_catalog.pg_attribute a
          WHERE a.attrelid='public.match_frame_events'::regclass AND a.attnum>0 AND NOT a.attisdropped
            AND a.attname NOT IN ('match_id','frame_number') AND
            pg_catalog.has_column_privilege('breakdish_match_correction_writer_test','public.match_frame_events',a.attname,'SELECT')) AS event_correction_scope_exact,
      pg_catalog.has_table_privilege('breakdish_match_correction_writer_test','public.match_format_snapshot_frames','DELETE') AND
        NOT pg_catalog.has_table_privilege('breakdish_match_correction_writer_test','public.match_format_snapshot_frames','INSERT') AND
        NOT pg_catalog.has_any_column_privilege('breakdish_match_correction_writer_test','public.match_format_snapshot_frames','INSERT') AND
        NOT pg_catalog.has_table_privilege('breakdish_match_correction_writer_test','public.match_format_snapshot_frames','UPDATE') AND
        NOT pg_catalog.has_any_column_privilege('breakdish_match_correction_writer_test','public.match_format_snapshot_frames','UPDATE') AND
        NOT pg_catalog.has_table_privilege('breakdish_match_correction_writer_test','public.match_format_snapshot_frames','SELECT') AND
        pg_catalog.has_column_privilege('breakdish_match_correction_writer_test','public.match_format_snapshots','id','SELECT') AND
        pg_catalog.has_column_privilege('breakdish_match_correction_writer_test','public.match_format_snapshots','match_id','SELECT') AND
        pg_catalog.has_column_privilege('breakdish_match_correction_writer_test','public.match_format_snapshot_frames','snapshot_id','SELECT') AND
        pg_catalog.has_column_privilege('breakdish_match_correction_writer_test','public.match_format_snapshot_frames','frame_number','SELECT') AND
        NOT EXISTS (SELECT 1 FROM pg_catalog.pg_attribute a
          WHERE a.attrelid='public.match_format_snapshot_frames'::regclass AND a.attnum>0 AND NOT a.attisdropped
            AND a.attname NOT IN ('snapshot_id','frame_number') AND
            pg_catalog.has_column_privilege('breakdish_match_correction_writer_test','public.match_format_snapshot_frames',a.attname,'SELECT')) AS snapshot_correction_scope_exact,
      NOT pg_catalog.has_table_privilege('breakdish_api_runtime_test','public.match_audit_events','INSERT') AND
        NOT pg_catalog.has_any_column_privilege('breakdish_api_runtime_test','public.match_audit_events','INSERT') AND
        NOT pg_catalog.has_table_privilege('breakdish_api_runtime_test','public.match_audit_events','UPDATE') AND
        NOT pg_catalog.has_any_column_privilege('breakdish_api_runtime_test','public.match_audit_events','UPDATE') AND
        NOT pg_catalog.has_table_privilege('breakdish_api_runtime_test','public.match_audit_events','DELETE') AND
        NOT pg_catalog.has_table_privilege('breakdish_api_runtime_test','public.match_audit_events','TRUNCATE') AS runtime_audit_immutable,
      NOT pg_catalog.has_table_privilege('breakdish_api_runtime_test','public.match_frame_players','DELETE') AND
        NOT pg_catalog.has_table_privilege('breakdish_api_runtime_test','public.match_frame_events','DELETE') AND
        NOT pg_catalog.has_table_privilege('breakdish_api_runtime_test','public.match_format_snapshot_frames','DELETE') AS runtime_direct_correction_denied,
      pg_catalog.has_function_privilege('breakdish_api_runtime_test',
        pg_catalog.to_regprocedure('public.breakdish_delete_match_frame_players(uuid,smallint,smallint)'),'EXECUTE') AND
      pg_catalog.has_function_privilege('breakdish_api_runtime_test',
        pg_catalog.to_regprocedure('public.breakdish_delete_match_frame_event(uuid,smallint)'),'EXECUTE') AND
      pg_catalog.has_function_privilege('breakdish_api_runtime_test',
        pg_catalog.to_regprocedure('public.breakdish_delete_match_snapshot_frames(uuid,uuid)'),'EXECUTE') AS scoped_corrections_granted,
      NOT EXISTS (
        SELECT 1 FROM protected_functions f CROSS JOIN LATERAL
          pg_catalog.aclexplode(coalesce(f.proacl,pg_catalog.acldefault('f',f.proowner))) acl
        WHERE acl.grantee=0 AND acl.privilege_type='EXECUTE'
      ) AS no_public_execute
  `);
  assert.deepEqual(result.rows[0], {
    writer_count: 2, safe_writer_count: 2, function_count: 6, safe_function_count: 6,
    exact_correction_signature_count: 3, row_audit_trigger_count: 9, dispute_trigger_count: 1,
    money_trigger_count: 2, audit_writer_insert_columns_exact: true, audit_writer_append_only: true,
    player_correction_scope_exact: true, event_correction_scope_exact: true,
    snapshot_correction_scope_exact: true, runtime_audit_immutable: true, runtime_direct_correction_denied: true,
    scoped_corrections_granted: true, no_public_execute: true
  }, "An existing baseline is reused only when its full permission, function, trigger and signature contract matches.");
}

export async function assertMatchRuntimeTestPermissionBoundary(adminPool, runtimePool) {
  const correctionSignatures = await adminPool.query(`
    SELECT
      pg_catalog.to_regprocedure('public.breakdish_delete_match_frame_players(uuid,smallint,smallint)') IS NOT NULL AS player_delete_function,
      pg_catalog.to_regprocedure('public.breakdish_delete_match_frame_event(uuid,smallint)') IS NOT NULL AS event_delete_function,
      pg_catalog.to_regprocedure('public.breakdish_delete_match_snapshot_frames(uuid,uuid)') IS NOT NULL AS snapshot_delete_function
  `);
  assert.deepEqual(correctionSignatures.rows[0], {
    player_delete_function: true, event_delete_function: true, snapshot_delete_function: true
  }, "Exact scoped correction signatures must exist before privilege checks resolve them.");

  const roles = await adminPool.query(`
    SELECT runtime.rolsuper,runtime.rolcreatedb,runtime.rolcreaterole,runtime.rolbypassrls,
      EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members WHERE member=runtime.oid OR roleid=runtime.oid) AS any_membership,
      EXISTS (SELECT 1 FROM pg_catalog.pg_class c WHERE c.relowner=runtime.oid AND c.oid IN (
        'public.matches'::regclass,'public.match_frame_players'::regclass,'public.match_audit_events'::regclass
      )) AS owns_protected_object,
      pg_catalog.has_column_privilege(runtime.oid,'public.matches','match_type','INSERT') AS match_create_column,
      pg_catalog.has_column_privilege(runtime.oid,'public.match_frames','winner_side','UPDATE') AS frame_score_column,
      pg_catalog.has_table_privilege(runtime.oid,'public.match_audit_events','INSERT') OR
        pg_catalog.has_any_column_privilege(runtime.oid,'public.match_audit_events','INSERT') AS direct_audit_insert,
      pg_catalog.has_table_privilege(runtime.oid,'public.match_audit_events','UPDATE') OR
        pg_catalog.has_any_column_privilege(runtime.oid,'public.match_audit_events','UPDATE') AS direct_audit_update,
      pg_catalog.has_table_privilege(runtime.oid,'public.match_audit_events','DELETE') OR
        pg_catalog.has_table_privilege(runtime.oid,'public.match_audit_events','TRUNCATE') AS direct_audit_delete,
      pg_catalog.has_table_privilege(runtime.oid,'public.match_frame_players','DELETE') AS direct_player_delete,
      pg_catalog.has_table_privilege(runtime.oid,'public.match_frame_events','DELETE') AS direct_event_delete,
      pg_catalog.has_table_privilege(runtime.oid,'public.match_format_snapshot_frames','DELETE') AS direct_snapshot_delete,
      pg_catalog.has_function_privilege(runtime.oid,'public.breakdish_delete_match_frame_players(uuid,smallint,smallint)','EXECUTE') AS scoped_player_delete,
      pg_catalog.has_function_privilege(runtime.oid,'public.breakdish_delete_match_frame_event(uuid,smallint)','EXECUTE') AS scoped_event_delete,
      pg_catalog.has_function_privilege(runtime.oid,'public.breakdish_delete_match_snapshot_frames(uuid,uuid)','EXECUTE') AS scoped_snapshot_delete,
      (SELECT count(*)::integer FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace
        JOIN pg_catalog.pg_roles owner_role ON owner_role.oid=p.proowner
       WHERE n.nspname='public' AND p.proname IN (
         'breakdish_match_audit_row','breakdish_audit_dispute_resolution','breakdish_audit_money_match_row'
       ) AND p.prosecdef AND owner_role.rolname='breakdish_match_audit_writer_test') AS audit_writer_functions,
      (SELECT count(*)::integer FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace
        JOIN pg_catalog.pg_roles owner_role ON owner_role.oid=p.proowner
       WHERE n.nspname='public' AND p.proname IN (
         'breakdish_delete_match_frame_players','breakdish_delete_match_frame_event','breakdish_delete_match_snapshot_frames'
       ) AND p.prosecdef AND owner_role.rolname='breakdish_match_correction_writer_test') AS correction_writer_functions
    FROM pg_catalog.pg_roles runtime WHERE runtime.rolname='breakdish_api_runtime_test'
  `);
  assert.equal(roles.rowCount, 1);
  assert.deepEqual(roles.rows[0], {
    rolsuper: false, rolcreatedb: false, rolcreaterole: false, rolbypassrls: false,
    any_membership: false, owns_protected_object: false, match_create_column: true,
    frame_score_column: true, direct_audit_insert: false, direct_audit_update: false,
    direct_audit_delete: false, direct_player_delete: false, direct_event_delete: false,
    direct_snapshot_delete: false, scoped_player_delete: true, scoped_event_delete: true,
    scoped_snapshot_delete: true, audit_writer_functions: 3, correction_writer_functions: 3
  });

  for (const [label, sql] of [
    ["audit_insert", "INSERT INTO public.match_audit_events(match_id,actor_user_id,action_type) VALUES(gen_random_uuid(),'permission-check','permission-check')"],
    ["audit_update", "UPDATE public.match_audit_events SET action_type='permission-check' WHERE false"],
    ["audit_delete", "DELETE FROM public.match_audit_events WHERE false"],
    ["player_delete", "DELETE FROM public.match_frame_players WHERE false"],
    ["frame_event_delete", "DELETE FROM public.match_frame_events WHERE false"],
    ["snapshot_frame_delete", "DELETE FROM public.match_format_snapshot_frames WHERE false"]
  ]) {
    await assert.rejects(runtimePool.query(sql), (error) => error?.code === "42501",
      `The API runtime role must be denied direct ${label}.`);
  }
}

export { baselineSql as matchRuntimeTestPermissionBaselineSql };
