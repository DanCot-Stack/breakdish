import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  buildPersonalHistoryUrl,
  initialisePlayerStatistics,
  isOrderedHistoryDateRange,
  isLocalPlayerProfileStaticReview,
  isPublicPlayerProfileRequest,
  requestProfileLogout,
  selectUpcomingFixtures
} from "./player-statistics-page.mjs";

test("player history URL keeps category and inclusive date filters on the own-account endpoint", () => {
  const url = buildPersonalHistoryUrl({
    page: 2, pageSize: 10, type: "casual_singles", from: "2026-02-01", to: "2026-02-28"
  });
  const parsed = new URL(url, "https://break-dish.example");
  assert.equal(parsed.pathname, "/api/me/matches");
  assert.deepEqual(Object.fromEntries(parsed.searchParams), {
    page: "2", pageSize: "10", type: "casual_singles", from: "2026-02-01", to: "2026-02-28"
  });
  assert.equal(isOrderedHistoryDateRange("2026-02-01", "2026-02-28"), true);
  assert.equal(isOrderedHistoryDateRange("2026-02-28", "2026-02-01"), false);
  assert.equal(isOrderedHistoryDateRange("2026-02-01", ""), true);
});

test("player history and Practice have separate accessible date-filter controls", () => {
  const html = readFileSync(new URL("./player-statistics.html", import.meta.url), "utf8");
  assert.match(html, /<form[^>]+data-history-filter[\s\S]*?type="date" data-history-from[\s\S]*?type="date" data-history-to[\s\S]*?Apply dates/);
  assert.match(html, /<form[^>]+data-practice-filter[\s\S]*?type="date" data-practice-from[\s\S]*?type="date" data-practice-to[\s\S]*?Apply dates/);
  assert.match(html, /Filter dates \(UTC\)/);
  assert.match(html, /Filter Practice dates \(UTC\)/);
});

test("the profile refuses public target selection before making profile requests", () => {
  assert.equal(isPublicPlayerProfileRequest("?playerId=another-player"), true);
  assert.equal(isPublicPlayerProfileRequest("?tab=practice"), false);
  assert.equal(isPublicPlayerProfileRequest(""), false);
  const source = readFileSync(new URL("./player-statistics-page.mjs", import.meta.url), "utf8");
  assert.match(source, /if \(isPublicPlayerProfileRequest[\s\S]*?return;[\s\S]*?Promise\.all/,
    "A target-player URL must stop before either signed-in self endpoint is requested.");
});

test("static profile review is loopback-only, explicitly marked and opt-in", () => {
  const base = { search: "?static-review=1", hostname: "127.0.0.1", marker: "player-profile" };
  assert.equal(isLocalPlayerProfileStaticReview(base), true);
  assert.equal(isLocalPlayerProfileStaticReview({ ...base, hostname: "break-dish.com" }), false);
  assert.equal(isLocalPlayerProfileStaticReview({ ...base, marker: "" }), false);
  assert.equal(isLocalPlayerProfileStaticReview({ ...base, search: "" }), false);
  assert.equal(isLocalPlayerProfileStaticReview({ ...base, search: "?static-review=true" }), false);
});

test("profile static review renders labelled empty placeholders without requesting account data", async () => {
  const nodes = new Map();
  const selectorKeys = [
    "[data-statistics-status]", "[data-statistics-content]", "[data-statistics-login]",
    "[data-profile-static-preview-banner]", "[data-player-name]",
    "[data-player-id]", "[data-player-teams]", "[data-player-biography]", "[data-player-location]",
    "[data-competitive-summary]", "[data-casual-singles-summary]", "[data-practice-summary]",
    "[data-format-statistics]", "[data-team-contributions]", "[data-team-overall]",
    "[data-doubles-partnerships]", "[data-practice-head-to-head]", "[data-upcoming-fixtures]",
    "[data-history-list]", "[data-practice-history]", "[data-history-status]",
    "[data-practice-history-status]", "[data-upcoming-status]", "[data-statistics-notes]"
  ];
  const replacedLinks = [];
  const previewLink = { tagName: "A", className: "button button-gold", textContent: "Edit Profile", replaceWith(value) { replacedLinks.push(value); } };
  const previewButton = { tagName: "BUTTON", disabled: false, setAttribute() {} };
  const controls = {
    hidden: true,
    setAttribute() {},
    querySelectorAll() { return [previewLink, previewButton]; }
  };
  nodes.set("[data-player-owner-controls]", controls);
  for (const selector of selectorKeys) nodes.set(selector, {
    hidden: selector === "[data-statistics-content]", dataset: {}, textContent: "",
    replaceChildren(...children) { this.children = children; },
    addEventListener() {}, setAttribute() {}, focus() {}
  });
  const root = {
    querySelector(selector) { return nodes.get(selector) || null; },
    querySelectorAll(selector) { return selector === "[data-player-tab]" || selector === "[data-player-panel]" ? [] : []; }
  };
  let requests = 0;
  const result = await initialisePlayerStatistics({
    document: { body: { dataset: { breakdishLocalStaticPreview: "player-profile" } }, createElement() {
      return { className: "", textContent: "", setAttribute() {} };
    } },
    api: { async request() { requests += 1; throw new Error("API must not be called"); } },
    root,
    location: { hostname: "127.0.0.1", search: "?static-review=1" }
  });
  assert.deepEqual(result, { mode: "local-static-review", apiRequests: 0 });
  assert.equal(requests, 0);
  assert.equal(nodes.get("[data-statistics-content]").hidden, false);
  assert.equal(controls.hidden, false);
  assert.equal(previewButton.disabled, true);
  assert.equal(replacedLinks.length, 1);
  assert.equal(replacedLinks[0].tagName, undefined, "the static preview replaces owner links with inert labels");
  assert.match(nodes.get("[data-profile-static-preview-banner]").textContent, /owner controls are inert/i);
  assert.equal(nodes.get("[data-player-name]").textContent, "Player Profile Preview");
  assert.match(nodes.get("[data-competitive-summary]").children[0].textContent, /not loaded/i);
  const sharedScript = readFileSync(new URL("./script.js", import.meta.url), "utf8");
  assert.match(sharedScript, /localStaticReview[\s\S]*?breakdishLocalStaticPreview === "player-profile"[\s\S]*?API requests are disabled/i,
    "the shared navigation request path must also fail closed in this local preview mode");
});

test("the approved profile surface exposes owner-only controls only after self-authentication and no illustrative records", () => {
  const html = readFileSync(new URL("./player-statistics.html", import.meta.url), "utf8");
  const source = readFileSync(new URL("./player-statistics-page.mjs", import.meta.url), "utf8");
  const theme = readFileSync(new URL("./site-theme.css", import.meta.url), "utf8");
  assert.match(html, /assets\/break-dish-pool-league-emblem\.png/);
  assert.match(html, /data-player-owner-controls hidden/);
  assert.match(html, /href="account\.html">Edit Profile/);
  assert.match(html, /href="account\.html">Account Settings/);
  assert.match(html, /data-profile-logout/);
  assert.match(html, /data-player-biography/);
  assert.match(html, /data-player-location/);
  assert.match(html, /Public profiles stay unavailable/);
  assert.match(html, /data-upcoming-fixtures/);
  assert.match(html, /Competitive History/);
  assert.match(html, /Practice Matches/);
  assert.doesNotMatch(html, /John Cooper|Mike Reeves|Alan Brooks|Break Dish Club|66\.7%/,
    "Illustrative reference data must not become profile content.");
  assert.match(source, /root\.querySelector\("\[data-player-owner-controls\]"\)\.hidden = false/,
    "Owner controls become visible only after the session-scoped profile and statistics requests succeed.");
  assert.match(source, /achievement records are not available from the current verified data service/i);
  assert.match(theme, /@media \(max-width: 960px\)[\s\S]*?unified-profile-dashboard/);
  assert.match(theme, /@media \(max-width: 640px\)[\s\S]*?player-profile-owner-actions/);
});

test("upcoming profile fixtures include only future official league/event matches", () => {
  const now = Date.parse("2026-11-24T12:00:00Z");
  const fixtures = selectUpcomingFixtures([
    { id: "later", type: "singles_league", isOfficial: true, status: "scheduled", scheduledAt: "2026-11-27T19:00:00Z" },
    { id: "earlier", type: "tournament_flyer", isOfficial: true, status: "scheduled", scheduledAt: "2026-11-25T19:00:00Z" },
    { id: "past", type: "singles_league", isOfficial: true, status: "scheduled", scheduledAt: "2026-11-20T19:00:00Z" },
    { id: "practice", type: "practice", isOfficial: false, status: "scheduled", scheduledAt: "2026-11-25T19:00:00Z" },
    { id: "casual", type: "casual_singles", isOfficial: false, status: "scheduled", scheduledAt: "2026-11-26T19:00:00Z" },
    { id: "unverified", type: "singles_league", status: "scheduled", scheduledAt: "2026-11-26T19:00:00Z" },
    { id: "completed", type: "team_league", isOfficial: true, status: "completed", scheduledAt: "2026-11-26T19:00:00Z" }
  ], now);
  assert.deepEqual(fixtures.map(({ id }) => id), ["earlier", "later"]);
});

test("profile logout uses one sign-out request and reports an uncertain outcome without claiming success", async () => {
  const button = { disabled: false };
  const status = { hidden: true, dataset: {}, textContent: "" };
  const destinations = [];
  let calls = 0;
  const failed = await requestProfileLogout({
    api: { async request(path, options) {
      calls += 1;
      assert.equal(path, "/api/auth/sign-out");
      assert.equal(options.method, "POST");
      return { response: { ok: false } };
    } }, button, status, location: { assign(value) { destinations.push(value); } }
  });
  assert.equal(failed, false);
  assert.equal(calls, 1);
  assert.equal(button.disabled, false);
  assert.equal(status.dataset.state, "error");
  assert.match(status.textContent, /couldn't confirm sign-out/i);
  assert.deepEqual(destinations, []);
});

test("successful profile logout redirects only after the server accepts sign-out", async () => {
  const button = { disabled: false };
  const status = { hidden: true, dataset: {}, textContent: "" };
  const destinations = [];
  const succeeded = await requestProfileLogout({
    api: { async request() { return { response: { ok: true } }; } },
    button, status, location: { assign(value) { destinations.push(value); } }
  });
  assert.equal(succeeded, true);
  assert.deepEqual(destinations, ["login.html?signed-out=1"]);
});
