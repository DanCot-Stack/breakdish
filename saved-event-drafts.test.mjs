import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { buildSavedEventDraftPayload, createSavedEventDraftClient, renderSavedEventDrafts, selectManageableSavedEvents } from "./saved-event-drafts.mjs";

test("saved event draft payload validates and normalizes supported metadata only", () => {
  const payload = buildSavedEventDraftPayload({
    name: "  Friday Flyer  ", description: "  Local event  ", eventKind: "flyer", competitionType: "singles",
    venue: "  Hazel Grove  ", startsAt: "2026-12-04T19:00", endsAt: "2026-12-04T23:00",
    registrationDeadline: "2026-12-04T18:00", capacity: "32", raceTo: "5", rulesetId: "international-eightball"
  });
  assert.deepEqual(payload, {
    name: "Friday Flyer", description: "Local event", eventKind: "flyer", competitionType: "singles", eventMode: "official",
    venue: "Hazel Grove", startsAt: "2026-12-04T19:00:00.000Z", endsAt: "2026-12-04T23:00:00.000Z",
    registrationDeadline: "2026-12-04T18:00:00.000Z", capacity: 32,
    rulesSnapshot: { raceTo: 5, ruleset: { id: "international-eightball", version: "epa-v2d-2026-01" } }
  });
  assert.deepEqual(Object.keys(payload).sort(), [
    "capacity", "competitionType", "description", "endsAt", "eventKind", "eventMode", "name", "registrationDeadline", "rulesSnapshot", "startsAt", "venue"
  ]);
});

test("saved event draft payload rejects unsupported types, missing rules, bad limits and invalid London times", () => {
  const base = { name: "Event", eventKind: "flyer", competitionType: "singles", rulesetId: "blackball" };
  assert.throws(() => buildSavedEventDraftPayload({ ...base, eventKind: "league" }), /Choose Flyer or Tournament/);
  assert.throws(() => buildSavedEventDraftPayload({ ...base, competitionType: "money_match" }), /Choose Singles, Doubles or Teams/);
  assert.throws(() => buildSavedEventDraftPayload({ ...base, capacity: "1.5" }), /Capacity must be a whole number/);
  assert.throws(() => buildSavedEventDraftPayload({ ...base, raceTo: "0" }), /Singles Race-to-Frames must be a whole number/);
  assert.throws(() => buildSavedEventDraftPayload({ ...base, raceTo: "1.5" }), /Singles Race-to-Frames must be a whole number/);
  assert.throws(() => buildSavedEventDraftPayload({ ...base, eventMode: "unexpected" }), /Choose Official Flyer or private Shadow\/Test Flyer mode/);
  assert.throws(() => buildSavedEventDraftPayload({ ...base, eventMode: "shadow_test", eventKind: "tournament" }), /only for Singles Flyers/);
  assert.equal(buildSavedEventDraftPayload({ ...base, eventMode: "shadow_test" }).eventMode, "shadow_test");
  assert.deepEqual(buildSavedEventDraftPayload(base).rulesSnapshot, {
    ruleset: { id: "blackball", version: "wpa-rules-of-play-2026-10-21-blackball" }
  }, "No scoring target is invented; the explicit ruleset version is retained.");
  assert.throws(() => buildSavedEventDraftPayload({ ...base, rulesetId: "" }), /Choose a published ruleset/);
  assert.throws(() => buildSavedEventDraftPayload({ ...base, rulesetId: "world-rules" }), /Choose a published ruleset/);
  assert.throws(() => buildSavedEventDraftPayload({ ...base, startsAt: "2026-03-29T01:30" }), /does not exist in Europe\/London/);
  assert.throws(() => buildSavedEventDraftPayload({ ...base, startsAt: "2026-12-04T19:00", endsAt: "2026-12-04T18:00" }), /end must not be before/);
  assert.throws(() => buildSavedEventDraftPayload({ ...base, name: "  " }), /Event name is required/);
});

test("manageable saved-event list excludes public events and event scopes the caller cannot manage", () => {
  const owned = { id: "123e4567-e89b-42d3-a456-426614174080", canManageEvent: true, lifecycleStatus: "draft" };
  assert.deepEqual(selectManageableSavedEvents([owned, { id: "public", canManageEvent: false }, null]), [owned]);
  assert.deepEqual(selectManageableSavedEvents(null), []);
});

test("Shadow/Test saved Flyers are clearly identified as private and excluded from official records", () => {
  const documentRef = {};
  function element(tagName) {
    return {
      tagName, ownerDocument: documentRef, children: [], className: "", textContent: "", dataset: {},
      append(...children) { this.children.push(...children); },
      setAttribute() {}
    };
  }
  documentRef.createElement = element;
  const container = {
    ownerDocument: documentRef, children: [],
    replaceChildren(...children) { this.children = [...children]; },
    append(...children) { this.children.push(...children); }
  };
  renderSavedEventDrafts(container, [{
    id: "123e4567-e89b-42d3-a456-426614174080", name: "Shadow flyer", eventKind: "flyer",
    competitionType: "singles", eventMode: "shadow_test", lifecycleStatus: "draft",
    publicationStatus: "unpublished", rulesSnapshot: { ruleset: { id: "blackball", version: "wpa-rules-of-play-2026-10-21-blackball" } }
  }]);
  const renderedText = container.children[0].children.map((child) => child.textContent).join(" ");
  assert.match(renderedText, /SHADOW \/ TEST · PRIVATE · excluded from official player records/u);
  assert.doesNotMatch(renderedText, /Official Flyer/u);
});

test("draft client uses the existing private event API and confirms unpublished status", async () => {
  const calls = [];
  const client = createSavedEventDraftClient(async (path, options) => {
    calls.push([path, options]);
    if (options.method === "GET") return { response: { ok: true }, payload: { events: [
      { id: "123e4567-e89b-42d3-a456-426614174080", canManageEvent: true },
      { id: "123e4567-e89b-42d3-a456-426614174081", canManageEvent: false }
    ], capabilities: { shadowFlyerModeAvailable: true } } };
    if (options.method === "PATCH") return { response: { ok: true }, payload: { event: {
      id: "123e4567-e89b-42d3-a456-426614174080", name: "Updated Flyer",
      lifecycleStatus: "draft", publicationStatus: "unpublished"
    } } };
    return { response: { ok: true }, payload: { event: {
      id: "123e4567-e89b-42d3-a456-426614174080", name: "Friday Flyer",
      lifecycleStatus: "draft", publicationStatus: "unpublished"
    } } };
  });
  assert.deepEqual(await client.listManageableEvents(), [{
    id: "123e4567-e89b-42d3-a456-426614174080", canManageEvent: true
  }]);
  assert.deepEqual(client.getCapabilities(), { shadowFlyerModeAvailable: true });
  const event = await client.createDraft({ name: "Friday Flyer", eventKind: "flyer", competitionType: "singles", rulesetId: "international-eightball" });
  assert.equal(event.name, "Friday Flyer");
  assert.equal(calls[0][0], "/api/tournaments");
  assert.deepEqual(calls[0][1], { method: "GET", cache: "no-store" });
  assert.equal(calls[1][0], "/api/tournaments");
  assert.equal(calls[1][1].method, "POST");
  assert.equal(calls[1][1].headers["Content-Type"], "application/json");
  const body = JSON.parse(calls[1][1].body);
  assert.equal(body.name, "Friday Flyer");
  assert.equal(body.eventMode, "official");
  assert.deepEqual(body.rulesSnapshot.ruleset, { id: "international-eightball", version: "epa-v2d-2026-01" });
  assert.equal("createdBy" in body, false, "Creator identity is supplied by the authenticated server session.");
  assert.equal("payment" in body, false, "Draft creation does not initiate or record a financial transaction.");
  const updated = await client.updateDraft("123e4567-e89b-42d3-a456-426614174080", {
    name: "Updated Flyer", eventKind: "flyer", competitionType: "singles", rulesetId: "international-eightball"
  });
  assert.equal(updated.name, "Updated Flyer");
  assert.equal(calls[2][0], "/api/tournaments/123e4567-e89b-42d3-a456-426614174080");
  assert.equal(calls[2][1].method, "PATCH");
  assert.equal("eventMode" in JSON.parse(calls[2][1].body), false, "An established event mode is immutable through basic draft editing.");
  await assert.rejects(client.updateDraft("../other-event", {
    name: "Updated", eventKind: "flyer", competitionType: "singles"
  }), /Choose a valid saved event draft/);
});

test("draft client fails closed on API errors or a response that is not an unpublished draft", async () => {
  const unauthenticated = createSavedEventDraftClient(async () => ({ response: { ok: false }, payload: { error: "Sign in to organise an event." } }));
  await assert.rejects(unauthenticated.createDraft({ name: "Event", eventKind: "flyer", competitionType: "singles", rulesetId: "blackball" }), /Sign in to organise/);
  const badStatus = createSavedEventDraftClient(async () => ({ response: { ok: true }, payload: { event: { lifecycleStatus: "active", publicationStatus: "published" } } }));
  await assert.rejects(badStatus.createDraft({ name: "Event", eventKind: "flyer", competitionType: "singles", rulesetId: "blackball" }), /did not confirm an unpublished draft/);
});

test("events page distinguishes the saved API-backed draft from the in-memory preview", () => {
  const html = readFileSync(new URL("./events.html", import.meta.url), "utf8");
  assert.match(html, /src="saved-event-drafts\.mjs"/);
  assert.match(html, /data-saved-event-form[\s\S]*?Save private event draft[\s\S]*?data-cancel-saved-event-edit/);
  assert.match(html, /data-saved-event-list/);
  assert.match(html, /name="eventMode"[\s\S]*?value="shadow_test" hidden disabled/);
  assert.match(html, /data-shadow-flyer-help/);
  assert.match(readFileSync(new URL("./saved-event-drafts.mjs", import.meta.url), "utf8"), /shadowFlyerModeAvailable === true/);
  assert.match(readFileSync(new URL("./api/server.js", import.meta.url), "utf8"), /capabilities: store\.capabilities \?\? \{ shadowFlyerModeAvailable: false, guestEventEntrantsAvailable: false \}/);
  assert.match(html, /The separate draw, entrant and table-allocation preview below remains synthetic and in memory only/);
});
