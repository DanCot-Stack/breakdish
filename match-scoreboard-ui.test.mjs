import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { formatRecordedFrameDuration, persistedSetScore, scoreboardMatchInformation } from "./match-scoreboard-core.mjs";

const client = readFileSync(new URL("./match.js", import.meta.url), "utf8");
const page = readFileSync(new URL("./match.html", import.meta.url), "utf8");
const styles = readFileSync(new URL("./styles.css", import.meta.url), "utf8");

test("saved Singles view uses the BREAK DISH split-card layout and persisted frame scores", () => {
  assert.match(client, /match\.homeScore/);
  assert.match(client, /match\.awayScore/);
  assert.match(client, /textElement\("span", "match-score-unit", "FRAMES"\)/);
  assert.match(client, /scoreboardMatchInformation\(match, frames \|\| \[\]\)/);
  assert.match(styles, /match-score-summary\s*\{[^}]*grid-template-columns:\s*repeat\(2,\s*minmax\(0,\s*1fr\)\)/s);
  assert.match(styles, /match-score-side\.is-side-1\s*\{[^}]*background:[^;]*#[0-9a-f]{3,8}/is);
  assert.match(styles, /match-score-side\.is-side-2\s*\{[^}]*background:[^;]*#[0-9a-f]{3,8}/is);
  assert.doesNotMatch(client, /calculateRaceToSets/,
    "Calculated set totals are never represented as persisted match scores.");
});

test("match information is built from saved format, race, set configuration and current frame only", () => {
  const match = { type: "singles_league", status: "in_progress", raceTo: 3, setsEnabled: true, setsToWin: 2, breakingSide: 2 };
  const information = scoreboardMatchInformation(match, [
    { number: 1, status: "completed" },
    { number: 2, status: "pending" }
  ]);
  assert.deepEqual(information, {
    gameType: "Singles", raceTo: "Race to 3", sets: "Sets to 2", frame: "Frame 2", breakingSide: 2
  });
  assert.deepEqual(scoreboardMatchInformation({ type: "singles_league", status: "in_progress", raceTo: 3 }, []), {
    gameType: "Singles", raceTo: "Race to 3", sets: null, frame: null, breakingSide: null
  });
  assert.equal(scoreboardMatchInformation({ type: "practice", status: "scheduled" }).frame, "Not started");
  assert.equal(scoreboardMatchInformation({ type: "singles_league", status: "completed" }).frame, "Final");
  assert.equal(scoreboardMatchInformation({ type: "singles_league", status: "in_progress", breakingSide: "1" }).breakingSide, null);
});

test("SET SCORE boxes flank the timer only when the API supplies persisted set results", () => {
  const timer = client.match(/function buildMatchTimerPanel\(match\) \{([\s\S]*?)\n  \}/)?.[1] || "";
  assert.ok(timer);
  assert.match(timer, /const savedSetScore = persistedSetScore\(match\)/);
  assert.match(timer, /panel\.dataset\.hasSetScores = savedSetScore \? "true" : "false"/);
  assert.match(timer, /if \(savedSetScore\) \{\s*panel\.append\(buildSetScorePanel\(match, 1, savedSetScore\.home\)\)/);
  assert.match(timer, /if \(savedSetScore\) \{\s*panel\.append\(buildSetScorePanel\(match, 2, savedSetScore\.away\)\)/);
  const cardHeader = client.match(/function buildCardHeader\([\s\S]*?return header;\r?\n  \}/)?.[0] || "";
  assert.ok(cardHeader);
  assert.doesNotMatch(cardHeader, /buildSetScorePanel/);
  assert.match(client, /"SET SCORE"/);
  assert.equal(persistedSetScore({ homeScore: 4, awayScore: 2 }), null,
    "Frame-only records render no set label, number or placeholder.");
  assert.equal(persistedSetScore({ setsEnabled: true, setScore: { persisted: false, home: 1, away: 0 } }), null);
  assert.deepEqual(persistedSetScore({ setsEnabled: true, setScore: { persisted: true, home: 1, away: 0 } }), { home: 1, away: 0 });
  assert.match(styles, /match-timer-bar\[data-has-set-scores="false"\]/);
  assert.match(styles, /match-timer-bar\[data-has-set-scores="true"\]/);
});

test("break highlighting appears only when the saved projection names side 1 or 2", () => {
  assert.match(client, /information\.breakingSide === side/);
  assert.match(client, /nameArea\.classList\.add\("is-to-break"\)/);
  assert.match(client, /textElement\("span", "match-break-label", "TO BREAK"\)/);
  assert.equal(scoreboardMatchInformation({ breakingSide: 3 }).breakingSide, null);
  assert.equal(scoreboardMatchInformation({}).breakingSide, null,
    "The current API has no break-order field, so the interface does not guess or alternate.");
});

test("slim timer is placed immediately above the score cards and uses only saved timestamps", () => {
  const header = client.match(/function buildCardHeader\([\s\S]*?return header;\r?\n  \}/)?.[0] || "";
  assert.ok(header);
  assert.match(header, /const timer = buildMatchTimerPanel\(match\)[\s\S]*?header\.append\(progress, timer, score\)/);
  assert.match(client, /formatElapsedMatchTime\(match, Date\.now\(\), serverOffsetMs\)/);
  assert.match(client, /Pause is unavailable because timer state is not persisted/);
  assert.match(client, /Reset is unavailable because timer state is not persisted/);
  assert.match(client, /"Not recorded"/);
  assert.doesNotMatch(client, /timerEnabled\s*=\s*true/);
});

test("a direct saved-match URL skips discovery content before the scoreboard loads", () => {
  assert.match(client, /new URLSearchParams\(window\.location\.search\)\.get\("id"\)/);
  assert.match(client, /document\.body\.classList\.add\("match-detail-route"\)/);
  assert.match(client, /page\.classList\.add\("has-match-detail", "is-match-detail-loading"\)/);
  assert.match(styles, /is-match-detail-loading[\s\S]*?\.match-journey/);
  assert.match(styles, /has-match-detail[\s\S]*?\.match-centre-content > \.match-journey/);
  assert.match(styles, /body\.match-detail-route \.site-header\.legal-header[\s\S]*?min-height:\s*62px/);
  assert.match(client, /if \(!quiet\) setStatus\("", "success"\)/);
  assert.match(styles, /\[data-match-status\]:not\(:empty\)[\s\S]*?display:\s*block !important/s,
    "Save/error feedback remains visible without a permanent success banner above the board.");
});

test("Shadow/Test event matches identify the private mirror and its non-official status", () => {
  assert.match(client, /if \(match\.eventMode === "shadow_test"\)[\s\S]*?SHADOW \/ TEST FLYER · PRIVATE MIRROR[\s\S]*?excluded from official standings, rankings and competitive player records/s);
  assert.match(readFileSync(new URL("./api/match-store.js", import.meta.url), "utf8"), /if \(isShadowFlyerMatch\) details\.match\.eventMode = "shadow_test"/);
});

test("frame progress is compact and uses saved race settings plus persisted frame rows", () => {
  assert.match(client, /const summary = frameProgressSummary\(match, frames\)/);
  assert.match(client, /summary\.completedFrameNumbers\.includes\(number\)/);
  assert.match(client, /summary\.currentFrameNumber === number/);
  assert.match(styles, /match-frame-progress\.is-unavailable \.match-frame-progress-label\s*\{[^}]*font-size:\s*11px/s);
});

test("score-card selection opens confirmation only for an authorized active scorer", () => {
  assert.match(client, /permissions\.canScore === true && match\.status === "in_progress"[\s\S]*allowScoreActions && typeof onScoreSide === "function"/);
  assert.match(client, /cardContent\.addEventListener\("click", \(\) => Promise\.resolve\(onScoreSide\(side\)\)/);
  assert.match(client, /scoreFrameForSide = async \(side\)/);
  assert.match(client, /openFrameResultDialog\([\s\S]*?submit: async \(payload\) => mutate/);
  assert.match(client, /permissions\.canOperate !== true/);
  assert.match(client, /result\.publicSummary === true \|\| match\.publicSummary === true/);
  assert.match(client, /\/frames\/\$\{frame\.number\}\/result/);
});

test("frame-result choice alone cannot save; only an explicit confirmation submits", () => {
  const chooseHandler = client.match(/frameAchievementChoices\.forEach\(\(button\) => button\.addEventListener\("click", \(\) => \{([\s\S]*?)\n  \}\)\);/)?.[1] || "";
  assert.ok(chooseHandler);
  assert.doesNotMatch(chooseHandler, /submitSelectedFrameResult|pending\.submit/);
  assert.match(client, /confirmFrameResultButton\?\.addEventListener\("click", \(\) => void submitSelectedFrameResult\(\)\)/);
  assert.match(client, /frameResultDialog\.showModal\(\)/);
  assert.match(client, /pending\.submitOnce\(payload\)/);
  assert.match(client, /frameResultDialog\.close\(\)[\s\S]*?restoreScoreboardPositionAndFocus\(\)/);
});

test("four result options retain exact art, normal-win semantics and unavailable OVC state", () => {
  for (const type of ["none", "dish", "counter_dish", "one_visit_clearance"]) {
    assert.ok(page.includes(`data-frame-achievement-option="${type}"`));
  }
  assert.match(page, /data-frame-achievement-option="none"[\s\S]*?Normal Win/);
  assert.match(page, /02_Dish_Full_Card\.png/);
  assert.match(page, /03_Counter_Dish_Full_Card\.png/);
  assert.match(page, /04_One_Visit_Clearance_Full_Card\.png[\s\S]*?Recording unavailable/);
  assert.match(page, /data-frame-achievement-option="one_visit_clearance"[\s\S]*?disabled/);
  assert.match(page, /One-Visit Clearance recording is unavailable until its database, API and statistics support is implemented/);
  assert.match(page, /data-confirm-frame-result disabled>Confirm Frame Winner/);
  assert.match(client, /\["none", "dish", "counter_dish"\]\.includes\(achievement\)/);
  assert.doesNotMatch(client, /one_visit_clearance[^\n]*?\?\s*"none"/);
});

test("history uses saved frame winners, achievements, running totals and recorded durations", () => {
  assert.match(client, /function buildFrameHistoryTable\(match, frames, currentFrame\)/);
  assert.match(client, /table\.className = "score-frame-history-table"/);
  assert.match(client, /formatRecordedFrameDuration\(frame\) \|\| "Not recorded"/);
  assert.match(client, /completed && frame\.outcome === "played"[\s\S]*?achievement\.textContent = "Normal Win"/);
  assert.match(client, /if \(completed && Number\(frame\.winnerSide\) === 1\) homeFrames\+\+/);
  assert.match(client, /if \(completed && Number\(frame\.winnerSide\) === 2\) awayFrames\+\+/);
  assert.match(client, /detail\.append\(buildFrameHistoryTable\(match, framesList, currentFrame\)\)/);
  assert.equal(formatRecordedFrameDuration({ timingStatus: "recorded", durationMilliseconds: 65_000 }), "00:01:05");
  assert.equal(formatRecordedFrameDuration({ timingStatus: "unavailable", durationMilliseconds: 65_000 }), null);
  assert.equal(formatRecordedFrameDuration({ timingStatus: "recorded", durationMilliseconds: null }), null);
});

test("completed-match winner and duration are shown only from saved result fields", () => {
  assert.match(client, /if \(match\.status === "completed"\)/);
  assert.match(client, /\[1, 2\]\.includes\(Number\(match\.winnerSide\)\)/);
  assert.match(client, /Winner not recorded/);
  assert.match(client, /formatElapsedMatchTime\(match, Date\.now\(\), serverOffsetMs\)/);
});

test("mobile layout preserves two compact score panels, touch targets and keyboard focus", () => {
  assert.match(styles, /@media \(max-width:\s*520px\)[\s\S]*?match-score-summary/);
  assert.match(styles, /match-score-card-select:focus-visible\s*\{[^}]*outline:/s);
  assert.match(styles, /match-frame-result-dialog \.dialog-actions button\s*\{[^}]*width:\s*100%/s);
  assert.match(styles, /match-achievement-options\s*\{[^}]*grid-template-columns:\s*repeat\(2,/s);
  assert.match(styles, /match-score-card-select[\s\S]*?cursor:\s*pointer/);
});

test("full-screen control is display-only, keyboard-accessible, and targets the shared scoreboard", () => {
  assert.match(client, /data-scoreboard-fullscreen/);
  assert.match(client, /toggleScoreboardFullscreen\(header, document\)/);
  assert.match(client, /document\.fullscreenElement === header/);
  assert.match(client, /Match data was not changed/);
  assert.match(styles, /match-scoreboard-header:fullscreen/);
  assert.match(styles, /match-scoreboard-fullscreen:focus-visible/);
  assert.match(styles, /match-scoreboard-fullscreen\[hidden\]/);
});

test("result confirmation, dispute, correction and audit paths continue through existing permissions", () => {
  assert.match(client, /permissions\.canFinalize === true/);
  assert.match(client, /permissions\.canRaiseDispute === true/);
  assert.match(client, /permissions\.canViewAudit === true/);
  assert.match(client, /method:\s*"DELETE"/);
  assert.match(client, /title: "Confirm frame correction"[\s\S]*?submit:/);
  assert.match(client, /match\.status === "completed"[\s\S]*?This result is final/);
});

test("unknown match-save outcomes lock scoring and guest creation until the page is reloaded", () => {
  assert.match(client, /if \(isMutation && result\.response\.status >= 500\) error\.matchOutcomeUnknown = true/,
    "A server error on a match write must carry an unknown-outcome marker.");
  assert.match(client, /error\.breakDishActionOutcomeUnknown === true\) \{\s*error\.matchOutcomeUnknown = true/,
    "A fetch rejection on a match write must retain the shared unknown-outcome marker.");
  assert.match(client, /let matchMutationRequiresReload = false/);
  const mutation = client.match(/async function mutate\(action, successMessage\) \{([\s\S]*?)\n  \}/)?.[1] || "";
  assert.ok(mutation);
  assert.match(mutation, /mutationPending \|\| matchMutationRequiresReload/);
  assert.match(mutation, /mutationAcceptedWrites > 0 \|\| outcomeUnknown/,
    "Failed multi-request mutations must lock after any earlier write was accepted.");
  assert.match(mutation, /Do not submit it again until you reload and confirm the match status/);
  assert.match(mutation, /buttons\.forEach\(\(button\) => \{ button\.disabled = true; \}\)/);
  assert.match(mutation, /else \{[\s\S]*?buttons\.forEach\(\(button\) => \{ button\.disabled = false; \}\)/,
    "Controls remain retryable only for a known rejected action with no accepted prior write.");

  const guestCreate = client.slice(client.indexOf("function bindGuestMatchForms"), client.indexOf("async function loadSession"));
  assert.match(guestCreate, /form\.dataset\.outcomeUnknown === "true"/);
  assert.match(guestCreate, /The guest match may have been created\. Do not submit again/);
  assert.match(guestCreate, /submit\.disabled = true/);
  assert.match(client, /if \(matchMutationRequiresReload\) \{\s*frameResultStatus\.textContent/,
    "Frame-result controls stay locked after an unknown save until reload verifies the record.");
});

test("guest scoreboard uses saved match identities, owner-only attestation, and audited name correction", () => {
  const guestScoring = client.slice(client.indexOf("const isGuestOpponentMatch = match.confirmationMode"), client.indexOf("if (frame.status === \"completed\"", client.indexOf("const isGuestOpponentMatch = match.confirmationMode")));
  assert.match(guestScoring, /confirmationMode === "owner_attestation"/);
  assert.match(guestScoring, /currentFramePlayers\(frame, 1\)/);
  assert.match(guestScoring, /guestSelection\[0\]\.isGuest !== true/);
  assert.match(guestScoring, /allowAchievements: !recordedByeSide && !\(isGuestOpponentMatch && side === 2\)/);
  assert.match(guestScoring, /if \(isAutoSingles && !isGuestOpponentMatch\)/,
    "The guest identity is fixed and is never replaced through the registered player-selection API.");
  assert.match(client, /match\.ownerAttestationText \|\| "Attested by the registered player; guest not independently confirmed\."/);
  assert.match(client, /requiredConfirmationCount = isSingleAttestationMatch \? 1 : 2/);
  assert.match(client, /match\.startedAt \? "Record audited name correction" : "Update guest name"/);
});

