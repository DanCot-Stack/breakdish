import test from "node:test";
import assert from "node:assert/strict";
import {
  EventMatchQueueInputError,
  normalizeEventQueuePriority,
  normalizeEventQueueReason,
  normalizeQueuedMatchInterval,
  orderEventMatchQueue,
  promoteEventQueueCandidates
} from "./event-match-queue.js";

test("event queue priority accepts bounded integer order and rejects unsafe values", () => {
  assert.equal(normalizeEventQueuePriority(undefined), 100);
  assert.equal(normalizeEventQueuePriority("1"), 1);
  assert.equal(normalizeEventQueuePriority(1000), 1000);
  for (const value of [0, -1, 1001, 1.5, "NaN", "1 OR true"]) {
    assert.throws(() => normalizeEventQueuePriority(value), EventMatchQueueInputError);
  }
});

test("queue reasons are trimmed, bounded and reject control characters", () => {
  assert.equal(normalizeEventQueueReason("  Table requested by event lead  "), "Table requested by event lead");
  for (const value of ["short", "x".repeat(501), "valid\nforged audit"]) {
    assert.throws(() => normalizeEventQueueReason(value), EventMatchQueueInputError);
  }
});

test("queued intervals normalize to UTC and require a positive interval", () => {
  assert.deepEqual(normalizeQueuedMatchInterval("2026-12-01T10:00:00Z", "2026-12-01T11:00:00Z"), {
    startsAt: "2026-12-01T10:00:00.000Z", endsAt: "2026-12-01T11:00:00.000Z"
  });
  assert.throws(() => normalizeQueuedMatchInterval("invalid", "2026-12-01T11:00:00Z"), EventMatchQueueInputError);
  assert.throws(() => normalizeQueuedMatchInterval("2026-12-01T11:00:00Z", "2026-12-01T10:00:00Z"), EventMatchQueueInputError);
});

test("event queue ordering is stable by priority, insertion time and id", () => {
  const rows = [
    { id: "b", priority: 3, created_at: "2026-12-01T10:00:00Z" },
    { id: "z", priority: 2, created_at: "2026-12-01T10:01:00Z" },
    { id: "a", priority: 2, created_at: "2026-12-01T10:00:00Z" },
    { id: "c", priority: 2, created_at: "2026-12-01T10:00:00Z" }
  ];
  assert.deepEqual(orderEventMatchQueue(rows).map((row) => row.id), ["a", "c", "z", "b"]);
  assert.equal(rows[0].id, "b", "Ordering does not mutate the caller's queue projection.");
});

test("a blocked priority item does not starve a later independently allocatable match", async () => {
  const visited = [];
  const result = await promoteEventQueueCandidates([{ id: "blocked" }, { id: "later" }], async (item) => {
    visited.push(item.id);
    return item.id === "blocked" ? { status: "queued" } : { id: item.id, status: "reserved" };
  });
  assert.deepEqual(visited, ["blocked", "later"]);
  assert.deepEqual(result, [{ id: "later", status: "reserved" }]);
});

test("known stale or scheduling conflicts are deferred without blocking other queue entries", async () => {
  const visited = [];
  const result = await promoteEventQueueCandidates([{ id: "stale" }, { id: "conflict" }, { id: "available" }], async (item) => {
    visited.push(item.id);
    if (item.id === "stale") throw Object.assign(new Error("not found"), { status: 404 });
    if (item.id === "conflict") throw Object.assign(new Error("overlap"), { status: 409 });
    return { id: item.id, status: "reserved" };
  });
  assert.deepEqual(visited, ["stale", "conflict", "available"]);
  assert.deepEqual(result, [{ id: "available", status: "reserved" }]);
});

test("unexpected queue promotion failures stop processing and propagate", async () => {
  const visited = [];
  await assert.rejects(promoteEventQueueCandidates([{ id: "failed" }, { id: "later" }], async (item) => {
    visited.push(item.id);
    throw Object.assign(new Error("unexpected"), { status: 500 });
  }), /unexpected/);
  assert.deepEqual(visited, ["failed"]);
});
