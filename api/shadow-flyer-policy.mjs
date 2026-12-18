export function normalizeShadowFlyerMode(value, { enabled = false, eventKind, competitionType } = {}) {
  const mode = value == null ? "official" : value;
  if (!new Set(["official", "shadow_test"]).has(mode)) {
    throw new TypeError("Choose Official Flyer or private Shadow/Test Flyer mode.");
  }
  if (mode === "shadow_test") {
    if (!enabled) throw new TypeError("Private Shadow/Test Flyers are unavailable until the isolated event schema is accepted.");
    if (eventKind !== "flyer" || competitionType !== "singles") {
      throw new TypeError("Private Shadow/Test mode is available only for Singles Flyers.");
    }
  }
  return mode;
}

export function mayViewShadowFlyer({ eventMode, actorId, creatorId, permissions = {} } = {}) {
  if (eventMode === "official") return true;
  if (eventMode !== "shadow_test") return false;
  if (!actorId) return false;
  return actorId === creatorId || permissions.viewPrivate === true || permissions.manageEvent === true;
}

export function shadowFlyerMayBePublished(eventMode) {
  return eventMode === "official";
}
