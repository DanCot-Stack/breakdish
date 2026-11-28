import test from "node:test";
import assert from "node:assert/strict";
import { createTournamentStore, DRAW_FORMATS, estimatePersistedDrawFixtureRows } from "./tournament-store.js";

const INTERNATIONAL_RULESET = { id: "international-eightball", version: "epa-v2d-2026-01" };

test("guest entrant capability is reported without enabling it by default", () => {
  const disabled = createTournamentStore({ async connect() { throw new Error("must not connect"); } }, {
    guestEventEntrantsEnabled: false
  });
  const enabled = createTournamentStore({ async connect() { throw new Error("must not connect"); } }, {
    guestEventEntrantsEnabled: true
  });
  assert.deepEqual(disabled.capabilities, { shadowFlyerModeAvailable: false, guestEventEntrantsAvailable: false });
  assert.deepEqual(enabled.capabilities, { shadowFlyerModeAvailable: false, guestEventEntrantsAvailable: true });
});

function mockDatabase(handler) {
  const calls=[];
  const client={
    async query(sql,values){
      calls.push({sql:String(sql),values});
      return handler(String(sql),values,calls);
    },
    release(){calls.push({sql:"RELEASE",values:[]});}
  };
  return {calls,database:{async connect(){return client;}}};
}

test("public event reads are read-only and return only the public event projection",async()=>{
  const {calls,database}=mockDatabase(async(sql)=>{
    if(sql==="SELECT e.*,") return {rows:[]};
    if(sql.includes("SELECT e.*")) return {rows:[{
      id:"event-1",name:"Published event",description:"Public description",event_kind:"tournament",competition_type:"singles",event_mode:"official",
      status:"draft",publication_status:"published",registration_status:"closed",starts_at:null,ends_at:null,
      registration_deadline:null,capacity:null,venue:null,rules_snapshot:{raceTo:3},can_manage_event:false
    }]};
    return {rows:[]};
  });
  const events=await createTournamentStore(database).listVisibleEvents();
  assert.equal(calls[0].sql,"BEGIN READ ONLY");
  const publicQuery=calls.find(({sql})=>sql.includes("SELECT e.*"));
  assert.ok(publicQuery,"A database query loads the event projection.");
  assert.match(publicQuery.sql,/publication_status='published'/,
    "Only explicitly published, non-cancelled events enter the anonymous public result.");
  assert.deepEqual(publicQuery.values,[null],"Anonymous reads do not acquire an actor identity.");
  assert.equal(calls.at(-2).sql,"COMMIT");
  assert.equal(calls.at(-1).sql,"RELEASE");
  assert.equal(events.length,1);
  assert.deepEqual(events[0],{
    id:"event-1",name:"Published event",description:"Public description",eventKind:"tournament",competitionType:"singles",eventMode:"official",
    lifecycleStatus:"draft",publicationStatus:"published",registrationStatus:"closed",startsAt:null,endsAt:null,
    registrationDeadline:null,capacity:null,venue:null,rulesSnapshot:{raceTo:3}
  });
  assert.doesNotMatch(JSON.stringify(events),/created_by|submitted_by|userId|password|email/i);
});

test("private event listing is scoped to the authenticated creator and does not expose owner IDs",async()=>{
  const ownerId="synthetic-event-owner";
  const {calls,database}=mockDatabase(async(sql)=>{
    if(sql.includes("SELECT e.*")) return {rows:[{
      id:"private-event-1",name:"Creator-only draft",description:null,event_kind:"flyer",competition_type:"singles",
      status:"draft",publication_status:"unpublished",registration_status:"closed",starts_at:null,ends_at:null,
      registration_deadline:null,capacity:null,venue:null,rules_snapshot:{raceTo:1},can_manage_event:true
    }]};
    return {rows:[]};
  });
  const events=await createTournamentStore(database).listVisibleEvents(ownerId);
  const query=calls.find(({sql})=>sql.includes("SELECT e.*"));
  assert.ok(query.sql.includes("e.created_by=$1"),"Private creator visibility is tied to the verified actor parameter.");
  assert.deepEqual(query.values,[ownerId]);
  assert.equal(events.length,1);
  assert.equal(events[0].canManageEvent,true);
  assert.equal(events[0].publicationStatus,"unpublished");
  assert.equal(events[0].registrationStatus,"closed");
  assert.doesNotMatch(JSON.stringify(events),/created_by|synthetic-event-owner|email|password/i);
});

test("entry-only event administrators can discover their event without receiving event-wide management capability",async()=>{
  const actor="entry-manager";
  const eventId="123e4567-e89b-42d3-a456-426614174092";
  const row={
    id:eventId,name:"Private Singles Flyer",description:null,event_kind:"flyer",competition_type:"singles",
    status:"draft",publication_status:"unpublished",registration_status:"closed",starts_at:null,ends_at:null,
    registration_deadline:null,capacity:32,venue:null,rules_snapshot:{},can_manage_event:false,
    can_manage_entries:true,can_manage_event_administrators:false
  };
  const listing=mockDatabase(async(sql)=>sql.includes("SELECT e.*")?{rows:[row]}:{rows:[]});
  const events=await createTournamentStore(listing.database).listVisibleEvents(actor);
  const listQuery=listing.calls.find(({sql})=>sql.includes("SELECT e.*"));
  assert.match(listQuery.sql,/breakdish_event_has_permission\(e\.id,\$1,'manage_entries'\)/);
  assert.equal(events[0].canManageEntries,true);
  assert.equal(events[0].canManageEvent,false);
  assert.doesNotMatch(JSON.stringify(events),/entry-manager|created_by/i);

  const detail=mockDatabase(async(sql)=>sql.includes("SELECT e.*")?{rows:[row]}:{rows:[]});
  const event=await createTournamentStore(detail.database).getEvent(actor,eventId);
  const detailQuery=detail.calls.find(({sql})=>sql.includes("SELECT e.*"));
  assert.match(detailQuery.sql,/breakdish_event_has_permission\(e\.id,\$2,'manage_entries'\)/);
  assert.equal(event.canManageEntries,true);
  assert.equal(event.canManageEvent,false);
});

test("publication-only event administrators receive publication capability without entry-management authority",async()=>{
  const actor="event-publisher";
  const eventId="123e4567-e89b-42d3-a456-426614174093";
  const row={id:eventId,name:"Published by delegate",event_kind:"flyer",competition_type:"singles",
    status:"draft",publication_status:"unpublished",registration_status:"closed",rules_snapshot:{},
    can_manage_event:false,can_manage_entries:false,can_manage_publication:true,can_manage_event_administrators:false};
  const listing=mockDatabase(async(sql)=>sql.includes("SELECT e.*")?{rows:[row]}:{rows:[]});
  const events=await createTournamentStore(listing.database).listVisibleEvents(actor);
  const listQuery=listing.calls.find(({sql})=>sql.includes("SELECT e.*"));
  assert.match(listQuery.sql,/breakdish_event_has_permission\(e\.id,\$1,'manage_publication'\)/);
  assert.equal(events[0].canManagePublication,true);
  assert.equal(events[0].canManageEntries,false);
  assert.equal(events[0].canManageEvent,false);
});

test("draw-only event administrators receive draw capability without event-wide or entry-management authority",async()=>{
  const actor="draw-manager";
  const eventId="123e4567-e89b-42d3-a456-426614174094";
  const row={id:eventId,name:"Private draw event",event_kind:"flyer",competition_type:"singles",
    status:"draft",publication_status:"unpublished",registration_status:"closed",rules_snapshot:{},
    can_manage_event:false,can_manage_entries:false,can_manage_draw:true,can_manage_publication:false,
    can_manage_event_administrators:false};
  const listing=mockDatabase(async(sql)=>sql.includes("SELECT e.*")?{rows:[row]}:{rows:[]});
  const events=await createTournamentStore(listing.database).listVisibleEvents(actor);
  const listQuery=listing.calls.find(({sql})=>sql.includes("SELECT e.*"));
  assert.match(listQuery.sql,/breakdish_event_has_permission\(e\.id,\$1,'manage_draw'\)/);
  assert.equal(events[0].canManageDraw,true);
  assert.equal(events[0].canManageEntries,false);
  assert.equal(events[0].canManageEvent,false);

  const detail=mockDatabase(async(sql)=>sql.includes("SELECT e.*")?{rows:[row]}:{rows:[]});
  const event=await createTournamentStore(detail.database).getEvent(actor,eventId);
  const detailQuery=detail.calls.find(({sql})=>sql.includes("SELECT e.*"));
  assert.match(detailQuery.sql,/breakdish_event_has_permission\(e\.id,\$2,'manage_draw'\)/);
  assert.equal(event.canManageDraw,true);
  assert.equal(event.canManageEntries,false);
  assert.equal(event.canManageEvent,false);
});

test("table-only event administrators receive table capability without unrelated event authority",async()=>{
  const actor="table-manager";
  const eventId="123e4567-e89b-42d3-a456-426614174093";
  const row={
    id:eventId,name:"Private Flyer",description:null,event_kind:"flyer",competition_type:"singles",
    status:"active",publication_status:"unpublished",registration_status:"closed",starts_at:null,ends_at:null,
    registration_deadline:null,capacity:32,venue:null,rules_snapshot:{},can_manage_event:false,
    can_manage_entries:false,can_manage_draw:false,can_manage_tables:true,can_manage_publication:false,
    can_manage_event_administrators:false
  };
  const listing=mockDatabase(async(sql)=>sql.includes("SELECT e.*")?{rows:[row]}:{rows:[]});
  const events=await createTournamentStore(listing.database).listVisibleEvents(actor);
  const listQuery=listing.calls.find(({sql})=>sql.includes("SELECT e.*"));
  assert.match(listQuery.sql,/breakdish_event_has_permission\(e\.id,\$1,'manage_tables'\)/);
  assert.equal(events[0].canManageTables,true);
  assert.equal(events[0].canManageEvent,false);
  assert.equal(events[0].canManageEntries,false);
  assert.equal(events[0].canManageDraw,false);

  const detail=mockDatabase(async(sql)=>sql.includes("SELECT e.*")?{rows:[row]}:{rows:[]});
  const event=await createTournamentStore(detail.database).getEvent(actor,eventId);
  const detailQuery=detail.calls.find(({sql})=>sql.includes("SELECT e.*"));
  assert.match(detailQuery.sql,/breakdish_event_has_permission\(e\.id,\$2,'manage_tables'\)/);
  assert.equal(event.canManageTables,true);
  assert.equal(event.canManageEvent,false);
});

test("guest Flyer entrant creation is event-scoped, pending, auditable, and creates no account identity",async()=>{
  const actor="flyer-entry-manager";
  const eventId="123e4567-e89b-42d3-a456-426614174111";
  const entryId="123e4567-e89b-42d3-a456-426614174112";
  const {calls,database}=mockDatabase(async(sql,values)=>{
    if(sql.includes("SELECT * FROM tournament_events")) return {rows:[{
      id:eventId,event_kind:"flyer",competition_type:"singles",status:"draft",registration_status:"closed",capacity:16
    }]};
    if(sql.includes("breakdish_event_has_permission")) return {rows:[{permitted:true}]};
    if(sql.includes("SELECT 1 FROM tournament_event_draws")) return {rows:[]};
    if(sql.includes("SELECT count(*)::integer AS count FROM competition_entries")) return {rows:[{count:0}]};
    if(sql.includes("INSERT INTO competition_entries")) return {rows:[{
      id:entryId,tournament_event_id:eventId,event_entry_type:"singles",status:"pending",entry_label:null,
      event_team_id:null,created_at:"2026-11-26T12:00:00Z",event_entrant_identity_kind:"guest",guest_display_name:"Guest Player"
    }]};
    return {rows:[],rowCount:1};
  });
  const entry=await createTournamentStore(database,{guestEventEntrantsEnabled:true}).addGuestEventEntrant(actor,eventId,{displayName:" Guest Player "});
  assert.equal(entry.identityKind,"guest");
  assert.equal(entry.guestDisplayName,"Guest Player");
  assert.deepEqual(entry.participants,[]);
  const insert=calls.find(({sql})=>sql.includes("INSERT INTO competition_entries"));
  assert.match(insert.sql,/event_entrant_identity_kind,guest_display_name,guest_recording_provenance,created_by/);
  assert.deepEqual(insert.values,[eventId,"Guest Player",actor]);
  assert.equal(calls.some(({sql})=>/INSERT INTO (?:"?user"?|player_profiles|competition_entry_participants)/i.test(sql)),false);
  assert.ok(calls.some(({sql,values})=>sql.includes("breakdish.guest_entry_action_reason")&&values[0].includes("Guest entrant added")));
  assert.equal(calls.some(({sql})=>sql.includes("INSERT INTO tournament_event_guest_entry_events")),false,
    "The narrowly privileged database writer owns append-only guest audit insertion.");
  assert.ok(calls.some(({sql,values})=>sql.includes("breakdish_event_has_permission")&&values[2]==="manage_entries"));
});

test("guest Flyer entrants fail closed until their additive schema is accepted",async()=>{
  const store=createTournamentStore({async connect(){throw new Error("must not connect");}});
  await assert.rejects(store.addGuestEventEntrant("actor","123e4567-e89b-42d3-a456-426614174111",{displayName:"Guest"}),
    (error)=>error.status===503&&/schema has passed acceptance/.test(error.message));
});

test("guest Flyer entrant creation rejects non-Singles events before inserting a row",async()=>{
  const {calls,database}=mockDatabase(async(sql)=>sql.includes("SELECT * FROM tournament_events")
    ?{rows:[{event_kind:"flyer",competition_type:"doubles",status:"draft",registration_status:"closed"}]}
    :sql.includes("breakdish_event_has_permission")?{rows:[{permitted:true}]}:{rows:[]});
  await assert.rejects(createTournamentStore(database,{guestEventEntrantsEnabled:true})
    .addGuestEventEntrant("manager","123e4567-e89b-42d3-a456-426614174111",{displayName:"Guest"}),
    (error)=>error.status===409&&/unstarted Singles Flyer/.test(error.message));
  assert.equal(calls.some(({sql})=>sql.includes("INSERT INTO competition_entries")),false);
});

test("guest Flyer approval uses the organizer identity and does not require or create registered participants",async()=>{
  const eventId="123e4567-e89b-42d3-a456-426614174111",entryId="123e4567-e89b-42d3-a456-426614174112";
  const {calls,database}=mockDatabase(async(sql)=>{
    if(sql.includes("SELECT * FROM tournament_events")) return {rows:[{event_kind:"flyer",competition_type:"singles",status:"draft",capacity:16}]};
    if(sql.includes("breakdish_event_has_permission")) return {rows:[{permitted:true}]};
    if(sql.includes("SELECT * FROM competition_entries")) return {rows:[{
      id:entryId,event_entry_type:"singles",event_entrant_identity_kind:"guest",guest_display_name:"Visiting Player",status:"pending"
    }]};
    if(sql.includes("SELECT 1 FROM competition_entry_participants")) return {rows:[]};
    if(sql.includes("SELECT count(*)::integer AS count")) return {rows:[{count:1}]};
    if(sql.includes("UPDATE competition_entries SET status")) return {rows:[{id:entryId,status:"approved"}]};
    return {rows:[],rowCount:1};
  });
  const result=await createTournamentStore(database,{guestEventEntrantsEnabled:true})
    .reviewEntry("manager",eventId,entryId,"approved","Guest entrant approved for the free Flyer.");
  assert.deepEqual(result,{id:entryId,status:"approved"});
  assert.equal(calls.some(({sql})=>/INSERT INTO competition_entry_participants/.test(sql)),false);
  assert.ok(calls.some(({sql})=>sql.includes("tournament_event_audit")&&sql.includes("entry_reviewed")));
});

test("guest name correction requires a reason, freezes after the draw, and appends an audit event",async()=>{
  const eventId="123e4567-e89b-42d3-a456-426614174111",entryId="123e4567-e89b-42d3-a456-426614174112";
  const {calls,database}=mockDatabase(async(sql)=>{
    if(sql.includes("SELECT * FROM tournament_events")) return {rows:[{status:"draft"}]};
    if(sql.includes("breakdish_event_has_permission")) return {rows:[{permitted:true}]};
    if(sql.includes("SELECT id,event_entrant_identity_kind,guest_display_name,status")) return {rows:[{
      id:entryId,event_entrant_identity_kind:"guest",guest_display_name:"Old Name",status:"approved"
    }]};
    if(sql.includes("SELECT 1 FROM tournament_event_draw_entries")) return {rows:[]};
    if(sql.includes("SELECT 1 FROM tournament_event_draw_fixtures")) return {rows:[]};
    if(sql.includes("UPDATE competition_entries SET guest_display_name")) return {rows:[{
      id:entryId,tournament_event_id:eventId,event_entry_type:"singles",status:"approved",entry_label:null,
      event_team_id:null,created_at:"2026-11-26T12:00:00Z",event_entrant_identity_kind:"guest",guest_display_name:"Corrected Name"
    }]};
    return {rows:[],rowCount:1};
  });
  const result=await createTournamentStore(database,{guestEventEntrantsEnabled:true})
    .updateGuestEventEntrant("manager",eventId,entryId,{displayName:"Corrected Name",reason:"Correcting the organizer's recorded spelling."});
  assert.equal(result.identityKind,"guest");
  assert.equal(result.guestDisplayName,"Corrected Name");
  assert.ok(calls.some(({sql,values})=>sql.includes("breakdish.guest_entry_correction_reason")&&values[0].includes("Correcting the organizer")));
  assert.ok(calls.some(({sql,values})=>sql.includes("breakdish.guest_entry_action_reason")&&values[0].includes("Correcting the organizer")));
  assert.equal(calls.some(({sql})=>sql.includes("INSERT INTO tournament_event_guest_entry_events")),false);
  assert.ok(calls.some(({sql})=>sql.includes("tournament_event_audit")));

  const drawn=mockDatabase(async(sql)=>{
    if(sql.includes("SELECT * FROM tournament_events")) return {rows:[{status:"registration_open"}]};
    if(sql.includes("breakdish_event_has_permission")) return {rows:[{permitted:true}]};
    if(sql.includes("SELECT id,event_entrant_identity_kind,guest_display_name,status")) return {rows:[{
      id:entryId,event_entrant_identity_kind:"guest",guest_display_name:"Old Name",status:"approved"
    }]};
    if(sql.includes("SELECT 1 FROM tournament_event_draw_entries")) return {rows:[{one:1}]};
    return {rows:[]};
  });
  await assert.rejects(createTournamentStore(drawn.database,{guestEventEntrantsEnabled:true})
    .updateGuestEventEntrant("manager",eventId,entryId,{displayName:"Changed",reason:"A sufficiently long correction reason."}),
    (error)=>error.status===409&&/no longer be changed/.test(error.message));
  assert.equal(drawn.calls.some(({sql})=>sql.includes("UPDATE competition_entries")),false);
});

test("guest withdrawal is reasoned, retained as a status transition, and not deleted",async()=>{
  const eventId="123e4567-e89b-42d3-a456-426614174111",entryId="123e4567-e89b-42d3-a456-426614174112";
  const {calls,database}=mockDatabase(async(sql)=>{
    if(sql.includes("SELECT * FROM tournament_events")) return {rows:[{status:"draft"}]};
    if(sql.includes("breakdish_event_has_permission")) return {rows:[{permitted:true}]};
    if(sql.includes("SELECT id,event_entrant_identity_kind,guest_display_name,status")) return {rows:[{
      id:entryId,event_entrant_identity_kind:"guest",guest_display_name:"Guest",status:"pending"
    }]};
    if(sql.includes("SELECT 1 FROM tournament_event_draw_entries")||sql.includes("SELECT 1 FROM tournament_event_draw_fixtures")) return {rows:[]};
    if(sql.includes("UPDATE competition_entries SET status='withdrawn'")) return {rows:[{id:entryId,status:"withdrawn"}]};
    return {rows:[],rowCount:1};
  });
  const result=await createTournamentStore(database,{guestEventEntrantsEnabled:true})
    .withdrawGuestEventEntrant("manager",eventId,entryId,"Guest withdrew before draw publication.");
  assert.deepEqual(result,{id:entryId,status:"withdrawn"});
  assert.equal(calls.some(({sql})=>/\bDELETE\b/i.test(sql)),false);
  assert.ok(calls.some(({sql,values})=>sql.includes("breakdish.guest_entry_action_reason")&&values[0].includes("Guest withdrew")));
  assert.equal(calls.some(({sql})=>sql.includes("INSERT INTO tournament_event_guest_entry_events")),false);
});

test("text-labeled venue inventory is disabled until the reviewed additive schema is accepted",async()=>{
  const store=createTournamentStore({async connect(){throw new Error("must not connect");}});
  await assert.rejects(store.addVenueTable("super-admin","123e4567-e89b-42d3-a456-426614174113",{
    tableLabel:"Table A",reason:"Register a newly identified physical pool table."
  }),(error)=>error.status===503&&/schema has passed acceptance/.test(error.message));
});

test("single-table venue mode requires exactly one active physical table",async()=>{
  const {calls,database}=mockDatabase(async(sql)=>{
    if(sql.includes("platform_roles")) return {rows:[{role:"super_admin"}]};
    if(sql.includes("SELECT mode FROM venue_table_inventory_settings")) return {rows:[{mode:"multi_table"}]};
    if(sql.includes("count(*)::int AS count FROM venue_tables")) return {rows:[{count:2}]};
    return {rows:[]};
  });
  await assert.rejects(createTournamentStore(database,{textPhysicalTableIdentitiesEnabled:true})
    .setVenueTableInventoryMode("admin","123e4567-e89b-42d3-a456-426614174113","single_table","Venue has a single physical table."),
    (error)=>error.status===409&&/exactly one active/.test(error.message));
  assert.equal(calls.some(({sql})=>sql.includes("UPDATE venues SET table_inventory_mode")),false);
});

test("text table registration retains canonical label identity and serializes single-table mode",async()=>{
  const venueId="123e4567-e89b-42d3-a456-426614174113",actor="super-admin";
  const {calls,database}=mockDatabase(async(sql)=>{
    if(sql.includes("platform_roles")) return {rows:[{one:1}]};
    if(sql.includes("SELECT mode FROM venue_table_inventory_settings")) return {rows:[{mode:"multi_table"}]};
    if(sql.includes("INSERT INTO venue_tables")) return {rows:[{
      id:"table-uuid-1",venue_id:venueId,table_number:null,table_label:"Table A",active:true
    }]};
    return {rows:[],rowCount:1};
  });
  const table=await createTournamentStore(database,{textPhysicalTableIdentitiesEnabled:true})
    .addVenueTable(actor,venueId,{tableLabel:" Table   A ",reason:"Register the first named pool table."});
  assert.equal(table.table_label,"Table A");
  const insert=calls.find(({sql})=>sql.includes("INSERT INTO venue_tables"));
  assert.match(insert.sql,/table_label_normalized/);
  assert.deepEqual(insert.values,[venueId,"Table A","table a",null,actor]);
});

test("changing a venue to single-table mode is explicit and leaves append-only audit writing to the database",async()=>{
  const venueId="123e4567-e89b-42d3-a456-426614174113";
  const {calls,database}=mockDatabase(async(sql)=>{
    if(sql.includes("platform_roles")) return {rows:[{one:1}]};
    if(sql.includes("SELECT mode FROM venue_table_inventory_settings")) return {rows:[{mode:"multi_table"}]};
    if(sql.includes("count(*)::int AS count FROM venue_tables")) return {rows:[{count:1}]};
    if(sql.includes("UPDATE venue_table_inventory_settings")) return {rows:[{venue_id:venueId,mode:"single_table"}]};
    return {rows:[],rowCount:1};
  });
  const result=await createTournamentStore(database,{textPhysicalTableIdentitiesEnabled:true})
    .setVenueTableInventoryMode("admin",venueId,"single_table","Venue has one playable table.");
  assert.equal(result.mode,"single_table");
  assert.ok(calls.some(({sql,values})=>sql.includes("breakdish.venue_table_reason")&&values[0]==="Venue has one playable table."));
  assert.equal(calls.some(({sql})=>sql.includes("INSERT INTO venue_table_inventory_mode_events")),false);
  assert.equal(calls.some(({sql})=>sql.includes("UPDATE venues")),false);
});

test("venue coordinates require a Super Admin, exact verified postcode, explicit public confirmation and OS transform", async () => {
  const venueId = "123e4567-e89b-42d3-a456-426614174003";
  const { calls, database } = mockDatabase(async (sql, values) => {
    if (sql.includes("FROM platform_roles")) return { rows: [{ one: 1 }] };
    if (sql.includes("SELECT postcode,verification_status FROM venues")) {
      return { rows: [{ postcode: "LS1 1AA", verification_status: "verified" }] };
    }
    if (sql.includes("INSERT INTO venue_location_verification_events")) return { rows: [{
      id: "1", venue_id: values[0], status: values[1], source: values[2] ?? "ordnance_survey_code_point_open_gb",
      source_version: values[2] === "ordnance_survey_code_point_open_gb" ? values[3] : values[2],
      source_postcode: "LS1 1AA", grid_easting: 430000, grid_northing: 433000,
      latitude: 53.8, longitude: -1.55, coordinate_transform: "OSTN15/OSGM15", occurred_at: "2026-10-30T10:00:00Z"
    }] };
    return { rows: [] };
  });
  const details = {
    status: "verified", sourceVersion: "2026-Q3", sourcePostcode: "LS1 1AA",
    gridEasting: 430000, gridNorthing: 433000, latitude: 53.8, longitude: -1.55,
    coordinateTransform: "OSTN15/OSGM15", publicAddressConfirmed: true, reason: "Checked public venue listing"
  };
  const location = await createTournamentStore(database).recordVenueLocation("verified-admin", venueId, details);
  const insert = calls.find(({ sql }) => sql.includes("INSERT INTO venue_location_verification_events"));
  assert.ok(insert);
  assert.match(insert.sql, /ordnance_survey_code_point_open_gb/);
  assert.deepEqual(insert.values, [venueId,"verified","2026-Q3","LS1 1AA",430000,433000,53.8,-1.55,"OSTN15/OSGM15",true,"verified-admin","Checked public venue listing"]);
  assert.equal(location.coordinateTransform, "OSTN15/OSGM15");
  assert.equal(calls.some(({ sql }) => sql === "SELECT set_config('breakdish.actor_user_id',$1,true)"), true);
});

test("venue location verification rejects Northern Ireland source postcodes and mismatched public venue postcodes", async () => {
  let connects = 0;
  const store = createTournamentStore({ async connect() { connects++; throw new Error("must not connect"); } });
  await assert.rejects(store.recordVenueLocation("admin", "123e4567-e89b-42d3-a456-426614174003", {
    status: "verified", sourceVersion: "2026-Q3", sourcePostcode: "BT1 1AA", publicAddressConfirmed: true,
    gridEasting: 1, gridNorthing: 1, latitude: 54, longitude: -6, coordinateTransform: "OSTN15/OSGM15", reason: "checked"
  }), error => error.status === 400);
  assert.equal(connects, 0);
  const { calls, database } = mockDatabase(async sql => {
    if (sql.includes("FROM platform_roles")) return { rows: [{ one: 1 }] };
    if (sql.includes("SELECT postcode,verification_status FROM venues")) return { rows: [{ postcode: "LS1 1AA", verification_status: "verified" }] };
    return { rows: [] };
  });
  await assert.rejects(createTournamentStore(database).recordVenueLocation("admin", "123e4567-e89b-42d3-a456-426614174003", {
    status: "verified", sourceVersion: "2026-Q3", sourcePostcode: "LS2 2BB", publicAddressConfirmed: true,
    gridEasting: 430000, gridNorthing: 433000, latitude: 53.8, longitude: -1.55,
    coordinateTransform: "OSTN15/OSGM15", reason: "checked"
  }), error => error.status === 400);
  assert.equal(calls.some(({ sql }) => sql.includes("INSERT INTO venue_location_verification_events")), false);
});

test("an unrelated signed-in actor receives the private-entry 403 after successful scoped reads",async()=>{
  const actor="platform-admin-without-event-assignment";
  const eventId="123e4567-e89b-42d3-a456-426614174099";
  const {database,calls}=mockDatabase(async(sql)=>{
    if(sql.includes("SELECT * FROM tournament_events")) return {rows:[{
      id:eventId,publication_status:"published",registration_status:"open",status:"draft"
    }]};
    if(sql.includes("breakdish_event_has_permission")) return {rows:[{allowed:false}]};
    if(sql.includes("SELECT ce.id,ce.tournament_event_id")) return {rows:[]};
    if(sql.includes("SELECT 1 FROM competition_entry_participants WHERE tournament_event_id")) return {rows:[]};
    return {rows:[]};
  });

  await assert.rejects(
    createTournamentStore(database).listEntries(actor,eventId),
    error=>error.status===403&&error.message==="You cannot view private entries for this event."
  );
  assert.equal(calls[0].sql,"BEGIN READ ONLY");
  assert.deepEqual(calls.find(({sql})=>sql.includes("set_config('breakdish.actor_user_id'")).values,[actor]);
  assert.ok(calls.some(({sql})=>sql.includes("breakdish_event_has_permission")));
  assert.ok(calls.some(({sql})=>sql.includes("SELECT ce.id,ce.tournament_event_id")));
  const participantScopeQuery=calls.find(({sql})=>sql.includes("SELECT 1 FROM competition_entry_participants WHERE tournament_event_id"));
  assert.ok(participantScopeQuery,"The private denial follows the participant-scoped fallback query.");
  assert.match(participantScopeQuery.sql,/FROM tournament_event_teams t JOIN tournament_event_team_members tm ON tm\.event_team_id=t\.id WHERE t\.event_id=\$1 AND tm\.user_id=\$2/);
  assert.ok(!calls.some(({sql})=>sql.includes("platform_roles")),"Global platform roles do not grant private event-entry access.");
  assert.ok(calls.some(({sql})=>sql==="ROLLBACK"));
});

test("event-scoped entry managers receive registered display names without email fields",async()=>{
  const actor="event-owner";
  const eventId="123e4567-e89b-42d3-a456-426614174090";
  const entryId="123e4567-e89b-42d3-a456-426614174091";
  const {database,calls}=mockDatabase(async(sql)=>{
    if(sql.includes("SELECT * FROM tournament_events")) return {rows:[{
      id:eventId,publication_status:"published",registration_status:"open",status:"draft"
    }]};
    if(sql.includes("breakdish_event_has_permission")) return {rows:[{allowed:true}]};
    if(sql.includes("SELECT ce.id,ce.tournament_event_id")) return {rows:[{
      id:entryId,tournament_event_id:eventId,event_entry_type:"singles",status:"pending",entry_label:null,
      event_team_id:null,created_at:"2026-11-21T12:00:00.000Z",
      participants:[{userId:"registered-player",displayName:"Registered Player",confirmationStatus:"confirmed"}]
    }]};
    return {rows:[]};
  });
  const entries=await createTournamentStore(database).listEntries(actor,eventId);
  const query=calls.find(({sql})=>sql.includes("SELECT ce.id,ce.tournament_event_id"));
  assert.ok(query.sql.includes('LEFT JOIN "user" u ON u.id=ep.user_id'));
  assert.ok(query.sql.includes("LEFT JOIN player_profiles pp ON pp.user_id=ep.user_id"));
  assert.ok(query.sql.includes("'displayName',coalesce(pp.display_name,u.name,'Registered player')"));
  assert.deepEqual(query.values,[eventId,true,actor]);
  assert.deepEqual(entries[0].participants,[{
    userId:"registered-player",displayName:"Registered Player",confirmationStatus:"confirmed"
  }]);
  assert.doesNotMatch(JSON.stringify(entries),/email|password/i);
  assert.equal(calls[0].sql,"BEGIN READ ONLY");
});

test("opt-in private entry-list diagnostics identify the failing read without exposing query or account data",async()=>{
  const actor="private-player-id";
  const eventId="123e4567-e89b-42d3-a456-426614174099";
  const priorNodeEnv=process.env.NODE_ENV;
  const priorDiagnostics=process.env.BREAKDISH_TOURNAMENT_ENTRY_DIAGNOSTICS;
  process.env.NODE_ENV="test";
  process.env.BREAKDISH_TOURNAMENT_ENTRY_DIAGNOSTICS="1";
  const diagnostics=[];
  const failure=Object.assign(new Error("private SQL, row and credential details"),{code:"42501"});
  const {database,calls}=mockDatabase(async(sql)=>{
    if(sql.includes("SELECT * FROM tournament_events")) return {rows:[{
      id:eventId,publication_status:"published",registration_status:"open",status:"draft"
    }]};
    if(sql.includes("breakdish_event_has_permission")) return {rows:[{allowed:false}]};
    if(sql.includes("SELECT ce.id,ce.tournament_event_id")) return {rows:[]};
    if(sql.includes("SELECT 1 FROM competition_entry_participants WHERE tournament_event_id")) throw failure;
    return {rows:[]};
  });
  try {
    await assert.rejects(
      createTournamentStore(database,{diagnosticLogger:(line)=>diagnostics.push(line)}).listEntries(actor,eventId),
      (error)=>error===failure
    );
    assert.deepEqual(JSON.parse(diagnostics[0]),{
      event:"tournament-private-entry-list-failed",
      stage:"participant-scope-check",
      category:"permission-denied",
      sqlState:"42501"
    });
    assert.equal(diagnostics.length,1);
    assert.ok(calls.some(({sql})=>sql==="ROLLBACK"));
    assert.ok(!calls.some(({sql})=>sql==="COMMIT"));
    assert.doesNotMatch(diagnostics[0],/private SQL|row and credential|private-player-id|123e4567/);
  } finally {
    if(priorNodeEnv===undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV=priorNodeEnv;
    if(priorDiagnostics===undefined) delete process.env.BREAKDISH_TOURNAMENT_ENTRY_DIAGNOSTICS;
    else process.env.BREAKDISH_TOURNAMENT_ENTRY_DIAGNOSTICS=priorDiagnostics;
  }
});

test("public event diagnostics distinguish a connection failure before query without exposing its message",async()=>{
  const diagnostics=[];
  const failure=Object.assign(new Error("private host and credential details"),{code:"CONNECTION_SECRET"});
  const store=createTournamentStore({async connect(){throw failure;}},{diagnosticLogger:(entry)=>diagnostics.push(entry)});
  await assert.rejects(store.listVisibleEvents(),(error)=>error===failure);
  assert.equal(diagnostics.length,1);
  assert.deepEqual(JSON.parse(diagnostics[0]),{
    event:"tournament-public-event-list-failed",stage:"database-connect",category:"unexpected",sqlState:null
  });
  assert.doesNotMatch(diagnostics[0],/private host|credential|CONNECTION_SECRET/);
});

test("authorised Singles registration keeps actor context through entry history and participant audit",async()=>{
  const actor="verified-player";
  const eventId="123e4567-e89b-42d3-a456-426614174010";
  const entryId="123e4567-e89b-42d3-a456-426614174011";
  const priorNodeEnv=process.env.NODE_ENV;
  const priorDiagnostics=process.env.BREAKDISH_TOURNAMENT_ENTRY_DIAGNOSTICS;
  delete process.env.BREAKDISH_TOURNAMENT_ENTRY_DIAGNOSTICS;
  process.env.NODE_ENV="test";
  const diagnostics=[];
  const {database,calls}=mockDatabase(async(sql)=>{
    if(sql.includes("SELECT * FROM tournament_events")) return {rows:[{
      id:eventId,publication_status:"published",registration_status:"open",status:"draft",
      registration_deadline:null,capacity:2,competition_type:"singles"
    }]};
    if(sql.includes("SELECT count(*)::integer AS count FROM competition_entries")) return {rows:[{count:0}]};
    if(sql.includes("INSERT INTO competition_entries")) return {rows:[{
      id:entryId,tournament_event_id:eventId,event_entry_type:"singles",status:"pending",
      entry_label:null,event_team_id:null,created_at:new Date("2026-10-27T12:00:00Z")
    }]};
    if(sql.includes("INSERT INTO competition_entry_participants")) return {rows:[]};
    if(sql.includes("SELECT ep.user_id AS")) return {rows:[{userId:actor,displayName:"Test Player"}]};
    return {rows:[]};
  });
  try {
    const entry=await createTournamentStore(database,{diagnosticLogger:(line)=>diagnostics.push(line)})
      .registerEntry(actor,eventId,{type:"singles"});
    const actorContext=calls.find(({sql})=>sql.includes("set_config('breakdish.actor_user_id'"));
    const entryInsert=calls.find(({sql})=>sql.includes("INSERT INTO competition_entries"));
    const participantInsert=calls.find(({sql})=>sql.includes("INSERT INTO competition_entry_participants"));
    assert.deepEqual(actorContext.values,[actor]);
    assert.equal(entryInsert.values[5],actor,"The created_by value comes from the authenticated store actor.");
    assert.deepEqual(participantInsert.values,[entryId,actor,actor,eventId,"confirmed",actor]);
    assert.equal(entry.status,"pending");
    assert.equal(entry.participants.length,1);
    assert.equal(calls.filter(({sql})=>sql==="COMMIT").length,1);
    assert.equal(calls.at(-1).sql,"RELEASE");
    assert.deepEqual(diagnostics,[],"Opt-in database diagnostics stay disabled by default.");
  } finally {
    if(priorNodeEnv===undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV=priorNodeEnv;
    if(priorDiagnostics===undefined) delete process.env.BREAKDISH_TOURNAMENT_ENTRY_DIAGNOSTICS;
    else process.env.BREAKDISH_TOURNAMENT_ENTRY_DIAGNOSTICS=priorDiagnostics;
  }
});

test("a free event entry can be approved directly from pending without a payment-confirmation transition",async()=>{
  const actor="event-entry-manager";
  const eventId="123e4567-e89b-42d3-a456-426614174020";
  const entryId="123e4567-e89b-42d3-a456-426614174021";
  const {database,calls}=mockDatabase(async(sql)=>{
    if(sql.includes("SELECT * FROM tournament_events")) return {rows:[{
      id:eventId,created_by:"event-owner",capacity:32,publication_status:"published",registration_status:"closed"
    }]};
    if(sql.includes("breakdish_event_has_permission")) return {rows:[{permitted:true}]};
    if(sql.includes("SELECT * FROM competition_entries")) return {rows:[{
      id:entryId,tournament_event_id:eventId,event_entry_type:"singles",status:"pending"
    }]};
    if(sql.includes("SELECT confirmation_status FROM competition_entry_participants")) {
      return {rows:[{confirmation_status:"confirmed"}],rowCount:1};
    }
    if(sql.includes("SELECT count(*)::integer AS count FROM competition_entries")) return {rows:[{count:0}]};
    if(sql.includes("UPDATE competition_entries SET status=")) return {rows:[{id:entryId,status:"approved"}]};
    return {rows:[]};
  });

  const result=await createTournamentStore(database).reviewEntry(actor,eventId,entryId,"approved","Free event entry approved");
  const statusUpdate=calls.find(({sql})=>sql.includes("UPDATE competition_entries SET status="));
  assert.deepEqual(result,{id:entryId,status:"approved"});
  assert.equal(statusUpdate.values[2],"approved");
  assert.ok(calls.some(({sql,values})=>sql.includes("INSERT INTO tournament_event_audit") && values.includes("Free event entry approved")),
    "The no-payment approval remains event-audited.");
  assert.ok(!calls.some(({sql,values})=>sql.includes("UPDATE competition_entries SET status=") && values?.includes("payment_confirmed")),
    "Approval does not require or create a payment-confirmed state.");
  assert.equal(calls.filter(({sql})=>sql==="COMMIT").length,1);
});

test("opt-in entry diagnostics identify a safe failing stage and SQLSTATE without exposing error details",async()=>{
  const actor="verified-player";
  const eventId="123e4567-e89b-42d3-a456-426614174010";
  const priorNodeEnv=process.env.NODE_ENV;
  const priorDiagnostics=process.env.BREAKDISH_TOURNAMENT_ENTRY_DIAGNOSTICS;
  process.env.NODE_ENV="test";
  process.env.BREAKDISH_TOURNAMENT_ENTRY_DIAGNOSTICS="1";
  const diagnostics=[];
  const failure=Object.assign(new Error("private SQL, row, connection and credential details"),{code:"42501"});
  const {database,calls}=mockDatabase(async(sql)=>{
    if(sql.includes("SELECT * FROM tournament_events")) return {rows:[{
      id:eventId,publication_status:"published",registration_status:"open",status:"draft",
      registration_deadline:null,capacity:2,competition_type:"singles"
    }]};
    if(sql.includes("SELECT count(*)::integer AS count FROM competition_entries")) return {rows:[{count:0}]};
    if(sql.includes("INSERT INTO competition_entries")) throw failure;
    return {rows:[]};
  });
  try {
    await assert.rejects(
      createTournamentStore(database,{diagnosticLogger:(line)=>diagnostics.push(line)})
        .registerEntry(actor,eventId,{type:"singles"}),
      (error)=>error===failure
    );
    assert.deepEqual(JSON.parse(diagnostics[0]),{
      event:"tournament-entry-registration-failed",
      stage:"entry-insert-and-status-history",
      category:"permission-denied",
      sqlState:"42501"
    });
    assert.equal(diagnostics.length,1);
    assert.ok(calls.some(({sql})=>sql==="ROLLBACK"));
    assert.ok(!calls.some(({sql})=>sql==="COMMIT"));
    assert.ok(!calls.some(({sql})=>sql.includes("INSERT INTO competition_entry_participants")));
    assert.doesNotMatch(diagnostics[0],/private SQL|row, connection|credential|verified-player|123e4567/);
  } finally {
    if(priorNodeEnv===undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV=priorNodeEnv;
    if(priorDiagnostics===undefined) delete process.env.BREAKDISH_TOURNAMENT_ENTRY_DIAGNOSTICS;
    else process.env.BREAKDISH_TOURNAMENT_ENTRY_DIAGNOSTICS=priorDiagnostics;
  }
});

test("authenticated event creation derives immutable creator authority from the transaction actor",async()=>{
  const eventId="123e4567-e89b-42d3-a456-426614174007";
  const {database,calls}=mockDatabase(async(sql)=>{
    if(sql.includes("INSERT INTO tournament_events")) return {rows:[{
      id:eventId,name:"Private local event",event_kind:"flyer",competition_type:"singles",
      status:"draft",publication_status:"unpublished",registration_status:"closed",rules_snapshot:{ruleset:INTERNATIONAL_RULESET}
    }]};
    return {rows:[]};
  });
  const event=await createTournamentStore(database).createEvent("ordinary-player",{
    name:"Private local event",eventKind:"flyer",competitionType:"singles",rulesSnapshot:{ruleset:INTERNATIONAL_RULESET}
  });
  const actorContextIndex=calls.findIndex(({sql})=>sql.includes("set_config('breakdish.actor_user_id'"));
  const insertIndex=calls.findIndex(({sql})=>sql.includes("INSERT INTO tournament_events"));
  assert.deepEqual(calls[actorContextIndex].values,["ordinary-player"]);
  assert.ok(actorContextIndex<insertIndex,"The event insert runs only after setting the authenticated transaction actor.");
  assert.equal(calls.some(({sql})=>sql.includes("INSERT INTO tournament_event_assignments")),false,
    "The creator receives database-derived authority through immutable created_by, not a forged access assignment.");
  assert.equal(calls.some(({sql})=>sql.includes("platform_roles")),false,
    "Routine event creation does not depend on Super Admin status.");
  assert.equal(calls.at(-2).sql,"COMMIT");
  assert.equal(event.canManageEvent,true);
  assert.equal(event.id,eventId);
});

test("event creation requires explicit kind and competition type before connecting",async()=>{
  let connections=0;
  const store=createTournamentStore({async connect(){connections++;throw new Error("validation must happen before database access");}});
  await assert.rejects(
    store.createEvent("verified-admin",{name:"Incomplete Flyer",competitionType:"singles"}),
    error=>error.status===400&&error.message==="Choose Tournament or Flyer."
  );
  await assert.rejects(
    store.createEvent("verified-admin",{name:"Incomplete Flyer",eventKind:"flyer"}),
    error=>error.status===400&&error.message==="Choose Singles, Doubles or Teams."
  );
  await assert.rejects(
    store.createEvent("verified-admin",{name:"No rules",eventKind:"flyer",competitionType:"singles",rulesSnapshot:{}}),
    error=>error.status===400&&error.message==="Choose a published ruleset from the Rules Library."
  );
  await assert.rejects(
    store.createEvent("verified-admin",{name:"Unknown version",eventKind:"flyer",competitionType:"singles",
      rulesSnapshot:{ruleset:{id:"international-eightball",version:"unpublished-future"}}}),
    error=>error.status===400&&error.message==="Choose a published ruleset from the Rules Library."
  );
  assert.equal(connections,0,"Missing and unknown rule versions fail before any database transaction starts.");
  assert.equal(connections,0,"Missing event selections are rejected before any database transaction starts.");
});

test("a valid event fixture accepts and persists the explicit Flyer and competition selections",async()=>{
  const eventId="123e4567-e89b-42d3-a456-426614174006";
  const {database,calls}=mockDatabase(async(sql)=>{
    if(sql.includes("INSERT INTO tournament_events")) return {rows:[{
      id:eventId,name:"Valid Local Flyer",description:null,event_kind:"flyer",competition_type:"singles",
      status:"draft",publication_status:"unpublished",registration_status:"closed",starts_at:null,
      ends_at:null,registration_deadline:null,capacity:null,venue:"Test room",rules_snapshot:{raceTo:1,ruleset:INTERNATIONAL_RULESET}
    }]};
    return {rows:[]};
  });
  const event=await createTournamentStore(database).createEvent("verified-admin",{
    name:"Valid Local Flyer",venue:"Test room",eventKind:"flyer",competitionType:"singles",
    rulesSnapshot:{raceTo:1,ruleset:INTERNATIONAL_RULESET}
  });
  const insert=calls.find(({sql})=>sql.includes("INSERT INTO tournament_events"));
  const actorContextIndex=calls.findIndex(({sql})=>sql.includes("set_config('breakdish.actor_user_id'"));
  const insertIndex=calls.findIndex(({sql})=>sql.includes("INSERT INTO tournament_events"));
  assert.notEqual(actorContextIndex,-1,"Event creation sets the verified actor in transaction-local database context.");
  assert.deepEqual(calls[actorContextIndex].values,["verified-admin"]);
  assert.ok(actorContextIndex<insertIndex,
    "The authenticated creator context is set before event insertion.");
  assert.equal(insert.values[4],"verified-admin","The event creator is derived from the verified session actor.");
  assert.deepEqual(insert.values.slice(5,7),["flyer","singles"]);
  assert.equal(event.eventKind,"flyer");
  assert.equal(event.competitionType,"singles");
  assert.equal(calls.at(-2).sql,"COMMIT");
  assert.equal(calls.some(({sql})=>sql.includes("INSERT INTO tournament_event_assignments")),false);
});

test("event A permission is checked inside the event B transaction before updates",async()=>{
  let updateAttempted=false;
  const {database,calls}=mockDatabase(async(sql)=>{
    if(sql.includes("SELECT * FROM tournament_events")) return {rows:[{
      id:"123e4567-e89b-42d3-a456-426614174004",name:"Event B",description:null,venue:null,starts_at:null,ends_at:null,
      registration_deadline:null,capacity:null,rules_snapshot:{},event_kind:"tournament",competition_type:"singles"
    }]};
    if(sql.includes("breakdish_event_has_permission")) return {rows:[{permitted:false}]};
    if(sql.includes("UPDATE tournament_events")) updateAttempted=true;
    return {rows:[]};
  });
  await assert.rejects(createTournamentStore(database).updateEvent("organiser-a","123e4567-e89b-42d3-a456-426614174004",{name:"Attempted change"}),error=>error.status===403);
  assert.equal(updateAttempted,false);
  assert.ok(calls.some(({sql})=>sql==="ROLLBACK"));
});

test("event owners and Super Admins can appoint administrators, while assigned admins cannot delegate",async()=>{
  const eventId="123e4567-e89b-42d3-a456-426614174020";
  const eventOwner="event-owner";
  const adminId="registered-admin";
  const permissions={view_private:true,manage_event:true,manage_entries:true,manage_draw:true,manage_tables:true,manage_publication:true,manage_disputes:true};
  const {database,calls}=mockDatabase(async(sql,values)=>{
    if(sql.includes("SELECT * FROM tournament_events")) return {rows:[{id:eventId,created_by:eventOwner}]};
    if(sql.includes("INSERT INTO tournament_event_assignments")) return {rows:[{
      id:"123e4567-e89b-42d3-a456-426614174021",event_id:eventId,user_id:adminId,role:"organiser",permissions,
      granted_at:"2026-11-21T12:00:00.000Z",granted_by:eventOwner
    }]};
    if(sql.includes("FROM platform_roles")) return {rows:[]};
    return {rows:[]};
  });
  const store=createTournamentStore(database);
  const assignment=await store.assignRole(eventOwner,eventId,{userId:adminId,role:"organiser",permissions});
  const insert=calls.find(({sql})=>sql.includes("INSERT INTO tournament_event_assignments"));
  assert.ok(insert,"The immutable event creator may appoint a registered account in their event.");
  assert.match(calls.find(({sql})=>sql.includes("SELECT * FROM tournament_events"))?.sql,/FOR UPDATE/,
    "Appointment mutations lock the event while checking its immutable owner.");
  assert.deepEqual(insert.values,[eventId,adminId,"organiser",JSON.stringify(permissions),eventOwner]);
  assert.equal(assignment.eventId,eventId);
  assert.equal(assignment.role,"organiser");
  assert.doesNotMatch(JSON.stringify(assignment),/userId|granted_by/,
    "Successful appointment responses omit private account and actor identifiers.");
  assert.equal(calls.some(({sql})=>sql.includes("FROM platform_roles")),false,
    "The exact event owner does not need a global platform role.");

  const adminCalls=[];
  const adminStore=createTournamentStore({async connect(){
    const client={async query(sql,values){
      adminCalls.push({sql:String(sql),values});
      if(String(sql).includes("SELECT * FROM tournament_events")) return {rows:[{id:eventId,created_by:eventOwner}]};
      if(String(sql).includes("FROM platform_roles")) return {rows:[]};
      return {rows:[]};
    },release(){}};
    return client;
  }});
  await assert.rejects(adminStore.assignRole("appointed-admin",eventId,{userId:"another-account",role:"official",permissions}),error=>error.status===403);
  assert.equal(adminCalls.some(({sql})=>sql.includes("INSERT INTO tournament_event_assignments")),false,
    "An appointed administrator cannot appoint or elevate another account.");
});

test("event administrator grants are event-scoped, Super Admin remains global, and self/owner grants are rejected",async()=>{
  const eventId="123e4567-e89b-42d3-a456-426614174022";
  const otherEventOwner="different-owner";
  const permissions={manage_event:true};
  const {database,calls}=mockDatabase(async(sql,values)=>{
    if(sql.includes("SELECT * FROM tournament_events")) return {rows:[{id:eventId,created_by:otherEventOwner}]};
    if(sql.includes("FROM platform_roles")) return {rows:[{one:1}]};
    if(sql.includes("INSERT INTO tournament_event_assignments")) return {rows:[{
      id:"admin-assignment",event_id:values[0],user_id:values[1],role:values[2],permissions,granted_by:values[4],
      granted_at:"2026-11-21T12:00:00.000Z"
    }]};
    return {rows:[]};
  });
  const assignment=await createTournamentStore(database).assignRole("super-admin",eventId,{
    userId:"registered-admin",role:"official",permissions
  });
  assert.equal(assignment.eventId,eventId);
  assert.ok(calls.some(({sql})=>sql.includes("FROM platform_roles")),"A Super Admin retains platform-wide assignment authority.");
  await assert.rejects(createTournamentStore(database).assignRole("super-admin",eventId,{
    userId:"super-admin",role:"official",permissions
  }),error=>error.status===403);
  await assert.rejects(createTournamentStore(database).assignRole("super-admin",eventId,{
    userId:otherEventOwner,role:"organiser",permissions
  }),error=>error.status===400&&/ownership/.test(error.message));
});

test("event owners and Super Admins can revoke an assignment with an event-scoped reason",async()=>{
  const eventId="123e4567-e89b-42d3-a456-426614174025";
  const assignmentId="123e4567-e89b-42d3-a456-426614174026";
  for(const actor of ["event-owner","super-admin"]){
    const {database,calls}=mockDatabase(async(sql,values)=>{
      if(sql.includes("SELECT * FROM tournament_events")) return {rows:[{id:eventId,created_by:"event-owner"}]};
      if(sql.includes("FROM platform_roles")) return {rows:actor==="super-admin"?[{one:1}]:[]};
      if(sql.includes("UPDATE tournament_event_assignments")) return {rows:[{
        id:assignmentId,role:"organiser",revoked_at:"2026-11-21T14:00:00.000Z"
      }]};
      return {rows:[]};
    });
    const revoked=await createTournamentStore(database).revokeRole(actor,eventId,assignmentId,"Appointment completed.");
    assert.equal(revoked.id,assignmentId);
    const update=calls.find(({sql})=>sql.includes("UPDATE tournament_event_assignments"));
    assert.ok(update,"The authorized actor reaches the active-assignment-only revocation update.");
    assert.match(update.sql,/WHERE id=\$1 AND event_id=\$2 AND revoked_at IS NULL/);
    assert.deepEqual(update.values,[assignmentId,eventId,actor,"Appointment completed."]);
    assert.match(calls.find(({sql})=>sql.includes("SELECT * FROM tournament_events"))?.sql,/FOR UPDATE/,
      "Revocation locks the event while checking owner or Super Admin authority.");
  }
});

test("administrator candidates and assignment history are private, scoped, and omit account email",async()=>{
  const eventId="123e4567-e89b-42d3-a456-426614174023";
  const owner="scoped-owner";
  const {database,calls}=mockDatabase(async(sql,values)=>{
    if(sql.includes("SELECT * FROM tournament_events")) return {rows:[{id:eventId,created_by:owner}]};
    if(sql.includes("SELECT account.id")) return {rows:[{id:"account-id-123456",display_name:"Pool Player"}]};
    if(sql.includes("FROM tournament_event_assignments AS assignment")) return {rows:[{
      id:"123e4567-e89b-42d3-a456-426614174024",role:"organiser",permissions:{manage_event:true},
      granted_at:"2026-11-21T12:00:00.000Z",display_name:"Current Admin",granted_by_name:"Event Owner"
    }]};
    if(sql.includes("FROM tournament_event_audit AS audit")) return {rows:[{
      action:"access_revoked",occurred_at:"2026-11-21T13:00:00.000Z",reason:"Appointment ended",role:"official",
      target_display_name:"Former Admin",actor_display_name:"Event Owner"
    }]};
    return {rows:[]};
  });
  const store=createTournamentStore(database);
  const candidates=await store.listEventAdministratorCandidates(owner,eventId,"Pool");
  assert.equal(calls[0].sql,"BEGIN READ ONLY");
  assert.ok(calls.filter(({sql})=>sql.includes("SELECT * FROM tournament_events")).every(({sql})=>!/(?:FOR UPDATE|FOR KEY SHARE)/i.test(sql)),
    "Read-only admin-list queries perform non-locking event identity checks compatible with READ ONLY transactions.");
  assert.deepEqual(candidates,[{id:"account-id-123456",displayName:"Pool Player",accountHint:"123456"}]);
  const candidateQuery=calls.find(({sql})=>sql.includes("SELECT account.id"));
  assert.match(candidateQuery.sql,/account\.id<>\$2 AND account\.id<>\$3/);
  assert.match(candidateQuery.sql,/NOT EXISTS \(SELECT 1 FROM tournament_event_assignments/);
  assert.match(candidateQuery.sql,/LIMIT 15/);
  assert.doesNotMatch(candidateQuery.sql,/email/i);
  assert.deepEqual(candidateQuery.values,["%Pool%",owner,owner,eventId]);

  const records=await store.listEventAdministrators(owner,eventId);
  assert.equal(records.administrators[0].displayName,"Current Admin");
  assert.equal(records.administrators[0].appointedBy,"Event Owner");
  assert.deepEqual(records.history,[{
    action:"access_revoked",occurredAt:"2026-11-21T13:00:00.000Z",reason:"Appointment ended",role:"official",
    targetDisplayName:"Former Admin",actorDisplayName:"Event Owner"
  }]);
  assert.doesNotMatch(JSON.stringify(records),/email|scoped-owner|account-id-123456/);
});

test("event administrator search and self-appointment checks validate before database access",async()=>{
  let connections=0;
  const store=createTournamentStore({async connect(){connections++;throw new Error("should not connect");}});
  await assert.rejects(store.listEventAdministratorCandidates("owner","123e4567-e89b-42d3-a456-426614174020","x"),error=>error.status===400);
  await assert.rejects(store.assignRole("owner","123e4567-e89b-42d3-a456-426614174020",{
    userId:"owner",role:"organiser",permissions:{manage_event:true}
  }),error=>error.status===403);
  assert.equal(connections,0);
});

test("persisted draw formats exclude group knockout until qualification progression exists",()=>{
  assert.deepEqual([...DRAW_FORMATS].sort(),["double_round_robin","round_robin","single_elimination"]);
  assert.throws(()=>estimatePersistedDrawFixtureRows("group_stage_knockout",8),/supported event draw/);
});

test("persisted Flyer draw preparation includes approved organizer-managed guest identities without account rows",async()=>{
  const eventId="123e4567-e89b-42d3-a456-426614174115";
  const guestId="123e4567-e89b-42d3-a456-426614174116";
  const playerId="123e4567-e89b-42d3-a456-426614174117";
  const drawId="123e4567-e89b-42d3-a456-426614174118";
  const {calls,database}=mockDatabase(async(sql)=>{
    if(sql.includes("SELECT * FROM tournament_events")) return {rows:[{
      id:eventId,event_kind:"flyer",competition_type:"singles",status:"draft",registration_status:"closed"
    }]};
    if(sql.includes("breakdish_event_has_permission")) return {rows:[{permitted:true}]};
    if(sql.includes("SELECT id,version,status FROM tournament_event_draws")) return {rows:[]};
    if(sql.includes("SELECT id,event_entry_type,event_team_id,entry_label")) return {rowCount:2,rows:[
      {id:guestId,event_entry_type:"singles",event_team_id:null,entry_label:null,event_entrant_identity_kind:"guest",guest_display_name:"Visiting Player"},
      {id:playerId,event_entry_type:"singles",event_team_id:null,entry_label:null,event_entrant_identity_kind:"registered",guest_display_name:null}
    ]};
    if(sql.includes("SELECT 1 FROM competition_entry_participants WHERE entry_id=$1")) return {rows:[],rowCount:0};
    if(sql.includes("FROM competition_entry_participants ep JOIN \"user\"")) return {rows:[{
      userId:"registered-player",confirmationStatus:"confirmed",displayName:"Registered Player"
    }]};
    if(sql.includes("INSERT INTO tournament_event_draws")) return {rows:[{
      id:drawId,event_id:eventId,version:1,selection_mode:"manual",competition_format:"single_elimination",
      plate_enabled:false,plate_qualifying_round:null,status:"draft",created_at:"2026-11-26T12:00:00Z"
    }]};
    return {rows:[],rowCount:1};
  });
  const draw=await createTournamentStore(database,{guestEventEntrantsEnabled:true}).prepareDraw("organizer",eventId,{
    selectionMode:"manual",competitionFormat:"single_elimination",entrantOrder:[guestId,playerId],
    firstScheduledAt:"2026-12-15T12:00:00Z",intervalDays:1
  });
  assert.deepEqual(draw.entrants,[
    {position:1,label:"Visiting Player",identityKind:"guest"},
    {position:2,label:"Registered Player",identityKind:"registered"}
  ]);
  assert.equal(draw.fixtures.length,1);
  assert.equal(calls.some(({sql})=>/INSERT INTO competition_entry_participants/.test(sql)),false);
  assert.equal(calls.some(({sql})=>/INSERT INTO (?:"user"|player_profiles)/.test(sql)),false);
});

test("persisted fixture budgeting is bounded before generating a large schedule",()=>{
  assert.equal(estimatePersistedDrawFixtureRows("single_elimination",512),511);
  assert.equal(estimatePersistedDrawFixtureRows("round_robin",44),946);
  assert.throws(()=>estimatePersistedDrawFixtureRows("round_robin",45),/more than 1,000 fixture records/);
  assert.equal(estimatePersistedDrawFixtureRows("double_round_robin",32),992);
  assert.throws(()=>estimatePersistedDrawFixtureRows("double_round_robin",33),/more than 1,000 fixture records/);
});

test("persisted Plate fixture budgeting validates the format, round and row bound",async()=>{
  assert.equal(estimatePersistedDrawFixtureRows("single_elimination",8,{plateEnabled:true,plateQualifyingRound:1}),10);
  assert.throws(()=>estimatePersistedDrawFixtureRows("round_robin",8,{plateEnabled:true,plateQualifyingRound:1}),/valid qualifying round/);
  assert.throws(()=>estimatePersistedDrawFixtureRows("single_elimination",8,{plateEnabled:true,plateQualifyingRound:3}),/two-entrant Plate/);
  assert.throws(()=>estimatePersistedDrawFixtureRows("single_elimination",8,{plateQualifyingRound:1}),/only when the Plate is enabled/);
});

test("invalid Plate configuration fails before database access",async()=>{
  let connections=0;
  const store=createTournamentStore({async connect(){connections++;throw new Error("database must not be reached");}});
  await assert.rejects(store.prepareDraw("organiser","123e4567-e89b-42d3-a456-426614174001",{
    selectionMode:"random",competitionFormat:"round_robin",plateEnabled:true,plateQualifyingRound:1
  }),error=>error.status===400&&/Single Elimination/.test(error.message));
  assert.equal(connections,0,"The unavailable Plate path fails before a persistent draw is written.");
});

function drawPreparationFixture(entrantCount,{latestDraw=null,linkedFixtures=[]}={}) {
  const eventId="123e4567-e89b-42d3-a456-426614174201";
  const drawId="123e4567-e89b-42d3-a456-426614174202";
  const entrants=Array.from({length:entrantCount},(_,index)=>({
    id:`123e4567-e89b-42d3-a456-${String(index+210).padStart(12,"0")}`,
    event_entry_type:"singles",event_team_id:null,entry_label:null
  }));
  const inserted=[];
  const {calls,database}=mockDatabase(async(sql,values)=>{
    if(sql.includes("SELECT * FROM tournament_events WHERE id=$1 FOR UPDATE")) return {rows:[{
      id:eventId,created_by:"event-owner",status:"active",registration_status:"closed",competition_type:"singles",rules_snapshot:{raceTo:3}
    }]};
    if(sql.includes("SELECT breakdish_event_has_permission($1,$2,$3)")) return {rows:[{permitted:true}]};
    if(sql.includes("SELECT id,version,status FROM tournament_event_draws")) return {rows:latestDraw?[latestDraw]:[]};
    if(sql.includes("SELECT id,match_id FROM tournament_event_draw_fixtures")) return {rows:linkedFixtures};
    if(sql.includes("FROM competition_entries")&&sql.includes("status='approved' ORDER BY id")) return {rows:entrants,rowCount:entrants.length};
    if(sql.includes("FROM competition_entry_participants ep")) return {rows:[{
      userId:`account-${values[0]}`,confirmationStatus:"confirmed",displayName:`Player ${values[0]}`
    }]};
    if(sql.includes("INSERT INTO tournament_event_draws")) return {rows:[{
      id:drawId,event_id:eventId,version:values[1],selection_mode:values[2],competition_format:values[3],
      plate_enabled:values[4],plate_qualifying_round:values[5],status:"draft",created_at:"2026-11-22T12:00:00Z"
    }]};
    if(sql.includes("INSERT INTO tournament_event_draw_entries")) return {rows:[],rowCount:1};
    if(sql.includes("INSERT INTO tournament_event_draw_fixtures")) { inserted.push(values); return {rows:[],rowCount:1}; }
    return {rows:[]};
  });
  return {eventId,drawId,entrants,inserted,calls,database};
}

test("persisted Plate preparation saves only Main rows and immutable loser/winner source fixtures",async()=>{
  const fixture=drawPreparationFixture(8);
  const draw=await createTournamentStore(fixture.database).prepareDraw("event-owner",fixture.eventId,{
    selectionMode:"random",competitionFormat:"single_elimination",firstScheduledAt:"2026-12-12T12:00:00.000Z",intervalDays:1,
    plateEnabled:true,plateQualifyingRound:1
  });
  assert.deepEqual(draw.plate,{enabled:true,qualifyingRound:1});
  const main=fixture.inserted.filter((values)=>values[12]==="main");
  const plate=fixture.inserted.filter((values)=>values[12]==="plate");
  assert.equal(main.length,7);
  assert.equal(plate.length,3);
  assert.deepEqual(main.map((values)=>values[11]),["2026-12-12T12:00:00.000Z","2026-12-12T12:00:00.000Z",
    "2026-12-12T12:00:00.000Z","2026-12-12T12:00:00.000Z","2026-12-13T12:00:00.000Z",
    "2026-12-13T12:00:00.000Z","2026-12-14T12:00:00.000Z"]);
  assert.deepEqual(plate.map((values)=>values[11]),["2026-12-13T12:00:00.000Z","2026-12-13T12:00:00.000Z","2026-12-14T12:00:00.000Z"]);
  assert.deepEqual(draw.fixtures.filter((fixture)=>fixture.type==="plate").map((fixture)=>fixture.scheduledAt),
    ["2026-12-13T12:00:00.000Z","2026-12-13T12:00:00.000Z","2026-12-14T12:00:00.000Z"]);
  const mainIds=new Set(main.map((values)=>values[0]));
  for(const values of plate){
    assert.equal(values[1],fixture.drawId);
    assert.ok(values[7]===null||mainIds.has(values[7])||plate.some((prior)=>prior[0]===values[7]));
    assert.ok([values[8],values[10]].filter(Boolean).every((outcome)=>["winner","loser"].includes(outcome)));
    assert.equal(values[5],null,"Plate identities are not fabricated as entry rows.");
    assert.equal(values[6],null,"Plate identities are not fabricated as entry rows.");
  }
  assert.ok(fixture.calls.some(({sql})=>sql==="COMMIT"));
});

test("persisted manual knockout draw stores chosen opponents, byes and linked later rounds",async()=>{
  const fixture=drawPreparationFixture(5);
  const ids=fixture.entrants.map((row)=>row.id);
  const suppliedPairings=[[ids[0].toUpperCase(),ids[2].toUpperCase()],[ids[1].toUpperCase(),null],[ids[3].toUpperCase(),null],[ids[4].toUpperCase(),null]];
  const pairings=suppliedPairings.map((pair)=>pair.map((entryId)=>entryId?.toLowerCase()??null));
  const fixtureSchedules=["2026-12-15T18:45:00.000Z",null,null,null];
  const draw=await createTournamentStore(fixture.database).prepareDraw("event-owner",fixture.eventId,{
    selectionMode:"manual",competitionFormat:"single_elimination",entrantOrder:ids,manualPairings:suppliedPairings,
    manualFixtureSchedules:fixtureSchedules,
    firstScheduledAt:"2026-12-15T12:00:00Z",intervalDays:1
  });
  const roundOne=fixture.inserted.filter((values)=>values[3]===1&&values[12]==="main");
  assert.deepEqual(roundOne.map((values)=>[values[5],values[6]]),pairings);
  assert.deepEqual(roundOne.map((values)=>values[11]),[fixtureSchedules[0],"2026-12-15T12:00:00.000Z",
    "2026-12-15T12:00:00.000Z","2026-12-15T12:00:00.000Z"]);
  assert.equal(fixture.inserted.filter((values)=>values[3]===2&&values[12]==="main").length,2);
  assert.equal(fixture.inserted.filter((values)=>values[3]===3&&values[12]==="main").length,1);
  assert.equal(draw.selectionMode,"manual");
  assert.equal(fixture.calls.some(({sql})=>sql.includes("INSERT INTO tournament_event_draw_fixtures")),true);
  assert.ok(fixture.calls.some(({sql})=>sql==="COMMIT"));
});

test("manual fixture schedules fail closed when misaligned or assigned to a bye",async()=>{
  const fixture=drawPreparationFixture(3);
  const ids=fixture.entrants.map((row)=>row.id);
  const common={selectionMode:"manual",competitionFormat:"single_elimination",entrantOrder:ids,
    manualPairings:[[ids[0],ids[1]],[ids[2],null]],firstScheduledAt:"2026-12-15T12:00:00Z"};
  await assert.rejects(createTournamentStore(fixture.database).prepareDraw("event-owner",fixture.eventId,{
    ...common,manualFixtureSchedules:["2026-12-15T18:00:00Z"]
  }),/align with a complete manual Single Elimination draw/);
  await assert.rejects(createTournamentStore(fixture.database).prepareDraw("event-owner",fixture.eventId,{
    ...common,manualFixtureSchedules:[null,"2026-12-15T18:00:00Z"]
  }),/Only a played first-round fixture/);
  assert.equal(fixture.calls.some(({sql})=>sql.includes("INSERT INTO tournament_event_draws")),false);
});

test("manual opponent pairings fail closed before any draft draw insert when their roster is incomplete",async()=>{
  const fixture=drawPreparationFixture(4);
  const ids=fixture.entrants.map((row)=>row.id);
  await assert.rejects(createTournamentStore(fixture.database).prepareDraw("event-owner",fixture.eventId,{
    selectionMode:"manual",competitionFormat:"single_elimination",entrantOrder:ids,
    manualPairings:[[ids[0],ids[0]],[ids[2],ids[3]]],firstScheduledAt:"2026-12-15T12:00:00Z"
  }),/every approved entrant exactly once/);
  assert.equal(fixture.calls.some(({sql})=>sql.includes("INSERT INTO tournament_event_draws")),false);
  assert.ok(fixture.calls.some(({sql})=>sql==="ROLLBACK"));
});

test("reasoned draw replacement is a new immutable version linked to the exact confirmed draw",async()=>{
  const previousId="123e4567-e89b-42d3-a456-426614174205";
  const fixture=drawPreparationFixture(4,{latestDraw:{id:previousId,version:1,status:"confirmed"}});
  const ids=fixture.entrants.map((row)=>row.id);
  const draw=await createTournamentStore(fixture.database).prepareDraw("event-owner",fixture.eventId,{
    selectionMode:"manual",competitionFormat:"single_elimination",entrantOrder:ids,
    manualPairings:[[ids[0],ids[2]],[ids[1],ids[3]]],firstScheduledAt:"2026-12-15T12:00:00Z",
    supersedesDrawId:previousId,reason:"Correct opponent order after organizer review."
  });
  const insert=fixture.calls.find(({sql})=>sql.includes("INSERT INTO tournament_event_draws"));
  assert.equal(draw.version,2);
  assert.equal(insert.values[1],2);
  assert.equal(insert.values[6],previousId);
  assert.equal(insert.values[7],"Correct opponent order after organizer review.");
  assert.ok(fixture.calls.some(({sql})=>sql==="COMMIT"));
});

test("a draw with linked matches cannot be replaced",async()=>{
  const previousId="123e4567-e89b-42d3-a456-426614174208";
  const fixture=drawPreparationFixture(4,{
    latestDraw:{id:previousId,version:1,status:"confirmed"},
    linkedFixtures:[{id:"fixture-with-saved-match",match_id:"saved-match"}]
  });
  const ids=fixture.entrants.map((row)=>row.id);
  await assert.rejects(createTournamentStore(fixture.database).prepareDraw("event-owner",fixture.eventId,{
    selectionMode:"manual",competitionFormat:"single_elimination",entrantOrder:ids,
    manualPairings:[[ids[0],ids[1]],[ids[2],ids[3]]],firstScheduledAt:"2026-12-15T12:00:00Z",
    supersedesDrawId:previousId,reason:"Correct opponent order after organizer review."
  }),error=>error.status===409&&/saved matches cannot be replaced/.test(error.message));
  assert.equal(fixture.calls.some(({sql})=>sql.includes("INSERT INTO tournament_event_draws")),false);
  assert.ok(fixture.calls.some(({sql})=>sql.includes("FOR UPDATE")&&sql.includes("tournament_event_draw_fixtures")));
  assert.ok(fixture.calls.some(({sql})=>sql==="ROLLBACK"));
});

test("a replacement draft cannot be confirmed if a match was linked to the previous draw meanwhile",async()=>{
  const eventId="123e4567-e89b-42d3-a456-426614174209";
  const previousId="123e4567-e89b-42d3-a456-426614174210";
  const draftId="123e4567-e89b-42d3-a456-426614174211";
  const {calls,database}=mockDatabase(async(sql,values)=>{
    if(sql.includes("SELECT * FROM tournament_events WHERE id=$1 FOR UPDATE")) return {rows:[{
      id:eventId,created_by:"event-owner",status:"active",registration_status:"closed"
    }]};
    if(sql.includes("SELECT breakdish_event_has_permission($1,$2,$3)")) return {rows:[{permitted:true}]};
    if(sql.includes("SELECT id,status,version,supersedes_draw_id FROM tournament_event_draws")) return {rows:[{
      id:draftId,status:"draft",version:2,supersedes_draw_id:previousId
    }]};
    if(sql.includes("SELECT id FROM tournament_event_draws WHERE event_id=$1 ORDER BY version DESC LIMIT 1")) return {rows:[{id:draftId}]};
    if(sql.includes("SELECT id FROM tournament_event_draws WHERE id=$1 AND event_id=$2 AND status='confirmed' FOR UPDATE")) return {rows:[{id:previousId}]};
    if(sql.includes("SELECT id,match_id FROM tournament_event_draw_fixtures")) return {rows:[{id:"fixture",match_id:"late-match"}]};
    return {rows:[],rowCount:1};
  });
  await assert.rejects(createTournamentStore(database).confirmDraw("event-owner",eventId,draftId,{confirmed:true}),
    error=>error.status===409&&/previous draw has saved matches/.test(error.message));
  assert.equal(calls.some(({sql})=>sql.includes("UPDATE tournament_event_draws SET status='confirmed'")),false);
  assert.ok(calls.some(({sql})=>sql==="ROLLBACK"));
});

test("manual Flyer fixture rescheduling creates an audited immutable replacement draw",async()=>{
  const eventId="123e4567-e89b-42d3-a456-426614174240";
  const drawId="123e4567-e89b-42d3-a456-426614174241";
  const fixtureId="123e4567-e89b-42d3-a456-426614174242";
  const replacementId="123e4567-e89b-42d3-a456-426614174243";
  const fixtures=[
    {id:fixtureId,draw_kind:"main",stage:"knockout",group_label:null,round_number:1,fixture_number:1,
      side_one_entry_id:"entry-one",side_two_entry_id:"entry-two",side_one_source_fixture_id:null,side_one_source_outcome:null,
      side_two_source_fixture_id:null,side_two_source_outcome:null,match_id:null,scheduled_at:"2026-12-15T18:00:00.000Z"},
    {id:"fixture-two",draw_kind:"main",stage:"knockout",group_label:null,round_number:1,fixture_number:2,
      side_one_entry_id:"entry-three",side_two_entry_id:"entry-four",side_one_source_fixture_id:null,side_one_source_outcome:null,
      side_two_source_fixture_id:null,side_two_source_outcome:null,match_id:null,scheduled_at:"2026-12-15T18:00:00.000Z"},
    {id:"fixture-final",draw_kind:"main",stage:"knockout",group_label:null,round_number:2,fixture_number:1,
      side_one_entry_id:null,side_two_entry_id:null,side_one_source_fixture_id:fixtureId,side_one_source_outcome:"winner",
      side_two_source_fixture_id:"fixture-two",side_two_source_outcome:"winner",match_id:null,scheduled_at:"2026-12-16T19:00:00.000Z"},
    {id:"plate-one",draw_kind:"plate",stage:"knockout",group_label:null,round_number:1,fixture_number:1,
      side_one_entry_id:null,side_two_entry_id:null,side_one_source_fixture_id:fixtureId,side_one_source_outcome:"loser",
      side_two_source_fixture_id:"fixture-two",side_two_source_outcome:"loser",match_id:null,scheduled_at:null}
  ];
  const {calls,database}=mockDatabase(async(sql,values)=>{
    if(sql.includes("SELECT * FROM tournament_events WHERE id=$1 FOR UPDATE")) return {rows:[{
      id:eventId,created_by:"event-owner",status:"active",registration_status:"closed",competition_type:"singles"
    }]};
    if(sql.includes("SELECT breakdish_event_has_permission($1,$2,$3)")) return {rows:[{permitted:true}]};
    if(sql.includes("SELECT id,event_id,version,selection_mode")) return {rows:[{
      id:drawId,event_id:eventId,version:2,selection_mode:"manual",competition_format:"single_elimination",
      plate_enabled:true,plate_qualifying_round:1,status:"confirmed"
    }]};
    if(sql.includes("SELECT id,status,version FROM tournament_event_draws")) return {rows:[{id:drawId,status:"confirmed",version:2}]};
    if(sql.includes("SELECT id,draw_kind,stage,group_label,round_number")) return {rows:fixtures};
    if(sql.includes("SELECT entry_id,draw_kind,position,origin_fixture_id")) return {rows:[
      {entry_id:"entry-one",draw_kind:"main",position:1,origin_fixture_id:null,origin_round:null},
      {entry_id:"entry-two",draw_kind:"main",position:2,origin_fixture_id:null,origin_round:null},
      {entry_id:"entry-three",draw_kind:"main",position:3,origin_fixture_id:null,origin_round:null},
      {entry_id:"entry-four",draw_kind:"main",position:4,origin_fixture_id:null,origin_round:null}
    ]};
    if(sql.includes("INSERT INTO tournament_event_draws")) return {rows:[{
      id:replacementId,event_id:eventId,version:3,status:"draft",selection_mode:"manual",competition_format:"single_elimination",
      plate_enabled:true,plate_qualifying_round:1,created_at:"2026-11-27T12:00:00.000Z"
    }],rowCount:1};
    return {rows:[],rowCount:1};
  });
  const result=await createTournamentStore(database).rescheduleDrawFixture("draw-manager",eventId,drawId,fixtureId,{
    scheduledAt:"2026-12-16T19:00:00.000Z",reason:"Venue availability changed for this fixture."
  });
  assert.deepEqual(result,{eventId,previousDrawId:drawId,draw:{id:replacementId,eventId,version:3,status:"draft"},
    fixture:{id:result.fixture.id,supersedesFixtureId:fixtureId,scheduledAt:"2026-12-16T19:00:00.000Z"},confirmationRequired:true});
  const copied=calls.filter(({sql})=>sql.includes("INSERT INTO tournament_event_draw_fixtures"));
  assert.equal(copied.length,fixtures.length,"Every Main and Plate fixture is preserved in the new immutable version.");
  const newIds=new Map(fixtures.map((old,index)=>[old.id,copied[index].values[0]]));
  assert.notEqual(newIds.get(fixtureId),fixtureId,"The corrected fixture receives a new historical identity.");
  assert.equal(copied[0].values[13],"2026-12-16T19:00:00.000Z","Only the requested fixture time changes.");
  assert.equal(copied[1].values[13],fixtures[1].scheduled_at,"Unchanged fixture times are carried forward.");
  assert.equal(copied[2].values[9],newIds.get(fixtureId),"Winner progression points to copied source fixtures.");
  assert.equal(copied[3].values[9],newIds.get(fixtureId),"Plate loser progression points to copied Main fixtures.");
  assert.equal(calls.some(({sql})=>/\bUPDATE\s+tournament_event_draw_(?:entries|fixtures)/i.test(sql)),false,
    "Append-only draw history is never edited in place.");
  const audit=calls.find(({sql})=>sql.includes("INSERT INTO tournament_event_draw_events"));
  assert.ok(audit&&audit.sql.includes("'corrected'")&&audit.values[0]===replacementId&&audit.values[1]==="draw-manager");
  assert.match(audit.values[2],/draw v2[\s\S]*2026-12-15T18:00:00\.000Z[\s\S]*2026-12-16T19:00:00\.000Z[\s\S]*Venue availability changed/);
  assert.ok(calls.some(({sql})=>sql==="COMMIT"));
});

test("manual Flyer rescheduling updates an unstarted linked match and atomically rebooks its table",async()=>{
  const eventId="123e4567-e89b-42d3-a456-426614174247";
  const drawId="123e4567-e89b-42d3-a456-426614174248";
  const fixtureId="123e4567-e89b-42d3-a456-426614174249";
  const matchId="123e4567-e89b-42d3-a456-426614174250";
  const assignmentId="123e4567-e89b-42d3-a456-426614174251";
  const requested="2026-12-16T19:00:00.000Z";
  const {calls,database}=mockDatabase(async(sql,values)=>{
    if(sql.includes("SELECT * FROM tournament_events WHERE id=$1 FOR UPDATE")) return {rows:[{id:eventId,status:"active"}]};
    if(sql.includes("SELECT breakdish_event_has_permission($1,$2,$3)")) return {rows:[{permitted:true}]};
    if(sql.includes("SELECT id,event_id,version,selection_mode")) return {rows:[{id:drawId,event_id:eventId,version:4,
      selection_mode:"manual",competition_format:"single_elimination",plate_enabled:false,status:"confirmed"}]};
    if(sql.includes("SELECT id,status,version FROM tournament_event_draws")) return {rows:[{id:drawId,status:"confirmed",version:4}]};
    if(sql.includes("SELECT id,draw_kind,stage,group_label,round_number")) return {rows:[{id:fixtureId,draw_kind:"main",stage:"knockout",group_label:null,
      round_number:1,fixture_number:1,side_one_entry_id:"entry-one",side_two_entry_id:"entry-two",side_one_source_fixture_id:null,
      side_one_source_outcome:null,side_two_source_fixture_id:null,side_two_source_outcome:null,match_id:matchId,scheduled_at:"2026-12-15T18:00:00.000Z"}]};
    if(sql.includes("FROM matches WHERE id=$1 AND tournament_event_id=$2 FOR UPDATE")) return {rows:[{id:matchId,tournament_event_id:eventId,
      match_type:"tournament_flyer",status:"scheduled",started_at:null,scheduled_at:"2026-12-15T18:00:00.000Z"}]};
    if(sql.includes("FROM tournament_table_assignments")&&sql.includes("ORDER BY id FOR UPDATE")) return {rows:[{id:assignmentId,event_id:eventId,
      match_id:matchId,venue_id:"venue-id",venue_table_id:"table-id",starts_at:"2026-12-15T18:00:00.000Z",
      ends_at:"2026-12-15T19:30:00.000Z",status:"reserved"}]};
    if(sql.includes("SELECT user_id,side FROM match_participants")) return {rows:[{user_id:"player-one",side:1},{user_id:"player-two",side:2}]};
    if(sql.includes("pg_advisory_xact_lock")) return {rows:[]};
    if(sql.includes("JOIN match_participants participant_row ON participant_row.match_id=assignment_row.match_id")) return {rows:[]};
    if(sql.includes("SELECT id FROM venue_tables WHERE id=$1 AND venue_id=$2 FOR UPDATE")) return {rows:[{id:"table-id"}]};
    if(sql.includes("WHERE venue_table_id=$1 AND status='reserved' AND match_id<>$2")) return {rows:[]};
    if(sql.includes("UPDATE tournament_table_assignments")) return {rows:[{id:assignmentId}],rowCount:1};
    if(sql.includes("UPDATE matches SET scheduled_at=$2")) return {rows:[{id:matchId,scheduled_at:requested}],rowCount:1};
    if(sql.includes("INSERT INTO tournament_table_assignments")) return {rows:[{id:"replacement-assignment",starts_at:requested,ends_at:"2026-12-16T20:30:00.000Z"}],rowCount:1};
    if(sql.includes("INSERT INTO tournament_event_draw_events")) return {rows:[{id:"audit-event"}],rowCount:1};
    return {rows:[],rowCount:1};
  });
  const result=await createTournamentStore(database).rescheduleDrawFixture("draw-manager",eventId,drawId,fixtureId,{
    scheduledAt:requested,reason:"Venue requested a later start time."
  });
  assert.deepEqual(result,{eventId,draw:{id:drawId,eventId,version:4,status:"confirmed"},
    fixture:{id:fixtureId,scheduledAt:requested},match:{id:matchId,scheduledAt:requested},
    tableAssignment:{previousAssignmentId:assignmentId,startsAt:requested,endsAt:"2026-12-16T20:30:00.000Z"},
    correction:"saved",confirmationRequired:false});
  const release=calls.find(({sql})=>sql.includes("UPDATE tournament_table_assignments"));
  assert.deepEqual(release.values,[assignmentId,eventId,"draw-manager","Schedule correction: Venue requested a later start time."]);
  const rebook=calls.find(({sql})=>sql.includes("INSERT INTO tournament_table_assignments"));
  assert.deepEqual(rebook.values,[eventId,matchId,"venue-id","table-id",requested,"2026-12-16T20:30:00.000Z","draw-manager"]);
  assert.ok(calls.some(({sql,values})=>sql.includes("UPDATE matches SET scheduled_at=$2")&&values[1]===requested));
  assert.ok(calls.some(({sql,values})=>sql.includes("INSERT INTO tournament_event_draw_events")&&values[0]===drawId&&values[1]==="draw-manager"));
  assert.equal(calls.some(({sql})=>/UPDATE\s+tournament_event_draw_(?:entries|fixtures)/i.test(sql)),false);
  assert.ok(calls.some(({sql})=>sql==="COMMIT"));
});

test("manual Flyer rescheduling requires a reason and refuses a superseded or partially saved draw",async()=>{
  const eventId="123e4567-e89b-42d3-a456-426614174243";
  const drawId="123e4567-e89b-42d3-a456-426614174244";
  const fixtureId="123e4567-e89b-42d3-a456-426614174245";
  const run=async({currentDrawId=drawId,otherLinked=false,reason="Venue availability changed for this fixture."}={})=>{
    const {calls,database}=mockDatabase(async(sql)=>{
      if(sql.includes("SELECT * FROM tournament_events WHERE id=$1 FOR UPDATE")) return {rows:[{id:eventId,status:"active"}]};
      if(sql.includes("SELECT breakdish_event_has_permission($1,$2,$3)")) return {rows:[{permitted:true}]};
      if(sql.includes("SELECT id,event_id,version,selection_mode")) return {rows:[{id:drawId,event_id:eventId,version:1,
        selection_mode:"manual",competition_format:"single_elimination",plate_enabled:false,plate_qualifying_round:null,status:"confirmed"}]};
      if(sql.includes("SELECT id,status,version FROM tournament_event_draws")) return {rows:[{id:currentDrawId,status:"confirmed",version:1}]};
      if(sql.includes("SELECT id,draw_kind,stage,group_label,round_number")) return {rows:[
        {id:fixtureId,draw_kind:"main",stage:"knockout",group_label:null,round_number:1,fixture_number:1,
          side_one_entry_id:"one",side_two_entry_id:"two",side_one_source_fixture_id:null,side_one_source_outcome:null,
          side_two_source_fixture_id:null,side_two_source_outcome:null,match_id:null,scheduled_at:"2026-12-15T18:00:00Z"},
        ...(otherLinked?[{id:"another-fixture",draw_kind:"main",stage:"knockout",group_label:null,round_number:1,fixture_number:2,
          side_one_entry_id:"three",side_two_entry_id:"four",side_one_source_fixture_id:null,side_one_source_outcome:null,
          side_two_source_fixture_id:null,side_two_source_outcome:null,match_id:"already-linked",scheduled_at:"2026-12-15T18:00:00Z"}]:[])
      ]};
      return {rows:[],rowCount:0};
    });
    const store=createTournamentStore(database);
    await assert.rejects(store.rescheduleDrawFixture("draw-manager",eventId,drawId,fixtureId,{
      scheduledAt:"2026-12-16T19:00:00Z",reason
    }));
    assert.equal(calls.some(({sql})=>/\bUPDATE\s+tournament_event_draw_(?:entries|fixtures)/i.test(sql)),false);
    assert.equal(calls.some(({sql})=>sql.includes("INSERT INTO tournament_event_draw_events")),false);
    if(reason.length>=10) assert.ok(calls.some(({sql})=>sql==="ROLLBACK"));
    else assert.equal(calls.length,0,"Invalid reasons are rejected before opening a database transaction.");
  };
  await run({currentDrawId:"123e4567-e89b-42d3-a456-426614174246"});
  await run({otherLinked:true});
  await run({reason:"short"});
});

test("a replacement cannot target a non-current draw version",async()=>{
  const currentId="123e4567-e89b-42d3-a456-426614174206";
  const fixture=drawPreparationFixture(4,{latestDraw:{id:currentId,version:2,status:"confirmed"}});
  const ids=fixture.entrants.map((row)=>row.id);
  await assert.rejects(createTournamentStore(fixture.database).prepareDraw("event-owner",fixture.eventId,{
    selectionMode:"manual",competitionFormat:"single_elimination",entrantOrder:ids,
    firstScheduledAt:"2026-12-15T12:00:00Z",supersedesDrawId:"123e4567-e89b-42d3-a456-426614174207",
    reason:"Attempting to replace the wrong saved version."
  }),/exact ID and a reason/);
  assert.equal(fixture.calls.some(({sql})=>sql.includes("INSERT INTO tournament_event_draws")),false);
  assert.ok(fixture.calls.some(({sql})=>sql==="ROLLBACK"));
});

test("Plate preparation with fewer than two actual qualifier matches rolls back before persisting the draw",async()=>{
  const fixture=drawPreparationFixture(5);
  await assert.rejects(createTournamentStore(fixture.database).prepareDraw("event-owner",fixture.eventId,{
    selectionMode:"random",competitionFormat:"single_elimination",firstScheduledAt:"2026-12-12T12:00:00.000Z",intervalDays:1,
    plateEnabled:true,plateQualifyingRound:1
  }),/at least two actual matches/);
  assert.equal(fixture.calls.some(({sql})=>sql.includes("INSERT INTO tournament_event_draws")),false);
  assert.ok(fixture.calls.some(({sql})=>sql==="ROLLBACK"));
});

test("public draw listings expose only the current confirmed version",async()=>{
  const {calls,database}=mockDatabase(async(sql)=>{
    if(sql.includes("SELECT e.publication_status,e.status")) return {rows:[{publication_status:"published",status:"draft",permitted:false,can_manage_draw:false}]};
    if(sql.includes("FROM tournament_event_draws d")) return {rows:[]};
    return {rows:[]};
  });
  const draws=await createTournamentStore(database).listDraws(null,"123e4567-e89b-42d3-a456-426614174005");
  const query=calls.find(({sql})=>sql.includes("FROM tournament_event_draws d"));
  assert.ok(query);
  assert.deepEqual(query.values,["123e4567-e89b-42d3-a456-426614174005",true,false]);
  assert.match(query.sql,/d\.status='confirmed'/);
  assert.match(query.sql,/NOT EXISTS\s*\(\s*SELECT 1 FROM tournament_event_draws replacement/i);
  assert.deepEqual(draws,[]);
});

test("draw managers can review their saved draft for a published event while public lists remain confirmed-only",async()=>{
  const eventId="123e4567-e89b-42d3-a456-426614174095";
  const confirmed={id:"draw-confirmed",version:1,selection_mode:"random",competition_format:"single_elimination",
    plate_enabled:false,status:"confirmed",created_at:"2026-11-22T10:00:00Z",confirmed_at:"2026-11-22T10:01:00Z"};
  const draft={...confirmed,id:"draw-draft",version:2,status:"draft",confirmed_at:null};
  const {calls,database}=mockDatabase(async(sql,values)=>{
    if(sql.includes("SELECT e.publication_status,e.status")) return {rows:[{
      publication_status:"published",status:"active",permitted:true,can_manage_draw:true
    }]};
    if(sql.includes("FROM tournament_event_draws d")) return {rows:values[2]?[draft,confirmed]:[confirmed]};
    if(sql.includes("FROM tournament_event_draw_entries de")) return {rows:[]};
    if(sql.includes("FROM tournament_event_draw_fixtures")) return {rows:[]};
    return {rows:[]};
  });
  const draws=await createTournamentStore(database).listDraws("draw-manager",eventId);
  const query=calls.find(({sql})=>sql.includes("FROM tournament_event_draws d"));
  const scopeQuery=calls.find(({sql})=>sql.includes("SELECT e.publication_status,e.status"));
  assert.match(scopeQuery.sql,/breakdish_event_has_permission\(e\.id,\$2,'manage_draw'\)/);
  assert.match(scopeQuery.sql,/AS can_manage_draw/);
  assert.deepEqual(query.values,[eventId,true,true]);
  assert.equal(draws[0].status,"draft");
  assert.equal(draws[1].status,"confirmed");
});

test("table-only event administrators can inspect confirmed fixtures without seeing drafts or gaining draw permission",async()=>{
  const eventId="123e4567-e89b-42d3-a456-426614174096";
  const {calls,database}=mockDatabase(async(sql,values)=>{
    if(sql.includes("SELECT e.publication_status,e.status")) return {rows:[{
      publication_status:"unpublished",status:"active",permitted:true,can_manage_draw:false
    }]};
    if(sql.includes("FROM tournament_event_draws d")) return {rows:[]};
    return {rows:[]};
  });
  const draws=await createTournamentStore(database).listDraws("table-manager",eventId);
  const scope=calls.find(({sql})=>sql.includes("SELECT e.publication_status,e.status"));
  const projection=calls.find(({sql})=>sql.includes("FROM tournament_event_draws d"));
  assert.match(scope.sql,/breakdish_event_has_permission\(e\.id,\$2,'manage_tables'\)/);
  assert.match(projection.sql,/\$3::boolean OR \(\s*d\.status='confirmed'/);
  assert.deepEqual(projection.values,[eventId,false,false]);
  assert.deepEqual(draws,[]);
});

test("confirmed event draw projects a completed shared match result into the next knockout side",async()=>{
  const eventId="123e4567-e89b-42d3-a456-426614174130";
  const drawId="123e4567-e89b-42d3-a456-426614174131";
  const sourceFixtureId="123e4567-e89b-42d3-a456-426614174132";
  const nextFixtureId="123e4567-e89b-42d3-a456-426614174133";
  const sourceMatchId="123e4567-e89b-42d3-a456-426614174134";
  const winnerEntryId="123e4567-e89b-42d3-a456-426614174135";
  const loserEntryId="123e4567-e89b-42d3-a456-426614174136";
  const {calls,database}=mockDatabase(async(sql,values)=>{
    if(sql.includes("SELECT e.publication_status,e.status")) return {rows:[{
      publication_status:"published",status:"active",permitted:true,can_manage_draw:true
    }]};
    if(sql.includes("FROM tournament_event_draws d")) return {rows:[{
      id:drawId,version:1,selection_mode:"random",competition_format:"single_elimination",plate_enabled:false,
      status:"confirmed",created_at:"2026-11-22T10:00:00Z",confirmed_at:"2026-11-22T10:01:00Z"
    }]};
    if(sql.includes("FROM tournament_event_draw_entries de")) return {rows:[
      {entry_id:winnerEntryId,draw_kind:"main",position:1,label:"Winner"},
      {entry_id:loserEntryId,draw_kind:"main",position:2,label:"Opponent"}
    ]};
        if(sql.includes("FROM tournament_event_draw_fixtures fixture_row")) return {rows:[
      {id:sourceFixtureId,match_id:sourceMatchId,round_number:1,fixture_number:1,draw_kind:"main",stage:"knockout",
        side_one_entry_id:winnerEntryId,side_two_entry_id:loserEntryId,scheduled_at:"2026-11-22T18:30:00Z",
        match_status:"completed",home_score:1,away_score:0,winner_side:1},
      {id:nextFixtureId,match_id:null,round_number:2,fixture_number:1,draw_kind:"main",stage:"knockout",
        side_one_entry_id:null,side_two_entry_id:loserEntryId,side_one_source_fixture_id:sourceFixtureId,
        side_one_source_outcome:"winner",side_two_source_fixture_id:null,side_two_source_outcome:null,
        scheduled_at:"2026-11-23T18:30:00Z",match_status:null}
    ]};
    if(sql.includes("SELECT source_fixture.id AS fixture_id")) return {rows:[{
      fixture_id:sourceFixtureId,draw_kind:"main",round_number:1,match_id:sourceMatchId,draw_status:"confirmed",
      plate_enabled:false,linked_match_id:sourceMatchId,match_event_id:eventId,match_type:"tournament_flyer",
      status:"completed",winner_side:1
    }]};
    if(sql.includes("FROM match_participants match_participant")) return {rows:[{
      entry_id:winnerEntryId,user_id:"winner-account",confirmation_status:"confirmed"
    }]};
    if(sql.includes("FROM competition_entries entry_row")) return {rows:[{
      entry_id:values[0],identity_kind:"registered",user_id:values[0]===winnerEntryId?"winner-account":"opponent-account",confirmation_status:"confirmed"
    }]};
    return {rows:[]};
  });
  const draws=await createTournamentStore(database).listDraws("draw-manager",eventId);
  const fixtures=draws[0].fixtures;
  assert.equal(fixtures[0].matchId,sourceMatchId);
  assert.deepEqual(fixtures[0].result,{score:[1,0],winnerSide:1});
  assert.equal(fixtures[1].sideOne,"Winner");
  assert.equal(fixtures[1].sideOneIdentityKind,"registered");
  assert.equal(fixtures[1].sideOneResolved,true);
  assert.equal(fixtures[1].awaitsWinners,true);
  assert.ok(calls.some(({sql})=>sql.includes("match_row.status")&&sql.includes("match_row.match_type")),
    "Progression checks the saved match category and event identity before projecting its result.");
});

test("completed Main knockout results project event-local finishing positions without changing league standings",async()=>{
  const eventId="123e4567-e89b-42d3-a456-426614174140";
  const drawId="123e4567-e89b-42d3-a456-426614174141";
  const fixtureId="123e4567-e89b-42d3-a456-426614174142";
  const matchId="123e4567-e89b-42d3-a456-426614174143";
  const winnerEntry="123e4567-e89b-42d3-a456-426614174144";
  const loserEntry="123e4567-e89b-42d3-a456-426614174145";
  const {database,calls}=mockDatabase(async(sql,values)=>{
    if(sql.includes("SELECT e.publication_status,e.status"))return {rows:[{publication_status:"published",status:"completed",permitted:true,can_manage_draw:false}]};
    if(sql.includes("FROM tournament_event_draws d"))return {rows:[{
      id:drawId,version:1,selection_mode:"random",competition_format:"single_elimination",plate_enabled:false,
      plate_qualifying_round:null,status:"confirmed",created_at:"2026-12-20T09:00:00Z",confirmed_at:"2026-12-20T10:00:00Z"
    }]};
    if(sql.includes("FROM tournament_event_draw_entries de"))return {rows:[
      {entry_id:winnerEntry,draw_kind:"main",position:1,label:"Champion"},
      {entry_id:loserEntry,draw_kind:"main",position:2,label:"Finalist"}
    ]};
    if(sql.includes("FROM tournament_event_draw_fixtures fixture_row"))return {rows:[{
      id:fixtureId,match_id:matchId,round_number:1,fixture_number:1,draw_kind:"main",stage:"knockout",
      side_one_entry_id:winnerEntry,side_two_entry_id:loserEntry,side_one_source_fixture_id:null,
      side_one_source_outcome:null,side_two_source_fixture_id:null,side_two_source_outcome:null,
      match_status:"completed",home_score:3,away_score:1,winner_side:1
    }]};
    if(sql.includes("FROM competition_entries entry_row"))return {rows:[{
      entry_id:values[0],user_id:values[0]===winnerEntry?"winner-account":"finalist-account",confirmation_status:"confirmed"
    }]};
    return {rows:[]};
  });
  const draws=await createTournamentStore(database).listDraws(null,eventId);
  assert.deepEqual(draws[0].finishingPositions,[
    {label:"Champion",positionStart:1,positionEnd:1},
    {label:"Finalist",positionStart:2,positionEnd:2}
  ]);
  assert.doesNotMatch(calls.map(({sql})=>sql).join(" "),/league_standings|player_rankings/);
});

test("public venue queries expose verified address fields only",async()=>{
  const {calls,database}=mockDatabase(async(sql)=>{
    if(sql.includes("FROM venues WHERE verification_status='verified'")) return {rows:[{
      id:"venue-1",name:"Verified Hall",address_lines:["1 Pool Road"],town:"Leeds",postcode:"LS1 1AA",
      verification_status:"verified",created_at:"2026-10-24T10:00:00.000Z",verified_at:"2026-10-24T11:00:00.000Z",
      submitted_by:"private-user",source_details:{notes:"private reviewer note"}
    }]};
    return {rows:[]};
  });
  const venues=await createTournamentStore(database).listVerifiedVenues({postcode:"LS1 1AA"});
  assert.equal(calls[0].sql,"BEGIN READ ONLY");
  assert.match(calls[1].sql,/verification_status='verified'/);
  assert.deepEqual(calls[1].values,["LS11AA",null,50]);
  assert.deepEqual(venues,[{
    id:"venue-1",name:"Verified Hall",addressLines:["1 Pool Road"],town:"Leeds",postcode:"LS1 1AA",
    verificationStatus:"verified",submittedAt:"2026-10-24T10:00:00.000Z",verifiedAt:"2026-10-24T11:00:00.000Z"
  }]);
  assert.doesNotMatch(JSON.stringify(venues),/private-user|private reviewer note|sourceDetails/i);
});

test("public venue suggestions are not visible unless independently verified",async()=>{
  const {database,calls}=mockDatabase(async(sql)=>{
    if(sql.includes("FROM venues WHERE id=$1 AND verification_status='verified'")) return {rows:[]};
    return {rows:[]};
  });
  await assert.rejects(createTournamentStore(database).getVerifiedVenue("123e4567-e89b-42d3-a456-426614174001"),error=>error.status===404);
  assert.equal(calls[0].sql,"BEGIN READ ONLY");
  assert.ok(calls.some(({sql})=>sql.includes("verification_status='verified'")));
});

test("event-scoped table allocation requires a valid interval and transactionally maps reservation conflicts",async()=>{
  const {database,calls}=mockDatabase(async(sql,values)=>{
    if(sql.includes("SELECT * FROM tournament_events")) return {rows:[{id:values[0],status:"in_progress",registration_status:"closed"}]};
    if(sql.includes("breakdish_event_has_permission")) return {rows:[{permitted:true}]};
    if(sql.includes("SELECT id FROM venue_tables WHERE id=$1 AND venue_id=$2 FOR UPDATE")) return {rows:[{id:values[0]}]};
    if(sql.includes("FROM tournament_table_assignments") && sql.includes("venue_table_id=$1 AND status='reserved'")) return {rows:[]};
    if(sql.includes("INSERT INTO tournament_table_assignments")) {
      const error=new Error("private database detail"); error.code="23514"; throw error;
    }
    return {rows:[]};
  });
  const store=createTournamentStore(database);
  await assert.rejects(store.assignEventTable("organiser","123e4567-e89b-42d3-a456-426614174001",{
    matchId:"123e4567-e89b-42d3-a456-426614174002",venueId:"123e4567-e89b-42d3-a456-426614174003",
    venueTableId:"123e4567-e89b-42d3-a456-426614174004",startsAt:"2026-10-24T12:00:00Z",endsAt:"2026-10-24T11:00:00Z"
  }),error=>error.status===400);
  await assert.rejects(store.assignEventTable("organiser","123e4567-e89b-42d3-a456-426614174001",{
    matchId:"123e4567-e89b-42d3-a456-426614174002",venueId:"123e4567-e89b-42d3-a456-426614174003",
    venueTableId:"123e4567-e89b-42d3-a456-426614174004",startsAt:"2026-10-24T10:00:00Z",endsAt:"2026-10-24T11:00:00Z"
  }),error=>error.status===409&&/current state or permissions/.test(error.message));
  assert.ok(calls.some(({sql})=>sql.includes("INSERT INTO tournament_table_assignments")));
  assert.ok(calls.some(({sql})=>sql==="ROLLBACK"));
  assert.doesNotMatch(calls.map(({sql})=>sql).join(" "),/private database detail/);
});

test("event table inventory is restricted to authorised verified venues and active tables",async()=>{
  const eventId="123e4567-e89b-42d3-a456-426614174170";
  const {calls,database}=mockDatabase(async(sql)=>{
    if(sql.includes("SELECT * FROM tournament_events"))return {rows:[{id:eventId,status:"in_progress"}]};
    if(sql.includes("breakdish_event_has_permission"))return {rows:[{permitted:true}]};
    if(sql.includes("FROM tournament_event_venues event_venue_row"))return {rows:[{
      venue_id:"123e4567-e89b-42d3-a456-426614174171",venue_name:"Verified Hall",
      venue_table_id:"123e4567-e89b-42d3-a456-426614174172",table_number:3
    }]};
    return {rows:[]};
  });
  const tables=await createTournamentStore(database).listEventTableInventory("table-manager",eventId);
  assert.equal(calls[0].sql,"BEGIN READ ONLY");
  assert.deepEqual(tables,[{
    venue_id:"123e4567-e89b-42d3-a456-426614174171",venue_name:"Verified Hall",
    venue_table_id:"123e4567-e89b-42d3-a456-426614174172",table_number:3
  }]);
  const query=calls.find(({sql})=>sql.includes("FROM tournament_event_venues event_venue_row"));
  assert.match(query.sql,/verification_status='verified'/);
  assert.match(query.sql,/table_row\.active/);
});

function tableMoveFixture({collision=false,started=false,permitted=true}={}){
  const ids={event:"123e4567-e89b-42d3-a456-426614174180",assignment:"123e4567-e89b-42d3-a456-426614174181",
    match:"123e4567-e89b-42d3-a456-426614174182",venue:"123e4567-e89b-42d3-a456-426614174183",
    oldTable:"123e4567-e89b-42d3-a456-426614174184",newTable:"123e4567-e89b-42d3-a456-426614174185"};
  const start="2026-12-18T18:00:00.000Z",end="2026-12-18T19:00:00.000Z";
  const mocked=mockDatabase(async(sql,values)=>{
    if(sql.includes("SELECT * FROM tournament_events"))return {rows:[{id:ids.event,status:"in_progress"}]};
    if(sql.includes("breakdish_event_has_permission"))return {rows:[{permitted}]};
    if(sql.includes("FROM tournament_table_assignments assignment_row")&&sql.includes("fixture_row.draw_kind"))return {rows:[{
      id:ids.assignment,event_id:ids.event,match_id:ids.match,venue_id:ids.venue,venue_table_id:ids.oldTable,
      starts_at:start,ends_at:end,status:"reserved",match_status:"scheduled",started_at:started?start:null,
      scheduled_at:start,table_number:1,venue_name:"Verified Hall"
    }]};
    if(sql.includes("SELECT user_id,side FROM match_participants"))return {rows:[{user_id:"player-a",side:1},{user_id:"player-b",side:2}]};
    if(sql.includes("pg_advisory_xact_lock"))return {rows:[]};
    if(sql.includes("FROM tournament_table_assignments")&&sql.includes("participant_row.user_id=ANY"))return {rows:[]};
    if(sql.includes("FROM tournament_event_venues event_venue_row")&&sql.includes("FOR UPDATE OF table_row"))return {rows:[{id:ids.newTable}]};
    if(sql.includes("SELECT 1 FROM tournament_table_assignments")&&sql.includes("id<>$2"))return {rows:collision?[{present:true}]:[]};
    if(sql.includes("UPDATE tournament_table_assignments"))return {rows:[{id:ids.assignment}],rowCount:1};
    if(sql.includes("INSERT INTO tournament_table_assignments"))return {rows:[{
      id:"123e4567-e89b-42d3-a456-426614174186",event_id:ids.event,match_id:ids.match,venue_id:ids.venue,
      venue_table_id:ids.newTable,starts_at:start,ends_at:end,status:"reserved",assigned_at:"2026-12-18T10:00:00Z"
    }],rowCount:1};
    return {rows:[]};
  });
  return {ids,start,end,...mocked};
}

test("manual table movement releases and reallocates a scheduled fixture atomically with a reason",async()=>{
  const fixture=tableMoveFixture();
  const moved=await createTournamentStore(fixture.database).moveEventTable("table-manager",fixture.ids.event,fixture.ids.assignment,{
    venueId:fixture.ids.venue,venueTableId:fixture.ids.newTable,reason:"Move away from a table fault"
  });
  assert.equal(moved.status,"reserved");
  assert.equal(moved.previousAssignmentId,fixture.ids.assignment);
  const releaseIndex=fixture.calls.findIndex(({sql})=>sql.startsWith("UPDATE tournament_table_assignments"));
  const insertIndex=fixture.calls.findIndex(({sql})=>sql.startsWith("INSERT INTO tournament_table_assignments"));
  assert.ok(releaseIndex>=0&&insertIndex>releaseIndex,"The prior reservation is released before the replacement is inserted in one transaction.");
  assert.ok(fixture.calls.some(({sql,values})=>sql.startsWith("UPDATE tournament_table_assignments")&&/Manual table move/.test(values[3])));
  assert.ok(fixture.calls.some(({sql})=>sql==="COMMIT"));
  assert.ok(moved.allocationMode==="manual-move");
});

test("manual table movement stops before release on a collision, started match or missing permission",async(t)=>{
  for(const scenario of [{collision:true},{started:true},{permitted:false}])await t.test(JSON.stringify(scenario),async()=>{
    const fixture=tableMoveFixture(scenario);
    await assert.rejects(createTournamentStore(fixture.database).moveEventTable("table-manager",fixture.ids.event,fixture.ids.assignment,{
      venueId:fixture.ids.venue,venueTableId:fixture.ids.newTable,reason:"Move away from a table fault"
    }));
    assert.equal(fixture.calls.some(({sql})=>sql.startsWith("UPDATE tournament_table_assignments")),false);
    assert.equal(fixture.calls.some(({sql})=>sql.startsWith("INSERT INTO tournament_table_assignments")),false);
  });
});

const allocationEventId="123e4567-e89b-42d3-a456-426614174101";
const allocationMatchId="123e4567-e89b-42d3-a456-426614174102";
const allocationInterval={startsAt:"2026-12-12T12:00:00.000Z",endsAt:"2026-12-12T13:00:00.000Z"};

function allocationFixture(handlerOverrides={}) {
  const {database,calls}=mockDatabase(async(sql,values)=>{
    if(sql.includes("SELECT * FROM tournament_events")) return {rows:[{id:allocationEventId,status:"in_progress",registration_status:"closed"}]};
    if(sql.includes("breakdish_event_has_permission")) return {rows:[{permitted:true}]};
    if(sql.includes("FROM matches match_row")&&sql.includes("JOIN tournament_event_draw_fixtures")) return {rows:[{
      id:allocationMatchId,status:"scheduled",started_at:null,scheduled_at:null,fixture_id:"fixture-1",draw_kind:"main",draw_status:"confirmed"
    }]};
    if(sql.includes("JOIN venue_tables table_row")&&sql.includes("assignment_row.match_id=$2")) return {rows:[]};
    if(sql.includes("SELECT user_id,side FROM match_participants")) return {rows:[{user_id:"player-a",side:1},{user_id:"player-b",side:2}]};
    if(sql.includes("pg_advisory_xact_lock")) return {rows:[]};
    if(sql.includes("JOIN match_participants participant_row ON participant_row.match_id=assignment_row.match_id")) return handlerOverrides.playerOverlap
      ? {rows:[{present:true}]} : {rows:[]};
    if(sql.includes("JOIN match_participants participant_row ON participant_row.match_id=queue_row.match_id")) return handlerOverrides.playerQueueOverlap
      ? {rows:[{present:true}]} : {rows:[]};
    if(sql.includes("FROM tournament_event_match_queue") && sql.includes("status='queued'")) return handlerOverrides.queued || {rows:[]};
    if(sql.includes("DISTINCT ON (participant_row.user_id)")) return handlerOverrides.lastUsed || {rows:[{user_id:"player-a",venue_table_id:"table-1"}]};
    if(sql.includes("SELECT event_venue_row.venue_id")) return handlerOverrides.candidates || {rows:[{
      venue_id:"venue-1",venue_table_id:"table-2",table_number:2
    }]};
    if(sql.includes("UPDATE matches SET scheduled_at")) return {rows:[{id:allocationMatchId}]};
    if(sql.includes("INSERT INTO tournament_event_match_queue")) return {rows:[{
      id:"123e4567-e89b-42d3-a456-426614174103",event_id:allocationEventId,match_id:allocationMatchId,
      priority:100,requested_starts_at:allocationInterval.startsAt,requested_ends_at:allocationInterval.endsAt,
      requested_by:"table-manager",queue_reason:"No compliant active table is currently available.",status:"queued",
      created_at:"2026-12-01T12:00:00Z"
    }]};
    if(sql.includes("UPDATE tournament_event_match_queue")) return {rows:[{id:"queue-1",status:"promoted"}]};
    if(sql.includes("INSERT INTO tournament_table_assignments") && handlerOverrides.sharedReservationConflict) {
      const conflict = new Error("synthetic exclusion conflict");
      conflict.code = "23P01";
      throw conflict;
    }
    if(sql.includes("INSERT INTO tournament_table_assignments")) return {rows:[{
      id:"assignment-1",event_id:allocationEventId,match_id:allocationMatchId,venue_id:"venue-1",venue_table_id:"table-2",
      starts_at:allocationInterval.startsAt,ends_at:allocationInterval.endsAt,status:"reserved",assigned_at:"2026-12-01T12:00:00Z"
    }]};
    return {rows:[]};
  });
  return {database,calls};
}

test("automatic event allocation persists a rotation-safe shared table for the saved linked match",async()=>{
  const {database,calls}=allocationFixture();
  const assignment=await createTournamentStore(database).allocateEventMatchTable("table-manager",allocationEventId,{
    matchId:allocationMatchId,...allocationInterval
  });
  assert.equal(assignment.id,"assignment-1");
  assert.equal(assignment.tableNumber,2);
  assert.equal(assignment.allocationMode,"automatic");
  assert.equal(assignment.reused,false);
  assert.ok(calls.some(({sql})=>sql.includes("pg_advisory_xact_lock")),"Both registered participants are serialized across concurrent event allocations.");
  const lastUsedQuery=calls.find(({sql})=>sql.includes("DISTINCT ON (participant_row.user_id)"));
  assert.match(lastUsedQuery.sql,/assignment_row\.event_id=\$1/,"Main and Plate rotation reads one shared event inventory history.");
  assert.match(lastUsedQuery.sql,/prior_match\.started_at IS NOT NULL/,"Only a table used by an actually started prior match affects rotation.");
  const candidateQuery=calls.find(({sql})=>sql.includes("SELECT event_venue_row.venue_id"));
  assert.match(candidateQuery.sql,/verification_status='verified'/);
  assert.match(candidateQuery.sql,/venue_table_row\.active/);
  assert.match(candidateQuery.sql,/FOR UPDATE OF venue_table_row SKIP LOCKED/);
  assert.ok(calls.some(({sql})=>sql.includes("UPDATE matches SET scheduled_at")),"The saved scoreboard receives the confirmed slot start.");
  assert.ok(calls.some(({sql})=>sql.includes("INSERT INTO tournament_table_assignments")),"The reservation is persisted through the existing audited table-assignment relation.");
});

test("automatic event allocation refuses a player overlap before selecting a physical table",async()=>{
  const {database,calls}=allocationFixture({playerOverlap:true});
  await assert.rejects(createTournamentStore(database).allocateEventMatchTable("table-manager",allocationEventId,{
    matchId:allocationMatchId,...allocationInterval
  }),error=>error.status===409&&/player already has an assigned match/.test(error.message));
  assert.equal(calls.some(({sql})=>sql.includes("SELECT event_venue_row.venue_id")),false);
  assert.equal(calls.some(({sql})=>sql.includes("INSERT INTO tournament_table_assignments")),false);
  assert.ok(calls.some(({sql})=>sql==="ROLLBACK"));
});

test("automatic event allocation refuses a time conflict with another queued Main or Plate fixture",async()=>{
  const {database,calls}=allocationFixture({playerQueueOverlap:true});
  await assert.rejects(createTournamentStore(database).allocateEventMatchTable("table-manager",allocationEventId,{
    matchId:allocationMatchId,...allocationInterval
  }),error=>error.status===409&&/queued match during this time/.test(error.message));
  assert.equal(calls.some(({sql})=>sql.includes("SELECT event_venue_row.venue_id")),false);
  assert.equal(calls.some(({sql})=>sql.includes("INSERT INTO tournament_event_match_queue")),false);
  assert.ok(calls.some(({sql})=>sql==="ROLLBACK"));
});

test("automatic event allocation queues a fixture when rotation rules leave no compliant table",async()=>{
  const {database,calls}=allocationFixture({
    lastUsed:{rows:[{user_id:"player-a",venue_table_id:"table-1"},{user_id:"player-b",venue_table_id:"table-2"}]},
    candidates:{rows:[]}
  });
  const outcome=await createTournamentStore(database).allocateEventMatchTable("table-manager",allocationEventId,{
    matchId:allocationMatchId,...allocationInterval
  });
  assert.equal(outcome.status,"queued");
  assert.equal(outcome.allocationMode,"queued");
  assert.ok(calls.some(({sql})=>sql.includes("UPDATE matches SET scheduled_at")),"The fixture receives the requested durable schedule before queuing.");
  assert.ok(calls.some(({sql,values})=>sql.includes("INSERT INTO tournament_event_match_queue")&&values[1]===allocationMatchId));
  assert.equal(calls.some(({sql})=>sql.includes("INSERT INTO tournament_table_assignments")),false);
  assert.ok(calls.some(({sql})=>sql==="COMMIT"));
});

test("automatic event allocation rolls back a concurrent shared-reservation conflict and queues safely",async()=>{
  const {database,calls}=allocationFixture({sharedReservationConflict:true});
  const outcome=await createTournamentStore(database).allocateEventMatchTable("table-manager",allocationEventId,{
    matchId:allocationMatchId,...allocationInterval
  });
  assert.equal(outcome.status,"queued");
  assert.equal(outcome.allocationMode,"queued");
  const savepoint=calls.findIndex(({sql})=>sql==="SAVEPOINT flyer_shared_reservation_attempt");
  const insert=calls.findIndex(({sql})=>sql.includes("INSERT INTO tournament_table_assignments"));
  const rollback=calls.findIndex(({sql})=>sql==="ROLLBACK TO SAVEPOINT flyer_shared_reservation_attempt");
  const queue=calls.findIndex(({sql})=>sql.includes("INSERT INTO tournament_event_match_queue"));
  assert.ok(savepoint>=0&&insert>savepoint&&rollback>insert&&queue>rollback,
    "A serialized database conflict is recovered only after the assignment and schedule update are rolled back to the savepoint.");
  assert.ok(calls.some(({sql})=>sql==="COMMIT"),"The durable queue entry commits after the isolated allocation attempt rolls back.");
});

test("event queue requests validate scoped access, priority reasons and cancellation reasons before writes",async()=>{
  const eventId=allocationEventId,queueId="123e4567-e89b-42d3-a456-426614174104";
  const {database,calls}=mockDatabase(async(sql,values)=>{
    if(sql.includes("SELECT * FROM tournament_events"))return {rows:[{id:eventId,status:"in_progress"}]};
    if(sql.includes("breakdish_event_has_permission"))return {rows:[{permitted:true}]};
    if(sql.includes("UPDATE tournament_event_match_queue")&&sql.includes("SET priority"))return {rows:[{id:queueId,event_id:eventId,match_id:allocationMatchId,priority:2,status:"queued"}]};
    if(sql.includes("UPDATE tournament_event_match_queue")&&sql.includes("SET status='cancelled'"))return {rows:[{id:queueId,event_id:eventId,match_id:allocationMatchId,priority:2,status:"cancelled"}]};
    return {rows:[]};
  });
  const store=createTournamentStore(database);
  assert.equal((await store.changeEventMatchQueuePriority("table-manager",eventId,queueId,2,"Earlier slot requested")).priority,2);
  assert.equal((await store.cancelEventMatchQueue("table-manager",eventId,queueId,"Fixture no longer required")).status,"cancelled");
  await assert.rejects(store.changeEventMatchQueuePriority("table-manager",eventId,queueId,1001,"Out of range request"),error=>error.status===400);
  await assert.rejects(store.cancelEventMatchQueue("table-manager",eventId,queueId,"short"),error=>error.status===400);
  assert.deepEqual(calls.filter(({sql})=>sql.includes("UPDATE tournament_event_match_queue")).map(({values})=>values.slice(-2)),[
    ["table-manager","Earlier slot requested"],
    ["table-manager","Fixture no longer required"]
  ]);
  assert.ok(calls.some(({sql})=>sql==="COMMIT"));
});

test("queue promotion rechecks the current manager permission and attributes promotion to that actor",async()=>{
  const queueId="123e4567-e89b-42d3-a456-426614174105";
  const {database,calls}=mockDatabase(async(sql,values)=>{
    if(sql.includes("SELECT id FROM tournament_events WHERE id=$1"))return {rows:[{id:allocationEventId}]};
    if(sql.includes("SELECT * FROM tournament_events"))return {rows:[{id:allocationEventId,status:"in_progress"}]};
    if(sql.includes("breakdish_event_has_permission"))return {rows:[{permitted:true}]};
    if(sql.includes("FROM tournament_event_match_queue")&&sql.includes("ORDER BY priority,created_at,id"))return {rows:[{
      id:queueId,match_id:allocationMatchId,requested_by:"former-table-manager",
      requested_starts_at:allocationInterval.startsAt,requested_ends_at:allocationInterval.endsAt
    }]};
    if(sql.includes("FROM matches match_row")&&sql.includes("JOIN tournament_event_draw_fixtures"))return {rows:[{
      id:allocationMatchId,status:"scheduled",started_at:null,scheduled_at:allocationInterval.startsAt,
      fixture_id:"fixture-1",draw_kind:"plate",draw_status:"confirmed"
    }]};
    if(sql.includes("FROM tournament_table_assignments assignment_row")&&sql.includes("match_id=$2"))return {rows:[]};
    if(sql.includes("FROM tournament_event_match_queue")&&sql.includes("WHERE event_id=$1 AND match_id=$2"))return {rows:[{
      id:queueId,event_id:allocationEventId,match_id:allocationMatchId,priority:5,
      requested_starts_at:allocationInterval.startsAt,requested_ends_at:allocationInterval.endsAt,
      requested_by:"former-table-manager",queue_reason:"No compliant active table is currently available.",status:"queued"
    }]};
    if(sql.includes("SELECT user_id,side FROM match_participants"))return {rows:[{user_id:"player-a",side:1},{user_id:"player-b",side:2}]};
    if(sql.includes("pg_advisory_xact_lock"))return {rows:[]};
    if(sql.includes("JOIN match_participants participant_row ON participant_row.match_id=assignment_row.match_id"))return {rows:[]};
    if(sql.includes("DISTINCT ON (participant_row.user_id)"))return {rows:[]};
    if(sql.includes("SELECT event_venue_row.venue_id"))return {rows:[{venue_id:"venue-1",venue_table_id:"table-2",table_number:2}]};
    if(sql.includes("INSERT INTO tournament_table_assignments"))return {rows:[{
      id:"123e4567-e89b-42d3-a456-426614174106",event_id:allocationEventId,match_id:allocationMatchId,
      venue_id:"venue-1",venue_table_id:"table-2",starts_at:allocationInterval.startsAt,
      ends_at:allocationInterval.endsAt,status:"reserved",assigned_at:"2026-12-01T12:00:00Z"
    }]};
    return {rows:[]};
  });
  const store=createTournamentStore(database);
  const promoted=await store.promoteAvailableEventMatchQueue(allocationEventId,"current-table-manager");
  assert.equal(promoted.length,1);
  assert.equal(promoted[0].allocationMode,"automatic");
  assert.ok(calls.some(({sql,values})=>sql.includes("set_config('breakdish.actor_user_id'")&&values[0]==="current-table-manager"),
    "A currently authorized manager performs and is recorded as the promotion actor, even when another manager created the queue entry.");
  assert.ok(calls.some(({sql,values})=>sql.includes("breakdish_event_has_permission")&&values[1]==="current-table-manager"),
    "Current event-scoped table permission is checked before scanning queued entries.");
  assert.ok(calls.some(({sql})=>sql.includes("UPDATE tournament_event_match_queue")&&sql.includes("status='promoted'")));
  assert.ok(calls.some(({sql})=>sql.includes("fixture_row.draw_kind")),"Main and Plate use the same saved-match allocator and physical inventory.");
  assert.ok(calls.some(({sql})=>sql==="BEGIN READ ONLY"),"The queue scan is a read-only preflight before per-match write transactions.");
  assert.equal(calls.some(({sql})=>sql.includes("SELECT id FROM tournament_events WHERE id=$1 FOR")),false,
    "The read-only scan does not request a row lock before the allocator rechecks current state.");
  const denied=mockDatabase(async(sql)=>{
    if(sql.includes("SELECT id FROM tournament_events WHERE id=$1"))return {rows:[{id:allocationEventId}]};
    if(sql.includes("breakdish_event_has_permission"))return {rows:[{permitted:false}]};
    return {rows:[]};
  });
  await assert.rejects(createTournamentStore(denied.database).promoteAvailableEventMatchQueue(allocationEventId,"revoked-table-manager"),
    error=>error.status===403);
  assert.equal(denied.calls.some(({sql})=>sql.includes("FROM tournament_event_match_queue")&&sql.includes("ORDER BY priority")),false,
    "A revoked table manager is denied before queue contents are read.");
  const noActor=mockDatabase(async()=>({rows:[]}));
  await assert.rejects(createTournamentStore(noActor.database).promoteAvailableEventMatchQueue(allocationEventId),error=>error.status===401);
  assert.equal(noActor.calls.length,0,"Queue promotion requires a caller before database access.");
});

test("automatic event allocation is idempotent for the exact saved interval and fails on a changed interval",async()=>{
  const {database,calls}=allocationFixture({});
  const clientWithExisting=mockDatabase(async(sql,values)=>{
    if(sql.includes("SELECT * FROM tournament_events")) return {rows:[{id:allocationEventId,status:"in_progress"}]};
    if(sql.includes("breakdish_event_has_permission")) return {rows:[{permitted:true}]};
    if(sql.includes("FROM matches match_row")) return {rows:[{id:allocationMatchId,status:"scheduled",started_at:null,scheduled_at:allocationInterval.startsAt,draw_kind:"main",draw_status:"confirmed"}]};
    if(sql.includes("JOIN venue_tables table_row")&&sql.includes("assignment_row.match_id=$2")) return {rows:[{
      id:"assignment-existing",event_id:allocationEventId,match_id:allocationMatchId,venue_id:"venue-1",venue_table_id:"table-3",
      table_number:3,starts_at:allocationInterval.startsAt,ends_at:allocationInterval.endsAt,status:"reserved"
    }]};
    return {rows:[]};
  });
  const reused=await createTournamentStore(clientWithExisting.database).allocateEventMatchTable("table-manager",allocationEventId,{
    matchId:allocationMatchId,...allocationInterval
  });
  assert.equal(reused.id,"assignment-existing");
  assert.equal(reused.reused,true);
  assert.equal(clientWithExisting.calls.some(({sql})=>sql.includes("INSERT INTO tournament_table_assignments")),false);
  await assert.rejects(createTournamentStore(clientWithExisting.database).allocateEventMatchTable("table-manager",allocationEventId,{
    matchId:allocationMatchId,startsAt:allocationInterval.startsAt,endsAt:"2026-12-12T14:00:00Z"
  }),error=>error.status===409&&/different active table assignment/.test(error.message));
});
