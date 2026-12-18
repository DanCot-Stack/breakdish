-- TEST-ONLY CANDIDATE — NOT A DEPLOYMENT MIGRATION.
-- This file is outside api/migrations and is not applied by normal migration discovery.
-- It may be exercised only by a separately authorized disposable DB-04 acceptance run.
-- It deliberately reuses migrations 021–022 event ownership/assignment permission records.
-- A bounded player-authored description is private report content; credentials, tokens,
-- cookies, contact data, provider
-- configuration, external delivery, API-role grants, or production seed. No
-- notification provider is activated; this schema only records in-platform intents.
-- The only proposed role is a constrained NOLOGIN audit writer for trigger-owned history.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

DO $db04_candidate_preflight$
DECLARE migration_names text[];
BEGIN
  IF current_database() <> 'breakdish_event_engine_025_test' OR
     session_user <> 'postgres' OR current_user <> 'postgres' THEN
    RAISE EXCEPTION 'DB-04 candidate is restricted to its exact isolated integration database.';
  END IF;
  SELECT array_agg(name ORDER BY id) INTO migration_names
    FROM public.breakdish_app_migrations;
  IF migration_names IS DISTINCT FROM ARRAY[
    '001_initial_profiles_and_leagues','002_league_membership_workflow','003_seasons_divisions_teams',
    '004_auditable_team_signings','005_protect_registration_history','006_require_official_start_for_signings',
    '007_match_categories_and_practice_stats','008_doubles_league_match_sides','009_fixture_round_numbers',
    '010_platform_roles','011_backup_super_admin','012_test_only_practice_matches','013_race_to_match_formats',
    '014_versioned_league_standings','015_persisted_tournament_events','016_practice_invitations',
    '017_verified_match_venues','018_super_admin_player_profile_audit','019_guest_opponents_and_casual_singles',
    '020_match_venue_audit_noop','021_event_creator_ownership','022_owner_managed_event_administrators',
    '023_event_fixture_match_link','024_event_table_auto_release','025_persisted_event_match_queue'
  ]::text[] THEN
    RAISE EXCEPTION 'DB-04 candidate requires the exact ordered 001–025 migration ledger.';
  END IF;
  IF to_regclass('public.breakdish_problem_reports') IS NOT NULL OR
     to_regclass('public.breakdish_problem_report_events') IS NOT NULL OR
     to_regclass('public.breakdish_notification_outbox') IS NOT NULL OR
     to_regclass('public.breakdish_notification_attempts') IS NOT NULL THEN
    RAISE EXCEPTION 'DB-04 candidate objects already exist; the candidate is one-shot.';
  END IF;
  IF to_regclass('public.tournament_event_assignments') IS NULL OR
     to_regclass('public.tournament_events') IS NULL OR
     to_regclass('public.platform_roles') IS NULL OR
     to_regclass('public.matches') IS NULL OR
     to_regprocedure('public.breakdish_event_has_permission(uuid,text,text)') IS NULL THEN
    RAISE EXCEPTION 'DB-04 requires the canonical event, match, role and permission structures from migrations 001–025.';
  END IF;
END;
$db04_candidate_preflight$;

DO $db04_candidate_writer_role$
DECLARE executor_role text := current_user;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles
                  WHERE rolname=executor_role AND rolsuper=true) OR
     EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname='breakdish_db04_audit_writer') THEN
    RAISE EXCEPTION 'DB-04 requires the isolated superuser executor and an unused candidate writer role.';
  END IF;
  EXECUTE 'CREATE ROLE breakdish_db04_audit_writer NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS';
  EXECUTE pg_catalog.format('GRANT %I TO %I WITH SET TRUE, INHERIT FALSE',
    'breakdish_db04_audit_writer',executor_role);
  EXECUTE 'GRANT USAGE, CREATE ON SCHEMA public TO breakdish_db04_audit_writer';
  EXECUTE 'GRANT SELECT (id,created_by) ON public.tournament_events TO breakdish_db04_audit_writer';
  EXECUTE 'GRANT SELECT (user_id,role) ON public.platform_roles TO breakdish_db04_audit_writer';
  EXECUTE 'GRANT SELECT (event_id,user_id,revoked_at,permissions) ON public.tournament_event_assignments TO breakdish_db04_audit_writer';
  EXECUTE 'GRANT SELECT (id,tournament_event_id) ON public.matches TO breakdish_db04_audit_writer';
  EXECUTE 'GRANT EXECUTE ON FUNCTION public.breakdish_event_has_permission(uuid,text,text) TO breakdish_db04_audit_writer';
END;
$db04_candidate_writer_role$;

-- Reports retain controlled category/status codes, canonical record references, and a
-- bounded player-authored description. Raw browser/server diagnostics are omitted.
CREATE TABLE public.breakdish_problem_reports (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  reference uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),
  report_kind varchar(20) NOT NULL CHECK (report_kind IN (
    'player_report','event_incident','system_incident'
  )),
  reporter_user_id text REFERENCES public."user"(id) ON DELETE RESTRICT,
  event_id uuid REFERENCES public.tournament_events(id) ON DELETE RESTRICT,
  match_id uuid REFERENCES public.matches(id) ON DELETE RESTRICT,
  summary_code varchar(40) NOT NULL CHECK (summary_code IN (
    'scoring-dispute','incorrect-result','fixture-problem','player-eligibility',
    'event-administration','authentication-failure','database-failure',
    'match-save-failure','platform-outage','security-incident','cross-event-impact',
    'api-server-error','api-network-error','match-save-conflict','frontend-runtime-error',
    'other'
  )),
  severity varchar(12) NOT NULL DEFAULT 'warning' CHECK (severity IN (
    'info','warning','high','critical'
  )),
  description text NOT NULL CHECK (
    char_length(description) BETWEEN 10 AND 2000 AND description=btrim(description) AND
    description !~ E'[\x01-\x08\x0B\x0C\x0E-\x1F\x7F]'
  ),
  status varchar(16) NOT NULL DEFAULT 'reported' CHECK (status IN (
    'reported','acknowledged','investigating','escalated','resolved'
  )),
  resolution_code varchar(40) CHECK (resolution_code IS NULL OR resolution_code IN (
    'corrected','duplicate','not-reproducible','referred','no-action','other'
  )),
  idempotency_key varchar(160) NOT NULL,
  reported_at timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  resolved_at timestamptz,
  resolved_by text REFERENCES public."user"(id) ON DELETE RESTRICT,
  CONSTRAINT breakdish_problem_report_scope CHECK (
    (report_kind='player_report' AND reporter_user_id IS NOT NULL) OR
    (report_kind='event_incident' AND reporter_user_id IS NOT NULL AND event_id IS NOT NULL) OR
    (report_kind='system_incident' AND reporter_user_id IS NULL AND event_id IS NULL)
  ),
  CONSTRAINT breakdish_problem_report_resolution CHECK (
    (status='resolved' AND resolved_at IS NOT NULL AND resolved_by IS NOT NULL AND resolution_code IS NOT NULL) OR
    (status<>'resolved' AND resolved_at IS NULL AND resolved_by IS NULL AND resolution_code IS NULL)
  ),
  CONSTRAINT breakdish_problem_report_idempotency UNIQUE (report_kind, reporter_user_id, idempotency_key)
);
CREATE INDEX breakdish_problem_reports_reporter_timeline
  ON public.breakdish_problem_reports(reporter_user_id, reported_at DESC, id)
  WHERE reporter_user_id IS NOT NULL;
CREATE INDEX breakdish_problem_reports_event_queue
  ON public.breakdish_problem_reports(event_id, status, reported_at, id)
  WHERE event_id IS NOT NULL;
CREATE INDEX breakdish_problem_reports_platform_queue
  ON public.breakdish_problem_reports(status, severity, reported_at, id)
  WHERE report_kind='system_incident';
CREATE UNIQUE INDEX breakdish_problem_reports_system_idempotency
  ON public.breakdish_problem_reports(idempotency_key)
  WHERE report_kind='system_incident';

CREATE TABLE public.breakdish_problem_report_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  report_id uuid NOT NULL REFERENCES public.breakdish_problem_reports(id) ON DELETE RESTRICT,
  actor_user_id text REFERENCES public."user"(id) ON DELETE RESTRICT,
  action varchar(20) NOT NULL CHECK (action IN (
    'reported','acknowledged','investigating','escalated','resolved'
  )),
  previous_status varchar(16) CHECK (previous_status IS NULL OR previous_status IN (
    'reported','acknowledged','investigating','escalated','resolved'
  )),
  new_status varchar(16) NOT NULL CHECK (new_status IN (
    'reported','acknowledged','investigating','escalated','resolved'
  )),
  action_code varchar(40) CHECK (action_code IS NULL OR action_code IN (
    'corrected','duplicate','not-reproducible','referred','no-action','other'
  )),
  occurred_at timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  UNIQUE (report_id, action, occurred_at)
);
CREATE INDEX breakdish_problem_report_events_timeline
  ON public.breakdish_problem_report_events(report_id, occurred_at, id);

-- In-platform problem-report notices only. Direct match-result notifications
-- remain in DB-02 so their participant/revision contract is tested with scoring.
CREATE TABLE public.breakdish_notification_outbox (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  recipient_user_id text NOT NULL REFERENCES public."user"(id) ON DELETE RESTRICT,
  scope varchar(12) NOT NULL CHECK (scope IN ('platform','event')),
  event_id uuid REFERENCES public.tournament_events(id) ON DELETE RESTRICT,
  report_id uuid REFERENCES public.breakdish_problem_reports(id) ON DELETE RESTRICT,
  template_code varchar(40) NOT NULL CHECK (template_code IN (
    'problem-reported','problem-status-changed','system-event-impact'
  )),
  summary_code varchar(40) CHECK (summary_code IS NULL OR summary_code IN (
    'scoring-dispute','incorrect-result','fixture-problem','player-eligibility',
    'event-administration','authentication-failure','database-failure',
    'match-save-failure','platform-outage','security-incident','cross-event-impact',
    'api-server-error','api-network-error','match-save-conflict','frontend-runtime-error','other'
  )),
  dedupe_key varchar(220) NOT NULL UNIQUE,
  delivery_state varchar(12) NOT NULL DEFAULT 'pending' CHECK (delivery_state IN (
    'pending','delivered','cancelled'
  )),
  created_at timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  delivered_at timestamptz,
  cancelled_at timestamptz,
  CONSTRAINT breakdish_notification_scope_shape CHECK (
    (scope='platform' AND event_id IS NULL) OR
    (scope='event' AND event_id IS NOT NULL)
  ),
  CONSTRAINT breakdish_notification_subject_shape CHECK (
    (report_id IS NOT NULL AND template_code IN ('problem-reported','problem-status-changed')) OR
    (report_id IS NULL AND template_code='system-event-impact' AND scope='event')
  ),
  CONSTRAINT breakdish_notification_delivery_time CHECK (
    (delivery_state='delivered' AND delivered_at IS NOT NULL AND cancelled_at IS NULL) OR
    (delivery_state='cancelled' AND cancelled_at IS NOT NULL AND delivered_at IS NULL) OR
    (delivery_state='pending' AND delivered_at IS NULL AND cancelled_at IS NULL)
  )
);
CREATE INDEX breakdish_notification_pending
  ON public.breakdish_notification_outbox(created_at, id)
  WHERE delivery_state='pending';
CREATE INDEX breakdish_notification_recipient
  ON public.breakdish_notification_outbox(recipient_user_id, created_at DESC, id);

CREATE TABLE public.breakdish_notification_attempts (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  notification_id uuid NOT NULL REFERENCES public.breakdish_notification_outbox(id) ON DELETE RESTRICT,
  attempt_number integer NOT NULL CHECK (attempt_number > 0),
  outcome varchar(24) NOT NULL CHECK (outcome IN (
    'delivered','transient-failure','permanent-failure','permission-revoked','cancelled'
  )),
  failure_code varchar(40) CHECK (failure_code IS NULL OR failure_code IN (
    'recipient-unavailable','permission-revoked','target-revision-stale','temporary-store-error','unknown'
  )),
  attempted_at timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  UNIQUE (notification_id, attempt_number),
  CHECK ((outcome='delivered' AND failure_code IS NULL) OR
         (outcome<>'delivered' AND failure_code IS NOT NULL))
);
CREATE INDEX breakdish_notification_attempts_timeline
  ON public.breakdish_notification_attempts(notification_id, attempt_number);

CREATE FUNCTION public.breakdish_db04_append_only()
RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
  RAISE EXCEPTION 'DB-04 history rows are append-only.' USING ERRCODE='55000';
END;
$$;
REVOKE ALL ON FUNCTION public.breakdish_db04_append_only() FROM PUBLIC;
CREATE TRIGGER breakdish_problem_report_events_append_only
  BEFORE UPDATE OR DELETE ON public.breakdish_problem_report_events
  FOR EACH ROW EXECUTE FUNCTION public.breakdish_db04_append_only();
CREATE TRIGGER breakdish_problem_report_events_no_truncate
  BEFORE TRUNCATE ON public.breakdish_problem_report_events
  FOR EACH STATEMENT EXECUTE FUNCTION public.breakdish_db04_append_only();
CREATE TRIGGER breakdish_notification_attempts_append_only
  BEFORE UPDATE OR DELETE ON public.breakdish_notification_attempts
  FOR EACH ROW EXECUTE FUNCTION public.breakdish_db04_append_only();
CREATE TRIGGER breakdish_notification_attempts_no_truncate
  BEFORE TRUNCATE ON public.breakdish_notification_attempts
  FOR EACH STATEMENT EXECUTE FUNCTION public.breakdish_db04_append_only();

CREATE FUNCTION public.breakdish_validate_problem_report()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE actor_id text; linked_event_id uuid;
BEGIN
  actor_id := nullif(current_setting('breakdish.actor_user_id', true), '');
  IF TG_OP='INSERT' THEN
    IF NEW.status<>'reported' OR NEW.resolved_at IS NOT NULL OR
       NEW.resolved_by IS NOT NULL OR NEW.resolution_code IS NOT NULL THEN
      RAISE EXCEPTION 'New problem reports must start in the reported state.'
        USING ERRCODE='23514', CONSTRAINT='breakdish_problem_report_initial_state';
    END IF;
    IF NEW.report_kind IN ('player_report','event_incident') AND
       (actor_id IS NULL OR actor_id IS DISTINCT FROM NEW.reporter_user_id) THEN
      RAISE EXCEPTION 'A problem report must match the authenticated reporter.'
        USING ERRCODE='23514', CONSTRAINT='breakdish_problem_report_actor_scope';
    END IF;
    IF NEW.report_kind='system_incident' AND actor_id IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM public.platform_roles role_row
       WHERE role_row.user_id=actor_id AND role_row.role='super_admin'
    ) THEN
      RAISE EXCEPTION 'System incidents require a trusted platform administrator context.'
        USING ERRCODE='42501', CONSTRAINT='breakdish_problem_report_system_scope';
    END IF;
    IF NEW.match_id IS NOT NULL THEN
      SELECT match_row.tournament_event_id INTO linked_event_id
        FROM public.matches match_row WHERE match_row.id=NEW.match_id;
      IF NOT FOUND OR linked_event_id IS DISTINCT FROM NEW.event_id THEN
        RAISE EXCEPTION 'Problem report match and event scope do not match.'
          USING ERRCODE='23514', CONSTRAINT='breakdish_problem_report_match_scope';
      END IF;
    END IF;
    RETURN NEW;
  END IF;

  IF ROW(NEW.id,NEW.reference,NEW.report_kind,NEW.reporter_user_id,NEW.event_id,NEW.match_id,
         NEW.summary_code,NEW.severity,NEW.description,NEW.idempotency_key,NEW.reported_at)
       IS DISTINCT FROM
     ROW(OLD.id,OLD.reference,OLD.report_kind,OLD.reporter_user_id,OLD.event_id,OLD.match_id,
         OLD.summary_code,OLD.severity,OLD.description,OLD.idempotency_key,OLD.reported_at) THEN
    RAISE EXCEPTION 'Problem report identity and content are immutable.'
      USING ERRCODE='55000', CONSTRAINT='breakdish_problem_report_immutable';
  END IF;
  IF NEW.status=OLD.status THEN
    RAISE EXCEPTION 'Problem report updates must record a new status transition.'
      USING ERRCODE='23514', CONSTRAINT='breakdish_problem_report_transition';
  END IF;
  IF actor_id IS NULL OR NOT (
    EXISTS (SELECT 1 FROM public.platform_roles role_row
             WHERE role_row.user_id=actor_id AND role_row.role='super_admin') OR
    (OLD.event_id IS NOT NULL AND public.breakdish_event_has_permission(OLD.event_id,actor_id,'manage_disputes'))
  ) THEN
    RAISE EXCEPTION 'Problem report status changes require a platform or scoped event administrator.'
      USING ERRCODE='42501', CONSTRAINT='breakdish_problem_report_update_permission';
  END IF;
  IF NOT (
    (OLD.status='reported' AND NEW.status IN ('acknowledged','investigating','escalated','resolved')) OR
    (OLD.status='acknowledged' AND NEW.status IN ('investigating','escalated','resolved')) OR
    (OLD.status='investigating' AND NEW.status IN ('acknowledged','escalated','resolved')) OR
    (OLD.status='escalated' AND NEW.status IN ('investigating','resolved'))
  ) THEN
    RAISE EXCEPTION 'Problem report status transition is invalid.'
      USING ERRCODE='23514', CONSTRAINT='breakdish_problem_report_transition';
  END IF;
  IF NEW.status='resolved' THEN
    IF NEW.resolved_by IS DISTINCT FROM actor_id OR NEW.resolved_at IS NULL OR NEW.resolution_code IS NULL THEN
      RAISE EXCEPTION 'Resolution requires the authorized actor and a controlled resolution code.'
        USING ERRCODE='23514', CONSTRAINT='breakdish_problem_report_resolution_actor';
    END IF;
  ELSIF ROW(NEW.resolved_at,NEW.resolved_by,NEW.resolution_code)
          IS DISTINCT FROM ROW(OLD.resolved_at,OLD.resolved_by,OLD.resolution_code) THEN
    RAISE EXCEPTION 'Resolution fields may change only when a report is resolved.'
      USING ERRCODE='23514', CONSTRAINT='breakdish_problem_report_resolution_actor';
  END IF;
  NEW.updated_at := pg_catalog.clock_timestamp();
  INSERT INTO public.breakdish_problem_report_events(
    report_id,actor_user_id,action,previous_status,new_status,action_code
  ) VALUES (NEW.id,actor_id,NEW.status,OLD.status,NEW.status,NEW.resolution_code);
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.breakdish_validate_problem_report() FROM PUBLIC;
CREATE TRIGGER breakdish_problem_reports_validate
  BEFORE INSERT OR UPDATE ON public.breakdish_problem_reports
  FOR EACH ROW EXECUTE FUNCTION public.breakdish_validate_problem_report();
CREATE TRIGGER breakdish_problem_reports_no_truncate
  BEFORE TRUNCATE ON public.breakdish_problem_reports
  FOR EACH STATEMENT EXECUTE FUNCTION public.breakdish_db04_append_only();

CREATE FUNCTION public.breakdish_record_problem_report_creation()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
BEGIN
  INSERT INTO public.breakdish_problem_report_events(report_id,actor_user_id,action,new_status)
    VALUES(NEW.id,nullif(current_setting('breakdish.actor_user_id',true),''),'reported',NEW.status);

  -- Notifications are durable, in-platform intents only. Event reports reach
  -- the owner and currently delegated administrators with a private view;
  -- account/platform reports reach Super Admins. No external delivery occurs.
  IF NEW.event_id IS NOT NULL THEN
    INSERT INTO public.breakdish_notification_outbox(
      recipient_user_id,scope,event_id,report_id,template_code,summary_code,dedupe_key
    )
    SELECT recipients.user_id,'event',NEW.event_id,NEW.id,'problem-reported',NEW.summary_code,
      'problem-reported:'||NEW.id::text||':'||pg_catalog.md5(recipients.user_id)
    FROM (
      SELECT event_row.created_by AS user_id
        FROM public.tournament_events event_row WHERE event_row.id=NEW.event_id
      UNION
      SELECT assignment_row.user_id
        FROM public.tournament_event_assignments assignment_row
       WHERE assignment_row.event_id=NEW.event_id AND assignment_row.revoked_at IS NULL
         AND (assignment_row.permissions->'view_private'='true'::jsonb OR
              assignment_row.permissions->'manage_disputes'='true'::jsonb OR
              assignment_row.permissions->'manage_event'='true'::jsonb)
    ) recipients
    WHERE recipients.user_id IS NOT NULL;
  ELSE
    INSERT INTO public.breakdish_notification_outbox(
      recipient_user_id,scope,event_id,report_id,template_code,summary_code,dedupe_key
    )
    SELECT role_row.user_id,'platform',NULL,NEW.id,'problem-reported',NEW.summary_code,
      'problem-reported:'||NEW.id::text||':'||pg_catalog.md5(role_row.user_id)
      FROM public.platform_roles role_row
     WHERE role_row.role='super_admin';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.breakdish_record_problem_report_creation() FROM PUBLIC;
CREATE TRIGGER breakdish_problem_reports_creation_event
  AFTER INSERT ON public.breakdish_problem_reports
  FOR EACH ROW EXECUTE FUNCTION public.breakdish_record_problem_report_creation();

CREATE FUNCTION public.breakdish_record_problem_report_status_notice()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE history_id bigint;
BEGIN
  IF NEW.report_kind='system_incident' OR NEW.reporter_user_id IS NULL THEN
    RETURN NEW;
  END IF;
  SELECT event_row.id INTO history_id
    FROM public.breakdish_problem_report_events event_row
   WHERE event_row.report_id=NEW.id AND event_row.action=NEW.status
     AND event_row.new_status=NEW.status
   ORDER BY event_row.id DESC LIMIT 1;
  IF history_id IS NULL THEN
    RAISE EXCEPTION 'Problem report status history is missing.'
      USING ERRCODE='23514', CONSTRAINT='breakdish_problem_report_status_history';
  END IF;
  INSERT INTO public.breakdish_notification_outbox(
    recipient_user_id,scope,event_id,report_id,template_code,summary_code,dedupe_key
  ) VALUES (
    NEW.reporter_user_id,CASE WHEN NEW.event_id IS NULL THEN 'platform' ELSE 'event' END,
    NEW.event_id,NEW.id,'problem-status-changed',NEW.summary_code,
    'problem-status:'||history_id::text||':'||pg_catalog.md5(NEW.reporter_user_id)
  );
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.breakdish_record_problem_report_status_notice() FROM PUBLIC;
CREATE TRIGGER breakdish_problem_reports_status_notice
  AFTER UPDATE OF status ON public.breakdish_problem_reports
  FOR EACH ROW WHEN (OLD.status IS DISTINCT FROM NEW.status)
  EXECUTE FUNCTION public.breakdish_record_problem_report_status_notice();

CREATE FUNCTION public.breakdish_validate_notification_outbox()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE actor_id text; report_row public.breakdish_problem_reports%ROWTYPE;
BEGIN
  actor_id := nullif(current_setting('breakdish.actor_user_id', true), '');
  IF TG_OP='INSERT' THEN
    IF NEW.report_id IS NOT NULL THEN
      SELECT * INTO report_row FROM public.breakdish_problem_reports WHERE id=NEW.report_id;
      IF NOT FOUND OR report_row.event_id IS DISTINCT FROM NEW.event_id OR
         report_row.summary_code IS DISTINCT FROM NEW.summary_code THEN
        RAISE EXCEPTION 'Problem notification does not match the report scope.'
          USING ERRCODE='23514', CONSTRAINT='breakdish_notification_report_scope';
      END IF;
      IF NEW.template_code='problem-status-changed' AND
         (NEW.recipient_user_id IS DISTINCT FROM report_row.reporter_user_id OR
          report_row.report_kind='system_incident') THEN
        RAISE EXCEPTION 'Status notices may only return to the original non-system reporter.'
          USING ERRCODE='42501', CONSTRAINT='breakdish_notification_reporter_scope';
      END IF;
      IF NEW.template_code='problem-reported' AND NEW.scope='event' AND NOT (
        EXISTS (SELECT 1 FROM public.tournament_events event_row
                 WHERE event_row.id=NEW.event_id AND event_row.created_by=NEW.recipient_user_id) OR
        EXISTS (SELECT 1 FROM public.tournament_event_assignments assignment_row
                 WHERE assignment_row.event_id=NEW.event_id AND assignment_row.user_id=NEW.recipient_user_id
                   AND assignment_row.revoked_at IS NULL AND (
                     assignment_row.permissions -> 'view_private'='true'::jsonb OR
                     assignment_row.permissions -> 'manage_disputes'='true'::jsonb OR
                     assignment_row.permissions -> 'manage_event'='true'::jsonb
                   ))
      ) THEN
        RAISE EXCEPTION 'Event notification recipient has no current private event permission.'
          USING ERRCODE='42501', CONSTRAINT='breakdish_notification_event_recipient';
      END IF;
      IF report_row.report_kind='system_incident' AND NEW.scope<>'platform' THEN
        RAISE EXCEPTION 'System incident notifications must remain platform scoped.'
          USING ERRCODE='23514', CONSTRAINT='breakdish_notification_system_scope';
      END IF;
    END IF;
    IF NEW.scope='platform' THEN
      IF NOT (
         EXISTS (SELECT 1 FROM public.platform_roles role_row
                  WHERE role_row.user_id=actor_id AND role_row.role='super_admin') OR
         (NEW.template_code='problem-reported' AND NEW.report_id IS NOT NULL AND
          actor_id=report_row.reporter_user_id AND report_row.report_kind='player_report')
      ) OR NOT (
         EXISTS (SELECT 1 FROM public.platform_roles role_row
                  WHERE role_row.user_id=NEW.recipient_user_id AND role_row.role='super_admin') OR
         (NEW.template_code='problem-status-changed' AND NEW.report_id IS NOT NULL AND
          NEW.recipient_user_id=report_row.reporter_user_id AND report_row.report_kind<>'system_incident')
      ) THEN
        RAISE EXCEPTION 'Platform notifications require an authorized operator and permitted recipient.'
          USING ERRCODE='42501', CONSTRAINT='breakdish_notification_platform_scope';
      END IF;
    ELSIF NEW.report_id IS NULL AND NOT (
      EXISTS (SELECT 1 FROM public.tournament_events event_row
               WHERE event_row.id=NEW.event_id AND event_row.created_by=NEW.recipient_user_id) OR
      EXISTS (SELECT 1 FROM public.tournament_event_assignments assignment_row
               WHERE assignment_row.event_id=NEW.event_id AND assignment_row.user_id=NEW.recipient_user_id
                 AND assignment_row.revoked_at IS NULL AND (
                   assignment_row.permissions -> 'view_private'='true'::jsonb OR
                   assignment_row.permissions -> 'manage_disputes'='true'::jsonb OR
                   assignment_row.permissions -> 'manage_event'='true'::jsonb
                 ))
    ) THEN
      RAISE EXCEPTION 'Event notification recipient has no current private event permission.'
        USING ERRCODE='42501', CONSTRAINT='breakdish_notification_event_recipient';
    END IF;
    IF actor_id IS NULL OR NOT (
      EXISTS (SELECT 1 FROM public.platform_roles role_row
               WHERE role_row.user_id=actor_id AND role_row.role='super_admin') OR
      (NEW.template_code='problem-reported' AND NEW.report_id IS NOT NULL AND
       actor_id=report_row.reporter_user_id AND report_row.report_kind<>'system_incident') OR
      (NEW.template_code='problem-status-changed' AND NEW.report_id IS NOT NULL AND
       NEW.event_id IS NOT NULL AND
       public.breakdish_event_has_permission(NEW.event_id,actor_id,'manage_disputes'))
    ) THEN
      RAISE EXCEPTION 'Notification enqueue requires platform or scoped event authority.'
        USING ERRCODE='42501', CONSTRAINT='breakdish_notification_enqueue_permission';
    END IF;
    IF NEW.template_code='system-event-impact' AND NEW.summary_code IS NOT NULL THEN
      RAISE EXCEPTION 'Event impact notices must not expose platform incident categories.'
        USING ERRCODE='23514', CONSTRAINT='breakdish_notification_impact_minimization';
    END IF;
    RETURN NEW;
  END IF;
  IF ROW(NEW.id,NEW.recipient_user_id,NEW.scope,NEW.event_id,NEW.report_id,
         NEW.template_code,NEW.summary_code,NEW.dedupe_key,NEW.created_at)
       IS DISTINCT FROM
     ROW(OLD.id,OLD.recipient_user_id,OLD.scope,OLD.event_id,OLD.report_id,
         OLD.template_code,OLD.summary_code,OLD.dedupe_key,OLD.created_at) THEN
    RAISE EXCEPTION 'Notification target and content are immutable.' USING ERRCODE='55000';
  END IF;
  IF OLD.delivery_state<>'pending' OR NEW.delivery_state NOT IN ('delivered','cancelled') OR
     actor_id IS NULL OR NOT EXISTS (
       SELECT 1 FROM public.platform_roles role_row
        WHERE role_row.user_id=actor_id AND role_row.role='super_admin'
     ) THEN
    RAISE EXCEPTION 'Only a pending notification may be finalized by an authorized platform operator.'
      USING ERRCODE='42501', CONSTRAINT='breakdish_notification_finalize_permission';
  END IF;
  IF NEW.delivery_state='delivered' THEN
    NEW.delivered_at := pg_catalog.clock_timestamp();
    NEW.cancelled_at := NULL;
  ELSE
    NEW.cancelled_at := pg_catalog.clock_timestamp();
    NEW.delivered_at := NULL;
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.breakdish_validate_notification_outbox() FROM PUBLIC;
CREATE TRIGGER breakdish_notification_outbox_validate
  BEFORE INSERT OR UPDATE ON public.breakdish_notification_outbox
  FOR EACH ROW EXECUTE FUNCTION public.breakdish_validate_notification_outbox();
CREATE TRIGGER breakdish_notification_outbox_no_truncate
  BEFORE TRUNCATE ON public.breakdish_notification_outbox
  FOR EACH STATEMENT EXECUTE FUNCTION public.breakdish_db04_append_only();

CREATE FUNCTION public.breakdish_validate_notification_attempt()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE delivery_state text; expected_attempt integer; actor_id text;
BEGIN
  actor_id := nullif(current_setting('breakdish.actor_user_id',true),'');
  IF actor_id IS NULL OR NOT EXISTS (
    SELECT 1 FROM public.platform_roles role_row
     WHERE role_row.user_id=actor_id AND role_row.role='super_admin'
  ) THEN
    RAISE EXCEPTION 'Notification attempt recording requires an authorized platform operator.'
      USING ERRCODE='42501', CONSTRAINT='breakdish_notification_attempt_permission';
  END IF;
  SELECT outbox_row.delivery_state INTO delivery_state
    FROM public.breakdish_notification_outbox outbox_row WHERE outbox_row.id=NEW.notification_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Notification attempt requires an existing outbox row.'
      USING ERRCODE='23503', CONSTRAINT='breakdish_notification_attempt_parent';
  END IF;
  SELECT coalesce(max(attempt_row.attempt_number),0)+1 INTO expected_attempt
    FROM public.breakdish_notification_attempts attempt_row
   WHERE attempt_row.notification_id=NEW.notification_id;
  IF NEW.attempt_number<>expected_attempt OR
     (NEW.outcome='delivered' AND delivery_state<>'delivered') OR
     (NEW.outcome IN ('transient-failure','permanent-failure') AND delivery_state<>'pending') OR
     (NEW.outcome IN ('permission-revoked','cancelled') AND delivery_state<>'cancelled') THEN
    RAISE EXCEPTION 'Notification attempt sequence or result does not match durable delivery state.'
      USING ERRCODE='23514', CONSTRAINT='breakdish_notification_attempt_state';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.breakdish_validate_notification_attempt() FROM PUBLIC;
CREATE TRIGGER breakdish_notification_attempts_validate
  BEFORE INSERT ON public.breakdish_notification_attempts
  FOR EACH ROW EXECUTE FUNCTION public.breakdish_validate_notification_attempt();

REVOKE ALL ON public.breakdish_problem_reports FROM PUBLIC;
REVOKE ALL ON public.breakdish_problem_report_events FROM PUBLIC;
REVOKE ALL ON public.breakdish_notification_outbox FROM PUBLIC;
REVOKE ALL ON public.breakdish_notification_attempts FROM PUBLIC;

GRANT SELECT,INSERT ON public.breakdish_problem_report_events TO breakdish_db04_audit_writer;
GRANT USAGE ON SEQUENCE public.breakdish_problem_report_events_id_seq TO breakdish_db04_audit_writer;
GRANT INSERT ON public.breakdish_notification_outbox TO breakdish_db04_audit_writer;
GRANT SELECT ON public.breakdish_problem_reports TO breakdish_db04_audit_writer;
GRANT SELECT ON public.breakdish_notification_outbox TO breakdish_db04_audit_writer;
GRANT SELECT (notification_id,attempt_number, outcome) ON public.breakdish_notification_attempts TO breakdish_db04_audit_writer;
ALTER FUNCTION public.breakdish_validate_problem_report() OWNER TO breakdish_db04_audit_writer;
ALTER FUNCTION public.breakdish_record_problem_report_creation() OWNER TO breakdish_db04_audit_writer;
ALTER FUNCTION public.breakdish_record_problem_report_status_notice() OWNER TO breakdish_db04_audit_writer;
ALTER FUNCTION public.breakdish_validate_notification_outbox() OWNER TO breakdish_db04_audit_writer;
ALTER FUNCTION public.breakdish_validate_notification_attempt() OWNER TO breakdish_db04_audit_writer;
REVOKE breakdish_db04_audit_writer FROM CURRENT_USER;
REVOKE CREATE ON SCHEMA public FROM breakdish_db04_audit_writer;

DO $db04_candidate_postflight$
DECLARE writer_oid oid; executor_oid oid;
BEGIN
  SELECT oid INTO writer_oid FROM pg_catalog.pg_roles
   WHERE rolname='breakdish_db04_audit_writer' AND NOT rolcanlogin AND NOT rolsuper
     AND NOT rolcreatedb AND NOT rolcreaterole AND NOT rolreplication AND NOT rolbypassrls AND NOT rolinherit;
  SELECT oid INTO executor_oid FROM pg_catalog.pg_roles WHERE rolname=current_user;
  IF writer_oid IS NULL OR executor_oid IS NULL OR
     EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members membership_row
              WHERE membership_row.roleid=writer_oid OR membership_row.member=writer_oid) OR
     pg_catalog.has_schema_privilege(writer_oid,'public','CREATE') OR
     pg_catalog.has_table_privilege(writer_oid,'public.breakdish_problem_reports','INSERT') OR
     pg_catalog.has_table_privilege(writer_oid,'public.breakdish_problem_reports','UPDATE') OR
     pg_catalog.has_table_privilege(writer_oid,'public.breakdish_problem_reports','DELETE') OR
     NOT pg_catalog.has_table_privilege(writer_oid,'public.breakdish_problem_report_events','SELECT') OR
     NOT pg_catalog.has_table_privilege(writer_oid,'public.breakdish_problem_report_events','INSERT') OR
     pg_catalog.has_table_privilege(writer_oid,'public.breakdish_problem_report_events','UPDATE') OR
     pg_catalog.has_table_privilege(writer_oid,'public.breakdish_problem_report_events','DELETE') OR
     pg_catalog.has_table_privilege(writer_oid,'public.breakdish_notification_outbox','UPDATE') OR
     pg_catalog.has_table_privilege(writer_oid,'public.breakdish_notification_outbox','DELETE') OR
     pg_catalog.has_table_privilege(writer_oid,'public.breakdish_notification_attempts','INSERT') OR
     pg_catalog.has_table_privilege(writer_oid,'public.breakdish_notification_attempts','UPDATE') OR
     pg_catalog.has_table_privilege(writer_oid,'public.breakdish_notification_attempts','DELETE') THEN
    RAISE EXCEPTION 'DB-04 audit writer postflight found unexpected role membership or table privileges.';
  END IF;
  IF (SELECT count(*) FROM pg_catalog.pg_proc function_row
     WHERE function_row.proowner=writer_oid AND function_row.proname IN (
         'breakdish_validate_problem_report','breakdish_record_problem_report_creation',
         'breakdish_record_problem_report_status_notice',
         'breakdish_validate_notification_outbox','breakdish_validate_notification_attempt'
       ) AND function_row.prosecdef AND
         pg_catalog.array_to_string(function_row.proconfig,';') ~
           '(^|;)search_path=pg_catalog,[[:space:]]*public,[[:space:]]*pg_temp($|;)')<>5 THEN
    RAISE EXCEPTION 'DB-04 trigger writer ownership or hardened function search_path is incomplete.';
  END IF;
END;
$db04_candidate_postflight$;
COMMIT;
