import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const [html, script, css] = await Promise.all([
  readFile(new URL("./create-league.html", import.meta.url), "utf8"),
  readFile(new URL("./script.js", import.meta.url), "utf8"),
  readFile(new URL("./styles.css", import.meta.url), "utf8")
]);

test("Create a League keeps the approved five numbered sections in order", () => {
  const sectionIds = [...html.matchAll(/<section class="design5-panel[^>]*aria-labelledby="([^"]+)"/g)]
    .map((match) => match[1]);
  assert.deepEqual(sectionIds, [
    "league-details-heading",
    "league-divisions-heading",
    "league-rules-heading",
    "league-venues-heading",
    "league-admins-heading"
  ]);
  assert.equal((html.match(/class="design5-progress"/g) || []).length, 1);
  assert.equal((html.match(/class="design5-progress"[\s\S]*?<\/ol>/)?.[0].match(/<li\b/g) || []).length, 5);
});

test("only API-supported league creation values are submitted", () => {
  const form = html.match(/<form class="design5-create-form"[^>]*>([\s\S]*?)<\/form>/)?.[1];
  assert.ok(form, "Create League form exists");
  const names = [...form.matchAll(/\bname="([^"]+)"/g)].map((match) => match[1]).sort();
  assert.deepEqual(names, ["description", "joinPolicy", "location", "name"]);
  for (const key of ["name", "location", "description", "joinPolicy"]) {
    assert.match(script, new RegExp(`${key}: fields\\.get\\("${key}"\\)`));
  }
  for (const unsupported of ["logo", "shortName", "divisionName", "matchFormat", "venueId", "adminId"]) {
    assert.ok(!names.includes(unsupported), `${unsupported} must not be submitted`);
  }
});

test("league name validation rejects whitespace-only values and matches the server length limit", () => {
  assert.match(html, /id="league-name"[^>]*maxlength="120"[^>]*pattern="\.\*\\S\.\*"[^>]*required/);
  assert.match(script, /breakdish:account-navigation/);
  assert.match(script, /You're signed in\. The server will assign your account as the active league owner when creation succeeds\./);
  assert.match(script, /Sign in to create a league\. The server will assign your account as the active owner\./);
});

test("unsupported controls are disabled and explicitly described", () => {
  assert.match(html, /Upload League Logo<\/button>[\s\S]*?Upload unavailable during creation/);
  assert.match(html, /league-short-name[^>]*disabled/);
  assert.match(html, /league-division-count[^>]*disabled/);
  assert.match(html, /league-match-format[^>]*disabled/);
  assert.match(html, /league-frames[^>]*disabled/);
  assert.match(html, /Venue search unavailable during creation[^>]*disabled/);
  assert.match(html, /Administrator setup after creation[^>]*disabled/);
  assert.match(html, /Only the supported league details and join policy are sent when you create the league/);
  assert.match(html, /grant administrator access to an existing active member/);
  assert.match(html, /new administrator invitations are not available/);
});

test("Design 5 stays compact at the desktop reference width and keeps assistive labels visually hidden", () => {
  assert.match(css, /@media \(max-width: 1120px\) and \(min-width: 621px\)/);
  assert.match(css, /@media \(max-width: 620px\)/);
  assert.match(css, /\.create-league-page \.visually-hidden\s*\{[^}]*clip-path:\s*inset\(50%\)/);
  assert.match(html, /id="league-join-policy-note"/);
});

test("existing create and league-management hooks remain connected", () => {
  assert.match(html, /data-league-create-form/);
  assert.match(html, /data-league-create-status/);
  assert.match(html, /data-league-management/);
  assert.match(html, /data-managed-leagues/);
  assert.match(script, /apiRequest\("\/api\/leagues"/);
  assert.match(script, /apiRequest\("\/api\/me\/managed-leagues"/);
});

test("successful creation confirms the returned owner and links directly to league setup", () => {
  assert.match(html, /data-league-setup-link hidden/);
  assert.match(script, /const createdLeague = payload\?\.league/);
  assert.match(script, /ownerMembership\?\.leagueId !== createdLeague\.id/);
  assert.match(script, /ownerMembership\.role !== "owner"/);
  assert.match(script, /ownerMembership\.status !== "active"/);
  assert.match(script, /competition\.html\?id=\$\{encodeURIComponent\(createdLeague\.id\)\}/);
  assert.match(script, /Continue setup for \$\{createdLeague\.name\}/);
  assert.match(script, /Check Your Leagues before trying again/);
});
