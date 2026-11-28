const EVENT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function selectAdministratorManagementEvents(events) {
  return Array.isArray(events)
    ? events.filter((event) => EVENT_ID.test(String(event?.id || "")) && event.canManageEventAdministrators === true)
    : [];
}

export function createEventAdministratorClient(request) {
  if (typeof request !== "function") throw new TypeError("An authenticated BREAK DISH API request function is required.");
  async function call(path, options = {}) {
    const { response, payload } = await request(path, options);
    if (!response?.ok) throw new Error(typeof payload?.error === "string" ? payload.error : "The event administrator request could not be completed.");
    return payload && typeof payload === "object" ? payload : {};
  }
  function eventPath(eventId, suffix = "") {
    if (typeof eventId !== "string" || !EVENT_ID.test(eventId)) throw new TypeError("Choose a valid saved event.");
    return `/api/tournaments/${encodeURIComponent(eventId)}${suffix}`;
  }
  return Object.freeze({
    async listEvents() {
      const result = await call("/api/tournaments", { method: "GET" });
      return selectAdministratorManagementEvents(result.events);
    },
    async administrators(eventId) {
      return call(eventPath(eventId, "/administrators"), { method: "GET" });
    },
    async candidates(eventId, query) {
      const term = typeof query === "string" ? query.trim() : "";
      if (term.length < 2 || term.length > 80) throw new TypeError("Enter at least two characters to search registered accounts.");
      return call(`${eventPath(eventId, "/administrator-candidates")}?q=${encodeURIComponent(term)}`, { method: "GET" });
    },
    async appoint(eventId, assignment) {
      if (!assignment || typeof assignment.userId !== "string" || !assignment.userId.trim()) throw new TypeError("Select a registered account first.");
      if (!new Set(["organiser", "official"]).has(assignment.role)) throw new TypeError("Choose an event-scoped role.");
      return call(eventPath(eventId, "/assignments"), {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(assignment)
      });
    },
    async revoke(eventId, assignmentId, reason) {
      if (typeof assignmentId !== "string" || !EVENT_ID.test(assignmentId)) throw new TypeError("Choose a current event administrator.");
      if (typeof reason !== "string" || !reason.trim() || reason.trim().length > 500) throw new TypeError("Enter a revocation reason up to 500 characters.");
      return call(eventPath(eventId, `/assignments/${encodeURIComponent(assignmentId)}`), {
        method: "DELETE", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ reason: reason.trim() })
      });
    }
  });
}

function appendText(container, tag, className, text) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  element.textContent = String(text ?? "");
  container.append(element);
  return element;
}

function displayDate(value) {
  const date = new Date(value);
  return Number.isFinite(date.valueOf())
    ? new Intl.DateTimeFormat("en-GB", { dateStyle: "medium", timeStyle: "short", timeZone: "Europe/London" }).format(date)
    : "Date unavailable";
}

function installEventAdministratorManagement() {
  const panel = document.querySelector("#event-administrator-management");
  if (!panel || !window.BreakDishApi?.request) return;
  const status = document.querySelector("#event-administrator-status");
  const eventSelect = document.querySelector("#event-administrator-event");
  const tools = document.querySelector("#event-administrator-tools");
  const candidateForm = document.querySelector("#event-admin-candidate-search");
  const candidateResults = document.querySelector("#event-admin-candidate-results");
  const appointmentForm = document.querySelector("#event-admin-appointment-form");
  const selectedLabel = document.querySelector("#event-admin-selected-candidate");
  const currentList = document.querySelector("#event-admin-current-list");
  const historyList = document.querySelector("#event-admin-history");
  const client = createEventAdministratorClient((path, options) => window.BreakDishApi.request(path, options));
  let selectedCandidate = null;
  let currentEventId = "";

  function setStatus(message, error = false) {
    status.textContent = message;
    status.dataset.state = error ? "error" : "";
  }

  function clearCandidate() {
    selectedCandidate = null;
    appointmentForm.hidden = true;
    appointmentForm.reset();
    selectedLabel.textContent = "";
  }

  function roleLabel(role) { return role === "organiser" ? "Event Organiser" : "Event Official"; }

  function renderCandidates(candidates) {
    candidateResults.replaceChildren();
    if (!candidates.length) {
      appendText(candidateResults, "li", "feature-help", "No matching registered accounts are available for this event.");
      return;
    }
    for (const candidate of candidates) {
      const item = document.createElement("li");
      item.className = "registration-entry";
      appendText(item, "span", "", `${candidate.displayName} · account …${candidate.accountHint}`);
      const button = document.createElement("button");
      button.className = "button button-quiet";
      button.type = "button";
      button.textContent = "Select account";
      button.addEventListener("click", () => {
        selectedCandidate = candidate;
        appointmentForm.elements.namedItem("userId").value = candidate.id;
        selectedLabel.textContent = `Selected registered account: ${candidate.displayName} · …${candidate.accountHint}`;
        appointmentForm.hidden = false;
        appointmentForm.querySelector("select[name='role']").focus();
      });
      item.append(button);
      candidateResults.append(item);
    }
  }

  function renderAdministrators(data) {
    currentList.replaceChildren();
    const administrators = Array.isArray(data.administrators) ? data.administrators : [];
    if (!administrators.length) appendText(currentList, "li", "feature-help", "No event administrators are currently appointed.");
    for (const administrator of administrators) {
      const item = document.createElement("li");
      item.className = "registration-entry";
      const details = document.createElement("div");
      appendText(details, "strong", "", administrator.displayName);
      appendText(details, "small", "", `${roleLabel(administrator.role)} · appointed ${displayDate(administrator.appointedAt)} by ${administrator.appointedBy || "event administrator"}`);
      item.append(details);
      const revokeForm = document.createElement("form");
      revokeForm.className = "event-admin-revoke-form";
      const label = document.createElement("label");
      label.className = "feature-field";
      const labelText = document.createElement("span"); labelText.textContent = "Reason for revocation";
      const reason = document.createElement("input"); reason.name = "reason"; reason.required = true; reason.maxLength = 500;
      label.append(labelText, reason);
      const revoke = document.createElement("button");
      revoke.type = "submit"; revoke.className = "button button-quiet"; revoke.textContent = "Revoke access";
      revokeForm.append(label, revoke);
      revokeForm.addEventListener("submit", async (event) => {
        event.preventDefault();
        revoke.disabled = true;
        try {
          await client.revoke(currentEventId, administrator.assignmentId, reason.value);
          setStatus(`Access revoked for ${administrator.displayName}.`);
          await loadEvent(currentEventId);
        } catch (error) {
          setStatus(error.message, true);
        } finally { revoke.disabled = false; }
      });
      item.append(revokeForm);
      currentList.append(item);
    }

    historyList.replaceChildren();
    const history = Array.isArray(data.history) ? data.history : [];
    if (!history.length) appendText(historyList, "li", "feature-help", "No appointment or revocation history is recorded yet.");
    for (const record of history) {
      const action = record.action === "access_granted" ? "appointed" : "revoked";
      const line = `${record.targetDisplayName} · ${roleLabel(record.role)} ${action} by ${record.actorDisplayName} · ${displayDate(record.occurredAt)}`;
      const item = appendText(historyList, "li", "review-audit", line);
      if (record.reason) appendText(item, "small", "", `Reason: ${record.reason}`);
    }
  }

  async function loadEvent(eventId) {
    currentEventId = eventId;
    clearCandidate();
    candidateResults.replaceChildren();
    tools.hidden = true;
    if (!eventId) { setStatus("Choose one of your saved events."); return; }
    setStatus("Loading event administrator records…");
    try {
      const result = await client.administrators(eventId);
      renderAdministrators(result);
      tools.hidden = false;
      setStatus("Event administrator access is current. Revocation takes effect on the next authorised operation.");
    } catch (error) { setStatus(error.message, true); }
  }

  eventSelect.addEventListener("change", () => loadEvent(eventSelect.value));
  candidateForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    clearCandidate();
    const query = candidateForm.elements.namedItem("query").value;
    setStatus("Searching registered accounts…");
    try {
      const result = await client.candidates(currentEventId, query);
      const candidates=Array.isArray(result.candidates) ? result.candidates : [];
      renderCandidates(candidates);
      setStatus(`${candidates.length} account option(s) are available for this event.`);
    } catch (error) { setStatus(error.message, true); }
  });
  appointmentForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!selectedCandidate) { setStatus("Select an eligible registered account first.", true); return; }
    const permissions = Object.fromEntries([...appointmentForm.querySelectorAll("input[name='permission']")]
      .map((input) => [input.value, input.checked]));
    const submit = appointmentForm.querySelector("button[type='submit']");
    submit.disabled = true;
    try {
      await client.appoint(currentEventId, {
        userId: selectedCandidate.id,
        role: appointmentForm.elements.namedItem("role").value,
        permissions
      });
      setStatus(`${selectedCandidate.displayName} was appointed to this event.`);
      clearCandidate();
      candidateResults.replaceChildren();
      await loadEvent(currentEventId);
    } catch (error) { setStatus(error.message, true); }
    finally { submit.disabled = false; }
  });
  document.querySelector("[data-cancel-event-admin-selection]")?.addEventListener("click", clearCandidate);

  client.listEvents().then((events) => {
    eventSelect.replaceChildren();
    if (!events.length) {
      panel.hidden = true;
      return;
    }
    panel.hidden = false;
    eventSelect.disabled = false;
    for (const event of events) {
      const option = document.createElement("option");
      option.value = event.id;
      option.textContent = `${event.name} · ${event.eventKind === "flyer" ? "Flyer" : "Tournament"}`;
      eventSelect.append(option);
    }
    loadEvent(eventSelect.value);
  }).catch(() => {
    panel.hidden = true;
  });
}

if (typeof document !== "undefined") {
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", installEventAdministratorManagement, { once: true });
  else installEventAdministratorManagement();
}
