const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const REVIEW_DECISIONS = new Set(["approved", "rejected", "waitlisted"]);
const ENTRY_STATUSES = new Set(["pending", "payment_confirmed", "approved", "rejected", "waitlisted", "withdrawn"]);

function validUuid(value, label) {
  if (typeof value !== "string" || !UUID.test(value)) throw new TypeError(`Choose a valid ${label}.`);
  return value;
}

export function selectEventEntryManagementEvents(events) {
  return Array.isArray(events)
    ? events.filter((event) => event && event.canManageEntries === true && UUID.test(String(event.id || "")))
    : [];
}

export function validateEntryReview(decision, reason) {
  if (!REVIEW_DECISIONS.has(decision)) throw new TypeError("Choose approve, reject or waitlist.");
  if (typeof reason !== "string" || !reason.trim() || reason.trim().length > 1000) {
    throw new TypeError("Enter a decision reason of up to 1,000 characters.");
  }
  return Object.freeze({ decision, reason: reason.trim() });
}

export function safeEventEntries(entries, eventId) {
  if (!Array.isArray(entries)) return [];
  return entries.filter((entry) => entry && entry.eventId === eventId && UUID.test(String(entry.id || ""))
    && ENTRY_STATUSES.has(entry.status) && Array.isArray(entry.participants));
}

export function createEventEntryManagementClient(request) {
  if (typeof request !== "function") throw new TypeError("An authenticated BREAK DISH API request function is required.");
  let serverCapabilities = Object.freeze({ guestEventEntrantsAvailable: false });
  async function call(path, options) {
    const { response, payload } = await request(path, options);
    if (!response?.ok) {
      throw new Error(response?.status < 500 && typeof payload?.error === "string"
        ? payload.error : "The event entry request could not be completed.");
    }
    return payload && typeof payload === "object" ? payload : {};
  }
  return Object.freeze({
    async manageableEvents() {
      const result = await call("/api/tournaments", { method: "GET", cache: "no-store" });
      serverCapabilities = Object.freeze({
        guestEventEntrantsAvailable: result.capabilities?.guestEventEntrantsAvailable === true
      });
      return selectEventEntryManagementEvents(result.events);
    },
    capabilities() { return serverCapabilities; },
    async entries(eventId) {
      const id = validUuid(eventId, "event");
      const result = await call(`/api/tournaments/${encodeURIComponent(id)}/entries`, { method: "GET", cache: "no-store" });
      return safeEventEntries(result.entries, id);
    },
    async review(eventId, entryId, decision, reason) {
      const event = validUuid(eventId, "event");
      const entry = validUuid(entryId, "entry");
      const body = validateEntryReview(decision, reason);
      const result = await call(`/api/tournaments/${encodeURIComponent(event)}/entries/${encodeURIComponent(entry)}/review`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body)
      });
      if (result.id !== entry || !ENTRY_STATUSES.has(result.status)) {
        throw new Error("The event service did not confirm this entry decision.");
      }
      return Object.freeze({ id: result.id, status: result.status });
    },
    async addGuest(eventId, displayName) {
      const event = validUuid(eventId, "event");
      const name = validateGuestEntryDisplayName(displayName);
      const result = await call(`/api/tournaments/${encodeURIComponent(event)}/guest-entrants`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ displayName: name })
      });
      if (result.eventId !== event || result.identityKind !== "guest" || result.guestDisplayName !== name || !UUID.test(String(result.id || ""))) {
        throw new Error("The event service did not confirm the guest entrant.");
      }
      return Object.freeze({ id: result.id, eventId: result.eventId, identityKind: result.identityKind, guestDisplayName: result.guestDisplayName });
    },
    async correctGuestName(eventId, entryId, displayName, reason) {
      const event = validUuid(eventId, "event");
      const entry = validUuid(entryId, "entry");
      const body = Object.freeze({ displayName: validateGuestEntryDisplayName(displayName), reason: validateGuestReason(reason, "Correction reason") });
      const result = await call(`/api/tournaments/${encodeURIComponent(event)}/guest-entrants/${encodeURIComponent(entry)}`, {
        method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body)
      });
      if (result.id !== entry || result.eventId !== event || result.identityKind !== "guest" || result.guestDisplayName !== body.displayName) {
        throw new Error("The event service did not confirm the audited guest-name correction.");
      }
      return Object.freeze({ id: result.id, eventId: result.eventId, guestDisplayName: result.guestDisplayName });
    },
    async withdrawGuest(eventId, entryId, reason) {
      const event = validUuid(eventId, "event");
      const entry = validUuid(entryId, "entry");
      const body = Object.freeze({ reason: validateGuestReason(reason, "Withdrawal reason") });
      const result = await call(`/api/tournaments/${encodeURIComponent(event)}/guest-entrants/${encodeURIComponent(entry)}`, {
        method: "DELETE", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body)
      });
      if (result.id !== entry || result.status !== "withdrawn") {
        throw new Error("The event service did not confirm the guest withdrawal.");
      }
      return Object.freeze({ id: result.id, status: result.status });
    }
  });
}

function appendText(container, tag, className, text) {
  const element = container.ownerDocument.createElement(tag);
  if (className) element.className = className;
  element.textContent = String(text ?? "");
  container.append(element);
  return element;
}

const DECISION_LABEL = Object.freeze({ approved: "Approve", rejected: "Reject", waitlisted: "Waitlist" });
const GUEST_NAME_LIMIT = 80;

export function validateGuestEntryDisplayName(value) {
  if (typeof value !== "string" || /\p{Cc}/u.test(value)) {
    throw new TypeError("Guest names must be 1 to 80 visible characters and cannot contain control characters.");
  }
  const displayName = value.trim();
  const length = Array.from(displayName).length;
  if (length < 1 || length > GUEST_NAME_LIMIT) {
    throw new TypeError("Guest names must be 1 to 80 visible characters and cannot contain control characters.");
  }
  return displayName;
}

function validateGuestReason(value, label) {
  if (typeof value !== "string" || value.trim().length < 10 || value.trim().length > 1000) {
    throw new TypeError(`${label} must be 10 to 1,000 characters.`);
  }
  return value.trim();
}

export function renderEventEntries(container, entries) {
  container.replaceChildren();
  if (!entries.length) {
    appendText(container, "li", "statistics-empty", "No visible entries are recorded for this event.");
    return;
  }
  for (const entry of entries) {
    const item = container.ownerDocument.createElement("li");
    item.className = "saved-event-item";
    appendText(item, "strong", "", entry.label || `${entry.type === "singles" ? "Singles" : entry.type || "Event"} entry`);
    appendText(item, "span", "", `Status: ${entry.status.replaceAll("_", " ")}`);
    if (entry.identityKind === "guest") {
      appendText(item, "span", "", `Unregistered guest · ${entry.guestDisplayName || "Name unavailable"}`);
      if (entry.status !== "withdrawn") {
        const correction = container.ownerDocument.createElement("form");
        correction.className = "feature-fields event-entry-review-form";
        correction.dataset.guestAction = "correct";
        correction.dataset.entryId = entry.id;
        const nameLabel = container.ownerDocument.createElement("label");
        nameLabel.className = "feature-field feature-full";
        const nameText = container.ownerDocument.createElement("span");
        nameText.textContent = "Correct guest display name";
        const nameInput = container.ownerDocument.createElement("input");
        nameInput.name = "displayName";
        nameInput.type = "text";
        nameInput.maxLength = GUEST_NAME_LIMIT;
        nameInput.value = entry.guestDisplayName || "";
        nameInput.required = true;
        nameLabel.append(nameText, nameInput);
        const reasonLabel = container.ownerDocument.createElement("label");
        reasonLabel.className = "feature-field feature-full";
        const reasonText = container.ownerDocument.createElement("span");
        reasonText.textContent = "Correction reason (required)";
        const correctionReason = container.ownerDocument.createElement("textarea");
        correctionReason.name = "reason";
        correctionReason.required = true;
        correctionReason.minLength = 10;
        correctionReason.maxLength = 1000;
        correctionReason.rows = 2;
        reasonLabel.append(reasonText, correctionReason);
        const save = container.ownerDocument.createElement("button");
        save.type = "submit";
        save.className = "button button-quiet";
        save.textContent = "Save audited name correction";
        correction.append(nameLabel, reasonLabel, save);
        item.append(correction);

        const withdrawal = container.ownerDocument.createElement("form");
        withdrawal.className = "feature-fields event-entry-review-form";
        withdrawal.dataset.guestAction = "withdraw";
        withdrawal.dataset.entryId = entry.id;
        const withdrawalLabel = container.ownerDocument.createElement("label");
        withdrawalLabel.className = "feature-field feature-full";
        const withdrawalText = container.ownerDocument.createElement("span");
        withdrawalText.textContent = "Withdrawal reason (required)";
        const withdrawalReason = container.ownerDocument.createElement("textarea");
        withdrawalReason.name = "reason";
        withdrawalReason.required = true;
        withdrawalReason.minLength = 10;
        withdrawalReason.maxLength = 1000;
        withdrawalReason.rows = 2;
        withdrawalLabel.append(withdrawalText, withdrawalReason);
        const withdraw = container.ownerDocument.createElement("button");
        withdraw.type = "submit";
        withdraw.className = "button button-quiet";
        withdraw.textContent = "Record guest withdrawal";
        withdrawal.append(withdrawalLabel, withdraw);
        item.append(withdrawal);
      }
    }
    const roster = entry.participants.map((person) => {
      const displayName = typeof person?.displayName === "string" && person.displayName.trim()
        ? person.displayName.trim() : "Registered player";
      const confirmation = typeof person?.confirmationStatus === "string" ? person.confirmationStatus : "status unavailable";
      return `${displayName} · ${confirmation.replaceAll("_", " ")}`;
    });
    appendText(item, "span", "", roster.length ? roster.join("; ") : "No registered participant details are available.");
    if (["pending", "payment_confirmed", "waitlisted"].includes(entry.status)) {
      const form = container.ownerDocument.createElement("form");
      form.className = "feature-fields event-entry-review-form";
      form.dataset.reviewEntryId = entry.id;
      const reasonLabel = container.ownerDocument.createElement("label");
      reasonLabel.className = "feature-field feature-full";
      const reasonText = container.ownerDocument.createElement("span");
      reasonText.textContent = "Decision reason (required)";
      const reason = container.ownerDocument.createElement("textarea");
      reason.name = "reason";
      reason.required = true;
      reason.maxLength = 1000;
      reason.rows = 2;
      reasonLabel.append(reasonText, reason);
      form.append(reasonLabel);
      const actions = container.ownerDocument.createElement("div");
      actions.className = "feature-actions feature-full";
      for (const decision of REVIEW_DECISIONS) {
        const button = container.ownerDocument.createElement("button");
        button.type = "submit";
        button.className = decision === "approved" ? "button button-gold" : "button button-quiet";
        button.dataset.reviewDecision = decision;
        button.textContent = DECISION_LABEL[decision];
        actions.append(button);
      }
      form.append(actions);
      item.append(form);
    }
    container.append(item);
  }
}

export function installEventEntryManagement(documentRef = document, api = window.BreakDishApi) {
  const root = documentRef.querySelector("[data-event-entry-management]");
  if (!root) return;
  const status = root.querySelector("[data-event-entry-management-status]");
  const tools = root.querySelector("[data-event-entry-management-tools]");
  const select = root.querySelector("[data-entry-management-event]");
  const list = root.querySelector("[data-event-entry-management-list]");
  const refresh = root.querySelector("[data-entry-management-refresh]");
  const guestForm = root.querySelector("[data-guest-entry-form]");
  if (!api?.request || !tools || !select || !list) {
    status.textContent = "Event entry review is unavailable in this page context.";
    status.dataset.state = "error";
    return;
  }
  const client = createEventEntryManagementClient(api.request);
  let events = [];
  let guestEntrantsAvailable = false;
  let selectedRevision = 0;
  let busy = false;

  async function loadEntries() {
    const revision = ++selectedRevision;
    const eventId = select.value;
    list.replaceChildren();
    const selectedEvent = events.find((event) => event.id === eventId);
    const guestEventEligible = guestEntrantsAvailable && selectedEvent?.eventKind === "flyer"
      && selectedEvent?.competitionType === "singles" && ["draft", "registration_open"].includes(selectedEvent?.lifecycleStatus);
    if (guestForm) guestForm.hidden = !guestEventEligible;
    if (!eventId) return;
    status.dataset.state = "pending";
    status.textContent = "Loading event entries…";
    try {
      const entries = await client.entries(eventId);
      if (revision !== selectedRevision) return;
      renderEventEntries(list, entries);
      status.dataset.state = "success";
      status.textContent = entries.length ? "Entries are shown within this event's authorised management scope." : "No visible entries are recorded for this event.";
    } catch (error) {
      if (revision !== selectedRevision) return;
      status.dataset.state = "error";
      status.textContent = error instanceof Error ? error.message : "Entries could not be loaded.";
    }
  }

  async function loadEvents() {
    status.dataset.state = "pending";
    status.textContent = "Loading events you can manage…";
    tools.hidden = true;
    list.replaceChildren();
    guestEntrantsAvailable = false;
    try {
      events = await client.manageableEvents();
      guestEntrantsAvailable = client.capabilities().guestEventEntrantsAvailable === true;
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
      if (!events.length) {
        status.dataset.state = "pending";
        status.textContent = "Sign in as an event owner or an account with event access. Entry-review permission is confirmed by the API when selected.";
      } else {
        status.dataset.state = "success";
        status.textContent = "Select an event to load entries. Only the server can authorize review actions.";
      }
    } catch {
      status.dataset.state = "error";
      status.textContent = "Events you manage could not be loaded. Sign in and refresh the page.";
    }
  }

  select.addEventListener("change", loadEntries);
  refresh?.addEventListener("click", loadEntries);
  guestForm?.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (busy || !guestForm.reportValidity()) return;
    const eventId = select.value;
    const selectedEvent = events.find((record) => record.id === eventId);
    if (!guestEntrantsAvailable || !selectedEvent || selectedEvent.eventKind !== "flyer"
        || selectedEvent.competitionType !== "singles" || !["draft", "registration_open"].includes(selectedEvent.lifecycleStatus)) {
      status.dataset.state = "error";
      status.textContent = "Guest entry is available only for an authorized, unstarted Singles Flyer.";
      return;
    }
    busy = true;
    for (const button of guestForm.querySelectorAll("button")) button.disabled = true;
    status.dataset.state = "pending";
    status.textContent = "Recording guest entrant…";
    try {
      await client.addGuest(eventId, guestForm.elements.displayName.value);
      guestForm.reset();
      status.dataset.state = "success";
      status.textContent = "Guest entrant was recorded for this event. No player account was created.";
      await loadEntries();
    } catch (error) {
      status.dataset.state = "error";
      status.textContent = error instanceof Error ? error.message : "Guest entry could not be recorded.";
    } finally {
      busy = false;
      for (const button of guestForm.querySelectorAll("button")) button.disabled = false;
    }
  });
  list.addEventListener("submit", async (event) => {
    const form = event.target;
    if (!form?.matches?.("form[data-review-entry-id], form[data-guest-action]")) return;
    event.preventDefault();
    if (busy || !form.reportValidity()) return;
    if (form.dataset.guestAction) {
      const eventId = select.value;
      const entryId = form.dataset.entryId;
      if (!guestEntrantsAvailable || !events.some((record) => record.id === eventId && record.canManageEntries)
          || !UUID.test(String(entryId || ""))) {
        status.dataset.state = "error";
        status.textContent = "Refresh the event and entry list before changing a guest entrant.";
        return;
      }
      busy = true;
      for (const button of form.querySelectorAll("button")) button.disabled = true;
      status.dataset.state = "pending";
      status.textContent = form.dataset.guestAction === "correct" ? "Saving audited guest-name correction…" : "Recording guest withdrawal…";
      try {
        if (form.dataset.guestAction === "correct") {
          await client.correctGuestName(eventId, entryId, form.elements.displayName.value, form.elements.reason.value);
        } else if (form.dataset.guestAction === "withdraw") {
          await client.withdrawGuest(eventId, entryId, form.elements.reason.value);
        } else {
          status.dataset.state = "error";
          status.textContent = "This guest-entry action is not supported.";
          return;
        }
        status.dataset.state = "success";
        status.textContent = "Guest entrant change was recorded in the event audit history.";
        await loadEntries();
      } catch (error) {
        status.dataset.state = "error";
        status.textContent = error instanceof Error ? error.message : "Guest entrant change could not be recorded.";
      } finally {
        busy = false;
        for (const button of form.querySelectorAll("button")) button.disabled = false;
      }
      return;
    }
    const decision = event.submitter?.dataset?.reviewDecision;
    const eventId = select.value;
    const entryId = form.dataset.reviewEntryId;
    if (!events.some((record) => record.id === eventId) || !UUID.test(String(entryId || ""))) {
      status.dataset.state = "error";
      status.textContent = "Refresh the event and entry list before reviewing.";
      return;
    }
    busy = true;
    for (const button of form.querySelectorAll("button")) button.disabled = true;
    status.dataset.state = "pending";
    status.textContent = `${DECISION_LABEL[decision] || "Reviewing"} event entry…`;
    try {
      await client.review(eventId, entryId, decision, form.elements.reason.value);
      status.dataset.state = "success";
      status.textContent = `Entry ${DECISION_LABEL[decision].toLowerCase()} decision was recorded by the event service.`;
      await loadEntries();
    } catch (error) {
      status.dataset.state = "error";
      status.textContent = error instanceof Error ? error.message : "The entry decision could not be recorded.";
    } finally {
      busy = false;
    }
  });
  loadEvents();
}

if (typeof document !== "undefined") installEventEntryManagement();
