function mapProfile(row) {
  if (!row) return null;
  const profile = {
    userId: row.user_id,
    displayName: row.display_name,
    profileImageUrl: row.profile_image_url || null,
    location: row.location,
    biography: row.biography,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
  if (Array.isArray(row.current_teams)) {
    profile.currentTeams = row.current_teams.map((team) => ({
      teamName: team.teamName,
      leagueName: team.leagueName,
      seasonName: team.seasonName,
      divisionName: team.divisionName || null,
      homeVenue: team.homeVenue || null
    }));
  }
  return profile;
}

export function createProfileStore(database) {
  return {
    async getOrCreate(userId, accountName) {
      await database.query(
        `INSERT INTO player_profiles (user_id, display_name)
         VALUES ($1, $2)
         ON CONFLICT (user_id) DO NOTHING`,
        [userId, accountName]
      );
      const result = await database.query(
        `SELECT p.user_id, p.display_name, p.profile_image_url, p.location, p.biography,
           p.created_at, p.updated_at,
           coalesce((
             SELECT json_agg(json_build_object(
               'teamName', t.name, 'leagueName', l.name, 'seasonName', s.name,
               'divisionName', d.name, 'homeVenue', t.home_venue
             ) ORDER BY l.name, s.name, t.name)
             FROM team_registrations tr
             JOIN teams t ON t.id = tr.team_id AND t.status = 'active'
             JOIN leagues l ON l.id = tr.league_id AND l.status = 'active'
             JOIN seasons s ON s.id = tr.season_id AND s.status = 'active'
             LEFT JOIN divisions d ON d.id = t.division_id
             WHERE tr.user_id = p.user_id AND tr.ended_at IS NULL
               AND EXISTS (SELECT 1 FROM league_memberships lm
                 WHERE lm.league_id = tr.league_id AND lm.user_id = tr.user_id AND lm.status = 'active')
           ), '[]'::json) AS current_teams
         FROM player_profiles p WHERE p.user_id = $1`,
        [userId]
      );
      return mapProfile(result.rows[0]);
    },

    async update(userId, profile) {
      const result = await database.query(
        `INSERT INTO player_profiles (user_id, display_name, location, biography)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (user_id) DO UPDATE SET
           display_name = EXCLUDED.display_name,
           location = EXCLUDED.location,
           biography = EXCLUDED.biography,
           updated_at = now()
         RETURNING user_id, display_name, profile_image_url, location, biography, created_at, updated_at`,
        [userId, profile.displayName, profile.location, profile.biography]
      );
      return mapProfile(result.rows[0]);
    }
  };
}
