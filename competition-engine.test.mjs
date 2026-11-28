import test from "node:test";
import assert from "node:assert/strict";
import {
  allocatePhysicalTables,
  calculateCompetitionTable,
  competitionFormatCatalog,
  correctEliminationScore,
  estimateCompetitionSlots,
  generateGroupStage,
  generateRoundRobinSchedule,
  generateSingleElimination,
  generateSingleEliminationFromPairings,
  parseLondonLocalDateTime,
  parseVenueInventories,
  preparePlate,
  qualifyGroupStandings,
  recordEliminationScore,
  validateRaceScore,
  validateRaceToTarget
} from "./competition-engine.mjs";

const entrants = (count) => Array.from({ length: count }, (_, index) => ({ id: `entry-${index + 1}`, name: `Entrant ${index + 1}` }));
const rules = { winPoints: 3, drawPoints: null, lossPoints: 0, drawsAllowed: false, pointsPerFrame: 1, tieBreakers: ["match_wins", "frame_difference", "frames_for"] };

test("the ten requested systems are represented, with only implemented engines marked available", () => {
  assert.equal(competitionFormatCatalog.length, 10);
  assert.deepEqual(competitionFormatCatalog.filter((format) => format.status === "available").map((format) => format.id), [
    "single_elimination", "round_robin", "double_round_robin", "groups_knockout"
  ]);
});

test("multi-venue physical inventories preserve exact table numbers and distinct venue identity", () => {
  const venues = parseVenueInventories("North Hall | 1, 3, 8\nCommunity Room | 2, 9");
  assert.deepEqual(venues, [
    { id: "preview-venue-1", name: "North Hall", tables: [1, 3, 8] },
    { id: "preview-venue-2", name: "Community Room", tables: [2, 9] }
  ]);
  assert.deepEqual(parseVenueInventories(""), []);
  assert.throws(() => parseVenueInventories("North Hall | 1, 1"), /distinct physical table numbers/);
  assert.throws(() => parseVenueInventories("North Hall | 1\nnorth hall | 2"), /distinct name/);
  assert.throws(() => parseVenueInventories("North Hall - 1, 3"), /one venue per line/);
  assert.throws(() => parseVenueInventories("North Hall | 0"), /positive integers/);
});

test("local event inventory accepts bounded free-text table labels and a one-table venue", () => {
  assert.deepEqual(parseVenueInventories("Club Room | 1, Table A, Match Table 2"), [
    { id: "preview-venue-1", name: "Club Room", tables: [1, "Table A", "Match Table 2"] }
  ]);
  assert.deepEqual(parseVenueInventories("Club Room | Main Table"), [
    { id: "preview-venue-1", name: "Club Room", tables: ["Main Table"] }
  ]);
  assert.throws(() => parseVenueInventories("Club Room | Table A, table a"), /distinct physical table/);
  assert.throws(() => parseVenueInventories("Club Room | \u0000"), /visible characters/);
  assert.throws(() => parseVenueInventories(`Club Room | ${"x".repeat(41)}`), /visible characters/);
});

test("browser-preview fixture generation is bounded before materialising large schedules", () => {
  assert.equal(estimateCompetitionSlots("single_elimination", 512), 511);
  assert.equal(estimateCompetitionSlots("single_elimination", 512, { plateEnabled: true, plateRound: 1 }), 766);
  assert.throws(() => estimateCompetitionSlots("single_elimination", 4, { plateEnabled: true, plateRound: 3 }), /selected Plate round must exist/);
  assert.equal(estimateCompetitionSlots("round_robin", 45), 990);
  assert.equal(estimateCompetitionSlots("double_round_robin", 32), 992);
  assert.throws(() => estimateCompetitionSlots("round_robin", 46), /more than 1,000 match slots/);
  assert.throws(() => estimateCompetitionSlots("double_round_robin", 33), /more than 1,000 match slots/);
  assert.throws(() => estimateCompetitionSlots("groups_knockout", 8, { groupCount: 2, qualifiersPerGroup: 5 }), /valid qualifier count/);
  assert.throws(() => estimateCompetitionSlots("swiss", 8), /no local preview engine/);
});

test("Race-to validation enforces 1–250 and the first-to-N result rule", () => {
  for (const target of [1, 6, 10, 89, 123, 250]) assert.equal(validateRaceToTarget(target), target);
  for (const target of [0, 251, 1.5, "10"]) assert.throws(() => validateRaceToTarget(target), /integer from 1 to 250/);
  assert.equal(validateRaceScore(3, 0, 3), 1);
  assert.equal(validateRaceScore(2, 3, 3), 2);
  assert.throws(() => validateRaceScore(2, 1, 3), /end exactly/);
  assert.throws(() => validateRaceScore(3, 3, 3), /end exactly/);
});

test("single elimination creates a complete bracket, auto-advances byes and progresses only after valid results", () => {
  const bracket = generateSingleElimination(entrants(5));
  assert.equal(bracket.rounds.length, 3);
  assert.equal(bracket.rounds[0].matches.length, 4);
  assert.equal(bracket.rounds[0].matches.filter((match) => match.outcome === "bye").length, 3);
  const actual = bracket.rounds[0].matches.find((match) => match.status === "ready");
  const progressed = recordEliminationScore(bracket, actual.id, 3, 1, 3);
  assert.equal(progressed.results[actual.id].winnerId, actual.sideOneId);
  assert.equal(progressed.rounds[1].matches.some((match) => match.status === "ready"), true);
  assert.throws(() => recordEliminationScore(progressed, actual.id, 3, 0, 3), /already has a result/);
  assert.throws(() => recordEliminationScore(progressed, "r2-m1", 2, 1, 3), /end exactly/);
});

test("correction requires authority and a reason, preserves audit, and reopens affected downstream matches", () => {
  let bracket = generateSingleElimination(entrants(4));
  bracket = recordEliminationScore(bracket, "r1-m1", 3, 1, 3);
  bracket = recordEliminationScore(bracket, "r1-m2", 3, 2, 3);
  bracket = recordEliminationScore(bracket, "r2-m1", 3, 0, 3);
  assert.throws(() => correctEliminationScore(bracket, "r1-m1", 1, 3, 3, { authorised: false, actorId: "admin", reason: "Corrected result" }), /authorised actor/);
  const corrected = correctEliminationScore(bracket, "r1-m1", 1, 3, 3, { authorised: true, actorId: "admin-preview", reason: "Verified score entry error" });
  assert.equal(corrected.results["r1-m1"].winnerId, "entry-4");
  assert.equal(corrected.results["r2-m1"], undefined);
  assert.equal(corrected.rounds[1].matches[0].status, "ready");
  assert.equal(corrected.auditEvents.at(-1).type, "result_corrected_in_local_preview");
  assert.equal(bracket.results["r1-m1"].winnerId, "entry-1", "the original bracket value remains unchanged");
});

test("manual seeding and random allocation are deterministic and do not duplicate entrants", () => {
  const seeded = [{ id: "a", name: "A", seed: 1 }, { id: "b", name: "B", seed: 2 }, ...entrants(2).map((entry, index) => ({ ...entry, id: `x${index}` }))];
  const bracket = generateSingleElimination(seeded);
  assert.equal(bracket.rounds[0].matches[0].sideOneId, "a");
  assert.equal(bracket.rounds[0].matches[1].sideOneId, "b");
  assert.throws(() => generateSingleElimination([{ id: "x", name: "X" }, { id: "x", name: "Duplicate" }]), /unique ID/);
  assert.deepEqual(generateSingleElimination(entrants(4), { randomize: true, random: () => 0 }).slotEntrantIds,
    generateSingleElimination(entrants(4), { randomize: true, random: () => 0 }).slotEntrantIds);
});

test("single and double round-robin schedules have unique pairings and UK local kick-off times", () => {
  const single = generateRoundRobinSchedule(entrants(5), { firstScheduledAt: "2027-03-20T19:30:00Z" });
  const double = generateRoundRobinSchedule(entrants(4), { meetings: 2, firstScheduledAt: "2027-03-20T19:30:00Z" });
  const doubleSameSides = generateRoundRobinSchedule(entrants(4), {
    meetings: 2, firstScheduledAt: "2027-03-20T19:30:00Z", reverseHomeAway: false
  });
  assert.equal(single.length, 5);
  assert.equal(single.flatMap((round) => round.fixtures).length, 10);
  assert.ok(single.every((round) => round.bye));
  assert.equal(double.flatMap((round) => round.fixtures).length, 12);
  assert.deepEqual(double[3].fixtures.map((fixture) => [fixture.sideOne.id, fixture.sideTwo.id]),
    double[0].fixtures.map((fixture) => [fixture.sideTwo.id, fixture.sideOne.id]));
  assert.deepEqual(doubleSameSides[3].fixtures.map((fixture) => [fixture.sideOne.id, fixture.sideTwo.id]),
    doubleSameSides[0].fixtures.map((fixture) => [fixture.sideOne.id, fixture.sideTwo.id]));
  const localHour = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
    .format(new Date(single[1].fixtures[0].scheduledAt));
  assert.equal(localHour, "19:30");
});

test("group stages snake-seed entrants and reject ambiguous qualification cut lines", () => {
  const stage = generateGroupStage(entrants(8), { groupCount: 2, qualifiersPerGroup: 2, firstScheduledAt: "2027-01-05T19:00:00Z" });
  assert.deepEqual(stage.groups.map((group) => group.entrants.length), [4, 4]);
  assert.equal(stage.groups[0].rounds.flatMap((round) => round.fixtures).length, 6);
  const qualified = qualifyGroupStandings([
    { groupNumber: 1, rows: [
      { id: "a", name: "A", points: 6, wins: 2, frameDifference: 5, framesFor: 10 },
      { id: "b", name: "B", points: 3, wins: 1, frameDifference: 0, framesFor: 7 }
    ] },
    { groupNumber: 2, rows: [
      { id: "c", name: "C", points: 6, wins: 2, frameDifference: 4, framesFor: 9 },
      { id: "d", name: "D", points: 3, wins: 1, frameDifference: -1, framesFor: 6 }
    ] }
  ], 1);
  assert.deepEqual(qualified.map((row) => row.seed), [1, 2]);
  assert.throws(() => qualifyGroupStandings([{ groupNumber: 1, rows: [
    { id: "a", points: 6, wins: 2, frameDifference: 4, framesFor: 9 },
    { id: "b", points: 3, wins: 1, frameDifference: 1, framesFor: 5 },
    { id: "c", points: 3, wins: 1, frameDifference: 1, framesFor: 5 }
  ] }], 2), /tied at the qualification boundary/);
});

test("standings require explicit rules and calculate wins, frames for/against and per-frame points", () => {
  const [one, two, three] = entrants(3);
  const fixtures = [
    { id: "f1", sideOne: one, sideTwo: two },
    { id: "f2", sideOne: three, sideTwo: one }
  ];
  const table = calculateCompetitionTable([one, two, three], fixtures, {
    f1: { sideOneFrames: 6, sideTwoFrames: 4 },
    f2: { sideOneFrames: 2, sideTwoFrames: 6 }
  }, rules);
  const first = table.find((row) => row.id === one.id);
  const second = table.find((row) => row.id === two.id);
  assert.equal(first.framesFor, 12);
  assert.equal(first.framesAgainst, 6);
  assert.equal(first.frameDifference, 6);
  assert.equal(first.points, 18);
  assert.equal(second.points, 4);
  assert.throws(() => calculateCompetitionTable([one, two], [{ id: "f", sideOne: one, sideTwo: two }], {}, null), /points configuration/);
  assert.throws(() => calculateCompetitionTable([one, two], [{ id: "f", sideOne: one, sideTwo: two }], { unknown: { sideOneFrames: 1, sideTwoFrames: 0 } }, rules), /outside this schedule/);
});

test("The Plate draws only completed Main Draw losers from exactly the chosen round", () => {
  let main = generateSingleElimination(entrants(4));
  assert.throws(() => preparePlate(main, 1), /Finish the selected Main Draw round/);
  main = recordEliminationScore(main, "r1-m1", 3, 0, 3);
  main = recordEliminationScore(main, "r1-m2", 0, 3, 3);
  const plate = preparePlate(main, 1);
  assert.deepEqual(plate.qualifiers.map((entry) => entry.id).sort(), ["entry-2", "entry-4"]);
  assert.equal(plate.qualifiers.every((entry) => entry.originRound === 1), true);
  assert.equal(plate.bracket.rounds[0].matches[0].status, "ready");
  assert.throws(() => preparePlate(main, 4), /Rounds 1, 2 or 3/);
});

test("manual knockout pairings preserve exact organiser-selected opponents and explicit byes", () => {
  const entrantsFive = entrants(5);
  const bracket = generateSingleEliminationFromPairings(entrantsFive, [
    ["entry-1", "entry-3"], ["entry-2", null], ["entry-4", null], ["entry-5", null]
  ]);
  assert.deepEqual(bracket.rounds[0].matches.map(({ sideOneId, sideTwoId, outcome, winnerId }) =>
    [sideOneId, sideTwoId, outcome, winnerId]), [
    ["entry-1", "entry-3", null, null],
    ["entry-2", null, "bye", "entry-2"],
    ["entry-4", null, "bye", "entry-4"],
    ["entry-5", null, "bye", "entry-5"]
  ]);
  assert.deepEqual(bracket.rounds[1].matches.map(({ sourceMatchIds }) => sourceMatchIds), [
    ["r1-m1", "r1-m2"], ["r1-m3", "r1-m4"]
  ]);
  assert.throws(() => generateSingleEliminationFromPairings(entrantsFive, [
    ["entry-1", "entry-1"], ["entry-2", null], ["entry-3", null], ["entry-4", "entry-5"]
  ]), /every approved entrant exactly once/);
  assert.throws(() => generateSingleEliminationFromPairings(entrantsFive, [
    ["entry-1", null], ["entry-2", null], ["entry-3", null], ["entry-4", null]
  ]), /every approved entrant exactly once/);
  assert.throws(() => generateSingleEliminationFromPairings(entrantsFive, [
    ["entry-1", "entry-2"], ["entry-3", null], ["entry-4", null], [null, null]
  ]), /cannot contain two byes/);
});

test("The Plate preserves Main Draw seed provenance without reusing incompatible seed positions", () => {
  let main = generateSingleElimination(entrants(8).map((entry, index) => ({ ...entry, seed: index + 1 })));
  for (const match of [...main.rounds[0].matches]) main = recordEliminationScore(main, match.id, 1, 0, 1);
  const plate = preparePlate(main, 1);
  assert.equal(plate.qualifiers.length, 4);
  assert.ok(plate.qualifiers.every((entry) => Number.isInteger(entry.mainDrawSeed)));
  assert.ok(plate.bracket.rounds[0].matches.every((match) => match.status === "ready"));
  assert.ok(plate.qualifiers.every((entry) => plate.bracket.entrantsById[entry.id].seed === null));
});

test("table allocation uses physical non-consecutive numbers and prevents overlapping use at one venue", () => {
  const venues = [{ id: "hall-a", tables: [1, 4, 9] }];
  const fixtures = [
    { id: "f1", scheduledAt: "2027-05-01T18:00:00Z", durationMinutes: 120, venueId: "hall-a", sideOne: { id: "a" }, sideTwo: { id: "b" } },
    { id: "f2", scheduledAt: "2027-05-01T18:30:00Z", durationMinutes: 90, venueId: "hall-a", sideOne: { id: "c" }, sideTwo: { id: "d" } }
  ];
  const result = allocatePhysicalTables(fixtures, venues);
  assert.equal(result.assignments.length, 2);
  assert.notEqual(result.assignments[0].tableNumber, result.assignments[1].tableNumber);
  assert.deepEqual(result.unassigned, []);
  assert.equal(allocatePhysicalTables(fixtures, [{ id: "hall-a", tables: [7] }]).unassigned.length, 1);
});

test("one-table label stays reserved during overlap and a team cannot have overlapping home fixtures", () => {
  const venue = { id: "club", tables: ["Main Table"] };
  const overlap = allocatePhysicalTables([
    { id: "f1", scheduledAt: "2027-07-01T18:00:00Z", venueId: "club", sideOne: { id: "a" }, sideTwo: { id: "b" } },
    { id: "f2", scheduledAt: "2027-07-01T18:30:00Z", venueId: "club", sideOne: { id: "c" }, sideTwo: { id: "d" } }
  ], [venue]);
  assert.equal(overlap.assignments[0].tableNumber, "Main Table");
  assert.deepEqual(overlap.unassigned, [{ fixtureId: "f2", reason: "no_table_available_at_that_time" }]);

  const homeOverlap = allocatePhysicalTables([
    { id: "home-1", scheduledAt: "2027-07-02T18:00:00Z", durationMinutes: 120, venueId: "club", homeTeamId: "team-a", sideOne: { id: "a" } },
    { id: "home-2", scheduledAt: "2027-07-02T19:00:00Z", durationMinutes: 120, venueId: "club", homeTeamId: "team-a", sideOne: { id: "b" } }
  ], [{ id: "club", tables: ["Table 1", "Table 2"] }]);
  assert.equal(homeOverlap.assignments.length, 1);
  assert.deepEqual(homeOverlap.unassigned, [{ fixtureId: "home-2", reason: "home_fixture_resource_overlap" }]);
});

test("table allocation treats same table numbers at different venues separately and avoids repeats where possible", () => {
  const venues = [{ id: "a", tables: [2] }, { id: "b", tables: [2] }];
  const simultaneous = allocatePhysicalTables([
    { id: "a1", venueId: "a", scheduledAt: "2027-06-01T18:00:00Z", sideOne: { id: "p" } },
    { id: "b1", venueId: "b", scheduledAt: "2027-06-01T18:00:00Z", sideOne: { id: "q" } }
  ], venues);
  assert.equal(simultaneous.assignments.length, 2);
  const repeats = allocatePhysicalTables([
    { id: "f1", scheduledAt: "2027-06-01T18:00:00Z", sideOne: { id: "p" } },
    { id: "f2", scheduledAt: "2027-06-01T21:00:00Z", sideOne: { id: "p" } }
  ], [{ id: "a", tables: [1, 3] }]);
  assert.equal(repeats.assignments[0].tableNumber, 1);
  assert.equal(repeats.assignments[1].tableNumber, 3);
  const singleTable = allocatePhysicalTables([
    { id: "f1", scheduledAt: "2027-06-01T18:00:00Z", sideOne: { id: "p" } },
    { id: "f2", scheduledAt: "2027-06-01T21:00:00Z", sideOne: { id: "p" } }
  ], [{ id: "only", tables: [1] }]);
  assert.equal(singleTable.assignments.length, 2, "a repeat is permitted where only one eligible table exists");
});

test("allocation validates physical inventory and does not invent or silently ignore table conflicts", () => {
  assert.throws(() => allocatePhysicalTables([], [{ id: "x", tables: [1, 1] }]), /distinct physical table numbers or labels/);
  const result = allocatePhysicalTables([
    { id: "f1", venueId: "missing", scheduledAt: "2027-06-01T18:00:00Z" }
  ], [{ id: "known", tables: [1] }]);
  assert.deepEqual(result.unassigned, [{ fixtureId: "f1", reason: "no_eligible_tables" }]);
  assert.throws(() => allocatePhysicalTables([
    { id: "same", scheduledAt: "2027-06-01T18:00:00Z" },
    { id: "same", scheduledAt: "2027-06-01T20:00:00Z" }
  ], [{ id: "known", tables: [1] }]), /unique IDs/);
});

test("London date-time conversion rejects missing and repeated daylight-saving times", () => {
  assert.equal(parseLondonLocalDateTime("2027-02-10T19:30"), "2027-02-10T19:30:00.000Z");
  assert.equal(parseLondonLocalDateTime("2027-06-10T19:30"), "2027-06-10T18:30:00.000Z");
  assert.throws(() => parseLondonLocalDateTime("2027-03-28T01:30"), /does not exist in Europe\/London/);
  assert.throws(() => parseLondonLocalDateTime("2027-10-31T01:30"), /ambiguous in Europe\/London/);
});
