import test from "node:test";
import assert from "node:assert/strict";
import { createSoftTestErrorReportStore } from "./soft-test-error-reports.js";
import { PlatformRoleError } from "./platform-role-store.js";

test("test-error intake is sanitized and monitoring is Super Admin-only", async () => {
  process.env.ALLOWED_ORIGINS = "http://localhost:5500";
  const { createApp } = await import("./server.js");
  const reports = createSoftTestErrorReportStore();
  const auth = { api: { async getSession({ headers }) {
    const userId = headers.get("x-test-session");
    return userId ? { user: { id: userId } } : null;
  } } };
  const roles = { async requireSuperAdmin(userId) {
    if (userId !== "authorized-super-admin") throw new PlatformRoleError(403, "This action requires the BREAK DISH Super Admin.");
  } };
  const app = createApp({
    getAuthInstance: async () => auth,
    getPlatformRoleStore: async () => roles,
    getSoftTestErrorReportStore: async () => reports
  });
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const headers = { origin: "http://localhost:5500", "content-type": "application/json" };
  try {
    const report = {
      reference: "123e4567-e89b-42d3-a456-426614174100",
      workflow: "registration", category: "api-server-error", outcome: "failed"
    };
    const accepted = await fetch(`${base}/api/test-errors`, { method: "POST", headers, body: JSON.stringify(report) });
    assert.equal(accepted.status, 202);
    assert.deepEqual(await accepted.json(), { recorded: true, reference: report.reference });

    const withPrivateText = await fetch(`${base}/api/test-errors`, {
      method: "POST", headers, body: JSON.stringify({ ...report, message: "password=never-send" })
    });
    assert.equal(withPrivateText.status, 400);
    assert.equal(reports.list().length, 1);

    const anonymous = await fetch(`${base}/api/platform/super-admin/test-errors`, { headers: { origin: headers.origin } });
    assert.equal(anonymous.status, 401);
    const ordinary = await fetch(`${base}/api/platform/super-admin/test-errors`, {
      headers: { ...headers, "x-test-session": "ordinary-player" }
    });
    assert.equal(ordinary.status, 403);
    const authorized = await fetch(`${base}/api/platform/super-admin/test-errors`, {
      headers: { ...headers, "x-test-session": "authorized-super-admin" }
    });
    assert.equal(authorized.status, 200);
    assert.match(authorized.headers.get("cache-control"), /no-store/i);
    const result = await authorized.json();
    assert.equal(result.storage, "process-memory");
    assert.equal(result.retentionHours, 72);
    assert.deepEqual(result.reports.map(({ reference }) => reference), [report.reference]);
    assert.equal("password" in result.reports[0], false);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
