(() => {
  const requestedType = new URLSearchParams(location.search).get("type");
  const supportedTypes = new Set(["singles_league", "practice", "money_match", "team_league", "doubles_league"]);
  const type = supportedTypes.has(requestedType) ? requestedType : "singles_league";
  const teamMode = type === "team_league";
  const doublesMode = type === "doubles_league";
  const participantNames = teamMode
    ? ["Sample Club A Player", "Sample Club B Player"]
    : doublesMode
      ? ["Sample Pair A1", "Sample Pair A2", "Sample Pair B1", "Sample Pair B2"]
      : ["Sample Player A", "Sample Player B"];
  const sideName = (side) => teamMode ? (side === 1 ? "Sample Club A" : "Sample Club B")
    : doublesMode ? (side === 1 ? "Sample Pair A1 / A2" : "Sample Pair B1 / B2") : participantNames[side - 1];
  const frameType = doublesMode ? "doubles" : "singles";
  const sampleMatch = {
    id: "synthetic-match-only",
    type,
    status: "in_progress",
    isOfficial: type === "singles_league" || type === "doubles_league",
    testOnly: type === "practice",
    homeSideName: sideName(1),
    awaySideName: sideName(2),
    homeScore: 2,
    awayScore: 1,
    raceTo: 3,
    framesTotal: 5,
    framesCompleted: 3,
    framesRemaining: 2,
    scheduledAt: "2026-10-24T19:00:00.000Z",
    venue: "Synthetic Pool Hall",
    startedAt: "2026-10-24T18:45:00.000Z",
    completedAt: null,
    wagerAmount: type === "money_match" ? "25.00" : null
  };
  const makePlayers = (number, existing = false) => {
    if (number === 4 && teamMode && existing) return [
      { side: 1, slot: 1, userId: "sample-team-a", name: participantNames[0], isBye: false },
      { side: 2, slot: 1, userId: "sample-team-b", name: participantNames[1], isBye: false }
    ];
    if (number < 4) {
      return frameType === "doubles" ? [
        { side: 1, slot: 1, userId: "sample-a1", name: participantNames[0], isBye: false },
        { side: 1, slot: 2, userId: "sample-a2", name: participantNames[1], isBye: false },
        { side: 2, slot: 1, userId: "sample-b1", name: participantNames[2], isBye: false },
        { side: 2, slot: 2, userId: "sample-b2", name: participantNames[3], isBye: false }
      ] : [
        { side: 1, slot: 1, userId: teamMode ? "sample-team-a" : "sample-player-a", name: participantNames[0], isBye: false },
        { side: 2, slot: 1, userId: teamMode ? "sample-team-b" : "sample-player-b", name: participantNames[1], isBye: false }
      ];
    }
    return [];
  };
  const frames = [1, 2, 3, 4, 5].map((number) => ({
    number,
    type: frameType,
    status: number < 4 ? "completed" : "scheduled",
    outcome: number < 4 ? "played" : null,
    winnerSide: number === 2 ? 2 : number < 4 ? 1 : null,
    completedAt: number < 4 ? new Date(Date.parse(sampleMatch.startedAt) + number * 8 * 60_000).toISOString() : null,
    playersVisible: true,
    players: makePlayers(number),
    event: number === 1 ? { type: "dish", userId: frameType === "doubles" ? "sample-a1" : teamMode ? "sample-team-a" : "sample-player-a" }
      : number === 3 ? { type: "counter_dish", userId: frameType === "doubles" ? "sample-a2" : teamMode ? "sample-team-a" : "sample-player-a" } : null
  }));
  const state = {
    match: sampleMatch,
    frames,
    permissions: { canOperate: true, canViewDetails: true, canStart: false, canScore: true, canViewAudit: true,
      canRaiseDispute: true, confirmableSides: [], retractableSides: [], canFinalize: false },
    confirmations: [],
    disputes: [],
    serverTime: new Date().toISOString()
  };
  const roster = (side) => {
    if (teamMode) return side === 1
      ? [{ userId: "sample-team-a", displayName: participantNames[0], registrationId: "sample-registration-team-a" }]
      : [{ userId: "sample-team-b", displayName: participantNames[1], registrationId: "sample-registration-team-b" }];
    if (doublesMode) return side === 1
      ? [{ userId: "sample-a1", displayName: participantNames[0] }, { userId: "sample-a2", displayName: participantNames[1] }]
      : [{ userId: "sample-b1", displayName: participantNames[2] }, { userId: "sample-b2", displayName: participantNames[3] }];
    return side === 1 ? [{ userId: "sample-player-a", displayName: participantNames[0] }]
      : [{ userId: "sample-player-b", displayName: participantNames[1] }];
  };
  const bodyOf = (options) => {
    try { return JSON.parse(options?.body || "{}"); } catch { return {}; }
  };
  const response = (payload, ok = true) => ({ response: { ok, status: ok ? 200 : 400 }, payload });
  const updateScore = () => {
    const played = state.frames.filter((frame) => frame.status === "completed");
    state.match.framesCompleted = played.length;
    state.match.homeScore = played.filter((frame) => Number(frame.winnerSide) === 1).length;
    state.match.awayScore = played.filter((frame) => Number(frame.winnerSide) === 2).length;
    state.match.framesRemaining = Math.max(0, state.match.framesTotal - played.length);
    if (state.match.homeScore >= state.match.raceTo || state.match.awayScore >= state.match.raceTo) {
      state.match.status = "awaiting_confirmation";
      state.permissions.canScore = false;
    }
  };
  const apiLog = [];
  window.__breakDishSyntheticApiLog = apiLog;
  window.BreakDishApi = Object.freeze({
    async request(path, options = {}) {
      apiLog.push({ method: options.method || "GET", path });
      if (path === "/api/me") return response({ user: { id: "synthetic-viewer" } });
      if (path === "/api/matches/synthetic-match-only") return response(structuredClone(state));
      const rosterMatch = path.match(/^\/api\/matches\/[^/]+\/eligible-players\?side=([12])$/);
      if (rosterMatch) return response({ players: roster(Number(rosterMatch[1])) });
      const selectionMatch = path.match(/^\/api\/matches\/[^/]+\/frames\/(\d+)\/players$/);
      if (selectionMatch && options.method === "PUT") {
        const payload = bodyOf(options);
        const frame = state.frames.find((item) => item.number === Number(selectionMatch[1]));
        if (!frame || ![1, 2].includes(Number(payload.side))) return response({ error: "Synthetic selection rejected." }, false);
        const side = Number(payload.side);
        const selected = roster(side).filter((player) => (payload.players || []).includes(player.userId));
        frame.players = frame.players.filter((player) => Number(player.side) !== side);
        selected.forEach((player, index) => frame.players.push({ side, slot: index + 1, userId: player.userId, name: player.displayName, isBye: false }));
        return response(structuredClone(state));
      }
      const resultMatch = path.match(/^\/api\/matches\/[^/]+\/frames\/(\d+)\/result$/);
      if (resultMatch && options.method === "PUT") {
        const payload = bodyOf(options);
        const frame = state.frames.find((item) => item.number === Number(resultMatch[1]));
        if (!frame || ![1, 2].includes(Number(payload.winnerSide))) return response({ error: "Synthetic result rejected." }, false);
        frame.status = "completed";
        frame.outcome = "played";
        frame.winnerSide = Number(payload.winnerSide);
        frame.completedAt = new Date().toISOString();
        frame.event = payload.dishEvent ? { type: payload.dishEvent, userId: payload.dishPlayerId } : null;
        updateScore();
        return response(structuredClone(state));
      }
      if (resultMatch && options.method === "DELETE") {
        const frame = state.frames.find((item) => item.number === Number(resultMatch[1]));
        if (!frame) return response({ error: "Synthetic frame not found." }, false);
        frame.status = "scheduled"; frame.outcome = null; frame.winnerSide = null; frame.completedAt = null; frame.event = null;
        state.match.status = "in_progress"; state.permissions.canScore = true; updateScore();
        return response(structuredClone(state));
      }
      if (path.endsWith("/audit")) return response({ events: [] });
      return response({ error: "Unsupported synthetic API call." }, false);
    }
  });
  document.querySelectorAll(".workflow-preview-chooser a").forEach((link) => {
    if (new URL(link.href).searchParams.get("type") === type) link.setAttribute("aria-current", "page");
  });
})();
