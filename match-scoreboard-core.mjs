const ACHIEVEMENT_TYPES = new Set(["dish", "counter_dish", "one_visit_clearance"]);
const DOMAIN_ACHIEVEMENT_TYPES = new Set(["dish", "counter_dish", "one_visit_clearance"]);
export const MAX_MATCH_POSSIBLE_FRAMES = 500;
export const MAX_RACE_TO = 250;

function positiveInteger(value, label, maximum = Number.MAX_SAFE_INTEGER) {
  if (!Number.isSafeInteger(value) || value < 1 || value > maximum) {
    throw new TypeError(`${label} must be a positive whole number no greater than ${maximum}.`);
  }
  return value;
}

function validatedResults(results) {
  if (!Array.isArray(results)) throw new TypeError("Frame results must be an ordered list.");
  return results.map((result, index) => {
    if (!result || ![1, 2].includes(Number(result.winnerSide)) ||
        (result.outcome != null && result.outcome !== "played")) {
      throw new TypeError(`Frame ${index + 1} must have one recorded winner.`);
    }
    return Number(result.winnerSide);
  });
}

/** Pure preview/calculation for an authoritative first-to-N match. */
export function calculateRaceToFrames(raceTo, results = []) {
  const target = positiveInteger(raceTo, "Race-to target", MAX_RACE_TO);
  const maximumFrames = 2 * target - 1;
  const winners = validatedResults(results);
  if (maximumFrames > MAX_MATCH_POSSIBLE_FRAMES) throw new TypeError("The match exceeds 500 possible frames.");
  const score = [0, 0, 0];
  let winnerSide = null;
  winners.forEach((side, index) => {
    if (winnerSide) throw new TypeError("No frames may be recorded after a side reaches the Race-to target.");
    if (index >= maximumFrames) throw new TypeError("The match exceeds its possible frame count.");
    score[side]++;
    if (score[side] === target) winnerSide = side;
  });
  return Object.freeze({
    raceTo: target,
    maximumFrames,
    framesPlayed: winners.length,
    homeFrames: score[1],
    awayFrames: score[2],
    winnerSide,
    matchComplete: winnerSide !== null,
    nextFrameNumber: winnerSide ? null : winners.length + 1
  });
}

/** Compact Match Centre progress built only from saved race settings and frame rows. */
export function frameProgressSummary(match, frames = []) {
  const raceTo = Number.isSafeInteger(match?.raceTo) && match.raceTo > 0 && match.raceTo <= MAX_RACE_TO
    ? match.raceTo
    : null;
  const savedTotal = Number.isSafeInteger(match?.framesTotal) && match.framesTotal > 0
    ? match.framesTotal
    : 0;
  const totalFrames = savedTotal || frames.length || (raceTo ? (2 * raceTo) - 1 : 0);
  const completed = frames.filter((frame) => frame?.status === "completed");
  const currentFrame = match?.status === "in_progress"
    ? frames.find((frame) => frame?.status !== "completed") || null
    : null;

  let label = "Progress unavailable";
  if (currentFrame && Number.isSafeInteger(currentFrame.number) && currentFrame.number > 0) {
    label = raceTo
      ? `Frame ${currentFrame.number} of ${totalFrames || "?"} · Race to ${raceTo}`
      : `Frame ${currentFrame.number}`;
  } else if (match?.status === "scheduled") {
    label = raceTo ? `Race to ${raceTo} · Not started` : "Not started";
  } else if (match?.status === "completed") {
    const home = Number.isSafeInteger(match.homeScore) ? match.homeScore : 0;
    const away = Number.isSafeInteger(match.awayScore) ? match.awayScore : 0;
    label = raceTo ? `Final · ${home}–${away} · Race to ${raceTo}` : `Final · ${home}–${away}`;
  } else if (completed.length) {
    label = raceTo ? `${completed.length} frames recorded · Race to ${raceTo}` : `${completed.length} frames recorded`;
  }

  return Object.freeze({
    label,
    totalFrames,
    currentFrameNumber: currentFrame?.number ?? null,
    completedFrameNumbers: Object.freeze(completed.map((frame) => frame.number).filter(Number.isSafeInteger))
  });
}

/** Match information shown by the live Match Centre, using only saved match projection fields. */
export function scoreboardMatchInformation(match = {}, frames = []) {
  const typeLabels = Object.freeze({
    team_league: "Team",
    singles_league: "Singles",
    doubles_league: "Doubles",
    tournament_flyer: "Tournament",
    money_match: "Money Match",
    practice: "Practice"
  });
  const raceTo = Number.isSafeInteger(match.raceTo) && match.raceTo > 0 && match.raceTo <= MAX_RACE_TO
    ? `Race to ${match.raceTo}`
    : null;
  const sets = match.setsEnabled === true && Number.isSafeInteger(match.setsToWin) && match.setsToWin > 0
    ? `Sets to ${match.setsToWin}`
    : null;
  const currentFrame = match.status === "in_progress"
    ? frames.find((frame) => frame?.status !== "completed" && Number.isSafeInteger(frame?.number) && frame.number > 0)?.number ?? null
    : null;
  const frame = currentFrame ? `Frame ${currentFrame}`
    : match.status === "scheduled" ? "Not started"
      : match.status === "completed" ? "Final"
        : null;
  const breakingSide = [1, 2].includes(match.breakingSide)
    ? match.breakingSide
    : deriveCurrentBreakingSide(match, frames);

  return Object.freeze({
    gameType: typeLabels[match.type] || "Match",
    raceTo,
    sets,
    frame,
    breakingSide
  });
}

/** Format a frame duration only when the API marks the saved timestamp interval as recorded. */
export function formatRecordedFrameDuration(frame) {
  if (frame?.timingStatus !== "recorded" || !Number.isFinite(frame.durationMilliseconds) || frame.durationMilliseconds < 0) {
    return null;
  }
  const seconds = Math.floor(frame.durationMilliseconds / 1000);
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const remainder = seconds % 60;
  return [hours, minutes, remainder].map((part) => String(part).padStart(2, "0")).join(":");
}

/** Pure Race-to-Sets calculation using one uniform first-to-N frame target per set. */
export function calculateRaceToSets({ setsToWin, framesToWin, results = [] }) {
  const setTarget = positiveInteger(setsToWin, "Sets-to target", MAX_MATCH_POSSIBLE_FRAMES);
  const frameTarget = positiveInteger(framesToWin, "Frames-to target", MAX_RACE_TO);
  // A first-to-N sets match can require up to 2N-1 sets when the sides split
  // the sets before the decider. Each first-to-M frame set can itself require
  // up to 2M-1 frames. Using only N sets rejected valid deciding matches.
  const maximumFrames = (2 * setTarget - 1) * (2 * frameTarget - 1);
  if (!Number.isSafeInteger(maximumFrames) || maximumFrames > MAX_MATCH_POSSIBLE_FRAMES) {
    throw new TypeError("The combined Race-to-Sets configuration exceeds 500 possible frames per match.");
  }
  const winners = validatedResults(results);
  const setScores = [0, 0, 0];
  const frameScores = [0, 0, 0];
  const history = [];
  let winnerSide = null;
  for (const [index, side] of winners.entries()) {
    if (winnerSide) throw new TypeError("No frames may be recorded after a side reaches the sets target.");
    if (index >= maximumFrames) throw new TypeError("The match exceeds its possible frame count.");
    frameScores[side]++;
    const setWon = frameScores[side] === frameTarget;
    if (setWon) setScores[side]++;
    const setNumber = setScores[1] + setScores[2] + (setWon ? 0 : 1);
    const frameScoreAtCompletion = { home: frameScores[1], away: frameScores[2] };
    if (setWon) {
      frameScores[1] = 0;
      frameScores[2] = 0;
      if (setScores[side] === setTarget) winnerSide = side;
    }
    history.push(Object.freeze({
      frameNumber: index + 1,
      setNumber,
      winnerSide: side,
      setWon,
      setScore: { home: setScores[1], away: setScores[2] },
      frameScoreAtCompletion
    }));
  }
  const matchComplete = winnerSide !== null;
  return Object.freeze({
    setsToWin: setTarget,
    framesToWin: frameTarget,
    maximumFrames,
    framesPlayed: winners.length,
    homeSets: setScores[1],
    awaySets: setScores[2],
    currentSetHomeFrames: matchComplete ? history.at(-1)?.frameScoreAtCompletion.home ?? 0 : frameScores[1],
    currentSetAwayFrames: matchComplete ? history.at(-1)?.frameScoreAtCompletion.away ?? 0 : frameScores[2],
    winnerSide,
    matchComplete,
    nextFrameNumber: matchComplete ? null : winners.length + 1,
    history
  });
}

/**
 * Derive the current breaker only from an explicitly saved opening side,
 * explicit set/race configuration and a complete contiguous played-frame
 * prefix. Missing or non-played history returns null rather than guessing.
 */
export function deriveCurrentBreakingSide(match = {}, frames = []) {
  if (match?.status !== "in_progress" || !Array.isArray(frames) || frames.length === 0 ||
      ![1, 2].includes(match.openingBreakerSide) ||
      (match.setsEnabled !== true && match.setsEnabled !== false)) return null;

  if (match.setsEnabled === false &&
      (!Number.isSafeInteger(match.raceTo) || match.raceTo < 1 || match.raceTo > MAX_RACE_TO)) return null;

  const ordered = [...frames].sort((left, right) => Number(left?.number) - Number(right?.number));
  if (ordered.length > MAX_MATCH_POSSIBLE_FRAMES) return null;
  const completedResults = [];
  let currentFrame = null;

  for (const [index, frame] of ordered.entries()) {
    if (!Number.isSafeInteger(frame?.number) || frame.number !== index + 1) return null;
    if (!currentFrame && frame.status === "completed") {
      const outcome = frame.outcome ?? frame.outcomeType ?? frame.outcome_type;
      if (outcome !== "played" || ![1, 2].includes(frame.winnerSide)) return null;
      completedResults.push({ winnerSide: frame.winnerSide, outcome: "played" });
      continue;
    }
    if (!currentFrame) {
      if (!["scheduled", "pending", "in_progress"].includes(frame.status)) return null;
      currentFrame = frame;
      continue;
    }
    // A completed frame after a gap, or a second active frame, is ambiguous.
    if (frame.status === "completed" || frame.status === "in_progress" ||
        !["scheduled", "pending"].includes(frame.status)) return null;
  }

  if (!currentFrame) return null;

  let setNumber = 1;
  let frameWithinSet = currentFrame.number;
  if (match.setsEnabled === true) {
    let setProgress;
    try {
      setProgress = calculateRaceToSets({
        setsToWin: match.setsToWin,
        framesToWin: match.framesToWin,
        results: completedResults
      });
    } catch {
      return null;
    }
    if (setProgress.matchComplete) return null;
    const lastFrame = setProgress.history.at(-1);
    if (lastFrame) {
      setNumber = lastFrame.setWon ? lastFrame.setNumber + 1 : lastFrame.setNumber;
      frameWithinSet = lastFrame.setWon
        ? 1
        : lastFrame.frameScoreAtCompletion.home + lastFrame.frameScoreAtCompletion.away + 1;
    }
  } else {
    let raceProgress;
    try {
      raceProgress = calculateRaceToFrames(match.raceTo, completedResults);
    } catch {
      return null;
    }
    if (raceProgress.matchComplete) return null;
  }

  const setOpeningSide = setNumber % 2 === 1
    ? match.openingBreakerSide
    : 3 - match.openingBreakerSide;
  return frameWithinSet % 2 === 1 ? setOpeningSide : 3 - setOpeningSide;
}

/** Domain validation for the future single-event OVC model. This does not enable API persistence. */
export function buildFrameAchievementRecord({ type = "none", side, creditedPlayerId = null, players = [], counterDishQualified = false }) {
  if (![1, 2].includes(Number(side))) throw new TypeError("A frame winner side is required.");
  if (typeof counterDishQualified !== "boolean") throw new TypeError("Counter Dish qualification must be explicit.");
  if (!DOMAIN_ACHIEVEMENT_TYPES.has(type) && type !== "none") throw new TypeError("The frame achievement type is unsupported.");
  const resolvedType = type === "one_visit_clearance" && counterDishQualified ? "counter_dish" : type;
  if (resolvedType === "none") return null;
  const candidates = players.filter((player) => Number(player.side) === Number(side) && player.userId && !player.isBye);
  const selectedPlayerId = creditedPlayerId || (candidates.length === 1 ? candidates[0].userId : null);
  if (!selectedPlayerId || !candidates.some((player) => player.userId === selectedPlayerId)) {
    throw new TypeError("Choose an eligible player on the winning side for this achievement.");
  }
  return Object.freeze({ type: resolvedType, userId: selectedPlayerId });
}

export function scoreboardVariant(matchType) {
  return ({
    team_league: "team",
    doubles_league: "doubles",
    money_match: "money",
    practice: "practice",
    singles_league: "singles",
    tournament_flyer: "competition"
  })[matchType] || "competition";
}

/** Return the available fullscreen action for a scoreboard element and browser document. */
export function scoreboardFullscreenAction(target, documentRef) {
  if (!target || !documentRef || documentRef.fullscreenEnabled === false ||
      typeof target.requestFullscreen !== "function") return null;
  if (documentRef.fullscreenElement === target) {
    return typeof documentRef.exitFullscreen === "function" ? "exit" : null;
  }
  return "enter";
}

/** Toggle only the requested scoreboard element; this never changes match state or persistence. */
export async function toggleScoreboardFullscreen(target, documentRef = globalThis.document) {
  const action = scoreboardFullscreenAction(target, documentRef);
  if (!action) throw new TypeError("Full-screen display is unavailable in this browser.");
  if (action === "exit") await documentRef.exitFullscreen();
  else await target.requestFullscreen();
  return action;
}

export function configuredTimerMode(match) {
  if (match?.timerEnabled !== true) return null;
  return ["count_up", "countdown"].includes(match.timerMode) ? match.timerMode : null;
}

export function formatConfiguredTimer(match, now = Date.now(), serverOffsetMs = 0) {
  const mode = configuredTimerMode(match);
  const start = Date.parse(match?.startedAt || "");
  if (!mode || !Number.isFinite(start)) return null;
  const completed = match.completedAt ? Date.parse(match.completedAt) : null;
  const end = Number.isFinite(completed) ? completed : now + serverOffsetMs;
  let seconds = Math.max(0, Math.floor((end - start) / 1000));
  if (mode === "countdown") {
    const duration = Number(match.timerDurationSeconds);
    if (!Number.isSafeInteger(duration) || duration <= 0) return null;
    seconds = Math.max(0, duration - seconds);
  }
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const remainder = seconds % 60;
  return [hours, minutes, remainder].map((part) => String(part).padStart(2, "0")).join(":");
}

/** Format elapsed time only from the Match Engine's persisted start/end timestamps. */
export function formatElapsedMatchTime(match, now = Date.now(), serverOffsetMs = 0) {
  const start = Date.parse(match?.startedAt || "");
  if (!Number.isFinite(start)) return null;
  const completed = match?.completedAt ? Date.parse(match.completedAt) : NaN;
  if (!Number.isFinite(completed) && !["in_progress", "live"].includes(match?.status)) return null;
  const clockNow = Number.isFinite(now) ? now : Date.now();
  const offset = Number.isFinite(serverOffsetMs) ? serverOffsetMs : 0;
  const end = Number.isFinite(completed) ? completed : clockNow + offset;
  const seconds = Math.max(0, Math.floor((end - start) / 1000));
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const remainder = seconds % 60;
  return [hours, minutes, remainder].map((part) => String(part).padStart(2, "0")).join(":");
}

/** Format the active frame clock from its saved match/previous-frame boundary. */
export function formatCurrentFrameElapsedTime(match, frames = [], now = Date.now(), serverOffsetMs = 0) {
  if (!["in_progress", "live"].includes(match?.status) || !Array.isArray(frames)) return null;
  const current = frames.find((frame) => frame && ["scheduled", "in_progress"].includes(frame.status)
    && Number.isSafeInteger(frame.number) && frame.number > 0);
  if (!current) return null;

  let startValue;
  if (current.number === 1) {
    startValue = match.startedAt;
  } else {
    const previous = frames.find((frame) => frame?.number === current.number - 1 && frame.status === "completed");
    startValue = previous?.completedAt;
  }
  const start = Date.parse(startValue || "");
  const clockNow = Number.isFinite(now) ? now : NaN;
  const offset = Number.isFinite(serverOffsetMs) ? serverOffsetMs : NaN;
  if (!Number.isFinite(start) || !Number.isFinite(clockNow) || !Number.isFinite(offset)) return null;
  const seconds = Math.max(0, Math.floor((clockNow + offset - start) / 1000));
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const remainder = seconds % 60;
  return [hours, minutes, remainder].map((part) => String(part).padStart(2, "0")).join(":");
}

/** Return only an explicitly configured set score marked as persisted by the server projection. */
export function persistedSetScore(match) {
  if (match?.setsEnabled !== true || match?.setScore?.persisted !== true) return null;
  const home = match.setScore.home;
  const away = match.setScore.away;
  if (!Number.isSafeInteger(home) || home < 0 || !Number.isSafeInteger(away) || away < 0) return null;
  return Object.freeze({ home, away });
}

/** Build a small, explicit-share summary from an authorized saved match projection. */
export function formatMatchStatisticsShareText(match, frames = []) {
  if (!match || typeof match !== "object" || match.status !== "completed" ||
      match.testOnly === true || match.eventMode === "shadow_test" ||
      (match.type === "tournament_flyer" && match.eventMode !== "official")) return null;
  const safeName = (value) => typeof value === "string"
    ? value.replace(/[\u0000-\u001f\u007f]/gu, " ").trim().slice(0, 80)
    : "";
  const home = safeName(match.homeSideName || match.homeTeam);
  const away = safeName(match.awaySideName || match.awayTeam);
  const homeScore = match.homeScore;
  const awayScore = match.awayScore;
  if (!home || !away || !Number.isSafeInteger(homeScore) || homeScore < 0 ||
      !Number.isSafeInteger(awayScore) || awayScore < 0) return null;

  const lines = ["BREAK DISH · Match statistics", scoreboardMatchInformation(match).gameType,
    `${home} ${homeScore}–${awayScore} ${away}`];
  const winner = Number(match.winnerSide);
  lines.push([1, 2].includes(winner) ? `Winner: ${winner === 1 ? home : away}` : "No match winner recorded.");
  const savedFrames = Array.isArray(frames) ? frames : [];
  const playedFrames = savedFrames.filter((frame) => frame?.status === "completed" && frame?.outcome === "played");
  if (playedFrames.length) lines.push(`Frames played: ${playedFrames.length}`);
  const sets = persistedSetScore(match);
  if (sets) lines.push(`Sets: ${sets.home}–${sets.away}`);
  for (const side of [1, 2]) {
    const achievements = sideAchievementCounts(playedFrames, side);
    const dishes = achievements.reduce((total, player) => total + player.dishes, 0);
    const counterDishes = achievements.reduce((total, player) => total + player.counterDishes, 0);
    const oneVisitClearances = achievements.reduce((total, player) => total + player.oneVisitClearances, 0);
    if (dishes || counterDishes || oneVisitClearances) {
      lines.push(`${side === 1 ? home : away} · Dish ${dishes} · Counter Dish ${counterDishes} · One Visit Clearance ${oneVisitClearances}`);
    }
  }
  return lines.join("\n");
}

/** Explain recovery only after the API has returned its authoritative persisted match status. */
export function authoritativeRecoveryStatusMessage(status) {
  switch (status) {
    case "in_progress":
    case "live":
      return "The latest saved match state was loaded from the server. Review the frame history before continuing.";
    case "awaiting_confirmation":
      return "The saved result is awaiting confirmation. Scoring is closed while confirmation is pending.";
    case "disputed":
      return "The saved match is disputed. Scoring is closed while an authorised review is pending.";
    case "completed":
      return "This match is complete and cannot be reopened for scoring.";
    case "cancelled":
      return "This match was cancelled and cannot be reopened for scoring.";
    case "scheduled":
      return "The saved match has not started. Use the authorised Start Match action when available.";
    default:
      return "The saved match state was loaded from the server. Check the match status before taking action.";
  }
}

export function requiredPlayerSlots(frameType) {
  return frameType === "singles" ? 1 : frameType === "doubles" ? 2 : 0;
}

export function hasCompleteFrameSelections(frame, { allowBye = true } = {}) {
  const slots = requiredPlayerSlots(frame?.type);
  if (!slots) return false;
  const bySide = [1, 2].map((side) => (frame.players || []).filter((player) => Number(player.side) === side));
  if (bySide.some((players) => players.length !== slots)) return false;
  if (bySide.some((players) => players.some((player) => player.isBye))) {
    return allowBye
      && bySide.every((players) => players.every((player) => player.isBye || Boolean(player.userId)))
      && bySide.some((players) => players.every((player) => player.isBye));
  }
  const ids = bySide.flatMap((players) => players.map((player) => player.userId));
  return ids.every(Boolean) && new Set(ids).size === ids.length;
}

export function buildFrameResultPayload({ side, achievement = "none", creditedPlayerId = null, players = [], oneVisitClearanceEnabled = false }) {
  if (![1, 2].includes(Number(side))) throw new TypeError("A frame winner side is required.");
  if (achievement !== "none" && !ACHIEVEMENT_TYPES.has(achievement)) {
    throw new TypeError("This achievement is not supported by the authoritative match service.");
  }
  if (achievement === "one_visit_clearance" && oneVisitClearanceEnabled !== true) {
    throw new TypeError("One-Visit Clearance is not enabled for this match.");
  }
  if (achievement === "none") {
    return { outcome: "played", winnerSide: Number(side), dishEvent: null, dishPlayerId: null };
  }
  const candidates = players.filter((player) => Number(player.side) === Number(side) && player.userId && !player.isBye);
  const selectedPlayerId = creditedPlayerId || (candidates.length === 1 ? candidates[0].userId : null);
  if (!selectedPlayerId || !candidates.some((player) => player.userId === selectedPlayerId)) {
    throw new TypeError("Choose an eligible player on the winning side for this achievement.");
  }
  return {
    outcome: "played",
    winnerSide: Number(side),
    dishEvent: achievement,
    dishPlayerId: selectedPlayerId
  };
}

export function createSingleFlightFrameSubmitter(submit) {
  if (typeof submit !== "function") throw new TypeError("A frame-result submit action is required.");
  let inFlight = false;
  return async (payload) => {
    if (inFlight) return Object.freeze({ started: false, value: false });
    inFlight = true;
    try {
      return Object.freeze({ started: true, value: await submit(payload) });
    } finally {
      inFlight = false;
    }
  };
}

export function formatMoneyMatchAmount(amount, locale = "en-GB") {
  if (amount === null || amount === undefined || amount === "") return null;
  const value = Number(amount);
  if (!Number.isFinite(value) || value <= 0 || value > 1_000_000) return null;
  return new Intl.NumberFormat(locale, { style: "currency", currency: "GBP", minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(value);
}

export function sideAchievementCounts(frames, side) {
  const players = new Map();
  for (const frame of frames || []) {
    for (const player of frame.players || []) {
      if (Number(player.side) !== Number(side) || !player.userId || player.isBye) continue;
      if (!players.has(player.userId)) players.set(player.userId, {
        userId: player.userId,
        name: player.name || "Registered player",
        dishes: 0,
        counterDishes: 0,
        oneVisitClearances: 0
      });
    }
  }
  for (const frame of frames || []) {
    const event = frame.event;
    if (!event?.userId || !players.has(event.userId)) continue;
    const player = players.get(event.userId);
    if (event.type === "dish") player.dishes++;
    if (event.type === "counter_dish") player.counterDishes++;
    if (event.type === "one_visit_clearance") player.oneVisitClearances++;
  }
  return [...players.values()].sort((left, right) => left.name.localeCompare(right.name));
}
