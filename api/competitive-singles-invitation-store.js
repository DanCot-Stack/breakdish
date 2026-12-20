import { createHash, randomBytes } from "node:crypto";
import { LeagueStoreError } from "./league-store.js";
import { normalizeRaceFormat } from "./race-format.js";

const MAX_OPEN_INVITATIONS = 5;
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/u;

export function createCompetitiveSinglesInvitationToken() {
  return randomBytes(32).toString("base64url");
}

export function digestCompetitiveSinglesInvitationToken(token) {
  if (typeof token !== "string" || !TOKEN_PATTERN.test(token)) return null;
  const decoded = Buffer.from(token, "base64url");
  if (decoded.length !== 32 || decoded.toString("base64url") !== token) return null;
  return createHash("sha256").update(decoded).digest();
}

function unavailable() {
  return new LeagueStoreError(404, "This Competitive Singles invitation is unavailable.");
}

function mapError(error) {
  if (error instanceof LeagueStoreError) return error;
  if (error?.code === "23505") return new LeagueStoreError(409, "This invitation has already been used or changed.");
  if (error?.code === "23514") return new LeagueStoreError(409, "This invitation can no longer be changed.");
  if (error?.code === "23503") return unavailable();
  return error;
}

async function withActorTransaction(database, actorId, work, { readOnly = false } = {}) {
  const client = await database.connect();
  try {
    await client.query(readOnly ? "BEGIN READ ONLY" : "BEGIN");
    await client.query("SELECT set_config('breakdish.actor_user_id', $1, true)", [actorId]);
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    try { await client.query("ROLLBACK"); } catch { /* Preserve the original error. */ }
    throw mapError(error);
  } finally {
    client.release();
  }
}

function cleanFormatName(value) {
  const name = typeof value === "string" ? value.trim() : "Competitive Singles";
  if (!name || name.length > 120) throw new LeagueStoreError(400, "Enter a match format name of 1 to 120 characters.");
  return name;
}

function invitationSummary(row, actorId) {
  const isCreator = row.creator_user_id === actorId;
  const expired = ["pending", "accepted_pending_creator"].includes(row.status) && row.is_expired === true;
  return Object.freeze({
    id: row.id,
    role: isCreator ? "creator" : "opponent",
    matchId: row.status === "consumed" ? row.match_id : null,
    status: expired ? "expired" : row.status,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    acceptedAt: row.accepted_at,
    formatName: row.format_name,
    raceTo: Number(row.race_to),
    otherPlayerName: isCreator ? row.opponent_name ?? null : row.creator_name
  });
}

/**
 * Direct registered-player competitive Singles challenges. The invitee must
 * accept and the creator must confirm before a competitive Match Store record
 * is created. Only a digest of the one-time bearer token is persisted.
 */
export function createCompetitiveSinglesInvitationStore(database, matchStore) {
  if (!database?.connect || typeof matchStore?.createMatch !== "function") {
    throw new TypeError("Competitive Singles invitations require the existing database and Match Engine store.");
  }

  return {
    async create(actorId, details = {}) {
      if (typeof actorId !== "string" || !actorId || actorId.length > 128) {
        throw new LeagueStoreError(401, "Sign in with a registered player account to create a challenge.");
      }
      const formatName = cleanFormatName(details.formatName);
      let format;
      try { format = normalizeRaceFormat(details); }
      catch (error) { throw new LeagueStoreError(400, error.message); }
      const token = createCompetitiveSinglesInvitationToken();
      const tokenDigest = digestCompetitiveSinglesInvitationToken(token);
      const frames = format.frames.map(({ frameNumber, type }) => ({ frameNumber, type }));
      const invitation = await withActorTransaction(database, actorId, async (client) => {
        const account = await client.query(`SELECT id FROM "user"
          CROSS JOIN (SELECT pg_catalog.pg_advisory_xact_lock(1886417006,pg_catalog.hashtext($1::text))) AS guard
          WHERE id=$1`, [actorId]);
        if (!account.rows[0]) throw new LeagueStoreError(401, "Sign in with a registered player account to create a challenge.");
        const open = await client.query(
          `SELECT count(*)::integer AS total FROM competitive_singles_invitations
            WHERE creator_user_id=$1 AND status IN ('pending','accepted_pending_creator')
              AND expires_at>clock_timestamp()`, [actorId]
        );
        if (Number(open.rows[0]?.total) >= MAX_OPEN_INVITATIONS) {
          throw new LeagueStoreError(429, "You have reached the limit of open Competitive Singles challenges.");
        }
        const inserted = await client.query(
          `WITH invitation_clock AS MATERIALIZED (SELECT clock_timestamp() AS created_at)
           INSERT INTO competitive_singles_invitations
             (creator_user_id,token_digest,format_name,race_to,frames,created_at,expires_at)
           SELECT $1,$2,$3,$4,$5::jsonb,invitation_clock.created_at,
             invitation_clock.created_at+interval '24 hours' FROM invitation_clock
           RETURNING id,status,created_at,expires_at`,
          [actorId, tokenDigest, formatName, format.raceTo, JSON.stringify(frames)]
        );
        return inserted.rows[0];
      });
      return Object.freeze({
        invitation: Object.freeze({ id: invitation.id, status: invitation.status,
          createdAt: invitation.created_at, expiresAt: invitation.expires_at,
          formatName, raceTo: format.raceTo }),
        shareToken: token
      });
    },

    async preview(actorId, token) {
      const tokenDigest = digestCompetitiveSinglesInvitationToken(token);
      if (!tokenDigest) throw unavailable();
      const row = await withActorTransaction(database, actorId, async (client) => {
        const selected = await client.query(
          `SELECT i.creator_user_id,i.status,i.format_name,i.race_to,i.frames,i.expires_at,
             i.expires_at<=clock_timestamp() AS is_expired,
             coalesce(profile.display_name,u.name) AS creator_name
           FROM competitive_singles_invitations i JOIN "user" u ON u.id=i.creator_user_id
           LEFT JOIN player_profiles profile ON profile.user_id=i.creator_user_id
           WHERE i.token_digest=$1`, [tokenDigest]
        );
        const invitation = selected.rows[0];
        if (!invitation || invitation.creator_user_id === actorId || invitation.status !== "pending" || invitation.is_expired) {
          throw unavailable();
        }
        return invitation;
      }, { readOnly: true });
      return Object.freeze({ invitation: Object.freeze({
        creatorName: row.creator_name,
        formatName: row.format_name,
        raceTo: Number(row.race_to),
        frames: row.frames,
        expiresAt: row.expires_at
      }) });
    },

    async respond(actorId, token, decision) {
      if (!new Set(["accept", "decline"]).has(decision)) {
        throw new LeagueStoreError(400, "Choose whether to accept or decline this Competitive Singles challenge.");
      }
      if (typeof actorId !== "string" || !actorId) throw new LeagueStoreError(401, "Sign in with a registered player account to respond.");
      const tokenDigest = digestCompetitiveSinglesInvitationToken(token);
      if (!tokenDigest) throw unavailable();
      const result = await withActorTransaction(database, actorId, async (client) => {
        const selected = await client.query(
          `SELECT id,creator_user_id,status,expires_at,expires_at<=clock_timestamp() AS is_expired
             FROM competitive_singles_invitations WHERE token_digest=$1 FOR UPDATE`, [tokenDigest]
        );
        const invitation = selected.rows[0];
        if (!invitation || invitation.creator_user_id === actorId || invitation.status !== "pending") throw unavailable();
        if (invitation.is_expired) {
          await client.query(
            "UPDATE competitive_singles_invitations SET status='expired' WHERE id=$1",
            [invitation.id]
          );
          return { expired: true };
        }
        const status = decision === "accept" ? "accepted_pending_creator" : "declined";
        await client.query(
          "UPDATE competitive_singles_invitations SET opponent_user_id=$2,status=$3 WHERE id=$1",
          [invitation.id, actorId, status]
        );
        return { status };
      });
      if (result.expired) throw unavailable();
      return Object.freeze(result);
    },

    async list(actorId) {
      if (typeof actorId !== "string" || !actorId) throw new LeagueStoreError(401, "Sign in to view your challenges.");
      return withActorTransaction(database, actorId, async (client) => {
        const selected = await client.query(
          `SELECT i.id,i.creator_user_id,i.opponent_user_id,i.status,i.format_name,i.race_to,
             i.created_at,i.expires_at,i.accepted_at,i.match_id,
             (i.status IN ('pending','accepted_pending_creator') AND i.expires_at<=clock_timestamp()) AS is_expired,
             coalesce(opponent_profile.display_name,opponent.name) AS opponent_name,
             coalesce(creator_profile.display_name,creator.name) AS creator_name
           FROM competitive_singles_invitations i
           JOIN "user" creator ON creator.id=i.creator_user_id
           LEFT JOIN player_profiles creator_profile ON creator_profile.user_id=i.creator_user_id
           LEFT JOIN "user" opponent ON opponent.id=i.opponent_user_id
           LEFT JOIN player_profiles opponent_profile ON opponent_profile.user_id=i.opponent_user_id
           WHERE i.creator_user_id=$1 OR i.opponent_user_id=$1
           ORDER BY i.created_at DESC,i.id DESC LIMIT 50`, [actorId]
        );
        return Object.freeze({ invitations: Object.freeze(selected.rows.map((row) => invitationSummary(row, actorId))) });
      }, { readOnly: true });
    },

    async confirm(actorId, invitationId) {
      if (typeof actorId !== "string" || !actorId) throw new LeagueStoreError(401, "Sign in to confirm this challenge.");
      const result = await withActorTransaction(database, actorId, async (client) => {
        const selected = await client.query(
          `SELECT id,creator_user_id,opponent_user_id,status,format_name,race_to,frames,expires_at,
             expires_at<=clock_timestamp() AS is_expired
             FROM competitive_singles_invitations WHERE id=$1 FOR UPDATE`, [invitationId]
        );
        const invitation = selected.rows[0];
        if (!invitation || invitation.creator_user_id !== actorId) throw unavailable();
        if (invitation.status !== "accepted_pending_creator") {
          throw new LeagueStoreError(409, "This challenge is not awaiting your confirmation.");
        }
        if (invitation.is_expired) {
          await client.query(
            "UPDATE competitive_singles_invitations SET status='expired' WHERE id=$1",
            [invitation.id]
          );
          return { expired: true };
        }
        const format = normalizeRaceFormat({ raceTo: Number(invitation.race_to), frames: invitation.frames });
        const match = await matchStore.createMatch(actorId, {
          type: "competitive_singles",
          raceTo: format.raceTo,
          frames: format.frames,
          formatName: invitation.format_name,
          participants: [
            { userId: invitation.creator_user_id, side: 1 },
            { userId: invitation.opponent_user_id, side: 2 }
          ]
        }, { competitiveSinglesInvitationId: invitation.id, transactionClient: client });
        await client.query(
          `UPDATE competitive_singles_invitations SET status='consumed',match_id=$2 WHERE id=$1`,
          [invitation.id, match.match.id]
        );
        return { match };
      });
      if (result.expired) throw new LeagueStoreError(410, "This Competitive Singles challenge has expired.");
      return Object.freeze(result);
    },

    async cancel(actorId, invitationId) {
      if (typeof actorId !== "string" || !actorId) throw new LeagueStoreError(401, "Sign in to cancel this challenge.");
      const result = await withActorTransaction(database, actorId, async (client) => {
        const selected = await client.query(
          `SELECT id,creator_user_id,status,expires_at,expires_at<=clock_timestamp() AS is_expired
             FROM competitive_singles_invitations WHERE id=$1 FOR UPDATE`, [invitationId]
        );
        const invitation = selected.rows[0];
        if (!invitation || invitation.creator_user_id !== actorId) throw unavailable();
        if (!["pending", "accepted_pending_creator"].includes(invitation.status)) {
          throw new LeagueStoreError(409, "This challenge can no longer be cancelled.");
        }
        if (invitation.is_expired) {
          await client.query(
            "UPDATE competitive_singles_invitations SET status='expired' WHERE id=$1",
            [invitation.id]
          );
          return { expired: true };
        }
        await client.query("UPDATE competitive_singles_invitations SET status='cancelled' WHERE id=$1", [invitation.id]);
        return { status: "cancelled" };
      });
      if (result.expired) throw new LeagueStoreError(410, "This Competitive Singles challenge has expired.");
      return Object.freeze(result);
    }
  };
}
