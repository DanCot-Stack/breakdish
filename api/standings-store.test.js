import test from "node:test";
import assert from "node:assert/strict";
import { createStandingsStore } from "./standings-store.js";
import { StandingsConfigurationError } from "./standings.js";

const leagueId = "11111111-1111-4111-8111-111111111111";
const seasonId = "22222222-2222-4222-8222-222222222222";
const versionId = "33333333-3333-4333-8333-333333333333";
const matchId = "44444444-4444-4444-8444-444444444444";
const actorId = "league-owner-account";

const ruleRow = {
  id: versionId, league_id: leagueId, season_id: seasonId, competition_type: "team_league",
  version: 1, win_points: 3, draw_points: null, loss_points: 0, draws_allowed: false,
  tie_breakers: ["frame_difference", "frames_won"], forfeit_policy: "exclude",
  cancelled_policy: "exclude", postponed_policy: "exclude_until_completed",
  created_by: actorId, created_at: "2026-10-01T00:00:00.000Z"
};

function rules(overrides = {}) {
  return {
    competitionType: "team_league", winPoints: 3, drawPoints: null, lossPoints: 0,
    drawsAllowed: false, tieBreakers: ["frame_difference", "frames_won"],
    forfeitPolicy: "exclude", cancelledPolicy: "exclude",
    postponedPolicy: "exclude_until_completed", ...overrides
  };
}

function fakeDatabase(respond) {
  const calls = [];
  const client = {
    async query(sql, values = []) {
      calls.push({ sql: String(sql).trim(), values });
      return respond(String(sql).trim(), values, calls.length) ?? { rows: [] };
    },
    release() { this.released = true; }
  };
  return { calls, client, database: { async connect() { return client; } } };
}

test("public standings use one read-only snapshot and are derived from final Race-to results", async () => {
  const { calls, client, database } = fakeDatabase((sql) => {
    if (sql.includes("FROM league_standings_rule_events e") && sql.includes("JOIN leagues l")) {
      return { rows: [{ ...ruleRow, publication_state: "published", published_at: "2026-10-02T00:00:00.000Z", league_name: "Local League", season_name: "Autumn" }] };
    }
    if (sql.startsWith("SELECT id, name FROM teams")) {
      return { rows: [{ id: "team-a", name: "A" }, { id: "team-b", name: "B" }] };
    }
    if (sql.includes("FROM matches m") && sql.includes("JOIN match_scoreboard sb")) {
      return { rows: [{ id: matchId, match_type: "team_league", status: "completed", is_official: true,
        test_only: false, side_one_id: "team-a", side_two_id: "team-b", side_one_frames: "3",
        side_two_frames: "1", race_to: "3", has_forfeit: false }] };
    }
    return { rows: [] };
  });

  const standings = await createStandingsStore(database).getPublishedStandings(leagueId, seasonId, "team_league");
  assert.equal(calls[0].sql, "BEGIN READ ONLY ISOLATION LEVEL REPEATABLE READ");
  assert.equal(calls.at(-1).sql, "COMMIT");
  assert.equal(client.released, true);
  assert.equal(standings.available, true);
  assert.equal(standings.includedMatchCount, 1);
  assert.deepEqual(standings.standings.map(({ id, points, framesWon, framesLost }) => ({ id, points, framesWon, framesLost })), [
    { id: "team-a", points: 3, framesWon: 3, framesLost: 1 },
    { id: "team-b", points: 0, framesWon: 1, framesLost: 3 }
  ]);
  assert.doesNotMatch(JSON.stringify(standings), /created_by|reason|decision|password|email/i,
    "Public standings do not expose manager identities or private decision history.");
});

test("a published Singles table is withheld when a completed fixture lacks participant attribution", async () => {
  const singlesRule = { ...ruleRow, competition_type: "singles_league" };
  const { calls, client, database } = fakeDatabase((sql) => {
    if (sql.includes("FROM league_standings_rule_events e") && sql.includes("JOIN leagues l")) {
      return { rows: [{ ...singlesRule, publication_state: "published", league_name: "League", season_name: "Season" }] };
    }
    if (sql.includes("SELECT DISTINCT u.id")) return { rows: [{ id: "player-a", name: "A" }] };
    if (sql.includes("FROM matches m") && sql.includes("JOIN match_scoreboard sb")) {
      return { rows: [{ id: matchId, match_type: "singles_league", status: "completed", is_official: true,
        test_only: false, side_one_id: null, side_two_id: null, side_one_count: 0,
        side_two_count: 1, side_one_frames: "1", side_two_frames: "0", race_to: "1", has_forfeit: false }] };
    }
    return { rows: [] };
  });

  await assert.rejects(
    createStandingsStore(database).getPublishedStandings(leagueId, seasonId, "singles_league"),
    (error) => error.status === 409 && /withheld while completed fixture data is reconciled/i.test(error.message)
  );
  assert.ok(calls.some(({ sql }) => sql === "ROLLBACK"));
  assert.equal(client.released, true);
});

test("standings versions require complete rules and an active league manager in a transaction", async () => {
  let managerAllowed = true;
  const { calls, client, database } = fakeDatabase((sql) => {
    if (sql.startsWith("SELECT id FROM seasons")) return { rows: [{ id: seasonId }] };
    if (sql.includes("FROM league_memberships")) return { rows: managerAllowed ? [{ role: "owner" }] : [] };
    if (sql.startsWith("SELECT coalesce(max(version)")) return { rows: [{ version: 1 }] };
    if (sql.startsWith("INSERT INTO league_standings_rule_versions")) return { rows: [{ ...ruleRow, version: 2 }] };
    return { rows: [] };
  });
  const store = createStandingsStore(database);

  await assert.rejects(store.createRuleVersion(leagueId, seasonId, actorId, rules({ winPoints: undefined })),
    (error) => error instanceof StandingsConfigurationError && error.status === 400);
  assert.equal(calls.length, 0, "Invalid rules are rejected before a database connection is opened.");

  const created = await store.createRuleVersion(leagueId, seasonId, actorId, rules());
  assert.equal(created.version, 2);
  assert.ok(calls.some(({ sql, values }) => sql.includes("set_config('breakdish.actor_user_id'") && values[0] === actorId));
  assert.equal(calls.at(-1).sql, "COMMIT");

  managerAllowed = false;
  await assert.rejects(store.createRuleVersion(leagueId, seasonId, "unrelated-account", rules()),
    (error) => error.status === 403);
  assert.equal(calls.at(-1).sql, "ROLLBACK");
  assert.equal(client.released, true);
});

test("authorised publication groups the lateral decision and score-change fields", async () => {
  const publishedAt = "2026-10-26T12:00:00.000Z";
  const { calls, database } = fakeDatabase((sql, values) => {
    if (sql.startsWith("SELECT id FROM seasons")) return { rows: [{ id: seasonId }] };
    if (sql.includes("FROM league_memberships")) return { rows: [{ role: "owner" }] };
    if (sql.includes("FROM league_standings_rule_versions rv")) return { rows: [ruleRow] };
    if (sql.startsWith("SELECT id, name FROM teams")) {
      return { rows: [{ id: "team-a", name: "A" }, { id: "team-b", name: "B" }] };
    }
    if (sql.includes("FROM matches m") && sql.includes("JOIN match_scoreboard sb")) {
      return { rows: [{ id: matchId, match_type: "team_league", status: "completed", is_official: true,
        test_only: false, side_one_id: "team-a", side_two_id: "team-b", side_one_frames: "3",
        side_two_frames: "1", race_to: "3", has_forfeit: false, decision_id: null,
        decision_outcome: null, decision_current: false }] };
    }
    if (sql.startsWith("INSERT INTO league_standings_rule_events")) {
      return { rows: [{ id: "1", occurred_at: publishedAt }] };
    }
    return { rows: [] };
  });

  const result = await createStandingsStore(database).publishRuleVersion(leagueId, seasonId, actorId, versionId);
  const sourceQuery = calls.find(({ sql }) => sql.includes("FROM matches m") && sql.includes("JOIN match_scoreboard sb"))?.sql;
  assert.match(sourceQuery, /GROUP BY m\.id, sb\.home_score, sb\.away_score, fs\.race_to, decision\.id, decision\.outcome, decision\.occurred_at, score_change\.latest_at/,
    "Every selected non-aggregate value from the lateral joins is included in the grouping key.");
  assert.equal(calls.filter(({ sql }) => sql.startsWith("INSERT INTO league_standings_rule_events")).length, 1);
  assert.equal(result.publicationState, "published");
  assert.equal(result.publishedAt, publishedAt);
  assert.equal(calls.at(-1).sql, "COMMIT");

  const denied = fakeDatabase((sql) => {
    if (sql.startsWith("SELECT id FROM seasons")) return { rows: [{ id: seasonId }] };
    if (sql.includes("FROM league_memberships")) return { rows: [] };
    return { rows: [] };
  });
  await assert.rejects(
    createStandingsStore(denied.database).publishRuleVersion(leagueId, seasonId, "unrelated-account", versionId),
    (error) => error.status === 403
  );
  assert.equal(denied.calls.some(({ sql }) => sql.startsWith("INSERT INTO league_standings_rule_events")), false,
    "An unauthorised user cannot create a publication event.");
  assert.equal(denied.calls.at(-1).sql, "ROLLBACK");
});

test("administrator result decisions are reasoned, serialized revisions with exact supersession", async () => {
  let latest = null;
  const { calls, database } = fakeDatabase((sql) => {
    if (sql.startsWith("SELECT id, league_id, match_type, status, test_only")) {
      return { rows: [{ id: matchId, league_id: leagueId, match_type: "team_league", status: "completed", test_only: false }] };
    }
    if (sql.includes("FROM league_memberships")) return { rows: [{ role: "administrator" }] };
    if (sql.includes("FROM league_standings_result_decisions") && sql.startsWith("SELECT")) {
      return { rows: latest ? [latest] : [] };
    }
    if (sql.startsWith("INSERT INTO league_standings_result_decisions")) {
      const id = "55555555-5555-4555-8555-555555555555";
      const values = calls.at(-1).values;
      latest = { id, match_id: matchId, revision: values[1], outcome: values[3], reason: values[4] };
      return { rows: [latest] };
    }
    return { rows: [] };
  });
  const store = createStandingsStore(database);

  const first = await store.recordResultDecision(matchId, actorId, {
    outcome: "side_two_win", reason: "Reviewed the final sheet."
  });
  assert.equal(first.revision, 1);
  assert.equal(first.reason, "Reviewed the final sheet.");
  await assert.rejects(store.recordResultDecision(matchId, actorId, {
    outcome: "side_one_win", reason: "Stale correction.", supersedesId: versionId
  }), (error) => error.status === 409);
  assert.equal(calls.at(-1).sql, "ROLLBACK");
  const corrected = await store.recordResultDecision(matchId, actorId, {
    outcome: "side_one_win", reason: "The authorised review corrected the winner.", supersedesId: first.id
  });
  assert.equal(corrected.revision, 2);
  assert.equal(corrected.outcome, "side_one_win");
});

test("result decisions reject missing reasons, non-league records and Race-to draws", async () => {
  let matchType = "team_league";
  const { calls, database } = fakeDatabase((sql) => {
    if (sql.startsWith("SELECT id, league_id, match_type, status, test_only")) {
      return { rows: [{ id: matchId, league_id: leagueId, match_type: matchType, status: "completed", test_only: false }] };
    }
    if (sql.includes("FROM league_memberships")) return { rows: [{ role: "owner" }] };
    if (sql.includes("SELECT race_to FROM match_format_snapshots")) return { rows: [{ race_to: 3 }] };
    if (sql.includes("FROM league_standings_result_decisions")) return { rows: [] };
    if (sql.includes("SELECT race_to FROM match_format_snapshots")) return { rows: [{ race_to: 3 }] };
    return { rows: [] };
  });
  const store = createStandingsStore(database);

  await assert.rejects(store.recordResultDecision(matchId, actorId, { outcome: "draw", reason: "Reviewed" }),
    (error) => error.status === 409 && /Race-to fixture cannot receive a draw/i.test(error.message));
  assert.equal(calls.at(-1).sql, "ROLLBACK");
  const beforeInvalid = calls.length;
  await assert.rejects(store.recordResultDecision(matchId, actorId, { outcome: "exclude", reason: "  " }),
    (error) => error.status === 400);
  assert.equal(calls.length, beforeInvalid, "A missing reason never opens a transaction.");

  matchType = "practice";
  await assert.rejects(store.recordResultDecision(matchId, actorId, { outcome: "side_one_win", reason: "No practice standings." }),
    (error) => error.status === 404);
  assert.equal(calls.at(-1).sql, "ROLLBACK");
});
