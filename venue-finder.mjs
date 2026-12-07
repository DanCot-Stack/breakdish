import {
  createLocalVenueReportPreview,
  createLocalVenueSuggestionPreview,
  filterSyntheticVenues,
  findPossibleVenueDuplicates,
  reviewLocalVenueQueueItem,
  SYNTHETIC_VENUES,
  validateVenueSuggestion
} from "./venue-directory.mjs";
import { createVenueDirectoryApi, VenueDirectoryRequestError, venueDirectoryFailureMessage } from "./venue-directory-api.mjs";
import { initializeVenueLibraryAdmin } from "./venue-library-admin.mjs";

const isLoopbackPreview = ["localhost", "127.0.0.1"].includes(window.location.hostname);
const queryParameters = new URLSearchParams(window.location.search);
const localStaticPreview = isLoopbackPreview && queryParameters.get("live") !== "1";
document.querySelectorAll("[data-static-review-only]").forEach((element) => { element.hidden = !localStaticPreview; });
document.querySelectorAll("[data-live-only]").forEach((element) => { element.hidden = localStaticPreview; });

function initializeLiveVenueFinder() {
  const search = document.querySelector("#venue-search");
  const list = document.querySelector("#venue-list");
  const mapView = document.querySelector("#venue-map");
  const resultsStatus = document.querySelector("#venue-results-status");
  const loadMore = document.querySelector("#venue-load-more");
  const suggestionForm = document.querySelector("#venue-suggestion-form");
  const suggestionStatus = document.querySelector("#suggestion-status");
  const suggestionFields = suggestionForm?.querySelectorAll("input,textarea,select,button[type=submit]");
  const suggestionSubmit = suggestionForm?.querySelector("[data-suggestion-submit]");
  const api = createVenueDirectoryApi({ request: (...args) => window.BreakDishApi.request(...args) });
  initializeVenueLibraryAdmin({ request: (...args) => window.BreakDishApi.request(...args), publicApi: api });
  const pageSize = 50;
  let offset = 0;
  let shownQuery = "";
  let activeSearch = null;
  let searchTimer = null;
  let loading = false;
  let submissionLocked = false;

  for (const selector of ["#venue-type", "#venue-table-type", "#venue-facility"]) {
    const control = document.querySelector(selector);
    if (control) {
      control.disabled = true;
      control.options[0].textContent = "Not available for verified listings";
    }
  }
  const mapButton = document.querySelector('[data-view="map"]');
  if (mapButton) {
    mapButton.disabled = true;
    mapButton.title = "Map view is unavailable until venue locations have been verified.";
  }
  const modeStatus = document.querySelector("[data-venue-mode-status]");
  if (modeStatus) modeStatus.textContent = "Verified venue directory";
  const submissionHelp = document.querySelector("[data-live-submission-help]");
  if (submissionHelp) submissionHelp.hidden = false;
  const confirmation = document.querySelector("[data-suggestion-confirmation]");
  if (confirmation) confirmation.textContent = "I understand this suggestion is sent for private administrator review and will not be published automatically.";

  function makeElement(tag, className, text) {
    const element = document.createElement(tag);
    if (className) element.className = className;
    if (text != null) element.textContent = String(text);
    return element;
  }

  function renderVerifiedVenue(venue) {
    const card = makeElement("article", "venue-card");
    card.append(
      makeElement("h3", "", venue.name),
      makeElement("span", "status-pill", "Verified listing"),
      makeElement("p", "", `${venue.town} · ${venue.postcode}`),
      makeElement("p", "", venue.addressLines.join(" · ")),
      makeElement("p", "", "Opening details and table availability can change. Confirm directly with the venue before travelling.")
    );
    return card;
  }

  function setSearchStatus(message, state = "info") {
    resultsStatus.textContent = message;
    resultsStatus.dataset.state = state;
  }

  async function loadPage({ append = false } = {}) {
    if (append && loading) return;
    const query = search.value.trim();
    if (append && query !== shownQuery) return;
    loading = true;
    if (!append) {
      activeSearch?.abort();
      activeSearch = new AbortController();
      offset = 0;
      shownQuery = query;
      list.replaceChildren();
      loadMore.hidden = true;
      setSearchStatus("Searching verified venue listings…");
    }
    const controller = activeSearch ?? new AbortController();
    loadMore.disabled = true;
    try {
      const venues = await api.listVerified({ query, offset, limit: pageSize, signal: controller.signal });
      if (controller.signal.aborted || query !== search.value.trim()) return;
      if (!append) list.replaceChildren();
      for (const venue of venues) list.append(renderVerifiedVenue(venue));
      offset += venues.length;
      loadMore.hidden = venues.length < pageSize || offset >= 10000;
      setSearchStatus(venues.length
        ? `${offset} verified venue${offset === 1 ? "" : "s"} shown${venues.length === pageSize ? ". Load more to continue." : "."}`
        : offset ? `${offset} verified venues shown.` : "No verified venues match that search.");
      if (!append && !venues.length) list.append(makeElement("p", "venue-card", "No verified venues match those search terms."));
    } catch (error) {
      if (controller.signal.aborted) return;
      setSearchStatus("Verified venues could not be loaded. Please try again later.", "error");
      list.replaceChildren();
      loadMore.hidden = true;
    } finally {
      if (controller === activeSearch) loading = false;
      loadMore.disabled = false;
    }
  }

  search.addEventListener("input", () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => { void loadPage(); }, 250);
  });
  loadMore.addEventListener("click", () => { void loadPage({ append: true }); });
  void loadPage();

  suggestionForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (submissionLocked || !suggestionForm.reportValidity()) return;
    const data = new FormData(suggestionForm);
    suggestionSubmit.disabled = true;
    suggestionStatus.textContent = "Sending the suggestion for administrator review…";
    try {
      await api.submitSuggestion({
        name: data.get("name"), town: data.get("town"), address: data.get("address"),
        postcode: data.get("postcode"), sourceUrl: data.get("sourceUrl"), notes: data.get("notes")
      });
      suggestionForm.reset();
      suggestionStatus.textContent = "Suggestion received for private administrator review. It is not published automatically.";
    } catch (error) {
      suggestionStatus.textContent = error instanceof VenueDirectoryRequestError
        ? venueDirectoryFailureMessage(error.status, { uncertain: error.uncertain })
        : "Check the venue details and try again.";
      if (error?.uncertain) {
        submissionLocked = true;
        for (const field of suggestionFields) field.disabled = true;
        suggestionStatus.textContent += " This form is locked to prevent a duplicate while the result is uncertain.";
      }
    } finally {
      if (!submissionLocked) suggestionSubmit.disabled = false;
    }
  });
}

if (!localStaticPreview) {
  initializeLiveVenueFinder();
} else {
  document.querySelectorAll("[data-live-submission-help]").forEach((element) => { element.hidden = true; });
  const localConfirmation = document.querySelector("[data-suggestion-confirmation]");
  if (localConfirmation) localConfirmation.textContent = "I understand this is a local preview only and will not be sent for review.";
  const localSubmit = document.querySelector("[data-suggestion-submit]");
  if (localSubmit) localSubmit.textContent = "Validate preview";
  const localModeStatus = document.querySelector("[data-venue-mode-status]");
  if (localModeStatus) localModeStatus.textContent = "Directory preview";
  const search = document.querySelector("#venue-search");

const typeSelect = document.querySelector("#venue-type");
const tableTypeSelect = document.querySelector("#venue-table-type");
const facilitySelect = document.querySelector("#venue-facility");
const list = document.querySelector("#venue-list");
const mapView = document.querySelector("#venue-map");
const resultsStatus = document.querySelector("#venue-results-status");
const suggestionForm = document.querySelector("#venue-suggestion-form");
const suggestionStatus = document.querySelector("#suggestion-status");
const reviewQueue = document.querySelector("#venue-review-queue");
const queue = [];
let selectedView = "list";
let nextSuggestionNumber = 1;
let nextReportNumber = 1;

function addOptions(select, values, label) {
  const first = select.options[0];
  first.textContent = label;
  for (const value of values.sort((a, b) => a.localeCompare(b, "en-GB"))) {
    const option = document.createElement("option");
    option.value = value;
    option.textContent = value;
    select.append(option);
  }
}

addOptions(typeSelect, [...new Set(SYNTHETIC_VENUES.map((venue) => venue.type))], "All types");
addOptions(tableTypeSelect, [...new Set(SYNTHETIC_VENUES.map((venue) => venue.tableType))], "All table types");
addOptions(facilitySelect, [...new Set(SYNTHETIC_VENUES.flatMap((venue) => venue.facilities))], "All facilities");

function makeElement(tag, className, text) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text != null) element.textContent = String(text);
  return element;
}

function renderQueue() {
  reviewQueue.replaceChildren();
  if (!queue.length) {
    reviewQueue.append(makeElement("p", "feature-help", "No preview submissions in this page session."));
    return;
  }
  for (const item of queue) reviewQueue.append(createQueueCard(item));
}

function createQueueCard(item) {
  const card = makeElement("article", "venue-review-card");
  card.setAttribute("role", "listitem");
  const title = item.kind === "suggestion"
    ? `${item.fields.name} · ${item.fields.town} · ${item.fields.postcode}`
    : `${SYNTHETIC_VENUES.find((venue) => venue.id === item.fields.venueId)?.name || "Synthetic example"} · ${item.fields.category.replaceAll("_", " ")}`;
  card.append(makeElement("h4", "", title), makeElement("p", "status-pill", item.status.replaceAll("_", " ")));
  if (item.kind === "suggestion") {
    for (const [label, value] of [
      ["Address", item.fields.address], ["Table type", item.fields.tableType || "Not known"],
      ["Tables", item.fields.tableCount || "Not known"], ["Contact", item.fields.phone || "Not supplied"],
      ["Website", item.fields.website || "Not supplied"], ["Supporting information", item.fields.notes || "Not supplied"]
    ]) card.append(makeElement("p", "", `${label}: ${value}`));
    if (item.duplicateMatchIds.length) {
      const duplicateNames = item.duplicateMatchIds.map((id) => SYNTHETIC_VENUES.find((venue) => venue.id === id)?.name).filter(Boolean);
      card.append(makeElement("p", "feature-warning", `Possible duplicate among synthetic examples: ${duplicateNames.join(", ")}. Review before approval.`));
    }
  } else card.append(makeElement("p", "", `Report: ${item.fields.details || "No extra details supplied."}`));

  const audit = makeElement("details", "review-audit");
  const auditSummary = makeElement("summary", "", `Preview activity (${item.audit.length})`);
  const auditList = document.createElement("ol");
  for (const event of item.audit) auditList.append(makeElement("li", "", `${event.action.replaceAll("_", " ")} · ${new Date(event.at).toLocaleString("en-GB")}${event.reason ? ` · ${event.reason}` : ""}`));
  audit.append(auditSummary, auditList);
  card.append(audit);

  const controls = makeElement("div", "feature-fields venue-review-controls");
  const reason = document.createElement("textarea");
  reason.rows = 2;
  reason.maxLength = 500;
  reason.setAttribute("aria-label", "Local demo review reason");
  reason.placeholder = "Reason (required for information request, rejection or report closure)";
  controls.append(reason);
  const addressCheck = document.createElement("input"); addressCheck.type = "checkbox";
  const tableCheck = document.createElement("input"); tableCheck.type = "checkbox";
  if (item.kind === "suggestion" && ["pending", "possible_duplicate", "information_requested"].includes(item.status)) {
    controls.append(checkLabel(addressCheck, "I checked the address"), checkLabel(tableCheck, "I checked playable-table availability"));
    addReviewButton(controls, "Preview: request more information", () => applyReview(item.id, "request_information", { reason: reason.value }));
    addReviewButton(controls, "Preview: mark details checked", () => applyReview(item.id, "verify_details", { addressChecked: addressCheck.checked, tableAvailabilityChecked: tableCheck.checked }));
  }
  if (item.kind === "suggestion" && item.status === "verified") {
    addReviewButton(controls, "Preview: approve (not public)", () => applyReview(item.id, "approve_preview", {}));
  }
  if (item.kind === "report" && item.status === "pending") {
    addReviewButton(controls, "Preview: close report", () => applyReview(item.id, "close_report", { reason: reason.value }));
  }
  if (!["rejected", "approved_in_preview", "closed_in_preview"].includes(item.status)) {
    addReviewButton(controls, "Preview: reject", () => applyReview(item.id, "reject", { reason: reason.value }));
  }
  card.append(controls);
  return card;
}

function checkLabel(input, text) {
  const label = makeElement("label", "feature-check");
  label.append(input, makeElement("span", "", text));
  return label;
}

function addReviewButton(container, label, action) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "button button-quiet";
  button.textContent = label;
  button.addEventListener("click", action);
  container.append(button);
}

function applyReview(id, action, options) {
  const index = queue.findIndex((item) => item.id === id);
  if (index < 0) return;
  try {
    queue[index] = reviewLocalVenueQueueItem(queue[index], action, options);
    suggestionStatus.textContent = "Local review simulation updated. No account, directory, server or public listing was changed.";
    renderQueue();
  } catch (error) {
    suggestionStatus.textContent = `${error.message} No data was sent or saved.`;
  }
}

function createVenueCard(venue) {
  const card = makeElement("article", "venue-card");
  const heading = makeElement("h3", "", venue.name);
  const tag = makeElement("span", "status-pill", "Synthetic example");
  const location = makeElement("p", "", `${venue.town} · ${venue.postcode}`);
  const address = makeElement("p", "", "Example address not supplied");
  const type = makeElement("p", "", venue.type);
  const table = makeElement("p", "", `${venue.tableType} · ${venue.tables.length} example table(s) · ${venue.tables.join(", ")}`);
  const verification = makeElement("p", "", "Opening details, address, facilities and table inventory are not verified.");
  const badges = makeElement("div", "venue-badges");
  for (const facility of venue.facilities) badges.append(makeElement("span", "", facility));
  const directions = document.createElement("button"); directions.type = "button"; directions.disabled = true; directions.textContent = "Directions unavailable for synthetic record";
  const report = document.createElement("details"); report.className = "venue-report-demo";
  const reportSummary = makeElement("summary", "", "Report an example listing");
  const reportForm = document.createElement("form"); reportForm.noValidate = true;
  const category = document.createElement("select"); category.setAttribute("aria-label", "Report category");
  for (const [value, label] of [["incorrect_details", "Details are incorrect"], ["venue_closed", "Venue may be closed"], ["missing_tables", "Pool tables may be missing"]]) {
    const option = document.createElement("option"); option.value = value; option.textContent = label; category.append(option);
  }
  const details = document.createElement("textarea"); details.maxLength = 500; details.rows = 2; details.setAttribute("aria-label", "Optional report detail"); details.placeholder = "Optional; do not enter personal or sensitive information";
  const submit = document.createElement("button"); submit.type = "submit"; submit.className = "button button-quiet"; submit.textContent = "Add local report preview";
  reportForm.append(category, details, submit);
  reportForm.addEventListener("submit", (event) => {
    event.preventDefault();
    const item = createLocalVenueReportPreview({ id: `preview-report-${nextReportNumber++}`, venueId: venue.id, category: category.value, details: details.value });
    queue.push(item);
    suggestionStatus.textContent = "Report added to this page's local review simulation only; nothing was sent or saved.";
    details.value = "";
    renderQueue();
  });
  report.append(reportSummary, reportForm);
  card.append(heading, tag, location, address, type, table, verification, badges, directions, report);
  return card;
}

function render() {
  const matches = filterSyntheticVenues(SYNTHETIC_VENUES, {
    query: search.value, type: typeSelect.value, tableType: tableTypeSelect.value, facility: facilitySelect.value
  });
  list.replaceChildren(...matches.map(createVenueCard));
  list.hidden = selectedView !== "list";
  mapView.hidden = selectedView !== "map";
  resultsStatus.textContent = `${matches.length} synthetic example venue${matches.length === 1 ? "" : "s"} match the current filters. None are verified or navigable.`;
  if (!matches.length && selectedView === "list") list.append(makeElement("p", "venue-card", "No synthetic examples match those filters."));
}

for (const control of [search, typeSelect, tableTypeSelect, facilitySelect]) control.addEventListener("input", render);
for (const control of [typeSelect, tableTypeSelect, facilitySelect]) control.addEventListener("change", render);
document.querySelectorAll("[data-view]").forEach((button) => button.addEventListener("click", () => {
  selectedView = button.dataset.view;
  document.querySelectorAll("[data-view]").forEach((item) => item.setAttribute("aria-pressed", String(item === button)));
  render();
}));
render();
renderQueue();

suggestionForm.addEventListener("submit", (event) => {
  event.preventDefault();
  const data = new FormData(suggestionForm);
  const input = {
    name: data.get("name"), town: data.get("town"), address: data.get("address"), postcode: data.get("postcode"),
    phone: "", website: data.get("sourceUrl"), tableType: "unknown", tableCount: "",
    notes: data.get("notes"), confirmed: data.get("privacyConfirm") === "on"
  };
  const validation = validateVenueSuggestion(input);
  if (!validation.valid) {
    const message = validation.reason === "table-count" ? "Table count must be a whole number from 1 to 100."
      : validation.reason === "website-scheme" ? "If supplied, the venue website must begin with http:// or https://."
        : validation.reason === "preview-confirmation" ? "Confirm the local-preview notice before validating."
          : "Complete the required venue fields within their limits.";
    suggestionStatus.textContent = `${message} No information was sent.`;
    return;
  }
  const duplicateMatchIds = findPossibleVenueDuplicates(input, SYNTHETIC_VENUES);
  const created = createLocalVenueSuggestionPreview(input, {
    id: `preview-suggestion-${nextSuggestionNumber++}`, duplicateMatchIds
  });
  if (!created.valid) {
    suggestionStatus.textContent = "The preview could not validate this suggestion. No information was sent.";
    return;
  }
  queue.push(created.item);
  suggestionForm.reset();
  suggestionStatus.textContent = "Added to this page's local review simulation only. It was not sent, saved or published.";
  renderQueue();
});

suggestionForm.addEventListener("reset", () => {
  suggestionStatus.textContent = "Form cleared. No data was saved.";
});
}
