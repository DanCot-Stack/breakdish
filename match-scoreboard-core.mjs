const ACHIEVEMENT_TYPES = new Set(["dish", "counter_dish"]);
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
  const breakingSide = [1, 2].includes(match.breakingSide) ? match.breakingSide : null;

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
  const maximumFrames = setTarget * (2 * frameTarget - 1);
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

/** Return only an explicitly configured set score marked as persisted by the server projection. */
export function persistedSetScore(match) {
  if (match?.setsEnabled !== true || match?.setScore?.persisted !== true) return null;
  const home = match.setScore.home;
  const away = match.setScore.away;
  if (!Number.isSafeInteger(home) || home < 0 || !Number.isSafeInteger(away) || away < 0) return null;
  return Object.freeze({ home, away });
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

export function buildFrameResultPayload({ side, achievement = "none", creditedPlayerId = null, players = [] }) {
  if (![1, 2].includes(Number(side))) throw new TypeError("A frame winner side is required.");
  if (achievement !== "none" && !ACHIEVEMENT_TYPES.has(achievement)) {
    throw new TypeError("This achievement is not supported by the authoritative match service.");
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
