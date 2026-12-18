export class EventMatchQueueInputError extends Error {
  constructor(message) { super(message); this.name = "EventMatchQueueInputError"; }
}

export function normalizeEventQueuePriority(value, { fallback = 100 } = {}) {
  const priority = value == null ? fallback : Number(value);
  if (!Number.isInteger(priority) || priority < 1 || priority > 1000) {
    throw new EventMatchQueueInputError("Queue priority must be a whole number from 1 to 1000.");
  }
  return priority;
}

export function normalizeEventQueueReason(value, { minimum = 10, maximum = 500 } = {}) {
  if (typeof value !== "string") throw new EventMatchQueueInputError("Give a reason for this queue change.");
  const reason = value.trim();
  if (reason.length < minimum || reason.length > maximum || /[\u0000-\u001f\u007f]/u.test(reason)) {
    throw new EventMatchQueueInputError(`Queue reasons must be ${minimum} to ${maximum} characters without control characters.`);
  }
  return reason;
}

export function normalizeQueuedMatchInterval(startsAt, endsAt) {
  const start = new Date(startsAt);
  const end = new Date(endsAt);
  if (!Number.isFinite(start.valueOf()) || !Number.isFinite(end.valueOf()) || end <= start) {
    throw new EventMatchQueueInputError("The queued match interval must have a valid end after its start.");
  }
  return { startsAt: start.toISOString(), endsAt: end.toISOString() };
}

export function orderEventMatchQueue(rows) {
  if (!Array.isArray(rows)) return [];
  return [...rows].sort((left, right) =>
    Number(left.priority) - Number(right.priority) ||
    Date.parse(left.created_at ?? left.createdAt) - Date.parse(right.created_at ?? right.createdAt) ||
    String(left.id).localeCompare(String(right.id))
  );
}

/**
 * Try queued matches in their persisted priority order. A currently blocked
 * item must not prevent an unrelated later-time fixture from using a free
 * physical table. The database transaction remains authoritative for every
 * candidate; known stale/conflict outcomes are deferred to an administrator.
 */
export async function promoteEventQueueCandidates(rows, allocate) {
  if (!Array.isArray(rows) || typeof allocate !== "function") {
    throw new TypeError("Queued matches and an allocation operation are required.");
  }
  const promoted = [];
  for (const item of rows) {
    try {
      const outcome = await allocate(item);
      if (outcome?.status === "queued") continue;
      if (outcome) promoted.push(outcome);
    } catch (error) {
      if ([403, 404, 409].includes(Number(error?.status))) continue;
      throw error;
    }
  }
  return promoted;
}
