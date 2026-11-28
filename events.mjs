import {
  allocatePhysicalTables,
  calculateCompetitionTable,
  competitionFormatCatalog,
  correctEliminationScore,
  estimateCompetitionSlots,
  generateGroupStage,
  generateRoundRobinSchedule,
  generateSingleElimination,
  parseLondonLocalDateTime,
  parseVenueInventories,
  preparePlate,
  qualifyGroupStandings,
  recordEliminationScore,
  validateRaceScore,
  validateRaceToTarget
} from "./competition-engine.mjs";
import { scheduledAtForRound } from "./api/round-robin.js";
import {
  changePreviewEntryStatus,
  applyManualDrawPlacements,
  assertPreviewDrawReady,
  createPreviewEntry,
  previewPlayers,
  previewTeams,
  registerPreviewEntry,
  transitionPreviewRegistration,
  validatePreviewEntryCapacity
} from "./event-registration.mjs";

const form = document.querySelector("#event-wizard");
const formatSelect = document.querySelector("#competition-format");
const formatDescription = document.querySelector("#format-description");
const formatCatalog = document.querySelector("#format-catalog");
const wizardStatus = document.querySelector("#wizard-status");
const review = document.querySelector("#event-review");
const preview = document.querySelector("#event-preview");
const drawOutput = document.querySelector("#draw-output");
const drawStatus = document.querySelector("#draw-status");
const allocationOutput = document.querySelector("#allocation-output");
const registrationControls = document.querySelector("#registration-controls");
const registrationList = document.querySelector("#registration-list");
const registrationStatus = document.querySelector("#registration-status");
const registrationStateStatus = document.querySelector("#registration-state-status");
const registrationStateButton = document.querySelector("#toggle-preview-registration");
const entrantRegistrationStateStatus = document.querySelector("#registration-state-status-entries");
const entrantRegistrationStateButton = document.querySelector("#toggle-preview-registration-entries");
const manualDrawEditor = document.querySelector("#manual-draw-editor");
const manualDrawPlacements = document.querySelector("#manual-draw-placements");
const eventKindStatus = document.querySelector("#event-kind-status");
const steps = [...document.querySelectorAll("[data-wizard-step]")];
const stepButtons = [...document.querySelectorAll("[data-step-button]")];
let activeStep = 0;
let eventDraft = null;
let registrationEntries = [];
let registrationCategory = form.elements.category.value;
let registrationOpen = false;

for (const option of competitionFormatCatalog) {
  const item = document.createElement("option");
  item.value = option.id;
  item.textContent = `${option.label}${option.status === "planned" ? " — planned" : ""}`;
  item.disabled = option.status !== "available";
  formatSelect.append(item);

  const card = document.createElement("article");
  card.className = "format-choice";
  const copy = document.createElement("div");
  const title = document.createElement("strong"); title.textContent = option.label;
  const status = document.createElement("small"); status.textContent = option.status === "available" ? "Available in local preview" : "Planned — not selectable";
  const description = document.createElement("small"); description.textContent = option.description;
  copy.append(title, status, description);
  card.append(copy);
  formatCatalog.append(card);
}

const formValue = (name) => new FormData(form).get(name);
const escapeText = (value) => String(value ?? "");

function setStep(index) {
  activeStep = index;
  steps.forEach((step, stepIndex) => { step.hidden = stepIndex !== index; });
  stepButtons.forEach((button, buttonIndex) => {
    if (buttonIndex === index) button.setAttribute("aria-current", "step");
    else button.removeAttribute("aria-current");
  });
  steps[index].querySelector("h3")?.focus?.();
}

function makeTile(label, value) {
  const tile = document.createElement("div");
  tile.className = "summary-tile";
  const caption = document.createElement("span");
  caption.textContent = label;
  const text = document.createElement("strong");
  text.textContent = escapeText(value);
  tile.append(caption, text);
  return tile;
}

function makeElement(tagName, className = "", text = "") {
  const element = document.createElement(tagName);
  if (className) element.className = className;
  element.textContent = text;
  return element;
}

function entriesFromForm(config = configFromForm()) {
  let approved = assertPreviewDrawReady(registrationEntries, config.maximumParticipants, registrationOpen);
  const format = String(formValue("format"));
  const slotCount = estimateCompetitionSlots(format, approved.length, {
    groupCount: Number(formValue("groupCount")),
    qualifiersPerGroup: Number(formValue("qualifiersPerGroup")),
    plateEnabled: form.elements.plateEnabled.checked,
    plateRound: Number(formValue("plateRound"))
  });
  if (registrationOpen) throw new TypeError("Close registration before generating a draw or fixture preview.");
  const manualSeeds = new Map();
  const manualMode = config.format === "single_elimination" && config.drawMode === "manual";
  if (manualMode) {
    const controls = [...manualDrawPlacements.querySelectorAll("select[name='manualDrawSlot']")];
    approved = applyManualDrawPlacements(approved, controls.map((control) => ({
      previewId: control.dataset.previewId,
      position: control.value ? Number(control.value) : null
    })));
    for (const entry of approved) manualSeeds.set(entry.previewId, entry.seed);
  }
  const parsed = approved.map((entry) => ({
    id: entry.previewId,
    name: entry.name,
    participantIds: entry.participantIds,
    ...(entry.teamId ? { teamId: entry.teamId } : {}),
    ...(manualMode ? { seed: manualSeeds.get(entry.previewId) } : {})
  }));
  parsed.previewSlotCount = slotCount;
  return parsed;
}

function configFromForm() {
  const name = String(formValue("name") || "").trim();
  if (!name || name.length > 160) throw new TypeError("Enter an event name up to 160 characters.");
  const description = String(formValue("description") || "").trim();
  if (description.length > 2000) throw new TypeError("Description must be 2,000 characters or fewer.");
  const organiser = String(formValue("organiser") || "").trim();
  if (!organiser || organiser.length > 120) throw new TypeError("Enter an organiser display name up to 120 characters.");
  const format = competitionFormatCatalog.find((item) => item.id === formValue("format"));
  if (!format || format.status !== "available") throw new TypeError("Choose a competition system available in this local preview.");
  const raceTo = validateRaceToTarget(Number(formValue("raceTo")));
  const startsAt = parseLondonLocalDateTime(String(formValue("startsAt") || ""));
  const venueInventories = parseVenueInventories(String(formValue("venueInventories") || ""));
  const plateEnabled = form.elements.plateEnabled.checked;
  if (plateEnabled && format.id !== "single_elimination") throw new TypeError("The Plate preview currently requires a Single Elimination Main Draw.");
  const plateRaceTo = plateEnabled ? validateRaceToTarget(Number(formValue("plateRaceTo"))) : null;
  const needsPoints = ["round_robin", "double_round_robin", "groups_knockout"].includes(format.id);
  const pointInputs = ["winPoints", "lossPoints", "pointsPerFrame"];
  if (needsPoints && pointInputs.some((field) => formValue(field) == null || String(formValue(field)).trim() === "")) {
    throw new TypeError("Enter every points value explicitly; this preview does not assume competition points.");
  }
  const points = needsPoints ? {
    winPoints: Number(formValue("winPoints")),
    drawPoints: null,
    lossPoints: Number(formValue("lossPoints")),
    drawsAllowed: false,
    pointsPerFrame: Number(formValue("pointsPerFrame")),
    tieBreakers: ["match_wins", "frame_difference", "frames_for"]
  } : null;
  const roundIntervalDays = Number(formValue("roundIntervalDays"));
  if (!Number.isInteger(roundIntervalDays) || roundIntervalDays < 1 || roundIntervalDays > 365) throw new TypeError("Round spacing must be from 1 to 365 days.");
  if (points) {
    for (const [label, value] of [["win points", points.winPoints], ["loss points", points.lossPoints], ["points per frame", points.pointsPerFrame]]) {
      if (!Number.isInteger(value) || value < 0 || value > 1000) throw new TypeError(`${label} must be a whole number from 0 to 1,000.`);
    }
  }
  const groupCount = Number(formValue("groupCount"));
  const qualifiersPerGroup = Number(formValue("qualifiersPerGroup"));
  const durationDays = Number(formValue("durationDays"));
  if (!Number.isInteger(durationDays) || durationDays < 1 || durationDays > 90) throw new TypeError("Planned event duration must be from 1 to 90 days.");
  const registrationOpensAt = String(formValue("registrationOpensAt") || "").trim()
    ? parseLondonLocalDateTime(String(formValue("registrationOpensAt"))) : null;
  const registrationClosesAt = String(formValue("registrationClosesAt") || "").trim()
    ? parseLondonLocalDateTime(String(formValue("registrationClosesAt"))) : null;
  if (registrationOpensAt && new Date(registrationOpensAt) >= new Date(startsAt)) throw new TypeError("Registration must open before the event starts.");
  if (registrationClosesAt && new Date(registrationClosesAt) >= new Date(startsAt)) throw new TypeError("Registration must close before the event starts.");
  if (registrationOpensAt && registrationClosesAt && new Date(registrationOpensAt) >= new Date(registrationClosesAt)) {
    throw new TypeError("Registration must open before it closes.");
  }
  const entryFee = String(formValue("entryFee") || "").trim() ? Number(formValue("entryFee")) : null;
  if (entryFee != null && (!Number.isFinite(entryFee) || entryFee < 0 || entryFee > 10000)) throw new TypeError("Enter an informational fee from £0 to £10,000.");
  return {
    name, description, organiser,
    eventType: String(formValue("eventType")),
    category: String(formValue("category")),
    format: format.id,
    startsAt,
    durationDays,
    registrationOpensAt,
    registrationClosesAt,
    venueInventories,
    maximumParticipants: Number(formValue("maximumParticipants")),
    roundIntervalDays,
    groupCount,
    qualifiersPerGroup,
    reverseReturnLeg: form.elements.reverseReturnLeg.checked,
    registrationApproval: String(formValue("registrationApproval")),
    waitlistEnabled: form.elements.waitlistEnabled.checked,
    entryFee,
    audience: String(formValue("audience")),
    registrationOpen,
    publicationState: "draft",
    drawMode: String(formValue("drawMode")),
    verifiedAccounts: form.elements.verifiedAccounts.checked,
    announcements: form.elements.announcements.checked,
    paymentTracking: form.elements.paymentTracking.checked,
    additionalOrganisers: String(formValue("additionalOrganisers") || "").trim(),
    raceTo,
    plate: { enabled: plateEnabled, round: Number(formValue("plateRound")), raceTo: plateRaceTo },
    points
  };
}

function updateReview() {
  const config = configFromForm();
  const approvedCount = registrationEntries.filter((entry) => entry.status === "approved").length;
  validatePreviewEntryCapacity(registrationEntries, config.maximumParticipants);
  const previewSlots = approvedCount >= 2 ? estimateCompetitionSlots(config.format, approvedCount, {
    groupCount: Number(formValue("groupCount")),
    qualifiersPerGroup: Number(formValue("qualifiersPerGroup")),
    plateEnabled: form.elements.plateEnabled.checked,
    plateRound: Number(formValue("plateRound"))
  }) : null;
  const venueSummary = config.venueInventories.length
    ? config.venueInventories.map((venue) => `${venue.name} (${venue.tables.join(", ")})`).join("; ")
    : "Not configured";
  review.replaceChildren(
    makeTile("Event", `${config.eventType === "flyer" ? "Flyer" : "Tournament"}: ${config.name}`),
    makeTile("Organiser (preview)", config.organiser),
    makeTile("Category / format", `${config.category} · ${competitionFormatCatalog.find((item) => item.id === config.format).label}`),
    makeTile("Registration", `${approvedCount} approved · ${registrationEntries.length} total / ${config.maximumParticipants} capacity`),
    makeTile("Publication state", "DRAFT · UNPUBLISHED (preview only)"),
    makeTile("Registration state", `${registrationOpen ? "OPEN" : "CLOSED"} (local rehearsal only)`),
    makeTile("Audience planning", config.audience),
    makeTile("Race format", `First to ${config.raceTo} · up to ${2 * config.raceTo - 1} frames`),
    makeTile("Start", `${new Intl.DateTimeFormat("en-GB", { dateStyle: "medium", timeStyle: "short", timeZone: "Europe/London" }).format(new Date(config.startsAt))} Europe/London`),
    makeTile("Duration", `${config.durationDays} day(s) · ${config.eventType === "flyer" ? "Flyer rounds scheduled on event day" : `${config.roundIntervalDays} day(s) between rounds`}`),
    makeTile("Entry approval policy", config.registrationApproval === "approval" ? "Organiser approval required" : "Eligible entries approved automatically"),
    makeTile("Entry fee", config.entryFee == null ? "None listed" : `£${config.entryFee.toFixed(2)} · informational only`),
    makeTile("Venue / physical tables", venueSummary),
    makeTile("Preview match slots", previewSlots ?? "Available after two approvals"),
    makeTile("The Plate", config.plate.enabled ? `Round ${config.plate.round} losers · Race to ${config.plate.raceTo}` : "Off")
  );
}

function entrantLabel(id) {
  return eventDraft.entrants.find((entry) => entry.id === id)?.name || "Awaiting winner";
}

function renderElimination(bracket, title, target, plateMode = false, bracketKey = "bracket") {
  const heading = document.createElement("h3");
  heading.textContent = title;
  drawOutput.append(heading);
  for (const round of bracket.rounds) {
    const card = document.createElement("section");
    card.className = "round-card";
    const roundHeading = document.createElement("h3");
    roundHeading.textContent = round.roundNumber === bracket.rounds.length ? "Final" : `Round ${round.roundNumber}`;
    card.append(roundHeading);
    for (const match of round.matches) {
      const row = document.createElement("article");
      row.className = "bracket-match";
      const info = document.createElement("div");
      const titleText = document.createElement("p");
      titleText.textContent = match.outcome === "bye"
        ? `${entrantLabel(match.winnerId)} · Bye`
        : `${entrantLabel(match.sideOneId)} v ${entrantLabel(match.sideTwoId)}`;
      const state = document.createElement("small");
      state.textContent = match.outcome === "bye" ? `Bye — ${entrantLabel(match.winnerId)} advances` : match.status === "completed" ? `Completed · ${entrantLabel(match.winnerId)} (${match.score?.join("–") || "bye"})` : match.status === "ready" ? `Ready · Race to ${target}` : "Waiting for previous round results";
      info.append(titleText, state);
      row.append(info);
      if (match.status === "ready") {
        const scoring = document.createElement("form");
        scoring.className = "score-demo-form";
        scoring.setAttribute("aria-label", `Synthetic score for ${match.id}`);
        for (const [side, label] of [[1, "Side one frames"], [2, "Side two frames"]]) {
          const input = document.createElement("input");
          input.type = "number"; input.min = "0"; input.max = String(target); input.required = true;
          input.setAttribute("aria-label", label); input.dataset.side = String(side);
          scoring.append(input);
        }
        const save = document.createElement("button");
        save.type = "submit"; save.textContent = "Record preview result";
        scoring.append(save);
        scoring.addEventListener("submit", (event) => {
          event.preventDefault();
          try {
            const one = Number(scoring.querySelector('[data-side="1"]').value);
            const two = Number(scoring.querySelector('[data-side="2"]').value);
            const updated = plateMode
              ? { ...eventDraft, plateBracket: recordEliminationScore(eventDraft.plateBracket, match.id, one, two, target) }
              : { ...eventDraft, bracket: recordEliminationScore(eventDraft.bracket, match.id, one, two, target) };
            eventDraft = updated;
            drawStatus.textContent = "Result added to this in-memory preview only. A preview audit marker is visible below; no server record or audit entry was created.";
            renderDraw();
          } catch (error) { drawStatus.textContent = error.message; }
        });
        row.append(scoring);
      } else if (match.outcome === "played") {
        const correction = document.createElement("details");
        correction.className = "score-correction-preview";
        const correctionSummary = document.createElement("summary"); correctionSummary.textContent = "Preview an authorised correction";
        const correctionForm = document.createElement("form"); correctionForm.className = "score-demo-form";
        for (const [side, label] of [[1, "Corrected side one frames"], [2, "Corrected side two frames"]]) {
          const input = document.createElement("input");
          input.type = "number"; input.min = "0"; input.max = String(target); input.required = true;
          input.value = String(match.score?.[side - 1] ?? 0); input.setAttribute("aria-label", label); input.dataset.side = String(side);
          correctionForm.append(input);
        }
        const reason = document.createElement("input"); reason.type = "text"; reason.required = true; reason.minLength = 10; reason.maxLength = 500;
        reason.placeholder = "Reason for correction"; reason.setAttribute("aria-label", "Reason for preview correction"); correctionForm.append(reason);
        const authorise = document.createElement("label"); authorise.className = "feature-check";
        const authorisedCheck = document.createElement("input"); authorisedCheck.type = "checkbox"; authorisedCheck.required = true;
        const authoriseText = document.createElement("span"); authoriseText.textContent = "Simulate an authorised organiser (preview only)";
        authorise.append(authorisedCheck, authoriseText); correctionForm.append(authorise);
        const saveCorrection = document.createElement("button"); saveCorrection.type = "submit"; saveCorrection.textContent = "Apply preview correction"; correctionForm.append(saveCorrection);
        correctionForm.addEventListener("submit", (event) => {
          event.preventDefault();
          try {
            const one = Number(correctionForm.querySelector('[data-side="1"]').value);
            const two = Number(correctionForm.querySelector('[data-side="2"]').value);
            const previousWinnerId = bracket.results[match.id]?.winnerId;
            const updated = correctEliminationScore(bracket, match.id, one, two, target, {
              authorised: authorisedCheck.checked, actorId: "preview-organiser", reason: reason.value
            });
            const nextDraft = { ...eventDraft, [bracketKey]: updated };
            const invalidatesPlate = bracketKey === "bracket" && eventDraft.config.plate.enabled
              && match.roundNumber === eventDraft.config.plate.round
              && previousWinnerId !== updated.results[match.id]?.winnerId;
            const supersedesPlate = invalidatesPlate && Boolean(eventDraft.plateBracket);
            if (supersedesPlate) {
              nextDraft.supersededPlatePreviews = [...(eventDraft.supersededPlatePreviews || []), {
                results: Object.entries(eventDraft.plateBracket.results).map(([id, result]) => ({ id, ...result })),
                auditEvents: [...eventDraft.plateBracket.auditEvents]
              }];
              nextDraft.plateBracket = null;
              nextDraft.plateChampionId = null;
            }
            eventDraft = nextDraft;
            drawStatus.textContent = supersedesPlate
              ? "Correction applied to this local preview only. The selected-round loser changed, so the current Plate preview was superseded and must be regenerated; its preview history remains below. No server result changed."
              : invalidatesPlate
                ? "Correction applied to this local preview only. The selected-round loser changed; prepare The Plate after the corrected Main Draw round is complete. No Plate preview existed to supersede and no server result changed."
              : "Correction applied to this local preview only. The original preview event remains in the audit history; no server result changed.";
            renderDraw();
          } catch (error) { drawStatus.textContent = error.message; }
        });
        correction.append(correctionSummary, correctionForm);
        row.append(correction);
      }
      card.append(row);
    }
    drawOutput.append(card);
  }
  if (bracket.auditEvents.length) {
    const history = document.createElement("details"); history.className = "review-audit";
    const summary = document.createElement("summary"); summary.textContent = `Local preview activity (${bracket.auditEvents.length})`;
    const list = document.createElement("ol");
    for (const item of bracket.auditEvents) {
      const description = item.type === "result_corrected_in_local_preview"
        ? `Corrected ${item.matchId}; reason: ${item.reason}` : `Recorded preview result for ${item.matchId}`;
      const entry = document.createElement("li"); entry.textContent = description; list.append(entry);
    }
    history.append(summary, list); drawOutput.append(history);
  }
  const championId = bracket.rounds.at(-1)?.matches[0]?.winnerId;
  if (bracket.rounds.at(-1)?.matches[0]?.status === "completed" && bracket.rounds.at(-1)?.matches[0]?.outcome === "played") {
    const champion = document.createElement("p");
    champion.className = "feature-status";
    champion.textContent = `${plateMode ? "The Plate" : title} champion: ${entrantLabel(championId)} (preview only).`;
    drawOutput.append(champion);
  }
}

function renderSchedule(rounds, title, target, key, participants, resultKey = key) {
  const heading = document.createElement("h3"); heading.textContent = title; drawOutput.append(heading);
  for (const round of rounds) {
    const section = document.createElement("section"); section.className = "round-card";
    const label = document.createElement("h3"); label.textContent = `Round ${round.roundNumber}${round.bye ? ` · Bye: ${entrantLabel(round.bye)}` : ""}`;
    section.append(label);
    for (const fixture of round.fixtures) {
      const row = document.createElement("article"); row.className = "bracket-match";
      const result = eventDraft.results[resultKey]?.[fixture.id];
      const info = document.createElement("div");
      const matchup = document.createElement("p"); matchup.textContent = `${fixture.sideOne.name} v ${fixture.sideTwo.name}`;
      const state = document.createElement("small"); state.textContent = result ? `Completed · ${result.sideOneFrames}–${result.sideTwoFrames}` : `Scheduled · ${new Intl.DateTimeFormat("en-GB", { dateStyle: "medium", timeStyle: "short", timeZone: "Europe/London" }).format(new Date(fixture.scheduledAt))} Europe/London`;
      info.append(matchup, state); row.append(info);
      if (!result) {
        const scoreForm = document.createElement("form"); scoreForm.className = "score-demo-form";
        for (const [side, labelText] of [[1, "Side one frames"], [2, "Side two frames"]]) {
          const input = document.createElement("input"); input.type = "number"; input.min = "0"; input.max = String(target); input.required = true; input.dataset.side = String(side); input.setAttribute("aria-label", labelText); scoreForm.append(input);
        }
        const save = document.createElement("button"); save.type = "submit"; save.textContent = "Record preview result"; scoreForm.append(save);
        scoreForm.addEventListener("submit", (event) => {
          event.preventDefault();
          try {
            const one = Number(scoreForm.querySelector('[data-side="1"]').value);
            const two = Number(scoreForm.querySelector('[data-side="2"]').value);
            validateRaceScore(one, two, target);
            eventDraft.results[resultKey] ??= {};
            eventDraft.results[resultKey][fixture.id] = { sideOneFrames: one, sideTwoFrames: two };
            drawStatus.textContent = "Preview result accepted; no server record or audit entry was created.";
            renderDraw();
          } catch (error) { drawStatus.textContent = error.message; }
        });
        row.append(scoreForm);
      }
      section.append(row);
    }
    drawOutput.append(section);
  }
  if (key === "roundRobin") {
    const fixtures = rounds.flatMap((round) => round.fixtures);
    const table = calculateCompetitionTable(participants, fixtures, eventDraft.results[resultKey] || {}, eventDraft.config.points);
    const tableSection = document.createElement("section"); tableSection.className = "round-card";
    const tableTitle = document.createElement("h3"); tableTitle.textContent = "Preview table"; tableSection.append(tableTitle);
    const list = document.createElement("ol");
    for (const row of table) { const item = document.createElement("li"); item.textContent = `${row.position}. ${row.name} · ${row.points} pts · FF ${row.framesFor} · FA ${row.framesAgainst} · FD ${row.frameDifference}`; list.append(item); }
    tableSection.append(list); drawOutput.append(tableSection);
  }
}

function renderDraw() {
  drawOutput.replaceChildren();
  allocationOutput.replaceChildren();
  if (!eventDraft) return;
  if (eventDraft.config.format === "single_elimination") renderElimination(eventDraft.bracket, "Main Draw", eventDraft.config.raceTo);
  else if (eventDraft.config.format === "round_robin" || eventDraft.config.format === "double_round_robin") {
    renderSchedule(eventDraft.schedule, "Fixtures", eventDraft.config.raceTo, "roundRobin", eventDraft.entrants, "roundRobin");
  } else if (eventDraft.config.format === "groups_knockout") {
    for (const group of eventDraft.groupStage.groups) {
      const groupFixtures = group.rounds.flatMap((round) => round.fixtures);
      renderSchedule(group.rounds, group.label, eventDraft.config.raceTo, "group", group.entrants, group.id);
      const table = calculateCompetitionTable(group.entrants, groupFixtures, eventDraft.results[group.id] || {}, eventDraft.config.points);
      const section = document.createElement("section"); section.className = "round-card";
      const title = document.createElement("h3"); title.textContent = `${group.label} preview table`; section.append(title);
      const list = document.createElement("ol");
      for (const row of table) { const item = document.createElement("li"); item.textContent = `${row.position}. ${row.name} · ${row.points} pts · FF ${row.framesFor} · FA ${row.framesAgainst} · FD ${row.frameDifference}`; list.append(item); }
      section.append(list); drawOutput.append(section);
    }
    const qualify = document.createElement("button"); qualify.type = "button"; qualify.className = "button button-gold"; qualify.textContent = "Preview group qualifiers and knockout";
    qualify.addEventListener("click", () => {
      try {
        const tables = eventDraft.groupStage.groups.map((group) => ({
          groupNumber: group.groupNumber,
          rows: calculateCompetitionTable(group.entrants, group.rounds.flatMap((round) => round.fixtures), eventDraft.results[group.id] || {}, eventDraft.config.points)
        }));
        const qualified = qualifyGroupStandings(tables, eventDraft.groupStage.qualifiersPerGroup);
        eventDraft.groupKnockout = generateSingleElimination(qualified);
        renderDraw();
      } catch (error) { drawStatus.textContent = error.message; }
    });
    drawOutput.append(qualify);
    if (eventDraft.groupKnockout) renderElimination(eventDraft.groupKnockout, "Group Knockout", eventDraft.config.raceTo, false, "groupKnockout");
  }
  const plateButton = document.querySelector("#prepare-plate");
  plateButton.hidden = !eventDraft.config.plate.enabled || eventDraft.config.format !== "single_elimination";
  if (eventDraft.plateBracket) renderElimination(eventDraft.plateBracket, `The Plate · Round ${eventDraft.config.plate.round} qualifiers`, eventDraft.config.plate.raceTo, true, "plateBracket");
  else if (eventDraft.plateChampionId) {
    const champion = document.createElement("p"); champion.className = "feature-status";
    champion.textContent = `${entrantLabel(eventDraft.plateChampionId)} advances as the sole Plate qualifier (local preview only).`;
    drawOutput.append(champion);
  }
  for (const [index, history] of (eventDraft.supersededPlatePreviews || []).entries()) {
    const details = document.createElement("details"); details.className = "review-audit";
    const summary = document.createElement("summary"); summary.textContent = `Superseded Plate preview ${index + 1} · local history`;
    const body = document.createElement("div");
    for (const result of history.results) {
      const item = document.createElement("p");
      item.textContent = `${result.id} · ${entrantLabel(result.winnerId)} · ${result.score.join("–")}`;
      body.append(item);
    }
    for (const event of history.auditEvents) {
      const item = document.createElement("p"); item.textContent = `${event.type.replaceAll("_", " ")} · ${event.matchId}`; body.append(item);
    }
    details.append(summary, body); drawOutput.append(details);
  }
}

function appendSelect(parent, name, labelText, options, { placeholder = "Choose…", multiple = false } = {}) {
  const label = document.createElement("label");
  label.className = "feature-field";
  const caption = document.createElement("span"); caption.textContent = labelText;
  const select = document.createElement("select"); select.name = name; select.multiple = multiple;
  if (!multiple) {
    const empty = document.createElement("option"); empty.value = ""; empty.textContent = placeholder; select.append(empty);
  }
  for (const option of options) {
    const item = document.createElement("option"); item.value = option.id; item.textContent = option.name; select.append(item);
  }
  label.append(caption, select); parent.append(label);
  return select;
}

function teamRosterControls(panel, teamId = previewTeams[0].id) {
  const team = previewTeams.find((item) => item.id === teamId) || previewTeams[0];
  const squadHeading = document.createElement("strong"); squadHeading.textContent = "Select this event's squad"; panel.append(squadHeading);
  const squad = document.createElement("div"); squad.className = "team-squad-options";
  for (const playerId of team.rosterIds) {
    const player = previewPlayers.find((item) => item.id === playerId);
    const label = document.createElement("label");
    const check = document.createElement("input"); check.type = "checkbox"; check.name = "squadMember"; check.value = player.id;
    label.append(check, document.createTextNode(player.name)); squad.append(label);
  }
  panel.append(squad);
  appendSelect(panel, "teamCaptain", "Event captain (must be selected in the squad)", team.rosterIds.map((id) => previewPlayers.find((player) => player.id === id)));
}

function renderRegistrationControls() {
  registrationControls.replaceChildren();
  const category = String(formValue("category"));
  const panel = document.createElement("div"); panel.className = "registration-panel";
  const heading = document.createElement("h4"); heading.textContent = `${category === "team" ? "Team" : category[0].toUpperCase() + category.slice(1)} entry · synthetic fixtures`; panel.append(heading);
  const explanation = document.createElement("p"); explanation.className = "feature-help";
  explanation.textContent = "These demo records are not BREAK DISH accounts or approved league teams. No public profiles or permanent team records are changed.";
  panel.append(explanation);
  if (category === "singles") {
    appendSelect(panel, "singlePlayer", "Add Player / Register Player", previewPlayers.map(({ id, name }) => ({ id, name: `${name} · synthetic profile` })));
  } else if (category === "doubles") {
    appendSelect(panel, "doublesPlayerOne", "First registered player", previewPlayers.map(({ id, name }) => ({ id, name: `${name} · synthetic profile` })));
    appendSelect(panel, "doublesPlayerTwo", "Second registered player", previewPlayers.map(({ id, name }) => ({ id, name: `${name} · synthetic profile` })));
    const pairLabel = document.createElement("label"); pairLabel.className = "feature-field";
    const pairCaption = document.createElement("span"); pairCaption.textContent = "Optional Doubles pair name"; pairLabel.append(pairCaption);
    const pairName = document.createElement("input"); pairName.name = "pairName"; pairName.maxLength = 80; pairLabel.append(pairName); panel.append(pairLabel);
    const note = document.createElement("small"); note.className = "feature-help"; note.textContent = "Without a pair name, both registered players' names are shown. A pair name does not create a permanent league team."; panel.append(note);
  } else {
    const teamSelect = appendSelect(panel, "previewTeam", "Add an existing event team", previewTeams.map(({ id, name }) => ({ id, name: `${name} · synthetic team` })));
    const rosterArea = document.createElement("div"); rosterArea.id = "team-roster-controls"; panel.append(rosterArea);
    teamRosterControls(rosterArea, teamSelect.value || previewTeams[0].id);
    teamSelect.addEventListener("change", () => {
      rosterArea.replaceChildren(); teamRosterControls(rosterArea, teamSelect.value);
    });
    const note = document.createElement("small"); note.className = "feature-help"; note.textContent = "Only this local event squad is selected. A real organiser cannot edit the permanent league roster through this flow."; panel.append(note);
  }
  registrationControls.append(panel);
}

function renderRegistrationList() {
  registrationList.replaceChildren();
  registrationEntries.forEach((entry) => {
    const card = document.createElement("article"); card.className = "registration-entry";
    const copy = document.createElement("div");
    const name = document.createElement("strong"); name.textContent = entry.name;
    const detail = document.createElement("small");
    const statusLabel = entry.status === "waitlisted" ? "Waiting list" : entry.status === "pending" ? "Awaiting preview approval" : entry.status;
    detail.textContent = `${entry.entryType === "team" ? `${entry.participantIds.length} selected squad members` : `${entry.participantIds.length} registered participant(s)`} · ${statusLabel} · local only`;
    copy.append(name, detail); card.append(copy);
    const actions = document.createElement("div"); actions.className = "feature-actions";
    if (registrationOpen && entry.status === "pending") {
      for (const [action, label] of [["approved", "Approve preview entry"], ["rejected", "Reject preview entry"]]) {
        const button = document.createElement("button"); button.type = "button"; button.className = "button button-quiet"; button.textContent = label;
        button.addEventListener("click", () => updateRegistrationEntry(entry.previewId, action)); actions.append(button);
      }
    }
    if (registrationOpen && !new Set(["withdrawn", "rejected"]).has(entry.status)) {
      const withdraw = document.createElement("button"); withdraw.type = "button"; withdraw.className = "button button-quiet"; withdraw.textContent = "Withdraw preview entry";
      withdraw.addEventListener("click", () => updateRegistrationEntry(entry.previewId, "withdrawn")); actions.append(withdraw);
    }
    if (actions.childElementCount) card.append(actions);
    registrationList.append(card);
  });
}

function updateRegistrationStateUi(message = "") {
  const state = registrationOpen ? "open" : "closed";
  const controls = [
    [registrationStateButton, registrationStateStatus],
    [entrantRegistrationStateButton, entrantRegistrationStateStatus]
  ];
  const statusMessage = message || (registrationOpen
    ? "Preview registration is OPEN. Synthetic entries can be added or reviewed; nothing is saved."
    : "Preview registration is CLOSED. The approved preview list is frozen for draw review.");
  for (const [button, status] of controls) {
    button.dataset.state = state;
    button.classList.toggle("is-open", registrationOpen);
    button.classList.toggle("is-closed", !registrationOpen);
    button.setAttribute("aria-pressed", String(registrationOpen));
    button.textContent = `Registration: ${registrationOpen ? "OPEN" : "CLOSED"}${eventDraft ? " · DRAW LOCKED" : ""}`;
    button.disabled = Boolean(eventDraft);
    status.textContent = statusMessage;
  }
  const canEditEntries = registrationOpen && !eventDraft;
  document.querySelector("#add-preview-entry").disabled = !canEditEntries;
  document.querySelector("[data-load-synthetic]").disabled = !canEditEntries;
  renderRegistrationList();
}

function setRegistrationOpen(open) {
  const transition = transitionPreviewRegistration({ currentOpen: registrationOpen, drawLocked: Boolean(eventDraft), nextOpen: Boolean(open) });
  if (!transition.allowed) {
    updateRegistrationStateUi(`${transition.reason} This page will not silently change it.`);
    return false;
  }
  registrationOpen = transition.isOpen;
  updateRegistrationStateUi();
  return true;
}

function renderManualDrawEditor() {
  const manual = formatSelect.value === "single_elimination" && form.elements.drawMode.value === "manual";
  manualDrawEditor.hidden = !manual;
  manualDrawPlacements.replaceChildren();
  if (!manual) return;
  const approved = registrationEntries.filter((entry) => entry.status === "approved");
  if (registrationOpen) {
    manualDrawPlacements.append(makeElement("p", "feature-warning", "Close registration before placing the approved entrants."));
    return;
  }
  if (approved.length < 2) {
    manualDrawPlacements.append(makeElement("p", "feature-help", "At least two approved entries are required before the manual draw editor is available."));
    return;
  }
  const selections = new Map();
  for (const entry of approved) {
    const label = makeElement("label", "feature-field manual-draw-row");
    label.append(makeElement("span", "", entry.name));
    const select = document.createElement("select");
    select.name = "manualDrawSlot";
    select.dataset.previewId = entry.previewId;
    select.setAttribute("aria-label", `Draw position for ${entry.name}`);
    const prompt = makeElement("option", "", "Choose a position"); prompt.value = ""; select.append(prompt);
    for (let position = 1; position <= approved.length; position += 1) {
      const option = makeElement("option", "", `Position ${position}`); option.value = String(position); select.append(option);
    }
    select.addEventListener("change", () => {
      selections.set(entry.previewId, select.value);
      for (const other of manualDrawPlacements.querySelectorAll("select[name='manualDrawSlot']")) {
        const used = new Set([...selections.entries()].filter(([id, value]) => id !== other.dataset.previewId && value).map(([, value]) => value));
        for (const option of other.options) {
          option.disabled = option.value !== "" && option.value !== other.value && used.has(option.value);
        }
      }
    });
    label.append(select); manualDrawPlacements.append(label);
  }
}

function updateRegistrationEntry(previewId, status) {
  if (!registrationOpen || eventDraft) {
    registrationStatus.textContent = "The preview entrant list is frozen while registration is closed or a draw exists.";
    return;
  }
  try {
    registrationEntries = changePreviewEntryStatus(registrationEntries, previewId, status, "Local organiser preview action");
    renderRegistrationList();
    registrationStatus.textContent = `Preview entry ${status}. Its local status history remains in memory; no server or audit record was written.`;
  } catch (error) { registrationStatus.textContent = error.message; }
}

function scheduleRoundStart(config, roundNumber) {
  if (config.eventType === "flyer") {
    // A Flyer preview places successive rounds two hours apart on its event day.
    return new Date(new Date(config.startsAt).getTime() + (roundNumber - 1) * 2 * 60 * 60 * 1000).toISOString();
  }
  return scheduledAtForRound(config.startsAt, roundNumber, config.roundIntervalDays, "Europe/London");
}

function assignPreviewRoundTimes(rounds, config) {
  return rounds.map((round) => ({
    ...round,
    fixtures: round.fixtures.map((fixture) => ({ ...fixture, scheduledAt: scheduleRoundStart(config, round.roundNumber) }))
  }));
}

function validateScheduleDuration(config, { bracket = null, schedule = null, groupStage = null } = {}) {
  const scheduled = [];
  if (bracket) for (const round of bracket.rounds) for (const match of round.matches) if (match.outcome !== "bye") scheduled.push(scheduleRoundStart(config, round.roundNumber));
  if (schedule) for (const round of schedule) for (const fixture of round.fixtures) scheduled.push(fixture.scheduledAt);
  if (groupStage) for (const group of groupStage.groups) for (const round of group.rounds) for (const fixture of round.fixtures) scheduled.push(fixture.scheduledAt);
  const latest = Math.max(...scheduled.map((value) => new Date(value).getTime()), new Date(config.startsAt).getTime());
  const finishBy = new Date(config.startsAt).getTime() + config.durationDays * 24 * 60 * 60 * 1000;
  if (latest > finishBy) throw new TypeError(`The generated schedule exceeds the ${config.durationDays}-day event duration. Increase the duration or adjust the format/round spacing.`);
}

function currentEntrySelection() {
  const category = String(formValue("category"));
  if (category === "singles") return createPreviewEntry(category, { playerId: form.elements.singlePlayer.value });
  if (category === "doubles") return createPreviewEntry(category, {
    playerOneId: form.elements.doublesPlayerOne.value,
    playerTwoId: form.elements.doublesPlayerTwo.value,
    pairName: form.elements.pairName.value
  });
  const squadIds = [...registrationControls.querySelectorAll('input[name="squadMember"]:checked')].map((input) => input.value);
  return createPreviewEntry(category, {
    teamId: form.elements.previewTeam.value,
    squadIds,
    captainId: form.elements.teamCaptain.value
  });
}

function registrationSettings() {
  const openingValue = String(formValue("registrationOpensAt") || "").trim();
  const closingValue = String(formValue("registrationClosesAt") || "").trim();
  const startsValue = String(formValue("startsAt") || "").trim();
  return {
    capacity: Number(formValue("maximumParticipants")),
    waitlistEnabled: form.elements.waitlistEnabled.checked,
    approvalRequired: formValue("registrationApproval") === "approval",
    opensAt: openingValue ? parseLondonLocalDateTime(openingValue) : null,
    closesAt: closingValue ? parseLondonLocalDateTime(closingValue) : startsValue ? parseLondonLocalDateTime(startsValue) : null,
    now: new Date()
  };
}

function addCurrentPreviewEntry() {
  try {
    if (!registrationOpen || eventDraft) throw new TypeError("Open preview registration before adding synthetic entries.");
    const entry = currentEntrySelection();
    const settings = registrationSettings();
    const registered = registerPreviewEntry(registrationEntries, entry, settings);
    registrationEntries.push(registered);
    renderRegistrationList();
    registrationStatus.textContent = `${entry.name} added to the in-memory ${registered.status} list. No account, team, event or audit record was written.`;
  } catch (error) { registrationStatus.textContent = error.message; }
}

function setEventKind(kind) {
  const isFlyer = kind === "flyer";
  setRegistrationOpen(false);
  form.elements.eventType.value = kind;
  document.querySelectorAll("[data-start-event]").forEach((button) => button.setAttribute("aria-pressed", String(button.dataset.startEvent === kind)));
  document.querySelector("#studio-title").textContent = isFlyer ? "CREATE A FLYER PREVIEW" : "CREATE A TOURNAMENT PREVIEW";
  eventKindStatus.textContent = isFlyer
    ? "Flyer planning selected. Default event duration: one day; successive rounds are placed on the event day in this preview."
    : "Tournament planning selected. Choose a one-day or multi-day duration and set the spacing between rounds.";
  document.querySelector("[data-tournament-schedule]").hidden = isFlyer;
  form.elements.durationDays.value = "1";
  form.elements.roundIntervalDays.value = "1";
  if (eventDraft) {
    eventDraft = null; preview.hidden = true; drawOutput.replaceChildren();
    drawStatus.textContent = "Event type changed; generate a fresh local preview.";
  }
  updateRegistrationStateUi("Event type changed. Registration is CLOSED and the new event remains an unpublished local draft.");
}

function setFormatDescription() {
  const format = competitionFormatCatalog.find((item) => item.id === formatSelect.value);
  formatDescription.textContent = format?.description || "";
  const drawModeField = document.querySelector("[data-knockout-draw-mode]");
  const knockout = format?.id === "single_elimination";
  drawModeField.hidden = !knockout;
  if (!knockout) form.elements.drawMode.value = "random";
  renderManualDrawEditor();
  const standingsFormat = ["round_robin", "double_round_robin", "groups_knockout"].includes(format?.id);
  for (const name of ["winPoints", "lossPoints", "pointsPerFrame"]) {
    form.elements[name].required = standingsFormat;
  }
}

renderRegistrationControls();
renderRegistrationList();
updateRegistrationStateUi();
document.querySelectorAll("[data-start-event]").forEach((button) => button.addEventListener("click", () => setEventKind(button.dataset.startEvent)));
const requestedEventKind = new URLSearchParams(window.location.search).get("create");
setEventKind(requestedEventKind === "tournament" ? "tournament" : "flyer");
document.querySelector("#add-preview-entry").addEventListener("click", addCurrentPreviewEntry);
registrationStateButton.addEventListener("click", () => setRegistrationOpen(!registrationOpen));
entrantRegistrationStateButton.addEventListener("click", () => setRegistrationOpen(!registrationOpen));
form.elements.category.addEventListener("change", () => {
  if (registrationEntries.length && form.elements.category.value !== registrationCategory) {
    form.elements.category.value = registrationCategory;
    registrationStatus.textContent = "An event has one entry type. Withdraw or reject all preview entries before changing Singles, Doubles or Teams.";
    return;
  }
  registrationCategory = form.elements.category.value;
  renderRegistrationControls();
  registrationStatus.textContent = "Entry form changed for this category. Existing preview entries remain as registered.";
});
form.elements.drawMode.addEventListener("change", renderManualDrawEditor);

function appendBracketFixtures(fixtures, bracket, idPrefix, firstRoundNumber = 1) {
  if (!bracket) return;
  for (const round of bracket.rounds) {
    for (const match of round.matches) {
      if (match.outcome === "bye") continue;
      fixtures.push({
        id: `${idPrefix}${match.id}`,
        sideOne: { id: match.sideOneId }, sideTwo: { id: match.sideTwoId },
        scheduledAt: scheduleRoundStart(eventDraft.config, firstRoundNumber + round.roundNumber - 1),
        durationMinutes: 120
      });
    }
  }
}

formatSelect.addEventListener("change", setFormatDescription);
setFormatDescription();
stepButtons.forEach((button) => button.addEventListener("click", () => {
  const target = Number(button.dataset.stepButton);
  if (target <= activeStep) setStep(target);
}));
document.querySelectorAll("[data-next-step]").forEach((button) => button.addEventListener("click", () => {
  try {
    if (activeStep === 0) configFromForm();
    if (activeStep === 1) {
      if (registrationEntries.length < 2) throw new TypeError("Add at least two event entries before continuing.");
      if (registrationOpen) throw new TypeError("Close registration before reviewing approved entries or opening the draw editor.");
      updateReview();
      renderManualDrawEditor();
    }
    wizardStatus.textContent = "";
    setStep(Math.min(activeStep + 1, steps.length - 1));
  } catch (error) { wizardStatus.textContent = error.message; }
}));
document.querySelectorAll("[data-previous-step]").forEach((button) => button.addEventListener("click", () => setStep(Math.max(0, activeStep - 1))));
document.querySelector("[data-load-synthetic]").addEventListener("click", () => {
  try {
    if (!registrationOpen || eventDraft) throw new TypeError("Open preview registration before loading synthetic entries.");
    const category = String(formValue("category"));
    let fixtures;
    if (category === "singles") fixtures = previewPlayers.slice(0, 8).map((player) => createPreviewEntry(category, { playerId: player.id }));
    else if (category === "doubles") fixtures = Array.from({ length: 8 }, (_, index) => createPreviewEntry(category, {
      playerOneId: previewPlayers[index * 2].id, playerTwoId: previewPlayers[index * 2 + 1].id
    }));
    else fixtures = previewTeams.slice(0, 8).map((team) => createPreviewEntry(category, {
      teamId: team.id, squadIds: team.rosterIds, captainId: team.rosterIds[0]
    }));
    const settings = registrationSettings();
    for (const entry of fixtures) registrationEntries.push(registerPreviewEntry(registrationEntries, entry, settings));
    renderRegistrationList();
    registrationStatus.textContent = `Loaded ${fixtures.length} synthetic ${category === "team" ? "team" : category} examples into this page's memory only.`;
  } catch (error) { registrationStatus.textContent = error.message; }
});
document.querySelector("#create-local-event").addEventListener("click", () => {
  try {
    if (registrationOpen) throw new TypeError("Close registration before generating a draw or fixture preview.");
    const config = configFromForm();
    const players = entriesFromForm();
    let bracket = null;
    let schedule = null;
    let groupStage = null;
    if (config.format === "single_elimination") bracket = generateSingleElimination(players, { randomize: config.drawMode === "random" });
    if (config.format === "round_robin") schedule = assignPreviewRoundTimes(generateRoundRobinSchedule(players, {
      meetings: 1, firstScheduledAt: config.startsAt, intervalDays: config.eventType === "flyer" ? 1 : config.roundIntervalDays
    }), config);
    if (config.format === "double_round_robin") schedule = assignPreviewRoundTimes(generateRoundRobinSchedule(players, {
      meetings: 2, firstScheduledAt: config.startsAt, intervalDays: config.eventType === "flyer" ? 1 : config.roundIntervalDays,
      reverseHomeAway: config.reverseReturnLeg
    }), config);
    if (config.format === "groups_knockout") {
      groupStage = generateGroupStage(players, {
        groupCount: config.groupCount, qualifiersPerGroup: config.qualifiersPerGroup,
        firstScheduledAt: config.startsAt, intervalDays: config.eventType === "flyer" ? 1 : config.roundIntervalDays
      });
      groupStage.groups = groupStage.groups.map((group) => ({ ...group, rounds: assignPreviewRoundTimes(group.rounds, config) }));
    }
    validateScheduleDuration(config, { bracket, schedule, groupStage });
    eventDraft = { config, entrants: players, bracket, schedule, groupStage, results: {}, plateBracket: null };
    updateRegistrationStateUi("Registration is CLOSED and this local draw is locked. Reopening needs a reviewed new draw version; results will not be silently discarded.");
    preview.hidden = false;
    document.querySelector("#preview-subtitle").textContent = `${config.eventType === "flyer" ? "Flyer" : "Tournament"} · ${config.category} · local-only draft`;
    const summary = document.querySelector("#preview-summary");
    summary.replaceChildren(
      makeTile("Event", config.name), makeTile("System", competitionFormatCatalog.find((item) => item.id === config.format).label),
      makeTile("Entrants", players.length), makeTile("Race-to", `First to ${config.raceTo}`),
      makeTile("Venue inventories", config.venueInventories.length), makeTile("Preview match slots", players.previewSlotCount)
    );
    drawStatus.textContent = `Draw generated in memory with ${players.length} approved entries. It is not a published, persisted or authorised competition.`;
    renderDraw();
    preview.scrollIntoView({ block: "start", behavior: "smooth" });
    document.querySelector("#preview-heading").focus?.();
  } catch (error) { wizardStatus.textContent = error.message; setStep(2); }
});

document.querySelector("#prepare-plate").addEventListener("click", () => {
  try {
    const plate = preparePlate(eventDraft.bracket, eventDraft.config.plate.round);
    eventDraft.plateBracket = plate.bracket;
    eventDraft.plateChampionId = plate.qualifiers.length === 1 ? plate.championId : null;
    drawStatus.textContent = plate.qualifiers.length ? `${plate.qualifiers.length} Main Draw loser(s) qualify for this separate Plate preview.` : "No entrants qualified from the selected completed Main Draw round.";
    renderDraw();
  } catch (error) { drawStatus.textContent = error.message; }
});

document.querySelector("#allocate-demo-tables").addEventListener("click", () => {
  try {
    if (!eventDraft) throw new TypeError("Generate a local draw first.");
    if (!eventDraft.config.venueInventories.length) throw new TypeError("Enter at least one venue and its physical tables before allocation.");
    let fixtures = [];
    appendBracketFixtures(fixtures, eventDraft.bracket, "main-");
    appendBracketFixtures(fixtures, eventDraft.groupKnockout, "group-knockout-");
    if (eventDraft.schedule) fixtures.push(...eventDraft.schedule.flatMap((round) => round.fixtures.map((fixture) => ({ ...fixture, durationMinutes: 120 }))));
    if (eventDraft.groupStage) fixtures.push(...eventDraft.groupStage.groups.flatMap((group) => group.rounds.flatMap((round) => round.fixtures.map((fixture) => ({ ...fixture, id: `${group.id}-${fixture.id}`, durationMinutes: 120 })))));
    if (eventDraft.plateBracket) appendBracketFixtures(fixtures, eventDraft.plateBracket, "plate-", eventDraft.config.plate.round + 1);
    const allocation = allocatePhysicalTables(fixtures, eventDraft.config.venueInventories, { randomize: true });
    allocationOutput.replaceChildren();
    const count = document.createElement("p");
    count.textContent = `${allocation.assignments.length} table assignment(s) previewed; ${allocation.unassigned.length} fixture(s) need another time or more tables.`;
    allocationOutput.append(count);
    for (const assignment of allocation.assignments) {
      const venueName = eventDraft.config.venueInventories.find((venue) => venue.id === assignment.venueId)?.name || "Venue";
      const item = document.createElement("p"); item.textContent = `${assignment.fixtureId} · ${venueName} · physical table ${assignment.tableNumber} · ${new Intl.DateTimeFormat("en-GB", { dateStyle: "medium", timeStyle: "short", timeZone: "Europe/London" }).format(new Date(assignment.startsAt))} Europe/London`;
      allocationOutput.append(item);
    }
    for (const unassigned of allocation.unassigned) {
      const item = document.createElement("p"); item.textContent = `${unassigned.fixtureId} · ${unassigned.reason.replaceAll("_", " ")}`; allocationOutput.append(item);
    }
    drawStatus.textContent = "Assignments are synthetic and in-memory. No fixture or venue record was changed.";
  } catch (error) { drawStatus.textContent = error.message; }
});
