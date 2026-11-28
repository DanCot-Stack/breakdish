import test from "node:test";
import assert from "node:assert/strict";
import { createMatchStore } from "./match-store.js";

test("public latest-result query is read-only, bounded, official and excludes test records", async () => {
  const statements = [];
  const client = {
    async query(sql) { statements.push(String(sql)); return { rows: [] }; },
    release() {}
  };
  const store = createMatchStore({ async connect() { return client; } });
  assert.deepEqual(await store.listMatches({}, null, { publicLatestResults: true }), []);
  assert.equal(statements[0], "BEGIN READ ONLY");
  const query = statements.find((sql) => sql.includes("FROM match_scoreboard sb"));
  assert.ok(query);
  assert.match(query, /sb\.status = 'completed'/);
  assert.match(query, /sb\.is_official = true/);
  assert.match(query, /m\.test_only = false/);
  assert.match(query, /sb\.match_type IN \('team_league', 'singles_league', 'doubles_league'\)/);
  assert.match(query, /ORDER BY sb\.completed_at DESC NULLS LAST, sb\.match_id LIMIT 5/);
  assert.equal(statements.at(-1), "COMMIT");
});

test("current Flyer owners and result managers can operate the shared scoreboard; revoked roles cannot", async (t) => {
  const eventId = "123e4567-e89b-42d3-a456-426614174201";
  const matchId = "123e4567-e89b-42d3-a456-426614174202";
  const ownerId = "event-owner";
  const managerId = "event-result-manager";
  const outsiderId = "unassigned-user";

  async function readMatch(actorId, currentAuthority) {
    const statements = [];
    const match = {
      id: matchId, match_type: "tournament_flyer", status: "scheduled", league_id: null,
      season_id: null, home_team_id: null, away_team_id: null, tournament_event_id: eventId,
      is_official: false, created_by: ownerId, test_only: false, confirmation_mode: "both_sides",
      scheduled_at: "2026-12-15T12:00:00.000Z", started_at: null
    };
    const projection = {
      match_id: matchId, match_type: "tournament_flyer", status: "scheduled", league_id: null,
      season_id: null, division_id: null, home_team_id: null, away_team_id: null,
      tournament_event_id: eventId, is_official: false, test_only: false, confirmation_mode: "both_sides",
      race_to: 2, scheduled_at: match.scheduled_at, venue: "Test Club", frames_total: 3,
      frames_completed: 0, frames_remaining: 3, home_score: 0, away_score: 0, winner_side: null,
      created_at: "2026-12-01T12:00:00.000Z", started_at: null, completed_at: null,
      home_side_name: "Player One", away_side_name: "Player Two"
    };
    const client = {
      async query(sql, values = []) {
        const statement = String(sql);
        statements.push({ sql: statement, values });
        if (["BEGIN", "COMMIT", "ROLLBACK"].includes(statement) || statement.startsWith("SELECT set_config")) {
          return { rows: [] };
        }
        if (statement.includes("SELECT m.id, m.match_type, m.status")) return { rows: [match] };
        if (statement.includes("FROM match_scoreboard sb")) return { rows: [projection] };
        if (statement.includes("FROM match_frames f")) return { rows: [] };
        if (statement.includes("FROM match_confirmations")) return { rows: [] };
        if (statement.includes("FROM match_disputes d")) return { rows: [] };
        if (statement.includes("FROM match_participants")) return { rows: [] };
        if (statement.includes("FROM tournament_events WHERE id = $1 AND created_by = $2")) {
          return { rows: values[1] === ownerId ? [{ created_by: ownerId }] : [] };
        }
        if (statement.includes("FROM tournament_event_assignments assignment_row")) {
          const permission = values[2];
          const permitted = values[1] === managerId && currentAuthority === permission;
          return { rows: permitted ? [{ permitted: 1 }] : [] };
        }
        if (statement.includes("SELECT 1 WHERE $2 = (SELECT created_by")) return { rows: [] };
        throw new Error(`Unexpected event operator query: ${statement.slice(0, 100)}`);
      },
      release() { statements.push({ sql: "RELEASE", values: [] }); }
    };
    const result = await createMatchStore({ async connect() { return client; } }).getMatch(matchId, actorId);
    return { result, statements };
  }

  await t.test("immutable event creator may operate without being a match participant", async () => {
    const { result } = await readMatch(ownerId, "owner");
    assert.equal(result.permissions.canOperate, true);
    assert.equal(result.permissions.canStart, true);
  });

  for (const permission of ["manage_draw", "manage_disputes"]) {
    await t.test(`currently assigned ${permission} event administrator may operate`, async () => {
      const { result, statements } = await readMatch(managerId, permission);
      assert.equal(result.permissions.canOperate, true);
      assert.equal(result.permissions.canStart, true);
      assert.ok(statements.some(({ sql, values }) => sql.includes("FROM tournament_event_assignments assignment_row")
        && values[2] === permission), "The event-scoped operational permission is checked server-side.");
    });
  }

  await t.test("a different event permission does not authorize scoreboard operations", async () => {
    const { result } = await readMatch(managerId, "manage_entries");
    assert.equal(result.permissions.canOperate, false);
    assert.equal(result.permissions.canStart, false);
  });

  await t.test("revoked or unrelated users receive no scoreboard operation controls", async () => {
    const revoked = await readMatch(managerId, "revoked");
    const outsider = await readMatch(outsiderId, "none");
    for (const { result } of [revoked, outsider]) {
      assert.equal(result.permissions.canOperate, false);
      assert.equal(result.permissions.canStart, false);
    }
  });
});

test("Flyer scoreboard mutation locks the current event permission and rejects revoked managers", async (t) => {
  const eventId = "123e4567-e89b-42d3-a456-426614174211";
  const matchId = "123e4567-e89b-42d3-a456-426614174212";
  const ownerId = "flyer-owner";
  const managerId = "flyer-result-manager";

  async function startAs(actorId, managerPermission) {
    const statements = [];
    const match = {
      id: matchId, match_type: "tournament_flyer", status: "scheduled", league_id: null,
      season_id: null, home_team_id: null, away_team_id: null, tournament_event_id: eventId,
      is_official: false, created_by: ownerId, test_only: false, confirmation_mode: "both_sides",
      scheduled_at: null, started_at: null
    };
    const client = {
      async query(sql, values = []) {
        const statement = String(sql);
        statements.push({ sql: statement, values });
        if (["BEGIN", "COMMIT", "ROLLBACK"].includes(statement) || statement.startsWith("SELECT set_config")) {
          return { rows: [] };
        }
        if (statement.includes("SELECT m.id, m.match_type, m.status")) return { rows: [match] };
        if (statement.includes("FROM match_scoreboard sb")) {
          return { rows: [{
            match_id: matchId, match_type: "tournament_flyer", status: match.status,
            tournament_event_id: eventId, created_by: ownerId, is_official: false, test_only: false,
            frames_total: 1, frames_completed: 0, frames_remaining: 1,
            home_score: 0, away_score: 0, winner_side: null
          }] };
        }
        if (statement.startsWith("SELECT 1 FROM match_participants")) return { rows: [] };
        if (statement.includes("FROM tournament_events WHERE id = $1 AND created_by = $2")) {
          return { rows: values[1] === ownerId ? [{ id: ownerId }] : [] };
        }
        if (statement.includes("FROM tournament_event_assignments assignment_row")) {
          return { rows: values[1] === managerId && managerPermission === values[2] ? [{ id: "assignment" }] : [] };
        }
        if (statement.startsWith("UPDATE matches SET status = 'in_progress'")) {
          match.status = "in_progress";
          return { rows: [] };
        }
        if (statement.includes("FROM match_frames f") || statement.includes("FROM match_confirmations")
          || statement.includes("FROM match_disputes d")) return { rows: [] };
        if (statement.includes("SELECT 1 WHERE $2 = (SELECT created_by")) return { rows: [] };
        throw new Error(`Unexpected Flyer mutation query: ${statement.slice(0, 100)}`);
      },
      release() {}
    };
    const store = createMatchStore({ async connect() { return client; } });
    const result = await store.startMatch(matchId, actorId);
    if (!result) throw new Error(`startMatch returned null; observed ${statements.map(({ sql }) => sql.slice(0, 80)).join(" | ")}`);
    return { result, statements };
  }

  await t.test("owner can start an event match", async () => {
    const { result } = await startAs(ownerId, null);
    assert.equal(result.match.status, "in_progress");
  });
  await t.test("active draw manager can start under a locked event assignment", async () => {
    const { result, statements } = await startAs(managerId, "manage_draw");
    assert.equal(result.match.status, "in_progress");
    assert.ok(statements.some(({ sql, values }) => sql.includes("FOR SHARE OF assignment_row")
      && values[2] === "manage_draw"));
  });
  await t.test("revoked result manager is denied before match mutation", async () => {
    let error;
    try { await startAs(managerId, null); } catch (caught) { error = caught; }
    assert.equal(error?.status, 403);
  });
});

test("Flyer match audit history is available to current event-scoped operators only", async (t) => {
  const matchId = "123e4567-e89b-42d3-a456-426614174080";
  const eventId = "123e4567-e89b-42d3-a456-426614174081";
  const match = {
    id: matchId, match_type: "tournament_flyer", status: "completed", league_id: null,
    season_id: null, division_id: null, home_team_id: null, away_team_id: null,
    tournament_event_id: eventId, created_by: "event-owner"
  };

  for (const allowed of [true, false]) {
    await t.test(allowed ? "manage_draw manager reads the event audit" : "unrelated account is denied before the audit projection", async () => {
      const statements = [];
      const client = {
        async query(sql, values = []) {
          const statement = String(sql);
          statements.push({ sql: statement, values });
          if (["BEGIN", "COMMIT", "ROLLBACK"].includes(statement) || statement.startsWith("SELECT set_config")) return { rows: [] };
          if (statement.includes("SELECT m.id, m.match_type, m.status")) return { rows: [match] };
          if (statement.includes("SELECT 1 WHERE $2 = (SELECT created_by FROM matches")) {
            assert.match(statement, /breakdish_event_has_permission\(event_row\.id,\$2,'manage_draw'\)/);
            assert.match(statement, /breakdish_event_has_permission\(event_row\.id,\$2,'manage_disputes'\)/);
            return { rows: allowed ? [{ authorized: 1 }] : [] };
          }
          if (statement.includes("SELECT a.id, a.frame_number, a.actor_user_id, a.action_type")) {
            return { rows: [{ id: 1, frame_number: 1, actor_user_id: "scorer", action_type: "frame_result_entered", occurred_at: "2026-11-27T12:00:00Z" }] };
          }
          throw new Error(`Unexpected event-audit query: ${statement.slice(0, 100)}`);
        },
        release() {}
      };
      const store = createMatchStore({ async connect() { return client; } });
      if (allowed) {
        const audit = await store.getAudit(matchId, "draw-manager");
        assert.equal(audit.length, 1);
        assert.equal(audit[0].action_type, "frame_result_entered");
      } else {
        await assert.rejects(store.getAudit(matchId, "unrelated-user"), (error) => error.status === 403);
        assert.equal(statements.some(({ sql }) => sql.includes("SELECT a.id, a.frame_number")), false);
      }
    });
  }
});

test("ordinary Practice creation is rejected by Match Store before any database work", async () => {
  let connected = false;
  const store = createMatchStore({ async connect() { connected = true; throw new Error("must not connect"); } });
  await assert.rejects(store.createMatch("actor", {
    type: "practice", raceTo: 1, frames: [{ type: "singles" }],
    participants: [{ userId: "actor", side: 1 }, { userId: "arbitrary-player", side: 2 }]
  }), (error) => error.status === 403 && /confirmed player invitation/.test(error.message));
  assert.equal(connected, false);
});

test("confirmed Singles draw fixture creates one genuine shared-engine match from saved entrants", async () => {
  const eventId = "123e4567-e89b-42d3-a456-426614174110";
  const drawId = "123e4567-e89b-42d3-a456-426614174111";
  const fixtureId = "123e4567-e89b-42d3-a456-426614174112";
  const entryOne = "123e4567-e89b-42d3-a456-426614174113";
  const entryTwo = "123e4567-e89b-42d3-a456-426614174114";
  const matchId = "123e4567-e89b-42d3-a456-426614174115";
  const statements = [];
  const client = {
    async query(sql, values = []) {
      const statement = String(sql);
      statements.push({ sql: statement, values });
      if (["BEGIN", "COMMIT", "ROLLBACK"].includes(statement) || statement.startsWith("SELECT set_config")) return { rows: [] };
      if (statement.includes("SELECT id, created_by, status, registration_status, competition_type, rules_snapshot, venue FROM tournament_events")) {
        return { rows: [{ id: eventId, created_by: "event-owner", status: "active", registration_status: "closed", competition_type: "singles", rules_snapshot: { raceTo: 1 }, venue: "Verified club" }] };
      }
      if (statement.includes("SELECT breakdish_event_has_permission($1,$2,'manage_draw')")) return { rows: [{ permitted: true }] };
      if (statement.includes("FROM tournament_event_draw_fixtures fixture_row")) {
        return { rows: [{ id: fixtureId, draw_id: drawId, draw_kind: "main", draw_status: "confirmed", match_id: null,
          is_superseded: false,
          side_one_entry_id: entryOne, side_two_entry_id: entryTwo,
          side_one_source_fixture_id: null, side_one_source_outcome: null,
          side_two_source_fixture_id: null, side_two_source_outcome: null, scheduled_at: "2026-11-22T18:30:00.000Z" }] };
      }
      if (statement.includes("FROM competition_entries entry_row")) {
        const entryId = values[0];
        return { rows: [{ entry_id: entryId, user_id: entryId === entryOne ? "player-one" : "player-two", confirmation_status: "confirmed" }] };
      }
      if (statement.includes("INSERT INTO matches(")) return { rows: [{ id: matchId }] };
      if (statement.includes("INSERT INTO match_participants")) return { rows: [], rowCount: 1 };
      if (statement.includes("INSERT INTO match_format_snapshots")) return { rows: [{ id: "snapshot-id" }] };
      if (statement.includes("INSERT INTO match_format_snapshot_frames")) return { rows: [], rowCount: 1 };
      if (statement.includes("UPDATE tournament_event_draw_fixtures SET match_id")) return { rows: [{ id: fixtureId }], rowCount: 1 };
      if (statement.includes("FROM match_scoreboard sb")) return { rows: [{
        match_id: matchId, match_type: "tournament_flyer", status: "scheduled", tournament_event_id: eventId,
        tournament_name: "Saved singles event", is_official: false, test_only: false, confirmation_mode: "both_sides",
        race_to: 1,
        home_side_name: "Player One", away_side_name: "Player Two", frames_total: 1, frames_completed: 0,
        frames_remaining: 1, home_score: 0, away_score: 0, winner_side: null
      }] };
      if (statement.includes("FROM match_frames f") || statement.includes("FROM match_confirmations")
          || statement.includes("FROM match_disputes d")) return { rows: [] };
      throw new Error(`Unexpected fixture-match source query: ${statement.slice(0, 80)}`);
    },
    release() { this.released = true; }
  };
  const store = createMatchStore({ async connect() { return client; } });
  const result = await store.createMatch("event-draw-manager", {
    type: "tournament_flyer", tournamentEventId: eventId, drawId, drawFixtureId: fixtureId, formatName: "Saved Singles event format"
  }, { eventFixture: true });

  assert.equal(result.match.id, matchId);
  assert.equal(result.match.type, "tournament_flyer");
  assert.equal(result.match.raceTo, 1);
  const savedMatchInsert = statements.find(({ sql }) => sql.includes("INSERT INTO matches("));
  assert.match(statements.find(({ sql }) => sql.includes("FROM tournament_event_draw_fixtures fixture_row")).sql,
    /FOR UPDATE OF draw_row, fixture_row/);
  assert.equal(savedMatchInsert.values[7], "2026-11-22T18:30:00.000Z",
    "The shared match inherits the immutable confirmed fixture's persisted schedule.");
  const participants = statements.filter(({ sql }) => sql.includes("INSERT INTO match_participants"));
  assert.deepEqual(participants.map(({ values }) => values.slice(1, 3)), [["player-one", 1], ["player-two", 2]]);
  assert.deepEqual(statements.find(({ sql }) => sql.includes("UPDATE tournament_event_draw_fixtures SET match_id")).values,
    [fixtureId, drawId, matchId]);
  assert.ok(statements.some(({ sql }) => sql === "COMMIT"), "Match rows and immutable fixture link commit in one transaction.");
  assert.equal(client.released, true);
});

test("the default Flyer runtime keeps its HTTP 409 guest lifecycle guard until the candidate is enabled",async()=>{
  const eventId="123e4567-e89b-42d3-a456-426614174190";
  const drawId="123e4567-e89b-42d3-a456-426614174191";
  const fixtureId="123e4567-e89b-42d3-a456-426614174192";
  const guestEntry="123e4567-e89b-42d3-a456-426614174193";
  const registeredEntry="123e4567-e89b-42d3-a456-426614174194";
  const statements=[];
  const previous=process.env.BREAKDISH_EVENT_GUEST_ENTRANTS_ENABLED;
  process.env.BREAKDISH_EVENT_GUEST_ENTRANTS_ENABLED="true";
  const client={
    async query(sql,values=[]){
      const statement=String(sql); statements.push({sql:statement,values});
      if(["BEGIN","ROLLBACK","COMMIT"].includes(statement)||statement.startsWith("SELECT set_config")) return {rows:[]};
      if(statement.includes("SELECT id, created_by, status, registration_status, competition_type, rules_snapshot, venue FROM tournament_events")) {
        return {rows:[{id:eventId,created_by:"owner",status:"active",registration_status:"closed",competition_type:"singles",rules_snapshot:{raceTo:1},venue:"Verified venue"}]};
      }
      if(statement.includes("SELECT breakdish_event_has_permission($1,$2,'manage_draw')")) return {rows:[{permitted:true}]};
      if(statement.includes("FROM tournament_event_draw_fixtures fixture_row")) return {rows:[{
        id:fixtureId,draw_id:drawId,draw_kind:"main",draw_status:"confirmed",match_id:null,
        side_one_entry_id:guestEntry,side_two_entry_id:registeredEntry,side_one_source_fixture_id:null,
        side_one_source_outcome:null,side_two_source_fixture_id:null,side_two_source_outcome:null,scheduled_at:"2026-12-15T12:00:00Z"
      }]};
      if(statement.includes("FROM competition_entries entry_row")) return {rows:[values[0]===guestEntry
        ?{entry_id:guestEntry,identity_kind:"guest",guest_display_name:"Visiting Player",user_id:null,confirmation_status:null}
        :{entry_id:registeredEntry,identity_kind:"registered",guest_display_name:null,user_id:"player-two",confirmation_status:"confirmed"}]};
      throw new Error(`Unexpected guest fixture query: ${statement.slice(0,80)}`);
    },
    release(){this.released=true;}
  };
  try {
    const store=createMatchStore({async connect(){return client;}});
    await assert.rejects(store.createMatch("event-manager",{
      type:"tournament_flyer",tournamentEventId:eventId,drawId,drawFixtureId:fixtureId,formatName:"Flyer Race to 1"
    },{eventFixture:true}),error=>error.status===409&&/guest-side Match Engine scoring and result confirmation are not enabled/i.test(error.message));
    assert.equal(statements.some(({sql})=>sql.includes("INSERT INTO matches(")),false);
    assert.equal(statements.some(({sql})=>sql.includes("INSERT INTO match_participants")),false);
    assert.ok(statements.some(({sql})=>sql==="ROLLBACK"));
    assert.equal(client.released,true);
  } finally {
    if(previous===undefined) delete process.env.BREAKDISH_EVENT_GUEST_ENTRANTS_ENABLED;
    else process.env.BREAKDISH_EVENT_GUEST_ENTRANTS_ENABLED=previous;
  }
});

test("an event manager can attest guest match results only for the organizer side",async(t)=>{
  const previous={entrants:process.env.BREAKDISH_EVENT_GUEST_ENTRANTS_ENABLED,engine:process.env.BREAKDISH_EVENT_GUEST_MATCH_ENGINE_ENABLED};
  process.env.BREAKDISH_EVENT_GUEST_ENTRANTS_ENABLED="true";
  process.env.BREAKDISH_EVENT_GUEST_MATCH_ENGINE_ENABLED="true";
  const eventId="123e4567-e89b-42d3-a456-426614174203";
  const matchId="123e4567-e89b-42d3-a456-426614174204";
  try {
    await t.test("authorized manager records exactly one side-one attestation",async()=>{
      const calls=[];
      const match={id:matchId,match_type:"tournament_flyer",status:"awaiting_confirmation",league_id:null,
        season_id:null,home_team_id:null,away_team_id:null,tournament_event_id:eventId,is_official:false,
        created_by:"event-owner",test_only:false,confirmation_mode:"event_organizer_attestation",scheduled_at:null,started_at:null};
      const client={async query(sql,values=[]){
        const statement=String(sql);calls.push({sql:statement,values});
        if(["BEGIN","COMMIT","ROLLBACK"].includes(statement)||statement.startsWith("SELECT set_config"))return {rows:[]};
        if(statement.includes("SELECT m.id, m.match_type, m.status"))return {rows:[match]};
        if(statement.includes("FROM tournament_events WHERE id = $1 AND created_by = $2"))return {rows:[]};
        if(statement.includes("FROM tournament_event_assignments assignment_row"))return {rows:[{permitted:true}]};
        if(statement.startsWith("INSERT INTO match_confirmations"))return {rows:[],rowCount:1};
        if(statement.includes("FROM match_scoreboard sb"))return {rows:[{
          match_id:matchId,match_type:"tournament_flyer",status:"awaiting_confirmation",tournament_event_id:eventId,
          is_official:false,test_only:false,confirmation_mode:"event_organizer_attestation",race_to:1,
          frames_total:1,frames_completed:1,frames_remaining:0,home_score:1,away_score:0,winner_side:1
        }]};
        if(statement.includes("FROM match_frames f")||statement.includes("FROM match_disputes d"))return {rows:[]};
        if(statement.includes("FROM match_confirmations"))return {rows:[{side:1,action:"confirmed",confirmed_by:"draw-manager",occurred_at:"2026-11-27T12:00:00Z"}]};
        throw new Error(`Unexpected event-attestation query: ${statement.slice(0,110)}`);
      },release(){this.released=true;}};
      const store=createMatchStore({async connect(){return client;}});
      const result=await store.confirmSide(matchId,"draw-manager",1);
      const insert=calls.find(({sql})=>sql.startsWith("INSERT INTO match_confirmations"));
      assert.deepEqual(insert.values,[matchId,1,"draw-manager"],"No second-side confirmation is fabricated for the guest.");
      assert.equal(result.confirmations.length,1);
      assert.equal(result.confirmations[0].side,1);
      assert.equal(client.released,true);
    });

    await t.test("the same manager cannot attest the guest side",async()=>{
      const calls=[];
      const client={async query(sql,values=[]){
        const statement=String(sql);calls.push({sql:statement,values});
        if(["BEGIN","COMMIT","ROLLBACK"].includes(statement)||statement.startsWith("SELECT set_config"))return {rows:[]};
        if(statement.includes("SELECT m.id, m.match_type, m.status"))return {rows:[{
          id:matchId,match_type:"tournament_flyer",status:"awaiting_confirmation",league_id:null,season_id:null,
          home_team_id:null,away_team_id:null,tournament_event_id:eventId,is_official:false,created_by:"event-owner",
          test_only:false,confirmation_mode:"event_organizer_attestation",scheduled_at:null,started_at:null
        }]};
        throw new Error("A guest-side attestation must fail before any role lookup or write.");
      },release(){this.released=true;}};
      const store=createMatchStore({async connect(){return client;}});
      await assert.rejects(store.confirmSide(matchId,"draw-manager",2),error=>error.status===403&&/authorized organiser/.test(error.message));
      assert.equal(calls.some(({sql})=>sql.startsWith("INSERT INTO match_confirmations")),false);
      assert.ok(calls.some(({sql})=>sql==="ROLLBACK"));
      assert.equal(client.released,true);
    });
  } finally {
    if(previous.entrants===undefined)delete process.env.BREAKDISH_EVENT_GUEST_ENTRANTS_ENABLED;else process.env.BREAKDISH_EVENT_GUEST_ENTRANTS_ENABLED=previous.entrants;
    if(previous.engine===undefined)delete process.env.BREAKDISH_EVENT_GUEST_MATCH_ENGINE_ENABLED;else process.env.BREAKDISH_EVENT_GUEST_MATCH_ENGINE_ENABLED=previous.engine;
  }
});

test("production match reads never select event-guest schema even if candidate flags are present", async () => {
  const previous = {
    nodeEnv: process.env.NODE_ENV,
    entrants: process.env.BREAKDISH_EVENT_GUEST_ENTRANTS_ENABLED,
    engine: process.env.BREAKDISH_EVENT_GUEST_MATCH_ENGINE_ENABLED
  };
  process.env.NODE_ENV = "production";
  process.env.BREAKDISH_EVENT_GUEST_ENTRANTS_ENABLED = "true";
  process.env.BREAKDISH_EVENT_GUEST_MATCH_ENGINE_ENABLED = "true";
  const statements = [];
  const client = {
    async query(sql) { statements.push(String(sql)); return { rows: [] }; },
    release() {}
  };
  try {
    await createMatchStore({ async connect() { return client; } })
      .listMatches({ status: "in_progress" }, "session-derived-viewer", { includeCurrentFrame: true });
    const projection = statements.find((sql) => sql.includes("FROM match_scoreboard sb"));
    assert.ok(projection);
    assert.doesNotMatch(projection, /match_event_entry_sides|event_entry_id|event_sides\.side_one_name/,
      "A production configuration mistake cannot activate queries that depend on the unaccepted guest-event schema.");
  } finally {
    if (previous.nodeEnv === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = previous.nodeEnv;
    if (previous.entrants === undefined) delete process.env.BREAKDISH_EVENT_GUEST_ENTRANTS_ENABLED;
    else process.env.BREAKDISH_EVENT_GUEST_ENTRANTS_ENABLED = previous.entrants;
    if (previous.engine === undefined) delete process.env.BREAKDISH_EVENT_GUEST_MATCH_ENGINE_ENABLED;
    else process.env.BREAKDISH_EVENT_GUEST_MATCH_ENGINE_ENABLED = previous.engine;
  }
});

test("an authorized Flyer organiser records a guest-side frame through the shared Singles scorer",async()=>{
  const previous={entrants:process.env.BREAKDISH_EVENT_GUEST_ENTRANTS_ENABLED,engine:process.env.BREAKDISH_EVENT_GUEST_MATCH_ENGINE_ENABLED};
  process.env.BREAKDISH_EVENT_GUEST_ENTRANTS_ENABLED="true";
  process.env.BREAKDISH_EVENT_GUEST_MATCH_ENGINE_ENABLED="true";
  const eventId="123e4567-e89b-42d3-a456-426614174205";
  const matchId="123e4567-e89b-42d3-a456-426614174206";
  const calls=[];
  const match={id:matchId,match_type:"tournament_flyer",status:"in_progress",league_id:null,season_id:null,
    home_team_id:null,away_team_id:null,tournament_event_id:eventId,is_official:false,created_by:"event-owner",
    test_only:false,confirmation_mode:"event_organizer_attestation",scheduled_at:null,started_at:"2026-11-27T12:00:00Z"};
  const client={async query(sql,values=[]){
    const statement=String(sql);calls.push({sql:statement,values});
    if(["BEGIN","COMMIT","ROLLBACK"].includes(statement)||statement.startsWith("SELECT set_config"))return {rows:[]};
    if(statement.includes("SELECT m.id, m.match_type, m.status"))return {rows:[match]};
    if(statement.includes("SELECT 1 FROM match_participants WHERE match_id = $1 AND user_id = $2 LIMIT 1"))return {rows:[]};
    if(statement.includes("FROM tournament_events WHERE id = $1 AND created_by = $2"))return {rows:[]};
    if(statement.includes("FROM tournament_event_assignments assignment_row"))return {rows:[{permitted:true}]};
    if(statement.includes("SELECT f.status, f.outcome_type, f.winner_side, f.forfeiting_side"))return {rows:[{status:"scheduled",outcome_type:null,winner_side:null,forfeiting_side:null,frame_type:"singles",saved_event_type:null,saved_event_user_id:null}]};
    if(statement.includes("UPDATE match_frames SET status = 'completed'"))return {rows:[],rowCount:1};
    if(statement.startsWith("DELETE FROM match_frame_events"))return {rows:[],rowCount:1};
    if(statement.includes("FROM match_scoreboard sb"))return {rows:[{
      match_id:matchId,match_type:"tournament_flyer",status:"in_progress",tournament_event_id:eventId,
      is_official:false,test_only:false,confirmation_mode:"event_organizer_attestation",race_to:1,
      frames_total:1,frames_completed:0,frames_remaining:1,home_score:0,away_score:0,winner_side:null
    }]};
    if(statement.includes("FROM match_frames f")||statement.includes("FROM match_confirmations")||statement.includes("FROM match_disputes d"))return {rows:[]};
    throw new Error(`Unexpected Flyer scoring query: ${statement.slice(0,110)}`);
  },release(){this.released=true;}};
  try {
    const store=createMatchStore({async connect(){return client;}});
    await store.completeFrame(matchId,1,"draw-manager",{outcome:"played",winnerSide:2});
    const scoreUpdate=calls.find(({sql})=>sql.includes("UPDATE match_frames SET status = 'completed'"));
    assert.deepEqual(scoreUpdate.values,[matchId,1,"played",2,null,"draw-manager"],
      "The existing frame result engine records a guest entrant as the winning side without a guest account ID.");
    assert.equal(calls.some(({sql})=>sql.includes("INSERT INTO match_participants")),false);
    assert.ok(calls.some(({sql,values})=>sql.includes("breakdish.audit_action")&&values[0]==="frame_result_entered"));
    assert.ok(calls.some(({sql})=>sql==="COMMIT"));
    assert.equal(client.released,true);
  } finally {
    if(previous.entrants===undefined)delete process.env.BREAKDISH_EVENT_GUEST_ENTRANTS_ENABLED;else process.env.BREAKDISH_EVENT_GUEST_ENTRANTS_ENABLED=previous.entrants;
    if(previous.engine===undefined)delete process.env.BREAKDISH_EVENT_GUEST_MATCH_ENGINE_ENABLED;else process.env.BREAKDISH_EVENT_GUEST_MATCH_ENGINE_ENABLED=previous.engine;
  }
});

test("an audited Flyer correction cannot change the winner after a later fixture is saved", async () => {
  const matchId = "123e4567-e89b-42d3-a456-426614174208";
  const eventId = "123e4567-e89b-42d3-a456-426614174209";
  const statements = [];
  const match = {
    id: matchId, match_type: "tournament_flyer", status: "completed", league_id: null,
    season_id: null, home_team_id: null, away_team_id: null, tournament_event_id: eventId,
    is_official: false, created_by: "event-owner", test_only: false,
    confirmation_mode: "event_organizer_attestation", scheduled_at: null,
    started_at: "2026-11-27T12:00:00Z"
  };
  const client = {
    async query(sql, values = []) {
      const statement = String(sql);
      statements.push({ sql: statement, values });
      if (["BEGIN", "COMMIT", "ROLLBACK"].includes(statement) || statement.startsWith("SELECT set_config")) return { rows: [] };
      if (statement.includes("SELECT m.id, m.match_type, m.status")) return { rows: [match] };
      if (statement === "SELECT created_by FROM tournament_events WHERE id = $1") return { rows: [{ created_by: "event-owner" }] };
      if (statement.includes("SELECT dependent_fixture.id, dependent_fixture.match_id")) return { rows: [{ id: "saved-next-fixture", match_id: "saved-next-match" }] };
      if (statement.includes("SELECT f.status, f.outcome_type, f.winner_side, f.forfeiting_side")) {
        return { rows: [{ status: "completed", outcome_type: "played", winner_side: 1, forfeiting_side: null,
          frame_type: "singles", saved_event_type: null, saved_event_user_id: null }] };
      }
      if (statement.includes("SELECT home_score,away_score,winner_side FROM match_scoreboard")) {
        return { rows: [{ home_score: 2, away_score: 1, winner_side: 1 }] };
      }
      throw new Error(`Unexpected linked-result correction query: ${statement.slice(0, 120)}`);
    },
    release() { this.released = true; }
  };
  const store = createMatchStore({ async connect() { return client; } });
  await assert.rejects(
    store.completeFrame(matchId, 3, "event-owner", { outcome: "played", winnerSide: 2 }),
    (error) => error.status === 409 && /winner remains unchanged/u.test(error.message)
  );
  assert.equal(statements.some(({ sql }) => sql.includes("UPDATE match_frames SET status = 'completed'")), false);
  assert.ok(statements.some(({ sql }) => sql === "ROLLBACK"));
  assert.equal(client.released, true);
});

test("an audited Flyer correction may proceed when a saved later fixture keeps the same winner", async () => {
  const matchId = "123e4567-e89b-42d3-a456-426614174210";
  const eventId = "123e4567-e89b-42d3-a456-426614174211";
  const statements = [];
  const client = {
    async query(sql, values = []) {
      const statement = String(sql);
      statements.push({ sql: statement, values });
      if (["BEGIN", "COMMIT", "ROLLBACK"].includes(statement) || statement.startsWith("SELECT set_config")) return { rows: [] };
      if (statement.includes("SELECT m.id, m.match_type, m.status")) return { rows: [{
        id: matchId, match_type: "tournament_flyer", status: "completed", league_id: null,
        season_id: null, home_team_id: null, away_team_id: null, tournament_event_id: eventId,
        is_official: false, created_by: "event-owner", test_only: false,
        confirmation_mode: "event_organizer_attestation", scheduled_at: null,
        started_at: "2026-11-27T12:00:00Z"
      }] };
      if (statement === "SELECT created_by FROM tournament_events WHERE id = $1") return { rows: [{ created_by: "event-owner" }] };
      if (statement.includes("SELECT dependent_fixture.id, dependent_fixture.match_id")) return { rows: [{ id: "saved-next-fixture", match_id: "saved-next-match" }] };
      if (statement.includes("SELECT f.status, f.outcome_type, f.winner_side, f.forfeiting_side")) return { rows: [{
        status: "completed", outcome_type: "played", winner_side: 1, forfeiting_side: null,
        frame_type: "singles", saved_event_type: null, saved_event_user_id: null
      }] };
      if (statement.includes("SELECT home_score,away_score,winner_side FROM match_scoreboard")) {
        return { rows: [{ home_score: 2, away_score: 1, winner_side: 1 }] };
      }
      if (statement.includes("UPDATE match_frames SET status = 'completed'")) return { rows: [], rowCount: 1 };
      if (statement.startsWith("DELETE FROM match_frame_events")) return { rows: [], rowCount: 1 };
      if (statement.includes("FROM match_scoreboard sb")) return { rows: [{
        match_id: matchId, match_type: "tournament_flyer", status: "completed", tournament_event_id: eventId,
        is_official: false, test_only: false, confirmation_mode: "event_organizer_attestation",
        frames_total: 3, frames_completed: 3, frames_remaining: 0, home_score: 2, away_score: 1,
        winner_side: 1, created_by: "event-owner", started_at: "2026-11-27T12:00:00Z",
        home_side_name: "Entrant A", away_side_name: "Entrant B", race_to: 2
      }] };
      if (statement.includes("SELECT f.match_id, f.frame_number")) return { rows: [] };
      if (statement.includes("FROM match_confirmations")) return { rows: [] };
      if (statement.includes("FROM match_disputes d")) return { rows: [] };
      throw new Error(`Unexpected winner-preserving correction query: ${statement.slice(0, 120)}`);
    },
    release() { this.released = true; }
  };
  const result = await createMatchStore({ async connect() { return client; } }).completeFrame(
    matchId, 3, "event-owner", { outcome: "forfeit", forfeitingSide: 2 }
  );
  const update = statements.find(({ sql }) => sql.includes("UPDATE match_frames SET status = 'completed'"));
  assert.ok(update, "The authorized score correction uses the existing audited frame update.");
  assert.deepEqual(update.values, [matchId, 3, "forfeit", 1, 2, "event-owner"]);
  assert.ok(statements.some(({ sql, values }) => sql.startsWith("SELECT set_config") && values[0] === "admin_amendment"));
  assert.ok(statements.some(({ sql }) => sql === "COMMIT"));
  assert.equal(result.match.id, matchId);
  assert.equal(client.released, true);
});

test("a winner-changing correction locks an unlinked dependent fixture before allowing the correction", async () => {
  const matchId = "123e4567-e89b-42d3-a456-426614174212";
  const eventId = "123e4567-e89b-42d3-a456-426614174213";
  const statements = [];
  const client = {
    async query(sql, values = []) {
      const statement = String(sql);
      statements.push({ sql: statement, values });
      if (["BEGIN", "COMMIT", "ROLLBACK"].includes(statement) || statement.startsWith("SELECT set_config")) return { rows: [] };
      if (statement.includes("SELECT m.id, m.match_type, m.status")) return { rows: [{
        id: matchId, match_type: "tournament_flyer", status: "completed", league_id: null,
        season_id: null, home_team_id: null, away_team_id: null, tournament_event_id: eventId,
        is_official: false, created_by: "event-owner", test_only: false,
        confirmation_mode: "event_organizer_attestation", scheduled_at: null,
        started_at: "2026-11-27T12:00:00Z"
      }] };
      if (statement === "SELECT created_by FROM tournament_events WHERE id = $1") return { rows: [{ created_by: "event-owner" }] };
      if (statement.includes("SELECT dependent_fixture.id, dependent_fixture.match_id")) {
        assert.match(statement, /ORDER BY dependent_fixture\.id\s+FOR UPDATE OF dependent_fixture/u);
        assert.doesNotMatch(statement, /dependent_fixture\.match_id\s+IS NOT NULL/u);
        assert.doesNotMatch(statement, /LIMIT\s+1/u);
        return { rows: [
          { id: "unlinked-main-fixture", match_id: null },
          { id: "unlinked-plate-fixture", match_id: null }
        ] };
      }
      if (statement.includes("SELECT f.status, f.outcome_type, f.winner_side, f.forfeiting_side")) return { rows: [{
        status: "completed", outcome_type: "played", winner_side: 1, forfeiting_side: null,
        frame_type: "singles", saved_event_type: null, saved_event_user_id: null
      }] };
      if (statement.includes("UPDATE match_frames SET status = 'completed'")) return { rows: [], rowCount: 1 };
      if (statement.startsWith("DELETE FROM match_frame_events")) return { rows: [], rowCount: 1 };
      if (statement.includes("FROM match_scoreboard sb")) return { rows: [{
        match_id: matchId, match_type: "tournament_flyer", status: "completed", tournament_event_id: eventId,
        is_official: false, test_only: false, confirmation_mode: "event_organizer_attestation",
        frames_total: 3, frames_completed: 3, frames_remaining: 0, home_score: 1, away_score: 2,
        winner_side: 2, created_by: "event-owner", started_at: "2026-11-27T12:00:00Z",
        home_side_name: "Entrant A", away_side_name: "Entrant B", race_to: 2
      }] };
      if (statement.includes("SELECT f.match_id, f.frame_number") || statement.includes("FROM match_confirmations")
          || statement.includes("FROM match_disputes d")) return { rows: [] };
      throw new Error(`Unexpected unlinked-progression correction query: ${statement.slice(0, 120)}`);
    },
    release() { this.released = true; }
  };
  const result = await createMatchStore({ async connect() { return client; } }).completeFrame(
    matchId, 3, "event-owner", { outcome: "played", winnerSide: 2 }
  );
  assert.ok(statements.some(({ sql }) => sql.includes("UPDATE match_frames SET status = 'completed'")));
  assert.equal(result.match.id, matchId);
  assert.ok(statements.some(({ sql }) => sql === "COMMIT"));
  assert.equal(client.released, true);
});

test("replaying an identical saved frame result is idempotent and does not append another audit change",async()=>{
  const matchId="123e4567-e89b-42d3-a456-426614174207";
  const actorId="registered-scorer";
  const statements=[];
  const client={async query(sql,values=[]){
    const statement=String(sql);statements.push({sql:statement,values});
    if(["BEGIN","COMMIT","ROLLBACK"].includes(statement)||statement.startsWith("SELECT set_config"))return {rows:[]};
    if(statement.includes("SELECT m.id, m.match_type, m.status"))return {rows:[{
      id:matchId,match_type:"singles_league",status:"in_progress",league_id:"league-id",season_id:"season-id",
      home_team_id:null,away_team_id:null,tournament_event_id:null,is_official:true,created_by:actorId,
      test_only:false,confirmation_mode:"both_sides",scheduled_at:null,started_at:"2026-11-27T12:00:00Z"
    }]};
    if(statement.includes("SELECT 1 FROM match_participants WHERE match_id = $1 AND user_id = $2 LIMIT 1"))return {rows:[{1:1}]};
    if(statement.includes("SELECT f.status, f.outcome_type, f.winner_side, f.forfeiting_side"))return {rows:[{
      status:"completed",outcome_type:"played",winner_side:1,forfeiting_side:null,frame_type:"singles",
      saved_event_type:null,saved_event_user_id:null
    }]};
    if(statement.includes("FROM match_scoreboard sb"))return {rows:[{
      match_id:matchId,match_type:"singles_league",status:"in_progress",league_id:"league-id",season_id:"season-id",
      is_official:true,test_only:false,confirmation_mode:"both_sides",frames_total:1,frames_completed:1,
      frames_remaining:0,home_score:1,away_score:0,winner_side:1,created_by:actorId,started_at:"2026-11-27T12:00:00Z"
    }]};
    if(statement.includes("FROM match_frames f")||statement.includes("FROM match_confirmations")||statement.includes("FROM match_disputes d"))return {rows:[]};
    throw new Error(`Unexpected idempotent frame replay query: ${statement.slice(0,120)}`);
  },release(){this.released=true;}};
  const result=await createMatchStore({async connect(){return client;}}).completeFrame(matchId,1,actorId,{
    outcome:"played",winnerSide:1
  });
  assert.equal(result.match.id,matchId);
  const comparisonQuery=statements.find(({sql})=>sql.includes("SELECT f.status, f.outcome_type, f.winner_side, f.forfeiting_side"));
  assert.ok(comparisonQuery,"The comparison reads the persisted winner and forfeiting side.");
  assert.equal(statements.some(({sql})=>sql.includes("UPDATE match_frames SET status = 'completed'")),false,
    "An identical replay does not rewrite the saved frame.");
  assert.equal(statements.some(({sql,values})=>sql.startsWith("SELECT set_config")&&values[0]==="frame_result_entered"),false,
    "An identical replay does not create another frame-result audit action.");
  assert.equal(statements.some(({sql})=>sql==="COMMIT"),true);
  assert.equal(client.released,true);
});

test("opted-in Flyer guest fixtures persist event-entry identities and organizer-only attestation",async(t)=>{
  const previous={
    entrants:process.env.BREAKDISH_EVENT_GUEST_ENTRANTS_ENABLED,
    engine:process.env.BREAKDISH_EVENT_GUEST_MATCH_ENGINE_ENABLED
  };
  process.env.BREAKDISH_EVENT_GUEST_ENTRANTS_ENABLED="true";
  process.env.BREAKDISH_EVENT_GUEST_MATCH_ENGINE_ENABLED="true";
  const eventId="123e4567-e89b-42d3-a456-426614174195";
  const drawId="123e4567-e89b-42d3-a456-426614174196";
  const fixtureId="123e4567-e89b-42d3-a456-426614174197";
  const matchId="123e4567-e89b-42d3-a456-426614174198";

  try {
    for (const sides of [
      [
        {id:"123e4567-e89b-42d3-a456-426614174199",kind:"guest",name:"Visiting Player"},
        {id:"123e4567-e89b-42d3-a456-426614174200",kind:"registered",userId:"registered-player",name:"Registered Player"}
      ],
      [
        {id:"123e4567-e89b-42d3-a456-426614174201",kind:"guest",name:"Guest One"},
        {id:"123e4567-e89b-42d3-a456-426614174202",kind:"guest",name:"Guest Two"}
      ]
    ]) {
      await t.test(`${sides[0].kind} versus ${sides[1].kind}`,async()=>{
        const statements=[];
        const client={
          async query(sql,values=[]){
            const statement=String(sql);
            statements.push({sql:statement,values});
            if(["BEGIN","COMMIT","ROLLBACK"].includes(statement)||statement.startsWith("SELECT set_config")) return {rows:[]};
            if(statement.includes("SELECT id, created_by, status, registration_status, competition_type, rules_snapshot, venue FROM tournament_events")) {
              return {rows:[{id:eventId,created_by:"event-owner",status:"active",registration_status:"closed",competition_type:"singles",rules_snapshot:{raceTo:1},venue:"Verified venue"}]};
            }
            if(statement.includes("SELECT breakdish_event_has_permission($1,$2,'manage_draw')")) return {rows:[{permitted:true}]};
            if(statement.includes("FROM tournament_event_draw_fixtures fixture_row")) return {rows:[{
              id:fixtureId,draw_id:drawId,draw_kind:"main",draw_status:"confirmed",match_id:null,
              side_one_entry_id:sides[0].id,side_two_entry_id:sides[1].id,
              side_one_source_fixture_id:null,side_one_source_outcome:null,
              side_two_source_fixture_id:null,side_two_source_outcome:null,scheduled_at:"2026-12-15T12:00:00Z"
            }]};
            if(statement.includes("FROM competition_entries entry_row")) {
              const side=sides.find(item=>item.id===values[0]);
              assert.match(statement,/LEFT JOIN competition_entry_participants/,
                "The opted-in lifecycle resolves both approved registered and guest entries.");
              return {rows:[{
                entry_id:side.id,identity_kind:side.kind,guest_display_name:side.kind==="guest"?side.name:null,
                user_id:side.kind==="registered"?side.userId:null,
                confirmation_status:side.kind==="registered"?"confirmed":null
              }]};
            }
            if(statement.includes("INSERT INTO matches(")) return {rows:[{id:matchId}]};
            if(statement.includes("UPDATE tournament_event_draw_fixtures SET match_id")) return {rows:[{id:fixtureId}],rowCount:1};
            if(statement.includes("INSERT INTO match_event_entry_sides")) return {rows:[],rowCount:1};
            if(statement.includes("INSERT INTO match_participants")) return {rows:[],rowCount:1};
            if(statement.includes("INSERT INTO match_frame_players")) return {rows:[],rowCount:1};
            if(statement.includes("INSERT INTO match_format_snapshots")) return {rows:[{id:"snapshot-id"}]};
            if(statement.includes("INSERT INTO match_format_snapshot_frames")) return {rows:[],rowCount:1};
            if(statement.includes("FROM match_scoreboard sb")) return {rows:[{
              match_id:matchId,match_type:"tournament_flyer",status:"scheduled",tournament_event_id:eventId,
              is_official:false,test_only:false,confirmation_mode:"event_organizer_attestation",race_to:1,
              frames_total:1,frames_completed:0,frames_remaining:1,home_score:0,away_score:0,winner_side:null,
              home_side_name:sides[0].name,away_side_name:sides[1].name
            }]};
            if(statement.includes("FROM match_frames f")||statement.includes("FROM match_confirmations")||statement.includes("FROM match_disputes d")) return {rows:[]};
            throw new Error(`Unexpected opted-in Flyer guest match query: ${statement.slice(0,110)}`);
          },
          release(){this.released=true;}
        };
        const result=await createMatchStore({async connect(){return client;}},{eventGuestMatchLifecycle:true}).createMatch("event-manager",{
          type:"tournament_flyer",tournamentEventId:eventId,drawId,drawFixtureId:fixtureId,formatName:"Flyer Race to 1"
        },{eventFixture:true});
        assert.equal(result.match.confirmationMode,"event_organizer_attestation");
        assert.match(result.match.attestationText,/authorized event organiser; guest entrants are not independently confirmed/);
        assert.equal(result.match.homeSideName,sides[0].name);
        assert.equal(result.match.awaySideName,sides[1].name);
        const accountRows=statements.filter(({sql})=>sql.includes("INSERT INTO match_participants"));
        assert.deepEqual(accountRows.map(({values})=>values[1]),sides.filter(side=>side.kind==="registered").map(side=>side.userId),
          "Guest entries never create fabricated registered-player rows.");
        const guestFrames=statements.filter(({sql})=>sql.includes("INSERT INTO match_frame_players")&&sql.includes("event_entry_id"));
        assert.equal(guestFrames.length,sides.filter(side=>side.kind==="guest").length,
          "Each guest frame side keeps the immutable event-entry identity.");
        assert.ok(statements.some(({sql})=>sql.includes("UPDATE tournament_event_draw_fixtures SET match_id")));
        assert.ok(statements.some(({sql})=>sql==="COMMIT"));
        assert.equal(client.released,true);
      });
    }
  } finally {
    if(previous.entrants===undefined) delete process.env.BREAKDISH_EVENT_GUEST_ENTRANTS_ENABLED;
    else process.env.BREAKDISH_EVENT_GUEST_ENTRANTS_ENABLED=previous.entrants;
    if(previous.engine===undefined) delete process.env.BREAKDISH_EVENT_GUEST_MATCH_ENGINE_ENABLED;
    else process.env.BREAKDISH_EVENT_GUEST_MATCH_ENGINE_ENABLED=previous.engine;
  }
});

test("confirmed Plate fixture creates a shared-engine match from its Main-round loser source", async () => {
  const eventId = "123e4567-e89b-42d3-a456-426614174160";
  const drawId = "123e4567-e89b-42d3-a456-426614174161";
  const fixtureId = "123e4567-e89b-42d3-a456-426614174162";
  const sourceFixtureId = "123e4567-e89b-42d3-a456-426614174163";
  const entryTwo = "123e4567-e89b-42d3-a456-426614174164";
  const sourceMatchId = "123e4567-e89b-42d3-a456-426614174165";
  const matchId = "123e4567-e89b-42d3-a456-426614174166";
  const statements = [];
  const client = {
    async query(sql, values = []) {
      const statement = String(sql);
      statements.push({ sql: statement, values });
      if (["BEGIN", "COMMIT", "ROLLBACK"].includes(statement) || statement.startsWith("SELECT set_config")) return { rows: [] };
      if (statement.includes("SELECT id, created_by, status, registration_status, competition_type, rules_snapshot, venue FROM tournament_events")) {
        return { rows: [{ id: eventId, created_by: "event-owner", status: "active", registration_status: "closed", competition_type: "singles", rules_snapshot: { raceTo: 3 }, venue: "Verified club" }] };
      }
      if (statement.includes("SELECT breakdish_event_has_permission($1,$2,'manage_draw')")) return { rows: [{ permitted: true }] };
      if (statement.includes("FROM tournament_event_draw_fixtures fixture_row")) {
        return { rows: [{ id: fixtureId, draw_id: drawId, draw_kind: "plate", draw_status: "confirmed", match_id: null,
          side_one_entry_id: null, side_two_entry_id: entryTwo,
          side_one_source_fixture_id: sourceFixtureId, side_one_source_outcome: "loser",
          side_two_source_fixture_id: null, side_two_source_outcome: null, scheduled_at: null }] };
      }
      if (statement.includes("SELECT source_fixture.id AS fixture_id")) return { rows: [{
        fixture_id: sourceFixtureId, draw_kind: "main", round_number: 1, match_id: sourceMatchId,
        draw_status: "confirmed", plate_enabled: true, plate_qualifying_round: 1,
        linked_match_id: sourceMatchId, match_event_id: eventId, match_type: "tournament_flyer",
        status: "completed", winner_side: 1
      }] };
      if (statement.includes("FROM match_participants match_participant")) return { rows: [{
        entry_id: "123e4567-e89b-42d3-a456-426614174167", user_id: "main-match-loser", confirmation_status: "confirmed"
      }] };
      if (statement.includes("FROM competition_entries entry_row")) return { rows: [{
        entry_id: entryTwo, user_id: "plate-opponent", confirmation_status: "confirmed"
      }] };
      if (statement.includes("INSERT INTO matches(")) return { rows: [{ id: matchId }] };
      if (statement.includes("INSERT INTO match_participants")) return { rows: [], rowCount: 1 };
      if (statement.includes("INSERT INTO match_format_snapshots")) return { rows: [{ id: "snapshot-id" }] };
      if (statement.includes("INSERT INTO match_format_snapshot_frames")) return { rows: [], rowCount: 1 };
      if (statement.includes("UPDATE tournament_event_draw_fixtures SET match_id")) return { rows: [{ id: fixtureId }], rowCount: 1 };
      if (statement.includes("FROM match_scoreboard sb")) return { rows: [{
        match_id: matchId, match_type: "tournament_flyer", status: "scheduled", tournament_event_id: eventId,
        tournament_name: "Saved singles event", is_official: false, test_only: false, confirmation_mode: "both_sides",
        race_to: 3, home_side_name: "Main match loser", away_side_name: "Plate opponent", frames_total: 3,
        frames_completed: 0, frames_remaining: 3, home_score: 0, away_score: 0, winner_side: null
      }] };
      if (statement.includes("FROM match_frames f") || statement.includes("FROM match_confirmations")
          || statement.includes("FROM match_disputes d")) return { rows: [] };
      throw new Error(`Unexpected Plate fixture match query: ${statement.slice(0, 90)}`);
    },
    release() { this.released = true; }
  };
  const result = await createMatchStore({ async connect() { return client; } }).createMatch("event-draw-manager", {
    type: "tournament_flyer", tournamentEventId: eventId, drawId, drawFixtureId: fixtureId, formatName: "Saved Singles event format"
  }, { eventFixture: true });
  assert.equal(result.match.id, matchId);
  assert.equal(result.match.raceTo, 3);
  const participants = statements.filter(({ sql }) => sql.includes("INSERT INTO match_participants"));
  assert.deepEqual(participants.map(({ values }) => values.slice(1, 3)), [["main-match-loser", 1], ["plate-opponent", 2]]);
  assert.ok(statements.some(({ sql, values }) => sql.includes("UPDATE tournament_event_draw_fixtures SET match_id") && values[0] === fixtureId));
  assert.ok(statements.some(({ sql }) => sql === "COMMIT"));
});

test("event fixture match creation fails closed for unauthorized, superseded and already-linked fixtures", async (t) => {
  for (const scenario of ["unauthorized", "already-linked", "superseded"]) {
    await t.test(scenario, async () => {
      const statements = [];
      const client = {
        async query(sql) {
          const statement = String(sql);
          statements.push(statement);
          if (["BEGIN", "COMMIT", "ROLLBACK"].includes(statement) || statement.startsWith("SELECT set_config")) return { rows: [] };
          if (statement.includes("SELECT id, created_by, status, registration_status, competition_type, rules_snapshot, venue FROM tournament_events")) {
            return { rows: [{ id: "123e4567-e89b-42d3-a456-426614174120", created_by: "owner", status: "active", registration_status: "closed", competition_type: "singles", rules_snapshot: { raceTo: 1 } }] };
          }
          if (statement.includes("SELECT breakdish_event_has_permission($1,$2,'manage_draw')")) return { rows: [{ permitted: scenario !== "unauthorized" }] };
          if (statement.includes("FROM tournament_event_draw_fixtures fixture_row")) return { rows: [{
            id: "123e4567-e89b-42d3-a456-426614174122", draw_id: "123e4567-e89b-42d3-a456-426614174121",
            draw_status: "confirmed", draw_kind: "main", match_id: scenario === "already-linked" ? "existing-match" : null,
            is_superseded: scenario === "superseded"
          }] };
          throw new Error("Denied fixture request reached an unexpected query.");
        },
        release() {}
      };
      const store = createMatchStore({ async connect() { return client; } });
      await assert.rejects(store.createMatch("actor", {
        type: "tournament_flyer", tournamentEventId: "123e4567-e89b-42d3-a456-426614174120",
        drawId: "123e4567-e89b-42d3-a456-426614174121", drawFixtureId: "123e4567-e89b-42d3-a456-426614174122"
      }, { eventFixture: true }), (error) => error.status === (scenario === "unauthorized" ? 403 : 409));
      assert.equal(statements.some((sql) => sql.includes("INSERT INTO matches(")), false);
      assert.equal(statements.some((sql) => sql.includes("UPDATE tournament_event_draw_fixtures SET match_id")), false);
    });
  }
});

test("client input cannot smuggle a draw fixture link through ordinary match creation", async () => {
  let connected = false;
  const store = createMatchStore({ async connect() { connected = true; throw new Error("must not connect"); } });
  await assert.rejects(store.createMatch("actor", {
    type: "tournament_flyer", tournamentEventId: "123e4567-e89b-42d3-a456-426614174120",
    drawFixtureId: "123e4567-e89b-42d3-a456-426614174122"
  }), (error) => error.status === 400 && /assigned only by the authenticated event fixture workflow/.test(error.message));
  assert.equal(connected, false);
});

test("guest identity is server-owned, validated before database access, and limited to Casual Singles or Practice", async () => {
  let connections = 0;
  const store = createMatchStore({ async connect() { connections += 1; throw new Error("must not connect"); } });
  const validFormat = { raceTo: 3, frames: [{ type: "singles" }] };

  await assert.rejects(store.createMatch("actor", { type: "casual_singles", ...validFormat }),
    (error) => error.status === 403 && /require one match-scoped guest opponent/.test(error.message));
  await assert.rejects(store.createMatch("actor", { type: "casual_singles", ...validFormat, guestDisplayName: "Guest" }),
    (error) => error.status === 400 && /assigned only by the authenticated guest-match workflow/.test(error.message));
  await assert.rejects(store.createMatch("actor", { type: "casual_singles", ...validFormat }, { guestOpponentName: "\nGuest" }),
    (error) => error.status === 400 && /control characters/.test(error.message));
  await assert.rejects(store.createMatch("actor", {
    type: "singles_league", ...validFormat
  }, { guestOpponentName: "Guest" }),
  (error) => error.status === 403 && /only in Casual Singles and Practice/.test(error.message));
  await assert.rejects(store.createMatch("actor", {
    type: "practice", ...validFormat, participants: [{ userId: "another-player", side: 2 }]
  }, { guestOpponentName: "Guest" }),
  (error) => error.status === 400 && /one authenticated creator and one guest/.test(error.message));
  assert.equal(connections, 0, "Every disallowed guest shape fails before opening a database connection.");
});

test("match list source keeps Casual Singles creator-only and excludes it from anonymous discovery", async () => {
  const calls = [];
  const client = {
    async query(sql, values = []) {
      calls.push({ sql: String(sql), values });
      if (["BEGIN", "COMMIT", "ROLLBACK"].includes(sql)) return { rows: [] };
      if (String(sql).includes("FROM match_scoreboard sb")) return { rows: [] };
      throw new Error("Unexpected query in guest privacy regression.");
    },
    release() {}
  };
  const store = createMatchStore({ async connect() { return client; } });
  await store.listMatches({}, null);
  const anonymous = calls.find(({ sql }) => sql.includes("FROM match_scoreboard sb"));
  assert.match(anonymous.sql, /sb\.match_type NOT IN \('practice', 'money_match', 'casual_singles'\)/);

  calls.length = 0;
  await store.listMatches({}, "session-derived-owner");
  const personal = calls.find(({ sql }) => sql.includes("FROM match_scoreboard sb"));
  assert.match(personal.sql, /sb\.match_type = 'casual_singles' AND m\.created_by = \$1/);
  assert.match(personal.sql, /sb\.match_type = 'practice' AND \(m\.created_by = \$1 OR EXISTS/);
  assert.doesNotMatch(personal.sql, /session-derived-owner/,
    "The session identity is parameterized, not interpolated into SQL.");
});

test("private Practice scoring checks participant authority before returning a scheduled-state conflict", async () => {
  const matchId = "123e4567-e89b-42d3-a456-426614174020";
  const participantId = "practice-participant";
  const statements = [];
  const client = {
    async query(sql, values = []) {
      statements.push({ sql: String(sql), values });
      if (["BEGIN", "COMMIT", "ROLLBACK"].includes(sql) || String(sql).startsWith("SELECT set_config")) {
        return { rows: [] };
      }
      if (String(sql).includes("FROM matches m\n     WHERE m.id = $1")) {
        return { rows: [{
          id: matchId, match_type: "practice", status: "scheduled", league_id: null,
          tournament_event_id: null
        }] };
      }
      if (String(sql).includes("FROM match_participants WHERE match_id = $1 AND user_id = $2 LIMIT 1")) {
        return { rows: values[1] === participantId ? [{ 1: 1 }] : [] };
      }
      throw new Error("Unexpected query in scheduled private Practice scoring regression.");
    },
    release() { this.released = true; }
  };
  const store = createMatchStore({ async connect() { return client; } });
  const score = { outcome: "played", winnerSide: 1 };

  await assert.rejects(store.completeFrame(matchId, 1, "unrelated-registered-player", score),
    (error) => error.status === 403 && /registered player on one of this match's competing sides/.test(error.message));
  assert.equal(statements.some(({ sql }) => sql.includes("FROM match_frames f")), false,
    "An unauthorized request is denied before frame state is read.");
  assert.equal(statements.some(({ sql }) => sql.includes("UPDATE match_frames")), false);
  assert.ok(statements.some(({ sql }) => sql === "ROLLBACK"));
  assert.equal(client.released, true);

  statements.length = 0;
  client.released = false;
  await assert.rejects(store.completeFrame(matchId, 1, participantId, score),
    (error) => error.status === 409 && /Start the match before entering/.test(error.message));
  assert.ok(statements.some(({ sql }) => sql.includes("FROM match_participants")),
    "The participant is authorized before the lifecycle state is evaluated.");
  assert.equal(statements.some(({ sql }) => sql.includes("FROM match_frames f")), false,
    "A valid but premature score still receives the scheduled-state conflict without reading a frame.");
  assert.ok(statements.some(({ sql }) => sql === "ROLLBACK"));
  assert.equal(statements.some(({ sql }) => sql.includes("UPDATE match_frames")), false);
  assert.equal(client.released, true);
});

test("invitation-linked Practice revalidation compares expiry against the database clock", async () => {
  const { readFile } = await import("node:fs/promises");
  const source = await readFile(new URL("./match-store.js", import.meta.url), "utf8");
  const start = source.indexOf("const selectedInvitation = await client.query(");
  const end = source.indexOf("if (!invitation ||", start);
  assert.ok(start >= 0 && end > start);
  const block = source.slice(start, end);
  assert.match(block, /expires_at > clock_timestamp\(\) AS not_expired/,
    "The persistent database clock is authoritative for invitation expiry.");
  assert.match(source.slice(end, source.indexOf("if ([\"team_league\"", end)), /invitation\.not_expired !== true/);
  assert.doesNotMatch(source.slice(start, source.indexOf("if ([\"team_league\"", start)), /Date\.now\(\)/,
    "The match service does not make an independent wall-clock expiry decision.");
});

test("match reads use explicit least-privilege projections instead of table wildcards", async () => {
  const { readFile } = await import("node:fs/promises");
  const source = await readFile(new URL("./match-store.js", import.meta.url), "utf8");
  assert.doesNotMatch(source, /\bSELECT\s+(?:m|sb|fixture_row|f)\.\*/iu,
    "Match, scoreboard, fixture and frame reads do not fetch every table column.");

  const scoreboardStart = source.indexOf("const MATCH_SCOREBOARD_PROJECTION =");
  const scoreboardEnd = source.indexOf(";", scoreboardStart);
  assert.ok(scoreboardStart >= 0 && scoreboardEnd > scoreboardStart);
  const scoreboardProjection = source.slice(scoreboardStart, scoreboardEnd);
  for (const column of [
    "match_id", "match_type", "status", "league_id", "season_id", "division_id",
    "home_team_id", "away_team_id", "tournament_event_id", "is_official", "scheduled_at",
    "venue", "frames_total", "frames_completed", "frames_remaining", "home_score",
    "away_score", "winner_side", "created_at", "started_at", "completed_at"
  ]) {
    assert.match(scoreboardProjection, new RegExp(`sb\\.${column}\\b`, "u"),
      `The public match projection includes required scoreboard field ${column}.`);
  }

  const requireStart = source.indexOf("async function requireMatch(");
  const requireEnd = source.indexOf("async function canOperateMatch(", requireStart);
  assert.ok(requireStart >= 0 && requireEnd > requireStart);
  const requireMatchProjection = source.slice(requireStart, requireEnd);
  for (const column of ["id", "match_type", "status", "league_id", "season_id", "home_team_id",
    "away_team_id", "tournament_event_id", "created_by", "is_official", "test_only",
    "confirmation_mode", "scheduled_at", "started_at"]) {
    assert.match(requireMatchProjection, new RegExp(`m\\.${column}\\b`, "u"),
      `Authorization and lifecycle checks retain required match field ${column}.`);
  }
  assert.doesNotMatch(requireMatchProjection, /JOIN\s+(?:match_scoreboard|match_format_snapshots)/iu,
    "Match authorization does not depend on unrelated scoreboard and format columns.");
});

test("correction deletes remain narrow and occur only after store authorization checks", async () => {
  const { readFile } = await import("node:fs/promises");
  const source = await readFile(new URL("./match-store.js", import.meta.url), "utf8");
  const methodBlock = (startMarker, endMarker) => {
    const start = source.indexOf(startMarker);
    const end = source.indexOf(endMarker, start);
    assert.ok(start >= 0 && end > start, `Expected source block ${startMarker}.`);
    return source.slice(start, end);
  };

  const playerSelection = methodBlock("async setFramePlayers(", "async completeFrame(");
  const playerDelete = playerSelection.indexOf("await deleteFramePlayers(");
  assert.ok(playerDelete > playerSelection.indexOf("await requireMatch(client"));
  assert.ok(playerDelete > playerSelection.indexOf("await requireMatchOperator(client"));
  assert.match(playerSelection.slice(playerDelete, playerDelete + 120),
    /deleteFramePlayers\(client, match\.id, frameNumber, side, useScopedCorrectionFunctions\)/u,
    "Player-selection replacement remains match/frame/side scoped and may use its guarded function path.");

  const completeFrame = methodBlock("async completeFrame(", "async retractFrameResult(");
  const decorationDelete = completeFrame.indexOf("await deleteFrameEvent(");
  assert.ok(decorationDelete > completeFrame.indexOf("await requireMatchOperator(client"));
  assert.match(completeFrame.slice(decorationDelete, decorationDelete + 110),
    /deleteFrameEvent\(client, match\.id, frameNumber, useScopedCorrectionFunctions\)/u,
    "Removing a frame decoration remains limited to its authorized match and frame.");

  const retract = methodBlock("async retractFrameResult(", "async setFrameEvent(");
  const retractDelete = retract.indexOf("await deleteFrameEvent(");
  assert.ok(retractDelete > retract.indexOf("await requireMatchOperator(client"));
  assert.match(retract.slice(retractDelete, retractDelete + 110),
    /deleteFrameEvent\(client, match\.id, frameNumber, useScopedCorrectionFunctions\)/u,
    "Retracting a frame removes only its linked decoration after dispute and actor checks.");

  const setEvent = methodBlock("async setFrameEvent(", "async confirmSide(");
  const eventDelete = setEvent.indexOf("await deleteFrameEvent(");
  assert.ok(eventDelete > setEvent.indexOf("await requireMatchOperator(client"));
  assert.match(setEvent.slice(eventDelete, eventDelete + 110),
    /deleteFrameEvent\(client, match\.id, frameNumber, useScopedCorrectionFunctions\)/u,
    "Clearing a decoration is limited to the authorized match and frame.");

  const replacementHelper = methodBlock("async function replaceSnapshotFrames(", "async function insertTemplateFrames(");
  assert.match(replacementHelper, /DELETE FROM match_format_snapshot_frames WHERE snapshot_id=\$1/u,
    "Format replacement is scoped to the unique snapshot identifier.");
  assert.match(replacementHelper, /set_config\('breakdish\.audit_action', 'format_snapshot_changed', true\)/u,
    "Snapshot-frame replacement retains the transaction-local audit action.");

  for (const [method, authorization] of [
    ["async setLeagueFormat(", "await requireLeagueManager(client"],
    ["async applyLeagueFormatToMatch(", "await lockManagedLeagueMatch(client"],
    ["async setMatchFormat(", "await lockManagedLeagueMatch(client"]
  ]) {
    const start = source.indexOf(method);
    const end = source.indexOf("\n    async ", start + method.length);
    const block = source.slice(start, end < 0 ? source.length : end);
    assert.ok(start >= 0 && block.indexOf(authorization) >= 0 && block.indexOf("replaceSnapshotFrames(") > block.indexOf(authorization),
      `${method} checks the relevant owner/organizer permission before snapshot replacement.`);
  }
});

test("test-only correction mode uses scoped functions and leaves production SQL path unchanged by default", async () => {
  const { readFile } = await import("node:fs/promises");
  const source = await readFile(new URL("./match-store.js", import.meta.url), "utf8");
  assert.match(source, /export function createMatchStore\(database, options = \{\}\)/u);
  assert.match(source, /const useScopedCorrectionFunctions = options\.scopedCorrectionFunctions === true/u);
  assert.match(source, /if \(scoped\) \{\s*await client\.query\("SELECT public\.breakdish_delete_match_frame_players\(\$1,\$2,\$3\)"/u);
  assert.match(source, /if \(scoped\) \{\s*await client\.query\("SELECT public\.breakdish_delete_match_frame_event\(\$1,\$2\)"/u);
  assert.match(source, /SELECT public\.breakdish_delete_match_snapshot_frames\(\$1,\$2\)/u);
  assert.match(source, /if \(scoped\) \{[\s\S]*?breakdish_delete_match_snapshot_frames[\s\S]*?\} else \{\s*await client\.query\("DELETE FROM match_format_snapshot_frames/u);
});

test("public nearby match projection queries only official competitive states and verified public venue points", async () => {
  const calls = [];
  const client = {
    async query(sql, values) {
      calls.push({ sql, values });
      if (sql === "BEGIN READ ONLY" || sql === "COMMIT") return { rows: [] };
      return { rows: [{
        id: "123e4567-e89b-42d3-a456-426614174000", match_type: "singles_league", status: "in_progress",
        is_official: true, test_only: false, home_team_name: null, away_team_name: null,
        home_side_name: "Public side A", away_side_name: "Public side B", home_score: 2, away_score: 1,
        scheduled_at: "2026-10-30T19:00:00.000Z", venue_name: "Verified Club", venue_town: "Leeds",
        venue_postcode: "LS1 1AA", latitude: "53.8008", longitude: "-1.5491"
      }] };
    },
    release() {}
  };
  const store = createMatchStore({ async connect() { return client; } });
  const matches = await store.listPublicNearbyMatches("live");
  assert.equal(calls[1].values[0], "in_progress");
  assert.match(calls[1].sql, /sb\.match_type IN \('team_league','singles_league','doubles_league'\)/);
  assert.match(calls[1].sql, /sb\.is_official=true AND m\.test_only=false AND sb\.status=\$1/);
  assert.match(calls[1].sql, /latest\.status='verified'/);
  assert.match(calls[1].sql, /v\.verification_status='verified'/);
  assert.doesNotMatch(calls[1].sql, /tournament_events|practice|money_match|current_frame/i);
  assert.deepEqual(matches[0].venueLocation, {
    name: "Verified Club", town: "Leeds", postcode: "LS1 1AA", latitude: 53.8008, longitude: -1.5491,
    verificationStatus: "verified", publiclyAccessible: true, precision: "approximate_postcode"
  });
  assert.equal(matches[0].publicSummary, true);
  assert.equal(matches[0].homeScore, 2);
  assert.equal(matches[0].frames, undefined);
});

test("public nearby match query accepts only live and upcoming selectors", async () => {
  let connected = false;
  const store = createMatchStore({ async connect() { connected = true; throw new Error("must not connect"); } });
  await assert.rejects(store.listPublicNearbyMatches("practice"), (error) => error.status === 400);
  assert.equal(connected, false);
});

test("tournament event service requires a Super Admin for unscoped event administration", async () => {
  const statements = [];
  const client = {
    async query(sql, values = []) {
      statements.push({ sql, values });
      if (["BEGIN", "BEGIN READ ONLY", "COMMIT", "ROLLBACK"].includes(sql)
        || sql.startsWith("SELECT set_config")) return { rows: [] };
      if (sql.includes("FROM platform_roles")) {
        assert.match(sql, /role = 'super_admin'/,
          "A platform-wide role without an event scope must not authorize event administration.");
        return { rows: [] };
      }
      throw new Error("An unauthorized event request must not reach event data.");
    },
    release() { this.released = true; }
  };
  const store = createMatchStore({ async connect() { return client; } });

  await assert.rejects(store.createTournamentEvent("ordinary-player", { name: "Private synthetic event" }),
    (error) => error.status === 403);
  assert.ok(statements.some(({ sql }) => sql === "ROLLBACK"));
  assert.equal(statements.some(({ sql }) => sql.includes("INSERT INTO tournament_events")), false);
  assert.equal(client.released, true);

  statements.length = 0;
  client.released = false;
  await assert.rejects(store.listTournamentEvents("ordinary-player"),
    (error) => error.status === 403);
  assert.ok(statements.some(({ sql }) => sql === "BEGIN READ ONLY"));
  assert.ok(statements.some(({ sql }) => sql === "ROLLBACK"));
  assert.equal(statements.some(({ sql }) => sql.includes("FROM tournament_events")), false);
  assert.equal(client.released, true);
});

test("tournament event service permits Super Admin and scopes audit actor", async () => {
  const statements = [];
  const event = { id: "synthetic-event-id", name: "Synthetic event" };
  const client = {
    async query(sql, values = []) {
      statements.push({ sql, values });
      if (["BEGIN", "BEGIN READ ONLY", "COMMIT"].includes(sql)
        || sql.startsWith("SELECT set_config")) return { rows: [] };
      if (sql.includes("FROM platform_roles")) {
        assert.match(sql, /role = 'super_admin'/);
        return { rows: [{ role: "super_admin" }] };
      }
      if (sql.includes("INSERT INTO tournament_events")) return { rows: [event] };
      if (sql.includes("FROM tournament_events")) return { rows: [event] };
      throw new Error("Unexpected test query.");
    },
    release() { this.released = true; }
  };
  const store = createMatchStore({ async connect() { return client; } });

  assert.deepEqual(await store.createTournamentEvent("synthetic-admin", { name: "Synthetic event" }), event);
  const insert = statements.find(({ sql }) => sql.includes("INSERT INTO tournament_events"));
  const lockedRoleCheck = statements.find(({ sql }) => sql.includes("FROM platform_roles"));
  assert.match(lockedRoleCheck.sql, /FOR SHARE\s*$/,
    "A concurrent platform-role revocation cannot race an authorized event creation.");
  assert.equal(insert.values[4], "synthetic-admin");
  assert.ok(statements.some(({ sql }) => sql === "COMMIT"));

  statements.length = 0;
  assert.deepEqual(await store.listTournamentEvents("synthetic-admin"), [event]);
  assert.ok(statements.some(({ sql }) => sql === "BEGIN READ ONLY"));
  const readOnlyRoleCheck = statements.find(({ sql }) => sql.includes("FROM platform_roles"));
  assert.doesNotMatch(readOnlyRoleCheck.sql, /FOR SHARE/,
    "The read-only event listing uses an ordinary role read.");
  assert.ok(statements.some(({ sql }) => sql.includes("FROM tournament_events")));
  assert.ok(statements.some(({ sql }) => sql === "COMMIT"));
});

test("tournament event service denies unscoped Platform Admin assignments", async () => {
  const statements = [];
  const client = {
    async query(sql, values = []) {
      statements.push({ sql, values });
      if (["BEGIN", "BEGIN READ ONLY", "ROLLBACK"].includes(sql)
        || sql.startsWith("SELECT set_config")) return { rows: [] };
      if (sql.includes("FROM platform_roles")) {
        assert.match(sql, /role = 'super_admin'/);
        return { rows: [] };
      }
      throw new Error("A Platform Admin without event scope must not reach event data.");
    },
    release() { this.released = true; }
  };
  const store = createMatchStore({ async connect() { return client; } });

  await assert.rejects(store.createTournamentEvent("unscoped-platform-admin", { name: "Private event" }),
    (error) => error.status === 403);
  await assert.rejects(store.listTournamentEvents("unscoped-platform-admin"),
    (error) => error.status === 403);
  assert.equal(statements.some(({ sql }) => sql.includes("INSERT INTO tournament_events")), false);
  assert.equal(statements.some(({ sql }) => sql.includes("FROM tournament_events")), false);
});

test("tournament finalization permission comes from participation or exact event ownership, not Platform Admin role", async () => {
  const matchId = "123e4567-e89b-42d3-a456-426614174041";
  const eventId = "123e4567-e89b-42d3-a456-426614174042";
  const eventCreatorId = "verified-event-creator";
  const eventResultAdminId = "scoped-event-result-admin";
  const statements = [];
  const matchRow = {
    id: matchId, match_type: "tournament_flyer", status: "awaiting_confirmation",
    tournament_event_id: eventId, created_by: eventCreatorId,
    league_id: null, season_id: null, division_id: null, home_team_id: null, away_team_id: null
  };
  const scoreboardRow = {
    match_id: matchId, match_type: "tournament_flyer", status: "awaiting_confirmation",
    tournament_event_id: eventId, created_by: eventCreatorId,
    is_official: false, test_only: false, frames_total: 1, frames_completed: 1,
    frames_remaining: 0, home_score: 1, away_score: 0, winner_side: 1
  };
  const client = {
    async query(sql, values = []) {
      statements.push({ sql: String(sql), values });
      if (["BEGIN", "COMMIT", "ROLLBACK"].includes(sql)) return { rows: [] };
      if (sql.includes("FROM matches m\n     WHERE m.id = $1")) return { rows: [matchRow] };
      if (sql.includes("FROM match_scoreboard sb")) return { rows: [scoreboardRow] };
      if (sql.includes("FROM match_frames f") || sql.includes("FROM match_confirmations")
        || sql.includes("FROM match_disputes d")) return { rows: [] };
      if (sql.includes("FROM tournament_events WHERE id = $1 AND created_by = $2")) {
        return { rows: values[1] === eventCreatorId ? [{ id: eventId }] : [] };
      }
      if (sql.includes("FROM tournament_event_assignments assignment_row")) {
        assert.match(sql, /assignment_row\.revoked_at IS NULL/);
        assert.match(sql, /assignment_row\.permissions -> \$3 = 'true'::jsonb/);
        return { rows: values[1] === eventResultAdminId && values[2] === "manage_disputes" ? [{ 1: 1 }] : [] };
      }
      if (sql.includes("FROM match_participants") || sql.includes("SELECT 1 WHERE $2 = (SELECT created_by FROM matches")) {
        return { rows: [] };
      }
      throw new Error("Unexpected tournament match permission query.");
    },
    release() {}
  };
  const store = createMatchStore({ async connect() { return client; } });

  const platformAdminView = await store.getMatch(matchId, "platform-admin-only");
  assert.equal(platformAdminView.permissions.canFinalize, false);
  assert.equal(platformAdminView.permissions.canOperate, false);
  assert.equal(platformAdminView.permissions.canViewDetails, false);

  statements.length = 0;
  const organizerView = await store.getMatch(matchId, eventCreatorId);
  assert.equal(organizerView.permissions.canFinalize, true);
  assert.equal(organizerView.permissions.canOperate, false,
    "An awaiting-confirmation match no longer exposes live scoreboard controls.");
  assert.equal(organizerView.permissions.canViewDetails, true);
  assert.equal(statements.some(({ sql }) => sql.includes("FROM platform_roles")), false,
    "Tournament match finalization does not infer permission from a global Platform Admin role.");

  statements.length = 0;
  const assignedAdministratorView = await store.getMatch(matchId, eventResultAdminId);
  assert.equal(assignedAdministratorView.permissions.canFinalize, true,
    "An active event-scoped result/dispute assignment may finalize an already-confirmed result.");
  assert.equal(assignedAdministratorView.permissions.canOperate, false,
    "An awaiting-confirmation match no longer exposes live scoreboard controls.");
  assert.ok(statements.some(({ sql }) => sql.includes("FROM tournament_event_assignments assignment_row")));
});

test("confirmed event finalization releases its reserved table in the same authorized transaction", async () => {
  const matchId = "123e4567-e89b-42d3-a456-426614174051";
  const eventId = "123e4567-e89b-42d3-a456-426614174052";
  const actorId = "confirmed-event-player";
  const statements = [];
  const matchRow = {
    id: matchId, match_type: "tournament_flyer", status: "awaiting_confirmation",
    tournament_event_id: eventId, created_by: "event-creator", league_id: null,
    season_id: null, division_id: null, home_team_id: null, away_team_id: null
  };
  const scoreboardRow = {
    match_id: matchId, match_type: "tournament_flyer", status: "awaiting_confirmation",
    tournament_event_id: eventId, is_official: false, test_only: false,
    confirmation_mode: "both_sides", home_side_name: "Player One", away_side_name: "Player Two",
    frames_total: 1, frames_completed: 1, frames_remaining: 0,
    home_score: 1, away_score: 0, winner_side: 1
  };
  const client = {
    async query(sql, values = []) {
      const statement = String(sql);
      statements.push({ sql: statement, values });
      if (["BEGIN", "COMMIT", "ROLLBACK"].includes(statement) || statement.startsWith("SELECT set_config")) {
        return { rows: [] };
      }
      if (statement.includes("FROM matches m\n     WHERE m.id = $1")) return { rows: [matchRow] };
      if (statement.includes("FROM match_participants WHERE match_id = $1 AND user_id = $2")) {
        return { rows: values[1] === actorId ? [{ user_id: actorId }] : [] };
      }
      if (statement.includes("UPDATE matches SET status = 'completed'")) {
        matchRow.status = "completed";
        scoreboardRow.status = "completed";
        return { rows: [], rowCount: 1 };
      }
      if (statement.includes("UPDATE tournament_table_assignments")) {
        return { rows: [{ id: "assignment-id" }], rowCount: 1 };
      }
      if (statement.includes("FROM match_scoreboard sb")) return { rows: [scoreboardRow] };
      if (statement.includes("FROM match_frames f") || statement.includes("FROM match_confirmations")
          || statement.includes("FROM match_disputes d")) return { rows: [] };
      throw new Error(`Unexpected finalization query: ${statement.slice(0, 80)}`);
    },
    release() {}
  };
  const store = createMatchStore({ async connect() { return client; } });

  const result = await store.finalizeMatch(matchId, actorId);
  assert.equal(result.match.status, "completed");
  const completionIndex = statements.findIndex(({ sql }) => sql.includes("UPDATE matches SET status = 'completed'"));
  const enableIndex = statements.findIndex(({ sql }) => sql === "SELECT set_config('breakdish.automatic_match_table_release', 'on', true)");
  const releaseIndex = statements.findIndex(({ sql }) => sql.includes("UPDATE tournament_table_assignments"));
  const disableIndex = statements.findIndex(({ sql }) => sql === "SELECT set_config('breakdish.automatic_match_table_release', 'off', true)");
  const commitIndex = statements.findIndex(({ sql }) => sql === "COMMIT");
  assert.ok(completionIndex < enableIndex && enableIndex < releaseIndex && releaseIndex < disableIndex && disableIndex < commitIndex,
    "Match completion, guarded table release, and its audit trigger are in one ordered transaction.");
  assert.deepEqual(statements[releaseIndex].values, [matchId, eventId, actorId]);
  assert.match(statements[releaseIndex].sql, /WHERE match_id=\$1 AND event_id=\$2 AND status='reserved'/,
    "Only the active assignment for this exact saved event match can be released.");
  assert.match(statements[releaseIndex].sql, /released_by=\$3[\s\S]*?release_reason='Match completed;/,
    "Release attribution is the authenticated finalizer and the fixed server reason is auditable.");
});

test("failed event table release rolls back the match result instead of committing a partial completion", async () => {
  const matchId = "123e4567-e89b-42d3-a456-426614174061";
  const eventId = "123e4567-e89b-42d3-a456-426614174062";
  const actorId = "confirmed-event-player";
  const statements = [];
  const matchRow = {
    id: matchId, match_type: "tournament_flyer", status: "awaiting_confirmation",
    tournament_event_id: eventId, created_by: "event-creator", league_id: null,
    season_id: null, division_id: null, home_team_id: null, away_team_id: null
  };
  const client = {
    async query(sql, values = []) {
      const statement = String(sql);
      statements.push({ sql: statement, values });
      if (["BEGIN", "COMMIT", "ROLLBACK"].includes(statement) || statement.startsWith("SELECT set_config")) return { rows: [] };
      if (statement.includes("FROM matches m\n     WHERE m.id = $1")) return { rows: [matchRow] };
      if (statement.includes("FROM match_participants WHERE match_id = $1 AND user_id = $2")) return { rows: [{ user_id: actorId }] };
      if (statement.includes("UPDATE matches SET status = 'completed'")) return { rows: [], rowCount: 1 };
      if (statement.includes("UPDATE tournament_table_assignments")) throw Object.assign(new Error("guard denied"), { code: "42501" });
      throw new Error(`Unexpected failing-finalization query: ${statement.slice(0, 80)}`);
    },
    release() {}
  };
  const store = createMatchStore({ async connect() { return client; } });

  await assert.rejects(store.finalizeMatch(matchId, actorId), (error) => error.code === "42501");
  assert.ok(statements.some(({ sql }) => sql === "ROLLBACK"));
  assert.equal(statements.some(({ sql }) => sql === "COMMIT"), false,
    "A table-release guard failure cannot leave a completed match without its resource release/audit event.");
});

test("shared physical reservations release on match completion only in the opted-in non-production schema", async (t) => {
  const previousNodeEnv = process.env.NODE_ENV;
  const previousFlag = process.env.BREAKDISH_SHARED_PHYSICAL_TABLE_RESERVATIONS_ENABLED;
  const matchId = "123e4567-e89b-42d3-a456-426614174071";
  const actorId = "finalizing-league-player";
  const matchRow = {
    id: matchId, match_type: "singles_league", status: "awaiting_confirmation",
    tournament_event_id: null, created_by: "other-player", league_id: "league-id",
    season_id: "season-id", division_id: "division-id", home_team_id: null, away_team_id: null
  };
  const scoreboardRow = {
    match_id: matchId, match_type: "singles_league", status: "completed", tournament_event_id: null,
    is_official: true, test_only: false, confirmation_mode: "both_sides", home_side_name: "Player One",
    away_side_name: "Player Two", frames_total: 1, frames_completed: 1, frames_remaining: 0,
    home_score: 1, away_score: 0, winner_side: 1
  };

  async function finalize({ nodeEnv, flag, option }) {
    process.env.NODE_ENV = nodeEnv;
    process.env.BREAKDISH_SHARED_PHYSICAL_TABLE_RESERVATIONS_ENABLED = flag;
    const statements = [];
    const client = {
      async query(sql, values = []) {
        const statement = String(sql);
        statements.push({ sql: statement, values });
        if (["BEGIN", "COMMIT", "ROLLBACK"].includes(statement) || statement.startsWith("SELECT set_config")) return { rows: [] };
        if (statement.includes("FROM matches m\n     WHERE m.id = $1")) return { rows: [matchRow] };
        if (statement.includes("FROM match_participants WHERE match_id = $1 AND user_id = $2")) {
          return { rows: values[1] === actorId ? [{ user_id: actorId }] : [] };
        }
        if (statement.includes("UPDATE matches SET status = 'completed'")) return { rows: [], rowCount: 1 };
        if (statement.includes("UPDATE physical_table_reservations")) return { rows: [{ id: "reservation-id" }], rowCount: 1 };
        if (statement.includes("FROM match_scoreboard sb")) return { rows: [scoreboardRow] };
        if (statement.includes("FROM match_frames f") || statement.includes("FROM match_confirmations")
            || statement.includes("FROM match_disputes d")) return { rows: [] };
        throw new Error(`Unexpected shared-reservation finalization query: ${statement.slice(0, 90)}`);
      },
      release() {}
    };
    const store = createMatchStore({ async connect() { return client; } }, { sharedPhysicalTableReservations: option });
    await store.finalizeMatch(matchId, actorId);
    return statements;
  }

  try {
    await t.test("explicit isolated opt-in completes the active reservation with actor and reason", async () => {
      const statements = await finalize({ nodeEnv: "test", flag: "true", option: true });
      const release = statements.find(({ sql }) => sql.includes("UPDATE physical_table_reservations"));
      assert.ok(release);
      assert.deepEqual(release.values, [matchId, actorId]);
      assert.match(release.sql, /status='completed'[\s\S]*?released_by=\$2[\s\S]*?release_reason='Match completed;/);
      assert.match(release.sql, /WHERE match_id=\$1 AND status='reserved'/);
    });

    await t.test("production never enters the candidate reservation branch", async () => {
      const statements = await finalize({ nodeEnv: "production", flag: "true", option: true });
      assert.equal(statements.some(({ sql }) => sql.includes("UPDATE physical_table_reservations")), false);
    });

    await t.test("missing explicit schema flag leaves the established completion path unchanged", async () => {
      const statements = await finalize({ nodeEnv: "test", flag: "false", option: true });
      assert.equal(statements.some(({ sql }) => sql.includes("UPDATE physical_table_reservations")), false);
    });
  } finally {
    if (previousNodeEnv === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = previousNodeEnv;
    if (previousFlag === undefined) delete process.env.BREAKDISH_SHARED_PHYSICAL_TABLE_RESERVATIONS_ENABLED;
    else process.env.BREAKDISH_SHARED_PHYSICAL_TABLE_RESERVATIONS_ENABLED = previousFlag;
  }
});

test("public event service fails closed until an independent publication state exists", async () => {
  const statements = [];
  const client = {
    async query(sql, values = []) {
      statements.push({ sql, values });
      if (["BEGIN READ ONLY", "COMMIT"].includes(sql)) return { rows: [] };
      if (sql.includes("FROM tournament_events")) return { rows: [] };
      throw new Error("Unexpected public event listing query.");
    },
    release() { this.released = true; }
  };
  const store = createMatchStore({ async connect() { return client; } });

  assert.deepEqual(await store.listPublicTournamentEvents(), []);
  const select = statements.find(({ sql }) => sql.includes("FROM tournament_events"));
  assert.match(select.sql, /WHERE false/);
  assert.doesNotMatch(select.sql, /registration_open|in_progress|completed/,
    "A lifecycle state alone is not publication consent.");
  assert.match(select.sql, /SELECT id, name, description, venue, starts_at, status/);
  assert.doesNotMatch(select.sql, /created_by|organizer|email|account/i);
  assert.deepEqual(select.values, []);
  assert.ok(statements.some(({ sql }) => sql === "BEGIN READ ONLY"));
  assert.ok(statements.some(({ sql }) => sql === "COMMIT"));
  assert.equal(client.released, true);
});

test("foreign-key failures log only SQLSTATE and a sanitized constraint name", async (t) => {
  const logs = [];
  t.mock.method(console, "error", (...args) => logs.push(args));

  const rawError = Object.assign(
    new Error("private SQL, username, and submitted identifiers must not be logged"),
    {
      code: "23503",
      constraint: "matches_created_by_fkey",
      detail: "private account identifier",
      table: "matches"
    }
  );
  const queries = [];
  const client = {
    async query(sql) {
      queries.push(sql);
      if (sql === "BEGIN" || sql.startsWith("SELECT set_config")) return { rows: [] };
      if (sql.includes("FROM platform_roles")) return { rows: [{ role: "super_admin" }] };
      if (sql.includes("INSERT INTO matches")) throw rawError;
      if (sql === "ROLLBACK") return { rows: [] };
      throw new Error("Unexpected test query.");
    },
    release() { this.released = true; }
  };
  const store = createMatchStore({ async connect() { return client; } });

  await assert.rejects(
    store.createMatch("synthetic-super-admin-id", {
      type: "practice",
      raceTo: 1,
      participants: [
        { userId: "synthetic-player-a", side: 1 },
        { userId: "synthetic-player-b", side: 2 }
      ],
      frames: [{ type: "singles" }]
    }, {
      testOnly: true,
      idempotencyKey: "123e4567-e89b-42d3-a456-426614174099"
    }),
    (error) => error.status === 404 && error.message === "A referenced player, team, season or match could not be found."
  );

  assert.equal(logs.length, 1);
  assert.equal(logs[0][0], "BREAK DISH match foreign-key failure");
  assert.deepEqual(logs[0][1], { sqlstate: "23503", constraint: "matches_created_by_fkey" });
  const serializedLog = JSON.stringify(logs);
  assert.doesNotMatch(serializedLog, /private|synthetic|SELECT|INSERT|username/i);
  assert.ok(queries.includes("ROLLBACK"), "A failed creation rolls back its transaction.");
  assert.equal(client.released, true);
});

test("foreign-key diagnostic omits malformed constraint text", async (t) => {
  const logs = [];
  t.mock.method(console, "error", (...args) => logs.push(args));
  const client = {
    async query(sql) {
      if (sql === "BEGIN" || sql.startsWith("SELECT set_config")) return { rows: [] };
      if (sql.includes("FROM platform_roles")) return { rows: [{ role: "super_admin" }] };
      if (sql.includes("INSERT INTO matches")) {
        throw Object.assign(new Error("private provider detail"), {
          code: "23503", constraint: "bad name; private detail"
        });
      }
      if (sql === "ROLLBACK") return { rows: [] };
      throw new Error("Unexpected test query.");
    },
    release() {}
  };
  const store = createMatchStore({ async connect() { return client; } });

  await assert.rejects(store.createMatch("synthetic-actor", {
    type: "practice",
    raceTo: 1,
    participants: [
      { userId: "synthetic-player-a", side: 1 },
      { userId: "synthetic-player-b", side: 2 }
    ],
    frames: [{ type: "singles" }]
  }, {
    testOnly: true,
    idempotencyKey: "123e4567-e89b-42d3-a456-426614174099"
  }));

  assert.deepEqual(logs[0][1], { sqlstate: "23503", constraint: null });
  assert.doesNotMatch(JSON.stringify(logs), /private|synthetic|bad name/i);
});

test("non-foreign-key database errors are not written to the diagnostic log", async (t) => {
  const logs = [];
  t.mock.method(console, "error", (...args) => logs.push(args));
  const client = {
    async query(sql) {
      if (sql === "BEGIN" || sql.startsWith("SELECT set_config")) return { rows: [] };
      if (sql.includes("FROM platform_roles")) return { rows: [{ role: "super_admin" }] };
      if (sql.includes("INSERT INTO matches")) {
        throw Object.assign(new Error("sensitive duplicate detail"), {
          code: "23505", constraint: "private_unique_constraint"
        });
      }
      if (sql === "ROLLBACK") return { rows: [] };
      throw new Error("Unexpected test query.");
    },
    release() {}
  };
  const store = createMatchStore({ async connect() { return client; } });

  await assert.rejects(store.createMatch("synthetic-actor", {
    type: "practice",
    raceTo: 1,
    participants: [
      { userId: "synthetic-player-a", side: 1 },
      { userId: "synthetic-player-b", side: 2 }
    ],
    frames: [{ type: "singles" }]
  }, {
    testOnly: true,
    idempotencyKey: "123e4567-e89b-42d3-a456-426614174099"
  }), (error) => error.status === 409);

  assert.deepEqual(logs, []);
});

test("live-frame query gates the detailed projection by a session-derived viewer identity", async () => {
  const captured = [];
  const client = {
    async query(sql, values = []) {
      captured.push({ sql, values });
      if (["BEGIN", "COMMIT"].includes(sql)) return { rows: [] };
      if (sql.includes("FROM match_scoreboard sb")) return { rows: [] };
      throw new Error("Unexpected test query.");
    },
    release() {}
  };
  const store = createMatchStore({ async connect() { return client; } });

  await store.listMatches({ status: "in_progress" }, null, {
    includeCurrentFrame: true, unlimited: true, excludeTestOnly: true
  });
  const anonymousQuery = captured.find(({ sql }) => sql.includes("FROM match_scoreboard sb"));
  assert.ok(anonymousQuery);
  assert.match(anonymousQuery.sql, /AND false\s+ORDER BY f\.frame_number LIMIT 1/,
    "An anonymous SQL query cannot materialize current-frame data.");
  assert.match(anonymousQuery.sql, /false AS viewer_can_view_details/);
  assert.match(anonymousQuery.sql, /sb\.match_type <> 'tournament_flyer'/,
    "Anonymous match discovery excludes event matches until explicit publication exists.");
  assert.doesNotMatch(anonymousQuery.sql, /event_visibility\.status/,
    "Lifecycle state does not act as publication consent.");
  assert.doesNotMatch(anonymousQuery.sql, /event_visibility\.created_by/,
    "An anonymous caller cannot identify or use an event creator relationship.");

  captured.length = 0;
  await store.listMatches({ status: "in_progress" }, "session-derived-player-id", {
    includeCurrentFrame: true, unlimited: true, excludeTestOnly: true
  });
  const participantQuery = captured.find(({ sql }) => sql.includes("FROM match_scoreboard sb"));
  assert.ok(participantQuery);
  assert.equal(participantQuery.values[0], "session-derived-player-id");
  assert.match(participantQuery.sql, /mp\.user_id = \$1/);
  assert.match(participantQuery.sql, /team_registrations tr/);
  assert.match(participantQuery.sql, /league_memberships lm/);
  assert.match(participantQuery.sql, /te_view\.created_by = \$1/);
  assert.match(participantQuery.sql, /event_visibility\.created_by = \$1/,
    "An authenticated event creator can find their draft event match.");
  assert.match(participantQuery.sql, /breakdish_event_has_permission\(event_visibility\.id,\$1,'manage_draw'\)/,
    "An event draw manager can discover only the event scoreboard they are authorized to operate.");
  assert.match(participantQuery.sql, /breakdish_event_has_permission\(event_visibility\.id,\$1,'manage_disputes'\)/,
    "An event dispute manager can discover only the event result they are authorized to investigate.");
  assert.match(participantQuery.sql, /event_participant\.user_id = \$1/,
    "A recorded participant can find their own match while the event is private.");
  assert.match(participantQuery.sql, /mt\.appointed_admin_id = \$1/);
  assert.match(participantQuery.sql, /AS viewer_can_view_details/);
  assert.match(participantQuery.sql, /breakdish_event_has_permission\(te_view\.id,\$1,'manage_draw'\)/,
    "The detailed event-match projection follows current event-scoped result permissions.");
  assert.doesNotMatch(participantQuery.sql, /session-derived-player-id/,
    "Viewer identity is parameterized and never interpolated into SQL.");

  captured.length = 0;
  await store.listMatches({ leagueId: "123e4567-e89b-42d3-a456-426614174000", status: "in_progress" }, "session-derived-player-id", {
    includeCurrentFrame: true, unlimited: true, excludeTestOnly: true
  });
  const filteredParticipantQuery = captured.find(({ sql }) => sql.includes("FROM match_scoreboard sb"));
  assert.ok(filteredParticipantQuery);
  assert.deepEqual(filteredParticipantQuery.values.slice(0, 3), [
    "123e4567-e89b-42d3-a456-426614174000", "session-derived-player-id", "in_progress"
  ]);
  assert.match(filteredParticipantQuery.sql, /mp\.user_id = \$2/,
    "The session identity placeholder follows preceding filters rather than assuming it is $1.");
  assert.match(filteredParticipantQuery.sql, /te_view\.created_by = \$2/);
  assert.match(filteredParticipantQuery.sql, /event_visibility\.created_by = \$2/,
    "Visibility checks use the session parameter after preceding match filters.");
  assert.match(filteredParticipantQuery.sql, /breakdish_event_has_permission\(event_visibility\.id,\$2,'manage_draw'\)/,
    "The scoped event-manager permission query uses the shifted viewer placeholder.");
  assert.match(filteredParticipantQuery.sql, /event_participant\.user_id = \$2/);
  assert.doesNotMatch(filteredParticipantQuery.sql, /mp\.user_id = \$1|te_view\.created_by = \$1/,
    "A filter UUID is never mistaken for the authenticated viewer identity.");
});

test("Shadow Flyer match reads retain the stricter private-view permission boundary", async (t) => {
  const oldNodeEnv = process.env.NODE_ENV;
  if (oldNodeEnv === undefined) delete process.env.NODE_ENV;
  else process.env.NODE_ENV = oldNodeEnv;
  const captured = [];
  const client = {
    async query(sql, values = []) {
      captured.push({ sql: String(sql), values });
      if (["BEGIN", "COMMIT", "ROLLBACK"].includes(String(sql))) return { rows: [] };
      if (String(sql).includes("FROM match_scoreboard sb")) return { rows: [] };
      throw new Error("Unexpected Shadow Flyer read query.");
    },
    release() {}
  };
  const store = createMatchStore({ async connect() { return client; } }, { shadowFlyerModeEnabled: true });
  await store.listMatches({}, "shadow-viewer", { includeCurrentFrame: true, unlimited: true });
  const query = captured.find(({ sql }) => sql.includes("FROM match_scoreboard sb"))?.sql || "";
  assert.match(query, /event_visibility\.event_mode<>'shadow_test' AND public\.breakdish_event_has_permission\(event_visibility\.id,\$1,'manage_draw'\)/,
    "Scoring-manager discovery is limited to non-Shadow events.");
  assert.match(query, /event_visibility\.event_mode='shadow_test' AND \([\s\S]*?'view_private'[\s\S]*?'manage_event'/,
    "Private Shadow events require explicit private-view or event-management authority.");
  assert.match(query, /te_view\.event_mode<>'shadow_test' AND public\.breakdish_event_has_permission\(te_view\.id,\$1,'manage_draw'\)/,
    "Detailed scoreboard projection uses the same private Shadow boundary.");
  t.after(() => {
    if (oldNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = oldNodeEnv;
  });
});
