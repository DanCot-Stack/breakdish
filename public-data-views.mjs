const COMPETITION_TYPES = Object.freeze({
  team_league: "Team League",
  singles_league: "Singles League",
  doubles_league: "Doubles League"
});

const PLAYER_FORMATS = Object.freeze([
  ["singles_league", "Singles League"],
  ["doubles_league", "Doubles League"],
  ["team_league", "Team League"],
  ["tournament_flyer", "Tournament/Flyer"]
]);

const COMPETITIVE_METRICS = Object.freeze([
  ["matchesPlayed", "Matches played"],
  ["matchesWon", "Match wins (weighted)"],
  ["matchesDrawn", "Matches drawn"],
  ["matchesLost", "Match losses (weighted)"],
  ["framesPlayed", "Frames played"],
  ["framesWon", "Frames won"],
  ["framesLost", "Frames lost"],
  ["frameWinPercentage", "Frame win %"],
  ["dishes", "Dishes"],
  ["counterDishes", "Counter Dishes"],
  ["oneVisitClearances", "One-Visit Clearances"],
  ["whiteWashes", "White Washes"]
]);

const PRACTICE_HEAD_TO_HEAD_METRICS = Object.freeze([
  ["matchesPlayed", "Matches played"],
  ["matchesWon", "Match wins (weighted)"],
  ["matchesDrawn", "Matches drawn"],
  ["matchesLost", "Match losses (weighted)"],
  ["matchWinPercentage", "Match win %"],
  ["framesPlayed", "Frames played"],
  ["framesWon", "Frames won"],
  ["framesLost", "Frames lost"],
  ["frameDifference", "Frame difference"],
  ["frameWinPercentage", "Frame win %"],
  ["dishes", "Dishes"],
  ["counterDishes", "Counter Dishes"],
  ["oneVisitClearances", "One-Visit Clearances"]
]);

const COMPETITIVE_HEAD_TO_HEAD_METRICS = Object.freeze([
  ["matchesPlayed", "Matches played"],
  ["matchesWon", "Match wins"],
  ["matchesDrawn", "Matches drawn"],
  ["matchesLost", "Match losses"],
  ["matchWinPercentage", "Match win %"],
  ["framesPlayed", "Frames played"],
  ["framesWon", "Frames won"],
  ["framesLost", "Frames lost"],
  ["frameDifference", "Frame difference"],
  ["frameWinPercentage", "Frame win %"],
  ["dishes", "Dishes"],
  ["counterDishes", "Counter Dishes"],
  ["oneVisitClearances", "One-Visit Clearances"]
]);

const COMPETITIVE_DOUBLES_HEAD_TO_HEAD_METRICS = Object.freeze([
  ["matchesPlayed", "Actual matches played"],
  ["matchesWon", "Weighted match wins (0.5 each)"],
  ["matchesWonActual", "Actual matches won"],
  ["matchesDrawn", "Matches drawn"],
  ["matchesLost", "Weighted match losses (0.5 each)"],
  ["matchesLostActual", "Actual matches lost"],
  ["matchWinPercentage", "Actual match win %"],
  ["framesPlayed", "Frames played"],
  ["framesWon", "Frames won"],
  ["framesLost", "Frames lost"],
  ["frameDifference", "Frame difference"],
  ["frameWinPercentage", "Frame win %"],
  ["dishes", "Dishes"],
  ["counterDishes", "Counter Dishes"],
  ["oneVisitClearances", "One-Visit Clearances"]
]);

function safeCount(value) {
  if (!Number.isSafeInteger(value) || value < 0) throw new TypeError("A statistics count is invalid.");
  return value;
}

function safeWeightedMatchResult(value) {
  if (!Number.isFinite(value) || value < 0 || !Number.isSafeInteger(value * 2)) {
    throw new TypeError("A weighted match result is invalid.");
  }
  return value;
}

export function formatStatistic(value, key = "") {
  if (value == null) return "—";
  if (key.toLowerCase().includes("percentage")) {
    return Number.isFinite(Number(value)) ? `${Number(value).toFixed(2)}%` : "—";
  }
  if (key === "matchesWon" || key === "matchesLost") {
    return safeWeightedMatchResult(value).toLocaleString("en-GB", { maximumFractionDigits: 1 });
  }
  return safeCount(value).toLocaleString("en-GB");
}

export function buildStandingsTableModel(response, competitionType) {
  if (!Object.hasOwn(COMPETITION_TYPES, competitionType)) {
    throw new TypeError("Choose a supported standings format.");
  }
  if (!response || typeof response !== "object" || Array.isArray(response)) {
    throw new TypeError("The published standings response is invalid.");
  }
  if (response.available === false) {
    return { available: false, title: COMPETITION_TYPES[competitionType], rows: [] };
  }
  if (response.available !== true || !Array.isArray(response.standings)) {
    throw new TypeError("The published standings response is incomplete.");
  }

  const rows = response.standings.map((row) => {
    if (!row || typeof row !== "object" || !Number.isSafeInteger(row.position) ||
        typeof row.name !== "string" || !row.name.trim()) {
      throw new TypeError("A published standings row is incomplete.");
    }
    const counts = ["matchesPlayed", "matchesWon", "matchesDrawn", "matchesLost", "framesWon", "framesLost", "points"];
    counts.forEach((key) => safeCount(row[key]));
    if (!Number.isSafeInteger(row.frameDifference)) throw new TypeError("A published frame difference is invalid.");
    return {
      position: row.position,
      name: row.name,
      matchesPlayed: row.matchesPlayed,
      matchesWon: row.matchesWon,
      matchesDrawn: row.matchesDrawn,
      matchesLost: row.matchesLost,
      framesWon: row.framesWon,
      framesLost: row.framesLost,
      frameDifference: row.frameDifference,
      points: safeCount(row.points)
    };
  });
  return { available: true, title: COMPETITION_TYPES[competitionType], rows };
}

export function buildStandingsLeaderboards(model, competitionType) {
  if (!model || model.available !== true || !Array.isArray(model.rows)) {
    throw new TypeError("Published standings are required before leaderboards can be calculated.");
  }
  const definitions = [
    { key: "topPlayers", title: "Top 3 Players", available: competitionType === "singles_league",
      rows: competitionType === "singles_league" ? model.rows.slice(0, 3) : [], reason: "Requires a published Singles League ranking." },
    { key: "mostDishes", title: "Most Dishes", available: false, rows: [], reason: "Dish totals are not part of the published standings response." },
    { key: "mostCounterDishes", title: "Most Counter Dishes", available: false, rows: [], reason: "Counter Dish totals are not part of the published standings response." },
    { key: "mostOneVisitClearances", title: "Most One-Visit Clearances", available: false, rows: [], reason: "One-Visit Clearances are not recorded by the current database/API." },
    { key: "topFrameDifference", title: "Top Frame Difference", available: true, rows: [...model.rows].sort((a, b) => b.frameDifference - a.frameDifference || a.position - b.position), reason: "Derived from the published table." },
    { key: "mostFramesWon", title: "Most Frames Won", available: true, rows: [...model.rows].sort((a, b) => b.framesWon - a.framesWon || a.position - b.position), reason: "Derived from the published table." },
    { key: "bestForm", title: "Best Form", available: false, rows: [], reason: "Recent-form records are not included in the published standings response." },
    { key: "fewestFramesAgainst", title: "Fewest Frames Against", available: true, rows: [...model.rows].sort((a, b) => a.framesLost - b.framesLost || a.position - b.position), reason: "Derived from the published table." }
  ];
  return definitions.map((item) => Object.freeze({ ...item, rows: item.rows.map((row) => ({
    position: row.position,
    name: row.name,
    framesWon: row.framesWon,
    framesLost: row.framesLost,
    frameDifference: row.frameDifference,
    points: row.points
  })) }));
}

export function buildPlayerStatisticsModel(statistics) {
  if (!statistics || typeof statistics !== "object" || !statistics.competitive || !statistics.practice) {
    throw new TypeError("The personal statistics response is incomplete.");
  }
  const oneVisitClearanceAvailable = statistics.capability?.oneVisitClearances === "persisted_from_played_frames";
  const makeMetrics = (row, definitions = COMPETITIVE_METRICS) => definitions.map(([key, label]) => ({
    key,
    label,
    value: formatStatistic(key === "oneVisitClearances" && !oneVisitClearanceAvailable
      ? null : row?.[key] === undefined ? null : row[key], key)
  }));
  const formats = PLAYER_FORMATS.map(([key, label]) => ({
    key,
    label,
    metrics: makeMetrics(statistics.byFormat?.[key] || {})
  }));
  const teamContributions = Array.isArray(statistics.team?.playerContributions)
    ? statistics.team.playerContributions.map((row) => ({
      teamName: String(row.teamName || "Team"),
      seasonName: String(row.seasonName || "Season"),
      leagueName: String(row.leagueName || "League"),
      metrics: makeMetrics(row)
    })) : [];
  const teamOverallResults = Array.isArray(statistics.team?.overallResults)
    ? statistics.team.overallResults.map((row) => ({
      teamName: String(row.teamName || "Team"),
      seasonName: String(row.seasonName || "Season"),
      leagueName: String(row.leagueName || "League"),
      metrics: makeMetrics({ ...row, framesPlayed: row.framesCredited }, COMPETITIVE_METRICS)
        .map((metric) => metric.key === "framesPlayed" ? { ...metric, label: "Frames credited to team" } : metric)
    })) : [];
  const doublesPartnerships = Array.isArray(statistics.doublesPartnerships)
    ? statistics.doublesPartnerships.map((row) => ({
      partnerName: String(row.partnerName || "Registered partner"),
      seasonName: String(row.seasonName || "Season"),
      leagueName: String(row.leagueName || "League"),
      metrics: makeMetrics(row)
    })) : [];
  const practiceHeadToHead = Array.isArray(statistics.practiceHeadToHead)
    ? statistics.practiceHeadToHead.map((row) => ({
      opponentName: String(row.opponentName || "Practice player"),
      metrics: makeMetrics(row, PRACTICE_HEAD_TO_HEAD_METRICS)
    })) : [];
  const competitiveHeadToHead = Array.isArray(statistics.competitiveHeadToHead)
    ? statistics.competitiveHeadToHead.map((row) => ({
      opponentName: String(row.opponentName || "Registered player"),
      metrics: makeMetrics(row, COMPETITIVE_HEAD_TO_HEAD_METRICS)
    })) : [];
  const competitiveDoublesHeadToHead = Array.isArray(statistics.competitiveDoublesHeadToHead)
    ? statistics.competitiveDoublesHeadToHead.map((row) => ({
      opponentName: String(row.opponentName || "Registered Doubles partnership"),
      discipline: "Doubles",
      metrics: makeMetrics(row, COMPETITIVE_DOUBLES_HEAD_TO_HEAD_METRICS)
    })) : [];
  const provisionalFlyerMetrics = [
    ["matchesInProgress", "Matches in progress"],
    ["matchesAwaitingConfirmation", "Awaiting Event Admin"],
    ["matchesDisputed", "Under dispute"],
    ["matchesCancelled", "Cancelled with saved activity"],
    ["matchesWithSavedFrames", "Matches with saved frames"],
    ["framesPlayed", "Saved frames"],
    ["framesWon", "Saved frames won"],
    ["framesLost", "Saved frames lost"],
    ["dishes", "Dishes"],
    ["counterDishes", "Counter Dishes"],
    ["oneVisitClearances", "One-Visit Clearances"]
  ].map(([key, label]) => ({
    key,
    label,
    value: formatStatistic(key === "oneVisitClearances" && !oneVisitClearanceAvailable
      ? null : statistics.provisionalFlyer?.[key] === undefined ? null : statistics.provisionalFlyer[key], key)
  }));
  const achievementMetrics = Object.freeze([
    ["dishes", "Dishes"],
    ["counterDishes", "Counter Dishes"],
    ["oneVisitClearances", "One-Visit Clearances"],
    ["whiteWashes", "White Washes"]
  ]);
  const achievements = [
    { category: "Competitive", metrics: makeMetrics(statistics.competitive, achievementMetrics) },
    { category: "Practice", metrics: makeMetrics(statistics.practice, achievementMetrics) }
  ];

  return {
    competitive: makeMetrics(statistics.competitive),
    casualSingles: makeMetrics(statistics.casualSingles),
    formats,
    teamContributions,
    teamOverallResults,
    doublesPartnerships,
    practice: makeMetrics(statistics.practice),
    competitiveHeadToHead,
    competitiveDoublesHeadToHead,
    practiceHeadToHead,
    provisionalFlyer: provisionalFlyerMetrics,
    achievements,
    capabilityNotes: [
      ["schema_not_enabled", "not_recorded"].includes(statistics.capability?.oneVisitClearances)
        ? "One-Visit Clearance totals are unavailable for this match set." : null,
      statistics.capability?.sets === "not_supported"
        ? "Race-to-Sets statistics are not currently supported." : null,
      statistics.capability?.moneyMatchCareerTotals === "awaiting_owner_policy"
        ? "Money Match results are kept outside career totals while their statistics policy is under review." : null,
      "Practice results are shown separately and are not included in competitive career totals.",
      "Casual Singles guest results are shown in their own private section and do not affect official standings, rankings or registered-player head-to-head totals.",
      "Flyer frames remain provisional until Event Admin confirms the result; provisional Flyer activity is excluded from competitive totals.",
      "White Wash totals are derived from current finalized results and may be recalculated after an authorised correction."
    ].filter(Boolean)
  };
}

export function standingsEndpoint(leagueId, seasonId, competitionType) {
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  if (!uuid.test(leagueId || "") || !uuid.test(seasonId || "") || !Object.hasOwn(COMPETITION_TYPES, competitionType)) {
    throw new TypeError("Choose a valid public league, season and standings format.");
  }
  return `/api/leagues/${encodeURIComponent(leagueId)}/seasons/${encodeURIComponent(seasonId)}/standings?format=${encodeURIComponent(competitionType)}`;
}

export const PERSONAL_STATISTICS_ENDPOINT = "/api/me/statistics";
