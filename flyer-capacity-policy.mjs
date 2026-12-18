export const FLYER_CAPACITY = Object.freeze({
  singles: Object.freeze({ entrants: 32, individuals: 32, unit: "players" }),
  doubles: Object.freeze({ entrants: 32, individuals: 64, unit: "pairs" })
});

const eventFormat = (value) => value === "team" ? "teams" : value;

export function flyerCapacityPolicy(eventKind, competitionType) {
  if (eventKind !== "flyer") return null;
  const format = eventFormat(competitionType);
  if (format === "teams") {
    throw new TypeError("Team Flyers are not available. Create a Tournament for a team competition.");
  }
  const policy = FLYER_CAPACITY[format];
  if (!policy) throw new TypeError("Flyers are available for Singles or Doubles only.");
  return Object.freeze({ format, ...policy });
}

export function validateFlyerCapacityConfiguration({ eventKind, competitionType, capacity }) {
  const policy = flyerCapacityPolicy(eventKind, competitionType);
  if (!policy || capacity == null || capacity === "") return policy;
  const value = Number(capacity);
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new TypeError("Flyer capacity must be a positive whole number.");
  }
  if (value > policy.entrants) {
    throw new TypeError(`This ${policy.format === "singles" ? "Singles Flyer" : "Doubles Flyer"} allows up to ${policy.entrants} ${policy.unit}. Use a Tournament for a larger competition.`);
  }
  return policy;
}

export function assessFlyerCapacity({
  eventKind, competitionType, capacity = null, entryCount = 0, individualCount = 0,
  additionalEntries = 0, additionalIndividuals = 0
}) {
  const policy = flyerCapacityPolicy(eventKind, competitionType);
  if (!policy) return Object.freeze({ applicable: false, allowed: true });
  const configuredLimit = capacity == null ? policy.entrants : Math.min(Number(capacity), policy.entrants);
  const nextEntryCount = Number(entryCount) + Number(additionalEntries);
  const nextIndividualCount = Number(individualCount) + Number(additionalIndividuals);
  return Object.freeze({
    applicable: true,
    allowed: Number.isSafeInteger(nextEntryCount) && Number.isSafeInteger(nextIndividualCount) &&
      nextEntryCount <= configuredLimit && nextIndividualCount <= policy.individuals,
    atConfiguredCapacity: Number(entryCount) >= configuredLimit,
    entrantLimit: configuredLimit,
    individualLimit: policy.individuals,
    entrantUnit: policy.unit,
    entryCount: nextEntryCount,
    individualCount: nextIndividualCount
  });
}

export function flyerCapacityHelp(eventKind, competitionType) {
  if (eventKind !== "flyer") return "Tournament capacity is configured in event entrants.";
  if (competitionType === "doubles") return "Doubles Flyers allow up to 32 pairs (64 players). Team Flyers are not available.";
  if (competitionType === "teams" || competitionType === "team") return "Team Flyers are not available. Create a Tournament for a team competition.";
  return "Singles Flyers allow up to 32 players. Team Flyers are not available.";
}
