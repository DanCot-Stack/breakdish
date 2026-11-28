import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createEventAdministratorClient, selectAdministratorManagementEvents } from "./event-administrators.mjs";

const eventId="123e4567-e89b-42d3-a456-426614174030";
const assignmentId="123e4567-e89b-42d3-a456-426614174031";

test("the page exposes appointment controls only for server-projected owners and Super Admins",()=>{
  const events=[
    {id:eventId,name:"Owned event",canManageEvent:true,canManageEventAdministrators:true},
    {id:assignmentId,name:"Assigned event",canManageEvent:true,canManageEventAdministrators:false},
    {id:"not-an-event",name:"Invalid ID",canManageEventAdministrators:true}
  ];
  assert.deepEqual(selectAdministratorManagementEvents(events),[events[0]]);
  assert.deepEqual(selectAdministratorManagementEvents(null),[]);
});

test("administrator client confines requests to validated event-scoped endpoints",async()=>{
  const calls=[];
  const client=createEventAdministratorClient(async(path,options)=>{
    calls.push({path,options});
    return {response:{ok:true},payload:{events:[{id:eventId,canManageEventAdministrators:true}],administrators:[],history:[],candidates:[]}};
  });
  assert.deepEqual(await client.listEvents(),[{id:eventId,canManageEventAdministrators:true}]);
  await client.administrators(eventId);
  await client.candidates(eventId," Jane Doe ");
  await client.appoint(eventId,{userId:"registered-player",role:"organiser",permissions:{manage_event:true}});
  await client.revoke(eventId,assignmentId,"Appointment ended");
  assert.deepEqual(calls.map(call=>call.path),[
    "/api/tournaments",
    `/api/tournaments/${eventId}/administrators`,
    `/api/tournaments/${eventId}/administrator-candidates?q=Jane%20Doe`,
    `/api/tournaments/${eventId}/assignments`,
    `/api/tournaments/${eventId}/assignments/${assignmentId}`
  ]);
  assert.equal(calls[3].options.method,"POST");
  assert.equal(JSON.parse(calls[3].options.body).userId,"registered-player");
  assert.deepEqual(JSON.parse(calls[4].options.body),{reason:"Appointment ended"});
  assert.doesNotMatch(JSON.stringify(calls),/password|email|token/i);
});

test("administrator client rejects invalid event IDs, roles and incomplete revocation reasons",async()=>{
  let requests=0;
  const client=createEventAdministratorClient(async()=>{requests++;return {response:{ok:true},payload:{}};});
  await assert.rejects(client.administrators("not-a-uuid"),/valid saved event/);
  await assert.rejects(client.candidates(eventId,"x"),/at least two characters/);
  await assert.rejects(client.appoint(eventId,{userId:"target",role:"super_admin",permissions:{}}),/event-scoped role/);
  await assert.rejects(client.revoke(eventId,assignmentId,"  "),/revocation reason/);
  assert.equal(requests,0,"Invalid authority inputs fail before any network request.");
});

test("the event panel is accessible, presents appointment history, and keeps preview disclosures accurate",async()=>{
  const html=await readFile(new URL("./events.html",import.meta.url),"utf8");
  const module=await readFile(new URL("./event-administrators.mjs",import.meta.url),"utf8");
  assert.match(html,/<section id="event-administrator-management"[^>]*hidden/);
  assert.match(html,/id="event-administrator-status"[^>]*role="status"[^>]*aria-live="polite"/);
  assert.match(html,/id="event-admin-current-list"/);
  assert.match(html,/id="event-admin-history"/);
  assert.match(html,/name="permission" value="manage_tables"/);
  assert.match(html,/Appointed administrators cannot appoint or revoke administrators/);
  assert.match(html,/The Flyer\/Tournament setup, entrants, draws and table allocation below stay in this page's memory/);
  assert.match(module,/selectAdministratorManagementEvents\(result\.events\)/);
  assert.match(module,/textContent\s*=/,"Untrusted account/event labels are rendered as text, not HTML.");
  assert.doesNotMatch(module,/innerHTML\s*=/);
});
