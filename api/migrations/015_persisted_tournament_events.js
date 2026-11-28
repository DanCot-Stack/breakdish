const API_ROLE_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/;

const ACL_RELATIONS = [
  "platform_roles", "user", "player_profiles", "team_registrations", "matches",
  "tournament_events", "competition_entries", "competition_entry_participants", "competition_entry_events"
];
const ACL_COLUMNS = [
  ["platform_roles", "user_id"], ["platform_roles", "role"],
  ["user", "id"], ["user", "name"],
  ["player_profiles", "user_id"], ["player_profiles", "display_name"],
  ["team_registrations", "id"], ["team_registrations", "team_id"],
  ["team_registrations", "user_id"], ["team_registrations", "ended_at"],
  ["matches", "id"], ["matches", "tournament_event_id"],
  ["matches", "status"], ["matches", "scheduled_at"]
];

function sqlLiteral(value) {
  return `'${String(value).replaceAll("'", "''")}'`;
}

// Save normalized ACL entries (including grantor and grant-option state) for
// every pre-existing relation/column whose privileges this migration changes.
// The explicit object identities make a later rollback fail closed if an
// object was replaced, had its owner changed, or received unrelated ACL edits.
const ACL_STATE_SQL = `(
  SELECT COALESCE(jsonb_agg(entry ORDER BY schema_name, relation_name, object_kind, sub_id), '[]'::jsonb)
    FROM (
      SELECT n.nspname AS schema_name, c.relname AS relation_name,
             'relation'::text AS object_kind, 0::integer AS sub_id,
             jsonb_build_object(
               'schemaName', n.nspname, 'relationName', c.relname, 'kind', 'relation',
               'objectOid', c.oid::text, 'ownerOid', c.relowner::text, 'subId', 0,
               'columnName', NULL,
               'acl', COALESCE((
                 SELECT jsonb_agg(jsonb_build_array(x.grantor::text, x.grantee::text,
                   x.privilege_type, x.is_grantable)
                   ORDER BY x.grantor, x.grantee, x.privilege_type, x.is_grantable)
                 FROM aclexplode(COALESCE(c.relacl, acldefault('r', c.relowner))) AS x
               ), '[]'::jsonb)
             ) AS entry
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public' AND c.relkind = 'r'
         AND c.relname IN (${ACL_RELATIONS.map(sqlLiteral).join(", ")})
      UNION ALL
      SELECT n.nspname AS schema_name, c.relname AS relation_name,
             'column'::text AS object_kind, a.attnum::integer AS sub_id,
             jsonb_build_object(
               'schemaName', n.nspname, 'relationName', c.relname, 'kind', 'column',
               'objectOid', c.oid::text, 'ownerOid', c.relowner::text, 'subId', a.attnum::integer,
               'columnName', a.attname,
                'acl', CASE
                  WHEN a.attacl IS NULL OR cardinality(a.attacl) = 0 THEN '[]'::jsonb
                  ELSE COALESCE((
                    SELECT jsonb_agg(jsonb_build_array(x.grantor::text, x.grantee::text,
                      x.privilege_type, x.is_grantable)
                      ORDER BY x.grantor, x.grantee, x.privilege_type, x.is_grantable)
                    FROM aclexplode(a.attacl) AS x
                  ), '[]'::jsonb)
                END
             ) AS entry
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        JOIN pg_attribute a ON a.attrelid = c.oid
        JOIN (VALUES ${ACL_COLUMNS.map(([relation, column]) => `(${sqlLiteral(relation)}, ${sqlLiteral(column)})`).join(", ")})
             AS scoped_columns(relation_name, column_name)
          ON scoped_columns.relation_name = c.relname AND scoped_columns.column_name = a.attname
       WHERE n.nspname = 'public' AND c.relkind = 'r' AND a.attnum > 0 AND NOT a.attisdropped
    ) AS normalized_acl
)`;

const EXPECTED_ACL_SNAPSHOT_ENTRIES = ACL_RELATIONS.length + ACL_COLUMNS.length;

function quoteApiRole(role) {
  if (!API_ROLE_PATTERN.test(role)) {
    throw new Error("API_DATABASE_ROLE must be a PostgreSQL role identifier, not a connection string.");
  }
  return `"${role.replaceAll('"', '""')}"`;
}

export const up = (pgm) => {
  const apiRole = process.env.API_DATABASE_ROLE?.trim();
  const apiRoleIdentifier = apiRole ? quoteApiRole(apiRole) : null;
  const apiRoleLiteral = apiRole ? sqlLiteral(apiRole) : "NULL";
  pgm.sql(`
    /* BREAK_DISH_MIGRATION_STEP: 015_event_schema */
    -- Keep the existing event and competition-entry identities. Legacy rows remain
    -- unpublished and retain their inferred registration state for administrator review.
    ALTER TABLE tournament_events
      ADD COLUMN event_kind varchar(12) NOT NULL DEFAULT 'tournament',
      ADD COLUMN competition_type varchar(12),
      ADD COLUMN publication_status varchar(16) NOT NULL DEFAULT 'unpublished',
      ADD COLUMN registration_status varchar(8) NOT NULL DEFAULT 'closed',
      ADD COLUMN ends_at timestamptz,
      ADD COLUMN registration_deadline timestamptz,
      ADD COLUMN capacity integer,
      ADD COLUMN rules_snapshot jsonb NOT NULL DEFAULT '{}'::jsonb;

    UPDATE tournament_events
      SET registration_status = CASE WHEN status = 'registration_open' THEN 'open' ELSE 'closed' END,
          publication_status = 'unpublished';

    ALTER TABLE tournament_events
      ADD CONSTRAINT tournament_events_kind_allowed CHECK (event_kind IN ('tournament','flyer')),
      ADD CONSTRAINT tournament_events_competition_type_allowed CHECK (
        competition_type IS NULL OR competition_type IN ('singles','doubles','teams')
      ),
      ADD CONSTRAINT tournament_events_publication_allowed CHECK (publication_status IN ('unpublished','published')),
      ADD CONSTRAINT tournament_events_registration_allowed CHECK (registration_status IN ('open','closed')),
      ADD CONSTRAINT tournament_events_capacity_positive CHECK (capacity IS NULL OR capacity > 0),
      ADD CONSTRAINT tournament_events_date_order CHECK (ends_at IS NULL OR starts_at IS NULL OR ends_at >= starts_at),
      ADD CONSTRAINT tournament_events_registration_deadline_order CHECK (registration_deadline IS NULL OR starts_at IS NULL OR registration_deadline <= starts_at),
      ADD CONSTRAINT tournament_events_rules_object CHECK (jsonb_typeof(rules_snapshot) = 'object');
    CREATE INDEX tournament_events_public_schedule
      ON tournament_events(starts_at, created_at DESC)
      WHERE publication_status = 'published' AND status <> 'cancelled';

    CREATE TABLE tournament_event_assignments (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      event_id uuid NOT NULL REFERENCES tournament_events(id) ON DELETE RESTRICT,
      user_id text NOT NULL REFERENCES "user"(id) ON DELETE RESTRICT,
      role varchar(12) NOT NULL CHECK (role IN ('organiser','official')),
      permissions jsonb NOT NULL DEFAULT '{}'::jsonb,
      granted_by text NOT NULL REFERENCES "user"(id) ON DELETE RESTRICT,
      granted_at timestamptz NOT NULL DEFAULT clock_timestamp(),
      revoked_by text REFERENCES "user"(id) ON DELETE RESTRICT,
      revoked_at timestamptz,
      revocation_reason varchar(500),
      CHECK ((revoked_at IS NULL AND revoked_by IS NULL) OR (revoked_at IS NOT NULL AND revoked_by IS NOT NULL)),
      CHECK (revocation_reason IS NULL OR length(trim(revocation_reason)) > 0),
      CHECK (revoked_at IS NULL OR (revocation_reason IS NOT NULL AND length(trim(revocation_reason)) > 0)),
      UNIQUE (id, event_id, user_id)
    );
    CREATE UNIQUE INDEX tournament_event_assignments_one_active_user
      ON tournament_event_assignments(event_id, user_id) WHERE revoked_at IS NULL;
    CREATE INDEX tournament_event_assignments_user_scope
      ON tournament_event_assignments(user_id, event_id) WHERE revoked_at IS NULL;

    CREATE FUNCTION breakdish_event_has_permission(event_key uuid, user_key text, permission_key text)
    RETURNS boolean LANGUAGE sql STABLE AS $$
      SELECT coalesce((SELECT role = 'super_admin' FROM platform_roles
        WHERE user_id = user_key AND role = 'super_admin' LIMIT 1), false)
        OR EXISTS (
          SELECT 1 FROM tournament_event_assignments a
          WHERE a.event_id = event_key AND a.user_id = user_key AND a.revoked_at IS NULL
            AND a.permissions -> permission_key = 'true'::jsonb
        );
    $$;
    REVOKE ALL ON FUNCTION breakdish_event_has_permission(uuid,text,text) FROM PUBLIC;

    CREATE TABLE tournament_event_audit (
      id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      event_id uuid NOT NULL REFERENCES tournament_events(id) ON DELETE RESTRICT,
      actor_user_id text NOT NULL REFERENCES "user"(id) ON DELETE RESTRICT,
      action varchar(48) NOT NULL CHECK (action ~ '^[a-z][a-z0-9_]{1,47}$'),
      entity_type varchar(32),
      entity_id uuid,
      reason varchar(1000),
      details jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(details) = 'object'),
      occurred_at timestamptz NOT NULL DEFAULT clock_timestamp()
    );
    CREATE INDEX tournament_event_audit_timeline ON tournament_event_audit(event_id, occurred_at, id);

    CREATE FUNCTION breakdish_tournament_audit_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      RAISE EXCEPTION 'Tournament event audit and history are append-only.' USING ERRCODE='55000';
    END;
    $$;
    CREATE FUNCTION breakdish_validate_tournament_event_audit() RETURNS trigger LANGUAGE plpgsql AS $$
    DECLARE actor_id text;
    BEGIN
      actor_id := nullif(current_setting('breakdish.actor_user_id', true), '');
      IF actor_id IS NULL OR NEW.actor_user_id IS DISTINCT FROM actor_id OR
         NOT EXISTS (SELECT 1 FROM tournament_events WHERE id=NEW.event_id) THEN
        RAISE EXCEPTION 'Event audit records must match the authenticated event scope.'
          USING ERRCODE='23514', CONSTRAINT='tournament_event_audit_actor_scope';
      END IF;
      IF NEW.action='event_created' THEN
        IF NOT EXISTS (SELECT 1 FROM platform_roles WHERE user_id=actor_id AND role='super_admin') THEN
          RAISE EXCEPTION 'Event creation history requires a verified Super Admin.'
            USING ERRCODE='23514', CONSTRAINT='tournament_event_audit_permission';
        END IF;
      ELSIF NEW.action IN ('access_granted','access_revoked') THEN
        IF NOT EXISTS (SELECT 1 FROM platform_roles WHERE user_id=actor_id AND role='super_admin') THEN
          RAISE EXCEPTION 'Event access history requires a verified Super Admin.'
            USING ERRCODE='23514', CONSTRAINT='tournament_event_audit_permission';
        END IF;
      ELSIF NEW.action='participant_added' THEN
        IF NOT EXISTS (SELECT 1 FROM competition_entries ce JOIN competition_entry_participants ep ON ep.entry_id=ce.id
          WHERE ce.id=NEW.entity_id AND ce.tournament_event_id=NEW.event_id AND ep.added_by=actor_id) AND
          NOT breakdish_event_has_permission(NEW.event_id,actor_id,'manage_entries') THEN
          RAISE EXCEPTION 'Participant registration history requires the registering account or event entry manager.'
            USING ERRCODE='23514', CONSTRAINT='tournament_event_audit_permission';
        END IF;
      ELSIF NEW.action='participant_confirmation_changed' THEN
        IF NOT EXISTS (SELECT 1 FROM competition_entries ce JOIN competition_entry_participants ep ON ep.entry_id=ce.id
          WHERE ce.id=NEW.entity_id AND ce.tournament_event_id=NEW.event_id AND ep.user_id=actor_id) THEN
          RAISE EXCEPTION 'Participation confirmation history requires the affected registered participant.'
            USING ERRCODE='23514', CONSTRAINT='tournament_event_audit_permission';
        END IF;
      ELSIF NEW.action IN ('event_team_created','team_member_invited','team_member_confirmation_changed') THEN
        IF NOT EXISTS (SELECT 1 FROM tournament_event_teams t WHERE t.id=NEW.entity_id AND t.event_id=NEW.event_id
             AND (t.created_by=actor_id OR t.captain_user_id=actor_id)) AND
           NOT (NEW.action='team_member_confirmation_changed' AND EXISTS (
             SELECT 1 FROM tournament_event_team_members tm
             WHERE tm.event_team_id=NEW.entity_id AND tm.event_id=NEW.event_id AND tm.user_id=actor_id
           )) AND
           NOT breakdish_event_has_permission(NEW.event_id,actor_id,'manage_entries') THEN
          RAISE EXCEPTION 'Event team history requires an authorised captain or entry manager.'
            USING ERRCODE='23514', CONSTRAINT='tournament_event_audit_permission';
        END IF;
      ELSIF NEW.action IN ('event_published','event_unpublished') THEN
        IF NOT breakdish_event_has_permission(NEW.event_id,actor_id,'manage_publication') THEN
          RAISE EXCEPTION 'Publication history requires event-scoped publication permission.'
            USING ERRCODE='23514', CONSTRAINT='tournament_event_audit_permission';
        END IF;
      ELSIF NEW.action IN ('registration_opened','registration_closed','registration_reason_recorded','entry_reviewed') THEN
        IF NOT breakdish_event_has_permission(NEW.event_id,actor_id,'manage_entries') THEN
          RAISE EXCEPTION 'Registration history requires event-scoped entry permission.'
            USING ERRCODE='23514', CONSTRAINT='tournament_event_audit_permission';
        END IF;
      ELSIF NEW.action IN ('draw_created','draw_confirmed') THEN
        IF NOT breakdish_event_has_permission(NEW.event_id,actor_id,'manage_draw') THEN
          RAISE EXCEPTION 'Draw history requires event-scoped draw permission.'
            USING ERRCODE='23514', CONSTRAINT='tournament_event_audit_permission';
        END IF;
      ELSIF NEW.action IN ('event_venue_added','table_assigned','table_released') THEN
        IF NOT breakdish_event_has_permission(NEW.event_id,actor_id,'manage_tables') THEN
          RAISE EXCEPTION 'Venue and table history requires event-scoped table permission.'
            USING ERRCODE='23514', CONSTRAINT='tournament_event_audit_permission';
        END IF;
      ELSIF NOT breakdish_event_has_permission(NEW.event_id,actor_id,'manage_event') THEN
        RAISE EXCEPTION 'Event history requires event-scoped management permission.'
          USING ERRCODE='23514', CONSTRAINT='tournament_event_audit_permission';
      END IF;
      RETURN NEW;
    END;
    $$;
    CREATE TRIGGER tournament_event_audit_validate BEFORE INSERT ON tournament_event_audit
      FOR EACH ROW EXECUTE FUNCTION breakdish_validate_tournament_event_audit();
    CREATE TRIGGER tournament_event_audit_append_only BEFORE UPDATE OR DELETE ON tournament_event_audit
      FOR EACH ROW EXECUTE FUNCTION breakdish_tournament_audit_append_only();
    CREATE TRIGGER tournament_event_audit_no_truncate BEFORE TRUNCATE ON tournament_event_audit
      FOR EACH STATEMENT EXECUTE FUNCTION breakdish_tournament_audit_append_only();

    CREATE FUNCTION breakdish_validate_event_assignment() RETURNS trigger LANGUAGE plpgsql AS $$
    DECLARE actor_id text;
            key_name text;
            permission_value jsonb;
    BEGIN
      actor_id := nullif(current_setting('breakdish.actor_user_id', true), '');
      IF actor_id IS NULL OR actor_id IS DISTINCT FROM coalesce(NEW.revoked_by, NEW.granted_by)
         OR NOT EXISTS (SELECT 1 FROM platform_roles WHERE user_id=actor_id AND role='super_admin') THEN
        RAISE EXCEPTION 'Event access assignments require a Super Admin action.'
          USING ERRCODE='23514', CONSTRAINT='tournament_event_assignment_super_admin';
      END IF;
      IF jsonb_typeof(NEW.permissions) <> 'object' THEN
        RAISE EXCEPTION 'Event permissions must be an explicit object.'
          USING ERRCODE='23514', CONSTRAINT='tournament_event_assignment_permissions';
      END IF;
      FOR key_name, permission_value IN SELECT key, value FROM jsonb_each(NEW.permissions) LOOP
        IF key_name NOT IN ('view_private','manage_event','manage_entries','manage_draw','manage_tables','manage_publication','manage_disputes')
           OR jsonb_typeof(permission_value) <> 'boolean' THEN
          RAISE EXCEPTION 'Event permissions contain an unsupported value.'
            USING ERRCODE='23514', CONSTRAINT='tournament_event_assignment_permissions';
        END IF;
      END LOOP;
      IF TG_OP = 'UPDATE' AND (
        OLD.event_id IS DISTINCT FROM NEW.event_id OR OLD.user_id IS DISTINCT FROM NEW.user_id OR
        OLD.role IS DISTINCT FROM NEW.role OR OLD.permissions IS DISTINCT FROM NEW.permissions OR
        OLD.granted_by IS DISTINCT FROM NEW.granted_by OR OLD.granted_at IS DISTINCT FROM NEW.granted_at OR
        OLD.revoked_at IS NOT NULL OR NEW.revoked_at IS NULL
      ) THEN
        RAISE EXCEPTION 'Event assignments cannot be edited or reactivated; revoke and create a new assignment.'
          USING ERRCODE='55000', CONSTRAINT='tournament_event_assignment_immutable';
      END IF;
      RETURN NEW;
    END;
    $$;
    CREATE TRIGGER tournament_event_assignments_validate BEFORE INSERT OR UPDATE ON tournament_event_assignments
      FOR EACH ROW EXECUTE FUNCTION breakdish_validate_event_assignment();
    CREATE TRIGGER tournament_event_assignments_no_delete BEFORE DELETE ON tournament_event_assignments
      FOR EACH ROW EXECUTE FUNCTION breakdish_tournament_audit_append_only();
    CREATE TRIGGER tournament_event_assignments_no_truncate BEFORE TRUNCATE ON tournament_event_assignments
      FOR EACH STATEMENT EXECUTE FUNCTION breakdish_tournament_audit_append_only();
    CREATE FUNCTION breakdish_audit_event_assignment() RETURNS trigger LANGUAGE plpgsql AS $$
    DECLARE actor_id text;
    BEGIN
      actor_id := nullif(current_setting('breakdish.actor_user_id', true), '');
      INSERT INTO tournament_event_audit(event_id,actor_user_id,action,entity_type,entity_id,details)
        VALUES(NEW.event_id,actor_id,
          CASE WHEN TG_OP='INSERT' THEN 'access_granted' ELSE 'access_revoked' END,
          'assignment',NEW.id,jsonb_build_object('role',NEW.role,'active',NEW.revoked_at IS NULL));
      RETURN NEW;
    END;
    $$;
    CREATE TRIGGER tournament_event_assignments_audit AFTER INSERT OR UPDATE ON tournament_event_assignments
      FOR EACH ROW EXECUTE FUNCTION breakdish_audit_event_assignment();

    CREATE FUNCTION breakdish_guard_tournament_event() RETURNS trigger LANGUAGE plpgsql AS $$
    DECLARE actor_id text;
            frozen boolean;
    BEGIN
      actor_id := nullif(current_setting('breakdish.actor_user_id', true), '');
      IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'Tournament events are retained as historical records.'
          USING ERRCODE='55000', CONSTRAINT='tournament_event_retained';
      END IF;
      IF TG_OP = 'INSERT' THEN
        IF actor_id IS NULL OR NEW.created_by IS DISTINCT FROM actor_id OR
           NOT EXISTS (SELECT 1 FROM platform_roles WHERE user_id=actor_id AND role='super_admin') THEN
          RAISE EXCEPTION 'Creating an event requires a verified Super Admin.'
            USING ERRCODE='23514', CONSTRAINT='tournament_event_create_super_admin';
        END IF;
        NEW.publication_status := 'unpublished';
        NEW.registration_status := 'closed';
        RETURN NEW;
      END IF;
      IF actor_id IS NULL OR NEW.created_by IS DISTINCT FROM OLD.created_by THEN
        RAISE EXCEPTION 'Event changes require an authenticated actor and preserve the creator.'
          USING ERRCODE='23514', CONSTRAINT='tournament_event_actor_required';
      END IF;
      SELECT EXISTS (SELECT 1 FROM competition_entries WHERE tournament_event_id=OLD.id AND status NOT IN ('rejected','withdrawn'))
        OR EXISTS (SELECT 1 FROM matches WHERE tournament_event_id=OLD.id AND status <> 'cancelled')
        OR EXISTS (SELECT 1 FROM tournament_event_draws WHERE event_id=OLD.id)
        INTO frozen;
      IF (NEW.event_kind IS DISTINCT FROM OLD.event_kind OR NEW.competition_type IS DISTINCT FROM OLD.competition_type)
         AND frozen THEN
        RAISE EXCEPTION 'Event category and format are frozen after entries or fixtures exist.'
          USING ERRCODE='23514', CONSTRAINT='tournament_event_identity_frozen';
      END IF;
      IF NEW.publication_status IS DISTINCT FROM OLD.publication_status AND
         NOT breakdish_event_has_permission(OLD.id, actor_id, 'manage_publication') THEN
        RAISE EXCEPTION 'The actor lacks publication permission for this event change.'
          USING ERRCODE='23514', CONSTRAINT='tournament_event_permission_required';
      END IF;
      IF NEW.registration_status IS DISTINCT FROM OLD.registration_status AND
         NOT breakdish_event_has_permission(OLD.id, actor_id, 'manage_entries') THEN
        RAISE EXCEPTION 'The actor lacks entry permission for this event change.'
          USING ERRCODE='23514', CONSTRAINT='tournament_event_permission_required';
      END IF;
      IF (NEW.name IS DISTINCT FROM OLD.name OR NEW.description IS DISTINCT FROM OLD.description OR
          NEW.venue IS DISTINCT FROM OLD.venue OR NEW.starts_at IS DISTINCT FROM OLD.starts_at OR
          NEW.ends_at IS DISTINCT FROM OLD.ends_at OR NEW.registration_deadline IS DISTINCT FROM OLD.registration_deadline OR
          NEW.capacity IS DISTINCT FROM OLD.capacity OR NEW.rules_snapshot IS DISTINCT FROM OLD.rules_snapshot OR
          NEW.event_kind IS DISTINCT FROM OLD.event_kind OR NEW.competition_type IS DISTINCT FROM OLD.competition_type OR
          NEW.status IS DISTINCT FROM OLD.status) AND
         NOT breakdish_event_has_permission(OLD.id, actor_id, 'manage_event') THEN
        RAISE EXCEPTION 'The actor lacks the required permission for this event change.'
          USING ERRCODE='23514', CONSTRAINT='tournament_event_permission_required';
      END IF;
      IF NEW.status IS DISTINCT FROM OLD.status AND NOT (
        (OLD.status='draft' AND NEW.status IN ('in_progress','cancelled')) OR
        (OLD.status='registration_open' AND NEW.status IN ('in_progress','completed','cancelled')) OR
        (OLD.status='in_progress' AND NEW.status IN ('completed','cancelled'))
      ) THEN
        RAISE EXCEPTION 'Invalid event lifecycle transition.'
          USING ERRCODE='23514', CONSTRAINT='tournament_event_lifecycle_transition';
      END IF;
      IF NEW.status='in_progress' AND NEW.registration_status<>'closed' THEN
        RAISE EXCEPTION 'Close event registration before starting the event.'
          USING ERRCODE='23514', CONSTRAINT='tournament_event_registration_must_close';
      END IF;
      IF NEW.status='in_progress' AND (
        SELECT d.status FROM tournament_event_draws d WHERE d.event_id=NEW.id ORDER BY d.version DESC LIMIT 1
      ) IS DISTINCT FROM 'confirmed' THEN
        RAISE EXCEPTION 'Confirm a reviewed event draw before starting the event.'
          USING ERRCODE='23514', CONSTRAINT='tournament_event_draw_required';
      END IF;
      IF NEW.status='completed' AND (
        NOT EXISTS (SELECT 1 FROM matches WHERE tournament_event_id=NEW.id) OR
        EXISTS (SELECT 1 FROM matches WHERE tournament_event_id=NEW.id AND status NOT IN ('completed','cancelled'))
      ) THEN
        RAISE EXCEPTION 'All event fixtures must be completed or cancelled before the event is completed.'
          USING ERRCODE='23514', CONSTRAINT='tournament_event_fixtures_incomplete';
      END IF;
      IF OLD.publication_status = 'published' AND NEW.publication_status = 'published'
         AND (NEW.name IS DISTINCT FROM OLD.name OR NEW.description IS DISTINCT FROM OLD.description OR
              NEW.competition_type IS DISTINCT FROM OLD.competition_type OR NEW.starts_at IS DISTINCT FROM OLD.starts_at OR
              NEW.ends_at IS DISTINCT FROM OLD.ends_at OR NEW.rules_snapshot IS DISTINCT FROM OLD.rules_snapshot) AND frozen THEN
        RAISE EXCEPTION 'Published event rules and identity cannot change after entries or fixtures exist.'
          USING ERRCODE='23514', CONSTRAINT='tournament_event_published_immutable';
      END IF;
      NEW.updated_at := clock_timestamp();
      RETURN NEW;
    END;
    $$;
    CREATE TRIGGER tournament_events_guard BEFORE INSERT OR UPDATE OR DELETE ON tournament_events
      FOR EACH ROW EXECUTE FUNCTION breakdish_guard_tournament_event();

    CREATE FUNCTION breakdish_record_tournament_event_change() RETURNS trigger LANGUAGE plpgsql AS $$
    DECLARE actor_id text;
            action_name text;
    BEGIN
      actor_id := nullif(current_setting('breakdish.actor_user_id', true), '');
      IF TG_OP = 'INSERT' THEN action_name := 'event_created';
      ELSIF NEW.publication_status IS DISTINCT FROM OLD.publication_status THEN
        action_name := CASE NEW.publication_status WHEN 'published' THEN 'event_published' ELSE 'event_unpublished' END;
      ELSIF NEW.registration_status IS DISTINCT FROM OLD.registration_status THEN
        action_name := CASE NEW.registration_status WHEN 'open' THEN 'registration_opened' ELSE 'registration_closed' END;
      ELSIF NEW.status IS DISTINCT FROM OLD.status AND NEW.status='cancelled' THEN action_name := 'event_cancelled';
      ELSIF NEW.status IS DISTINCT FROM OLD.status AND NEW.status='completed' THEN action_name := 'event_completed';
      ELSE action_name := 'event_updated'; END IF;
      INSERT INTO tournament_event_audit(event_id, actor_user_id, action, details)
        VALUES(NEW.id, actor_id, action_name,
          jsonb_build_object('publicationStatus', NEW.publication_status, 'registrationStatus', NEW.registration_status, 'lifecycleStatus', NEW.status));
      RETURN NEW;
    END;
    $$;
    CREATE TRIGGER tournament_events_audit AFTER INSERT OR UPDATE ON tournament_events
      FOR EACH ROW EXECUTE FUNCTION breakdish_record_tournament_event_change();

    -- Event-specific teams snapshot the selected roster. source_team_id is
    -- optional because the existing team model is season-scoped, not a permanent club identity.
    CREATE TABLE tournament_event_teams (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      event_id uuid NOT NULL REFERENCES tournament_events(id) ON DELETE RESTRICT,
      name varchar(120) NOT NULL CHECK (length(trim(name)) > 0),
      source_team_id uuid REFERENCES teams(id) ON DELETE RESTRICT,
      captain_user_id text NOT NULL REFERENCES "user"(id) ON DELETE RESTRICT,
      created_by text NOT NULL REFERENCES "user"(id) ON DELETE RESTRICT,
      created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
      UNIQUE (id, event_id),
      UNIQUE (event_id, source_team_id)
    );
    CREATE FUNCTION breakdish_guard_event_team() RETURNS trigger LANGUAGE plpgsql AS $$
    DECLARE actor_id text;
            event_type text;
            source_member boolean := false;
    BEGIN
      actor_id := nullif(current_setting('breakdish.actor_user_id', true), '');
      IF TG_OP='DELETE' THEN
        RAISE EXCEPTION 'Event team identity is retained as historical registration data.'
          USING ERRCODE='55000', CONSTRAINT='tournament_event_team_immutable';
      END IF;
      SELECT competition_type INTO event_type FROM tournament_events WHERE id=NEW.event_id FOR KEY SHARE;
      IF event_type IS DISTINCT FROM 'teams' OR actor_id IS NULL OR NEW.created_by IS DISTINCT FROM actor_id THEN
        RAISE EXCEPTION 'Event team creation must match a Teams event and authenticated actor.'
          USING ERRCODE='23514', CONSTRAINT='tournament_event_team_scope';
      END IF;
      IF TG_OP='INSERT' THEN
        IF NEW.captain_user_id<>actor_id AND NOT breakdish_event_has_permission(NEW.event_id,actor_id,'manage_entries') THEN
          RAISE EXCEPTION 'Only the captain or an event entry manager can create this event team.'
            USING ERRCODE='23514', CONSTRAINT='tournament_event_team_permission';
        END IF;
        IF NEW.source_team_id IS NOT NULL THEN
          SELECT EXISTS (SELECT 1 FROM team_registrations WHERE team_id=NEW.source_team_id
            AND user_id=NEW.captain_user_id AND ended_at IS NULL) INTO source_member;
          IF NOT source_member THEN
            RAISE EXCEPTION 'The event team captain is not registered to the source team.'
              USING ERRCODE='23514', CONSTRAINT='tournament_event_team_source_captain';
          END IF;
        END IF;
      ELSIF NEW.id IS DISTINCT FROM OLD.id OR NEW.event_id IS DISTINCT FROM OLD.event_id OR
        NEW.name IS DISTINCT FROM OLD.name OR NEW.source_team_id IS DISTINCT FROM OLD.source_team_id OR
        NEW.captain_user_id IS DISTINCT FROM OLD.captain_user_id OR NEW.created_by IS DISTINCT FROM OLD.created_by OR
        NEW.created_at IS DISTINCT FROM OLD.created_at THEN
        RAISE EXCEPTION 'Event team identity is immutable.' USING ERRCODE='55000', CONSTRAINT='tournament_event_team_immutable';
      END IF;
      RETURN NEW;
    END;
    $$;
    CREATE TRIGGER tournament_event_teams_guard BEFORE INSERT OR UPDATE OR DELETE ON tournament_event_teams
      FOR EACH ROW EXECUTE FUNCTION breakdish_guard_event_team();
    CREATE FUNCTION breakdish_audit_event_team() RETURNS trigger LANGUAGE plpgsql AS $$
    DECLARE actor_id text;
    BEGIN
      actor_id := nullif(current_setting('breakdish.actor_user_id', true), '');
      INSERT INTO tournament_event_audit(event_id,actor_user_id,action,entity_type,entity_id,details)
        VALUES(NEW.event_id,actor_id,'event_team_created','event_team',NEW.id,
          jsonb_build_object('sourceTeam',NEW.source_team_id IS NOT NULL));
      RETURN NEW;
    END;
    $$;
    CREATE TRIGGER tournament_event_teams_audit AFTER INSERT ON tournament_event_teams
      FOR EACH ROW EXECUTE FUNCTION breakdish_audit_event_team();
    CREATE TRIGGER tournament_event_teams_no_truncate BEFORE TRUNCATE ON tournament_event_teams
      FOR EACH STATEMENT EXECUTE FUNCTION breakdish_tournament_audit_append_only();
    CREATE TABLE tournament_event_team_members (
      event_team_id uuid NOT NULL REFERENCES tournament_event_teams(id) ON DELETE RESTRICT,
      event_id uuid NOT NULL REFERENCES tournament_events(id) ON DELETE RESTRICT,
      user_id text NOT NULL REFERENCES "user"(id) ON DELETE RESTRICT,
      source_registration_id uuid REFERENCES team_registrations(id) ON DELETE RESTRICT,
      confirmation_status varchar(12) NOT NULL DEFAULT 'pending'
        CHECK (confirmation_status IN ('pending','confirmed','withdrawn')),
      confirmed_at timestamptz,
      added_by text NOT NULL REFERENCES "user"(id) ON DELETE RESTRICT,
      added_at timestamptz NOT NULL DEFAULT clock_timestamp(),
      PRIMARY KEY (event_team_id, user_id),
      FOREIGN KEY (event_team_id,event_id) REFERENCES tournament_event_teams(id,event_id) ON DELETE RESTRICT,
      CHECK ((confirmation_status='pending' AND confirmed_at IS NULL) OR
        (confirmation_status IN ('confirmed','withdrawn') AND confirmed_at IS NOT NULL))
    );
    CREATE UNIQUE INDEX tournament_event_team_member_one_active_event
      ON tournament_event_team_members(event_id,user_id) WHERE confirmation_status <> 'withdrawn';
    CREATE FUNCTION breakdish_validate_event_team_member() RETURNS trigger LANGUAGE plpgsql AS $$
    DECLARE actor_id text;
            team_row tournament_event_teams%ROWTYPE;
            source_matches boolean;
    BEGIN
      actor_id := nullif(current_setting('breakdish.actor_user_id', true), '');
      SELECT * INTO team_row FROM tournament_event_teams WHERE id=NEW.event_team_id FOR KEY SHARE;
      IF team_row.id IS NULL OR actor_id IS NULL THEN
        RAISE EXCEPTION 'Event team membership requires an authenticated event.'
          USING ERRCODE='23514', CONSTRAINT='tournament_event_team_member_scope';
      END IF;
      IF NEW.event_id IS DISTINCT FROM team_row.event_id THEN
        RAISE EXCEPTION 'Team membership must use the exact event-team scope.'
          USING ERRCODE='23514', CONSTRAINT='tournament_event_team_member_scope';
      END IF;
      IF NEW.source_registration_id IS NOT NULL THEN
        SELECT EXISTS (SELECT 1 FROM team_registrations r WHERE r.id=NEW.source_registration_id
          AND r.user_id=NEW.user_id AND r.team_id=team_row.source_team_id AND r.ended_at IS NULL)
          INTO source_matches;
        IF NOT source_matches THEN
          RAISE EXCEPTION 'A source roster member must be currently registered to the selected team.'
            USING ERRCODE='23514', CONSTRAINT='tournament_event_team_source_member';
        END IF;
      ELSIF team_row.source_team_id IS NOT NULL THEN
        RAISE EXCEPTION 'Members of a linked team must retain their registration reference.'
          USING ERRCODE='23514', CONSTRAINT='tournament_event_team_source_member';
      END IF;
      IF TG_OP='INSERT' AND NEW.confirmation_status='confirmed' AND
         (NEW.user_id IS DISTINCT FROM actor_id OR NEW.added_by IS DISTINCT FROM actor_id) THEN
        RAISE EXCEPTION 'A team member may confirm only their own participation.'
          USING ERRCODE='23514', CONSTRAINT='tournament_event_team_self_confirmation';
      END IF;
      IF TG_OP='INSERT' AND (NEW.added_by IS DISTINCT FROM actor_id OR (
         NOT breakdish_event_has_permission((SELECT event_id FROM tournament_event_teams WHERE id=NEW.event_team_id),actor_id,'manage_entries') AND
         NOT EXISTS (SELECT 1 FROM tournament_event_teams t WHERE t.id=NEW.event_team_id AND t.captain_user_id=actor_id))) THEN
        RAISE EXCEPTION 'Only the event team captain or an event entry manager may invite a roster member.'
          USING ERRCODE='23514', CONSTRAINT='tournament_event_team_permission';
      END IF;
      IF TG_OP='UPDATE' AND (
        NEW.event_team_id IS DISTINCT FROM OLD.event_team_id OR NEW.event_id IS DISTINCT FROM OLD.event_id OR NEW.user_id IS DISTINCT FROM OLD.user_id OR
        NEW.source_registration_id IS DISTINCT FROM OLD.source_registration_id OR NEW.added_by IS DISTINCT FROM OLD.added_by OR
        NEW.added_at IS DISTINCT FROM OLD.added_at OR NOT (
          OLD.confirmation_status='pending' AND NEW.confirmation_status IN ('confirmed','withdrawn') AND
          NEW.user_id=actor_id AND NEW.confirmed_at IS NOT NULL
        )
      ) THEN
        RAISE EXCEPTION 'Event team membership identity is immutable; only the invited user may confirm or withdraw.'
          USING ERRCODE='23514', CONSTRAINT='tournament_event_team_member_immutable';
      END IF;
      IF TG_OP='INSERT' AND EXISTS (
        SELECT 1 FROM competition_entries ce WHERE ce.event_team_id=NEW.event_team_id
          AND ce.status NOT IN ('rejected','withdrawn')
      ) THEN
        RAISE EXCEPTION 'The event-team roster is frozen after registration.'
          USING ERRCODE='23514', CONSTRAINT='tournament_event_team_roster_frozen';
      END IF;
      RETURN NEW;
    END;
    $$;
    CREATE TRIGGER tournament_event_team_members_validate BEFORE INSERT OR UPDATE ON tournament_event_team_members
      FOR EACH ROW EXECUTE FUNCTION breakdish_validate_event_team_member();
    CREATE TRIGGER tournament_event_team_members_no_delete BEFORE DELETE ON tournament_event_team_members
      FOR EACH ROW EXECUTE FUNCTION breakdish_tournament_audit_append_only();
    CREATE TRIGGER tournament_event_team_members_no_truncate BEFORE TRUNCATE ON tournament_event_team_members
      FOR EACH STATEMENT EXECUTE FUNCTION breakdish_tournament_audit_append_only();
    CREATE FUNCTION breakdish_audit_event_team_member() RETURNS trigger LANGUAGE plpgsql AS $$
    DECLARE actor_id text;
            event_key uuid;
    BEGIN
      actor_id := nullif(current_setting('breakdish.actor_user_id', true), '');
      SELECT event_id INTO event_key FROM tournament_event_teams WHERE id=NEW.event_team_id;
      INSERT INTO tournament_event_audit(event_id,actor_user_id,action,entity_type,entity_id,details)
        VALUES(event_key,actor_id,
          CASE WHEN TG_OP='INSERT' THEN 'team_member_invited' ELSE 'team_member_confirmation_changed' END,
          'event_team',NEW.event_team_id,jsonb_build_object('confirmationStatus',NEW.confirmation_status));
      RETURN NEW;
    END;
    $$;
    CREATE TRIGGER tournament_event_team_members_audit AFTER INSERT OR UPDATE OF confirmation_status ON tournament_event_team_members
      FOR EACH ROW EXECUTE FUNCTION breakdish_audit_event_team_member();

    ALTER TABLE competition_entries
      ADD COLUMN event_entry_type varchar(12),
      ADD COLUMN event_team_id uuid,
      ADD COLUMN entry_label varchar(120),
      ADD CONSTRAINT competition_entries_event_entry_type CHECK (
        event_entry_type IS NULL OR event_entry_type IN ('singles','doubles','teams')
      ),
      ADD CONSTRAINT competition_entries_event_team_fk
        FOREIGN KEY (event_team_id, tournament_event_id) REFERENCES tournament_event_teams(id, event_id) ON DELETE RESTRICT;
    ALTER TABLE competition_entries ADD CONSTRAINT competition_entries_event_label_type
      CHECK (entry_label IS NULL OR (tournament_event_id IS NOT NULL AND event_entry_type='doubles'));
    ALTER TABLE competition_entries DROP CONSTRAINT competition_entries_status_check;
    ALTER TABLE competition_entries ADD CONSTRAINT competition_entries_status_check
      CHECK (status IN ('pending','payment_confirmed','approved','rejected','withdrawn','waitlisted'));
    ALTER TABLE competition_entry_events DROP CONSTRAINT competition_entry_events_new_status_check;
    ALTER TABLE competition_entry_events ADD CONSTRAINT competition_entry_events_new_status_check
      CHECK (new_status IN ('pending','payment_confirmed','approved','rejected','withdrawn','waitlisted'));

    CREATE FUNCTION breakdish_validate_tournament_entry() RETURNS trigger LANGUAGE plpgsql AS $$
    DECLARE event_row tournament_events%ROWTYPE;
            actor_id text;
    BEGIN
      IF TG_OP='UPDATE' AND (
        NEW.tournament_event_id IS DISTINCT FROM OLD.tournament_event_id OR
        NEW.event_entry_type IS DISTINCT FROM OLD.event_entry_type OR
        NEW.event_team_id IS DISTINCT FROM OLD.event_team_id OR NEW.entry_label IS DISTINCT FROM OLD.entry_label
      ) THEN
        RAISE EXCEPTION 'Event entrant identity is immutable; use an audited withdrawal and a new entry.'
          USING ERRCODE='55000', CONSTRAINT='tournament_entry_identity_immutable';
      END IF;
      IF NEW.tournament_event_id IS NULL THEN
        IF NEW.event_entry_type IS NOT NULL OR NEW.event_team_id IS NOT NULL THEN
          RAISE EXCEPTION 'Event entry fields require a Tournament or Flyer event.'
            USING ERRCODE='23514', CONSTRAINT='tournament_entry_scope';
        END IF;
        RETURN NEW;
      END IF;
      SELECT * INTO event_row FROM tournament_events WHERE id=NEW.tournament_event_id FOR KEY SHARE;
      IF NEW.entry_type <> 'tournament_flyer' OR event_row.id IS NULL OR
         NEW.event_entry_type IS DISTINCT FROM event_row.competition_type OR NEW.event_entry_type IS NULL OR
         ((NEW.event_entry_type='teams') IS DISTINCT FROM (NEW.event_team_id IS NOT NULL)) OR
         (NEW.event_team_id IS NOT NULL AND NOT EXISTS (
           SELECT 1 FROM tournament_event_teams t WHERE t.id=NEW.event_team_id AND t.event_id=NEW.tournament_event_id
         )) THEN
        RAISE EXCEPTION 'The entrant type and team must match the selected event.'
          USING ERRCODE='23514', CONSTRAINT='tournament_entry_type_scope';
      END IF;
      actor_id := nullif(current_setting('breakdish.actor_user_id', true), '');
      IF TG_OP='INSERT' AND (actor_id IS NULL OR NEW.created_by IS DISTINCT FROM actor_id) THEN
        RAISE EXCEPTION 'Event registration must be attributed to the authenticated account.'
          USING ERRCODE='23514', CONSTRAINT='tournament_entry_actor_required';
      END IF;
      IF TG_OP='INSERT' AND (event_row.registration_status <> 'open' OR
         (event_row.registration_deadline IS NOT NULL AND event_row.registration_deadline <= clock_timestamp())) THEN
        RAISE EXCEPTION 'Registration is closed for this event.'
          USING ERRCODE='23514', CONSTRAINT='tournament_entry_registration_closed';
      END IF;
      RETURN NEW;
    END;
    $$;
    CREATE TRIGGER competition_entries_tournament_validate
      BEFORE INSERT OR UPDATE OF tournament_event_id, event_entry_type, event_team_id, entry_label ON competition_entries
      FOR EACH ROW EXECUTE FUNCTION breakdish_validate_tournament_entry();

    ALTER TABLE competition_entry_participants
      ADD COLUMN tournament_event_id uuid REFERENCES tournament_events(id) ON DELETE RESTRICT,
      ADD COLUMN confirmation_status varchar(12) NOT NULL DEFAULT 'confirmed',
      ADD COLUMN confirmed_by text REFERENCES "user"(id) ON DELETE RESTRICT,
      ADD COLUMN confirmed_at timestamptz;
    UPDATE competition_entry_participants
      SET confirmed_by=user_id, confirmed_at=added_at
      WHERE confirmation_status='confirmed';
    ALTER TABLE competition_entry_participants
      ADD CONSTRAINT competition_entry_participant_confirmation CHECK (
        (confirmation_status='pending' AND confirmed_by IS NULL AND confirmed_at IS NULL) OR
        (confirmation_status='confirmed' AND confirmed_by=user_id AND confirmed_at IS NOT NULL) OR
        (confirmation_status='withdrawn' AND confirmed_by=user_id AND confirmed_at IS NOT NULL)
      );
    CREATE UNIQUE INDEX competition_entry_one_event_per_player
      ON competition_entry_participants(tournament_event_id,user_id) WHERE tournament_event_id IS NOT NULL;
    CREATE INDEX competition_entry_participants_pending_event
      ON competition_entry_participants(user_id,confirmation_status,tournament_event_id)
      WHERE tournament_event_id IS NOT NULL;

    CREATE FUNCTION breakdish_validate_tournament_entry_participant() RETURNS trigger LANGUAGE plpgsql AS $$
    DECLARE entry_row competition_entries%ROWTYPE;
            actor_id text;
    BEGIN
      actor_id := nullif(current_setting('breakdish.actor_user_id', true), '');
      SELECT * INTO entry_row FROM competition_entries WHERE id=NEW.entry_id FOR KEY SHARE;
      IF entry_row.tournament_event_id IS NULL THEN
        IF NEW.tournament_event_id IS NOT NULL THEN
          RAISE EXCEPTION 'The participant event does not match its entry.'
            USING ERRCODE='23514', CONSTRAINT='tournament_entry_participant_scope';
        END IF;
        RETURN NEW;
      END IF;
      IF NEW.tournament_event_id IS DISTINCT FROM entry_row.tournament_event_id OR entry_row.event_entry_type='teams' THEN
        RAISE EXCEPTION 'Event participants must match a Singles or Doubles entry.'
          USING ERRCODE='23514', CONSTRAINT='tournament_entry_participant_scope';
      END IF;
      IF actor_id IS NULL THEN
        RAISE EXCEPTION 'Event participant changes require an authenticated actor.'
          USING ERRCODE='23514', CONSTRAINT='tournament_entry_participant_actor';
      END IF;
      IF TG_OP='INSERT' AND (NEW.confirmation_status='confirmed' AND (NEW.user_id<>actor_id OR NEW.confirmed_by<>actor_id)) THEN
        RAISE EXCEPTION 'A player may confirm only their own event participation.'
          USING ERRCODE='23514', CONSTRAINT='tournament_entry_self_confirmation';
      END IF;
      IF TG_OP='UPDATE' AND NEW.confirmation_status IS DISTINCT FROM OLD.confirmation_status THEN
        IF NOT (OLD.confirmation_status='pending' AND NEW.confirmation_status='confirmed'
          AND NEW.user_id=actor_id AND NEW.confirmed_by=actor_id AND NEW.confirmed_at IS NOT NULL) AND
           NOT (NEW.confirmation_status='withdrawn' AND NEW.user_id=actor_id
          AND NEW.confirmed_by=actor_id AND NEW.confirmed_at IS NOT NULL) THEN
          RAISE EXCEPTION 'Only the invited player may confirm or withdraw their event participation.'
            USING ERRCODE='23514', CONSTRAINT='tournament_entry_self_confirmation';
        END IF;
      END IF;
      IF TG_OP='UPDATE' AND (
        NEW.entry_id IS DISTINCT FROM OLD.entry_id OR NEW.user_id IS DISTINCT FROM OLD.user_id OR
        NEW.tournament_event_id IS DISTINCT FROM OLD.tournament_event_id OR NEW.added_by IS DISTINCT FROM OLD.added_by OR
        NEW.added_at IS DISTINCT FROM OLD.added_at
      ) THEN
        RAISE EXCEPTION 'Event participant identity is immutable.'
          USING ERRCODE='55000', CONSTRAINT='tournament_entry_participant_immutable';
      END IF;
      RETURN NEW;
    END;
    $$;
    CREATE TRIGGER competition_entry_participants_tournament_validate
      BEFORE INSERT OR UPDATE ON competition_entry_participants
      FOR EACH ROW EXECUTE FUNCTION breakdish_validate_tournament_entry_participant();

    CREATE OR REPLACE FUNCTION breakdish_entry_status_history() RETURNS trigger AS $$
    DECLARE actor_id text;
            event_key uuid;
            allowed boolean := false;
    BEGIN
      actor_id := coalesce(nullif(current_setting('breakdish.actor_user_id', true), ''), NEW.created_by);
      event_key := coalesce(NEW.tournament_event_id, OLD.tournament_event_id);
      IF TG_OP = 'INSERT' THEN
        INSERT INTO competition_entry_events(entry_id, old_status, new_status, actor_user_id)
          VALUES(NEW.id, NULL, NEW.status, actor_id);
      ELSIF NEW.status IS DISTINCT FROM OLD.status THEN
        IF event_key IS NOT NULL THEN
          allowed := breakdish_event_has_permission(event_key, actor_id, 'manage_entries') OR
            (NEW.status='withdrawn' AND actor_id=NEW.created_by);
          IF NOT allowed OR NOT (
            (OLD.status='pending' AND NEW.status IN ('approved','rejected','withdrawn','waitlisted')) OR
            (OLD.status='waitlisted' AND NEW.status IN ('approved','rejected','withdrawn')) OR
            (OLD.status='payment_confirmed' AND NEW.status IN ('approved','rejected','withdrawn')) OR
            (OLD.status='approved' AND NEW.status='withdrawn')
          ) THEN
            RAISE EXCEPTION 'Invalid or unauthorised event entry status transition.'
              USING ERRCODE='23514', CONSTRAINT='tournament_entry_status_transition';
          END IF;
        ELSE
          IF NOT (
            (OLD.status='pending' AND NEW.status IN ('payment_confirmed','rejected','withdrawn')) OR
            (OLD.status='payment_confirmed' AND NEW.status IN ('approved','rejected','withdrawn')) OR
            (OLD.status='approved' AND NEW.status='withdrawn')
          ) THEN RAISE EXCEPTION 'Invalid competition entry status transition.' USING ERRCODE='23514'; END IF;
        END IF;
        IF nullif(current_setting('breakdish.actor_user_id', true), '') IS NULL THEN
          RAISE EXCEPTION 'Entry status changes require an authenticated actor.' USING ERRCODE='23514';
        END IF;
        INSERT INTO competition_entry_events(entry_id, old_status, new_status, actor_user_id)
          VALUES(NEW.id, OLD.status, NEW.status, actor_id);
      END IF;
      RETURN NEW;
    END;
    $$ LANGUAGE plpgsql;

    CREATE TRIGGER competition_entry_participants_no_delete
      BEFORE DELETE ON competition_entry_participants
      FOR EACH ROW EXECUTE FUNCTION breakdish_tournament_audit_append_only();
    CREATE FUNCTION breakdish_audit_tournament_entry_participant() RETURNS trigger LANGUAGE plpgsql AS $$
    DECLARE actor_id text;
    BEGIN
      actor_id := nullif(current_setting('breakdish.actor_user_id', true), '');
      INSERT INTO tournament_event_audit(event_id,actor_user_id,action,entity_type,entity_id,details)
        VALUES(NEW.tournament_event_id,actor_id,
          CASE WHEN TG_OP='INSERT' THEN 'participant_added' ELSE 'participant_confirmation_changed' END,
          'entry',NEW.entry_id,jsonb_build_object('confirmationStatus',NEW.confirmation_status));
      RETURN NEW;
    END;
    $$;
    CREATE TRIGGER competition_entry_participants_audit
      AFTER INSERT OR UPDATE OF confirmation_status ON competition_entry_participants
      FOR EACH ROW WHEN (NEW.tournament_event_id IS NOT NULL)
      EXECUTE FUNCTION breakdish_audit_tournament_entry_participant();

    CREATE TABLE tournament_event_draws (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      event_id uuid NOT NULL REFERENCES tournament_events(id) ON DELETE RESTRICT,
      version integer NOT NULL CHECK (version > 0),
      selection_mode varchar(8) NOT NULL CHECK (selection_mode IN ('random','manual')),
      competition_format varchar(32) NOT NULL CHECK (competition_format IN (
        'single_elimination','round_robin','double_round_robin'
      )),
      plate_enabled boolean NOT NULL DEFAULT false,
      plate_qualifying_round smallint,
      status varchar(10) NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','confirmed')),
      confirmed_by text REFERENCES "user"(id) ON DELETE RESTRICT,
      confirmed_at timestamptz,
      supersedes_draw_id uuid,
      supersede_reason varchar(1000),
      created_by text NOT NULL REFERENCES "user"(id) ON DELETE RESTRICT,
      created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
      UNIQUE (event_id,version), UNIQUE (id,event_id),
      FOREIGN KEY (supersedes_draw_id,event_id) REFERENCES tournament_event_draws(id,event_id) ON DELETE RESTRICT,
      CHECK ((status='draft' AND confirmed_by IS NULL AND confirmed_at IS NULL) OR
        (status='confirmed' AND confirmed_by IS NOT NULL AND confirmed_at IS NOT NULL)),
      CHECK ((supersedes_draw_id IS NULL AND supersede_reason IS NULL) OR
        (supersedes_draw_id IS NOT NULL AND supersede_reason IS NOT NULL AND length(trim(supersede_reason))>0)),
      CHECK ((plate_enabled AND plate_qualifying_round BETWEEN 1 AND 3) OR
        (NOT plate_enabled AND plate_qualifying_round IS NULL))
    );
    CREATE TABLE tournament_event_draw_entries (
      draw_id uuid NOT NULL REFERENCES tournament_event_draws(id) ON DELETE RESTRICT,
      entry_id uuid NOT NULL REFERENCES competition_entries(id) ON DELETE RESTRICT,
      draw_kind varchar(8) NOT NULL DEFAULT 'main' CHECK (draw_kind IN ('main','plate')),
      position integer NOT NULL CHECK (position > 0),
      origin_fixture_id uuid,
      origin_round smallint CHECK (origin_round IS NULL OR origin_round > 0),
      added_by text NOT NULL REFERENCES "user"(id) ON DELETE RESTRICT,
      PRIMARY KEY (draw_id,entry_id,draw_kind), UNIQUE (draw_id,draw_kind,position),
      CHECK ((draw_kind='main' AND origin_fixture_id IS NULL AND origin_round IS NULL) OR
        (draw_kind='plate' AND origin_fixture_id IS NOT NULL AND origin_round IS NOT NULL))
    );
    CREATE TABLE tournament_event_draw_fixtures (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      draw_id uuid NOT NULL REFERENCES tournament_event_draws(id) ON DELETE RESTRICT,
      draw_kind varchar(8) NOT NULL DEFAULT 'main' CHECK (draw_kind IN ('main','plate')),
      stage varchar(16) NOT NULL DEFAULT 'knockout' CHECK (stage IN ('knockout','round_robin','group')),
      group_label varchar(32),
      round_number smallint NOT NULL CHECK (round_number > 0),
      fixture_number integer NOT NULL CHECK (fixture_number > 0),
      side_one_entry_id uuid REFERENCES competition_entries(id) ON DELETE RESTRICT,
      side_two_entry_id uuid REFERENCES competition_entries(id) ON DELETE RESTRICT,
      side_one_source_fixture_id uuid,
      side_one_source_outcome varchar(8) CHECK (side_one_source_outcome IS NULL OR side_one_source_outcome IN ('winner','loser')),
      side_two_source_fixture_id uuid,
      side_two_source_outcome varchar(8) CHECK (side_two_source_outcome IS NULL OR side_two_source_outcome IN ('winner','loser')),
      match_id uuid UNIQUE REFERENCES matches(id) ON DELETE RESTRICT,
      scheduled_at timestamptz,
      created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
      UNIQUE (id,draw_id), UNIQUE (draw_id,draw_kind,round_number,fixture_number),
      FOREIGN KEY (side_one_source_fixture_id,draw_id) REFERENCES tournament_event_draw_fixtures(id,draw_id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,
      FOREIGN KEY (side_two_source_fixture_id,draw_id) REFERENCES tournament_event_draw_fixtures(id,draw_id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,
      CHECK ((side_one_entry_id IS NULL) OR (side_one_source_fixture_id IS NULL)),
      CHECK ((side_one_source_fixture_id IS NULL) = (side_one_source_outcome IS NULL)),
      CHECK ((side_two_entry_id IS NULL) OR (side_two_source_fixture_id IS NULL)),
      CHECK ((side_two_source_fixture_id IS NULL) = (side_two_source_outcome IS NULL)),
      CHECK (group_label IS NULL OR stage='group'),
      CHECK (side_one_entry_id IS NULL OR side_two_entry_id IS NULL OR side_one_entry_id <> side_two_entry_id)
    );
    ALTER TABLE tournament_event_draw_entries ADD CONSTRAINT tournament_event_draw_entry_origin_fixture
      FOREIGN KEY (origin_fixture_id,draw_id) REFERENCES tournament_event_draw_fixtures(id,draw_id) ON DELETE RESTRICT;
    CREATE TABLE tournament_event_draw_events (
      id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      draw_id uuid NOT NULL REFERENCES tournament_event_draws(id) ON DELETE RESTRICT,
      event_type varchar(16) NOT NULL CHECK (event_type IN ('created','confirmed','superseded','corrected')),
      actor_user_id text NOT NULL REFERENCES "user"(id) ON DELETE RESTRICT,
      reason varchar(1000),
      occurred_at timestamptz NOT NULL DEFAULT clock_timestamp()
    );
    CREATE INDEX tournament_event_draws_history ON tournament_event_draws(event_id,version DESC);
    CREATE FUNCTION breakdish_validate_tournament_event_draw() RETURNS trigger LANGUAGE plpgsql AS $$
    DECLARE actor_id text;
            approved_count integer;
            placed_count integer;
            fixture_count integer;
    BEGIN
      actor_id := nullif(current_setting('breakdish.actor_user_id', true), '');
      IF TG_OP='DELETE' THEN
        RAISE EXCEPTION 'Event draw versions are retained as immutable history.' USING ERRCODE='55000', CONSTRAINT='tournament_event_draw_immutable';
      END IF;
      IF TG_OP='INSERT' THEN
        IF actor_id IS NULL OR NEW.created_by IS DISTINCT FROM actor_id OR NEW.status<>'draft' OR
           NEW.confirmed_by IS NOT NULL OR NEW.confirmed_at IS NOT NULL OR
           NOT breakdish_event_has_permission(NEW.event_id,actor_id,'manage_draw') OR
           NOT EXISTS (SELECT 1 FROM tournament_events e WHERE e.id=NEW.event_id AND e.registration_status='closed' AND e.status NOT IN ('completed','cancelled')) THEN
          RAISE EXCEPTION 'A draft draw requires closed registration and event-scoped draw permission.'
            USING ERRCODE='23514', CONSTRAINT='tournament_event_draw_create_permission';
        END IF;
        IF NEW.supersedes_draw_id IS NOT NULL AND NOT EXISTS (
          SELECT 1 FROM tournament_event_draws d WHERE d.id=NEW.supersedes_draw_id AND d.event_id=NEW.event_id AND d.status='confirmed'
        ) THEN
          RAISE EXCEPTION 'A replacement draw must reference a confirmed version from this event.'
            USING ERRCODE='23514', CONSTRAINT='tournament_event_draw_supersedes_scope';
        END IF;
        RETURN NEW;
      END IF;
      IF OLD.status<>'draft' OR NEW.status<>'confirmed' OR actor_id IS NULL OR NEW.confirmed_by IS DISTINCT FROM actor_id OR NEW.confirmed_at IS NULL OR
         NEW.id IS DISTINCT FROM OLD.id OR NEW.event_id IS DISTINCT FROM OLD.event_id OR NEW.version IS DISTINCT FROM OLD.version OR
         NEW.selection_mode IS DISTINCT FROM OLD.selection_mode OR NEW.competition_format IS DISTINCT FROM OLD.competition_format OR
         NEW.plate_enabled IS DISTINCT FROM OLD.plate_enabled OR NEW.plate_qualifying_round IS DISTINCT FROM OLD.plate_qualifying_round OR
         NEW.supersedes_draw_id IS DISTINCT FROM OLD.supersedes_draw_id OR NEW.supersede_reason IS DISTINCT FROM OLD.supersede_reason OR
         NEW.created_by IS DISTINCT FROM OLD.created_by OR NEW.created_at IS DISTINCT FROM OLD.created_at OR
         NOT breakdish_event_has_permission(OLD.event_id,actor_id,'manage_draw') THEN
        RAISE EXCEPTION 'Only an authorised organiser may confirm an unchanged draft draw.'
          USING ERRCODE='23514', CONSTRAINT='tournament_event_draw_confirmation';
      END IF;
      SELECT count(*)::integer INTO approved_count FROM competition_entries
        WHERE tournament_event_id=OLD.event_id AND status='approved';
      SELECT count(DISTINCT entry_id)::integer INTO placed_count FROM tournament_event_draw_entries WHERE draw_id=OLD.id AND draw_kind='main';
      SELECT count(*)::integer INTO fixture_count FROM tournament_event_draw_fixtures WHERE draw_id=OLD.id AND draw_kind='main';
      IF approved_count<2 OR placed_count<>approved_count OR fixture_count<1 OR
         (SELECT min(position) FROM tournament_event_draw_entries WHERE draw_id=OLD.id AND draw_kind='main')<>1 OR
         (SELECT max(position) FROM tournament_event_draw_entries WHERE draw_id=OLD.id AND draw_kind='main')<>placed_count THEN
        RAISE EXCEPTION 'A confirmed main draw must include every approved entrant exactly once.'
          USING ERRCODE='23514', CONSTRAINT='tournament_event_draw_complete';
      END IF;
      RETURN NEW;
    END;
    $$;
    CREATE TRIGGER tournament_event_draws_validate BEFORE INSERT OR UPDATE OR DELETE ON tournament_event_draws
      FOR EACH ROW EXECUTE FUNCTION breakdish_validate_tournament_event_draw();
    CREATE FUNCTION breakdish_audit_tournament_event_draw() RETURNS trigger LANGUAGE plpgsql AS $$
    DECLARE actor_id text;
    BEGIN
      actor_id := nullif(current_setting('breakdish.actor_user_id', true), '');
      IF TG_OP='INSERT' THEN
        INSERT INTO tournament_event_draw_events(draw_id,event_type,actor_user_id) VALUES(NEW.id,'created',actor_id);
        INSERT INTO tournament_event_audit(event_id,actor_user_id,action,entity_type,entity_id)
          VALUES(NEW.event_id,actor_id,'draw_created','draw',NEW.id);
      ELSE
        INSERT INTO tournament_event_draw_events(draw_id,event_type,actor_user_id) VALUES(NEW.id,'confirmed',actor_id);
        INSERT INTO tournament_event_audit(event_id,actor_user_id,action,entity_type,entity_id)
          VALUES(NEW.event_id,actor_id,'draw_confirmed','draw',NEW.id);
        IF NEW.supersedes_draw_id IS NOT NULL THEN
          INSERT INTO tournament_event_draw_events(draw_id,event_type,actor_user_id,reason)
            VALUES(NEW.supersedes_draw_id,'superseded',actor_id,NEW.supersede_reason);
        END IF;
      END IF;
      RETURN NEW;
    END;
    $$;
    CREATE TRIGGER tournament_event_draws_audit AFTER INSERT OR UPDATE ON tournament_event_draws
      FOR EACH ROW EXECUTE FUNCTION breakdish_audit_tournament_event_draw();
    CREATE TRIGGER tournament_event_draws_no_truncate BEFORE TRUNCATE ON tournament_event_draws
      FOR EACH STATEMENT EXECUTE FUNCTION breakdish_tournament_audit_append_only();
    CREATE FUNCTION breakdish_immutable_tournament_history() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      RAISE EXCEPTION 'Tournament draw and event history is append-only; create a new version.' USING ERRCODE='55000';
    END;
    $$;
    CREATE TRIGGER tournament_event_draw_entries_immutable BEFORE UPDATE OR DELETE ON tournament_event_draw_entries
      FOR EACH ROW EXECUTE FUNCTION breakdish_immutable_tournament_history();
    CREATE TRIGGER tournament_event_draw_entries_no_truncate BEFORE TRUNCATE ON tournament_event_draw_entries
      FOR EACH STATEMENT EXECUTE FUNCTION breakdish_tournament_audit_append_only();
    CREATE TRIGGER tournament_event_draw_fixtures_immutable BEFORE UPDATE OR DELETE ON tournament_event_draw_fixtures
      FOR EACH ROW EXECUTE FUNCTION breakdish_immutable_tournament_history();
    CREATE TRIGGER tournament_event_draw_fixtures_no_truncate BEFORE TRUNCATE ON tournament_event_draw_fixtures
      FOR EACH STATEMENT EXECUTE FUNCTION breakdish_tournament_audit_append_only();
    CREATE TRIGGER tournament_event_draw_events_immutable BEFORE UPDATE OR DELETE ON tournament_event_draw_events
      FOR EACH ROW EXECUTE FUNCTION breakdish_tournament_audit_append_only();
    CREATE TRIGGER tournament_event_draw_events_no_truncate BEFORE TRUNCATE ON tournament_event_draw_events
      FOR EACH STATEMENT EXECUTE FUNCTION breakdish_tournament_audit_append_only();

    CREATE TABLE venues (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      name varchar(160) NOT NULL CHECK (length(trim(name)) > 0),
      address_lines jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(address_lines)='array'),
      town varchar(120), postcode varchar(16),
      verification_status varchar(16) NOT NULL DEFAULT 'pending'
        CHECK (verification_status IN ('pending','verified','rejected')),
      source_details jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(source_details)='object'),
      submitted_by text NOT NULL REFERENCES "user"(id) ON DELETE RESTRICT,
      created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
      verified_by text REFERENCES "user"(id) ON DELETE RESTRICT,
      verified_at timestamptz,
      CHECK ((verification_status='verified') = (verified_by IS NOT NULL AND verified_at IS NOT NULL))
    );
    CREATE TABLE venue_tables (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      venue_id uuid NOT NULL REFERENCES venues(id) ON DELETE RESTRICT,
      table_number integer NOT NULL CHECK (table_number > 0),
      table_type varchar(24),
      active boolean NOT NULL DEFAULT true,
      created_by text NOT NULL REFERENCES "user"(id) ON DELETE RESTRICT,
      created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
      UNIQUE (venue_id,table_number), UNIQUE (id,venue_id)
    );
    CREATE TABLE venue_table_events (
      id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      venue_table_id uuid NOT NULL REFERENCES venue_tables(id) ON DELETE RESTRICT,
      actor_user_id text NOT NULL REFERENCES "user"(id) ON DELETE RESTRICT,
      action varchar(16) NOT NULL CHECK (action IN ('added','deactivated')),
      reason varchar(1000) NOT NULL CHECK (length(trim(reason))>0),
      occurred_at timestamptz NOT NULL DEFAULT clock_timestamp()
    );
    CREATE TABLE venue_verification_events (
      id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      venue_id uuid NOT NULL REFERENCES venues(id) ON DELETE RESTRICT,
      old_status varchar(16), new_status varchar(16) NOT NULL,
      actor_user_id text NOT NULL REFERENCES "user"(id) ON DELETE RESTRICT,
      reason varchar(1000) NOT NULL CHECK (length(trim(reason)) > 0),
      occurred_at timestamptz NOT NULL DEFAULT clock_timestamp()
    );
    CREATE TABLE tournament_event_venues (
      event_id uuid NOT NULL REFERENCES tournament_events(id) ON DELETE RESTRICT,
      venue_id uuid NOT NULL REFERENCES venues(id) ON DELETE RESTRICT,
      added_by text NOT NULL REFERENCES "user"(id) ON DELETE RESTRICT,
      added_at timestamptz NOT NULL DEFAULT clock_timestamp(),
      PRIMARY KEY (event_id,venue_id)
    );
    CREATE FUNCTION breakdish_guard_venue() RETURNS trigger LANGUAGE plpgsql AS $$
    DECLARE actor_id text;
    BEGIN
      actor_id := nullif(current_setting('breakdish.actor_user_id',true),'');
      IF TG_OP='DELETE' THEN
        RAISE EXCEPTION 'Venue records are retained as historical source records.' USING ERRCODE='55000', CONSTRAINT='venue_immutable';
      ELSIF TG_OP='INSERT' THEN
        IF actor_id IS NULL OR NEW.submitted_by IS DISTINCT FROM actor_id OR NEW.verification_status<>'pending'
          OR NEW.verified_by IS NOT NULL OR NEW.verified_at IS NOT NULL THEN
          RAISE EXCEPTION 'Venue suggestions must be submitted as pending by the signed-in account.'
            USING ERRCODE='23514', CONSTRAINT='venue_submission_scope';
        END IF;
      ELSE
        IF NEW.id IS DISTINCT FROM OLD.id OR NEW.name IS DISTINCT FROM OLD.name OR NEW.address_lines IS DISTINCT FROM OLD.address_lines
          OR NEW.town IS DISTINCT FROM OLD.town OR NEW.postcode IS DISTINCT FROM OLD.postcode OR
          NEW.source_details IS DISTINCT FROM OLD.source_details OR NEW.submitted_by IS DISTINCT FROM OLD.submitted_by OR
          NEW.created_at IS DISTINCT FROM OLD.created_at OR OLD.verification_status<>'pending' OR
          NEW.verification_status NOT IN ('verified','rejected') OR actor_id IS NULL OR
          NOT EXISTS (SELECT 1 FROM platform_roles WHERE user_id=actor_id AND role='super_admin') OR
          (NEW.verification_status='verified' AND (NEW.verified_by IS DISTINCT FROM actor_id OR NEW.verified_at IS NULL)) OR
          (NEW.verification_status='rejected' AND (NEW.verified_by IS NOT NULL OR NEW.verified_at IS NOT NULL)) THEN
          RAISE EXCEPTION 'Only a Super Admin can make an audited decision on an unchanged pending venue suggestion.'
            USING ERRCODE='23514', CONSTRAINT='venue_verification_authority';
        END IF;
      END IF;
      RETURN NEW;
    END;
    $$;
    CREATE TRIGGER venues_guard BEFORE INSERT OR UPDATE OR DELETE ON venues
      FOR EACH ROW EXECUTE FUNCTION breakdish_guard_venue();
    CREATE TRIGGER venues_no_truncate BEFORE TRUNCATE ON venues
      FOR EACH STATEMENT EXECUTE FUNCTION breakdish_tournament_audit_append_only();
    CREATE FUNCTION breakdish_audit_venue_verification() RETURNS trigger LANGUAGE plpgsql AS $$
    DECLARE actor_id text;
            reason_text text;
    BEGIN
      actor_id := nullif(current_setting('breakdish.actor_user_id',true),'');
      reason_text := nullif(current_setting('breakdish.venue_verification_reason',true),'');
      INSERT INTO venue_verification_events(venue_id,old_status,new_status,actor_user_id,reason)
        VALUES(NEW.id,CASE WHEN TG_OP='INSERT' THEN NULL ELSE OLD.verification_status END,
          NEW.verification_status,actor_id,coalesce(reason_text,'Venue suggestion submitted for verification.'));
      RETURN NEW;
    END;
    $$;
    CREATE TRIGGER venues_audit AFTER INSERT OR UPDATE OF verification_status ON venues
      FOR EACH ROW EXECUTE FUNCTION breakdish_audit_venue_verification();
    CREATE TRIGGER venue_verification_events_immutable BEFORE UPDATE OR DELETE ON venue_verification_events
      FOR EACH ROW EXECUTE FUNCTION breakdish_tournament_audit_append_only();
    CREATE TRIGGER venue_verification_events_no_truncate BEFORE TRUNCATE ON venue_verification_events
      FOR EACH STATEMENT EXECUTE FUNCTION breakdish_tournament_audit_append_only();
    CREATE FUNCTION breakdish_guard_venue_table() RETURNS trigger LANGUAGE plpgsql AS $$
    DECLARE actor_id text;
    BEGIN
      actor_id := nullif(current_setting('breakdish.actor_user_id',true),'');
      IF TG_OP='DELETE' THEN
        RAISE EXCEPTION 'Venue table history is retained; deactivate a table instead.' USING ERRCODE='55000', CONSTRAINT='venue_table_immutable';
      END IF;
      IF actor_id IS NULL OR NOT EXISTS (SELECT 1 FROM platform_roles WHERE user_id=actor_id AND role='super_admin') THEN
        RAISE EXCEPTION 'Venue table inventory requires a Super Admin.' USING ERRCODE='23514', CONSTRAINT='venue_table_authority';
      END IF;
      IF TG_OP='INSERT' THEN
        IF NEW.created_by IS DISTINCT FROM actor_id OR NOT EXISTS (SELECT 1 FROM venues WHERE id=NEW.venue_id AND verification_status='verified') THEN
          RAISE EXCEPTION 'Only verified venues can receive an authorised table inventory.' USING ERRCODE='23514', CONSTRAINT='venue_table_scope';
        END IF;
      ELSIF OLD.active IS NOT TRUE OR NEW.active IS NOT FALSE OR NEW.id IS DISTINCT FROM OLD.id OR
        NEW.venue_id IS DISTINCT FROM OLD.venue_id OR NEW.table_number IS DISTINCT FROM OLD.table_number OR
        NEW.table_type IS DISTINCT FROM OLD.table_type OR NEW.created_by IS DISTINCT FROM OLD.created_by OR
        NEW.created_at IS DISTINCT FROM OLD.created_at THEN
        RAISE EXCEPTION 'A venue table can only be deactivated; corrections require a new table record.'
          USING ERRCODE='55000', CONSTRAINT='venue_table_immutable';
      END IF;
      RETURN NEW;
    END;
    $$;
    CREATE TRIGGER venue_tables_guard BEFORE INSERT OR UPDATE OR DELETE ON venue_tables
      FOR EACH ROW EXECUTE FUNCTION breakdish_guard_venue_table();
    CREATE TRIGGER venue_tables_no_truncate BEFORE TRUNCATE ON venue_tables
      FOR EACH STATEMENT EXECUTE FUNCTION breakdish_tournament_audit_append_only();
    CREATE FUNCTION breakdish_audit_venue_table() RETURNS trigger LANGUAGE plpgsql AS $$
    DECLARE actor_id text;
            reason_text text;
    BEGIN
      actor_id := nullif(current_setting('breakdish.actor_user_id',true),'');
      reason_text := nullif(current_setting('breakdish.venue_table_reason',true),'');
      INSERT INTO venue_table_events(venue_table_id,actor_user_id,action,reason)
        VALUES(NEW.id,actor_id,CASE WHEN TG_OP='INSERT' THEN 'added' ELSE 'deactivated' END,
          coalesce(reason_text,CASE WHEN TG_OP='INSERT' THEN 'Table inventory recorded.' ELSE 'Table deactivated.' END));
      RETURN NEW;
    END;
    $$;
    CREATE TRIGGER venue_tables_audit AFTER INSERT OR UPDATE OF active ON venue_tables
      FOR EACH ROW EXECUTE FUNCTION breakdish_audit_venue_table();
    CREATE TRIGGER venue_table_events_immutable BEFORE UPDATE OR DELETE ON venue_table_events
      FOR EACH ROW EXECUTE FUNCTION breakdish_tournament_audit_append_only();
    CREATE TRIGGER venue_table_events_no_truncate BEFORE TRUNCATE ON venue_table_events
      FOR EACH STATEMENT EXECUTE FUNCTION breakdish_tournament_audit_append_only();
    CREATE FUNCTION breakdish_guard_event_venue() RETURNS trigger LANGUAGE plpgsql AS $$
    DECLARE actor_id text;
    BEGIN
      actor_id := nullif(current_setting('breakdish.actor_user_id',true),'');
      IF TG_OP<>'INSERT' OR NEW.added_by IS DISTINCT FROM actor_id OR actor_id IS NULL OR
         NOT breakdish_event_has_permission(NEW.event_id,actor_id,'manage_tables') OR
         NOT EXISTS (SELECT 1 FROM venues WHERE id=NEW.venue_id AND verification_status='verified') THEN
        RAISE EXCEPTION 'Only a verified venue can be linked by an authorised event table manager.'
          USING ERRCODE='23514', CONSTRAINT='tournament_event_venue_permission';
      END IF;
      RETURN NEW;
    END;
    $$;
    CREATE TRIGGER tournament_event_venues_guard BEFORE INSERT OR UPDATE OR DELETE ON tournament_event_venues
      FOR EACH ROW EXECUTE FUNCTION breakdish_guard_event_venue();
    CREATE TRIGGER tournament_event_venues_no_truncate BEFORE TRUNCATE ON tournament_event_venues
      FOR EACH STATEMENT EXECUTE FUNCTION breakdish_tournament_audit_append_only();
    CREATE FUNCTION breakdish_audit_event_venue() RETURNS trigger LANGUAGE plpgsql AS $$
    DECLARE actor_id text;
    BEGIN
      actor_id := nullif(current_setting('breakdish.actor_user_id',true),'');
      INSERT INTO tournament_event_audit(event_id,actor_user_id,action,entity_type,details)
        VALUES(NEW.event_id,actor_id,'event_venue_added','venue',jsonb_build_object('venueId',NEW.venue_id));
      RETURN NEW;
    END;
    $$;
    CREATE TRIGGER tournament_event_venues_audit AFTER INSERT ON tournament_event_venues
      FOR EACH ROW EXECUTE FUNCTION breakdish_audit_event_venue();
    CREATE TABLE tournament_table_assignments (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      event_id uuid NOT NULL REFERENCES tournament_events(id) ON DELETE RESTRICT,
      match_id uuid NOT NULL REFERENCES matches(id) ON DELETE RESTRICT,
      venue_id uuid NOT NULL REFERENCES venues(id) ON DELETE RESTRICT,
      venue_table_id uuid NOT NULL,
      starts_at timestamptz NOT NULL,
      ends_at timestamptz NOT NULL,
      status varchar(12) NOT NULL DEFAULT 'reserved' CHECK (status IN ('reserved','released')),
      assigned_by text NOT NULL REFERENCES "user"(id) ON DELETE RESTRICT,
      assigned_at timestamptz NOT NULL DEFAULT clock_timestamp(),
      released_by text REFERENCES "user"(id) ON DELETE RESTRICT,
      released_at timestamptz,
      release_reason varchar(500),
      FOREIGN KEY (venue_table_id,venue_id) REFERENCES venue_tables(id,venue_id) ON DELETE RESTRICT,
      CHECK (ends_at > starts_at),
      CHECK ((status='reserved' AND released_at IS NULL AND released_by IS NULL AND release_reason IS NULL) OR
        (status='released' AND released_at IS NOT NULL AND released_by IS NOT NULL AND release_reason IS NOT NULL AND length(trim(release_reason))>0))
    );
    CREATE INDEX tournament_table_assignments_schedule
      ON tournament_table_assignments(venue_table_id,starts_at,ends_at) WHERE status='reserved';
    CREATE UNIQUE INDEX tournament_table_assignments_one_active_fixture
      ON tournament_table_assignments(match_id) WHERE status='reserved';

    CREATE FUNCTION breakdish_validate_tournament_table_assignment() RETURNS trigger LANGUAGE plpgsql AS $$
    DECLARE actor_id text;
            match_event uuid;
            match_status text;
            match_scheduled_at timestamptz;
    BEGIN
      IF TG_OP='DELETE' THEN
        RAISE EXCEPTION 'Table assignments are retained as event history.' USING ERRCODE='55000', CONSTRAINT='tournament_table_assignment_immutable';
      END IF;
      actor_id := nullif(current_setting('breakdish.actor_user_id', true), '');
      IF actor_id IS NULL OR NOT breakdish_event_has_permission(NEW.event_id,actor_id,'manage_tables') THEN
        RAISE EXCEPTION 'Table assignment requires event-scoped table permission.'
          USING ERRCODE='23514', CONSTRAINT='tournament_table_permission';
      END IF;
      IF TG_OP='UPDATE' THEN
        IF OLD.status<>'reserved' OR NEW.status<>'released' OR NEW.released_by IS DISTINCT FROM actor_id OR
          NEW.event_id IS DISTINCT FROM OLD.event_id OR NEW.match_id IS DISTINCT FROM OLD.match_id OR
          NEW.venue_id IS DISTINCT FROM OLD.venue_id OR NEW.venue_table_id IS DISTINCT FROM OLD.venue_table_id OR
          NEW.starts_at IS DISTINCT FROM OLD.starts_at OR NEW.ends_at IS DISTINCT FROM OLD.ends_at OR
          NEW.assigned_by IS DISTINCT FROM OLD.assIGNED_BY OR NEW.assigned_at IS DISTINCT FROM OLD.assigned_at OR
          NEW.released_at IS NULL OR NEW.release_reason IS NULL OR length(trim(NEW.release_reason))<10 THEN
          RAISE EXCEPTION 'A table assignment can only be released once; create a new record for changes.'
            USING ERRCODE='55000', CONSTRAINT='tournament_table_assignment_immutable';
        END IF;
        -- A release retains all reserved identity and schedule fields, but may occur
        -- after the fixture has started or finished. Do not revalidate it as a new booking.
        RETURN NEW;
      END IF;
      IF NEW.assigned_by IS DISTINCT FROM actor_id THEN
        RAISE EXCEPTION 'Table assignments must be attributed to the authenticated organiser.'
          USING ERRCODE='23514', CONSTRAINT='tournament_table_actor';
      END IF;
      SELECT tournament_event_id,status,scheduled_at INTO match_event,match_status,match_scheduled_at
        FROM matches WHERE id=NEW.match_id FOR SHARE;
      IF match_event IS DISTINCT FROM NEW.event_id OR match_status IS DISTINCT FROM 'scheduled' OR
        match_scheduled_at IS NULL OR NEW.starts_at IS DISTINCT FROM match_scheduled_at OR NOT EXISTS (
        SELECT 1 FROM tournament_event_venues ev JOIN venues v ON v.id=ev.venue_id
        JOIN venue_tables t ON t.venue_id=v.id
        WHERE ev.event_id=NEW.event_id AND ev.venue_id=NEW.venue_id AND t.id=NEW.venue_table_id
          AND v.verification_status='verified' AND t.active
      ) THEN
        RAISE EXCEPTION 'The fixture, verified venue and active table must be linked to this event.'
          USING ERRCODE='23514', CONSTRAINT='tournament_table_scope';
      END IF;
      PERFORM 1 FROM venue_tables WHERE id=NEW.venue_table_id FOR UPDATE;
      IF NEW.status='reserved' AND EXISTS (
        SELECT 1 FROM tournament_table_assignments a
        WHERE a.venue_table_id=NEW.venue_table_id AND a.status='reserved'
          AND a.id IS DISTINCT FROM NEW.id AND a.starts_at < NEW.ends_at AND NEW.starts_at < a.ends_at
      ) THEN
        RAISE EXCEPTION 'The physical table is already reserved during this time.'
          USING ERRCODE='23514', CONSTRAINT='tournament_table_overlap';
      END IF;
      RETURN NEW;
    END;
    $$;
    CREATE TRIGGER tournament_table_assignments_validate
      BEFORE INSERT OR UPDATE OR DELETE ON tournament_table_assignments
      FOR EACH ROW EXECUTE FUNCTION breakdish_validate_tournament_table_assignment();
    CREATE FUNCTION breakdish_audit_tournament_table_assignment() RETURNS trigger LANGUAGE plpgsql AS $$
    DECLARE actor_id text;
            event_key uuid;
    BEGIN
      actor_id := nullif(current_setting('breakdish.actor_user_id', true), '');
      event_key := CASE WHEN TG_OP='INSERT' THEN NEW.event_id ELSE NEW.event_id END;
      INSERT INTO tournament_event_audit(event_id,actor_user_id,action,entity_type,entity_id,reason,details)
        VALUES(event_key,actor_id,CASE WHEN TG_OP='INSERT' THEN 'table_assigned' ELSE 'table_released' END,
          'table_assignment',NEW.id,CASE WHEN TG_OP='INSERT' THEN NULL ELSE NEW.release_reason END,
          jsonb_build_object('status',NEW.status));
      RETURN NEW;
    END;
    $$;
    CREATE TRIGGER tournament_table_assignments_audit AFTER INSERT OR UPDATE ON tournament_table_assignments
      FOR EACH ROW EXECUTE FUNCTION breakdish_audit_tournament_table_assignment();
    CREATE TRIGGER tournament_table_assignments_no_truncate BEFORE TRUNCATE ON tournament_table_assignments
      FOR EACH STATEMENT EXECUTE FUNCTION breakdish_tournament_audit_append_only();

    CREATE FUNCTION breakdish_validate_tournament_draw_entry() RETURNS trigger LANGUAGE plpgsql AS $$
    DECLARE draw_event uuid;
            draw_state text;
            actor_id text;
    BEGIN
      actor_id := nullif(current_setting('breakdish.actor_user_id', true), '');
      IF TG_OP<>'INSERT' THEN
        RAISE EXCEPTION 'Draw entries are immutable; create a new draw version.' USING ERRCODE='55000';
      END IF;
      SELECT event_id,status INTO draw_event,draw_state FROM tournament_event_draws WHERE id=NEW.draw_id FOR KEY SHARE;
      IF draw_event IS NULL OR NOT EXISTS (
        SELECT 1 FROM competition_entries WHERE id=NEW.entry_id AND tournament_event_id=draw_event
          AND status='approved' AND (event_entry_type<>'teams' OR event_team_id IS NOT NULL)
      ) OR draw_state<>'draft' OR actor_id IS NULL OR NEW.added_by IS DISTINCT FROM actor_id OR
        NOT breakdish_event_has_permission(draw_event,actor_id,'manage_draw') THEN
        RAISE EXCEPTION 'Only approved entrants from the same event may be placed in its draw.'
          USING ERRCODE='23514', CONSTRAINT='tournament_draw_entry_scope';
      END IF;
      RETURN NEW;
    END;
    $$;
    CREATE TRIGGER tournament_event_draw_entries_validate BEFORE INSERT ON tournament_event_draw_entries
      FOR EACH ROW EXECUTE FUNCTION breakdish_validate_tournament_draw_entry();
    CREATE FUNCTION breakdish_validate_tournament_draw_fixture() RETURNS trigger LANGUAGE plpgsql AS $$
    DECLARE draw_event uuid;
            draw_state text;
            actor_id text;
    BEGIN
      actor_id := nullif(current_setting('breakdish.actor_user_id', true), '');
      IF TG_OP<>'INSERT' THEN
        RAISE EXCEPTION 'Draw fixtures are immutable; create a new draw version.' USING ERRCODE='55000';
      END IF;
      SELECT event_id,status INTO draw_event,draw_state FROM tournament_event_draws WHERE id=NEW.draw_id FOR KEY SHARE;
      IF draw_event IS NULL OR
         (NEW.side_one_entry_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM tournament_event_draw_entries WHERE draw_id=NEW.draw_id AND entry_id=NEW.side_one_entry_id AND draw_kind=NEW.draw_kind)) OR
         (NEW.side_two_entry_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM tournament_event_draw_entries WHERE draw_id=NEW.draw_id AND entry_id=NEW.side_two_entry_id AND draw_kind=NEW.draw_kind)) OR
         (NEW.match_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM matches WHERE id=NEW.match_id AND tournament_event_id=draw_event)) THEN
        RAISE EXCEPTION 'Draw fixtures must reference entries and matches from the same event.'
          USING ERRCODE='23514', CONSTRAINT='tournament_draw_fixture_scope';
      END IF;
      IF draw_state<>'draft' OR actor_id IS NULL OR NOT breakdish_event_has_permission(draw_event,actor_id,'manage_draw') THEN
        RAISE EXCEPTION 'Draw fixtures can be added only to a draft under event-scoped draw permission.'
          USING ERRCODE='23514', CONSTRAINT='tournament_draw_fixture_permission';
      END IF;
      RETURN NEW;
    END;
    $$;
    CREATE TRIGGER tournament_event_draw_fixtures_validate BEFORE INSERT ON tournament_event_draw_fixtures
      FOR EACH ROW EXECUTE FUNCTION breakdish_validate_tournament_draw_fixture();
    CREATE FUNCTION breakdish_validate_tournament_draw_event() RETURNS trigger LANGUAGE plpgsql AS $$
    DECLARE event_key uuid;
            actor_id text;
    BEGIN
      actor_id := nullif(current_setting('breakdish.actor_user_id', true), '');
      SELECT event_id INTO event_key FROM tournament_event_draws WHERE id=NEW.draw_id;
      IF actor_id IS NULL OR NEW.actor_user_id IS DISTINCT FROM actor_id OR event_key IS NULL OR
         NOT breakdish_event_has_permission(event_key,actor_id,'manage_draw') OR
         (NEW.event_type='superseded' AND (NEW.reason IS NULL OR length(trim(NEW.reason))<10)) THEN
        RAISE EXCEPTION 'Draw history requires authorised event scope and a reason for supersession.'
          USING ERRCODE='23514', CONSTRAINT='tournament_draw_event_permission';
      END IF;
      RETURN NEW;
    END;
    $$;
    CREATE TRIGGER tournament_event_draw_events_validate BEFORE INSERT ON tournament_event_draw_events
      FOR EACH ROW EXECUTE FUNCTION breakdish_validate_tournament_draw_event();
  `);

  pgm.sql(`
    /* BREAK_DISH_MIGRATION_STEP: 015_acl_snapshot */
    CREATE TABLE public.breakdish_migration_015_acl_snapshot (
      singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
      api_role_oid oid,
      migration_role_oid oid NOT NULL,
      before_acl_state jsonb NOT NULL,
      after_acl_state jsonb
    );
    REVOKE ALL ON TABLE public.breakdish_migration_015_acl_snapshot FROM PUBLIC;
    DO $migration_015_acl$
    DECLARE
      configured_api_role oid;
      configured_api_role_is_superuser boolean;
      current_migration_role oid;
      initial_state jsonb;
    BEGIN
      current_migration_role := (SELECT oid FROM pg_roles WHERE rolname = current_user);
      ${apiRole ? `
      SELECT oid, rolsuper INTO configured_api_role, configured_api_role_is_superuser
        FROM pg_roles WHERE rolname = ${apiRoleLiteral};
      IF configured_api_role IS NULL THEN
        RAISE EXCEPTION 'Migration 015 API_DATABASE_ROLE does not exist.';
      END IF;
      IF configured_api_role = current_migration_role OR configured_api_role_is_superuser THEN
        RAISE EXCEPTION 'Migration 015 requires a distinct, non-superuser API_DATABASE_ROLE.';
      END IF;
      ` : ""}
      initial_state := ${ACL_STATE_SQL};
      IF jsonb_array_length(initial_state) <> ${EXPECTED_ACL_SNAPSHOT_ENTRIES} THEN
        RAISE EXCEPTION 'Migration 015 could not snapshot every existing permission target.';
      END IF;
      INSERT INTO public.breakdish_migration_015_acl_snapshot
        (singleton, api_role_oid, migration_role_oid, before_acl_state)
      VALUES (true, configured_api_role, current_migration_role, initial_state);
      IF configured_api_role IS NOT NULL AND (
        has_table_privilege(configured_api_role, 'public.breakdish_migration_015_acl_snapshot', 'SELECT') OR
        has_table_privilege(configured_api_role, 'public.breakdish_migration_015_acl_snapshot', 'INSERT') OR
        has_table_privilege(configured_api_role, 'public.breakdish_migration_015_acl_snapshot', 'UPDATE') OR
        has_table_privilege(configured_api_role, 'public.breakdish_migration_015_acl_snapshot', 'DELETE')
      ) THEN
        RAISE EXCEPTION 'Migration 015 ACL snapshot must remain inaccessible to the API_DATABASE_ROLE.';
      END IF;
    END;
    $migration_015_acl$;
  `);

  if (apiRoleIdentifier) {
    pgm.sql(`
      /* BREAK_DISH_MIGRATION_STEP: 015_api_grants */
      GRANT EXECUTE ON FUNCTION breakdish_event_has_permission(uuid,text,text) TO ${apiRoleIdentifier};
      GRANT SELECT (user_id,role) ON platform_roles TO ${apiRoleIdentifier};
      GRANT SELECT (id,name) ON "user" TO ${apiRoleIdentifier};
      GRANT SELECT (user_id,display_name) ON player_profiles TO ${apiRoleIdentifier};
      GRANT SELECT (id,team_id,user_id,ended_at) ON team_registrations TO ${apiRoleIdentifier};
      GRANT SELECT (id,tournament_event_id,status,scheduled_at) ON matches TO ${apiRoleIdentifier};
      GRANT SELECT, INSERT, UPDATE ON tournament_events, tournament_event_assignments,
        tournament_event_teams, tournament_event_team_members, tournament_event_draws, tournament_event_draw_entries,
        tournament_event_draw_fixtures, venues, venue_tables, tournament_event_venues,
        tournament_table_assignments, competition_entries, competition_entry_participants TO ${apiRoleIdentifier};
      GRANT SELECT, INSERT ON tournament_event_audit, competition_entry_events,
        tournament_event_draw_events, venue_table_events, venue_verification_events TO ${apiRoleIdentifier};
      GRANT USAGE, SELECT ON SEQUENCE tournament_event_audit_id_seq,
        tournament_event_draw_events_id_seq, venue_table_events_id_seq,
        venue_verification_events_id_seq TO ${apiRoleIdentifier};
    `);
  }

  pgm.sql(`
    /* BREAK_DISH_MIGRATION_STEP: 015_acl_verify */
    DO $migration_015_acl_verify$
    DECLARE
      saved_snapshot record;
      current_acl_state jsonb;
      current_object jsonb;
      prior_object jsonb;
      acl_item jsonb;
      matched_object_count integer := 0;
    BEGIN
      SELECT * INTO saved_snapshot
        FROM public.breakdish_migration_015_acl_snapshot WHERE singleton;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'Migration 015 privilege snapshot is missing after its grants.';
      END IF;
      current_acl_state := ${ACL_STATE_SQL};
      IF jsonb_array_length(current_acl_state) <> ${EXPECTED_ACL_SNAPSHOT_ENTRIES} THEN
        RAISE EXCEPTION 'Migration 015 could not verify every affected privilege target.';
      END IF;
      FOR current_object IN SELECT value FROM jsonb_array_elements(current_acl_state)
      LOOP
        SELECT value INTO prior_object
          FROM jsonb_array_elements(saved_snapshot.before_acl_state)
         WHERE value->>'kind'=current_object->>'kind'
           AND value->>'schemaName'=current_object->>'schemaName'
           AND value->>'relationName'=current_object->>'relationName'
           AND value->>'subId'=current_object->>'subId';
        IF prior_object IS NULL OR
           prior_object->>'objectOid' IS DISTINCT FROM current_object->>'objectOid' OR
           prior_object->>'ownerOid' IS DISTINCT FROM current_object->>'ownerOid' THEN
          RAISE EXCEPTION 'Migration 015 observed an unexpected permission-target identity change.';
        END IF;
        matched_object_count := matched_object_count + 1;
        FOR acl_item IN SELECT value FROM jsonb_array_elements(current_object->'acl')
        LOOP
          IF NOT EXISTS (
            SELECT 1 FROM jsonb_array_elements(prior_object->'acl') AS prior(value)
             WHERE prior.value=acl_item
          ) AND (
            saved_snapshot.api_role_oid IS NULL OR
            acl_item->>1 IS DISTINCT FROM saved_snapshot.api_role_oid::text OR
            (acl_item->>3)::boolean OR
            (current_object->>'kind'='column' AND acl_item->>2 IS DISTINCT FROM 'SELECT') OR
            (current_object->>'kind'='relation' AND acl_item->>2 NOT IN ('SELECT','INSERT','UPDATE'))
          ) THEN
            RAISE EXCEPTION 'Migration 015 observed an unrelated or over-privileged ACL change; transaction aborted.';
          END IF;
        END LOOP;
        FOR acl_item IN SELECT value FROM jsonb_array_elements(prior_object->'acl')
        LOOP
          IF NOT EXISTS (
            SELECT 1 FROM jsonb_array_elements(current_object->'acl') AS installed(value)
             WHERE installed.value=acl_item
          ) THEN
            RAISE EXCEPTION 'Migration 015 unexpectedly removed a pre-existing ACL entry; transaction aborted.';
          END IF;
        END LOOP;
      END LOOP;
      IF matched_object_count <> ${EXPECTED_ACL_SNAPSHOT_ENTRIES} THEN
        RAISE EXCEPTION 'Migration 015 permission-target snapshot is incomplete.';
      END IF;
      IF saved_snapshot.api_role_oid IS NOT NULL AND (
        has_table_privilege(saved_snapshot.api_role_oid, 'public.breakdish_migration_015_acl_snapshot', 'SELECT') OR
        has_table_privilege(saved_snapshot.api_role_oid, 'public.breakdish_migration_015_acl_snapshot', 'INSERT') OR
        has_table_privilege(saved_snapshot.api_role_oid, 'public.breakdish_migration_015_acl_snapshot', 'UPDATE') OR
        has_table_privilege(saved_snapshot.api_role_oid, 'public.breakdish_migration_015_acl_snapshot', 'DELETE')
      ) THEN
        RAISE EXCEPTION 'Migration 015 ACL snapshot became accessible to the API_DATABASE_ROLE.';
      END IF;
      UPDATE public.breakdish_migration_015_acl_snapshot
         SET after_acl_state = current_acl_state WHERE singleton;
    END;
    $migration_015_acl_verify$;
  `);
};

export const down = (pgm) => {
  pgm.sql(`
    DO $$ BEGIN
      IF EXISTS (SELECT 1 FROM tournament_event_assignments) OR
         EXISTS (SELECT 1 FROM tournament_event_audit) OR
         EXISTS (SELECT 1 FROM tournament_event_teams) OR
         EXISTS (SELECT 1 FROM tournament_event_draws) OR
         EXISTS (SELECT 1 FROM tournament_event_draw_entries) OR
         EXISTS (SELECT 1 FROM tournament_event_draw_fixtures) OR
         EXISTS (SELECT 1 FROM tournament_event_draw_events) OR
         EXISTS (SELECT 1 FROM venues) OR
         EXISTS (SELECT 1 FROM venue_tables) OR
         EXISTS (SELECT 1 FROM venue_table_events) OR
         EXISTS (SELECT 1 FROM venue_verification_events) OR
         EXISTS (SELECT 1 FROM tournament_event_venues) OR
         EXISTS (SELECT 1 FROM tournament_table_assignments) OR
         EXISTS (SELECT 1 FROM competition_entries WHERE event_entry_type IS NOT NULL OR event_team_id IS NOT NULL OR entry_label IS NOT NULL) OR
         EXISTS (SELECT 1 FROM competition_entry_participants WHERE tournament_event_id IS NOT NULL) OR
         EXISTS (SELECT 1 FROM competition_entries WHERE status='waitlisted') OR
         EXISTS (SELECT 1 FROM competition_entry_events WHERE new_status='waitlisted') THEN
        RAISE EXCEPTION 'Cannot roll back persisted Tournament/Flyer event history.';
      END IF;
    END $$;
    DO $migration_015_acl_restore$
    DECLARE
      saved_snapshot record;
      snapshot_owner oid;
      initial_role_oid oid;
      initial_role_name name;
      session_role_oid oid;
      api_role_name name;
      grantor_oid oid;
      grantor_name name;
      current_acl_state jsonb;
      after_object jsonb;
      before_object jsonb;
      acl_item jsonb;
      revoke_plan jsonb := '[]'::jsonb;
      matched_object_count integer := 0;
      planned_revoke jsonb;
      privilege_name text;
    BEGIN
      SELECT * INTO saved_snapshot
        FROM public.breakdish_migration_015_acl_snapshot
       WHERE singleton;
      IF NOT FOUND OR saved_snapshot.after_acl_state IS NULL THEN
        RAISE EXCEPTION 'Migration 015 privilege snapshot is missing or incomplete; rollback stopped before schema changes.';
      END IF;
      SELECT c.relowner INTO snapshot_owner
        FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
       WHERE n.nspname='public' AND c.relname='breakdish_migration_015_acl_snapshot'
         AND c.relkind='r';
      IF snapshot_owner IS DISTINCT FROM saved_snapshot.migration_role_oid THEN
        RAISE EXCEPTION 'Migration 015 privilege snapshot ownership changed; rollback stopped.';
      END IF;
      IF jsonb_array_length(saved_snapshot.before_acl_state) <> ${EXPECTED_ACL_SNAPSHOT_ENTRIES} OR
         jsonb_array_length(saved_snapshot.after_acl_state) <> ${EXPECTED_ACL_SNAPSHOT_ENTRIES} THEN
        RAISE EXCEPTION 'Migration 015 privilege snapshot is incomplete; rollback stopped.';
      END IF;

      current_acl_state := ${ACL_STATE_SQL};
      IF current_acl_state IS DISTINCT FROM saved_snapshot.after_acl_state THEN
        RAISE EXCEPTION 'Affected database privileges or object identities changed after migration 015; rollback stopped without altering them.';
      END IF;

      initial_role_oid := (SELECT oid FROM pg_roles WHERE rolname=current_user);
      SELECT rolname INTO initial_role_name FROM pg_roles WHERE oid=initial_role_oid;
      session_role_oid := (SELECT oid FROM pg_roles WHERE rolname=session_user);
      IF saved_snapshot.api_role_oid IS NOT NULL THEN
        SELECT rolname INTO api_role_name FROM pg_roles WHERE oid=saved_snapshot.api_role_oid;
        IF api_role_name IS NULL THEN
          RAISE EXCEPTION 'Migration 015 API role no longer exists; rollback stopped.';
        END IF;
      END IF;

      -- First validate every snapshot row and every ACL delta. No REVOKE runs
      -- until the complete change set is known to be migration-added access.
      FOR after_object IN
        SELECT value FROM jsonb_array_elements(saved_snapshot.after_acl_state)
      LOOP
        SELECT value INTO before_object
          FROM jsonb_array_elements(saved_snapshot.before_acl_state)
         WHERE value->>'kind'=after_object->>'kind'
           AND value->>'schemaName'=after_object->>'schemaName'
           AND value->>'relationName'=after_object->>'relationName'
           AND value->>'subId'=after_object->>'subId';
        IF before_object IS NULL OR
           before_object->>'objectOid' IS DISTINCT FROM after_object->>'objectOid' OR
           before_object->>'ownerOid' IS DISTINCT FROM after_object->>'ownerOid' THEN
          RAISE EXCEPTION 'Migration 015 privilege snapshot object identity is inconsistent; rollback stopped.';
        END IF;
        matched_object_count := matched_object_count + 1;

        FOR acl_item IN SELECT value FROM jsonb_array_elements(after_object->'acl')
        LOOP
          IF NOT EXISTS (
            SELECT 1 FROM jsonb_array_elements(before_object->'acl') AS prior(value)
             WHERE prior.value=acl_item
          ) THEN
            IF saved_snapshot.api_role_oid IS NULL OR
               acl_item->>1 IS DISTINCT FROM saved_snapshot.api_role_oid::text OR
               (acl_item->>3)::boolean THEN
              RAISE EXCEPTION 'Migration 015 privilege snapshot contains a non-migration or grant-option ACL change; rollback stopped.';
            END IF;
            privilege_name := acl_item->>2;
            IF (after_object->>'kind'='column' AND privilege_name<>'SELECT') OR
               (after_object->>'kind'='relation' AND privilege_name NOT IN ('SELECT','INSERT','UPDATE')) THEN
              RAISE EXCEPTION 'Migration 015 privilege snapshot contains an unsupported ACL change; rollback stopped.';
            END IF;
            revoke_plan := revoke_plan || jsonb_build_array(jsonb_build_object(
              'schemaName',after_object->>'schemaName',
              'relationName',after_object->>'relationName',
              'kind',after_object->>'kind',
              'columnName',after_object->>'columnName',
              'grantorOid',acl_item->>0,
              'privilege',privilege_name
            ));
          END IF;
        END LOOP;

        FOR acl_item IN SELECT value FROM jsonb_array_elements(before_object->'acl')
        LOOP
          IF NOT EXISTS (
            SELECT 1 FROM jsonb_array_elements(after_object->'acl') AS installed(value)
             WHERE installed.value=acl_item
          ) THEN
            RAISE EXCEPTION 'Migration 015 changed a pre-existing privilege; rollback stopped.';
          END IF;
        END LOOP;
      END LOOP;
      IF matched_object_count <> ${EXPECTED_ACL_SNAPSHOT_ENTRIES} THEN
        RAISE EXCEPTION 'Migration 015 privilege snapshot object count is inconsistent; rollback stopped.';
      END IF;

      FOR planned_revoke IN SELECT value FROM jsonb_array_elements(revoke_plan)
      LOOP
        grantor_oid := (planned_revoke->>'grantorOid')::oid;
        SELECT rolname INTO grantor_name FROM pg_roles WHERE oid=grantor_oid;
        IF grantor_name IS NULL OR NOT (
          session_role_oid=grantor_oid OR
          pg_has_role(session_role_oid,grantor_oid,'SET') OR
          EXISTS (SELECT 1 FROM pg_roles WHERE oid=session_role_oid AND rolsuper)
        ) THEN
          RAISE EXCEPTION 'Migration 015 rollback cannot safely act as the original privilege grantor; no ACL changes were made.';
        END IF;
      END LOOP;

      FOR planned_revoke IN SELECT value FROM jsonb_array_elements(revoke_plan)
      LOOP
        grantor_oid := (planned_revoke->>'grantorOid')::oid;
        SELECT rolname INTO grantor_name FROM pg_roles WHERE oid=grantor_oid;
        IF initial_role_oid<>grantor_oid THEN
          EXECUTE format('SET LOCAL ROLE %I',grantor_name);
        END IF;
        IF planned_revoke->>'kind'='column' THEN
          EXECUTE format('REVOKE %s (%I) ON TABLE %I.%I FROM %I',
            planned_revoke->>'privilege',planned_revoke->>'columnName',
            planned_revoke->>'schemaName',planned_revoke->>'relationName',api_role_name);
        ELSE
          EXECUTE format('REVOKE %s ON TABLE %I.%I FROM %I',
            planned_revoke->>'privilege',planned_revoke->>'schemaName',
            planned_revoke->>'relationName',api_role_name);
        END IF;
        IF initial_role_oid<>grantor_oid THEN
          EXECUTE format('SET LOCAL ROLE %I',initial_role_name);
        END IF;
      END LOOP;

      current_acl_state := ${ACL_STATE_SQL};
      IF current_acl_state IS DISTINCT FROM saved_snapshot.before_acl_state THEN
        RAISE EXCEPTION 'Migration 015 rollback could not restore the exact saved ACL state; transaction must abort.';
      END IF;
    END;
    $migration_015_acl_restore$;
    DROP TRIGGER tournament_event_draw_fixtures_validate ON tournament_event_draw_fixtures;
    DROP TRIGGER tournament_event_draw_entries_validate ON tournament_event_draw_entries;
    DROP TRIGGER tournament_event_draw_events_validate ON tournament_event_draw_events;
    DROP TRIGGER tournament_event_draws_audit ON tournament_event_draws;
    DROP TRIGGER tournament_event_draws_no_truncate ON tournament_event_draws;
    DROP TRIGGER tournament_event_draws_validate ON tournament_event_draws;
    DROP FUNCTION breakdish_validate_tournament_draw_event();
    DROP FUNCTION breakdish_audit_tournament_event_draw();
    DROP FUNCTION breakdish_validate_tournament_event_draw();
    DROP FUNCTION breakdish_validate_tournament_draw_fixture();
    DROP FUNCTION breakdish_validate_tournament_draw_entry();
    DROP TRIGGER tournament_table_assignments_validate ON tournament_table_assignments;
    DROP TRIGGER tournament_table_assignments_audit ON tournament_table_assignments;
    DROP TRIGGER tournament_table_assignments_no_truncate ON tournament_table_assignments;
    DROP FUNCTION breakdish_audit_tournament_table_assignment();
    DROP FUNCTION breakdish_validate_tournament_table_assignment();
    DROP INDEX tournament_table_assignments_schedule;
    DROP INDEX tournament_table_assignments_one_active_fixture;
    DROP TABLE tournament_table_assignments;
    DROP TRIGGER tournament_event_venues_audit ON tournament_event_venues;
    DROP TRIGGER tournament_event_venues_guard ON tournament_event_venues;
    DROP TRIGGER tournament_event_venues_no_truncate ON tournament_event_venues;
    DROP FUNCTION breakdish_audit_event_venue();
    DROP FUNCTION breakdish_guard_event_venue();
    DROP TABLE tournament_event_venues;
    DROP TRIGGER venue_verification_events_immutable ON venue_verification_events;
    DROP TRIGGER venue_verification_events_no_truncate ON venue_verification_events;
    DROP TRIGGER venues_audit ON venues;
    DROP TRIGGER venues_guard ON venues;
    DROP TRIGGER venues_no_truncate ON venues;
    DROP FUNCTION breakdish_audit_venue_verification();
    DROP FUNCTION breakdish_guard_venue();
    DROP TRIGGER venue_tables_audit ON venue_tables;
    DROP TRIGGER venue_tables_guard ON venue_tables;
    DROP TRIGGER venue_tables_no_truncate ON venue_tables;
    DROP FUNCTION breakdish_audit_venue_table();
    DROP FUNCTION breakdish_guard_venue_table();
    DROP TRIGGER venue_table_events_immutable ON venue_table_events;
    DROP TRIGGER venue_table_events_no_truncate ON venue_table_events;
    DROP TABLE venue_table_events;
    DROP TABLE venue_verification_events;
    DROP TABLE venue_tables;
    DROP TABLE venues;
    DROP TRIGGER tournament_event_draw_events_immutable ON tournament_event_draw_events;
    DROP TRIGGER tournament_event_draw_events_no_truncate ON tournament_event_draw_events;
    DROP TRIGGER tournament_event_draw_fixtures_immutable ON tournament_event_draw_fixtures;
    DROP TRIGGER tournament_event_draw_fixtures_no_truncate ON tournament_event_draw_fixtures;
    DROP TRIGGER tournament_event_draw_entries_immutable ON tournament_event_draw_entries;
    DROP TRIGGER tournament_event_draw_entries_no_truncate ON tournament_event_draw_entries;
    DROP FUNCTION breakdish_immutable_tournament_history();
    DROP TABLE tournament_event_draw_events;
    -- Draw entries reference their source fixtures; remove the referencing table first.
    DROP TABLE tournament_event_draw_entries;
    DROP TABLE tournament_event_draw_fixtures;
    DROP TABLE tournament_event_draws;
    DROP TRIGGER competition_entry_participants_no_delete ON competition_entry_participants;
    DROP TRIGGER competition_entry_participants_audit ON competition_entry_participants;
    DROP FUNCTION breakdish_audit_tournament_entry_participant();
    DROP TRIGGER competition_entry_participants_tournament_validate ON competition_entry_participants;
    DROP FUNCTION breakdish_validate_tournament_entry_participant();
    DROP INDEX competition_entry_participants_pending_event;
    DROP INDEX competition_entry_one_event_per_player;
    ALTER TABLE competition_entry_participants DROP CONSTRAINT competition_entry_participant_confirmation;
    ALTER TABLE competition_entry_participants DROP COLUMN confirmed_at, DROP COLUMN confirmed_by,
      DROP COLUMN confirmation_status, DROP COLUMN tournament_event_id;
    DROP TRIGGER competition_entries_tournament_validate ON competition_entries;
    DROP FUNCTION breakdish_validate_tournament_entry();
    CREATE OR REPLACE FUNCTION breakdish_entry_status_history() RETURNS trigger AS $$
    DECLARE actor_id text;
    BEGIN
      actor_id := coalesce(nullif(current_setting('breakdish.actor_user_id', true), ''), NEW.created_by);
      IF TG_OP = 'INSERT' THEN
        INSERT INTO competition_entry_events(entry_id, old_status, new_status, actor_user_id)
          VALUES(NEW.id, NULL, NEW.status, actor_id);
      ELSIF NEW.status IS DISTINCT FROM OLD.status THEN
        IF NOT (
          (OLD.status = 'pending' AND NEW.status IN ('payment_confirmed','rejected','withdrawn')) OR
          (OLD.status = 'payment_confirmed' AND NEW.status IN ('approved','rejected','withdrawn')) OR
          (OLD.status = 'approved' AND NEW.status = 'withdrawn')
        ) THEN RAISE EXCEPTION 'Invalid competition entry status transition.' USING ERRCODE = '23514'; END IF;
        IF nullif(current_setting('breakdish.actor_user_id', true), '') IS NULL THEN
          RAISE EXCEPTION 'Entry status changes require an authenticated actor.' USING ERRCODE = '23514';
        END IF;
        INSERT INTO competition_entry_events(entry_id, old_status, new_status, actor_user_id)
          VALUES(NEW.id, OLD.status, NEW.status, actor_id);
      END IF;
      RETURN NEW;
    END;
    $$ LANGUAGE plpgsql;
    ALTER TABLE competition_entry_events DROP CONSTRAINT competition_entry_events_new_status_check;
    ALTER TABLE competition_entry_events ADD CONSTRAINT competition_entry_events_new_status_check
      CHECK (new_status IN ('pending','payment_confirmed','approved','rejected','withdrawn'));
    ALTER TABLE competition_entries DROP CONSTRAINT competition_entries_status_check;
    ALTER TABLE competition_entries ADD CONSTRAINT competition_entries_status_check
      CHECK (status IN ('pending','payment_confirmed','approved','rejected','withdrawn'));
    ALTER TABLE competition_entries DROP CONSTRAINT competition_entries_event_label_type,
      DROP CONSTRAINT competition_entries_event_team_fk,
      DROP CONSTRAINT competition_entries_event_entry_type,
      DROP COLUMN entry_label, DROP COLUMN event_team_id, DROP COLUMN event_entry_type;
    DROP TRIGGER tournament_event_team_members_audit ON tournament_event_team_members;
    DROP TRIGGER tournament_event_team_members_no_truncate ON tournament_event_team_members;
    DROP TRIGGER tournament_event_team_members_no_delete ON tournament_event_team_members;
    DROP TRIGGER tournament_event_team_members_validate ON tournament_event_team_members;
    DROP FUNCTION breakdish_audit_event_team_member();
    DROP FUNCTION breakdish_validate_event_team_member();
    DROP TABLE tournament_event_team_members;
    DROP TRIGGER tournament_event_teams_guard ON tournament_event_teams;
    DROP TRIGGER tournament_event_teams_audit ON tournament_event_teams;
    DROP TRIGGER tournament_event_teams_no_truncate ON tournament_event_teams;
    DROP FUNCTION breakdish_audit_event_team();
    DROP FUNCTION breakdish_guard_event_team();
    DROP TABLE tournament_event_teams;
    DROP TRIGGER tournament_events_audit ON tournament_events;
    DROP TRIGGER tournament_events_guard ON tournament_events;
    DROP FUNCTION breakdish_record_tournament_event_change();
    DROP FUNCTION breakdish_guard_tournament_event();
    DROP TRIGGER tournament_event_assignments_no_delete ON tournament_event_assignments;
    DROP TRIGGER tournament_event_assignments_no_truncate ON tournament_event_assignments;
    DROP TRIGGER tournament_event_assignments_audit ON tournament_event_assignments;
    DROP TRIGGER tournament_event_assignments_validate ON tournament_event_assignments;
    DROP FUNCTION breakdish_audit_event_assignment();
    DROP FUNCTION breakdish_validate_event_assignment();
    DROP FUNCTION breakdish_event_has_permission(uuid,text,text);
    DROP TRIGGER tournament_event_audit_no_truncate ON tournament_event_audit;
    DROP TRIGGER tournament_event_audit_validate ON tournament_event_audit;
    DROP TRIGGER tournament_event_audit_append_only ON tournament_event_audit;
    DROP FUNCTION breakdish_validate_tournament_event_audit();
    DROP FUNCTION breakdish_tournament_audit_append_only();
    DROP TABLE tournament_event_assignments;
    DROP TABLE tournament_event_audit;
    DROP INDEX tournament_events_public_schedule;
    ALTER TABLE tournament_events DROP CONSTRAINT tournament_events_kind_allowed,
      DROP CONSTRAINT tournament_events_competition_type_allowed,
      DROP CONSTRAINT tournament_events_publication_allowed,
      DROP CONSTRAINT tournament_events_registration_allowed,
      DROP CONSTRAINT tournament_events_capacity_positive,
      DROP CONSTRAINT tournament_events_date_order,
      DROP CONSTRAINT tournament_events_registration_deadline_order,
      DROP CONSTRAINT tournament_events_rules_object,
      DROP COLUMN event_kind, DROP COLUMN competition_type, DROP COLUMN publication_status,
      DROP COLUMN registration_status, DROP COLUMN ends_at, DROP COLUMN registration_deadline,
      DROP COLUMN capacity, DROP COLUMN rules_snapshot;
    DROP TABLE public.breakdish_migration_015_acl_snapshot;
  `);
};
