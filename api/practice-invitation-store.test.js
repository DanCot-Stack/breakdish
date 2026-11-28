import test from "node:test";
import assert from "node:assert/strict";
import { createPracticeInvitationStore, createPracticeInvitationToken, digestPracticeInvitationToken } from "./practice-invitation-store.js";

const invitationId = "123e4567-e89b-42d3-a456-426614174080";
const future = new Date(Date.now() + 60_000).toISOString();

test("creation stores a digest, derives creator from the session and uses database expiry defaults", async () => {
  const calls = [];
  const client = {
    async query(sql, values = []) {
      calls.push({ sql, values });
      if (["BEGIN", "COMMIT", "ROLLBACK"].includes(sql) || sql.startsWith("SELECT set_config")) return { rows: [] };
      if (sql.includes('SELECT id FROM "user"')) return { rows: [{ id: "creator" }] };
      if (sql.includes("SELECT count(*)::integer AS total")) return { rows: [{ total: 0 }] };
      if (sql.includes("INSERT INTO practice_invitations")) {
        assert.match(sql, /creator_user_id, token_digest, format_name, race_to, frames, created_at, expires_at/);
        assert.match(sql, /WITH invitation_clock AS MATERIALIZED \(\s*SELECT clock_timestamp\(\) AS created_at[\s\S]*invitation_clock\.created_at \+ interval '24 hours'/,
          "Creation and expiry share one database timestamp, preserving the schema's exact 24-hour bound.");
        assert.doesNotMatch(sql, /expires_at\s*=\s*\$/,
          "Invitation expiry remains calculated by PostgreSQL, not supplied by the caller.");
        return { rows: [{ id: invitationId, status: "pending", created_at: "created", expires_at: future }] };
      }
      throw new Error("Unexpected Practice invitation query.");
    }, release() { this.released = true; }
  };
  const store = createPracticeInvitationStore({ async connect() { return client; } }, { async createMatch() {} });
  const created = await store.create("creator", {
    formatName: "Friendly", raceTo: 1, frames: [{ type: "singles" }], creatorUserId: "forged", participants: ["forged"]
  });
  assert.match(created.shareToken, /^[A-Za-z0-9_-]{43}$/);
  const insert = calls.find(({ sql }) => sql.includes("INSERT INTO practice_invitations"));
  assert.equal(insert.values[0], "creator");
  assert.ok(Buffer.isBuffer(insert.values[1]));
  assert.equal(insert.values[1].length, 32);
  assert.notEqual(insert.values[1].toString("base64url"), created.shareToken);
  assert.equal(insert.values.includes(created.shareToken), false);
  assert.ok(calls.some(({ sql }) => sql === "SELECT set_config('breakdish.actor_user_id', $1, true)"));
  assert.equal(calls.at(-1).sql, "COMMIT");
  assert.equal(client.released, true);
});

test("Practice invitation check failures log only a safe operation, SQLSTATE and constraint identifier", async () => {
  const output = [];
  const originalError = console.error;
  console.error = (...values) => output.push(values.join(" "));
  const client = {
    async query(sql) {
      if (["BEGIN", "COMMIT", "ROLLBACK"].includes(sql) || sql.startsWith("SELECT set_config")) return { rows: [] };
      if (sql.includes('SELECT id FROM "user"')) return { rows: [{ id: "synthetic-creator-private-id" }] };
      if (sql.includes("SELECT count(*)::integer AS total")) return { rows: [{ total: 0 }] };
      if (sql.includes("INSERT INTO practice_invitations")) {
        throw Object.assign(new Error("sensitive SQL parameter and user detail"), {
          code: "23514", constraint: "practice_invitations_check"
        });
      }
      throw new Error("Unexpected Practice invitation query.");
    },
    release() {}
  };
  const store = createPracticeInvitationStore({ async connect() { return client; } }, { async createMatch() {} });
  try {
    await assert.rejects(store.create("synthetic-creator-private-id", {
      formatName: "Friendly", raceTo: 1, frames: [{ type: "singles" }]
    }), (error) => error.status === 409);
  } finally {
    console.error = originalError;
  }
  assert.equal(output.length, 1);
  assert.match(output[0], /^BREAKDISH_PRACTICE_INVITATION_CONSTRAINT_FAILURE /);
  assert.deepEqual(JSON.parse(output[0].slice(output[0].indexOf("{") )), {
    operation: "invitation-create", sqlState: "23514", constraint: "practice_invitations_check"
  });
  assert.doesNotMatch(output[0], /sensitive SQL parameter|synthetic-creator-private-id|Friendly/u);
});

test("confirmation locks one invitation and creates/consumes through the same transaction client", async () => {
  const calls = [];
  let invitationStatus = "accepted_pending_creator";
  const client = {
    async query(sql, values = []) {
      calls.push({ sql, values });
      if (["BEGIN", "COMMIT", "ROLLBACK"].includes(sql) || sql.startsWith("SELECT set_config")) return { rows: [] };
      if (sql.includes("FROM practice_invitations WHERE id = $1 FOR UPDATE")) {
        return { rows: [{ id: invitationId, creator_user_id: "creator", claimant_user_id: "claimant",
          status: invitationStatus, format_name: "Friendly", race_to: 1, frames: [{ frameNumber: 1, type: "singles" }], expires_at: future }] };
      }
      if (sql.includes("UPDATE practice_invitations SET status = 'consumed'")) {
        invitationStatus = "consumed";
        return { rows: [] };
      }
      throw new Error("Unexpected Practice invitation query.");
    }, release() { this.released = true; }
  };
  let matchCalls = 0;
  const store = createPracticeInvitationStore({ async connect() { return client; } }, {
    async createMatch(actorId, details, options) {
      matchCalls++;
      assert.equal(actorId, "creator");
      assert.equal(options.practiceInvitationId, invitationId);
      assert.equal(options.transactionClient, client);
      assert.deepEqual(details.participants, [
        { userId: "creator", side: 1 }, { userId: "claimant", side: 2 }
      ]);
      assert.equal(details.type, "practice");
      return { match: { id: "match-1" } };
    }
  });
  const result = await store.confirm("creator", invitationId);
  assert.equal(result.match.match.id, "match-1");
  assert.equal(matchCalls, 1);
  assert.match(calls.find(({ sql }) => sql.includes("FOR UPDATE"))?.sql || "", /FOR UPDATE/);
  assert.equal(calls.find(({ sql }) => sql.includes("UPDATE practice_invitations SET status = 'consumed'"))?.values[1], "match-1");
  assert.equal(calls.at(-1).sql, "COMMIT");
  assert.equal(client.released, true);
});

test("a failed Match Engine creation rolls the invitation transaction back without consuming it", async () => {
  const calls = [];
  const client = {
    async query(sql) {
      calls.push(sql);
      if (["BEGIN", "COMMIT", "ROLLBACK"].includes(sql) || sql.startsWith("SELECT set_config")) return { rows: [] };
      if (sql.includes("FROM practice_invitations WHERE id = $1 FOR UPDATE")) return { rows: [{
        id: invitationId, creator_user_id: "creator", claimant_user_id: "claimant", status: "accepted_pending_creator",
        format_name: "Friendly", race_to: 1, frames: [{ frameNumber: 1, type: "singles" }], expires_at: future
      }] };
      throw new Error("Unexpected Practice invitation query.");
    }, release() {}
  };
  const store = createPracticeInvitationStore({ async connect() { return client; } }, {
    async createMatch() { throw new Error("synthetic Match Engine failure"); }
  });
  await assert.rejects(store.confirm("creator", invitationId), /synthetic Match Engine failure/);
  assert.ok(calls.includes("ROLLBACK"));
  assert.equal(calls.some((sql) => sql.includes("UPDATE practice_invitations SET status = 'consumed'")), false);
});

test("an invitation cannot be claimed by its creator and unknown tokens receive a neutral response", async () => {
  const token = createPracticeInvitationToken();
  assert.equal(digestPracticeInvitationToken(token).length, 32);
  const client = {
    async query(sql) {
      if (["BEGIN", "COMMIT", "ROLLBACK"].includes(sql) || sql.startsWith("SELECT set_config")) return { rows: [] };
      if (sql.includes("FROM practice_invitations WHERE token_digest = $1 FOR UPDATE")) {
        return { rows: [{ id: invitationId, creator_user_id: "creator", status: "pending", expires_at: future }] };
      }
      throw new Error("An invalid claim must not write invitation state.");
    }, release() {}
  };
  const store = createPracticeInvitationStore({ async connect() { return client; } }, { async createMatch() {} });
  await assert.rejects(store.respond("creator", token, "accept"), (error) =>
    error.status === 404 && error.message === "This Practice invitation is unavailable.");
  await assert.rejects(store.preview("other", "not-a-token"), (error) =>
    error.status === 404 && error.message === "This Practice invitation is unavailable.");
});

test("an invited player may decline once and the transition is actor-scoped and committed", async () => {
  const calls = [];
  const token = createPracticeInvitationToken();
  const client = {
    async query(sql, values = []) {
      calls.push({ sql, values });
      if (["BEGIN", "COMMIT", "ROLLBACK"].includes(sql)) return { rows: [] };
      if (sql.startsWith("SELECT set_config")) {
        assert.equal(values[0], "recipient");
        return { rows: [] };
      }
      if (sql.includes("FROM practice_invitations WHERE token_digest = $1 FOR UPDATE")) {
        return { rows: [{ id: invitationId, creator_user_id: "creator", claimant_user_id: null,
          status: "pending", is_expired: false }] };
      }
      if (sql.includes("UPDATE practice_invitations SET claimant_user_id = $2, status = 'declined'")) {
        assert.deepEqual(values, [invitationId, "recipient"]);
        return { rows: [] };
      }
      throw new Error("Unexpected Practice invitation query.");
    }, release() {}
  };
  const store = createPracticeInvitationStore({ async connect() { return client; } }, { async createMatch() {} });
  const result = await store.respond("recipient", token, "decline");
  assert.deepEqual(result, { status: "declined" });
  assert.equal(calls.at(-1).sql, "COMMIT");
  assert.equal(calls.some(({ sql }) => sql.includes("INSERT INTO matches")), false);
});

function createExpiredInvitationDatabase({ row, list = false }) {
  const calls = [];
  const client = {
    async query(sql, values = []) {
      calls.push({ sql, values });
      if (["BEGIN", "COMMIT", "ROLLBACK"].includes(sql) || sql.startsWith("SELECT set_config")) return { rows: [] };
      if (sql.includes("SELECT id FROM practice_invitations")) return { rows: [{ id: invitationId }] };
      if (sql.includes("FROM practice_invitations WHERE token_digest = $1 FOR UPDATE") ||
          sql.includes("FROM practice_invitations WHERE id = $1 FOR UPDATE")) return { rows: [row] };
      if (sql.includes("UPDATE practice_invitations SET status = 'expired'")) {
        assert.match(sql, /expired_at = clock_timestamp\(\)/,
          "The lifecycle update records the expiration instant so the database constraint and audit trigger can complete.");
        return { rows: [] };
      }
      if (list && sql.includes("SELECT i.id, i.creator_user_id")) return { rows: [{
        id: invitationId, creator_user_id: "creator", claimant_user_id: null, status: "expired",
        match_id: null, created_at: "created", expires_at: "expired", accepted_at: null,
        format_name: "Friendly", race_to: 1, claimant_name: null, creator_name: "Creator"
      }] };
      throw new Error("Unexpected expired-invitation query.");
    },
    release() { this.released = true; }
  };
  return { database: { async connect() { return client; } }, client, calls };
}

test("expired recipient response is audited in the transaction and returns the neutral unavailable result", async () => {
  const fixture = createExpiredInvitationDatabase({ row: {
    id: invitationId, creator_user_id: "creator", claimant_user_id: null, status: "pending", is_expired: true
  } });
  const store = createPracticeInvitationStore(fixture.database, { async createMatch() {} });
  const token = createPracticeInvitationToken();
  await assert.rejects(store.respond("claimant", token, "accept"), (error) => error.status === 404);
  assert.equal(fixture.calls.filter(({ sql }) => sql.includes("UPDATE practice_invitations SET status = 'expired'")).length, 1);
  assert.equal(fixture.calls.at(-1).sql, "COMMIT");
  assert.equal(fixture.client.released, true);
});

test("expired confirmation and cancellation record expired_at and never create a match", async () => {
  for (const action of ["confirm", "cancel"]) {
    const fixture = createExpiredInvitationDatabase({ row: {
      id: invitationId, creator_user_id: "creator", claimant_user_id: "claimant",
      status: "accepted_pending_creator", format_name: "Friendly", race_to: 1,
      frames: [{ frameNumber: 1, type: "singles" }], is_expired: true
    } });
    let matchCalls = 0;
    const store = createPracticeInvitationStore(fixture.database, { async createMatch() { matchCalls++; } });
    if (action === "confirm") await assert.rejects(store.confirm("creator", invitationId), (error) => error.status === 410);
    else await assert.rejects(store.cancel("creator", invitationId), (error) => error.status === 410);
    assert.equal(fixture.calls.filter(({ sql }) => sql.includes("UPDATE practice_invitations SET status = 'expired'")).length, 1);
    assert.equal(matchCalls, 0);
    assert.equal(fixture.calls.at(-1).sql, "COMMIT");
  }
});

test("listing an expired invitation records its audited terminal status using database time", async () => {
  const fixture = createExpiredInvitationDatabase({ list: true, row: { id: invitationId } });
  const store = createPracticeInvitationStore(fixture.database, { async createMatch() {} });
  const result = await store.list("creator");
  assert.equal(result.invitations[0].status, "expired");
  assert.equal(fixture.calls.filter(({ sql }) => sql.includes("UPDATE practice_invitations SET status = 'expired'")).length, 1);
  assert.equal(fixture.calls.at(-1).sql, "COMMIT");
});

test("invitation lifecycle and audit protections are present in the unapplied migration", async () => {
  const { readFile } = await import("node:fs/promises");
  const migration = await readFile(new URL("./migrations/016_practice_invitations.js", import.meta.url), "utf8");
  assert.match(migration, /token_digest bytea NOT NULL UNIQUE CHECK \(octet_length\(token_digest\) = 32\)/);
  assert.match(migration, /expires_at timestamptz NOT NULL DEFAULT \(clock_timestamp\(\) \+ interval '24 hours'\)/);
  assert.match(migration, /CREATE TRIGGER practice_invitation_events_append_only/);
  assert.match(migration, /BEFORE TRUNCATE ON practice_invitation_events/);
  assert.match(migration, /CREATE CONSTRAINT TRIGGER practice_invitations_transition_audited/);
  assert.match(migration, /CREATE CONSTRAINT TRIGGER matches_practice_invitation_consistency/);
  assert.match(migration, /GRANT INSERT \(creator_user_id, token_digest, format_name, race_to, frames\)/);
  assert.match(migration, /GRANT UPDATE \(claimant_user_id, status, match_id\)/);
  assert.doesNotMatch(migration, /GRANT EXECUTE ON FUNCTION breakdish_record_practice_invitation_event/,
    "The runtime role cannot invoke the audit writer or use its identity sequence directly.");
  assert.match(migration, /IF NEW\.match_type <> 'practice' OR NEW\.test_only/,
    "Super Admin test-only Practice and all non-Practice matches remain separate from invitation-linked ordinary Practice.");
  assert.match(migration, /NEW\.practice_invitation_id IS NULL/);
  assert.match(migration, /WHEN 'expired' THEN 'expired'/);
});
