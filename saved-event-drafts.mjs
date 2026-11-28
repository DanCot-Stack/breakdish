import { parseLondonLocalDateTime } from "./competition-engine.mjs";
import { createRulesetReference, resolveRulesetReference } from "./rules-library-catalog.mjs";

const EVENT_KINDS = new Set(["flyer", "tournament"]);
const COMPETITION_TYPES = new Set(["singles", "doubles", "teams"]);
const EVENT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function requiredText(value, label, maximum) {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text || text.length > maximum) throw new TypeError(`${label} is required and must be ${maximum} characters or fewer.`);
  return text;
}

function optionalText(value, label, maximum) {
  if (value == null || value === "") return null;
  if (typeof value !== "string") throw new TypeError(`${label} must be text.`);
  const text = value.trim();
  if (text.length > maximum) throw new TypeError(`${label} must be ${maximum} characters or fewer.`);
  return text || null;
}

function optionalLondonDateTime(value, label) {
  if (value == null || value === "") return null;
  try { return parseLondonLocalDateTime(value); }
  catch (error) { throw new TypeError(`${label}: ${error.message}`); }
}

export function buildSavedEventDraftPayload(fields) {
  const eventKind = fields?.eventKind;
  const competitionType = fields?.competitionType;
  const eventMode = fields?.eventMode == null || fields.eventMode === "" ? "official" : fields.eventMode;
  if (!EVENT_KINDS.has(eventKind)) throw new TypeError("Choose Flyer or Tournament.");
  if (!COMPETITION_TYPES.has(competitionType)) throw new TypeError("Choose Singles, Doubles or Teams.");
  if (!new Set(["official", "shadow_test"]).has(eventMode)) throw new TypeError("Choose Official Flyer or private Shadow/Test Flyer mode.");
  if (eventMode === "shadow_test" && (eventKind !== "flyer" || competitionType !== "singles")) {
    throw new TypeError("Private Shadow/Test mode is available only for Singles Flyers.");
  }
  const rulesetReference = createRulesetReference(fields.rulesetId, { competitionType });
  if (!rulesetReference) throw new TypeError("Choose a published ruleset from the Rules Library.");
  const startsAt = optionalLondonDateTime(fields.startsAt, "Start time");
  const endsAt = optionalLondonDateTime(fields.endsAt, "End time");
  const registrationDeadline = optionalLondonDateTime(fields.registrationDeadline, "Registration deadline");
  if (startsAt && endsAt && Date.parse(endsAt) < Date.parse(startsAt)) {
    throw new TypeError("The event end must not be before it starts.");
  }
  if (startsAt && registrationDeadline && Date.parse(registrationDeadline) > Date.parse(startsAt)) {
    throw new TypeError("Registration must close by the event start.");
  }
  let capacity = null;
  if (fields.capacity != null && fields.capacity !== "") {
    capacity = Number(fields.capacity);
    if (!Number.isSafeInteger(capacity) || capacity < 1 || capacity > 10000) {
      throw new TypeError("Capacity must be a whole number from 1 to 10,000.");
    }
  }
  let raceTo = null;
  if (fields.raceTo != null && fields.raceTo !== "") {
    raceTo = Number(fields.raceTo);
    if (!Number.isSafeInteger(raceTo) || raceTo < 1 || raceTo > 250) {
      throw new TypeError("Singles Race-to-Frames must be a whole number from 1 to 250.");
    }
  }
  return {
    name: requiredText(fields.name, "Event name", 160),
    description: optionalText(fields.description, "Description", 2000),
    eventKind,
    competitionType,
    eventMode,
    venue: optionalText(fields.venue, "Venue", 160),
    startsAt,
    endsAt,
    registrationDeadline,
    capacity,
    rulesSnapshot: { ...(raceTo == null ? {} : { raceTo }), ruleset: rulesetReference }
  };
}

export function selectManageableSavedEvents(events) {
  return Array.isArray(events)
    ? events.filter((event) => event && event.canManageEvent === true && EVENT_ID.test(String(event.id || "")))
    : [];
}

export function createSavedEventDraftClient(request) {
  if (typeof request !== "function") throw new TypeError("An authenticated BREAK DISH API request function is required.");
  let shadowFlyerModeAvailable = false;
  async function call(path, options) {
    const { response, payload } = await request(path, options);
    if (!response?.ok) throw new Error(typeof payload?.error === "string"
      ? payload.error : "The saved event request could not be completed.");
    return payload && typeof payload === "object" ? payload : {};
  }
  return Object.freeze({
    async listManageableEvents() {
      const result = await call("/api/tournaments", { method: "GET", cache: "no-store" });
      shadowFlyerModeAvailable = result.capabilities?.shadowFlyerModeAvailable === true;
      return selectManageableSavedEvents(result.events);
    },
    getCapabilities() { return Object.freeze({ shadowFlyerModeAvailable }); },
    async createDraft(details) {
      const body = buildSavedEventDraftPayload(details);
      const result = await call("/api/tournaments", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body)
      });
      if (!result.event || result.event.lifecycleStatus !== "draft" || result.event.publicationStatus !== "unpublished") {
        throw new Error("The API did not confirm an unpublished draft event.");
      }
      return result.event;
    },
    async updateDraft(eventId, details) {
      if (typeof eventId !== "string" || !EVENT_ID.test(eventId)) throw new TypeError("Choose a valid saved event draft.");
      const { eventMode: _immutableEventMode, ...body } = buildSavedEventDraftPayload(details);
      const result = await call(`/api/tournaments/${encodeURIComponent(eventId)}`, {
        method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body)
      });
      if (!result.event || result.event.id !== eventId || result.event.lifecycleStatus !== "draft" ||
          result.event.publicationStatus !== "unpublished") {
        throw new Error("The API did not confirm an unpublished draft event update.");
      }
      return result.event;
    }
  });
}

function appendText(container, tagName, className, value) {
  const element = container.ownerDocument.createElement(tagName);
  if (className) element.className = className;
  element.textContent = String(value ?? "");
  container.append(element);
  return element;
}

function localDate(value) {
  const date = new Date(value);
  return Number.isFinite(date.valueOf())
    ? new Intl.DateTimeFormat("en-GB", { dateStyle: "medium", timeStyle: "short", timeZone: "Europe/London" }).format(date)
    : "Date not set";
}

export function renderSavedEventDrafts(container, events) {
  container.replaceChildren();
  if (!events.length) {
    appendText(container, "li", "statistics-empty", "No event records you can manage are available yet.");
    return;
  }
  for (const event of events) {
    const item = container.ownerDocument.createElement("li");
    item.className = "saved-event-item";
    appendText(item, "strong", "", event.name || "Unnamed event");
    const shadowLabel = event.eventMode === "shadow_test"
      ? " · SHADOW / TEST · PRIVATE · excluded from official player records"
      : "";
    appendText(item, "span", "", `${event.eventKind === "flyer" ? "Flyer" : "Tournament"} · ${event.competitionType || "Format not set"} · ${event.lifecycleStatus || "status unavailable"}${shadowLabel}`);
    const ruleset = resolveRulesetReference(event.rulesSnapshot?.ruleset, { competitionType: event.competitionType });
    appendText(item, "span", "", ruleset ? `${ruleset.title} · ${ruleset.versionLabel}` : "Ruleset version not recorded");
    appendText(item, "span", "", event.startsAt ? localDate(event.startsAt) : "Date not set");
    if (event.lifecycleStatus === "draft" && event.publicationStatus === "unpublished") {
      const edit = container.ownerDocument.createElement("button");
      edit.type = "button";
      edit.className = "button button-quiet";
      edit.dataset.editEventId = event.id;
      edit.textContent = `Edit draft: ${event.name || "Unnamed event"}`;
      item.append(edit);
    }
    container.append(item);
  }
}

function londonDateTimeField(value) {
  if (!value) return "";
  const date = new Date(value);
  if (!Number.isFinite(date.valueOf())) return "";
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/London", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hourCycle: "h23"
  }).formatToParts(date).filter(({ type }) => type !== "literal").map(({ type, value: part }) => [type, part]));
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}`;
}

export function installSavedEventDrafts(documentRef = document, api = window.BreakDishApi) {
  const root = documentRef.querySelector("[data-saved-event-drafts]");
  if (!root) return;
  const form = root.querySelector("[data-saved-event-form]");
  const status = root.querySelector("[data-saved-event-status]");
  const list = root.querySelector("[data-saved-event-list]");
  const refresh = root.querySelector("[data-saved-event-refresh]");
  const cancelEdit = root.querySelector("[data-cancel-saved-event-edit]");
  if (!api?.request) {
    status.textContent = "The saved event API is unavailable in this page context.";
    status.dataset.state = "error";
    return;
  }
  const client = createSavedEventDraftClient(api.request);
  const eventModeSelect = form.elements.namedItem("eventMode");
  const shadowModeOption = eventModeSelect?.querySelector("option[value='shadow_test']");
  const shadowModeHelp = root.querySelector("[data-shadow-flyer-help]");
  function refreshEventModeChoices() {
    const eligible = form.elements.namedItem("eventKind")?.value === "flyer" &&
      form.elements.namedItem("competitionType")?.value === "singles";
    const available = client.getCapabilities().shadowFlyerModeAvailable === true;
    const enabled = eligible && available;
    if (shadowModeOption) { shadowModeOption.hidden = !enabled; shadowModeOption.disabled = !enabled; }
    if (!enabled && eventModeSelect?.value === "shadow_test") eventModeSelect.value = "official";
    if (shadowModeHelp) shadowModeHelp.textContent = available
      ? "Private Shadow/Test Flyers can mirror a competition without publishing it or adding results to official player records. Their mode cannot be changed after creation."
      : "Shadow/Test mode is unavailable until the isolated event schema has been accepted and explicitly enabled.";
  }
  async function reload() {
    status.dataset.state = "pending";
    status.textContent = "Loading event records you can manage…";
    try {
      const events = await client.listManageableEvents();
      refreshEventModeChoices();
      renderSavedEventDrafts(list, events);
      form.hidden = false;
      status.dataset.state = "success";
      status.textContent = events.length
        ? "Saved event access is loaded. New records are private, unpublished drafts."
        : "No manageable event is listed yet. Sign in to create and manage your own private draft.";
    } catch {
      status.dataset.state = "error";
      status.textContent = "Saved events could not be loaded. Sign in and try again.";
    }
  }
  function clearEditingState() {
    delete form.dataset.eventId;
    form.reset();
    if (eventModeSelect) eventModeSelect.disabled = false;
    refreshEventModeChoices();
    cancelEdit.hidden = true;
    form.querySelector("[type='submit']").textContent = "Save private event draft";
  }
  list.addEventListener("click", (event) => {
    const button = event.target.closest?.("[data-edit-event-id]");
    if (!button) return;
    const eventId = button.dataset.editEventId;
    if (!EVENT_ID.test(String(eventId || ""))) return;
    status.dataset.state = "pending";
    status.textContent = "Loading this saved event draft…";
    api.request(`/api/tournaments/${encodeURIComponent(eventId)}`, { method: "GET", cache: "no-store" })
      .then(({ response, payload }) => {
        const eventRecord = payload?.event;
        if (!response?.ok || !eventRecord || eventRecord.id !== eventId || eventRecord.canManageEvent !== true ||
            eventRecord.lifecycleStatus !== "draft" || eventRecord.publicationStatus !== "unpublished") {
          throw new Error("This unpublished draft is no longer available for editing.");
        }
        for (const [name, value] of Object.entries({
          name: eventRecord.name || "", eventKind: eventRecord.eventKind || "flyer",
          eventMode: eventRecord.eventMode || "official",
          competitionType: eventRecord.competitionType || "singles", venue: eventRecord.venue || "",
          startsAt: londonDateTimeField(eventRecord.startsAt), endsAt: londonDateTimeField(eventRecord.endsAt),
          registrationDeadline: londonDateTimeField(eventRecord.registrationDeadline),
          capacity: eventRecord.capacity == null ? "" : String(eventRecord.capacity),
          raceTo: Number.isSafeInteger(eventRecord.rulesSnapshot?.raceTo) ? String(eventRecord.rulesSnapshot.raceTo) : "",
          rulesetId: resolveRulesetReference(eventRecord.rulesSnapshot?.ruleset, { competitionType: eventRecord.competitionType })?.id || "",
          description: eventRecord.description || ""
        })) form.elements.namedItem(name).value = value;
        form.dataset.eventId = eventRecord.id;
        eventModeSelect.disabled = true;
        refreshEventModeChoices();
        cancelEdit.hidden = false;
        form.querySelector("[type='submit']").textContent = "Update private event draft";
        status.dataset.state = "success";
        status.textContent = "Editing an unpublished draft. Saving will update only its basic metadata.";
      })
      .catch((error) => {
        status.dataset.state = "error";
        status.textContent = error instanceof Error ? error.message : "The event draft could not be loaded.";
      });
  });
  form.addEventListener("change", (event) => {
    if (event.target === form.elements.namedItem("eventKind") || event.target === form.elements.namedItem("competitionType")) {
      refreshEventModeChoices();
    }
  });
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!form.reportValidity()) return;
    const values = Object.fromEntries(new FormData(form).entries());
    const editingEventId = form.dataset.eventId;
    status.dataset.state = "pending";
    status.textContent = editingEventId ? "Updating a private event draft…" : "Saving a private event draft…";
    try {
      const saved = editingEventId
        ? await client.updateDraft(editingEventId, values)
        : await client.createDraft(values);
      clearEditingState();
      await reload();
      status.dataset.state = "success";
      status.textContent = `${editingEventId ? "Updated" : "Saved"} “${saved.name}” as a private, unpublished draft. Entrants, draws and scheduling are not included in this step.`;
    } catch (error) {
      status.dataset.state = "error";
      status.textContent = error instanceof TypeError || error instanceof Error
        ? error.message : "The private event draft could not be saved.";
    }
  });
  cancelEdit.addEventListener("click", clearEditingState);
  refresh.addEventListener("click", () => { reload(); });
  reload();
}

if (typeof document !== "undefined") installSavedEventDrafts();
