import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import {
  TEST_ERROR_COPY,
  classifyApiFailure,
  createSoftTestErrorReporter,
  safeErrorDetails
} from "./soft-test-error-reporting.mjs";

class FakeElement {
  constructor(tagName) {
    this.tagName = tagName;
    this.children = [];
    this.dataset = {};
    this.attributes = {};
    this.listeners = {};
    this.textContent = "";
    this.isConnected = false;
  }
  setAttribute(name, value) { this.attributes[name] = value; }
  addEventListener(name, handler) { this.listeners[name] = handler; }
  append(...items) { for (const item of items) { item.parent = this; item.isConnected = this.isConnected || this.tagName === "body"; this.children.push(item); } }
  remove() { this.parent && (this.parent.children = this.parent.children.filter((item) => item !== this)); this.isConnected = false; }
  querySelector(selector) {
    const key = selector.match(/\[data-([a-z-]+)(?:="true")?\]/)?.[1];
    const wanted = key?.replace(/-([a-z])/g, (_match, letter) => letter.toUpperCase());
    return this.children.find((child) => wanted && child.dataset[wanted] === "true") || null;
  }
}

function fakeBrowser() {
  const head = new FakeElement("head");
  const body = new FakeElement("body");
  const documentRef = {
    head, body,
    querySelector: () => null,
    createElement: (tag) => new FakeElement(tag)
  };
  const listeners = {};
  let id = 0;
  const windowRef = {
    location: { pathname: "/match.html" },
    crypto: { randomUUID: () => `123e4567-e89b-42d3-a456-42661417410${id++}` },
    navigator: { clipboard: { async writeText() {} } },
    addEventListener: (name, handler) => { listeners[name] = handler; }
  };
  return { documentRef, windowRef, listeners };
}

test("API failure classification excludes validation and reports unknown mutating outcomes safely", () => {
  assert.equal(classifyApiFailure({ path: "/api/matches/abc/frames", method: "POST", status: 400 }), null);
  assert.equal(classifyApiFailure({ path: "/api/me/profile", method: "PUT", status: 401 }), null);
  assert.deepEqual(classifyApiFailure({ path: "/api/matches/secret-id/frames", method: "POST", networkFailure: true }), {
    workflow: "match-scoring",
    category: "api-network-error",
    outcome: "unknown",
    description: "The application service could not be reached."
  });
  assert.deepEqual(classifyApiFailure({ path: "/api/matches/secret-id/frames", method: "POST", status: 409 }), {
    workflow: "match-scoring",
    category: "match-save-conflict",
    outcome: "failed",
    description: "A saved match update could not be applied because the match state changed."
  });
});

test("notification uses the required safe copy and shows a local reference if server logging fails", async () => {
  const { documentRef, windowRef } = fakeBrowser();
  let requests = 0;
  const reporter = createSoftTestErrorReporter({
    documentRef, windowRef,
    fetchImpl: async () => { requests += 1; throw new TypeError("secret-url and token must not be shown"); },
    getApiBaseUrl: () => "http://127.0.0.1:3001",
    clock: () => 1000
  });
  const result = reporter.reportApiFailure({ path: "/api/matches/private-id/frames", method: "POST", networkFailure: true, error: new Error("password=private") });
  assert.equal(result.suppressed, false);
  const panel = documentRef.body.children.find((item) => item.className === "breakdish-test-error-banner");
  assert.ok(panel);
  assert.equal(panel.children[0].textContent, TEST_ERROR_COPY.heading);
  assert.equal(panel.children[1].textContent, TEST_ERROR_COPY.message);
  assert.ok(panel.children.some((item) => item.textContent.includes("Action outcome: Unknown")));
  assert.ok(panel.children.some((item) => item.textContent.includes("Error reference:")));
  assert.equal(panel.children.find((item) => item.className === "breakdish-test-error-actions")
    .children.some((item) => item.textContent === "Close"), false,
  "An unresolved mutating outcome cannot be dismissed accidentally.");
  assert.ok(!panel.children.map((item) => item.textContent).join(" ").includes("password=private"));
  assert.ok(!panel.children.map((item) => item.textContent).join(" ").includes("secret-url"));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(requests, 1);
  const receipt = panel.querySelector("[data-error-receipt]");
  assert.match(receipt.textContent, /could not confirm/i);
  assert.match(safeErrorDetails({ ...classifyApiFailure({ path: "/api/matches/x", method: "POST", networkFailure: true }), reference: result.reference, recorded: false }), /not confirmed/);
});

test("a known failed read-only request can be safely dismissed", () => {
  const { documentRef, windowRef } = fakeBrowser();
  const reporter = createSoftTestErrorReporter({
    documentRef, windowRef,
    fetchImpl: async () => { throw new TypeError("offline"); },
    getApiBaseUrl: () => "http://127.0.0.1:3001"
  });
  reporter.reportApiFailure({ path: "/api/public/matches", method: "GET", networkFailure: true });
  const panel = documentRef.body.children.find((item) => item.className === "breakdish-test-error-banner");
  const actions = panel.children.find((item) => item.className === "breakdish-test-error-actions");
  const close = actions.children.find((item) => item.textContent === "Close");
  assert.ok(close, "A known failed read can be dismissed.");
  close.listeners.click();
  assert.equal(documentRef.body.children.some((item) => item.className === "breakdish-test-error-banner"), false);
});

test("repeated ongoing incidents are suppressed and mobile controls remain touch friendly", async () => {
  const { documentRef, windowRef } = fakeBrowser();
  let requests = 0;
  const reporter = createSoftTestErrorReporter({
    documentRef, windowRef,
    fetchImpl: async (_url, options) => {
      requests += 1;
      const input = JSON.parse(options.body);
      return { ok: true, async json() { return { recorded: true, reference: input.reference }; } };
    },
    getApiBaseUrl: () => "http://127.0.0.1:3001",
    clock: () => 10_000
  });
  const first = reporter.reportApiFailure({ path: "/api/auth/sign-in/email", method: "POST", status: 503 });
  const repeated = reporter.reportApiFailure({ path: "/api/auth/sign-in/email", method: "POST", status: 503 });
  assert.equal(first.suppressed, false);
  assert.equal(repeated.suppressed, true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(requests, 1);
  const css = await readFile(new URL("./soft-test-error.css", import.meta.url), "utf8");
  assert.match(css, /@media\s*\(max-width:\s*600px\)/);
  assert.match(css, /min-height:\s*44px/);
  assert.match(css, /env\(safe-area-inset-bottom\)/);
});
