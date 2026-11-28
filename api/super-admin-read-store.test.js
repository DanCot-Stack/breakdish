import test from "node:test";
import assert from "node:assert/strict";
import { createSuperAdminReadStore } from "./super-admin-read-store.js";

test("Super Admin summary returns accurate aggregate fields without selecting private columns", async () => {
  const calls = [];
  const store = createSuperAdminReadStore({
    async query(sql, values = []) {
      calls.push({ sql, values });
      return { rows: [{ account_count: 4, profile_count: 3, accounts_without_profiles: 1 }] };
    }
  });
  const summary = await store.getDashboardSummary();
  assert.deepEqual(summary, {
    accountCount: 4,
    profileCount: 3,
    accountsWithoutProfiles: 1,
    dataAvailability: {
      emailVerification: false,
      accountCreatedAt: false,
      leagueAssociations: false,
      profileCompletion: false,
      administrativeReports: false,
      auditFeed: false,
      systemHealth: false
    }
  });
  assert.equal(calls.length, 1);
  assert.match(calls[0].sql, /count\(u\.id\)/i);
  assert.match(calls[0].sql, /player_profiles/i);
  assert.doesNotMatch(calls[0].sql, /email|emailVerified|password|token|biography|location|profile_image_url/i);
});

test("Super Admin player list is parameterized, filters profile linkage, and returns only the allowlisted projection", async () => {
  const calls = [];
  const store = createSuperAdminReadStore({
    async query(sql, values = []) {
      calls.push({ sql, values });
      if (/count\(u\.id\)/i.test(sql)) return { rows: [{ total: 1 }] };
      return { rows: [{
        internal_sort_id: "private-account-id",
        account_name: "Account Name",
        player_display_name: "Player Name",
        has_profile: true,
        email: "private@example.test",
        password_hash: "must-not-be-returned"
      }] };
    }
  });
  const result = await store.listPlayers({ search: "Player", profileState: "has_profile", page: 2, pageSize: 10 });
  assert.deepEqual(result.players, [{ playerId: "private-account-id", displayName: "Player Name", accountName: "Account Name", hasProfile: true }]);
  assert.equal(result.total, 1);
  assert.equal(result.page, 2);
  assert.deepEqual(calls[0].values, ["Player"]);
  assert.deepEqual(calls[1].values, ["Player", 10, 10]);
  assert.match(calls[0].sql, /position\(lower\(\$1\)/i);
  assert.match(calls[0].sql, /p\.user_id IS NOT NULL/);
  assert.match(JSON.stringify(result), /private-account-id/, "authorized Super Admin rows need an internal route reference");
  assert.doesNotMatch(JSON.stringify(result), /private@example|must-not-be-returned/);
  assert.equal(result.dataAvailability.emailVerification, false);
});

test("an account without a player profile remains visible with truthful linkage state", async () => {
  const store = createSuperAdminReadStore({
    async query(sql) {
      if (/count\(u\.id\)/i.test(sql)) return { rows: [{ total: 1 }] };
      return { rows: [{
        internal_sort_id: "synthetic-private-id",
        account_name: "Account Only",
        player_display_name: null,
        has_profile: false
      }] };
    }
  });
  const result = await store.listPlayers({ profileState: "no_profile" });
  assert.deepEqual(result.players, [{
    playerId: "synthetic-private-id", displayName: "Account Only", accountName: "Account Only", hasProfile: false
  }]);
  assert.equal(result.total, 1);
  assert.equal(result.dataAvailability.profileCompletion, false);
  assert.match(JSON.stringify(result), /synthetic-private-id/, "the authorized row reference is distinct from displayed profile data");
  assert.deepEqual(Object.keys(result.players[0]).sort(), ["accountName", "displayName", "hasProfile", "playerId"]);
  assert.doesNotMatch(JSON.stringify(result.players[0]), /email|password|token/i);
});

test("profile filter excludes missing profiles and search cannot inject SQL", async () => {
  const calls = [];
  const store = createSuperAdminReadStore({
    async query(sql, values = []) {
      calls.push({ sql, values });
      return /count\(u\.id\)/i.test(sql)
        ? { rows: [{ total: 0 }] }
        : { rows: [] };
    }
  });
  const result = await store.listPlayers({ search: "%_\\' OR true --", profileState: "no_profile", page: 1, pageSize: 20 });
  assert.deepEqual(result.players, []);
  assert.equal(result.total, 0);
  assert.ok(calls.every(({ sql }) => !sql.includes("%_\\' OR true --")));
  assert.ok(calls.every(({ values }) => values.includes("%_\\' OR true --")));
  assert.match(calls[0].sql, /p\.user_id IS NULL/);
});

test("Super Admin player list rejects invalid filters, paging and excessive search before querying", async () => {
  let calls = 0;
  const store = createSuperAdminReadStore({ async query() { calls++; return { rows: [] }; } });
  await assert.rejects(store.listPlayers({ profileState: "verified" }), /valid player profile filter/i);
  await assert.rejects(store.listPlayers({ page: 0 }), /valid result page/i);
  await assert.rejects(store.listPlayers({ pageSize: 51 }), /valid result page/i);
  await assert.rejects(store.listPlayers({ search: "x".repeat(81) }), /80 characters/i);
  assert.equal(calls, 0);
});
