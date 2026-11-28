import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { PlatformRoleError } from "./platform-role-store.js";
import { LeagueStoreError } from "./league-store.js";
import { validateStandingsRules } from "./standings.js";

test("login page sends the checked state of Remember me as a boolean", async () => {
  const loginHtml = await readFile(new URL("../login.html", import.meta.url), "utf8");
  const frontendScript = await readFile(new URL("../script.js", import.meta.url), "utf8");

  assert.match(loginHtml, /<label class="remember-me-label" for="login-remember-me">[\s\S]*?<input id="login-remember-me" name="rememberMe" type="checkbox" checked>[\s\S]*?<span>Remember me<\/span>/);
  assert.match(frontendScript, /rememberMe:\s*form\.elements\.namedItem\("rememberMe"\)\?\.checked === true/,
    "Checked maps to true and unchecked maps to false for Better Auth.");
  assert.match(frontendScript, /body:\s*JSON\.stringify\(payload\)/);
  assert.doesNotMatch(frontendScript, /\b(?:localStorage|sessionStorage)\b/,
    "The frontend must not persist passwords or session credentials in browser storage.");
});

test("guest match routes require a session, fix the category server-side, and reject client identity overrides", async () => {
  process.env.ALLOWED_ORIGINS = "http://localhost:5500";
  const { createApp } = await import("./server.js");
  const calls = [];
  const store = {
    async createMatch(actorId, details, options) {
      calls.push({ operation: "create", actorId, details, options });
      return { match: { id: "123e4567-e89b-42d3-a456-426614174099", type: details.type } };
    },
    async updateGuestOpponentName(matchId, actorId, details) {
      calls.push({ operation: "correct", matchId, actorId, details });
      return { match: { id: matchId, guestOpponent: { displayName: details.displayName } } };
    }
  };
  const auth = { api: { async getSession({ headers }) {
    const id = headers.get("x-test-session");
    return id ? { user: { id } } : null;
  } } };
  const app = createApp({ getAuthInstance: async () => auth, getMatchStore: async () => store });
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const send = (path, body, session = null, method = "POST") => fetch(`${base}${path}`, {
    method,
    headers: {
      origin: "http://localhost:5500", "content-type": "application/json",
      ...(session ? { "x-test-session": session } : {})
    },
    body: JSON.stringify(body)
  });
  try {
    let response = await send("/api/me/casual-singles", { guestDisplayName: "Guest", raceTo: 3 });
    assert.equal(response.status, 401);
    assert.equal(calls.length, 0, "Anonymous identity never reaches match creation.");

    response = await send("/api/me/casual-singles", {
      guestDisplayName: "Guest", raceTo: 3, participants: [{ userId: "forged-account", side: 2 }]
    }, "session-owner");
    assert.equal(response.status, 400);
    assert.equal(calls.length, 0, "The client cannot add a registered opponent or participant list.");

    response = await send("/api/matches", { type: "casual_singles", guestDisplayName: "Guest" }, "session-owner");
    assert.equal(response.status, 400, "The generic endpoint cannot assign guest identity or owner attestation.");
    assert.equal(calls.length, 0);

    response = await send("/api/me/casual-singles", {
      guestDisplayName: "  Synthetic Guest  ", raceTo: 3, formatName: "Race to 3 frames · Singles",
      framePattern: [{ type: "singles" }]
    }, "session-owner");
    assert.equal(response.status, 201);
    assert.deepEqual(calls[0], {
      operation: "create", actorId: "session-owner",
      details: {
        raceTo: 3, formatName: "Race to 3 frames · Singles",
        framePattern: [{ type: "singles" }], type: "casual_singles"
      },
      options: { guestOpponentName: "  Synthetic Guest  " }
    });

    response = await send("/api/me/practice-matches/guest", {
      guestDisplayName: "Practice Guest", raceTo: 2, framePattern: [{ type: "singles" }]
    }, "session-owner");
    assert.equal(response.status, 201);
    assert.equal(calls[1].details.type, "practice");
    assert.equal(calls[1].actorId, "session-owner");

    response = await send("/api/matches/123e4567-e89b-42d3-a456-426614174099/guest-opponent",
      { displayName: "Corrected Guest", role: "super_admin" }, "session-owner", "PUT");
    assert.equal(response.status, 400, "Name correction cannot accept roles, account IDs, or other mutable match fields.");
    assert.equal(calls.length, 2);

    response = await send("/api/matches/123e4567-e89b-42d3-a456-426614174099/guest-opponent",
      { displayName: "Corrected Guest", reason: "Recorded with incorrect spelling" }, "session-owner", "PUT");
    assert.equal(response.status, 200);
    assert.deepEqual(calls[2], {
      operation: "correct", matchId: "123e4567-e89b-42d3-a456-426614174099",
      actorId: "session-owner", details: { displayName: "Corrected Guest", reason: "Recorded with incorrect spelling" }
    });
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

test("private account and profile responses are never stored, with or without a session", async () => {
  process.env.ALLOWED_ORIGINS = "http://localhost:5500";
  const { createApp } = await import("./server.js");
  const profileReads = [];
  const profileWrites = [];
  const auth = { api: { async getSession({ headers }) {
    const id = headers.get("x-test-session");
    return id ? {
      user: { id, name: "Test Player", email: "player@example.test", emailVerified: true, image: null },
      session: { expiresAt: "2030-01-01T00:00:00.000Z" }
    } : null;
  } } };
  const profileStore = { async getOrCreate(userId) {
    profileReads.push(userId);
    return { displayName: "Test Player", location: null, biography: null };
  }, async update(userId, profile) {
    profileWrites.push([userId, profile]);
    return profile;
  } };
  const app = createApp({
    getAuthInstance: async () => auth,
    getProfileStore: async () => profileStore
  });
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const request = (path, session = false) => fetch(`${base}${path}`, {
    headers: {
      origin: "http://localhost:5500",
      ...(session ? { "x-test-session": "authenticated-player" } : {})
    }
  });
  try {
    for (const path of ["/api/me", "/api/me/profile"]) {
      const response = await request(path);
      assert.equal(response.status, 401, `${path} must reject requests without a session`);
      assert.match(response.headers.get("cache-control"), /private,\s*no-store/i);
      assert.match(response.headers.get("pragma"), /no-cache/i);
    }

    const account = await request("/api/me", true);
    assert.equal(account.status, 200);
    assert.match(account.headers.get("cache-control"), /private,\s*no-store/i);
    assert.equal((await account.json()).user.id, "authenticated-player");

    const profile = await request("/api/me/profile", true);
    assert.equal(profile.status, 200);
    assert.match(profile.headers.get("cache-control"), /private,\s*no-store/i);
    assert.deepEqual(profileReads, ["authenticated-player"],
      "The profile lookup is selected only by the authenticated session identity.");

    const updateBody = { displayName: "Updated Player", location: "Leeds", biography: "Pool player." };
    const anonymousUpdate = await fetch(`${base}/api/me/profile`, {
      method: "PUT",
      headers: { origin: "http://localhost:5500", "content-type": "application/json" },
      body: JSON.stringify(updateBody)
    });
    assert.equal(anonymousUpdate.status, 401);
    assert.match(anonymousUpdate.headers.get("cache-control"), /private,\s*no-store/i);
    assert.deepEqual(profileWrites, [], "An anonymous profile update never reaches the profile store.");

    const authenticatedUpdate = await fetch(`${base}/api/me/profile`, {
      method: "PUT",
      headers: {
        origin: "http://localhost:5500",
        "content-type": "application/json",
        "x-test-session": "authenticated-player"
      },
      body: JSON.stringify(updateBody)
    });
    assert.equal(authenticatedUpdate.status, 200);
    assert.match(authenticatedUpdate.headers.get("cache-control"), /private,\s*no-store/i);
    assert.deepEqual(profileWrites, [["authenticated-player", updateBody]],
      "Profile writes remain scoped to the authenticated session identity.");
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

test("match API keeps public reads available and requires an authenticated user for scoreboard mutations", async () => {
  process.env.ALLOWED_ORIGINS = "http://localhost:5500,https://break-dish.com";
  process.env.PORT = "0";
  const { createApp } = await import("./server.js");
  const calls = [];
  const match = {
    id: "123e4567-e89b-42d3-a456-426614174000", type: "team_league", status: "scheduled", isOfficial: true,
    homeSideName: "Home Player", awaySideName: "Away Player", homeScore: 1, awayScore: 0
  };
  const liveMatch = {
    ...match, status: "in_progress", startedAt: "2026-10-16T10:00:00.000Z",
    currentFrame: { number: 2, winnerSide: null, players: [{ userId: "private-player-id", name: "Private selection" }], event: { type: "dish", userId: "private-player-id" } }
  };
  let publicMatchStatus = "scheduled";
  const listMatch = {
    ...match, raceTo: 3, framesTotal: 5, framesCompleted: 1, framesRemaining: 4,
    winnerSide: null, startedAt: "2026-10-16T10:00:00.000Z"
  };
  const draftEventMatchId = "123e4567-e89b-42d3-a456-426614174001";
  const publicEventMatchId = "123e4567-e89b-42d3-a456-426614174002";
  const store = {
    async listMatches(filters, viewerId, options) {
      calls.push(["list", filters, viewerId, options]);
      return filters.status === "in_progress" ? [{ ...liveMatch, viewerCanViewDetails: viewerId === "player-1" }] : [listMatch];
    },
    async createMatch(actorId, details) { calls.push(["create", actorId, details]); return { match }; },
    async getMatch(id, viewerId) {
      calls.push(["get", id, viewerId]);
      const isEventMatch = id === draftEventMatchId || id === publicEventMatchId;
      const eventMatch = isEventMatch ? {
        ...match,
        id,
        type: "tournament_flyer",
        status: "scheduled",
        tournamentEventStatus: id === draftEventMatchId ? "draft" : "registration_open"
      } : match;
      return {
        match: { ...eventMatch, status: isEventMatch ? eventMatch.status : publicMatchStatus, framesTotal: 5, framesCompleted: 1, framesRemaining: 4, startedAt: liveMatch.startedAt },
        frames: [{ number: 1, winnerSide: 1, event: { type: "dish" }, players: [{ userId: "private-player-id" }] }],
        confirmations: [{ side: 1, action: "confirmed", userId: "private-player-id" }],
        disputes: [{ id: "private-dispute-id", reason: "private reason" }],
        permissions: { canViewDetails: viewerId === "player-1", canOperate: viewerId === "player-1" }
      };
    },
    async startMatch(id, actorId) { calls.push(["start", id, actorId]); return { match }; }
  };
  const auth = { api: { async getSession({ headers }) {
    const userId = headers.get("x-test-session");
    return ["player-1", "player-2"].includes(userId) ? { user: { id: userId } } : null;
  } } };
  const app = createApp({ getAuthInstance: async () => auth, getMatchStore: async () => store });
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const request = (path, options = {}) => fetch(`${base}${path}`, {
    ...options,
    headers: { origin: "http://localhost:5500", ...(options.headers || {}) }
  });
  try {
    let response = await request("/api/matches?type=team_league");
    assert.equal(response.status, 200);
    const publicList = await response.json();
    assert.deepEqual(publicList.matches, [match]);
    assert.doesNotMatch(JSON.stringify(publicList.matches), /startedAt|framesTotal|framesCompleted|framesRemaining|raceTo|winnerSide/i,
      "Public fixture/result listings do not expose timer or frame-progress fields.");
    assert.deepEqual(calls[0], ["list", { type: "team_league" }, null, undefined]);

    response = await request("/api/matches/live");
    assert.equal(response.status, 200);
    assert.match(response.headers.get("cache-control"), /no-store/i);
    const livePayload = await response.json();
    assert.deepEqual(livePayload.matches, [{
      id: match.id, type: match.type, status: "live", homeTeam: null, awayTeam: null,
      homeSideName: "Home Player", awaySideName: "Away Player", homeScore: 1, awayScore: 0, publicSummary: true
    }]);
    assert.equal(livePayload.serverTime, undefined, "Public summaries do not expose the clock used to calculate match timers.");
    assert.doesNotMatch(JSON.stringify(livePayload), /currentFrame|private-player-id|Private selection|dish|startedAt/i,
      "The anonymous live API response excludes frame, event, selection and timer data.");
    assert.deepEqual(calls.at(-1), ["list", { status: "in_progress" }, null, { includeCurrentFrame: true, unlimited: true, excludeTestOnly: true }]);

    response = await request("/api/matches/live", { headers: { "x-test-session": "player-1" } });
    assert.equal(response.status, 200);
    assert.equal(calls.at(-1)[2], "player-1", "Authenticated live listing preserves the existing private-match visibility rules.");
    const participantLive = await response.json();
    assert.equal(participantLive.matches[0].currentFrame.number, 2, "Authorised match users retain the detailed live projection.");
    assert.ok(Number.isFinite(Date.parse(participantLive.serverTime)));

    response = await request(`/api/matches/${match.id}`);
    assert.equal(response.status, 200);
    assert.match(response.headers.get("cache-control"), /no-store/i);
    const publicDetail = await response.json();
    assert.equal(publicDetail.publicSummary, true);
    assert.equal(publicDetail.match.status, "scheduled");
    assert.deepEqual(Object.keys(publicDetail).sort(), ["match", "publicSummary"],
      "Public detail is an allowlisted projection and does not disclose private workflow field names.");
    assert.deepEqual(Object.keys(publicDetail.match).sort(), [
      "awayScore", "awaySideName", "awayTeam", "homeScore", "homeSideName", "homeTeam", "id", "publicSummary", "status", "type"
    ]);
    assert.equal(publicDetail.permissions, undefined);
    assert.equal(publicDetail.serverTime, undefined);
    assert.doesNotMatch(JSON.stringify(publicDetail), /private-player-id|private-dispute-id|private reason|startedAt|framesTotal/i);

    for (const [storedStatus, publicStatus] of [
      ["in_progress", "live"], ["awaiting_confirmation", "live"], ["disputed", "live"], ["completed", "completed"]
    ]) {
      publicMatchStatus = storedStatus;
      response = await request(`/api/matches/${match.id}`);
      assert.equal(response.status, 200);
      const statusProjection = await response.json();
      assert.equal(statusProjection.match.status, publicStatus);
      assert.deepEqual(Object.keys(statusProjection).sort(), ["match", "publicSummary"]);
      assert.doesNotMatch(JSON.stringify(statusProjection), /frames|confirmations|disputes|permissions|audit|startedAt/i);
      response = await request(`/api/matches/${match.id}`, { headers: { "x-test-session": "player-2" } });
      assert.equal(response.status, 200);
      const unrelatedProjection = await response.json();
      assert.deepEqual(unrelatedProjection, statusProjection,
        "A signed-in viewer without match-detail permission receives the same allowlisted public projection.");
      if (["awaiting_confirmation", "disputed"].includes(storedStatus)) {
        assert.equal(unrelatedProjection.permissions, undefined,
          "Unrelated viewers receive no dispute, confirmation or finalization permissions.");
        assert.doesNotMatch(JSON.stringify(unrelatedProjection), /canRaiseDispute|disputes|confirmations|permissions/i);
      }
    }
    publicMatchStatus = "scheduled";

    response = await request(`/api/matches/${draftEventMatchId}`);
    assert.equal(response.status, 404, "Draft event matches are not publicly visible even when they are official matches.");
    assert.doesNotMatch(await response.text(), /Home Player|Away Player|Private/);

    response = await request(`/api/matches/${publicEventMatchId}`);
    assert.equal(response.status, 404,
      "An event in registration_open state remains private until explicit publication exists.");
    assert.doesNotMatch(await response.text(), /Home Player|Away Player|private-player-id|private-dispute-id/i);

    response = await request(`/api/matches/${match.id}`, { headers: { "x-test-session": "player-1" } });
    const authorizedDetail = await response.json();
    assert.equal(authorizedDetail.permissions.canViewDetails, true);
    assert.equal(authorizedDetail.frames[0].number, 1, "An authorised participant retains historical frame detail.");
    assert.ok(Number.isFinite(Date.parse(authorizedDetail.serverTime)));

    response = await request("/api/matches", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ type: "practice" })
    });
    assert.equal(response.status, 401);
    assert.equal(calls.some(([method]) => method === "create"), false);

    response = await request("/api/matches", {
      method: "POST", headers: { "content-type": "application/json", "x-test-session": "player-1" }, body: JSON.stringify({ type: "practice" })
    });
    assert.equal(response.status, 403,
      "Ordinary Practice creation requires the invitation workflow; the generic match endpoint cannot accept arbitrary participants.");
    assert.equal(calls.some(([method]) => method === "create"), false);

    response = await request("/api/matches/not-a-uuid");
    assert.equal(response.status, 400);
    response = await request(`/api/matches/${match.id}/start`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    assert.equal(response.status, 401);
    response = await request(`/api/matches/${match.id}/start`, {
      method: "POST", headers: { "content-type": "application/json", "x-test-session": "player-1" }, body: "{}"
    });
    assert.equal(response.status, 200);
    assert.equal(calls.at(-1)[2], "player-1");
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("private Practice detail distinguishes sign-in from forbidden access without returning private data", async () => {
  process.env.ALLOWED_ORIGINS = "http://localhost:5500";
  process.env.PORT = "0";
  const { createApp } = await import("./server.js");
  const matchId = "123e4567-e89b-42d3-a456-426614174099";
  const privateDetails = {
    match: { id: matchId, type: "practice", homeSideName: "Private creator", awaySideName: "Private partner" },
    frames: [{ number: 1, winnerSide: 1 }],
    permissions: { canViewDetails: true, canScore: true }
  };
  const auth = { api: { async getSession({ headers }) {
    const userId = headers.get("x-test-session");
    return userId ? { user: { id: userId } } : null;
  } } };
  const store = { async getMatch(id, viewerId) {
    assert.equal(id, matchId);
    if (!viewerId) throw new LeagueStoreError(401, "Sign in to view this private match.");
    if (!["creator", "participant"].includes(viewerId)) {
      throw new LeagueStoreError(403, "Only the match creator, a recorded participant or its appointed Money Match Admin can view this private match.");
    }
    return privateDetails;
  } };
  const app = createApp({ getAuthInstance: async () => auth, getMatchStore: async () => store });
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const url = `http://127.0.0.1:${server.address().port}/api/matches/${matchId}`;
  try {
    const anonymous = await fetch(url, { headers: { origin: "http://localhost:5500" } });
    assert.equal(anonymous.status, 401);
    assert.deepEqual(await anonymous.json(), { error: "Sign in to view this private match." });

    const unrelated = await fetch(url, { headers: { origin: "http://localhost:5500", "x-test-session": "outsider" } });
    assert.equal(unrelated.status, 403);
    const denied = await unrelated.json();
    assert.equal(denied.match, undefined);
    assert.equal(denied.frames, undefined);
    assert.equal(denied.permissions, undefined);
    assert.doesNotMatch(JSON.stringify(denied), /123e4567|Private creator|Private partner|winnerSide/u);

    for (const participant of ["creator", "participant"]) {
      const authorized = await fetch(url, {
        headers: { origin: "http://localhost:5500", "x-test-session": participant }
      });
      assert.equal(authorized.status, 200);
      const authorizedBody = await authorized.json();
      assert.deepEqual({
        match: authorizedBody.match,
        frames: authorizedBody.frames,
        permissions: authorizedBody.permissions
      }, privateDetails);
      assert.ok(Number.isFinite(Date.parse(authorizedBody.serverTime)));
    }
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("nearby public API never accepts visitor coordinates and exposes only the store's public projection", async () => {
  process.env.ALLOWED_ORIGINS = "http://localhost:5500";
  process.env.PORT = "0";
  const { createApp } = await import("./server.js");
  const requested = [];
  const store = {
    async listPublicNearbyMatches(kind) {
      requested.push(kind);
      return [{ id: "public-match", status: kind === "live" ? "live" : "scheduled", venueLocation: null, publicSummary: true }];
    }
  };
  const app = createApp({ getMatchStore: async () => store });
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    let response = await fetch(`${base}/api/public/matches/nearby?kind=live`, {
      headers: { origin: "http://localhost:5500" }
    });
    assert.equal(response.status, 200);
    assert.match(response.headers.get("cache-control"), /public/i);
    assert.deepEqual(await response.json(), { matches: [{
      id: "public-match", status: "live", venueLocation: null, publicSummary: true
    }] });
    assert.deepEqual(requested, ["live"]);

    response = await fetch(`${base}/api/public/matches/nearby?kind=upcoming`, {
      headers: { origin: "http://localhost:5500" }
    });
    assert.equal(response.status, 200);
    assert.deepEqual(requested, ["live", "upcoming"]);

    response = await fetch(`${base}/api/public/matches/nearby?kind=live&latitude=53.8&longitude=-1.5`, {
      headers: { origin: "http://localhost:5500" }
    });
    assert.equal(response.status, 400, "The public endpoint rejects coordinates so precise visitor location cannot be sent to it.");
    assert.deepEqual(requested, ["live", "upcoming"], "Rejected coordinates never reach the store.");
  } finally {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

test("homepage latest-results API requests a bounded official public projection", async () => {
  process.env.ALLOWED_ORIGINS = "http://localhost:5500";
  process.env.PORT = "0";
  const { createApp } = await import("./server.js");
  const calls = [];
  const store = {
    async listMatches(filters, viewerId, options) {
      calls.push({ filters, viewerId, options });
      return [{
        id: "verified-result", type: "singles_league", status: "completed", isOfficial: true,
        testOnly: false, homeScore: 3, awayScore: 1, framesTotal: 9, winnerSide: 1,
        currentFrame: { number: 10 }, homeSideName: "Registered side A", awaySideName: "Registered side B"
      }];
    }
  };
  const app = createApp({ getMatchStore: async () => store });
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const response = await fetch(`${base}/api/public/results/latest`, {
      headers: { origin: "http://localhost:5500" }
    });
    assert.equal(response.status, 200);
    assert.match(response.headers.get("cache-control"), /public/i);
    assert.deepEqual(calls, [{ filters: {}, viewerId: null, options: { publicLatestResults: true } }]);
    const payload = await response.json();
    assert.equal(payload.matches.length, 1);
    assert.equal(payload.matches[0].id, "verified-result");
    assert.equal(payload.matches[0].homeScore, 3);
    assert.equal("framesTotal" in payload.matches[0], false);
    assert.equal("winnerSide" in payload.matches[0], false);
    assert.equal("currentFrame" in payload.matches[0], false);
  } finally {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

test("personal statistics are read-only, authenticated and private to the signed-in account", async () => {
  process.env.ALLOWED_ORIGINS = "http://localhost:5500";
  process.env.PORT = "0";
  const { createApp } = await import("./server.js");
  const calls = [];
  const auth = { api: { async getSession({ headers }) {
    const id = headers.get("x-test-session");
    return id ? { user: { id } } : null;
  } } };
  const statisticsStore = {
    async getPersonalStatistics(userId) {
      calls.push(userId);
      return { competitive: { framesPlayed: 12 }, practice: { framesPlayed: 3 } };
    }
  };
  const app = createApp({ getAuthInstance: async () => auth, getStatisticsStore: async () => statisticsStore });
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    let response = await fetch(`${base}/api/me/statistics`, { headers: { origin: "http://localhost:5500" } });
    assert.equal(response.status, 401);
    assert.deepEqual(calls, [], "Anonymous requests never query player statistics.");

    response = await fetch(`${base}/api/me/statistics?userId=another-player-id`, {
      headers: { origin: "http://localhost:5500", "x-test-session": "session-player-id" }
    });
    assert.equal(response.status, 200);
    assert.match(response.headers.get("cache-control"), /no-store/i);
    assert.deepEqual(await response.json(), {
      statistics: { competitive: { framesPlayed: 12 }, practice: { framesPlayed: 3 } }
    });
    assert.deepEqual(calls, ["session-player-id"], "A caller-supplied account ID cannot select another player's statistics.");
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("personal match history is authenticated, session-scoped, paginated and never accepts an arbitrary player ID", async () => {
  process.env.ALLOWED_ORIGINS = "http://localhost:5500";
  process.env.PORT = "0";
  const { createApp } = await import("./server.js");
  const calls = [];
  const statisticsStore = {
    async getPersonalMatchHistory(userId, options) {
      calls.push([userId, options]);
      return { page: options.page, pageSize: options.pageSize, total: 1, hasMore: false,
        matches: [{ id: "match-abc-123", type: options.type || "practice", homeScore: 2, awayScore: 1 }] };
    }
  };
  const auth = { api: { async getSession({ headers }) {
    const id = headers.get("x-test-session");
    return id ? { user: { id } } : null;
  } } };
  const app = createApp({ getAuthInstance: async () => auth, getStatisticsStore: async () => statisticsStore });
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const request = (path, headers = {}) => fetch(`${base}${path}`, {
    headers: { origin: "http://localhost:5500", ...headers }
  });
  try {
    let response = await request("/api/me/matches?playerId=other-user&type=practice");
    assert.equal(response.status, 401);
    assert.deepEqual(calls, []);

    response = await request("/api/me/matches?playerId=other-user&type=practice&page=2&pageSize=10",
      { "x-test-session": "session-player-id" });
    assert.equal(response.status, 200);
    assert.match(response.headers.get("cache-control"), /no-store/i);
    assert.deepEqual(calls, [["session-player-id", { type: "practice", page: 2, pageSize: 10 }]]);
    const body = await response.json();
    assert.equal(body.history.matches[0].id, "match-abc-123");
    assert.doesNotMatch(JSON.stringify(body), /email|password|session|userId/i);

    response = await request("/api/me/matches?type=casual_singles&from=2026-02-01&to=2026-02-28&page=1",
      { "x-test-session": "session-player-id" });
    assert.equal(response.status, 200);
    assert.deepEqual(calls[1], ["session-player-id", {
      type: "casual_singles", page: 1, pageSize: 20, from: "2026-02-01", to: "2026-02-28"
    }], "Date and category filters stay scoped to the authenticated player's own records.");

    response = await request("/api/me/matches?type=competitive&pageSize=5", { "x-test-session": "session-player-id" });
    assert.equal(response.status, 200);
    assert.deepEqual(calls[2], ["session-player-id", { type: "competitive", page: 1, pageSize: 5 }]);

    response = await request("/api/me/matches?page=0", { "x-test-session": "session-player-id" });
    assert.equal(response.status, 400);
    assert.equal(calls.length, 3);

    response = await request("/api/me/matches?from=2026-02-01&from=2026-02-02",
      { "x-test-session": "session-player-id" });
    assert.equal(response.status, 400, "Repeated range parameters are rejected instead of silently broadening the query.");
    assert.equal(calls.length, 3);
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("published standings are public while configuration and decisions remain league-manager scoped", async () => {
  process.env.ALLOWED_ORIGINS = "http://localhost:5500";
  process.env.PORT = "0";
  const { createApp } = await import("./server.js");
  const calls = [];
  const leagueId = "123e4567-e89b-42d3-a456-426614174101";
  const seasonId = "123e4567-e89b-42d3-a456-426614174102";
  const matchId = "123e4567-e89b-42d3-a456-426614174103";
  const versionId = "123e4567-e89b-42d3-a456-426614174104";
  const publicTable = {
    available: true, competitionType: "team_league", includedMatchCount: 1,
    standings: [{ position: 1, name: "North Club", matchesPlayed: 1, points: 3 }]
  };
  const standingsStore = {
    async getPublishedStandings(...args) { calls.push(["public", ...args]); return publicTable; },
    async listRuleVersions(league, season, actor, type) {
      calls.push(["listRules", league, season, actor, type]);
      if (actor !== "league-manager") throw new LeagueStoreError(403, "Only an active league owner or administrator can manage official standings.");
      return [{ id: versionId, version: 1, publicationState: "unpublished" }];
    },
    async createRuleVersion(league, season, actor, body) {
      if (actor !== "league-manager") throw new LeagueStoreError(403, "Only an active league owner or administrator can manage official standings.");
      validateStandingsRules(body);
      calls.push(["createRules", league, season, actor, body]);
      return { id: versionId, version: 1 };
    },
    async publishRuleVersion(...args) { calls.push(["publish", ...args]); return { id: versionId, publicationState: "published" }; },
    async recordResultDecision(...args) { calls.push(["decision", ...args]); return { id: "decision-1", revision: 1 }; }
  };
  const auth = { api: { async getSession({ headers }) {
    const id = headers.get("x-test-session");
    return id ? { user: { id } } : null;
  } } };
  const app = createApp({ getAuthInstance: async () => auth, getStandingsStore: async () => standingsStore });
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const path = `/api/leagues/${leagueId}/seasons/${seasonId}`;
  const request = (url, options = {}) => fetch(`${base}${url}`, {
    ...options,
    headers: { origin: "http://localhost:5500", ...(options.headers || {}) }
  });
  try {
    let response = await request(`${path}/standings?format=team_league`);
    assert.equal(response.status, 200);
    assert.match(response.headers.get("cache-control"), /no-store/i);
    assert.deepEqual((await response.json()).standings, publicTable);
    assert.deepEqual(calls[0], ["public", leagueId, seasonId, "team_league"]);

    response = await request(`${path}/standings/team_league/rules`);
    assert.equal(response.status, 401);
    assert.equal(calls.length, 1, "Anonymous users cannot query private rules or trigger a store read.");

    response = await request(`${path}/standings/team_league/rules`, { headers: { "x-test-session": "ordinary-player" } });
    assert.equal(response.status, 403);
    assert.doesNotMatch(await response.clone().text(), /versionId|createdBy|private|password|email/i);

    response = await request(`${path}/standings/team_league/rules`, { headers: { "x-test-session": "league-manager" } });
    assert.equal(response.status, 200);
    assert.match(response.headers.get("cache-control"), /no-store/i);

    const configuredRules = {
      competitionType: "team_league", winPoints: 3, drawPoints: null, lossPoints: 0,
      drawsAllowed: false, tieBreakers: ["frame_difference"], forfeitPolicy: "exclude",
      cancelledPolicy: "exclude", postponedPolicy: "exclude_until_completed"
    };
    const incompleteRules = { ...configuredRules };
    delete incompleteRules.winPoints;
    response = await request(`${path}/standings/team_league/rules`, {
      method: "PUT", headers: { "content-type": "application/json", "x-test-session": "league-manager" },
      body: JSON.stringify(incompleteRules)
    });
    assert.equal(response.status, 400,
      "A typed standings configuration validation error is returned as a client input error, not a service failure.");
    assert.match((await response.json()).error, /win and loss points must be configured/i);
    assert.equal(calls.some((entry) => entry[0] === "createRules"), false,
      "Rejected incomplete points do not reach the standings-store write boundary.");

    response = await request(`${path}/standings/team_league/rules`, {
      method: "PUT", headers: { "content-type": "application/json", "x-test-session": "league-manager" },
      body: JSON.stringify(configuredRules)
    });
    assert.equal(response.status, 201);
    assert.ok(calls.some((entry) => entry[0] === "createRules" && entry[3] === "league-manager"));

    const invalidNestedPublishPath = `${path}/standings/team_league/rules/versions/${versionId}/publish`;
    response = await request(invalidNestedPublishPath, {
      method: "POST", headers: { "content-type": "application/json", "x-test-session": "league-manager" }, body: "{}"
    });
    assert.equal(response.status, 404,
      "Publishing uses the version route, not a nested rules-configuration path.");
    assert.equal(calls.some((entry) => entry[0] === "publish"), false,
      "The non-route does not reach or mutate the standings store.");

    const publishVersionPath = `${path}/standings/team_league/versions/${versionId}/publish`;
    response = await request(publishVersionPath, {
      method: "POST", headers: { "content-type": "application/json", "x-test-session": "league-manager" }, body: "{}"
    });
    assert.equal(response.status, 200);
    assert.ok(calls.some((entry) => entry[0] === "publish" && entry[3] === "league-manager"));

    response = await request(`/api/matches/${matchId}/standings-decision`, {
      method: "POST", headers: { "content-type": "application/json", "x-test-session": "league-manager" },
      body: JSON.stringify({ outcome: "side_one_win", reason: "Verified the completed score sheet." })
    });
    assert.equal(response.status, 201);
    assert.ok(calls.some((entry) => entry[0] === "decision" && entry[2] === "league-manager"));

    response = await request("/api/leagues/not-a-uuid/seasons/not-a-uuid/standings?format=team_league");
    assert.equal(response.status, 400);
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("league and fixture format routes accept bounded Race-to frame patterns", async () => {
  process.env.ALLOWED_ORIGINS = "http://localhost:5500";
  const { createApp } = await import("./server.js");
  const calls = [];
  const store = {
    async setLeagueFormat(leagueId, actorId, details) {
      calls.push(["league", leagueId, actorId, details]);
      return { raceTo: details.raceTo, framePattern: details.framePattern };
    },
    async setMatchFormat(matchId, actorId, details) {
      calls.push(["match", matchId, actorId, details]);
      return { match: { id: matchId, raceTo: details.raceTo } };
    }
  };
  const auth = { api: { async getSession({ headers }) {
    return headers.get("x-test-session") === "league-owner" ? { user: { id: "league-owner" } } : null;
  } } };
  const app = createApp({ getAuthInstance: async () => auth, getMatchStore: async () => store });
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const endpoint = `http://127.0.0.1:${server.address().port}`;
  const leagueId = "123e4567-e89b-42d3-a456-426614174001";
  const matchId = "123e4567-e89b-42d3-a456-426614174002";
  const request = (path, body) => fetch(`${endpoint}${path}`, {
    method: "PUT",
    headers: { origin: "http://localhost:5500", "content-type": "application/json", "x-test-session": "league-owner" },
    body: JSON.stringify(body)
  });
  try {
    const patternFormat = { name: "Maximum Race-to test", raceTo: 250, framePattern: [{ type: "singles" }] };
    let response = await request(`/api/leagues/${leagueId}/match-format`, patternFormat);
    assert.equal(response.status, 200, await response.clone().text());
    assert.deepEqual(calls.at(-1), ["league", leagueId, "league-owner", patternFormat]);

    response = await request(`/api/matches/${matchId}/format`, patternFormat);
    assert.equal(response.status, 200, await response.clone().text());
    assert.deepEqual(calls.at(-1), ["match", matchId, "league-owner", patternFormat]);

    const maxLengthPattern = {
      name: "Maximum bounded pattern", raceTo: 250,
      framePattern: Array.from({ length: 99 }, () => ({ type: "singles" }))
    };
    response = await request(`/api/leagues/${leagueId}/match-format`, maxLengthPattern);
    assert.equal(response.status, 200, await response.clone().text());
    assert.equal(calls.length, 3, "A 99-step pattern remains within the supported route limit.");

    response = await request(`/api/leagues/${leagueId}/match-format`, {
      name: "Overlong pattern", raceTo: 250,
      framePattern: Array.from({ length: 100 }, () => ({ type: "singles" }))
    });
    assert.equal(response.status, 400);
    assert.equal(calls.length, 3, "A pattern over the 99-step route limit never reaches the format store.");

    response = await request(`/api/leagues/${leagueId}/match-format`, {
      name: "Ambiguous pattern", raceTo: 3,
      frames: Array.from({ length: 5 }, () => ({ type: "singles" })),
      framePattern: [{ type: "singles" }]
    });
    assert.equal(response.status, 400);
    assert.equal(calls.length, 3, "Requests cannot provide both exact frames and a repeating pattern.");
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("match mutation rate limit still applies per client IP", async () => {
  process.env.ALLOWED_ORIGINS = "http://localhost:5500,https://break-dish.com";
  const { createApp } = await import("./server.js");
  let startCalls = 0;
  const match = { id: "123e4567-e89b-42d3-a456-426614174000", type: "practice", status: "scheduled" };
  const store = {
    async startMatch() {
      startCalls += 1;
      return { match };
    }
  };
  const auth = { api: { async getSession({ headers }) {
    return headers.get("x-test-session") === "player-1" ? { user: { id: "player-1" } } : null;
  } } };
  const app = createApp({ getAuthInstance: async () => auth, getMatchStore: async () => store });
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const endpoint = `http://127.0.0.1:${server.address().port}`;
  try {
    for (let attempt = 0; attempt < 120; attempt += 1) {
      const response = await fetch(`${endpoint}/api/matches/${match.id}/start`, {
        method: "POST",
        headers: {
          origin: "http://localhost:5500",
          "content-type": "application/json",
          "x-test-session": "player-1",
          "x-forwarded-for": "198.51.100.200"
        },
        body: JSON.stringify({})
      });
      assert.equal(response.status, 200, `Request ${attempt + 1} should be within the per-IP limit.`);
    }

    const limited = await fetch(`${endpoint}/api/matches/${match.id}/start`, {
      method: "POST",
      headers: {
        origin: "http://localhost:5500",
        "content-type": "application/json",
        "x-test-session": "player-1",
        "x-forwarded-for": "198.51.100.200"
      },
      body: JSON.stringify({})
    });
    assert.equal(limited.status, 429, "The 121st mutation from one client IP remains rate-limited.");
    assert.match(await limited.text(), /too many scoreboard changes/i);
    assert.equal(startCalls, 120, "Rate-limited requests must not reach match start mutation.");
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("season and team mutation limiter still returns 429 after 60 requests from one connection", async () => {
  process.env.ALLOWED_ORIGINS = "http://localhost:5500";
  const { createApp } = await import("./server.js");
  let createDivisionCalls = 0;
  const store = {
    async createDivision(seasonId, actorId, name) {
      createDivisionCalls += 1;
      return { id: "123e4567-e89b-42d3-a456-426614174009", seasonId, actorId, name };
    }
  };
  const auth = { api: { async getSession({ headers }) {
    return headers.get("x-test-session") === "league-owner" ? { user: { id: "league-owner" } } : null;
  } } };
  const app = createApp({ getAuthInstance: async () => auth, getCompetitionStore: async () => store });
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const endpoint = `http://127.0.0.1:${server.address().port}`;
  const seasonId = "123e4567-e89b-42d3-a456-426614174001";
  try {
    for (let attempt = 0; attempt < 60; attempt += 1) {
      const response = await fetch(`${endpoint}/api/seasons/${seasonId}/divisions`, {
        method: "POST",
        headers: { origin: "http://localhost:5500", "content-type": "application/json", "x-test-session": "league-owner" },
        body: JSON.stringify({ name: `Division ${attempt + 1}` })
      });
      assert.equal(response.status, 201, `Request ${attempt + 1} should be within the competition mutation limit.`);
    }

    const limited = await fetch(`${endpoint}/api/seasons/${seasonId}/divisions`, {
      method: "POST",
      headers: { origin: "http://localhost:5500", "content-type": "application/json", "x-test-session": "league-owner" },
      body: JSON.stringify({ name: "Rate limited division" })
    });
    assert.equal(limited.status, 429, "The 61st season/team mutation from this connection remains rate-limited.");
    assert.match(await limited.text(), /too many season or team changes/i);
    assert.equal(createDivisionCalls, 60, "Rate-limited requests do not reach the competition store.");
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("CORS preflight permits Idempotency-Key only for configured origins and retains credential support", async () => {
  process.env.ALLOWED_ORIGINS = "http://localhost:5500,https://break-dish.com";
  const { createApp } = await import("./server.js");
  const app = createApp();
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const response = await fetch(`${base}/api/platform/test-practice-matches`, {
      method: "OPTIONS",
      headers: {
        origin: "https://break-dish.com",
        "access-control-request-method": "POST",
        "access-control-request-headers": "content-type,idempotency-key"
      }
    });
    assert.equal(response.status, 204);
    assert.equal(response.headers.get("access-control-allow-origin"), "https://break-dish.com");
    assert.equal(response.headers.get("access-control-allow-credentials"), "true");
    assert.ok(response.headers.get("access-control-allow-methods").split(",").map((value) => value.trim()).includes("POST"));
    const allowedHeaders = response.headers.get("access-control-allow-headers").split(",").map((value) => value.trim().toLowerCase());
    assert.ok(allowedHeaders.includes("content-type"));
    assert.ok(allowedHeaders.includes("idempotency-key"));

    const rejected = await fetch(`${base}/api/platform/test-practice-matches`, {
      method: "OPTIONS",
      headers: {
        origin: "https://not-break-dish.com",
        "access-control-request-method": "POST",
        "access-control-request-headers": "content-type,idempotency-key"
      }
    });
    assert.equal(rejected.status, 403);
    assert.equal(rejected.headers.get("access-control-allow-origin"), null);
    assert.equal(rejected.headers.get("access-control-allow-credentials"), null);
    assert.equal(rejected.headers.get("access-control-allow-headers"), null);
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("test-only Practice Match creation is Super Admin-only and cannot be requested through the ordinary match endpoint", async () => {
  process.env.ALLOWED_ORIGINS = "http://localhost:5500";
  const { createApp } = await import("./server.js");
  const calls = [];
  const store = {
    async createMatch(actorId, details, options) {
      calls.push([actorId, details, options]);
      return { match: { id: "test-match", type: details.type, testOnly: options.testOnly } };
    }
  };
  const auth = { api: { async getSession({ headers }) {
    const id = headers.get("x-test-session");
    return id ? { user: { id } } : null;
  } } };
  const roleStore = { async requireSuperAdmin(userId) {
    if (userId !== "super-admin") throw new PlatformRoleError(403, "This action requires the BREAK DISH Super Admin.");
  } };
  const app = createApp({
    getAuthInstance: async () => auth,
    getMatchStore: async () => store,
    getPlatformRoleStore: async () => roleStore
  });
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const request = (path, options = {}) => fetch(`${base}${path}`, {
    ...options,
    headers: { origin: "http://localhost:5500", "content-type": "application/json", ...(options.headers || {}) }
  });
  const key = "123e4567-e89b-42d3-a456-426614174099";
  const body = JSON.stringify({ participants: [{ userId: "player-a", side: 1 }, { userId: "player-b", side: 2 }], frames: [{ type: "singles" }] });
  try {
    let response = await request("/api/platform/test-practice-matches", { method: "POST", body });
    assert.equal(response.status, 401);
    response = await request("/api/platform/test-practice-matches", {
      method: "POST", headers: { "x-test-session": "ordinary-player", "Idempotency-Key": key }, body
    });
    assert.equal(response.status, 403);
    response = await request("/api/platform/test-practice-matches", {
      method: "POST", headers: { "x-test-session": "platform-admin", "Idempotency-Key": key }, body
    });
    assert.equal(response.status, 403, "Platform Admin does not satisfy the Super Admin creation requirement.");
    response = await request("/api/platform/test-practice-matches", {
      method: "POST", headers: { "x-test-session": "super-admin" }, body
    });
    assert.equal(response.status, 400, "The protected endpoint requires a unique idempotency key.");
    response = await request("/api/platform/test-practice-matches", {
      method: "POST", headers: { "x-test-session": "super-admin", "Idempotency-Key": key },
      body: JSON.stringify({ type: "money_match" })
    });
    assert.equal(response.status, 400, "The protected endpoint cannot be redirected to another match category.");
    response = await request("/api/platform/test-practice-matches", {
      method: "POST", headers: { "x-test-session": "super-admin", "Idempotency-Key": key },
      body: JSON.stringify({ testOnly: false })
    });
    assert.equal(response.status, 400, "Clients cannot set the protected marker themselves.");
    response = await request("/api/matches", {
      method: "POST", headers: { "x-test-session": "super-admin" },
      body: JSON.stringify({ type: "practice", testOnly: true })
    });
    assert.equal(response.status, 400, "The ordinary match endpoint does not expose a test-only switch.");
    assert.equal(calls.length, 0, "Rejected requests never reach match creation.");

    response = await request("/api/platform/test-practice-matches", {
      method: "POST", headers: { "x-test-session": "super-admin", "Idempotency-Key": key }, body
    });
    assert.equal(response.status, 201);
    assert.deepEqual(calls[0], ["super-admin", {
      participants: [{ userId: "player-a", side: 1 }, { userId: "player-b", side: 2 }],
      frames: [{ type: "singles" }], type: "practice"
    }, { testOnly: true, idempotencyKey: key }]);
    assert.equal((await response.json()).match.testOnly, true);
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("production startup path mounts the protected test Practice Match endpoint", async () => {
  const { start, shutDown } = await import("./server.js");
  const calls = [];
  const auth = { api: { async getSession({ headers }) {
    const userId = headers.get("x-test-session");
    return userId ? { user: { id: userId } } : null;
  } } };
  const matchStore = { async createMatch(actorId, details, options) {
    calls.push({ actorId, details, options });
    return { match: { id: "123e4567-e89b-42d3-a456-426614174000", type: details.type, testOnly: options.testOnly } };
  } };
  const platformRoleStore = { async requireSuperAdmin(userId) {
    if (userId !== "super-admin") throw new PlatformRoleError(403, "This action requires the BREAK DISH Super Admin.");
  } };
  const server = await start({
    emailSender: { async sendContactEmail() {} },
    getAuthInstance: async () => auth,
    getMatchStore: async () => matchStore,
    getPlatformRoleStore: async () => platformRoleStore
  });
  const endpoint = `http://127.0.0.1:${server.address().port}`;
  const body = JSON.stringify({
    participants: [{ userId: "player-a", side: 1 }, { userId: "player-b", side: 2 }],
    frames: [{ type: "singles" }]
  });
  try {
    const packageJson = JSON.parse(await readFile(new URL("./package.json", import.meta.url), "utf8"));
    assert.equal(packageJson.scripts.start, "node server.js", "Render's package start command launches this server entry point.");

    let response = await fetch(`${endpoint}/api/platform/test-practice-matches`, {
      method: "POST", headers: { "content-type": "application/json" }, body
    });
    assert.equal(response.status, 401, "The running server recognizes the route and requires authentication rather than returning 404.");
    assert.equal(calls.length, 0);

    response = await fetch(`${endpoint}/api/platform/test-practice-matches`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-test-session": "super-admin", "Idempotency-Key": "123e4567-e89b-42d3-a456-426614174099" },
      body
    });
    assert.equal(response.status, 201);
    assert.equal((await response.json()).match.testOnly, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].actorId, "super-admin");
    assert.equal(calls[0].options.testOnly, true);
  } finally {
    await shutDown();
  }
});

test("Super Admin read-only endpoints enforce the authenticated database role and return privacy-limited data", async () => {
  process.env.ALLOWED_ORIGINS = "http://localhost:5500";
  process.env.PORT = "0";
  const { createApp } = await import("./server.js");
  const roleChecks = [];
  const reads = [];
  const sessions = new Map([
    ["ordinary-player", { user: { id: "ordinary-player" } }],
    ["league-admin", { user: { id: "league-admin", role: "league_admin" } }],
    ["platform-admin", { user: { id: "platform-admin", role: "super_admin" } }],
    ["super-admin", { user: { id: "super-admin" } }]
  ]);
  const auth = { api: { async getSession({ headers }) { return sessions.get(headers.get("x-test-session")) ?? null; } } };
  let failSummary = false;
  const roles = {
    async requireSuperAdmin(userId) {
      roleChecks.push(userId);
      if (userId !== "super-admin") throw new PlatformRoleError(403, "This action requires the BREAK DISH Super Admin.");
    }
  };
  const readStore = {
    async getDashboardSummary() {
      reads.push(["summary"]);
      if (failSummary) throw new Error("private synthetic summary diagnostic");
      return {
        accountCount: 2, profileCount: 1, accountsWithoutProfiles: 1,
        dataAvailability: { emailVerification: false, accountCreatedAt: false, leagueAssociations: false,
          profileCompletion: false, administrativeReports: false, auditFeed: false, systemHealth: false }
      };
    },
    async listPlayers(filters) {
      reads.push(["players", filters]);
      if (filters.search === "No matching account") {
        return { players: [], total: 0, page: filters.page, pageSize: filters.pageSize,
          dataAvailability: { emailVerification: false, accountCreatedAt: false, leagueAssociations: false, profileCompletion: false } };
      }
      if (filters.profileState === "no_profile") {
        return { players: [{ displayName: "Account Without Profile", accountName: "Account Without Profile", hasProfile: false }],
          total: 1, page: filters.page, pageSize: filters.pageSize,
          dataAvailability: { emailVerification: false, accountCreatedAt: false, leagueAssociations: false, profileCompletion: false } };
      }
      if (filters.search === "Synthetic database failure") throw new Error("private synthetic database diagnostic");
      return { players: [{ displayName: "Player One", accountName: "Account One", hasProfile: true }],
        total: 1, page: filters.page, pageSize: filters.pageSize,
        dataAvailability: { emailVerification: false, accountCreatedAt: false, leagueAssociations: false, profileCompletion: false } };
    }
  };
  const app = createApp({ getAuthInstance: async () => auth, getPlatformRoleStore: async () => roles,
    getSuperAdminReadStore: async () => readStore });
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const request = (path, identity) => fetch(`${base}${path}`, {
    headers: { origin: "http://localhost:5500", ...(identity ? { "x-test-session": identity } : {}) }
  });
  try {
    for (const path of ["/api/platform/super-admin/dashboard", "/api/platform/super-admin/players"]) {
      let response = await request(path);
      assert.equal(response.status, 401, "No session cannot read Super Admin data.");
      assert.match(response.headers.get("cache-control"), /private, no-store/i);
      response = await request(path, "expired-session");
      assert.equal(response.status, 401, "An expired or unknown session cannot read Super Admin data.");
      response = await request(path, "ordinary-player");
      assert.equal(response.status, 403, "An ordinary account cannot read Super Admin data.");
      assert.match(response.headers.get("cache-control"), /private, no-store/i);
      response = await request(path, "league-admin");
      assert.equal(response.status, 403, "League administration does not grant platform Super Admin access.");
      response = await request(path, "platform-admin");
      assert.equal(response.status, 403, "A Platform Admin or user-editable role claim is not a Super Admin grant.");
    }
    assert.deepEqual(reads, [], "Rejected sessions must not reach the read store.");
    assert.deepEqual(roleChecks, ["ordinary-player", "league-admin", "platform-admin", "ordinary-player", "league-admin", "platform-admin"]);

    let response = await request("/api/platform/super-admin/dashboard", "super-admin");
    assert.equal(response.status, 200);
    assert.match(response.headers.get("cache-control"), /private, no-store/i);
    assert.deepEqual((await response.json()).summary, {
      accountCount: 2, profileCount: 1, accountsWithoutProfiles: 1,
      dataAvailability: { emailVerification: false, accountCreatedAt: false, leagueAssociations: false,
        profileCompletion: false, administrativeReports: false, auditFeed: false, systemHealth: false }
    });

    failSummary = true;
    response = await request("/api/platform/super-admin/dashboard", "super-admin");
    assert.equal(response.status, 503);
    const failedSummary = await response.text();
    assert.match(failedSummary, /temporarily unavailable/i);
    assert.doesNotMatch(failedSummary, /private synthetic summary diagnostic/);
    assert.match(response.headers.get("cache-control"), /private, no-store/i);
    failSummary = false;

    response = await request("/api/platform/super-admin/players?search=Player&profileState=has_profile", "super-admin");
    assert.equal(response.status, 200);
    assert.match(response.headers.get("cache-control"), /private, no-store/i);
    const players = await response.json();
    assert.equal(players.players[0].displayName, "Player One");
    assert.equal(players.players[0].hasProfile, true);
    assert.equal(players.players[0].email, undefined);
    assert.equal(players.players[0].userId, undefined);
    assert.doesNotMatch(JSON.stringify(players), /password|token|account-id|user-id|private|phone|dateOfBirth/i);
    assert.equal(reads.at(-1)[1].profileState, "has_profile");

    response = await request("/api/platform/super-admin/players?search=No+matching+account", "super-admin");
    assert.equal(response.status, 200);
    const emptyPlayers = await response.json();
    assert.deepEqual(emptyPlayers.players, []);
    assert.equal(emptyPlayers.total, 0);

    response = await request("/api/platform/super-admin/players?profileState=no_profile", "super-admin");
    assert.equal(response.status, 200);
    const accountsWithoutProfiles = await response.json();
    assert.deepEqual(accountsWithoutProfiles.players, [{
      displayName: "Account Without Profile", accountName: "Account Without Profile", hasProfile: false
    }]);
    assert.equal(accountsWithoutProfiles.total, 1);
    assert.equal(reads.at(-1)[1].profileState, "no_profile");

    response = await request("/api/platform/super-admin/players?page=0", "super-admin");
    assert.equal(response.status, 400);
    assert.equal(reads.length, 5, "Invalid filters are rejected before a database read.");

    response = await request("/api/platform/super-admin/players?search=Synthetic+database+failure", "super-admin");
    assert.equal(response.status, 503);
    const failedRead = await response.text();
    assert.match(failedRead, /temporarily unavailable/i);
    assert.doesNotMatch(failedRead, /private synthetic database diagnostic/);
    assert.match(response.headers.get("cache-control"), /private, no-store/i);

    sessions.delete("super-admin");
    const readsBeforeExpiredSession = reads.length;
    response = await request("/api/platform/super-admin/dashboard", "super-admin");
    assert.equal(response.status, 401, "Session expiry revokes access on the next request.");
    assert.equal(reads.length, readsBeforeExpiredSession, "Expired sessions cannot reach protected data reads.");
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("Super Admin profile edit route is authenticated and remains fail-closed until audit migration verification", async () => {
  process.env.ALLOWED_ORIGINS = "http://localhost:5500";
  process.env.PORT = "0";
  const { createApp } = await import("./server.js");
  const sessions = new Map([
    ["ordinary", { user: { id: "ordinary" } }],
    ["league-admin", { user: { id: "league-admin", role: "super_admin" } }],
    ["platform-admin", { user: { id: "platform-admin" } }],
    ["captain", { user: { id: "captain", role: "captain" } }],
    ["super-admin", { user: { id: "super-admin" } }]
  ]);
  const roleChecks = [];
  let storeCalls = 0;
  const auth = { api: { async getSession({ headers }) { return sessions.get(headers.get("x-test-session")) ?? null; } } };
  const roles = { async requireSuperAdmin(userId) {
    roleChecks.push(userId);
    if (userId !== "super-admin") throw new PlatformRoleError(403, "Not authorized.");
  } };
  const app = createApp({
    getAuthInstance: async () => auth,
    getPlatformRoleStore: async () => roles,
    getSuperAdminPlayerProfileStore: async () => ({ async updateProfile() { storeCalls += 1; } })
  });
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const url = `http://127.0.0.1:${server.address().port}/api/platform/super-admin/players/target-account/profile`;
  const patch = (identity, profile) => fetch(url, {
    method: "PATCH",
    headers: {
      origin: "http://localhost:5500",
      "content-type": "application/json",
      ...(identity ? { "x-test-session": identity } : {})
    },
    body: JSON.stringify({ profile })
  });
  const getProfile = (identity) => fetch(url, {
    headers: { origin: "http://localhost:5500", ...(identity ? { "x-test-session": identity } : {}) }
  });
  try {
    let response = await patch(null, { displayName: "Changed" });
    assert.equal(response.status, 401);
    assert.match(response.headers.get("cache-control"), /private, no-store/i);
    response = await patch("expired-session", { displayName: "Changed" });
    assert.equal(response.status, 401, "expired sessions do not reach role checks or the mutation store");
    response = await patch("ordinary", { displayName: "Changed" });
    assert.equal(response.status, 403);
    response = await patch("league-admin", { displayName: "Changed" });
    assert.equal(response.status, 403, "a client role claim cannot grant Super Admin access");
    response = await patch("platform-admin", { displayName: "Changed" });
    assert.equal(response.status, 403, "Platform Admin does not inherit player-account authority");
    response = await patch("captain", { displayName: "Changed" });
    assert.equal(response.status, 403, "league captains do not inherit player-account authority");
    response = await patch("super-admin", { displayName: "Changed", location: "Leeds" });
    assert.equal(response.status, 503, "even the authorized Super Admin cannot write before audit/grant verification");
    assert.match(await response.text(), /disabled pending separate local activation approval/i);
    response = await getProfile(null);
    assert.equal(response.status, 401);
    response = await getProfile("platform-admin");
    assert.equal(response.status, 403);
    response = await getProfile("super-admin");
    assert.equal(response.status, 503, "profile details remain unavailable until their narrow database reader is verified");
    assert.deepEqual(roleChecks, ["ordinary", "league-admin", "platform-admin", "captain", "super-admin", "platform-admin", "super-admin"]);
    assert.equal(storeCalls, 0, "the disabled route never reaches the mutation store");
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("API startup can bind the isolated standings probe to loopback", async () => {
  const { start, shutDown } = await import("./server.js");
  const server = await start({
    listenHost: "127.0.0.1",
    emailSender: { async sendContactEmail() {} },
    getAuthInstance: async () => ({ api: { async getSession() { return null; } } })
  });
  try {
    assert.equal(server.address().address, "127.0.0.1");
  } finally {
    await shutDown();
  }
});

test("Match Centre renders controls only from server-granted match permissions", async () => {
  const matchScript = await readFile(new URL("../match.js", import.meta.url), "utf8");
  const matchStoreScript = await readFile(new URL("./match-store.js", import.meta.url), "utf8");
  const serverScript = await readFile(new URL("./server.js", import.meta.url), "utf8");
  const stylesheet = await readFile(new URL("../styles.css", import.meta.url), "utf8");
  const matchPageHtml = await readFile(new URL("../match.html", import.meta.url), "utf8");
  const matchCore = await readFile(new URL("../match-scoreboard-core.mjs", import.meta.url), "utf8");
  const workflowPreviewHtml = await readFile(new URL("../match-workflow-preview.html", import.meta.url), "utf8");
  const workflowPreviewApi = await readFile(new URL("../match-workflow-preview-api.js", import.meta.url), "utf8");
  const scoreboardHeader = matchScript.match(/function buildCardHeader\([\s\S]*?return header;\r?\n  \}/)?.[0] || "";
  assert.ok(scoreboardHeader, "The detailed match header renderer is present.");
  assert.match(matchScript, /const isOwnerAttestedMatch = match\.confirmationMode === "owner_attestation"/);
  assert.match(matchScript, /const isEventOrganizerAttestedMatch = match\.confirmationMode === "event_organizer_attestation"/,
    "Only server-provided confirmation mode selects the organizer's truthful attestation contract.");
  assert.match(matchScript, /const isSingleAttestationMatch = isOwnerAttestedMatch \|\| isEventOrganizerAttestedMatch/);
  assert.match(matchScript, /const requiredConfirmationCount = isSingleAttestationMatch \? 1 : 2;/,
    "Registered matches still require both sides; owner- and event-organizer-attested matches require one authorized attestation.");
  assert.match(matchScript, /permissions\.canFinalize\s*===\s*true\s*&&\s*confirmed\.length\s*===\s*requiredConfirmationCount/,
    "Result completion requires server authorization and the mode-specific number of genuine confirmations.");
  assert.match(matchScript, /const canManagePlayers\s*=\s*permissions\.canScore\s*===\s*true\s*&&\s*match\.status\s*===\s*"in_progress"\s*&&\s*frame\.status\s*!==\s*"completed"/,
    "Authorized match scorers can manage any unfinished frame after the match starts.");
  assert.match(matchScript, /permissions\.canScore\s*===\s*true\s*&&\s*match\.status\s*===\s*"in_progress"/,
    "Score controls are rendered only for active matches and server-authorized participants.");
  assert.match(matchScript, /isAutomaticSinglesMatch\(match, frame\)/);
  assert.match(matchScript, /function isAutomaticSinglesMatch\(match, frame\)\s*\{\s*return frame\.type === "singles"\s*&& \["singles_league", "tournament_flyer", "practice", "money_match", "casual_singles"\]\.includes\(match\.type\);/,
    "Registered Singles, tournament, Practice and Money Match rendering remains intact, with Casual Singles added to the same persisted frame flow.");
  assert.match(matchScript, /if\s*\(canManagePlayers\s*&&\s*!isAutoSingles\s*&&\s*match\.type\s*!==\s*"team_league"\)/,
    "Standalone Doubles retain roster selection while Team League uses a separate frame-selection screen.");
  assert.match(matchScript, /registrationId/,
    "Team selection is keyed by real season registration IDs and translated to the existing API account-ID contract.");
  assert.match(matchScript, /Save selections & Start Frame/,
    "The Team League selection screen saves the chosen eligible players before opening the active frame.");
  assert.match(matchScript, /setFramePlayers\(match, frame, targetSide, \[eligible\[0\]\.userId\]\)/,
    "Singles frame slots are populated from the two registered match participants.");
  assert.match(matchScript, /scoreFrameForSide\s*=\s*async\s*\(side\)/);
  assert.match(matchScript, /openFrameResultDialog\([\s\S]*?submit:\s*async\s*\(payload\)\s*=>\s*mutate/,
    "Selecting an authorized score card opens the result dialog and retains the existing mutation path.");
  assert.match(matchScript, /frameAchievementChoices\.forEach\(\(button\)\s*=>\s*button\.addEventListener\("click"[\s\S]*?frameAchievementSelect\.dispatchEvent/,
    "Achievement selection only changes the pending choice; it does not submit a result.");
  assert.match(matchScript, /confirmFrameResultButton\?\.addEventListener\("click",\s*\(\)\s*=>\s*void submitSelectedFrameResult\(\)\)/,
    "The explicitly labelled confirmation action is the only path that submits the frame result.");
  assert.match(matchScript, /frameCreditSelect\?\.addEventListener\("change"[\s\S]*?void submitSelectedFrameResult\(\)/,
    "Team and Doubles achievement recording waits for winning-player selection in the same dialog.");
  assert.match(matchScript, /pending\.submitOnce\(payload\)/,
    "Each completed selection passes through a single-flight request guard.");
  assert.match(matchScript, /if \(result\.value\)[\s\S]*?frameResultDialog\.close\(\)[\s\S]*?frameResultStatus\.textContent[\s\S]*?frameAchievementSelect\.value = ""/,
    "A rejected request remains recoverable in the dialog and requires a fresh selection before retry.");
  assert.match(matchScript, /catch \(error\) \{[\s\S]*?frameResultStatus\.textContent = error\.message[\s\S]*?pending\.inFlight = false[\s\S]*?frameAchievementSelect\.value = ""/,
    "A thrown request error is announced and unlocks the dialog for a fresh retry.");
  const cancelResultHandler = matchScript.match(/cancelFrameResultButton\?\.addEventListener\("click", \(\) => \{[\s\S]*?\n  \}\);/)?.[0] || "";
  assert.ok(cancelResultHandler.includes("frameResultDialog.close()"), "Cancel closes the unsubmitted frame dialog.");
  assert.doesNotMatch(cancelResultHandler, /submitSelectedFrameResult|pending\.submit/,
    "Cancel never invokes the score request.");
  assert.match(matchScript, /frameResultDialog\.showModal\(\);\s*frameAchievementChoices\.find\(\(button\)\s*=>\s*!button\.disabled\)\?\.focus\(\)/,
    "Opening the result dialog moves keyboard focus to its first decision control.");
  assert.match(matchCore, /dishEvent:\s*achievement/,
    "Achievement and result are sent together through the existing authoritative result endpoint.");
  assert.match(matchCore, /Choose an eligible player on the winning side/,
    "Dish attribution is constrained to a selected participant on the winning side.");
  assert.match(matchScript, /Undo the latest played frame awarded to/);
  assert.match(matchScript, /method:\s*"DELETE"/,
    "The minus control retracts a frame through an authenticated, audited endpoint instead of decrementing totals.");
  assert.match(serverScript, /app\.delete\("\/api\/matches\/:matchId\/frames\/:frameNumber\/result"/,
    "The frame result retraction endpoint is mounted on the API.");
  assert.match(matchStoreScript, /async retractFrameResult\([\s\S]*?match\.status !== "in_progress"[\s\S]*?requireMatchOperator\(client, match, actorId, \["in_progress"\]\)[\s\S]*?set_config\('breakdish\.audit_action', 'frame_result_changed'/,
    "The server store restricts audited retraction to in-progress matches and registered match operators.");
  assert.match(matchStoreScript, /SET status = 'scheduled', outcome_type = NULL, winner_side = NULL/,
    "Retraction reopens the frame and lets scoreboard totals continue to derive from frame records.");
  assert.match(matchScript, /openMatchActionConfirmation\([\s\S]*?title: "Confirm frame correction"[\s\S]*?submit:/,
    "Score corrections use an explicit accessible confirmation before the audited API mutation.");
  assert.match(matchScript, /matchActionDialog\.close\(\);\s*restoreScoreboardPositionAndFocus\(\)/,
    "After a confirmed correction or retraction closes its dialog, focus and scroll return to the scoreboard status.");
  assert.match(matchScript, /frameResultDialog\.close\(\);\s*restoreScoreboardPositionAndFocus\(\)/,
    "After a confirmed frame result closes its dialog, focus and scroll return to the scoreboard status.");
  assert.match(matchScript, /Upcoming frames ·/);
  assert.match(matchScript, /hasCompleteFrameSelections\(frame,\s*\{\s*allowBye:\s*false\s*\}\)/,
    "Team scoring stays behind complete eligible selections for the active frame.");
  assert.match(matchScript, /const canSelectWinner = permissions\.canScore === true && match\.status === "in_progress"[\s\S]*allowScoreActions && typeof onScoreSide === "function"/,
    "Only a server-authorized scorer receives a selectable score card.");
  assert.match(matchScript, /cardContent\.addEventListener\("click",\s*\(\)\s*=>\s*Promise\.resolve\(onScoreSide\(side\)\)/,
    "Selecting a player score card opens confirmation without writing a result.");
  assert.match(matchPageHtml, /data-frame-achievement-option="none"[\s\S]*data-frame-achievement-option="dish"[\s\S]*data-frame-achievement-option="counter_dish"[\s\S]*data-frame-achievement-option="one_visit_clearance"[\s\S]*disabled/,
    "The four-option dialog offers Normal Win, Dish, Counter Dish and visibly unavailable One-Visit Clearance.");
  assert.match(matchPageHtml, /02_Dish_Full_Card\.png[\s\S]*03_Counter_Dish_Full_Card\.png[\s\S]*04_One_Visit_Clearance_Full_Card\.png/,
    "Achievement choices use all three exact approved BREAK DISH artwork assets.");
  assert.match(matchPageHtml, /data-confirm-frame-result disabled>Confirm Frame/,
    "A gold confirmation action is required before any result is submitted.");
  assert.match(matchPageHtml, /One-Visit Clearance recording is unavailable until its database, API and statistics support is implemented/);
  assert.match(matchPageHtml, /data-cancel-frame-result/,
    "Cancel is a separate dialog action and does not call a mutation handler.");
  const resultDialog = matchPageHtml.match(/<dialog[^>]*data-frame-result-dialog[\s\S]*?<\/dialog>/)?.[0] || "";
  assert.ok(resultDialog, "The frame result dialog is present.");
  assert.doesNotMatch(resultDialog, /<form\b/i,
    "The dialog has no implicit form submission path that can bypass the explicit achievement selection.");
  assert.match(matchPageHtml, /data-match-action-dialog[\s\S]*data-confirm-match-action[\s\S]*data-cancel-match-action/);
  assert.doesNotMatch(matchScript, /window\.confirm\s*\(/,
    "Correction and retraction confirmations do not depend on blocking browser-native prompts.");
  assert.doesNotMatch(resultDialog, /data-frame-confirmation-step|Confirm Frame Result\?|YES — Confirm Frame|NO — Return to scoreboard/,
    "No second YES/NO frame confirmation stage remains.");
  assert.doesNotMatch(resultDialog, /data-continue-frame-result|Review frame result/,
    "No replacement review/confirmation step is added.");
  assert.match(resultDialog, /value="" selected disabled[\s\S]*value="none"[\s\S]*value="dish"[\s\S]*value="counter_dish"[\s\S]*value="one_visit_clearance" disabled/,
    "The source-of-truth result control offers only supported values; One-Visit Clearance stays disabled.");
  assert.match(resultDialog, /data-cancel-frame-result/,
    "The user can cancel before selecting a result.");
  assert.match(matchScript, /frameResultDialog\?\.addEventListener\("cancel", \(event\) => \{[\s\S]*?pendingFrameResult\?\.inFlight[\s\S]*?event\.preventDefault\(\)/,
    "The dialog cannot be dismissed while a scoring request is in flight.");
  assert.match(matchScript, /pending\.previousPendingFormChanges/,
    "Cancel and rejected selections restore the pre-dialog refresh state.");
  assert.match(matchPageHtml, /One-Visit Clearance recording is unavailable until its database, API and statistics support is implemented/);
  assert.match(matchScript, /frame\.number\s*\+\s*"\/event"/,
    "Dish and Counter Dish corrections continue using the existing authorized event route.");
  assert.match(matchScript, /const savedSetScore = persistedSetScore\(match\)/,
    "Set scores appear only if the server projection explicitly marks persisted values.");
  assert.doesNotMatch(matchScript, /calculateRaceToSets/,
    "The frontend does not calculate and present unsupported set-scoring functionality.");
  assert.match(matchScript, /permissions\.canStart\s*===\s*true/,
    "Start Match is rendered only when the API grants start permission.");
  assert.match(matchScript, /permissions\.canRaiseDispute\s*===\s*true/,
    "Dispute entry is rendered only when the API grants match-participant permission.");
  assert.match(matchScript, /permissions\.canViewAudit\s*===\s*true/,
    "Audit history is rendered only when the API grants access.");
  assert.match(matchScript, /Player selections for this upcoming frame are not published yet/);
  assert.match(matchScript, /frame\.playersVisible\s*===\s*true/,
    "The public UI renders player names only when the API marks a frame selection visible.");
  assert.doesNotMatch(matchScript, /signedIn\s*&&\s*match\.status\s*===\s*"in_progress"/,
    "A signed-in session alone never grants scoreboard controls.");
  assert.match(matchScript, /scheduled:\s*"Scheduled"/);
  assert.match(scoreboardHeader, /displayMatchStatus\(match\.status\)/,
    "Scheduled fixtures are clearly labelled in the scoreboard status row.");
  assert.match(matchScript, /TEST MATCH — EXCLUDED FROM STATISTICS/,
    "Authorized viewers receive a prominent test-only exclusion label.");
  assert.match(matchScript, /page\.classList\.add\("has-match-detail"\)/,
    "The compact scoreboard layout is scoped to an open match detail view.");
  assert.doesNotMatch(scoreboardHeader, /matchLabel\(match\)/,
    "The detailed scoreboard does not repeat the player-versus-player heading.");
  assert.doesNotMatch(scoreboardHeader, /match-score-player-names/,
    "Each registered singles player is named once beside their score.");
  assert.match(scoreboardHeader, /match-scoreboard-labels/);
  assert.match(scoreboardHeader, /const timer = buildMatchTimerPanel\(match\)/,
    "The compact timer always appears and reads only saved match timestamps.");
  assert.match(matchScript, /Pause is unavailable because timer state is not persisted/);
  assert.match(matchScript, /Reset is unavailable because timer state is not persisted/);
  assert.match(matchScript, /formatElapsedMatchTime\(match, Date\.now\(\), serverOffsetMs\)/);
  assert.match(scoreboardHeader, /Agreed stake · /,
    "Money Match displays its agreed amount without payment processing.");
  assert.match(matchStoreScript, /SELECT wager_amount::text AS wager_amount FROM money_match_terms/,
    "The authorized Money Match detail read model returns its agreed amount for display.");
  const privateMatchRead = matchStoreScript.indexOf("if ([\"practice\", \"money_match\"].includes(match.match_type))");
  const detailRead = matchStoreScript.indexOf("const details = await matchWithDetails(client, match.id, viewerId)", privateMatchRead);
  assert.ok(privateMatchRead >= 0 && detailRead > privateMatchRead,
    "Private Money Match terms are fetched only after the server's participant/creator/admin authorization check.");
  assert.match(matchScript, /isAutomaticSinglesMatch\(match, frame\)\s*&&\s*frame\.status\s*!==\s*"completed"[\s\S]*?sideName\(match, 1\)\s*\+\s*" · "\s*\+\s*sideName\(match, 2\)/,
    "Current and upcoming automatic Singles frames use their registered participants without selector messages.");
  assert.match(matchScript, /score-frame-history-row/);
  assert.match(matchScript, /score-frame-history-number/);
  assert.match(matchScript, /score-frame-history-achievement/,
    "Completed frames render as compact winner/achievement summaries with expandable details.");
  assert.match(matchPageHtml, /<meta name="breakdish-api-url" content="https:\/\/api\.break-dish\.com">/,
    "The tracked Match Centre page is configured for the production API origin.");
  assert.match(matchPageHtml, /<script src="script\.js" defer><\/script>/);
  assert.match(matchPageHtml, /<script type="module" src="match\.js"><\/script>/);
  assert.match(matchPageHtml, /data-frame-result-dialog/);
  assert.match(matchPageHtml, /data-confirm-frame-result disabled>Confirm Frame/);
  assert.doesNotMatch(matchPageHtml, /data-decline-frame-result/);
  assert.match(workflowPreviewHtml, /SYNTHETIC DATA · API MOCK ONLY · NO PRODUCTION NETWORK/);
  assert.match(workflowPreviewHtml, /data-match-section-title/,
    "The synthetic preview supplies every mount required by the shared Match Centre renderer.");
  assert.match(workflowPreviewHtml, /value="none"[\s\S]*value="dish"[\s\S]*value="counter_dish"[\s\S]*value="one_visit_clearance" disabled/,
    "The synthetic preview mirrors the supported single-step frame-result choices.");
  assert.doesNotMatch(workflowPreviewHtml, /data-frame-confirmation-step|Confirm Frame Result\?|YES — Confirm Frame|NO — Return to scoreboard|Review frame result/,
    "The synthetic preview does not expose the removed second confirmation step.");
  assert.match(workflowPreviewHtml, /<script type="module" src="match\.js"><\/script>/);
  assert.match(workflowPreviewApi, /window\.BreakDishApi\s*=\s*Object\.freeze/);
  assert.match(workflowPreviewApi, /window\.__breakDishSyntheticApiLog/);
  assert.doesNotMatch(workflowPreviewHtml + workflowPreviewApi, /api\.break-dish\.com|https:\/\/api\.break-dish\.com|match\.html\?id/,
    "The interaction preview has no production API URL, production page dependency or live match identifier.");
  assert.doesNotMatch(workflowPreviewApi, /\bfetch\s*\(/,
    "The preview adapter handles requests in memory and never performs network fetches.");
  assert.match(matchPageHtml, /data-match-page/);
  assert.match(matchPageHtml, /data-match-detail/,
    "The actual Match Centre page contains the detail mount used by the real browser interface.");
  assert.match(stylesheet, /\.match-main\.has-match-detail\s+\.match-hero/,
    "The detail view hides its oversized introductory hero without affecting other pages.");
  assert.match(stylesheet, /\.match-score-control\s*\{[^}]*color:\s*#fff/s,
    "Score controls use explicit high-contrast text.");
  assert.match(stylesheet, /\.match-score-control\.is-add\s*\{[^}]*background:\s*#087/s,
    "The score addition action has a high-contrast green treatment.");
  assert.match(stylesheet, /\.match-score-control\.is-correct\s*\{[^}]*background:\s*#9b/s,
    "The correction action has a high-contrast red treatment.");
  assert.match(stylesheet, /\.match-score-control\s*\{[^}]*min-height:\s*50px/s,
    "The score controls meet the intended touch-target size.");
  assert.match(stylesheet, /\.match-start-dialog\s*\{[^}]*width:\s*min\(calc\(100%\s*-\s*32px\),\s*480px\)/s,
    "The result dialog fits within narrow mobile viewports.");
  assert.match(stylesheet, /\.match-frame-result-dialog \.match-field select\s*\{[^}]*min-height:\s*50px/s,
    "The result choice controls retain mobile-sized touch targets.");
  assert.match(stylesheet, /\.match-score-control:focus-visible\s*\{[^}]*outline:/s,
    "Score controls provide a visible keyboard-focus indicator.");
  assert.match(stylesheet, /@media\s*\(max-width:\s*760px\)[\s\S]*?match-score-summary/,
    "Score controls adapt to tablet and mobile widths.");
  assert.match(stylesheet, /\.match-test-label\s*\{[^}]*background:[^}]*color:/s,
    "The test-only label has explicit contrast styling in the site palette.");
  assert.match(matchScript, /if\s*\(retractableSides\.length\)/,
    "Retraction controls are rendered only when the API grants a retractable side.");
  assert.match(matchScript, /Retract this side's confirmation/,
    "The interface describes confirmation as a side-level action.");
  const operatorStart = matchStoreScript.indexOf("async function canOperateMatch");
  const organizerStart = matchStoreScript.indexOf("async function hasMatchOrganizerPermission", operatorStart);
  assert.ok(operatorStart >= 0 && organizerStart > operatorStart, "Match operator authorization remains a distinct policy.");
  const operatorPolicy = matchStoreScript.slice(operatorStart, organizerStart);
  assert.match(operatorPolicy, /team_registrations/);
  assert.match(operatorPolicy, /match_participants/);
  assert.doesNotMatch(operatorPolicy, /platform_roles|super_admin|platform_admin|referee/i,
    "Platform and referee roles do not grant live scoring permission.");
});

test("historic results API provides the public league to season to final-results routes", async () => {
  process.env.ALLOWED_ORIGINS = "http://localhost:5500";
  const { createApp } = await import("./server.js");
  const calls = [];
  const leagueId = "123e4567-e89b-42d3-a456-426614174000";
  const seasonId = "123e4567-e89b-42d3-a456-426614174001";
  const store = {
    async listHistoricResultLeagues() {
      calls.push(["leagues"]);
      return [{ id: leagueId, name: "North Division", seasonCount: 1, resultCount: 4 }];
    },
    async listHistoricResultSeasons(id) {
      calls.push(["seasons", id]);
      return [{ id: seasonId, name: "2025 Season", resultCount: 4 }];
    },
    async listMatches(filters, viewerId, options) {
      calls.push(["matches", filters, viewerId, options]);
      return [{ id: "result-1", status: "completed", homeScore: 5, awayScore: 3 }];
    }
  };
  const app = createApp({ getMatchStore: async () => store });
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const request = (path) => fetch(`${base}${path}`, { headers: { origin: "http://localhost:5500" } });
  try {
    let response = await request("/api/historic-results");
    assert.equal(response.status, 200);
    assert.match(response.headers.get("cache-control"), /no-store/i);
    assert.equal((await response.json()).leagues[0].resultCount, 4);

    response = await request(`/api/historic-results/${leagueId}/seasons`);
    assert.equal(response.status, 200);
    assert.equal((await response.json()).seasons[0].id, seasonId);
    assert.deepEqual(calls.at(-1), ["seasons", leagueId]);

    response = await request(`/api/historic-results/${leagueId}/seasons/${seasonId}/matches`);
    assert.equal(response.status, 200);
    assert.equal((await response.json()).matches[0].status, "completed");
    assert.deepEqual(calls.at(-1), ["matches", { leagueId, seasonId }, null, { historicResults: true, unlimited: true }]);

    response = await request("/api/historic-results/not-a-uuid/seasons");
    assert.equal(response.status, 400);
    response = await request(`/api/historic-results/${leagueId}/seasons/not-a-uuid/matches`);
    assert.equal(response.status, 400);
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("platform role management routes require a Super Admin and expose no Super Admin grant endpoint", async () => {
  process.env.ALLOWED_ORIGINS = "http://localhost:5500";
  const { createApp } = await import("./server.js");
  const calls = [];
  const store = {
    async listActivePlatformAdmins(actorId) {
      calls.push(["admins", actorId]);
      if (actorId !== "super-admin") throw new PlatformRoleError(403, "Super Admin required.");
      return [{ userId: "platform-admin", role: "platform_admin" }];
    },
    async listRoleHistory(actorId, limit) {
      calls.push(["history", actorId, limit]);
      if (actorId !== "super-admin") throw new PlatformRoleError(403, "Super Admin required.");
      return [{ action: "grant", role: "platform_admin" }];
    },
    async grantPlatformAdmin(actorId, userId, reason) {
      calls.push(["grant", actorId, userId, reason]);
      if (actorId !== "super-admin") throw new PlatformRoleError(403, "Super Admin required.");
      return { assignment: { userId, role: "platform_admin" }, repeated: false };
    },
    async revokePlatformAdmin(actorId, userId, reason) {
      calls.push(["revoke", actorId, userId, reason]);
      if (actorId !== "super-admin") throw new PlatformRoleError(403, "Super Admin required.");
      return { revoked: true, userId };
    }
  };
  const auth = { api: { async getSession({ headers }) {
    const userId = headers.get("x-test-session");
    return userId ? { user: { id: userId } } : null;
  } } };
  const app = createApp({ getAuthInstance: async () => auth, getPlatformRoleStore: async () => store });
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const request = (path, options = {}, actor = "") => fetch(`${base}${path}`, {
    ...options,
    headers: {
      origin: "http://localhost:5500",
      ...(actor ? { "x-test-session": actor } : {}),
      ...(options.headers || {})
    }
  });
  try {
    let response = await request("/api/platform/roles/admins");
    assert.equal(response.status, 401);
    response = await request("/api/platform/roles/history", {}, "platform-admin");
    assert.equal(response.status, 403);
    response = await request("/api/platform/roles/admins", {}, "platform-admin");
    assert.equal(response.status, 403);
    response = await request("/api/platform/roles/admins/target", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ reason: "Not permitted" })
    }, "platform-admin");
    assert.equal(response.status, 403);
    response = await request("/api/platform/roles/admins/target", { method: "DELETE" }, "platform-admin");
    assert.equal(response.status, 403);

    response = await request("/api/platform/roles/admins", {}, "super-admin");
    assert.equal(response.status, 200);
    assert.equal((await response.json()).admins[0].role, "platform_admin");
    response = await request("/api/platform/roles/history?limit=10", {}, "super-admin");
    assert.equal(response.status, 200);
    assert.equal((await response.json()).events[0].action, "grant");
    response = await request("/api/platform/roles/history?limit=201", {}, "super-admin");
    assert.equal(response.status, 400);
    response = await request("/api/platform/roles/admins/target", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ reason: "Approved" })
    }, "super-admin");
    assert.equal(response.status, 201);
    assert.deepEqual(calls.filter(([kind]) => kind === "grant").at(-1), ["grant", "super-admin", "target", "Approved"]);
    response = await request("/api/platform/roles/admins/target", {
      method: "DELETE", headers: { "content-type": "application/json" }, body: JSON.stringify({ reason: "Ended" })
    }, "super-admin");
    assert.equal(response.status, 200);

    response = await request("/api/platform/roles/super-admins/target", {
      method: "POST", headers: { "content-type": "application/json" }, body: "{}"
    }, "super-admin");
    assert.equal(response.status, 404, "No HTTP endpoint can grant Super Admin.");
    assert.equal(calls.some(([kind]) => kind === "superAdminGrant"), false);
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("event drafts stay private and authenticated creators can create their own events", async () => {
  process.env.ALLOWED_ORIGINS = "http://localhost:5500";
  const { createApp } = await import("./server.js");
  const permitted = new Set(["super-admin"]);
  const roleChecks = [];
  const storeCalls = [];
  const roles = {
    async isSuperAdmin(actorId) {
      roleChecks.push(["isSuperAdmin", actorId]);
      return permitted.has(actorId);
    },
    async requireSuperAdmin(actorId) {
      roleChecks.push(["requireSuperAdmin", actorId]);
      if (!permitted.has(actorId)) throw new PlatformRoleError(403, "This action requires a BREAK DISH Super Admin until event-scoped assignments are available.");
      return true;
    }
  };
  const privateEvent = { id: "event-id", name: "Private draft event", status: "draft" };
  const publicEvent = {
    id: "public-event-id", name: "Published Flyer", eventKind: "flyer", competitionType: "singles",
    lifecycleStatus: "registration_open", publicationStatus: "published", registrationStatus: "open"
  };
  const store = {
    async listVisibleEvents(actorId) {
      storeCalls.push(["list", actorId]);
      return actorId === "super-admin" ? [publicEvent, privateEvent] : [publicEvent];
    },
    async createEvent(actorId, details) {
      storeCalls.push(["create", actorId, details]);
      return { id: "created-event-id", name: details.name, status: "draft" };
    },
    async setLifecycleStatus(actorId, eventId, status, options) {
      storeCalls.push(["lifecycle", actorId, eventId, status, options]);
      if (actorId !== "super-admin") throw new PlatformRoleError(403, "Only an authorized event manager may change lifecycle state.");
      return { ...privateEvent, lifecycleStatus: status, publicationStatus: "unpublished" };
    }
  };
  const auth = { api: { async getSession({ headers }) {
    const userId = headers.get("x-test-session");
    return userId ? { user: { id: userId } } : null;
  } } };
  const app = createApp({
    getAuthInstance: async () => auth,
    getMatchStore: async () => store,
    getTournamentStore: async () => store,
    getPlatformRoleStore: async () => roles
  });
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const request = (path, options = {}, actor = "") => fetch(`${base}${path}`, {
    ...options,
    headers: {
      origin: "http://localhost:5500",
      ...(actor ? { "x-test-session": actor } : {}),
      ...(options.headers || {})
    }
  });
  try {
    let response = await request("/api/tournaments");
    assert.equal(response.status, 200);
    assert.match(response.headers.get("cache-control"), /no-store/i);
    const anonymousBody = await response.json();
    const anonymousEvents = anonymousBody.events;
    assert.equal(anonymousBody.capabilities.shadowFlyerModeAvailable,false,
      "An absent capability flag is fail-closed for Shadow Flyer creation.");
    assert.deepEqual(anonymousEvents, [publicEvent]);
    assert.doesNotMatch(JSON.stringify(anonymousEvents), /created_by|canManageEvent|private|email|phone/i);

    response = await request("/api/tournaments", {}, "ordinary-player");
    assert.equal(response.status, 200);
    assert.deepEqual((await response.json()).events, [publicEvent]);

    response = await request("/api/tournaments", {}, "platform-admin");
    assert.equal(response.status, 200,
      "A Platform Admin without event scope receives only the public event projection.");
    assert.deepEqual((await response.json()).events, [publicEvent],
      "Unscoped Platform Admins do not inherit event publication or administration access.");

    response = await request("/api/tournaments", {}, "super-admin");
    assert.equal(response.status, 200);
    assert.deepEqual((await response.json()).events, [publicEvent, privateEvent],
      "Only Super Admin can view draft administration records in addition to public events.");

    response = await request("/api/tournaments", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "Unapproved" })
    });
    assert.equal(response.status, 401);

    for (const actor of ["ordinary-player", "team-captain", "league-admin", "platform-admin"]) {
      response = await request("/api/tournaments", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: `Private draft for ${actor}`, role: "super_admin", organizerId: "super-admin", createdBy: "super-admin" })
      }, actor);
      assert.equal(response.status, 201, `An authenticated ${actor} may create a private draft event without Super Admin intervention.`);
      assert.equal(storeCalls.at(-1)[1],actor,"The creator identity comes from the authenticated session, not request-body role or owner claims.");
      assert.equal((await response.json()).event.id,"created-event-id");
    }

    response = await request("/api/tournaments", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Approved", role: "ordinary", organizerId: "ordinary-player", createdBy: "ordinary-player" })
    }, "ordinary-player");
    assert.equal(response.status, 201);
    assert.deepEqual((await response.json()).event,
      { id: "created-event-id", name: "Approved", status: "draft" });

    const lifecycleBody = { status: "cancelled", reason: "A verified test lifecycle change." };
    response = await request("/api/tournaments/event-id/lifecycle", {
      method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(lifecycleBody)
    });
    assert.equal(response.status, 401, "An unauthenticated event mutation is rejected before store access.");
    assert.equal(storeCalls.some(([kind]) => kind === "lifecycle"), false);
    response = await request("/api/tournaments/event-id/lifecycle", {
      method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(lifecycleBody)
    }, "super-admin");
    assert.equal(response.status, 200, "An authenticated event manager can use the lifecycle API.");
    assert.equal((await response.json()).event.lifecycleStatus, "cancelled");
    assert.deepEqual(storeCalls.slice(0, 4), [
      ["list", null], ["list", "ordinary-player"], ["list", "platform-admin"], ["list", "super-admin"]
    ]);
    const createCalls = storeCalls.filter(([kind]) => kind === "create");
    assert.deepEqual(createCalls.map(([, actor]) => actor), [
      "ordinary-player", "team-captain", "league-admin", "platform-admin", "ordinary-player"
    ]);
    assert.deepEqual(storeCalls.at(-1),
      ["lifecycle", "super-admin", "event-id", "cancelled", { reason: "A verified test lifecycle change." }]);
    assert.equal(roleChecks.some(([kind]) => kind === "requireSuperAdmin"), false,
      "Creating an event draft uses authenticated creator identity; it does not require a platform-wide role.");
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("event administrator endpoints are session-bound and use owner/Super Admin store authorization", async () => {
  process.env.ALLOWED_ORIGINS = "http://localhost:5500";
  const { createApp } = await import("./server.js");
  const calls=[];
  const authorized=new Set(["event-owner","super-admin"]);
  const authorize=(actor)=>{
    if(!authorized.has(actor)) throw new LeagueStoreError(403,"You are not authorised for this event action.");
  };
  const store={
    async listVisibleEvents(actor){
      calls.push(["events",actor]);
      return actor==="event-owner"?[{id:"123e4567-e89b-42d3-a456-426614174030",canManageEventAdministrators:true}]:[];
    },
    async listEventAdministrators(actor,eventId){authorize(actor);calls.push(["list",actor,eventId]);return {administrators:[],history:[]};},
    async listEventAdministratorCandidates(actor,eventId,query){authorize(actor);calls.push(["candidates",actor,eventId,query]);return [{id:"registered-player",displayName:"Test Player"}];},
    async assignRole(actor,eventId,body){authorize(actor);calls.push(["assign",actor,eventId,body]);return {id:"assignment-id",role:body.role};},
    async revokeRole(actor,eventId,assignmentId,reason){authorize(actor);calls.push(["revoke",actor,eventId,assignmentId,reason]);return {id:assignmentId,revokedAt:"now"};}
  };
  const auth={api:{async getSession({headers}){
    const userId=headers.get("x-test-session");
    return userId?{user:{id:userId}}:null;
  }}};
  const app=createApp({getAuthInstance:async()=>auth,getMatchStore:async()=>store,getTournamentStore:async()=>store});
  const server=app.listen(0,"127.0.0.1");
  await new Promise(resolve=>server.once("listening",resolve));
  const base=`http://127.0.0.1:${server.address().port}`;
  const eventId="123e4567-e89b-42d3-a456-426614174030";
  const request=(path,options={},actor="")=>fetch(`${base}${path}`,{
    ...options,headers:{origin:"http://localhost:5500",...(actor?{"x-test-session":actor}:{}),...(options.headers||{})}
  });
  try {
    let response=await request(`/api/tournaments/${eventId}/administrators`);
    assert.equal(response.status,401,"Administrator history is not available to signed-out visitors.");
    response=await request(`/api/tournaments/${eventId}/administrators`,{},"event-owner");
    assert.equal(response.status,200);
    assert.match(response.headers.get("cache-control"),/no-store/i);
    response=await request(`/api/tournaments/${eventId}/administrator-candidates?q=Test`,{},"event-owner");
    assert.equal(response.status,200);
    assert.deepEqual((await response.json()).candidates,[{id:"registered-player",displayName:"Test Player"}]);
    response=await request(`/api/tournaments/${eventId}/assignments`,{
      method:"POST",headers:{"content-type":"application/json"},
      body:JSON.stringify({userId:"registered-player",role:"organiser",permissions:{manage_event:true},grantedBy:"super-admin"})
    },"event-owner");
    assert.equal(response.status,201);
    assert.equal(calls.find(([kind])=>kind==="assign")[1],"event-owner",
      "Grantor authority is derived from the authenticated session, not a client-supplied actor.");
    response=await request(`/api/tournaments/${eventId}/assignments/123e4567-e89b-42d3-a456-426614174031`,{
      method:"DELETE",headers:{"content-type":"application/json"},body:JSON.stringify({reason:"Role no longer needed"})
    },"super-admin");
    assert.equal(response.status,200,"A Super Admin retains appointment and revocation authority.");
    response=await request(`/api/tournaments/${eventId}/assignments`,{
      method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({userId:"another-account",role:"official",permissions:{manage_event:true}})
    },"appointed-event-admin");
    assert.equal(response.status,403,"An appointed event administrator cannot appoint additional administrators.");
    assert.equal(calls.some(([kind,actor])=>kind==="assign"&&actor==="appointed-event-admin"),false);
  } finally {
    server.closeAllConnections?.();
    await new Promise(resolve=>server.close(resolve));
  }
});

test("event fixture match route is session-bound, path-scoped and derives entrants/format in the store", async () => {
  const source = await readFile(new URL("./server.js", import.meta.url), "utf8");
  const start = source.indexOf('app.post("/api/tournaments/:eventId/draws/:drawId/fixtures/:fixtureId/match"');
  const end = source.indexOf('app.get("/api/tournaments/:eventId/audit"', start);
  assert.ok(start >= 0 && end > start, "A dedicated path-scoped event fixture match endpoint is registered.");
  const route = source.slice(start, end);
  assert.match(route, /req\.params\.eventId,req\.params\.drawId,req\.params\.fixtureId/);
  assert.match(route, /const session=await matchSession\(req\)/);
  assert.match(route, /if\(!session\) return res\.status\(401\)/);
  assert.match(route, /Object\.keys\(asRecord\(req\.body\)\)\.length/,
    "The endpoint does not accept client-authored entrant identity or match-format fields.");
  assert.match(route, /type:"tournament_flyer"[\s\S]*?tournamentEventId:req\.params\.eventId[\s\S]*?drawId:req\.params\.drawId[\s\S]*?drawFixtureId:req\.params\.fixtureId[\s\S]*?\{eventFixture:true\}/);
  assert.match(route,/Object\.keys\(asRecord\(req\.body\)\)\.length/,
    "The route rejects any client-supplied fixture participants or match format.");
  assert.doesNotMatch(route,/req\.body\.(?:userId|participants|raceTo|framePattern)/,
    "Players and the saved Race-to rule are derived only from event entries and rules.");
});

test("manual draw-fixture rescheduling is authenticated and accepts only a time and reason",async()=>{
  const source=await readFile(new URL("./server.js",import.meta.url),"utf8");
  const start=source.indexOf('app.put("/api/tournaments/:eventId/draws/:drawId/fixtures/:fixtureId/schedule"');
  const end=source.indexOf('app.post("/api/tournaments/:eventId/draws/:drawId/fixtures/:fixtureId/match"',start);
  assert.ok(start>=0&&end>start,"A dedicated persisted fixture scheduling route exists before saved-match creation.");
  const route=source.slice(start,end);
  assert.match(route,/\.every\(isUuid\)/);
  assert.match(route,/const session=await matchSession\(req\)/);
  assert.match(route,/if\(!session\) return res\.status\(401\)/);
  assert.match(route,/new Set\(\["scheduledAt","reason"\]\)/);
  assert.match(route,/rescheduleDrawFixture\(\s*session\.user\.id,req\.params\.eventId,req\.params\.drawId,req\.params\.fixtureId/);
  assert.match(route,/res\.status\(correction\.correction === "saved" \? 200 : 201\)\.json\(correction\)/,
    "A linked-match correction returns success, while an unlinked draw replacement returns its new draft identity.");
  assert.doesNotMatch(route,/req\.body\.(?:actorId|userId|matchId|venueId|venueTableId|sideOne|sideTwo)/,
    "Fixture identity, entrant sides and actor remain server-owned.");
});

test("automatic event-table route is session-bound and accepts no client-selected physical table",async()=>{
  const source=await readFile(new URL("./server.js",import.meta.url),"utf8");
  const start=source.indexOf('app.post("/api/tournaments/:eventId/table-assignments/auto"');
  const end=source.indexOf('app.delete("/api/tournaments/:eventId/table-assignments/:assignmentId"',start);
  assert.ok(start>=0&&end>start,"A dedicated automatic allocation route exists before manual release routing.");
  const route=source.slice(start,end);
  assert.match(route,/const session\s*=\s*await matchSession\(req\)/);
  assert.match(route,/if\s*\(!session\) return res\.status\(401\)/);
  assert.match(route,/\["matchId",\s*"startsAt",\s*"endsAt"\]/);
  assert.match(route,/allocateEventMatchTable\(session\.user\.id,\s*req\.params\.eventId,\s*body\)/);
  assert.doesNotMatch(route,/req\.body\.(?:venueId|venueTableId|actorId|userId|role)/,
    "The server selects venue inventory and uses only the authenticated session actor.");
});

test("event queue routes remain private, session-bound and limit client changes to queue controls",async()=>{
  const source=await readFile(new URL("./server.js",import.meta.url),"utf8");
  const start=source.indexOf('app.get("/api/tournaments/:eventId/table-queue"');
  const end=source.indexOf('app.post("/api/tournaments/:eventId/table-assignments/auto"',start);
  assert.ok(start>=0&&end>start,"Private queue viewing and audited queue controls are registered before table allocation.");
  const routes=source.slice(start,end);
  assert.match(routes,/await matchSession\(req\)/);
  assert.match(routes,/res\.status\(401\)/);
  assert.match(routes,/listEventMatchQueue\(session\.user\.id/);
  assert.match(routes,/changeEventMatchQueuePriority\(\s*session\.user\.id/);
  assert.match(routes,/cancelEventMatchQueue\(\s*session\.user\.id/);
  assert.match(routes,/promoteAvailableEventMatchQueue\(req\.params\.eventId,\s*session\.user\.id\)/);
  assert.match(routes,/Only a queue priority and reason can be submitted/);
  assert.match(routes,/Queue processing accepts no client-authored scheduling data/);
  assert.match(routes,/Cache-Control.*private, no-store/);
  assert.doesNotMatch(routes,/req\.body\.(?:actorId|userId|role|venueId|venueTableId)/,
    "The API derives actor identity from the session and does not accept physical table choices from the queue client.");
  const finalizeStart=source.indexOf('app.post("/api/matches/:matchId/finalize"');
  const finalizeEnd=source.indexOf('app.post("/api/matches/:matchId/money-acknowledgements"',finalizeStart);
  const finalize=source.slice(finalizeStart,finalizeEnd);
  assert.match(finalize,/finalizeMatch\(req\.params\.matchId,\s*session\.user\.id\)/);
  assert.match(finalize,/if\s*\(match\.tournamentEventId\)[\s\S]*?promoteAvailableEventMatchQueue\(match\.tournamentEventId,\s*session\.user\.id\)/,
    "A confirmed saved event result attempts bounded queue promotion under the authenticated finalizer identity.");
  assert.match(finalize,/Automatic promotion deferred; queue remains available/,
    "A queue failure after match completion is reported safely without reversing the saved result.");
});

test("public tournament database failures stay generic and log only safe operation diagnostics", async () => {
  process.env.ALLOWED_ORIGINS = "http://localhost:5500";
  const [{ createApp }, { createTournamentStore }] = await Promise.all([
    import("./server.js"), import("./tournament-store.js")
  ]);
  const calls = [];
  const diagnostics = [];
  const databaseError = Object.assign(
    new Error("function breakdish_event_has_permission does not exist; private event payload must not be logged"),
    { code: "42883", detail: "Sensitive SQL parameters and internal database metadata" }
  );
  const database = {
    async connect() {
      return {
        async query(sql) {
          calls.push(String(sql));
          if (String(sql).includes("SELECT e.*")) throw databaseError;
          return { rows: [] };
        },
        release() { calls.push("RELEASE"); }
      };
    }
  };
  const store = createTournamentStore(database, { diagnosticLogger: (entry) => diagnostics.push(entry) });
  const auth = { api: { async getSession() { return null; } } };
  const app = createApp({ getAuthInstance: async () => auth, getTournamentStore: async () => store });
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const response = await fetch(`${base}/api/tournaments`, { headers: { origin: "http://localhost:5500" } });
    assert.equal(response.status, 503);
    const responseBody = await response.text();
    assert.match(responseBody, /temporarily unavailable/i);
    assert.doesNotMatch(responseBody, /42883|breakdish_event_has_permission|private event payload|Sensitive SQL/);
    assert.equal(calls.length, 4);
    assert.equal(calls[0], "BEGIN READ ONLY");
    assert.match(calls[1], /publication_status='published'/);
    assert.equal(calls[2], "ROLLBACK");
    assert.equal(calls[3], "RELEASE");
    assert.equal(diagnostics.length, 1);
    assert.deepEqual(JSON.parse(diagnostics[0]), {
      event: "tournament-public-event-list-failed",
      stage: "database-query",
      category: "database-schema-or-query",
      sqlState: "42883"
    });
    assert.doesNotMatch(diagnostics[0], /private event payload|Sensitive SQL|breakdish_event_has_permission/);
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("venue APIs publish verified addresses only and protect suggestions and event table workflows", async () => {
  process.env.ALLOWED_ORIGINS = "http://localhost:5500";
  const { createApp } = await import("./server.js");
  const calls = [];
  const store = {
    async listVerifiedVenues(filters) {
      calls.push(["public-list", filters]);
      return [{ id: "venue-1", name: "Verified Hall", addressLines: ["1 Pool Road"], town: "Leeds", postcode: "LS1 1AA", verificationStatus: "verified" }];
    },
    async getVerifiedVenue() { throw new LeagueStoreError(404, "This verified venue could not be found."); },
    async submitVenueSuggestion(actorId, details) {
      calls.push(["suggest", actorId, details]);
      return { id: "pending-venue", name: details.name, verificationStatus: "pending" };
    },
    async listVenueSuggestions(actorId) { calls.push(["admin-list", actorId]); return [{ id: "pending-venue", verificationStatus: "pending" }]; },
    async addEventVenue(actorId, eventId, venueId) {
      calls.push(["event-venue", actorId, eventId, venueId]);
      if (actorId !== "event-organiser") throw new LeagueStoreError(403, "You are not authorised for this event action.");
      return { event_id: eventId, venue_id: venueId };
    }
  };
  const auth = { api: { async getSession({ headers }) {
    const id = headers.get("x-test-session");
    return id ? { user: { id } } : null;
  } } };
  const roles = { async requireSuperAdmin(actorId) {
    if (actorId !== "super-admin") throw new PlatformRoleError(403, "This action requires the BREAK DISH Super Admin.");
  } };
  const app = createApp({ getAuthInstance: async () => auth, getTournamentStore: async () => store, getPlatformRoleStore: async () => roles });
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const request = (path, options = {}, actor = "") => fetch(`${base}${path}`, {
    ...options,
    headers: { origin: "http://localhost:5500", ...(actor ? { "x-test-session": actor } : {}), ...(options.headers || {}) }
  });
  try {
    let response = await request("/api/venues?postcode=LS1%201AA");
    assert.equal(response.status, 200);
    assert.match(response.headers.get("cache-control"), /public/);
    const publicVenues = await response.json();
    assert.deepEqual(publicVenues.venues, [{
      id: "venue-1", name: "Verified Hall", addressLines: ["1 Pool Road"], town: "Leeds", postcode: "LS1 1AA", verificationStatus: "verified"
    }]);
    assert.doesNotMatch(JSON.stringify(publicVenues), /submittedBy|sourceDetails|userId|email|contact/i);
    assert.deepEqual(calls[0], ["public-list", { postcode: "LS1 1AA", town: null, limit: 50 }]);

    response = await request("/api/venues/123e4567-e89b-42d3-a456-426614174001");
    assert.equal(response.status, 404, "Unverified venues are not exposed by the public detail route.");

    response = await request("/api/venues/suggestions", { method: "POST", body: JSON.stringify({ name: "Unapproved" }), headers: { "content-type": "application/json" } });
    assert.equal(response.status, 401);
    response = await request("/api/venues/suggestions", {
      method: "POST", body: JSON.stringify({ name: "Suggested Hall", addressLines: ["2 New Road"], town: "York", postcode: "YO1 1AA" }),
      headers: { "content-type": "application/json" }
    }, "player-1");
    assert.equal(response.status, 201);
    assert.equal(calls.find(([kind]) => kind === "suggest")[1], "player-1", "The actor comes from the authenticated session.");

    response = await request("/api/platform/venues/suggestions");
    assert.equal(response.status, 401);
    response = await request("/api/platform/venues/suggestions", {}, "platform-admin");
    assert.equal(response.status, 403, "A platform role without Super Admin does not manage venue verification.");
    response = await request("/api/platform/venues/suggestions", {}, "super-admin");
    assert.equal(response.status, 200);
    assert.deepEqual((await response.json()).suggestions, [{ id: "pending-venue", verificationStatus: "pending" }]);

    const venueId = "123e4567-e89b-42d3-a456-426614174002";
    const eventId = "123e4567-e89b-42d3-a456-426614174003";
    response = await request(`/api/tournaments/${eventId}/venues`, {
      method: "POST", body: JSON.stringify({ venueId }), headers: { "content-type": "application/json" }
    }, "unrelated-user");
    assert.equal(response.status, 403, "Event venue assignment remains event-scoped.");
    response = await request(`/api/tournaments/${eventId}/venues`, {
      method: "POST", body: JSON.stringify({ venueId }), headers: { "content-type": "application/json" }
    }, "event-organiser");
    assert.equal(response.status, 201);
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
});

const sentEmails = [];
const providerResponses = [];
const emailSender = {
  async sendContactEmail(email) {
    sentEmails.push(email);
    const result = providerResponses.shift();
    if (result instanceof Error) throw result;
    if (result === false) throw new Error("private provider response");
  }
};

test("contact API emails accepted submissions and safely handles failures, abuse and validation", async () => {
  process.env.ALLOWED_ORIGINS = "http://localhost:5500";
  process.env.PORT = "0";
  const { start, shutDown } = await import("./server.js");
  let authHandlerCalls = 0;
  let receivedAuthBody;
  const fakeSessionsByCookie = new Map();
  let fakeAuthSession = null;
  const fakeAuth = {
    handler: async (request) => {
      authHandlerCalls++;
      receivedAuthBody = await request.text();
      return new Response(JSON.stringify({ ok: true }), { headers: { "content-type": "application/json" } });
    },
    api: {
      getSession: async ({ headers } = {}) => {
        const cookie = headers?.get?.("cookie") ?? "";
        return fakeSessionsByCookie.has(cookie) ? fakeSessionsByCookie.get(cookie) : fakeAuthSession;
      }
    }
  };
  let profileStoreCalls = 0;
  const leagueCalls = [];
  const leagueId = "123e4567-e89b-42d3-a456-426614174000";
  const profiles = new Map();
  const fakeProfileStore = {
    async getOrCreate(userId, accountName) {
      profileStoreCalls++;
      if (!profiles.has(userId)) profiles.set(userId, { userId, displayName: accountName, location: null, biography: null });
      return profiles.get(userId);
    },
    async update(userId, profile) {
      profileStoreCalls++;
      const updated = { userId, ...profile };
      profiles.set(userId, updated);
      return updated;
    }
  };
  const { LeagueStoreError } = await import("./league-store.js");
  const competitionCalls = [];
  const fakeCompetitionStore = {
    async getCompetition(id, viewerId) {
      competitionCalls.push(["getCompetition", id, viewerId]);
      return { league: { id, name: "Test League" }, viewerRole: viewerId === "player-1" ? "owner" : null, seasons: [] };
    },
    async createSeason(id, actorId, details) {
      if (actorId !== "player-1") throw new LeagueStoreError(403, "Only league managers can create seasons.");
      competitionCalls.push(["createSeason", id, actorId, details]);
      return { id: "season-1", leagueId: id, ...details, status: "draft" };
    },
    async updateSeason(id, actorId, details) {
      if (actorId !== "player-1") throw new LeagueStoreError(403, "Only league managers can update seasons.");
      competitionCalls.push(["updateSeason", id, actorId, details]);
      return { id, ...details };
    },
    async createDivision(id, actorId, name) {
      if (actorId !== "player-1") throw new LeagueStoreError(403, "Only league managers can create divisions.");
      competitionCalls.push(["createDivision", id, actorId, name]);
      return { id: "division-1", season_id: id, name };
    },
    async updateDivision(id, actorId, name) {
      if (actorId !== "player-1") throw new LeagueStoreError(403, "Only league managers can update divisions.");
      competitionCalls.push(["updateDivision", id, actorId, name]);
      return { id, name };
    },
    async createTeam(id, actorId, details) {
      if (actorId !== "player-1") throw new LeagueStoreError(403, "Only league managers can create teams.");
      competitionCalls.push(["createTeam", id, actorId, details]);
      return { id: "team-1", seasonId: id, ...details };
    },
    async updateTeam(id, actorId, details) {
      if (actorId !== "player-1") throw new LeagueStoreError(403, "Only league managers can update teams.");
      competitionCalls.push(["updateTeam", id, actorId, details]);
      return { id, ...details };
    },
    async eligiblePlayers(id, actorId) {
      if (actorId !== "player-1") throw new LeagueStoreError(403, "Only team captains or league managers can view eligible players.");
      competitionCalls.push(["eligiblePlayers", id, actorId]);
      return [];
    },
    async addTeamMember(id, actorId, userId) {
      if (actorId !== "player-1") throw new LeagueStoreError(403, "Only team captains or league managers can change rosters.");
      competitionCalls.push(["addTeamMember", id, actorId, userId]);
      return { membership: { teamId: id, userId, status: "active" }, repeated: false };
    },
    async removeTeamMember(id, actorId, userId) {
      if (actorId !== "player-1") throw new LeagueStoreError(403, "Only team captains or league managers can change rosters.");
      competitionCalls.push(["removeTeamMember", id, actorId, userId]);
      return { teamId: id, userId, status: "left" };
    },
    async assignCaptain(id, actorId, userId) {
      if (actorId !== "player-1") throw new LeagueStoreError(403, "Only league managers can assign captains.");
      competitionCalls.push(["assignCaptain", id, actorId, userId]);
      return { teamId: id, userId, role: "captain" };
    },
    async removeCaptain(id, actorId) {
      if (actorId !== "player-1") throw new LeagueStoreError(403, "Only league managers can remove captains.");
      competitionCalls.push(["removeCaptain", id, actorId]);
      return { teamId: id, role: "player" };
    }
  };
  const fakeLeagueStore = {
    async listPublic(viewerId) {
      leagueCalls.push(["listPublic", viewerId]);
      return [];
    },
    async getPublicById() {
      return { id: leagueId, name: "Test League" };
    },
    async listMine(userId) {
      leagueCalls.push(["listMine", userId]);
      if (userId === "ordinary-member") return [{ id: leagueId, viewerMembership: { role: "member", status: "active" }, viewerIsPlayer: false }];
      if (userId === "participating-admin") return [{ id: leagueId, viewerMembership: { role: "administrator", status: "active" }, viewerIsPlayer: true }];
      return [];
    },
    async listManaged(userId) {
      leagueCalls.push(["listManaged", userId]);
      if (userId === "league-owner") return [{ id: leagueId, viewerMembership: { role: "owner", status: "active" } }];
      if (userId === "league-admin" || userId === "participating-admin") return [{ id: leagueId, viewerMembership: { role: "administrator", status: "active" } }];
      return [];
    },
    async create(userId, details) {
      leagueCalls.push(["create", userId, details]);
      return { league: { id: leagueId, name: details.name }, membership: { userId, role: "owner", status: "active" } };
    },
    async join(id, userId) {
      leagueCalls.push(["join", id, userId]);
      return { membership: { leagueId: id, userId, role: "member", status: "pending" }, repeated: false };
    },
    async listPending(_id, actorId) {
      if (actorId !== "league-owner") throw new LeagueStoreError(403, "Only managers can view requests.");
      return [];
    },
    async listMembers(_id, actorId) {
      if (actorId !== "league-owner") throw new LeagueStoreError(403, "Only managers can view members.");
      return [];
    },
    async reviewRequest(_id, actorId) {
      if (actorId !== "league-owner") throw new LeagueStoreError(403, "Only managers can review requests.");
      return {};
    },
    async setMemberRole(_id, actorId) {
      if (actorId !== "league-owner") throw new LeagueStoreError(403, "Only the owner can manage roles.");
      return {};
    }
  };
  const server = await start({
    emailSender,
    getAuthInstance: async () => fakeAuth,
    getProfileStore: async () => fakeProfileStore,
    getLeagueStore: async () => fakeLeagueStore,
    getCompetitionStore: async () => fakeCompetitionStore
  });
  const endpoint = `http://127.0.0.1:${server.address().port}`;
  const send = (body, origin = "http://localhost:5500", ip = "198.51.100.1") => fetch(`${endpoint}/api/contact`, {
    method: "POST",
    headers: { "content-type": "application/json", origin, "x-forwarded-for": ip },
    body: JSON.stringify(body)
  });

  try {
    let response = await fetch(`${endpoint}/healthz`, { headers: { origin: "http://localhost:5500" } });
    assert.equal(response.status, 200);

    response = await fetch(`${endpoint}/api/auth/get-session`, { headers: { origin: "http://localhost:5500" } });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("access-control-allow-credentials"), "true");

    const authPayload = JSON.stringify({ email: "player@example.com", password: "correct-horse-battery-staple", rememberMe: true });
    response = await fetch(`${endpoint}/api/auth/sign-in/email`, {
      method: "POST",
      headers: { origin: "http://localhost:5500", "content-type": "application/json" },
      body: authPayload
    });
    assert.equal(response.status, 200);
    assert.equal(receivedAuthBody, authPayload, "The size guard should preserve the body Better Auth receives.");

    const noRememberPayload = JSON.stringify({ email: "player@example.com", password: "correct-horse-battery-staple", rememberMe: false });
    response = await fetch(`${endpoint}/api/auth/sign-in/email`, {
      method: "POST",
      headers: { origin: "http://localhost:5500", "content-type": "application/json" },
      body: noRememberPayload
    });
    assert.equal(response.status, 200);
    assert.equal(receivedAuthBody, noRememberPayload, "The API must forward Remember me unchecked unchanged to Better Auth.");

    const authCallsBeforeOversizedBodies = authHandlerCalls;
    response = await fetch(`${endpoint}/api/auth/sign-in/email`, {
      method: "POST",
      headers: { origin: "http://localhost:5500", "content-type": "application/json" },
      body: JSON.stringify({ payload: "x".repeat(13 * 1024) })
    });
    assert.equal(response.status, 413, "Oversized requests with Content-Length should be rejected.");

    response = await fetch(`${endpoint}/api/auth/sign-in/email`, {
      method: "POST",
      headers: { origin: "http://localhost:5500", "content-type": "application/json" },
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(JSON.stringify({ payload: "x".repeat(13 * 1024) })));
          controller.close();
        }
      }),
      duplex: "half"
    });
    assert.equal(response.status, 413, "Oversized chunked requests should be rejected by actual byte count.");
    assert.equal(authHandlerCalls, authCallsBeforeOversizedBodies, "Oversized requests must not reach Better Auth.");

    response = await fetch(`${endpoint}/api/me`, { headers: { origin: "http://localhost:5500" } });
    assert.equal(response.status, 401);

    response = await fetch(`${endpoint}/api/leagues`, { headers: { origin: "http://localhost:5500" } });
    assert.equal(response.status, 200, "The public league directory should be available without a session.");
    assert.deepEqual(leagueCalls.at(-1), ["listPublic", null]);
    response = await fetch(`${endpoint}/api/leagues/not-a-uuid`, { headers: { origin: "http://localhost:5500" } });
    assert.equal(response.status, 400);
    response = await fetch(`${endpoint}/api/leagues`, {
      method: "POST",
      headers: { origin: "http://localhost:5500", "content-type": "application/json" },
      body: JSON.stringify({ name: "Unauthorised League" })
    });
    assert.equal(response.status, 401, "Anonymous users must not create leagues.");

    fakeAuthSession = {
      user: { id: "player-1", name: "Test Player", email: "player@example.com", emailVerified: true, image: null },
      session: { token: "must-not-leak", expiresAt: "2030-01-01T00:00:00.000Z" }
    };
    response = await fetch(`${endpoint}/api/me`, { headers: { origin: "http://localhost:5500" } });
    assert.equal(response.status, 200);
    const currentUser = await response.json();
    assert.equal(currentUser.user.email, "player@example.com");
    assert.equal(currentUser.session.expiresAt, "2030-01-01T00:00:00.000Z");
    assert.doesNotMatch(JSON.stringify(currentUser), /must-not-leak/);

    response = await fetch(`${endpoint}/api/leagues`, {
      method: "POST",
      headers: { origin: "http://localhost:5500", "content-type": "application/json" },
      body: JSON.stringify({
        name: "  Tuesday League  ",
        description: " Pool night ",
        location: " Leeds ",
        joinPolicy: "approval",
        createdBy: "another-user",
        slug: "attacker-chosen-slug",
        status: "active"
      })
    });
    assert.equal(response.status, 201);
    const createdLeague = await response.json();
    assert.equal(createdLeague.membership.userId, "player-1");
    assert.equal(createdLeague.membership.role, "owner");
    assert.deepEqual(leagueCalls.at(-1), ["create", "player-1", {
      name: "Tuesday League", description: "Pool night", location: "Leeds", joinPolicy: "approval"
    }], "The API must ignore client-supplied creator, slug and status values.");

    response = await fetch(`${endpoint}/api/leagues`, {
      method: "POST",
      headers: { origin: "http://localhost:5500", "content-type": "application/json" },
      body: JSON.stringify({ name: "Valid Name", joinPolicy: "owner" })
    });
    assert.equal(response.status, 400, "Unsupported membership policies must be rejected.");

    response = await fetch(`${endpoint}/api/leagues/${leagueId}/join`, {
      method: "POST",
      headers: { origin: "http://localhost:5500", "content-type": "application/json" },
      body: "{}"
    });
    assert.equal(response.status, 201);
    assert.deepEqual(leagueCalls.at(-1), ["join", leagueId, "player-1"]);

    response = await fetch(`${endpoint}/api/me/leagues`, { headers: { origin: "http://localhost:5500" } });
    assert.equal(response.status, 200);
    const sessionBeforeLeagueViews = fakeAuthSession;
    fakeAuthSession = null;
    response = await fetch(`${endpoint}/api/me/leagues`, { headers: { origin: "http://localhost:5500" } });
    assert.equal(response.status, 401, "My Leagues must require a server-validated session.");
    response = await fetch(`${endpoint}/api/me/managed-leagues`, { headers: { origin: "http://localhost:5500" } });
    assert.equal(response.status, 401, "The Admin Control Centre API must require a server-validated session.");

    fakeAuthSession = { user: { id: "ordinary-member" }, session: {} };
    response = await fetch(`${endpoint}/api/me/leagues`, { headers: { origin: "http://localhost:5500" } });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).leagues[0].viewerMembership.role, "member");
    response = await fetch(`${endpoint}/api/me/managed-leagues?userId=league-owner`, { headers: { origin: "http://localhost:5500" } });
    assert.equal(response.status, 200);
    assert.deepEqual((await response.json()).leagues, [], "An ordinary member must not receive another user's managed leagues.");
    assert.deepEqual(leagueCalls.at(-1), ["listManaged", "ordinary-member"], "The API derives identity from the authenticated session, not the request query.");

    fakeAuthSession = { user: { id: "league-admin" }, session: {} };
    response = await fetch(`${endpoint}/api/me/managed-leagues`, { headers: { origin: "http://localhost:5500" } });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).leagues[0].viewerMembership.role, "administrator");

    fakeAuthSession = { user: { id: "league-owner" }, session: {} };
    response = await fetch(`${endpoint}/api/me/managed-leagues`, { headers: { origin: "http://localhost:5500" } });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).leagues[0].viewerMembership.role, "owner", "The owner role must remain visibly distinct from Administrator.");

    fakeAuthSession = { user: { id: "participating-admin" }, session: {} };
    response = await fetch(`${endpoint}/api/me/leagues`, { headers: { origin: "http://localhost:5500" } });
    const overlapMembership = (await response.json()).leagues[0];
    assert.equal(overlapMembership.viewerIsPlayer, true);
    assert.equal(overlapMembership.viewerMembership.role, "administrator");
    response = await fetch(`${endpoint}/api/me/managed-leagues`, { headers: { origin: "http://localhost:5500" } });
    assert.equal((await response.json()).leagues[0].viewerMembership.role, "administrator",
      "A participating administrator can appear in both user contexts.");
    fakeAuthSession = sessionBeforeLeagueViews;

    response = await fetch(`${endpoint}/api/leagues/${leagueId}/requests`, { headers: { origin: "http://localhost:5500" } });
    assert.equal(response.status, 403, "A member must not view private join requests.");
    response = await fetch(`${endpoint}/api/leagues/${leagueId}/requests/other-user`, {
      method: "POST",
      headers: { origin: "http://localhost:5500", "content-type": "application/json" },
      body: JSON.stringify({ action: "approve" })
    });
    assert.equal(response.status, 403, "A member must not approve another player's request.");
    response = await fetch(`${endpoint}/api/leagues/${leagueId}/members/other-user/role`, {
      method: "PATCH",
      headers: { origin: "http://localhost:5500", "content-type": "application/json" },
      body: JSON.stringify({ role: "administrator" })
    });
    assert.equal(response.status, 403, "A member must not promote themselves or another player.");

    fakeAuthSession = null;
    response = await fetch(`${endpoint}/api/leagues/${leagueId}/competition`, { headers: { origin: "http://localhost:5500" } });
    assert.equal(response.status, 200, "Public league competition structure can be viewed without signing in.");
    assert.deepEqual(competitionCalls.at(-1), ["getCompetition", leagueId, null]);
    response = await fetch(`${endpoint}/api/leagues/${leagueId}/seasons`, {
      method: "POST", headers: { origin: "http://localhost:5500", "content-type": "application/json" },
      body: JSON.stringify({ name: "Anonymous season" })
    });
    assert.equal(response.status, 401, "Season creation requires a signed-in league manager.");

    fakeAuthSession = {
      user: { id: "league-member", name: "League Member", email: "member@example.com", emailVerified: true, image: null },
      session: { token: "member-token", expiresAt: "2030-01-01T00:00:00.000Z" }
    };
    response = await fetch(`${endpoint}/api/leagues/${leagueId}/seasons`, {
      method: "POST", headers: { origin: "http://localhost:5500", "content-type": "application/json" },
      body: JSON.stringify({ name: "Member Season" })
    });
    assert.equal(response.status, 403, "A regular league member cannot create a season.");

    fakeAuthSession = {
      user: { id: "player-1", name: "Test Player", email: "player@example.com", emailVerified: true, image: null },
      session: { token: "must-not-leak", expiresAt: "2030-01-01T00:00:00.000Z" }
    };
    response = await fetch(`${endpoint}/api/leagues/${leagueId}/seasons`, {
      method: "POST", headers: { origin: "http://localhost:5500", "content-type": "application/json" },
      body: JSON.stringify({ name: "Invalid Date Season", startsOn: "2026-02-30" })
    });
    assert.equal(response.status, 400, "Invalid calendar dates must be rejected before reaching the store.");
    response = await fetch(`${endpoint}/api/leagues/${leagueId}/seasons`, {
      method: "POST", headers: { origin: "http://localhost:5500", "content-type": "application/json" },
      body: JSON.stringify({ name: "2026 Season", startsOn: "2026-01-01", endsOn: "2025-12-31" })
    });
    assert.equal(response.status, 400, "Season date ranges must be ordered.");
    response = await fetch(`${endpoint}/api/leagues/${leagueId}/seasons`, {
      method: "POST", headers: { origin: "http://localhost:5500", "content-type": "application/json" },
      body: JSON.stringify({ name: "  2026 Season  ", startsOn: "2026-01-01", endsOn: "2026-12-31" })
    });
    assert.equal(response.status, 201);
    assert.deepEqual(competitionCalls.at(-1), ["createSeason", leagueId, "player-1", {
      name: "2026 Season", startsOn: "2026-01-01", endsOn: "2026-12-31"
    }]);
    response = await fetch(`${endpoint}/api/seasons/123e4567-e89b-42d3-a456-426614174000`, {
      method: "PATCH", headers: { origin: "http://localhost:5500", "content-type": "application/json" },
      body: JSON.stringify({ status: "archived" })
    });
    assert.equal(response.status, 400, "Season statuses outside the supported lifecycle must fail validation.");
    response = await fetch(`${endpoint}/api/seasons/123e4567-e89b-42d3-a456-426614174000/divisions`, {
      method: "POST", headers: { origin: "http://localhost:5500", "content-type": "application/json" },
      body: JSON.stringify({ name: "Premier" })
    });
    assert.equal(response.status, 201);
    response = await fetch(`${endpoint}/api/seasons/123e4567-e89b-42d3-a456-426614174000/teams`, {
      method: "POST", headers: { origin: "http://localhost:5500", "content-type": "application/json" },
      body: JSON.stringify({ name: "Team A", divisionId: "not-a-uuid" })
    });
    assert.equal(response.status, 400, "Invalid division associations must fail validation.");
    response = await fetch(`${endpoint}/api/teams/${leagueId}/captain`, {
      method: "PUT", headers: { origin: "http://localhost:5500", "content-type": "application/json" }, body: "{}"
    });
    assert.equal(response.status, 400, "Captain assignments require a registered player ID.");

    fakeAuthSession = null;
    const callsBeforeAnonymousProfile = profileStoreCalls;
    let profileRequestOrdinal = 0;
    const nextProfileHeaders = (extra = {}) => ({
      origin: "http://localhost:5500",
      "x-forwarded-for": `203.0.113.${++profileRequestOrdinal}`,
      ...extra
    });
    response = await fetch(`${endpoint}/api/me/profile`, { headers: nextProfileHeaders() });
    assert.equal(response.status, 401);
    response = await fetch(`${endpoint}/api/me/profile`, {
      method: "PUT",
      headers: nextProfileHeaders({ "content-type": "application/json" }),
      body: JSON.stringify({ displayName: "Unauthorised" })
    });
    assert.equal(response.status, 401);
    assert.equal(profileStoreCalls, callsBeforeAnonymousProfile, "Unauthenticated users must not access the profile store.");

    fakeAuthSession = {
      user: { id: "player-1", name: "Test Player", email: "player@example.com", emailVerified: true, image: null },
      session: { token: "must-not-leak", expiresAt: "2030-01-01T00:00:00.000Z" }
    };
    const profileSessionA = fakeAuthSession;
    const profileSessionB = {
      user: { id: "player-2", name: "Second Test Player", email: "second-player@example.com", emailVerified: true, image: null },
      session: { token: "also-must-not-leak", expiresAt: "2030-01-01T00:00:00.000Z" }
    };
    const profileCookieA = "breakdish-test-session=player-a";
    const profileCookieB = "breakdish-test-session=player-b";
    const expiredProfileCookie = "breakdish-test-session=expired";
    fakeSessionsByCookie.set(profileCookieA, profileSessionA);
    fakeSessionsByCookie.set(profileCookieB, profileSessionB);
    fakeSessionsByCookie.set(expiredProfileCookie, null);

    response = await fetch(`${endpoint}/api/me/profile`, {
      headers: nextProfileHeaders({ cookie: profileCookieA })
    });
    assert.equal(response.status, 200);
    let profileBody = await response.json();
    assert.equal(profileBody.profile.userId, "player-1");
    assert.equal(profileBody.profile.displayName, "Test Player");

    response = await fetch(`${endpoint}/api/me/profile?userId=player-1`, {
      headers: nextProfileHeaders({ cookie: profileCookieB })
    });
    assert.equal(response.status, 200, "A valid second session must remain scoped to its own profile despite a forged query ID.");
    profileBody = await response.json();
    assert.equal(profileBody.profile.userId, "player-2");
    assert.equal(profileBody.profile.displayName, "Second Test Player");

    response = await fetch(`${endpoint}/api/me/profile`, {
      method: "PUT",
      headers: nextProfileHeaders({ cookie: profileCookieA, "content-type": "application/json" }),
      body: JSON.stringify({ userId: "player-2", displayName: "  Alex Player  ", location: " Leeds ", biography: " Loves pool. " })
    });
    assert.equal(response.status, 200);
    profileBody = await response.json();
    assert.equal(profileBody.profile.userId, "player-1", "The profile owner must come from the authenticated session.");
    assert.equal(profileBody.profile.displayName, "Alex Player");
    assert.equal(profileBody.profile.location, "Leeds");
    assert.equal(profileBody.profile.biography, "Loves pool.");

    response = await fetch(`${endpoint}/api/me/profile?userId=player-1`, {
      headers: nextProfileHeaders({ cookie: profileCookieB })
    });
    assert.equal(response.status, 200);
    profileBody = await response.json();
    assert.equal(profileBody.profile.userId, "player-2");
    assert.equal(profileBody.profile.displayName, "Second Test Player",
      "Player A's forged target ID cannot change Player B's saved profile.");

    response = await fetch(`${endpoint}/api/me/profile?userId=player-1`, {
      method: "PUT",
      headers: nextProfileHeaders({ cookie: profileCookieB, "content-type": "application/json" }),
      body: JSON.stringify({ userId: "player-1", displayName: "Second Player Own Edit", location: "York", biography: "Own profile only." })
    });
    assert.equal(response.status, 200);
    profileBody = await response.json();
    assert.equal(profileBody.profile.userId, "player-2", "The second player's session, not supplied IDs, chooses the update owner.");
    assert.equal(profileBody.profile.displayName, "Second Player Own Edit");

    response = await fetch(`${endpoint}/api/me/profile?userId=player-2`, {
      headers: nextProfileHeaders({ cookie: profileCookieA })
    });
    assert.equal(response.status, 200);
    profileBody = await response.json();
    assert.equal(profileBody.profile.userId, "player-1", "The first player's session cannot read the second player's profile.");
    assert.equal(profileBody.profile.displayName, "Alex Player");

    const profilesBeforeExpiredSession = new Map([...profiles].map(([userId, profile]) => [userId, { ...profile }]));
    const profileStoreCallsBeforeExpiredSession = profileStoreCalls;
    response = await fetch(`${endpoint}/api/me/profile?userId=player-1`, {
      headers: nextProfileHeaders({ cookie: expiredProfileCookie })
    });
    assert.equal(response.status, 401, "An expired session cannot read either player's profile.");
    response = await fetch(`${endpoint}/api/me/profile?userId=player-1`, {
      method: "PUT",
      headers: nextProfileHeaders({ cookie: expiredProfileCookie, "content-type": "application/json" }),
      body: JSON.stringify({ userId: "player-1", displayName: "Expired session edit" })
    });
    assert.equal(response.status, 401, "An expired session cannot update either player's profile.");
    assert.equal(profileStoreCalls, profileStoreCallsBeforeExpiredSession,
      "An expired session must be rejected before the profile store is accessed.");
    assert.deepEqual(profiles, profilesBeforeExpiredSession,
      "A rejected expired-session write must leave both players' profiles unchanged.");

    response = await fetch(`${endpoint}/api/me/profile`, {
      method: "PUT",
      headers: nextProfileHeaders({ "content-type": "application/json" }),
      body: JSON.stringify({ displayName: "   " })
    });
    assert.equal(response.status, 400);
    response = await fetch(`${endpoint}/api/me/profile`, {
      method: "PUT",
      headers: nextProfileHeaders({ "content-type": "application/json" }),
      body: JSON.stringify({ displayName: "x".repeat(81) })
    });
    assert.equal(response.status, 400);
    response = await fetch(`${endpoint}/api/me/profile`, {
      method: "PUT",
      headers: nextProfileHeaders({ "content-type": "application/json" }),
      body: JSON.stringify({ displayName: "Valid Name", location: "x".repeat(121) })
    });
    assert.equal(response.status, 400);
    response = await fetch(`${endpoint}/api/me/profile`, {
      method: "PUT",
      headers: nextProfileHeaders({ "content-type": "application/json" }),
      body: JSON.stringify({ displayName: "Valid Name", biography: "x".repeat(501) })
    });
    assert.equal(response.status, 400);
    const rateLimitTestIp = "203.0.113.240";
    for (let attempt = 0; attempt < 30; attempt++) {
      response = await fetch(`${endpoint}/api/me/profile`, {
        headers: { origin: "http://localhost:5500", "x-forwarded-for": rateLimitTestIp }
      });
      assert.equal(response.status, 200);
    }
    response = await fetch(`${endpoint}/api/me/profile`, {
      headers: { origin: "http://localhost:5500", "x-forwarded-for": rateLimitTestIp }
    });
    assert.equal(response.status, 429, "Profile endpoints should apply the configured per-connection rate limit.");
    fakeAuthSession = null;

    response = await fetch(`${endpoint}/api/contact`, {
      method: "OPTIONS",
      headers: { origin: "http://localhost:5500", "access-control-request-method": "POST" }
    });
    assert.equal(response.status, 204);
    assert.equal(response.headers.get("access-control-allow-origin"), "http://localhost:5500");

    const enquiry = {
      name: "Alex Player",
      email: "alex@example.com",
      subject: "League or competition",
      message: "Please send me the league details."
    };
    response = await send(enquiry, undefined, "198.51.100.1");
    assert.equal(response.status, 202);
    assert.deepEqual(sentEmails[0], enquiry);

    providerResponses.push(false);
    response = await send(enquiry, undefined, "198.51.100.2");
    assert.equal(response.status, 503);
    let errorBody = await response.text();
    assert.match(errorBody, /temporarily unavailable/i);
    assert.doesNotMatch(errorBody, /private provider response/);

    response = await send({ ...enquiry, email: "not-an-email" }, undefined, "198.51.100.4");
    assert.equal(response.status, 400);
    response = await send({ ...enquiry, subject: "Other" }, undefined, "198.51.100.5");
    assert.equal(response.status, 400);
    response = await send({ ...enquiry, message: " " }, undefined, "198.51.100.6");
    assert.equal(response.status, 400);
    response = await send({ website: "filled by bot" }, undefined, "198.51.100.7");
    assert.equal(response.status, 202);
    assert.equal(sentEmails.length, 2);

    for (let attempt = 0; attempt < 5; attempt++) {
      response = await send(enquiry, undefined, "198.51.100.99");
      assert.equal(response.status, 202);
    }
    response = await send(enquiry, undefined, "198.51.100.99");
    assert.equal(response.status, 429);
    response = await send(enquiry, "https://untrusted.example");
    assert.equal(response.status, 403);

    response = await send({ ...enquiry, message: "x".repeat(13_000) });
    assert.equal(response.status, 413);
  } finally {
    await shutDown();
  }
});
