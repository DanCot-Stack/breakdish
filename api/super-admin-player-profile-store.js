const PROFILE_FIELDS = new Map([
  ["displayName", { column: "display_name", maxLength: 80, required: true }],
  ["location", { column: "location", maxLength: 120, required: false }],
  ["biography", { column: "biography", maxLength: 500, required: false }]
]);

export class SuperAdminPlayerProfileError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function cleanAccountId(value, label) {
  if (typeof value !== "string" || !value.trim() || value.length > 128 || /[\u0000-\u001f\u007f]/u.test(value)) {
    throw new SuperAdminPlayerProfileError(400, `Enter a valid ${label}.`);
  }
  return value.trim();
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}

function normalizeOptionalText(value, field, definition) {
  if (value === null) {
    if (definition.required) throw new SuperAdminPlayerProfileError(400, `${field} is required.`);
    return null;
  }
  if (typeof value !== "string" || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(value)) {
    throw new SuperAdminPlayerProfileError(400, `${field} must be valid text.`);
  }
  const normalized = value.trim();
  if (normalized.length > definition.maxLength) {
    throw new SuperAdminPlayerProfileError(400, `${field} must be ${definition.maxLength} characters or fewer.`);
  }
  if (definition.required && !normalized) {
    throw new SuperAdminPlayerProfileError(400, `${field} is required.`);
  }
  return normalized || null;
}

/** Strict allowlist for the only Super Admin player-profile fields approved for editing. */
export function validateSuperAdminPlayerProfileEdit(targetUserId, body) {
  const target = cleanAccountId(targetUserId, "player account");
  if (!isRecord(body) || Object.keys(body).some((key) => key !== "profile") || !isRecord(body.profile)) {
    throw new SuperAdminPlayerProfileError(400, "Submit only the approved player profile fields.");
  }
  const submitted = body.profile;
  const keys = Object.keys(submitted);
  if (!keys.length || keys.some((key) => !PROFILE_FIELDS.has(key))) {
    throw new SuperAdminPlayerProfileError(400, "Only display name, location and biography may be edited.");
  }

  const profile = {};
  for (const key of keys) {
    const definition = PROFILE_FIELDS.get(key);
    profile[key] = normalizeOptionalText(submitted[key], key, definition);
  }
  return { targetUserId: target, profile };
}

function publicProfile(row) {
  return {
    displayName: row.display_name,
    location: row.location ?? null,
    biography: row.biography ?? null,
    updatedAt: row.updated_at
  };
}

/**
 * Transactional profile editor. The API route supplies the actor from the
 * authenticated Better Auth session; role, target, edit and audit are checked
 * and committed together. It deliberately never reads or writes account data.
 */
export function createSuperAdminPlayerProfileStore(database) {
  return {
    async getProfile(actorUserId, targetUserId) {
      const actor = cleanAccountId(actorUserId, "Super Admin account");
      const target = cleanAccountId(targetUserId, "player account");
      let result;
      try {
        result = await database.query(
          "SELECT * FROM public.breakdish_read_super_admin_player_profile($1, $2)",
          [actor, target]
        );
      } catch (error) {
        if (error?.code === "42501") {
          throw new SuperAdminPlayerProfileError(403, "Only the BREAK DISH Super Admin can view player profile details.");
        }
        if (error?.code === "P0002") {
          throw new SuperAdminPlayerProfileError(404, "The player's profile could not be found.");
        }
        if (error?.code === "22023") {
          throw new SuperAdminPlayerProfileError(400, "The player profile request could not be validated.");
        }
        throw error;
      }
      if (!result.rows[0]) throw new SuperAdminPlayerProfileError(404, "The player's profile could not be found.");
      return publicProfile(result.rows[0]);
    },

    async updateProfile(actorUserId, targetUserId, profile) {
      const actor = cleanAccountId(actorUserId, "Super Admin account");
      const validated = validateSuperAdminPlayerProfileEdit(targetUserId, { profile });
      let result;
      try {
        // The SECURITY DEFINER function performs the active-role check, profile
        // update and append-only audit insert as one PostgreSQL statement.
        result = await database.query(
          "SELECT * FROM public.breakdish_update_super_admin_player_profile($1, $2, $3::jsonb)",
          [actor, validated.targetUserId, JSON.stringify(validated.profile)]
        );
      } catch (error) {
        if (error?.code === "42501") {
          throw new SuperAdminPlayerProfileError(403, "Only the BREAK DISH Super Admin can edit player profiles.");
        }
        if (error?.code === "P0002") {
          throw new SuperAdminPlayerProfileError(404, "The player's profile could not be found.");
        }
        if (error?.code === "22023") {
          throw new SuperAdminPlayerProfileError(400, "The approved player profile changes could not be validated.");
        }
        throw error;
      }
      if (!result.rows[0]) throw new SuperAdminPlayerProfileError(404, "The player's profile could not be found.");
      return publicProfile(result.rows[0]);
    }
  };
}
