const EVENT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const DRAW_ID = EVENT_ID;
const DRAW_FORMATS = new Set(["single_elimination", "round_robin", "double_round_robin"]);

export function selectDrawManagedEvents(events) {
  return Array.isArray(events)
    ? events.filter((event) => event && EVENT_ID.test(String(event.id || ""))
      && (event.canManageDraw === true || event.canManageTables === true))
    : [];
}

/**
 * Build the existing Match Centre destination only for a saved event match
 * that an event draw manager can operate. Match Centre still performs the
 * authoritative server-side permission check when it loads the match.
 */
export function savedFixtureScoreboardAction(event, fixture) {
  if (event?.canManageDraw !== true || !fixture || !EVENT_ID.test(String(fixture.matchId || ""))
      || !["scheduled", "in_progress", "awaiting_confirmation", "disputed"].includes(fixture.matchStatus)) {
    return null;
  }
  const label = fixture.matchStatus === "scheduled" ? "Enter or score fixture frame by frame" : "Open scoreboard to continue";
  return {
    href: `match.html?id=${encodeURIComponent(fixture.matchId)}&eventResultEntry=1`,
    label
  };
}

export function eventFixtureMatchDestination(matchId) {
  if (typeof matchId !== "string" || !EVENT_ID.test(matchId)) return null;
  return `match.html?id=${encodeURIComponent(matchId)}&eventResultEntry=1`;
}

/** Re-read saved event state after reconnect or tab return; this helper never writes. */
export function attachPersistedDrawRecovery(documentRef, windowRef, refreshSelected, isOnline = () => true) {
  if (!documentRef?.addEventListener || !windowRef?.addEventListener || typeof refreshSelected !== "function") {
    throw new TypeError("Document, window and a persisted-state refresh callback are required.");
  }
  let refreshInFlight = false;
  const refreshIfAvailable = async () => {
    if (refreshInFlight || documentRef.visibilityState === "hidden" || isOnline() === false) return;
    refreshInFlight = true;
    try { await refreshSelected(); }
    finally { refreshInFlight = false; }
  };
  const onOnline = () => { void refreshIfAvailable(); };
  const onVisibilityChange = () => {
    if (documentRef.visibilityState === "visible") void refreshIfAvailable();
  };
  documentRef.addEventListener("visibilitychange", onVisibilityChange);
  windowRef.addEventListener("online", onOnline);
  return () => {
    documentRef.removeEventListener("visibilitychange", onVisibilityChange);
    windowRef.removeEventListener("online", onOnline);
  };
}

function validateDrawInput(eventId, { confirmed, selectionMode = "random", entrantOrder = null, manualPairings = null, manualFixtureSchedules = null, competitionFormat, firstScheduledAt = null, intervalDays = 7, plateEnabled = false, plateQualifyingRound = null, supersedesDrawId = null, reason = null } = {}) {
  if (typeof eventId !== "string" || !EVENT_ID.test(eventId)) throw new TypeError("Choose a valid event.");
  if (confirmed !== true) throw new TypeError("Confirm that a saved draft draw should be created.");
  if (!["random", "manual"].includes(selectionMode)) throw new TypeError("Choose a random or manual draw order.");
  if (!DRAW_FORMATS.has(competitionFormat)) throw new TypeError("Choose a supported persisted draw format.");
  if (typeof plateEnabled !== "boolean") throw new TypeError("Choose whether this Single Elimination draw includes a Plate.");
  if (plateEnabled && (competitionFormat !== "single_elimination" || !Number.isInteger(Number(plateQualifyingRound))
      || Number(plateQualifyingRound) < 1 || Number(plateQualifyingRound) > 3)) {
    throw new TypeError("Choose a qualifying round from 1 to 3 for a Single Elimination Plate.");
  }
  if (!plateEnabled && plateQualifyingRound != null && plateQualifyingRound !== "") {
    throw new TypeError("Select a qualifying round only when the Plate is enabled.");
  }
  let orderedIds = null;
  if (selectionMode === "manual") {
    if (!Array.isArray(entrantOrder) || entrantOrder.length < 2 || entrantOrder.length > 512
        || entrantOrder.some((id) => typeof id !== "string" || !EVENT_ID.test(id))
        || new Set(entrantOrder.map((id) => id.toLowerCase())).size !== entrantOrder.length) {
      throw new TypeError("Manual order must contain 2 to 512 unique approved entry identifiers.");
    }
    orderedIds = [...entrantOrder];
  } else if (entrantOrder != null) throw new TypeError("Entrant order is accepted only for a manual draw.");
  let normalizedPairings = null;
  let normalizedFixtureSchedules = null;
  if (manualPairings != null) {
    if (selectionMode !== "manual" || competitionFormat !== "single_elimination") {
      throw new TypeError("Manual opponent selection is available only for a manual Single Elimination draw.");
    }
    if (!Array.isArray(manualPairings) || manualPairings.length < 1 || manualPairings.length > 256
        || manualPairings.some((pair) => !Array.isArray(pair) || pair.length !== 2 || (pair[0] == null && pair[1] == null))) {
      throw new TypeError("Provide complete manual first-round pairings; an empty fixture cannot be saved.");
    }
    const bracketSize = 2 ** Math.ceil(Math.log2(orderedIds.length));
    if (manualPairings.length !== bracketSize / 2) {
      throw new TypeError(`Manual pairings must contain exactly ${bracketSize / 2} first-round fixtures for this entrant count.`);
    }
    const ids = manualPairings.flat().filter((id) => id != null);
    if (ids.some((id) => typeof id !== "string" || !EVENT_ID.test(id))
        || new Set(ids.map((id) => id.toLowerCase())).size !== ids.length
        || ids.length !== orderedIds.length
        || orderedIds.some((id) => !ids.some((pairedId) => pairedId.toLowerCase() === id.toLowerCase()))) {
      throw new TypeError("Manual pairings must place every approved entry exactly once, with no duplicates.");
    }
    normalizedPairings = manualPairings.map((pair) => [...pair]);
  }
  if (manualFixtureSchedules != null) {
    if (selectionMode !== "manual" || competitionFormat !== "single_elimination" || !normalizedPairings
        || !Array.isArray(manualFixtureSchedules) || manualFixtureSchedules.length !== normalizedPairings.length) {
      throw new TypeError("Manual fixture schedules must align with a complete manual Single Elimination draw.");
    }
    normalizedFixtureSchedules = manualFixtureSchedules.map((value, index) => {
      if (value == null || value === "") return null;
      if (normalizedPairings[index].some((id) => id == null) || typeof value !== "string" || !Number.isFinite(Date.parse(value))) {
        throw new TypeError("Only a played first-round fixture can have a valid manual schedule.");
      }
      return new Date(value).toISOString();
    });
  }
  let replacement = null;
  let replacementReason = null;
  if (supersedesDrawId != null) {
    if (typeof supersedesDrawId !== "string" || !DRAW_ID.test(supersedesDrawId)) {
      throw new TypeError("Choose a valid confirmed draw to replace.");
    }
    if (typeof reason !== "string" || reason.trim().length < 10 || reason.trim().length > 1000) {
      throw new TypeError("A replacement draw needs a reason of 10 to 1000 characters.");
    }
    replacement = supersedesDrawId;
    replacementReason = reason.trim();
  } else if (reason != null && reason !== "") {
    throw new TypeError("A replacement reason requires the confirmed draw being replaced.");
  }
  const interval = Number(intervalDays);
  if (!Number.isInteger(interval) || interval < 1 || interval > 365) throw new TypeError("Fixture intervals must be 1 to 365 days.");
  let scheduledAt = null;
  if (typeof firstScheduledAt !== "string" || !firstScheduledAt.trim() || !Number.isFinite(Date.parse(firstScheduledAt))) {
    throw new TypeError("Choose the first fixture date and time.");
  }
  scheduledAt = new Date(firstScheduledAt).toISOString();
  return {
    selectionMode,
    ...(orderedIds ? { entrantOrder: orderedIds } : {}),
    ...(normalizedPairings ? { manualPairings: normalizedPairings } : {}),
    ...(normalizedFixtureSchedules ? { manualFixtureSchedules: normalizedFixtureSchedules } : {}),
    competitionFormat,
    firstScheduledAt: scheduledAt,
    intervalDays: interval,
    plateEnabled,
    plateQualifyingRound: plateEnabled ? Number(plateQualifyingRound) : null,
    ...(replacement ? { supersedesDrawId: replacement, reason: replacementReason } : {})
  };
}

function serverError(response, payload, fallback) {
  return Object.assign(new Error(response?.status < 500 && typeof payload?.error === "string" ? payload.error : fallback), {
    status: response?.status ?? 0
  });
}

export function createPersistedDrawClient(request) {
  if (typeof request !== "function") throw new TypeError("An authenticated BREAK DISH API request function is required.");
  async function call(path, options, fallback) {
    const { response, payload } = await request(path, options);
    if (!response?.ok) throw serverError(response, payload, fallback);
    return payload && typeof payload === "object" ? payload : {};
  }
  return Object.freeze({
    async list(eventId) {
      if (typeof eventId !== "string" || !EVENT_ID.test(eventId)) throw new TypeError("Choose a valid event.");
      const payload = await call(`/api/tournaments/${encodeURIComponent(eventId)}/draws`, { method: "GET", cache: "no-store" }, "Saved event draws could not be loaded.");
      if (!Array.isArray(payload.draws)) throw new Error("The event service returned an invalid draw list.");
      return payload.draws;
    },
    async prepare(eventId, details) {
      const body = validateDrawInput(eventId, details);
      const payload = await call(`/api/tournaments/${encodeURIComponent(eventId)}/draws`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body)
      }, "The saved draft draw could not be prepared.");
      const draw = payload.draw;
      if (!draw || draw.eventId !== eventId || !DRAW_ID.test(String(draw.id || "")) || draw.status !== "draft"
          || !Array.isArray(draw.entrants) || !Array.isArray(draw.fixtures)) {
        throw new Error("The event service did not confirm a valid saved draft draw.");
      }
      return draw;
    },
    async confirm(eventId, drawId, { confirmed = false } = {}) {
      if (typeof eventId !== "string" || !EVENT_ID.test(eventId) || typeof drawId !== "string" || !DRAW_ID.test(drawId)) {
        throw new TypeError("Choose a valid saved draw.");
      }
      if (confirmed !== true) throw new TypeError("Confirm that the reviewed draw should be published to event participants.");
      const payload = await call(`/api/tournaments/${encodeURIComponent(eventId)}/draws/${encodeURIComponent(drawId)}/confirm`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ confirmed: true })
      }, "The saved draw could not be confirmed.");
      if (payload.draw?.id !== drawId || payload.draw.status !== "confirmed") {
        throw new Error("The event service did not confirm draw publication.");
      }
      return payload.draw;
    },
    async rescheduleFixture(eventId, drawId, fixtureId, { scheduledAt, reason, confirmed = false } = {}) {
      for (const [value, label] of [[eventId, "event"], [drawId, "draw"], [fixtureId, "fixture"]]) {
        if (typeof value !== "string" || !EVENT_ID.test(value)) throw new TypeError(`Choose a valid ${label}.`);
      }
      if (confirmed !== true) throw new TypeError("Confirm that this reasoned fixture schedule correction should be saved.");
      if (typeof scheduledAt !== "string" || !scheduledAt.trim() || !Number.isFinite(Date.parse(scheduledAt))) {
        throw new TypeError("Choose a valid fixture date and time.");
      }
      const safeReason = typeof reason === "string" ? reason.trim() : "";
      if (safeReason.length < 10 || safeReason.length > 800) throw new TypeError("Give a rescheduling reason of 10 to 800 characters.");
      const payload = await call(
        `/api/tournaments/${encodeURIComponent(eventId)}/draws/${encodeURIComponent(drawId)}/fixtures/${encodeURIComponent(fixtureId)}/schedule`,
        { method: "PUT", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ scheduledAt: new Date(scheduledAt).toISOString(), reason: safeReason }) },
        "The fixture schedule correction could not be saved."
      );
      const validDraw=payload.draw?.eventId===eventId&&EVENT_ID.test(String(payload.draw?.id||""))
        &&Number.isInteger(payload.draw.version);
      const validTime=Number.isFinite(Date.parse(payload.fixture?.scheduledAt||""));
      const replacement=payload.correction==null&&payload.draw?.status==="draft"
        &&payload.fixture?.supersedesFixtureId===fixtureId&&EVENT_ID.test(String(payload.fixture?.id||""))
        &&payload.confirmationRequired===true;
      const savedLinked=payload.correction==="saved"&&payload.draw?.status==="confirmed"
        &&payload.fixture?.id===fixtureId&&payload.match?.id&&payload.match.scheduledAt===payload.fixture.scheduledAt
        &&payload.confirmationRequired===false;
      if(!validDraw||!validTime||(!replacement&&!savedLinked)) {
        throw new Error("The event service did not confirm the reasoned fixture schedule correction.");
      }
      return payload;
    },
    async createFixtureMatch(eventId, drawId, fixtureId) {
      for (const [value, label] of [[eventId, "event"], [drawId, "draw"], [fixtureId, "fixture"]]) {
        if (typeof value !== "string" || !EVENT_ID.test(value)) throw new TypeError(`Choose a valid ${label}.`);
      }
      const payload = await call(
        `/api/tournaments/${encodeURIComponent(eventId)}/draws/${encodeURIComponent(drawId)}/fixtures/${encodeURIComponent(fixtureId)}/match`,
        { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" },
        "The saved match could not be created for this fixture."
      );
      if (!EVENT_ID.test(String(payload.match?.match?.id || "")) || payload.match.match.type !== "tournament_flyer"
          || payload.match.match.tournamentEventId !== eventId) {
        throw new Error("The event service did not confirm a match linked to this event fixture.");
      }
      return payload.match;
    },
    async listTableAssignments(eventId) {
      if (typeof eventId !== "string" || !EVENT_ID.test(eventId)) throw new TypeError("Choose a valid event.");
      const payload = await call(`/api/tournaments/${encodeURIComponent(eventId)}/table-assignments`, {
        method: "GET", cache: "no-store"
      }, "Event table assignments could not be loaded.");
      if (!Array.isArray(payload.assignments)) throw new Error("The event service returned an invalid table assignment list.");
      return payload.assignments;
    },
    async listTableInventory(eventId) {
      if (typeof eventId !== "string" || !EVENT_ID.test(eventId)) throw new TypeError("Choose a valid event.");
      const payload = await call(`/api/tournaments/${encodeURIComponent(eventId)}/table-inventory`, {
        method: "GET", cache: "no-store"
      }, "Event table inventory could not be loaded.");
      if (!Array.isArray(payload.tables)) throw new Error("The event service returned an invalid table inventory.");
      return payload.tables;
    },
    async listTableQueue(eventId, status = "queued") {
      if (typeof eventId !== "string" || !EVENT_ID.test(eventId) || !["queued", "promoted", "cancelled", "all"].includes(status)) {
        throw new TypeError("Choose a valid event table queue view.");
      }
      const payload = await call(`/api/tournaments/${encodeURIComponent(eventId)}/table-queue?status=${encodeURIComponent(status)}`, {
        method: "GET", cache: "no-store"
      }, "The private event table queue could not be loaded.");
      if (!Array.isArray(payload.queue)) throw new Error("The event service returned an invalid queue list.");
      return payload.queue;
    },
    async changeQueuePriority(eventId, queueId, { priority, reason, confirmed = false } = {}) {
      for (const [value, label] of [[eventId, "event"], [queueId, "queue item"]]) {
        if (typeof value !== "string" || !EVENT_ID.test(value)) throw new TypeError(`Choose a valid ${label}.`);
      }
      const number = Number(priority), safeReason = typeof reason === "string" ? reason.trim() : "";
      if (!Number.isInteger(number) || number < 1 || number > 1000) throw new TypeError("Queue priority must be a whole number from 1 to 1000.");
      if (safeReason.length < 10 || safeReason.length > 500) throw new TypeError("Give a queue priority reason of 10 to 500 characters.");
      if (confirmed !== true) throw new TypeError("Confirm this event queue priority change.");
      const payload = await call(`/api/tournaments/${encodeURIComponent(eventId)}/table-queue/${encodeURIComponent(queueId)}/priority`, {
        method: "PATCH", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ priority: number, reason: safeReason })
      }, "The event queue priority could not be changed.");
      if (!payload.queueItem || payload.queueItem.id !== queueId || payload.queueItem.status !== "queued") {
        throw new Error("The event service did not confirm the queued priority change.");
      }
      return payload.queueItem;
    },
    async cancelQueueItem(eventId, queueId, { reason, confirmed = false } = {}) {
      for (const [value, label] of [[eventId, "event"], [queueId, "queue item"]]) {
        if (typeof value !== "string" || !EVENT_ID.test(value)) throw new TypeError(`Choose a valid ${label}.`);
      }
      const safeReason = typeof reason === "string" ? reason.trim() : "";
      if (safeReason.length < 10 || safeReason.length > 500) throw new TypeError("Give a cancellation reason of 10 to 500 characters.");
      if (confirmed !== true) throw new TypeError("Confirm this event queue cancellation.");
      const payload = await call(`/api/tournaments/${encodeURIComponent(eventId)}/table-queue/${encodeURIComponent(queueId)}`, {
        method: "DELETE", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ reason: safeReason })
      }, "The event queue item could not be cancelled.");
      if (payload.queueItem?.id !== queueId || payload.queueItem.status !== "cancelled") {
        throw new Error("The event service did not confirm the queue cancellation.");
      }
      return payload.queueItem;
    },
    async processTableQueue(eventId, { confirmed = false } = {}) {
      if (typeof eventId !== "string" || !EVENT_ID.test(eventId)) throw new TypeError("Choose a valid event.");
      if (confirmed !== true) throw new TypeError("Confirm that available tables should be offered to the saved queue.");
      const payload = await call(`/api/tournaments/${encodeURIComponent(eventId)}/table-queue/process`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: "{}"
      }, "The event table queue could not be processed.");
      if (!Number.isInteger(payload.promotedCount) || payload.promotedCount < 0) throw new Error("The event service returned an invalid queue promotion result.");
      return payload.promotedCount;
    },
    async moveEventTable(eventId, assignmentId, { venueId, venueTableId, reason, confirmed = false } = {}) {
      for (const [value, label] of [[eventId, "event"], [assignmentId, "table assignment"], [venueId, "venue"], [venueTableId, "venue table"]]) {
        if (typeof value !== "string" || !EVENT_ID.test(value)) throw new TypeError(`Choose a valid ${label}.`);
      }
      const safeReason = typeof reason === "string" ? reason.trim() : "";
      if (confirmed !== true) throw new TypeError("Confirm that this event match should move to the selected table.");
      if (safeReason.length < 10 || safeReason.length > 400) throw new TypeError("Give the table movement a reason of 10 to 400 characters.");
      const payload = await call(`/api/tournaments/${encodeURIComponent(eventId)}/table-assignments/${encodeURIComponent(assignmentId)}/move`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ venueId, venueTableId, reason: safeReason })
      }, "The event match could not be moved to the selected table.");
      const assignment = payload.assignment;
      if (!assignment || assignment.event_id !== eventId || assignment.status !== "reserved"
          || !EVENT_ID.test(String(assignment.id || ""))) throw new Error("The event service did not confirm the saved table movement.");
      return assignment;
    },
    async allocateTable(eventId, { matchId, startsAt, endsAt, confirmed = false } = {}) {
      if (typeof eventId !== "string" || !EVENT_ID.test(eventId) || typeof matchId !== "string" || !EVENT_ID.test(matchId)) {
        throw new TypeError("Choose a valid event match.");
      }
      if (confirmed !== true) throw new TypeError("Confirm that an event table should be allocated.");
      if (typeof startsAt !== "string" || !Number.isFinite(Date.parse(startsAt))
          || typeof endsAt !== "string" || !Number.isFinite(Date.parse(endsAt))
          || Date.parse(endsAt) <= Date.parse(startsAt)) {
        throw new TypeError("Choose a valid table allocation interval.");
      }
      const payload = await call(`/api/tournaments/${encodeURIComponent(eventId)}/table-assignments/auto`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ matchId, startsAt: new Date(startsAt).toISOString(), endsAt: new Date(endsAt).toISOString() })
      }, "A collision-free table could not be allocated.");
      if (payload.queueItem?.status === "queued" && payload.queueItem.match_id === matchId) {
        return { kind: "queued", queueItem: payload.queueItem };
      }
      const assignment = payload.assignment;
      if (!assignment || assignment.event_id !== eventId || assignment.match_id !== matchId
          || assignment.status !== "reserved" || !EVENT_ID.test(String(assignment.id || ""))) {
        throw new Error("The event service did not confirm a saved table allocation.");
      }
      return { kind: "assigned", assignment };
    }
  });
}

export function installPersistedEventDraws(documentRef = document, api = window.BreakDishApi) {
  const root = documentRef.querySelector("[data-persisted-event-draws]");
  if (!root) return;
  const status = root.querySelector("[data-persisted-draw-status]");
  const tools = root.querySelector("[data-persisted-draw-tools]");
  const select = root.querySelector("[data-persisted-draw-event]");
  const prepareForm = root.querySelector("[data-persisted-draw-prepare]");
  const formatSelect = prepareForm?.elements?.competitionFormat;
  const firstScheduledAt = prepareForm?.elements?.firstScheduledAt;
  const plateEnabledInput = prepareForm?.elements?.plateEnabled;
  const plateQualifyingRoundInput = prepareForm?.elements?.plateQualifyingRound;
  const confirmationForm = root.querySelector("[data-persisted-draw-confirm]");
  const list = root.querySelector("[data-persisted-draw-list]");
  const modeSelect = prepareForm?.elements?.selectionMode;
  const manualRegion = root.querySelector("[data-manual-draw-order]");
  const manualList = root.querySelector("[data-manual-draw-order-list]");
  const manualPairingsRegion = root.querySelector("[data-manual-draw-pairings]");
  const replacementReasonField = root.querySelector("[data-draw-replacement-reason]");
  const prepareButton = prepareForm?.querySelector("[data-draw-prepare-submit]");
  if (!api?.request || !status || !tools || !select || !prepareForm || !confirmationForm || !list || !modeSelect || !manualRegion || !manualList || !manualPairingsRegion) {
    if (status) status.textContent = "Persisted draw controls are unavailable in this page context.";
    return;
  }
  const client = createPersistedDrawClient(api.request);
  let events = [];
  let draws = [];
  let tableAssignments = [];
  let tableInventory = [];
  let tableQueue = [];
  let tableQueueAvailable = false;
  let selectedLoadGeneration = 0;
  let manualEntries = [];
  let manualPairingControls = [];
  let manualPairingScheduleControls = [];
  let manualEntriesLoaded = false;
  let busy = false;

  function updateScheduleRequirement() {
    if (!formatSelect || !firstScheduledAt) return;
    firstScheduledAt.required = true;
    const label = firstScheduledAt.closest("label");
    if (label) label.hidden = false;
  }

  function updatePlateRequirement() {
    if (!plateEnabledInput || !plateQualifyingRoundInput || !formatSelect) return;
    const supported = formatSelect.value === "single_elimination";
    if (!supported) plateEnabledInput.checked = false;
    plateEnabledInput.disabled = !supported;
    const label = plateQualifyingRoundInput.closest("label");
    const enabled = supported && plateEnabledInput.checked;
    plateQualifyingRoundInput.required = enabled;
    plateQualifyingRoundInput.disabled = !enabled;
    if (label) label.hidden = !enabled;
  }

  function selectedEvent() { return events.find((event) => event.id === select.value) || null; }
  function addText(parent, tag, text, className = "") {
    const element = documentRef.createElement(tag);
    if (className) element.className = className;
    element.textContent = text;
    parent.append(element);
    return element;
  }
  function localDateTimeInput(value) {
    if (!value || !Number.isFinite(Date.parse(value))) return "";
    const date = new Date(new Date(value).valueOf() - new Date(value).getTimezoneOffset() * 60000);
    return date.toISOString().slice(0, 16);
  }
  function renderDraws() {
    list.replaceChildren();
    const event = selectedEvent();
    for (const draw of draws) {
      const card = documentRef.createElement("article");
      card.className = "registration-entry";
      addText(card, "h3", `Draw v${draw.version} · ${draw.status === "confirmed" ? "Confirmed" : "Draft"}`);
      addText(card, "p", `${draw.entrants.length} saved entrants · ${draw.fixtures.length} saved fixtures · ${draw.competitionFormat.replaceAll("_", " ")}`);
      if (draw.plate?.enabled) addText(card, "p", `Plate entrants are derived only from saved losers in Main Round ${draw.plate.qualifyingRound}; byes do not enter the Plate. Unplayed and unconfirmed results remain pending.`, "feature-help");
      if (draw.entrants.length) {
        const entrants = documentRef.createElement("ol");
        for (const entrant of draw.entrants) addText(entrants, "li", `Position ${entrant.position}: ${entrant.label}`);
        card.append(entrants);
      }
      if (Array.isArray(draw.finishingPositions) && draw.finishingPositions.length) {
        addText(card, "h4", "Main Event finishing positions");
        const placements = documentRef.createElement("ol");
        for (const placement of draw.finishingPositions) {
          const position = placement.positionStart === placement.positionEnd
            ? String(placement.positionStart) : `${placement.positionStart}–${placement.positionEnd}`;
          addText(placements, "li", `${position}: ${placement.label}`);
        }
        card.append(placements);
      }
      if (draw.fixtures.length) {
        const fixtures = documentRef.createElement("ol");
        for (const fixture of draw.fixtures) {
          const sides = `${fixture.sideOne || "Bye"} vs ${fixture.sideTwo || "Bye"}`;
          const progression = fixture.awaitsWinners && !(fixture.sideOneResolved && fixture.sideTwoResolved)
            ? fixture.type === "plate"
              ? fixture.round === 1 ? ` · awaits Main Round ${draw.plate.qualifyingRound} losers` : " · awaits prior Plate winner(s)"
              : " · awaits prior-round winner(s)"
            : "";
          const schedule = fixture.scheduledAt ? ` · ${new Date(fixture.scheduledAt).toLocaleString()}` : "";
          const fixtureItem = documentRef.createElement("li");
          addText(fixtureItem, "span", `${fixture.type === "plate" ? "Plate · " : "Main · "}Round ${fixture.round}, fixture ${fixture.number}: ${sides}${progression}${schedule}`);
          if (fixture.result) addText(fixtureItem, "span", ` · Confirmed result ${fixture.result.score[0]}–${fixture.result.score[1]}`);
          if (draw.status === "confirmed" && event?.canManageDraw === true
              && (!fixture.matchId || fixture.matchStatus === "scheduled")
              && (fixture.sideOne && fixture.sideTwo || fixture.awaitsWinners)) {
            const rescheduleForm = documentRef.createElement("form");
            rescheduleForm.className = "feature-fields event-fixture-reschedule-form";
            rescheduleForm.dataset.rescheduleEventFixture = "true";
            rescheduleForm.dataset.eventId = event.id;
            rescheduleForm.dataset.drawId = draw.id;
            rescheduleForm.dataset.fixtureId = fixture.id;
            rescheduleForm.dataset.matchId = fixture.matchId || "";
            const scheduleLabel = documentRef.createElement("label");
            scheduleLabel.className = "feature-field";
            addText(scheduleLabel, "span", "Reschedule this unstarted fixture");
            const scheduleInput = documentRef.createElement("input");
            scheduleInput.name = "scheduledAt"; scheduleInput.type = "datetime-local";
            scheduleInput.required = true; scheduleInput.value = localDateTimeInput(fixture.scheduledAt);
            scheduleLabel.append(scheduleInput);
            const reasonLabel = documentRef.createElement("label");
            reasonLabel.className = "feature-field";
            addText(reasonLabel, "span", "Reason (10–800 characters)");
            const reasonInput = documentRef.createElement("textarea");
            reasonInput.name = "reason"; reasonInput.minLength = 10; reasonInput.maxLength = 800; reasonInput.required = true;
            reasonLabel.append(reasonInput);
            const saveSchedule = documentRef.createElement("button");
            saveSchedule.type = "submit"; saveSchedule.className = "button button-quiet";
            saveSchedule.textContent = "Save reasoned schedule correction";
            rescheduleForm.append(scheduleLabel, reasonLabel, saveSchedule);
            fixtureItem.append(rescheduleForm);
          }
          const activeAssignment = tableAssignments.find((item) => item?.match_id === fixture.matchId && item.status === "reserved");
          if (activeAssignment) {
            addText(fixtureItem, "p", `Assigned to ${activeAssignment.venue_name || "event venue"}, table ${activeAssignment.table_number}; ${new Date(activeAssignment.starts_at).toLocaleString()}–${new Date(activeAssignment.ends_at).toLocaleTimeString()}.`);
            if (event?.canManageTables === true && fixture.matchStatus === "scheduled") {
              const movementForm = documentRef.createElement("form");
              movementForm.className = "feature-fields event-table-movement-form";
              movementForm.dataset.moveEventTable = "true";
              movementForm.dataset.eventId = event.id;
              movementForm.dataset.assignmentId = activeAssignment.id;
              const tableLabel = documentRef.createElement("label");
              tableLabel.className = "feature-field";
              addText(tableLabel, "span", "Move to another verified event table");
              const tableSelect = documentRef.createElement("select");
              tableSelect.name = "venueTableId"; tableSelect.required = true;
              const placeholder = documentRef.createElement("option");
              placeholder.value = ""; placeholder.textContent = "Choose an active table";
              tableSelect.append(placeholder);
              for (const table of tableInventory) {
                const option = documentRef.createElement("option");
                option.value = table.venue_table_id;
                option.dataset.venueId = table.venue_id;
                option.textContent = `${table.venue_name} · Table ${table.table_number}`;
                option.disabled = table.venue_table_id === activeAssignment.venue_table_id;
                tableSelect.append(option);
              }
              tableLabel.append(tableSelect);
              const reasonLabel = documentRef.createElement("label");
              reasonLabel.className = "feature-field";
              addText(reasonLabel, "span", "Reason (10–400 characters)");
              const reasonInput = documentRef.createElement("textarea");
              reasonInput.name = "reason"; reasonInput.minLength = 10; reasonInput.maxLength = 400; reasonInput.required = true;
              reasonLabel.append(reasonInput);
              const moveButton = documentRef.createElement("button");
              moveButton.type = "submit"; moveButton.className = "button button-quiet"; moveButton.textContent = "Move table assignment";
              movementForm.append(tableLabel, reasonLabel, moveButton);
              fixtureItem.append(movementForm);
            }
          } else if (event?.canManageTables === true && draw.status === "confirmed" && fixture.matchId
              && fixture.matchStatus === "scheduled") {
            const allocationForm = documentRef.createElement("form");
            allocationForm.className = "feature-fields event-table-allocation-form";
            allocationForm.dataset.allocateEventTable = "true";
            allocationForm.dataset.eventId = event.id;
            allocationForm.dataset.matchId = fixture.matchId;
            const startLabel = documentRef.createElement("label");
            startLabel.className = "feature-field";
            addText(startLabel, "span", "Match start");
            const startInput = documentRef.createElement("input");
            startInput.name = "startsAt"; startInput.type = "datetime-local"; startInput.required = true;
            startInput.value = localDateTimeInput(fixture.scheduledAt);
            startLabel.append(startInput);
            const endLabel = documentRef.createElement("label");
            endLabel.className = "feature-field";
            addText(endLabel, "span", "Expected slot end");
            const endInput = documentRef.createElement("input");
            endInput.name = "endsAt"; endInput.type = "datetime-local"; endInput.required = true;
            endLabel.append(endInput);
            allocationForm.append(startLabel, endLabel);
            const allocate = documentRef.createElement("button");
            allocate.type = "submit"; allocate.className = "button button-gold"; allocate.textContent = "Allocate a rotation-safe table";
            allocationForm.append(allocate);
            fixtureItem.append(allocationForm);
          }
          if (fixture.matchStatus === "completed" && typeof fixture.matchId === "string" && EVENT_ID.test(fixture.matchId)) {
            const openMatch = documentRef.createElement("a");
            openMatch.className = "button button-quiet";
            openMatch.href = eventFixtureMatchDestination(fixture.matchId);
            openMatch.textContent = "Open saved result";
            fixtureItem.append(openMatch);
          } else if (savedFixtureScoreboardAction(event, fixture)) {
            const action = savedFixtureScoreboardAction(event, fixture);
            const openMatch = documentRef.createElement("a");
            openMatch.className = "button button-gold event-fixture-scoreboard-action";
            openMatch.href = action.href;
            openMatch.textContent = action.label;
            openMatch.setAttribute("aria-label", `${action.label}: ${sides}, ${fixture.type === "plate" ? "Plate" : "Main"}, round ${fixture.round}, fixture ${fixture.number}`);
            fixtureItem.append(openMatch);
          } else if (typeof fixture.matchId === "string" && EVENT_ID.test(fixture.matchId)
              && ["scheduled", "in_progress", "awaiting_confirmation", "disputed"].includes(fixture.matchStatus)) {
            addText(fixtureItem, "p", "This saved match can be opened for scoring by an event draw manager.", "feature-help");
          } else if (draw.status === "confirmed" && event?.canManageDraw === true && ["main", "plate"].includes(fixture.type)
              && fixture.sideOneResolved === true && fixture.sideTwoResolved === true) {
            const createMatch = documentRef.createElement("button");
            createMatch.type = "button";
            createMatch.className = "button button-gold";
            createMatch.textContent = fixture.type === "plate" ? "Create Plate match for score entry" : "Create match for score entry";
            createMatch.dataset.createEventFixtureMatch = "true";
            createMatch.dataset.eventId = event.id;
            createMatch.dataset.drawId = draw.id;
            createMatch.dataset.fixtureId = fixture.id;
            fixtureItem.append(createMatch);
          }
          fixtures.append(fixtureItem);
        }
        card.append(fixtures);
      }
      list.append(card);
    }
    if (event?.canManageTables === true) {
      const queueCard = documentRef.createElement("li");
      queueCard.className = "registration-entry event-table-queue";
      addText(queueCard, "h3", "Shared Main and Plate table queue");
      addText(queueCard, "p", "Queued fixtures stay private to event table managers. Priority is lower-number-first; each promotion rechecks current permission, player conflicts, verified inventory and both players’ actual last-used tables.", "feature-help");
      if (!tableQueueAvailable) addText(queueCard, "p", "The saved queue is unavailable in this database version. Existing draw and table information remains available; apply the reviewed event-queue migration before enabling queue actions.", "feature-help");
      const processButton = documentRef.createElement("button");
      processButton.type = "button"; processButton.className = "button button-quiet";
      processButton.textContent = "Offer newly available tables to the queue";
      processButton.dataset.processEventTableQueue = event.id;
      processButton.disabled = !tableQueueAvailable;
      queueCard.append(processButton);
      const queueList = documentRef.createElement("ol");
      for (const item of tableQueue) {
        const row = documentRef.createElement("li");
        const names = `${item.side_one_name || "Player 1"} vs ${item.side_two_name || "Player 2"}`;
        const when = `${new Date(item.requested_starts_at).toLocaleString()}–${new Date(item.requested_ends_at).toLocaleTimeString()}`;
        addText(row, "p", `${item.draw_kind === "plate" ? "Plate" : "Main"} · ${names} · priority ${item.priority} · ${when} · ${item.status}`);
        addText(row, "p", item.status === "queued" ? item.queue_reason : item.cancellation_reason || item.queue_reason, "feature-help");
        if (tableQueueAvailable && item.status === "queued") {
          const priorityForm = documentRef.createElement("form");
          priorityForm.className = "feature-fields event-queue-priority-form";
          priorityForm.dataset.changeQueuePriority = item.id;
          const priorityLabel = documentRef.createElement("label"); priorityLabel.className = "feature-field";
          addText(priorityLabel, "span", "Priority (1 is first)");
          const priorityInput = documentRef.createElement("input"); priorityInput.name = "priority"; priorityInput.type = "number";
          priorityInput.min = "1"; priorityInput.max = "1000"; priorityInput.step = "1"; priorityInput.value = String(item.priority); priorityInput.required = true;
          priorityLabel.append(priorityInput);
          const reasonLabel = documentRef.createElement("label"); reasonLabel.className = "feature-field feature-full";
          addText(reasonLabel, "span", "Priority change reason (10–500 characters)");
          const reason = documentRef.createElement("textarea"); reason.name = "reason"; reason.minLength = 10; reason.maxLength = 500; reason.required = true;
          reasonLabel.append(reason);
          const save = documentRef.createElement("button"); save.type = "submit"; save.className = "button button-quiet"; save.textContent = "Save queue priority";
          priorityForm.append(priorityLabel, reasonLabel, save);
          const cancel = documentRef.createElement("button"); cancel.type = "button"; cancel.className = "button button-quiet";
          cancel.textContent = "Cancel queued match"; cancel.dataset.cancelQueueItem = item.id;
          row.append(priorityForm, cancel);
        }
        queueList.append(row);
      }
      if (!tableQueue.some((item) => item.status === "queued")) addText(queueCard, "p", "No matches are waiting for a table.", "feature-help");
      queueCard.append(queueList);
      list.append(queueCard);
    }
    const latest = draws[0] || null;
    const replacingConfirmed = latest?.status === "confirmed";
    const replacementBlocked = replacingConfirmed && latest.fixtures.some((fixture) => Boolean(fixture?.matchId));
    const canPrepare = event?.canManageDraw === true && event.registrationStatus === "closed"
      && !["cancelled", "completed"].includes(event.lifecycleStatus)
      && (!latest || (replacingConfirmed && !replacementBlocked));
    prepareForm.hidden = !canPrepare;
    if (replacementBlocked && event?.canManageDraw === true) {
      addText(list, "p", "This confirmed draw already has saved matches and cannot be replaced. Use the authorized match correction workflow for a saved result.", "feature-help");
    }
    if (replacementReasonField) {
      replacementReasonField.hidden = !replacingConfirmed || replacementBlocked;
      const reasonInput = replacementReasonField.querySelector("textarea[name='replacementReason']");
      if (reasonInput) {
        reasonInput.required = replacingConfirmed && !replacementBlocked;
        reasonInput.disabled = !replacingConfirmed || replacementBlocked;
      }
    }
    if (prepareButton) prepareButton.textContent = replacingConfirmed ? "Save replacement draft" : "Save draft draw";
    const manualOption = [...modeSelect.options].find((option) => option.value === "manual");
    if (manualOption) manualOption.disabled = event?.canManageEntries !== true;
    if (manualOption?.disabled && modeSelect.value === "manual") modeSelect.value = "random";
    updateManualMode();
    confirmationForm.hidden = !(latest?.status === "draft" && event?.canManageDraw === true);
    if (event?.canManageTables === true && event?.canManageDraw !== true) {
      status.textContent = "Table managers can inspect confirmed event fixtures and allocate available verified venue tables. Draft draws and draw controls require separate draw-management permission.";
    } else if (latest?.status === "confirmed") {
      status.textContent = "The confirmed draw remains published while an authorized draw manager prepares a reasoned replacement. Review and confirm the new version before it replaces the published bracket; prior versions and the audit history are retained.";
    } else if (latest?.status === "draft") {
      status.textContent = "Review the saved draft below. It is not published to participants until you explicitly confirm it.";
    } else if (event?.registrationStatus !== "closed") {
      status.textContent = "Close event registration through the separate authorized control before preparing a draw.";
    } else if (!event || ["cancelled", "completed"].includes(event.lifecycleStatus)) {
      status.textContent = "Select an eligible event with draw-management access.";
    } else {
      status.textContent = "Preparing a draft uses only approved entries and confirmed participants; the event service checks these conditions.";
    }
  }

  list.addEventListener("click", async (event) => {
    const processQueueButton = event.target.closest?.("[data-process-event-table-queue]");
    if (processQueueButton) {
      const currentEvent = selectedEvent();
      if (busy || !currentEvent || currentEvent.id !== processQueueButton.dataset.processEventTableQueue || currentEvent.canManageTables !== true) return;
      if (!documentRef.defaultView?.confirm?.("Try the currently available verified tables for the saved queue in priority order? Existing conflicts and actual table-rotation rules still apply.")) return;
      busy = true; status.dataset.state = "pending"; status.textContent = "Rechecking the saved queue against current event permissions, players and tables…";
      try {
        const count = await client.processTableQueue(currentEvent.id, { confirmed: true });
        await loadSelected(); status.dataset.state = "success"; status.textContent = count ? `${count} queued match${count === 1 ? " was" : "es were"} allocated a table.` : "No queued match could be promoted with the currently available compliant tables.";
      } catch (error) { status.dataset.state = "error"; status.textContent = error instanceof Error ? error.message : "The saved queue could not be processed."; }
      finally { busy = false; }
      return;
    }
    const cancelButton = event.target.closest?.("[data-cancel-queue-item]");
    if (cancelButton) {
      const currentEvent = selectedEvent(), itemId = cancelButton.dataset.cancelQueueItem;
      if (busy || !currentEvent || currentEvent.canManageTables !== true || !EVENT_ID.test(String(itemId || ""))) return;
      const reason = documentRef.defaultView?.prompt?.("Give a reason for cancelling this queued match (10–500 characters).", "Schedule changed");
      if (typeof reason !== "string" || reason.trim().length < 10) return;
      if (!documentRef.defaultView?.confirm?.("Cancel this queued match? The history will be retained.")) return;
      busy = true;
      try { await client.cancelQueueItem(currentEvent.id, itemId, { reason, confirmed: true }); await loadSelected(); status.dataset.state = "success"; status.textContent = "The queued match was cancelled and its history retained."; }
      catch (error) { status.dataset.state = "error"; status.textContent = error instanceof Error ? error.message : "The queue item could not be cancelled."; }
      finally { busy = false; }
      return;
    }
    const button = event.target.closest?.("[data-create-event-fixture-match]");
    if (!button || busy) return;
    const currentEvent = selectedEvent();
    const draw = draws.find((item) => item.id === button.dataset.drawId);
    const fixtureId = button.dataset.fixtureId;
    if (!currentEvent || currentEvent.id !== button.dataset.eventId || currentEvent.canManageDraw !== true
        || draw?.status !== "confirmed" || !draw.fixtures.some((fixture) => fixture.id === fixtureId
          && ["main", "plate"].includes(fixture.type) && fixture.sideOneResolved === true && fixture.sideTwoResolved === true && !fixture.matchId)) return;
    const selectedFixture = draw.fixtures.find((fixture) => fixture.id === fixtureId);
    const matchCategory = selectedFixture?.type === "plate" ? "Plate" : "Main";
    const describeSide = (fixture, side) => {
      const identity = fixture?.[`side${side}IdentityKind`];
      const label = fixture?.[`side${side}`] || `Side ${side}`;
      return `${identity === "guest" ? "organiser-managed guest" : "registered player"} “${label}”`;
    };
    const guestIncluded = selectedFixture?.sideOneIdentityKind === "guest" || selectedFixture?.sideTwoIdentityKind === "guest";
    const matchIdentityDescription = `between ${describeSide(selectedFixture, "One")} and ${describeSide(selectedFixture, "Two")}`;
    const guestAttestationNotice = guestIncluded
      ? " Guest identities remain event-scoped and account-free; the result is attested by an authorised event organiser, not independently confirmed by the guest."
      : " The shared scoreboard and registered-player result permissions will apply.";
    if (!documentRef.defaultView?.confirm?.(`Create a saved ${matchCategory} Singles match ${matchIdentityDescription}?${guestAttestationNotice}`)) return;
    busy = true;
    status.dataset.state = "pending";
    status.textContent = "Creating a saved match from the confirmed fixture…";
    button.disabled = true;
    try {
      const match = await client.createFixtureMatch(currentEvent.id, draw.id, fixtureId);
      await loadSelected();
      const matchId = match.match.id;
      if (!EVENT_ID.test(matchId)) throw new Error("The saved match identifier could not be verified.");
      const destination = eventFixtureMatchDestination(matchId);
      if (!destination) throw new Error("The saved match destination could not be verified.");
      status.dataset.state = "success";
      status.textContent = "Saved match created. Opening the shared Match Centre for frame-by-frame score entry.";
      documentRef.defaultView?.location?.assign?.(destination);
    } catch (error) {
      status.dataset.state = "error";
      status.textContent = error instanceof Error ? error.message : "The saved fixture match could not be created.";
      button.disabled = false;
    } finally {
      busy = false;
    }
  });

  list.addEventListener("submit", async (event) => {
    const rescheduleForm = event.target.closest?.("[data-reschedule-event-fixture]");
    if (rescheduleForm) {
      event.preventDefault();
      if (busy || !rescheduleForm.reportValidity()) return;
      const currentEvent = selectedEvent();
      const { eventId, drawId, fixtureId } = rescheduleForm.dataset;
      if (!currentEvent || currentEvent.id !== eventId || currentEvent.canManageDraw !== true
          || !EVENT_ID.test(String(drawId || "")) || !EVENT_ID.test(String(fixtureId || ""))) return;
      const linkedMatch=Boolean(rescheduleForm.dataset.matchId);
      const confirmationText=linkedMatch
        ? "Save this reasoned schedule change to the unstarted saved match? Any active table reservation will be released and recreated for the same table and duration in one transaction."
        : "Save this schedule change as a new audited draft draw? The confirmed bracket stays active until you review and confirm the replacement.";
      if (!documentRef.defaultView?.confirm?.(confirmationText)) return;
      busy = true; status.dataset.state = "pending";
      status.textContent = linkedMatch ? "Saving the reasoned schedule correction…" : "Preparing an immutable replacement draw with the requested fixture time…";
      try {
        const result = await client.rescheduleFixture(currentEvent.id, drawId, fixtureId, {
          scheduledAt: rescheduleForm.elements.scheduledAt?.value,
          reason: rescheduleForm.elements.reason?.value,
          confirmed: true
        });
        await loadSelected();
        status.dataset.state = "success";
        status.textContent = result.correction === "saved"
          ? `Schedule correction saved on the existing match in draw v${result.draw.version}; the change and any table rebooking are recorded atomically.`
          : `Schedule correction saved in draft draw v${result.draw.version}. Review and confirm that draft to publish it; the existing draw remains active until then.`;
      } catch (error) {
        status.dataset.state = "error";
        status.textContent = error instanceof Error ? error.message : "The fixture schedule could not be corrected.";
      } finally { busy = false; }
      return;
    }
    const priorityForm = event.target.closest?.("[data-change-queue-priority]");
    if (priorityForm) {
      event.preventDefault();
      if (busy || !priorityForm.reportValidity()) return;
      const currentEvent = selectedEvent(), queueId = priorityForm.dataset.changeQueuePriority;
      if (!currentEvent || currentEvent.canManageTables !== true || !EVENT_ID.test(String(queueId || ""))) return;
      const priority = priorityForm.elements.priority?.value, reason = priorityForm.elements.reason?.value;
      if (!documentRef.defaultView?.confirm?.("Save this queue priority change with its reason in the event history?")) return;
      busy = true;
      try { await client.changeQueuePriority(currentEvent.id, queueId, { priority, reason, confirmed: true }); await loadSelected(); status.dataset.state = "success"; status.textContent = "Queue priority changed and audited."; }
      catch (error) { status.dataset.state = "error"; status.textContent = error instanceof Error ? error.message : "Queue priority could not be changed."; }
      finally { busy = false; }
      return;
    }
    const movementForm=event.target.closest?.("[data-move-event-table]");
    if(movementForm){
      event.preventDefault();
      if(busy)return;
      const currentEvent=selectedEvent(),assignmentId=movementForm.dataset.assignmentId;
      if(!currentEvent||currentEvent.id!==movementForm.dataset.eventId||currentEvent.canManageTables!==true
          ||!EVENT_ID.test(String(assignmentId||"")))return;
      const tableSelect=movementForm.elements.venueTableId;
      const selectedOption=tableSelect?.selectedOptions?.[0];
      const reason=movementForm.elements.reason?.value;
      if(!selectedOption?.value||!selectedOption.dataset.venueId||typeof reason!=="string"||reason.trim().length<10){
        status.dataset.state="error";status.textContent="Choose an active event table and enter a reason of at least 10 characters.";return;
      }
      if(!documentRef.defaultView?.confirm?.("Move this unstarted match while keeping its saved time. The old assignment will be released and both assignment events recorded."))return;
      busy=true;status.dataset.state="pending";status.textContent="Checking the saved match, player schedule and selected physical table…";
      movementForm.querySelector("button[type='submit']").disabled=true;
      try{
        await client.moveEventTable(currentEvent.id,assignmentId,{
          venueId:selectedOption.dataset.venueId,venueTableId:selectedOption.value,reason,confirmed:true
        });
        await loadSelected();status.dataset.state="success";status.textContent="The event table movement was saved and both assignment events were audited.";
      }catch(error){
        status.dataset.state="error";status.textContent=error instanceof Error?error.message:"The table movement could not be saved.";
        movementForm.querySelector("button[type='submit']").disabled=false;
      }finally{busy=false;}
      return;
    }
    const form = event.target.closest?.("[data-allocate-event-table]");
    if (!form) return;
    event.preventDefault();
    if (busy) return;
    const currentEvent = selectedEvent();
    const matchId = form.dataset.matchId;
    if (!currentEvent || currentEvent.id !== form.dataset.eventId || currentEvent.canManageTables !== true
        || !EVENT_ID.test(String(matchId || ""))) return;
    const startsAt = form.elements.startsAt?.value;
    const endsAt = form.elements.endsAt?.value;
    if (!startsAt || !endsAt || Date.parse(endsAt) <= Date.parse(startsAt)) {
      status.dataset.state = "error";
      status.textContent = "Choose a slot end after the match start.";
      return;
    }
    if (!documentRef.defaultView?.confirm?.("Save this time and allocate an active linked table. The allocator will reject player overlaps and will not repeat either player's last actually used table.")) return;
    busy = true;
    status.dataset.state = "pending";
    status.textContent = "Checking event inventory, player conflicts and table rotation…";
    form.querySelector("button[type='submit']").disabled = true;
    try {
      const allocation = await client.allocateTable(currentEvent.id, {
        matchId,
        startsAt: new Date(startsAt).toISOString(),
        endsAt: new Date(endsAt).toISOString(),
        confirmed: true
      });
      await loadSelected();
      status.dataset.state = "success";
      status.textContent = allocation.kind === "queued"
        ? "No compliant table is free. The match was saved in the private event queue with its requested time and audit history."
        : "Table allocation saved. The event audit records the authorized assignment.";
    } catch (error) {
      status.dataset.state = "error";
      status.textContent = error instanceof Error ? error.message : "The table could not be allocated.";
      form.querySelector("button[type='submit']").disabled = false;
    } finally {
      busy = false;
    }
  });

  function renderManualOrder() {
    manualList.replaceChildren();
    const submit = prepareForm.querySelector("[type='submit']");
    if (submit) submit.disabled = modeSelect.value === "manual" && (!manualEntriesLoaded || manualEntries.length < 2);
    manualEntries.forEach((entry, index) => {
      const row = documentRef.createElement("li");
      const confirmations = entry.participants.length
        ? ` · ${entry.participants.map((person) => person.confirmationStatus || "confirmation unavailable").join(", ")}` : "";
      addText(row, "span", `${index + 1}. ${entry.label}${confirmations}`);
      for (const [direction, target] of [["up", index - 1], ["down", index + 1]]) {
        const button = documentRef.createElement("button");
        button.type = "button";
        button.className = "button button-quiet";
        button.textContent = direction === "up" ? "Move up" : "Move down";
        button.setAttribute("aria-label", `Move ${entry.label} ${direction}`);
        button.disabled = target < 0 || target >= manualEntries.length;
        button.addEventListener("click", () => {
          if (target < 0 || target >= manualEntries.length) return;
          const next = [...manualEntries];
          [next[index], next[target]] = [next[target], next[index]];
          manualEntries = next;
          renderManualOrder();
        });
        row.append(button);
      }
      manualList.append(row);
    });
  }

  function updateManualMode() {
    const manual = modeSelect.value === "manual";
    manualRegion.hidden = !manual;
    const showPairings = manual && formatSelect?.value === "single_elimination";
    manualPairingsRegion.hidden = !showPairings;
    if (manual) renderManualOrder();
    if (showPairings) renderManualPairings();
  }

  function renderManualPairings() {
    const list = manualPairingsRegion.querySelector("[data-manual-draw-pairings-list]");
    if (!list) return;
    list.replaceChildren();
    manualPairingControls = [];
    manualPairingScheduleControls = [];
    if (manualEntries.length < 2) return;
    const bracketSize = 2 ** Math.ceil(Math.log2(manualEntries.length));
    const fixtureCount = bracketSize / 2;
    const playableMatches = manualEntries.length - fixtureCount;
    const defaultSlots = [];
    for (let matchIndex = 0; matchIndex < playableMatches; matchIndex++) {
      defaultSlots.push([manualEntries[matchIndex * 2]?.id ?? "", manualEntries[matchIndex * 2 + 1]?.id ?? ""]);
    }
    for (let index = playableMatches * 2; index < manualEntries.length; index++) defaultSlots.push([manualEntries[index].id, ""]);
    for (let index = 0; index < fixtureCount; index++) {
      const fieldset = documentRef.createElement("fieldset");
      fieldset.className = "feature-field feature-full manual-draw-pairing";
      addText(fieldset, "legend", `Round 1 fixture ${index + 1}`);
      const selects = [];
      for (const [side, label] of [[0, "Player one"], [1, "Player two"]]) {
        const selectControl = documentRef.createElement("select");
        selectControl.setAttribute("aria-label", `Round 1 fixture ${index + 1}, ${label}`);
        const bye = documentRef.createElement("option");
        bye.value = ""; bye.textContent = "Bye";
        selectControl.append(bye);
        for (const entry of manualEntries) {
          const option = documentRef.createElement("option");
          option.value = entry.id; option.textContent = entry.label;
          selectControl.append(option);
        }
        selectControl.value = defaultSlots[index]?.[side] ?? "";
        selectControl.addEventListener("change", () => { selectControl.dataset.manuallyChanged = "true"; });
        fieldset.append(selectControl);
        selects.push(selectControl);
      }
      const scheduleLabel = documentRef.createElement("label");
      scheduleLabel.className = "feature-field feature-full";
      addText(scheduleLabel, "span", "Optional fixture date and time (blank uses the round default)");
      const scheduleInput = documentRef.createElement("input");
      scheduleInput.type = "datetime-local";
      scheduleInput.setAttribute("aria-label", `Round 1 fixture ${index + 1}, optional date and time`);
      scheduleInput.addEventListener("input", () => { scheduleInput.dataset.manuallyChanged = "true"; });
      scheduleLabel.append(scheduleInput);
      fieldset.append(scheduleLabel);
      const updateFixtureScheduleAvailability = () => {
        const isMatch = selects.every((control) => Boolean(control.value));
        scheduleInput.disabled = !isMatch;
        if (!isMatch) scheduleInput.value = "";
      };
      selects.forEach((control) => control.addEventListener("change", updateFixtureScheduleAvailability));
      updateFixtureScheduleAvailability();
      manualPairingControls.push(selects);
      manualPairingScheduleControls.push(scheduleInput);
      list.append(fieldset);
    }
  }

  async function loadManualEntries() {
    const event = selectedEvent();
    if (!event || event.canManageEntries !== true) throw new Error("Manual order requires entry-management access for this event.");
    const requestedEventId = event.id;
    const { response, payload } = await api.request(`/api/tournaments/${encodeURIComponent(event.id)}/entries`, { method: "GET", cache: "no-store" });
    if (!response?.ok || !Array.isArray(payload?.entries)) throw new Error("Approved entries for manual ordering could not be loaded.");
    if (select.value !== requestedEventId) return false;
    const approved = payload.entries.filter((entry) => entry?.status === "approved");
    if (approved.some((entry) => !EVENT_ID.test(String(entry.id || "")))) throw new Error("The event service returned an invalid approved-entry list.");
    manualEntries = approved.map((entry) => ({
      id: entry.id,
      label: entry.label || entry.participants?.map((person) => person.displayName).filter(Boolean).join(" / ") || "Approved entry",
      participants: Array.isArray(entry.participants) ? entry.participants : []
    }));
    manualEntriesLoaded = true;
    renderManualOrder();
    if (modeSelect.value === "manual" && formatSelect?.value === "single_elimination") renderManualPairings();
    return true;
  }

  async function loadSelected() {
    const generation = ++selectedLoadGeneration;
    draws = [];
    tableAssignments = [];
    tableInventory = [];
    tableQueue = [];
    tableQueueAvailable = false;
    list.replaceChildren();
    const event = selectedEvent();
    prepareForm.reset();
    updateScheduleRequirement();
    updatePlateRequirement();
    manualEntries = [];
    manualEntriesLoaded = false;
    renderManualOrder();
    confirmationForm.reset();
    confirmationForm.hidden = true;
    if (!event) { renderDraws(); return; }
    status.dataset.state = "pending";
    status.textContent = "Loading saved event draws…";
    try {
      const requests = [client.list(event.id)];
      if (event.canManageTables === true) requests.push(client.listTableAssignments(event.id),client.listTableInventory(event.id));
      const results = await Promise.all(requests);
      if (generation !== selectedLoadGeneration) return;
      draws = results[0];
      tableAssignments = results[1] || [];
      tableInventory = results[2] || [];
      if (event.canManageTables === true) {
        try { tableQueue = await client.listTableQueue(event.id,"all"); tableQueueAvailable = true; }
        catch { tableQueue = []; tableQueueAvailable = false; }
      }
      if (generation !== selectedLoadGeneration) return;
      renderDraws();
      status.dataset.state = "success";
    } catch {
      if (generation !== selectedLoadGeneration) return;
      status.dataset.state = "error";
      status.textContent = "Saved event draws could not be loaded. Sign in and refresh the page.";
      prepareForm.hidden = true;
    }
  }

  async function loadEvents(preferredId = null) {
    status.dataset.state = "pending";
    status.textContent = "Loading events with draw or table-management access…";
    tools.hidden = true;
    try {
      const { response, payload } = await api.request("/api/tournaments", { method: "GET", cache: "no-store" });
      if (!response?.ok) throw new Error("event-list-unavailable");
      events = selectDrawManagedEvents(payload?.events);
      select.replaceChildren();
      const placeholder = documentRef.createElement("option");
      placeholder.value = "";
      placeholder.textContent = "Choose an event";
      select.append(placeholder);
      for (const event of events) {
        const option = documentRef.createElement("option");
        option.value = event.id;
        option.textContent = `${event.name || "Unnamed event"} · ${event.eventKind === "flyer" ? "Flyer" : "Tournament"}`;
        select.append(option);
      }
      tools.hidden = false;
      if (preferredId && events.some((event) => event.id === preferredId)) select.value = preferredId;
      await loadSelected();
      if (!events.length) status.textContent = "No events with draw or table-management access are available for this account.";
    } catch {
      status.dataset.state = "error";
      status.textContent = "Persisted draw controls could not load. Sign in and refresh the page.";
    }
  }

  select.addEventListener("change", loadSelected);
  const removeRecoveryListeners = attachPersistedDrawRecovery(
    documentRef,
    documentRef.defaultView,
    loadSelected,
    () => documentRef.defaultView?.navigator?.onLine !== false
  );
  documentRef.defaultView?.addEventListener?.("pagehide", removeRecoveryListeners, { once: true });
  modeSelect.addEventListener("change", async () => {
    if (modeSelect.value !== "manual") { updateManualMode(); return; }
    if (selectedEvent()?.canManageEntries !== true) { modeSelect.value = "random"; updateManualMode(); return; }
    manualRegion.hidden = false;
    manualEntriesLoaded = false;
    renderManualOrder();
    status.dataset.state = "pending";
    status.textContent = "Loading approved entries for manual draw order…";
    const requestedEventId = select.value;
    try {
      await loadManualEntries();
      if (select.value !== requestedEventId) return;
      status.dataset.state = "success";
      status.textContent = manualEntries.length >= 2
        ? "Arrange every approved entry below. The server rechecks the exact approved roster when saving."
        : "Manual ordering needs at least two approved entries; the event service rechecks the final roster.";
    } catch {
      if (select.value !== requestedEventId) return;
      modeSelect.value = "random";
      manualRegion.hidden = true;
      renderManualOrder();
      status.dataset.state = "error";
      status.textContent = "Manual ordering is unavailable for this event right now. Random order remains available.";
    }
  });
  formatSelect?.addEventListener("change", () => { updateScheduleRequirement(); updatePlateRequirement(); updateManualMode(); });
  plateEnabledInput?.addEventListener("change", updatePlateRequirement);
  updateScheduleRequirement();
  updatePlateRequirement();
  prepareForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (busy || !prepareForm.reportValidity()) return;
    const selected = selectedEvent();
    if (!selected || selected.canManageDraw !== true || selected.registrationStatus !== "closed") return;
    const data = new FormData(prepareForm);
    busy = true;
    status.dataset.state = "pending";
    status.textContent = "Saving the draft draw through the event service…";
    try {
      await client.prepare(selected.id, {
        confirmed: data.get("confirmDraft") === "on",
        selectionMode: data.get("selectionMode"),
        entrantOrder: data.get("selectionMode") === "manual" ? manualEntries.map((entry) => entry.id) : null,
        manualPairings: data.get("selectionMode") === "manual" && data.get("competitionFormat") === "single_elimination"
          ? manualPairingControls.map((pair) => pair.map((side) => side.value || null)) : null,
        manualFixtureSchedules: data.get("selectionMode") === "manual" && data.get("competitionFormat") === "single_elimination"
          ? manualPairingScheduleControls.map((input) => input.disabled || !input.value ? null : input.value) : null,
        competitionFormat: data.get("competitionFormat"),
        firstScheduledAt: data.get("firstScheduledAt") || null,
        intervalDays: data.get("intervalDays"),
        plateEnabled: data.get("plateEnabled") === "on",
        plateQualifyingRound: data.get("plateQualifyingRound") || null,
        ...(draws[0]?.status === "confirmed" ? {
          supersedesDrawId: draws[0].id,
          reason: data.get("replacementReason")
        } : {})
      });
      await loadEvents(selected.id);
      status.dataset.state = "success";
    } catch (error) {
      status.dataset.state = "error";
      status.textContent = error instanceof Error ? error.message : "The saved draft draw could not be prepared.";
    } finally { busy = false; prepareForm.reset(); updateScheduleRequirement(); updatePlateRequirement(); updateManualMode(); }
  });
  confirmationForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (busy || !confirmationForm.reportValidity()) return;
    const selected = selectedEvent();
    const draft = draws[0];
    if (!selected || selected.canManageDraw !== true || !draft || draft.status !== "draft") return;
    busy = true;
    status.dataset.state = "pending";
    status.textContent = "Confirming the reviewed draw with the event service…";
    try {
      await client.confirm(selected.id, draft.id, { confirmed: confirmationForm.elements.confirmDraw.checked });
      await loadEvents(selected.id);
      status.dataset.state = "success";
      status.textContent = "The event service confirmed this draw. Its visibility follows the event's published state.";
    } catch (error) {
      status.dataset.state = "error";
      status.textContent = error instanceof Error ? error.message : "The saved draw could not be confirmed.";
    } finally { busy = false; confirmationForm.reset(); }
  });
  loadEvents();
}

if (typeof document !== "undefined") installPersistedEventDraws();
