import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const script = await readFile(new URL("./script.js", import.meta.url), "utf8");

test("manager setup exposes season-scoped standings rules through existing API routes", () => {
  assert.match(script, /if \(isManager\) seasonCard\.append\(renderStandingsRuleManagement\(competition\.league\.id, season\)\)/);
  assert.match(script, /\/standings\/" \+ competitionType \+ "\/rules"/);
  assert.match(script, /\/standings\/" \+ competitionType \+ "\/versions\/" \+\s*encodeURIComponent\(version\.id\) \+ "\/publish"/);
  for (const competitionType of ["team_league", "singles_league", "doubles_league"]) {
    assert.ok(script.includes('["' + competitionType + '"'));
  }
});

test("standings editor captures configured points and ordered supported tie-breakers without defaults", () => {
  assert.match(script, /addField\(form, "Points for a win", "winPoints", "number", \{ required: true \}\)/);
  assert.match(script, /addField\(form, "Points for a loss", "lossPoints", "number", \{ required: true \}\)/);
  assert.match(script, /drawPoints: data\.get\("drawsAllowed"\) === "true" \? Number\(data\.get\("drawPoints"\)\) : null/);
  assert.match(script, /new Set\(tieBreakers\)\.size !== tieBreakers\.length/);
  assert.match(script, /postponed\.name = "postponedPolicy"; postponed\.value = "exclude_until_completed"/);
  assert.match(script, /"frame_difference", "Frames For\/Against\/Difference"/);
});

test("rules save as drafts and only an explicit action publishes the latest rule version", () => {
  assert.match(script, /Save unpublished rules version/);
  assert.match(script, /Publish this rules version/);
  assert.match(script, /if \(index === 0 && season\.status !== "completed" && version\.publicationState !== "published"\)/);
  assert.match(script, /if \(!isManager \|\| season\.status === "completed"\) return/);
});
