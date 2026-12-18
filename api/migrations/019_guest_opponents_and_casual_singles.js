const API_ROLE_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/;
const GUEST_FUNCTION_OWNER = "breakdish_guest_match_fn_owner";

function configuredApiRole() {
  const role = process.env.API_DATABASE_ROLE?.trim();
  if (!role) throw new Error("Migration 019 requires API_DATABASE_ROLE so guest-match runtime grants can be applied explicitly.");
  if (!API_ROLE_PATTERN.test(role)) {
    throw new Error("API_DATABASE_ROLE must be a PostgreSQL role identifier, not a connection string.");
  }
  return `"${role.replaceAll('"', '""')}"`;
}

const UP_SQL = (apiRoleLiteral) => `
  -- Preserve existing views and ACLs: DROP EXPRESSION keeps the stored column
  -- and dependent view references, then a BEFORE trigger maintains its value.
  ALTER TABLE matches ALTER COLUMN is_official DROP EXPRESSION;
  CREATE FUNCTION breakdish_set_match_official() RETURNS trigger
    LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
  BEGIN
    NEW.is_official := NEW.match_type NOT IN ('practice', 'casual_singles');
    RETURN NEW;
  END;
  $$;
  REVOKE ALL ON FUNCTION breakdish_set_match_official() FROM PUBLIC;
  CREATE TRIGGER matches_set_official
    BEFORE INSERT OR UPDATE OF match_type, is_official ON matches
    FOR EACH ROW EXECUTE FUNCTION breakdish_set_match_official();

  ALTER TABLE matches DROP CONSTRAINT matches_match_type_check;
  ALTER TABLE matches ADD CONSTRAINT matches_match_type_check
    CHECK (match_type IN ('team_league', 'singles_league', 'doubles_league', 'tournament_flyer', 'money_match', 'practice', 'casual_singles'));
  ALTER TABLE matches DROP CONSTRAINT matches_check3;
  ALTER TABLE matches ADD CONSTRAINT matches_casual_category_scope_check CHECK (
    (match_type = 'team_league' AND league_id IS NOT NULL AND season_id IS NOT NULL AND home_team_id IS NOT NULL AND away_team_id IS NOT NULL AND tournament_event_id IS NULL)
    OR (match_type IN ('singles_league', 'doubles_league') AND league_id IS NOT NULL AND season_id IS NOT NULL AND home_team_id IS NULL AND away_team_id IS NULL AND tournament_event_id IS NULL)
    OR (match_type = 'tournament_flyer' AND tournament_event_id IS NOT NULL AND league_id IS NULL AND season_id IS NULL AND division_id IS NULL AND home_team_id IS NULL AND away_team_id IS NULL)
    OR (match_type IN ('money_match', 'practice', 'casual_singles') AND league_id IS NULL AND season_id IS NULL AND division_id IS NULL AND tournament_event_id IS NULL AND home_team_id IS NULL AND away_team_id IS NULL)
  );
  ALTER TABLE matches DROP CONSTRAINT matches_confirmation_mode_check;
  ALTER TABLE matches ADD CONSTRAINT matches_confirmation_mode_check
    CHECK (confirmation_mode IN ('both_sides', 'owner_attestation'));
  ALTER TABLE matches ADD CONSTRAINT matches_owner_attestation_scope_check
    CHECK (confirmation_mode <> 'owner_attestation' OR match_type IN ('practice', 'casual_singles'));

  /* BREAK_DISH_MIGRATION_STEP: 019_guest_function_owner_setup */
  DO $migration_019_guest_function_owner_preflight$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = current_user AND rolcreaterole AND NOT rolsuper) THEN
      RAISE EXCEPTION 'Migration 019 requires the approved non-superuser CREATEROLE migration executor for its isolated trigger-function owner.';
    END IF;
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = '${GUEST_FUNCTION_OWNER}') THEN
      RAISE EXCEPTION 'Migration 019 found an unexpected pre-existing guest match function-owner role.';
    END IF;
  END $migration_019_guest_function_owner_preflight$;
  CREATE ROLE ${GUEST_FUNCTION_OWNER}
    NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS;
  DO $migration_019_guest_function_owner_set$ BEGIN
    EXECUTE pg_catalog.format(
      'GRANT %I TO %I WITH SET TRUE, INHERIT FALSE',
      '${GUEST_FUNCTION_OWNER}', current_user
    );
    IF NOT pg_catalog.pg_has_role(current_user, '${GUEST_FUNCTION_OWNER}', 'SET') THEN
      RAISE EXCEPTION 'Migration 019 could not establish temporary SET authority to transfer the isolated guest trigger functions.';
    END IF;
  END $migration_019_guest_function_owner_set$;
  GRANT USAGE, CREATE ON SCHEMA public TO ${GUEST_FUNCTION_OWNER};

  CREATE TABLE match_guest_participants (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    match_id uuid NOT NULL UNIQUE REFERENCES matches(id) ON DELETE RESTRICT,
    side smallint NOT NULL CHECK (side IN (1, 2)),
    display_name varchar(80) NOT NULL,
    recorded_by text NOT NULL REFERENCES "user"(id) ON DELETE RESTRICT,
    recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT match_guest_display_name_valid CHECK (
      display_name = btrim(display_name)
      AND char_length(display_name) BETWEEN 1 AND 80
      AND display_name !~ '[[:cntrl:]]'
    ),
    UNIQUE (id, match_id, side)
  );
  REVOKE ALL ON match_guest_participants FROM PUBLIC;
  GRANT SELECT ON public.matches, public.match_participants, public.match_format_snapshots,
    public.match_format_snapshot_frames, public.match_frames, public.match_frame_players,
    public.practice_invitations, public.match_guest_participants TO ${GUEST_FUNCTION_OWNER};
  GRANT INSERT (match_id, actor_user_id, action_type, previous_value, new_value)
    ON public.match_audit_events TO ${GUEST_FUNCTION_OWNER};
  GRANT USAGE, SELECT ON SEQUENCE public.match_audit_events_id_seq TO ${GUEST_FUNCTION_OWNER};

  ALTER TABLE match_frame_players ADD COLUMN guest_participant_id uuid;
  ALTER TABLE match_frame_players DROP CONSTRAINT match_frame_players_check;
  ALTER TABLE match_frame_players ADD CONSTRAINT match_frame_players_identity_check CHECK (
    (user_id IS NOT NULL AND guest_participant_id IS NULL AND is_bye = false)
    OR (user_id IS NULL AND guest_participant_id IS NOT NULL AND is_bye = false)
    OR (user_id IS NULL AND guest_participant_id IS NULL AND is_bye = true)
  );
  ALTER TABLE match_frame_players ADD CONSTRAINT match_frame_players_guest_identity_fk
    FOREIGN KEY (guest_participant_id, match_id, side)
    REFERENCES match_guest_participants(id, match_id, side) ON DELETE RESTRICT;
  CREATE UNIQUE INDEX match_frame_players_one_guest_slot_per_frame
    ON match_frame_players(match_id, frame_number, guest_participant_id)
    WHERE guest_participant_id IS NOT NULL;

  CREATE FUNCTION breakdish_guard_guest_participant() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  DECLARE actor_id text;
          match_row matches%ROWTYPE;
          correction_reason text;
  BEGIN
    actor_id := nullif(current_setting('breakdish.actor_user_id', true), '');
    IF TG_OP = 'DELETE' THEN
      RAISE EXCEPTION 'Guest identity history cannot be deleted.' USING ERRCODE = '55000';
    END IF;
    SELECT * INTO match_row FROM matches WHERE id = NEW.match_id FOR KEY SHARE;
    IF NOT FOUND OR actor_id IS DISTINCT FROM match_row.created_by OR NEW.recorded_by IS DISTINCT FROM match_row.created_by THEN
      RAISE EXCEPTION 'A guest opponent must be recorded by the authenticated match creator.' USING ERRCODE = '42501', CONSTRAINT = 'match_guest_recorded_by_creator';
    END IF;
    IF TG_OP = 'INSERT' THEN
      IF match_row.match_type NOT IN ('practice', 'casual_singles') OR match_row.confirmation_mode <> 'owner_attestation'
         OR NEW.side NOT IN (1, 2) THEN
        RAISE EXCEPTION 'Guest identity is allowed only for an owner-attested Casual Singles or Practice match.' USING ERRCODE = '23514', CONSTRAINT = 'match_guest_mode_scope';
      END IF;
      RETURN NEW;
    END IF;
    IF NEW.id IS DISTINCT FROM OLD.id OR NEW.match_id IS DISTINCT FROM OLD.match_id
       OR NEW.side IS DISTINCT FROM OLD.side OR NEW.recorded_by IS DISTINCT FROM OLD.recorded_by
       OR NEW.recorded_at IS DISTINCT FROM OLD.recorded_at THEN
      RAISE EXCEPTION 'Guest identity provenance and match side are immutable.' USING ERRCODE = '55000';
    END IF;
    IF NEW.display_name IS DISTINCT FROM OLD.display_name AND match_row.started_at IS NOT NULL THEN
      correction_reason := nullif(btrim(current_setting('breakdish.guest_name_correction_reason', true)), '');
      IF current_setting('breakdish.allow_admin_amendment', true) IS DISTINCT FROM 'on' OR correction_reason IS NULL THEN
        RAISE EXCEPTION 'A guest name can change after match start only through a reasoned audited correction.' USING ERRCODE = '42501', CONSTRAINT = 'match_guest_name_correction_audited';
      END IF;
    END IF;
    RETURN NEW;
  END;
  $$;
  REVOKE ALL ON FUNCTION breakdish_guard_guest_participant() FROM PUBLIC;
  CREATE TRIGGER match_guest_participants_guard
    BEFORE INSERT OR UPDATE OR DELETE ON match_guest_participants
    FOR EACH ROW EXECUTE FUNCTION breakdish_guard_guest_participant();

  CREATE FUNCTION breakdish_audit_guest_participant() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  DECLARE actor_id text;
          action_name text;
          correction_reason text;
          previous_value jsonb;
          next_value jsonb;
  BEGIN
    actor_id := nullif(current_setting('breakdish.actor_user_id', true), '');
    IF actor_id IS NULL OR actor_id IS DISTINCT FROM NEW.recorded_by THEN
      RAISE EXCEPTION 'Guest identity audit requires its authenticated recorder.' USING ERRCODE = '23514';
    END IF;
    IF TG_OP = 'INSERT' THEN
      action_name := 'guest_opponent_recorded';
      previous_value := NULL;
      next_value := to_jsonb(NEW);
    ELSE
      action_name := CASE WHEN current_setting('breakdish.allow_admin_amendment', true) = 'on'
        THEN 'guest_name_corrected' ELSE 'guest_name_updated' END;
      previous_value := to_jsonb(OLD);
      correction_reason := nullif(btrim(current_setting('breakdish.guest_name_correction_reason', true)), '');
      next_value := to_jsonb(NEW) || CASE WHEN correction_reason IS NULL THEN '{}'::jsonb
        ELSE jsonb_build_object('correction_reason', correction_reason) END;
    END IF;
    INSERT INTO match_audit_events(match_id, actor_user_id, action_type, previous_value, new_value)
      VALUES (NEW.match_id, actor_id, action_name, previous_value, next_value);
    RETURN NEW;
  END;
  $$;
  REVOKE ALL ON FUNCTION breakdish_audit_guest_participant() FROM PUBLIC;
  CREATE TRIGGER match_guest_participants_audit
    AFTER INSERT OR UPDATE ON match_guest_participants
    FOR EACH ROW EXECUTE FUNCTION breakdish_audit_guest_participant();

  CREATE FUNCTION breakdish_verify_guest_match_identity() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  DECLARE match_key uuid;
          match_row matches%ROWTYPE;
          guest_row match_guest_participants%ROWTYPE;
          participant_count integer;
          owner_side smallint;
          guest_count integer;
  BEGIN
    IF TG_TABLE_NAME = 'matches' THEN
      IF TG_OP = 'DELETE' THEN match_key := OLD.id; ELSE match_key := NEW.id; END IF;
    ELSE
      IF TG_OP = 'DELETE' THEN match_key := OLD.match_id; ELSE match_key := NEW.match_id; END IF;
    END IF;
    SELECT * INTO match_row FROM matches WHERE id = match_key;
    IF NOT FOUND THEN RETURN NULL; END IF;
    SELECT count(*)::integer INTO guest_count FROM match_guest_participants WHERE match_id = match_key;
    IF match_row.match_type <> 'casual_singles' AND match_row.confirmation_mode <> 'owner_attestation' AND guest_count = 0 THEN
      RETURN NULL;
    END IF;
    IF match_row.match_type NOT IN ('casual_singles', 'practice') OR match_row.confirmation_mode <> 'owner_attestation'
       OR match_row.test_only IS TRUE OR match_row.practice_invitation_id IS NOT NULL
       OR match_row.league_id IS NOT NULL OR match_row.season_id IS NOT NULL OR match_row.division_id IS NOT NULL
       OR match_row.home_team_id IS NOT NULL OR match_row.away_team_id IS NOT NULL OR match_row.tournament_event_id IS NOT NULL
       OR guest_count <> 1 THEN
      RAISE EXCEPTION 'An owner-attested match requires exactly one private match-scoped guest and no competition link.' USING ERRCODE = '23514', CONSTRAINT = 'match_guest_identity_scope';
    END IF;
    SELECT * INTO guest_row FROM match_guest_participants WHERE match_id = match_key;
    SELECT count(*)::integer, min(side)::smallint INTO participant_count, owner_side
      FROM match_participants WHERE match_id = match_key AND user_id = match_row.created_by;
    IF participant_count <> 1 OR owner_side = guest_row.side OR
       (SELECT count(*) FROM match_participants WHERE match_id = match_key) <> 1 OR
       guest_row.recorded_by IS DISTINCT FROM match_row.created_by OR
       NOT EXISTS (SELECT 1 FROM match_format_snapshots fs WHERE fs.match_id = match_key AND fs.race_to IS NOT NULL) OR
       (SELECT count(*) FROM match_format_snapshot_frames sf JOIN match_format_snapshots fs ON fs.id = sf.snapshot_id
        WHERE fs.match_id = match_key) <> (SELECT 2 * fs.race_to - 1 FROM match_format_snapshots fs WHERE fs.match_id = match_key) OR
       EXISTS (SELECT 1 FROM match_format_snapshot_frames sf JOIN match_format_snapshots fs ON fs.id = sf.snapshot_id
               WHERE fs.match_id = match_key AND sf.frame_type <> 'singles') THEN
      RAISE EXCEPTION 'An owner-attested match requires one registered creator, one opposite-side guest and persisted Singles Race-to-Frames.' USING ERRCODE = '23514', CONSTRAINT = 'match_guest_exactly_two_sides';
    END IF;
    IF EXISTS (
      SELECT 1 FROM match_frames f JOIN match_format_snapshots fs ON fs.id = f.snapshot_id
      JOIN match_format_snapshot_frames sf ON sf.snapshot_id = fs.id AND sf.frame_number = f.frame_number
      WHERE f.match_id = match_key AND (
        (SELECT count(*) FROM match_frame_players fp WHERE fp.match_id = f.match_id AND fp.frame_number = f.frame_number) <> 2
        OR NOT EXISTS (SELECT 1 FROM match_frame_players fp WHERE fp.match_id = f.match_id AND fp.frame_number = f.frame_number AND fp.side = owner_side AND fp.user_id = match_row.created_by AND fp.guest_participant_id IS NULL AND fp.is_bye = false)
        OR NOT EXISTS (SELECT 1 FROM match_frame_players fp WHERE fp.match_id = f.match_id AND fp.frame_number = f.frame_number AND fp.side = guest_row.side AND fp.guest_participant_id = guest_row.id AND fp.user_id IS NULL AND fp.is_bye = false)
      )
    ) THEN
      RAISE EXCEPTION 'Every guest match frame must contain exactly its registered owner and match-scoped guest.' USING ERRCODE = '23514', CONSTRAINT = 'match_guest_frame_identity';
    END IF;
    RETURN NULL;
  END;
  $$;
  REVOKE ALL ON FUNCTION breakdish_verify_guest_match_identity() FROM PUBLIC;
  CREATE CONSTRAINT TRIGGER matches_guest_identity_consistency
    AFTER INSERT OR UPDATE ON matches DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW EXECUTE FUNCTION breakdish_verify_guest_match_identity();
  CREATE CONSTRAINT TRIGGER match_guest_participants_identity_consistency
    AFTER INSERT OR UPDATE OR DELETE ON match_guest_participants DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW EXECUTE FUNCTION breakdish_verify_guest_match_identity();
  CREATE CONSTRAINT TRIGGER match_participants_guest_identity_consistency
    AFTER INSERT OR UPDATE OR DELETE ON match_participants DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW EXECUTE FUNCTION breakdish_verify_guest_match_identity();
  CREATE CONSTRAINT TRIGGER match_frame_players_guest_identity_consistency
    AFTER INSERT OR UPDATE OR DELETE ON match_frame_players DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW EXECUTE FUNCTION breakdish_verify_guest_match_identity();

  /* BREAK_DISH_MIGRATION_STEP: 019_guest_function_owner_transfer */
  ALTER FUNCTION public.breakdish_guard_guest_participant() OWNER TO ${GUEST_FUNCTION_OWNER};
  ALTER FUNCTION public.breakdish_audit_guest_participant() OWNER TO ${GUEST_FUNCTION_OWNER};
  ALTER FUNCTION public.breakdish_verify_guest_match_identity() OWNER TO ${GUEST_FUNCTION_OWNER};
  REVOKE CREATE ON SCHEMA public FROM ${GUEST_FUNCTION_OWNER};

  CREATE OR REPLACE FUNCTION breakdish_check_bye_pairing() RETURNS trigger AS $$
  DECLARE match_key uuid;
          frame_key smallint;
          side_key smallint;
          frame_type text;
          bye_count integer;
          player_count integer;
  BEGIN
    IF TG_OP = 'DELETE' THEN match_key := OLD.match_id; frame_key := OLD.frame_number; side_key := OLD.side;
    ELSE match_key := NEW.match_id; frame_key := NEW.frame_number; side_key := NEW.side; END IF;
    SELECT sf.frame_type INTO frame_type FROM match_format_snapshot_frames sf
      JOIN match_format_snapshots s ON s.id = sf.snapshot_id WHERE s.match_id = match_key AND sf.frame_number = frame_key;
    SELECT count(*) FILTER (WHERE is_bye), count(*) FILTER (WHERE user_id IS NOT NULL OR guest_participant_id IS NOT NULL)
      INTO bye_count, player_count FROM match_frame_players WHERE match_id = match_key AND frame_number = frame_key AND side = side_key;
    IF bye_count > 0 AND player_count > 0 THEN
      RAISE EXCEPTION 'A side cannot combine a player and Bye in the same frame.' USING ERRCODE = '23514', CONSTRAINT = 'match_frame_no_partial_bye';
    END IF;
    IF frame_type = 'doubles' AND bye_count > 0 AND bye_count <> 2 THEN
      RAISE EXCEPTION 'A doubles Bye occupies both slots; partial doubles Byes are unresolved.' USING ERRCODE = '23514', CONSTRAINT = 'match_frame_full_doubles_bye';
    END IF;
    RETURN NULL;
  END;
  $$ LANGUAGE plpgsql;

  CREATE OR REPLACE FUNCTION breakdish_validate_frame_completion() RETURNS trigger AS $$
  DECLARE m matches%ROWTYPE;
          frame_type text;
          home_players integer;
          away_players integer;
          home_byes integer;
          away_byes integer;
          expected_slots integer;
  BEGIN
    IF NEW.status <> 'completed' THEN RETURN NEW; END IF;
    SELECT * INTO m FROM matches WHERE id = NEW.match_id FOR KEY SHARE;
    IF m.status IN ('completed', 'cancelled') AND current_setting('breakdish.allow_admin_amendment', true) IS DISTINCT FROM 'on' THEN
      RAISE EXCEPTION 'Final frame results require an audited administrator amendment.' USING ERRCODE = '23514';
    END IF;
    SELECT sf.frame_type INTO frame_type FROM match_format_snapshot_frames sf
      JOIN match_format_snapshots s ON s.id = sf.snapshot_id
      WHERE s.match_id = NEW.match_id AND sf.frame_number = NEW.frame_number;
    expected_slots := CASE frame_type WHEN 'singles' THEN 1 ELSE 2 END;
    SELECT count(*) FILTER (WHERE side = 1 AND (user_id IS NOT NULL OR guest_participant_id IS NOT NULL)),
           count(*) FILTER (WHERE side = 2 AND (user_id IS NOT NULL OR guest_participant_id IS NOT NULL)),
           count(*) FILTER (WHERE side = 1 AND is_bye), count(*) FILTER (WHERE side = 2 AND is_bye)
      INTO home_players, away_players, home_byes, away_byes
      FROM match_frame_players WHERE match_id = NEW.match_id AND frame_number = NEW.frame_number;
    IF NEW.outcome_type = 'played' AND (home_players <> expected_slots OR away_players <> expected_slots OR home_byes > 0 OR away_byes > 0) THEN
      RAISE EXCEPTION 'Played frames require the full player selection on both sides.' USING ERRCODE = '23514', CONSTRAINT = 'match_frame_players_required';
    END IF;
    IF NEW.outcome_type = 'bye' AND NOT (
      (home_byes = expected_slots AND away_players = expected_slots AND away_byes = 0 AND NEW.winner_side = 2)
      OR (away_byes = expected_slots AND home_players = expected_slots AND home_byes = 0 AND NEW.winner_side = 1)
    ) THEN
      RAISE EXCEPTION 'Bye frames require a complete Bye side and a valid opposing player or pair.' USING ERRCODE = '23514', CONSTRAINT = 'match_frame_bye_valid';
    END IF;
    IF NEW.outcome_type = 'forfeit' AND (home_byes > 0 OR away_byes > 0) THEN
      RAISE EXCEPTION 'Forfeit frames do not also record Bye slots.' USING ERRCODE = '23514';
    END IF;
    IF NEW.outcome_type IN ('bye', 'forfeit') AND EXISTS (SELECT 1 FROM match_frame_events WHERE match_id = NEW.match_id AND frame_number = NEW.frame_number) THEN
      RAISE EXCEPTION 'Bye and forfeit frames cannot receive Dish or Counter Dish events.' USING ERRCODE = '23514', CONSTRAINT = 'match_frame_no_decoration_on_bye';
    END IF;
    RETURN NEW;
  END;
  $$ LANGUAGE plpgsql;

  CREATE OR REPLACE FUNCTION breakdish_match_state_transition() RETURNS trigger AS $$
  DECLARE frame_count integer;
          complete_count integer;
          confirmation_count integer;
          open_dispute_count integer;
          latest_resolution timestamptz;
          latest_score_change timestamptz;
          money_ack_count integer;
          race_target smallint;
          side_one_wins integer;
          side_two_wins integer;
          owner_side smallint;
          allowed_race_reopen boolean := coalesce(current_setting('breakdish.allow_race_reopen', true) = 'on', false);
  BEGIN
    IF NEW.status IS DISTINCT FROM OLD.status THEN
      IF NOT (
        (OLD.status = 'scheduled' AND NEW.status IN ('in_progress', 'cancelled')) OR
        (OLD.status = 'in_progress' AND NEW.status IN ('awaiting_confirmation', 'cancelled')) OR
        (OLD.status = 'awaiting_confirmation' AND NEW.status IN ('disputed', 'completed', 'cancelled')) OR
        (OLD.status = 'disputed' AND NEW.status IN ('awaiting_confirmation', 'cancelled')) OR
        (OLD.status = 'disputed' AND NEW.status = 'in_progress' AND allowed_race_reopen)
      ) THEN
        RAISE EXCEPTION 'Invalid match state transition.' USING ERRCODE = '23514', CONSTRAINT = 'matches_status_transition';
      END IF;
      IF NEW.status = 'in_progress' THEN NEW.started_at := coalesce(NEW.started_at, clock_timestamp()); END IF;
      IF NEW.status IN ('in_progress', 'awaiting_confirmation', 'disputed', 'completed') AND NOT EXISTS (
        SELECT 1 FROM match_format_snapshots s JOIN match_format_snapshot_frames sf ON sf.snapshot_id = s.id WHERE s.match_id = NEW.id
      ) THEN RAISE EXCEPTION 'A match requires a non-empty format snapshot before it starts.' USING ERRCODE = '23514', CONSTRAINT = 'matches_format_snapshot_required'; END IF;
      IF NEW.status = 'cancelled' THEN NEW.cancelled_at := coalesce(NEW.cancelled_at, clock_timestamp()); END IF;
      IF NEW.status <> 'cancelled' THEN NEW.cancelled_at := NULL; END IF;

      SELECT race_to INTO race_target FROM match_format_snapshots WHERE match_id = NEW.id;
      IF NEW.status IN ('awaiting_confirmation', 'completed') AND race_target IS NOT NULL THEN
        SELECT count(*) FILTER (WHERE winner_side = 1)::integer,
               count(*) FILTER (WHERE winner_side = 2)::integer
          INTO side_one_wins, side_two_wins FROM match_frames
          WHERE match_id = NEW.id AND status = 'completed';
        IF (CASE WHEN side_one_wins >= race_target THEN 1 ELSE 0 END)
           + (CASE WHEN side_two_wins >= race_target THEN 1 ELSE 0 END) <> 1 THEN
          RAISE EXCEPTION 'Exactly one side must reach the configured Race-to target.'
            USING ERRCODE = '23514', CONSTRAINT = 'matches_race_target_required';
        END IF;
      ELSIF NEW.status = 'in_progress' AND OLD.status = 'disputed' AND allowed_race_reopen THEN
        SELECT race_to INTO race_target FROM match_format_snapshots WHERE match_id = NEW.id;
        SELECT count(*) FILTER (WHERE winner_side = 1)::integer,
               count(*) FILTER (WHERE winner_side = 2)::integer
          INTO side_one_wins, side_two_wins FROM match_frames
          WHERE match_id = NEW.id AND status = 'completed';
        IF race_target IS NULL OR side_one_wins >= race_target OR side_two_wins >= race_target THEN
          RAISE EXCEPTION 'A Race-to match can reopen only when no side has reached its target.'
            USING ERRCODE = '23514', CONSTRAINT = 'matches_race_reopen_target';
        END IF;
      END IF;

      IF NEW.status = 'awaiting_confirmation' AND race_target IS NULL THEN
        SELECT count(*), count(*) FILTER (WHERE status = 'completed')
          INTO frame_count, complete_count FROM match_frames WHERE match_id = NEW.id;
        IF frame_count = 0 OR complete_count <> frame_count THEN
          RAISE EXCEPTION 'Every legacy snapshotted frame must be complete before confirmation.'
            USING ERRCODE = '23514', CONSTRAINT = 'matches_all_frames_complete';
        END IF;
      END IF;

      IF NEW.status = 'completed' THEN
        NEW.completed_at := coalesce(NEW.completed_at, clock_timestamp());
        SELECT count(*), count(*) FILTER (WHERE status = 'completed') INTO frame_count, complete_count FROM match_frames WHERE match_id = NEW.id;
        IF frame_count = 0 OR (race_target IS NULL AND complete_count <> frame_count) THEN RAISE EXCEPTION 'Every legacy snapshotted frame must be complete before finalization.' USING ERRCODE = '23514', CONSTRAINT = 'matches_all_frames_complete'; END IF;
        SELECT count(*) INTO open_dispute_count FROM match_disputes d WHERE d.match_id = NEW.id AND NOT EXISTS (SELECT 1 FROM match_dispute_resolutions r WHERE r.dispute_id = d.id);
        IF open_dispute_count > 0 THEN RAISE EXCEPTION 'A disputed match cannot be finalized.' USING ERRCODE = '23514', CONSTRAINT = 'matches_no_open_dispute'; END IF;
        SELECT max(r.created_at) INTO latest_resolution FROM match_dispute_resolutions r JOIN match_disputes d ON d.id = r.dispute_id WHERE d.match_id = NEW.id;
        SELECT max(occurred_at) INTO latest_score_change FROM match_audit_events WHERE match_id = NEW.id AND action_type IN ('frame_result_entered', 'player_selection_changed', 'frame_decoration_changed', 'bye_entered', 'frame_result_changed', 'admin_amendment', 'guest_name_updated', 'guest_name_corrected');
        WITH latest AS (SELECT DISTINCT ON (side) side, action, confirmed_by, occurred_at FROM match_confirmations WHERE match_id = NEW.id ORDER BY side, occurred_at DESC, id DESC)
        SELECT count(*) INTO confirmation_count FROM latest
          WHERE action = 'confirmed' AND (latest_resolution IS NULL OR occurred_at > latest_resolution)
            AND (latest_score_change IS NULL OR occurred_at > latest_score_change);
        IF NEW.confirmation_mode = 'owner_attestation' THEN
          SELECT side INTO owner_side FROM match_participants WHERE match_id = NEW.id AND user_id = NEW.created_by;
          IF owner_side IS NULL OR confirmation_count <> 1 OR NOT EXISTS (
            SELECT 1 FROM (
              SELECT DISTINCT ON (side) side, action, confirmed_by, occurred_at
              FROM match_confirmations WHERE match_id = NEW.id ORDER BY side, occurred_at DESC, id DESC
            ) latest_owner
            WHERE side = owner_side AND action = 'confirmed' AND confirmed_by = NEW.created_by
              AND (latest_resolution IS NULL OR occurred_at > latest_resolution)
              AND (latest_score_change IS NULL OR occurred_at > latest_score_change)
          ) THEN RAISE EXCEPTION 'A guest match requires one current result attestation from its registered creator after the latest score change.' USING ERRCODE = '23514', CONSTRAINT = 'matches_owner_attestation_required'; END IF;
        ELSIF confirmation_count < 2 THEN
          RAISE EXCEPTION 'Both sides must confirm after the most recent dispute resolution.' USING ERRCODE = '23514', CONSTRAINT = 'matches_both_sides_confirmed';
        END IF;
        IF NEW.match_type = 'money_match' THEN
          SELECT count(DISTINCT acknowledgement_type) INTO money_ack_count FROM money_match_acknowledgements WHERE match_id = NEW.id AND acknowledgement_type IN ('player_a_terms', 'player_b_terms', 'admin_role', 'admin_stake_confirmed', 'player_a_winner_takes_wager', 'player_b_winner_takes_wager', 'admin_final_confirmation');
          IF money_ack_count < 9 THEN RAISE EXCEPTION 'Money Match terms, stake acknowledgement and result confirmations must be complete.' USING ERRCODE = '23514', CONSTRAINT = 'money_match_acknowledgements_complete'; END IF;
        END IF;
      ELSE NEW.completed_at := NULL;
      END IF;
    END IF;
    RETURN NEW;
  END;
  $$ LANGUAGE plpgsql;

  -- Migration 016 keeps its original registered-invitation path. The owner
  -- attestation exception is accepted only after the deferred guest identity
  -- trigger validates the complete transaction.
  CREATE OR REPLACE FUNCTION breakdish_guard_practice_match_invitation() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  DECLARE actor_id text;
          invite record;
  BEGIN
    IF TG_OP = 'UPDATE' THEN
      IF NEW.practice_invitation_id IS DISTINCT FROM OLD.practice_invitation_id THEN
        RAISE EXCEPTION 'Practice invitation linkage is immutable.' USING ERRCODE = '55000', CONSTRAINT = 'match_practice_invitation_immutable';
      END IF;
      RETURN NEW;
    END IF;
    IF NEW.match_type <> 'practice' OR NEW.test_only THEN
      IF NEW.practice_invitation_id IS NOT NULL THEN
        RAISE EXCEPTION 'Only an ordinary Practice Match can reference a Practice invitation.' USING ERRCODE = '23514', CONSTRAINT = 'match_practice_invitation_scope';
      END IF;
      RETURN NEW;
    END IF;
    actor_id := nullif(current_setting('breakdish.actor_user_id', true), '');
    IF actor_id IS NULL OR NEW.created_by IS DISTINCT FROM actor_id THEN
      RAISE EXCEPTION 'Ordinary Practice Matches require an authenticated invitation creator.' USING ERRCODE = '23514', CONSTRAINT = 'match_practice_invitation_required';
    END IF;
    IF NEW.confirmation_mode = 'owner_attestation' THEN
      IF NEW.practice_invitation_id IS NOT NULL THEN
        RAISE EXCEPTION 'Guest Practice cannot consume a registered-player invitation.' USING ERRCODE = '23514', CONSTRAINT = 'match_guest_practice_no_invitation';
      END IF;
      RETURN NEW;
    END IF;
    IF NEW.practice_invitation_id IS NULL THEN
      RAISE EXCEPTION 'Ordinary Practice Matches require a confirmed registered-player invitation.' USING ERRCODE = '23514', CONSTRAINT = 'match_practice_invitation_required';
    END IF;
    SELECT * INTO invite FROM practice_invitations WHERE id = NEW.practice_invitation_id FOR UPDATE;
    IF NOT FOUND OR invite.creator_user_id IS DISTINCT FROM actor_id OR invite.status <> 'accepted_pending_creator'
       OR invite.expires_at <= clock_timestamp() OR invite.claimant_user_id IS NULL OR invite.claimant_user_id = actor_id THEN
      RAISE EXCEPTION 'The Practice invitation is not valid for this match creation.' USING ERRCODE = '23514', CONSTRAINT = 'match_practice_invitation_invalid';
    END IF;
    RETURN NEW;
  END;
  $$;
  CREATE OR REPLACE FUNCTION breakdish_verify_practice_match_invitation() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  DECLARE invite record;
          participant_count integer;
          invite_found boolean;
  BEGIN
    IF NEW.match_type <> 'practice' OR NEW.test_only OR NEW.confirmation_mode = 'owner_attestation' THEN RETURN NULL; END IF;
    SELECT * INTO invite FROM practice_invitations WHERE id = NEW.practice_invitation_id AND status = 'consumed' AND match_id = NEW.id;
    invite_found := FOUND;
    SELECT count(*)::integer INTO participant_count FROM match_participants WHERE match_id = NEW.id;
    IF NOT invite_found OR invite.creator_user_id IS DISTINCT FROM NEW.created_by OR participant_count <> 2
       OR NOT EXISTS (SELECT 1 FROM match_participants WHERE match_id = NEW.id AND user_id = invite.creator_user_id AND side = 1)
       OR NOT EXISTS (SELECT 1 FROM match_participants WHERE match_id = NEW.id AND user_id = invite.claimant_user_id AND side = 2)
       OR invite.claimant_user_id = invite.creator_user_id THEN
      RAISE EXCEPTION 'A confirmed Practice invitation must create exactly its two consenting participants.' USING ERRCODE = '23514', CONSTRAINT = 'match_practice_invitation_participants';
    END IF;
    RETURN NULL;
  END;
  $$;
  DO $migration_019_guest_function_owner_isolation$ DECLARE
    owner_oid oid;
    executor_oid oid;
    owner_safe boolean;
    executor_is_superuser boolean;
    owner_set boolean;
    owner_inherit boolean;
    owner_admin boolean;
  BEGIN
    EXECUTE pg_catalog.format(
      'GRANT %I TO %I WITH SET FALSE, INHERIT FALSE',
      '${GUEST_FUNCTION_OWNER}', current_user
    );
    SELECT oid, NOT rolcanlogin AND NOT rolsuper AND NOT rolcreatedb AND NOT rolcreaterole
           AND NOT rolreplication AND NOT rolbypassrls
      INTO owner_oid, owner_safe FROM pg_catalog.pg_roles WHERE rolname = '${GUEST_FUNCTION_OWNER}';
    SELECT oid, rolsuper INTO executor_oid, executor_is_superuser
      FROM pg_catalog.pg_roles WHERE rolname = current_user;
    SELECT coalesce(bool_or(set_option), false), coalesce(bool_or(inherit_option), false),
           coalesce(bool_or(admin_option), false)
      INTO owner_set, owner_inherit, owner_admin FROM pg_catalog.pg_auth_members
      WHERE roleid = owner_oid AND member = executor_oid;
    IF owner_oid IS NULL OR owner_safe IS DISTINCT FROM true OR owner_set IS DISTINCT FROM false OR
       owner_inherit IS DISTINCT FROM false OR
       (NOT executor_is_superuser AND owner_admin IS DISTINCT FROM true) OR
       NOT pg_catalog.has_schema_privilege('${GUEST_FUNCTION_OWNER}', 'public', 'USAGE') OR
       pg_catalog.has_schema_privilege('${GUEST_FUNCTION_OWNER}', 'public', 'CREATE') OR
       pg_catalog.pg_has_role(current_user, '${GUEST_FUNCTION_OWNER}', 'SET') OR
       pg_catalog.pg_has_role(${apiRoleLiteral}, '${GUEST_FUNCTION_OWNER}', 'MEMBER') THEN
      RAISE EXCEPTION 'Migration 019 could not establish the isolated guest trigger-function owner and API-role boundary.';
    END IF;
    IF EXISTS (
      SELECT 1 FROM pg_catalog.pg_roles AS candidate
      WHERE NOT candidate.rolsuper AND candidate.oid <> executor_oid AND candidate.oid <> owner_oid
        AND (pg_catalog.pg_has_role(candidate.oid, owner_oid, 'SET') OR
             pg_catalog.pg_has_role(candidate.oid, owner_oid, 'USAGE') OR
             pg_catalog.pg_has_role(candidate.oid, owner_oid, 'MEMBER WITH ADMIN OPTION'))
    ) THEN
      RAISE EXCEPTION 'Migration 019 found an unexpected external role with authority over the guest trigger-function owner.';
    END IF;
  END $migration_019_guest_function_owner_isolation$;
`;

const DOWN_SQL = `
  DO $migration_019_forward_only$ BEGIN
    RAISE EXCEPTION 'Migration 019 is forward-only; use a separately reviewed forward repair.';
  END $migration_019_forward_only$;
`;

export const up = (pgm) => {
  const role = configuredApiRole();
  const roleLiteral = `'${role.slice(1, -1)}'`;
  pgm.sql(UP_SQL(roleLiteral));
  if (role) {
    pgm.sql(`
      GRANT SELECT, INSERT ON public.match_guest_participants TO ${role};
      GRANT UPDATE (display_name) ON public.match_guest_participants TO ${role};
      REVOKE DELETE, TRUNCATE ON public.match_guest_participants FROM ${role};
      GRANT INSERT (guest_participant_id) ON public.match_frame_players TO ${role};
      GRANT INSERT (confirmation_mode) ON public.matches TO ${role};
    `);
  }
};

export const down = (pgm) => {
  // PostgreSQL can drop the generated expression, but cannot turn an ordinary
  // column back into a stored generated column with ALTER TABLE. Recreating it
  // safely requires rebuilding dependent views and their ACL/ownership contract.
  // Keep rollback fail-closed until a separately reviewed forward repair exists.
  pgm.sql(DOWN_SQL);
};

export const migrationSource = Object.freeze({
  up: UP_SQL("'breakdish_api_migration_syntax_test'"),
  down: DOWN_SQL
});
