import { buildStandingsLeaderboards, buildStandingsTableModel, standingsEndpoint } from "./public-data-views.mjs";

const FORMATS = Object.freeze([
  ["team_league", "Team League"],
  ["singles_league", "Singles League"],
  ["doubles_league", "Doubles League"]
]);

function addOption(document, select, value, label) {
  const option = document.createElement("option");
  option.value = value;
  option.textContent = label;
  select.append(option);
}

function clearOptions(document, select, placeholder) {
  select.replaceChildren();
  addOption(document, select, "", placeholder);
}

function renderStandingsTable(document, container, model, leagueName, seasonName) {
  container.replaceChildren();
  if (!model.available) return;
  const wrapper = document.createElement("div");
  wrapper.className = "standings-table-scroll";
  wrapper.setAttribute("role", "region");
  wrapper.setAttribute("aria-label", `${model.title} standings table`);
  wrapper.tabIndex = 0;
  const table = document.createElement("table");
  table.className = "standings-table";
  const caption = document.createElement("caption");
  caption.textContent = `${leagueName} · ${seasonName} · ${model.title}`;
  table.append(caption);
  const headers = ["Pos", model.title === "Team League" ? "Team" : "Player / pair", "Pld", "W", "D", "L", "For", "Against", "Diff", "Pts"];
  const thead = document.createElement("thead");
  const headerRow = document.createElement("tr");
  headers.forEach((label) => {
    const cell = document.createElement("th");
    cell.scope = "col";
    cell.textContent = label;
    headerRow.append(cell);
  });
  thead.append(headerRow);
  const tbody = document.createElement("tbody");
  model.rows.forEach((row) => {
    const tr = document.createElement("tr");
    const values = [row.position, row.name, row.matchesPlayed, row.matchesWon, row.matchesDrawn,
      row.matchesLost, row.framesWon, row.framesLost, row.frameDifference, row.points];
    values.forEach((value, index) => {
      const cell = document.createElement(index === 1 ? "th" : "td");
      if (index === 1) cell.scope = "row";
      cell.textContent = String(value);
      tr.append(cell);
    });
    tbody.append(tr);
  });
  table.append(thead, tbody);
  wrapper.append(table);
  container.append(wrapper);
}

function renderMatchList(document, container, matches) {
  container.replaceChildren();
  if (!matches.length) {
    container.append(document.createElement("p"));
    container.lastChild.textContent = "No published matches are available for this selection.";
    return;
  }
  matches.forEach((match) => {
    const item = document.createElement("article");
    item.className = "league-match-card";
    const title = document.createElement("h3");
    title.textContent = `${match.homeTeamName || match.homeSideName || "Home side"} v ${match.awayTeamName || match.awaySideName || "Away side"}`;
    const meta = document.createElement("p");
    const date = match.scheduledAt && Number.isFinite(Date.parse(match.scheduledAt))
      ? new Intl.DateTimeFormat("en-GB", { dateStyle: "medium", timeStyle: "short" }).format(new Date(match.scheduledAt))
      : "Date to be confirmed";
    meta.textContent = `${date} · ${String(match.status || "scheduled").replaceAll("_", " ")}`;
    item.append(title, meta);
    if (match.status === "completed") {
      const score = document.createElement("p");
      score.className = "league-match-score";
      score.textContent = `${match.homeScore} — ${match.awayScore}`;
      item.append(score);
    }
    const link = document.createElement("a");
    link.href = `match.html?id=${encodeURIComponent(match.id)}`;
    link.textContent = "Open Match Centre ↗";
    item.append(link);
    container.append(item);
  });
}

function renderLeaderboards(document, container, model, format, { leagueId, seasonId }) {
  container.replaceChildren();
  const cards = buildStandingsLeaderboards(model, format);
  cards.forEach((card) => {
    const article = document.createElement("article");
    article.className = "standings-leaderboard-card";
    const title = document.createElement("h3");
    title.textContent = card.title;
    const explanation = document.createElement("p");
    explanation.textContent = card.available
      ? card.reason
      : `${card.reason} This ranking is not presented as official.`;
    article.append(title, explanation);
    if (card.available) {
      const list = document.createElement("ol");
      card.rows.slice(0, 3).forEach((row) => {
        const item = document.createElement("li");
        const metric = card.key === "topPlayers" ? `Position ${row.position}`
          : card.key === "topFrameDifference" ? `Frame difference ${row.frameDifference}`
            : card.key === "mostFramesWon" ? `${row.framesWon} frames for`
              : `${row.framesLost} frames against`;
        item.textContent = `${row.name} · ${metric}`;
        list.append(item);
      });
      article.append(list);
      const all = document.createElement("a");
      const query = new URLSearchParams({ league: leagueId, season: seasonId, format, leaderboard: card.key });
      all.href = `standings.html?${query}`;
      all.textContent = "View all";
      article.append(all);
    } else {
      const unavailable = document.createElement("span");
      unavailable.className = "standings-leaderboard-unavailable";
      unavailable.textContent = "Ranking unavailable";
      unavailable.setAttribute("aria-disabled", "true");
      article.append(unavailable);
    }
    container.append(article);
  });
}

export function initialiseStandingsPage({ document, api, root }) {
  const leagueSelect = root.querySelector("[data-standings-league]");
  const seasonSelect = root.querySelector("[data-standings-season]");
  const formatSelect = root.querySelector("[data-standings-format]");
  const status = root.querySelector("[data-standings-status]");
  const resultPanel = root.querySelector("[data-standings-result]");
  const empty = root.querySelector("[data-standings-empty]");
  const tableContainer = root.querySelector("[data-standings-table]");
  const selectionHeading = root.querySelector("[data-standings-selection-heading]");
  const fixturesList = root.querySelector("[data-fixtures-list]");
  const resultsList = root.querySelector("[data-results-list]");
  const fixturesStatus = root.querySelector("[data-fixtures-status]");
  const resultsStatus = root.querySelector("[data-results-status]");
  const teamsList = root.querySelector("[data-standings-teams]");
  const leaderboards = root.querySelector("[data-standings-leaderboards]");
  const tabs = Array.from(root.querySelectorAll("[data-standings-tab]"));
  const panels = Array.from(root.querySelectorAll("[data-standings-panel]"));
  let seasonRows = [];
  let requestVersion = 0;
  let currentModel = null;
  let matchListLoadKey = "";

  const setStatus = (message, state = "success") => {
    status.dataset.state = state;
    status.textContent = message;
  };
  const resetTable = () => {
    tableContainer.replaceChildren();
    resultPanel.hidden = true;
    empty.hidden = true;
  };

  function showTab(key, focus = false) {
    tabs.forEach((tab) => {
      const selected = tab.dataset.standingsTab === key;
      tab.setAttribute("aria-selected", String(selected));
      tab.tabIndex = selected ? 0 : -1;
    });
    panels.forEach((panel) => { panel.hidden = panel.dataset.standingsPanel !== key; });
    const selectedTab = tabs.find((tab) => tab.dataset.standingsTab === key);
    if (focus) selectedTab?.focus();
    if (key === "fixtures" || key === "results") loadLeagueMatches(key);
    if (key === "teams") renderTeamDirectory();
    if (key === "stats") renderSelectedLeaderboards();
  }

  async function loadLeagueMatches(kind) {
    if (!leagueSelect.value || !seasonSelect.value || !formatSelect.value) {
      (kind === "fixtures" ? fixturesStatus : resultsStatus).textContent = "Choose a published league, season and format first.";
      return;
    }
    const key = `${kind}:${leagueSelect.value}:${seasonSelect.value}:${formatSelect.value}`;
    if (matchListLoadKey === key) return;
    const statusTarget = kind === "fixtures" ? fixturesStatus : resultsStatus;
    const listTarget = kind === "fixtures" ? fixturesList : resultsList;
    statusTarget.dataset.state = "pending";
    statusTarget.textContent = `Loading published ${kind}…`;
    try {
      const query = new URLSearchParams({ leagueId: leagueSelect.value, seasonId: seasonSelect.value, type: formatSelect.value });
      if (kind === "results") query.set("status", "completed");
      const { response, payload } = await api.request(`/api/matches?${query}`, { cache: "no-store" });
      if (!response.ok) throw new Error(payload.error || `Published ${kind} could not be loaded.`);
      const matches = (Array.isArray(payload.matches) ? payload.matches : [])
        .filter((match) => match?.isOfficial === true && match.type === formatSelect.value)
        .filter((match) => kind === "results" ? match.status === "completed" : match.status !== "completed");
      renderMatchList(document, listTarget, matches);
      statusTarget.dataset.state = "success";
      statusTarget.textContent = `${matches.length} published ${kind} shown.`;
      matchListLoadKey = key;
    } catch (error) {
      statusTarget.dataset.state = "error";
      statusTarget.textContent = error instanceof TypeError ? "The match service is unavailable." : error.message;
    }
  }

  function renderTeamDirectory() {
    teamsList.replaceChildren();
    if (!currentModel?.available) {
      teamsList.textContent = "Choose a published table to view its entries.";
      return;
    }
    if (formatSelect.value !== "team_league") {
      teamsList.textContent = "This is a player/pair standings format, not a Team League directory.";
      return;
    }
    const note = document.createElement("p");
    note.className = "statistics-explainer";
    note.textContent = "Team names come from the published historical standings. Dedicated team profile pages are not yet available.";
    teamsList.append(note);
    const list = document.createElement("ul");
    currentModel.rows.forEach((row) => {
      const item = document.createElement("li");
      item.textContent = `${row.position}. ${row.name}`;
      list.append(item);
    });
    teamsList.append(list);
  }

  function renderSelectedLeaderboards() {
    if (!currentModel?.available || !leagueSelect.value || !seasonSelect.value || !formatSelect.value) {
      leaderboards.replaceChildren();
      leaderboards.textContent = "Choose a published table to view available standings-derived statistics.";
      return;
    }
    renderLeaderboards(document, leaderboards, currentModel, formatSelect.value,
      { leagueId: leagueSelect.value, seasonId: seasonSelect.value });
  }

  async function loadLeagues() {
    setStatus("Loading public leagues…", "pending");
    const { response, payload } = await api.request("/api/leagues", { cache: "no-store" });
    if (!response.ok) throw new Error(payload.error || "Public leagues could not be loaded.");
    const leagues = Array.isArray(payload.leagues) ? payload.leagues : [];
    leagues.forEach((league) => addOption(document, leagueSelect, league.id, league.name));
    leagueSelect.disabled = leagues.length === 0;
    if (!leagues.length) {
      setStatus("No public leagues are available yet.");
      return;
    }
    const requestedLeague = new URLSearchParams(window.location.search).get("league");
    if (requestedLeague && leagues.some((league) => league.id === requestedLeague)) {
      leagueSelect.value = requestedLeague;
      await loadSeasons(requestedLeague);
    } else {
      setStatus("Choose a public league, season and format to view its published table.");
    }
  }

  async function loadSeasons(leagueId) {
    const version = ++requestVersion;
    clearOptions(document, seasonSelect, "Choose a season");
    clearOptions(document, formatSelect, "Choose a format");
    seasonSelect.disabled = true;
    formatSelect.disabled = true;
    resetTable();
    currentModel = null;
    matchListLoadKey = "";
    selectionHeading.hidden = true;
    if (!leagueId) {
      setStatus("Choose a public league to continue.");
      return;
    }
    setStatus("Loading published competition seasons…", "pending");
    const { response, payload } = await api.request(`/api/leagues/${encodeURIComponent(leagueId)}/competition`, { cache: "no-store" });
    if (version !== requestVersion) return;
    if (!response.ok) throw new Error(payload.error || "Competition seasons could not be loaded.");
    const competition = payload.competition;
    if (!competition || !Array.isArray(competition.seasons)) throw new Error("The public competition response is incomplete.");
    seasonRows = competition.seasons.filter((season) => season && season.status !== "draft");
    seasonRows.forEach((season) => addOption(document, seasonSelect, season.id, season.name));
    seasonSelect.disabled = seasonRows.length === 0;
    if (!seasonRows.length) {
      setStatus("This public league has no published seasons yet.");
      return;
    }
    const requestedSeason = new URLSearchParams(window.location.search).get("season");
    if (requestedSeason && seasonRows.some((season) => season.id === requestedSeason)) {
      seasonSelect.value = requestedSeason;
      loadFormats();
      const requestedFormat = new URLSearchParams(window.location.search).get("format");
      if (FORMATS.some(([value]) => value === requestedFormat)) {
        formatSelect.value = requestedFormat;
        await loadTable();
        return;
      }
    }
    setStatus("Choose a season and format. Only tables explicitly published by the organiser are shown.");
  }

  function loadFormats() {
    requestVersion += 1;
    clearOptions(document, formatSelect, "Choose a format");
    FORMATS.forEach(([value, label]) => addOption(document, formatSelect, value, label));
    formatSelect.disabled = !seasonSelect.value;
    resetTable();
    setStatus("Choose a format to check for an official published table.");
  }

  async function loadTable() {
    const version = ++requestVersion;
    resetTable();
    if (!leagueSelect.value || !seasonSelect.value || !formatSelect.value) {
      setStatus("Choose a public league, season and format.");
      return;
    }
    const season = seasonRows.find((item) => item.id === seasonSelect.value);
    const league = leagueSelect.options[leagueSelect.selectedIndex];
    setStatus("Checking the official published table…", "pending");
    const endpoint = standingsEndpoint(leagueSelect.value, seasonSelect.value, formatSelect.value);
    const { response, payload } = await api.request(endpoint, { cache: "no-store" });
    if (version !== requestVersion) return;
    if (response.status === 404) {
      resultPanel.hidden = false;
      empty.hidden = false;
      setStatus("No official table has been published for this selection yet.");
      return;
    }
    if (!response.ok) throw new Error(payload.error || "The published standings could not be loaded.");
    const model = buildStandingsTableModel(payload.standings, formatSelect.value);
    currentModel = model;
    selectionHeading.hidden = false;
    selectionHeading.textContent = `${league?.textContent || "League"} · ${season.name} · ${model.title} · Version ${payload.standings.rulesVersion}`;
    resultPanel.hidden = false;
    if (!model.available) {
      empty.hidden = false;
      setStatus("The table is temporarily unavailable while its official results are reconciled.", "error");
      return;
    }
    const requestedRank = new URLSearchParams(window.location.search).get("leaderboard");
    const requestedCard = requestedRank && buildStandingsLeaderboards(model, formatSelect.value).find((card) => card.key === requestedRank && card.available);
    const displayModel = requestedCard ? { ...model, rows: requestedCard.rows, title: `${model.title} · ${requestedCard.title}` } : model;
    renderStandingsTable(document, tableContainer, displayModel, league?.textContent || "League", season.name);
    setStatus(`${model.rows.length} published ${model.rows.length === 1 ? "entry" : "entries"} shown.`);
  }

  leagueSelect.addEventListener("change", () => loadSeasons(leagueSelect.value).catch((error) => setStatus(error.message, "error")));
  seasonSelect.addEventListener("change", loadFormats);
  formatSelect.addEventListener("change", () => loadTable().catch((error) => setStatus(error.message, "error")));
  tabs.forEach((tab, index) => {
    tab.addEventListener("click", () => showTab(tab.dataset.standingsTab));
    tab.addEventListener("keydown", (event) => {
      let next = index;
      if (event.key === "ArrowRight") next = (index + 1) % tabs.length;
      else if (event.key === "ArrowLeft") next = (index + tabs.length - 1) % tabs.length;
      else if (event.key === "Home") next = 0;
      else if (event.key === "End") next = tabs.length - 1;
      else return;
      event.preventDefault();
      showTab(tabs[next].dataset.standingsTab, true);
    });
  });
  loadLeagues().catch((error) => setStatus(error.message, "error"));
}

if (typeof document !== "undefined") {
  const root = document.querySelector("[data-standings-page]");
  if (root) {
    const start = () => initialiseStandingsPage({ document, api: window.BreakDishApi, root });
    if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start, { once: true });
    else start();
  }
}
