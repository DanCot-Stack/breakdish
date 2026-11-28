const PROFILE_STATES = new Set(["all", "has_profile", "no_profile"]);

export class SuperAdminReadInputError extends Error {
  constructor(message) {
    super(message);
    this.status = 400;
  }
}

function normalizeSearch(value) {
  if (value === undefined || value === null) return "";
  if (typeof value !== "string" || value.trim().length > 80 || /[\u0000-\u001f\u007f]/u.test(value)) {
    throw new SuperAdminReadInputError("Search must be 80 characters or fewer and contain valid text.");
  }
  return value.trim();
}

function normalizePage(value, fallback, maximum) {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < 1 || value > maximum) {
    throw new SuperAdminReadInputError("Choose a valid result page.");
  }
  return value;
}

function normalizeProfileState(value) {
  if (value === undefined) return "all";
  if (typeof value !== "string" || !PROFILE_STATES.has(value)) {
    throw new SuperAdminReadInputError("Choose a valid player profile filter.");
  }
  return value;
}

function safeName(value) {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

/**
 * Read-only Super Admin account projection. Queries intentionally use only
 * columns granted to the API role by migration 015: user.id/name and
 * player_profiles.user_id/display_name. No email, verification, private
 * profile fields, credentials or recovery records are selected. The account
 * ID is returned only as a non-editable row reference for the separately
 * gated profile-detail route; the UI never renders it as profile data.
 */
export function createSuperAdminReadStore(database) {
  return {
    async getDashboardSummary() {
      const result = await database.query(
        `SELECT count(u.id)::integer AS account_count,
           count(p.user_id)::integer AS profile_count,
           count(u.id) FILTER (WHERE p.user_id IS NULL)::integer AS accounts_without_profiles
         FROM "user" u
         LEFT JOIN player_profiles p ON p.user_id = u.id`
      );
      const row = result.rows[0] ?? {};
      return {
        accountCount: Number(row.account_count ?? 0),
        profileCount: Number(row.profile_count ?? 0),
        accountsWithoutProfiles: Number(row.accounts_without_profiles ?? 0),
        dataAvailability: {
          emailVerification: false,
          accountCreatedAt: false,
          leagueAssociations: false,
          profileCompletion: false,
          administrativeReports: false,
          auditFeed: false,
          systemHealth: false
        }
      };
    },

    async listPlayers({ search, profileState, page, pageSize } = {}) {
      const normalizedSearch = normalizeSearch(search);
      const normalizedState = normalizeProfileState(profileState);
      const normalizedPage = normalizePage(page, 1, 100_000);
      const normalizedPageSize = normalizePage(pageSize, 20, 50);
      const offset = (normalizedPage - 1) * normalizedPageSize;
      if (!Number.isSafeInteger(offset)) throw new SuperAdminReadInputError("Choose a valid result page.");

      const searchPredicate = normalizedSearch
        ? "AND position(lower($1) in lower(concat_ws(' ', u.name, p.display_name))) > 0"
        : "";
      const statePredicate = normalizedState === "has_profile"
        ? "AND p.user_id IS NOT NULL"
        : normalizedState === "no_profile"
          ? "AND p.user_id IS NULL"
          : "";
      const filterValues = normalizedSearch ? [normalizedSearch] : [];
      const countResult = await database.query(
        `SELECT count(u.id)::integer AS total
         FROM "user" u
         LEFT JOIN player_profiles p ON p.user_id = u.id
         WHERE true ${searchPredicate} ${statePredicate}`,
        filterValues
      );
      const total = Number(countResult.rows[0]?.total ?? 0);
      const listResult = await database.query(
        `SELECT u.id AS internal_sort_id, u.name AS account_name,
           p.display_name AS player_display_name, (p.user_id IS NOT NULL) AS has_profile
         FROM "user" u
         LEFT JOIN player_profiles p ON p.user_id = u.id
         WHERE true ${searchPredicate} ${statePredicate}
         ORDER BY lower(coalesce(nullif(trim(p.display_name), ''), nullif(trim(u.name), ''), 'Player')), u.id
         LIMIT $${filterValues.length + 1} OFFSET $${filterValues.length + 2}`,
        [...filterValues, normalizedPageSize, offset]
      );

      return {
        players: listResult.rows.map((row) => ({
          playerId: typeof row.internal_sort_id === "string" ? row.internal_sort_id : null,
          displayName: safeName(row.player_display_name) ?? safeName(row.account_name) ?? "Player",
          accountName: safeName(row.account_name),
          hasProfile: row.has_profile === true
        })),
        total,
        page: normalizedPage,
        pageSize: normalizedPageSize,
        dataAvailability: {
          emailVerification: false,
          accountCreatedAt: false,
          leagueAssociations: false,
          profileCompletion: false
        }
      };
    }
  };
}
