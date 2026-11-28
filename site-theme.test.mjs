import test from "node:test";
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";

const root = new URL("./", import.meta.url);
const theme = await readFile(new URL("./site-theme.css", import.meta.url), "utf8");
const home = await readFile(new URL("./index.html", import.meta.url), "utf8");

test("all application pages with a shared site header load the central theme and approved logo", async () => {
  const excluded = new Set(["index.html", "match-preview.html", "match-workflow-preview.html"]);
  const pages = (await readdir(root)).filter((name) => name.endsWith(".html") && !excluded.has(name));
  assert.ok(pages.includes("player-pro.html"), "The unified Player Profile participates in the shared site theme.");
  assert.ok(pages.includes("player-statistics.html"), "The statistics route participates in the shared site theme.");
  assert.ok(pages.length >= 22, "The shared-theme route inventory has not unexpectedly shrunk.");
  for (const page of pages) {
    const html = await readFile(new URL(`./${page}`, import.meta.url), "utf8");
    const usesSharedTheme = /href="site-theme\.css"/u.test(html);
    const usesApprovedHomeTheme = /class="[^"]*public-home-body/u.test(html) && /href="homepage\.css"/u.test(html);
    assert.ok(usesSharedTheme || usesApprovedHomeTheme, `${page} must use the shared theme or the approved homepage design system`);
    assert.match(html, /<header\b/u, `${page} must retain a page header`);
    assert.match(html, /assets\/break-dish-pool-league-emblem\.png/u, `${page} must use the approved logo`);
    assert.match(html, /HOME OF POOL|Home of Pool/u, `${page} must display the approved slogan`);
  }
});

test("shared theme uses the approved electric-blue, deep-navy and silver tokens", () => {
  assert.match(theme, /--bd-midnight:\s*#07101d/u);
  assert.match(theme, /--bd-panel:\s*#101d31/u);
  assert.match(theme, /--bd-electric:\s*#2d9cff/u);
  assert.match(theme, /--bd-electric-bright:\s*#58b5ff/u);
  assert.match(theme, /--bd-silver:\s*#e4eaf2/u);
  assert.match(theme, /--gold:\s*var\(--bd-electric\)/u);
  assert.match(theme, /--cream:\s*var\(--bd-silver\)/u);
  assert.match(theme, /prefers-reduced-motion:\s*reduce/u);
  assert.match(theme, /:focus-visible/u);
});

test("shared guide and Match Centre hero surfaces no longer retain the legacy burgundy wash", () => {
  assert.match(theme, /body:not\(\.public-home-body\) \.guide-hero \{[\s\S]*?rgba\(45, 156, 255, \.2\)[\s\S]*?linear-gradient\(115deg, #07101d/u);
  assert.match(theme, /\.match-centre-content \{\s*background: var\(--bd-midnight\)/u);
  assert.match(theme, /\.match-journey \{\s*border-color: var\(--bd-line\);\s*background: linear-gradient\(135deg, rgba\(16, 40, 68/u);
  assert.match(theme, /\.match-main\.has-match-detail \.match-scoreboard-header:fullscreen \{[\s\S]*?rgba\(45, 156, 255, \.2\)/u);
});

test("Super Admin keeps Design 9/16 composition while visible cards and neutral unavailable states use the shared palette", () => {
  assert.match(theme, /\.preview-shell::before \{[\s\S]*?rgba\(5, 12, 23, \.97\)[\s\S]*?BREAK_DISH_Hero_8Ball\.png/u);
  assert.match(theme, /\.preview-shell \.reference-dashboard-grid \.panel \{[\s\S]*?border-color: var\(--bd-line\)[\s\S]*?rgba\(16, 29, 49, \.96\)/u);
  assert.match(theme, /\.preview-shell \.reference-dashboard-grid \.panel-topline \{[\s\S]*?var\(--bd-electric-bright\)/u);
  assert.match(theme, /\.preview-shell \.unavailable-badge,[\s\S]*?background: rgba\(45, 156, 255, \.1\)/u);
  assert.match(theme, /\.preview-shell \.page-message:not\(\[data-state="error"\]\):not\(\[data-state="success"\]\)/u);
});

test("global headers match the approved logo scale and collapse into a non-overlapping mobile layout", () => {
  assert.match(theme, /\.site-header:not\(\.public-home-header\) \.brand-emblem,[\s\S]*?width: 116px;\s*height: 116px/u);
  assert.match(theme, /@media \(max-width: 1280px\)[\s\S]*?width: 104px;[\s\S]*?height: 104px/u);
  assert.match(theme, /@media \(max-width: 760px\)[\s\S]*?width: 92px;[\s\S]*?font-size: 14px/u);
  assert.match(theme, /@media \(max-width: 430px\)[\s\S]*?width: 80px;[\s\S]*?font-size: 12px/u);
  assert.match(theme, /@media \(max-width: 390px\)[\s\S]*?grid-template-areas: "brand brand" "controls controls"/u);
});

test("Design 12 keeps its form layout while its key accents use the shared electric-blue theme", async () => {
  assert.match(theme, /\.design12-signup-page \{\s*--d12-bg: var\(--bd-midnight\)/u);
  assert.match(theme, /\.design12-signup-page \.design12-panel-heading,[\s\S]*?background: linear-gradient\(100deg, rgba\(11, 25, 48/u);
  assert.match(theme, /\.design12-signup-page \.design12-create-button\.button \{[\s\S]*?background: linear-gradient\(135deg, #68c1ff, #2188e8\)/u);
  const registrationCss = await readFile(new URL("./styles.css", import.meta.url), "utf8");
  assert.match(registrationCss, /\.design12-registration \{[\s\S]*?grid-template-areas: "preview form rules"/u);
});

test("Create League keeps its wizard while its progress and focus accents use electric blue", () => {
  assert.match(theme, /\.create-league-page \.design5-header\.site-header \{[\s\S]*?border-bottom-color: rgba\(88, 181, 255/u);
  assert.match(theme, /\.create-league-page \.design5-wordmark small \{[\s\S]*?font-size: 14px;[\s\S]*?letter-spacing: \.2em/u);
  assert.match(theme, /\.create-league-page \.design5-progress li\.is-current > span \{[\s\S]*?background: linear-gradient\(135deg, #68c1ff, #2188e8\)/u);
  assert.match(theme, /\.create-league-page \.design5-panel-heading \{[\s\S]*?linear-gradient\(90deg, rgba\(15, 66, 109/u);
  assert.match(theme, /\.create-league-page \.design5-panel-number \{[\s\S]*?background: linear-gradient\(135deg, #68c1ff, #2188e8\)/u);
  assert.match(theme, /\.create-league-page \.design5-field input:focus-visible,[\s\S]*?outline-color: var\(--bd-electric-bright\)/u);
});

test("approved homepage remains on its own unchanged theme and internal mock previews stay excluded", async () => {
  assert.match(home, /href="homepage\.css"/u);
  assert.doesNotMatch(home, /href="site-theme\.css"/u);
  for (const file of ["match-preview.html", "match-workflow-preview.html"]) {
    const html = await readFile(new URL(`./${file}`, import.meta.url), "utf8");
      assert.match(html, /name="robots" content="noindex, nofollow"/u);
      assert.doesNotMatch(html, /href="site-theme\.css"/u);
  }
});
