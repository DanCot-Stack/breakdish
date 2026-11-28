import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";

const draftUrl=new URL("./schema-drafts/flyer-guest-entrants-and-shared-physical-tables.sql.draft",import.meta.url);
const draft=await readFile(draftUrl,"utf8");

test("Flyer guest and table schema proposal stays outside migration discovery and is non-executable text",()=>{
  assert.match(draft,/SCHEMA DESIGN DRAFT — NON-EXECUTABLE/);
  assert.match(draft,/No migration number is assigned/);
  assert.equal(draftUrl.pathname.includes("/migrations/"),false);
  for(const [index,line] of draft.split(/\r?\n/).entries()) {
    assert.ok(!line.trim()||line.trimStart().startsWith("--"),`draft line ${index+1} must remain a SQL comment`);
  }
  assert.match(draft,/event_entrant_identity_kind/);
  assert.match(draft,/match_event_entry_sides/);
  assert.match(draft,/venue_table_inventory_settings/);
  assert.match(draft,/physical_table_reservations/);
  assert.match(draft,/Migration 026 must remain uncreated/);
});
