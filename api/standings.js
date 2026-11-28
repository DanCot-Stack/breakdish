const COMPETITION_TYPES = new Set(["team_league", "singles_league", "doubles_league"]);
const TIE_BREAKERS = new Set(["head_to_head", "frame_difference", "frames_won", "match_wins"]);
const FORFEIT_POLICIES = new Set(["exclude", "administrator_decision_required"]);
const CANCELLED_POLICIES = new Set(["exclude", "administrator_decision_required"]);
const POSTPONED_POLICIES = new Set(["exclude_until_completed"]);
const MAX_POSTGRES_INTEGER = 2_147_483_647;

export class StandingsConfigurationError extends Error {
  constructor(message) {
    super(message);
    this.name = "StandingsConfigurationError";
    this.status = 400;
  }
}

export class StandingsDataError extends Error {
  constructor(message) {
    super(message);
    this.name = "StandingsDataError";
    this.status = 409;
  }
}

function wholeNonNegative(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function safeAdd(left, right, field) {
  const total = left + right;
  if (!Number.isSafeInteger(total)) throw new StandingsDataError(`The configured standings ${field} total exceeds the supported integer range.`);
  return total;
}

function safeIncrement(row, field) {
  row[field] = safeAdd(row[field], 1, field);
}

/**
 * Validates a season/format-specific scoring decision. There are deliberately
 * no default points: a table is not publishable until an authorised organiser
 * supplies the competition's actual rules.
 */
export function validateStandingsRules(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new StandingsConfigurationError("Complete the standings rules before publishing a table.");
  }
  if (!COMPETITION_TYPES.has(input.competitionType)) {
    throw new StandingsConfigurationError("Choose a supported league competition format.");
  }
  for (const field of ["winPoints", "lossPoints"]) {
    if (!wholeNonNegative(input[field]) || input[field] > MAX_POSTGRES_INTEGER) {
      throw new StandingsConfigurationError("Win and loss points must be configured as non-negative PostgreSQL whole numbers.");
    }
  }
  if (typeof input.drawsAllowed !== "boolean") {
    throw new StandingsConfigurationError("Confirm whether draws are permitted for this competition format.");
  }
  if (input.drawsAllowed) {
    if (!wholeNonNegative(input.drawPoints) || input.drawPoints > MAX_POSTGRES_INTEGER) {
      throw new StandingsConfigurationError("A non-negative PostgreSQL whole-number draw points value is required when draws are permitted.");
    }
  } else if (input.drawPoints !== null) {
    throw new StandingsConfigurationError("Draw points must be omitted when this competition format does not permit draws.");
  }
  if (!Array.isArray(input.tieBreakers) || input.tieBreakers.length === 0 ||
      input.tieBreakers.some((value) => !TIE_BREAKERS.has(value)) ||
      new Set(input.tieBreakers).size !== input.tieBreakers.length) {
    throw new StandingsConfigurationError("Choose a non-repeating, ordered set of supported table tie-breakers.");
  }
  if (!FORFEIT_POLICIES.has(input.forfeitPolicy)) {
    throw new StandingsConfigurationError("Set an explicit policy for forfeited results before publishing a table.");
  }
  if (!CANCELLED_POLICIES.has(input.cancelledPolicy)) {
    throw new StandingsConfigurationError("Set an explicit policy for cancelled fixtures before publishing a table.");
  }
  if (!POSTPONED_POLICIES.has(input.postponedPolicy)) {
    throw new StandingsConfigurationError("Postponed fixtures must remain excluded until an authoritative completed result exists.");
  }
  return Object.freeze({
    competitionType: input.competitionType,
    winPoints: input.winPoints,
    drawPoints: input.drawsAllowed ? input.drawPoints : null,
    lossPoints: input.lossPoints,
    drawsAllowed: input.drawsAllowed,
    tieBreakers: Object.freeze([...input.tieBreakers]),
    forfeitPolicy: input.forfeitPolicy,
    cancelledPolicy: input.cancelledPolicy,
    postponedPolicy: input.postponedPolicy
  });
}

function validScore(score) {
  return Number.isSafeInteger(score) && score >= 0;
}

function pointValue(outcome, rules) {
  if (outcome === "win") return rules.winPoints;
  if (outcome === "draw") return rules.drawPoints;
  return rules.lossPoints;
}

function validateMatch(match, rules) {
  if (!match || typeof match !== "object" || typeof match.id !== "string" || !match.id ||
      match.sideOneId == null || match.sideTwoId == null || match.sideOneId === match.sideTwoId) {
    throw new StandingsDataError("A completed fixture is missing a valid identity or two distinct sides.");
  }
  const authorizedDecision = match.decision?.authorized === true;
  if (!validScore(match.sideOneFrames) || !validScore(match.sideTwoFrames) ||
      !Number.isSafeInteger(match.sideOneFrames + match.sideTwoFrames) ||
      (match.sideOneFrames + match.sideTwoFrames < 1 && !authorizedDecision)) {
    throw new StandingsDataError("A completed fixture has an invalid or empty frame score and needs reconciliation.");
  }
  if (match.raceTo != null && !authorizedDecision) {
    const winnerScore = Math.max(match.sideOneFrames, match.sideTwoFrames);
    if (!Number.isSafeInteger(match.raceTo) || match.raceTo < 1 || match.raceTo > 250 ||
        winnerScore !== match.raceTo ||
        [match.sideOneFrames, match.sideTwoFrames].filter((score) => score >= match.raceTo).length !== 1) {
      throw new StandingsDataError("A completed Race-to fixture does not contain exactly one valid winning target.");
    }
  }
  if (match.raceTo != null && match.decision?.outcome === "draw") {
    return "race_to_draw_not_permitted";
  }
  if (match.decision && (match.decision.authorized !== true ||
      !["side_one_win", "side_two_win", "draw", "exclude"].includes(match.decision.outcome))) {
    return "authorized_decision_needs_reconciliation";
  }
  return null;
}

function outcomeFor(match, side) {
  const decided = match.decision?.outcome;
  if (decided === "exclude") return "exclude";
  const winner = decided === "side_one_win" ? 1
    : decided === "side_two_win" ? 2
      : decided === "draw" ? 0
        : match.sideOneFrames > match.sideTwoFrames ? 1
          : match.sideTwoFrames > match.sideOneFrames ? 2 : 0;
  return winner === 0 ? "draw" : winner === side ? "win" : "loss";
}

function headToHeadPoints(row, tiedIds, matches, rules) {
  let points = 0;
  for (const match of matches) {
    if (!tiedIds.has(match.sideOneId) || !tiedIds.has(match.sideTwoId)) continue;
    if (match.sideOneId === row.id) points = safeAdd(points, pointValue(outcomeFor(match, 1), rules), "head-to-head points");
    else if (match.sideTwoId === row.id) points = safeAdd(points, pointValue(outcomeFor(match, 2), rules), "head-to-head points");
  }
  return points;
}

function configuredTieValue(row, tieBreaker, tiedIds, matches, rules) {
  if (tieBreaker === "head_to_head") return headToHeadPoints(row, tiedIds, matches, rules);
  if (tieBreaker === "frame_difference") return row.frameDifference;
  if (tieBreaker === "frames_won") return row.framesWon;
  if (tieBreaker === "match_wins") return row.matchesWon;
  return 0;
}

/**
 * Derives a read-only standings table from authoritative, finalized fixtures.
 * The caller must supply the current persisted rules and the latest authorized
 * decision per match. Pending, cancelled, practice and test-only rows never
 * contribute points. Invalid completed results block publication.
 */
export function calculateStandings({ rules: inputRules, competitors, matches }) {
  const rules = validateStandingsRules(inputRules);
  if (!Array.isArray(competitors) || !Array.isArray(matches)) {
    throw new StandingsDataError("Standings source data is incomplete.");
  }
  if (competitors.length === 0) {
    throw new StandingsDataError("An official table requires at least one verified competition entry.");
  }
  const competitorMap = new Map();
  for (const competitor of competitors) {
    if (!competitor || typeof competitor.id !== "string" || !competitor.id || competitorMap.has(competitor.id)) {
      throw new StandingsDataError("The competition contains missing or duplicate standings entries.");
    }
    competitorMap.set(competitor.id, {
      id: competitor.id,
      name: typeof competitor.name === "string" ? competitor.name : "",
      matchesPlayed: 0,
      matchesWon: 0,
      matchesDrawn: 0,
      matchesLost: 0,
      framesWon: 0,
      framesLost: 0,
      frameDifference: 0,
      points: 0
    });
  }
  const seenMatchIds = new Set();
  const includedMatches = [];
  const blockers = [];
  let excludedMatches = 0;

  for (const match of matches) {
    if (!match || typeof match !== "object") throw new StandingsDataError("A standings source row is invalid.");
    if (match.id && seenMatchIds.has(match.id)) throw new StandingsDataError("A fixture appears more than once in standings source data.");
    if (match.id) seenMatchIds.add(match.id);
    if (typeof match.isOfficial !== "boolean" || typeof match.testOnly !== "boolean") {
      throw new StandingsDataError("Standings source data is missing its official or test-only classification.");
    }
    if (match.matchType !== rules.competitionType || match.isOfficial !== true || match.testOnly !== false) {
      excludedMatches++;
      continue;
    }

    if (match.status === "scheduled" || match.status === "in_progress" || match.status === "disputed") {
      excludedMatches++;
      continue;
    }
    if (match.postponed === true) {
      // This schema has no separate postponed state. A postponed fixture is
      // never counted while scheduled; it must later produce a canonical
      // completed result or an explicit administrator decision.
      excludedMatches++;
      continue;
    }
    if (match.status === "cancelled" && rules.cancelledPolicy === "exclude") {
      excludedMatches++;
      continue;
    }
    if (match.status === "cancelled" && rules.cancelledPolicy === "administrator_decision_required" &&
        match.decision?.authorized !== true) {
      blockers.push({ matchId: match.id, reason: "cancelled_decision_required" });
      continue;
    }
    if (match.status !== "completed" && match.status !== "cancelled") {
      excludedMatches++;
      continue;
    }
    const issue = validateMatch(match, rules);
    if (issue) {
      blockers.push({ matchId: match.id, reason: issue });
      continue;
    }
    if (match.hasForfeit && rules.forfeitPolicy === "exclude") {
      excludedMatches++;
      continue;
    }
    if (match.hasForfeit && rules.forfeitPolicy === "administrator_decision_required" &&
        match.decision?.authorized !== true) {
      blockers.push({ matchId: match.id, reason: "forfeit_decision_required" });
      continue;
    }
    if (!competitorMap.has(match.sideOneId) || !competitorMap.has(match.sideTwoId)) {
      throw new StandingsDataError("A completed fixture references a competitor missing from its historical season.");
    }
    const outcomeOne = outcomeFor(match, 1);
    if (outcomeOne === "exclude") {
      excludedMatches++;
      continue;
    }
    if (outcomeOne === "draw" && !rules.drawsAllowed) {
      blockers.push({ matchId: match.id, reason: "draw_not_permitted" });
      continue;
    }
    const one = competitorMap.get(match.sideOneId);
    const two = competitorMap.get(match.sideTwoId);
    for (const [row, framesWon, framesLost, outcome] of [
      [one, match.sideOneFrames, match.sideTwoFrames, outcomeOne],
      [two, match.sideTwoFrames, match.sideOneFrames, outcomeOne === "draw" ? "draw" : outcomeOne === "win" ? "loss" : "win"]
    ]) {
      safeIncrement(row, "matchesPlayed");
      if (outcome === "win") safeIncrement(row, "matchesWon");
      else if (outcome === "draw") safeIncrement(row, "matchesDrawn");
      else safeIncrement(row, "matchesLost");
      row.framesWon = safeAdd(row.framesWon, framesWon, "frames-won");
      row.framesLost = safeAdd(row.framesLost, framesLost, "frames-lost");
      row.frameDifference = safeAdd(row.frameDifference, framesWon - framesLost, "frame difference");
      row.points = safeAdd(row.points, pointValue(outcome, rules), "points");
    }
    includedMatches.push(match);
  }

  const rows = [...competitorMap.values()];
  const pointsGroups = new Map();
  for (const row of rows) {
    const group = pointsGroups.get(row.points) || [];
    group.push(row);
    pointsGroups.set(row.points, group);
  }
  const sorted = [];
  for (const points of [...pointsGroups.keys()].sort((a, b) => b - a)) {
    const group = pointsGroups.get(points);
    const tiedIds = new Set(group.map((row) => row.id));
    group.sort((left, right) => {
      for (const tieBreaker of rules.tieBreakers) {
        const difference = configuredTieValue(right, tieBreaker, tiedIds, includedMatches, rules)
          - configuredTieValue(left, tieBreaker, tiedIds, includedMatches, rules);
        if (difference) return difference;
      }
      return left.name.localeCompare(right.name, "en-GB") || left.id.localeCompare(right.id);
    });
    sorted.push(...group);
  }
  let priorKey = null;
  let position = 0;
  const standings = sorted.map((row, index) => {
    const key = [row.points, ...rules.tieBreakers.map((tieBreaker) => configuredTieValue(
      row, tieBreaker,
      new Set(sorted.filter((candidate) => candidate.points === row.points).map((candidate) => candidate.id)),
      includedMatches, rules
    ))];
    if (!priorKey || key.some((value, keyIndex) => value !== priorKey[keyIndex])) position = index + 1;
    priorKey = key;
    return {
      ...row,
      position,
      frameWinPercentage: row.framesWon + row.framesLost === 0
        ? null : Number((100 * row.framesWon / (row.framesWon + row.framesLost)).toFixed(2))
    };
  });
  return {
    competitionType: rules.competitionType,
    publishable: blockers.length === 0,
    blockers,
    includedMatchCount: includedMatches.length,
    excludedMatchCount: excludedMatches,
    standings
  };
}
