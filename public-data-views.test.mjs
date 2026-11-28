import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import {
  buildPlayerStatisticsModel,
  buildStandingsLeaderboards,
  buildStandingsTableModel,
  formatStatistic,
  PERSONAL_STATISTICS_ENDPOINT,
  standingsEndpoint
} from "./public-data-views.mjs";

test("public standings view accepts only published projection fields and omits internal IDs", () => {
  const model = buildStandingsTableModel({
    available: true,
    standings: [{ id: "private-row-id", position: 1, name: "North Club", matchesPlayed: 2,
      matchesWon: 2, matchesDrawn: 0, matchesLost: 0, framesWon: 6, framesLost: 2, frameDifference: 4, points: 6,
      decisionReason: "private administrator note" }]
  }, "team_league");
  assert.equal(model.title, "Team League");
  assert.equal(model.rows[0].name, "North Club");
  assert.equal(model.rows[0].points, 6);
  assert.equal(Object.hasOwn(model.rows[0], "id"), false);
  assert.equal(Object.hasOwn(model.rows[0], "decisionReason"), false);
});

test("unavailable and malformed standings are not presented as a published table", () => {
  assert.deepEqual(buildStandingsTableModel({ available: false, standings: [] }, "singles_league"), {
    available: false, title: "Singles League", rows: []
  });
  assert.throws(() => buildStandingsTableModel({ available: true }, "team_league"), /incomplete/i);
  assert.throws(() => buildStandingsTableModel({ available: true, standings: [{ position: 1 }] }, "team_league"), /row is incomplete/i);
  assert.throws(() => buildStandingsTableModel({ available: true, standings: [{ position: 1, name: "North", matchesPlayed: "1" }] }, "team_league"), /invalid/i);
});

test("league leaderboard cards derive only published standings and mark unsupported rankings unavailable", () => {
  const model = buildStandingsTableModel({ available: true, standings: [
    { position: 1, name: "North", matchesPlayed: 2, matchesWon: 2, matchesDrawn: 0, matchesLost: 0, framesWon: 8, framesLost: 3, frameDifference: 5, points: 6 },
    { position: 2, name: "South", matchesPlayed: 2, matchesWon: 1, matchesDrawn: 0, matchesLost: 1, framesWon: 5, framesLost: 5, frameDifference: 0, points: 3 }
  ] }, "team_league");
  const cards = buildStandingsLeaderboards(model, "team_league");
  assert.equal(cards.length, 8);
  assert.equal(cards.find(({ key }) => key === "topFrameDifference").rows[0].name, "North");
  assert.equal(cards.find(({ key }) => key === "fewestFramesAgainst").rows[0].name, "North");
  assert.equal(cards.find(({ key }) => key === "topPlayers").available, false);
  assert.equal(cards.find(({ key }) => key === "mostDishes").available, false);
  assert.equal(cards.find(({ key }) => key === "mostOneVisitClearances").available, false);
  assert.doesNotThrow(() => buildStandingsLeaderboards(model, "singles_league"));
  assert.throws(() => buildStandingsLeaderboards({ available: false, rows: [] }, "team_league"), /published standings/i);
});

test("standings endpoint accepts only UUIDs and the three supported league formats", () => {
  const endpoint = standingsEndpoint("a1b2c3d4-1234-4123-8123-a1b2c3d4e5f6", "b1b2c3d4-1234-4123-8123-a1b2c3d4e5f6", "doubles_league");
  assert.match(endpoint, /format=doubles_league$/);
  assert.throws(() => standingsEndpoint("not-a-uuid", "b1b2c3d4-1234-4123-8123-a1b2c3d4e5f6", "team_league"), /valid public league/i);
  assert.throws(() => standingsEndpoint("a1b2c3d4-1234-4123-8123-a1b2c3d4e5f6", "b1b2c3d4-1234-4123-8123-a1b2c3d4e5f6", "practice"), /valid public league/i);
});

test("player statistics view separates Practice, team credits and match-time partnerships", () => {
  const model = buildPlayerStatisticsModel({
    competitive: { matchesPlayed: 4, matchesWon: 3, matchesDrawn: 0, matchesLost: 1, framesPlayed: 12,
      framesWon: 8, framesLost: 4, frameWinPercentage: 66.67, dishes: 2, counterDishes: 1, whiteWashes: 1 },
    byFormat: { singles_league: { matchesPlayed: 1, framesPlayed: 3, framesWon: 2, framesLost: 1 },
      team_league: { matchesPlayed: 2, framesPlayed: 6 }, practice: { matchesPlayed: 8, framesPlayed: 20 } },
    team: {
      playerContributions: [{ teamName: "North Club", leagueName: "Thursday League", seasonName: "2026", framesPlayed: 2, framesWon: 1 }],
      overallResults: [{ teamName: "North Club", leagueName: "Thursday League", seasonName: "2026", framesPlayed: null, framesCredited: 9 }]
    },
    doublesPartnerships: [{ partnerName: "Historic Partner", leagueName: "Pairs League", seasonName: "2026", framesPlayed: 2 }],
    practice: { matchesPlayed: 2, framesPlayed: 5, framesWon: 4, framesLost: 1, whiteWashes: 1 },
    casualSingles: { matchesPlayed: 3, matchesWon: 2, framesPlayed: 9, framesWon: 6, framesLost: 3, whiteWashes: 1 },
    practiceHeadToHead: [{ opponentName: "Practice opponent", matchesPlayed: 2, matchesWon: 1, matchesDrawn: 0,
      matchesLost: 1, matchWinPercentage: 50, framesPlayed: 5, framesWon: 3, framesLost: 2, frameDifference: 1,
      frameWinPercentage: 60, dishes: 1, counterDishes: 1 }],
    capability: { oneVisitClearances: "not_recorded", sets: "not_supported", moneyMatchCareerTotals: "awaiting_owner_policy" }
  });
  assert.equal(model.competitive.find(({ key }) => key === "framesPlayed").value, "12");
  assert.equal(model.practice.find(({ key }) => key === "framesPlayed").value, "5");
  assert.equal(model.formats.some(({ key }) => key === "practice"), false,
    "Practice remains outside competitive format sections.");
  assert.equal(model.practice.find(({ key }) => key === "matchesPlayed").value, "2",
    "Practice display is sourced from its own summary.");
  assert.equal(model.casualSingles.find(({ key }) => key === "matchesPlayed").value, "3");
  assert.equal(model.competitive.find(({ key }) => key === "matchesPlayed").value, "4",
    "Casual guest results stay outside overall competitive career totals.");
  assert.equal(model.formats.some(({ key }) => key === "casual_singles"), false,
    "Casual guest results are not labelled as an official competition format.");
  assert.equal(model.teamContributions[0].teamName, "North Club");
  assert.equal(model.teamOverallResults[0].metrics.find(({ key }) => key === "framesPlayed").label, "Frames credited to team");
  assert.equal(model.doublesPartnerships[0].partnerName, "Historic Partner");
  assert.equal(model.practiceHeadToHead[0].opponentName, "Practice opponent");
  assert.equal(model.practiceHeadToHead[0].metrics.find(({ key }) => key === "matchesWon").value, "1");
  assert.equal(model.practiceHeadToHead[0].metrics.find(({ key }) => key === "matchWinPercentage").value, "50.00%");
  assert.equal(model.practiceHeadToHead[0].metrics.find(({ key }) => key === "frameDifference").value, "1");
  assert.equal(model.practiceHeadToHead[0].metrics.find(({ key }) => key === "frameWinPercentage").value, "60.00%");
  assert.equal(model.capabilityNotes.length, 6);
});

test("unavailable profile statistics use a dash while verified zero remains zero", () => {
  const model = buildPlayerStatisticsModel({
    competitive: { matchesPlayed: 0, frameWinPercentage: null },
    practice: {}
  });
  assert.equal(model.competitive.find(({ key }) => key === "matchesPlayed").value, "0");
  assert.equal(model.competitive.find(({ key }) => key === "matchesWon").value, "—");
  assert.equal(model.competitive.find(({ key }) => key === "frameWinPercentage").value, "—");
  assert.equal(model.practice.find(({ key }) => key === "matchesPlayed").value, "—");
  assert.equal(model.casualSingles.find(({ key }) => key === "matchesPlayed").value, "—");
  assert.equal(model.formats.find(({ key }) => key === "singles_league")
    .metrics.find(({ key }) => key === "matchesPlayed").value, "—");
});

test("private Casual Singles history and separate statistic section are visible without a guest account identity", async () => {
  const [statisticsHtml, statisticsClient, matchClient] = await Promise.all([
    readFile(new URL("./player-statistics.html", import.meta.url), "utf8"),
    readFile(new URL("./player-statistics-page.mjs", import.meta.url), "utf8"),
    readFile(new URL("./match.js", import.meta.url), "utf8")
  ]);
  assert.match(statisticsHtml, /data-casual-singles-summary/);
  assert.match(statisticsHtml, /href="match\.html\?type=casual_singles"/,
    "Casual Singles history remains a separately scoped private route.");
  assert.doesNotMatch(statisticsHtml, /<option\s+value="casual_singles"/,
    "Casual Singles is not mixed into the official competitive-history filter.");
  assert.match(statisticsHtml, /do not affect league standings, rankings or registered-player head-to-head records/);
  assert.match(statisticsClient, /casual_singles:\s*"Casual Singles · private guest match"/);
  assert.match(statisticsClient, /data-casual-singles-summary/);
  assert.match(matchClient, /Attested by the registered player; guest not independently confirmed\./);
  assert.match(matchClient, /Attest result as registered player/);
  assert.match(matchClient, /requiredConfirmationCount = isSingleAttestationMatch \? 1 : 2/);
  assert.match(matchClient, /\/guest-opponent/);
  assert.match(matchClient, /Audited correction reason/);
});

test("personal statistics endpoint is self-scoped and percentages are formatted safely", () => {
  assert.equal(PERSONAL_STATISTICS_ENDPOINT, "/api/me/statistics");
  assert.equal(formatStatistic(66.67, "frameWinPercentage"), "66.67%");
  assert.equal(formatStatistic(null, "frameWinPercentage"), "—");
  assert.throws(() => formatStatistic(-4, "framesPlayed"), /invalid/i);
});

test("standings and player statistics pages expose labelled, privacy-scoped page roots", async () => {
  const [standingsHtml, statisticsHtml] = await Promise.all([
    readFile(new URL("./standings.html", import.meta.url), "utf8"),
    readFile(new URL("./player-statistics.html", import.meta.url), "utf8")
  ]);
  assert.match(standingsHtml, /data-standings-page/);
  assert.match(standingsHtml, /for="standings-league"/);
  assert.match(standingsHtml, /for="standings-season"/);
  assert.match(standingsHtml, /for="standings-format"/);
  assert.match(standingsHtml, /aria-live="polite"/);
  assert.match(statisticsHtml, /data-player-statistics-page/);
  assert.match(statisticsHtml, /One-Visit Clearances and Race-to-Sets are not recorded by the current statistics service/);
  assert.doesNotMatch(statisticsHtml, /147/, "The interface does not assign a 147 label to One-Visit Clearances.");
  assert.match(statisticsHtml, /Eligible completed, played Practice frames appear here only/);
  assert.match(statisticsHtml, /Test-only Practice Matches are excluded from every statistic/);
  assert.match(statisticsHtml, /data-practice-head-to-head/);
  assert.doesNotMatch(statisticsHtml, /userId=|accountId=/i);
});
