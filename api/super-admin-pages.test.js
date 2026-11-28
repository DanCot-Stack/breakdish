import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const root = new URL("../", import.meta.url);

test("Super Admin pages reuse the approved composition and contain no demo account data", async () => {
  const [dashboard, players, css, js, approvedCss] = await Promise.all([
    readFile(new URL("super-admin.html", root), "utf8"),
    readFile(new URL("super-admin-players.html", root), "utf8"),
    readFile(new URL("super-admin.css", root), "utf8"),
    readFile(new URL("super-admin.js", root), "utf8"),
    readFile(new URL("visual-review/super-admin/super-admin-preview.css", root), "utf8")
  ]);
  for (const page of [dashboard, players]) {
    assert.match(page, /super-admin\.css/);
    assert.match(page, /super-admin\.js/);
    assert.match(page, /break-dish-pool-league-emblem\.png/);
    assert.match(page, /Design 9\/16/);
    assert.doesNotMatch(page, /Demo Player|1,842|Riverside Kings|example\.test/i);
  }
  assert.match(css, /--wine:\s*#651d35/);
  assert.match(css, /--gold:\s*#d5b16b/);
  assert.match(css, /--blue:\s*#9db9ce/);
  assert.match(css, /grid-template-columns:\s*repeat\(5,minmax\(0,1fr\)\)/);
  assert.match(css, /url\("?assets\/homepage\/BREAK_DISH_Hero_8Ball\.png/);
  assert.match(approvedCss, /\.reference-dashboard-grid/);
  assert.match(dashboard, /id="account-count"/);
  assert.match(dashboard, /Activity history is not connected/);
  assert.match(players, /data-profile-state="has_profile"/);
  assert.match(players, /data-profile-state="no_profile"/);
  assert.match(players, /disabled aria-describedby="actions-unavailable"/);
  assert.match(js, /credentials:\s*"include"/);
  assert.match(js, /cache:\s*"no-store"/);
  assert.match(js, /textContent\s*=/);
  assert.doesNotMatch(js, /\.innerHTML\s*=/);
  assert.match(js, /No accounts match this search and profile filter/);
  assert.match(js, /renderPlayerRows\(\[\], "Account data is unavailable\."\)/,
    "Authorization and API failures must not be presented as genuine zero-result searches.");
  assert.match(js, /status\s*===\s*403/);
  assert.match(js, /temporarily unavailable/);
  assert.match(js, /API_PATH\s*=\s*"\/api\/platform\/super-admin"/);
  assert.match(js, /\$\{API_PATH\}\/players/);
  assert.match(js, /encodeURIComponent\(player\.playerId\)/,
    "the selected row is addressed through a safely encoded non-editable internal reference");
  assert.match(js, /const PROFILE_EDIT_UI_ENABLED = false/u,
    "the editor action stays hard-disabled in the shipped frontend source by default");
  assert.match(js, /const profileEditUiEnabled = PROFILE_EDIT_UI_ENABLED \|\| guardedProfileEditorPreview/u);
  assert.match(js, /button\.disabled = !profileEditUiEnabled \|\| !validProfileTargetId/u);
  assert.match(js, /confirm\("Save these approved profile fields/);
  assert.match(players, /internal, non-editable account reference only to target a selected profile request/);
  assert.match(players, /data-profile-edit-status role="status" aria-live="polite"/);
  assert.match(players, /maxlength="80" required/);
  assert.match(players, /maxlength="120"/);
  assert.match(players, /maxlength="500"/);
});
