const API_ROLE_PATTERN = /^[A-Za-z_][A-Za-z0-9_$]{0,62}$/;

const DOWN_SQL = `
  DO $migration_025_forward_only$ BEGIN
    RAISE EXCEPTION 'Migration 025 is forward-only; event queue and scheduling history must be preserved.';
  END $migration_025_forward_only$;
`;

function quoteRole(role) {
  if (!API_ROLE_PATTERN.test(role)) throw new Error("API_DATABASE_ROLE must be a PostgreSQL role identifier, not a connection string.");
  return `"${role.replaceAll('"', '""')}"`;
}
function literal(value) { return `'${String(value).replaceAll("'", "''")}'`; }

export const up = (pgm) => {
  const apiRole = process.env.API_DATABASE_ROLE?.trim();
  if (!apiRole) throw new Error("API_DATABASE_ROLE is required before Migration 025 can establish event queue permissions.");
  const roleIdentifier = quoteRole(apiRole);
  const roleLiteral = literal(apiRole);

  pgm.sql(`
    /* BREAK_DISH_MIGRATION_STEP: 025_event_queue_preflight */
    DO $migration_025_event_queue_preflight$ DECLARE
      executor_oid oid;
      executor_is_superuser boolean;
      api_oid oid;
      api_is_superuser boolean;
      audit_function_oid oid;
      audit_function_owner oid;
      audit_function_is_definer boolean;
      audit_trigger_count integer;
    BEGIN
      SELECT oid,rolsuper INTO executor_oid,executor_is_superuser FROM pg_catalog.pg_roles WHERE rolname=current_user;
      SELECT oid,rolsuper INTO api_oid,api_is_superuser FROM pg_catalog.pg_roles WHERE rolname=${roleLiteral};
      SELECT proc.oid,proc.proowner,proc.prosecdef
        INTO audit_function_oid,audit_function_owner,audit_function_is_definer
        FROM pg_catalog.pg_proc proc JOIN pg_catalog.pg_namespace schema_row ON schema_row.oid=proc.pronamespace
       WHERE schema_row.nspname='public' AND proc.proname='breakdish_validate_tournament_event_audit'
         AND pg_catalog.pg_get_function_identity_arguments(proc.oid)='';
      SELECT count(*)::integer INTO audit_trigger_count
        FROM pg_catalog.pg_trigger trigger_row JOIN pg_catalog.pg_class relation_row ON relation_row.oid=trigger_row.tgrelid
        JOIN pg_catalog.pg_namespace schema_row ON schema_row.oid=relation_row.relnamespace
       WHERE schema_row.nspname='public' AND relation_row.relname='tournament_event_audit'
         AND trigger_row.tgname='tournament_event_audit_validate' AND trigger_row.tgfoid=audit_function_oid
         AND NOT trigger_row.tgisinternal AND trigger_row.tgenabled IN ('O','A');
      IF executor_oid IS NULL OR api_oid IS NULL OR api_is_superuser IS DISTINCT FROM false OR api_oid=executor_oid OR
         audit_function_oid IS NULL OR audit_trigger_count<>1 OR audit_function_is_definer IS DISTINCT FROM false OR
         (executor_is_superuser IS DISTINCT FROM true AND audit_function_owner IS DISTINCT FROM executor_oid) OR
         pg_catalog.to_regclass('public.tournament_event_match_queue') IS NOT NULL OR
         pg_catalog.to_regclass('public.tournament_event_match_queue_audit') IS NOT NULL THEN
        RAISE EXCEPTION 'Migration 025 requires a distinct non-superuser API role, the verified Migration 024 audit guard owner and unused queue relations.';
      END IF;
    END $migration_025_event_queue_preflight$;
  `);

  pgm.sql(`
    /* BREAK_DISH_MIGRATION_STEP: 025_event_queue_schema */
    CREATE TABLE public.tournament_event_match_queue (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      event_id uuid NOT NULL REFERENCES public.tournament_events(id) ON DELETE RESTRICT,
      match_id uuid NOT NULL REFERENCES public.matches(id) ON DELETE RESTRICT,
      priority smallint NOT NULL DEFAULT 100 CHECK (priority BETWEEN 1 AND 1000),
      requested_starts_at timestamptz NOT NULL,
      requested_ends_at timestamptz NOT NULL,
      requested_by text NOT NULL REFERENCES public."user"(id) ON DELETE RESTRICT,
      queue_reason varchar(500) NOT NULL CHECK (length(pg_catalog.btrim(queue_reason)) BETWEEN 10 AND 500),
      status varchar(12) NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','promoted','cancelled')),
      promoted_assignment_id uuid REFERENCES public.tournament_table_assignments(id) ON DELETE RESTRICT,
      promoted_at timestamptz,
      cancelled_by text REFERENCES public."user"(id) ON DELETE RESTRICT,
      cancelled_at timestamptz,
      cancellation_reason varchar(500),
      last_changed_by text NOT NULL REFERENCES public."user"(id) ON DELETE RESTRICT,
      last_changed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
      last_change_reason varchar(500),
      created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
      updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
      CHECK (requested_ends_at > requested_starts_at),
      CHECK ((status='queued' AND promoted_assignment_id IS NULL AND promoted_at IS NULL AND cancelled_by IS NULL AND cancelled_at IS NULL AND cancellation_reason IS NULL) OR
             (status='promoted' AND promoted_assignment_id IS NOT NULL AND promoted_at IS NOT NULL AND cancelled_by IS NULL AND cancelled_at IS NULL AND cancellation_reason IS NULL) OR
             (status='cancelled' AND promoted_assignment_id IS NULL AND promoted_at IS NULL AND cancelled_by IS NOT NULL AND cancelled_at IS NOT NULL AND length(pg_catalog.btrim(cancellation_reason)) BETWEEN 10 AND 500)),
      UNIQUE (id,event_id,match_id)
    );
    CREATE UNIQUE INDEX tournament_event_match_queue_one_active
      ON public.tournament_event_match_queue(event_id,match_id) WHERE status='queued';
    CREATE INDEX tournament_event_match_queue_order
      ON public.tournament_event_match_queue(event_id,priority,created_at,id) WHERE status='queued';

    CREATE TABLE public.tournament_event_match_queue_audit (
      id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      queue_id uuid NOT NULL REFERENCES public.tournament_event_match_queue(id) ON DELETE RESTRICT,
      event_id uuid NOT NULL REFERENCES public.tournament_events(id) ON DELETE RESTRICT,
      actor_user_id text NOT NULL REFERENCES public."user"(id) ON DELETE RESTRICT,
      action varchar(32) NOT NULL CHECK (action IN ('queued','priority_changed','promoted','cancelled')),
      previous_priority smallint CHECK (previous_priority BETWEEN 1 AND 1000),
      new_priority smallint NOT NULL CHECK (new_priority BETWEEN 1 AND 1000),
      reason varchar(500) NOT NULL CHECK (length(pg_catalog.btrim(reason)) BETWEEN 10 AND 500),
      details jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(details)='object'),
      occurred_at timestamptz NOT NULL DEFAULT clock_timestamp()
    );
    CREATE INDEX tournament_event_match_queue_audit_timeline
      ON public.tournament_event_match_queue_audit(event_id,occurred_at,id);
  `);

  pgm.sql(`
    /* BREAK_DISH_MIGRATION_STEP: 025_event_queue_guards */
    CREATE FUNCTION public.breakdish_guard_tournament_event_match_queue() RETURNS trigger
      LANGUAGE plpgsql SET search_path=pg_catalog,public,pg_temp AS $$
    DECLARE actor_id text;
            valid_fixture boolean;
            valid_promotion boolean;
            audit_action text;
            audit_reason text;
    BEGIN
      actor_id := nullif(current_setting('breakdish.actor_user_id',true),'');
      IF actor_id IS NULL OR NEW.last_changed_by IS DISTINCT FROM actor_id OR
         NOT public.breakdish_event_has_permission(NEW.event_id,actor_id,'manage_tables') THEN
        RAISE EXCEPTION 'Event match queue changes require current event-scoped table permission.'
          USING ERRCODE='23514',CONSTRAINT='tournament_event_match_queue_permission';
      END IF;
      IF TG_OP='INSERT' THEN
        NEW.created_at := clock_timestamp();
        NEW.last_changed_at := NEW.created_at;
        NEW.updated_at := NEW.created_at;
      ELSIF TG_OP='UPDATE' THEN
        NEW.last_changed_at := clock_timestamp();
        NEW.updated_at := NEW.last_changed_at;
        IF NEW.status='promoted' THEN NEW.promoted_at := NEW.last_changed_at; END IF;
        IF NEW.status='cancelled' THEN NEW.cancelled_at := NEW.last_changed_at; END IF;
      END IF;
      IF TG_OP='DELETE' THEN
        RAISE EXCEPTION 'Event queue history is retained; cancel queued work instead.'
          USING ERRCODE='55000',CONSTRAINT='tournament_event_match_queue_immutable';
      ELSIF TG_OP='INSERT' THEN
        IF NEW.status<>'queued' OR NEW.requested_by IS DISTINCT FROM actor_id OR
           NEW.promoted_assignment_id IS NOT NULL OR NEW.promoted_at IS NOT NULL OR
           NEW.cancelled_by IS NOT NULL OR NEW.cancelled_at IS NOT NULL OR NEW.cancellation_reason IS NOT NULL OR
           NEW.last_change_reason IS DISTINCT FROM NEW.queue_reason THEN
          RAISE EXCEPTION 'A queue entry must be created by its authenticated table manager in queued state.'
            USING ERRCODE='23514',CONSTRAINT='tournament_event_match_queue_create';
        END IF;
        SELECT EXISTS (
          SELECT 1 FROM public.matches match_row
          JOIN public.tournament_event_draw_fixtures fixture_row ON fixture_row.match_id=match_row.id
          JOIN public.tournament_event_draws draw_row ON draw_row.id=fixture_row.draw_id
          WHERE match_row.id=NEW.match_id AND match_row.tournament_event_id=NEW.event_id
            AND match_row.match_type='tournament_flyer' AND match_row.status='scheduled'
            AND match_row.started_at IS NULL AND match_row.scheduled_at=NEW.requested_starts_at
            AND draw_row.event_id=NEW.event_id AND draw_row.status='confirmed'
            AND draw_row.draw_kind IN ('main','plate')
        ) INTO valid_fixture;
        IF NOT valid_fixture THEN
          RAISE EXCEPTION 'Only a confirmed, saved, unstarted event fixture can enter the table queue.'
            USING ERRCODE='23514',CONSTRAINT='tournament_event_match_queue_fixture';
        END IF;
        audit_action := 'queued';
        audit_reason := NEW.queue_reason;
      ELSE
        IF OLD.status<>'queued' OR NEW.id IS DISTINCT FROM OLD.id OR NEW.event_id IS DISTINCT FROM OLD.event_id OR
           NEW.match_id IS DISTINCT FROM OLD.match_id OR NEW.requested_starts_at IS DISTINCT FROM OLD.requested_starts_at OR
           NEW.requested_ends_at IS DISTINCT FROM OLD.requested_ends_at OR NEW.requested_by IS DISTINCT FROM OLD.requested_by OR
           NEW.queue_reason IS DISTINCT FROM OLD.queue_reason OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
          RAISE EXCEPTION 'A queue entry can only change priority or move once to a terminal state.'
            USING ERRCODE='55000',CONSTRAINT='tournament_event_match_queue_immutable';
        END IF;
        IF NEW.status='queued' AND NEW.priority IS DISTINCT FROM OLD.priority AND
           NEW.promoted_assignment_id IS NOT DISTINCT FROM OLD.promoted_assignment_id AND NEW.promoted_at IS NOT DISTINCT FROM OLD.promoted_at AND
           NEW.cancelled_by IS NOT DISTINCT FROM OLD.cancelled_by AND NEW.cancelled_at IS NOT DISTINCT FROM OLD.cancelled_at AND
           NEW.cancellation_reason IS NOT DISTINCT FROM OLD.cancellation_reason AND NEW.last_change_reason IS NOT NULL AND
           length(pg_catalog.btrim(NEW.last_change_reason)) BETWEEN 10 AND 500 THEN
          audit_action := 'priority_changed'; audit_reason := NEW.last_change_reason;
        ELSIF NEW.status='promoted' AND NEW.priority=OLD.priority AND
           NEW.promoted_at IS NOT NULL AND NEW.cancelled_by IS NULL AND NEW.cancelled_at IS NULL AND NEW.cancellation_reason IS NULL AND
           NEW.last_change_reason IS NOT NULL AND length(pg_catalog.btrim(NEW.last_change_reason)) BETWEEN 10 AND 500 THEN
          SELECT EXISTS (SELECT 1 FROM public.tournament_table_assignments assignment_row
            WHERE assignment_row.id=NEW.promoted_assignment_id AND assignment_row.event_id=NEW.event_id
              AND assignment_row.match_id=NEW.match_id AND assignment_row.status='reserved'
              AND assignment_row.starts_at=NEW.requested_starts_at AND assignment_row.ends_at=NEW.requested_ends_at)
            INTO valid_promotion;
          IF NOT valid_promotion THEN
            RAISE EXCEPTION 'Queue promotion must point to the exact active table reservation for its fixture.'
              USING ERRCODE='23514',CONSTRAINT='tournament_event_match_queue_promotion';
          END IF;
          audit_action := 'promoted'; audit_reason := NEW.last_change_reason;
        ELSIF NEW.status='cancelled' AND NEW.priority=OLD.priority AND NEW.promoted_assignment_id IS NULL AND NEW.promoted_at IS NULL AND
           NEW.cancelled_by IS NOT DISTINCT FROM actor_id AND NEW.cancelled_at IS NOT NULL AND
           NEW.cancellation_reason IS NOT NULL AND length(pg_catalog.btrim(NEW.cancellation_reason)) BETWEEN 10 AND 500 AND
           NEW.last_change_reason IS NOT DISTINCT FROM NEW.cancellation_reason THEN
          audit_action := 'cancelled'; audit_reason := NEW.cancellation_reason;
        ELSE
          RAISE EXCEPTION 'The requested event queue transition is invalid.'
            USING ERRCODE='23514',CONSTRAINT='tournament_event_match_queue_transition';
        END IF;
      END IF;
      RETURN NEW;
    END $$;
    CREATE TRIGGER tournament_event_match_queue_validate
      BEFORE INSERT OR UPDATE OR DELETE ON public.tournament_event_match_queue
      FOR EACH ROW EXECUTE FUNCTION public.breakdish_guard_tournament_event_match_queue();

    CREATE FUNCTION public.breakdish_audit_tournament_event_match_queue() RETURNS trigger
      LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
    DECLARE actor_id text; action_name text; previous_value smallint; reason_text text;
    BEGIN
      actor_id := nullif(current_setting('breakdish.actor_user_id',true),'');
      IF TG_OP='INSERT' THEN action_name:='queued'; reason_text:=NEW.queue_reason; previous_value:=NULL;
      ELSIF NEW.status='promoted' THEN action_name:='promoted'; reason_text:=NEW.last_change_reason; previous_value:=OLD.priority;
      ELSIF NEW.status='cancelled' THEN action_name:='cancelled'; reason_text:=NEW.cancellation_reason; previous_value:=OLD.priority;
      ELSE action_name:='priority_changed'; reason_text:=NEW.last_change_reason; previous_value:=OLD.priority;
      END IF;
      INSERT INTO public.tournament_event_match_queue_audit(queue_id,event_id,actor_user_id,action,previous_priority,new_priority,reason,details)
        VALUES(NEW.id,NEW.event_id,actor_id,action_name,previous_value,NEW.priority,reason_text,
          jsonb_build_object('matchId',NEW.match_id,'status',NEW.status,'promotionAssignmentId',NEW.promoted_assignment_id));
      RETURN NEW;
    END $$;
    CREATE TRIGGER tournament_event_match_queue_audit_write
      AFTER INSERT OR UPDATE ON public.tournament_event_match_queue
      FOR EACH ROW EXECUTE FUNCTION public.breakdish_audit_tournament_event_match_queue();

    CREATE FUNCTION public.breakdish_guard_tournament_event_match_queue_audit() RETURNS trigger
      LANGUAGE plpgsql SET search_path=pg_catalog,public,pg_temp AS $$
    DECLARE actor_id text;
    BEGIN
      IF TG_OP<>'INSERT' THEN
        RAISE EXCEPTION 'Event table queue audit history is append-only.' USING ERRCODE='55000';
      END IF;
      actor_id := nullif(current_setting('breakdish.actor_user_id',true),'');
      IF actor_id IS NULL OR NEW.actor_user_id IS DISTINCT FROM actor_id OR NOT EXISTS (
        SELECT 1 FROM public.tournament_event_match_queue queue_row
         WHERE queue_row.id=NEW.queue_id AND queue_row.event_id=NEW.event_id
           AND public.breakdish_event_has_permission(NEW.event_id,actor_id,'manage_tables')
      ) THEN
        RAISE EXCEPTION 'Queue audit requires the current actor and event-scoped table permission.'
          USING ERRCODE='23514',CONSTRAINT='tournament_event_match_queue_audit_scope';
      END IF;
      RETURN NEW;
    END $$;
    CREATE TRIGGER tournament_event_match_queue_audit_validate
      BEFORE INSERT OR UPDATE OR DELETE ON public.tournament_event_match_queue_audit
      FOR EACH ROW EXECUTE FUNCTION public.breakdish_guard_tournament_event_match_queue_audit();
    CREATE TRIGGER tournament_event_match_queue_audit_no_truncate
      BEFORE TRUNCATE ON public.tournament_event_match_queue_audit FOR EACH STATEMENT
      EXECUTE FUNCTION public.breakdish_guard_tournament_event_match_queue_audit();

    REVOKE ALL ON public.tournament_event_match_queue,public.tournament_event_match_queue_audit FROM PUBLIC;
    REVOKE ALL ON public.tournament_event_match_queue,public.tournament_event_match_queue_audit FROM ${roleIdentifier};
    REVOKE ALL ON FUNCTION public.breakdish_guard_tournament_event_match_queue() FROM PUBLIC;
    REVOKE ALL ON FUNCTION public.breakdish_audit_tournament_event_match_queue() FROM PUBLIC;
    REVOKE ALL ON FUNCTION public.breakdish_guard_tournament_event_match_queue_audit() FROM PUBLIC;
    GRANT SELECT,INSERT,UPDATE ON public.tournament_event_match_queue TO ${roleIdentifier};
    GRANT SELECT ON public.tournament_event_match_queue_audit TO ${roleIdentifier};
    GRANT USAGE,SELECT ON SEQUENCE public.tournament_event_match_queue_audit_id_seq TO ${roleIdentifier};
  `);

  pgm.sql(`
    /* BREAK_DISH_MIGRATION_STEP: 025_event_queue_postflight */
    DO $migration_025_event_queue_postflight$ DECLARE
      api_oid oid;
      api_superuser boolean;
      queue_trigger_count integer;
      queue_audit_trigger_count integer;
      queue_writer_trigger_count integer;
      queue_audit_truncate_trigger_count integer;
      queue_audit_owner oid;
      audit_writer_owner oid;
      audit_writer_definer boolean;
      audit_writer_config text[];
      current_role_oid oid;
      current_role_superuser boolean;
      queue_guard_config text[];
      queue_audit_owner_config text[];
    BEGIN
      SELECT oid,rolsuper INTO api_oid,api_superuser FROM pg_catalog.pg_roles WHERE rolname=${roleLiteral};
      SELECT oid,rolsuper INTO current_role_oid,current_role_superuser FROM pg_catalog.pg_roles WHERE rolname=current_user;
      SELECT count(*)::integer INTO queue_trigger_count FROM pg_catalog.pg_trigger
       WHERE tgrelid='public.tournament_event_match_queue'::regclass AND tgname='tournament_event_match_queue_validate'
         AND tgfoid='public.breakdish_guard_tournament_event_match_queue()'::regprocedure
         AND NOT tgisinternal AND tgenabled IN ('O','A');
      SELECT count(*)::integer INTO queue_audit_trigger_count FROM pg_catalog.pg_trigger
       WHERE tgrelid='public.tournament_event_match_queue_audit'::regclass AND tgname='tournament_event_match_queue_audit_validate'
         AND tgfoid='public.breakdish_guard_tournament_event_match_queue_audit()'::regprocedure
         AND NOT tgisinternal AND tgenabled IN ('O','A');
      SELECT count(*)::integer INTO queue_writer_trigger_count FROM pg_catalog.pg_trigger
       WHERE tgrelid='public.tournament_event_match_queue'::regclass AND tgname='tournament_event_match_queue_audit_write'
         AND tgfoid='public.breakdish_audit_tournament_event_match_queue()'::regprocedure
         AND NOT tgisinternal AND tgenabled IN ('O','A');
      SELECT count(*)::integer INTO queue_audit_truncate_trigger_count FROM pg_catalog.pg_trigger
       WHERE tgrelid='public.tournament_event_match_queue_audit'::regclass AND tgname='tournament_event_match_queue_audit_no_truncate'
         AND tgfoid='public.breakdish_guard_tournament_event_match_queue_audit()'::regprocedure
         AND NOT tgisinternal AND tgenabled IN ('O','A');
      SELECT proowner,proconfig INTO queue_audit_owner,queue_audit_owner_config FROM pg_catalog.pg_proc
       WHERE oid='public.breakdish_guard_tournament_event_match_queue_audit()'::regprocedure;
      SELECT proowner,prosecdef,proconfig INTO audit_writer_owner,audit_writer_definer,audit_writer_config
       FROM pg_catalog.pg_proc WHERE oid='public.breakdish_audit_tournament_event_match_queue()'::regprocedure;
      SELECT proconfig INTO queue_guard_config FROM pg_catalog.pg_proc
       WHERE oid='public.breakdish_guard_tournament_event_match_queue()'::regprocedure;
      IF api_oid IS NULL OR api_superuser IS DISTINCT FROM false OR
         current_role_oid IS NULL OR queue_audit_owner IS DISTINCT FROM current_role_oid OR
         audit_writer_owner IS DISTINCT FROM current_role_oid OR audit_writer_definer IS DISTINCT FROM true OR
         api_oid IN (queue_audit_owner,audit_writer_owner) OR
         (current_role_superuser IS DISTINCT FROM true AND queue_audit_owner IS DISTINCT FROM current_role_oid) OR
         queue_trigger_count<>1 OR queue_audit_trigger_count<>1 OR queue_writer_trigger_count<>1 OR queue_audit_truncate_trigger_count<>1 OR
         NOT EXISTS (SELECT 1 FROM unnest(queue_guard_config) AS config(config_value)
          WHERE pg_catalog.regexp_replace(config.config_value,'[[:space:]]','','g')='search_path=pg_catalog,public,pg_temp') OR
         NOT EXISTS (SELECT 1 FROM unnest(queue_audit_owner_config) AS config(config_value)
          WHERE pg_catalog.regexp_replace(config.config_value,'[[:space:]]','','g')='search_path=pg_catalog,public,pg_temp') OR
         NOT EXISTS (SELECT 1 FROM unnest(audit_writer_config) AS config(config_value)
          WHERE pg_catalog.regexp_replace(config.config_value,'[[:space:]]','','g')='search_path=pg_catalog,public,pg_temp') OR
         NOT pg_catalog.has_table_privilege(api_oid,'public.tournament_event_match_queue','SELECT') OR
         NOT pg_catalog.has_table_privilege(api_oid,'public.tournament_event_match_queue','INSERT') OR
         NOT pg_catalog.has_table_privilege(api_oid,'public.tournament_event_match_queue','UPDATE') OR
         pg_catalog.has_table_privilege(api_oid,'public.tournament_event_match_queue','DELETE') OR
         pg_catalog.has_table_privilege(api_oid,'public.tournament_event_match_queue','TRUNCATE') OR
         NOT pg_catalog.has_table_privilege(api_oid,'public.tournament_event_match_queue_audit','SELECT') OR
         pg_catalog.has_table_privilege(api_oid,'public.tournament_event_match_queue_audit','INSERT') OR
         pg_catalog.has_table_privilege(api_oid,'public.tournament_event_match_queue_audit','UPDATE') OR
         pg_catalog.has_table_privilege(api_oid,'public.tournament_event_match_queue_audit','DELETE') OR
         pg_catalog.has_table_privilege(api_oid,'public.tournament_event_match_queue_audit','TRUNCATE') OR
         pg_catalog.has_any_column_privilege(api_oid,'public.tournament_event_match_queue_audit','INSERT') OR
         pg_catalog.has_any_column_privilege(api_oid,'public.tournament_event_match_queue_audit','UPDATE') OR
         pg_catalog.has_any_column_privilege(api_oid,'public.tournament_event_match_queue_audit','REFERENCES') OR
         EXISTS (
           SELECT 1 FROM pg_catalog.pg_class relation_row
           CROSS JOIN LATERAL pg_catalog.aclexplode(relation_row.relacl) acl
           WHERE relation_row.oid='public.tournament_event_match_queue_audit'::regclass
             AND acl.grantee IN (0,api_oid)
             AND acl.privilege_type IN ('INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER')
         ) OR EXISTS (
           SELECT 1 FROM pg_catalog.pg_attribute attribute_row
           CROSS JOIN LATERAL pg_catalog.aclexplode(attribute_row.attacl) acl
           WHERE attribute_row.attrelid='public.tournament_event_match_queue_audit'::regclass
             AND attribute_row.attnum>0 AND NOT attribute_row.attisdropped
             AND acl.grantee IN (0,api_oid)
             AND acl.privilege_type IN ('INSERT','UPDATE','REFERENCES')
         ) OR
         NOT pg_catalog.has_sequence_privilege(api_oid,'public.tournament_event_match_queue_audit_id_seq','USAGE') OR
         NOT pg_catalog.has_sequence_privilege(api_oid,'public.tournament_event_match_queue_audit_id_seq','SELECT') THEN
        RAISE EXCEPTION 'Migration 025 could not verify restricted queue permissions and active audit guards.';
      END IF;
    END $migration_025_event_queue_postflight$;
  `);
};

export const down = (pgm) => pgm.sql(DOWN_SQL);
