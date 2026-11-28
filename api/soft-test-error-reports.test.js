import test from "node:test";
import assert from "node:assert/strict";
import {
  authorizeIncidentAction,
  buildIncidentNotificationIntents,
  createSoftTestErrorReportStore,
  SoftTestErrorReportInputError
} from "./soft-test-error-reports.js";

const eventId = "123e4567-e89b-42d3-a456-426614174010";
const incidentReference = "123e4567-e89b-42d3-a456-426614174011";

const report = (overrides = {}) => ({
  reference: "123e4567-e89b-42d3-a456-426614174000",
  workflow: "match-scoring",
  category: "api-network-error",
  outcome: "unknown",
  ...overrides
});

test("error reports persist only fixed, allowlisted diagnostic fields", () => {
  const store = createSoftTestErrorReportStore({ clock: () => Date.parse("2026-11-22T12:00:00.000Z") });
  const created = store.record(report()).report;
  assert.deepEqual(Object.keys(created).sort(), ["category", "description", "outcome", "reference", "reportedAt", "status", "workflow"]);
  assert.equal(created.description, "The application service could not be reached.");
  assert.equal(created.status, "unreviewed");
  assert.equal("message" in created, false);
  assert.equal("url" in created, false);
  assert.equal("userId" in created, false);
  assert.equal("stack" in created, false);
  assert.deepEqual(store.list(), [created]);
});

test("error reports reject raw messages, private fields, unknown categories and malformed references", () => {
  const store = createSoftTestErrorReportStore();
  for (const invalid of [
    report({ message: "password=secret" }),
    report({ userId: "private-player-id" }),
    report({ category: "sql-error" }),
    report({ reference: "not-a-uuid" })
  ]) assert.throws(() => store.record(invalid), SoftTestErrorReportInputError);
  assert.equal(store.list().length, 0);
});

test("same-reference submission is idempotent and conflicting reuse is rejected", () => {
  const store = createSoftTestErrorReportStore();
  const first = store.record(report());
  const duplicate = store.record(report());
  assert.equal(first.duplicate, false);
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.report.reference, first.report.reference);
  assert.throws(() => store.record(report({ outcome: "failed" })), (error) => error.status === 409);
  assert.equal(store.list().length, 1);
});

test("retention and maximum report count are bounded", () => {
  let now = Date.parse("2026-11-22T12:00:00.000Z");
  const store = createSoftTestErrorReportStore({ clock: () => now, retentionMs: 1000, maximumReports: 2 });
  store.record(report());
  store.record(report({ reference: "123e4567-e89b-42d3-a456-426614174001", outcome: "failed" }));
  store.record(report({ reference: "123e4567-e89b-42d3-a456-426614174002", outcome: "succeeded" }));
  assert.equal(store.list().length, 2);
  assert.equal(store.list()[0].reference, "123e4567-e89b-42d3-a456-426614174002");
  now += 1001;
  assert.deepEqual(store.list(), []);
});

test("event incident intents stay event-scoped and attended Super Admins receive one priority notice", () => {
  const intents = buildIncidentNotificationIntents({
    reference: incidentReference, classification: "event", eventId,
    severity: "high", summaryCode: "scoring-dispute"
  }, {
    eventAdministratorUserIds: ["event-admin", "event-admin"],
    superAdminUserIds: ["platform-admin", "attending-owner"],
    attendingSuperAdminUserIds: ["attending-owner"]
  });

  assert.equal(intents.length, 2);
  assert.deepEqual(intents.map(({ recipientUserId, templateCode, priority }) => ({ recipientUserId, templateCode, priority })), [
    { recipientUserId: "event-admin", templateCode: "event-incident-reported", priority: "normal" },
    { recipientUserId: "attending-owner", templateCode: "attended-event-incident", priority: "priority" }
  ]);
  assert.ok(intents.every((intent) => intent.eventId === eventId && intent.scope === "event"));
  assert.ok(intents.every((intent) => intent.channel === "dashboard" && intent.deliveryStatus === "not-sent"));
  assert.ok(intents.every((intent) => !("location" in intent) && !("email" in intent) && !("message" in intent)));
});

test("system incidents always route to Super Admin and give event staff a safe scoped impact notice", () => {
  const intents = buildIncidentNotificationIntents({
    reference: incidentReference, classification: "system", severity: "critical",
    summaryCode: "database-failure"
  }, {
    superAdminUserIds: ["owner", "owner"],
    attendingSuperAdminUserIds: [],
    impactedEvents: [{ eventId, eventAdministratorUserIds: ["event-admin", "owner"] }]
  });

  assert.equal(intents.length, 2);
  const ownerIntent = intents.find(({ recipientUserId }) => recipientUserId === "owner");
  const eventIntent = intents.find(({ recipientUserId }) => recipientUserId === "event-admin");
  assert.equal(ownerIntent.scope, "platform");
  assert.equal(ownerIntent.templateCode, "system-incident");
  assert.equal(ownerIntent.priority, "critical");
  assert.equal(eventIntent.scope, "event");
  assert.equal(eventIntent.eventId, eventId);
  assert.equal(eventIntent.templateCode, "system-event-impact");
  assert.equal(eventIntent.reference, null);
  assert.equal(eventIntent.summaryCode, null);
  assert.doesNotMatch(JSON.stringify(eventIntent), /database-failure|password|token|stack|location/i);
});

test("escalated event incidents notify Super Admins without duplicate intents", () => {
  const intents = buildIncidentNotificationIntents({
    reference: incidentReference, classification: "event", eventId,
    severity: "warning", summaryCode: "fixture-problem", escalated: true
  }, {
    eventAdministratorUserIds: ["shared-admin"],
    superAdminUserIds: ["shared-admin", "owner"],
    attendingSuperAdminUserIds: ["shared-admin"]
  });
  assert.equal(intents.length, 2);
  assert.equal(intents.find(({ recipientUserId }) => recipientUserId === "shared-admin").templateCode, "attended-event-incident");
  assert.equal(intents.find(({ recipientUserId }) => recipientUserId === "owner").templateCode, "event-incident-escalated");
  assert.equal(new Set(intents.map(({ dedupeKey }) => dedupeKey)).size, intents.length);
});

test("notification policy rejects untrusted categories, malformed event scope and raw diagnostic fields", () => {
  assert.throws(() => buildIncidentNotificationIntents({
    reference: incidentReference, classification: "system", severity: "critical", summaryCode: "sql error"
  }, { superAdminUserIds: ["owner"] }), TypeError);
  assert.throws(() => buildIncidentNotificationIntents({
    reference: incidentReference, classification: "event", eventId: "../../private", severity: "high", summaryCode: "fixture-problem"
  }, { eventAdministratorUserIds: ["owner"] }), TypeError);
});

test("incident acknowledgement, escalation and resolution require trusted role and exact scope", () => {
  const eventIncident = { classification: "event", eventId, status: "reported" };
  const systemIncident = { classification: "system", status: "reported" };
  assert.equal(authorizeIncidentAction(eventIncident, "acknowledge", {
    userId: "event-admin", authorizedEventIds: [eventId]
  }).allowed, true);
  assert.equal(authorizeIncidentAction(eventIncident, "escalate", {
    userId: "event-admin", authorizedEventIds: [eventId]
  }).allowed, true);
  assert.equal(authorizeIncidentAction(eventIncident, "acknowledge", {
    userId: "other-admin", authorizedEventIds: ["123e4567-e89b-42d3-a456-426614174099"]
  }).reason, "scope-not-authorized");
  assert.equal(authorizeIncidentAction(systemIncident, "acknowledge", {
    userId: "event-admin", authorizedEventIds: [eventId]
  }).allowed, false);
  assert.equal(authorizeIncidentAction(systemIncident, "resolve", {
    userId: "owner", isSuperAdmin: true
  }).allowed, true);
  assert.equal(authorizeIncidentAction(systemIncident, "escalate", {
    userId: "owner", isSuperAdmin: true
  }).reason, "system-incidents-route-directly");
  assert.equal(authorizeIncidentAction({ ...eventIncident, status: "resolved" }, "acknowledge", {
    userId: "owner", isSuperAdmin: true
  }).reason, "incident-resolved");
  assert.equal(authorizeIncidentAction({ ...eventIncident, status: "unknown" }, "acknowledge", {
    userId: "owner", isSuperAdmin: true
  }).reason, "invalid-or-unsupported");
});
