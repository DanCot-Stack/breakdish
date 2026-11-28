import test from "node:test";
import assert from "node:assert/strict";
import { access, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const projectRoot = fileURLToPath(new URL("../", import.meta.url));
const attribute = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

test("all local HTML links and anchor targets resolve", async () => {
  const pages = (await readdir(projectRoot)).filter((name) => name.endsWith(".html"));
  const contents = new Map(await Promise.all(pages.map(async (name) => [name, await readFile(join(projectRoot, name), "utf8")])));
  const broken = [];

  for (const [source, html] of contents) {
    for (const match of html.matchAll(/\bhref\s*=\s*["']([^"']+)["']/gi)) {
      const href = match[1];
      if (/^(?:https?:|mailto:|tel:|javascript:|data:|\/\/)/i.test(href)) continue;
      const [pathAndQuery, fragment] = href.split("#", 2);
      const localPath = pathAndQuery.split("?", 1)[0];
      const target = localPath ? localPath.split(/[\\/]/).at(-1) : source;
      const targetHtml = contents.get(target);
      try {
        await access(join(projectRoot, localPath || source));
      } catch {
        broken.push(`${source}: missing ${target}`);
        continue;
      }
      if (fragment && targetHtml && !new RegExp(`\\bid=["']${attribute(decodeURIComponent(fragment))}["']`).test(targetHtml)) {
        broken.push(`${source}: missing ${target}#${fragment}`);
      }
    }
  }

  assert.deepEqual(broken, []);
});

test("signed-in navigation, filtered Match Centre and league management shortcuts use their routes", async () => {
  const [script, matchScript, matchJourney, matchScoreboardCore, liveScript, livePage, myLeagues, admin, createLeague] = await Promise.all([
    readFile(join(projectRoot, "script.js"), "utf8"),
    readFile(join(projectRoot, "match.js"), "utf8"),
    readFile(join(projectRoot, "singles-match-journey.mjs"), "utf8"),
    readFile(join(projectRoot, "match-scoreboard-core.mjs"), "utf8"),
    readFile(join(projectRoot, "live-matches.js"), "utf8"),
    readFile(join(projectRoot, "live-matches.html"), "utf8"),
    readFile(join(projectRoot, "my-leagues.html"), "utf8"),
    readFile(join(projectRoot, "admin.html"), "utf8"),
    readFile(join(projectRoot, "create-league.html"), "utf8")
  ]);
  assert.match(script, /apiRequest\("\/api\/me\/managed-leagues"\)/);
  assert.match(script, /apiRequest\("\/api\/me\/leagues"\)/);
  assert.match(script, /adminLink\.hidden = !adminAvailable/);
  assert.match(script, /mobileAccountSection\.hidden = !signedIn/);
  assert.match(script, /aria-expanded/);
  assert.match(script, /event\.key === "Escape"/);
  assert.doesNotMatch(script, /data-nav-logout|nav-logout/);
  assert.match(script, /create-league\.html\?manage=/);
  assert.match(matchScript, /search\.get\("leagueId"\)/);
  assert.match(matchScript, /filters\.set\("leagueId", filterLeagueId\)/);
  assert.match(matchScript, /const endpoint = query \? `\/api\/matches\?\$\{query\}` : "\/api\/matches"/);
  assert.match(matchScript, /const requestedFilters = matchListFilters\(search\)/);
  assert.match(matchScript, /typeFilter = requestedFilters\.type/);
  assert.match(matchJourney, /status === "completed"/,
    "Completed-match navigation remains an explicit supported filter.");
  assert.match(matchScript, /managedSinglesFixtureUrl\(league\.id\)/,
    "Organizer setup links are built only from the managed-league response.");
  assert.match(script, /competitionSearch\.get\("fixtureType"\) === "singles_league"/,
    "The existing league fixture form can be opened in Singles setup mode.");
  assert.match(matchScript, /filters\.set\("type", typeFilter\)/,
    "The Singles filter is sent to the existing match-list API.");
  assert.match(matchScript, /if \(requestedFilters\.status\) filters\.set\("status", requestedFilters\.status\)/,
    "The validated status from the current route is forwarded to the Match API.");
  assert.match(matchScript, /match\.completedAt \|\| match\.scheduledAt/);
  assert.match(matchScript, /previousMatches \? "View Match" : "Open scoreboard"/);
  assert.match(matchScript, /const isFinal = match\.status === "completed"/);
  assert.match(matchScript, /permissions\.canOperate !== true/);
  assert.match(matchScript, /scheduled: "Scheduled"/,
    "Scheduled fixtures keep an explicit scheduled state in the Match Centre.");
  assert.match(matchScript, /\/api\/matches\/\$\{encodeURIComponent\(matchId\)\}/);
  assert.match(matchScript, /formatElapsedMatchTime\(match/,
    "The scoreboard reads the server-backed match start time through the shared timer helper.");
  assert.match(matchScoreboardCore, /Date\.parse\(match\?\.startedAt \|\| ""\)/,
    "The extracted timer helper uses the authoritative match start timestamp.");
  assert.match(matchScript, /showModal\(\)/);
  assert.match(matchScript, /setInterval\(refreshCurrentMatch, 4000\)/);
  assert.match(matchScript, /const scrollPosition = window\.scrollY/,
    "A scoreboard mutation captures the user's current reading position before rerendering.");
  assert.match(matchScript, /focus\?\.\(\{ preventScroll: true \}\)/,
    "Score result feedback restores keyboard focus without causing a browser scroll jump.");
  assert.match(matchScript, /requestAnimationFrame\(\(\) => window\.scrollTo\(0, scrollPosition\)\)/,
    "The Match Centre restores its position again after the rerender layout settles.");
  assert.match(matchScript, /frameProgressSummary\(match, frames\)/,
    "The scoreboard uses the shared saved-format progress summary.");
  assert.match(matchScoreboardCore, /Final · \$\{home\}–\$\{away\} · Race to \$\{raceTo\}/,
    "A finished race reports its final score without suggesting unplayed frames remain.");
  assert.match(script, /const maxRaceTo = 250/,
    "League and fixture format controls match the 500-possible-frame Race-to ceiling.");
  assert.match(script, /framePattern/,
    "Large formats use compact repeating frame patterns instead of thousands of manual frame controls.");
  assert.match(liveScript, /api\.request\("\/api\/matches\/live", \{ cache: "no-store" \}\)/);
  assert.match(liveScript, /setInterval\(refresh, 4000\)/);
  assert.match(liveScript, /match\.homeTeam \|\| match\.homeSideName/);
  assert.match(liveScript, /match\.currentFrame/);
  assert.match(livePage, /data-live-matches-page/);
  assert.match(livePage, /Live Matches/);
  assert.match(createLeague, /id="league-management"/);
  assert.match(myLeagues, /data-my-leagues-page/);
  assert.match(admin, /data-admin-page/);
});

test("all site headers use the required navigation groups without Contact Us or Log out", async () => {
  const pages = (await readdir(projectRoot)).filter((name) => name.endsWith(".html"));
  for (const name of pages) {
    const html = await readFile(join(projectRoot, name), "utf8");
    if (/<meta name="breakdish-local-preview" content="(?:true|synthetic-only)">/.test(html)) continue;
    const nav = html.match(/<nav id="primary-nav"[\s\S]*?<\/nav>/)?.[0];
    if (name === "super-admin.html" || name === "super-admin-players.html") {
      assert.match(html, /class="topbar"[\s\S]*?<nav class="main-nav"/u,
        `${name} retains its approved protected administration header.`);
      assert.match(html, /assets\/break-dish-pool-league-emblem\.png/u);
      continue;
    }
    assert.ok(nav, `${name} must have the shared main navigation.`);
    assert.doesNotMatch(nav, /Contact Us|Log out|Log In|Sign Up/i, `${name} must not put contact or auth actions in the global navigation.`);
    if (/class="primary-nav public-home-nav"/u.test(nav)) {
      assert.match(nav, /href="join-league\.html#league-directory"[^>]*>Leagues<\/a>/u);
      assert.match(nav, /href="events\.html"[^>]*>Flyers<\/a>/u);
      assert.match(nav, /href="player-statistics\.html"[^>]*>Player Stats<\/a>/u);
      assert.match(nav, /href="terms\.html"[^>]*>Rules/u);
      assert.match(nav, /data-nav-mobile-account/u);
      continue;
    }
    if (/class="primary-nav design12-primary-nav"/u.test(nav)) {
      assert.match(nav, /href="index\.html#home"/u);
      assert.match(nav, /href="join-league\.html#league-directory"/u);
      assert.match(nav, /href="events\.html"/u);
      assert.match(nav, /href="live-matches\.html"/u);
      assert.match(nav, /href="terms\.html"/u);
      continue;
    }
    assert.match(nav, /href="admin\.html" data-nav-admin hidden/, `${name} keeps Admin hidden until a managed-league role is confirmed.`);
    assert.match(nav, /<details class="nav-dropdown" data-nav-dropdown>[\s\S]*?href="my-leagues\.html"[\s\S]*?href="create-league\.html"[\s\S]*?href="join-league\.html"[\s\S]*?(?:href="standings\.html"|href="index\.html#tables")/,
      `${name} links League Tables to a supported table route.`);
    assert.match(nav, /<a href="historic-results\.html"(?: aria-current="page")?>Historic Results<\/a>/, `${name} links to the Historic Results page.`);
    assert.doesNotMatch(nav, /href="index\.html#results"[^>]*>Results<\/a>/, `${name} no longer sends the main Results link to the homepage section.`);
    const matchDropdown = nav.match(/<details class="nav-dropdown" data-nav-dropdown><summary aria-expanded="false">Match Centre[\s\S]*?<div class="nav-dropdown-menu">([\s\S]*?)<\/div><\/details>/)?.[1];
    assert.ok(matchDropdown, `${name} keeps Match Centre as the dropdown heading.`);
    assert.deepEqual([...matchDropdown.matchAll(/<a href="([^"]+)"/g)].map((link) => link[1]), [
      "live-matches.html",
      "match.html?status=completed"
    ], `${name} lists Live Matches before Previous Matches.`);
    assert.match(matchDropdown, /data-nav-previous-matches/);
    assert.match(nav, /data-nav-mobile-account/);
  }
});

test("local event and venue prototypes are explicitly marked as previews", async () => {
  for (const name of ["events.html", "venue-finder.html"]) {
    const html = await readFile(join(projectRoot, name), "utf8");
    assert.match(html, /<meta name="breakdish-local-preview" content="true">/,
      `${name} identifies itself as a prototype so it is not mistaken for a production site header.`);
    assert.match(html, /Local prototype|Directory prototype|DEVELOPMENT PREVIEW|SYNTHETIC DATA/,
      `${name} visibly discloses its preview status.`);
  }
});

test("password recovery is reachable from login and uses the shared responsive site shell", async () => {
  const [login, recovery, module] = await Promise.all([
    readFile(join(projectRoot, "login.html"), "utf8"),
    readFile(join(projectRoot, "password-reset.html"), "utf8"),
    readFile(join(projectRoot, "password-recovery.mjs"), "utf8")
  ]);
  assert.match(login, /href="password-reset\.html">Forgot your password\?/);
  assert.match(recovery, /name="referrer" content="no-referrer"/);
  assert.match(recovery, /class="site-header/);
  assert.match(recovery, /id="primary-nav"/);
  assert.match(recovery, /password-recovery\.mjs/);
  assert.match(recovery, /data-password-request-form/);
  assert.match(recovery, /data-password-reset-form/);
  assert.match(module, /"\/api\/auth\/request-password-reset"/);
  assert.match(module, /"\/api\/auth\/reset-password"/);
  assert.match(module, /history\.replaceState\(null, "", windowRef\.location\.pathname\)/);
  assert.doesNotMatch(recovery, /name="(?:token|newPassword)"[^>]*type="hidden"/i,
    "Reset tokens are not copied into hidden HTML fields; the page keeps them in memory after clearing the URL.");
});

test("Historic Results page uses the public league, completed-season and results API hierarchy", async () => {
  const [page, historicScript] = await Promise.all([
    readFile(join(projectRoot, "historic-results.html"), "utf8"),
    readFile(join(projectRoot, "historic-results.js"), "utf8")
  ]);
  assert.match(page, /data-historic-results-page/);
  assert.match(page, /data-historic-breadcrumb/);
  assert.match(page, /historic-results\.js/);
  assert.match(historicScript, /\/api\/historic-results/);
  assert.match(historicScript, /\/seasons/);
  assert.match(historicScript, /\/matches/);
  assert.match(historicScript, /match\.completedAt \|\| match\.scheduledAt/);
  assert.match(historicScript, /Round \$\{match\.roundNumber\}/);
  assert.match(historicScript, /match\.homeScore/);
  assert.match(historicScript, /match\.homeTeam \|\| match\.homeSideName/);
  assert.match(historicScript, /match\.awayTeam \|\| match\.awaySideName/);
  assert.match(historicScript, /match\.html\?id=/);
  assert.doesNotMatch(page + historicScript, /upload|import file|platform admin/i,
    "No history upload control is exposed before the project has a platform-admin role.");
});
