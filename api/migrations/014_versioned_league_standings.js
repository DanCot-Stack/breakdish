const API_ROLE_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/;

function quoteRole(role) {
  if (!API_ROLE_PATTERN.test(role)) {
    throw new Error("API_DATABASE_ROLE must be a PostgreSQL role identifier, not a connection string.");
  }
  return `"${role.replaceAll('"', '""')}"`;
}

export const up = (pgm) => {
  pgm.sql(`
    CREATE TABLE league_standings_rule_versions (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      league_id uuid NOT NULL REFERENCES leagues(id) ON DELETE RESTRICT,
      season_id uuid NOT NULL,
      competition_type varchar(24) NOT NULL CHECK (
        competition_type IN ('team_league', 'singles_league', 'doubles_league')
      ),
      version integer NOT NULL CHECK (version > 0),
      win_points integer NOT NULL CHECK (win_points >= 0),
      draw_points integer,
      loss_points integer NOT NULL CHECK (loss_points >= 0),
      draws_allowed boolean NOT NULL,
      tie_breakers jsonb NOT NULL CHECK (
        CASE WHEN jsonb_typeof(tie_breakers) = 'array'
          THEN jsonb_array_length(tie_breakers) > 0
          ELSE false END
      ),
      forfeit_policy varchar(40) NOT NULL CHECK (
        forfeit_policy IN ('exclude', 'administrator_decision_required')
      ),
      cancelled_policy varchar(40) NOT NULL CHECK (
        cancelled_policy IN ('exclude', 'administrator_decision_required')
      ),
      postponed_policy varchar(40) NOT NULL CHECK (postponed_policy = 'exclude_until_completed'),
      created_by text NOT NULL REFERENCES "user"(id) ON DELETE RESTRICT,
      created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
      UNIQUE (league_id, season_id, competition_type, version),
      UNIQUE (id, league_id, season_id, competition_type),
      FOREIGN KEY (season_id, league_id) REFERENCES seasons(id, league_id) ON DELETE RESTRICT,
      CHECK ((draws_allowed AND draw_points IS NOT NULL AND draw_points >= 0)
        OR (NOT draws_allowed AND draw_points IS NULL))
    );
    CREATE INDEX league_standings_rule_versions_lookup
      ON league_standings_rule_versions(league_id, season_id, competition_type, version DESC);

    CREATE TABLE league_standings_rule_events (
      id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      rule_version_id uuid NOT NULL REFERENCES league_standings_rule_versions(id) ON DELETE RESTRICT,
      event_type varchar(16) NOT NULL CHECK (event_type IN ('published', 'withdrawn')),
      reason varchar(1000),
      actor_user_id text NOT NULL REFERENCES "user"(id) ON DELETE RESTRICT,
      occurred_at timestamptz NOT NULL DEFAULT clock_timestamp(),
      CHECK (event_type <> 'withdrawn' OR length(trim(coalesce(reason, ''))) > 0)
    );
    CREATE INDEX league_standings_rule_events_latest
      ON league_standings_rule_events(rule_version_id, occurred_at DESC, id DESC);

    CREATE TABLE league_standings_result_decisions (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      match_id uuid NOT NULL REFERENCES matches(id) ON DELETE RESTRICT,
      revision integer NOT NULL CHECK (revision > 0),
      supersedes_id uuid,
      outcome varchar(24) NOT NULL CHECK (
        outcome IN ('side_one_win', 'side_two_win', 'draw', 'exclude')
      ),
      reason varchar(1000) NOT NULL CHECK (length(trim(reason)) > 0),
      decided_by text NOT NULL REFERENCES "user"(id) ON DELETE RESTRICT,
      occurred_at timestamptz NOT NULL DEFAULT clock_timestamp(),
      UNIQUE (match_id, revision),
      UNIQUE (id, match_id),
      FOREIGN KEY (supersedes_id, match_id)
        REFERENCES league_standings_result_decisions(id, match_id) ON DELETE RESTRICT
    );
    CREATE INDEX league_standings_result_decisions_latest
      ON league_standings_result_decisions(match_id, revision DESC);

    CREATE FUNCTION breakdish_validate_standings_rule_version() RETURNS trigger AS $$
    DECLARE
    actor_id text;
    current_version integer;
    season_exists boolean;
    BEGIN
      actor_id := nullif(current_setting('breakdish.actor_user_id', true), '');
      IF actor_id IS NULL OR NEW.created_by IS DISTINCT FROM actor_id OR NOT EXISTS (
        SELECT 1 FROM league_memberships lm
        WHERE lm.league_id = NEW.league_id AND lm.user_id = actor_id
          AND lm.status = 'active' AND lm.role IN ('owner', 'administrator')
      ) THEN
        RAISE EXCEPTION 'Standings rules require an active league owner or administrator.'
          USING ERRCODE = '23514', CONSTRAINT = 'league_standings_rule_manager_required';
      END IF;

      SELECT true INTO season_exists FROM seasons
        WHERE id = NEW.season_id AND league_id = NEW.league_id FOR UPDATE;
      IF season_exists IS DISTINCT FROM true THEN
        RAISE EXCEPTION 'The standings season does not belong to this league.'
          USING ERRCODE = '23514', CONSTRAINT = 'league_standings_rule_season';
      END IF;

      IF NEW.draws_allowed IS DISTINCT FROM (NEW.draw_points IS NOT NULL) THEN
        RAISE EXCEPTION 'Draw points must exactly match the configured draw rule.'
          USING ERRCODE = '23514', CONSTRAINT = 'league_standings_draw_points';
      END IF;
      IF (CASE WHEN jsonb_typeof(NEW.tie_breakers) = 'array' THEN
        jsonb_array_length(NEW.tie_breakers) = 0 OR EXISTS (
          SELECT 1 FROM jsonb_array_elements_text(NEW.tie_breakers) item(value)
          WHERE item.value NOT IN ('head_to_head', 'frame_difference', 'frames_won', 'match_wins')
        )
        OR (SELECT count(*) FROM jsonb_array_elements(NEW.tie_breakers)) <>
           (SELECT count(DISTINCT value) FROM jsonb_array_elements_text(NEW.tie_breakers) item(value))
        ELSE true END) THEN
        RAISE EXCEPTION 'Standings tie-breakers must be a non-repeating ordered list of supported values.'
          USING ERRCODE = '23514', CONSTRAINT = 'league_standings_tie_breakers_valid';
      END IF;

      SELECT coalesce(max(version), 0) INTO current_version
        FROM league_standings_rule_versions
        WHERE league_id = NEW.league_id AND season_id = NEW.season_id
          AND competition_type = NEW.competition_type;
      IF NEW.version <> current_version + 1 THEN
        RAISE EXCEPTION 'A standings rule version must follow the current version.'
          USING ERRCODE = '23514', CONSTRAINT = 'league_standings_rule_version_sequence';
      END IF;
      RETURN NEW;
    END;
    $$ LANGUAGE plpgsql;
    CREATE TRIGGER league_standings_rule_versions_validate
      BEFORE INSERT ON league_standings_rule_versions
      FOR EACH ROW EXECUTE FUNCTION breakdish_validate_standings_rule_version();

    CREATE FUNCTION breakdish_immutable_standings_history() RETURNS trigger AS $$
    BEGIN
      RAISE EXCEPTION 'Standings configuration and decision history is append-only; create a new version.'
        USING ERRCODE = '55000';
    END;
    $$ LANGUAGE plpgsql;
    CREATE TRIGGER league_standings_rule_versions_immutable
      BEFORE UPDATE OR DELETE ON league_standings_rule_versions
      FOR EACH ROW EXECUTE FUNCTION breakdish_immutable_standings_history();
    CREATE TRIGGER league_standings_rule_versions_no_truncate
      BEFORE TRUNCATE ON league_standings_rule_versions
      FOR EACH STATEMENT EXECUTE FUNCTION breakdish_immutable_standings_history();
    CREATE TRIGGER league_standings_rule_events_immutable
      BEFORE UPDATE OR DELETE ON league_standings_rule_events
      FOR EACH ROW EXECUTE FUNCTION breakdish_immutable_standings_history();
    CREATE TRIGGER league_standings_rule_events_no_truncate
      BEFORE TRUNCATE ON league_standings_rule_events
      FOR EACH STATEMENT EXECUTE FUNCTION breakdish_immutable_standings_history();
    CREATE TRIGGER league_standings_result_decisions_immutable
      BEFORE UPDATE OR DELETE ON league_standings_result_decisions
      FOR EACH ROW EXECUTE FUNCTION breakdish_immutable_standings_history();
    CREATE TRIGGER league_standings_result_decisions_no_truncate
      BEFORE TRUNCATE ON league_standings_result_decisions
      FOR EACH STATEMENT EXECUTE FUNCTION breakdish_immutable_standings_history();

    CREATE FUNCTION breakdish_validate_standings_rule_event() RETURNS trigger AS $$
    DECLARE
    rule_row league_standings_rule_versions%ROWTYPE;
    actor_id text;
    latest_version_id uuid;
    latest_event_type text;
    latest_version integer;
    BEGIN
      actor_id := nullif(current_setting('breakdish.actor_user_id', true), '');
      SELECT * INTO rule_row FROM league_standings_rule_versions
        WHERE id = NEW.rule_version_id;
      IF rule_row.id IS NULL OR actor_id IS NULL OR NEW.actor_user_id IS DISTINCT FROM actor_id OR NOT EXISTS (
        SELECT 1 FROM league_memberships lm
        WHERE lm.league_id = rule_row.league_id AND lm.user_id = actor_id
          AND lm.status = 'active' AND lm.role IN ('owner', 'administrator')
      ) THEN
        RAISE EXCEPTION 'Publishing standings requires an active league owner or administrator.'
          USING ERRCODE = '23514', CONSTRAINT = 'league_standings_publication_manager_required';
      END IF;

      PERFORM 1 FROM seasons WHERE id = rule_row.season_id AND league_id = rule_row.league_id FOR UPDATE;
      SELECT e.id, e.event_type INTO latest_version_id, latest_event_type
        FROM league_standings_rule_events e
        JOIN league_standings_rule_versions v ON v.id = e.rule_version_id
        WHERE v.league_id = rule_row.league_id AND v.season_id = rule_row.season_id
          AND v.competition_type = rule_row.competition_type
        ORDER BY e.occurred_at DESC, e.id DESC LIMIT 1;
      IF NEW.event_type = 'published' THEN
        SELECT max(version) INTO latest_version FROM league_standings_rule_versions
          WHERE league_id = rule_row.league_id AND season_id = rule_row.season_id
            AND competition_type = rule_row.competition_type;
        IF rule_row.version IS DISTINCT FROM latest_version THEN
          RAISE EXCEPTION 'Only the latest standings rule version can be published.'
            USING ERRCODE = '23514', CONSTRAINT = 'league_standings_latest_version_publish';
        END IF;
      ELSIF NEW.event_type = 'withdrawn' THEN
        IF latest_version_id IS DISTINCT FROM NEW.rule_version_id OR latest_event_type IS DISTINCT FROM 'published' THEN
          RAISE EXCEPTION 'Only the currently published standings rules can be withdrawn.'
            USING ERRCODE = '23514', CONSTRAINT = 'league_standings_current_publication_withdraw';
        END IF;
      END IF;
      RETURN NEW;
    END;
    $$ LANGUAGE plpgsql;
    CREATE TRIGGER league_standings_rule_events_validate
      BEFORE INSERT ON league_standings_rule_events
      FOR EACH ROW EXECUTE FUNCTION breakdish_validate_standings_rule_event();

    CREATE FUNCTION breakdish_validate_standings_result_decision() RETURNS trigger AS $$
    DECLARE
    actor_id text;
    match_row matches%ROWTYPE;
    latest_id uuid;
    latest_revision integer;
    race_target smallint;
    BEGIN
      actor_id := nullif(current_setting('breakdish.actor_user_id', true), '');
      SELECT * INTO match_row FROM matches WHERE id = NEW.match_id FOR UPDATE;
      IF match_row.id IS NULL OR match_row.match_type NOT IN ('team_league', 'singles_league', 'doubles_league')
        OR match_row.league_id IS NULL OR match_row.season_id IS NULL
        OR match_row.test_only IS DISTINCT FROM false
        OR match_row.status NOT IN ('completed', 'cancelled')
        OR actor_id IS NULL OR NEW.decided_by IS DISTINCT FROM actor_id OR NOT EXISTS (
          SELECT 1 FROM league_memberships lm
          WHERE lm.league_id = match_row.league_id AND lm.user_id = actor_id
            AND lm.status = 'active' AND lm.role IN ('owner', 'administrator')
        ) THEN
        RAISE EXCEPTION 'A result decision requires a completed or cancelled official league fixture and its active league administrator.'
          USING ERRCODE = '23514', CONSTRAINT = 'league_standings_result_decision_eligibility';
      END IF;
      SELECT race_to INTO race_target FROM match_format_snapshots WHERE match_id = match_row.id;
      IF NEW.outcome = 'draw' AND race_target IS NOT NULL THEN
        RAISE EXCEPTION 'A Race-to fixture cannot receive a draw decision.'
          USING ERRCODE = '23514', CONSTRAINT = 'league_standings_race_to_draw_decision';
      END IF;
      SELECT id, revision INTO latest_id, latest_revision
        FROM league_standings_result_decisions WHERE match_id = NEW.match_id
        ORDER BY revision DESC LIMIT 1 FOR UPDATE;
      IF latest_id IS NULL THEN
        IF NEW.revision <> 1 OR NEW.supersedes_id IS NOT NULL THEN
          RAISE EXCEPTION 'The first result decision must start at revision one.'
            USING ERRCODE = '23514', CONSTRAINT = 'league_standings_result_decision_first_revision';
        END IF;
      ELSIF NEW.revision <> latest_revision + 1 OR NEW.supersedes_id IS DISTINCT FROM latest_id THEN
        RAISE EXCEPTION 'A corrected result decision must supersede the current revision.'
          USING ERRCODE = '23514', CONSTRAINT = 'league_standings_result_decision_revision';
      END IF;
      RETURN NEW;
    END;
    $$ LANGUAGE plpgsql;
    CREATE TRIGGER league_standings_result_decisions_validate
      BEFORE INSERT ON league_standings_result_decisions
      FOR EACH ROW EXECUTE FUNCTION breakdish_validate_standings_result_decision();

    CREATE FUNCTION breakdish_audit_standings_result_decision() RETURNS trigger AS $$
    BEGIN
      INSERT INTO match_audit_events(match_id, actor_user_id, action_type, previous_value, new_value)
      VALUES (NEW.match_id, NEW.decided_by, 'standings_result_decided', NULL, to_jsonb(NEW));
      RETURN NEW;
    END;
    $$ LANGUAGE plpgsql;
    CREATE TRIGGER league_standings_result_decisions_audit
      AFTER INSERT ON league_standings_result_decisions
      FOR EACH ROW EXECUTE FUNCTION breakdish_audit_standings_result_decision();
  `);

  const apiRole = process.env.API_DATABASE_ROLE?.trim();
  if (apiRole) {
    const identifier = quoteRole(apiRole);
    pgm.sql(`GRANT SELECT, INSERT ON league_standings_rule_versions,
      league_standings_rule_events, league_standings_result_decisions TO ${identifier}`);
  }
};

export const down = (pgm) => pgm.sql(`
  DO $$
  BEGIN
    IF EXISTS (SELECT 1 FROM league_standings_rule_versions)
      OR EXISTS (SELECT 1 FROM league_standings_rule_events)
      OR EXISTS (SELECT 1 FROM league_standings_result_decisions) THEN
      RAISE EXCEPTION 'Cannot roll back standings migration after configuration, publication or decision history exists.';
    END IF;
  END;
  $$;
  DROP TRIGGER league_standings_result_decisions_audit ON league_standings_result_decisions;
  DROP FUNCTION breakdish_audit_standings_result_decision();
  DROP TRIGGER league_standings_result_decisions_validate ON league_standings_result_decisions;
  DROP FUNCTION breakdish_validate_standings_result_decision();
  DROP TRIGGER league_standings_rule_events_validate ON league_standings_rule_events;
  DROP FUNCTION breakdish_validate_standings_rule_event();
  DROP TRIGGER league_standings_result_decisions_immutable ON league_standings_result_decisions;
  DROP TRIGGER league_standings_result_decisions_no_truncate ON league_standings_result_decisions;
  DROP TRIGGER league_standings_rule_events_immutable ON league_standings_rule_events;
  DROP TRIGGER league_standings_rule_events_no_truncate ON league_standings_rule_events;
  DROP TRIGGER league_standings_rule_versions_immutable ON league_standings_rule_versions;
  DROP TRIGGER league_standings_rule_versions_no_truncate ON league_standings_rule_versions;
  DROP FUNCTION breakdish_immutable_standings_history();
  DROP TRIGGER league_standings_rule_versions_validate ON league_standings_rule_versions;
  DROP FUNCTION breakdish_validate_standings_rule_version();
  DROP TABLE league_standings_result_decisions;
  DROP TABLE league_standings_rule_events;
  DROP TABLE league_standings_rule_versions;
`);
