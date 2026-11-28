const API_ROLE_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/;

function quoteApiRole(role) {
  if (!API_ROLE_PATTERN.test(role)) {
    throw new Error("API_DATABASE_ROLE must be a PostgreSQL role identifier, not a connection string.");
  }
  return `"${role.replaceAll('"', '""')}"`;
}

export const up = (pgm) => {
  const configuredRole = process.env.API_DATABASE_ROLE?.trim();
  const role = configuredRole ? quoteApiRole(configuredRole) : null;

  pgm.sql(`
    CREATE TABLE practice_invitations (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      creator_user_id text NOT NULL REFERENCES "user"(id) ON DELETE RESTRICT,
      claimant_user_id text REFERENCES "user"(id) ON DELETE RESTRICT,
      token_digest bytea NOT NULL UNIQUE CHECK (octet_length(token_digest) = 32),
      status varchar(32) NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending','accepted_pending_creator','declined','cancelled','expired','consumed')),
      format_name varchar(120) NOT NULL CHECK (length(trim(format_name)) BETWEEN 1 AND 120),
      race_to smallint NOT NULL CHECK (race_to BETWEEN 1 AND 250),
      frames jsonb NOT NULL CHECK (jsonb_typeof(frames) = 'array' AND jsonb_array_length(frames) BETWEEN 1 AND 499),
      created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
      updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
      expires_at timestamptz NOT NULL DEFAULT (clock_timestamp() + interval '24 hours'),
      accepted_at timestamptz,
      declined_at timestamptz,
      cancelled_at timestamptz,
      expired_at timestamptz,
      consumed_at timestamptz,
      match_id uuid UNIQUE REFERENCES matches(id) ON DELETE RESTRICT,
      CHECK (expires_at > created_at AND expires_at <= created_at + interval '24 hours'),
      CHECK (jsonb_array_length(frames) = (2 * race_to - 1)),
      CHECK (claimant_user_id IS NULL OR claimant_user_id <> creator_user_id),
      CHECK (
        (status = 'pending' AND claimant_user_id IS NULL AND accepted_at IS NULL AND declined_at IS NULL
          AND cancelled_at IS NULL AND expired_at IS NULL AND consumed_at IS NULL AND match_id IS NULL)
        OR (status = 'accepted_pending_creator' AND claimant_user_id IS NOT NULL AND accepted_at IS NOT NULL
          AND declined_at IS NULL AND cancelled_at IS NULL AND expired_at IS NULL AND consumed_at IS NULL AND match_id IS NULL)
        OR (status = 'declined' AND claimant_user_id IS NOT NULL AND accepted_at IS NULL AND declined_at IS NOT NULL
          AND cancelled_at IS NULL AND expired_at IS NULL AND consumed_at IS NULL AND match_id IS NULL)
        OR (status = 'cancelled' AND cancelled_at IS NOT NULL AND expired_at IS NULL AND consumed_at IS NULL AND match_id IS NULL)
        OR (status = 'expired' AND expired_at IS NOT NULL AND consumed_at IS NULL AND match_id IS NULL)
        OR (status = 'consumed' AND claimant_user_id IS NOT NULL AND accepted_at IS NOT NULL AND consumed_at IS NOT NULL AND match_id IS NOT NULL)
      )
    );
    CREATE INDEX practice_invitations_creator_recent ON practice_invitations(creator_user_id, created_at DESC);
    CREATE INDEX practice_invitations_claimant_recent ON practice_invitations(claimant_user_id, created_at DESC)
      WHERE claimant_user_id IS NOT NULL;
    ALTER TABLE matches ADD COLUMN practice_invitation_id uuid UNIQUE
      REFERENCES practice_invitations(id) ON DELETE RESTRICT;
    ALTER TABLE matches ADD CONSTRAINT matches_practice_invitation_scope CHECK (
      practice_invitation_id IS NULL OR (match_type = 'practice' AND test_only = false)
    ) NOT VALID;
    -- Existing ordinary Practice history predates invitations and remains valid;
    -- the insert trigger below requires a linked invitation for every new row.
    ALTER TABLE matches VALIDATE CONSTRAINT matches_practice_invitation_scope;

    CREATE TABLE practice_invitation_events (
      id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      invitation_id uuid NOT NULL REFERENCES practice_invitations(id) ON DELETE RESTRICT,
      actor_user_id text NOT NULL REFERENCES "user"(id) ON DELETE RESTRICT,
      event_type varchar(32) NOT NULL CHECK (event_type IN ('issued','accepted','declined','cancelled','expired','confirmed_and_created')),
      previous_status varchar(32),
      new_status varchar(32) NOT NULL,
      occurred_at timestamptz NOT NULL DEFAULT clock_timestamp(),
      UNIQUE (invitation_id, new_status)
    );
    CREATE INDEX practice_invitation_events_timeline ON practice_invitation_events(invitation_id, occurred_at, id);

    CREATE FUNCTION breakdish_practice_invitation_audit_append_only() RETURNS trigger
      LANGUAGE plpgsql AS $$
    BEGIN
      RAISE EXCEPTION 'Practice invitation audit history is append-only.' USING ERRCODE = '55000';
    END;
    $$;
    CREATE TRIGGER practice_invitation_events_append_only
      BEFORE UPDATE OR DELETE ON practice_invitation_events
      FOR EACH ROW EXECUTE FUNCTION breakdish_practice_invitation_audit_append_only();
    CREATE TRIGGER practice_invitation_events_no_truncate
      BEFORE TRUNCATE ON practice_invitation_events
      FOR EACH STATEMENT EXECUTE FUNCTION breakdish_practice_invitation_audit_append_only();

    CREATE FUNCTION breakdish_guard_practice_invitation() RETURNS trigger
      LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
    DECLARE actor_id text;
    BEGIN
      actor_id := nullif(current_setting('breakdish.actor_user_id', true), '');
      IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'Practice invitation history cannot be deleted.' USING ERRCODE = '55000';
      END IF;
      IF actor_id IS NULL THEN
        RAISE EXCEPTION 'Practice invitation changes require an authenticated actor.'
          USING ERRCODE = '23514', CONSTRAINT = 'practice_invitation_actor_required';
      END IF;
      IF TG_OP = 'INSERT' THEN
        IF NEW.creator_user_id IS DISTINCT FROM actor_id OR NEW.status <> 'pending' OR
           NEW.claimant_user_id IS NOT NULL OR NEW.match_id IS NOT NULL THEN
          RAISE EXCEPTION 'A Practice invitation must be issued by its authenticated creator.'
            USING ERRCODE = '23514', CONSTRAINT = 'practice_invitation_creator_required';
        END IF;
        NEW.updated_at := NEW.created_at;
        RETURN NEW;
      END IF;
      IF NEW.id IS DISTINCT FROM OLD.id OR NEW.creator_user_id IS DISTINCT FROM OLD.creator_user_id OR
         NEW.token_digest IS DISTINCT FROM OLD.token_digest OR NEW.format_name IS DISTINCT FROM OLD.format_name OR
         NEW.race_to IS DISTINCT FROM OLD.race_to OR NEW.frames IS DISTINCT FROM OLD.frames OR
         NEW.created_at IS DISTINCT FROM OLD.created_at OR NEW.expires_at IS DISTINCT FROM OLD.expires_at THEN
        RAISE EXCEPTION 'Practice invitation identity, token and agreed format are immutable.'
          USING ERRCODE = '55000', CONSTRAINT = 'practice_invitation_immutable';
      END IF;
      IF NEW.claimant_user_id IS DISTINCT FROM OLD.claimant_user_id AND
         NOT (OLD.status = 'pending' AND NEW.status IN ('accepted_pending_creator','declined')) THEN
        RAISE EXCEPTION 'The claimed player is immutable after invitation response.'
          USING ERRCODE = '55000', CONSTRAINT = 'practice_invitation_claimant_immutable';
      END IF;
      IF NEW.match_id IS DISTINCT FROM OLD.match_id AND NOT
         (OLD.status = 'accepted_pending_creator' AND NEW.status = 'consumed') THEN
        RAISE EXCEPTION 'A Practice invitation match link is immutable.'
          USING ERRCODE = '55000', CONSTRAINT = 'practice_invitation_match_immutable';
      END IF;
      IF NEW.status = OLD.status THEN
        RAISE EXCEPTION 'Practice invitations can only be changed through a valid lifecycle transition.'
          USING ERRCODE = '23514', CONSTRAINT = 'practice_invitation_transition';
      END IF;
      IF OLD.status = 'pending' AND NEW.status = 'accepted_pending_creator' THEN
        IF actor_id IS DISTINCT FROM NEW.claimant_user_id OR NEW.claimant_user_id IS NULL OR
           NEW.claimant_user_id = NEW.creator_user_id THEN
          RAISE EXCEPTION 'Acceptance must be made by a different authenticated player.'
            USING ERRCODE = '23514', CONSTRAINT = 'practice_invitation_acceptance_actor';
        END IF;
        -- The trigger, not the caller, is authoritative for lifecycle timestamps.
        NEW.accepted_at := clock_timestamp();
      ELSIF OLD.status = 'pending' AND NEW.status = 'declined' THEN
        IF actor_id IS DISTINCT FROM NEW.claimant_user_id OR NEW.claimant_user_id IS NULL THEN
          RAISE EXCEPTION 'Decline must be made by the authenticated invited player.'
            USING ERRCODE = '23514', CONSTRAINT = 'practice_invitation_decline_actor';
        END IF;
        NEW.declined_at := clock_timestamp();
      ELSIF OLD.status IN ('pending','accepted_pending_creator') AND NEW.status = 'cancelled' THEN
        IF actor_id IS DISTINCT FROM NEW.creator_user_id THEN
          RAISE EXCEPTION 'Only the creator can revoke an outstanding Practice invitation.'
            USING ERRCODE = '23514', CONSTRAINT = 'practice_invitation_cancel_actor';
        END IF;
        NEW.cancelled_at := clock_timestamp();
      ELSIF OLD.status IN ('pending','accepted_pending_creator') AND NEW.status = 'expired' THEN
        IF (actor_id IS DISTINCT FROM OLD.creator_user_id AND actor_id IS DISTINCT FROM OLD.claimant_user_id) OR
           OLD.expires_at > clock_timestamp() THEN
          RAISE EXCEPTION 'Only an expired Practice invitation can be marked expired.'
            USING ERRCODE = '23514', CONSTRAINT = 'practice_invitation_expiry';
        END IF;
        NEW.expired_at := clock_timestamp();
      ELSIF OLD.status = 'accepted_pending_creator' AND NEW.status = 'consumed' THEN
        IF actor_id IS DISTINCT FROM OLD.creator_user_id OR NEW.match_id IS NULL OR
           NEW.claimant_user_id IS DISTINCT FROM OLD.claimant_user_id OR NEW.accepted_at IS DISTINCT FROM OLD.accepted_at THEN
          RAISE EXCEPTION 'Only the creator can confirm the accepted Practice invitation.'
            USING ERRCODE = '23514', CONSTRAINT = 'practice_invitation_confirmation_actor';
        END IF;
        IF NOT EXISTS (
          SELECT 1 FROM matches m WHERE m.id = NEW.match_id AND m.practice_invitation_id = NEW.id
            AND m.match_type = 'practice' AND m.test_only = false AND m.created_by = actor_id
        ) THEN
          RAISE EXCEPTION 'The invitation can only be consumed by its linked private Practice Match.'
            USING ERRCODE = '23514', CONSTRAINT = 'practice_invitation_match_link';
        END IF;
        NEW.consumed_at := clock_timestamp();
      ELSE
        RAISE EXCEPTION 'Invalid Practice invitation lifecycle transition.'
          USING ERRCODE = '23514', CONSTRAINT = 'practice_invitation_transition';
      END IF;
      NEW.updated_at := clock_timestamp();
      RETURN NEW;
    END;
    $$;
    REVOKE ALL ON FUNCTION breakdish_guard_practice_invitation() FROM PUBLIC;
    CREATE TRIGGER practice_invitations_guard
      BEFORE INSERT OR UPDATE OR DELETE ON practice_invitations
      FOR EACH ROW EXECUTE FUNCTION breakdish_guard_practice_invitation();

    CREATE FUNCTION breakdish_record_practice_invitation_event() RETURNS trigger
      LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
    DECLARE actor_id text;
            action_name text;
            previous_state text;
    BEGIN
      actor_id := nullif(current_setting('breakdish.actor_user_id', true), '');
      IF actor_id IS NULL THEN
        RAISE EXCEPTION 'Practice invitation audit requires an authenticated actor.'
          USING ERRCODE = '23514', CONSTRAINT = 'practice_invitation_audit_actor';
      END IF;
      IF TG_OP = 'INSERT' THEN
        action_name := 'issued';
        previous_state := NULL;
        IF actor_id IS DISTINCT FROM NEW.creator_user_id THEN
          RAISE EXCEPTION 'Practice invitation audit actor does not match its creator.'
            USING ERRCODE = '23514', CONSTRAINT = 'practice_invitation_audit_actor';
        END IF;
      ELSE
        previous_state := OLD.status;
        action_name := CASE NEW.status
          WHEN 'accepted_pending_creator' THEN 'accepted'
          WHEN 'declined' THEN 'declined'
          WHEN 'cancelled' THEN 'cancelled'
          WHEN 'expired' THEN 'expired'
          WHEN 'consumed' THEN 'confirmed_and_created'
        END;
        IF (NEW.status IN ('accepted_pending_creator','declined') AND actor_id IS DISTINCT FROM NEW.claimant_user_id) OR
           (NEW.status IN ('cancelled','consumed') AND actor_id IS DISTINCT FROM NEW.creator_user_id) OR
           (NEW.status = 'expired' AND actor_id IS DISTINCT FROM NEW.creator_user_id AND actor_id IS DISTINCT FROM NEW.claimant_user_id) OR action_name IS NULL THEN
          RAISE EXCEPTION 'Practice invitation audit actor does not match its lifecycle action.'
            USING ERRCODE = '23514', CONSTRAINT = 'practice_invitation_audit_actor';
        END IF;
      END IF;
      INSERT INTO public.practice_invitation_events(invitation_id, actor_user_id, event_type, previous_status, new_status)
        VALUES (NEW.id, actor_id, action_name, previous_state, NEW.status);
      RETURN NEW;
    END;
    $$;
    REVOKE ALL ON FUNCTION breakdish_record_practice_invitation_event() FROM PUBLIC;
    CREATE TRIGGER practice_invitations_record_audit
      AFTER INSERT OR UPDATE ON practice_invitations
      FOR EACH ROW EXECUTE FUNCTION breakdish_record_practice_invitation_event();

    CREATE FUNCTION breakdish_guard_practice_match_invitation() RETURNS trigger
      LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
    DECLARE actor_id text;
            invite record;
    BEGIN
      IF TG_OP = 'UPDATE' THEN
        IF NEW.practice_invitation_id IS DISTINCT FROM OLD.practice_invitation_id THEN
          RAISE EXCEPTION 'Practice invitation linkage is immutable.'
            USING ERRCODE = '55000', CONSTRAINT = 'match_practice_invitation_immutable';
        END IF;
        RETURN NEW;
      END IF;
      IF NEW.match_type <> 'practice' OR NEW.test_only THEN
        IF NEW.practice_invitation_id IS NOT NULL THEN
          RAISE EXCEPTION 'Only an ordinary Practice Match can reference a Practice invitation.'
            USING ERRCODE = '23514', CONSTRAINT = 'match_practice_invitation_scope';
        END IF;
        RETURN NEW;
      END IF;
      actor_id := nullif(current_setting('breakdish.actor_user_id', true), '');
      IF actor_id IS NULL OR NEW.created_by IS DISTINCT FROM actor_id OR NEW.practice_invitation_id IS NULL THEN
        RAISE EXCEPTION 'Ordinary Practice Matches require an authenticated invitation creator.'
          USING ERRCODE = '23514', CONSTRAINT = 'match_practice_invitation_required';
      END IF;
      SELECT * INTO invite FROM practice_invitations WHERE id = NEW.practice_invitation_id FOR UPDATE;
      IF NOT FOUND OR invite.creator_user_id IS DISTINCT FROM actor_id OR
         invite.status <> 'accepted_pending_creator' OR invite.expires_at <= clock_timestamp() OR
         invite.claimant_user_id IS NULL OR invite.claimant_user_id = actor_id THEN
        RAISE EXCEPTION 'The Practice invitation is not valid for this match creation.'
          USING ERRCODE = '23514', CONSTRAINT = 'match_practice_invitation_invalid';
      END IF;
      RETURN NEW;
    END;
    $$;
    REVOKE ALL ON FUNCTION breakdish_guard_practice_match_invitation() FROM PUBLIC;
    CREATE TRIGGER matches_practice_invitation_guard
      BEFORE INSERT OR UPDATE OF practice_invitation_id ON matches
      FOR EACH ROW EXECUTE FUNCTION breakdish_guard_practice_match_invitation();

    CREATE FUNCTION breakdish_verify_practice_match_invitation() RETURNS trigger
      LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
    DECLARE invite record;
            participant_count integer;
            invite_found boolean;
    BEGIN
      IF NEW.match_type <> 'practice' OR NEW.test_only THEN RETURN NULL; END IF;
      SELECT * INTO invite FROM practice_invitations
        WHERE id = NEW.practice_invitation_id AND status = 'consumed' AND match_id = NEW.id;
      invite_found := FOUND;
      SELECT count(*)::integer INTO participant_count FROM match_participants WHERE match_id = NEW.id;
      IF NOT invite_found OR invite.creator_user_id IS DISTINCT FROM NEW.created_by OR participant_count <> 2 OR
         NOT EXISTS (SELECT 1 FROM match_participants WHERE match_id = NEW.id AND user_id = invite.creator_user_id AND side = 1) OR
         NOT EXISTS (SELECT 1 FROM match_participants WHERE match_id = NEW.id AND user_id = invite.claimant_user_id AND side = 2) OR
         invite.claimant_user_id = invite.creator_user_id THEN
        RAISE EXCEPTION 'A confirmed Practice invitation must create exactly its two consenting participants.'
          USING ERRCODE = '23514', CONSTRAINT = 'match_practice_invitation_participants';
      END IF;
      RETURN NULL;
    END;
    $$;
    REVOKE ALL ON FUNCTION breakdish_verify_practice_match_invitation() FROM PUBLIC;
    CREATE FUNCTION breakdish_verify_practice_invitation_transition_audited() RETURNS trigger
      LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
    DECLARE expected_action text;
            actor_id text;
    BEGIN
      expected_action := CASE NEW.status
        WHEN 'pending' THEN 'issued'
        WHEN 'accepted_pending_creator' THEN 'accepted'
        WHEN 'declined' THEN 'declined'
        WHEN 'cancelled' THEN 'cancelled'
        WHEN 'expired' THEN 'expired'
        WHEN 'consumed' THEN 'confirmed_and_created'
      END;
      actor_id := nullif(current_setting('breakdish.actor_user_id', true), '');
      IF expected_action IS NULL OR NOT EXISTS (
        SELECT 1 FROM practice_invitation_events
         WHERE invitation_id = NEW.id AND new_status = NEW.status
           AND event_type = expected_action AND actor_user_id = actor_id
      ) THEN
        RAISE EXCEPTION 'Every Practice invitation transition requires its append-only audit event.'
          USING ERRCODE = '23514', CONSTRAINT = 'practice_invitation_audit_required';
      END IF;
      RETURN NULL;
    END;
    $$;
    REVOKE ALL ON FUNCTION breakdish_verify_practice_invitation_transition_audited() FROM PUBLIC;
    CREATE CONSTRAINT TRIGGER practice_invitations_transition_audited
      AFTER INSERT OR UPDATE ON practice_invitations DEFERRABLE INITIALLY DEFERRED
      FOR EACH ROW EXECUTE FUNCTION breakdish_verify_practice_invitation_transition_audited();

    CREATE CONSTRAINT TRIGGER matches_practice_invitation_consistency
      AFTER INSERT ON matches DEFERRABLE INITIALLY DEFERRED
      FOR EACH ROW EXECUTE FUNCTION breakdish_verify_practice_match_invitation();
  `);

  if (role) {
    pgm.sql(`
      -- Match Engine creation includes the new nullable link column for all match
      -- types. Grant that one column to an already-authorized API role without
      -- expanding its existing rights on the rest of matches.
      GRANT INSERT (practice_invitation_id) ON matches TO ${role};
      GRANT SELECT ON practice_invitations TO ${role};
      GRANT INSERT (creator_user_id, token_digest, format_name, race_to, frames) ON practice_invitations TO ${role};
      GRANT UPDATE (claimant_user_id, status, match_id)
        ON practice_invitations TO ${role};
    `);
  }
};

export const down = (pgm) => pgm.sql(`
  DO $$
  BEGIN
    IF EXISTS (SELECT 1 FROM practice_invitations) OR
       EXISTS (SELECT 1 FROM practice_invitation_events) OR
       EXISTS (SELECT 1 FROM matches WHERE practice_invitation_id IS NOT NULL) THEN
      RAISE EXCEPTION 'Cannot roll back migration 016 while Practice invitation history or linked matches exist.';
    END IF;
  END;
  $$;
  DROP TRIGGER practice_invitations_transition_audited ON practice_invitations;
  DROP TRIGGER matches_practice_invitation_consistency ON matches;
  DROP TRIGGER matches_practice_invitation_guard ON matches;
  DROP TRIGGER practice_invitations_record_audit ON practice_invitations;
  DROP TRIGGER practice_invitations_guard ON practice_invitations;
  DROP TRIGGER practice_invitation_events_no_truncate ON practice_invitation_events;
  DROP TRIGGER practice_invitation_events_append_only ON practice_invitation_events;
  DROP FUNCTION breakdish_verify_practice_invitation_transition_audited();
  DROP FUNCTION breakdish_verify_practice_match_invitation();
  DROP FUNCTION breakdish_guard_practice_match_invitation();
  DROP FUNCTION breakdish_record_practice_invitation_event();
  DROP FUNCTION breakdish_guard_practice_invitation();
  DROP FUNCTION breakdish_practice_invitation_audit_append_only();
  ALTER TABLE matches DROP CONSTRAINT matches_practice_invitation_scope;
  ALTER TABLE matches DROP COLUMN practice_invitation_id;
  DROP TABLE practice_invitation_events;
  DROP TABLE practice_invitations;
`);
