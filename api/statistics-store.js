function asCount(value) {
  if (value == null) return 0;
  const count = Number(value ?? 0);
  if (!Number.isSafeInteger(count) || count < 0) throw new RangeError("A statistics count is outside the supported numeric range.");
  return count;
}

function asWeightedResult(value) {
  if (value == null) return 0;
  const result = Number(value);
  if (!Number.isFinite(result) || result < 0 || !Number.isSafeInteger(result * 2)) {
    throw new RangeError("A weighted match result is outside the supported numeric range.");
  }
  return result;
}

function asPercent(value) {
  if (value == null) return null;
  const percentage = Number(value);
  return Number.isFinite(percentage) ? percentage : null;
}

function metrics(row = {}) {
  const matchesPlayed = asCount(row.matches_played);
  const matchesWon = asWeightedResult(row.matches_won);
  const matchesLost = asWeightedResult(row.matches_lost);
  const matchesWonActual = row.matches_won_actual == null
    ? asCount(row.matches_won)
    : asCount(row.matches_won_actual);
  const matchesLostActual = row.matches_lost_actual == null
    ? asCount(row.matches_lost)
    : asCount(row.matches_lost_actual);
  const matchesDrawn = row.matches_drawn == null
    ? Math.max(0, matchesPlayed - matchesWonActual - matchesLostActual)
    : asCount(row.matches_drawn);
  const framesPlayed = asCount(row.frames_played);
  const framesWon = asCount(row.frames_won);
  const framesLost = asCount(row.frames_lost);
  return {
    matchesPlayed,
    matchesWon,
    matchesWonActual,
    matchesDrawn,
    matchesLost,
    matchesLostActual,
    matchWinPercentage: asPercent(row.match_win_percentage),
    framesPlayed,
    framesWon,
    framesLost,
    frameDifference: framesWon - framesLost,
    frameWinPercentage: framesPlayed ? Number((100 * framesWon / framesPlayed).toFixed(2)) : null,
    dishes: asCount(row.dishes),
    counterDishes: asCount(row.counter_dishes),
    oneVisitClearances: asCount(row.one_visit_clearances)
  };
}

function withWhiteWashes(row, whiteWashesByFormat) {
  return {
    ...metrics(row),
    whiteWashes: row.match_type === "team_league" ? null : whiteWashesByFormat.get(row.match_type) ?? 0
  };
}

const PERSONAL_HISTORY_TYPES = new Set([
  "competitive", "team_league", "singles_league", "doubles_league", "competitive_singles",
  "tournament_flyer", "practice", "money_match", "casual_singles"
]);

function validateHistoryPage(page, pageSize) {
  if (!Number.isSafeInteger(page) || page < 1 || page > 100_000 ||
      !Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 50) {
    throw new TypeError("Choose a valid player match-history page.");
  }
  return { page, pageSize, offset: (page - 1) * pageSize };
}

function validateHistoryDate(value, field) {
  if (value == null || value === "") return null;
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith("0000-")) {
    throw new TypeError(`Choose a valid ${field} match-history date.`);
  }
  const parsed = new Date(`${value}T00:00:00.000Z`);
  if (Number.isNaN(parsed.valueOf()) || parsed.toISOString().slice(0, 10) !== value) {
    throw new TypeError(`Choose a valid ${field} match-history date.`);
  }
  return value;
}

async function withReadOnlyTransaction(database, work) {
  const client = await database.connect();
  try {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    try { await client.query("ROLLBACK"); } catch { /* Preserve the original read error. */ }
    throw error;
  } finally {
    client.release();
  }
}

export function createStatisticsStore(database, { oneVisitClearanceEnabled = false } = {}) {
  return {
    async getPersonalMatchHistory(userId, { type = null, from = null, to = null, page = 1, pageSize = 20,
      upcomingOnly = false } = {}) {
      if (typeof userId !== "string" || !userId || userId.length > 128) {
        throw new TypeError("A valid authenticated player account is required.");
      }
      if (typeof upcomingOnly !== "boolean" || (upcomingOnly && (type != null || from != null || to != null))) {
        throw new TypeError("Choose either upcoming fixtures or filtered personal history.");
      }
      if (type != null && !PERSONAL_HISTORY_TYPES.has(type)) throw new TypeError("Choose a supported match-history format.");
      const fromDate = validateHistoryDate(from, "start");
      const toDate = validateHistoryDate(to, "end");
      if (fromDate && toDate && fromDate > toDate) {
        throw new TypeError("The match-history start date must not be after the end date.");
      }
      const pagination = validateHistoryPage(page, pageSize);
      return withReadOnlyTransaction(database, async (client) => {
        const baseValues = [userId];
        // Shadow/Test Flyer results are private operational records and must
        // never enter a player's published tournament history. The event
        // classification is persisted on the match as is_official=false.
        const filters = ["(m.match_type <> 'tournament_flyer' OR m.is_official = true)"];
        if (upcomingOnly) {
          filters.push("m.status = 'scheduled' AND m.scheduled_at >= now()");
        }
        if (type === "competitive") {
          // Money Match career treatment remains unapproved. Keep it available
          // through its explicit format filter without silently classifying it
          // as part of the player's competitive career history.
          filters.push("m.is_official = true AND m.match_type NOT IN ('practice', 'casual_singles', 'money_match')");
          filters.push("(m.match_type <> 'tournament_flyer' OR m.status = 'completed')");
        } else if (type) {
          baseValues.push(type);
          filters.push(`m.match_type = $${baseValues.length}`);
        }
        const historyTimestamp = "coalesce(m.completed_at, m.scheduled_at, m.started_at, m.created_at)";
        if (fromDate) {
          baseValues.push(fromDate);
          filters.push(`${historyTimestamp} >= ($${baseValues.length}::date::timestamp AT TIME ZONE 'UTC')`);
        }
        if (toDate) {
          baseValues.push(toDate);
          filters.push(`${historyTimestamp} < (($${baseValues.length}::date + 1)::timestamp AT TIME ZONE 'UTC')`);
        }
        const filterClause = filters.length ? ` AND ${filters.join(" AND ")}` : "";
        const historyOrder = upcomingOnly
          ? "m.scheduled_at ASC, m.id"
          : "coalesce(m.completed_at, m.scheduled_at, m.started_at, m.created_at) DESC, m.id";
        const count = await client.query(
          `SELECT count(DISTINCT m.id)::bigint AS total
           FROM matches m
           JOIN match_participants mp ON mp.match_id = m.id AND mp.user_id = $1
           WHERE m.test_only = false${filterClause}`,
          baseValues
        );
        const limitPosition = baseValues.length + 1;
        const offsetPosition = baseValues.length + 2;
        const rows = await client.query(
          `SELECT m.id, m.match_type, m.status, m.is_official, m.scheduled_at, m.started_at,
             m.completed_at, m.round_number, fs.race_to,
             sb.home_score, sb.away_score, sb.winner_side,
             l.name AS league_name, s.name AS season_name, d.name AS division_name,
             tournament_event.name AS event_name,
             home_team.name AS home_team_name, away_team.name AS away_team_name,
             home_side.display_names AS home_side_name,
             coalesce(away_side.display_names, guest.display_name) AS away_side_name
           FROM matches m
           JOIN match_participants viewer_participant ON viewer_participant.match_id = m.id AND viewer_participant.user_id = $1
           JOIN match_scoreboard sb ON sb.match_id = m.id
           LEFT JOIN match_format_snapshots fs ON fs.match_id = m.id
           LEFT JOIN leagues l ON l.id = m.league_id
           LEFT JOIN seasons s ON s.id = m.season_id
           LEFT JOIN divisions d ON d.id = m.division_id
           LEFT JOIN tournament_events tournament_event ON tournament_event.id = m.tournament_event_id
           LEFT JOIN teams home_team ON home_team.id = m.home_team_id
           LEFT JOIN teams away_team ON away_team.id = m.away_team_id
           LEFT JOIN LATERAL (
             SELECT string_agg(coalesce(pp.display_name, u.name), ' / ' ORDER BY coalesce(pp.display_name, u.name), u.id) AS display_names
             FROM match_participants p JOIN "user" u ON u.id = p.user_id
             LEFT JOIN player_profiles pp ON pp.user_id = p.user_id
             WHERE p.match_id = m.id AND p.side = 1
           ) home_side ON true
           LEFT JOIN LATERAL (
             SELECT string_agg(coalesce(pp.display_name, u.name), ' / ' ORDER BY coalesce(pp.display_name, u.name), u.id) AS display_names
             FROM match_participants p JOIN "user" u ON u.id = p.user_id
             LEFT JOIN player_profiles pp ON pp.user_id = p.user_id
             WHERE p.match_id = m.id AND p.side = 2
           ) away_side ON true
           LEFT JOIN match_guest_participants guest ON guest.match_id = m.id AND guest.side = 2
           WHERE m.test_only = false${filterClause}
           ORDER BY ${historyOrder}
           LIMIT $${limitPosition} OFFSET $${offsetPosition}`,
          [...baseValues, pagination.pageSize, pagination.offset]
        );
        const total = asCount(count.rows[0]?.total);
        return {
          page: pagination.page,
          pageSize: pagination.pageSize,
          total,
          hasMore: pagination.offset + rows.rows.length < total,
          matches: rows.rows.map((row) => ({
            id: row.id,
            type: row.match_type,
            status: row.status,
            isOfficial: row.is_official === true,
            resultStatus: row.match_type === "tournament_flyer"
              ? row.status === "completed" ? "confirmed" : row.status === "cancelled" ? "cancelled" : "provisional"
              : null,
            scheduledAt: row.scheduled_at,
            startedAt: row.started_at,
            completedAt: row.completed_at,
            roundNumber: row.round_number == null ? null : Number(row.round_number),
            raceTo: row.race_to == null ? null : Number(row.race_to),
            homeScore: asCount(row.home_score),
            awayScore: asCount(row.away_score),
            winnerSide: row.status === "completed" && row.winner_side != null ? Number(row.winner_side) : null,
            leagueName: row.league_name,
            seasonName: row.season_name,
            divisionName: row.division_name,
            eventName: row.event_name ?? null,
            homeTeamName: row.home_team_name,
            awayTeamName: row.away_team_name,
            homeSideName: row.home_side_name,
            awaySideName: row.away_side_name
          }))
        };
      });
    },

    async getPersonalStatistics(userId) {
      if (typeof userId !== "string" || !userId || userId.length > 128) {
        throw new TypeError("A valid authenticated player account is required.");
      }
      return withReadOnlyTransaction(database, async (client) => {
        // Saved played frames are visible immediately; a live scoreboard leader is not a final match result.
        const statisticsQueryRunners = [
          () => client.query(
            `WITH doubles_match_formats AS (
               SELECT snapshot.match_id,
                 coalesce(bool_and(snapshot_frame.frame_type = 'doubles'), false) AS all_frames_doubles
               FROM match_format_snapshots snapshot
               LEFT JOIN match_format_snapshot_frames snapshot_frame ON snapshot_frame.snapshot_id = snapshot.id
               GROUP BY snapshot.match_id
             ), played_frames AS (
               SELECT fp.user_id, fp.match_id, m.match_type, m.status AS match_status, fp.side, f.frame_number,
                 f.winner_side, CASE WHEN m.status = 'completed' THEN sb.winner_side END AS match_winner_side,
                 (m.match_type = 'doubles_league' OR
                   (m.match_type IN ('practice', 'tournament_flyer') AND coalesce(dmf.all_frames_doubles, false))) AS is_doubles_match,
                 e.event_type
               FROM match_frame_players fp
               JOIN match_frames f ON f.match_id = fp.match_id AND f.frame_number = fp.frame_number
               JOIN matches m ON m.id = fp.match_id
                 AND m.status IN ('in_progress', 'awaiting_confirmation', 'completed', 'cancelled') AND m.test_only = false
               JOIN match_participants mp ON mp.match_id = fp.match_id AND mp.user_id = fp.user_id AND mp.side = fp.side
               JOIN match_scoreboard sb ON sb.match_id = m.id
               LEFT JOIN doubles_match_formats dmf ON dmf.match_id = m.id
               LEFT JOIN match_frame_events e ON e.match_id = f.match_id AND e.frame_number = f.frame_number
                 AND e.user_id = fp.user_id
               WHERE fp.user_id = $1 AND fp.user_id IS NOT NULL
                 AND f.status = 'completed' AND f.outcome_type = 'played'
                 AND m.match_type IN ('team_league', 'singles_league', 'doubles_league', 'competitive_singles', 'tournament_flyer', 'practice', 'casual_singles')
                 AND (m.match_type <> 'tournament_flyer' OR m.status = 'completed')
                 AND ((m.match_type IN ('team_league', 'singles_league', 'doubles_league', 'competitive_singles', 'tournament_flyer') AND m.is_official = true)
                   OR (m.match_type IN ('practice', 'casual_singles') AND m.is_official = false))
             ), player_match_totals AS (
             SELECT user_id, match_id, match_type, match_status, is_doubles_match, max(side)::smallint AS side,
                 max(match_winner_side)::smallint AS match_winner_side,
                 count(*)::bigint AS frames_played,
                 count(*) FILTER (WHERE winner_side = side)::bigint AS frames_won,
                 count(*) FILTER (WHERE winner_side <> side)::bigint AS frames_lost,
                 count(*) FILTER (WHERE event_type = 'dish' AND winner_side = side)::bigint AS dishes,
                 count(*) FILTER (WHERE event_type = 'counter_dish' AND winner_side = side)::bigint AS counter_dishes,
                 count(*) FILTER (WHERE event_type = 'one_visit_clearance' AND winner_side = side)::bigint AS one_visit_clearances
               FROM played_frames GROUP BY user_id, match_id, match_type, match_status, is_doubles_match
             )
             SELECT match_type,
               count(*) FILTER (WHERE match_status = 'completed')::bigint AS matches_played,
               sum(CASE WHEN is_doubles_match THEN 0.5::numeric ELSE 1::numeric END)
                 FILTER (WHERE match_winner_side = side) AS matches_won,
               count(*) FILTER (WHERE match_status = 'completed' AND match_winner_side = side)::bigint AS matches_won_actual,
               count(*) FILTER (WHERE match_status = 'completed' AND match_winner_side IS NULL)::bigint AS matches_drawn,
               sum(CASE WHEN is_doubles_match THEN 0.5::numeric ELSE 1::numeric END)
                 FILTER (WHERE match_winner_side IS NOT NULL AND match_winner_side <> side) AS matches_lost,
               count(*) FILTER (WHERE match_winner_side IS NOT NULL AND match_winner_side <> side)::bigint AS matches_lost_actual,
               round(100.0 * count(*) FILTER (WHERE match_winner_side = side) /
                 nullif(count(*) FILTER (WHERE match_status = 'completed'), 0), 2) AS match_win_percentage,
               sum(frames_played)::bigint AS frames_played,
               sum(frames_won)::bigint AS frames_won,
               sum(frames_lost)::bigint AS frames_lost,
               sum(dishes)::bigint AS dishes,
               sum(counter_dishes)::bigint AS counter_dishes,
               sum(one_visit_clearances)::bigint AS one_visit_clearances
             FROM player_match_totals GROUP BY match_type ORDER BY match_type`, [userId]
          ),
          () => client.query(
            `SELECT
               count(DISTINCT m.id) FILTER (WHERE m.status='in_progress')::bigint AS matches_in_progress,
               count(DISTINCT m.id) FILTER (WHERE m.status='awaiting_confirmation')::bigint AS matches_awaiting_confirmation,
               count(DISTINCT m.id) FILTER (WHERE m.status='disputed')::bigint AS matches_disputed,
               count(DISTINCT m.id) FILTER (WHERE m.status='cancelled' AND EXISTS (
                 SELECT 1 FROM match_frames saved_frame
                  JOIN match_frame_players saved_player ON saved_player.match_id=saved_frame.match_id
                    AND saved_player.frame_number=saved_frame.frame_number AND saved_player.user_id=mp.user_id
                  WHERE saved_frame.match_id=m.id AND saved_frame.status='completed'
                    AND saved_frame.outcome_type='played'
               ))::bigint AS matches_cancelled,
               count(DISTINCT f.match_id) FILTER (WHERE fp.user_id IS NOT NULL)::bigint AS matches_with_saved_frames,
               count(fp.user_id)::bigint AS frames_played,
               count(fp.user_id) FILTER (WHERE f.winner_side=mp.side)::bigint AS frames_won,
               count(fp.user_id) FILTER (WHERE f.winner_side<>mp.side)::bigint AS frames_lost,
               count(fp.user_id) FILTER (WHERE e.event_type='dish' AND f.winner_side=mp.side)::bigint AS dishes,
               count(fp.user_id) FILTER (WHERE e.event_type='counter_dish' AND f.winner_side=mp.side)::bigint AS counter_dishes,
               count(fp.user_id) FILTER (WHERE e.event_type='one_visit_clearance' AND f.winner_side=mp.side)::bigint AS one_visit_clearances
             FROM matches m
             JOIN match_participants mp ON mp.match_id=m.id AND mp.user_id=$1
             LEFT JOIN match_frames f ON f.match_id=m.id AND f.status='completed' AND f.outcome_type='played'
             LEFT JOIN match_frame_players fp ON fp.match_id=f.match_id AND fp.frame_number=f.frame_number
               AND fp.user_id=mp.user_id AND fp.side=mp.side
             LEFT JOIN match_frame_events e ON e.match_id=f.match_id AND e.frame_number=f.frame_number AND e.user_id=mp.user_id
            WHERE m.match_type='tournament_flyer' AND m.is_official=true AND m.test_only=false
              AND m.status IN ('in_progress','awaiting_confirmation','disputed','cancelled')`, [userId]
          ),
          () => client.query(
            `SELECT t.name AS team_name, s.name AS season_name, l.name AS league_name,
               count(DISTINCT m.id) FILTER (WHERE m.status = 'completed')::bigint AS matches_played,
               count(DISTINCT m.id) FILTER (WHERE m.status = 'completed' AND sb.winner_side = mp.side)::bigint AS matches_won,
               count(DISTINCT m.id) FILTER (WHERE m.status = 'completed' AND sb.winner_side IS NULL)::bigint AS matches_drawn,
               count(DISTINCT m.id) FILTER (WHERE m.status = 'completed' AND sb.winner_side IS NOT NULL AND sb.winner_side <> mp.side)::bigint AS matches_lost,
               round(100.0 * count(DISTINCT m.id) FILTER (WHERE m.status = 'completed' AND sb.winner_side = mp.side) /
                 nullif(count(DISTINCT m.id) FILTER (WHERE m.status = 'completed'), 0), 2) AS match_win_percentage,
               count(f.frame_number)::bigint AS frames_played,
               count(f.frame_number) FILTER (WHERE f.winner_side = fp.side)::bigint AS frames_won,
               count(f.frame_number) FILTER (WHERE f.winner_side <> fp.side)::bigint AS frames_lost,
               count(f.frame_number) FILTER (WHERE e.event_type = 'dish' AND f.winner_side = fp.side)::bigint AS dishes,
               count(f.frame_number) FILTER (WHERE e.event_type = 'counter_dish' AND f.winner_side = fp.side)::bigint AS counter_dishes,
               count(f.frame_number) FILTER (WHERE e.event_type = 'one_visit_clearance' AND f.winner_side = fp.side)::bigint AS one_visit_clearances
             FROM match_frame_players fp
             JOIN match_frames f ON f.match_id = fp.match_id AND f.frame_number = fp.frame_number
             JOIN match_participants mp ON mp.match_id = fp.match_id AND mp.user_id = fp.user_id AND mp.side = fp.side
             JOIN team_registrations tr ON tr.id = mp.team_registration_id
             JOIN teams t ON t.id = tr.team_id
             JOIN matches m ON m.id = fp.match_id AND m.match_type = 'team_league'
             JOIN match_scoreboard sb ON sb.match_id = m.id
             JOIN seasons s ON s.id = m.season_id
             JOIN leagues l ON l.id = m.league_id
             LEFT JOIN match_frame_events e ON e.match_id = f.match_id AND e.frame_number = f.frame_number AND e.user_id = fp.user_id
             WHERE fp.user_id = $1 AND f.status = 'completed' AND f.outcome_type = 'played'
               AND m.is_official = true
               AND m.status IN ('in_progress', 'awaiting_confirmation', 'completed') AND m.test_only = false
             GROUP BY t.id, t.name, s.id, s.name, l.id, l.name ORDER BY l.name, s.name, t.name`, [userId]
          ),
          () => client.query(
            `WITH historical_teams AS (
               SELECT DISTINCT tr.team_id, tr.league_id, tr.season_id
               FROM team_registrations tr WHERE tr.user_id = $1
             )
             SELECT t.name AS team_name, s.name AS season_name, l.name AS league_name,
               count(DISTINCT m.id)::bigint AS matches_played,
               count(DISTINCT m.id) FILTER (WHERE sb.winner_side = 1 AND m.home_team_id = t.id OR sb.winner_side = 2 AND m.away_team_id = t.id)::bigint AS matches_won,
               count(DISTINCT m.id) FILTER (WHERE sb.winner_side IS NULL)::bigint AS matches_drawn,
               count(DISTINCT m.id) FILTER (WHERE sb.winner_side IS NOT NULL AND NOT (
                 sb.winner_side = 1 AND m.home_team_id = t.id OR sb.winner_side = 2 AND m.away_team_id = t.id
               ))::bigint AS matches_lost,
               round(100.0 * count(DISTINCT m.id) FILTER (WHERE
                 (sb.winner_side = 1 AND m.home_team_id = t.id) OR (sb.winner_side = 2 AND m.away_team_id = t.id)
               ) / nullif(count(DISTINCT m.id), 0), 2) AS match_win_percentage,
               count(DISTINCT m.id) FILTER (WHERE
                 ((m.home_team_id = t.id AND sb.home_score > sb.away_score AND sb.away_score = 0) OR
                  (m.away_team_id = t.id AND sb.away_score > sb.home_score AND sb.home_score = 0))
                 AND EXISTS (
                 SELECT 1 FROM match_frames played
                 WHERE played.match_id = m.id AND played.outcome_type = 'played'
                 ) AND NOT EXISTS (
                 SELECT 1 FROM match_frames awarded
                 WHERE awarded.match_id = m.id AND awarded.outcome_type IN ('forfeit', 'bye')
                 )
               )::bigint AS white_washes,
               sum(CASE WHEN m.home_team_id = t.id THEN sb.home_score ELSE sb.away_score END)::bigint AS frames_won,
               sum(CASE WHEN m.home_team_id = t.id THEN sb.away_score ELSE sb.home_score END)::bigint AS frames_lost,
               sum(sb.home_score + sb.away_score)::bigint AS frames_played,
               sum((SELECT count(*) FROM match_frames f
                    JOIN match_frame_events e ON e.match_id = f.match_id AND e.frame_number = f.frame_number
                    WHERE f.match_id = m.id AND f.status = 'completed' AND f.outcome_type = 'played' AND e.event_type = 'dish'
                      AND f.winner_side = CASE WHEN m.home_team_id = t.id THEN 1 ELSE 2 END))::bigint AS dishes,
               sum((SELECT count(*) FROM match_frames f
                    JOIN match_frame_events e ON e.match_id = f.match_id AND e.frame_number = f.frame_number
                    WHERE f.match_id = m.id AND f.status = 'completed' AND f.outcome_type = 'played' AND e.event_type = 'counter_dish'
                      AND f.winner_side = CASE WHEN m.home_team_id = t.id THEN 1 ELSE 2 END))::bigint AS counter_dishes,
               sum((SELECT count(*) FROM match_frames f
                    JOIN match_frame_events e ON e.match_id = f.match_id AND e.frame_number = f.frame_number
                    WHERE f.match_id = m.id AND f.status = 'completed' AND f.outcome_type = 'played' AND e.event_type = 'one_visit_clearance'
                      AND f.winner_side = CASE WHEN m.home_team_id = t.id THEN 1 ELSE 2 END))::bigint AS one_visit_clearances
             FROM historical_teams ht
             JOIN teams t ON t.id = ht.team_id
             JOIN seasons s ON s.id = ht.season_id
             JOIN leagues l ON l.id = ht.league_id
             JOIN matches m ON m.league_id = ht.league_id AND m.season_id = ht.season_id
               AND m.match_type = 'team_league' AND m.status = 'completed' AND m.test_only = false
               AND (m.home_team_id = t.id OR m.away_team_id = t.id)
               AND EXISTS (SELECT 1 FROM match_frames played
                 WHERE played.match_id = m.id AND played.outcome_type = 'played')
             JOIN match_scoreboard sb ON sb.match_id = m.id
             GROUP BY t.id, t.name, s.id, s.name, l.id, l.name ORDER BY l.name, s.name, t.name`, [userId]
          ),
          () => client.query(
            `SELECT entry.id AS partnership_id, coalesce(partner_profile.display_name, partner.name) AS partner_name,
               s.name AS season_name, l.name AS league_name,
               count(DISTINCT f.match_id) FILTER (WHERE m.status = 'completed')::bigint AS matches_played,
               count(DISTINCT f.match_id) FILTER (WHERE m.status = 'completed' AND sb.winner_side = self.side)::bigint AS matches_won,
               count(DISTINCT f.match_id) FILTER (WHERE m.status = 'completed' AND sb.winner_side IS NULL)::bigint AS matches_drawn,
               count(DISTINCT f.match_id) FILTER (WHERE m.status = 'completed' AND sb.winner_side IS NOT NULL AND sb.winner_side <> self.side)::bigint AS matches_lost,
               round(100.0 * count(DISTINCT f.match_id) FILTER (WHERE m.status = 'completed' AND sb.winner_side = self.side) /
                 nullif(count(DISTINCT f.match_id) FILTER (WHERE m.status = 'completed'), 0), 2) AS match_win_percentage,
               count(f.frame_number)::bigint AS frames_played,
               count(f.frame_number) FILTER (WHERE f.winner_side = fp.side)::bigint AS frames_won,
               count(f.frame_number) FILTER (WHERE f.winner_side <> fp.side)::bigint AS frames_lost,
               count(f.frame_number) FILTER (WHERE e.event_type = 'dish' AND f.winner_side = fp.side)::bigint AS dishes,
               count(f.frame_number) FILTER (WHERE e.event_type = 'counter_dish' AND f.winner_side = fp.side)::bigint AS counter_dishes,
               count(f.frame_number) FILTER (WHERE e.event_type = 'one_visit_clearance' AND f.winner_side = fp.side)::bigint AS one_visit_clearances,
               count(DISTINCT f.match_id) FILTER (WHERE
                 ((self.side = 1 AND sb.winner_side = 1 AND sb.away_score = 0) OR
                  (self.side = 2 AND sb.winner_side = 2 AND sb.home_score = 0))
                 AND EXISTS (SELECT 1 FROM match_frames played
                   WHERE played.match_id = m.id AND played.outcome_type = 'played')
                 AND NOT EXISTS (SELECT 1 FROM match_frames awarded
                   WHERE awarded.match_id = m.id AND awarded.outcome_type IN ('forfeit', 'bye'))
               )::bigint AS white_washes
             FROM matches m
             JOIN match_doubles_league_sides side ON side.match_id = m.id
             JOIN competition_entries entry ON entry.id = side.entry_id
             JOIN match_participants self ON self.match_id = m.id AND self.side = side.side AND self.user_id = $1
             JOIN match_participants partner_snapshot ON partner_snapshot.match_id = m.id
               AND partner_snapshot.side = self.side AND partner_snapshot.user_id <> self.user_id
             JOIN "user" partner ON partner.id = partner_snapshot.user_id
             LEFT JOIN player_profiles partner_profile ON partner_profile.user_id = partner.id
             JOIN match_frame_players fp ON fp.match_id = m.id AND fp.user_id = self.user_id AND fp.side = self.side
             JOIN match_frames f ON f.match_id = fp.match_id AND f.frame_number = fp.frame_number
               AND f.status = 'completed' AND f.outcome_type = 'played'
             JOIN match_scoreboard sb ON sb.match_id = m.id
             JOIN seasons s ON s.id = m.season_id JOIN leagues l ON l.id = m.league_id
             LEFT JOIN match_frame_events e ON e.match_id = f.match_id AND e.frame_number = f.frame_number AND e.user_id = fp.user_id
             WHERE m.match_type = 'doubles_league'
               AND m.status IN ('in_progress', 'awaiting_confirmation', 'completed') AND m.test_only = false
               AND m.is_official = true
             GROUP BY entry.id, partner.id, partner_profile.display_name, partner.name, s.id, s.name, l.id, l.name
             ORDER BY l.name, s.name, partner_name`, [userId]
          ),
          () => client.query(
            `SELECT m.match_type, count(DISTINCT m.id)::bigint AS white_washes
             FROM matches m JOIN match_scoreboard sb ON sb.match_id = m.id
             JOIN match_participants mp ON mp.match_id = m.id AND mp.user_id = $1
             WHERE m.status = 'completed' AND m.test_only = false
               AND m.match_type IN ('singles_league', 'doubles_league', 'competitive_singles', 'tournament_flyer', 'practice', 'casual_singles')
               AND ((m.match_type IN ('practice', 'casual_singles') AND m.is_official = false)
                 OR (m.match_type IN ('singles_league', 'doubles_league', 'competitive_singles', 'tournament_flyer') AND m.is_official = true))
               AND ((mp.side = 1 AND sb.winner_side = 1 AND sb.away_score = 0)
                 OR (mp.side = 2 AND sb.winner_side = 2 AND sb.home_score = 0))
               AND EXISTS (
                 SELECT 1 FROM match_frames played
                 WHERE played.match_id = m.id AND played.outcome_type = 'played'
               )
               AND NOT EXISTS (
                 SELECT 1 FROM match_frames awarded
                 WHERE awarded.match_id = m.id AND awarded.outcome_type IN ('forfeit', 'bye')
               )
               AND EXISTS (
                 SELECT 1 FROM match_frame_players fp JOIN match_frames f
                   ON f.match_id = fp.match_id AND f.frame_number = fp.frame_number
                 WHERE fp.match_id = m.id AND fp.user_id = mp.user_id
                   AND f.status = 'completed' AND f.outcome_type = 'played'
               )
             GROUP BY m.match_type`, [userId]
          ),
          () => client.query(
            `WITH flyer_singles_formats AS (
               SELECT snapshot.match_id,
                 bool_and(snapshot_frame.frame_type = 'singles') AS all_frames_singles
               FROM match_format_snapshots snapshot
               JOIN match_format_snapshot_frames snapshot_frame ON snapshot_frame.snapshot_id = snapshot.id
               GROUP BY snapshot.match_id
             ), eligible_matches AS (
               SELECT m.id, m.completed_at, viewer.side AS viewer_side,
                 opponent.user_id AS opponent_user_id,
                 coalesce(opponent_profile.display_name, opponent_user.name) AS opponent_name,
                 sb.winner_side
               FROM matches m
               JOIN match_participants viewer ON viewer.match_id = m.id AND viewer.user_id = $1
               JOIN match_participants opponent ON opponent.match_id = m.id
                 AND opponent.side <> viewer.side AND opponent.user_id <> viewer.user_id
               JOIN "user" opponent_user ON opponent_user.id = opponent.user_id
               LEFT JOIN player_profiles opponent_profile ON opponent_profile.user_id = opponent.user_id
               JOIN match_scoreboard sb ON sb.match_id = m.id
               LEFT JOIN flyer_singles_formats fsf ON fsf.match_id = m.id
               WHERE m.match_type IN ('singles_league', 'competitive_singles', 'tournament_flyer')
                 AND m.status = 'completed' AND m.test_only = false AND m.is_official = true
                 AND (m.match_type IN ('singles_league', 'competitive_singles') OR fsf.all_frames_singles = true)
                 AND (SELECT count(DISTINCT side_player.user_id) FROM match_participants side_player
                   WHERE side_player.match_id = m.id AND side_player.side = 1) = 1
                 AND (SELECT count(DISTINCT side_player.user_id) FROM match_participants side_player
                   WHERE side_player.match_id = m.id AND side_player.side = 2) = 1
                 AND EXISTS (SELECT 1 FROM match_frames played
                   WHERE played.match_id = m.id AND played.status = 'completed' AND played.outcome_type = 'played')
             ), match_totals AS (
               SELECT opponent_user_id, max(opponent_name) AS opponent_name,
                 count(*)::bigint AS matches_played,
                 count(*) FILTER (WHERE winner_side = viewer_side)::bigint AS matches_won,
                 count(*) FILTER (WHERE winner_side IS NULL)::bigint AS matches_drawn,
                 count(*) FILTER (WHERE winner_side IS NOT NULL AND winner_side <> viewer_side)::bigint AS matches_lost,
                 round(100.0 * count(*) FILTER (WHERE winner_side = viewer_side) / nullif(count(*), 0), 2) AS match_win_percentage,
                 max(completed_at) AS last_played_at
               FROM eligible_matches GROUP BY opponent_user_id
             ), frame_totals AS (
               SELECT em.opponent_user_id,
                 count(*)::bigint AS frames_played,
                 count(*) FILTER (WHERE f.winner_side = em.viewer_side)::bigint AS frames_won,
                 count(*) FILTER (WHERE f.winner_side <> em.viewer_side)::bigint AS frames_lost,
                 count(*) FILTER (WHERE e.event_type = 'dish' AND f.winner_side = em.viewer_side)::bigint AS dishes,
                 count(*) FILTER (WHERE e.event_type = 'counter_dish' AND f.winner_side = em.viewer_side)::bigint AS counter_dishes,
                 count(*) FILTER (WHERE e.event_type = 'one_visit_clearance' AND f.winner_side = em.viewer_side)::bigint AS one_visit_clearances
               FROM eligible_matches em
               JOIN match_frame_players fp ON fp.match_id = em.id AND fp.user_id = $1 AND fp.side = em.viewer_side
               JOIN match_frames f ON f.match_id = fp.match_id AND f.frame_number = fp.frame_number
                 AND f.status = 'completed' AND f.outcome_type = 'played'
               LEFT JOIN match_frame_events e ON e.match_id = f.match_id AND e.frame_number = f.frame_number
                 AND e.user_id = $1
               GROUP BY em.opponent_user_id
             )
             SELECT mt.opponent_name, mt.matches_played, mt.matches_won, mt.matches_drawn, mt.matches_lost,
               mt.match_win_percentage, coalesce(ft.frames_played, 0)::bigint AS frames_played,
               coalesce(ft.frames_won, 0)::bigint AS frames_won,
               coalesce(ft.frames_lost, 0)::bigint AS frames_lost,
               coalesce(ft.dishes, 0)::bigint AS dishes,
               coalesce(ft.counter_dishes, 0)::bigint AS counter_dishes,
               coalesce(ft.one_visit_clearances, 0)::bigint AS one_visit_clearances
             FROM match_totals mt LEFT JOIN frame_totals ft ON ft.opponent_user_id = mt.opponent_user_id
             ORDER BY mt.last_played_at DESC, mt.opponent_name`, [userId]
          ),
          () => client.query(
            `WITH flyer_doubles_formats AS (
               SELECT snapshot.match_id,
                 bool_and(snapshot_frame.frame_type = 'doubles') AS all_frames_doubles
               FROM match_format_snapshots snapshot
               JOIN match_format_snapshot_frames snapshot_frame ON snapshot_frame.snapshot_id = snapshot.id
               GROUP BY snapshot.match_id
             ), registered_side_players AS (
               SELECT DISTINCT participant.match_id,participant.side,participant.user_id,
                 coalesce(profile.display_name,account.name) AS display_name
               FROM match_participants participant
               JOIN "user" account ON account.id=participant.user_id
               LEFT JOIN player_profiles profile ON profile.user_id=participant.user_id
             ), partnerships AS (
               SELECT match_id,side,array_agg(user_id ORDER BY user_id) AS member_ids,
                 string_agg(display_name,' & ' ORDER BY display_name,user_id) AS partnership_name,
                 count(*)::integer AS registered_player_count
               FROM registered_side_players GROUP BY match_id,side
             ), eligible_matches AS (
               SELECT m.id,m.completed_at,viewer.side AS viewer_side,
                 opposing.member_ids AS opponent_player_ids,opposing.partnership_name AS opponent_name,
                 sb.winner_side
               FROM matches m
               JOIN match_participants viewer ON viewer.match_id=m.id AND viewer.user_id=$1
               JOIN partnerships own_side ON own_side.match_id=m.id AND own_side.side=viewer.side
                 AND own_side.registered_player_count=2
               JOIN partnerships opposing ON opposing.match_id=m.id AND opposing.side<>viewer.side
                 AND opposing.registered_player_count=2
               JOIN match_scoreboard sb ON sb.match_id=m.id
               LEFT JOIN flyer_doubles_formats fdf ON fdf.match_id=m.id
               WHERE m.match_type IN ('doubles_league','tournament_flyer')
                 AND m.status='completed' AND m.test_only=false AND m.is_official=true
                 AND (m.match_type='doubles_league' OR fdf.all_frames_doubles=true)
                 AND EXISTS (
                   SELECT 1 FROM match_frame_players viewer_frame
                   JOIN match_frames played_frame ON played_frame.match_id=viewer_frame.match_id
                     AND played_frame.frame_number=viewer_frame.frame_number
                   WHERE viewer_frame.match_id=m.id AND viewer_frame.user_id=$1
                     AND played_frame.status='completed' AND played_frame.outcome_type='played'
                 )
             ), match_totals AS (
               SELECT opponent_player_ids,max(opponent_name) AS opponent_name,
                 count(*)::bigint AS matches_played,
                 sum(0.5::numeric) FILTER (WHERE winner_side=viewer_side) AS matches_won,
                 count(*) FILTER (WHERE winner_side=viewer_side)::bigint AS matches_won_actual,
                 count(*) FILTER (WHERE winner_side IS NULL)::bigint AS matches_drawn,
                 sum(0.5::numeric) FILTER (WHERE winner_side IS NOT NULL AND winner_side<>viewer_side) AS matches_lost,
                 count(*) FILTER (WHERE winner_side IS NOT NULL AND winner_side<>viewer_side)::bigint AS matches_lost_actual,
                 round(100.0*count(*) FILTER (WHERE winner_side=viewer_side)/nullif(count(*),0),2) AS match_win_percentage,
                 max(completed_at) AS last_played_at
               FROM eligible_matches GROUP BY opponent_player_ids
             ), frame_totals AS (
               SELECT opponent_player_ids,count(*)::bigint AS frames_played,
                 count(*) FILTER (WHERE frame.winner_side=eligible.viewer_side)::bigint AS frames_won,
                 count(*) FILTER (WHERE frame.winner_side<>eligible.viewer_side)::bigint AS frames_lost,
                 count(*) FILTER (WHERE event.event_type='dish' AND frame.winner_side=eligible.viewer_side)::bigint AS dishes,
                 count(*) FILTER (WHERE event.event_type='counter_dish' AND frame.winner_side=eligible.viewer_side)::bigint AS counter_dishes,
                 count(*) FILTER (WHERE event.event_type='one_visit_clearance' AND frame.winner_side=eligible.viewer_side)::bigint AS one_visit_clearances
               FROM eligible_matches eligible
               JOIN match_frame_players viewer_frame ON viewer_frame.match_id=eligible.id
                 AND viewer_frame.user_id=$1 AND viewer_frame.side=eligible.viewer_side
               JOIN match_frames frame ON frame.match_id=viewer_frame.match_id
                 AND frame.frame_number=viewer_frame.frame_number
                 AND frame.status='completed' AND frame.outcome_type='played'
               LEFT JOIN match_frame_events event ON event.match_id=frame.match_id
                 AND event.frame_number=frame.frame_number AND event.user_id=$1
               GROUP BY opponent_player_ids
             )
             SELECT totals.opponent_name,totals.matches_played,totals.matches_won,totals.matches_won_actual,
               totals.matches_drawn,totals.matches_lost,totals.matches_lost_actual,totals.match_win_percentage,
               coalesce(frames.frames_played,0)::bigint AS frames_played,
               coalesce(frames.frames_won,0)::bigint AS frames_won,
               coalesce(frames.frames_lost,0)::bigint AS frames_lost,
               coalesce(frames.dishes,0)::bigint AS dishes,
               coalesce(frames.counter_dishes,0)::bigint AS counter_dishes,
               coalesce(frames.one_visit_clearances,0)::bigint AS one_visit_clearances
             FROM match_totals totals LEFT JOIN frame_totals frames USING(opponent_player_ids)
             ORDER BY totals.last_played_at DESC,totals.opponent_name`, [userId]
          ),
          () => client.query(
            `WITH practice_doubles_formats AS (
               SELECT snapshot.match_id,
                 coalesce(bool_and(snapshot_frame.frame_type = 'doubles'), false) AS all_frames_doubles
               FROM match_format_snapshots snapshot
               LEFT JOIN match_format_snapshot_frames snapshot_frame ON snapshot_frame.snapshot_id = snapshot.id
               GROUP BY snapshot.match_id
             ), practice_matches AS (
               SELECT m.id, m.completed_at, m.status AS match_status, viewer.side AS viewer_side,
                 opponent.user_id AS opponent_user_id,
                 coalesce(opponent_profile.display_name, opponent_user.name) AS opponent_name,
                 CASE WHEN m.status = 'completed' THEN sb.winner_side END AS winner_side,
                 coalesce(pdf.all_frames_doubles, false) AS is_doubles_match
               FROM matches m
               JOIN match_participants viewer ON viewer.match_id = m.id AND viewer.user_id = $1
               JOIN match_participants opponent ON opponent.match_id = m.id
                 AND opponent.user_id <> $1 AND opponent.side <> viewer.side
               JOIN "user" opponent_user ON opponent_user.id = opponent.user_id
               LEFT JOIN player_profiles opponent_profile ON opponent_profile.user_id = opponent.user_id
               JOIN match_scoreboard sb ON sb.match_id = m.id
               LEFT JOIN practice_doubles_formats pdf ON pdf.match_id = m.id
               WHERE m.match_type = 'practice'
                 AND m.status IN ('in_progress', 'awaiting_confirmation', 'completed', 'cancelled') AND m.test_only = false
                 AND m.is_official = false
                 AND EXISTS (
                   SELECT 1 FROM match_frame_players played_player
                   JOIN match_frames played_frame ON played_frame.match_id = played_player.match_id
                     AND played_frame.frame_number = played_player.frame_number
                   WHERE played_player.match_id = m.id AND played_player.user_id = $1
                     AND played_frame.status = 'completed' AND played_frame.outcome_type = 'played'
                 )
             ), match_totals AS (
               SELECT opponent_user_id, max(opponent_name) AS opponent_name,
                 count(*) FILTER (WHERE match_status = 'completed')::bigint AS matches_played,
                 sum(CASE WHEN is_doubles_match THEN 0.5::numeric ELSE 1::numeric END)
                   FILTER (WHERE winner_side = viewer_side) AS matches_won,
                 count(*) FILTER (WHERE match_status = 'completed' AND winner_side = viewer_side)::bigint AS matches_won_actual,
                 count(*) FILTER (WHERE match_status = 'completed' AND winner_side IS NULL)::bigint AS matches_drawn,
                 sum(CASE WHEN is_doubles_match THEN 0.5::numeric ELSE 1::numeric END)
                   FILTER (WHERE winner_side IS NOT NULL AND winner_side <> viewer_side) AS matches_lost,
                 count(*) FILTER (WHERE winner_side IS NOT NULL AND winner_side <> viewer_side)::bigint AS matches_lost_actual,
                 round(100.0 * count(*) FILTER (WHERE match_status = 'completed' AND winner_side = viewer_side) /
                   nullif(count(*) FILTER (WHERE match_status = 'completed'), 0), 2) AS match_win_percentage,
                 max(completed_at) AS last_played_at
               FROM practice_matches GROUP BY opponent_user_id
             ), frame_totals AS (
               SELECT pm.opponent_user_id,
                 count(*)::bigint AS frames_played,
                 count(*) FILTER (WHERE f.winner_side = pm.viewer_side)::bigint AS frames_won,
                 count(*) FILTER (WHERE f.winner_side <> pm.viewer_side)::bigint AS frames_lost,
                 count(*) FILTER (WHERE e.event_type = 'dish' AND f.winner_side = pm.viewer_side)::bigint AS dishes,
                 count(*) FILTER (WHERE e.event_type = 'counter_dish' AND f.winner_side = pm.viewer_side)::bigint AS counter_dishes,
                 count(*) FILTER (WHERE e.event_type = 'one_visit_clearance' AND f.winner_side = pm.viewer_side)::bigint AS one_visit_clearances
               FROM practice_matches pm
               JOIN match_frame_players fp ON fp.match_id = pm.id AND fp.user_id = $1 AND fp.side = pm.viewer_side
               JOIN match_frames f ON f.match_id = pm.id AND f.frame_number = fp.frame_number
               LEFT JOIN match_frame_events e ON e.match_id = f.match_id AND e.frame_number = f.frame_number
                 AND e.user_id = $1
               WHERE f.status = 'completed' AND f.outcome_type = 'played'
               GROUP BY pm.opponent_user_id
             )
             SELECT mt.opponent_name, mt.matches_played, mt.matches_won, mt.matches_drawn, mt.matches_lost,
               mt.match_win_percentage, coalesce(ft.frames_played, 0)::bigint AS frames_played,
               coalesce(ft.frames_won, 0)::bigint AS frames_won,
               coalesce(ft.frames_lost, 0)::bigint AS frames_lost,
               coalesce(ft.dishes, 0)::bigint AS dishes,
               coalesce(ft.counter_dishes, 0)::bigint AS counter_dishes,
               coalesce(ft.one_visit_clearances, 0)::bigint AS one_visit_clearances
             FROM match_totals mt LEFT JOIN frame_totals ft ON ft.opponent_user_id = mt.opponent_user_id
             ORDER BY mt.last_played_at DESC, mt.opponent_name`, [userId]
          )
        ];
        const statisticsResults = [];
        // Keep these reads on the same repeatable-read snapshot, but execute
        // them serially: pg Client does not support overlapping query calls.
        for (const runQuery of statisticsQueryRunners) statisticsResults.push(await runQuery());
        const [formatResult, provisionalFlyerResult, teamContributionResult, teamOverallResult, doublesResult, whiteWashResult,
          competitiveHeadToHeadResult, competitiveDoublesHeadToHeadResult, practiceHeadToHeadResult] = statisticsResults;

        const whiteWashesByFormat = new Map(whiteWashResult.rows.map((row) => [row.match_type, asCount(row.white_washes)]));
        const byFormat = Object.fromEntries(formatResult.rows.map((row) => [
          row.match_type,
          withWhiteWashes(row, whiteWashesByFormat)
        ]));
        // Money Match remains a separate result category until the owner
        // approves whether it belongs in competitive career totals.
        const competitiveTypes = new Set([
          "team_league", "singles_league", "doubles_league", "competitive_singles", "tournament_flyer"
        ]);
        const competitiveFormats = Object.entries(byFormat)
          .filter(([format]) => competitiveTypes.has(format)).map(([, value]) => value);
        const practice = byFormat.practice ?? {
          ...metrics(), whiteWashes: whiteWashesByFormat.get("practice") ?? 0
        };
        const casualSingles = byFormat.casual_singles ?? {
          ...metrics(), whiteWashes: whiteWashesByFormat.get("casual_singles") ?? 0
        };
        const competitive = {
          matchesPlayed: competitiveFormats.reduce((sum, value) => sum + value.matchesPlayed, 0),
          matchesWon: competitiveFormats.reduce((sum, value) => sum + value.matchesWon, 0),
          matchesWonActual: competitiveFormats.reduce((sum, value) => sum + value.matchesWonActual, 0),
          matchesDrawn: competitiveFormats.reduce((sum, value) => sum + value.matchesDrawn, 0),
          matchesLost: competitiveFormats.reduce((sum, value) => sum + value.matchesLost, 0),
          matchesLostActual: competitiveFormats.reduce((sum, value) => sum + value.matchesLostActual, 0),
          framesPlayed: competitiveFormats.reduce((sum, value) => sum + value.framesPlayed, 0),
          framesWon: competitiveFormats.reduce((sum, value) => sum + value.framesWon, 0),
          framesLost: competitiveFormats.reduce((sum, value) => sum + value.framesLost, 0),
          dishes: competitiveFormats.reduce((sum, value) => sum + value.dishes, 0),
          counterDishes: competitiveFormats.reduce((sum, value) => sum + value.counterDishes, 0),
          oneVisitClearances: competitiveFormats.reduce((sum, value) => sum + value.oneVisitClearances, 0),
          whiteWashes: competitiveFormats.reduce((sum, value) => sum + (value.whiteWashes ?? 0), 0)
        };
        competitive.matchWinPercentage = competitive.matchesPlayed
          ? Number((100 * competitive.matchesWonActual / competitive.matchesPlayed).toFixed(2)) : null;
        competitive.frameDifference = competitive.framesWon - competitive.framesLost;
        competitive.frameWinPercentage = competitive.framesPlayed
          ? Number((100 * competitive.framesWon / competitive.framesPlayed).toFixed(2)) : null;

        const mapRows = (result, { includeWhiteWashes = true } = {}) => result.rows.map((row) => ({
          teamName: row.team_name,
          seasonName: row.season_name,
          leagueName: row.league_name,
          ...metrics(row),
          whiteWashes: includeWhiteWashes ? asCount(row.white_washes) : null
        }));
        const mapTeamOverallRows = (result) => result.rows.map((row) => ({
          teamName: row.team_name,
          seasonName: row.season_name,
          leagueName: row.league_name,
          ...metrics(row),
          framesPlayed: null,
          framesCredited: asCount(row.frames_played),
          whiteWashes: asCount(row.white_washes)
        }));
        const mapPartnerships = (result) => result.rows.map((row) => ({
          seasonName: row.season_name,
          leagueName: row.league_name,
          partnerName: row.partner_name,
          ...metrics(row),
          whiteWashes: asCount(row.white_washes)
        }));
        const practiceHeadToHead = practiceHeadToHeadResult.rows.map((row) => ({
          opponentName: String(row.opponent_name || "Practice player"),
          ...metrics(row)
        }));
        const competitiveHeadToHead = competitiveHeadToHeadResult.rows.map((row) => ({
          opponentName: String(row.opponent_name || "Registered player"),
          ...metrics(row)
        }));
        const competitiveDoublesHeadToHead = competitiveDoublesHeadToHeadResult.rows.map((row) => ({
          opponentName: String(row.opponent_name || "Registered Doubles partnership"),
          ...metrics(row)
        }));
        const provisionalFlyerRow = provisionalFlyerResult.rows[0] || {};
        const provisionalFlyer = {
          matchesInProgress: asCount(provisionalFlyerRow.matches_in_progress),
          matchesAwaitingConfirmation: asCount(provisionalFlyerRow.matches_awaiting_confirmation),
          matchesDisputed: asCount(provisionalFlyerRow.matches_disputed),
          matchesCancelled: asCount(provisionalFlyerRow.matches_cancelled),
          matchesWithSavedFrames: asCount(provisionalFlyerRow.matches_with_saved_frames),
          framesPlayed: asCount(provisionalFlyerRow.frames_played),
          framesWon: asCount(provisionalFlyerRow.frames_won),
          framesLost: asCount(provisionalFlyerRow.frames_lost),
          dishes: asCount(provisionalFlyerRow.dishes),
          counterDishes: asCount(provisionalFlyerRow.counter_dishes),
          oneVisitClearances: asCount(provisionalFlyerRow.one_visit_clearances)
        };

        return {
          competitive,
          competitiveHeadToHead,
          competitiveDoublesHeadToHead,
          byFormat,
          team: {
            playerContributions: mapRows(teamContributionResult, { includeWhiteWashes: false }),
            overallResults: mapTeamOverallRows(teamOverallResult)
          },
          doublesPartnerships: mapPartnerships(doublesResult),
          practice,
          casualSingles,
          practiceHeadToHead,
          provisionalFlyer,
          capability: {
            oneVisitClearances: oneVisitClearanceEnabled ? "persisted_from_played_frames" : "schema_not_enabled",
            sets: "not_supported",
            whiteWashes: "derived_from_current_final_results",
            casualStatistics: "separate",
            moneyMatchCareerTotals: "awaiting_owner_policy"
          }
        };
      });
    }
  };
}
