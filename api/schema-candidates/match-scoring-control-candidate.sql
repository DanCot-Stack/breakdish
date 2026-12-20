-- Review-only candidate. This file is deliberately outside api/migrations.
-- Do not execute until the production runtime role, grant target, and audit
-- writer ownership/permissions have been verified and separately approved.

CREATE TABLE public.match_scoring_controls (
  match_id uuid PRIMARY KEY
    REFERENCES public.matches(id) ON DELETE RESTRICT,
  operator_user_id text NOT NULL
    REFERENCES public."user"(id) ON DELETE RESTRICT,
  control_version bigint NOT NULL DEFAULT 1 CHECK (control_version > 0),
  heartbeat_at timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  lease_expires_at timestamptz NOT NULL,
  transition_type varchar(32) NOT NULL CHECK (transition_type IN (
    'recovery_claim', 'voluntary_transfer', 'opponent_takeover',
    'event_admin_takeover', 'operator_recovery'
  )),
  transition_actor_user_id text NOT NULL
    REFERENCES public."user"(id) ON DELETE RESTRICT,
  transition_reason varchar(500),
  expected_match_revision bigint NOT NULL CHECK (expected_match_revision >= 0),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  CHECK (lease_expires_at > heartbeat_at),
  CHECK (transition_type = 'voluntary_transfer' OR COALESCE(length(pg_catalog.btrim(transition_reason)) > 0, false))
);

CREATE TABLE public.match_scoring_handover_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  match_id uuid NOT NULL REFERENCES public.matches(id) ON DELETE RESTRICT,
  control_version bigint NOT NULL CHECK (control_version > 0),
  previous_operator_user_id text REFERENCES public."user"(id) ON DELETE RESTRICT,
  operator_user_id text NOT NULL REFERENCES public."user"(id) ON DELETE RESTRICT,
  actor_user_id text NOT NULL REFERENCES public."user"(id) ON DELETE RESTRICT,
  transition_type varchar(32) NOT NULL CHECK (transition_type IN (
    'recovery_claim', 'voluntary_transfer', 'opponent_takeover',
    'event_admin_takeover', 'operator_recovery'
  )),
  reason varchar(500),
  expected_match_revision bigint NOT NULL CHECK (expected_match_revision >= 0),
  occurred_at timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  UNIQUE (match_id, control_version),
  CHECK (transition_type = 'voluntary_transfer' OR COALESCE(length(pg_catalog.btrim(reason)) > 0, false))
);
CREATE INDEX match_scoring_handover_events_timeline
  ON public.match_scoring_handover_events(match_id, occurred_at, id);

CREATE FUNCTION public.breakdish_guard_match_scoring_control_version()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.control_version <> 1 THEN
      RAISE EXCEPTION 'Initial scoring-control version must be one.' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.match_id IS DISTINCT FROM OLD.match_id THEN
    RAISE EXCEPTION 'A scoring-control row cannot be reassigned to another match.' USING ERRCODE = '23514';
  END IF;

  IF ROW(NEW.operator_user_id, NEW.transition_type, NEW.transition_actor_user_id,
         NEW.transition_reason, NEW.expected_match_revision)
       IS DISTINCT FROM
     ROW(OLD.operator_user_id, OLD.transition_type, OLD.transition_actor_user_id,
         OLD.transition_reason, OLD.expected_match_revision) THEN
    IF NEW.control_version <> OLD.control_version + 1 THEN
      RAISE EXCEPTION 'A scoring-control transition must advance its version exactly once.' USING ERRCODE = '23514';
    END IF;
  ELSIF NEW.control_version <> OLD.control_version THEN
    RAISE EXCEPTION 'Heartbeat updates cannot change the scoring-control version.' USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$$;
CREATE TRIGGER match_scoring_controls_version_guard
  BEFORE INSERT OR UPDATE ON public.match_scoring_controls
  FOR EACH ROW EXECUTE FUNCTION public.breakdish_guard_match_scoring_control_version();

CREATE FUNCTION public.breakdish_match_scoring_handover_append_only()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'Scoring handover history is append-only.' USING ERRCODE = '55000';
END;
$$;
CREATE TRIGGER match_scoring_handover_events_append_only
  BEFORE UPDATE OR DELETE ON public.match_scoring_handover_events
  FOR EACH ROW EXECUTE FUNCTION public.breakdish_match_scoring_handover_append_only();
CREATE TRIGGER match_scoring_handover_events_no_truncate
  BEFORE TRUNCATE ON public.match_scoring_handover_events
  FOR EACH STATEMENT EXECUTE FUNCTION public.breakdish_match_scoring_handover_append_only();

-- The trigger writer is created under the migration executor, owns no runtime
-- login credentials, uses a fixed search_path, and writes both the dedicated
-- handover ledger and the existing match revision/audit stream. Runtime direct
-- INSERT/UPDATE/DELETE grants are intentionally absent from this proposal.
CREATE FUNCTION public.breakdish_audit_match_scoring_control()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.control_version = OLD.control_version THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'INSERT' THEN
    INSERT INTO public.match_scoring_handover_events (
      match_id, control_version, previous_operator_user_id, operator_user_id,
      actor_user_id, transition_type, reason, expected_match_revision
    ) VALUES (
      NEW.match_id, NEW.control_version, NULL, NEW.operator_user_id,
      NEW.transition_actor_user_id, NEW.transition_type, NEW.transition_reason,
      NEW.expected_match_revision
    );
    INSERT INTO public.match_audit_events (
      match_id, actor_user_id, action_type, previous_value, new_value
    ) VALUES (
      NEW.match_id, NEW.transition_actor_user_id, 'scoring_control_changed', NULL,
      pg_catalog.jsonb_build_object(
        'operatorUserId', NEW.operator_user_id,
        'controlVersion', NEW.control_version,
        'transitionType', NEW.transition_type,
        'expectedMatchRevision', NEW.expected_match_revision
      )
    );
    RETURN NEW;
  END IF;

  INSERT INTO public.match_scoring_handover_events (
    match_id, control_version, previous_operator_user_id, operator_user_id,
    actor_user_id, transition_type, reason, expected_match_revision
  ) VALUES (
    NEW.match_id, NEW.control_version, OLD.operator_user_id, NEW.operator_user_id,
    NEW.transition_actor_user_id, NEW.transition_type, NEW.transition_reason,
    NEW.expected_match_revision
  );
  INSERT INTO public.match_audit_events (
    match_id, actor_user_id, action_type, previous_value, new_value
  ) VALUES (
    NEW.match_id, NEW.transition_actor_user_id, 'scoring_control_changed',
    pg_catalog.jsonb_build_object(
      'operatorUserId', OLD.operator_user_id,
      'controlVersion', OLD.control_version
    ),
    pg_catalog.jsonb_build_object(
      'operatorUserId', NEW.operator_user_id,
      'controlVersion', NEW.control_version,
      'transitionType', NEW.transition_type,
      'expectedMatchRevision', NEW.expected_match_revision
    )
  );
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.breakdish_audit_match_scoring_control() FROM PUBLIC;
CREATE TRIGGER match_scoring_controls_audit
  AFTER INSERT OR UPDATE ON public.match_scoring_controls
  FOR EACH ROW EXECUTE FUNCTION public.breakdish_audit_match_scoring_control();

REVOKE ALL ON public.match_scoring_controls FROM PUBLIC;
REVOKE ALL ON public.match_scoring_handover_events FROM PUBLIC;

-- These functions are the only proposed runtime boundary. They derive the
-- actor from the request transaction's actor GUC, lock the canonical match
-- row before checking the revision, and keep direct table access revoked.
-- No runtime-role EXECUTE grant is included until the actual role is verified.
CREATE FUNCTION public.breakdish_match_scoring_actor_is_player(p_match_id uuid, p_actor_id text)
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.match_participants mp
    WHERE mp.match_id = p_match_id AND mp.user_id = p_actor_id
  ) OR EXISTS (
    SELECT 1 FROM public.matches m
    JOIN public.team_registrations tr
      ON tr.league_id = m.league_id AND tr.season_id = m.season_id
     AND tr.team_id IN (m.home_team_id, m.away_team_id)
    JOIN public.league_memberships lm
      ON lm.league_id = tr.league_id AND lm.user_id = tr.user_id AND lm.status = 'active'
    WHERE m.id = p_match_id AND m.match_type = 'team_league'
      AND tr.user_id = p_actor_id AND tr.ended_at IS NULL
  );
$$;

CREATE FUNCTION public.breakdish_match_scoring_actor_is_manager(p_match_id uuid, p_actor_id text)
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.platform_roles pr
    WHERE pr.user_id = p_actor_id AND pr.role = 'super_admin'
  ) OR EXISTS (
    SELECT 1 FROM public.matches m
    WHERE m.id = p_match_id AND (
      (m.match_type = 'team_league' AND EXISTS (
        SELECT 1 FROM public.league_memberships lm
        WHERE lm.league_id = m.league_id AND lm.user_id = p_actor_id
          AND lm.status = 'active' AND lm.role IN ('owner', 'administrator')
      ))
      OR (m.match_type = 'tournament_flyer' AND EXISTS (
        SELECT 1 FROM public.tournament_events e
        WHERE e.id = m.tournament_event_id
          AND (e.created_by = p_actor_id
            OR public.breakdish_event_has_permission(e.id, p_actor_id, 'manage_draw')
            OR public.breakdish_event_has_permission(e.id, p_actor_id, 'manage_disputes'))
      ))
      OR (m.match_type = 'money_match' AND EXISTS (
        SELECT 1 FROM public.money_match_terms mt
        WHERE mt.match_id = m.id AND mt.appointed_admin_id = p_actor_id
      ))
    )
  );
$$;

CREATE FUNCTION public.breakdish_get_match_scoring_control(p_match_id uuid)
RETURNS TABLE (
  match_id uuid,
  match_status varchar,
  operator_user_id text,
  operator_display_name text,
  control_version bigint,
  heartbeat_at timestamptz,
  lease_expires_at timestamptz,
  expected_match_revision bigint,
  current_match_revision text,
  actor_is_operator boolean,
  actor_can_score boolean
)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  actor_id text := nullif(pg_catalog.current_setting('breakdish.actor_user_id', true), '');
BEGIN
  IF actor_id IS NULL
     OR (NOT public.breakdish_match_scoring_actor_is_player(p_match_id, actor_id)
         AND NOT public.breakdish_match_scoring_actor_is_manager(p_match_id, actor_id)) THEN
    RAISE EXCEPTION 'Scoring control is unavailable for this match.' USING ERRCODE = '42501', CONSTRAINT = 'match_scoring_control_permission';
  END IF;

  RETURN QUERY
    SELECT m.id, m.status::varchar, c.operator_user_id,
      coalesce(operator_profile.display_name,operator_user.name)::text, c.control_version,
      c.heartbeat_at, c.lease_expires_at, c.expected_match_revision,
      coalesce((SELECT max(a.id)::text FROM public.match_audit_events a WHERE a.match_id = m.id), '0'),
      (c.operator_user_id = actor_id),
      (m.status = 'in_progress' AND c.operator_user_id = actor_id
        AND c.lease_expires_at > pg_catalog.clock_timestamp())
    FROM public.matches m
    LEFT JOIN public.match_scoring_controls c ON c.match_id = m.id
    LEFT JOIN public."user" operator_user ON operator_user.id = c.operator_user_id
    LEFT JOIN public.player_profiles operator_profile ON operator_profile.user_id = c.operator_user_id
    WHERE m.id = p_match_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'This match could not be found.' USING ERRCODE = 'P0002';
  END IF;
END;
$$;

CREATE FUNCTION public.breakdish_transition_match_scoring_control(
  p_match_id uuid,
  p_target_operator_user_id text,
  p_transition_type varchar,
  p_reason varchar,
  p_expected_match_revision bigint
)
RETURNS TABLE (
  match_id uuid,
  operator_user_id text,
  control_version bigint,
  heartbeat_at timestamptz,
  lease_expires_at timestamptz,
  expected_match_revision bigint
)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  actor_id text := nullif(pg_catalog.current_setting('breakdish.actor_user_id', true), '');
  match_row public.matches%ROWTYPE;
  control_row public.match_scoring_controls%ROWTYPE;
  control_exists boolean := false;
  actor_is_player boolean := false;
  target_is_player boolean := false;
  actor_is_manager boolean := false;
  current_revision bigint;
  next_version bigint;
  clean_reason text;
  now_at timestamptz := pg_catalog.clock_timestamp();
BEGIN
  IF actor_id IS NULL THEN
    RAISE EXCEPTION 'Sign in to manage scoring control.' USING ERRCODE = '42501', CONSTRAINT = 'match_scoring_control_permission';
  END IF;
  IF p_transition_type IS NULL
     OR p_transition_type NOT IN ('recovery_claim','voluntary_transfer','opponent_takeover','event_admin_takeover','operator_recovery') THEN
    RAISE EXCEPTION 'Unsupported scoring-control transition.' USING ERRCODE = '22023';
  END IF;
  clean_reason := pg_catalog.btrim(coalesce(p_reason, ''));
  IF pg_catalog.char_length(clean_reason) > 500
     OR clean_reason ~ '[[:cntrl:]]'
     OR (p_transition_type <> 'voluntary_transfer' AND clean_reason = '') THEN
    RAISE EXCEPTION 'A valid reason is required for this scoring-control transition.' USING ERRCODE = '22023';
  END IF;
  IF p_transition_type = 'voluntary_transfer' AND clean_reason = '' THEN
    clean_reason := 'Voluntary scoring handover';
  END IF;
  IF p_expected_match_revision IS NULL OR p_expected_match_revision < 0 THEN
    RAISE EXCEPTION 'Reload the saved match before changing scoring control.' USING ERRCODE = '22023';
  END IF;

  SELECT m.* INTO match_row FROM public.matches m WHERE m.id = p_match_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'This match could not be found.' USING ERRCODE = 'P0002'; END IF;
  IF match_row.status <> 'in_progress' THEN
    RAISE EXCEPTION 'Scoring control is available only for an active match.' USING ERRCODE = '55000', CONSTRAINT = 'match_scoring_control_state';
  END IF;
  SELECT coalesce(max(a.id), 0) INTO current_revision
    FROM public.match_audit_events a WHERE a.match_id = p_match_id;
  IF current_revision <> p_expected_match_revision THEN
    RAISE EXCEPTION 'The saved match changed. Reload it before changing scoring control.' USING ERRCODE = '40001', CONSTRAINT = 'match_scoring_control_stale_revision';
  END IF;

  actor_is_player := public.breakdish_match_scoring_actor_is_player(p_match_id, actor_id);
  target_is_player := public.breakdish_match_scoring_actor_is_player(p_match_id, p_target_operator_user_id);
  actor_is_manager := public.breakdish_match_scoring_actor_is_manager(p_match_id, actor_id);
  SELECT c.* INTO control_row FROM public.match_scoring_controls c
    WHERE c.match_id = p_match_id FOR UPDATE;
  control_exists := FOUND;

  IF p_transition_type = 'recovery_claim' THEN
    IF control_exists OR p_target_operator_user_id IS DISTINCT FROM actor_id
       OR (NOT actor_is_player AND NOT actor_is_manager) THEN
      RAISE EXCEPTION 'Scoring control is already assigned or you are not authorized.' USING ERRCODE = '42501', CONSTRAINT = 'match_scoring_control_permission';
    END IF;
    next_version := 1;
  ELSIF p_transition_type = 'voluntary_transfer' THEN
    IF NOT control_exists OR control_row.operator_user_id IS DISTINCT FROM actor_id
       OR (NOT actor_is_player AND NOT actor_is_manager)
       OR p_target_operator_user_id IS NULL OR p_target_operator_user_id = actor_id OR NOT target_is_player THEN
      RAISE EXCEPTION 'Only a currently authorized scorer can transfer control to another registered match player.' USING ERRCODE = '42501', CONSTRAINT = 'match_scoring_control_permission';
    END IF;
    next_version := control_row.control_version + 1;
  ELSIF p_transition_type = 'opponent_takeover' THEN
    IF NOT control_exists OR control_row.operator_user_id = actor_id OR NOT actor_is_player
       OR control_row.lease_expires_at > now_at OR p_target_operator_user_id IS DISTINCT FROM actor_id THEN
      RAISE EXCEPTION 'The current scoring operator has not become inactive or you are not an eligible match player.' USING ERRCODE = '42501', CONSTRAINT = 'match_scoring_control_permission';
    END IF;
    next_version := control_row.control_version + 1;
  ELSIF p_transition_type = 'event_admin_takeover' THEN
    IF NOT actor_is_manager OR p_target_operator_user_id IS DISTINCT FROM actor_id THEN
      RAISE EXCEPTION 'Only an authorized competition administrator can take over scoring.' USING ERRCODE = '42501', CONSTRAINT = 'match_scoring_control_permission';
    END IF;
    next_version := CASE WHEN control_exists THEN control_row.control_version + 1 ELSE 1 END;
  ELSE
    IF NOT control_exists OR control_row.operator_user_id IS DISTINCT FROM actor_id
       OR control_row.lease_expires_at > now_at
       OR (NOT actor_is_player AND NOT actor_is_manager)
       OR p_target_operator_user_id IS DISTINCT FROM actor_id THEN
      RAISE EXCEPTION 'Scoring control cannot be recovered by this account.' USING ERRCODE = '42501', CONSTRAINT = 'match_scoring_control_permission';
    END IF;
    next_version := control_row.control_version + 1;
  END IF;

  IF control_exists THEN
    RETURN QUERY UPDATE public.match_scoring_controls c
      SET operator_user_id = p_target_operator_user_id,
          control_version = next_version,
          heartbeat_at = now_at,
          lease_expires_at = now_at + interval '90 seconds',
          transition_type = p_transition_type,
          transition_actor_user_id = actor_id,
          transition_reason = clean_reason,
          expected_match_revision = current_revision,
          updated_at = now_at
      WHERE c.match_id = p_match_id
      RETURNING c.match_id,c.operator_user_id,c.control_version,c.heartbeat_at,c.lease_expires_at,c.expected_match_revision;
  ELSE
    RETURN QUERY INSERT INTO public.match_scoring_controls AS c (
      match_id,operator_user_id,control_version,heartbeat_at,lease_expires_at,
      transition_type,transition_actor_user_id,transition_reason,expected_match_revision,updated_at
    ) VALUES (
      p_match_id,p_target_operator_user_id,1,now_at,now_at + interval '90 seconds',
      p_transition_type,actor_id,clean_reason,current_revision,now_at
    ) RETURNING c.match_id,c.operator_user_id,c.control_version,c.heartbeat_at,c.lease_expires_at,c.expected_match_revision;
  END IF;
END;
$$;

CREATE FUNCTION public.breakdish_heartbeat_match_scoring_control(
  p_match_id uuid,
  p_expected_match_revision bigint
)
RETURNS TABLE (
  match_id uuid,
  operator_user_id text,
  control_version bigint,
  heartbeat_at timestamptz,
  lease_expires_at timestamptz,
  expected_match_revision bigint
)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  actor_id text := nullif(pg_catalog.current_setting('breakdish.actor_user_id', true), '');
  match_row public.matches%ROWTYPE;
  actor_is_player boolean := false;
  actor_is_manager boolean := false;
  current_revision bigint;
  now_at timestamptz := pg_catalog.clock_timestamp();
BEGIN
  SELECT m.* INTO match_row FROM public.matches m WHERE m.id = p_match_id FOR UPDATE;
  IF NOT FOUND OR match_row.status <> 'in_progress' OR actor_id IS NULL THEN
    RAISE EXCEPTION 'The active scoring session is unavailable.' USING ERRCODE = '42501', CONSTRAINT = 'match_scoring_control_permission';
  END IF;
  actor_is_player := public.breakdish_match_scoring_actor_is_player(p_match_id, actor_id);
  actor_is_manager := public.breakdish_match_scoring_actor_is_manager(p_match_id, actor_id);
  IF NOT actor_is_player AND NOT actor_is_manager THEN
    RAISE EXCEPTION 'The active scoring session is unavailable.' USING ERRCODE = '42501', CONSTRAINT = 'match_scoring_control_permission';
  END IF;
  SELECT coalesce(max(a.id),0) INTO current_revision
    FROM public.match_audit_events a WHERE a.match_id = p_match_id;
  IF p_expected_match_revision IS NULL OR current_revision <> p_expected_match_revision THEN
    RAISE EXCEPTION 'The saved match changed. Reload it before continuing.' USING ERRCODE = '40001', CONSTRAINT = 'match_scoring_control_stale_revision';
  END IF;
  RETURN QUERY UPDATE public.match_scoring_controls c
    SET heartbeat_at = now_at, lease_expires_at = now_at + interval '90 seconds', updated_at = now_at
    WHERE c.match_id = p_match_id AND c.operator_user_id = actor_id AND c.lease_expires_at > now_at
    RETURNING c.match_id,c.operator_user_id,c.control_version,c.heartbeat_at,c.lease_expires_at,c.expected_match_revision;
  IF NOT FOUND THEN RAISE EXCEPTION 'Scoring control expired. Recover it before continuing.' USING ERRCODE = '42501', CONSTRAINT = 'match_scoring_control_permission'; END IF;
END;
$$;

CREATE FUNCTION public.breakdish_assert_match_scoring_operator(
  p_match_id uuid,
  p_expected_match_revision bigint
)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  actor_id text := nullif(pg_catalog.current_setting('breakdish.actor_user_id', true), '');
  actor_is_player boolean := false;
  actor_is_manager boolean := false;
  current_revision bigint;
BEGIN
  IF actor_id IS NULL THEN RAISE EXCEPTION 'Sign in to score this match.' USING ERRCODE = '42501', CONSTRAINT = 'match_scoring_control_permission'; END IF;
  PERFORM 1 FROM public.matches m WHERE m.id = p_match_id AND m.status = 'in_progress' FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'This match is not active.' USING ERRCODE = '55000', CONSTRAINT = 'match_scoring_control_state'; END IF;
  actor_is_player := public.breakdish_match_scoring_actor_is_player(p_match_id, actor_id);
  actor_is_manager := public.breakdish_match_scoring_actor_is_manager(p_match_id, actor_id);
  IF NOT actor_is_player AND NOT actor_is_manager THEN
    RAISE EXCEPTION 'You are no longer authorized to operate this match.' USING ERRCODE = '42501', CONSTRAINT = 'match_scoring_control_permission';
  END IF;
  SELECT coalesce(max(a.id),0) INTO current_revision FROM public.match_audit_events a WHERE a.match_id = p_match_id;
  IF p_expected_match_revision IS NULL OR current_revision <> p_expected_match_revision THEN
    RAISE EXCEPTION 'The saved match changed. Reload before scoring.' USING ERRCODE = '40001', CONSTRAINT = 'match_scoring_control_stale_revision';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.match_scoring_controls c
    WHERE c.match_id = p_match_id AND c.operator_user_id = actor_id
      AND c.lease_expires_at > pg_catalog.clock_timestamp()
  ) THEN
    RAISE EXCEPTION 'Only the current scoring operator can change this scoreboard.' USING ERRCODE = '42501', CONSTRAINT = 'match_scoring_control_permission';
  END IF;
  RETURN true;
END;
$$;

REVOKE ALL ON FUNCTION public.breakdish_match_scoring_actor_is_player(uuid,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.breakdish_match_scoring_actor_is_manager(uuid,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.breakdish_get_match_scoring_control(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.breakdish_transition_match_scoring_control(uuid,text,varchar,varchar,bigint) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.breakdish_heartbeat_match_scoring_control(uuid,bigint) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.breakdish_assert_match_scoring_operator(uuid,bigint) FROM PUBLIC;
