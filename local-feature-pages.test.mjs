import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

test("local event preview blocks shared API requests before fetch while venue preview stays local-only", async () => {
  const eventHtml = await readFile(new URL("./events.html", import.meta.url), "utf8");
  const venueHtml = await readFile(new URL("./venue-finder.html", import.meta.url), "utf8");
  const sharedScript = await readFile(new URL("./script.js", import.meta.url), "utf8");
  assert.match(eventHtml, /<meta name="breakdish-local-preview" content="true">/);
  assert.match(eventHtml, /<meta name="breakdish-api-url" content="https:\/\/api\.break-dish\.com">/);
  assert.match(eventHtml, /<script src="script\.js" defer><\/script>/);
  assert.doesNotMatch(venueHtml, /api\.break-dish\.com|name=["']breakdish-api-url/i);
  assert.doesNotMatch(venueHtml, /script\.js/);
  assert.match(venueHtml, /feature-nav\.mjs/);
  const previewGuard = sharedScript.indexOf("const localFeaturePreview =");
  const blockedResponse = sharedScript.indexOf("if (localFeaturePreview)", previewGuard);
  const fetchCall = sharedScript.indexOf("response = await fetch(", blockedResponse);
  assert.ok(previewGuard >= 0 && blockedResponse > previewGuard && fetchCall > blockedResponse,
    "localhost event previews must return before the shared fetch path can contact the configured production API");
  assert.match(sharedScript.slice(blockedResponse, fetchCall), /status: 503/);
  for (const file of ["events.mjs", "saved-event-drafts.mjs", "event-registration.mjs", "event-entry-management.mjs",
    "event-publication-controls.mjs", "event-persisted-draws.mjs", "event-public-draws.mjs", "event-administrators.mjs",
    "venue-finder.mjs", "feature-nav.mjs", "venue-directory.mjs"]) {
    const source = await readFile(new URL(`./${file}`, import.meta.url), "utf8");
    assert.doesNotMatch(source, /\bfetch\s*\(/, `${file} must route requests through the shared guarded API helper`);
  }
});

test("the event page describes in-memory limits and disabled formats honestly", async () => {
  const html = await readFile(new URL("./events.html", import.meta.url), "utf8");
  const module = await readFile(new URL("./events.mjs", import.meta.url), "utf8");
  const registration = await readFile(new URL("./event-registration.mjs", import.meta.url), "utf8");
  const css = await readFile(new URL("./competition-tools.css", import.meta.url), "utf8");
  assert.match(html, /DRAW PREVIEW — SYNTHETIC DATA ONLY/);
  assert.match(html, /setup, entrants, draws and table allocation below stay in this page's memory/i);
  assert.match(html, /saved Event Administrators panel above is a separate authenticated feature/i);
  assert.doesNotMatch(html, /NOTHING IS SENT OR SAVED/);
  assert.match(html, /current API can save basic event details only/i);
  assert.match(html, /Match scheduling, scoring and full event operations remain under development/i,
    "The event hero accurately describes the current saved-draft and preview boundary.");
  assert.match(html, /data-start-event="flyer"/);
  assert.match(html, /data-start-event="tournament"/);
  assert.match(html, /registration-controls/);
  assert.match(module, /Optional Doubles pair name/);
  assert.match(module, /Add Player \/ Register Player/);
  assert.match(module, /Event captain/);
  assert.match(html, /waiting list/i);
  assert.match(html, /DRAFT · UNPUBLISHED/);
  assert.match(html, /Publication is not available here/);
  assert.match(html, /id="toggle-preview-registration"[^>]*>Registration: CLOSED<\/button>/);
  assert.match(html, /id="toggle-preview-registration-entries"[^>]*>Registration: CLOSED<\/button>/);
  assert.match(module, /entrantRegistrationStateButton\.addEventListener\("click", \(\) => setRegistrationOpen\(!registrationOpen\)\)/);
  assert.match(css, /registration-state-button\.is-open[^\n]*color:/);
  assert.match(css, /registration-state-button\.is-closed[^\n]*color:/);
  assert.match(html, /Manual placements after registration closes/);
  assert.match(module, /Close registration before generating a draw or fixture preview/);
  assert.match(module, /reviewed new draw version/);
  assert.match(module, /applyManualDrawPlacements/);
  assert.match(module, /function makeElement\(tagName, className = "", text = ""\)/);
  assert.match(module, /element\.textContent = text/);
  assert.match(html, /name="raceTo"[^>]*required/);
  assert.doesNotMatch(html, /name="raceTo"[^>]*value=/);
  for (const name of ["winPoints", "lossPoints", "pointsPerFrame"]) {
    assert.match(html, new RegExp(`name="${name}"[^>]*type="number"`));
    assert.doesNotMatch(html, new RegExp(`name="${name}"[^>]*value=`));
  }
});

test("Main Draw corrections distinguish an existing Plate from one that must be prepared", async () => {
  const module = await readFile(new URL("./events.mjs", import.meta.url), "utf8");
  assert.match(module, /const supersedesPlate = invalidatesPlate && Boolean\(eventDraft\.plateBracket\)/,
    "A correction supersedes a Plate only when a Plate preview already exists.");
  assert.match(module, /if \(supersedesPlate\) \{[\s\S]*?nextDraft\.plateBracket = null;[\s\S]*?nextDraft\.plateChampionId = null;/,
    "An existing dependent Plate is preserved in local history and invalidated when its qualifying loser changes.");
  assert.match(module, /No Plate preview existed to supersede and no server result changed/,
    "The correction status does not claim to invalidate a Plate that has not been prepared.");
});

test("venue preview labels all listing data synthetic and never offers fake directions", async () => {
  const html = await readFile(new URL("./venue-finder.html", import.meta.url), "utf8");
  assert.match(html, /SYNTHETIC DATA/);
  assert.match(html, /call ahead to confirm the venue is open/i);
  assert.match(html, /no real coordinates/i);
  assert.match(html, /updated UK venue workbook has been supplied for private import review/i);
  assert.match(html, /candidate rows are not loaded into this page/i);
  assert.match(html, /This queue exists only in this page's memory/i);
});

test("season transition preview provides site navigation but remains disconnected from the API", async () => {
  const html = await readFile(new URL("./season-transition-preview.html", import.meta.url), "utf8");
  const module = await readFile(new URL("./season-transition-preview.mjs", import.meta.url), "utf8");
  assert.match(html, /id="primary-nav" class="primary-nav" aria-label="Main navigation"/);
  assert.match(html, /feature-nav\.mjs/);
  assert.match(html, /SYNTHETIC PREVIEW — NOTHING IS SAVED OR PUBLISHED/);
  assert.match(html, /Confirm and publish — planned/);
  assert.doesNotMatch(module, /\bfetch\s*\(|BreakDishApi|apiRequest\s*\(/);
});
