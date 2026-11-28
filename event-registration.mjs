const EVENT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ENTRY_STATUSES = new Set(["pending", "waitlisted", "approved", "rejected", "withdrawn"]);

export function selectOpenSinglesEvents(events) {
  if (!Array.isArray(events)) return [];
  return events.filter((event) => event && EVENT_ID.test(String(event.id || ""))
    && event.competitionType === "singles"
    && event.publicationStatus === "published"
    && event.registrationStatus === "open"
    && !["cancelled", "completed"].includes(event.lifecycleStatus));
}

export function findMySinglesEntry(entries, eventId, accountId) {
  if (!Array.isArray(entries) || typeof eventId !== "string" || typeof accountId !== "string") return null;
  return entries.find((entry) => entry?.eventId === eventId && entry.type === "singles"
    && ENTRY_STATUSES.has(entry.status)
    && Array.isArray(entry.participants)
    && entry.participants.some((participant) => participant?.userId === accountId)) || null;
}

export function createEventRegistrationClient(request) {
  if (typeof request !== "function") throw new TypeError("An authenticated BREAK DISH API request function is required.");
  async function call(path, options) {
    const { response, payload } = await request(path, options);
    if (!response?.ok) {
      const message = response?.status < 500 && typeof payload?.error === "string"
        ? payload.error : "The event registration request could not be completed.";
      throw Object.assign(new Error(message), { status: response?.status ?? 0 });
    }
    return payload && typeof payload === "object" ? payload : {};
  }
  return Object.freeze({
    async currentAccount() {
      const { response, payload } = await request("/api/me", { method: "GET", cache: "no-store" });
      if (response?.status === 401) return null;
      if (!response?.ok || typeof payload?.user?.id !== "string" || !payload.user.id.trim()) {
        throw new Error("Your signed-in account could not be verified. Refresh the page and try again.");
      }
      return Object.freeze({ id: payload.user.id });
    },
    async listOpenSinglesEvents() {
      const result = await call("/api/tournaments", { method: "GET", cache: "no-store" });
      return selectOpenSinglesEvents(result.events);
    },
    async listEntries(eventId) {
      if (typeof eventId !== "string" || !EVENT_ID.test(eventId)) throw new TypeError("Choose a valid event.");
      try {
        const result = await call(`/api/tournaments/${encodeURIComponent(eventId)}/entries`, { method: "GET", cache: "no-store" });
        return Array.isArray(result.entries) ? result.entries : [];
      } catch (error) {
        // The existing API intentionally returns 403 when a player has no entry
        // in a private event list. Treat only that documented empty-scope result
        // as an empty list; other failures remain visible to the caller.
        if (error.status === 403) return [];
        throw error;
      }
    },
    async enterSingles(eventId) {
      if (typeof eventId !== "string" || !EVENT_ID.test(eventId)) throw new TypeError("Choose a valid event.");
      const result = await call(`/api/tournaments/${encodeURIComponent(eventId)}/entries`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ type: "singles" })
      });
      const entry = result.entry;
      if (!entry || entry.eventId !== eventId || entry.type !== "singles" || !ENTRY_STATUSES.has(entry.status)) {
        throw new Error("The API did not confirm your Singles event entry.");
      }
      return Object.freeze({ id: entry.id, eventId: entry.eventId, type: entry.type, status: entry.status });
    }
  });
}

function localEventDate(value) {
  const date = new Date(value);
  return Number.isFinite(date.valueOf())
    ? new Intl.DateTimeFormat("en-GB", { dateStyle: "medium", timeStyle: "short", timeZone: "Europe/London" }).format(date)
    : "Date to be confirmed";
}

function appendLoginLink(status, documentRef) {
  status.replaceChildren();
  status.append(documentRef.createTextNode("Sign in to enter a published Singles event. "));
  const link = documentRef.createElement("a");
  link.href = "login.html?next=events.html";
  link.textContent = "Log in";
  status.append(link);
  status.dataset.state = "pending";
}

export function installEventPlayerRegistration(documentRef = document, api = window.BreakDishApi) {
  const root = documentRef.querySelector("[data-event-player-registration]");
  if (!root) return;
  const status = root.querySelector("[data-event-registration-status]");
  const entryStatus = root.querySelector("[data-event-registration-entry]");
  const form = root.querySelector("[data-event-registration-form]");
  const select = form?.elements.namedItem("eventId");
  const submit = form?.querySelector("[type='submit']");
  const refresh = root.querySelector("[data-event-registration-refresh]");
  if (!api?.request || !form || !select || !submit) {
    status.textContent = "Event registration is unavailable in this page context.";
    status.dataset.state = "error";
    return;
  }

  const client = createEventRegistrationClient(api.request);
  let account = null;
  let events = [];
  let selectionRevision = 0;
  let submitting = false;

  function showMyEntry(entry) {
    entryStatus.hidden = !entry;
    if (!entry) return;
    const labels = {
      pending: "Your Singles entry is awaiting organiser review.",
      waitlisted: "Your Singles entry is waitlisted because the current capacity is full.",
      approved: "Your Singles entry is approved.",
      rejected: "Your Singles entry was not accepted. Contact the event organiser if you need clarification.",
      withdrawn: "Your Singles entry is withdrawn."
    };
    entryStatus.textContent = labels[entry.status] || "Your event entry status is unavailable.";
    entryStatus.dataset.state = ["approved"].includes(entry.status) ? "success" : "pending";
  }

  async function updateSelectedEntry() {
    const revision = ++selectionRevision;
    const eventId = select.value;
    showMyEntry(null);
    submit.disabled = !eventId || submitting;
    if (!eventId || !account) return;
    try {
      const entries = await client.listEntries(eventId);
      if (revision !== selectionRevision) return;
      const own = findMySinglesEntry(entries, eventId, account.id);
      showMyEntry(own);
      submit.disabled = Boolean(own) || submitting;
      if (own) status.textContent = "Your entry is already recorded for this event.";
    } catch {
      if (revision !== selectionRevision) return;
      status.textContent = "Your existing entry could not be checked. Refresh before submitting to avoid a duplicate request.";
      status.dataset.state = "error";
      submit.disabled = true;
    }
  }

  async function loadEvents() {
    status.dataset.state = "pending";
    status.textContent = "Loading published Singles events with open registration…";
    entryStatus.hidden = true;
    form.hidden = true;
    try {
      account = await client.currentAccount();
      if (!account) {
        appendLoginLink(status, documentRef);
        return;
      }
      events = await client.listOpenSinglesEvents();
      select.replaceChildren();
      const placeholder = documentRef.createElement("option");
      placeholder.value = "";
      placeholder.textContent = "Choose an open event";
      select.append(placeholder);
      for (const event of events) {
        const option = documentRef.createElement("option");
        option.value = event.id;
        option.textContent = `${event.name || "Unnamed event"} · ${event.eventKind === "flyer" ? "Flyer" : "Tournament"} · ${localEventDate(event.startsAt)}`;
        select.append(option);
      }
      form.hidden = false;
      if (!events.length) {
        status.textContent = "No published Singles event is currently accepting entries.";
        status.dataset.state = "success";
        submit.disabled = true;
      } else {
        status.textContent = "Choose an open Singles event. Your account identity is supplied by the authenticated session.";
        status.dataset.state = "success";
        submit.disabled = true;
      }
    } catch {
      status.textContent = "Open event registration could not be loaded. Refresh the page and try again.";
      status.dataset.state = "error";
    }
  }

  select.addEventListener("change", updateSelectedEntry);
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!form.reportValidity() || submitting) return;
    const eventId = select.value;
    if (!events.some((item) => item.id === eventId && item.competitionType === "singles")) {
      status.textContent = "Refresh the event list before entering.";
      status.dataset.state = "error";
      return;
    }
    submitting = true;
    submit.disabled = true;
    status.dataset.state = "pending";
    status.textContent = "Submitting your Singles event entry…";
    try {
      const entry = await client.enterSingles(eventId);
      showMyEntry(entry);
      status.dataset.state = "success";
      status.textContent = "Your entry was recorded by the event service. The organiser controls approval and draw eligibility.";
    } catch (error) {
      status.dataset.state = "error";
      status.textContent = error?.status >= 500
        ? "Your entry could not be confirmed. Refresh the event before trying again."
        : (error instanceof Error ? error.message : "Your entry could not be submitted.");
    } finally {
      submitting = false;
      await updateSelectedEntry();
    }
  });
  refresh?.addEventListener("click", loadEvents);
  loadEvents();
}

if (typeof document !== "undefined") installEventPlayerRegistration();
