import assert from "node:assert/strict";
import test from "node:test";
import { resolveEventDrawEntry } from "./event-draw-progression.js";

const eventId = "123e4567-e89b-42d3-a456-426614174080";
const drawId = "123e4567-e89b-42d3-a456-426614174081";
const entryId = "123e4567-e89b-42d3-a456-426614174082";
const sourceFixtureId = "123e4567-e89b-42d3-a456-426614174083";
const matchId = "123e4567-e89b-42d3-a456-426614174084";

function mockClient(results) {
  const calls = [];
  return {
    calls,
    async query(sql, values) {
      calls.push({ sql: String(sql), values });
      const result = results.find(({ includes }) => String(sql).includes(includes));
      return result ? { rows: result.rows } : { rows: [] };
    }
  };
}

test("direct draw side resolves only one approved confirmed registered Singles entry", async () => {
  const client = mockClient([{
    includes: "FROM competition_entries entry_row",
    rows: [{ entry_id: entryId, user_id: "registered-player", confirmation_status: "confirmed" }]
  }]);
  assert.deepEqual(await resolveEventDrawEntry(client, eventId, drawId, entryId, null, null), {
    entryId, userId: "registered-player", identityKind: "registered"
  });
  assert.match(client.calls[0].sql, /entry_row\.tournament_event_id=\$2/);
  assert.match(client.calls[0].sql, /entry_row\.event_entry_type='singles'/);
  assert.match(client.calls[0].sql, /entry_row\.status='approved'/);
});

test("guest draw side resolves an approved event-scoped name without a user identity",async()=>{
  const client=mockClient([{
    includes:"FROM competition_entries entry_row",
    rows:[{entry_id:entryId,identity_kind:"guest",guest_display_name:"Visiting Player",user_id:null,confirmation_status:null}]
  }]);
  assert.deepEqual(await resolveEventDrawEntry(client,eventId,drawId,entryId,null,null,{guestEntrantsEnabled:true}),{
    entryId,userId:null,identityKind:"guest",displayName:"Visiting Player"
  });
  assert.match(client.calls[0].sql,/LEFT JOIN competition_entry_participants/);
  assert.match(client.calls[0].sql,/event_entrant_identity_kind='guest'/);
});

test("a guest winner can be identified only through the immutable saved event-side mapping",async()=>{
  const client=mockClient([
    {includes:"SELECT source_fixture.id AS fixture_id",rows:[{
      match_id:matchId,status:"completed",winner_side:2,draw_kind:"main",draw_status:"confirmed",
      linked_match_id:matchId,match_event_id:eventId,match_type:"tournament_flyer"
    }]},
    {includes:"FROM match_event_entry_sides",rows:[{entry_id:entryId}]},
    {includes:"FROM competition_entries entry_row",rows:[{
      entry_id:entryId,identity_kind:"guest",guest_display_name:"Guest Winner",user_id:null,confirmation_status:null
    }]}
  ]);
  assert.deepEqual(await resolveEventDrawEntry(client,eventId,drawId,null,sourceFixtureId,"winner",{
    guestEntrantsEnabled:true
  }),{entryId,userId:null,identityKind:"guest",displayName:"Guest Winner"});
  assert.deepEqual(client.calls[1].values,[matchId,eventId,sourceFixtureId,2]);
  assert.equal(client.calls.some(({sql})=>sql.includes("FROM match_participants match_participant")),false);
});

test("unapproved, unconfirmed, missing or ambiguous direct entrants fail closed", async (t) => {
  for (const rows of [[], [{ entry_id: entryId, user_id: "p1", confirmation_status: "pending" }], [
    { entry_id: entryId, user_id: "p1", confirmation_status: "confirmed" },
    { entry_id: "123e4567-e89b-42d3-a456-426614174085", user_id: "p2", confirmation_status: "confirmed" }
  ]]) {
    const client = mockClient([{ includes: "FROM competition_entries entry_row", rows }]);
    await t.test(`rows=${rows.length}; valid=${rows.every((row) => row.confirmation_status === "confirmed")}`, async () => {
      await assert.rejects(resolveEventDrawEntry(client, eventId, drawId, entryId, null, null),
        (error) => error.status === 409 && /exactly one approved, confirmed registered Singles entrant/.test(error.message));
    });
  }
});

test("a source fixture advances only from a completed match in the same event and draw", async () => {
  const client = mockClient([
    { includes: "SELECT source_fixture.id AS fixture_id", rows: [{ match_id: matchId, status: "completed", winner_side: 2, draw_kind: "main", draw_status: "confirmed", linked_match_id: matchId, match_event_id: eventId, match_type: "tournament_flyer" }] },
    { includes: "FROM match_participants match_participant", rows: [{ entry_id: entryId, user_id: "winner-account", confirmation_status: "confirmed" }] }
  ]);
  assert.deepEqual(await resolveEventDrawEntry(client, eventId, drawId, null, sourceFixtureId, "winner"), {
    entryId, userId: "winner-account", identityKind: "registered"
  });
  assert.match(client.calls[0].sql, /source_fixture\.draw_id=\$2 AND source_draw\.event_id=\$3/);
  assert.match(client.calls[0].sql, /FOR KEY SHARE OF source_fixture/);
  assert.deepEqual(client.calls[1].values, [matchId, 2, eventId]);
});

test("a loser source selects the side opposite the persisted winner", async () => {
  const client = mockClient([
    { includes: "SELECT source_fixture.id AS fixture_id", rows: [{ match_id: matchId, status: "completed", winner_side: 1, draw_kind: "main", draw_status: "confirmed", plate_enabled: true, plate_qualifying_round: 1, round_number: 1, linked_match_id: matchId, match_event_id: eventId, match_type: "tournament_flyer" }] },
    { includes: "FROM match_participants match_participant", rows: [{ entry_id: entryId, user_id: "losing-account", confirmation_status: "confirmed" }] }
  ]);
  assert.equal((await resolveEventDrawEntry(client, eventId, drawId, null, sourceFixtureId, "loser", { targetDrawKind: "plate" })).userId, "losing-account");
  assert.equal(client.calls[1].values[1], 2);
});

test("an incomplete or disputed source cannot advance; listing can show the side as pending", async () => {
  for (const status of ["scheduled", "in_progress", "awaiting_confirmation", "disputed", "cancelled"]) {
    const source = { match_id: matchId, status, winner_side: 1, draw_kind: "main", draw_status: "confirmed", linked_match_id: matchId, match_event_id: eventId, match_type: "tournament_flyer" };
    const client = mockClient([{ includes: "SELECT source_fixture.id AS fixture_id", rows: [source] }]);
    await assert.rejects(resolveEventDrawEntry(client, eventId, drawId, null, sourceFixtureId, "winner"),
      (error) => error.status === 409 && /authorized, completed source match result/.test(error.message));
    const readClient = mockClient([{ includes: "SELECT source_fixture.id AS fixture_id", rows: [source] }]);
    assert.equal(await resolveEventDrawEntry(readClient, eventId, drawId, null, sourceFixtureId, "winner", { allowPending: true }), null);
  }
});

test("confirmed Main byes advance the one saved entrant without inventing a match", async () => {
  const client = mockClient([
    { includes: "SELECT source_fixture.id AS fixture_id", rows: [{
      fixture_id: sourceFixtureId, draw_kind: "main", round_number: 1, match_id: null,
      side_one_entry_id: entryId, side_two_entry_id: null, side_one_source_fixture_id: null,
      side_two_source_fixture_id: null, draw_status: "confirmed", plate_enabled: false
    }] },
    { includes: "FROM competition_entries entry_row", rows: [{ entry_id: entryId, user_id: "bye-entrant", confirmation_status: "confirmed" }] }
  ]);
  assert.deepEqual(await resolveEventDrawEntry(client, eventId, drawId, null, sourceFixtureId, "winner"), {
    entryId, userId: "bye-entrant", identityKind: "registered"
  });
  await assert.rejects(resolveEventDrawEntry(client, eventId, drawId, null, sourceFixtureId, "loser"),
    (error) => error.status === 409 && /outside the confirmed Main or Plate progression rules/.test(error.message));
  const plateBye = mockClient([{ includes: "SELECT source_fixture.id AS fixture_id", rows: [{
    fixture_id: sourceFixtureId, draw_kind: "main", round_number: 1, match_id: null,
    side_one_entry_id: entryId, side_two_entry_id: null, side_one_source_fixture_id: null,
    side_two_source_fixture_id: null, draw_status: "confirmed", plate_enabled: true, plate_qualifying_round: 1
  }] }]);
  await assert.rejects(resolveEventDrawEntry(plateBye, eventId, drawId, null, sourceFixtureId, "loser", { targetDrawKind: "plate" }),
    (error) => error.status === 409 && /bye has no losing entrant/.test(error.message));
});

test("Plate progression accepts only configured Main-round losers and Plate winners", async () => {
  const client = mockClient([{ includes: "SELECT source_fixture.id AS fixture_id", rows: [{
    fixture_id: sourceFixtureId, draw_kind: "main", round_number: 2, match_id: matchId,
    draw_status: "confirmed", plate_enabled: true, plate_qualifying_round: 2,
    status: "completed", winner_side: 1, linked_match_id: matchId, match_event_id: eventId, match_type: "tournament_flyer"
  }] }, { includes: "FROM match_participants match_participant", rows: [{
    entry_id: entryId, user_id: "plate-entrant", confirmation_status: "confirmed"
  }] }]);
  assert.equal((await resolveEventDrawEntry(client, eventId, drawId, null, sourceFixtureId, "loser", {
    targetDrawKind: "plate"
  })).userId, "plate-entrant");
  const rejected = mockClient([{ includes: "SELECT source_fixture.id AS fixture_id", rows: [{
    fixture_id: sourceFixtureId, draw_kind: "main", round_number: 1, draw_status: "confirmed",
    plate_enabled: true, plate_qualifying_round: 2
  }] }]);
  await assert.rejects(resolveEventDrawEntry(rejected, eventId, drawId, null, sourceFixtureId, "loser", {
    targetDrawKind: "plate"
  }), (error) => error.status === 409 && /outside the confirmed Main or Plate progression rules/.test(error.message));
});

test("progression cycles and excessive source depth fail closed", async () => {
  await assert.rejects(resolveEventDrawEntry(mockClient([]), eventId, drawId, null, sourceFixtureId, "winner", {
    visited: new Set([sourceFixtureId])
  }), /cycle or exceeds/);
  await assert.rejects(resolveEventDrawEntry(mockClient([]), eventId, drawId, null, sourceFixtureId, "winner", {
    visited: new Set(Array.from({ length: 64 }, (_, index) => `source-${index}`))
  }), /cycle or exceeds/);
});

test("conflicting, unsupported or absent progression sources are rejected", async () => {
  const client = mockClient([]);
  await assert.rejects(resolveEventDrawEntry(client, eventId, drawId, entryId, sourceFixtureId, "winner"), /conflicting saved entry sources/);
  await assert.rejects(resolveEventDrawEntry(client, eventId, drawId, null, sourceFixtureId, "bye"), /no supported saved result source/);
  assert.equal(await resolveEventDrawEntry(client, eventId, drawId, null, null, null), null);
  assert.equal(client.calls.length, 0);
});
