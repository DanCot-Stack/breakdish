const DRAW_KINDS = new Set(["main", "plate"]);
const MAX_ROUND_NUMBER = 64;
const MAX_RACE_TO = 250;

/**
 * Normalize optional per-round targets stored in the existing event rules
 * JSONB snapshot. Fixture creation copies the selected target into the
 * existing per-match format snapshot.
 */
export function normalizeEventRoundRaceTargets(value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError("Round race targets must be an object.");
  }

  const normalized = {};
  for (const [drawKind, roundTargets] of Object.entries(value)) {
    if (!DRAW_KINDS.has(drawKind)) {
      throw new TypeError("Round race targets may only use Main or Plate.");
    }
    if (!roundTargets || typeof roundTargets !== "object" || Array.isArray(roundTargets)) {
      throw new TypeError(drawKind + " round race targets must be an object.");
    }

    const normalizedRounds = {};
    for (const [roundKey, raceTo] of Object.entries(roundTargets)) {
      if (!/^(?:[1-9]|[1-5]\d|6[0-4])$/.test(roundKey)) {
        throw new TypeError("Round numbers must be canonical whole numbers from 1 to 64.");
      }
      if (!Number.isInteger(raceTo) || raceTo < 1 || raceTo > MAX_RACE_TO) {
        throw new TypeError("Each round race target must be a whole number from 1 to 250.");
      }
      normalizedRounds[roundKey] = raceTo;
    }
    normalized[drawKind] = normalizedRounds;
  }
  return normalized;
}

export function resolveEventRaceTarget(rulesSnapshot, { drawKind, roundNumber } = {}) {
  let rules = rulesSnapshot;
  if (typeof rules === "string") {
    try { rules = JSON.parse(rules); } catch { return null; }
  }
  if (!rules || typeof rules !== "object" || Array.isArray(rules)) return null;

  const round = Number(roundNumber);
  const hasRound = Number.isInteger(round) && round >= 1 && round <= MAX_ROUND_NUMBER;
  const hasDrawKind = DRAW_KINDS.has(drawKind);
  const roundMap = hasRound && hasDrawKind ? rules.roundRaceTo?.[drawKind] : null;
  if (roundMap != null && (typeof roundMap !== "object" || Array.isArray(roundMap))) return null;
  const roundKey = hasRound ? String(round) : null;
  const hasOverride = roundMap && Object.hasOwn(roundMap, roundKey);
  const target = hasOverride ? roundMap[roundKey] : rules.raceTo;
  return Number.isInteger(target) && target >= 1 && target <= MAX_RACE_TO ? target : null;
}
