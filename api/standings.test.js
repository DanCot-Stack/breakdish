import test from "node:test";
import assert from "node:assert/strict";
import {
  calculateStandings,
  StandingsConfigurationError,
  StandingsDataError,
  validateStandingsRules
} from "./standings.js";

const teams = [
  { id: "team-a", name: "A" },
  { id: "team-b", name: "B" },
  { id: "team-c", name: "C" }
];

function rules(overrides = {}) {
  return {
    competitionType: "team_league",
    winPoints: 3,
    drawPoints: null,
    lossPoints: 0,
    drawsAllowed: false,
    tieBreakers: ["frame_difference", "frames_won"],
    forfeitPolicy: "exclude",
    cancelledPolicy: "exclude",
    postponedPolicy: "exclude_until_completed",
    ...overrides
  };
}

function match(id, sideOneId, sideTwoId, sideOneFrames, sideTwoFrames, overrides = {}) {
  return {
    id, matchType: "team_league", status: "completed", isOfficial: true, testOnly: false,
    sideOneId, sideTwoId, sideOneFrames, sideTwoFrames, raceTo: 3, hasForfeit: false,
    ...overrides
  };
}

test("standings require explicit complete scoring rules and do not invent a points system", () => {
  assert.throws(() => validateStandingsRules(null), StandingsConfigurationError);
  assert.throws(() => validateStandingsRules({ ...rules(), winPoints: undefined }), /configured/);
  assert.throws(() => validateStandingsRules(rules({ drawsAllowed: true, drawPoints: null })), /draw points/);
  assert.throws(() => validateStandingsRules(rules({ tieBreakers: ["frames_won", "frames_won"] })), /non-repeating/);
  assert.throws(() => validateStandingsRules(rules({ forfeitPolicy: null })), /forfeited results/);
  assert.throws(() => validateStandingsRules(rules({ cancelledPolicy: null })), /cancelled fixtures/);
  assert.throws(() => validateStandingsRules(rules({ postponedPolicy: "award_points" })), /Postponed fixtures/);
  assert.throws(() => validateStandingsRules(rules({ winPoints: 2_147_483_648 })), /PostgreSQL whole numbers/);
  assert.equal(validateStandingsRules(rules({ winPoints: 1000000 })).winPoints, 1000000,
    "Scoring points are not arbitrarily capped at an unapproved value.");
});

test("only confirmed completed official results of the configured competition contribute", () => {
  const result = calculateStandings({
    rules: rules(), competitors: teams,
    matches: [
      match("final", "team-a", "team-b", 3, 1),
      match("live", "team-b", "team-c", 1, 0, { status: "in_progress" }),
      match("cancelled", "team-c", "team-a", 3, 0, { status: "cancelled" }),
      match("practice", "team-a", "team-c", 3, 0, { matchType: "practice", isOfficial: false }),
      match("test-only", "team-a", "team-c", 3, 0, { testOnly: true }),
      match("other-format", "team-a", "team-c", 3, 0, { matchType: "singles_league" })
    ]
  });
  assert.equal(result.publishable, true);
  assert.equal(result.includedMatchCount, 1);
  assert.equal(result.excludedMatchCount, 5);
  assert.deepEqual(result.standings.map(({ id, points, matchesWon, matchesLost, framesWon, framesLost, position }) =>
    ({ id, points, matchesWon, matchesLost, framesWon, framesLost, position })), [
    { id: "team-a", points: 3, matchesWon: 1, matchesLost: 0, framesWon: 3, framesLost: 1, position: 1 },
    { id: "team-c", points: 0, matchesWon: 0, matchesLost: 0, framesWon: 0, framesLost: 0, position: 2 },
    { id: "team-b", points: 0, matchesWon: 0, matchesLost: 1, framesWon: 1, framesLost: 3, position: 3 }
  ]);
});

test("configured tie-breaker order determines positions and unresolved ties share a position", () => {
  const fixtures = [
    match("ab", "team-a", "team-b", 3, 2),
    match("bc", "team-b", "team-c", 3, 0),
    match("ca", "team-c", "team-a", 3, 1)
  ];
  const result = calculateStandings({
    rules: rules({ winPoints: 2, tieBreakers: ["head_to_head", "frame_difference"] }),
    competitors: teams, matches: fixtures
  });
  assert.deepEqual(result.standings.map(({ id, points, position }) => ({ id, points, position })), [
    { id: "team-b", points: 2, position: 1 },
    { id: "team-a", points: 2, position: 2 },
    { id: "team-c", points: 2, position: 2 }
  ]);

  const tied = calculateStandings({
    rules: rules({ tieBreakers: ["frame_difference"] }), competitors: teams,
    matches: [match("tied", "team-a", "team-b", 3, 3, { raceTo: null, sideOneFrames: 2, sideTwoFrames: 2 })]
  });
  assert.equal(tied.publishable, false, "An unsupported draw blocks publication rather than receiving invented points.");
  assert.ok(tied.blockers.some(({ reason }) => reason === "draw_not_permitted"));
});

test("draw points are applied only when draws are explicitly allowed", () => {
  const result = calculateStandings({
    rules: rules({ drawsAllowed: true, drawPoints: 1 }), competitors: teams,
    matches: [match("draw", "team-a", "team-b", 2, 2, { raceTo: null })]
  });
  const one = result.standings.find(({ id }) => id === "team-a");
  const two = result.standings.find(({ id }) => id === "team-b");
  assert.equal(result.publishable, true);
  assert.equal(one.matchesDrawn, 1);
  assert.equal(two.matchesDrawn, 1);
  assert.equal(one.points, 1);
  assert.equal(two.points, 1);
  assert.equal(one.frameWinPercentage, 50);
});

test("Race-to results must stop at the first-to-N target and cannot draw", () => {
  assert.throws(() => calculateStandings({
    rules: rules(), competitors: teams,
    matches: [match("over-target", "team-a", "team-b", 4, 0)]
  }), StandingsDataError);
  assert.throws(() => calculateStandings({
    rules: rules({ drawsAllowed: true, drawPoints: 1 }), competitors: teams,
    matches: [match("race-draw", "team-a", "team-b", 2, 2)]
  }), /winning target/);
  const prohibitedDraw = calculateStandings({
    rules: rules({ drawsAllowed: true, drawPoints: 1 }), competitors: teams,
    matches: [match("race-draw-decision", "team-a", "team-b", 3, 2, {
      decision: { outcome: "draw", authorized: true }
    })]
  });
  assert.equal(prohibitedDraw.publishable, false, "An authorized league decision cannot override Race-to's no-draw result format.");
  for (const [id, sideOneFrames, sideTwoFrames] of [
    ["race-3-nil", 3, 0], ["race-3-one", 3, 1], ["race-3-two", 3, 2]
  ]) {
    const result = calculateStandings({
      rules: rules(), competitors: teams,
      matches: [match(id, "team-a", "team-b", sideOneFrames, sideTwoFrames)]
    });
    assert.equal(result.publishable, true);
    assert.equal(result.includedMatchCount, 1);
    assert.equal(result.standings.find(({ id: teamId }) => teamId === "team-a").matchesWon, 1);
  }
  assert.equal(calculateStandings({
    rules: rules(), competitors: teams,
    matches: [match("race-250", "team-a", "team-b", 250, 249, { raceTo: 250 })]
  }).publishable, true);
  assert.throws(() => calculateStandings({
    rules: rules(), competitors: teams,
    matches: [match("race-251", "team-a", "team-b", 251, 0, { raceTo: 251 })]
  }), /winning target/);
});

test("authorised corrections recalculate once and a current authorised decision changes only match outcome", () => {
  const original = match("correctable", "team-a", "team-b", 3, 1);
  const corrected = { ...original, sideOneFrames: 3, sideTwoFrames: 2 };
  const before = calculateStandings({ rules: rules(), competitors: teams, matches: [original] });
  const after = calculateStandings({ rules: rules(), competitors: teams, matches: [corrected] });
  assert.equal(before.standings.find(({ id }) => id === "team-a").framesLost, 1);
  assert.equal(after.standings.find(({ id }) => id === "team-a").framesLost, 2);
  assert.equal(after.includedMatchCount, 1, "The current fixture result is counted once, not accumulated with its superseded value.");
  const decided = calculateStandings({
    rules: rules(), competitors: teams,
    matches: [{ ...corrected, decision: { outcome: "side_two_win", authorized: true } }]
  });
  assert.equal(decided.includedMatchCount, 1);
  assert.equal(decided.standings.find(({ id }) => id === "team-a").matchesLost, 1);
  assert.equal(decided.standings.find(({ id }) => id === "team-a").framesLost, 2,
    "An admin result decision changes match outcome points, not the actual recorded frame totals.");
  assert.equal(calculateStandings({
    rules: rules(), competitors: teams,
    matches: [{ ...corrected, decision: { outcome: "side_two_win", authorized: false } }]
  }).publishable, false, "An unauthorised decision blocks publication.");
});

test("cancelled and postponed fixtures follow explicit exclusion or authorised-decision rules", () => {
  const cancelled = match("cancelled-empty", "team-a", "team-b", 0, 0, {
    status: "cancelled", sideOneFrames: 0, sideTwoFrames: 0
  });
  const excluded = calculateStandings({ rules: rules(), competitors: teams, matches: [cancelled] });
  assert.equal(excluded.publishable, true);
  assert.equal(excluded.includedMatchCount, 0);

  const pendingDecision = calculateStandings({
    rules: rules({ cancelledPolicy: "administrator_decision_required" }), competitors: teams,
    matches: [cancelled]
  });
  assert.equal(pendingDecision.publishable, false);
  assert.deepEqual(pendingDecision.blockers.map(({ reason }) => reason), ["cancelled_decision_required"]);

  const authorizedDecision = calculateStandings({
    rules: rules({ cancelledPolicy: "administrator_decision_required" }), competitors: teams,
    matches: [{ ...cancelled, decision: { outcome: "side_one_win", authorized: true } }]
  });
  assert.equal(authorizedDecision.publishable, true);
  assert.equal(authorizedDecision.standings.find(({ id }) => id === "team-a").matchesWon, 1);
  assert.equal(authorizedDecision.standings.find(({ id }) => id === "team-a").framesWon, 0,
    "A decision must not invent played frames.");

  const postponed = match("postponed", "team-a", "team-b", 0, 0, {
    status: "scheduled", postponed: true, sideOneFrames: 0, sideTwoFrames: 0
  });
  const postponedResult = calculateStandings({ rules: rules(), competitors: teams, matches: [postponed] });
  assert.equal(postponedResult.includedMatchCount, 0);
  assert.equal(postponedResult.excludedMatchCount, 1);
});

test("forfeit results earn no automatic points without both configured policy and an authorized decision", () => {
  const forfeit = match("forfeit", "team-a", "team-b", 3, 0, { hasForfeit: true });
  const excluded = calculateStandings({ rules: rules(), competitors: teams, matches: [forfeit] });
  assert.equal(excluded.includedMatchCount, 0);
  assert.equal(excluded.excludedMatchCount, 1);

  const pending = calculateStandings({
    rules: rules({ forfeitPolicy: "administrator_decision_required" }), competitors: teams,
    matches: [forfeit]
  });
  assert.equal(pending.publishable, false);
  assert.deepEqual(pending.blockers.map(({ reason }) => reason), ["forfeit_decision_required"]);
  assert.equal(pending.includedMatchCount, 0);

  const decided = calculateStandings({
    rules: rules({ forfeitPolicy: "administrator_decision_required" }), competitors: teams,
    matches: [{ ...forfeit, sideOneFrames: 0, sideTwoFrames: 3,
      decision: { outcome: "side_two_win", authorized: true } }]
  });
  assert.equal(decided.publishable, true);
  assert.equal(decided.standings.find(({ id }) => id === "team-b").points, 3);
  assert.equal(decided.standings.find(({ id }) => id === "team-a").points, 0);

  const unauthorized = calculateStandings({
    rules: rules({ forfeitPolicy: "administrator_decision_required" }), competitors: teams,
    matches: [{ ...forfeit, sideOneFrames: 0, sideTwoFrames: 3,
      decision: { outcome: "side_two_win", authorized: false } }]
  });
  assert.equal(unauthorized.publishable, false);
  assert.equal(unauthorized.includedMatchCount, 0);
});

test("duplicate or unattributed completed fixture rows fail instead of double-counting", () => {
  const fixture = match("same-id", "team-a", "team-b", 3, 1);
  assert.throws(() => calculateStandings({ rules: rules(), competitors: teams, matches: [fixture, fixture] }), /more than once/);
  assert.throws(() => calculateStandings({
    rules: rules(), competitors: teams,
    matches: [match("missing-competitor", "team-a", "removed-team", 3, 1)]
  }), /missing from its historical season/);
  assert.throws(() => calculateStandings({ rules: rules(), competitors: [], matches: [] }), /at least one verified competition entry/);
});

test("statistic source flags must be explicit so unknown records are not treated as official", () => {
  assert.throws(() => calculateStandings({
    rules: rules(), competitors: teams,
    matches: [match("unknown-source", "team-a", "team-b", 3, 1, { testOnly: undefined })]
  }), /source data|official/i);
});
