import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { readdir } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  MOBILE_NAV_ITEMS,
  MORE_NAV_ROUTES,
  getMobileNavigationSection,
  getMoreNavigationRoutes
} from "./responsive-navigation.mjs";

const root = path.dirname(fileURLToPath(import.meta.url));

test("primary mobile destinations use real pages and sections", () => {
  assert.deepEqual(MOBILE_NAV_ITEMS.map(({ label }) => label), ["Home", "Leagues", "Matches", "Players"]);
  for (const item of MOBILE_NAV_ITEMS) {
    const target = new URL(item.href, `file://${root.replaceAll("\\", "/")}/`);
    assert.ok(existsSync(path.join(root, decodeURIComponent(target.pathname.split("/").at(-1)))), `${item.label} page exists`);
    const html = readFileSync(path.join(root, decodeURIComponent(target.pathname.split("/").at(-1))), "utf8");
    if (target.hash) assert.match(html, new RegExp(`id=["']${target.hash.slice(1)}["']`), `${item.label} section exists`);
  }
});

test("More destinations only point to implemented pages", () => {
  for (const route of MORE_NAV_ROUTES) {
    const target = new URL(route.href, `file://${root.replaceAll("\\", "/")}/`);
    assert.ok(existsSync(path.join(root, decodeURIComponent(target.pathname.split("/").at(-1)))), `${route.label} page exists`);
  }
  assert.deepEqual(
    MORE_NAV_ROUTES.filter(({ label }) => /notification|community/i.test(label)),
    [],
    "planned-only destinations must not be presented as live links"
  );
  assert.ok(MORE_NAV_ROUTES.some(({ label, href }) => label === "Rules Library" && href === "rules-library.html"));
});

test("More menu hides account and administration links until their existing UI state allows them", () => {
  const publicRoutes = getMoreNavigationRoutes();
  assert.ok(!publicRoutes.some(({ href }) => href === "player-statistics.html" || href === "account.html" || href === "admin.html"));

  const signedInRoutes = getMoreNavigationRoutes({ signedIn: true });
  assert.ok(signedInRoutes.some(({ href }) => href === "account.html"));
  assert.ok(signedInRoutes.some(({ label, href }) => label === "My Account" && href === "player-statistics.html"));
  assert.ok(!signedInRoutes.some(({ href }) => href === "admin.html"));

  const administratorRoutes = getMoreNavigationRoutes({ signedIn: true, hasAdmin: true });
  assert.ok(administratorRoutes.some(({ href }) => href === "admin.html"));
});

test("More menu deduplicates existing links by canonical page path", () => {
  const routes = getMoreNavigationRoutes({
    signedIn: true,
    hasAdmin: true,
    existingPaths: ["/events.html?create=flyer", "VENUE-FINDER.HTML", "account.html#settings", "player-statistics.html", "admin.html"]
  });
  const hrefs = routes.map(({ href }) => href);
  assert.ok(!hrefs.includes("events.html"));
  assert.ok(!hrefs.includes("venue-finder.html"));
  assert.ok(!hrefs.includes("account.html"));
  assert.ok(!hrefs.includes("player-statistics.html"));
  assert.ok(!hrefs.includes("admin.html"));
});

test("active mobile section follows real destination pages and home fragments", () => {
  assert.equal(getMobileNavigationSection("/index.html", "#home"), "home");
  assert.equal(getMobileNavigationSection("/index.html", "#fixtures"), "matches");
  assert.equal(getMobileNavigationSection("/index.html", "#tables"), "leagues");
  assert.equal(getMobileNavigationSection("/join-league.html", "#league-directory"), "leagues");
  assert.equal(getMobileNavigationSection("/live-matches.html"), "matches");
  assert.equal(getMobileNavigationSection("/index.html", "#players"), "players");
  assert.equal(getMobileNavigationSection("/player-statistics.html"), "players");
  assert.equal(getMobileNavigationSection("/account.html"), "more");
});

test("every implemented page with the shared header loads a navigation initializer", async () => {
  const pages = (await readdir(root)).filter((file) => file.endsWith(".html"));
  const sharedHeaderPages = pages.filter((file) => /class=["'][^"']*site-header/i.test(readFileSync(path.join(root, file), "utf8")));
  assert.ok(sharedHeaderPages.length > 0);
  for (const page of sharedHeaderPages) {
    const html = readFileSync(path.join(root, page), "utf8");
    assert.match(html, /class=["'][^"']*site-header/i, `${page} has the shared header`);
    assert.match(html, /(?:script\.js|feature-nav\.mjs)/i, `${page} loads the responsive-navigation initializer`);
    assert.match(html, /id=["']primary-nav["']/i, `${page} has a controlled main navigation`);
  }
  assert.ok(!sharedHeaderPages.includes("match-preview.html"));
  assert.ok(!sharedHeaderPages.includes("match-workflow-preview.html"));
});

test("the legacy mobile menu remains available if the optional navigation module cannot load", () => {
  const css = readFileSync(path.join(root, "styles.css"), "utf8");
  assert.match(
    css,
    /html\[data-responsive-navigation-installed="true"\]\s+body\.has-mobile-bottom-nav\s+\.site-header\s+\.menu-toggle\s*\{\s*display:\s*none;/,
    "hide the header toggle only after the bottom navigation successfully installs"
  );
});

test("the bottom More control is exempt from outside-click dismissal so it can close the menu", () => {
  for (const filename of ["script.js", "feature-nav.mjs"]) {
    const source = readFileSync(path.join(root, filename), "utf8");
    assert.match(source, /closest\?\.\("\.mobile-bottom-nav-more"\)/, `${filename} keeps the More toggle interactive`);
  }
});
