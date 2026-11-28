import test from "node:test";
import assert from "node:assert/strict";
import { createPlatformRoleStore, PlatformRoleError } from "./platform-role-store.js";

test("Super Admin authorization is derived from a parameterized platform_roles query on every check", async () => {
  let assignedRole = "super_admin";
  const calls = [];
  const roles = createPlatformRoleStore({
    async query(sql, values) {
      calls.push({ sql, values });
      assert.match(sql, /SELECT\s+1\s+FROM\s+platform_roles\s+WHERE\s+user_id\s*=\s*\$1\s+AND\s+role\s*=\s*\$2/i);
      const [userId, role] = values;
      return { rows: userId === "synthetic-super-admin" && assignedRole === role ? [{ one: 1 }] : [] };
    }
  });

  assert.equal(await roles.requireSuperAdmin("synthetic-super-admin"), true);
  assignedRole = "platform_admin";
  await assert.rejects(roles.requireSuperAdmin("synthetic-super-admin"), (error) => {
    assert.ok(error instanceof PlatformRoleError);
    assert.equal(error.status, 403);
    return true;
  });
  await assert.rejects(roles.requireSuperAdmin("synthetic-league-admin"), (error) => {
    assert.ok(error instanceof PlatformRoleError);
    assert.equal(error.status, 403);
    return true;
  });
  assert.deepEqual(calls.map(({ values }) => values), [
    ["synthetic-super-admin", "super_admin"],
    ["synthetic-super-admin", "super_admin"],
    ["synthetic-league-admin", "super_admin"]
  ]);
});
