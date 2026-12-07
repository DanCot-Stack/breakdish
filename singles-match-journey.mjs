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

export const PLAYER_ACCOUNT_TABS = Object.freeze([
  "overview", "info", "membership", "statistics", "history", "head-to-head", "practice",
  "achievements", "events", "league", "tournament", "venue", "settings", "privacy"
]);

const PLAYER_ACCOUNT_TAB_ALIASES = Object.freeze({
  "player-info": "info",
  "my-membership": "membership",
  "player-statistics": "statistics",
  "match-history": "history",
  "headtohead": "head-to-head",
  "practice-matches": "practice",
  "my-flyers": "events",
  "flyers": "events",
  "my-flyers-competitions": "events",
  "my-flyers-and-competitions": "events",
  "league-stats": "league",
  "tournament-stats": "tournament",
  "venue-stats": "venue",
  "account-settings": "settings",
  "privacy-security": "privacy",
  "privacy-and-security": "privacy"
});

export function requestedPlayerStatisticsTab(search = "") {
  const params = search instanceof URLSearchParams ? search : new URLSearchParams(search);
  const rawTab = (params.get("tab") || "overview").trim().toLowerCase().replace(/[\s_]+/g, "-");
  const tab = PLAYER_ACCOUNT_TAB_ALIASES[rawTab] || rawTab;
  return PLAYER_ACCOUNT_TABS.includes(tab) ? tab : "overview";
}
