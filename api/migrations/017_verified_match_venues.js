const API_ROLE_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/;

function apiRoleSql() {
  const role = process.env.API_DATABASE_ROLE?.trim();
  if (!role) return null;
  if (!API_ROLE_PATTERN.test(role)) {
    throw new Error("API_DATABASE_ROLE must be a PostgreSQL role identifier, not a connection string.");
  }
  return `"${role.replaceAll('"', '""')}"`;
}

export const up = (pgm) => {
  const role = apiRoleSql();
  pgm.sql(`
    -- Existing free-text match venues are deliberately not backfilled. Only a
    -- reviewed mapping to a verified, public venue can enable distance results.
    ALTER TABLE matches ADD COLUMN venue_id uuid REFERENCES venues(id) ON DELETE RESTRICT;
    CREATE INDEX matches_venue_public_lookup ON matches(venue_id, status)
      WHERE venue_id IS NOT NULL;

    -- Code-Point Open source records keep both source grid coordinates and the
    -- transformed WGS84 point. The transformation is recorded for auditability.
    -- Each row is an immutable verification/revocation version.
    CREATE TABLE venue_location_verification_events (
      id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      venue_id uuid NOT NULL REFERENCES venues(id) ON DELETE RESTRICT,
      status varchar(16) NOT NULL CHECK (status IN ('verified','revoked')),
      source varchar(48) NOT NULL CHECK (source = 'ordnance_survey_code_point_open_gb'),
      source_version varchar(80) NOT NULL CHECK (length(trim(source_version)) BETWEEN 1 AND 80),
      source_postcode varchar(16) NOT NULL,
      grid_easting integer,
      grid_northing integer,
      latitude double precision,
      longitude double precision,
      coordinate_transform varchar(32),
      public_address_confirmed boolean NOT NULL,
      actor_user_id text NOT NULL REFERENCES "user"(id) ON DELETE RESTRICT,
      reason varchar(1000) NOT NULL CHECK (length(trim(reason)) BETWEEN 1 AND 1000),
      occurred_at timestamptz NOT NULL DEFAULT clock_timestamp(),
      CHECK (
        (status='verified' AND grid_easting BETWEEN 0 AND 700000 AND grid_northing BETWEEN 0 AND 1300000
          AND latitude BETWEEN 49 AND 61 AND longitude BETWEEN -9 AND 3
          AND coordinate_transform='OSTN15/OSGM15' AND public_address_confirmed)
        OR (status='revoked' AND grid_easting IS NULL AND grid_northing IS NULL
          AND latitude IS NULL AND longitude IS NULL AND coordinate_transform IS NULL)
      )
    );
    CREATE INDEX venue_location_verification_latest
      ON venue_location_verification_events(venue_id, id DESC);

    CREATE FUNCTION breakdish_guard_venue_location_verification() RETURNS trigger
      LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
    DECLARE actor_id text;
            venue_row record;
    BEGIN
      actor_id := nullif(current_setting('breakdish.actor_user_id', true), '');
      IF actor_id IS NULL OR NEW.actor_user_id IS DISTINCT FROM actor_id OR
         NOT EXISTS (SELECT 1 FROM platform_roles WHERE user_id=actor_id AND role='super_admin') THEN
        RAISE EXCEPTION 'Only a verified Super Admin can verify public venue coordinates.'
          USING ERRCODE='23514', CONSTRAINT='venue_location_super_admin';
      END IF;
      SELECT postcode, verification_status INTO venue_row
        FROM venues WHERE id=NEW.venue_id FOR SHARE;
      IF venue_row IS NULL OR venue_row.verification_status <> 'verified' OR
         replace(upper(venue_row.postcode),' ','') <> replace(upper(NEW.source_postcode),' ','') OR
         upper(NEW.source_postcode) LIKE 'BT%' OR NEW.public_address_confirmed IS NOT TRUE THEN
        RAISE EXCEPTION 'Venue coordinates require a verified public Great Britain postcode match.'
          USING ERRCODE='23514', CONSTRAINT='venue_location_public_verified_postcode';
      END IF;
      RETURN NEW;
    END;
    $$;
    REVOKE ALL ON FUNCTION breakdish_guard_venue_location_verification() FROM PUBLIC;
    CREATE TRIGGER venue_location_verification_guard
      BEFORE INSERT ON venue_location_verification_events
      FOR EACH ROW EXECUTE FUNCTION breakdish_guard_venue_location_verification();

    CREATE FUNCTION breakdish_venue_location_history_append_only() RETURNS trigger
      LANGUAGE plpgsql AS $$
    BEGIN
      RAISE EXCEPTION 'Venue location verification history is append-only.'
        USING ERRCODE='55000', CONSTRAINT='venue_location_history_append_only';
    END;
    $$;
    CREATE TRIGGER venue_location_verification_immutable
      BEFORE UPDATE OR DELETE ON venue_location_verification_events
      FOR EACH ROW EXECUTE FUNCTION breakdish_venue_location_history_append_only();
    CREATE TRIGGER venue_location_verification_no_truncate
      BEFORE TRUNCATE ON venue_location_verification_events
      FOR EACH STATEMENT EXECUTE FUNCTION breakdish_tournament_audit_append_only();

    CREATE TABLE match_venue_mapping_events (
      id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      match_id uuid NOT NULL REFERENCES matches(id) ON DELETE RESTRICT,
      old_venue_id uuid REFERENCES venues(id) ON DELETE RESTRICT,
      new_venue_id uuid REFERENCES venues(id) ON DELETE RESTRICT,
      actor_user_id text NOT NULL REFERENCES "user"(id) ON DELETE RESTRICT,
      reason varchar(1000) NOT NULL CHECK (length(trim(reason)) BETWEEN 1 AND 1000),
      occurred_at timestamptz NOT NULL DEFAULT clock_timestamp(),
      CHECK (old_venue_id IS DISTINCT FROM new_venue_id)
    );
    CREATE INDEX match_venue_mapping_history ON match_venue_mapping_events(match_id, id);

    CREATE FUNCTION breakdish_guard_match_venue_mapping() RETURNS trigger
      LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
    DECLARE actor_id text;
            reason_text text;
            location_status text;
    BEGIN
      IF TG_OP='UPDATE' AND NEW.venue_id IS NOT DISTINCT FROM OLD.venue_id THEN RETURN NEW; END IF;
      IF TG_OP='INSERT' AND NEW.venue_id IS NULL THEN RETURN NEW; END IF;
      actor_id := nullif(current_setting('breakdish.actor_user_id', true), '');
      reason_text := nullif(current_setting('breakdish.venue_mapping_reason', true), '');
      IF actor_id IS NULL OR reason_text IS NULL OR length(reason_text) > 1000 OR
         NOT EXISTS (SELECT 1 FROM platform_roles WHERE user_id=actor_id AND role='super_admin') THEN
        RAISE EXCEPTION 'Only a verified Super Admin may create an audited match venue mapping.'
          USING ERRCODE='23514', CONSTRAINT='match_venue_mapping_super_admin';
      END IF;
      -- Removing an existing mapping is also a privileged, audited change.
      IF NEW.venue_id IS NULL THEN RETURN NEW; END IF;
      IF NEW.match_type NOT IN ('team_league','singles_league','doubles_league') OR
         NEW.is_official IS NOT TRUE OR NEW.test_only IS TRUE THEN
        RAISE EXCEPTION 'Only public competitive matches may be associated with a public venue.'
          USING ERRCODE='23514', CONSTRAINT='match_venue_mapping_public_match';
      END IF;
      IF NEW.venue_id IS NOT NULL THEN
        SELECT latest.status INTO location_status
          FROM venues venue
          JOIN LATERAL (
            SELECT status FROM venue_location_verification_events
             WHERE venue_id=venue.id ORDER BY id DESC LIMIT 1
          ) latest ON true
         WHERE venue.id=NEW.venue_id AND venue.verification_status='verified';
        IF location_status IS DISTINCT FROM 'verified' THEN
          RAISE EXCEPTION 'A match can only map to a venue with current verified public coordinates.'
            USING ERRCODE='23514', CONSTRAINT='match_venue_mapping_location_verified';
        END IF;
      END IF;
      RETURN NEW;
    END;
    $$;
    REVOKE ALL ON FUNCTION breakdish_guard_match_venue_mapping() FROM PUBLIC;
    CREATE TRIGGER matches_venue_mapping_guard
      BEFORE INSERT OR UPDATE OF venue_id ON matches
      FOR EACH ROW EXECUTE FUNCTION breakdish_guard_match_venue_mapping();

    CREATE FUNCTION breakdish_record_match_venue_mapping() RETURNS trigger
      LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
    DECLARE actor_id text;
            reason_text text;
    BEGIN
      IF TG_OP='UPDATE' AND NEW.venue_id IS NOT DISTINCT FROM OLD.venue_id THEN RETURN NULL; END IF;
      actor_id := nullif(current_setting('breakdish.actor_user_id', true), '');
      reason_text := nullif(current_setting('breakdish.venue_mapping_reason', true), '');
      INSERT INTO public.match_venue_mapping_events(match_id,old_venue_id,new_venue_id,actor_user_id,reason)
        VALUES(NEW.id,CASE WHEN TG_OP='INSERT' THEN NULL ELSE OLD.venue_id END,NEW.venue_id,actor_id,reason_text);
      RETURN NULL;
    END;
    $$;
    REVOKE ALL ON FUNCTION breakdish_record_match_venue_mapping() FROM PUBLIC;
    CREATE TRIGGER matches_venue_mapping_audit
      AFTER INSERT OR UPDATE OF venue_id ON matches
      FOR EACH ROW EXECUTE FUNCTION breakdish_record_match_venue_mapping();

    CREATE FUNCTION breakdish_match_venue_mapping_append_only() RETURNS trigger
      LANGUAGE plpgsql AS $$
    BEGIN
      RAISE EXCEPTION 'Match venue mapping history is append-only.'
        USING ERRCODE='55000', CONSTRAINT='match_venue_mapping_append_only';
    END;
    $$;
    CREATE TRIGGER match_venue_mapping_events_immutable
      BEFORE UPDATE OR DELETE ON match_venue_mapping_events
      FOR EACH ROW EXECUTE FUNCTION breakdish_match_venue_mapping_append_only();
    CREATE TRIGGER match_venue_mapping_events_no_truncate
      BEFORE TRUNCATE ON match_venue_mapping_events
      FOR EACH STATEMENT EXECUTE FUNCTION breakdish_tournament_audit_append_only();
  `);

  if (role) {
    pgm.sql(`
      GRANT SELECT, INSERT ON venue_location_verification_events TO ${role};
      GRANT USAGE, SELECT ON SEQUENCE venue_location_verification_events_id_seq TO ${role};
      GRANT SELECT ON match_venue_mapping_events TO ${role};
      GRANT SELECT (venue_id), UPDATE (venue_id) ON matches TO ${role};
    `);
  }
};

export const down = (pgm) => {
  const role = apiRoleSql();
  pgm.sql(`
    DO $$ BEGIN
      IF EXISTS (SELECT 1 FROM venue_location_verification_events) OR
         EXISTS (SELECT 1 FROM match_venue_mapping_events) OR
         EXISTS (SELECT 1 FROM matches WHERE venue_id IS NOT NULL) THEN
        RAISE EXCEPTION 'Cannot roll back migration 017 after verified venue locations or match mappings have been recorded.';
      END IF;
    END $$;
  `);
  if (role) {
    pgm.sql(`
      REVOKE SELECT, INSERT ON venue_location_verification_events FROM ${role};
      REVOKE USAGE, SELECT ON SEQUENCE venue_location_verification_events_id_seq FROM ${role};
      REVOKE SELECT ON match_venue_mapping_events FROM ${role};
      REVOKE SELECT (venue_id), UPDATE (venue_id) ON matches FROM ${role};
    `);
  }
  pgm.sql(`
    DROP TRIGGER match_venue_mapping_events_no_truncate ON match_venue_mapping_events;
    DROP TRIGGER match_venue_mapping_events_immutable ON match_venue_mapping_events;
    DROP TRIGGER matches_venue_mapping_audit ON matches;
    DROP TRIGGER matches_venue_mapping_guard ON matches;
    DROP TRIGGER venue_location_verification_no_truncate ON venue_location_verification_events;
    DROP TRIGGER venue_location_verification_immutable ON venue_location_verification_events;
    DROP TRIGGER venue_location_verification_guard ON venue_location_verification_events;
    DROP FUNCTION breakdish_match_venue_mapping_append_only();
    DROP FUNCTION breakdish_record_match_venue_mapping();
    DROP FUNCTION breakdish_guard_match_venue_mapping();
    DROP FUNCTION breakdish_venue_location_history_append_only();
    DROP FUNCTION breakdish_guard_venue_location_verification();
    DROP TABLE match_venue_mapping_events;
    DROP TABLE venue_location_verification_events;
    DROP INDEX matches_venue_public_lookup;
    ALTER TABLE matches DROP COLUMN venue_id;
  `);
};
