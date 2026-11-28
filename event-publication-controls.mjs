const EVENT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function cleanReason(reason) {
  if (typeof reason !== "string" || !reason.trim() || reason.trim().length > 1000) {
    throw new TypeError("Enter a reason of up to 1,000 characters.");
  }
  return reason.trim();
}

export function selectPublicationManagedEvents(events) {
  return Array.isArray(events)
    ? events.filter((event) => event && EVENT_ID.test(String(event.id || ""))
      && (event.canManagePublication === true || event.canManageEntries === true))
    : [];
}

export function createEventPublicationClient(request) {
  if (typeof request !== "function") throw new TypeError("An authenticated BREAK DISH API request function is required.");
  async function call(path, body) {
    const { response, payload } = await request(path, {
      method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body)
    });
    if (!response?.ok) {
      throw Object.assign(new Error(response?.status < 500 && typeof payload?.error === "string"
        ? payload.error : "The event status request could not be completed."), { status: response?.status ?? 0 });
    }
    return payload && typeof payload === "object" ? payload : {};
  }
  return Object.freeze({
    async publish(event, { confirmed = false } = {}) {
      if (typeof event !== "string" || !EVENT_ID.test(event)) throw new TypeError("Choose a valid event.");
      if (confirmed !== true) throw new TypeError("Confirm public event visibility before publishing.");
      const result = await call(`/api/tournaments/${encodeURIComponent(event)}/publication`, { status: "published" });
      if (result.event?.id !== event || result.event.publicationStatus !== "published") {
        throw new Error("The event service did not confirm publication.");
      }
      return result.event;
    },
    async setRegistration(event, status, { confirmed = false, reason } = {}) {
      if (typeof event !== "string" || !EVENT_ID.test(event)) throw new TypeError("Choose a valid event.");
      if (!["open", "closed"].includes(status)) throw new TypeError("Choose open or closed registration.");
      if (confirmed !== true) throw new TypeError("Confirm the registration status change.");
      const why = cleanReason(reason);
      const result = await call(`/api/tournaments/${encodeURIComponent(event)}/registration`, {
        status, confirmed: true, reason: why
      });
      if (result.event?.id !== event || result.event.registrationStatus !== status) {
        throw new Error("The event service did not confirm the registration status change.");
      }
      return result.event;
    }
  });
}

export function installEventPublicationControls(documentRef = document, api = window.BreakDishApi) {
  const root = documentRef.querySelector("[data-event-publication-controls]");
  if (!root) return;
  const status = root.querySelector("[data-event-publication-status]");
  const tools = root.querySelector("[data-event-publication-tools]");
  const select = root.querySelector("[data-event-publication-select]");
  const summary = root.querySelector("[data-event-publication-current]");
  const publishForm = root.querySelector("[data-event-publish-form]");
  const registrationForm = root.querySelector("[data-event-registration-state-form]");
  const registrationButton = root.querySelector("[data-event-registration-state-submit]");
  if (!api?.request || !tools || !select || !summary || !publishForm || !registrationForm || !registrationButton) {
    status.textContent = "Event status controls are unavailable in this page context.";
    status.dataset.state = "error";
    return;
  }
  const client = createEventPublicationClient(api.request);
  let events = [];
  let busy = false;

  function renderSelection() {
    const event = events.find((item) => item.id === select.value);
    publishForm.hidden = true;
    registrationForm.hidden = true;
    summary.textContent = "";
    if (!event) return null;
    summary.textContent = `${event.name || "Unnamed event"} · ${event.publicationStatus || "publication unavailable"} · registration ${event.registrationStatus || "status unavailable"} · ${event.lifecycleStatus || "lifecycle unavailable"}.`;
    if (event.canManagePublication === true && event.publicationStatus === "unpublished") publishForm.hidden = false;
    if (event.canManageEntries === true && event.publicationStatus === "published"
        && ["open", "closed"].includes(event.registrationStatus)
        && !["cancelled", "completed"].includes(event.lifecycleStatus)) {
      registrationForm.hidden = false;
      const nextStatus = event.registrationStatus === "open" ? "closed" : "open";
      registrationButton.dataset.nextStatus = nextStatus;
      registrationButton.textContent = nextStatus === "open" ? "Open registration" : "Close registration";
    }
    if (event.publicationStatus !== "published" && event.canManageEntries === true) {
      summary.textContent += " Publish the event before opening public registration.";
    }
    return event;
  }

  async function loadEvents(preferredId = null) {
    status.dataset.state = "pending";
    status.textContent = "Loading events with publication or registration access…";
    tools.hidden = true;
    try {
      const { response, payload } = await api.request("/api/tournaments", { method: "GET", cache: "no-store" });
      if (!response?.ok) throw new Error("event-list-unavailable");
      events = selectPublicationManagedEvents(payload?.events);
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
      renderSelection();
      status.dataset.state = events.length ? "success" : "pending";
      status.textContent = events.length
        ? "Publication and registration actions appear only for capabilities returned by the server."
        : "No events with publication or registration access are available for this account.";
    } catch {
      status.dataset.state = "error";
      status.textContent = "Event status controls could not load. Sign in and refresh the page.";
    }
  }

  select.addEventListener("change", renderSelection);
  publishForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (busy || !publishForm.reportValidity()) return;
    const selected = renderSelection();
    if (!selected || selected.canManagePublication !== true || selected.publicationStatus !== "unpublished") return;
    const confirmed = publishForm.elements.confirmPublic.checked;
    busy = true;
    status.dataset.state = "pending";
    status.textContent = "Publishing the public event listing…";
    try {
      await client.publish(selected.id, { confirmed });
      status.dataset.state = "success";
      status.textContent = "The event service confirmed public publication.";
      await loadEvents(selected.id);
    } catch (error) {
      status.dataset.state = "error";
      status.textContent = error instanceof Error ? error.message : "The public event listing could not be published.";
    } finally { busy = false; publishForm.reset(); }
  });
  registrationForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (busy || !registrationForm.reportValidity()) return;
    const selected = renderSelection();
    if (!selected || selected.canManageEntries !== true || selected.publicationStatus !== "published") return;
    const nextStatus = registrationButton.dataset.nextStatus;
    const confirmed = registrationForm.elements.confirmChange.checked;
    const reason = registrationForm.elements.reason.value;
    busy = true;
    status.dataset.state = "pending";
    status.textContent = `Updating event registration to ${nextStatus}…`;
    try {
      await client.setRegistration(selected.id, nextStatus, { confirmed, reason });
      status.dataset.state = "success";
      status.textContent = `The event service confirmed registration is ${nextStatus}.`;
      await loadEvents(selected.id);
    } catch (error) {
      status.dataset.state = "error";
      status.textContent = error instanceof Error ? error.message : "The registration status could not be changed.";
    } finally { busy = false; registrationForm.reset(); }
  });
  loadEvents();
}

if (typeof document !== "undefined") installEventPublicationControls();
