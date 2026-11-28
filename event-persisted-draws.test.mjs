import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { attachPersistedDrawRecovery, createPersistedDrawClient, eventFixtureMatchDestination, savedFixtureScoreboardAction, selectDrawManagedEvents } from "./event-persisted-draws.mjs";

const eventId = "123e4567-e89b-42d3-a456-426614174080";
const drawId = "123e4567-e89b-42d3-a456-426614174081";

test("draw controls select only valid events with the server-projected draw capability", () => {
  const drawAdmin = { id: eventId, canManageDraw: true };
  assert.deepEqual(selectDrawManagedEvents([
    drawAdmin,
    { id: "123e4567-e89b-42d3-a456-426614174082", canManageEvent: true },
    { id: "123e4567-e89b-42d3-a456-426614174083", canManageEntries: true },
    { id: "123e4567-e89b-42d3-a456-426614174084", canManageTables: true },
    { id: "bad", canManageDraw: true }
  ]), [drawAdmin, { id: "123e4567-e89b-42d3-a456-426614174084", canManageTables: true }]);
  assert.deepEqual(selectDrawManagedEvents(null), []);
});

test("saved Flyer fixtures open the existing Match Centre only for event draw managers",()=>{
  const fixture={matchId:"123e4567-e89b-42d3-a456-426614174082",matchStatus:"scheduled",type:"main",round:1,number:2};
  assert.deepEqual(savedFixtureScoreboardAction({canManageDraw:true},fixture),{
    href:`match.html?id=${fixture.matchId}&eventResultEntry=1`,label:"Enter or score fixture frame by frame"
  });
  assert.deepEqual(savedFixtureScoreboardAction({canManageDraw:true},{...fixture,matchStatus:"in_progress"}),{
    href:`match.html?id=${fixture.matchId}&eventResultEntry=1`,label:"Open scoreboard to continue"
  });
  assert.equal(savedFixtureScoreboardAction({canManageDraw:false},fixture),null);
  assert.equal(savedFixtureScoreboardAction({canManageTables:true},fixture),null,
    "Table-only managers do not receive a scoring shortcut.");
  assert.equal(savedFixtureScoreboardAction({canManageDraw:true},{...fixture,matchId:null}),null,
    "The shortcut is not offered before the server saves a match.");
  assert.equal(savedFixtureScoreboardAction({canManageDraw:true},{...fixture,matchStatus:"completed"}),null,
    "Completed records use the result-review link instead of an active scoring action.");
  assert.equal(savedFixtureScoreboardAction({canManageDraw:true},{...fixture,matchId:"not-an-id"}),null);
  const source=readFileSync(new URL("./event-persisted-draws.mjs",import.meta.url),"utf8");
  assert.match(source,/event-fixture-scoreboard-action/);
  assert.match(source,/eventResultEntry=1/);
  assert.doesNotMatch(source,/fetch\(.*score|insert.*result|direct.*score/i,
    "The event panel links to the shared Match Centre and has no alternate score-write path.");
  const scoreboard=readFileSync(new URL("./match.js",import.meta.url),"utf8");
  assert.match(scoreboard,/const matchId = search\.get\("id"\)/);
  assert.match(scoreboard,/if \(matchId\) \{[\s\S]*?await loadMatch\(matchId\)/,
    "The existing Match Centre loads the saved match through its normal permission-checked API path.");
});

test("manual Flyer score-entry destination accepts only a persisted match UUID",()=>{
  const matchId="123e4567-e89b-42d3-a456-426614174082";
  assert.equal(eventFixtureMatchDestination(matchId),`match.html?id=${matchId}&eventResultEntry=1`);
  assert.equal(eventFixtureMatchDestination("../match.html"),null);
  assert.equal(eventFixtureMatchDestination(null),null);
  const matchSource=readFileSync(new URL("./match.js",import.meta.url),"utf8");
  const source=readFileSync(new URL("./event-persisted-draws.mjs",import.meta.url),"utf8");
  assert.match(matchSource,/eventResultEntry && match\.type === "tournament_flyer" && permissions\.canOperate === true/);
  assert.match(matchSource,/Enter every frame from the confirmed result/);
  assert.match(source,/documentRef\.defaultView\?\.location\?\.assign\?\.\(destination\)/,
    "A newly linked fixture opens its permission-checked shared Match Centre directly.");
});

test("reconnect and visible-tab recovery re-read persisted state once and never while offline or hidden",async()=>{
  const listeners={document:new Map(),window:new Map()};
  const target=(key)=>({
    addEventListener(type,handler){listeners[key].set(type,handler);},
    removeEventListener(type,handler){if(listeners[key].get(type)===handler)listeners[key].delete(type);}
  });
  const documentRef=Object.assign(target("document"),{visibilityState:"visible"});
  const windowRef=target("window");
  let online=true,refreshCount=0,releaseRefresh;
  const waitForRefresh=new Promise((resolve)=>{releaseRefresh=resolve;});
  const dispose=attachPersistedDrawRecovery(documentRef,windowRef,async()=>{
    refreshCount++;
    if(refreshCount===1) await waitForRefresh;
  },()=>online);
  listeners.window.get("online")();
  listeners.document.get("visibilitychange")();
  assert.equal(refreshCount,1,"Concurrent reconnect and tab-return signals share one read refresh.");
  releaseRefresh();
  await new Promise((resolve)=>setImmediate(resolve));
  documentRef.visibilityState="hidden";
  listeners.document.get("visibilitychange")();
  online=false;
  listeners.window.get("online")();
  await new Promise((resolve)=>setImmediate(resolve));
  assert.equal(refreshCount,1,"Hidden or offline pages do not refresh or write.");
  online=true;
  documentRef.visibilityState="visible";
  listeners.document.get("visibilitychange")();
  await new Promise((resolve)=>setImmediate(resolve));
  assert.equal(refreshCount,2,"Returning online and visible rereads saved competition state.");
  dispose();
  assert.equal(listeners.window.size,0);
  assert.equal(listeners.document.size,0);
});

test("preparing a persisted draw requires explicit consent and sends only supported draw inputs", async () => {
  const calls = [];
  const client = createPersistedDrawClient(async (path, options) => {
    calls.push([path, options]);
    return { response: { ok: true }, payload: { draw: {
      id: drawId, eventId, status: "draft", entrants: [{ position: 1, label: "Player One" }], fixtures: []
    } } };
  });
  await assert.rejects(client.prepare(eventId, { competitionFormat: "single_elimination" }), /Confirm that a saved draft/);
  await assert.rejects(client.prepare("../event", { confirmed: true, competitionFormat: "single_elimination" }), /valid event/);
  await assert.rejects(client.prepare(eventId, { confirmed: true, competitionFormat: "groups_knockout" }), /supported persisted draw format/);
  await assert.rejects(client.prepare(eventId, { confirmed: true, competitionFormat: "round_robin", firstScheduledAt: "invalid" }), /first fixture date/);
  await assert.rejects(client.prepare(eventId, { confirmed: true, competitionFormat: "single_elimination" }), /first fixture date/);
  await assert.rejects(client.prepare(eventId, { confirmed: true, competitionFormat: "round_robin", firstScheduledAt: "2026-12-12T12:00", intervalDays: 0 }), /intervals/);
  assert.equal(calls.length, 0);

  await client.prepare(eventId, {
    confirmed: true, competitionFormat: "round_robin", firstScheduledAt: "2026-12-12T12:00", intervalDays: "2"
  });
  assert.equal(calls[0][0], `/api/tournaments/${eventId}/draws`);
  assert.equal(calls[0][1].method, "POST");
  assert.deepEqual(JSON.parse(calls[0][1].body), {
    selectionMode: "random", competitionFormat: "round_robin", firstScheduledAt: "2026-12-12T12:00:00.000Z",
    intervalDays: 2, plateEnabled: false, plateQualifyingRound: null
  });
  assert.doesNotMatch(calls[0][1].body, /actor|owner|role|userId/i);
});

test("replacing a confirmed draw sends the exact previous version and a bounded reason", async () => {
  const calls = [];
  const client = createPersistedDrawClient(async (path, options) => {
    calls.push([path, options]);
    return { response: { ok: true }, payload: { draw: {
      id: "123e4567-e89b-42d3-a456-426614174082", eventId, status: "draft", entrants: [], fixtures: []
    } } };
  });
  const common = { confirmed: true, competitionFormat: "single_elimination", firstScheduledAt: "2026-12-12T12:00" };
  await assert.rejects(client.prepare(eventId, { ...common, supersedesDrawId: "invalid", reason: "A sufficiently long reason." }), /valid confirmed draw/);
  await assert.rejects(client.prepare(eventId, { ...common, supersedesDrawId: drawId, reason: "short" }), /reason of 10 to 1000/);
  await assert.rejects(client.prepare(eventId, { ...common, reason: "Reason without draw ID." }), /requires the confirmed draw/);
  assert.equal(calls.length, 0);
  await client.prepare(eventId, { ...common, supersedesDrawId: drawId, reason: "Correct bracket position after organizer review." });
  const body = JSON.parse(calls[0][1].body);
  assert.equal(body.supersedesDrawId, drawId);
  assert.equal(body.reason, "Correct bracket position after organizer review.");
});

test("Plate draw requests are restricted to an explicit Single Elimination qualifying round", async () => {
  const calls = [];
  const client = createPersistedDrawClient(async (_path, options) => {
    calls.push(options);
    return { response: { ok: true }, payload: { draw: {
      id: drawId, eventId, status: "draft", entrants: [], fixtures: []
    } } };
  });
  await assert.rejects(client.prepare(eventId, { confirmed: true, competitionFormat: "round_robin", plateEnabled: true, plateQualifyingRound: 1 }), /Single Elimination Plate/);
  await assert.rejects(client.prepare(eventId, { confirmed: true, competitionFormat: "single_elimination", plateEnabled: true }), /qualifying round/);
  assert.equal(calls.length, 0);
  await client.prepare(eventId, { confirmed: true, competitionFormat: "single_elimination", firstScheduledAt: "2026-12-12T12:00",
    plateEnabled: true, plateQualifyingRound: "2" });
  assert.deepEqual(JSON.parse(calls[0].body), {
    selectionMode: "random", competitionFormat: "single_elimination", firstScheduledAt: "2026-12-12T12:00:00.000Z",
    intervalDays: 7, plateEnabled: true, plateQualifyingRound: 2
  });
});

test("manual draw requests preserve an exact unique approved-entry order and reject malformed orders", async () => {
  const entryIds = ["123e4567-e89b-42d3-a456-426614174082", "123e4567-e89b-42d3-a456-426614174083"];
  let sent;
  const client = createPersistedDrawClient(async (_path, options) => {
    sent = JSON.parse(options.body);
    return { response: { ok: true }, payload: { draw: { id: drawId, eventId, status: "draft", entrants: [], fixtures: [] } } };
  });
  await assert.rejects(client.prepare(eventId, { confirmed: true, selectionMode: "manual", competitionFormat: "single_elimination", entrantOrder: [entryIds[0], entryIds[0]] }), /unique approved entry/);
  await assert.rejects(client.prepare(eventId, { confirmed: true, selectionMode: "manual", competitionFormat: "single_elimination", entrantOrder: [entryIds[0], "bad"] }), /unique approved entry/);
  await client.prepare(eventId, { confirmed: true, selectionMode: "manual", competitionFormat: "single_elimination",
    entrantOrder: entryIds, firstScheduledAt: "2026-12-12T12:00" });
  assert.equal(sent.selectionMode, "manual");
  assert.deepEqual(sent.entrantOrder, entryIds);
});

test("manual Single Elimination client requires a complete unique opponent-and-bye plan", async () => {
  const ids = [
    "123e4567-e89b-42d3-a456-426614174082",
    "123e4567-e89b-42d3-a456-426614174083",
    "123e4567-e89b-42d3-a456-426614174084"
  ];
  const sent = [];
  const client = createPersistedDrawClient(async (_path, options) => {
    sent.push(JSON.parse(options.body));
    return { response: { ok: true }, payload: { draw: { id: drawId, eventId, status: "draft", entrants: [], fixtures: [] } } };
  });
  const common = { confirmed: true, selectionMode: "manual", competitionFormat: "single_elimination", entrantOrder: ids,
    firstScheduledAt: "2026-12-12T12:00" };
  await assert.rejects(client.prepare(eventId, { ...common, manualPairings: [[ids[0], ids[1]]] }), /exactly 2 first-round fixtures/);
  await assert.rejects(client.prepare(eventId, { ...common, manualPairings: [[ids[0], ids[0]], [ids[1], ids[2]]] }), /exactly once/);
  await assert.rejects(client.prepare(eventId, { ...common, manualPairings: [[ids[0], ids[1]], [null, null]] }), /empty fixture/);
  await assert.rejects(client.prepare(eventId, { ...common, manualPairings: [[ids[0], ids[2]], [ids[1], null]],
    manualFixtureSchedules: ["2026-12-12T12:00", "2026-12-12T13:00"] }), /Only a played first-round fixture/);
  await client.prepare(eventId, { ...common, manualPairings: [[ids[0], ids[2]], [ids[1], null]],
    manualFixtureSchedules: ["2026-12-12T12:45", null] });
  assert.deepEqual(sent[0].manualPairings, [[ids[0], ids[2]], [ids[1], null]]);
  assert.deepEqual(sent[0].manualFixtureSchedules, ["2026-12-12T12:45:00.000Z", null]);
  assert.deepEqual(sent[0].entrantOrder, ids);
  await assert.rejects(client.prepare(eventId, { ...common, competitionFormat: "round_robin", manualPairings: [[ids[0], ids[2]], [ids[1], null]] }), /only for a manual Single Elimination/);
});

test("single elimination preparation requires and persists an explicit schedule for linked matches", async () => {
  let sent;
  const client = createPersistedDrawClient(async (_path, options) => {
    sent = JSON.parse(options.body);
    return { response: { ok: true }, payload: { draw: { id: drawId, eventId, status: "draft", entrants: [], fixtures: [] } } };
  });
  await client.prepare(eventId, { confirmed: true, competitionFormat: "single_elimination", firstScheduledAt: "2026-12-12T12:00" });
  assert.equal(sent.firstScheduledAt, "2026-12-12T12:00:00.000Z");
  assert.equal(sent.plateEnabled, false);
});

test("draw listing is private no-store and rejects an invalid service projection", async () => {
  const client = createPersistedDrawClient(async (path, options) => {
    assert.equal(path, `/api/tournaments/${eventId}/draws`);
    assert.equal(options.method, "GET");
    assert.equal(options.cache, "no-store");
    return { response: { ok: true }, payload: { draws: [] } };
  });
  assert.deepEqual(await client.list(eventId), []);
  const invalid = createPersistedDrawClient(async () => ({ response: { ok: true }, payload: {} }));
  await assert.rejects(invalid.list(eventId), /invalid draw list/);
});

test("publishing a draft draw requires explicit confirmation and verifies the saved result", async () => {
  const calls = [];
  const client = createPersistedDrawClient(async (path, options) => {
    calls.push([path, options]);
    return { response: { ok: true }, payload: { draw: { id: drawId, status: "confirmed" } } };
  });
  await assert.rejects(client.confirm(eventId, drawId), /Confirm that the reviewed draw/);
  assert.equal(calls.length, 0);
  assert.deepEqual(await client.confirm(eventId, drawId, { confirmed: true }), { id: drawId, status: "confirmed" });
  assert.equal(calls[0][0], `/api/tournaments/${eventId}/draws/${drawId}/confirm`);
  assert.deepEqual(JSON.parse(calls[0][1].body), { confirmed: true });
  assert.doesNotMatch(calls[0][1].body, /actor|owner|role|userId/i);
  await assert.rejects(client.confirm(eventId, "invalid", { confirmed: true }), /valid saved draw/);
});

test("individual confirmed-draw rescheduling creates a validated, reasoned draft replacement", async () => {
  const fixtureId = "123e4567-e89b-42d3-a456-426614174082";
  const replacementId = "123e4567-e89b-42d3-a456-426614174083";
  const calls = [];
  const client = createPersistedDrawClient(async (path, options) => {
    calls.push([path, options]);
    return { response: { ok: true }, payload: {
      eventId, previousDrawId: drawId,
      draw: { id: replacementId, eventId, version: 3, status: "draft" },
      fixture: { id: "123e4567-e89b-42d3-a456-426614174084", supersedesFixtureId: fixtureId, scheduledAt: "2026-12-16T19:00:00.000Z" },
      confirmationRequired: true
    } };
  });
  await assert.rejects(client.rescheduleFixture(eventId, drawId, fixtureId, {
    scheduledAt: "2026-12-16T19:00", reason: "Venue availability changed."
  }), /Confirm that this reasoned fixture schedule correction/);
  await assert.rejects(client.rescheduleFixture(eventId, drawId, fixtureId, {
    scheduledAt: "bad", reason: "Venue availability changed.", confirmed: true
  }), /valid fixture date/);
  await assert.rejects(client.rescheduleFixture(eventId, drawId, fixtureId, {
    scheduledAt: "2026-12-16T19:00", reason: "short", confirmed: true
  }), /reason of 10 to 800/);
  assert.equal(calls.length, 0);
  const result = await client.rescheduleFixture(eventId, drawId, fixtureId, {
    scheduledAt: "2026-12-16T19:00", reason: "Venue availability changed.", confirmed: true
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], `/api/tournaments/${eventId}/draws/${drawId}/fixtures/${fixtureId}/schedule`);
  assert.equal(calls[0][1].method, "PUT");
  assert.deepEqual(JSON.parse(calls[0][1].body), {
    scheduledAt: "2026-12-16T19:00:00.000Z", reason: "Venue availability changed."
  });
  assert.equal(result.draw.status, "draft");
  assert.equal(result.confirmationRequired, true);
});

test("linked unstarted fixture reschedule response retains draw identity and confirms the saved match",async()=>{
  const fixtureId="123e4567-e89b-42d3-a456-426614174084";
  const matchId="123e4567-e89b-42d3-a456-426614174085";
  const scheduledAt="2026-12-16T19:00:00.000Z";
  const calls=[];
  const client=createPersistedDrawClient(async(path,options)=>{
    calls.push([path,options]);
    return {response:{ok:true},payload:{eventId,draw:{id:drawId,eventId,version:3,status:"confirmed"},
      fixture:{id:fixtureId,scheduledAt},match:{id:matchId,scheduledAt},correction:"saved",confirmationRequired:false}};
  });
  const result=await client.rescheduleFixture(eventId,drawId,fixtureId,{
    scheduledAt:"2026-12-16T19:00",reason:"Venue requested a later start time.",confirmed:true
  });
  assert.equal(result.correction,"saved");
  assert.equal(result.match.id,matchId);
  assert.equal(calls.length,1);
  assert.equal(calls[0][1].method,"PUT");
});

test("saved fixture match client posts only server-derived inputs and verifies the shared match result", async () => {
  const fixtureId = "123e4567-e89b-42d3-a456-426614174082";
  const matchId = "123e4567-e89b-42d3-a456-426614174083";
  const calls = [];
  const client = createPersistedDrawClient(async (path, options) => {
    calls.push([path, options]);
    return { response: { ok: true }, payload: { match: {
      match: { id: matchId, type: "tournament_flyer", tournamentEventId: eventId }
    } } };
  });
  await assert.rejects(client.createFixtureMatch("../event", drawId, fixtureId), /valid event/);
  assert.equal(calls.length, 0);
  const result = await client.createFixtureMatch(eventId, drawId, fixtureId);
  assert.equal(result.match.id, matchId);
  assert.equal(calls[0][0], `/api/tournaments/${eventId}/draws/${drawId}/fixtures/${fixtureId}/match`);
  assert.deepEqual(calls[0][1], { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
  const bad = createPersistedDrawClient(async () => ({ response: { ok: true }, payload: { match: { match: { id: matchId, type: "practice" } } } }));
  await assert.rejects(bad.createFixtureMatch(eventId, drawId, fixtureId), /did not confirm a match linked/);
});

test("table allocation client requires explicit confirmation and sends only a saved match interval",async()=>{
  const calls=[];
  const assignment={
    id:"123e4567-e89b-42d3-a456-426614174085",event_id:eventId,
    match_id:"123e4567-e89b-42d3-a456-426614174086",status:"reserved"
  };
  const client=createPersistedDrawClient(async(path,options)=>{
    calls.push([path,options]);
    if(options.method==="GET") return {response:{ok:true},payload:{assignments:[assignment]}};
    return {response:{ok:true},payload:{assignment}};
  });
  assert.deepEqual(await client.listTableAssignments(eventId),[assignment]);
  assert.equal(calls[0][0],`/api/tournaments/${eventId}/table-assignments`);
  assert.equal(calls[0][1].cache,"no-store");
  await assert.rejects(client.allocateTable(eventId,{matchId:assignment.match_id,...allocationClientInterval()}),/Confirm that an event table/);
  await assert.rejects(client.allocateTable(eventId,{matchId:assignment.match_id,startsAt:"bad",endsAt:"2026-12-12T13:00",confirmed:true}),/valid table allocation interval/);
  assert.equal(calls.length,1);
  const result=await client.allocateTable(eventId,{matchId:assignment.match_id,...allocationClientInterval(),confirmed:true});
  assert.equal(result.kind,"assigned");
  assert.equal(result.assignment.id,assignment.id);
  assert.equal(calls[1][0],`/api/tournaments/${eventId}/table-assignments/auto`);
  assert.deepEqual(JSON.parse(calls[1][1].body),{
    matchId:assignment.match_id,startsAt:"2026-12-12T12:00:00.000Z",endsAt:"2026-12-12T13:00:00.000Z"
  });
  assert.doesNotMatch(calls[1][1].body,/actor|owner|role|userId|venueTableId/);
});

test("table queue client handles durable queue responses and limits edits to confirmed manager actions",async()=>{
  const queueId="123e4567-e89b-42d3-a456-426614174089";
  const matchId="123e4567-e89b-42d3-a456-426614174090";
  const queueItem={id:queueId,event_id:eventId,match_id:matchId,priority:100,status:"queued"};
  const calls=[];
  const client=createPersistedDrawClient(async(path,options)=>{
    calls.push([path,options]);
    if(path.includes("/table-queue?"))return {response:{ok:true},payload:{queue:[queueItem]}};
    if(options.method==="POST"&&path.endsWith("/table-assignments/auto"))return {response:{ok:true,status:202},payload:{queueItem}};
    if(options.method==="PATCH")return {response:{ok:true},payload:{queueItem:{...queueItem,priority:2}}};
    if(options.method==="DELETE")return {response:{ok:true},payload:{queueItem:{...queueItem,status:"cancelled"}}};
    return {response:{ok:true},payload:{promotedCount:1}};
  });
  assert.deepEqual(await client.listTableQueue(eventId,"queued"),[queueItem]);
  const queued=await client.allocateTable(eventId,{matchId,...allocationClientInterval(),confirmed:true});
  assert.equal(queued.kind,"queued");
  assert.equal(queued.queueItem.id,queueId);
  await assert.rejects(client.changeQueuePriority(eventId,queueId,{priority:2,reason:"Priority moved"}),/Confirm this event queue priority/);
  assert.equal((await client.changeQueuePriority(eventId,queueId,{priority:2,reason:"Priority moved",confirmed:true})).priority,2);
  assert.equal((await client.cancelQueueItem(eventId,queueId,{reason:"Schedule no longer works",confirmed:true})).status,"cancelled");
  assert.equal(await client.processTableQueue(eventId,{confirmed:true}),1);
  assert.equal(calls[0][0],`/api/tournaments/${eventId}/table-queue?status=queued`);
  assert.deepEqual(JSON.parse(calls[2][1].body),{priority:2,reason:"Priority moved"});
  assert.deepEqual(JSON.parse(calls[3][1].body),{reason:"Schedule no longer works"});
  assert.doesNotMatch(JSON.stringify(calls),/actorId|userId|role|owner/);
});

test("manual table movement client sends a confirmed event-scoped destination and audit reason", async () => {
  const assignmentId="123e4567-e89b-42d3-a456-426614174085";
  const venueId="123e4567-e89b-42d3-a456-426614174086";
  const tableId="123e4567-e89b-42d3-a456-426614174087";
  const saved={id:"123e4567-e89b-42d3-a456-426614174088",event_id:eventId,status:"reserved"};
  const calls=[];
  const client=createPersistedDrawClient(async(path,options)=>{
    calls.push([path,options]);
    if(options.method==="GET")return {response:{ok:true},payload:{tables:[{venue_id:venueId,venue_table_id:tableId}]}};
    return {response:{ok:true},payload:{assignment:saved}};
  });
  assert.deepEqual(await client.listTableInventory(eventId),[{venue_id:venueId,venue_table_id:tableId}]);
  await assert.rejects(client.moveEventTable(eventId,assignmentId,{venueId,venueTableId:tableId,reason:"Needs a change"}),/Confirm that this event match/);
  await assert.rejects(client.moveEventTable(eventId,assignmentId,{venueId,venueTableId:tableId,reason:"short",confirmed:true}),/reason of 10 to 400/);
  assert.equal(calls.length,1);
  assert.deepEqual(await client.moveEventTable(eventId,assignmentId,{venueId,venueTableId:tableId,reason:"Table has a mechanical fault",confirmed:true}),saved);
  assert.equal(calls[1][0],`/api/tournaments/${eventId}/table-assignments/${assignmentId}/move`);
  assert.deepEqual(JSON.parse(calls[1][1].body),{venueId,venueTableId:tableId,reason:"Table has a mechanical fault"});
  assert.doesNotMatch(calls[1][1].body,/actor|owner|userId|matchId/);
});

function allocationClientInterval(){return {startsAt:"2026-12-12T12:00:00.000Z",endsAt:"2026-12-12T13:00:00.000Z"};}

test("draw client sanitizes server failures and validates saved draft identity", async () => {
  const failing = createPersistedDrawClient(async () => ({ response: { ok: false, status: 503 }, payload: { error: "private database host" } }));
  await assert.rejects(failing.list(eventId), /Saved event draws could not be loaded/);
  const mismatch = createPersistedDrawClient(async () => ({ response: { ok: true }, payload: {
    draw: { id: drawId, eventId: "123e4567-e89b-42d3-a456-426614174082", status: "draft", entrants: [], fixtures: [] }
  } }));
  await assert.rejects(mismatch.prepare(eventId, { confirmed: true, competitionFormat: "single_elimination",
    firstScheduledAt: "2026-12-12T12:00" }), /valid saved draft draw/);
});

test("Events page exposes persisted draws separately from its synthetic in-memory preview", () => {
  const html = readFileSync(new URL("./events.html", import.meta.url), "utf8");
  const persistedDrawModule = readFileSync(new URL("./event-persisted-draws.mjs", import.meta.url), "utf8");
  const server = readFileSync(new URL("./api/server.js", import.meta.url), "utf8");
  assert.match(html, /src="event-persisted-draws\.mjs"/);
  assert.match(html, /data-persisted-event-draws/);
  assert.match(html, /data-persisted-draw-prepare/);
  assert.match(html, /data-persisted-draw-confirm/);
  assert.match(persistedDrawModule, /data-reschedule-event-fixture/);
  assert.match(persistedDrawModule, /fixture.matchStatus === "scheduled"/);
  assert.match(persistedDrawModule, /Any active table reservation will be released and recreated/);
  assert.match(html, /Manual order \(requires entry-management access\)/);
  assert.match(html, /data-manual-draw-order-list/);
  assert.match(html, /data-manual-draw-pairings-list/);
  assert.match(html, /choose each opening opponent and bye below/);
  assert.match(html, /optional time for each opening match; blank fields use the round default/);
  assert.match(html, /A fixture time is not a table reservation/);
  assert.match(persistedDrawModule, /Round 1 fixture \$\{index \+ 1\}, optional date and time/);
  assert.match(persistedDrawModule, /type = "datetime-local"/);
  assert.match(persistedDrawModule, /manualFixtureSchedules: data\.get\("selectionMode"\)/);
  assert.match(html, /name="replacementReason" minlength="10" maxlength="1000"/);
  assert.match(persistedDrawModule, /supersedesDrawId: draws\[0\]\.id/);
  assert.match(persistedDrawModule, /latest\.fixtures\.some\(\(fixture\) => Boolean\(fixture\?\.matchId\)\)/);
  assert.match(persistedDrawModule, /This confirmed draw already has saved matches and cannot be replaced/);
  assert.match(persistedDrawModule, /confirmed draw remains published while an authorized draw manager prepares a reasoned replacement/);
  assert.match(html, /Singles Race-to-Frames \(optional\)/);
  assert.match(persistedDrawModule, /fixture\.type === "plate" \? "Create Plate match for score entry" : "Create match for score entry"/);
  assert.match(persistedDrawModule, /sideOneIdentityKind === "guest" \|\| selectedFixture\?\.sideTwoIdentityKind === "guest"/);
  assert.match(persistedDrawModule, /organiser-managed guest/);
  assert.match(persistedDrawModule, /attested by an authorised event organiser, not independently confirmed by the guest/);
  assert.match(html, /Only server-approved entries with confirmed participants/);
  assert.match(html, /optional Single Elimination Plate takes losers from one saved Main round/);
  assert.match(html, /First fixture date and time<\/span><input name="firstScheduledAt" type="datetime-local" required>/);
  assert.match(persistedDrawModule, /firstScheduledAt\.required = true/);
  assert.match(html, /name="plateEnabled"/);
  assert.match(html, /name="plateQualifyingRound"/);
  assert.match(persistedDrawModule, /Create Plate match for score entry/);
  assert.match(persistedDrawModule, /prepareForm\.reset\(\);\s*updateScheduleRequirement\(\);\s*updatePlateRequirement\(\);/);
  assert.match(persistedDrawModule, /data-move-event-table/);
  assert.match(persistedDrawModule, /Save reasoned schedule correction/);
  assert.match(persistedDrawModule, /existing draw remains active until then/);
  assert.match(persistedDrawModule, /client\.rescheduleFixture\(currentEvent\.id, drawId, fixtureId/);
  assert.match(persistedDrawModule, /listTableInventory/);
  assert.match(persistedDrawModule, /draw\.finishingPositions/);
  assert.match(server, /table-assignments\/:assignmentId\/move/);
  assert.match(html, /Linked Singles matches use the shared Match Engine/);
  assert.match(html, /SYNTHETIC DRAW \/ IN-MEMORY ONLY/);
  assert.match(persistedDrawModule, /Shared Main and Plate table queue/);
  assert.match(persistedDrawModule, /listTableQueue/);
  assert.match(persistedDrawModule, /data-process-event-table-queue/);
  assert.match(server, /table-queue\/process/);
  assert.match(server, /table-queue\/:queueId\/priority/);
});
