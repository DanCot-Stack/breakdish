import { buildPlayerStatisticsModel, PERSONAL_STATISTICS_ENDPOINT } from "./public-data-views.mjs";
import { requestedPlayerStatisticsTab } from "./singles-match-journey.mjs";
import { installMatchResultNotifications } from "./match-result-notifications.mjs";

function makeElement(document, tag, className, text) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
}

function renderMetrics(document, container, metrics) {
  const grid = makeElement(document, "dl", "statistics-metric-grid");
  metrics.forEach(({ label, value }) => {
    const item = makeElement(document, "div", "statistics-metric");
    item.append(makeElement(document, "dt", "", label), makeElement(document, "dd", "", value));
    grid.append(item);
  });
  container.replaceChildren(grid);
}

function renderBreakdown(document, container, rows, identityKeys, heading) {
  container.replaceChildren();
  if (!rows.length) {
    container.append(makeElement(document, "p", "statistics-empty", "No verified results are available in this section yet."));
    return;
  }
  rows.forEach((row) => {
    const article = makeElement(document, "article", "statistics-breakdown-card");
    const title = identityKeys.map((key) => row[key]).filter(Boolean).join(" · ");
    const metrics = makeElement(document, "div", "statistics-breakdown-metrics");
    article.append(makeElement(document, "h4", "", title || heading), metrics);
    renderMetrics(document, metrics, row.metrics);
    container.append(article);
  });
}

export function renderPlayerStatistics(document, root, statistics) {
  const model = buildPlayerStatisticsModel(statistics);
  renderMetrics(document, root.querySelector("[data-competitive-summary]"), model.competitive);
  renderMetrics(document, root.querySelector("[data-casual-singles-summary]"), model.casualSingles);
  const formats = root.querySelector("[data-format-statistics]");
  formats.replaceChildren();
  model.formats.forEach((format) => {
    const article = makeElement(document, "article", "statistics-format-card");
    article.append(makeElement(document, "h3", "", format.label));
    renderMetrics(document, article, format.metrics);
    formats.append(article);
  });
  renderBreakdown(document, root.querySelector("[data-team-contributions]"), model.teamContributions,
    ["teamName", "leagueName", "seasonName"], "Team contribution");
  renderBreakdown(document, root.querySelector("[data-team-overall]"), model.teamOverallResults,
    ["teamName", "leagueName", "seasonName"], "Team overall result");
  renderBreakdown(document, root.querySelector("[data-doubles-partnerships]"), model.doublesPartnerships,
    ["partnerName", "leagueName", "seasonName"], "Doubles partnership");
  renderBreakdown(document, root.querySelector("[data-competitive-head-to-head]"), model.competitiveHeadToHead,
    ["opponentName"], "Competitive Singles opponent");
  renderBreakdown(document, root.querySelector("[data-competitive-doubles-head-to-head]"), model.competitiveDoublesHeadToHead,
    ["opponentName"], "Competitive Doubles partnership");
  renderBreakdown(document, root.querySelector("[data-practice-head-to-head]"), model.practiceHeadToHead,
    ["opponentName"], "Practice opponent");
  renderMetrics(document, root.querySelector("[data-practice-summary]"), model.practice);
  const tournament = model.formats.find((format) => format.key === "tournament_flyer");
  renderMetrics(document, root.querySelector("[data-tournament-summary]"), tournament?.metrics || []);
  renderMetrics(document, root.querySelector("[data-provisional-flyer-summary]"), model.provisionalFlyer);
  renderBreakdown(document, root.querySelector("[data-achievement-summary]"), model.achievements,
    ["category"], "Achievement totals");
  const notes = root.querySelector("[data-statistics-notes]");
  notes.replaceChildren(...model.capabilityNotes.map((message) => makeElement(document, "li", "", message)));
}

function displayName(profile) {
  return String(profile?.displayName || "Player").trim().slice(0, 80) || "Player";
}

function renderPlayerIdentity(document, root, profile) {
  const name = displayName(profile);
  root.querySelector("[data-player-name]").textContent = name;
  const initials = name.split(/\s+/u).filter(Boolean).slice(0, 2).map((part) => part[0]).join("").toUpperCase();
  root.querySelector("[data-player-avatar]").textContent = initials || "BD";
  root.querySelector("[data-player-id]").textContent = "Registered player · account identity kept private";
  const teams = Array.isArray(profile?.currentTeams) ? profile.currentTeams : [];
  const teamText = teams.length
    ? teams.map((team) => [team.teamName, team.divisionName, team.leagueName, team.seasonName]
      .filter(Boolean).join(" · "))
      .join(" | ")
    : "No current team registration is listed.";
  root.querySelector("[data-player-teams]").textContent = teamText;
  const biography = root.querySelector("[data-player-biography]");
  const biographyText = typeof profile?.biography === "string" ? profile.biography.trim().slice(0, 500) : "";
  biography.hidden = !biographyText;
  biography.textContent = biographyText ? `About · ${biographyText}` : "";
  const location = root.querySelector("[data-player-location]");
  const locationText = typeof profile?.location === "string" ? profile.location.trim().slice(0, 120) : "";
  location.hidden = !locationText;
  location.textContent = locationText ? `Saved location · ${locationText} (private to you)` : "";

  const photo = root.querySelector("[data-player-photo]");
  const avatar = root.querySelector("[data-player-avatar]");
  let imageUrl = null;
  try {
    const candidate = new URL(profile?.profileImageUrl || "", document.location.href);
    if (candidate.origin === document.location.origin && candidate.pathname.startsWith("/assets/players/") &&
        !candidate.search && !candidate.hash) imageUrl = candidate.href;
  } catch { /* Keep the first-party initials fallback for an absent or unsafe image URL. */ }
  if (imageUrl) {
    photo.src = imageUrl;
    photo.hidden = false;
    avatar.hidden = true;
    photo.addEventListener("error", () => { photo.hidden = true; avatar.hidden = false; }, { once: true });
  }
}

export function bindPlayerInfoForm({ document, root, api, profile, location }) {
  const form = root.querySelector("[data-player-info-form]");
  const status = root.querySelector("[data-player-info-status]");
  if (!form || !status) return;
  form.elements.displayName.value = String(profile?.displayName || "");
  form.elements.location.value = String(profile?.location || "");
  form.elements.biography.value = String(profile?.biography || "");

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!form.reportValidity()) return;
    const button = form.querySelector("[type='submit']");
    if (button) button.disabled = true;
    status.hidden = false;
    status.dataset.state = "pending";
    status.textContent = "Saving your Player Info…";
    try {
      const { response, payload } = await api.request("/api/me/profile", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          displayName: form.elements.displayName.value,
          location: form.elements.location.value,
          biography: form.elements.biography.value
        })
      });
      if (response.status === 401) {
        location.replace(`login.html?next=${encodeURIComponent("player-statistics.html?tab=info")}`);
        return;
      }
      if (!response.ok || !payload?.profile) {
        status.dataset.state = "error";
        status.textContent = "Your Player Info could not be saved. Check the details and try again.";
        return;
      }
      form.elements.displayName.value = String(payload.profile.displayName || "");
      form.elements.location.value = String(payload.profile.location || "");
      form.elements.biography.value = String(payload.profile.biography || "");
      renderPlayerIdentity(document, root, payload.profile);
      status.dataset.state = "success";
      status.textContent = "Your Player Info has been saved.";
    } catch (error) {
      status.dataset.state = "error";
      status.textContent = error instanceof TypeError || error?.breakDishActionOutcomeUnknown === true
        ? "We couldn't confirm whether your changes were saved. Check Player Info before submitting again."
        : "Your Player Info could not be saved. Check the details and try again.";
    } finally {
      if (button) button.disabled = false;
    }
  });
}

export function isPublicPlayerProfileRequest(search = "") {
  return new URLSearchParams(String(search || "")).has("playerId");
}

export function isLocalPlayerProfileStaticReview({ search = "", hostname = "", marker = "" } = {}) {
  return marker === "player-profile" && ["localhost", "127.0.0.1", "[::1]"].includes(hostname) &&
    new URLSearchParams(String(search || "")).get("static-review") === "1";
}

export function selectUpcomingFixtures(matches, now = Date.now(), limit = 5) {
  if (!Array.isArray(matches) || !Number.isFinite(now) || !Number.isSafeInteger(limit) || limit < 1) return [];
  return matches
    .filter((match) => match?.isOfficial === true &&
      ["team_league", "singles_league", "doubles_league", "tournament_flyer"].includes(match.type) &&
      match.status === "scheduled" && typeof match.scheduledAt === "string" &&
      Number.isFinite(Date.parse(match.scheduledAt)) && Date.parse(match.scheduledAt) >= now)
    .sort((left, right) => Date.parse(left.scheduledAt) - Date.parse(right.scheduledAt))
    .slice(0, limit);
}

function renderUpcomingFixtures(document, container, matches, now = Date.now()) {
  container.replaceChildren();
  const fixtures = selectUpcomingFixtures(matches, now);
  if (!fixtures.length) {
    container.append(makeElement(document, "p", "statistics-empty", "No upcoming fixtures are listed for your registered account."));
    return fixtures.length;
  }
  fixtures.forEach((match) => {
    const card = makeElement(document, "article", "player-history-card");
    const details = makeElement(document, "div");
    const label = MATCH_LABELS[match.type] || "Fixture";
    details.append(makeElement(document, "h3", "", `${label} · ${matchContextName(match, "Scheduled match")}`));
    details.append(makeElement(document, "p", "", `${match.homeSideName || match.homeTeamName || "Side one"} v ${match.awaySideName || match.awayTeamName || "Side two"}`));
    details.append(makeElement(document, "p", "", new Intl.DateTimeFormat("en-GB", {
      dateStyle: "medium", timeStyle: "short", timeZone: "Europe/London"
    }).format(new Date(match.scheduledAt))));
    const open = makeElement(document, "a", "text-link", "Open Match Centre ↗");
    open.href = `match.html?id=${encodeURIComponent(match.id)}`;
    open.setAttribute("aria-label", `Open permission-checked details for ${label}`);
    card.append(details, open);
    container.append(card);
  });
  return fixtures.length;
}

export async function requestProfileLogout({ api, button, status, location }) {
  if (!api?.request || !button || !status || !location?.assign) return false;
  button.disabled = true;
  status.hidden = false;
  status.dataset.state = "pending";
  status.textContent = "Signing out…";
  try {
    const { response } = await api.request("/api/auth/sign-out", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}"
    });
    if (!response.ok) throw new Error("logout-failed");
    status.dataset.state = "success";
    status.textContent = "You have been signed out.";
    location.assign("login.html?signed-out=1");
    return true;
  } catch {
    status.dataset.state = "error";
    status.textContent = "We couldn't confirm sign-out. Check your session before using account features.";
    button.disabled = false;
    return false;
  }
}

const MATCH_LABELS = Object.freeze({
  team_league: "Team League", singles_league: "Singles League", doubles_league: "Doubles League",
  tournament_flyer: "Tournament / Flyer", practice: "Practice Match", money_match: "Money Match",
  casual_singles: "Casual Singles · private guest match"
});

export function matchHistoryStatusLabel(match) {
  if (match?.type !== "tournament_flyer") return String(match?.status || "scheduled").replaceAll("_", " ");
  return ({
    scheduled: "Scheduled",
    in_progress: "Provisional · match in progress",
    awaiting_confirmation: "Provisional · awaiting Event Admin confirmation",
    disputed: "Provisional · under dispute",
    completed: "Event Admin confirmed",
    cancelled: "Cancelled"
  }[match.status] || "Event status unavailable");
}

export function matchContextName(match, fallback = "Match record") {
  if (match?.type === "tournament_flyer") {
    return match.eventName || match.leagueName || match.seasonName || fallback;
  }
  return match?.leagueName || match?.seasonName || fallback;
}

export function shouldDisplayHistoryScore(match) {
  if (["completed", "awaiting_confirmation", "disputed"].includes(match?.status)) return true;
  if (match?.status !== "cancelled") return false;
  const home = Number(match.homeScore);
  const away = Number(match.awayScore);
  return Number.isSafeInteger(home) && home >= 0 && Number.isSafeInteger(away) && away >= 0 && (home > 0 || away > 0);
}

function renderHistory(document, container, matches) {
  container.replaceChildren();
  if (!matches.length) {
    container.append(makeElement(document, "p", "statistics-empty", "No eligible matches are available in this history yet."));
    return;
  }
  matches.forEach((match) => {
    const card = makeElement(document, "article", "player-history-card");
    const details = makeElement(document, "div");
    const label = MATCH_LABELS[match.type] || "Match";
    const opponentNames = match.type === "team_league"
      ? [match.homeTeamName || match.homeSideName || "Home team", match.awayTeamName || match.awaySideName || "Away team"]
      : [match.homeSideName || "Side one", match.awaySideName || "Side two"];
    const title = makeElement(document, "h3", "", `${label} · ${matchContextName(match)}`);
    details.append(title);
    details.append(makeElement(document, "p", "", `${opponentNames[0]} v ${opponentNames[1]}`));
    const dateValue = match.completedAt || match.scheduledAt || match.startedAt;
    const dateText = dateValue && Number.isFinite(Date.parse(dateValue))
      ? new Intl.DateTimeFormat("en-GB", { dateStyle: "medium", timeStyle: "short" }).format(new Date(dateValue))
      : "Date not recorded";
    details.append(makeElement(document, "p", "", `${dateText} · ${matchHistoryStatusLabel(match)}`));
    card.append(details);
    if (shouldDisplayHistoryScore(match)) {
      card.append(makeElement(document, "p", "player-history-score", `${match.homeScore} — ${match.awayScore}`));
    }
    const open = makeElement(document, "a", "text-link", "Open Match Centre details ↗");
    open.href = `match.html?id=${encodeURIComponent(match.id)}`;
    open.setAttribute("aria-label", `Open permission-checked Match Centre details for ${label}`);
    card.append(open);
    container.append(card);
  });
}

export function playerAccountTabUrl(location, tab) {
  if (!location || typeof tab !== "string") return null;
  const path = typeof location.pathname === "string" && location.pathname
    ? location.pathname : "player-statistics.html";
  const params = new URLSearchParams(String(location.search || ""));
  params.set("tab", tab);
  const query = params.toString();
  return `${path}${query ? `?${query}` : ""}${String(location.hash || "")}`;
}

export function bindProfileTabs({ document, root, onSelect = () => {}, location = globalThis.window?.location,
  history = globalThis.window?.history, windowObject = globalThis.window, initialTab } = {}) {
  const tabs = Array.from(root.querySelectorAll("[data-player-tab]"));
  const panels = Array.from(root.querySelectorAll("[data-player-panel]"));
  const select = (tab, { focus = false, updateAddress = true, notify = true } = {}) => {
    const key = tab.dataset.playerTab;
    tabs.forEach((item) => {
      const selected = item === tab;
      item.setAttribute("aria-selected", String(selected));
      item.tabIndex = selected ? 0 : -1;
    });
    panels.forEach((panel) => { panel.hidden = panel.dataset.playerPanel !== key; });
    if (focus) tab.focus();
    if (updateAddress && history?.pushState && location) {
      const nextUrl = playerAccountTabUrl(location, key);
      const currentUrl = `${location.pathname || "player-statistics.html"}${location.search || ""}${location.hash || ""}`;
      if (nextUrl && nextUrl !== currentUrl) {
        try { history.pushState({ breakDishPlayerAccountTab: key }, "", nextUrl); }
        catch { /* Tab selection remains usable if this browser disallows same-document history updates. */ }
      }
    }
    if (notify) onSelect(key);
  };
  tabs.forEach((tab, index) => {
    tab.addEventListener("click", () => select(tab));
    tab.addEventListener("keydown", (event) => {
      let next = index;
      if (event.key === "ArrowRight") next = (index + 1) % tabs.length;
      else if (event.key === "ArrowLeft") next = (index + tabs.length - 1) % tabs.length;
      else if (event.key === "Home") next = 0;
      else if (event.key === "End") next = tabs.length - 1;
      else return;
      event.preventDefault();
      select(tabs[next], { focus: true });
    });
  });
  const selectFromAddress = () => {
    const requested = initialTab || requestedPlayerStatisticsTab(location?.search || "");
    const tab = tabs.find((item) => item.dataset.playerTab === requested) ||
      tabs.find((item) => item.dataset.playerTab === "overview");
    if (tab) select(tab, { updateAddress: false });
  };
  const onPopState = () => {
    const requested = requestedPlayerStatisticsTab(location?.search || "");
    const tab = tabs.find((item) => item.dataset.playerTab === requested) ||
      tabs.find((item) => item.dataset.playerTab === "overview");
    if (tab) select(tab, { updateAddress: false });
  };
  windowObject?.addEventListener?.("popstate", onPopState);
  selectFromAddress();
}

export { PERSONAL_STATISTICS_ENDPOINT };

export function buildPersonalHistoryUrl({ page = 1, pageSize = 20, type = null, from = "", to = "" } = {}) {
  const query = new URLSearchParams({ page: String(page), pageSize: String(pageSize) });
  if (type) query.set("type", type);
  if (from) query.set("from", from);
  if (to) query.set("to", to);
  return `/api/me/matches?${query}`;
}

export function isOrderedHistoryDateRange(from, to) {
  return !from || !to || from <= to;
}

export async function initialisePlayerStatistics({ document, api, root, location = globalThis.window?.location }) {
  const status = root.querySelector("[data-statistics-status]");
  const content = root.querySelector("[data-statistics-content]");
  const login = root.querySelector("[data-statistics-login]");

  if (isLocalPlayerProfileStaticReview({
    search: location?.search,
    hostname: location?.hostname,
    marker: document.body?.dataset?.breakdishLocalStaticPreview
  })) {
    const banner = root.querySelector("[data-profile-static-preview-banner]");
    banner.hidden = false;
    banner.dataset.state = "preview";
    banner.textContent = "LOCAL VISUAL REVIEW ONLY — tabs can be previewed; account data is not loaded and forms or links outside this page are unavailable.";
    status.hidden = true;
    login.hidden = true;
    content.hidden = false;
    const previewControls = root.querySelector("[data-player-owner-controls]");
    const previewNotifications = root.querySelector("[data-match-notifications]");
    if (previewNotifications) previewNotifications.hidden = true;
    previewControls.hidden = false;
    previewControls.setAttribute("aria-label", "Owner controls shown for visual review only; unavailable.");
    for (const action of previewControls.querySelectorAll("a, button")) {
      if (action.tagName?.toLowerCase() === "a") {
        const inertLabel = document.createElement("span");
        inertLabel.className = action.className;
        inertLabel.textContent = action.textContent;
        inertLabel.setAttribute("aria-disabled", "true");
        action.replaceWith(inertLabel);
      } else {
        action.disabled = true;
        action.setAttribute("aria-disabled", "true");
      }
    }
    root.querySelector("[data-player-name]").textContent = "Player Profile Preview";
    root.querySelector("[data-player-id]").textContent = "No account identity loaded";
    root.querySelector("[data-player-teams]").textContent = "League and team data is not loaded in this visual review.";
    root.querySelector("[data-player-biography]").hidden = true;
    root.querySelector("[data-player-location]").hidden = true;
    const emptyStates = [
      ["[data-competitive-summary]", "Competitive statistics are not loaded in this visual review."],
      ["[data-casual-singles-summary]", "Casual Singles statistics are not loaded in this visual review."],
      ["[data-practice-summary]", "Practice statistics are not loaded in this visual review."],
      ["[data-format-statistics]", "Competition breakdowns are not loaded in this visual review."],
      ["[data-team-contributions]", "Team records are not loaded in this visual review."],
      ["[data-team-overall]", "Team results are not loaded in this visual review."],
      ["[data-doubles-partnerships]", "Partnership records are not loaded in this visual review."],
      ["[data-competitive-doubles-head-to-head]", "Competitive Doubles head-to-head records are not loaded in this visual review."],
      ["[data-practice-head-to-head]", "Practice opponent data is not loaded in this visual review."],
      ["[data-upcoming-fixtures]", "Upcoming fixtures are not loaded in this visual review."],
      ["[data-history-list]", "Match history is not loaded in this visual review."],
      ["[data-flyer-history]", "Flyer match history is not loaded in this visual review."],
      ["[data-practice-history]", "Practice history is not loaded in this visual review."]
    ];
    for (const [selector, message] of emptyStates) {
      const target = root.querySelector(selector);
      target.replaceChildren(makeElement(document, "p", "statistics-empty", message));
    }
    for (const form of root.querySelectorAll("form")) {
      for (const control of form.querySelectorAll("input, textarea, select, button")) control.disabled = true;
      form.addEventListener("submit", (event) => event.preventDefault());
    }
    for (const link of document.querySelectorAll?.("a[href]") || []) {
      const href = link.getAttribute("href") || "";
      if (!href || href.startsWith("#")) continue;
      const inertLabel = document.createElement("span");
      inertLabel.className = link.className;
      inertLabel.textContent = link.textContent;
      inertLabel.setAttribute("aria-disabled", "true");
      link.replaceWith(inertLabel);
    }
    const previewInfoForm = root.querySelector("[data-player-info-form]");
    const previewInfoStatus = previewInfoForm?.querySelector("[data-player-info-status]");
    if (previewInfoStatus) previewInfoStatus.textContent = "Player Info controls are unavailable in this visual preview; no account details were loaded.";
    root.querySelector("[data-history-status]").textContent = "No records loaded in this visual review.";
    root.querySelector("[data-practice-history-status]").textContent = "No records loaded in this visual review.";
    root.querySelector("[data-flyer-history-status]").textContent = "No event records loaded in this visual review.";
    root.querySelector("[data-upcoming-status]").textContent = "No fixture data loaded in this visual review.";
    root.querySelector("[data-statistics-notes]").replaceChildren(
      makeElement(document, "li", "", "All data areas are shown as empty placeholders; no illustrative player data is used.")
    );
    bindProfileTabs({ document, root, location, onSelect() {} });
    return { mode: "local-static-review", apiRequests: 0 };
  }

  const historyStatus = root.querySelector("[data-history-status]");
  const historyList = root.querySelector("[data-history-list]");
  const practiceHistory = root.querySelector("[data-practice-history]");
  const historyFormat = root.querySelector("[data-player-history-format]");
  const historyFilter = root.querySelector("[data-history-filter]");
  const practiceFilter = root.querySelector("[data-practice-filter]");
  const historyPageLabel = root.querySelector("[data-history-page]");
  const previousButton = root.querySelector("[data-history-previous]");
  const nextButton = root.querySelector("[data-history-next]");
  const practiceStatus = root.querySelector("[data-practice-history-status]");
  const practicePageLabel = root.querySelector("[data-practice-page]");
  const practicePrevious = root.querySelector("[data-practice-previous]");
  const practiceNext = root.querySelector("[data-practice-next]");
  const upcomingStatus = root.querySelector("[data-upcoming-status]");
  const upcomingFixtures = root.querySelector("[data-upcoming-fixtures]");
  const logoutButton = root.querySelector("[data-profile-logout]");
  const logoutStatus = root.querySelector("[data-profile-logout-status]");
  const historyState = { page: 1, hasMore: false, version: 0, from: "", to: "" };
  const practiceState = { page: 1, hasMore: false, version: 0, from: "", to: "" };

  if (isPublicPlayerProfileRequest(globalThis.window?.location?.search || "")) {
    status.dataset.state = "unavailable";
    status.textContent = "Public player profiles are not available yet. No other player's profile data was requested.";
    login.hidden = true;
    return;
  }

  logoutButton?.addEventListener("click", () => requestProfileLogout({
    api, button: logoutButton, status: logoutStatus, location: globalThis.window?.location
  }));

  async function loadHistory({ type = historyFormat.value || null, target = historyList,
    statusTarget = historyStatus, pageState = target === practiceHistory ? practiceState : historyState } = {}) {
    const version = ++pageState.version;
    const pageSize = 20;
    statusTarget.dataset.state = "pending";
    statusTarget.textContent = "Loading your match history…";
    try {
      const historyUrl = buildPersonalHistoryUrl({
        page: pageState.page, pageSize, type, from: pageState.from, to: pageState.to
      });
      const { response, payload } = await api.request(historyUrl, { cache: "no-store" });
      if (version !== pageState.version) return;
      if (!response.ok) throw new Error(payload.error || "Your match history could not be loaded.");
      const history = payload.history;
      if (!history || !Array.isArray(history.matches)) throw new Error("The match-history response is incomplete.");
      renderHistory(document, target, history.matches);
      pageState.hasMore = history.hasMore === true;
      const isPractice = target === practiceHistory;
      const pageLabel = isPractice ? practicePageLabel : historyPageLabel;
      const prev = isPractice ? practicePrevious : previousButton;
      const next = isPractice ? practiceNext : nextButton;
      pageLabel.textContent = `Page ${history.page} · ${history.total} matches`;
      prev.disabled = history.page <= 1;
      next.disabled = !pageState.hasMore;
      statusTarget.dataset.state = "success";
      statusTarget.textContent = history.matches.length ? "Your eligible, non-test match records are shown." : "No matches are available for this selection.";
    } catch (error) {
      if (version !== pageState.version) return;
      statusTarget.dataset.state = "error";
      statusTarget.textContent = error instanceof TypeError ? "The match-history service is unavailable." : error.message;
    }
  }

  function bindDateFilter(form, state, load) {
    const fromInput = form.querySelector("input[type='date']:first-of-type");
    const toInput = form.querySelector("input[type='date']:last-of-type");
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      const validRange = isOrderedHistoryDateRange(fromInput.value, toInput.value);
      toInput.setCustomValidity(validRange ? "" : "The end date must be the same as or later than the start date.");
      if (!form.reportValidity()) return;
      state.from = fromInput.value;
      state.to = toInput.value;
      state.page = 1;
      load();
    });
  }

  bindDateFilter(historyFilter, historyState, () => loadHistory({ pageState: historyState }));
  bindDateFilter(practiceFilter, practiceState,
    () => loadHistory({ type: "practice", target: practiceHistory, statusTarget: practiceStatus, pageState: practiceState }));
  historyFormat.addEventListener("change", () => { historyState.page = 1; loadHistory(); });
  previousButton.addEventListener("click", () => { if (historyState.page > 1) { historyState.page--; loadHistory(); } });
  nextButton.addEventListener("click", () => { if (historyState.hasMore) { historyState.page++; loadHistory(); } });
  practicePrevious.addEventListener("click", () => {
    if (practiceState.page > 1) { practiceState.page--; loadHistory({ type: "practice", target: practiceHistory, statusTarget: practiceStatus }); }
  });
  practiceNext.addEventListener("click", () => {
    if (practiceState.hasMore) { practiceState.page++; loadHistory({ type: "practice", target: practiceHistory, statusTarget: practiceStatus }); }
  });
  bindProfileTabs({ document, root, location, onSelect: (key) => {
    if (key === "history") {
      historyFormat.value = "competitive";
      historyState.page = 1;
      loadHistory({ type: "competitive", pageState: historyState });
    }
    if (key === "practice") loadHistory({ type: "practice", target: practiceHistory, statusTarget: practiceStatus });
    if (key === "events") {
      const flyerStatus = root.querySelector("[data-flyer-history-status]");
      const flyerHistory = root.querySelector("[data-flyer-history]");
      if (flyerStatus && flyerHistory) {
        loadHistory({ type: "tournament_flyer", target: flyerHistory, statusTarget: flyerStatus, pageState: historyState });
      }
    }
  } });
  status.dataset.state = "pending";
  status.textContent = "Loading your private statistics…";
  try {
    const [profileResult, statisticsResult] = await Promise.all([
      api.request("/api/me/profile", { cache: "no-store" }),
      api.request(PERSONAL_STATISTICS_ENDPOINT, { cache: "no-store" })
    ]);
    if (profileResult.response.status === 401 || statisticsResult.response.status === 401) {
      status.textContent = "Sign in to view statistics for your own registered player account.";
      login.hidden = false;
      return;
    }
    if (!profileResult.response.ok) throw new Error(profileResult.payload.error || "Your player profile could not be loaded.");
    if (!statisticsResult.response.ok) throw new Error(statisticsResult.payload.error || "Your statistics could not be loaded.");
    const statisticsData = statisticsResult.payload.statistics;
    renderPlayerIdentity(document, root, profileResult.payload.profile);
    bindPlayerInfoForm({ document, root, api, profile: profileResult.payload.profile, location });
    renderPlayerStatistics(document, root, statisticsData);
    installMatchResultNotifications({ document, root, api });
    root.querySelector("[data-player-owner-controls]").hidden = false;
    content.hidden = false;
    status.hidden = true;
    status.textContent = "Your own statistics are shown below. Practice is kept separate from competitive totals.";
    status.dataset.state = "success";
    upcomingStatus.dataset.state = "pending";
    upcomingStatus.textContent = "Loading your upcoming fixtures…";
    try {
      const { response, payload } = await api.request(buildPersonalHistoryUrl({ page: 1, pageSize: 50 }), { cache: "no-store" });
      if (!response.ok || !payload.history || !Array.isArray(payload.history.matches)) throw new Error("fixtures-unavailable");
      const count = renderUpcomingFixtures(document, upcomingFixtures, payload.history.matches);
      upcomingStatus.dataset.state = "success";
      upcomingStatus.textContent = count ? "Upcoming fixtures from your own authenticated match records." : "No upcoming fixtures are listed for your registered account.";
    } catch {
      upcomingStatus.dataset.state = "unavailable";
      upcomingStatus.textContent = "Upcoming fixtures are temporarily unavailable.";
      upcomingFixtures.replaceChildren();
    }
  } catch (error) {
    status.textContent = error instanceof TypeError
      ? "The statistics service is unavailable. Please try again later."
      : error.message;
    status.dataset.state = "error";
  }
}

if (typeof document !== "undefined") {
  const root = document.querySelector("[data-player-statistics-page]");
  if (root) {
    const start = () => initialisePlayerStatistics({ document, api: window.BreakDishApi, root });
    if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start, { once: true });
    else start();
  }
}
