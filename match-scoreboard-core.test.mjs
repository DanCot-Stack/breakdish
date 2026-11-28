import test from "node:test";
import assert from "node:assert/strict";
import {
  buildFrameResultPayload,
  buildFrameAchievementRecord,
  createSingleFlightFrameSubmitter,
  calculateRaceToFrames,
  calculateRaceToSets,
  configuredTimerMode,
  formatConfiguredTimer,
  formatElapsedMatchTime,
  formatRecordedFrameDuration,
  formatMoneyMatchAmount,
  frameProgressSummary,
  hasCompleteFrameSelections,
  persistedSetScore,
  requiredPlayerSlots,
  scoreboardMatchInformation,
  scoreboardVariant,
  sideAchievementCounts,
  scoreboardFullscreenAction,
  toggleScoreboardFullscreen
} from "./match-scoreboard-core.mjs";

test("scoreboard variants distinguish Singles, Practice, Money, Team and Doubles", () => {
  assert.deepEqual([
    scoreboardVariant("singles_league"), scoreboardVariant("practice"),
    scoreboardVariant("money_match"), scoreboardVariant("team_league"), scoreboardVariant("doubles_league")
  ], ["singles", "practice", "money", "team", "doubles"]);
});

test("full-screen display toggles only the scoreboard and fails closed when unsupported", async () => {
  const calls = [];
  const target = { requestFullscreen: async () => calls.push("enter") };
  const documentRef = { fullscreenEnabled: true, fullscreenElement: null, exitFullscreen: async () => calls.push("exit") };
  assert.equal(scoreboardFullscreenAction(target, documentRef), "enter");
  assert.equal(await toggleScoreboardFullscreen(target, documentRef), "enter");
  documentRef.fullscreenElement = target;
  assert.equal(scoreboardFullscreenAction(target, documentRef), "exit");
  assert.equal(await toggleScoreboardFullscreen(target, documentRef), "exit");
  assert.deepEqual(calls, ["enter", "exit"]);
  assert.equal(scoreboardFullscreenAction(target, { fullscreenEnabled: false }), null);
  assert.equal(scoreboardFullscreenAction({}, documentRef), null);
  await assert.rejects(toggleScoreboardFullscreen({}, documentRef), /unavailable in this browser/);
});

test("timer remains hidden unless explicitly configured, with count-up and countdown formats", () => {
  const start = "2026-01-01T00:00:00Z";
  assert.equal(configuredTimerMode({ startedAt: start }), null);
  assert.equal(formatConfiguredTimer({ startedAt: start }, Date.parse(start) + 90_000), null);
  assert.equal(formatConfiguredTimer({ timerEnabled: true, timerMode: "count_up", startedAt: start }, Date.parse(start) + 90_000), "00:01:30");
  assert.equal(formatConfiguredTimer({ timerEnabled: true, timerMode: "countdown", timerDurationSeconds: 120, startedAt: start }, Date.parse(start) + 90_000), "00:00:30");
  assert.equal(formatConfiguredTimer({ timerEnabled: true, timerMode: "countdown", timerDurationSeconds: 0, startedAt: start }, Date.parse(start)), null);
});

test("Match Centre elapsed timer uses only saved server timestamps and stays available without timer settings", () => {
  const start = "2026-01-01T00:00:00Z";
  assert.equal(formatElapsedMatchTime({ status: "in_progress", startedAt: start }, Date.parse(start) + 90_000), "00:01:30");
  assert.equal(formatElapsedMatchTime({ status: "completed", startedAt: start, completedAt: "2026-01-01T00:02:00Z" }, Date.parse(start) + 9_000_000), "00:02:00");
  assert.equal(formatElapsedMatchTime({ status: "completed", startedAt: start }, Date.parse(start) + 90_000), null,
    "A completed match without a saved end time is not assigned an invented duration.");
  assert.equal(formatElapsedMatchTime({ status: "disputed", startedAt: start }, Date.parse(start) + 90_000), null,
    "A non-running status without a saved end time does not keep the timer running.");
  assert.equal(formatElapsedMatchTime({ status: "scheduled", startedAt: start }, Date.parse(start) + 90_000), null,
    "A scheduled fixture does not start a visual timer before a saved running state.");
  assert.equal(formatElapsedMatchTime({ status: "scheduled" }, Date.now()), null);
  assert.equal(formatElapsedMatchTime({ startedAt: "invalid" }, Date.now()), null);
  assert.equal(formatElapsedMatchTime({ status: "in_progress", startedAt: start }, Date.parse(start) + 30_000, 5_000), "00:00:35");
});

test("Match Centre progress derives a compact label from saved race settings and frame history", () => {
  const summary = frameProgressSummary({
    status: "in_progress", raceTo: 7, framesTotal: 13, homeScore: 1, awayScore: 1
  }, [
    { number: 1, status: "completed", winnerSide: 1 },
    { number: 2, status: "completed", winnerSide: 2 },
    { number: 3, status: "pending", winnerSide: null }
  ]);
  assert.equal(summary.label, "Frame 3 of 13 · Race to 7");
  assert.equal(summary.totalFrames, 13);
  assert.equal(summary.currentFrameNumber, 3);
  assert.deepEqual(summary.completedFrameNumbers, [1, 2]);

  assert.equal(frameProgressSummary({ status: "scheduled", raceTo: 5 }, []).label, "Race to 5 · Not started");
  assert.equal(frameProgressSummary({ status: "in_progress" }, [{ number: 4, status: "pending" }]).label, "Frame 4");
  assert.equal(frameProgressSummary({ status: "in_progress" }, []).label, "Progress unavailable");
  assert.equal(frameProgressSummary({ status: "completed", homeScore: 7, awayScore: 4, raceTo: 7 }, []).label,
    "Final · 7–4 · Race to 7");
});

test("Match Centre information only exposes configured set details and a verified break side", () => {
  assert.deepEqual(scoreboardMatchInformation({
    type: "singles_league", status: "in_progress", raceTo: 5, setsEnabled: true, setsToWin: 2, breakingSide: 1
  }, [{ number: 1, status: "completed" }, { number: 2, status: "pending" }]), {
    gameType: "Singles", raceTo: "Race to 5", sets: "Sets to 2", frame: "Frame 2", breakingSide: 1
  });
  assert.deepEqual(scoreboardMatchInformation({
    type: "practice", status: "in_progress", raceTo: 3, setsEnabled: "true", setsToWin: 2, breakingSide: 0
  }, []), {
    gameType: "Practice", raceTo: "Race to 3", sets: null, frame: null, breakingSide: null
  });
  assert.equal(scoreboardMatchInformation({ type: "singles_league", status: "scheduled" }).frame, "Not started");
  assert.equal(scoreboardMatchInformation({ type: "singles_league", status: "completed" }).frame, "Final");
});

test("frame duration is formatted only when the server marks a valid saved interval", () => {
  assert.equal(formatRecordedFrameDuration({ timingStatus: "recorded", durationMilliseconds: 3_723_999 }), "01:02:03");
  assert.equal(formatRecordedFrameDuration({ timingStatus: "recorded", durationMilliseconds: 0 }), "00:00:00");
  assert.equal(formatRecordedFrameDuration({ timingStatus: "pending", durationMilliseconds: 10_000 }), null);
  assert.equal(formatRecordedFrameDuration({ timingStatus: "unavailable", durationMilliseconds: 10_000 }), null);
  assert.equal(formatRecordedFrameDuration({ timingStatus: "recorded", durationMilliseconds: -1 }), null);
  assert.equal(formatRecordedFrameDuration({ timingStatus: "recorded", durationMilliseconds: null }), null);
});

test("set score display requires explicit set configuration and server-marked persisted values", () => {
  assert.equal(persistedSetScore({ homeScore: 3, awayScore: 1 }), null,
    "Frame totals are not set totals");
  assert.equal(persistedSetScore({ setsEnabled: false, setScore: { persisted: true, home: 1, away: 0 } }), null);
  assert.equal(persistedSetScore({ setsEnabled: true, setScore: { persisted: false, home: 1, away: 0 } }), null,
    "Calculated-only values must not be exposed as saved set results");
  assert.equal(persistedSetScore({ setsEnabled: true, setScore: { persisted: true, home: 1.2, away: 0 } }), null);
  assert.deepEqual(persistedSetScore({ setsEnabled: true, setScore: { persisted: true, home: 2, away: 1 } }), { home: 2, away: 1 });
});

test("frame readiness requires exactly the configured registered participants on both sides", () => {
  assert.equal(requiredPlayerSlots("singles"), 1);
  assert.equal(requiredPlayerSlots("doubles"), 2);
  assert.equal(hasCompleteFrameSelections({ type: "singles", players: [
    { side: 1, userId: "a" }, { side: 2, userId: "b" }
  ] }), true);
  assert.equal(hasCompleteFrameSelections({ type: "doubles", players: [
    { side: 1, userId: "a" }, { side: 1, userId: "b" }, { side: 2, userId: "c" }
  ] }), false);
  assert.equal(hasCompleteFrameSelections({ type: "singles", players: [
    { side: 1, userId: "a" }, { side: 2, userId: "a" }
  ] }), false);
  assert.equal(hasCompleteFrameSelections({ type: "singles", players: [
    { side: 1, isBye: true }, { side: 2, userId: "b" }
  ] }, { allowBye: false }), false);
});

test("frame-result payload attributes Singles automatically and validates Team or Doubles credits", () => {
  const players = [{ side: 1, userId: "winner-a" }, { side: 1, userId: "winner-b" }, { side: 2, userId: "loser" }];
  assert.deepEqual(buildFrameResultPayload({ side: 1 }), {
    outcome: "played", winnerSide: 1, dishEvent: null, dishPlayerId: null
  });
  assert.equal(buildFrameResultPayload({ side: 2, achievement: "dish", players: [{ side: 2, userId: "single" }] }).dishPlayerId, "single");
  assert.equal(buildFrameResultPayload({ side: 1, achievement: "counter_dish", creditedPlayerId: "winner-b", players }).dishPlayerId, "winner-b");
  assert.throws(() => buildFrameResultPayload({ side: 1, achievement: "dish", creditedPlayerId: "loser", players }), /winning side/);
  assert.throws(() => buildFrameResultPayload({ side: 1, achievement: "one_visit_clearance", players }), /not supported/);
});

test("frame-result submitter permits one in-flight write and allows recovery after rejection", async () => {
  let releaseFirst;
  let calls = 0;
  const submit = createSingleFlightFrameSubmitter(async (payload) => {
    calls++;
    if (calls === 1) await new Promise((resolve) => { releaseFirst = resolve; });
    return payload;
  });
  const first = submit({ winnerSide: 1, dishEvent: null });
  const duplicate = await submit({ winnerSide: 1, dishEvent: null });
  assert.deepEqual(duplicate, { started: false, value: false });
  assert.equal(calls, 1);
  releaseFirst();
  assert.deepEqual(await first, { started: true, value: { winnerSide: 1, dishEvent: null } });
  assert.deepEqual(await submit({ winnerSide: 2, dishEvent: "dish" }), {
    started: true, value: { winnerSide: 2, dishEvent: "dish" }
  });
  assert.equal(calls, 2);

  let rejectedCalls = 0;
  const recoverable = createSingleFlightFrameSubmitter(async () => {
    rejectedCalls++;
    if (rejectedCalls === 1) return false;
    return true;
  });
  assert.deepEqual(await recoverable({}), { started: true, value: false });
  assert.deepEqual(await recoverable({}), { started: true, value: true });
  assert.equal(rejectedCalls, 2);
});

test("frame-result submitter releases its guard after a thrown request error", async () => {
  let attempts = 0;
  const submit = createSingleFlightFrameSubmitter(async () => {
    attempts++;
    if (attempts === 1) throw new Error("synthetic request failure");
    return "saved";
  });
  await assert.rejects(submit({ winnerSide: 1 }), /synthetic request failure/);
  assert.deepEqual(await submit({ winnerSide: 1 }), { started: true, value: "saved" });
  assert.equal(attempts, 2);
});

test("Money Match amount is formatted as pounds without payment behavior", () => {
  assert.equal(formatMoneyMatchAmount("12.50"), "£12.50");
  assert.equal(formatMoneyMatchAmount(null), null);
  assert.equal(formatMoneyMatchAmount("not-an-amount"), null);
  assert.equal(formatMoneyMatchAmount("1000001"), null);
});

test("achievement counters remain per credited player and distinguish Dish from Counter Dish", () => {
  const frames = [
    { players: [{ side: 1, userId: "a", name: "Player A" }, { side: 2, userId: "b", name: "Player B" }], event: { type: "dish", userId: "a" } },
    { players: [{ side: 1, userId: "a", name: "Player A" }, { side: 2, userId: "b", name: "Player B" }], event: { type: "counter_dish", userId: "b" } },
    { players: [{ side: 1, userId: "a", name: "Player A" }, { side: 2, userId: "b", name: "Player B" }], event: { type: "one_visit_clearance", userId: "a" } }
  ];
  assert.deepEqual(sideAchievementCounts(frames, 1), [{ userId: "a", name: "Player A", dishes: 1, counterDishes: 0, oneVisitClearances: 1 }]);
  assert.deepEqual(sideAchievementCounts(frames, 2), [{ userId: "b", name: "Player B", dishes: 0, counterDishes: 1, oneVisitClearances: 0 }]);
});

test("Race-to-Frames is first-to-N for 3–0, 3–1 and 3–2 and recalculates from corrected history", () => {
  const winners = (sides) => sides.map((winnerSide) => ({ winnerSide }));
  assert.deepEqual(calculateRaceToFrames(3, winners([1, 1, 1])), {
    raceTo: 3, maximumFrames: 5, framesPlayed: 3, homeFrames: 3, awayFrames: 0,
    winnerSide: 1, matchComplete: true, nextFrameNumber: null
  });
  assert.equal(calculateRaceToFrames(3, winners([1, 2, 1, 1])).winnerSide, 1);
  assert.equal(calculateRaceToFrames(3, winners([1, 2, 1, 2, 1])).framesPlayed, 5);
  assert.throws(() => calculateRaceToFrames(3, winners([1, 1, 1, 2])), /after a side reaches/i);
  const original = winners([1, 1, 2, 1]);
  assert.equal(calculateRaceToFrames(3, original).winnerSide, 1);
  original[1] = { winnerSide: 2 }; // authorised correction input; calculation has no hidden stored total
  assert.equal(calculateRaceToFrames(3, original).matchComplete, false);
  assert.equal(calculateRaceToFrames(3, original.slice(0, 3)).nextFrameNumber, 4); // retraction
});

test("Race-to-Frames validates the 500-frame per-match ceiling without Best-of semantics", () => {
  assert.equal(calculateRaceToFrames(1).maximumFrames, 1);
  assert.equal(calculateRaceToFrames(250).maximumFrames, 499);
  assert.throws(() => calculateRaceToFrames(251), /no greater than 250/);
  assert.throws(() => calculateRaceToFrames(0), /positive whole number/);
});

test("Race-to-Sets uses one uniform frame target, resets between sets and stops at sets-to-N", () => {
  const result = calculateRaceToSets({
    setsToWin: 2,
    framesToWin: 2,
    results: [1, 1, 2, 2, 1, 1].map((winnerSide) => ({ winnerSide }))
  });
  assert.equal(result.maximumFrames, 6);
  assert.equal(result.homeSets, 2);
  assert.equal(result.awaySets, 1);
  assert.equal(result.winnerSide, 1);
  assert.equal(result.matchComplete, true);
  assert.deepEqual(result.history[1].setScore, { home: 1, away: 0 });
  assert.deepEqual(result.history[2].frameScoreAtCompletion, { home: 0, away: 1 });
  assert.deepEqual(result.history[2].setScore, { home: 1, away: 0 });
  assert.throws(() => calculateRaceToSets({ setsToWin: 2, framesToWin: 2,
    results: [1, 1, 2, 2, 1, 1, 2].map((winnerSide) => ({ winnerSide })) }), /after a side reaches/i);
  assert.throws(() => calculateRaceToSets({ setsToWin: 3, framesToWin: 100 }), /exceeds 500/);
});

test("Race-to-Sets keeps a single frame target across sets and respects the total 500-frame ceiling", () => {
  assert.equal(calculateRaceToSets({ setsToWin: 1, framesToWin: 250 }).maximumFrames, 499);
  assert.equal(calculateRaceToSets({ setsToWin: 500, framesToWin: 1 }).maximumFrames, 500);
  assert.throws(() => calculateRaceToSets({ setsToWin: 501, framesToWin: 1 }), /no greater than 500/);
  assert.throws(() => calculateRaceToSets({ setsToWin: 2, framesToWin: 250 }), /exceeds 500/);
});

test("OVC domain attribution is separate, one-per-frame and Counter Dish takes precedence on overlap", () => {
  const players = [{ side: 1, userId: "winner" }, { side: 2, userId: "opponent" }];
  assert.deepEqual(buildFrameAchievementRecord({ type: "one_visit_clearance", side: 1, players }),
    { type: "one_visit_clearance", userId: "winner" });
  assert.deepEqual(buildFrameAchievementRecord({ type: "one_visit_clearance", side: 1, counterDishQualified: true, players }),
    { type: "counter_dish", userId: "winner" });
  assert.equal(buildFrameAchievementRecord({ type: "none", side: 1, players }), null);
  assert.throws(() => buildFrameAchievementRecord({ type: "one_visit_clearance", side: 1, creditedPlayerId: "opponent", players }), /winning side/i);
  assert.throws(() => buildFrameAchievementRecord({ type: "one_visit_clearance", side: 1, players: [] }), /eligible player/i);
  assert.throws(() => buildFrameResultPayload({ side: 1, achievement: "one_visit_clearance", players }), /not supported/,
    "The domain model does not enable the unsupported authoritative API payload.");
});
