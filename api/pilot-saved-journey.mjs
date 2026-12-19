// Called only from the coordinated integration scenario after its DB-01–04 checks.
// No CLI, independent connection, credential input or persistent feature flag.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createAuth } from "./auth-factory.js";
import { createApp } from "./server.js";
import { createMatchStore } from "./match-store.js";
import { createPracticeInvitationStore } from "./practice-invitation-store.js";
import { createTournamentStore } from "./tournament-store.js";
import { calculateRaceToSets, formatElapsedMatchTime, formatCurrentFrameElapsedTime } from "../match-scoreboard-core.mjs";

async function checkHttp(runtime, eventId, privateMatchId) {
  let auth;
  const app = createApp({
    getAuthInstance: async () => auth,
    getMatchStore: async () => createMatchStore(runtime, { scoringControlEnabled: true, scopedCorrectionFunctions: true }),
    getTournamentStore: async () => createTournamentStore(runtime, { flyerAttendanceEnabled: true,
      textPhysicalTableIdentitiesEnabled: true, venueTableMetadataEnabled: true })
  });
  const server = app.listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
    const address = server.address();
    assert.equal(address.address, "127.0.0.1");
    const origin = "http://127.0.0.1:" + address.port;
    auth = createAuth({ database: runtime, env: {
      NODE_ENV: "test", BETTER_AUTH_URL: origin, ALLOWED_ORIGINS: origin,
      BETTER_AUTH_SECRET: randomBytes(48).toString("hex")
    } });
    const read = path => fetch(origin + path, {
      redirect: "error", signal: AbortSignal.timeout(6000), headers: { connection: "close" }
    });
    const response = await read("/api/tournaments/" + eventId);
    assert.equal(response.status, 200);
    assert.match(response.headers.get("cache-control"), /no-store/u);
    const { event } = await response.json();
    assert.equal(event.id, eventId);
    assert.equal(event.capacity, 8);
    assert.equal(event.rulesSnapshot.entryFeePence, 0);
    assert.equal(Object.hasOwn(event.rulesSnapshot, "availableTableIds"), false);
    const denied = await read("/api/matches/" + privateMatchId);
    assert.equal(denied.status, 401);
    assert.equal(Object.hasOwn(await denied.json(), "frames"), false);
  } finally {
    if (server.listening) await new Promise((resolve, reject) =>
      server.close(error => error ? reject(error) : resolve()));
    assert.equal(server.listening, false);
  }
}

export async function verifySavedPilotJourney(runtime, { firstOperator, secondOperator, eventId }) {
  assert.equal(process.env.NODE_ENV, "test");
  assert.equal(process.env.BREAKDISH_COORDINATED_DB_01_04_ONLY, "1");
  const identity = await runtime.query(`SELECT current_database() AS db, current_user AS role,
    session_user=current_user AND inet_server_addr() = '127.0.0.1'::inet AND
    (SELECT ssl FROM pg_catalog.pg_stat_ssl WHERE pid=pg_backend_pid()) AS secure`);
  assert.deepEqual(identity.rows, [{ db: "breakdish_event_engine_025_test", role: "breakdish_api_runtime_test", secure: true }]);
  const openStore = () => createMatchStore(runtime, { scoringControlEnabled: true, oneVisitClearanceEnabled: true,
    scopedCorrectionFunctions: true });
  const store = openStore();
  const invitations = createPracticeInvitationStore(runtime, store);
  const invite = await invitations.create(firstOperator, {
    formatName: "Pilot saved-frame replay", raceTo: 4,
    frames: Array.from({ length: 7 }, (_, i) => ({ frameNumber: i + 1, type: "singles" }))
  });
  await invitations.respond(secondOperator, invite.shareToken, "accept");
  const { match: created } = await invitations.confirm(firstOperator, invite.invitation.id);
  const id = created.match.id;
  let state = await store.startMatch(id, firstOperator);
  const sequence = [1, 1, 2, 2, 1, 1];
  for (const [index, winnerSide] of sequence.entries()) {
    const frame = index + 1;
    for (const [side, user] of [[1, firstOperator], [2, secondOperator]]) {
      state = await store.setFramePlayers(id, frame, firstOperator, {
        side, players: [user], expectedRevision: state.match.revision
      });
    }
    state = await store.completeFrame(id, frame, firstOperator, {
      outcome: "played", winnerSide, expectedRevision: state.match.revision,
      ...(index === 0 ? { dishEvent: "one_visit_clearance", dishPlayerId: firstOperator } : {})
    });
    const recovered = await openStore().getMatch(id, secondOperator);
    const saved = recovered.frames.filter(row => row.status === "completed");
    assert.deepEqual(saved.map(row => row.winnerSide), sequence.slice(0, frame));
    assert.equal(recovered.match.revision, state.match.revision);
    assert.equal(saved.at(-1).timingStatus, "recorded");
    assert.ok(Number.isFinite(saved.at(-1).durationMilliseconds) && saved.at(-1).durationMilliseconds >= 0);
    // This tests the real set calculator on freshly loaded database results.
    // It does not enable a persisted sets format or reinterpret official results.
    const sets = calculateRaceToSets({ setsToWin: 2, framesToWin: 2, results: saved });
    assert.deepEqual([sets.homeSets, sets.awaySets], [[0,0],[1,0],[1,0],[1,1],[1,1],[2,1]][index]);
    assert.equal(sets.winnerSide, frame === 6 ? 1 : null);
    if (frame < 6) {
      const clock = new Date(saved.at(-1).completedAt).getTime() + 5000;
      assert.equal(formatCurrentFrameElapsedTime(recovered.match, recovered.frames, clock), "00:00:05");
    }
  }
  state = await store.confirmSide(id, firstOperator, 1, state.match.revision);
  state = await store.confirmSide(id, secondOperator, 2, state.match.revision);
  await store.finalizeMatch(id, firstOperator, state.match.revision);
  const final = await openStore().getMatch(id, firstOperator);
  assert.equal(final.match.status, "completed");
  assert.equal(final.match.winnerSide, 1);
  const finishedClock = formatElapsedMatchTime(final.match);
  assert.match(finishedClock, /^\d{2}:\d{2}:\d{2}$/u);
  assert.equal(formatElapsedMatchTime(final.match, Date.now() + 600000), finishedClock);
  await checkHttp(runtime, eventId, id);
}
