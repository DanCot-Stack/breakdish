const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;

export function eventResultLockKey(eventId) {
  if (typeof eventId !== "string" || !UUID.test(eventId)) {
    throw new TypeError("A valid event identifier is required for result coordination.");
  }
  return `breakdish:event-result:v1:${eventId.toLowerCase()}`;
}

/** Serialize audited post-completion result amendments with any event-result consumer. */
export async function acquireEventResultLock(client, eventId) {
  if (!client || typeof client.query !== "function") {
    throw new TypeError("A database transaction client is required for event-result coordination.");
  }
  const lockKey = eventResultLockKey(eventId);
  await client.query(
    "SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended($1, 0))",
    [lockKey]
  );
}

/**
 * Run an event-wide result consumer under the same lock as completed-result
 * corrections. The callback must re-read the authoritative result state after
 * the lock has been acquired; callers must not accept a previously previewed
 * plan as evidence.
 */
export async function withEventResultLock(database, eventId, operation) {
  eventResultLockKey(eventId);
  if (!database || typeof database.connect !== "function") {
    throw new TypeError("A database pool is required for event-result coordination.");
  }
  if (typeof operation !== "function") {
    throw new TypeError("An event-result operation is required.");
  }

  const client = await database.connect();
  let transactionOpen = false;
  try {
    await client.query("BEGIN");
    transactionOpen = true;
    await client.query("SET LOCAL lock_timeout = '5000ms'");
    await acquireEventResultLock(client, eventId);
    const result = await operation(client);
    await client.query("COMMIT");
    transactionOpen = false;
    return result;
  } catch (error) {
    if (transactionOpen) {
      try { await client.query("ROLLBACK"); } catch { /* Preserve the original failure. */ }
    }
    throw error;
  } finally {
    client.release();
  }
}
