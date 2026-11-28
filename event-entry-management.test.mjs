import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  createEventEntryManagementClient,
  renderEventEntries,
  safeEventEntries,
  selectEventEntryManagementEvents,
  validateEntryReview,
  validateGuestEntryDisplayName
} from "./event-entry-management.mjs";

const eventId = "123e4567-e89b-42d3-a456-426614174080";
const entryId = "123e4567-e89b-42d3-a456-426614174081";

test("organizer event selection accepts only valid server-marked manageable events", () => {
  const ownerEvent = { id: eventId, canManageEntries: true, name: "Friday Flyer" };
  const delegatedEntryManager = { id: entryId, canManageEntries: true, name: "Assigned Event" };
  assert.deepEqual(selectEventEntryManagementEvents([ownerEvent, delegatedEntryManager, { id: "123e4567-e89b-42d3-a456-426614174082", canManageEntries: false }, { id: "bad", canManageEntries: true }]), [ownerEvent, delegatedEntryManager]);
  assert.deepEqual(selectEventEntryManagementEvents(null), []);
});

test("entry review accepts only supported decisions and a bounded non-empty reason", () => {
  assert.deepEqual(validateEntryReview("approved", "  Eligibility verified  "), { decision: "approved", reason: "Eligibility verified" });
  assert.throws(() => validateEntryReview("owner", "reason"), /Choose approve/);
  assert.throws(() => validateEntryReview("rejected", "  "), /reason/);
  assert.throws(() => validateEntryReview("waitlisted", "x".repeat(1001)), /reason/);
});

test("entry projection is limited to valid entries for the currently selected event", () => {
  const selected = { id: entryId, eventId, type: "singles", status: "pending", participants: [{ displayName: "Player" }] };
  assert.deepEqual(safeEventEntries([selected, { ...selected, eventId: entryId }, { ...selected, id: "bad" }], eventId), [selected]);
  assert.deepEqual(safeEventEntries({}, eventId), []);
});

test("organizer client uses private event-scoped routes and requires a recorded review response", async () => {
  const calls = [];
  const client = createEventEntryManagementClient(async (path, options) => {
    calls.push([path, options]);
    if (path.endsWith("/review")) return { response: { ok: true }, payload: { id: entryId, status: "approved" } };
    if (path.endsWith("/entries")) return { response: { ok: true }, payload: { entries: [{ id: entryId, eventId, type: "singles", status: "pending", participants: [] }] } };
    return { response: { ok: true }, payload: { events: [{ id: eventId, canManageEntries: true }, { id: entryId, canManageEntries: false }] } };
  });
  assert.deepEqual(await client.manageableEvents(), [{ id: eventId, canManageEntries: true }]);
  assert.equal((await client.entries(eventId))[0].id, entryId);
  assert.deepEqual(await client.review(eventId, entryId, "approved", "Verified"), { id: entryId, status: "approved" });
  assert.deepEqual(calls.map(([path]) => path), ["/api/tournaments", `/api/tournaments/${eventId}/entries`, `/api/tournaments/${eventId}/entries/${entryId}/review`]);
  assert.deepEqual(JSON.parse(calls[2][1].body), { decision: "approved", reason: "Verified" });
  assert.equal(calls[2][1].method, "POST");
  await assert.rejects(client.review("../event", entryId, "approved", "reason"), /valid event/);
});

test("organizer guest controls call only event-scoped routes and verify each persisted response", async () => {
  const calls = [];
  const guestId = "123e4567-e89b-42d3-a456-426614174082";
  const client = createEventEntryManagementClient(async (path, options) => {
    calls.push({ path, options });
    if (path === "/api/tournaments") return {
      response: { ok: true },
      payload: { capabilities: { guestEventEntrantsAvailable: true }, events: [{ id: eventId, canManageEntries: true }] }
    };
    if (path.endsWith("/guest-entrants") && options.method === "POST") return {
      response: { ok: true }, payload: { id: guestId, eventId, identityKind: "guest", guestDisplayName: "Guest One" }
    };
    if (options.method === "PATCH") return {
      response: { ok: true }, payload: { id: guestId, eventId, identityKind: "guest", guestDisplayName: "Guest Two" }
    };
    if (options.method === "DELETE") return { response: { ok: true }, payload: { id: guestId, status: "withdrawn" } };
    throw new Error("unexpected request");
  });
  await client.manageableEvents();
  assert.equal(client.capabilities().guestEventEntrantsAvailable, true);
  assert.deepEqual(await client.addGuest(eventId, " Guest One "), {
    id: guestId, eventId, identityKind: "guest", guestDisplayName: "Guest One"
  });
  assert.deepEqual(await client.correctGuestName(eventId, guestId, " Guest Two ", "Corrected spelling after entrant checked details."), {
    id: guestId, eventId, guestDisplayName: "Guest Two"
  });
  assert.deepEqual(await client.withdrawGuest(eventId, guestId, "Entrant withdrew before the event draw was prepared."), {
    id: guestId, status: "withdrawn"
  });
  assert.deepEqual(calls.map(({ path, options }) => [path, options.method]), [
    ["/api/tournaments", "GET"],
    [`/api/tournaments/${eventId}/guest-entrants`, "POST"],
    [`/api/tournaments/${eventId}/guest-entrants/${guestId}`, "PATCH"],
    [`/api/tournaments/${eventId}/guest-entrants/${guestId}`, "DELETE"]
  ]);
  assert.deepEqual(JSON.parse(calls[1].options.body), { displayName: "Guest One" });
  assert.deepEqual(JSON.parse(calls[2].options.body), {
    displayName: "Guest Two", reason: "Corrected spelling after entrant checked details."
  });
  assert.deepEqual(JSON.parse(calls[3].options.body), {
    reason: "Entrant withdrew before the event draw was prepared."
  });
  assert.equal(/userId|account|email/i.test(JSON.stringify(JSON.parse(calls[1].options.body))), false);
});

test("guest entry UI validators enforce trimmed 1–80 code-point names and reasoned corrections", async () => {
  assert.equal(validateGuestEntryDisplayName("  Player 🎱  "), "Player 🎱");
  assert.equal(Array.from(validateGuestEntryDisplayName("x".repeat(80))).length, 80);
  assert.throws(() => validateGuestEntryDisplayName("  "), /1 to 80/);
  assert.throws(() => validateGuestEntryDisplayName("x".repeat(81)), /1 to 80/);
  assert.throws(() => validateGuestEntryDisplayName("Guest\nName"), /control characters/);
  const client = createEventEntryManagementClient(async () => ({ response: { ok: true }, payload: {} }));
  await assert.rejects(client.correctGuestName(eventId, entryId, "Name", "short"), /10 to 1,000/);
  await assert.rejects(client.withdrawGuest(eventId, entryId, "\t"), /10 to 1,000/);
});

test("manager client keeps 5xx bodies sanitized and rejects mismatched review results", async () => {
  const serverFailure = createEventEntryManagementClient(async () => ({ response: { ok: false, status: 503 }, payload: { error: "private database host" } }));
  await assert.rejects(serverFailure.manageableEvents(), /could not be completed/);
  const invalidResult = createEventEntryManagementClient(async () => ({ response: { ok: true }, payload: { id: "other", status: "approved" } }));
  await assert.rejects(invalidResult.review(eventId, entryId, "approved", "Verified"), /did not confirm/);
});

test("entry renderer uses text content and never inserts participant values as markup", () => {
  const created = [];
  const documentRef = {
    createElement(tagName) {
      const element = {
        tagName, children: [], dataset: {}, ownerDocument: this,
        append(...children) { this.children.push(...children); },
        set textContent(value) { this.content = value; },
        get textContent() { return this.content; }
      };
      created.push(element);
      return element;
    }
  };
  const container = { ownerDocument: documentRef, children: [], replaceChildren() { this.children = []; }, append(...items) { this.children.push(...items); } };
  renderEventEntries(container, [{ id: entryId, type: "singles", status: "pending", participants: [{ displayName: "<img src=x>", confirmationStatus: "confirmed" }] }]);
  assert.equal(created.some((element) => "innerHTML" in element), false);
  assert.ok(created.some((element) => element.content === "<img src=x> · confirmed"));
  assert.equal(created.some((element) => element.dataset.reviewEntryId === entryId), true);
});

test("guest entries render as unregistered identities with reasoned correction and withdrawal controls", () => {
  const created = [];
  const documentRef = {
    createElement(tagName) {
      const element = {
        tagName, children: [], dataset: {}, ownerDocument: this,
        append(...children) { this.children.push(...children); },
        set textContent(value) { this.content = value; },
        get textContent() { return this.content; }
      };
      created.push(element);
      return element;
    }
  };
  const container = { ownerDocument: documentRef, children: [], replaceChildren() { this.children = []; }, append(...items) { this.children.push(...items); } };
  renderEventEntries(container, [{
    id: entryId, eventId, type: "singles", status: "pending", identityKind: "guest", guestDisplayName: "Guest <One>", participants: []
  }]);
  assert.equal(created.some((element) => element.content === "Unregistered guest · Guest <One>"), true);
  assert.deepEqual(created.filter((element) => element.dataset.guestAction).map((element) => element.dataset.guestAction), ["correct", "withdraw"]);
  assert.equal(created.some((element) => element.maxLength === 1000 && element.required === true), true);
  assert.equal(created.some((element) => "innerHTML" in element), false);
});

test("Events page loads the event-scoped entry review interface", () => {
  const html = readFileSync(new URL("./events.html", import.meta.url), "utf8");
  assert.match(html, /src="event-entry-management\.mjs"/);
  assert.match(html, /data-event-entry-management/);
  assert.match(html, /Every decision is checked by the event service and requires a reason[\s\S]*?entrant confirmations and event capacity rules pass/);
  assert.match(html, /data-guest-entry-form/);
  assert.match(html, /Guest entrant display name/);
});
