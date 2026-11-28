import test from "node:test";
import assert from "node:assert/strict";
import { createProfileStore } from "./profile-store.js";

test("self profile returns only profile fields and active historical registration labels for the session user", async () => {
  const calls = [];
  const database = {
    async query(sql, values) {
      calls.push({ sql, values });
      if (sql.includes("INSERT INTO player_profiles")) return { rows: [] };
      return { rows: [{
        user_id: "session-user", display_name: "Player One", profile_image_url: null,
        location: "Leeds", biography: "Pool player", created_at: "2026-01-01", updated_at: "2026-02-01",
        current_teams: [{ teamName: "North Club", leagueName: "Thursday League", seasonName: "2026",
          divisionName: "Division A", homeVenue: "North Hall", ignoredPrivateField: "must not pass" }]
      }] };
    }
  };
  const profile = await createProfileStore(database).getOrCreate("session-user", "Account name");
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1].values, ["session-user"]);
  assert.match(calls[1].sql, /tr\.ended_at IS NULL/);
  assert.match(calls[1].sql, /s\.status = 'active'/);
  assert.match(calls[1].sql, /lm\.status = 'active'/);
  assert.deepEqual(profile.currentTeams, [{ teamName: "North Club", leagueName: "Thursday League",
    seasonName: "2026", divisionName: "Division A", homeVenue: "North Hall" }]);
  assert.equal(Object.hasOwn(profile, "email"), false);
  assert.equal(Object.hasOwn(profile.currentTeams[0], "ignoredPrivateField"), false);
});

test("profile update continues to preserve the existing image field and returns no other account data", async () => {
  const database = { async query(sql, values) {
    assert.match(sql, /ON CONFLICT \(user_id\) DO UPDATE/);
    assert.deepEqual(values, ["session-user", "Player One", "Leeds", "Pool player"]);
    return { rows: [{ user_id: "session-user", display_name: "Player One", profile_image_url: null,
      location: "Leeds", biography: "Pool player", created_at: "2026-01-01", updated_at: "2026-02-01" }] };
  } };
  const profile = await createProfileStore(database).update("session-user", {
    displayName: "Player One", location: "Leeds", biography: "Pool player"
  });
  assert.equal(profile.userId, "session-user");
  assert.equal(profile.profileImageUrl, null);
  assert.equal(Object.hasOwn(profile, "email"), false);
});
