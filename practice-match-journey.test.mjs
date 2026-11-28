import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { practiceEmptyState } from "./practice-match-journey.mjs";

test("Practice list empty states never imply that private records are public", () => {
  assert.match(practiceEmptyState({ signedIn: false }), /Sign in.*private Practice Matches/i);
  assert.match(practiceEmptyState({ signedIn: true }), /No saved Practice Matches are linked to your account/i);
  assert.match(practiceEmptyState({ signedIn: true, completedOnly: true }), /No completed Practice Matches are linked to your account/i);
});

test("Practice hub links into the shared saved-match and self-only statistics journeys", () => {
  const hub = readFileSync(new URL("./practice.html", import.meta.url), "utf8");
  const matchPage = readFileSync(new URL("./match.html", import.meta.url), "utf8");
  const matchClient = readFileSync(new URL("./match.js", import.meta.url), "utf8");
  const statisticsPage = readFileSync(new URL("./player-statistics.html", import.meta.url), "utf8");
  const statisticsClient = readFileSync(new URL("./player-statistics-page.mjs", import.meta.url), "utf8");
  assert.match(hub, /match\.html\?type=practice/);
  assert.match(hub, /match\.html\?type=practice&amp;status=completed/);
  assert.match(matchPage, /practice\.html#practice-invitation-setup/);
  assert.match(hub, /id="practice-invitation-setup"/);
  assert.doesNotMatch(matchPage, /PARTNER SELECTION IS NOT READY/);
  assert.match(hub, /player-statistics\.html\?tab=practice/);
  assert.match(matchPage, /data-practice-journey/);
  assert.match(matchClient, /filters\.set\("type", typeFilter\)/);
  assert.match(matchClient, /\/api\/matches\/\$\{encodeURIComponent\(match\.id\)\}\/frames/);
  assert.match(matchClient, /\/api\/matches\/\$\{encodeURIComponent\(match\.id\)\}\/confirm/);
  assert.match(matchClient, /\/api\/matches\/\$\{encodeURIComponent\(match\.id\)\}\/finalize/);
  const invitations = readFileSync(new URL("./practice-invitations.mjs", import.meta.url), "utf8");
  assert.match(invitations, /\/api\/me\/practice-invitations/);
  assert.match(invitations, /\/api\/practice-invitations\/preview/);
  assert.match(invitations, /\/api\/practice-invitations\/respond/);
  assert.match(invitations, /confirm and create session|Confirm and create session/i);
  assert.match(statisticsPage, /data-player-tab="practice"/);
  assert.match(statisticsClient, /api\.request\(PERSONAL_STATISTICS_ENDPOINT/);
  assert.match(statisticsClient, /query\.set\("type", type\)/);
});

test("Practice UI does not use the Super Admin test-only creation endpoint or claim One-Visit support", () => {
  const hub = readFileSync(new URL("./practice.html", import.meta.url), "utf8");
  const matchPage = readFileSync(new URL("./match.html", import.meta.url), "utf8");
  const practiceUi = hub + matchPage;
  assert.doesNotMatch(practiceUi, /\/api\/platform\/test-practice-matches/);
  assert.match(practiceUi, /confirm their acceptance before a session is created/i);
  assert.match(practiceUi, /One-Visit Clearance.*not supported|One-Visit Clearance.*not recorded/i);
  assert.match(practiceUi, /Dish and Counter Dish/i);
});

test("Practice invitation mutations block duplicate submission after an unknown result", () => {
  const source = readFileSync(new URL("./practice-invitations.mjs", import.meta.url), "utf8");
  const createHandler = source.split('form.addEventListener("submit", async (event) => {')[1]?.split('document.querySelector("[data-practice-copy]"')[0] || "";
  assert.ok(createHandler, "The Practice invitation creation handler must remain present.");
  assert.match(source, /if \(MUTATING_METHODS\.has\(method\) && response\.status >= 500\) error\.actionOutcomeUnknown = true/);
  assert.match(source, /error\.breakDishActionOutcomeUnknown === true\) \{\s*error\.actionOutcomeUnknown = true/,
    "A fetch rejection on a Practice mutation must keep the action locked as uncertain.");
  assert.match(source, /form\.dataset\.outcomeUnknown === "true"/);
  assert.match(source, /invitation may have been created\. Do not submit again/);
  assert.match(source, /Practice Match may have been created\. Do not confirm again/);
  assert.match(source, /Your invitation response may have been saved\. Do not accept or decline again/);
  assert.match(source, /Status unknown — do not retry/);
  assert.doesNotMatch(createHandler, /finally\s*\{\s*submit\.disabled = false;\s*\}/,
    "An unknown create result must not be unconditionally unlocked in finally.");
});

