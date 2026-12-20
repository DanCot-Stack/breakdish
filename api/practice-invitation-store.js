import { createHash, randomBytes } from "node:crypto";
import { LeagueStoreError } from "./league-store.js";
import { normalizeRaceFormat } from "./race-format.js";

const MAX_OPEN_INVITATIONS = 5;
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

export function createPracticeInvitationToken() {
  return randomBytes(32).toString("base64url");
}

export function digestPracticeInvitationToken(token) {
  if (typeof token !== "string" || !TOKEN_PATTERN.test(token)) return null;
  const decoded = Buffer.from(token, "base64url");
  if (decoded.length !== 32 || decoded.toString("base64url") !== token) return null;
  return createHash("sha256").update(decoded).digest();
}

function invalidInvitation() {
  return new LeagueStoreError(404, "This Practice invitation is unavailable.");
}

function mapInvitationError(error) {
  if (error instanceof LeagueStoreError) return error;
  if (error?.code === "23505") return new LeagueStoreError(409, "This Practice invitation has already been used or changed.");
  if (error?.code === "23514") return new LeagueStoreError(409, "This Practice invitation can no longer be changed.");
  if (error?.code === "23503") return invalidInvitation();
  return error;
}

async function withActorTransaction(database, actorId, work, operation, { readOnly = false } = {}) {
  const client = await database.connect();
  try {
    await client.query(readOnly ? "BEGIN READ ONLY" : "BEGIN");
    await client.query("SELECT set_config('breakdish.actor_user_id', $1, true)", [actorId]);
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    if (error?.code === "23514") {
      const constraint = typeof error.constraint === "string" &&
        /^practice_invitation(?:s)?_[a-z0-9_]{1,54}$/u.test(error.constraint)
        ? error.constraint
        : "unclassified";
      console.error("BREAKDISH_PRACTICE_INVITATION_CONSTRAINT_FAILURE", JSON.stringify({
        operation,
        sqlState: "23514",
        constraint
      }));
    }
    try { await client.query("ROLLBACK"); } catch { /* Preserve the original error. */ }
    throw mapInvitationError(error);
  } finally {
    client.release();
  }
}

function cleanFormatName(value) {
  const name = typeof value === "string" ? value.trim() : "Practice invitation";
  if (!name || name.length > 120) throw new LeagueStoreError(400, "Enter a match format name of 1 to 120 characters.");
  return name;
}

function invitationSummary(row, actorId) {
  const isCreator = row.creator_user_id === actorId;
  const status = ["pending", "accepted_pending_creator"].includes(row.status) && row.is_expired === true
    ? "expired"
    : row.status;
  return {
    id: row.id,
    role: isCreator ? "creator" : "claimant",
    matchId: status === "consumed" ? row.match_id : null,
    status,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    acceptedAt: row.accepted_at,
    formatName: row.format_name,
    raceTo: Number(row.race_to),
    otherPlayerName: isCreator ? row.claimant_name ?? null : row.creator_name
  };
}

export function createPracticeInvitationStore(database, matchStore) {
  if (!database?.connect || typeof matchStore?.createMatch !== "function") {
    throw new TypeError("Practice invitations require the existing database and Match Engine store.");
  }

  return {
    async create(actorId, details = {}) {
      const formatName = cleanFormatName(details.formatName);
      let format;
      try { format = normalizeRaceFormat(details); }
      catch (error) { throw new LeagueStoreError(400, error.message); }
      const token = createPracticeInvitationToken();
      const tokenDigest = digestPracticeInvitationToken(token);
      const frames = format.frames.map(({ frameNumber, type }) => ({ frameNumber, type }));
      const invitation = await withActorTransaction(database, actorId, async (client) => {
        // Serialise the open-invitation count and insert without write access to auth records.
        const account = await client.query(`SELECT id FROM "user"
          CROSS JOIN (SELECT pg_catalog.pg_advisory_xact_lock(1886417006,pg_catalog.hashtext($1::text))) AS guard
          WHERE id=$1`, [actorId]);
        if (!account.rows[0]) throw new LeagueStoreError(401, "Sign in with a registered player account to invite a Practice partner.");
        const active = await client.query(
          `SELECT count(*)::integer AS total FROM practice_invitations
           WHERE creator_user_id = $1 AND status IN ('pending','accepted_pending_creator')
             AND expires_at > clock_timestamp()`, [actorId]
        );
        if (Number(active.rows[0]?.total) >= MAX_OPEN_INVITATIONS) {
          throw new LeagueStoreError(429, "You have reached the limit of open Practice invitations.");
        }
        const result = await client.query(
          matchStore.capabilities?.databaseInvitationClock === true
          ? `INSERT INTO practice_invitations (creator_user_id, token_digest, format_name, race_to, frames)
             VALUES($1,$2,$3,$4,$5::jsonb) RETURNING id, status, created_at, expires_at`
          : `WITH invitation_clock AS MATERIALIZED (
             SELECT clock_timestamp() AS created_at
           )
           INSERT INTO practice_invitations
             (creator_user_id, token_digest, format_name, race_to, frames, created_at, expires_at)
           SELECT $1,$2,$3,$4,$5::jsonb, invitation_clock.created_at,
             invitation_clock.created_at + interval '24 hours'
           FROM invitation_clock
           RETURNING id, status, created_at, expires_at`,
          [actorId, tokenDigest, formatName, format.raceTo, JSON.stringify(frames)]
        );
        return result.rows[0];
      }, "invitation-create");
      // The bearer token is returned once to the authenticated creator. Only its
      // SHA-256 digest is stored; it is never included in audit or server logs.
      return { invitation: { id: invitation.id, status: invitation.status, createdAt: invitation.created_at,
        expiresAt: invitation.expires_at, formatName, raceTo: format.raceTo }, shareToken: token };
    },

    async preview(actorId, token) {
      const tokenDigest = digestPracticeInvitationToken(token);
      if (!tokenDigest) throw invalidInvitation();
      const row = await withActorTransaction(database, actorId, async (client) => {
        const result = await client.query(
          `SELECT i.id, i.creator_user_id, i.status, i.format_name, i.race_to, i.frames,
             i.created_at, i.expires_at, i.expires_at <= clock_timestamp() AS is_expired,
             coalesce(pp.display_name, u.name) AS creator_name
           FROM practice_invitations i JOIN "user" u ON u.id = i.creator_user_id
           LEFT JOIN player_profiles pp ON pp.user_id = i.creator_user_id
           WHERE i.token_digest = $1 FOR SHARE OF i`, [tokenDigest]
        );
        const invitation = result.rows[0];
        if (!invitation || invitation.creator_user_id === actorId || invitation.status !== "pending" ||
            invitation.is_expired) throw invalidInvitation();
        return invitation;
      }, "invitation-preview");
      return { invitation: {
        creatorName: row.creator_name,
        formatName: row.format_name,
        raceTo: Number(row.race_to),
        frames: row.frames,
        expiresAt: row.expires_at
      } };
    },

    async respond(actorId, token, decision) {
      if (!new Set(["accept", "decline"]).has(decision)) {
        throw new LeagueStoreError(400, "Choose whether to accept or decline this Practice invitation.");
      }
      const tokenDigest = digestPracticeInvitationToken(token);
      if (!tokenDigest) throw invalidInvitation();
      const result = await withActorTransaction(database, actorId, async (client) => {
        const selected = await client.query(
          `SELECT id, creator_user_id, claimant_user_id, status, expires_at,
             expires_at <= clock_timestamp() AS is_expired
           FROM practice_invitations WHERE token_digest = $1 FOR UPDATE`, [tokenDigest]
        );
        const invitation = selected.rows[0];
        if (!invitation || invitation.creator_user_id === actorId || invitation.status !== "pending") {
          throw invalidInvitation();
        }
        if (invitation.is_expired) {
          await client.query(
            `UPDATE practice_invitations SET status = 'expired' WHERE id = $1`,
            [invitation.id]
          );
          return { expired: true };
        }
        if (decision === "accept") {
          await client.query(
            `UPDATE practice_invitations SET claimant_user_id = $2, status = 'accepted_pending_creator'
             WHERE id = $1`, [invitation.id, actorId]
          );
        } else {
          await client.query(
            `UPDATE practice_invitations SET claimant_user_id = $2, status = 'declined'
             WHERE id = $1`, [invitation.id, actorId]
          );
        }
        return { status: decision === "accept" ? "accepted_pending_creator" : "declined" };
      }, "invitation-respond");
      if (result.expired) throw invalidInvitation();
      return result;
    },

    async list(actorId) {
      return withActorTransaction(database, actorId, async (client) => {
        const result = await client.query(
          `SELECT i.id, i.creator_user_id, i.status, i.format_name, i.race_to,
             i.created_at, i.expires_at, i.accepted_at, i.match_id,
             (i.status IN ('pending','accepted_pending_creator') AND i.expires_at <= clock_timestamp()) AS is_expired,
             coalesce(claimant_profile.display_name, claimant.name) AS claimant_name,
             coalesce(creator_profile.display_name, creator.name) AS creator_name
           FROM practice_invitations i
           JOIN "user" creator ON creator.id = i.creator_user_id
           LEFT JOIN player_profiles creator_profile ON creator_profile.user_id = i.creator_user_id
           LEFT JOIN "user" claimant ON claimant.id = i.claimant_user_id
           LEFT JOIN player_profiles claimant_profile ON claimant_profile.user_id = i.claimant_user_id
           WHERE i.creator_user_id = $1 OR i.claimant_user_id = $1
           ORDER BY i.created_at DESC, i.id DESC LIMIT 50`, [actorId]
        );
        return { invitations: result.rows.map((row) => invitationSummary(row, actorId)) };
      }, "invitation-list", { readOnly: true });
    },

    async confirm(actorId, invitationId) {
      const result = await withActorTransaction(database, actorId, async (client) => {
        const selected = await client.query(
          `SELECT id, creator_user_id, claimant_user_id, status, format_name, race_to, frames, expires_at,
             expires_at <= clock_timestamp() AS is_expired
           FROM practice_invitations WHERE id = $1 FOR UPDATE`, [invitationId]
        );
        const invitation = selected.rows[0];
        if (!invitation || invitation.creator_user_id !== actorId) throw invalidInvitation();
        if (invitation.status !== "accepted_pending_creator") {
          throw new LeagueStoreError(409, "This Practice invitation is not awaiting your confirmation.");
        }
        if (invitation.is_expired) {
          await client.query(
            `UPDATE practice_invitations SET status = 'expired' WHERE id = $1`,
            [invitation.id]
          );
          return { expired: true };
        }
        const format = normalizeRaceFormat({ raceTo: Number(invitation.race_to), frames: invitation.frames });
        const match = await matchStore.createMatch(actorId, {
          type: "practice",
          raceTo: format.raceTo,
          frames: format.frames,
          formatName: invitation.format_name,
          participants: [
            { userId: invitation.creator_user_id, side: 1 },
            { userId: invitation.claimant_user_id, side: 2 }
          ]
        }, { practiceInvitationId: invitation.id, transactionClient: client });
        await client.query(
          `UPDATE practice_invitations SET status = 'consumed', match_id = $2 WHERE id = $1`,
          [invitation.id, match.match.id]
        );
        return { match };
      }, "invitation-confirm");
      if (result.expired) throw new LeagueStoreError(410, "This Practice invitation has expired.");
      return result;
    },

    async cancel(actorId, invitationId) {
      const result = await withActorTransaction(database, actorId, async (client) => {
        const selected = await client.query(
          `SELECT id, creator_user_id, status, expires_at,
             expires_at <= clock_timestamp() AS is_expired
           FROM practice_invitations WHERE id = $1 FOR UPDATE`, [invitationId]
        );
        const invitation = selected.rows[0];
        if (!invitation || invitation.creator_user_id !== actorId) throw invalidInvitation();
        if (!["pending", "accepted_pending_creator"].includes(invitation.status)) {
          throw new LeagueStoreError(409, "This Practice invitation can no longer be cancelled.");
        }
        if (invitation.is_expired) {
          await client.query(
            `UPDATE practice_invitations SET status = 'expired' WHERE id = $1`,
            [invitation.id]
          );
          return { expired: true };
        }
        await client.query(
          `UPDATE practice_invitations SET status = 'cancelled' WHERE id = $1`, [invitation.id]
        );
        return { status: "cancelled" };
      }, "invitation-cancel");
      if (result.expired) throw new LeagueStoreError(410, "This Practice invitation has expired.");
      return result;
    }
  };
}
