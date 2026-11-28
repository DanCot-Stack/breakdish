import { installSoftTestErrorReporting } from "./soft-test-error-reporting.mjs";

const API_PATH = "/api/platform/super-admin";
// The normal page has no marker, so the UI remains disabled. The guarded local
// browser controller injects this exact marker into the Registered Players
// document only for its verified disposable migration-018 session; API
// authorization remains independent and mandatory.
const PROFILE_EDIT_UI_ENABLED = false;
const guardedProfileEditorPreview = document.documentElement.dataset.breakdishProfileEditorMode ===
  "guarded-disposable-super-admin-test";
const profileEditUiEnabled = PROFILE_EDIT_UI_ENABLED || guardedProfileEditorPreview;

function apiBaseUrl() {
  if (["localhost", "127.0.0.1"].includes(window.location.hostname)) return "http://127.0.0.1:3001";
  const configured = document.querySelector('meta[name="breakdish-api-url"]')?.content.trim();
  if (configured) return configured.replace(/\/$/u, "");
  throw new Error("The BREAK DISH API URL has not been configured for this website.");
}

installSoftTestErrorReporting({
  documentRef: document,
  windowRef: window,
  fetchImpl: window.fetch.bind(window),
  getApiBaseUrl: apiBaseUrl,
  handledErrors: window.__breakDishHandledApiErrors || new WeakSet()
});

async function getJson(path, options = {}) {
  const method = typeof options.method === "string" ? options.method : "GET";
  let response;
  try {
    response = await fetch(`${apiBaseUrl()}${path}`, {
      ...options,
      credentials: "include",
      cache: "no-store",
      headers: { accept: "application/json", ...(options.headers || {}) }
    });
  } catch (error) {
    void window.BreakDishSoftTestErrorReporter?.reportApiFailure({ path, method, networkFailure: true, error });
    throw error;
  }
  if (!response.ok) void window.BreakDishSoftTestErrorReporter?.reportApiFailure({ path, method, status: response.status });
  const payload = await response.json().catch(() => ({}));
  return { response, payload };
}

function accessMessage(status) {
  if (status === 401) return "Sign in with the BREAK DISH Super Admin account to view this page.";
  if (status === 403) return "Access denied. This account does not have the required Super Admin role.";
  if (status === 429) return "Too many requests. Please wait a moment before trying again.";
  return "The protected platform data is temporarily unavailable. Please try again shortly.";
}

function setMessage(element, message, state = "info") {
  if (!element) return;
  element.textContent = message;
  element.dataset.state = state;
}

function setAccessIndicator(status = "verified") {
  const label = document.querySelector("#admin-access-label");
  if (!label) return;
  label.textContent = status === "verified" ? "Super Admin · server verified"
    : status === 401 ? "Sign in required"
      : status === 403 ? "Access denied" : "Authorization unavailable";
}

async function loadDashboard() {
  const message = document.querySelector("#dashboard-message");
  try {
    const { response, payload } = await getJson(`${API_PATH}/dashboard`);
    if (!response.ok) {
      setAccessIndicator(response.status);
      setMessage(message, accessMessage(response.status), "error");
      return;
    }
    setAccessIndicator();
    const summary = payload.summary || {};
    for (const [selector, key] of [
      ["#account-count", "accountCount"],
      ["#profile-count", "profileCount"],
      ["#unlinked-count", "accountsWithoutProfiles"]
    ]) {
      const element = document.querySelector(selector);
      const value = Number(summary[key]);
      if (element) element.textContent = Number.isSafeInteger(value) && value >= 0 ? value.toLocaleString("en-GB") : "Unavailable";
    }
    setMessage(message, "Account totals loaded from the authorized read-only database view.", "success");
  } catch {
    setAccessIndicator("unavailable");
    setMessage(message, "The protected platform data is temporarily unavailable. Please try again shortly.", "error");
  }
}

async function loadTestErrorReports() {
  const status = document.querySelector("[data-test-errors-status]");
  const list = document.querySelector("[data-test-error-reports]");
  if (!status || !list) return;
  status.textContent = "Loading recent soft-test reports…";
  list.replaceChildren();
  try {
    const { response, payload } = await getJson(`${API_PATH}/test-errors`);
    if (!response.ok) {
      status.textContent = accessMessage(response.status);
      return;
    }
    const reports = Array.isArray(payload.reports) ? payload.reports : [];
    if (reports.length === 0) {
      status.textContent = "No reports are currently retained by this API process. This does not establish that no errors occurred.";
      return;
    }
    for (const report of reports) {
      if (!report || typeof report.reference !== "string" || typeof report.reportedAt !== "string") continue;
      const item = document.createElement("li");
      item.className = "error-report-item";
      const heading = document.createElement("strong");
      heading.textContent = `${report.workflow || "page"} · ${report.status || "unreviewed"}`;
      const reference = document.createElement("code");
      reference.textContent = report.reference;
      const description = document.createElement("p");
      description.textContent = typeof report.description === "string" ? report.description : "A test error was reported.";
      const outcome = document.createElement("span");
      outcome.textContent = `Action outcome: ${report.outcome || "unknown"}`;
      const time = document.createElement("time");
      const date = new Date(report.reportedAt);
      if (!Number.isNaN(date.valueOf())) {
        time.dateTime = date.toISOString();
        time.textContent = new Intl.DateTimeFormat("en-GB", { dateStyle: "medium", timeStyle: "short" }).format(date);
      } else time.textContent = "Time unavailable";
      item.append(heading, reference, description, outcome, time);
      list.append(item);
    }
    status.textContent = `${list.children.length} unreviewed report${list.children.length === 1 ? "" : "s"} retained in this API process.`;
  } catch {
    status.textContent = "Report access is temporarily unavailable. No reports are shown as cleared.";
  }
}

const refreshTestErrors = document.querySelector("[data-refresh-test-errors]");
if (refreshTestErrors) refreshTestErrors.addEventListener("click", () => void loadTestErrorReports());

function createCell(value, className) {
  const cell = document.createElement("td");
  if (className) cell.className = className;
  cell.textContent = value;
  return cell;
}

function createUnavailableAction(label) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "mini-button subtle";
  button.disabled = true;
  button.textContent = label;
  button.setAttribute("aria-label", `${label}; unavailable in read-only phase`);
  return button;
}

function profileRequestMessage(status) {
  if (status === 401) return "Your Super Admin session has expired. Sign in again to continue.";
  if (status === 403) return "Access denied. The server did not authorize this profile request.";
  if (status === 404) return "This player profile is no longer available.";
  if (status === 429) return "Too many requests. Wait a moment before trying again.";
  if (status === 503) return "Local profile editing is still disabled pending separate owner activation.";
  return "The profile could not be loaded or saved. No success was reported.";
}

function validProfileTargetId(value) {
  return typeof value === "string" && value.trim().length > 0 && value.length <= 128
    && !/[\u0000-\u001f\u007f]/u.test(value);
}

async function openProfileEditor(player, refreshList) {
  if (!profileEditUiEnabled || !validProfileTargetId(player?.playerId)) return;
  const template = document.querySelector("#super-admin-profile-edit-template");
  const dialog = template?.content?.firstElementChild?.cloneNode(true);
  if (!dialog) return;
  const form = dialog.querySelector("[data-profile-edit-form]");
  const status = dialog.querySelector("[data-profile-edit-status]");
  const selectedName = dialog.querySelector("[data-selected-player-name]");
  const save = dialog.querySelector("[data-profile-edit-save]");
  const fields = ["displayName", "location", "biography"].map((name) => form.elements.namedItem(name));
  selectedName.textContent = player.displayName || "Selected player";
  dialog.querySelector("[data-profile-edit-close]").addEventListener("click", () => dialog.close());
  dialog.addEventListener("close", () => dialog.remove(), { once: true });
  document.body.append(dialog);
  dialog.showModal();

  const setEditorState = (message, state = "info") => setMessage(status, message, state);
  const enableFields = (enabled) => fields.forEach((field) => { field.disabled = !enabled; });
  enableFields(false);
  save.disabled = true;

  try {
    const { response, payload } = await getJson(
      `${API_PATH}/players/${encodeURIComponent(player.playerId)}/profile`
    );
    if (!response.ok || !payload.profile) {
      setEditorState(profileRequestMessage(response.status), "error");
      return;
    }
    for (const field of fields) field.value = payload.profile[field.name] ?? "";
    enableFields(profileEditUiEnabled);
    save.disabled = !profileEditUiEnabled;
    setEditorState("Review only the display name, location and biography. Saving records an audit event.");
  } catch {
    setEditorState("The profile service is unavailable. No changes were made.", "error");
  }

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!profileEditUiEnabled || !form.reportValidity()) {
      setEditorState("Local profile editing is locked. No changes were sent.", "error");
      return;
    }
    const profile = Object.fromEntries(fields.map((field) => [field.name, field.value.trim() || null]));
    if (!profile.displayName || !window.confirm("Save these approved profile fields? The change will be recorded in the administrative audit.")) return;
    save.disabled = true;
    setEditorState("Saving profile and audit record…");
    try {
      const { response, payload } = await getJson(
        `${API_PATH}/players/${encodeURIComponent(player.playerId)}/profile`,
        { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ profile }) }
      );
      if (!response.ok || !payload.profile) {
        setEditorState(profileRequestMessage(response.status), "error");
        return;
      }
      for (const field of fields) field.value = payload.profile[field.name] ?? "";
      setEditorState("Profile saved. The server confirmed the audited update.", "success");
      await refreshList();
    } catch {
      setEditorState("The profile service is unavailable. The update was not confirmed.", "error");
    } finally {
      save.disabled = !profileEditUiEnabled;
    }
  }, { once: true });
}

function createProfileEditAction(player, refreshList) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "mini-button subtle";
  button.disabled = !profileEditUiEnabled || !validProfileTargetId(player?.playerId);
  button.textContent = "Edit";
  button.setAttribute("aria-label", `Edit permitted profile fields for ${player.displayName || "selected player"}`);
  button.title = "Profile editing requires separate local activation approval";
  button.addEventListener("click", () => { void openProfileEditor(player, refreshList); });
  return button;
}

function renderPlayerRows(players, emptyMessage = "No accounts match this search and profile filter.", refreshList = async () => {}) {
  const tbody = document.querySelector("#player-rows");
  if (!tbody) return;
  tbody.replaceChildren();
  if (!players.length) {
    const row = document.createElement("tr");
    const cell = document.createElement("td");
    cell.colSpan = 5;
    cell.className = "table-state";
    cell.textContent = emptyMessage;
    row.append(cell);
    tbody.append(row);
    return;
  }

  for (const player of players) {
    const row = document.createElement("tr");
    const nameCell = document.createElement("td");
    nameCell.dataset.label = "Name";
    const identity = document.createElement("span");
    identity.className = "player-id";
    const initials = document.createElement("span");
    initials.className = "mini-initials";
    initials.setAttribute("aria-hidden", "true");
    initials.textContent = String(player.displayName || "?").trim().slice(0, 1).toUpperCase();
    const copy = document.createElement("span");
    const displayName = document.createElement("strong");
    displayName.textContent = player.displayName || "Player";
    const accountName = document.createElement("small");
    accountName.textContent = player.accountName && player.accountName !== player.displayName
      ? `Account name: ${player.accountName}`
      : "Account name and player display name";
    copy.append(displayName, accountName);
    identity.append(initials, copy);
    nameCell.append(identity);

    const statusCell = document.createElement("td");
    statusCell.dataset.label = "Status";
    const status = document.createElement("span");
    status.className = player.hasProfile === true ? "status blue" : "status pending";
    status.textContent = player.hasProfile === true ? "Profile linked" : "No profile";
    statusCell.append(status);

    const leagueCell = createCell("Not available", "unavailable-cell");
    leagueCell.dataset.label = "League / Team";
    const joinedCell = createCell("Not available", "unavailable-cell");
    joinedCell.dataset.label = "Join Date";
    const actionsCell = document.createElement("td");
    actionsCell.dataset.label = "Actions";
    const actions = document.createElement("span");
    actions.className = "table-actions";
    actions.append(createUnavailableAction("View"), createProfileEditAction(player, refreshList));
    actionsCell.append(actions);
    row.append(nameCell, statusCell, leagueCell, joinedCell, actionsCell);
    tbody.append(row);
  }
}

function setupPlayers() {
  const form = document.querySelector("#player-filter-form");
  if (!form) return;
  const searchInput = document.querySelector("#player-search");
  const profileFilter = document.querySelector("#profile-filter");
  const message = document.querySelector("#players-message");
  const count = document.querySelector("#result-count");
  const tableMeta = document.querySelector("#table-meta");
  const pageIndicator = document.querySelector("#page-indicator");
  const previous = document.querySelector("#previous-page");
  const next = document.querySelector("#next-page");
  const pageSize = 20;
  let page = 1;
  let total = 0;
  let requestVersion = 0;

  const setProfileFilter = (value) => {
    profileFilter.value = value;
    document.querySelectorAll("[data-profile-state]").forEach((button) => {
      button.setAttribute("aria-pressed", String(button.dataset.profileState === value));
    });
    page = 1;
    void loadPlayers();
  };

  async function loadPlayers() {
    const currentVersion = ++requestVersion;
    const params = new URLSearchParams({
      search: searchInput.value.trim(),
      profileState: profileFilter.value,
      page: String(page),
      pageSize: String(pageSize)
    });
    form.setAttribute("aria-busy", "true");
    setMessage(message, "Loading registered accounts…");
    try {
      const { response, payload } = await getJson(`${API_PATH}/players?${params}`);
      if (currentVersion !== requestVersion) return;
      if (!response.ok) {
        setAccessIndicator(response.status);
        renderPlayerRows([], "Account data is unavailable.");
        total = 0;
        count.textContent = "Account records are not available.";
        tableMeta.textContent = "No account data was returned.";
        pageIndicator.textContent = "—";
        previous.disabled = true;
        next.disabled = true;
        setMessage(message, accessMessage(response.status), "error");
        return;
      }
      const players = Array.isArray(payload.players) ? payload.players : [];
      setAccessIndicator();
      total = Number.isSafeInteger(payload.total) && payload.total >= 0 ? payload.total : 0;
      renderPlayerRows(players, "No accounts match this search and profile filter.", loadPlayers);
      count.textContent = `${total.toLocaleString("en-GB")} account${total === 1 ? "" : "s"} match this view.`;
      const pageCount = Math.max(1, Math.ceil(total / pageSize));
      pageIndicator.textContent = `${page} of ${pageCount}`;
      tableMeta.textContent = total === 0 ? "No matching accounts." : `Showing ${(page - 1) * pageSize + 1}–${Math.min(page * pageSize, total)} of ${total}.`;
      previous.disabled = page <= 1;
      next.disabled = page >= pageCount;
      setMessage(message, "Registered account list loaded from the authorized read-only database view.", "success");
    } catch {
      if (currentVersion !== requestVersion) return;
      setAccessIndicator("unavailable");
      renderPlayerRows([], "Account data is unavailable.");
      total = 0;
      count.textContent = "Account records are not available.";
      tableMeta.textContent = "No account data was returned.";
      pageIndicator.textContent = "—";
      previous.disabled = true;
      next.disabled = true;
      setMessage(message, "The protected player list is temporarily unavailable. Please try again shortly.", "error");
    } finally {
      if (currentVersion === requestVersion) form.setAttribute("aria-busy", "false");
    }
  }

  form.addEventListener("submit", (event) => {
    event.preventDefault();
    page = 1;
    void loadPlayers();
  });
  profileFilter.addEventListener("change", () => setProfileFilter(profileFilter.value));
  document.querySelectorAll("[data-profile-state]").forEach((button) => {
    button.addEventListener("click", () => setProfileFilter(button.dataset.profileState));
  });
  document.querySelector("#clear-filters").addEventListener("click", () => {
    searchInput.value = "";
    setProfileFilter("all");
  });
  previous.addEventListener("click", () => {
    if (page > 1) { page -= 1; void loadPlayers(); }
  });
  next.addEventListener("click", () => {
    if (page * pageSize < total) { page += 1; void loadPlayers(); }
  });
  let debounce;
  searchInput.addEventListener("input", () => {
    window.clearTimeout(debounce);
    debounce = window.setTimeout(() => { page = 1; void loadPlayers(); }, 250);
  });
  void loadPlayers();
}

if (document.body.dataset.superAdminPage === "dashboard") {
  void loadDashboard();
  void loadTestErrorReports();
}
if (document.body.dataset.superAdminPage === "players") setupPlayers();
