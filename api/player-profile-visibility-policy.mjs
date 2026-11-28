const statisticKeys = [
  "matchesPlayed", "matchesWon", "matchesLost", "framesPlayed", "framesWon", "framesLost",
  "dishes", "counterDishes", "winPercentage", "competitiveWinPercentage", "practiceWinPercentage"
];

function text(value, maximum = 500) {
  if (typeof value !== "string") return undefined;
  const result = value.trim();
  return result && result.length <= maximum ? result : undefined;
}

function stats(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const result = {};
  for (const key of statisticKeys) {
    const candidate = value[key];
    const percentage = key.toLowerCase().includes("percentage");
    const valid = typeof candidate === "number" && Number.isFinite(candidate) && candidate >= 0 &&
      (percentage ? candidate <= 100 : Number.isSafeInteger(candidate));
    if (valid) result[key] = candidate;
  }
  return Object.keys(result).length ? result : undefined;
}

function publicImagePath(value) {
  if (typeof value !== "string" || !value.startsWith("/") || value.startsWith("//") ||
      /[\\?#\u0000-\u001f]/.test(value) || value.split("/").includes("..")) return undefined;
  if (!value.startsWith("/assets/players/") && !value.startsWith("/uploads/player-profiles/")) return undefined;
  return value;
}

function achievements(value) {
  if (!Array.isArray(value)) return undefined;
  const result = value.flatMap((item) => {
    if (!item || typeof item !== "object") return [];
    const name = text(item.name, 100);
    if (!name) return [];
    const description = text(item.description, 240);
    const earnedAt = text(item.earnedAt, 40);
    return [{ name, ...(description ? { description } : {}), ...(earnedAt ? { earnedAt } : {}) }];
  });
  return result.length ? result : undefined;
}

function headToHead(value) {
  if (!Array.isArray(value)) return undefined;
  const result = value.flatMap((item) => {
    if (!item || typeof item !== "object") return [];
    const opponentDisplayName = text(item.opponentDisplayName, 80);
    const record = stats(item);
    return opponentDisplayName && record ? [{ opponentDisplayName, ...record }] : [];
  });
  return result.length ? result : undefined;
}

function publishedResults(value) {
  if (!Array.isArray(value)) return undefined;
  const publicCompetitiveCategories = new Set([
    "singles_league", "doubles_league", "team_league", "tournament_flyer", "money_match", "casual_singles"
  ]);
  const result = value.flatMap((item) => {
    if (!item || typeof item !== "object" || item.published !== true || item.status !== "completed" ||
        !publicCompetitiveCategories.has(item.category) || item.opponentType !== "registered") return [];
    const record = {};
    const playedAt = text(item.playedAt, 40);
    const competitionName = text(item.competitionName, 120);
    const opponentDisplayName = text(item.opponentDisplayName, 80);
    if (playedAt) record.playedAt = playedAt;
    if (competitionName) record.competitionName = competitionName;
    if (opponentDisplayName) record.opponentDisplayName = opponentDisplayName;
    if (Number.isInteger(item.framesWon) && item.framesWon >= 0) record.framesWon = item.framesWon;
    if (Number.isInteger(item.framesLost) && item.framesLost >= 0) record.framesLost = item.framesLost;
    return Object.keys(record).length ? [record] : [];
  });
  return result.length ? result : undefined;
}

function practiceRecords(value) {
  if (!Array.isArray(value)) return undefined;
  const result = value.flatMap((item) => {
    if (!item || typeof item !== "object" || item.status !== "completed" || item.opponentType !== "registered") return [];
    const record = {};
    const playedAt = text(item.playedAt, 40);
    if (playedAt) record.playedAt = playedAt;
    if (Number.isInteger(item.framesWon) && item.framesWon >= 0) record.framesWon = item.framesWon;
    if (Number.isInteger(item.framesLost) && item.framesLost >= 0) record.framesLost = item.framesLost;
    return Object.keys(record).length ? [record] : [];
  });
  return result.length ? result : undefined;
}

/**
 * Builds a strict public-profile allowlist. This is a policy helper only: callers
 * must still prove the profile identity and load the review/preferences flags
 * from trusted persisted data. No public endpoint uses it until that schema and
 * the legacy-data review are implemented.
 */
export function projectPublicPlayerProfile({ profile, competitive, practice, publication } = {}) {
  const reviewReady = publication?.noticeAccepted === true &&
    (publication?.legacyDataReviewed === true || publication?.newProfileAfterNotice === true);
  if (!reviewReady || !profile || typeof profile !== "object") return null;

  const displayName = text(profile.displayName, 80);
  if (!displayName) return null;

  const profileImageUrl = publicImagePath(profile.profileImageUrl);
  const output = {
    displayName,
    profileImage: profileImageUrl ? { url: profileImageUrl } : { useDefaultAvatar: true }
  };

  const biography = text(profile.biography, 500);
  const town = text(profile.town, 120);
  if (publication.biographyPublic !== false && biography) output.biography = biography;
  if (publication.townPublic !== false && town) output.town = town;
  if (publication.homeVenuePublic === true) {
    const homeVenue = text(profile.homeVenue, 120);
    if (homeVenue) output.homeVenue = homeVenue;
  }

  const competitiveOutput = {};
  const competitiveStatistics = stats(competitive?.statistics);
  const competitiveAchievements = achievements(competitive?.achievements);
  const competitiveHeadToHead = headToHead(competitive?.headToHead);
  const results = publishedResults(competitive?.results);
  if (competitiveStatistics) competitiveOutput.statistics = competitiveStatistics;
  if (competitiveAchievements) competitiveOutput.achievements = competitiveAchievements;
  if (competitiveHeadToHead) competitiveOutput.headToHead = competitiveHeadToHead;
  if (results) competitiveOutput.publishedResults = results;
  if (Object.keys(competitiveOutput).length) output.competitive = competitiveOutput;

  if (publication.practicePublic === true) {
    const practiceOutput = {};
    const practiceStatistics = stats(practice?.statistics);
    const practiceHeadToHead = headToHead(practice?.headToHead);
    const history = practiceRecords(practice?.history);
    if (practiceStatistics) practiceOutput.statistics = practiceStatistics;
    if (practiceHeadToHead) practiceOutput.headToHead = practiceHeadToHead;
    if (history) practiceOutput.history = history;
    if (Object.keys(practiceOutput).length) output.practice = practiceOutput;
  }

  return output;
}
