import assert from "node:assert/strict";
import test from "node:test";
import { deriveEventFinishingPositions } from "./event-finishing-positions.js";

function entrant(id) { return { type: "main", entryId: id, label: `Player ${id}` }; }
function resultFixture(round, number, sideOneEntryId, sideTwoEntryId, winnerSide = 1) {
  return { type: "main", round, number, matchId: `saved-${round}-${number}`, matchStatus: "completed",
    sideOneEntryId, sideTwoEntryId, sideOneResolved: true, sideTwoResolved: true,
    result: { winnerSide } };
}

test("complete saved knockout derives champion, runner-up and tied round-elimination positions", () => {
  const entrants = Array.from({ length: 8 }, (_, index) => entrant(`p${index + 1}`));
  const fixtures = [
    resultFixture(1,1,"p1","p8",1), resultFixture(1,2,"p4","p5",2),
    resultFixture(1,3,"p2","p7",1), resultFixture(1,4,"p3","p6",2),
    resultFixture(2,1,"p1","p5",1), resultFixture(2,2,"p2","p6",1),
    resultFixture(3,1,"p1","p2",1)
  ];
  assert.deepEqual(deriveEventFinishingPositions({
    competitionFormat:"single_elimination",drawStatus:"confirmed",entrants,fixtures
  }),[
    {label:"Player p1",positionStart:1,positionEnd:1},
    {label:"Player p2",positionStart:2,positionEnd:2},
    {label:"Player p5",positionStart:3,positionEnd:4},
    {label:"Player p6",positionStart:3,positionEnd:4},
    {label:"Player p3",positionStart:5,positionEnd:8},
    {label:"Player p4",positionStart:5,positionEnd:8},
    {label:"Player p7",positionStart:5,positionEnd:8},
    {label:"Player p8",positionStart:5,positionEnd:8}
  ]);
});

test("knockout completion accounts for byes without inventing a participant or result", () => {
  const entrants=["p1","p2","p3","p4","p5"].map(entrant);
  const fixtures=[
    resultFixture(1,1,"p1","p4",1),
    {type:"main",round:1,number:2,matchId:null,sideOneEntryId:"p5",sideTwoEntryId:null,sideOneResolved:true,sideTwoResolved:false,result:null},
    resultFixture(2,1,"p1","p2",1),resultFixture(2,2,"p3","p5",1),
    resultFixture(3,1,"p1","p3",1)
  ];
  assert.deepEqual(deriveEventFinishingPositions({competitionFormat:"single_elimination",drawStatus:"confirmed",entrants,fixtures}),[
    {label:"Player p1",positionStart:1,positionEnd:1},
    {label:"Player p3",positionStart:2,positionEnd:2},
    {label:"Player p2",positionStart:3,positionEnd:4},
    {label:"Player p5",positionStart:3,positionEnd:4},
    {label:"Player p4",positionStart:5,positionEnd:5}
  ]);
});

test("draft, unfinished, duplicate-loss and incomplete source states do not expose finishing positions", () => {
  const base={competitionFormat:"single_elimination",drawStatus:"confirmed",entrants:[entrant("p1"),entrant("p2")],
    fixtures:[resultFixture(1,1,"p1","p2",1)]};
  assert.equal(deriveEventFinishingPositions({...base,drawStatus:"draft"}),null);
  assert.equal(deriveEventFinishingPositions({...base,fixtures:[{...base.fixtures[0],matchStatus:"scheduled"}]}),null);
  assert.equal(deriveEventFinishingPositions({...base,fixtures:[base.fixtures[0],base.fixtures[0]]}),null);
  assert.equal(deriveEventFinishingPositions({...base,entrants:[...base.entrants,{...entrant("p3")}]}),null);
  assert.equal(deriveEventFinishingPositions({...base,competitionFormat:"round_robin"}),null);
});
