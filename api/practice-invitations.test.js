import test from "node:test";
import assert from "node:assert/strict";
import { createPracticeInvitationToken, digestPracticeInvitationToken } from "./practice-invitation-store.js";
import { buildPracticeInvitationPayload } from "../practice-invitations.mjs";

const invitationId = "123e4567-e89b-42d3-a456-426614174080";

test("Practice invitation tokens are high-entropy one-time values and only digests are suitable for storage", () => {
  const token = createPracticeInvitationToken();
  assert.match(token, /^[A-Za-z0-9_-]{43}$/);
  const digest = digestPracticeInvitationToken(token);
  assert.ok(Buffer.isBuffer(digest));
  assert.equal(digest.length, 32);
  assert.notEqual(digest.toString("base64url"), token);
  assert.equal(digestPracticeInvitationToken("short"), null);
  assert.equal(digestPracticeInvitationToken(`${token}!`), null);
});

test("the Practice frontend builds only the supported bounded Singles Race-to format", () => {
  const payload = buildPracticeInvitationPayload({ formatName: "  Friendly singles  ", raceTo: "3" });
  assert.equal(payload.formatName, "Friendly singles");
  assert.equal(payload.raceTo, 3);
  assert.deepEqual(payload.frames, [1, 2, 3, 4, 5].map((frameNumber) => ({ frameNumber, type: "singles" })));
  assert.throws(() => buildPracticeInvitationPayload({ formatName: " ", raceTo: 1 }), /format name/);
  assert.throws(() => buildPracticeInvitationPayload({ formatName: "Practice", raceTo: 251 }), /Race-to target/);
});

test("Practice invitation API requires a session and rejects arbitrary direct Practice match participants", async () => {
  process.env.ALLOWED_ORIGINS = "http://localhost:5500";
  const { createApp } = await import("./server.js");
  const calls = [];
  const auth = { api: { async getSession({ headers }) {
    const id = headers.get("x-test-session");
    return id ? { user: { id } } : null;
  } } };
  const app = createApp({
    getAuthInstance: async () => auth,
    getPracticeInvitationStore: async () => ({
      async create(actorId, details) { calls.push(["create", actorId, details]); return { invitation: { id: invitationId }, shareToken: "synthetic-one-time-token" }; },
      async list(actorId) { calls.push(["list", actorId]); return { invitations: [] }; },
      async preview(actorId, token) { calls.push(["preview", actorId, token]); return { invitation: { creatorName: "Creator", formatName: "Practice", raceTo: 1 } }; },
      async respond(actorId, token, decision) { calls.push(["respond", actorId, token, decision]); return { status: decision === "accept" ? "accepted_pending_creator" : "declined" }; },
      async confirm(actorId, id) { calls.push(["confirm", actorId, id]); return { match: { match: { id: "match-1" } } }; },
      async cancel(actorId, id) { calls.push(["cancel", actorId, id]); return { status: "cancelled" }; }
    }),
    getMatchStore: async () => ({ async createMatch(...args) { calls.push(["direct-match", ...args]); } })
  });
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const request = (path, options = {}) => fetch(`${base}${path}`, {
    ...options,
    headers: { "content-type": "application/json", ...(options.headers || {}) }
  });
  try {
    let response = await request("/api/me/practice-invitations", { method: "POST", body: "{}" });
    assert.equal(response.status, 401);
    response = await request("/api/matches", {
      method: "POST", headers: { "x-test-session": "creator" },
      body: JSON.stringify({ type: "practice", participants: [{ userId: "victim-a" }, { userId: "victim-b" }] })
    });
    assert.equal(response.status, 403);
    assert.equal(calls.some(([name]) => name === "direct-match"), false,
      "The ordinary match endpoint rejects Practice before any match store/database call.");

    response = await request("/api/me/practice-invitations", {
      method: "POST", headers: { "x-test-session": "creator" },
      body: JSON.stringify({ formatName: "Practice", raceTo: 1, frames: [{ type: "singles" }], creatorUserId: "forged", participantIds: ["forged"] })
    });
    assert.equal(response.status, 201, await response.clone().text());
    assert.match(response.headers.get("cache-control"), /no-store/i);
    assert.equal((await response.json()).shareToken, "synthetic-one-time-token");
    assert.deepEqual(calls.find(([name]) => name === "create"), ["create", "creator", {
      formatName: "Practice", raceTo: 1, frames: [{ type: "singles" }]
    }], "The route derives creator identity from the authenticated session and strips participant/account fields.");

    response = await request("/api/me/practice-invitations", { headers: { "x-test-session": "recipient" } });
    assert.equal(response.status, 200);
    assert.doesNotMatch(await response.text(), /synthetic-one-time-token|creator|recipient/,
      "The list route does not echo raw tokens or account identifiers.");

    response = await request("/api/practice-invitations/preview", {
      method: "POST", headers: { "x-test-session": "recipient" }, body: JSON.stringify({ token: "synthetic-token" })
    });
    assert.equal(response.status, 200);
    assert.match(response.headers.get("cache-control"), /no-store/i);
    response = await request("/api/practice-invitations/respond", {
      method: "POST", headers: { "x-test-session": "recipient" }, body: JSON.stringify({ token: "synthetic-token", decision: "accept" })
    });
    assert.equal(response.status, 200);
    assert.deepEqual(calls.find(([name]) => name === "respond"), ["respond", "recipient", "synthetic-token", "accept"]);
    response = await request("/api/practice-invitations/respond", {
      method: "POST", headers: { "x-test-session": "recipient" }, body: JSON.stringify({ token: "synthetic-token", decision: "decline" })
    });
    assert.equal(response.status, 200);
    assert.deepEqual(calls.filter(([name]) => name === "respond")[1], ["respond", "recipient", "synthetic-token", "decline"]);

    response = await request(`/api/me/practice-invitations/${invitationId}/confirm`, {
      method: "POST", headers: { "x-test-session": "creator" }, body: "{}"
    });
    assert.equal(response.status, 201, await response.clone().text());
    assert.equal(calls.some(([name, actor]) => name === "confirm" && actor === "creator"), true);
    response = await request(`/api/me/practice-invitations/${invitationId}`, {
      method: "DELETE", headers: { "x-test-session": "creator" }
    });
    assert.equal(response.status, 200);
  } finally {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

test("Practice invitation token is sent in request bodies and never placed in navigation URLs or logs", async () => {
  const { readFile } = await import("node:fs/promises");
  const source = await readFile(new URL("../practice-invitations.mjs", import.meta.url), "utf8");
  assert.match(source, /\/api\/practice-invitations\/preview[\s\S]*?body: JSON\.stringify\(\{ token \}\)/);
  assert.match(source, /\/api\/practice-invitations\/respond[\s\S]*?body: JSON\.stringify\(\{ token, decision \}\)/);
  assert.doesNotMatch(source, /(?:location\.(?:href|assign)|URLSearchParams|console\.(?:log|info|warn|error))[^\n]*token/i);
});
