import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createEventPublicationClient, selectPublicationManagedEvents } from "./event-publication-controls.mjs";

const eventId = "123e4567-e89b-42d3-a456-426614174080";

test("publication control selection includes only server-marked event publication or entry capabilities", () => {
  const publication = { id: eventId, canManagePublication: true };
  const entries = { id: "123e4567-e89b-42d3-a456-426614174081", canManageEntries: true };
  assert.deepEqual(selectPublicationManagedEvents([publication, entries, { id: eventId, canManageEvent: true }, { id: "bad", canManagePublication: true }]), [publication, entries]);
  assert.deepEqual(selectPublicationManagedEvents(null), []);
});

test("public publication requires explicit confirmation and sends only the publication state", async () => {
  const calls = [];
  const client = createEventPublicationClient(async (path, options) => {
    calls.push([path, options]);
    return { response: { ok: true }, payload: { event: { id: eventId, publicationStatus: "published" } } };
  });
  await assert.rejects(client.publish(eventId), /Confirm public event visibility/);
  assert.equal(calls.length, 0);
  const event = await client.publish(eventId, { confirmed: true });
  assert.equal(event.publicationStatus, "published");
  assert.equal(calls[0][0], `/api/tournaments/${eventId}/publication`);
  assert.equal(calls[0][1].method, "PUT");
  assert.deepEqual(JSON.parse(calls[0][1].body), { status: "published" });
});

test("registration open and close each require confirmation, a reason and a matching service result", async () => {
  const calls = [];
  const client = createEventPublicationClient(async (path, options) => {
    calls.push([path, options]);
    const body = JSON.parse(options.body);
    return { response: { ok: true }, payload: { event: { id: eventId, registrationStatus: body.status } } };
  });
  await assert.rejects(client.setRegistration(eventId, "open", { confirmed: true, reason: " " }), /reason/);
  await assert.rejects(client.setRegistration(eventId, "open", { reason: "Ready" }), /Confirm the registration/);
  assert.equal(calls.length, 0);
  assert.equal((await client.setRegistration(eventId, "open", { confirmed: true, reason: "  Entry window starts  " })).registrationStatus, "open");
  assert.equal((await client.setRegistration(eventId, "closed", { confirmed: true, reason: "Entry cutoff reached" })).registrationStatus, "closed");
  assert.deepEqual(calls.map(([path]) => path), [`/api/tournaments/${eventId}/registration`, `/api/tournaments/${eventId}/registration`]);
  assert.deepEqual(JSON.parse(calls[0][1].body), { status: "open", confirmed: true, reason: "Entry window starts" });
  assert.deepEqual(JSON.parse(calls[1][1].body), { status: "closed", confirmed: true, reason: "Entry cutoff reached" });
  await assert.rejects(client.setRegistration("../event", "open", { confirmed: true, reason: "Ready" }), /valid event/);
});

test("status client sanitizes server failures and rejects unconfirmed service projections", async () => {
  const failing = createEventPublicationClient(async () => ({ response: { ok: false, status: 503 }, payload: { error: "private database host" } }));
  await assert.rejects(failing.publish(eventId, { confirmed: true }), /could not be completed/);
  const mismatch = createEventPublicationClient(async () => ({ response: { ok: true }, payload: { event: { id: eventId, publicationStatus: "unpublished" } } }));
  await assert.rejects(mismatch.publish(eventId, { confirmed: true }), /did not confirm publication/);
});

test("Events page describes public publication and separate confirmed registration status changes", () => {
  const html = readFileSync(new URL("./events.html", import.meta.url), "utf8");
  assert.match(html, /src="event-publication-controls\.mjs"/);
  assert.match(html, /data-event-publication-controls/);
  assert.match(html, /makes the event listing visible to the public/);
  assert.match(html, /confirmPublic/);
  assert.match(html, /confirmChange/);
});
