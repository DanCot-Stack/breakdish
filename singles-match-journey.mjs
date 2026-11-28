const MATCH_TYPES = new Set([
  "team_league",
  "singles_league",
  "doubles_league",
  "tournament_flyer",
  "money_match",
  "practice",
  "casual_singles"
]);
const MATCH_STATUSES = new Set([
  "scheduled",
  "in_progress",
  "awaiting_confirmation",
  "disputed",
  "completed",
  "cancelled"
]);

export function matchListFilters(search = "") {
  const params = search instanceof URLSearchParams ? search : new URLSearchParams(search);
  const type = params.get("type");
  const status = params.get("status");
  return {
    type: MATCH_TYPES.has(type) ? type : null,
    status: MATCH_STATUSES.has(status) ? status : null,
    completedOnly: status === "completed"
  };
}

export function managedSinglesFixtureUrl(leagueId) {
  if (typeof leagueId !== "string" || !leagueId.trim()) return null;
  const params = new URLSearchParams({ id: leagueId.trim(), fixtureType: "singles_league" });
  return `competition.html?${params.toString()}#fixtures`;
}

export function requestedPlayerStatisticsTab(search = "") {
  const params = search instanceof URLSearchParams ? search : new URLSearchParams(search);
  const tab = params.get("tab");
  return ["overview", "history", "practice"].includes(tab) ? tab : "overview";
}
