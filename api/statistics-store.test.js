import test from "node:test";
import assert from "node:assert/strict";
import { createStatisticsStore } from "./statistics-store.js";

test("personal statistics use a read-only transaction, match-time attribution and separate practice totals", async () => {
  const calls = [];
  let activeQueries = 0;
  let maxConcurrentQueries = 0;
  const returned = [
    { rows: [
      { match_type: "singles_league", matches_played: "2", matches_won: "1", matches_lost: "1", matches_drawn: "0", frames_played: "5", frames_won: "3", frames_lost: "2", dishes: "1", counter_dishes: "0", match_win_percentage: "50.00" },
      { match_type: "money_match", matches_played: "9", matches_won: "9", matches_lost: "0", matches_drawn: "0", frames_played: "27", frames_won: "27", frames_lost: "0", dishes: "9", counter_dishes: "0", match_win_percentage: "100.00" },
      { match_type: "practice", matches_played: "1", matches_won: "1", matches_lost: "0", matches_drawn: "0", frames_played: "3", frames_won: "3", frames_lost: "0", dishes: "1", counter_dishes: "0", match_win_percentage: "100.00" },
      { match_type: "casual_singles", matches_played: "2", matches_won: "2", matches_lost: "0", matches_drawn: "0", frames_played: "6", frames_won: "6", frames_lost: "0", dishes: "1", counter_dishes: "1", match_win_percentage: "100.00" }
    ] },
    { rows: [
      { team_name: "Old Team", season_name: "Season One", league_name: "League One", matches_played: "1", matches_won: "1", matches_lost: "0", matches_drawn: "0", frames_played: "2", frames_won: "2", frames_lost: "0", dishes: "1", counter_dishes: "0", match_win_percentage: "100.00" }
    ] },
    { rows: [
      { team_name: "Old Team", season_name: "Season One", league_name: "League One", matches_played: "3", matches_won: "2", matches_lost: "1", matches_drawn: "0", frames_played: "12", frames_won: "8", frames_lost: "4", white_washes: "1", match_win_percentage: "66.67" }
    ] },
    { rows: [
      { partnership_id: "pair-entry", partner_name: "Historic Partner", season_name: "Season One", league_name: "League One", matches_played: "1", matches_won: "1", matches_lost: "0", matches_drawn: "0", frames_played: "3", frames_won: "3", frames_lost: "0", dishes: "0", counter_dishes: "1", white_washes: "1", match_win_percentage: "100.00" }
    ] },
    { rows: [{ match_type: "singles_league", white_washes: "1" }, { match_type: "practice", white_washes: "2" }, { match_type: "casual_singles", white_washes: "2" }] },
    { rows: [{ opponent_user_id: "private-opponent-id", opponent_name: "Practice opponent",
      matches_played: "2", matches_won: "1", matches_drawn: "0", matches_lost: "1", match_win_percentage: "50.00",
      frames_played: "5", frames_won: "3", frames_lost: "2", dishes: "1", counter_dishes: "1" }] }
  ];
  const client = {
    async query(sql, values) {
      calls.push({ sql, values });
      if (["BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY", "COMMIT", "ROLLBACK"].includes(sql)) return { rows: [] };
      activeQueries++;
      maxConcurrentQueries = Math.max(maxConcurrentQueries, activeQueries);
      try {
        await new Promise((resolve) => setImmediate(resolve));
        return returned.shift();
      } finally {
        activeQueries--;
      }
    },
    release() { this.released = true; }
  };
  const store = createStatisticsStore({ async connect() { return client; } });
  const statistics = await store.getPersonalStatistics("authenticated-player-id");

  assert.equal(calls[0].sql, "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
  assert.equal(calls.at(-1).sql, "COMMIT");
  assert.equal(client.released, true);
  assert.equal(maxConcurrentQueries, 1,
    "A single node-postgres Client must not receive overlapping statistics queries.");
  assert.ok(calls.slice(1, -1).every(({ values }) => values[0] === "authenticated-player-id"));
  assert.ok(calls.some(({ sql }) => sql.includes("team_registrations tr") && sql.includes("mp.team_registration_id")),
    "Team contribution is joined through the immutable match-time registration reference.");
  assert.ok(calls.some(({ sql }) => sql.includes("match_doubles_league_sides") && sql.includes("partner_snapshot")),
    "Doubles statistics use the registered match-time partner snapshot.");
  assert.ok(calls.some(({ sql }) => sql.includes("m.test_only = false") && sql.includes("m.status = 'completed'")),
    "Result-derived summaries exclude test-only and non-final matches.");
  assert.ok(calls.some(({ sql }) => sql.includes("f.outcome_type = 'played'")),
    "Individual contribution totals count actual play, not byes or awarded frames.");
  const playerFrameQuery = calls.find(({ sql }) => sql.includes("WITH played_frames"))?.sql || "";
  assert.match(playerFrameQuery, /m\.match_type IN \('team_league', 'singles_league', 'doubles_league', 'tournament_flyer', 'practice', 'casual_singles'\)/);
  assert.match(playerFrameQuery, /m\.match_type IN \('team_league', 'singles_league', 'doubles_league', 'tournament_flyer'\) AND m\.is_official = true/,
    "Only official league and Flyer results enter competitive statistics.");
  assert.match(playerFrameQuery, /m\.match_type IN \('practice', 'casual_singles'\) AND m\.is_official = false/,
    "Practice and Casual Singles remain separate non-official categories.");
  assert.doesNotMatch(playerFrameQuery, /'money_match'/,
    "Money Match is not silently categorized as competitive before owner policy is approved.");
  const whiteWashQueries = calls.filter(({ sql }) => sql.includes("AS white_washes")).map(({ sql }) => sql);
  assert.ok(whiteWashQueries.length >= 3);
  assert.ok(whiteWashQueries.every((sql) => sql.includes("awarded.outcome_type IN ('forfeit', 'bye')")),
    "White Wash derivation excludes both forfeited and Bye/walkover frames.");
  const formatWhiteWashQuery = whiteWashQueries.find((sql) => sql.includes("m.match_type IN ('singles_league'")) || "";
  assert.match(formatWhiteWashQuery, /m\.match_type = 'practice' AND m\.is_official = false/);
  assert.match(formatWhiteWashQuery, /m\.match_type IN \('singles_league', 'doubles_league', 'tournament_flyer'\) AND m\.is_official = true/);
  assert.equal(statistics.competitive.matchesPlayed, 2);
  assert.equal(statistics.competitive.framesPlayed, 5);
  assert.equal(statistics.casualSingles.matchesPlayed, 2,
    "Completed guest Casual Singles rows are available in their distinct account-owned statistic bucket.");
  assert.equal(statistics.casualSingles.framesPlayed, 6);
  assert.equal(statistics.casualSingles.whiteWashes, 2);
  assert.equal(statistics.capability.casualStatistics, "separate");
  assert.equal(statistics.byFormat.money_match.matchesPlayed, 9,
    "Money Match remains a separate format instead of silently entering competitive career totals.");
  assert.equal(statistics.capability.moneyMatchCareerTotals, "awaiting_owner_policy");
  assert.equal(statistics.practice.matchesPlayed, 1);
  assert.equal(statistics.practice.whiteWashes, 2);
  assert.deepEqual(statistics.practiceHeadToHead, [{
    opponentName: "Practice opponent", matchesPlayed: 2, matchesWon: 1, matchesDrawn: 0, matchesLost: 1,
    matchWinPercentage: 50, framesPlayed: 5, framesWon: 3, framesLost: 2, frameDifference: 1,
    frameWinPercentage: 60, dishes: 1, counterDishes: 1
  }]);
  const headToHeadQuery = calls.find(({ sql }) => sql.includes("WITH practice_matches"))?.sql || "";
  assert.match(headToHeadQuery, /m\.match_type = 'practice' AND m\.status = 'completed' AND m\.test_only = false\s+AND m\.is_official = false/);
  assert.match(headToHeadQuery, /viewer\.user_id = \$1/);
  assert.match(headToHeadQuery, /opponent\.user_id <> \$1/);
  assert.match(headToHeadQuery, /played_frame\.outcome_type = 'played'/);
  assert.match(headToHeadQuery, /e\.event_type = 'dish'/);
  assert.match(headToHeadQuery, /e\.event_type = 'counter_dish'/);
  assert.equal(statistics.team.overallResults[0].whiteWashes, 1);
  assert.equal(statistics.team.overallResults[0].framesPlayed, null,
    "Final team score totals are not mislabeled as frames actually played.");
  assert.equal(statistics.team.overallResults[0].framesCredited, 12);
  assert.equal(statistics.team.playerContributions[0].whiteWashes, null,
    "Team white washes belong to team totals, not individual match-win counts.");
  assert.equal(statistics.doublesPartnerships[0].partnerName, "Historic Partner");
  assert.equal(statistics.doublesPartnerships[0].whiteWashes, 1);
  assert.equal(statistics.capability.oneVisitClearances, "not_recorded");
  assert.equal(statistics.capability.sets, "not_supported");
  assert.doesNotMatch(JSON.stringify(statistics), /authenticated-player-id|email|password/i,
    "The read model does not return the account identifier or account secrets.");
  assert.doesNotMatch(JSON.stringify(statistics), /opponent_user_id|private-opponent-id/,
    "Practice head-to-head summaries never expose another account identifier.");
});

test("a statistics read failure rolls back the read-only transaction and releases the client", async () => {
  const statements = [];
  const client = {
    async query(sql) {
      statements.push(sql);
      if (sql === "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY") return { rows: [] };
      throw new Error("synthetic local read failure");
    },
    release() { this.released = true; }
  };
  const store = createStatisticsStore({ async connect() { return client; } });
  await assert.rejects(store.getPersonalStatistics("authenticated-player-id"), /synthetic local read failure/);
  assert.ok(statements.includes("ROLLBACK"));
  assert.equal(client.released, true);
});

test("personal match history is a paginated, read-only, session-scoped view excluding test-only matches", async () => {
  const calls = [];
  const client = {
    async query(sql, values) {
      calls.push({ sql, values });
      if (["BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY", "COMMIT", "ROLLBACK"].includes(sql)) return { rows: [] };
      if (sql.includes("count(DISTINCT m.id)")) return { rows: [{ total: "12" }] };
      return { rows: [{
        id: "match-verified-01", match_type: "practice", status: "completed", is_official: false,
        scheduled_at: null, started_at: "2026-10-10T18:00:00Z", completed_at: "2026-10-10T18:45:00Z",
        round_number: null, race_to: "3", home_score: "2", away_score: "1", winner_side: "1",
        league_name: null, season_name: null, division_name: null, home_team_name: null, away_team_name: null,
        home_side_name: "Player One", away_side_name: "Player Two"
      }] };
    },
    release() { this.released = true; }
  };
  const store = createStatisticsStore({ async connect() { return client; } });
  const result = await store.getPersonalMatchHistory("private-session-account", { type: "practice", page: 2, pageSize: 10 });

  assert.equal(calls[0].sql, "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
  assert.equal(calls.at(-1).sql, "COMMIT");
  assert.equal(client.released, true);
  assert.deepEqual(calls[1].values, ["private-session-account", "practice"]);
  assert.deepEqual(calls[2].values, ["private-session-account", "practice", 10, 10]);
  assert.ok(calls.slice(1, 3).every(({ sql }) => sql.includes("m.test_only = false") && sql.includes("match_participants")));
  assert.equal(result.total, 12);
  assert.equal(result.hasMore, true);
  assert.deepEqual(result.matches[0], {
    id: "match-verified-01", type: "practice", status: "completed", isOfficial: false,
    scheduledAt: null, startedAt: "2026-10-10T18:00:00Z", completedAt: "2026-10-10T18:45:00Z",
    roundNumber: null, raceTo: 3, homeScore: 2, awayScore: 1, winnerSide: 1,
    leagueName: null, seasonName: null, divisionName: null, homeTeamName: null, awayTeamName: null,
    homeSideName: "Player One", awaySideName: "Player Two"
  });
  assert.doesNotMatch(JSON.stringify(result), /private-session-account|email|password/i);
});

test("competitive player history is explicitly restricted to official matches and excludes Practice and casual records", async () => {
  const calls = [];
  const client = {
    async query(sql, values) {
      calls.push({ sql, values });
      if (["BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY", "COMMIT", "ROLLBACK"].includes(sql)) return { rows: [] };
      if (sql.includes("count(DISTINCT m.id)")) return { rows: [{ total: "0" }] };
      return { rows: [] };
    },
    release() {}
  };
  const store = createStatisticsStore({ async connect() { return client; } });
  const result = await store.getPersonalMatchHistory("session-player", { type: "competitive", pageSize: 5 });
  assert.equal(result.total, 0);
  const reads = calls.filter(({ sql }) => sql.startsWith("SELECT"));
  assert.deepEqual(reads.map(({ values }) => values), [
    ["session-player"], ["session-player", 5, 0]
  ]);
  assert.ok(reads.every(({ sql }) => /m\.is_official = true AND m\.match_type NOT IN \('practice', 'casual_singles'\)/.test(sql) && /m\.test_only = false/.test(sql)));
  assert.ok(reads.every(({ sql }) => !/m\.match_type = 'practice'/.test(sql)));
});

test("personal match history rejects unsupported filters and invalid pages before opening a database connection", async () => {
  let connections = 0;
  const store = createStatisticsStore({ async connect() { connections += 1; throw new Error("must not connect"); } });
  await assert.rejects(store.getPersonalMatchHistory("player", { type: "all_players" }), /supported match-history format/i);
  await assert.rejects(store.getPersonalMatchHistory("player", { page: 0 }), /valid player match-history page/i);
  await assert.rejects(store.getPersonalMatchHistory("player", { pageSize: 51 }), /valid player match-history page/i);
  assert.equal(connections, 0);
});

test("personal match history applies inclusive UTC date bounds to count and rows using bound parameters", async () => {
  const calls = [];
  const client = {
    async query(sql, values) {
      calls.push({ sql, values });
      if (["BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY", "COMMIT", "ROLLBACK"].includes(sql)) return { rows: [] };
      if (sql.includes("count(DISTINCT m.id)")) return { rows: [{ total: "1" }] };
      return { rows: [] };
    },
    release() {}
  };
  const store = createStatisticsStore({ async connect() { return client; } });
  const result = await store.getPersonalMatchHistory("private-player", {
    type: "casual_singles", from: "2026-02-01", to: "2026-02-28", page: 2, pageSize: 10
  });
  const queries = calls.slice(1, 3);
  assert.deepEqual(queries.map(({ values }) => values), [
    ["private-player", "casual_singles", "2026-02-01", "2026-02-28"],
    ["private-player", "casual_singles", "2026-02-01", "2026-02-28", 10, 10]
  ]);
  for (const { sql } of queries) {
    assert.match(sql, /m\.match_type = \$2/);
    assert.match(sql, /coalesce\(m\.completed_at, m\.scheduled_at, m\.started_at, m\.created_at\).*\$3::date::timestamp AT TIME ZONE 'UTC'/s);
    assert.match(sql, /coalesce\(m\.completed_at, m\.scheduled_at, m\.started_at, m\.created_at\).*\$4::date \+ 1/s);
    assert.match(sql, /m\.test_only = false/);
    assert.match(sql, /(?:mp|viewer_participant)\.user_id = \$1/);
  }
  assert.equal(result.total, 1);
});

test("personal match history rejects malformed, impossible and reversed UTC date filters before connecting", async () => {
  let connections = 0;
  const store = createStatisticsStore({ async connect() { connections += 1; throw new Error("must not connect"); } });
  await assert.rejects(store.getPersonalMatchHistory("player", { from: "2026-2-01" }), /valid start match-history date/i);
  await assert.rejects(store.getPersonalMatchHistory("player", { from: "0000-01-01" }), /valid start match-history date/i);
  await assert.rejects(store.getPersonalMatchHistory("player", { to: "2026-02-30" }), /valid end match-history date/i);
  await assert.rejects(store.getPersonalMatchHistory("player", { from: "2026-03-01", to: "2026-02-28" }), /start date must not be after/i);
  await assert.rejects(store.getPersonalMatchHistory("player", { from: ["2026-02-01"] }), /valid start match-history date/i);
  assert.equal(connections, 0);
});

test("personal tournament history excludes non-official private Shadow Flyer records", async () => {
  const calls = [];
  const client = {
    async query(sql, values) {
      calls.push({ sql, values });
      if (["BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY", "COMMIT", "ROLLBACK"].includes(sql)) return { rows: [] };
      if (sql.includes("count(DISTINCT m.id)")) return { rows: [{ total: "0" }] };
      return { rows: [] };
    },
    release() {}
  };
  await createStatisticsStore({ async connect() { return client; } })
    .getPersonalMatchHistory("session-player", { type: "tournament_flyer" });
  const reads = calls.filter(({ sql }) => sql.startsWith("SELECT"));
  assert.equal(reads.length, 2);
  assert.ok(reads.every(({ sql }) => /\(m\.match_type <> 'tournament_flyer' OR m\.is_official = true\)/.test(sql)));
  assert.ok(reads.every(({ sql }) => /m\.test_only = false/.test(sql)));
});
