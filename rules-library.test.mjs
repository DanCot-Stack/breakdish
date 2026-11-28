import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";
import { RULESET_CATALOG, createRulesetReference, resolveRulesetReference } from "./rules-library-catalog.mjs";

test("initial Rules Library contains only the two currently approved, versioned pool rulesets", () => {
  assert.deepEqual(RULESET_CATALOG.map(({ id }) => id), ["international-eightball", "blackball"]);
  assert.equal(RULESET_CATALOG[0].version, "epa-v2d-2026-01");
  assert.equal(RULESET_CATALOG[1].version, "wpa-rules-of-play-2026-10-21-blackball");
  for (const ruleset of RULESET_CATALOG) {
    assert.ok(ruleset.documentUrl.startsWith("https://"));
    assert.ok(ruleset.sourceUrl.startsWith("https://"));
    assert.deepEqual(ruleset.formats, ["singles", "doubles", "teams"]);
  }
});

test("ruleset references require an exact current version and applicable format", () => {
  const ref = createRulesetReference("blackball", { competitionType: "doubles" });
  assert.deepEqual(ref, { id: "blackball", version: "wpa-rules-of-play-2026-10-21-blackball" });
  assert.equal(resolveRulesetReference(ref, { competitionType: "doubles" }).id, "blackball");
  assert.equal(resolveRulesetReference({ id: "blackball", version: "old" }), null);
  assert.equal(createRulesetReference("international-eightball", { competitionType: "unsupported" }), null);
});

test("the public page links authoritative sources without copying supplied PDFs or rule text", () => {
  const page = readFileSync(new URL("./rules-library.html", import.meta.url), "utf8");
  const renderer = readFileSync(new URL("./rules-library.mjs", import.meta.url), "utf8");
  const nav = readFileSync(new URL("./responsive-navigation.mjs", import.meta.url), "utf8");
  assert.match(page, /data-rules-library/);
  assert.match(page, /source-linked library/i);
  assert.match(nav, /label: "Rules Library", href: "rules-library\.html"/);
  assert.match(renderer, /rel = "noopener noreferrer"/);
  assert.match(renderer, /Open current rules document/);
  assert.ok(existsSync(new URL("./rules-library.css", import.meta.url)));
  assert.doesNotMatch(page, /Rule Library\/[^"']+\.pdf/i);
});

test("event draft API and form pin a chosen ruleset reference and never invent a selection", () => {
  const client = readFileSync(new URL("./saved-event-drafts.mjs", import.meta.url), "utf8");
  const api = readFileSync(new URL("./api/tournament-store.js", import.meta.url), "utf8");
  const form = readFileSync(new URL("./events.html", import.meta.url), "utf8");
  assert.match(form, /name="rulesetId" required/);
  assert.match(client, /ruleset: rulesetReference/);
  assert.match(api, /validatedRulesSnapshot\(details\.rulesSnapshot, competitionType\)/);
  assert.match(api, /Choose a published ruleset from the Rules Library/);
});

test("active match rules access is a dialog-only action and uses the event-pinned version", () => {
  const matchStore = readFileSync(new URL("./api/match-store.js", import.meta.url), "utf8");
  const matchUi = readFileSync(new URL("./match.js", import.meta.url), "utf8");
  assert.match(matchStore, /te\.rules_snapshot AS event_rules_snapshot/);
  assert.match(matchStore, /eventRuleset: \{ id: row\.event_rules_snapshot\.ruleset\.id, version: row\.event_rules_snapshot\.ruleset\.version \}/);
  assert.match(matchUi, /function buildRulesDialog\(match\)/);
  assert.match(matchUi, /match-view-rules", "View Event Rules"/);
  assert.match(matchUi, /button\.addEventListener\("click", \(\) => dialog\.showModal\(\)\)/);
  const dialogBuilder = matchUi.match(/function buildRulesDialog\(match\) \{([\s\S]*?)\n  \}/)?.[1] || "";
  assert.ok(dialogBuilder);
  assert.doesNotMatch(dialogBuilder, /score|timer|frame|mutate\(/i);
  assert.match(dialogBuilder, /no default is assumed/i);
});
