import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  createEventRegistrationClient,
  findMySinglesEntry,
  selectOpenSinglesEvents
} from "./event-registration.mjs";

const eventId = "123e4567-e89b-42d3-a456-426614174080";
const otherEventId = "123e4567-e89b-42d3-a456-426614174081";

test("open event selection admits only published, open, active Singles Flyer and Tournament records", () => {
  const allowed = { id: eventId, name: "Friday Flyer", eventKind: "flyer", competitionType: "singles", publicationStatus: "published", registrationStatus: "open", lifecycleStatus: "draft" };
  assert.deepEqual(selectOpenSinglesEvents([
    allowed,
    { ...allowed, id: otherEventId, competitionType: "doubles" },
    { ...allowed, id: "invalid", name: "Invalid ID" },
    { ...allowed, publicationStatus: "unpublished" },
    { ...allowed, registrationStatus: "closed" },
    { ...allowed, lifecycleStatus: "cancelled" },
    { ...allowed, lifecycleStatus: "completed" },
    null
  ]), [allowed]);
  assert.deepEqual(selectOpenSinglesEvents({ events: [] }), []);
});

test("current-account check returns only the session identifier and handles signed-out users", async () => {
  const calls = [];
  const client = createEventRegistrationClient(async (path, options) => {
    calls.push([path, options]);
    return { response: { ok: true }, payload: { user: { id: "player-a", email: "private@example.test" }, session: { token: "private" } } };
  });
  assert.deepEqual(await client.currentAccount(), { id: "player-a" });
  assert.deepEqual(calls[0], ["/api/me", { method: "GET", cache: "no-store" }]);
  const signedOut = createEventRegistrationClient(async () => ({ response: { status: 401, ok: false }, payload: {} }));
  assert.equal(await signedOut.currentAccount(), null);
});

test("entry lookup identifies only the current account's own Singles event entry", () => {
  const entries = [
    { id: "entry-a", eventId, type: "singles", status: "pending", participants: [{ userId: "player-a" }] },
    { id: "entry-b", eventId, type: "doubles", status: "approved", participants: [{ userId: "player-a" }] },
    { id: "entry-c", eventId: otherEventId, type: "singles", status: "approved", participants: [{ userId: "player-a" }] },
    { id: "entry-d", eventId, type: "singles", status: "pending", participants: [{ userId: "player-b" }] }
  ];
  assert.equal(findMySinglesEntry(entries, eventId, "player-a"), entries[0]);
  assert.equal(findMySinglesEntry(entries, eventId, "player-c"), null);
  assert.equal(findMySinglesEntry(null, eventId, "player-a"), null);
});

test("player registration uses the authenticated endpoint and sends no client identity or privilege fields", async () => {
  const calls = [];
  const client = createEventRegistrationClient(async (path, options) => {
    calls.push([path, options]);
    return { response: { ok: true }, payload: { entry: { id: "entry-id", eventId, type: "singles", status: "pending", participants: [{ userId: "player-a" }] } } };
  });
  assert.deepEqual(await client.enterSingles(eventId), { id: "entry-id", eventId, type: "singles", status: "pending" });
  assert.equal(calls[0][0], `/api/tournaments/${eventId}/entries`);
  assert.equal(calls[0][1].method, "POST");
  assert.equal(calls[0][1].headers["Content-Type"], "application/json");
  assert.deepEqual(JSON.parse(calls[0][1].body), { type: "singles" });
  assert.doesNotMatch(calls[0][1].body, /userId|createdBy|role|owner/i);
  await assert.rejects(client.enterSingles("../other-event"), /Choose a valid event/);
  assert.equal(calls.length, 1);
});

test("event entry visibility treats only the API's no-entry 403 as empty and preserves other failures", async () => {
  const noEntry = createEventRegistrationClient(async () => ({ response: { status: 403, ok: false }, payload: { error: "You cannot view private entries for this event." } }));
  assert.deepEqual(await noEntry.listEntries(eventId), []);
  const serverError = createEventRegistrationClient(async () => ({ response: { status: 503, ok: false }, payload: { error: "database host secret" } }));
  await assert.rejects(serverError.listEntries(eventId), (error) => error.status === 503 && error.message === "The event registration request could not be completed.");
});

test("entry client rejects a response that does not match the selected event and Singles type", async () => {
  const wrongEvent = createEventRegistrationClient(async () => ({ response: { ok: true }, payload: { entry: { id: "entry", eventId: otherEventId, type: "singles", status: "pending" } } }));
  await assert.rejects(wrongEvent.enterSingles(eventId), /did not confirm your Singles event entry/);
  const wrongType = createEventRegistrationClient(async () => ({ response: { ok: true }, payload: { entry: { id: "entry", eventId, type: "teams", status: "pending" } } }));
  await assert.rejects(wrongType.enterSingles(eventId), /did not confirm your Singles event entry/);
});

test("Events page exposes the player registration module with honest supported scope", () => {
  const html = readFileSync(new URL("./events.html", import.meta.url), "utf8");
  assert.match(html, /src="event-registration\.mjs"/);
  assert.match(html, /data-event-player-registration/);
  assert.match(html, /published Singles event accepting entries/i);
  assert.match(html, /Doubles, Teams and guest event entries are not enabled/);
});
