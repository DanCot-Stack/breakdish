import { LeagueStoreError } from "./league-store.js";
import { calculateStandings, StandingsDataError, validateStandingsRules } from "./standings.js";

const TYPES = new Set(["team_league", "singles_league", "doubles_league"]);
const DECISIONS = new Set(["side_one_win", "side_two_win", "draw", "exclude"]);
const SCORE_CHANGE_ACTIONS = ["frame_result_entered", "frame_result_changed", "bye_entered", "admin_amendment"];

function invalid(message) {
  throw new LeagueStoreError(400, message);
}

function cleanUuid(value, label) {
  if (typeof value !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)) {
    invalid(`Enter a valid ${label}.`);
  }
  return value;
}

function cleanType(value) {
  if (!TYPES.has(value)) invalid("Choose Team, Singles or Doubles League standings.");
  return value;
}

function cleanReason(value, label = "reason") {
  const reason = typeof value === "string" ? value.trim() : "";
  if (!reason || reason.length > 1000) invalid(`Enter a ${label} in 1,000 characters or fewer.`);
  return reason;
}

function mapRule(row) {
  let tieBreakers = row.tie_breakers;
  if (typeof tieBreakers === "string") {
    try { tieBreakers = JSON.parse(tieBreakers); } catch { tieBreakers = null; }
  }
  return {
    id: row.id,
    leagueId: row.league_id,
    seasonId: row.season_id,
    competitionType: row.competition_type,
    version: Number(row.version),
    winPoints: Number(row.win_points),
    drawPoints: row.draw_points == null ? null : Number(row.draw_points),
    lossPoints: Number(row.loss_points),
    drawsAllowed: row.draws_allowed === true,
    tieBreakers,
    forfeitPolicy: row.forfeit_policy,
    cancelledPolicy: row.cancelled_policy,
    postponedPolicy: row.postponed_policy,
    createdBy: row.created_by,
    createdAt: row.created_at,
    publicationState: row.publication_state ?? "unpublished",
    publishedAt: row.published_at ?? null
  };
}

function mapDecision(row) {
  if (!row.decision_id) return null;
  return {
    outcome: row.decision_outcome,
    authorized: row.decision_current === true
  };
}

async function withTransaction(database, actorId, work, { readOnly = false, repeatableRead = false } = {}) {
  const client = await database.connect();
  try {
    await client.query(readOnly
      ? "BEGIN READ ONLY ISOLATION LEVEL REPEATABLE READ"
      : repeatableRead ? "BEGIN ISOLATION LEVEL REPEATABLE READ" : "BEGIN");
    if (actorId) await client.query("SELECT set_config('breakdish.actor_user_id', $1, true)", [actorId]);
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    try { await client.query("ROLLBACK"); } catch { /* Preserve the original failure. */ }
    if (error instanceof LeagueStoreError) throw error;
    if (error.constraint?.startsWith("league_standings_")) {
      throw new LeagueStoreError(409, "That standings change conflicts with the current league rules or result history.");
    }
    if (error.code === "23505") throw new LeagueStoreError(409, "That standings version or decision already exists.");
    if (error.code === "23503") throw new LeagueStoreError(404, "A referenced league, season, fixture or account could not be found.");
    if (error.code === "23514") throw new LeagueStoreError(409, "That standings change conflicts with the current league rules or result history.");
    throw error;
  } finally {
    client.release();
  }
}

async function lockSeason(client, leagueId, seasonId) {
  const result = await client.query(
    "SELECT id FROM seasons WHERE id = $1 AND league_id = $2 FOR UPDATE",
    [seasonId, leagueId]
  );
  if (!result.rows[0]) throw new LeagueStoreError(404, "This league season could not be found.");
}

async function requireLeagueManager(client, leagueId, actorId) {
  const result = await client.query(
    `SELECT role FROM league_memberships
     WHERE league_id = $1 AND user_id = $2 AND status = 'active'
       AND role IN ('owner', 'administrator') FOR UPDATE`,
    [leagueId, actorId]
  );
  if (!result.rows[0]) throw new LeagueStoreError(403, "Only an active league owner or administrator can manage official standings.");
}

async function loadRuleVersion(client, leagueId, seasonId, type, versionId = null) {
  const values = [leagueId, seasonId, type];
  const versionFilter = versionId ? `AND rv.id = $${values.push(versionId)}` : "";
  const result = await client.query(
    `SELECT rv.* FROM league_standings_rule_versions rv
     WHERE rv.league_id = $1 AND rv.season_id = $2 AND rv.competition_type = $3 ${versionFilter}
     ORDER BY rv.version DESC LIMIT 1`,
    values
  );
  return result.rows[0] ? mapRule(result.rows[0]) : null;
}

async function loadStandingsSource(client, leagueId, seasonId, rule) {
  const type = rule.competitionType;
  let competitors;
  if (type === "team_league") {
    const result = await client.query(
      `SELECT id, name FROM teams WHERE league_id = $1 AND season_id = $2 ORDER BY id`,
      [leagueId, seasonId]
    );
    competitors = result.rows.map((row) => ({ id: row.id, name: row.name }));
  } else if (type === "singles_league") {
    const result = await client.query(
      `SELECT DISTINCT u.id, coalesce(p.display_name, u.name) AS name
       FROM competition_entries ce
       JOIN competition_entry_participants ep ON ep.entry_id = ce.id
       JOIN "user" u ON u.id = ep.user_id
       LEFT JOIN player_profiles p ON p.user_id = u.id
       WHERE ce.entry_type = 'singles_league' AND ce.status = 'approved'
         AND ce.league_id = $1 AND ce.season_id = $2
         AND (SELECT count(*) FROM competition_entry_participants all_ep WHERE all_ep.entry_id = ce.id) = 1
       ORDER BY u.id`,
      [leagueId, seasonId]
    );
    competitors = result.rows.map((row) => ({ id: row.id, name: row.name }));
  } else {
    const result = await client.query(
      `SELECT ce.id, string_agg(coalesce(p.display_name, u.name), ' / ' ORDER BY coalesce(p.display_name, u.name), u.id) AS name
       FROM competition_entries ce
       JOIN competition_entry_participants ep ON ep.entry_id = ce.id
       JOIN "user" u ON u.id = ep.user_id
       LEFT JOIN player_profiles p ON p.user_id = u.id
       WHERE ce.entry_type = 'doubles_league' AND ce.status = 'approved'
         AND ce.league_id = $1 AND ce.season_id = $2
         AND (SELECT count(*) FROM competition_entry_participants all_ep WHERE all_ep.entry_id = ce.id) = 2
       GROUP BY ce.id ORDER BY ce.id`,
      [leagueId, seasonId]
    );
    competitors = result.rows.map((row) => ({ id: row.id, name: row.name }));
  }

  const sideSelect = type === "team_league"
    ? "m.home_team_id AS side_one_id, m.away_team_id AS side_two_id"
    : type === "singles_league"
      ? `max(mp.user_id) FILTER (WHERE mp.side = 1) AS side_one_id,
         max(mp.user_id) FILTER (WHERE mp.side = 2) AS side_two_id,
         count(mp.user_id) FILTER (WHERE mp.side = 1)::integer AS side_one_count,
         count(mp.user_id) FILTER (WHERE mp.side = 2)::integer AS side_two_count`
      : `max(ds.entry_id) FILTER (WHERE ds.side = 1) AS side_one_id,
         max(ds.entry_id) FILTER (WHERE ds.side = 2) AS side_two_id`;
  const sideJoin = type === "team_league"
    ? ""
    : type === "singles_league"
      ? "LEFT JOIN match_participants mp ON mp.match_id = m.id"
      : "LEFT JOIN match_doubles_league_sides ds ON ds.match_id = m.id";
  const groupBy = "GROUP BY m.id, sb.home_score, sb.away_score, fs.race_to, " +
    "decision.id, decision.outcome, decision.occurred_at, score_change.latest_at";
  const matchesResult = await client.query(
    `SELECT m.id, m.match_type, m.status, m.is_official, m.test_only,
       ${sideSelect}, sb.home_score AS side_one_frames, sb.away_score AS side_two_frames,
       fs.race_to, EXISTS (SELECT 1 FROM match_frames award
         WHERE award.match_id = m.id AND award.outcome_type IN ('forfeit', 'bye')) AS has_forfeit,
       decision.id AS decision_id, decision.outcome AS decision_outcome,
       (decision.id IS NOT NULL AND (score_change.latest_at IS NULL OR decision.occurred_at > score_change.latest_at)) AS decision_current
     FROM matches m
     JOIN match_scoreboard sb ON sb.match_id = m.id
     LEFT JOIN match_format_snapshots fs ON fs.match_id = m.id
     ${sideJoin}
     LEFT JOIN LATERAL (
       SELECT d.id, d.outcome, d.occurred_at
       FROM league_standings_result_decisions d
       WHERE d.match_id = m.id ORDER BY d.revision DESC LIMIT 1
     ) decision ON true
     LEFT JOIN LATERAL (
       SELECT max(a.occurred_at) AS latest_at FROM match_audit_events a
       WHERE a.match_id = m.id AND a.action_type = ANY($4::text[])
     ) score_change ON true
     WHERE m.league_id = $1 AND m.season_id = $2 AND m.match_type = $3
     ${groupBy}
     ORDER BY m.id`,
    [leagueId, seasonId, type, SCORE_CHANGE_ACTIONS]
  );
  const matches = matchesResult.rows.map((row) => ({
    id: row.id,
    matchType: row.match_type,
    status: row.status,
    isOfficial: row.is_official === true,
    testOnly: row.test_only === true,
    sideOneId: row.side_one_id ?? null,
    sideTwoId: row.side_two_id ?? null,
    sideOneFrames: Number(row.side_one_frames || 0),
    sideTwoFrames: Number(row.side_two_frames || 0),
    raceTo: row.race_to == null ? null : Number(row.race_to),
    hasForfeit: row.has_forfeit === true,
    ...(row.decision_id ? {
      decision: { outcome: row.decision_outcome, authorized: row.decision_current === true }
    } : {})
  }));

  for (const match of matches) {
    if (type === "singles_league" && match.status === "completed") {
      const row = matchesResult.rows.find((item) => item.id === match.id);
      if (Number(row.side_one_count) !== 1 || Number(row.side_two_count) !== 1) {
        throw new StandingsDataError("A completed Singles fixture has incomplete participant attribution.");
      }
    }
  }
  return { competitors, matches };
}

async function deriveTable(client, leagueId, seasonId, rule) {
  try {
    const source = await loadStandingsSource(client, leagueId, seasonId, rule);
    return calculateStandings({ rules: rule, ...source });
  } catch (error) {
    if (error instanceof StandingsDataError) {
      throw new LeagueStoreError(409, "The official table is withheld while completed fixture data is reconciled.");
    }
    throw error;
  }
}

export function createStandingsStore(database) {
  return {
    async createRuleVersion(leagueId, seasonId, actorId, input) {
      const leagueKey = cleanUuid(leagueId, "league ID");
      const seasonKey = cleanUuid(seasonId, "season ID");
      const rule = validateStandingsRules(input);
      return withTransaction(database, actorId, async (client) => {
        await lockSeason(client, leagueKey, seasonKey);
        await requireLeagueManager(client, leagueKey, actorId);
        const next = await client.query(
          `SELECT coalesce(max(version), 0)::integer + 1 AS version
           FROM league_standings_rule_versions
           WHERE league_id = $1 AND season_id = $2 AND competition_type = $3`,
          [leagueKey, seasonKey, rule.competitionType]
        );
        const created = await client.query(
          `INSERT INTO league_standings_rule_versions
             (league_id, season_id, competition_type, version, win_points, draw_points, loss_points,
              draws_allowed, tie_breakers, forfeit_policy, cancelled_policy, postponed_policy, created_by)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10,$11,$12,$13)
           RETURNING *`,
          [leagueKey, seasonKey, rule.competitionType, next.rows[0].version, rule.winPoints, rule.drawPoints,
            rule.lossPoints, rule.drawsAllowed, JSON.stringify(rule.tieBreakers), rule.forfeitPolicy,
            rule.cancelledPolicy, rule.postponedPolicy, actorId]
        );
        return mapRule(created.rows[0]);
      });
    },

    async listRuleVersions(leagueId, seasonId, actorId, competitionType) {
      const leagueKey = cleanUuid(leagueId, "league ID");
      const seasonKey = cleanUuid(seasonId, "season ID");
      const type = cleanType(competitionType);
      return withTransaction(database, actorId, async (client) => {
        await requireLeagueManager(client, leagueKey, actorId);
        const result = await client.query(
          `SELECT rv.*,
             latest.event_type AS publication_state, latest.occurred_at AS published_at
           FROM league_standings_rule_versions rv
           LEFT JOIN LATERAL (
             SELECT event_type, occurred_at FROM league_standings_rule_events e
             WHERE e.rule_version_id = rv.id ORDER BY e.occurred_at DESC, e.id DESC LIMIT 1
           ) latest ON true
           WHERE rv.league_id = $1 AND rv.season_id = $2 AND rv.competition_type = $3
           ORDER BY rv.version DESC`,
          [leagueKey, seasonKey, type]
        );
        return result.rows.map(mapRule);
      });
    },

    async publishRuleVersion(leagueId, seasonId, actorId, versionId) {
      const leagueKey = cleanUuid(leagueId, "league ID");
      const seasonKey = cleanUuid(seasonId, "season ID");
      const versionKey = cleanUuid(versionId, "standings rule version ID");
      return withTransaction(database, actorId, async (client) => {
        await lockSeason(client, leagueKey, seasonKey);
        await requireLeagueManager(client, leagueKey, actorId);
        const rule = await loadRuleVersion(client, leagueKey, seasonKey, "team_league", versionKey)
          || await loadRuleVersion(client, leagueKey, seasonKey, "singles_league", versionKey)
          || await loadRuleVersion(client, leagueKey, seasonKey, "doubles_league", versionKey);
        if (!rule) throw new LeagueStoreError(404, "This standings rule version could not be found.");
        const latest = await loadRuleVersion(client, leagueKey, seasonKey, rule.competitionType);
        if (latest?.id !== rule.id) throw new LeagueStoreError(409, "Create a new standings version before publishing changes.");
        const table = await deriveTable(client, leagueKey, seasonKey, rule);
        if (!table.publishable) throw new LeagueStoreError(409, "Reconcile the incomplete or unsupported fixture results before publishing this table.");
        const result = await client.query(
          `INSERT INTO league_standings_rule_events(rule_version_id, event_type, actor_user_id)
           VALUES ($1, 'published', $2) RETURNING id, occurred_at`,
          [rule.id, actorId]
        );
        return { ...rule, publicationState: "published", publishedAt: result.rows[0].occurred_at };
      }, { repeatableRead: true });
    },

    async withdrawPublishedRules(leagueId, seasonId, competitionType, actorId, reason) {
      const leagueKey = cleanUuid(leagueId, "league ID");
      const seasonKey = cleanUuid(seasonId, "season ID");
      const type = cleanType(competitionType);
      const note = cleanReason(reason, "withdrawal reason");
      return withTransaction(database, actorId, async (client) => {
        await lockSeason(client, leagueKey, seasonKey);
        await requireLeagueManager(client, leagueKey, actorId);
        const current = await client.query(
          `SELECT rv.id FROM league_standings_rule_events e
           JOIN league_standings_rule_versions rv ON rv.id = e.rule_version_id
           WHERE rv.league_id = $1 AND rv.season_id = $2 AND rv.competition_type = $3
           ORDER BY e.occurred_at DESC, e.id DESC LIMIT 1 FOR UPDATE OF rv`,
          [leagueKey, seasonKey, type]
        );
        if (!current.rows[0]) throw new LeagueStoreError(404, "No published standings rules exist for this format.");
        const latestEvent = await client.query(
          "SELECT event_type FROM league_standings_rule_events WHERE rule_version_id = $1 ORDER BY occurred_at DESC, id DESC LIMIT 1",
          [current.rows[0].id]
        );
        if (latestEvent.rows[0]?.event_type !== "published") throw new LeagueStoreError(409, "These standings rules are not currently published.");
        await client.query(
          `INSERT INTO league_standings_rule_events(rule_version_id, event_type, reason, actor_user_id)
           VALUES ($1, 'withdrawn', $2, $3)`,
          [current.rows[0].id, note, actorId]
        );
        return { withdrawn: true };
      });
    },

    async getPublishedStandings(leagueId, seasonId, competitionType) {
      const leagueKey = cleanUuid(leagueId, "league ID");
      const seasonKey = cleanUuid(seasonId, "season ID");
      const type = cleanType(competitionType);
      return withTransaction(database, null, async (client) => {
        const result = await client.query(
          `SELECT rv.*, e.event_type AS publication_state, e.occurred_at AS published_at,
             l.name AS league_name, s.name AS season_name
           FROM league_standings_rule_events e
           JOIN league_standings_rule_versions rv ON rv.id = e.rule_version_id
           JOIN leagues l ON l.id = rv.league_id
           JOIN seasons s ON s.id = rv.season_id
           WHERE rv.league_id = $1 AND rv.season_id = $2 AND rv.competition_type = $3
             AND l.status IN ('open', 'active') AND s.status <> 'draft'
           ORDER BY e.occurred_at DESC, e.id DESC LIMIT 1`,
          [leagueKey, seasonKey, type]
        );
        const row = result.rows[0];
        if (!row || row.publication_state !== "published") return null;
        const rule = mapRule(row);
        const table = await deriveTable(client, leagueKey, seasonKey, rule);
        if (!table.publishable) {
          return {
            leagueName: row.league_name,
            seasonName: row.season_name,
            rulesVersion: rule.version,
            available: false,
            standings: []
          };
        }
        return {
          leagueName: row.league_name,
          seasonName: row.season_name,
          rulesVersion: rule.version,
          available: true,
          includedMatchCount: table.includedMatchCount,
          excludedMatchCount: table.excludedMatchCount,
          standings: table.standings
        };
      }, { readOnly: true });
    },

    async recordResultDecision(matchId, actorId, input) {
      const matchKey = cleanUuid(matchId, "match ID");
      const outcome = input?.outcome;
      if (!DECISIONS.has(outcome)) invalid("Choose a supported authorised result decision.");
      const reason = cleanReason(input?.reason, "decision reason");
      const supersedesId = input?.supersedesId == null ? null : cleanUuid(input.supersedesId, "previous decision ID");
      return withTransaction(database, actorId, async (client) => {
        const matchResult = await client.query(
          `SELECT id, league_id, match_type, status, test_only
           FROM matches WHERE id = $1 FOR UPDATE`, [matchKey]
        );
        const match = matchResult.rows[0];
        if (!match || !match.league_id || !TYPES.has(match.match_type) || match.test_only !== false ||
            !["completed", "cancelled"].includes(match.status)) {
          throw new LeagueStoreError(404, "This completed official league fixture could not be found.");
        }
        await requireLeagueManager(client, match.league_id, actorId);
        const format = await client.query(
          "SELECT race_to FROM match_format_snapshots WHERE match_id = $1",
          [matchKey]
        );
        if (outcome === "draw" && format.rows[0]?.race_to != null) {
          throw new LeagueStoreError(409, "A Race-to fixture cannot receive a draw decision.");
        }
        const previous = await client.query(
          `SELECT id, revision FROM league_standings_result_decisions
           WHERE match_id = $1 ORDER BY revision DESC LIMIT 1 FOR UPDATE`, [matchKey]
        );
        const current = previous.rows[0] || null;
        if (current ? supersedesId !== current.id : supersedesId !== null) {
          throw new LeagueStoreError(409, "Reload the current decision history before recording a new revision.");
        }
        const inserted = await client.query(
          `INSERT INTO league_standings_result_decisions
             (match_id, revision, supersedes_id, outcome, reason, decided_by)
           VALUES ($1,$2,$3,$4,$5,$6) RETURNING id, match_id, revision, outcome, reason, occurred_at`,
          [matchKey, current ? Number(current.revision) + 1 : 1, supersedesId, outcome, reason, actorId]
        );
        return inserted.rows[0];
      });
    }
  };
}
