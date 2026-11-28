import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import {
  buildSeasonTransitionProposal,
  SeasonTransitionValidationError
} from "./season-transition-planner.mjs";

const completedSeason = {
  id: "old-season",
  name: "Old Season",
  status: "completed",
  divisions: [
    { id: "old-lower", name: "Custom Lower", tierOrder: 1, finalTable: [
      { teamId: "a", name: "Club A", position: 1 },
      { teamId: "b", name: "Club B", position: 2 }
    ] },
    { id: "old-upper", name: "Custom Upper", tierOrder: 2, finalTable: [
      { teamId: "c", name: "Club C", position: 1 }
    ] }
  ]
};
const candidates = [
  { id: "a", name: "Club A", currentDivisionId: "old-lower", eligible: true, registrationApproved: true },
  { id: "b", name: "Club B", currentDivisionId: "old-lower", eligible: true, registrationApproved: true },
  { id: "c", name: "Club C", currentDivisionId: "old-upper", eligible: true, registrationApproved: true }
];
const divisions = [
  { id: "next-lower", name: "Harbour Division", tierOrder: 1, capacity: 2 },
  { id: "next-upper", name: "Foundry Division", tierOrder: 2, capacity: 2 }
];

function proposal(overrides = {}) {
  return buildSeasonTransitionProposal({
    completedSeason,
    nextSeasonId: "new-season",
    nextDivisions: divisions,
    candidates,
    selections: { a: "next-upper", b: "next-lower", c: "next-lower" },
    ...overrides
  });
}

test("creates a proposal only from an explicitly completed overall season", () => {
  assert.equal(proposal().proposalStatus, "local-draft-only");
  assert.equal(proposal().persisted, false);
  assert.equal(proposal().published, false);
  assert.throws(() => proposal({ completedSeason: { ...completedSeason, status: "active" } }),
    (error) => error instanceof SeasonTransitionValidationError && error.code === "season-not-completed");
});

test("uses explicit administrator allocations and custom division tiers, never table position auto-promotion", () => {
  const result = proposal();
  const byId = new Map(result.assignments.map((entry) => [entry.teamId, entry]));
  assert.equal(byId.get("a").finalPosition, 1);
  assert.equal(byId.get("a").movement, "promote");
  assert.equal(byId.get("b").movement, "remain");
  assert.equal(byId.get("c").movement, "relegate");
  assert.equal(result.divisions.find((entry) => entry.divisionId === "next-lower").availablePlaces, 0);
  assert.equal(result.divisions.find((entry) => entry.divisionId === "next-upper").availablePlaces, 1);
});

test("requires an explicit include-or-remove choice for every returning team", () => {
  assert.throws(() => proposal({ selections: { a: "next-upper", b: "next-lower" } }),
    (error) => error.code === "decision-required");
  const result = proposal({ selections: { a: "next-upper", b: null, c: "next-lower" } });
  assert.equal(result.assignments.find((entry) => entry.teamId === "b").movement, "not registered");
});

test("rejects ineligible, unapproved or unknown destination assignments", () => {
  assert.throws(() => proposal({ candidates: candidates.map((team) => team.id === "a" ? { ...team, eligible: false } : team) }),
    (error) => error.code === "approval-required");
  assert.throws(() => proposal({ candidates: candidates.map((team) => team.id === "a" ? { ...team, registrationApproved: false } : team) }),
    (error) => error.code === "approval-required");
  assert.throws(() => proposal({ selections: { a: "missing", b: "next-lower", c: "next-lower" } }),
    (error) => error.code === "destination");
});

test("rejects duplicate assignments, duplicate standings rows and capacity overflow", () => {
  assert.throws(() => proposal({ candidates: [...candidates, candidates[0]] }), (error) => error.code === "candidate-id");
  const duplicateSeason = {
    ...completedSeason,
    divisions: completedSeason.divisions.map((division) => ({ ...division, finalTable: [...division.finalTable] }))
  };
  duplicateSeason.divisions[1].finalTable.push({ teamId: "a", name: "Club A", position: 2 });
  assert.throws(() => proposal({ completedSeason: duplicateSeason }), (error) => error.code === "final-team-duplicate");
  assert.throws(() => proposal({ nextDivisions: divisions.map((division) => division.id === "next-lower" ? { ...division, capacity: 1 } : division) }),
    (error) => error.code === "capacity-exceeded");
});

test("accepts a newly approved team and rejects an unapproved new registration from assignment", () => {
  const newTeam = { id: "new-d", name: "Club D", currentDivisionId: null, eligible: true, registrationApproved: true, isNew: true };
  const result = proposal({
    candidates: [...candidates, newTeam],
    selections: { a: "next-upper", b: "next-lower", c: "next-lower", "new-d": "next-upper" }
  });
  assert.equal(result.assignments.find((entry) => entry.teamId === "new-d").movement, "new team");
  assert.throws(() => proposal({
    candidates: [...candidates, { ...newTeam, registrationApproved: false }],
    selections: { a: "next-upper", b: "next-lower", c: "next-lower", "new-d": "next-upper" }
  }), (error) => error.code === "approval-required");
});

test("requires uniquely ordered custom division tiers and does not hardcode division names", () => {
  const custom = divisions.map((division, index) => ({ ...division, name: `League Area ${index + 1}` }));
  assert.equal(proposal({ nextDivisions: custom }).divisions[0].divisionName, "League Area 1");
  assert.throws(() => proposal({ nextDivisions: divisions.map((division) => ({ ...division, tierOrder: 1 })) }),
    (error) => error.code === "division-order");
});

test("rejects duplicate custom division names while allowing tied final standings", () => {
  assert.throws(() => proposal({ nextDivisions: [
    { ...divisions[0], name: "Same name" }, { ...divisions[1], name: " same NAME " }
  ] }), (error) => error.code === "division-name-duplicate");
  const tiedPositionSeason = {
    ...completedSeason,
    divisions: completedSeason.divisions.map((division) => ({ ...division, finalTable: [...division.finalTable] }))
  };
  tiedPositionSeason.divisions[0].finalTable[1] = { ...tiedPositionSeason.divisions[0].finalTable[1], position: 1 };
  const result = proposal({ completedSeason: tiedPositionSeason });
  assert.equal(result.assignments.find((entry) => entry.teamId === "a").finalPosition, 1);
  assert.equal(result.assignments.find((entry) => entry.teamId === "b").finalPosition, 1);
});

test("preview remains clearly synthetic, local-only and unable to publish or contact an API", async () => {
  const html = await readFile(new URL("./season-transition-preview.html", import.meta.url), "utf8");
  const source = await readFile(new URL("./season-transition-preview.mjs", import.meta.url), "utf8");
  assert.match(html, /SYNTHETIC PREVIEW — NOTHING IS SAVED OR PUBLISHED/);
  assert.match(html, /Confirm and publish — planned/);
  assert.match(html, /<button[^>]*disabled[^>]*aria-describedby="publish-disabled-reason"/);
  assert.match(html, /custom division name/i);
  assert.doesNotMatch(html, /api\.break-dish\.com|name=["']breakdish-api-url|script\.js/);
  assert.doesNotMatch(source, /\bfetch\s*\(|BreakDishApi|apiRequest\s*\(|localStorage|sessionStorage|indexedDB/);
  assert.match(source, /buildSeasonTransitionProposal/);
});
