// The public catalog is intentionally metadata-only. Official rules remain at
// their source URLs; BREAK DISH does not mirror copyrighted rule documents.
export const RULESET_CATALOG = Object.freeze([
  Object.freeze({
    id: "international-eightball",
    version: "epa-v2d-2026-01",
    published: true,
    active: true,
    title: "International Eightball Pool Rules",
    versionLabel: "EPA v2d · January 2026",
    authority: "English Pool Association",
    formats: Object.freeze(["singles", "doubles", "teams"]),
    summary: "The EPA lists International Rules v2d, published January 2026, for International eightball pool.",
    sourceUrl: "https://www.epa.org.uk/rules/",
    documentUrl: "https://epa.org.uk/downloads/rules/International-8Ball-Rules-2d-Jan2026-A3-Poster.pdf",
    notes: "Under this edition, the eight-ball must be potted on a separate shot after the player's group is cleared."
  }),
  Object.freeze({
    id: "blackball",
    version: "wpa-rules-of-play-2026-10-21-blackball",
    published: true,
    active: true,
    title: "Blackball Rules",
    versionLabel: "WPA Rules of Play · effective 21 October 2026 · section 8",
    authority: "World Pool-Billiard Association",
    formats: Object.freeze(["singles", "doubles", "teams"]),
    summary: "The current WPA Rules of Play includes Blackball in section 8.",
    sourceUrl: "https://wpapool.com/rules/",
    documentUrl: "https://wpapool.com/wp-content/uploads/2026/10/WPA-Rules-2026-10-21-211.pdf",
    supplementaryUrl: "https://www.blackball.uk/2016/02/blackball-rules-visual-guide.html",
    notes: "The WPA loss-of-rack rule applies when the black is potted while any of the shooter's group remains on the table."
  })
]);

function appliesToFormat(ruleset, competitionType) {
  return !competitionType || ruleset.formats.includes(competitionType);
}

/**
 * New event selectors use only current, published ruleset versions. Keep
 * withdrawn versions in the catalog so saved events can still resolve them.
 */
export function listSelectableRulesets({ competitionType = null, catalog = RULESET_CATALOG } = {}) {
  if (!Array.isArray(catalog)) return [];
  return catalog.filter((ruleset) => ruleset && ruleset.published === true && ruleset.active === true &&
    Array.isArray(ruleset.formats) && appliesToFormat(ruleset, competitionType));
}

export function isSelectableRulesetReference(reference, { competitionType = null, catalog = RULESET_CATALOG } = {}) {
  return listSelectableRulesets({ competitionType, catalog }).some((ruleset) =>
    ruleset.id === reference?.id && ruleset.version === reference?.version);
}

export function resolveRulesetReference(reference, { competitionType = null, catalog = RULESET_CATALOG } = {}) {
  if (!reference || typeof reference !== "object" || Array.isArray(reference)) return null;
  if (!Array.isArray(catalog)) return null;
  const ruleset = catalog.find((entry) => entry.id === reference.id && entry.version === reference.version);
  if (!ruleset || !Array.isArray(ruleset.formats) || !appliesToFormat(ruleset, competitionType)) return null;
  return ruleset;
}

export function createRulesetReference(id, { competitionType = null, catalog = RULESET_CATALOG } = {}) {
  const ruleset = listSelectableRulesets({ competitionType, catalog }).find((entry) => entry.id === id);
  return ruleset ? Object.freeze({ id: ruleset.id, version: ruleset.version }) : null;
}
