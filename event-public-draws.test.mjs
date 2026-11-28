import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  createPublicDrawClient,
  formatPublicFixtureSides,
  formatPublicFixtureResult,
  formatPublicFixtureStatus,
  selectPublicDrawEvents
} from "./event-public-draws.mjs";

const eventId = "123e4567-e89b-42d3-a456-426614174080";

test("public draw viewer selects only published, non-cancelled events with valid IDs", () => {
  const published = { id: eventId, publicationStatus: "published", lifecycleStatus: "draft" };
  assert.deepEqual(selectPublicDrawEvents([
    published,
    { id: "123e4567-e89b-42d3-a456-426614174081", publicationStatus: "unpublished" },
    { id: "123e4567-e89b-42d3-a456-426614174082", publicationStatus: "published", lifecycleStatus: "cancelled" },
    { id: "bad", publicationStatus: "published" }
  ]), [published]);
  assert.deepEqual(selectPublicDrawEvents(null), []);
});

test("public bracket formats only server-confirmed completed fixture results", () => {
  assert.equal(formatPublicFixtureResult({
    matchStatus: "completed", sideOne: "Player One", sideTwo: "Player Two",
    result: { score: [3, 1], winnerSide: 1 }
  }), "Final result: 3–1 · Winner: Player One");
  assert.equal(formatPublicFixtureResult({
    matchStatus: "completed", sideOne: "Player One", sideTwo: "Guest Opponent",
    result: { score: [2, 3], winnerSide: 2 }
  }), "Final result: 2–3 · Winner: Guest Opponent");
  assert.equal(formatPublicFixtureResult({
    matchStatus: "in_progress", sideOne: "Player One", sideTwo: "Player Two",
    result: { score: [2, 1], winnerSide: 1 }
  }), null);
  assert.equal(formatPublicFixtureResult({
    matchStatus: "completed", sideOne: "Player One", sideTwo: "Player Two",
    result: { score: [2, "1"], winnerSide: 1 }
  }), null);
  assert.equal(formatPublicFixtureResult({
    matchStatus: "completed", sideOne: "Player One", sideTwo: "Player Two",
    result: { score: [2, 1], winnerSide: 3 }
  }), null);
  assert.equal(formatPublicFixtureResult({
    matchStatus: "completed", sideOne: null, sideTwo: "Player Two",
    result: { score: [2, 1], winnerSide: 1 }
  }), null);
});

test("public bracket maps only known persisted fixture states to safe labels", () => {
  assert.equal(formatPublicFixtureStatus({ matchStatus: "scheduled" }), "Scheduled");
  assert.equal(formatPublicFixtureStatus({ matchStatus: "in_progress" }), "Live");
  assert.equal(formatPublicFixtureStatus({ matchStatus: "awaiting_confirmation" }), "Awaiting result confirmation");
  assert.equal(formatPublicFixtureStatus({ matchStatus: "disputed" }), "Result disputed");
  assert.equal(formatPublicFixtureStatus({ matchStatus: "private" }), null);
  assert.equal(formatPublicFixtureStatus({ matchStatus: "toString" }), null);
  assert.equal(formatPublicFixtureStatus({ matchStatus: null }), null);
});

test("public bracket distinguishes a genuine bye from a prior-round winner still awaited", () => {
  assert.equal(formatPublicFixtureSides({ sideOne: "Player One", sideTwo: null, awaitsWinners: false }),
    "Player One vs Bye");
  assert.equal(formatPublicFixtureSides({ sideOne: null, sideTwo: "Player Two", awaitsWinners: true }),
    "Awaiting winner vs Player Two");
  assert.equal(formatPublicFixtureSides({ sideOne: null, sideTwo: null, awaitsWinners: true }),
    "Awaiting winner vs Awaiting winner");
});

test("public event and draw requests are read-only and never request private drafts", async () => {
  const calls = [];
  const client = createPublicDrawClient(async (path, options) => {
    calls.push([path, options]);
    return path.endsWith("/draws")
      ? { response: { ok: true }, payload: { draws: [{ status: "draft" }, { status: "confirmed", version: 1 }] } }
      : { response: { ok: true }, payload: { events: [{ id: eventId, publicationStatus: "published", lifecycleStatus: "active" }] } };
  });
  assert.equal((await client.listEvents()).length, 1);
  assert.deepEqual(await client.listConfirmedDraws(eventId), [{ status: "confirmed", version: 1 }]);
  assert.deepEqual(calls.map(([path]) => path), ["/api/tournaments", `/api/tournaments/${eventId}/draws`]);
  assert.ok(calls.every(([, options]) => options.method === "GET" && options.cache === "no-store"));
  await assert.rejects(client.listConfirmedDraws("../private"), /valid public event/);
});

test("public draw service failure remains generic and malformed projections fail closed", async () => {
  const failed = createPublicDrawClient(async () => ({ response: { ok: false }, payload: { error: "private database detail" } }));
  await assert.rejects(failed.listEvents(), /Published events could not be loaded/);
  const malformed = createPublicDrawClient(async () => ({ response: { ok: true }, payload: {} }));
  await assert.rejects(malformed.listConfirmedDraws(eventId), /Published event draws could not be loaded/);
});

test("public draw viewer uses published-event and confirmed-draw contracts", () => {
  const html = readFileSync(new URL("./events.html", import.meta.url), "utf8");
  const source = readFileSync(new URL("./event-public-draws.mjs", import.meta.url), "utf8");
  assert.match(html, /src="event-public-draws\.mjs"/);
  assert.match(html, /data-public-event-draws/);
  assert.match(html, /server-confirmed current draw versions are shown/);
  assert.match(html, /data-public-draw-output/);
  assert.match(source, /formatPublicFixtureResult\(fixture\)/);
  assert.match(source, /formatPublicFixtureStatus\(fixture\)/);
  assert.match(source, /result\.className = "event-public-fixture-result"/);
  assert.match(source, /badge\.textContent|text\(item, "span", fixtureStatus\)/);
  assert.match(source, /element\.textContent = value/);
  assert.doesNotMatch(source, /innerHTML\s*=/);
});
