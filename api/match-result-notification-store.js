
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const ACCOUNT_ID = /^[^\u0000-\u001f\u007f]{1,128}$/u;
const REVISION = /^(0|[1-9][0-9]{0,18})$/u;

export class MatchResultNotificationStoreError extends Error {
  constructor(status, message, code = "match_result_notification_error") {
    super(message);
    this.name = "MatchResultNotificationStoreError";
    this.status = status;
    this.code = code;
  }
}

function invalid(message) {
  throw new MatchResultNotificationStoreError(400, message, "invalid_request");
}

function requireActor(actorId) {
  if (typeof actorId !== "string" || !ACCOUNT_ID.test(actorId)) {
    throw new MatchResultNotificationStoreError(401, "Sign in to use match notifications.", "authentication_required");
  }
}

function requireUuid(value, label) {
  if (typeof value !== "string" || !UUID.test(value)) invalid(`Enter a valid ${label}.`);
  return value;
}

function requireRevision(value) {
  if (typeof value !== "string" || !REVISION.test(value)) invalid("Reload the saved match before sending its result.");
  return value;
}

async function withActorTransaction(database, actorId, work, { readOnly = false } = {}) {
  const client = await database.connect();
  try {
    await client.query(readOnly ? "BEGIN READ ONLY" : "BEGIN");
    await client.query("SELECT pg_catalog.set_config('breakdish.actor_user_id',$1,true)", [actorId]);
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    try { await client.query("ROLLBACK"); } catch { /* Preserve the first failure. */ }
    if (error instanceof MatchResultNotificationStoreError) throw error;
    if (error?.code === "40001" && error?.constraint === "match_result_notification_stale_revision") {
      throw new MatchResultNotificationStoreError(409, "The saved match changed. Reload it before sending.", "match_revision_changed");
    }
    if (error?.code === "42501") {
      throw new MatchResultNotificationStoreError(403, "You are not authorized to send this match result.", "notification_not_authorized");
    }
    if (error?.code === "P0002") {
      throw new MatchResultNotificationStoreError(404, "This match notification is not available.", "notification_not_found");
    }
    if (error?.code === "55000" && error?.constraint === "match_result_notification_flyer_mode_unavailable") {
      throw new MatchResultNotificationStoreError(409, "Flyer result sharing is not available until official event status can be verified.", "flyer_mode_unavailable");
    }
    if (error?.code === "23514") {
      throw new MatchResultNotificationStoreError(409, "This match result is not eligible for sharing.", "result_not_shareable");
    }
    throw error;
  } finally {
    client.release();
  }
}

function safeInboxRow(row) {
  if (!row || typeof row.notification_id !== "string" || !UUID.test(row.notification_id) ||
      typeof row.match_id !== "string" || !UUID.test(row.match_id) ||
      typeof row.result_revision !== "string" || !REVISION.test(row.result_revision)) {
    throw new Error("Match-result notification query returned an invalid row.");
  }
  return Object.freeze({
    id: row.notification_id,
    matchId: row.match_id,
    resultRevision: String(row.result_revision),
    sentAt: row.sent_at,
    readAt: row.read_at ?? null
  });
}

/**
 * Database-backed, in-platform match-result notices. No email, push delivery,
 * user-selected recipient, message body, or guest identity is accepted here.
 * The DB candidate remains inactive until its guarded acceptance is approved.
 */
export function createMatchResultNotificationStore(database) {
  if (!database || typeof database.connect !== "function") throw new TypeError("A database pool is required.");

  return Object.freeze({
    async sendToOpponents(matchId, actorId, expectedRevision) {
      requireActor(actorId);
      requireUuid(matchId, "match ID");
      const revision = requireRevision(expectedRevision);
      return withActorTransaction(database, actorId, async (client) => {
        const result = await client.query(
          "SELECT recipient_count, created_count FROM public.breakdish_send_match_result_notification($1::uuid,$2::bigint)",
          [matchId, revision]
        );
        const row = result.rows?.[0];
        if (!row) throw new Error("Match-result notification function returned no result.");
        const recipientCount = Number(row.recipient_count);
        const createdCount = Number(row.created_count);
        if (!Number.isSafeInteger(recipientCount) || recipientCount < 0 ||
            !Number.isSafeInteger(createdCount) || createdCount < 0 || createdCount > recipientCount) {
          throw new Error("Match-result notification function returned invalid counts.");
        }
        return Object.freeze({
          recipientCount,
          createdCount
        });
      });
    },

    async listForPlayer(actorId, limit = 50) {
      requireActor(actorId);
      if (!Number.isInteger(limit) || limit < 1 || limit > 100) invalid("Choose between 1 and 100 notifications.");
      return withActorTransaction(database, actorId, async (client) => {
        const result = await client.query(
          "SELECT notification_id, match_id, result_revision, sent_at, read_at FROM public.breakdish_list_match_result_notifications($1::integer)",
          [limit]
        );
        return Object.freeze((result.rows ?? []).map(safeInboxRow));
      }, { readOnly: true });
    },

    async markRead(actorId, notificationId) {
      requireActor(actorId);
      requireUuid(notificationId, "notification ID");
      return withActorTransaction(database, actorId, async (client) => {
        const result = await client.query(
          "SELECT public.breakdish_mark_match_result_notification_read($1::uuid) AS updated",
          [notificationId]
        );
        return result.rows?.[0]?.updated === true;
      });
    }
  });
}
