import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  managedSinglesFixtureUrl,
  matchListFilters,
  requestedPlayerStatisticsTab
} from "./singles-match-journey.mjs";

test("Singles fixture setup links use the existing league fixture page and preselect Singles", () => {
  assert.equal(
    managedSinglesFixtureUrl("league id/1"),
    "competition.html?id=league+id%2F1&fixtureType=singles_league#fixtures"
  );
  assert.equal(managedSinglesFixtureUrl(" "), null);
  assert.equal(managedSinglesFixtureUrl(null), null);
});

test("Match Centre filters accept known match types and persisted match statuses", () => {
  assert.deepEqual(matchListFilters("?type=singles_league&status=completed"), {
    type: "singles_league",
    status: "completed",
    completedOnly: true
  });
  assert.deepEqual(matchListFilters("?type=casual_singles"), {
    type: "casual_singles", status: null, completedOnly: false
  });
  for (const status of ["scheduled", "in_progress", "awaiting_confirmation", "disputed", "completed", "cancelled"]) {
    assert.equal(matchListFilters(`?status=${status}`).status, status);
  }
  assert.deepEqual(matchListFilters("?type=not-a-match-type&status=live"), {
    type: null,
    status: null,
    completedOnly: false
  });
});

test("Fixtures route selects scheduled records and forwards only supported status to the Match Engine", () => {
  const filters = matchListFilters("?status=scheduled");
  assert.equal(filters.status, "scheduled");
  assert.equal(filters.completedOnly, false);
  const matchClient = readFileSync(new URL("./match.js", import.meta.url), "utf8");
  const apiServer = readFileSync(new URL("./api/server.js", import.meta.url), "utf8");
  const matchStore = readFileSync(new URL("./api/match-store.js", import.meta.url), "utf8");
  assert.match(matchClient, /if \(requestedFilters\.status\) filters\.set\("status", requestedFilters\.status\)/);
  assert.match(matchClient, /const payload = await request\(endpoint\)/);
  assert.match(apiServer, /\["leagueId", "seasonId", "tournamentEventId", "type", "status"\]/);
  assert.match(matchStore, /if \(filters\.status !== undefined\)[\s\S]*?MATCH_STATUSES\.has\(filters\.status\)/);
  assert.ok(matchStore.includes('clauses.push(`sb.status = $${values.length}`)'));
  assert.match(matchStore, /sb\.match_type NOT IN \('practice', 'money_match', 'casual_singles'\)/,
    "anonymous public match lists exclude private Practice, Money Matches and private Casual Singles");
});

test("the 17 updated pages point to valid Fixtures and League Tables destinations", () => {
  const pages = [
    "account.html", "admin.html", "competition.html", "create-league.html", "historic-results.html",
    "index.html", "join-league.html", "live-matches.html", "login.html", "match.html", "my-leagues.html",
    "password-reset.html", "player-statistics.html", "practice.html", "privacy.html", "standings.html", "terms.html"
  ];
  for (const page of pages) {
    const source = readFileSync(new URL(`./${page}`, import.meta.url), "utf8");
    assert.match(source, /href="match\.html\?status=scheduled"/, `${page} has a Fixtures link`);
    assert.doesNotMatch(source, /href="index\.html#fixtures"|href="index\.html#tables"/, `${page} has no stale section links`);
    if (page !== "index.html") assert.match(source, /href="standings\.html"/, `${page} has a League Tables link`);
  }
  const matchPage = readFileSync(new URL("./match.html", import.meta.url), "utf8");
  const standingsPage = readFileSync(new URL("./standings.html", import.meta.url), "utf8");
  const standingsClient = readFileSync(new URL("./standings-page.mjs", import.meta.url), "utf8");
  const publicDataViews = readFileSync(new URL("./public-data-views.mjs", import.meta.url), "utf8");
  const apiServer = readFileSync(new URL("./api/server.js", import.meta.url), "utf8");
  assert.ok(matchPage.includes('src="match.js"'), "Fixtures target loads the Match Centre client");
  assert.ok(standingsPage.includes('src="standings-page.mjs"'), "League Tables target loads its page module");
  assert.match(standingsClient, /match\.html\?id=\$\{encodeURIComponent\(match\.id\)\}/);
  assert.match(standingsClient, /api\.request\(endpoint/);
  assert.match(publicDataViews, /return `\/api\/leagues\/\$\{encodeURIComponent\(leagueId\)\}\/seasons\/\$\{encodeURIComponent\(seasonId\)\}\/standings/);
  assert.match(apiServer, /app\.get\("\/api\/leagues\/:leagueId\/seasons\/:seasonId\/standings"/);
  assert.match(readFileSync(new URL("./match.js", import.meta.url), "utf8"), /match\.html\?id=\$\{encodeURIComponent\(match\.id\)\}/);
});

test("player match history can be opened directly without changing its private API scope", () => {
  assert.equal(requestedPlayerStatisticsTab("?tab=history"), "history");
  assert.equal(requestedPlayerStatisticsTab("?tab=practice"), "practice");
  assert.equal(requestedPlayerStatisticsTab("?tab=unknown"), "overview");
  assert.equal(requestedPlayerStatisticsTab(""), "overview");
});

test("the visible Singles journey is wired to manager-scoped setup and existing saved-match APIs", () => {
  const matchPage = readFileSync(new URL("./match.html", import.meta.url), "utf8");
  const matchClient = readFileSync(new URL("./match.js", import.meta.url), "utf8");
  const organizerPage = readFileSync(new URL("./script.js", import.meta.url), "utf8");
  const statisticsClient = readFileSync(new URL("./player-statistics-page.mjs", import.meta.url), "utf8");
  const publicViews = readFileSync(new URL("./public-data-views.mjs", import.meta.url), "utf8");
  assert.match(matchPage, /match\.html\?type=singles_league/);
  assert.match(matchPage, /player-statistics\.html\?tab=history/);
  assert.match(matchClient, /api\.request\("\/api\/me\/managed-leagues"/);
  assert.match(matchClient, /managedSinglesFixtureUrl\(league\.id\)/);
  assert.match(organizerPage, /competitionSearch\.get\("fixtureType"\) === "singles_league"/);
  assert.match(organizerPage, /request\("\/api\/matches", \{ method: "POST"/);
  assert.match(organizerPage, /details\.participants = \[\{ userId: value\("playerOne"\), side: 1 \}, \{ userId: value\("playerTwo"\), side: 2 \}\]/);
  assert.match(statisticsClient, /api\.request\(PERSONAL_STATISTICS_ENDPOINT/);
  assert.match(publicViews, /PERSONAL_STATISTICS_ENDPOINT\s*=\s*"\/api\/me\/statistics"/);
  assert.match(matchClient, /\/frames\/\$\{frame\.number\}\/result/);
  assert.match(matchClient, /\/confirm/);
  assert.match(matchClient, /\/disputes/);
});
