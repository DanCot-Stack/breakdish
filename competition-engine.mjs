import { generateRoundRobin, scheduledAtForRound } from "./api/round-robin.js";

const MAX_ENTRANTS = 512;
const MAX_RACE_TO = 250;
export const MAX_PREVIEW_FIXTURES = 1000;

export const competitionFormatCatalog = Object.freeze([
  { id: "single_elimination", label: "Single Elimination", status: "available", description: "One loss eliminates an entrant; byes advance automatically." },
  { id: "double_elimination", label: "Double Elimination", status: "planned", description: "Winners and losers brackets; two losses eliminate, with a possible reset final." },
  { id: "round_robin", label: "Round Robin", status: "available", description: "Each entrant meets every other entrant once." },
  { id: "double_round_robin", label: "Double Round Robin", status: "available", description: "Each pairing is played twice, with the return fixture reversing sides." },
  { id: "swiss", label: "Swiss", status: "planned", description: "Configurable rounds pair entrants on similar records and avoid rematches." },
  { id: "ladder", label: "Ladder / Pyramid", status: "planned", description: "Challenges move players through a rules-based ranking." },
  { id: "groups_knockout", label: "Group Stage + Knockout", status: "available", description: "Round-robin groups feed a seeded knockout draw." },
  { id: "gsl", label: "GSL Dual Tournament", status: "planned", description: "Four-entrant groups use opening, winners, losers and qualification matches." },
  { id: "stroke_play", label: "Stroke Play", status: "planned", description: "Cumulative scoring; requires a pool-specific scoring model." },
  { id: "match_play", label: "Match Play", status: "planned", description: "Head-to-head frames, sets and matches; set rules are a separate engine stage." }
]);

function normalizePreviewTableIdentifier(value) {
  const label = value.trim().normalize("NFC");
  if (/^\d+$/u.test(label)) {
    const number = Number(label);
    if (!validInteger(number, 1, 10000)) {
      throw new TypeError("Numeric physical table identifiers must be positive integers from 1 to 10,000.");
    }
    return number;
  }
  const visibleLength = Array.from(label).length;
  if (visibleLength < 1 || visibleLength > 40 || !/[\p{L}\p{N}]/u.test(label)
      || /[\p{Cc},|]/u.test(label)) {
    throw new TypeError("Physical table labels must be 1 to 40 visible characters, without control characters, commas or |.");
  }
  return label;
}

function previewTableIdentity(value) {
  if (validInteger(value, 1, 10000)) return `number:${value}`;
  if (typeof value !== "string") return null;
  const label = value.trim().normalize("NFC");
  if (/^\d+$/u.test(label)) {
    const number = Number(label);
    return validInteger(number, 1, 10000) ? `number:${number}` : null;
  }
  if (!label || Array.from(label).length > 40 || !/[\p{L}\p{N}]/u.test(label)
      || /[\p{Cc},|]/u.test(label)) return null;
  return `label:${label.toLocaleLowerCase("en-GB")}`;
}

/** Present a preview allocation's canonical physical table without assuming it is numeric. */
export function formatPreviewPhysicalTable(value) {
  if (validInteger(value, 1, 10000)) return `Table ${value}`;
  if (typeof value === "string" && value.trim()) return value.trim();
  return "Physical table identifier unavailable";
}

/** Parse one local-preview inventory per line: `Venue name | 1, 3, Table A`.
 * Numeric IDs retain their number type; free-text labels are preview-only and
 * are not database identifiers. */
export function parseVenueInventories(value) {
  if (typeof value !== "string") throw new TypeError("Enter venue inventories as text.");
  const lines = value.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (lines.length > 20) throw new TypeError("A local preview can include up to 20 venues.");
  const seenNames = new Set();
  let totalTables = 0;
  return lines.map((line, index) => {
    const parts = line.split("|");
    if (parts.length !== 2) throw new TypeError("Use one venue per line in the format: Venue name | 1, 3, 8.");
    const name = parts[0].trim();
    if (!name || name.length > 160) throw new TypeError("Venue names must contain 1 to 160 characters.");
    const key = name.toLocaleLowerCase("en-GB");
    if (seenNames.has(key)) throw new TypeError("Each preview venue needs a distinct name.");
    seenNames.add(key);
    const rawTables = parts[1].split(",");
    if (!rawTables.length || rawTables.some((item) => !item.trim())) {
      throw new TypeError("Enter at least one physical table number or label after the | separator.");
    }
    const tables = rawTables.map(normalizePreviewTableIdentifier);
    const tableIdentities = tables.map(previewTableIdentity);
    if (tableIdentities.some((identity) => identity == null)) throw new TypeError("Each physical table needs a valid number or label.");
    if (new Set(tableIdentities).size !== tables.length) throw new TypeError("Each venue needs distinct physical table numbers or labels.");
    totalTables += tables.length;
    if (totalTables > 500) throw new TypeError("A local preview can include up to 500 physical tables.");
    return { id: `preview-venue-${index + 1}`, name, tables };
  });
}

/** Bound browser work before materialising a complete local preview schedule. */
export function estimateCompetitionSlots(formatId, entrantCount, {
  groupCount = 2, qualifiersPerGroup = 2, plateEnabled = false, plateRound = 1
} = {}) {
  if (!validInteger(entrantCount, 2, MAX_ENTRANTS)) throw new TypeError(`Choose between 2 and ${MAX_ENTRANTS} entrants.`);
  let slots;
  if (formatId === "single_elimination") {
    const bracketSize = 2 ** Math.ceil(Math.log2(entrantCount));
    slots = bracketSize - 1;
    if (plateEnabled) {
      if (plateRound !== 1) {
        throw new TypeError("Only Main Draw Round 1 losers can qualify for the Plate.");
      }
      const possibleLosers = bracketSize / (2 ** plateRound);
      if (possibleLosers >= 2) slots += (2 ** Math.ceil(Math.log2(possibleLosers))) - 1;
    }
  }
  else if (formatId === "round_robin") slots = entrantCount * (entrantCount - 1) / 2;
  else if (formatId === "double_round_robin") slots = entrantCount * (entrantCount - 1);
  else if (formatId === "groups_knockout") {
    if (!validInteger(groupCount, 2, Math.floor(entrantCount / 2))) throw new TypeError("Choose at least two groups, with at least two entrants in each group.");
    const base = Math.floor(entrantCount / groupCount);
    const largerGroups = entrantCount % groupCount;
    const groupSlots = largerGroups * (base + 1) * base / 2
      + (groupCount - largerGroups) * base * (base - 1) / 2;
    if (!validInteger(qualifiersPerGroup, 1, base)) throw new TypeError("Choose a valid qualifier count for each group.");
    const qualifiers = groupCount * qualifiersPerGroup;
    slots = groupSlots + (2 ** Math.ceil(Math.log2(qualifiers))) - 1;
  } else throw new TypeError("This competition system has no local preview engine yet.");
  if (!Number.isSafeInteger(slots) || slots > MAX_PREVIEW_FIXTURES) {
    throw new TypeError(`This preview would create more than ${MAX_PREVIEW_FIXTURES.toLocaleString("en-GB")} match slots. Reduce the entrant count or choose another supported system.`);
  }
  return slots;
}

function validInteger(value, minimum, maximum) {
  return Number.isInteger(value) && value >= minimum && value <= maximum;
}

function normalizeEntrants(participants) {
  if (!Array.isArray(participants) || participants.length < 2 || participants.length > MAX_ENTRANTS) {
    throw new TypeError(`Choose between 2 and ${MAX_ENTRANTS} entrants.`);
  }
  const ids = new Set();
  return participants.map((entry) => {
    const id = typeof entry?.id === "string" ? entry.id.trim() : "";
    const name = typeof (entry?.name ?? entry?.label) === "string" ? (entry.name ?? entry.label).trim() : "";
    if (!id || id.length > 100 || ids.has(id) || !name || name.length > 100) {
      throw new TypeError("Each entrant needs a unique ID and a name of 1 to 100 characters.");
    }
    ids.add(id);
    const seed = entry.seed == null ? null : entry.seed;
    if (seed !== null && !validInteger(seed, 1, participants.length)) throw new TypeError("Seeds must be unique positive positions within the entrant list.");
    return { id, name, seed };
  }).map((entry, _index, all) => {
    if (entry.seed !== null && all.filter((other) => other.seed === entry.seed).length > 1) {
      throw new TypeError("Seeds must be unique positive positions within the entrant list.");
    }
    return entry;
  });
}

function bracketSeedOrder(size) {
  let order = [1, 2];
  while (order.length < size) {
    const nextSize = order.length * 2;
    order = order.flatMap((seed) => [seed, nextSize + 1 - seed]);
  }
  return order;
}

function shuffled(items, random) {
  const result = [...items];
  for (let i = result.length - 1; i > 0; i--) {
    const sample = random();
    if (typeof sample !== "number" || sample < 0 || sample >= 1) throw new TypeError("Random source must return a number from zero up to one.");
    const j = Math.floor(sample * (i + 1));
    [result[i], result[j]] = [result[j], result[i]];
  }
  return result;
}

function descendantsOf(bracket, matchId) {
  const descendants = new Set([matchId]);
  for (const round of bracket.rounds) {
    for (const match of round.matches) {
      if (match.sourceMatchIds?.some((source) => descendants.has(source))) descendants.add(match.id);
    }
  }
  descendants.delete(matchId);
  return descendants;
}

function rebuildBracket(bracket, results, auditEvents = bracket.auditEvents) {
  const rounds = [];
  const firstMatches = [];
  for (let index = 0; index < bracket.slotEntrantIds.length; index += 2) {
    const sideOneId = bracket.slotEntrantIds[index];
    const sideTwoId = bracket.slotEntrantIds[index + 1];
    const id = `r1-m${index / 2 + 1}`;
    const byeWinnerId = sideOneId || sideTwoId;
    const result = results[id] || null;
    const isBye = Boolean(byeWinnerId && !(sideOneId && sideTwoId));
    const winnerId = result?.winnerId || (isBye ? byeWinnerId : null);
    firstMatches.push({
      id, roundNumber: 1,
      sideOneId: sideOneId || null, sideTwoId: sideTwoId || null,
      sourceMatchIds: null,
      status: isBye ? "completed" : (result ? "completed" : "ready"),
      outcome: isBye ? "bye" : (result ? "played" : null),
      winnerId,
      score: result?.score || null
    });
  }
  rounds.push({ roundNumber: 1, matches: firstMatches });

  let roundNumber = 2;
  while (rounds.at(-1).matches.length > 1) {
    const previous = rounds.at(-1).matches;
    const matches = [];
    for (let index = 0; index < previous.length; index += 2) {
      const sources = [previous[index], previous[index + 1]];
      const id = `r${roundNumber}-m${index / 2 + 1}`;
      const sideOneId = sources[0].status === "completed" ? sources[0].winnerId : null;
      const sideTwoId = sources[1].status === "completed" ? sources[1].winnerId : null;
      const result = results[id] || null;
      const resultValid = result && [sideOneId, sideTwoId].includes(result.winnerId);
      matches.push({
        id, roundNumber,
        sideOneId, sideTwoId,
        sourceMatchIds: sources.map((source) => source.id),
        status: resultValid ? "completed" : (sideOneId && sideTwoId ? "ready" : "pending"),
        outcome: resultValid ? "played" : null,
        winnerId: resultValid ? result.winnerId : null,
        score: resultValid ? result.score : null
      });
    }
    rounds.push({ roundNumber, matches });
    roundNumber++;
  }
  const validResults = {};
  for (const round of rounds) {
    for (const match of round.matches) {
      if (match.status === "completed" && match.outcome === "played") validResults[match.id] = results[match.id];
    }
  }
  return { ...bracket, rounds, results: validResults, auditEvents: [...auditEvents] };
}

export function validateRaceToTarget(target) {
  if (!validInteger(target, 1, MAX_RACE_TO)) throw new TypeError(`Race-to target must be an integer from 1 to ${MAX_RACE_TO}; one match can contain no more than 500 possible frames.`);
  return target;
}

export function validateRaceScore(sideOneFrames, sideTwoFrames, raceTo) {
  validateRaceToTarget(raceTo);
  if (!validInteger(sideOneFrames, 0, raceTo) || !validInteger(sideTwoFrames, 0, raceTo)
    || (sideOneFrames !== raceTo && sideTwoFrames !== raceTo)
    || sideOneFrames === sideTwoFrames) {
    throw new TypeError(`A Race to ${raceTo} result must end exactly when one side reaches ${raceTo}.`);
  }
  return sideOneFrames === raceTo ? 1 : 2;
}

export function generateSingleElimination(participants, { randomize = false, random = Math.random } = {}) {
  let entrants = normalizeEntrants(participants);
  const seeded = entrants.filter((entry) => entry.seed !== null).sort((a, b) => a.seed - b.seed);
  let unseeded = entrants.filter((entry) => entry.seed === null);
  if (randomize) unseeded = shuffled(unseeded, random);
  entrants = [...seeded, ...unseeded];
  const size = 2 ** Math.ceil(Math.log2(entrants.length));
  const seedOrder = bracketSeedOrder(size);
  const slots = new Array(size).fill(null);
  for (const entry of seeded) slots[seedOrder.indexOf(entry.seed)] = entry.id;
  const remaining = entrants.filter((entry) => entry.seed === null);
  let nextSeed = 1;
  for (const entry of remaining) {
    while (slots[seedOrder.indexOf(nextSeed)] !== null) nextSeed++;
    slots[seedOrder.indexOf(nextSeed)] = entry.id;
    nextSeed++;
  }
  const bracket = {
    type: "single_elimination", slotEntrantIds: slots,
    entrantsById: Object.fromEntries(entrants.map((entry) => [entry.id, entry])),
    rounds: [], results: {}, auditEvents: []
  };
  return rebuildBracket(bracket, {});
}

/** Build a saved single-elimination bracket from an organiser's explicit
 * first-round pairings. Null is an intentional bye; every entrant must appear
 * exactly once and no fixture may contain two byes. Later rounds are linked
 * to these immutable first-round fixture identities by the normal engine. */
export function generateSingleEliminationFromPairings(participants, pairings) {
  const entrants = normalizeEntrants(participants);
  const bracketSize = 2 ** Math.ceil(Math.log2(entrants.length));
  const expectedPairCount = bracketSize / 2;
  if (!Array.isArray(pairings) || pairings.length !== expectedPairCount) {
    throw new TypeError(`Manual pairings must contain exactly ${expectedPairCount} first-round fixtures for this entrant count.`);
  }
  const ids = new Set(entrants.map((entry) => entry.id));
  const placed = [];
  const slots = pairings.flatMap((pairing) => {
    if (!Array.isArray(pairing) || pairing.length !== 2) {
      throw new TypeError("Each manual first-round fixture must contain two entrant IDs or an explicit bye.");
    }
    const [sideOne, sideTwo] = pairing;
    if (sideOne == null && sideTwo == null) throw new TypeError("A manual fixture cannot contain two byes.");
    for (const id of [sideOne, sideTwo]) {
      if (id == null) continue;
      if (typeof id !== "string" || !ids.has(id)) throw new TypeError("Manual pairings can use only the approved entrant IDs.");
      placed.push(id);
    }
    return [sideOne ?? null, sideTwo ?? null];
  });
  if (placed.length !== entrants.length || new Set(placed).size !== entrants.length ||
      entrants.some((entry) => !placed.includes(entry.id))) {
    throw new TypeError("Manual pairings must place every approved entrant exactly once.");
  }
  const bracket = {
    type: "single_elimination",
    slotEntrantIds: slots,
    entrantsById: Object.fromEntries(entrants.map((entry) => [entry.id, entry])),
    rounds: [], results: {}, auditEvents: []
  };
  return rebuildBracket(bracket, {});
}

export function recordEliminationScore(bracket, matchId, sideOneFrames, sideTwoFrames, raceTo) {
  const winnerSide = validateRaceScore(sideOneFrames, sideTwoFrames, raceTo);
  const match = bracket.rounds.flatMap((round) => round.matches).find((item) => item.id === matchId);
  if (!match) throw new TypeError("This competition match does not exist.");
  if (bracket.results[matchId]) throw new TypeError("This match already has a result; use the authorised correction workflow.");
  if (match.status !== "ready") throw new TypeError("Only a ready match can receive a result.");
  const winnerId = winnerSide === 1 ? match.sideOneId : match.sideTwoId;
  const next = rebuildBracket(bracket, {
    ...bracket.results,
    [matchId]: { winnerId, score: [sideOneFrames, sideTwoFrames] }
  }, [...bracket.auditEvents, { type: "result_recorded_in_local_preview", matchId, winnerId }]);
  return next;
}

export function correctEliminationScore(bracket, matchId, sideOneFrames, sideTwoFrames, raceTo, { authorised = false, actorId, reason } = {}) {
  const winnerSide = validateRaceScore(sideOneFrames, sideTwoFrames, raceTo);
  if (authorised !== true || typeof actorId !== "string" || !actorId.trim()
    || typeof reason !== "string" || reason.trim().length < 10) {
    throw new TypeError("A local correction simulation requires an authorised actor and a reason of at least 10 characters.");
  }
  const match = bracket.rounds.flatMap((round) => round.matches).find((item) => item.id === matchId);
  const previous = bracket.results[matchId];
  if (!match || !previous || match.status !== "completed") throw new TypeError("Only a completed match can be corrected.");
  const winnerId = winnerSide === 1 ? match.sideOneId : match.sideTwoId;
  const results = { ...bracket.results };
  if (winnerId !== previous.winnerId) {
    for (const descendantId of descendantsOf(bracket, matchId)) delete results[descendantId];
  }
  results[matchId] = { winnerId, score: [sideOneFrames, sideTwoFrames] };
  return rebuildBracket(bracket, results, [...bracket.auditEvents, {
    type: "result_corrected_in_local_preview", matchId, actorId: actorId.trim(), reason: reason.trim(),
    previousWinnerId: previous.winnerId, newWinnerId: winnerId
  }]);
}

export function generateRoundRobinSchedule(participants, {
  meetings = 1, firstScheduledAt, intervalDays = 7, reverseHomeAway = true
} = {}) {
  if (typeof reverseHomeAway !== "boolean") throw new TypeError("Choose whether the return leg reverses the home/away sides.");
  const entrants = normalizeEntrants(participants);
  if (typeof firstScheduledAt !== "string" || Number.isNaN(Date.parse(firstScheduledAt))) throw new TypeError("Choose a valid first fixture time.");
  const schedule = generateRoundRobin(entrants, meetings).map((round) => ({
    roundNumber: round.roundNumber,
    bye: round.bye?.id || null,
    fixtures: round.fixtures.map((fixture, index) => ({
      id: `round-${round.roundNumber}-fixture-${index + 1}`,
      roundNumber: round.roundNumber,
      sideOne: fixture.sideOne,
      sideTwo: fixture.sideTwo,
      scheduledAt: scheduledAtForRound(firstScheduledAt, round.roundNumber, intervalDays, "Europe/London")
    }))
  }));
  if (meetings !== 2 || reverseHomeAway) return schedule;
  const firstLegRoundCount = schedule.length / 2;
  return schedule.map((round) => {
    if (round.roundNumber <= firstLegRoundCount) return round;
    const firstLeg = schedule[round.roundNumber - firstLegRoundCount - 1];
    return {
      ...round,
      fixtures: round.fixtures.map((fixture, index) => ({
        ...fixture,
        sideOne: firstLeg.fixtures[index].sideOne,
        sideTwo: firstLeg.fixtures[index].sideTwo
      }))
    };
  });
}

export function generateGroupStage(participants, { groupCount, qualifiersPerGroup = 2, firstScheduledAt, intervalDays = 7 } = {}) {
  const entrants = normalizeEntrants(participants);
  if (!validInteger(groupCount, 2, Math.floor(entrants.length / 2))) throw new TypeError("Choose at least two groups, with at least two entrants in each group.");
  if (!validInteger(qualifiersPerGroup, 1, Math.floor(entrants.length / groupCount))) throw new TypeError("Choose at least one qualifier and no more than each group can hold.");
  if (groupCount > 26) throw new TypeError("This group-stage preview supports at most 26 labelled groups.");
  const groups = Array.from({ length: groupCount }, (_, index) => ({
    id: `group-${index + 1}`, groupNumber: index + 1,
    label: `Group ${String.fromCharCode(65 + index)}`, entrants: []
  }));
  entrants.forEach((entry, index) => {
    const cycle = Math.floor(index / groupCount);
    const offset = index % groupCount;
    const groupIndex = cycle % 2 === 0 ? offset : groupCount - 1 - offset;
    groups[groupIndex].entrants.push(entry);
  });
  return {
    groups: groups.map((group) => ({
      ...group,
      rounds: generateRoundRobinSchedule(group.entrants, { firstScheduledAt, intervalDays })
    })),
    qualifiersPerGroup
  };
}

function compareStandingsRows(a, b, tieBreakers) {
  if (a.points !== b.points) return b.points - a.points;
  for (const tieBreaker of tieBreakers) {
    if (tieBreaker === "match_wins" && a.wins !== b.wins) return b.wins - a.wins;
    if (tieBreaker === "frame_difference" && a.frameDifference !== b.frameDifference) return b.frameDifference - a.frameDifference;
    if (tieBreaker === "frames_for" && a.framesFor !== b.framesFor) return b.framesFor - a.framesFor;
  }
  return a.name.localeCompare(b.name, "en-GB");
}

export function calculateCompetitionTable(participants, fixtures, results, rules) {
  const entrants = normalizeEntrants(participants);
  if (!Array.isArray(fixtures) || !results || typeof results !== "object" || !rules || typeof rules !== "object") {
    throw new TypeError("Provide fixtures, results and an explicit points configuration.");
  }
  for (const key of ["winPoints", "lossPoints", "pointsPerFrame"]) {
    if (!validInteger(rules[key], 0, 1000)) throw new TypeError(`Configure ${key} as a whole number from 0 to 1,000.`);
  }
  if (typeof rules.drawsAllowed !== "boolean" || (rules.drawsAllowed
    ? !validInteger(rules.drawPoints, 0, 1000) : rules.drawPoints !== null)) {
    throw new TypeError("Draw points must match the explicit draws-allowed setting.");
  }
  const tieBreakers = rules.tieBreakers;
  const supportedTieBreakers = ["match_wins", "frame_difference", "frames_for"];
  if (!Array.isArray(tieBreakers) || !tieBreakers.length || new Set(tieBreakers).size !== tieBreakers.length
    || tieBreakers.some((item) => !supportedTieBreakers.includes(item))) {
    throw new TypeError("Choose a non-repeating ordered list of supported tie-breakers.");
  }
  const table = new Map(entrants.map((entry) => [entry.id, {
    id: entry.id, name: entry.name, played: 0, wins: 0, draws: 0, losses: 0,
    framesFor: 0, framesAgainst: 0, frameDifference: 0, points: 0
  }]));
  const fixtureIds = new Set();
  for (const fixture of fixtures) {
    if (!fixture?.id || fixtureIds.has(fixture.id) || !table.has(fixture.sideOne?.id) || !table.has(fixture.sideTwo?.id)
      || fixture.sideOne.id === fixture.sideTwo.id) throw new TypeError("Fixtures must have unique IDs and two distinct listed entrants.");
    fixtureIds.add(fixture.id);
    const score = results[fixture.id];
    if (!score) continue;
    const one = score.sideOneFrames;
    const two = score.sideTwoFrames;
    if (!validInteger(one, 0, 500) || !validInteger(two, 0, 500) || (one === two && !rules.drawsAllowed)) {
      throw new TypeError("A result has invalid frame totals or conflicts with the configured draw rule.");
    }
    const a = table.get(fixture.sideOne.id);
    const b = table.get(fixture.sideTwo.id);
    a.played++; b.played++;
    a.framesFor += one; a.framesAgainst += two;
    b.framesFor += two; b.framesAgainst += one;
    if (one === two) {
      a.draws++; b.draws++;
      a.points += rules.drawPoints; b.points += rules.drawPoints;
    } else {
      const winner = one > two ? a : b;
      const loser = one > two ? b : a;
      winner.wins++; loser.losses++;
      winner.points += rules.winPoints;
      loser.points += rules.lossPoints;
    }
    a.points += one * rules.pointsPerFrame;
    b.points += two * rules.pointsPerFrame;
  }
  if (Object.keys(results).some((fixtureId) => !fixtureIds.has(fixtureId))) throw new TypeError("Results include a fixture outside this schedule.");
  const rows = [...table.values()].map((row) => ({ ...row, frameDifference: row.framesFor - row.framesAgainst }))
    .sort((a, b) => compareStandingsRows(a, b, tieBreakers));
  return rows.map((row, index) => ({ ...row, position: index + 1 }));
}

export function qualifyGroupStandings(groupTables, qualifiersPerGroup) {
  if (!Array.isArray(groupTables) || !validInteger(qualifiersPerGroup, 1, 64)) throw new TypeError("Group tables and a valid qualifier count are required.");
  const qualified = [];
  for (const group of groupTables) {
    if (!Array.isArray(group.rows) || group.rows.length < qualifiersPerGroup) throw new TypeError("A group does not have enough verified standings rows.");
    const cutoff = group.rows[qualifiersPerGroup - 1];
    const next = group.rows[qualifiersPerGroup];
    if (next && cutoff.points === next.points && cutoff.wins === next.wins
      && cutoff.frameDifference === next.frameDifference && cutoff.framesFor === next.framesFor) {
      throw new TypeError("A group is tied at the qualification boundary; an authorised competition rule must resolve it.");
    }
    group.rows.slice(0, qualifiersPerGroup).forEach((row, index) => qualified.push({
      id: row.id, name: row.name, seed: index * groupTables.length + group.groupNumber
    }));
  }
  return qualified;
}

export function qualifyPlateEntrants(mainBracket, selectedRound) {
  if (selectedRound !== 1) throw new TypeError("Only Main Draw Round 1 losers can qualify for the Plate.");
  const round = mainBracket?.rounds?.find((item) => item.roundNumber === selectedRound);
  if (!round) throw new TypeError("The selected Main Draw round does not exist.");
  if (round.matches.some((match) => match.status !== "completed")) throw new TypeError("Finish the selected Main Draw round before qualifying Plate entrants.");
  return round.matches.flatMap((match) => {
    if (match.outcome !== "played" || !match.winnerId) return [];
    const loserId = match.sideOneId === match.winnerId ? match.sideTwoId : match.sideOneId;
    const entry = mainBracket.entrantsById?.[loserId];
    return entry ? [{ ...entry, originMatchId: match.id, originRound: selectedRound }] : [];
  });
}

export function preparePlate(mainBracket, selectedRound) {
  // Main Draw seed positions are not Plate positions. Retain the source seed
  // as provenance, but do not pass it to the independently sized Plate draw.
  const qualifiers = qualifyPlateEntrants(mainBracket, selectedRound).map(({ seed, ...entry }) => ({
    ...entry,
    ...(seed == null ? {} : { mainDrawSeed: seed })
  }));
  if (qualifiers.length < 2) return { qualifiers, bracket: null, championId: qualifiers[0]?.id || null };
  const bracket = generateSingleElimination(qualifiers);
  return { qualifiers, bracket, championId: bracket.rounds.at(-1).matches[0].winnerId };
}

export function allocatePhysicalTables(fixtures, venues, { randomize = false, random = Math.random, avoidConsecutiveRepeats = true } = {}) {
  if (!Array.isArray(fixtures) || !Array.isArray(venues) || typeof randomize !== "boolean" || typeof avoidConsecutiveRepeats !== "boolean") {
    throw new TypeError("Fixtures, venues and allocation settings are required.");
  }
  const venueById = new Map();
  for (const venue of venues) {
    if (typeof venue?.id !== "string" || !venue.id.trim() || venueById.has(venue.id)
      || !Array.isArray(venue.tables) || venue.tables.some((table) => previewTableIdentity(table) == null)
      || new Set(venue.tables.map(previewTableIdentity)).size !== venue.tables.length) {
      throw new TypeError("Each venue needs a unique ID and distinct physical table numbers or labels.");
    }
    venueById.set(venue.id, venue);
  }
  const reservations = [];
  const previousTableByEntrant = new Map();
  const assignments = [];
  const unassigned = [];
  const fixtureIds = new Set();
  for (const fixture of fixtures) {
    const start = Date.parse(fixture?.scheduledAt);
    const duration = fixture?.durationMinutes ?? 120;
    if (typeof fixture?.id !== "string" || !fixture.id.trim() || fixtureIds.has(fixture.id)
      || !Number.isFinite(start) || !validInteger(duration, 1, 24 * 60)) {
      throw new TypeError("Fixtures need unique IDs, scheduled times and durations from 1 minute to 24 hours.");
    }
    fixtureIds.add(fixture.id);
    const end = start + duration * 60000;
    const scheduledResources = new Set([
      fixture.homeTeamId, fixture.awayTeamId, fixture.sideOne?.id, fixture.sideTwo?.id
    ].filter((id) => typeof id === "string" && id.trim()));
    if (reservations.some((reservation) => start < reservation.end && reservation.start < end
        && reservation.participantIds.some((id) => scheduledResources.has(id)))) {
      unassigned.push({ fixtureId: fixture.id, reason: "home_fixture_resource_overlap" });
      continue;
    }
    const candidateVenues = fixture.venueId ? [venueById.get(fixture.venueId)].filter(Boolean) : [...venueById.values()];
    const candidates = candidateVenues.flatMap((venue) => venue.tables.map((tableNumber) => ({ venueId: venue.id, tableNumber })));
    const available = candidates.filter((candidate) => !reservations.some((reservation) =>
      reservation.venueId === candidate.venueId
      && previewTableIdentity(reservation.tableNumber) === previewTableIdentity(candidate.tableNumber)
      && start < reservation.end && reservation.start < end));
    let preferred = available;
    if (avoidConsecutiveRepeats) {
      const entrants = [fixture.sideOne?.id, fixture.sideTwo?.id].filter(Boolean);
      const lastTables = entrants.map((id) => previousTableByEntrant.get(id)).filter(Boolean);
      const withoutRepeat = available.filter((candidate) => !lastTables.some((last) =>
        last.venueId === candidate.venueId
          && previewTableIdentity(last.tableNumber) === previewTableIdentity(candidate.tableNumber)));
      if (withoutRepeat.length) preferred = withoutRepeat;
    }
    if (!preferred.length) {
      unassigned.push({ fixtureId: fixture.id, reason: candidates.length ? "no_table_available_at_that_time" : "no_eligible_tables" });
      continue;
    }
    const ordered = randomize ? shuffled(preferred, random) : preferred;
    const selected = ordered[0];
    const assignment = { fixtureId: fixture.id, ...selected, startsAt: new Date(start).toISOString(), endsAt: new Date(end).toISOString() };
    assignments.push(assignment);
    reservations.push({ ...selected, start, end, participantIds: [...scheduledResources] });
    for (const id of [fixture.sideOne?.id, fixture.sideTwo?.id].filter(Boolean)) previousTableByEntrant.set(id, selected);
  }
  return { assignments, unassigned };
}

export function parseLondonLocalDateTime(value) {
  const match = typeof value === "string" && value.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/);
  if (!match) throw new TypeError("Enter a date and time in the displayed format.");
  const target = { year: +match[1], month: +match[2], day: +match[3], hour: +match[4], minute: +match[5] };
  const normalized = new Date(Date.UTC(target.year, target.month - 1, target.day, target.hour, target.minute));
  if (normalized.getUTCFullYear() !== target.year || normalized.getUTCMonth() + 1 !== target.month
    || normalized.getUTCDate() !== target.day || target.hour > 23 || target.minute > 59) throw new TypeError("Enter a valid calendar date and time.");
  const format = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  const same = (date) => {
    const parts = Object.fromEntries(format.formatToParts(date).filter((part) => part.type !== "literal").map(({ type, value }) => [type, Number(value)]));
    return parts.year === target.year && parts.month === target.month && parts.day === target.day && parts.hour === target.hour && parts.minute === target.minute;
  };
  const targetUtc = Date.UTC(target.year, target.month - 1, target.day, target.hour, target.minute);
  const candidates = [];
  for (const offsetMinutes of [0, 60]) {
    const candidate = new Date(targetUtc - offsetMinutes * 60000);
    if (same(candidate) && !candidates.some((existing) => existing.getTime() === candidate.getTime())) candidates.push(candidate);
  }
  if (!candidates.length) throw new TypeError("That local time does not exist in Europe/London because the clocks change. Choose another time.");
  if (candidates.length > 1) throw new TypeError("That local time is ambiguous in Europe/London because the clocks change. Choose a time outside the repeated hour.");
  return candidates[0].toISOString();
}
