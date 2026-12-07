import {
  createSingleFlightFrameSubmitter,
  buildFrameResultPayload,
  formatCurrentFrameElapsedTime,
  formatElapsedMatchTime,
  formatMoneyMatchAmount,
  frameProgressSummary,
  hasCompleteFrameSelections,
  formatRecordedFrameDuration,
  persistedSetScore,
  formatMatchStatisticsShareText,
  authoritativeRecoveryStatusMessage,
  requiredPlayerSlots,
  scoreboardMatchInformation,
  scoreboardVariant,
  sideAchievementCounts,
  scoreboardFullscreenAction,
  toggleScoreboardFullscreen
} from "./match-scoreboard-core.mjs";
import { managedSinglesFixtureUrl, matchListFilters } from "./singles-match-journey.mjs";
import { practiceEmptyState } from "./practice-match-journey.mjs";
import { resolveRulesetReference } from "./rules-library-catalog.mjs";
import { buildProblemReportContextUrl } from "./problem-report-submission.mjs";

const page = document.querySelector("[data-match-page]");
const problemReportLink = page?.querySelector("[data-problem-report-link]");
if (page && new URLSearchParams(window.location.search).get("id")) {
  document.body.classList.add("match-detail-route");
  page.classList.add("has-match-detail", "is-match-detail-loading");
}

const ACHIEVEMENT_ARTWORK = Object.freeze({
  dish: "assets/scoreboard/achievements/02_Dish_Full_Card.png",
  counter_dish: "assets/scoreboard/achievements/03_Counter_Dish_Full_Card.png",
  one_visit_clearance: "assets/scoreboard/achievements/04_One_Visit_Clearance_Full_Card.png"
});
const MUTATING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

if (page) {
  const api = window.BreakDishApi;
  const status = page.querySelector("[data-match-status]");
  if (status) status.tabIndex = -1;
  const recoveryReloadLink = page.querySelector("[data-match-recovery-reload]");
  const list = page.querySelector("[data-match-list]");
  const detail = page.querySelector("[data-match-detail]");
  const title = page.querySelector("[data-match-page-title]");
  const sectionTitle = page.querySelector("[data-match-section-title]");
  const sectionKicker = page.querySelector("[data-match-section-kicker]");
  const intro = page.querySelector("[data-match-intro]");
  const setupPanel = page.querySelector("[data-match-setup]");
  const setupStatus = setupPanel?.querySelector("[data-match-setup-status]");
  const setupLinks = setupPanel?.querySelector("[data-match-setup-links]");
  const singlesJourney = page.querySelector("[data-singles-journey]");
  const practiceJourney = page.querySelector("[data-practice-journey]");
  const practiceLogin = practiceJourney?.querySelector("[data-practice-login]");
  const labels = {
    team_league: "Team League",
    singles_league: "Singles League",
    doubles_league: "Doubles League",
    tournament_flyer: "Tournament/Flyer",
    money_match: "Money Match",
    practice: "Practice Match",
    casual_singles: "Casual Singles"
  };
  function syncScoreboardFullscreenButton() {
    const header = detail?.querySelector(".match-scoreboard-header");
    const button = detail?.querySelector("[data-scoreboard-fullscreen]");
    if (!header || !button) return;
    const active = document.fullscreenElement === header;
    button.textContent = active ? "Exit full screen" : "Full screen";
    button.setAttribute("aria-label", active ? "Exit full-screen scoreboard" : "Show scoreboard full screen");
    button.setAttribute("aria-pressed", active ? "true" : "false");
  }
  document.addEventListener("fullscreenchange", syncScoreboardFullscreenButton);
  let signedIn = false;
  let matchData;
  let filterLeagueId = null;
  let previousMatches = false;
  let typeFilter = null;
  let serverOffsetMs = 0;
  let matchPollTimer = null;
  let matchClockTimer = null;
  let scoringHeartbeatTimer = null;
  let scoringHeartbeatInFlight = false;
  let matchRefreshInFlight = false;
  let matchLoadGeneration = 0;
  let matchRecoveryRefreshRequired = false;
  let mutationPending = false;
  let matchMutationRequiresReload = false;
  let mutationAcceptedWrites = 0;
  let mutationMatchId = null;
  let mutationExpectedRevision = null;
  let lastMutationScrollPosition = null;
  let pendingFormChanges = false;
  let lastRenderedSnapshot = "";
  const startDialog = page.querySelector("[data-start-match-dialog]");
  const startDialogMatchup = startDialog?.querySelector("[data-start-matchup]");
  const startDialogStatus = startDialog?.querySelector("[data-start-match-status]");
  const confirmStartButton = startDialog?.querySelector("[data-confirm-start]");
  const frameResultDialog = page.querySelector("[data-frame-result-dialog]");
  const matchActionDialog = page.querySelector("[data-match-action-dialog]");
  const matchActionTitle = page.querySelector("[data-match-action-title]");
  const matchActionMessage = page.querySelector("[data-match-action-message]");
  const matchActionStatus = page.querySelector("[data-match-action-status]");
  const confirmMatchActionButton = page.querySelector("[data-confirm-match-action]");
  const cancelMatchActionButton = page.querySelector("[data-cancel-match-action]");
  const frameResultWinner = frameResultDialog?.querySelector("[data-frame-result-winner]");
  const frameAchievementSelect = frameResultDialog?.querySelector("[data-frame-achievement]");
  const frameAchievementChoices = Array.from(frameResultDialog?.querySelectorAll("[data-frame-achievement-option]") || []);
  const frameCreditField = frameResultDialog?.querySelector("[data-frame-result-credit-field]");
  const frameCreditSelect = frameResultDialog?.querySelector("[data-frame-result-credit]");
  const frameCreditPrompt = frameResultDialog?.querySelector("[data-frame-result-credit-prompt]");
  const frameResultCapability = frameResultDialog?.querySelector("[data-frame-result-capability]");
  const frameResultStatus = frameResultDialog?.querySelector("[data-frame-result-status]");
  const cancelFrameResultButton = frameResultDialog?.querySelector("[data-cancel-frame-result]");
  const confirmFrameResultButton = frameResultDialog?.querySelector("[data-confirm-frame-result]");
  let pendingFrameResult = null;
  let pendingMatchAction = null;
  let teamSelectionEditingKey = null;

  function textElement(tag, className, text) {
    const element = document.createElement(tag);
    if (className) element.className = className;
    if (text !== undefined) element.textContent = text;
    return element;
  }

  function buildRulesDialog(match) {
    const wrapper = document.createElement("div");
    const button = textElement("button", "button button-quiet match-view-rules", "View Event Rules");
    button.type = "button";
    const dialog = textElement("dialog", "match-start-dialog match-rules-dialog");
    const heading = textElement("h2", "", "Rules for this match");
    heading.id = `match-rules-title-${String(match.id).replace(/[^a-zA-Z0-9_-]/g, "")}`;
    dialog.setAttribute("aria-labelledby", heading.id);
    dialog.append(heading);
    const ruleset = resolveRulesetReference(match.eventRuleset);
    if (ruleset) {
      dialog.append(textElement("p", "", `${ruleset.title} · ${ruleset.versionLabel}`));
      const documentLink = textElement("a", "button button-quiet", "Open current rules document in a new tab");
      documentLink.href = ruleset.documentUrl;
      documentLink.target = "_blank";
      documentLink.rel = "noopener noreferrer";
      dialog.append(documentLink);
    } else {
      dialog.append(textElement("p", "", "No ruleset version is recorded for this match. Browse the Rules Library and confirm the applicable version with the organiser; no default is assumed."));
    }
    const libraryLink = textElement("a", "button button-quiet", "Browse Rules Library");
    libraryLink.href = "rules-library.html";
    dialog.append(libraryLink);
    const closeForm = document.createElement("form");
    closeForm.method = "dialog";
    const closeButton = textElement("button", "button button-gold", "Close");
    closeButton.type = "submit";
    closeForm.append(closeButton);
    dialog.append(closeForm);
    button.addEventListener("click", () => dialog.showModal());
    wrapper.append(button, dialog);
    return wrapper;
  }

  function setStatus(message, state = "pending") {
    status.dataset.state = state;
    status.textContent = message;
    if (recoveryReloadLink) {
      const matchId = matchData?.match?.id || new URLSearchParams(window.location.search).get("id");
      const canReloadAuthoritativeState = (matchMutationRequiresReload || matchRecoveryRefreshRequired) && Boolean(matchId);
      if (canReloadAuthoritativeState) {
        const recoveryUrl = new URL(window.location.href);
        recoveryUrl.searchParams.set("recover", "1");
        recoveryReloadLink.href = `${recoveryUrl.pathname}${recoveryUrl.search}${recoveryUrl.hash}`;
      }
      recoveryReloadLink.hidden = !canReloadAuthoritativeState;
    }
  }

  function formatDate(value) {
    if (!value) return "Date to be confirmed";
    const parsed = new Date(value);
    return Number.isNaN(parsed.valueOf()) ? "Date to be confirmed" : new Intl.DateTimeFormat("en-GB", {
      dateStyle: "medium", timeStyle: "short", timeZone: "Europe/London"
    }).format(parsed);
  }

  async function request(path, options = {}) {
    const method = typeof options.method === "string" ? options.method.toUpperCase() : "GET";
    const isMutation = MUTATING_METHODS.has(method);
    const isCurrentMatchMutation = isMutation && mutationMatchId !== null &&
      path.startsWith(`/api/matches/${encodeURIComponent(mutationMatchId)}/`);
    let requestOptions = options;
    if (isCurrentMatchMutation) {
      if (typeof mutationExpectedRevision !== "string" || !/^(0|[1-9]\d{0,18})$/u.test(mutationExpectedRevision)) {
        throw new Error("The saved match version is unavailable. Reload the authoritative match before changing the scoreboard.");
      }
      let body = {};
      if (options.body !== undefined && options.body !== null && options.body !== "") {
        try { body = JSON.parse(String(options.body)); }
        catch { throw new Error("The scoreboard change could not be prepared safely. No request was sent."); }
      }
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        throw new Error("The scoreboard change could not be prepared safely. No request was sent.");
      }
      const headers = new Headers(options.headers || {});
      headers.set("Content-Type", "application/json");
      requestOptions = { ...options, headers, body: JSON.stringify({ ...body, expectedRevision: mutationExpectedRevision }) };
    }
    let result;
    try {
      result = await api.request(path, requestOptions);
    } catch (error) {
      if (isMutation && error && typeof error === "object" && error.breakDishActionOutcomeUnknown === true) {
        error.matchOutcomeUnknown = true;
      }
      throw error;
    }
    if (!result.response.ok) {
      const error = new Error(result.payload.error || "The match service could not complete that request.");
      if (result.payload.code === "MATCH_REVISION_CONFLICT") error.matchRevisionConflict = true;
      if (isMutation && result.response.status >= 500) error.matchOutcomeUnknown = true;
      throw error;
    }
    if (isCurrentMatchMutation) {
      const nextRevision = result.payload?.match?.revision;
      if (typeof nextRevision !== "string" || !/^(0|[1-9]\d{0,18})$/u.test(nextRevision)) {
        const error = new Error("The update response did not include a verified saved match version. Reload the match before continuing.");
        error.matchOutcomeUnknown = true;
        throw error;
      }
      mutationExpectedRevision = nextRevision;
    }
    if (isMutation && mutationPending) mutationAcceptedWrites += 1;
    return result.payload;
  }

  function bindGuestMatchForms() {
    page.querySelectorAll("[data-guest-match-create]").forEach((form) => {
      const signIn = form.parentElement?.querySelector("[data-guest-match-login]");
      form.hidden = !signedIn;
      if (signIn) signIn.hidden = signedIn;
      form.addEventListener("submit", async (event) => {
        event.preventDefault();
        const status = form.querySelector("[data-guest-match-status]");
        if (form.dataset.outcomeUnknown === "true") return;
        if (!signedIn) {
          if (status) status.textContent = "Sign in before creating a private guest match.";
          return;
        }
        if (!form.reportValidity()) return;
        const guestDisplayName = form.elements.namedItem("guestDisplayName")?.value;
        const raceTo = Number(form.elements.namedItem("raceTo")?.value);
        if (!Number.isInteger(raceTo) || raceTo < 1 || raceTo > 250) {
          if (status) status.textContent = "Choose a Race-to target from 1 to 250 frames.";
          return;
        }
        const submit = form.querySelector('button[type="submit"]');
        let creationAccepted = false;
        if (submit) submit.disabled = true;
        if (status) status.textContent = "Creating your private saved match…";
        try {
          const saved = await request(form.dataset.matchEndpoint, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              guestDisplayName,
              raceTo,
              formatName: `Race to ${raceTo} frames · Singles`,
              framePattern: [{ type: "singles" }]
            })
          });
          const id = saved?.match?.id;
          if (typeof id !== "string") {
            const error = new Error("The match service did not return a usable saved-match reference.");
            error.matchOutcomeUnknown = true;
            throw error;
          }
          creationAccepted = true;
          form.dataset.outcomeUnknown = "true";
          if (submit) submit.textContent = "Match created — opening…";
          window.location.assign(`match.html?id=${encodeURIComponent(id)}`);
        } catch (error) {
          const outcomeUnknown = creationAccepted || error instanceof TypeError || error?.matchOutcomeUnknown === true;
          if (outcomeUnknown) {
            form.dataset.outcomeUnknown = "true";
            if (submit) {
              submit.disabled = true;
              submit.textContent = "Status unknown — do not retry";
            }
            if (status) status.textContent = creationAccepted
              ? "The match was created, but the scoreboard did not open. Do not submit again. Refresh the Match Centre to find the saved match."
              : "The guest match may have been created. Do not submit again until you refresh the Match Centre and confirm its status. If unclear, screenshot the BREAK DISH error notice and contact the owner.";
          } else {
            if (status) status.textContent = error.message || "The match could not be created.";
            if (submit) submit.disabled = false;
          }
        }
      });
    });
  }

  async function loadSession() {
    try {
      const { response } = await api.request("/api/me");
      signedIn = response.ok;
    } catch {
      signedIn = false;
    }
  }

  function setSetupStatus(message, state = "pending") {
    if (!setupStatus) return;
    setupStatus.dataset.state = state;
    setupStatus.textContent = message;
  }

  function showPracticeExperience({ completedOnly = false } = {}) {
    if (singlesJourney) singlesJourney.hidden = true;
    if (practiceJourney) practiceJourney.hidden = false;
    if (setupPanel) setupPanel.hidden = true;
    if (practiceLogin) practiceLogin.hidden = signedIn;
    document.title = completedOnly ? "Practice Results | BREAK DISH" : "Practice Matches | BREAK DISH";
    title.replaceChildren(document.createTextNode("PRACTICE "), document.createElement("br"));
    const titleEmphasis = document.createElement("em");
    titleEmphasis.textContent = completedOnly ? "RESULTS." : "MATCHES.";
    title.append(titleEmphasis);
    sectionTitle.replaceChildren(document.createTextNode(completedOnly ? "COMPLETED " : "PRIVATE "));
    const sectionEmphasis = document.createElement("span");
    sectionEmphasis.textContent = completedOnly ? "PRACTICE RESULTS." : "PRACTICE SESSIONS.";
    sectionTitle.append(sectionEmphasis);
    sectionKicker.textContent = completedOnly ? "PRACTICE HISTORY" : "PRIVATE PRACTICE";
    intro.textContent = "Practice Match records linked to your account. These sessions are private and do not enter competitive totals or tables.";
    const heroDescription = page.querySelector(".match-hero > p");
    if (heroDescription) heroDescription.textContent = "Open an eligible saved Practice Match to continue its real server-authorised scoreboard or review its completed result.";
  }

  async function loadSinglesFixtureSetup() {
    if (!setupPanel || !setupLinks) return;
    setupPanel.hidden = false;
    setupLinks.replaceChildren();
    if (!signedIn) {
      setSetupStatus("Sign in with active league-owner or administrator access to schedule a fixture.", "success");
      const signIn = textElement("a", "button button-quiet", "Sign in");
      signIn.href = "login.html";
      setupLinks.append(signIn);
      return;
    }
    setSetupStatus("Loading leagues you manage…", "pending");
    try {
      const { response, payload } = await api.request("/api/me/managed-leagues", { cache: "no-store" });
      if (!response.ok) throw new Error(payload.error || "Managed leagues could not be loaded.");
      const leagues = Array.isArray(payload.leagues) ? payload.leagues : [];
      if (!leagues.length) {
        setSetupStatus("No leagues with active organizer access were returned for this account.", "success");
        const leaguesLink = textElement("a", "button button-quiet", "Open My Leagues");
        leaguesLink.href = "my-leagues.html";
        setupLinks.append(leaguesLink);
        return;
      }
      for (const league of leagues) {
        const href = managedSinglesFixtureUrl(league.id);
        if (!href) continue;
        const link = textElement("a", "match-journey-managed-link", `Set up Singles in ${league.name || "managed league"} ↗`);
        link.href = href;
        setupLinks.append(link);
      }
      setSetupStatus(setupLinks.childElementCount
        ? "Choose a league to open its authorized fixture setup."
        : "A managed league did not provide a usable identifier. Open My Leagues to continue.", "success");
      if (!setupLinks.childElementCount) {
        const leaguesLink = textElement("a", "button button-quiet", "Open My Leagues");
        leaguesLink.href = "my-leagues.html";
        setupLinks.append(leaguesLink);
      }
    } catch (error) {
      setSetupStatus(error instanceof TypeError
        ? "The league service is unavailable. Your fixture has not been created."
        : error.message, "error");
    }
  }

  function matchLabel(match) {
    if (match.homeTeam || match.awayTeam || match.homeSideName || match.awaySideName) {
      return `${sideName(match, 1)} v ${sideName(match, 2)}`;
    }
    if (match.tournamentName) return match.tournamentName;
    if (match.leagueName) return match.leagueName;
    return labels[match.type] || "BREAK DISH match";
  }

  function sideName(match, side) {
    if (side === 1) return match.homeTeam || match.homeSideName || "Home";
    return match.awayTeam || match.awaySideName || "Away";
  }

  function displayMatchStatus(value) {
    const labels = {
      live: "Live",
      scheduled: "Scheduled",
      in_progress: "Live",
      awaiting_confirmation: "Awaiting confirmation",
      disputed: "Disputed",
      completed: "Completed",
      cancelled: "Cancelled"
    };
    return labels[value] || String(value || "Unknown").replaceAll("_", " ");
  }

  function renderMatchList(matches) {
    list.replaceChildren();
    list.classList.toggle("is-previous-matches", previousMatches);
    if (!matches.length) {
      setStatus(typeFilter === "practice"
        ? practiceEmptyState({ signedIn, completedOnly: previousMatches })
        : previousMatches
        ? "No completed matches are available yet."
        : filterLeagueId
          ? "No fixtures or results have been published for this league yet."
          : typeFilter === "singles_league"
            ? "No published Singles League fixtures are available yet."
            : typeFilter === "casual_singles"
              ? signedIn ? "You have no private Casual Singles guest matches yet." : "Sign in to create and view your private Casual Singles guest matches."
            : "No public matches are listed yet. Match schedules will appear here when organisers publish them.", "success");
      return;
    }
    for (const match of matches) {
      const card = textElement("article", "match-list-card");
      const header = textElement("div", "match-list-card-header");
      header.append(
        textElement("span", "match-category-tag", labels[match.type] || "Match"),
        textElement("span", `match-state-tag is-${match.status}`, previousMatches ? "Final" : match.status.replaceAll("_", " "))
      );
      if (match.testOnly === true) header.append(textElement("strong", "match-test-label", "TEST MATCH — EXCLUDED FROM STATISTICS"));
      const name = textElement("h3", "", matchLabel(match));
      const competition = previousMatches && (match.leagueName || match.tournamentName)
        ? textElement("p", "match-list-meta", [match.leagueName || match.tournamentName, match.divisionName].filter(Boolean).join(" · "))
        : null;
      const date = previousMatches ? (match.completedAt || match.scheduledAt) : match.scheduledAt;
      const meta = textElement("p", "match-list-meta", `${formatDate(date)}${match.venue ? ` · ${match.venue}` : ""}`);
      const score = textElement("p", "match-list-score", `${match.homeScore} — ${match.awayScore}`);
      const link = textElement("a", "button button-gold", previousMatches ? "View Match" : "Open scoreboard");
      link.href = `match.html?id=${encodeURIComponent(match.id)}`;
      card.append(header, name);
      if (competition) card.append(competition);
      card.append(meta, score, link);
      list.append(card);
    }
    setStatus(`${matches.length} ${matches.length === 1 ? "match" : "matches"} listed.`, "success");
  }

  function latestConfirmations(confirmations) {
    const latest = new Map();
    for (const confirmation of confirmations || []) latest.set(Number(confirmation.side), confirmation);
    return latest;
  }

  function actionButton(label, className, ariaLabel, onClick, disabled = false) {
    const control = textElement("button", className, label);
    control.type = "button";
    control.setAttribute("aria-label", ariaLabel);
    control.disabled = disabled;
    control.addEventListener("click", onClick);
    return control;
  }

  function isAutomaticSinglesMatch(match, frame) {
    return frame.type === "singles"
      && ["singles_league", "tournament_flyer", "practice", "money_match", "casual_singles"].includes(match.type);
  }

  function currentFramePlayers(frame, side) {
    return (frame.players || []).filter((player) => Number(player.side) === side)
      .sort((left, right) => Number(left.slot) - Number(right.slot));
  }

  function playerInitials(name) {
    const parts = String(name || "").trim().split(/\s+/u).filter(Boolean);
    return parts.length ? parts.slice(0, 2).map((part) => Array.from(part)[0].toLocaleUpperCase("en-GB")).join("") : "—";
  }

  function appendAchievementArtwork(parent, type, label, className = "score-achievement-event") {
    const item = textElement("span", className);
    const source = ACHIEVEMENT_ARTWORK[type];
    if (source) {
      const image = document.createElement("img");
      image.src = source;
      image.alt = "";
      image.width = 48;
      image.height = 48;
      item.append(image);
    }
    item.append(document.createTextNode(label));
    parent.append(item);
    return item;
  }

  function buildMatchTimerPanel(match, frames = []) {
    const panel = textElement("section", "match-timer-bar");
    panel.setAttribute("aria-labelledby", "match-timer-label");
    const savedSetScore = persistedSetScore(match);
    panel.dataset.hasSetScores = savedSetScore ? "true" : "false";
    if (savedSetScore) {
      panel.append(buildSetScorePanel(match, 1, savedSetScore.home));
    }
    const timerMain = textElement("div", "match-timer-main");
    const elapsed = formatElapsedMatchTime(match, Date.now(), serverOffsetMs);
    const timer = textElement("time", "live-match-timer match-scoreboard-timer", elapsed ||
      (match.status === "scheduled" ? "Not started" : "Not recorded"));
    timer.dataset.matchTimer = "";
    timer.setAttribute("aria-label", elapsed ? `Elapsed match time ${elapsed}`
      : match.status === "scheduled" ? "Match timer. Not started." : "Elapsed match time was not recorded.");
    const frameElapsed = formatCurrentFrameElapsedTime(match, frames, Date.now(), serverOffsetMs);
    const frameTimer = textElement("time", "live-match-timer match-scoreboard-timer", frameElapsed ||
      (match.status === "in_progress" ? "Not recorded" : "Not active"));
    frameTimer.dataset.frameTimer = "";
    frameTimer.setAttribute("aria-label", frameElapsed ? `Elapsed current frame time ${frameElapsed}`
      : match.status === "in_progress" ? "Current frame time was not recorded." : "No active frame timer.");
    const readouts = textElement("div", "match-timer-readouts");
    const matchReadout = textElement("div", "match-timer-readout");
    const label = textElement("span", "match-timer-label", "MATCH TIME");
    label.id = "match-timer-label";
    matchReadout.append(label, timer);
    const frameReadout = textElement("div", "match-timer-readout");
    const frameLabel = textElement("span", "match-timer-label", "FRAME TIME");
    frameLabel.id = "frame-timer-label";
    frameReadout.append(frameLabel, frameTimer);
    readouts.append(matchReadout, frameReadout);
    timerMain.append(readouts);

    const controls = textElement("div", "match-timer-controls");
    const pause = textElement("button", "match-timer-control", "Pause");
    pause.type = "button";
    pause.disabled = true;
    pause.title = "Pause is unavailable because timer state is not persisted.";
    pause.setAttribute("aria-label", "Pause timer unavailable; timer state is not persisted.");
    const reset = textElement("button", "match-timer-control", "Reset");
    reset.type = "button";
    reset.disabled = true;
    reset.title = "Reset is unavailable because timer state is not persisted.";
    reset.setAttribute("aria-label", "Reset timer unavailable; timer state is not persisted.");
    controls.append(pause, reset);
    timerMain.append(controls, textElement("small", "match-timer-note", "Elapsed clocks use saved match and frame timestamps. Pause/reset controls are unavailable."));
    panel.append(timerMain);
    if (savedSetScore) {
      panel.append(buildSetScorePanel(match, 2, savedSetScore.away));
    }
    return panel;
  }

  function buildSetScorePanel(match, side, value) {
    const panel = textElement("span", "match-set-score is-side-" + side);
    panel.setAttribute("aria-label", "Set score for " + sideName(match, side));
    panel.append(
      textElement("span", "match-set-score-label", "SET SCORE"),
      textElement("strong", "match-set-score-number", String(value))
    );
    return panel;
  }

  function buildFrameProgress(match, frames) {
    const progress = textElement("div", "match-frame-progress");
    progress.setAttribute("aria-label", "Persisted match frame progression");
    const summary = frameProgressSummary(match, frames);
    if (summary.label === "Progress unavailable") progress.classList.add("is-unavailable");
    const compactLabel = summary.currentFrameNumber
      ? (summary.totalFrames ? `Frame ${summary.currentFrameNumber} / ${summary.totalFrames}` : `Frame ${summary.currentFrameNumber}`)
      : summary.label;
    progress.append(textElement("strong", "match-frame-progress-label", compactLabel));
    progress.setAttribute("aria-description", summary.label);
    if (summary.totalFrames > 0 && summary.totalFrames <= 15) {
      const pips = textElement("span", "match-frame-progress-pips");
      pips.setAttribute("aria-hidden", "true");
      for (let number = 1; number <= summary.totalFrames; number++) {
        const pip = textElement("span", "match-frame-progress-pip");
        if (summary.completedFrameNumbers.includes(number)) pip.classList.add("is-complete");
        if (summary.currentFrameNumber === number) pip.classList.add("is-current");
        pips.append(pip);
      }
      progress.append(pips);
    }
    return progress;
  }

  function buildCardHeader(match, frames, permissions = {}, onScoreSide, onRetractSide, allowScoreActions = true) {
    const header = textElement("header", "match-scoreboard-header");
    header.dataset.matchFormat = scoreboardVariant(match.type);
    const information = scoreboardMatchInformation(match, frames || []);
    const identity = textElement("div", "match-scoreboard-identity");
    const ballReference = document.createElement("img");
    ballReference.className = "match-uk-ball-reference";
    ballReference.src = "assets/ultimate-pool-pro-reference.png";
    ballReference.alt = "";
    ballReference.width = 900;
    ballReference.height = 900;
    ballReference.loading = "lazy";
    ballReference.decoding = "async";
    const fullscreenButton = textElement("button", "match-scoreboard-fullscreen", "Full screen");
    fullscreenButton.type = "button";
    fullscreenButton.dataset.scoreboardFullscreen = "";
    fullscreenButton.setAttribute("aria-label", "Show scoreboard full screen");
    fullscreenButton.setAttribute("aria-pressed", "false");
    if (!scoreboardFullscreenAction(header, document)) fullscreenButton.hidden = true;
    fullscreenButton.addEventListener("click", async () => {
      try {
        await toggleScoreboardFullscreen(header, document);
      } catch {
        setStatus("Full-screen display could not be opened. Match data was not changed.", "error");
      }
    });
    const labelsRow = textElement("div", "match-scoreboard-labels");
    const context = [
      match.leagueName,
      match.divisionName,
      match.roundNumber ? "Round " + match.roundNumber : "",
      formatDate(match.scheduledAt),
      match.venue
    ].filter(Boolean).join(" · ");
    identity.append(textElement("h1", "match-scoreboard-title", "BREAK DISH MATCH CENTRE"));
    const infoLine = textElement("div", "match-scoreboard-info-line");
    infoLine.setAttribute("aria-label", "Match format and current progress");
    for (const item of [information.gameType, information.raceTo, information.sets, information.frame].filter(Boolean)) {
      infoLine.append(textElement("span", "match-scoreboard-info-item", item));
    }
    labelsRow.append(
      textElement("span", "match-state-tag is-" + (match.status === "live" ? "in_progress" : match.status), displayMatchStatus(match.status))
    );
    identity.append(infoLine, labelsRow);
    if (context) identity.append(textElement("p", "match-list-meta", context));
    const savedAt = match.lastSavedAt ? new Date(match.lastSavedAt) : null;
    if (savedAt && Number.isFinite(savedAt.valueOf())) {
      const savedLabel = textElement("time", "match-list-meta match-save-timestamp", `Last saved ${formatDate(match.lastSavedAt)}`);
      savedLabel.dateTime = savedAt.toISOString();
      identity.append(savedLabel);
    }
    if (match.testOnly === true) {
      identity.append(textElement("strong", "match-test-label", "TEST MATCH — EXCLUDED FROM STATISTICS"));
    }

    const score = textElement("div", "match-score-summary");
    score.setAttribute("aria-label", "Frame score: " + sideName(match, 1) + " " + match.homeScore + " to " + sideName(match, 2) + " " + match.awayScore);
    for (const side of [1, 2]) {
      const team = textElement("section", "match-score-side is-side-" + side);
      team.setAttribute("aria-label", sideName(match, side) + " frame score");
      const canSelectWinner = permissions.canScore === true && match.status === "in_progress"
        && allowScoreActions && typeof onScoreSide === "function";
      const cardContent = textElement(canSelectWinner ? "button" : "div", canSelectWinner
        ? "match-score-card-select" : "match-score-card-readonly");
      if (canSelectWinner) {
        cardContent.type = "button";
        cardContent.setAttribute("aria-label", `Select ${sideName(match, side)} as the frame winner and choose a result`);
        cardContent.addEventListener("click", () => Promise.resolve(onScoreSide(side))
          .catch((error) => setStatus(error.message || "The frame result could not be prepared.", "error")));
      }
      const player = textElement("span", "match-score-player");
      const avatar = textElement("span", "match-player-avatar", playerInitials(sideName(match, side)));
      avatar.setAttribute("aria-hidden", "true");
      const playerName = textElement("span", "match-score-team", sideName(match, side));
      player.append(avatar, playerName);
      const nameArea = textElement(canSelectWinner ? "span" : "div", "match-score-name-area");
      if (information.breakingSide === side) {
        nameArea.classList.add("is-to-break");
        nameArea.append(player, textElement("span", "match-break-label", "TO BREAK"));
      } else {
        nameArea.append(player);
      }
      const frameValue = textElement(canSelectWinner ? "span" : "div", "match-score-primary");
      frameValue.append(
        textElement("strong", "match-score-number", String(side === 1 ? match.homeScore : match.awayScore)),
        textElement("span", "match-score-unit", "FRAMES")
      );
      cardContent.append(nameArea, frameValue);
      team.append(cardContent);
      if (permissions.canScore === true && match.status === "in_progress" && allowScoreActions) {
        const controls = textElement("div", "match-score-actions");
        const correctable = [...(frames || [])].reverse().find((frame) =>
          frame.status === "completed" && frame.outcome === "played" && Number(frame.winnerSide) === side);
        controls.append(actionButton("−", "match-score-control is-correct",
          "Undo the latest played frame awarded to " + sideName(match, side),
          () => onRetractSide?.(side, correctable), !correctable));
        team.append(controls);
      }
      if (permissions.canViewDetails === true && match.publicSummary !== true) {
        const playerTotals = sideAchievementCounts(frames, side);
        const totals = playerTotals.length
          ? playerTotals.map((player) => `${player.name}: Dish ${player.dishes} · Counter Dish ${player.counterDishes}`).join(" · ")
          : "Dish 0 · Counter Dish 0";
        team.append(textElement("small", "match-score-achievement-summary", totals));
      }
      score.append(team);
    }
    const progress = buildFrameProgress(match, frames || []);
    const timer = buildMatchTimerPanel(match, frames || []);

    let completed = null;
    if (match.status === "completed") {
      completed = textElement("section", "match-completed-summary");
      completed.setAttribute("aria-label", "Completed match result");
      completed.append(textElement("strong", "match-completed-label", "FINAL"));
      completed.append(textElement("span", "match-completed-winner", [1, 2].includes(Number(match.winnerSide))
        ? `Winner · ${sideName(match, Number(match.winnerSide))}` : "Winner not recorded"));
      const elapsed = formatElapsedMatchTime(match, Date.now(), serverOffsetMs);
      if (elapsed) completed.append(textElement("span", "match-completed-duration", `Match time · ${elapsed}`));
      const shareText = permissions.canViewDetails === true
        ? formatMatchStatisticsShareText(match, frames || [])
        : null;
      if (shareText) {
        const sendToOpponent = textElement("button", "button button-quiet match-send-to-opponent", "Send to Opponent");
        sendToOpponent.type = "button";
        sendToOpponent.disabled = true;
        sendToOpponent.title = "Checking whether in-platform match notifications are available.";
        sendToOpponent.setAttribute("aria-label", "Send this saved match result to registered opponents");
        const notificationStatus = textElement("small", "match-sharing-unavailable-note",
          "Match notifications are not available yet.");
        const expectedRevision = typeof match.revision === "string" && /^(0|[1-9]\d{0,18})$/u.test(match.revision)
          ? match.revision : null;
        let notificationEnabled = false;
        sendToOpponent.addEventListener("click", async () => {
          if (!notificationEnabled || !expectedRevision || sendToOpponent.disabled) return;
          sendToOpponent.disabled = true;
          notificationStatus.textContent = "Sending the saved result to registered opponent accounts…";
          try {
            const { response, payload } = await api.request(
              `/api/matches/${encodeURIComponent(match.id)}/notifications/opponents`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ expectedRevision })
              }
            );
            if (!response.ok) throw new Error(payload.error || "notification-failed");
            notificationStatus.dataset.state = "success";
            notificationStatus.textContent = payload.newlyCreated === true
              ? "Match statistics were sent to the registered opponent account(s)."
              : "This saved result was already sent to the registered opponent account(s).";
            sendToOpponent.setAttribute("aria-label", "Match result notification sent");
          } catch (error) {
            notificationStatus.dataset.state = "error";
            notificationStatus.textContent = error instanceof TypeError
              ? "We could not confirm delivery. Refresh the match before trying again."
              : (error?.message || "The result could not be sent. Refresh the match before trying again.");
          }
        });
        completed.append(sendToOpponent);
        completed.append(notificationStatus);
        if (expectedRevision) {
          void api.request("/api/me/match-result-notifications/capability", { cache: "no-store" })
            .then(({ response, payload }) => {
              if (!response.ok || payload?.enabled !== true || !completed.isConnected) return;
              notificationEnabled = true;
              sendToOpponent.disabled = false;
              sendToOpponent.title = "Send this confirmed result to registered opponent accounts.";
              notificationStatus.dataset.state = "ready";
              notificationStatus.textContent = "Send the saved result to the registered opponent account(s).";
            })
            .catch(() => {
              notificationStatus.dataset.state = "unavailable";
              notificationStatus.textContent = "Match notifications are not available yet.";
            });
        }

        const share = actionButton("Share Match Summary", "button button-quiet match-share-statistics",
          "Share Match Summary", async () => {
          try {
            if (typeof navigator.share === "function") {
              await navigator.share({ title: "BREAK DISH match statistics", text: shareText });
              setStatus("Match summary shared.", "success");
            } else {
              setStatus("Native sharing is unavailable in this browser. Use Copy Match Statistics instead.", "error");
            }
          } catch (error) {
            if (error?.name !== "AbortError") {
              setStatus("The match summary could not be shared. Match data was not changed.", "error");
            }
          }
        });
        completed.append(share);

        const copy = actionButton("Copy Match Statistics", "button button-quiet match-copy-statistics",
          "Copy Match Statistics", async () => {
            try {
              if (typeof navigator.clipboard?.writeText !== "function") {
                setStatus("Copying is unavailable in this browser. Match data was not changed.", "error");
                return;
              }
              await navigator.clipboard.writeText(shareText);
              setStatus("Match statistics copied.", "success");
            } catch {
              setStatus("Match statistics could not be copied. Match data was not changed.", "error");
            }
          });
        completed.append(copy);
      }
    }

    const wager = match.type === "money_match" ? formatMoneyMatchAmount(match.wagerAmount) : null;
    let amount = null;
    if (wager) {
      amount = textElement("p", "match-money-amount", "Agreed stake · " + wager);
      amount.setAttribute("aria-label", "Agreed Money Match amount " + wager + ". No payment is processed.");
    }
    header.append(identity, ballReference, fullscreenButton);
    if (amount) header.append(amount);
    if (completed) header.append(completed);
    header.append(progress, timer, score);
    return header;
  }

  function buildFrameHistoryTable(match, frames, currentFrame) {
    const history = textElement("section", "score-frame-group is-history");
    history.setAttribute("aria-labelledby", "frame-history-title");
    const heading = textElement("h2", "score-frame-history-title", "Frame History");
    heading.id = "frame-history-title";
    history.append(heading);

    const scroll = textElement("div", "score-frame-history-scroll");
    scroll.tabIndex = 0;
    scroll.setAttribute("aria-label", "Scrollable saved frame history");
    const table = document.createElement("table");
    table.className = "score-frame-history-table";
    table.setAttribute("aria-label", "Saved frame results and running match frame scores");
    const head = document.createElement("thead");
    const headRow = document.createElement("tr");
    for (const label of ["Frame", sideName(match, 1), sideName(match, 2), "Winner", "Duration", "Achievement", "Review"]) {
      const heading = textElement("th", "", label);
      heading.scope = "col";
      headRow.append(heading);
    }
    head.append(headRow);
    table.append(head);
    const body = document.createElement("tbody");
    let homeFrames = 0;
    let awayFrames = 0;
    let rowCount = 0;

    for (const frame of frames) {
      const completed = frame.status === "completed";
      const isCurrent = currentFrame?.number === frame.number;
      if (completed && Number(frame.winnerSide) === 1) homeFrames++;
      if (completed && Number(frame.winnerSide) === 2) awayFrames++;
      if (!completed && !isCurrent) continue;

      const row = document.createElement("tr");
      if (isCurrent) row.classList.add("is-current");
      const frameHeading = textElement("th", "score-frame-history-number", `Frame ${frame.number}`);
      frameHeading.scope = "row";
      row.append(
        frameHeading,
        textElement("td", "", String(homeFrames)),
        textElement("td", "", String(awayFrames)),
        textElement("td", "score-frame-history-winner", completed
          ? [1, 2].includes(Number(frame.winnerSide)) ? `${sideName(match, Number(frame.winnerSide))} won`
            : frame.outcome === "draw" ? "Draw" : "Result pending"
          : "Playing"),
        textElement("td", "score-frame-history-duration", formatRecordedFrameDuration(frame) || "Not recorded")
      );

      const achievement = textElement("td", "score-frame-history-achievement");
      const eventType = frame.event?.type;
      if (eventType) {
        const label = eventType === "counter_dish" ? "Counter Dish"
          : eventType === "one_visit_clearance" ? "One-Visit Clearance" : "Dish";
        appendAchievementArtwork(achievement, eventType, label, "score-achievement-event");
      } else if (completed && frame.outcome === "played") {
        achievement.textContent = "Normal Win";
      } else {
        achievement.textContent = "—";
      }
      row.append(achievement);

      const reviewCell = document.createElement("td");
      if (completed) {
        const review = textElement("details", "score-frame-history-row");
        review.append(textElement("summary", "", "Review"));
        review.addEventListener("toggle", async () => {
          if (!review.open || review.dataset.loaded === "true" || review.dataset.loading === "true") return;
          review.dataset.loading = "true";
          try {
            const view = await buildFrameCard(frame, match, matchData?.permissions || {}, false);
            view.element.classList.add("score-frame-history-detail");
            review.append(view.element);
            review.dataset.loaded = "true";
          } finally {
            delete review.dataset.loading;
          }
        });
        reviewCell.append(review);
      } else {
        reviewCell.textContent = "Current frame";
      }
      row.append(reviewCell);
      body.append(row);
      rowCount++;
    }
    if (!rowCount) {
      const row = document.createElement("tr");
      const empty = textElement("td", "score-frame-history-empty", "No frame results have been recorded yet.");
      empty.colSpan = 7;
      row.append(empty);
      body.append(row);
    }
    table.append(body);
    scroll.append(table);
    history.append(scroll);
    return history;
  }

  let eligiblePlayerCache = new Map();
  async function loadEligiblePlayers(matchId, side) {
    if (!signedIn) return [];
    const key = matchId + ":" + side;
    if (!eligiblePlayerCache.has(key)) {
      eligiblePlayerCache.set(key, request("/api/matches/" + encodeURIComponent(matchId) + "/eligible-players?side=" + side)
        .then((result) => Array.isArray(result.players) ? result.players : [])
        .catch((error) => {
          eligiblePlayerCache.delete(key);
          throw error;
        }));
    }
    return eligiblePlayerCache.get(key);
  }

  function makeSelect(label, options, value = "", placeholderText = "Choose player") {
    const wrapper = textElement("label", "match-field");
    wrapper.append(textElement("span", "", label));
    const select = document.createElement("select");
    select.setAttribute("aria-label", label);
    const placeholder = document.createElement("option");
    placeholder.value = "";
    placeholder.textContent = placeholderText;
    select.append(placeholder);
    options.forEach((option) => {
      const item = document.createElement("option");
      item.value = option.value;
      item.textContent = option.label;
      item.disabled = option.disabled === true;
      select.append(item);
    });
    select.value = value;
    wrapper.append(select);
    return { wrapper, select };
  }

  function setFramePlayers(match, frame, side, players, bye = false) {
    return request("/api/matches/" + encodeURIComponent(match.id) + "/frames/" + frame.number + "/players", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ side, players, bye })
    });
  }

  function frameSelectionMatches(frame, side, values, slots) {
    const saved = currentFramePlayers(frame, side);
    if (saved.some((player) => player.isBye)) {
      return values.length === slots && values.every((value) => value === "__bye__");
    }
    const savedValues = Array.from({ length: slots }, (_, index) =>
      saved.find((player) => Number(player.slot) === index + 1)?.userId || "");
    return values.length === slots && values.every((value, index) => value === savedValues[index]);
  }

  function registrationValuesForFrame(frame, side, eligible, slots) {
    const selected = currentFramePlayers(frame, side);
    return Array.from({ length: slots }, (_, index) => {
      const savedUserId = selected.find((player) => Number(player.slot) === index + 1)?.userId;
      return eligible.find((player) => player.userId === savedUserId)?.registrationId || "";
    });
  }

  async function buildTeamFrameSelection(frame, match) {
    const card = textElement("section", "team-frame-selection");
    card.setAttribute("aria-labelledby", "team-frame-selection-title");
    const title = textElement("h2", "", `Frame ${frame.number} · Team Selection`);
    title.id = "team-frame-selection-title";
    card.append(title);
    card.append(textElement("p", "team-frame-selection-score",
      `${sideName(match, 1)} ${match.homeScore} — ${match.awayScore} ${sideName(match, 2)} · Race to ${match.raceTo}`));
    const context = [match.venue, match.tableName || match.tableNumber ? `Table ${match.tableName || match.tableNumber}` : ""]
      .filter(Boolean).join(" · ");
    if (context) card.append(textElement("p", "match-list-meta", context));
    card.append(textElement("p", "match-read-only-note",
      "Select the registered player or pair for each side. The API checks current team and season eligibility before saving."));

    const slots = requiredPlayerSlots(frame.type);
    const selects = new Map();
    const eligibleBySide = new Map();
    let playerLoadError = "";
    const grid = textElement("div", "score-frame-sides");
    for (const side of [1, 2]) {
      const fieldset = document.createElement("fieldset");
      fieldset.className = "score-frame-side is-side-" + side;
      fieldset.append(textElement("legend", "", sideName(match, side)));
      let eligible = [];
      try {
        eligible = await loadEligiblePlayers(match.id, side);
      } catch (error) {
        playerLoadError ||= error.message;
      }
      eligibleBySide.set(side, eligible);
      const available = new Map(eligible
        .filter((player) => typeof player.registrationId === "string" && player.registrationId)
        .map((player) => [player.registrationId, { value: player.registrationId, label: player.displayName }]));
      const current = currentFramePlayers(frame, side);
      current.forEach((player) => {
        if (!player.userId || eligible.some((candidate) => candidate.userId === player.userId)) return;
        const missing = `__ineligible_${side}_${player.slot}__`;
        available.set(missing, { value: missing, label: `${player.name || "Previously selected player"} (no longer eligible)`, disabled: true });
      });
      const savedValues = registrationValuesForFrame(frame, side, eligible, slots);
      for (let slot = 1; slot <= slots; slot++) {
        const value = savedValues[slot - 1] || [...available.keys()].find((key) => key.startsWith(`__ineligible_${side}_${slot}__`)) || "";
        const field = makeSelect(slots === 1 ? `${sideName(match, side)} player` : `${sideName(match, side)} player ${slot}`,
          [...available.values()], value, eligible.length ? "Choose registered player" : "No eligible players available");
        selects.set(`${side}:${slot}`, field.select);
        fieldset.append(field.wrapper);
      }
      grid.append(fieldset);
    }
    card.append(grid);
    if (playerLoadError) card.append(textElement("p", "match-inline-status is-error", playerLoadError));
    const start = textElement("button", "button button-gold", "Save selections & Start Frame");
    start.type = "button";
    const updateStartAvailability = () => {
      const choices = [1, 2].flatMap((side) => Array.from({ length: slots }, (_, index) => selects.get(`${side}:${index + 1}`)?.value || ""));
      const sideA = choices.slice(0, slots);
      const sideB = choices.slice(slots);
      const complete = slots > 0 && sideA.length === slots && sideB.length === slots
        && sideA.every(Boolean) && sideB.every(Boolean)
        && new Set(sideA).size === slots && new Set(sideB).size === slots
        && [1, 2].every((side) => Array.from({ length: slots }, (_, index) => selects.get(`${side}:${index + 1}`)?.value || "")
          .every((registrationId) => eligibleBySide.get(side)?.some((player) => player.registrationId === registrationId)));
      start.disabled = !complete || Boolean(playerLoadError);
    };
    selects.forEach((select) => select.addEventListener("change", updateStartAvailability));
    updateStartAvailability();
    start.addEventListener("click", () => mutate(async () => {
      for (const side of [1, 2]) {
        const registrationIds = Array.from({ length: slots }, (_, index) => selects.get(`${side}:${index + 1}`)?.value || "");
        const eligible = eligibleBySide.get(side) || [];
        const players = registrationIds.map((registrationId) => eligible.find((player) => player.registrationId === registrationId)?.userId || "");
        if (players.length !== slots || players.some((player) => !player) || new Set(players).size !== slots) {
          throw new Error("Choose eligible registered players for both sides before starting the frame.");
        }
        if (!frameSelectionMatches(frame, side, players, slots)) {
          await setFramePlayers(match, frame, side, players);
        }
      }
      teamSelectionEditingKey = null;
    }, "Frame players saved. The active scoreboard is ready."));
    card.append(start);
    return card;
  }

  function syncFrameAchievementChoiceButtons() {
    const selected = frameAchievementSelect?.value || "";
    for (const button of frameAchievementChoices) {
      const type = button.dataset.frameAchievementOption;
      const isAchievement = ["dish", "counter_dish", "one_visit_clearance"].includes(type);
      const unsupported = isAchievement && (pendingFrameResult?.allowAchievements === false
        || (type === "one_visit_clearance" && pendingFrameResult?.match?.oneVisitClearanceEnabled !== true)
        || (pendingFrameResult?.candidates?.length || 0) === 0);
      button.disabled = unsupported || !pendingFrameResult || Boolean(pendingFrameResult.inFlight);
      button.setAttribute("aria-pressed", type === selected ? "true" : "false");
      button.classList.toggle("is-selected", type === selected);
      button.classList.toggle("is-unavailable", unsupported || !pendingFrameResult);
    }
  }

  function openFrameResultDialog({ match, frame, side, candidates, submit, allowAchievements = true }) {
    if (!frameResultDialog || !frameAchievementSelect || !frameAchievementChoices.length || !frameCreditSelect || !cancelFrameResultButton) {
      setStatus("Frame result selection is unavailable. No result was sent.", "error");
      return;
    }
    if (frameResultDialog.open || pendingFrameResult) return;
    pendingFrameResult = {
      match, frame, side, candidates, submit,
      submitOnce: createSingleFlightFrameSubmitter(submit),
      previousPendingFormChanges: pendingFormChanges,
      allowAchievements,
      inFlight: false
    };
    if (frameResultCapability) {
      const oneVisitAvailable = match.oneVisitClearanceEnabled === true && allowAchievements && candidates.length > 0;
      frameResultCapability.hidden = oneVisitAvailable;
      frameResultCapability.textContent = oneVisitAvailable
        ? "One-Visit Clearance recording is enabled for this match."
        : candidates.length === 0
          ? "An achievement can be recorded only for a registered player selected on the winning side."
          : "One-Visit Clearance is unavailable for this match.";
    }
    frameResultDialog.setAttribute("aria-labelledby", "frame-result-title");
    frameResultWinner.textContent = `${sideName(match, side)} will receive the frame ${frame.number} result.`;
    frameAchievementSelect.value = "";
    frameAchievementSelect.disabled = false;
    Array.from(frameAchievementSelect.options).forEach((option) => {
      if (["dish", "counter_dish"].includes(option.value)) option.disabled = !allowAchievements;
      if (option.value === "one_visit_clearance") {
        option.disabled = !allowAchievements || match.oneVisitClearanceEnabled !== true;
      }
    });
    syncFrameAchievementChoiceButtons();
    frameCreditSelect.replaceChildren();
    const placeholder = document.createElement("option");
    placeholder.value = "";
    placeholder.textContent = "Choose a winning player…";
    placeholder.disabled = true;
    placeholder.selected = true;
    frameCreditSelect.append(placeholder);
    for (const player of candidates) {
      const option = document.createElement("option");
      option.value = player.userId;
      option.textContent = player.name || player.displayName || "Registered player";
      frameCreditSelect.append(option);
    }
    frameCreditField.hidden = true;
    frameCreditPrompt.hidden = true;
    frameCreditSelect.disabled = false;
    cancelFrameResultButton.disabled = false;
    if (confirmFrameResultButton) confirmFrameResultButton.disabled = true;
    frameResultStatus.textContent = "";
    frameResultDialog.showModal();
    frameAchievementChoices.find((button) => !button.disabled)?.focus();
  }

  function openMatchActionConfirmation({ title, message, confirmLabel, submit, successMessage }) {
    if (!matchActionDialog || matchActionDialog.open || pendingMatchAction) return;
    pendingMatchAction = { submit, successMessage };
    matchActionTitle.textContent = title;
    matchActionMessage.textContent = message;
    matchActionStatus.textContent = "";
    confirmMatchActionButton.textContent = confirmLabel;
    confirmMatchActionButton.disabled = false;
    matchActionDialog.showModal();
    confirmMatchActionButton.focus();
  }

  function restoreScoreboardPositionAndFocus() {
    if (!Number.isFinite(lastMutationScrollPosition)) return;
    status?.focus?.({ preventScroll: true });
    window.scrollTo(0, lastMutationScrollPosition);
    requestAnimationFrame(() => window.scrollTo(0, lastMutationScrollPosition));
  }

  confirmMatchActionButton?.addEventListener("click", async () => {
    if (!pendingMatchAction || mutationPending || matchMutationRequiresReload || confirmMatchActionButton.disabled) return;
    const pending = pendingMatchAction;
    confirmMatchActionButton.disabled = true;
    const saved = await mutate(pending.submit, pending.successMessage);
    if (saved) {
      pendingMatchAction = null;
      matchActionDialog.close();
      restoreScoreboardPositionAndFocus();
    } else {
      matchActionStatus.textContent = status.textContent || "The change was not confirmed.";
      confirmMatchActionButton.disabled = matchMutationRequiresReload;
    }
  });
  cancelMatchActionButton?.addEventListener("click", () => {
    pendingMatchAction = null;
    matchActionDialog.close();
  });
  matchActionDialog?.addEventListener("cancel", () => { pendingMatchAction = null; });

  function updateFrameCreditVisibility({ resetPlayerChoice = false } = {}) {
    const selected = frameAchievementSelect?.value;
    const needsCredit = ["dish", "counter_dish", "one_visit_clearance"].includes(selected);
    const needsPlayerChoice = needsCredit && (pendingFrameResult?.candidates.length || 0) > 1;
    if (needsPlayerChoice && resetPlayerChoice && frameCreditSelect) frameCreditSelect.value = "";
    frameCreditField.hidden = !needsPlayerChoice;
    frameCreditPrompt.hidden = !needsPlayerChoice;
    if (confirmFrameResultButton) {
      const hasValidSelection = selected === "none"
        || (needsCredit && (pendingFrameResult?.candidates.length || 0) > 0
          && (!needsPlayerChoice || Boolean(frameCreditSelect?.value)));
      confirmFrameResultButton.disabled = !hasValidSelection || Boolean(pendingFrameResult?.inFlight);
    }
    if (needsPlayerChoice && resetPlayerChoice && frameCreditSelect) {
      frameCreditSelect.focus();
    }
  }

  async function submitSelectedFrameResult() {
    const pending = pendingFrameResult;
    if (!pending || pending.inFlight || mutationPending) return;
    const achievement = frameAchievementSelect.value;
    if (!["none", "dish", "counter_dish", "one_visit_clearance"].includes(achievement)) return;
    const needsPlayerChoice = ["dish", "counter_dish"].includes(achievement) && pending.candidates.length > 1;
    const creditedPlayerId = needsPlayerChoice ? frameCreditSelect.value || null
      : pending.candidates.length === 1 ? pending.candidates[0].userId : null;
    if (needsPlayerChoice && !creditedPlayerId) {
      frameCreditPrompt.hidden = false;
      frameResultStatus.textContent = "Choose the winning player credited for this achievement.";
      frameCreditSelect.focus();
      return;
    }
    try {
      const payload = buildFrameResultPayload({
        side: pending.side,
        achievement,
        creditedPlayerId,
        players: pending.candidates,
        oneVisitClearanceEnabled: pending.match.oneVisitClearanceEnabled === true
      });
      pending.inFlight = true;
      frameAchievementSelect.disabled = true;
      syncFrameAchievementChoiceButtons();
      frameCreditSelect.disabled = true;
      cancelFrameResultButton.disabled = true;
      if (confirmFrameResultButton) confirmFrameResultButton.disabled = true;
      frameResultStatus.textContent = "Recording frame result…";
      const result = await pending.submitOnce(payload);
      if (!result.started) return;
      if (result.value) {
        pendingFrameResult = null;
        frameResultDialog.close();
        restoreScoreboardPositionAndFocus();
        return;
      }
      if (matchMutationRequiresReload) {
        frameResultStatus.textContent = status.textContent
          || "The frame result may have been saved. Do not submit it again until the match is reloaded and checked.";
        return;
      }
      frameResultStatus.textContent = status.textContent || "The frame result was not saved. Review the message and choose again.";
      pending.inFlight = false;
      pendingFormChanges = pending.previousPendingFormChanges;
      frameAchievementSelect.disabled = false;
      frameAchievementSelect.value = "";
      syncFrameAchievementChoiceButtons();
      frameCreditSelect.disabled = false;
      frameCreditSelect.value = "";
      frameCreditField.hidden = true;
      frameCreditPrompt.hidden = true;
      cancelFrameResultButton.disabled = false;
      if (confirmFrameResultButton) confirmFrameResultButton.disabled = true;
      frameAchievementChoices.find((button) => !button.disabled)?.focus();
    } catch (error) {
      if (matchMutationRequiresReload) {
        frameResultStatus.textContent = status.textContent
          || "The frame result may have been saved. Do not submit it again until the match is reloaded and checked.";
        return;
      }
      frameResultStatus.textContent = error.message;
      pending.inFlight = false;
      pendingFormChanges = pending.previousPendingFormChanges;
      frameAchievementSelect.disabled = false;
      frameAchievementSelect.value = "";
      syncFrameAchievementChoiceButtons();
      frameCreditSelect.disabled = false;
      frameCreditSelect.value = "";
      frameCreditField.hidden = true;
      frameCreditPrompt.hidden = true;
      cancelFrameResultButton.disabled = false;
      if (confirmFrameResultButton) confirmFrameResultButton.disabled = true;
      frameAchievementChoices.find((button) => !button.disabled)?.focus();
    }
  }

  frameAchievementSelect?.addEventListener("change", () => {
    updateFrameCreditVisibility({ resetPlayerChoice: true });
  });
  frameAchievementChoices.forEach((button) => button.addEventListener("click", () => {
    if (!pendingFrameResult || button.disabled || !frameAchievementSelect) return;
    frameAchievementSelect.value = button.dataset.frameAchievementOption || "";
    frameAchievementSelect.dispatchEvent(new Event("change", { bubbles: true }));
    syncFrameAchievementChoiceButtons();
  }));
  frameCreditSelect?.addEventListener("change", () => {
    updateFrameCreditVisibility();
  });
  confirmFrameResultButton?.addEventListener("click", () => void submitSelectedFrameResult());
  cancelFrameResultButton?.addEventListener("click", () => {
    if (pendingFrameResult?.inFlight) return;
    if (pendingFrameResult) pendingFormChanges = pendingFrameResult.previousPendingFormChanges;
    pendingFrameResult = null;
    frameResultDialog.close();
  });
  frameResultDialog?.addEventListener("cancel", (event) => {
    if (pendingFrameResult?.inFlight) {
      event.preventDefault();
      frameResultStatus.textContent = "Wait for the frame result to finish recording.";
      return;
    }
    if (pendingFrameResult) pendingFormChanges = pendingFrameResult.previousPendingFormChanges;
    pendingFrameResult = null;
  });

  async function buildFrameCard(frame, match, permissions = {}, isCurrent = false) {
    const card = textElement("article", "score-frame-card" + (frame.status === "completed" ? " is-complete" : "") + (isCurrent ? " is-current" : ""));
    const heading = textElement("div", "score-frame-heading");
    heading.append(
      textElement("span", "score-frame-number", "FRAME " + frame.number),
      textElement("span", "match-category-tag", frame.type === "singles" ? "Singles" : "Doubles"),
      textElement("span", "match-state-tag is-" + frame.status, displayMatchStatus(frame.status))
    );
    if (isCurrent) heading.append(textElement("span", "match-state-tag is-in_progress", "Current frame"));
    card.append(heading);

    if (frame.status === "completed") {
      const winning = sideName(match, frame.winnerSide);
      card.append(textElement("p", "score-frame-result",
        winning + " won" + (frame.outcome === "bye" ? " by Bye" : frame.outcome === "forfeit" ? " by forfeit" : "") + "."));
    }
    const selectedBySide = [1, 2].map((side) => {
      const selected = currentFramePlayers(frame, side);
      if (selected.some((player) => player.isBye)) return "Bye";
      return selected.map((player) => player.name).filter(Boolean).join(" / ");
    });
    if (isAutomaticSinglesMatch(match, frame) && frame.status !== "completed") {
      card.append(textElement("p", "score-frame-current-players is-singles-pair",
        sideName(match, 1) + " · " + sideName(match, 2)));
    } else if (frame.playersVisible === true && selectedBySide.some(Boolean)) {
      card.append(textElement("p", "score-frame-current-players",
        sideName(match, 1) + ": " + (selectedBySide[0] || "Players not selected") + " · " + sideName(match, 2) + ": " + (selectedBySide[1] || "Players not selected")));
    } else if (frame.playersVisible !== true && frame.status !== "completed") {
      card.append(textElement("p", "match-read-only-note", "Player selections for this upcoming frame are not published yet."));
    } else if (frame.playersVisible === true && !selectedBySide.some(Boolean)) {
      card.append(textElement("p", "score-frame-current-players", "Players have not been selected for this frame yet."));
    }
    if (frame.event?.type) {
      const eventType = frame.event.type;
      const eventLabel = eventType === "counter_dish" ? "Counter Dish"
        : eventType === "one_visit_clearance" ? "One-Visit Clearance" : "Dish";
      const eventPlayer = (frame.players || []).find((player) => player.userId === frame.event.userId)?.name;
      const event = textElement("p", "score-frame-event");
      appendAchievementArtwork(event, eventType, eventLabel + (eventPlayer ? " · " + eventPlayer : ""));
      card.append(event);
    }

    const canManagePlayers = permissions.canScore === true
      && match.status === "in_progress" && frame.status !== "completed";
    const canScore = permissions.canScore === true;
    const isAutoSingles = isAutomaticSinglesMatch(match, frame);
    const isGuestOpponentMatch = match.confirmationMode === "owner_attestation";
    const slots = frame.type === "singles" ? 1 : 2;
    const selects = new Map();
    const eligibleBySide = new Map();
    let playerLoadError = "";

    if (canManagePlayers && !isAutoSingles && match.type !== "team_league") {
      const grid = textElement("div", "score-frame-sides");
      for (const side of [1, 2]) {
        const label = sideName(match, side);
        const fieldset = document.createElement("fieldset");
        fieldset.className = "score-frame-side is-side-" + side;
        fieldset.append(textElement("legend", "", label));
        let eligible = [];
        try {
          eligible = await loadEligiblePlayers(match.id, side);
          eligibleBySide.set(side, eligible);
        } catch (error) { playerLoadError ||= error.message; }
        const current = currentFramePlayers(frame, side);
        const available = new Map(eligible.map((player) => [player.userId, { value: player.userId, label: player.displayName }]));
        current.forEach((player) => {
          if (player.userId && !available.has(player.userId)) {
            available.set(player.userId, { value: player.userId, label: player.name + " (historical selection)", disabled: true });
          }
        });
        const options = [...available.values(), { value: "__bye__", label: "Bye" }];
        for (let slot = 1; slot <= slots; slot++) {
          const selected = current.find((player) => Number(player.slot) === slot);
          const value = selected?.isBye ? "__bye__" : selected?.userId || "";
          const field = makeSelect(slots === 1 ? label + " player" : label + " player " + slot, options, value);
          if (slots === 2 && slot === 2 && current.some((player) => player.isBye)) {
            field.select.value = "__bye__";
            field.select.disabled = true;
          }
          selects.set(side + ":" + slot, field.select);
          fieldset.append(field.wrapper);
        }
        grid.append(fieldset);
      }
      card.append(grid);
    }

    if (playerLoadError && canManagePlayers) card.append(textElement("p", "match-inline-status is-error", playerLoadError));

    if (canManagePlayers && !isAutoSingles && match.type !== "team_league") {
      const savePlayers = textElement("button", "button button-quiet", frame.type === "doubles" ? "Save Doubles selections" : "Save frame selection");
      savePlayers.type = "button";
      savePlayers.addEventListener("click", () => mutate(async () => {
        const sideData = [];
        for (const side of [1, 2]) {
          const values = Array.from({ length: slots }, (_, index) => selects.get(side + ":" + (index + 1)).value);
          const bye = values.includes("__bye__");
          if (bye && values.some((value) => value && value !== "__bye__")) throw new Error("Choose a full side of players or a full side Bye.");
          if (bye && slots === 2 && values.some((value) => value !== "__bye__" && value !== "")) throw new Error("A Doubles Bye fills both player slots.");
          sideData.push({ side, bye, players: values.filter((value) => value && value !== "__bye__") });
        }
        for (const selection of sideData) {
          await setFramePlayers(match, frame, selection.side, selection.players, selection.bye);
        }
      }, "Player selections saved."));
      card.append(savePlayers);
    }

    if (canManagePlayers && isAutoSingles) {
      if (isGuestOpponentMatch) {
        for (const side of [1, 2]) {
          eligibleBySide.set(side, currentFramePlayers(frame, side).filter((player) => player.userId));
        }
      } else {
        try {
          for (const side of [1, 2]) eligibleBySide.set(side, await loadEligiblePlayers(match.id, side));
        } catch (error) { playerLoadError ||= error.message; }
      }
    }

    let scoreFrameForSide = null;
    if (canScore && isCurrent) {
      scoreFrameForSide = async (side) => {
        if (![1, 2].includes(side)) throw new Error("Choose a valid scoring side.");
        let byeSide = null;
        if (isAutoSingles) {
          if (isGuestOpponentMatch) {
            const ownerSelection = currentFramePlayers(frame, 1);
            const guestSelection = currentFramePlayers(frame, 2);
            if (ownerSelection.length !== 1 || !ownerSelection[0].userId
              || guestSelection.length !== 1 || guestSelection[0].userId || guestSelection[0].isGuest !== true) {
              throw new Error("The saved registered-player and match-scoped guest identities could not be confirmed.");
            }
          } else {
            for (const targetSide of [1, 2]) {
              const eligible = eligibleBySide.get(targetSide) || await loadEligiblePlayers(match.id, targetSide);
              if (eligible.length !== 1) throw new Error("The registered Singles participants could not be confirmed.");
            }
          }
        } else {
          for (const targetSide of [1, 2]) {
            const values = currentFramePlayers(frame, targetSide);
            const sideIsBye = values.some((player) => player.isBye);
            if (sideIsBye) {
              if (!values.length || !values.every((player) => player.isBye)) throw new Error("A Bye must fill every player slot on its side.");
              byeSide = targetSide;
            } else if (values.length !== slots || values.some((player) => !player.userId)) {
              throw new Error("Select and save the eligible players for both sides before recording this frame.");
            }
            if (match.type !== "team_league" && !frameSelectionMatches(frame, targetSide,
              Array.from({ length: slots }, (_, index) => selects.get(targetSide + ":" + (index + 1))?.value || ""), slots)) {
              throw new Error("Save player selections before recording this frame.");
            }
          }
        }
        const existingByeSide = [1, 2].find((targetSide) => currentFramePlayers(frame, targetSide).some((player) => player.isBye));
        const recordedByeSide = byeSide || existingByeSide || null;
        if (recordedByeSide && side === recordedByeSide) throw new Error("A Bye cannot receive the frame win.");
        const candidates = isAutoSingles
          ? eligibleBySide.get(side) || []
          : currentFramePlayers(frame, side).filter((player) => player.userId && !player.isBye);
        openFrameResultDialog({
          match, frame, side, candidates: candidates.map((player) => ({ ...player, side })),
          allowAchievements: !recordedByeSide && !(isGuestOpponentMatch && side === 2),
          submit: async (payload) => mutate(async () => {
            if (isAutoSingles && !isGuestOpponentMatch) {
              for (const targetSide of [1, 2]) {
                const eligible = eligibleBySide.get(targetSide) || [];
                const selected = currentFramePlayers(frame, targetSide);
                if (selected.length !== 1 || selected[0].userId !== eligible[0].userId) {
                  await setFramePlayers(match, frame, targetSide, [eligible[0].userId]);
                }
              }
            }
            const resultPayload = recordedByeSide
              ? { outcome: "bye", dishEvent: null, dishPlayerId: null }
              : payload;
            await request("/api/matches/" + encodeURIComponent(match.id) + "/frames/" + frame.number + "/result", {
              method: "PUT",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify(resultPayload)
            });
          }, "Frame result and achievement saved together.")
        });
      };
    }

    if (frame.status === "completed" && frame.outcome === "played" && canScore && match.status === "in_progress") {
      const correction = textElement("details", "score-frame-correction");
      correction.append(textElement("summary", "", "Correct this frame"));
      const actions = textElement("div", "score-frame-correction-actions");
      for (const side of [1, 2]) {
        actions.append(actionButton("Award to " + sideName(match, side), "button button-quiet",
          "Correct frame " + frame.number + " winner to " + sideName(match, side), () => {
            openMatchActionConfirmation({
              title: "Confirm frame correction",
              message: `Correct Frame ${frame.number} to ${sideName(match, side)}? This audited correction clears the Dish, Counter Dish or One-Visit Clearance credited on that frame.`,
              confirmLabel: "Record correction",
              submit: async () => {
              await request("/api/matches/" + encodeURIComponent(match.id) + "/frames/" + frame.number + "/result", {
                method: "PUT", headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ outcome: "played", winnerSide: side, dishEvent: null, dishPlayerId: null })
              });
              },
              successMessage: "Frame correction recorded in match history."
            });
          }));
      }
      if (frame.playersVisible === true) {
        const eventCorrection = textElement("div", "score-frame-event-correction");
        const achievementOptions = [
          { value: "none", label: "No achievement" }, { value: "dish", label: "Dish" }, { value: "counter_dish", label: "Counter Dish" }
        ];
        if (match.oneVisitClearanceEnabled === true) {
          achievementOptions.push({ value: "one_visit_clearance", label: "One-Visit Clearance" });
        }
        const eventType = makeSelect("Frame achievement", achievementOptions,
          frame.event?.type || "none", "Choose achievement");
        const eventUsers = (frame.players || []).filter((player) => player.userId)
          .map((player) => ({ value: player.userId, label: sideName(match, Number(player.side)) + " · " + player.name }));
        const eventUser = makeSelect("Player credited", eventUsers, frame.event?.userId || "", "Choose player");
        const saveEvent = textElement("button", "button button-quiet", "Save achievement correction");
        saveEvent.type = "button";
        saveEvent.addEventListener("click", () => mutate(async () => {
          const type = eventType.select.value === "none" ? null : eventType.select.value;
          if (type && !eventUser.select.value) throw new Error("Choose the player credited for this frame achievement.");
          await request("/api/matches/" + encodeURIComponent(match.id) + "/frames/" + frame.number + "/event", {
            method: "PUT", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ type, userId: type ? eventUser.select.value : null })
          });
        }, "Frame achievement correction saved in match history."));
        eventCorrection.append(eventType.wrapper, eventUser.wrapper, saveEvent);
        actions.append(eventCorrection);
      }
      correction.append(actions);
      card.append(correction);
    }
    if (match.type === "team_league" && isCurrent && canManagePlayers && hasCompleteFrameSelections(frame, { allowBye: false })) {
      const editSelections = textElement("button", "button button-quiet", "Change frame selections");
      editSelections.type = "button";
      editSelections.addEventListener("click", async () => {
        teamSelectionEditingKey = `${match.id}:${frame.number}`;
        await loadMatch(match.id, { quiet: true });
      });
      card.append(editSelections);
    }
    return { element: card, scoreFrameForSide };
  }
  async function renderMatch(result, isCurrentLoad = () => true) {
    matchData = result;
    eligiblePlayerCache = new Map();
    const match = result.match;
    if (problemReportLink) {
      problemReportLink.href = match.type === "tournament_flyer" && typeof match.tournamentEventId === "string"
        ? buildProblemReportContextUrl({ eventId: match.tournamentEventId, matchId: match.id })
        : "report-problem.html";
    }
    const isOwnerAttestedMatch = match.confirmationMode === "owner_attestation";
    const isEventOrganizerAttestedMatch = match.confirmationMode === "event_organizer_attestation";
    const isSingleAttestationMatch = isOwnerAttestedMatch || isEventOrganizerAttestedMatch;
    if (match.type === "practice") showPracticeExperience({ completedOnly: match.status === "completed" });
    const isFinal = match.status === "completed";
    title.innerHTML = isFinal ? "FINAL<br><em>RESULT.</em>" : "MATCH<br><em>SCOREBOARD.</em>";
    sectionTitle.innerHTML = isFinal ? "COMPLETED<br><span>MATCH.</span>" : "LIVE<br><span>SCOREBOARD.</span>";
    sectionKicker.textContent = isFinal ? "FINAL RESULT" : labels[match.type] || "MATCH";
    intro.textContent = `${matchLabel(match)} · ${displayMatchStatus(match.status)}`;
    list.hidden = true;
    detail.hidden = false;
    page.classList.add("has-match-detail");
    page.classList.remove("is-match-detail-loading");
    detail.replaceChildren();

    const framesList = result.frames || [];
    const permissions = result.permissions || {};
    if (match.eventMode === "shadow_test") {
      detail.append(textElement("p", "match-access-note",
        "SHADOW / TEST FLYER · PRIVATE MIRROR. The external tournament platform remains the official authority. This result is excluded from official standings, rankings and competitive player records."));
    }
    const eventResultEntry = new URLSearchParams(window.location.search).get("eventResultEntry") === "1";
    if (eventResultEntry && match.type === "tournament_flyer" && permissions.canOperate === true) {
      detail.append(textElement("p", "match-read-only-note",
        "Manual event result entry uses this saved Match Engine record. Enter every frame from the confirmed result, then follow the normal event authorization, audit, attestation and confirmation steps. Do not enter only a final total."));
    }
    const currentFrame = match.status === "in_progress"
      ? framesList.find((frame) => frame.status !== "completed") || null
      : null;
    const teamSelectionKey = currentFrame ? `${match.id}:${currentFrame.number}` : null;
    const teamFrameReady = currentFrame
      ? match.type !== "team_league" || hasCompleteFrameSelections(currentFrame, { allowBye: false })
      : false;
    const showTeamSelection = Boolean(currentFrame && permissions.canScore === true && match.type === "team_league"
      && (!teamFrameReady || teamSelectionEditingKey === teamSelectionKey));
    const currentView = currentFrame && (!showTeamSelection || permissions.canScore !== true)
      ? await buildFrameCard(currentFrame, match, permissions, true)
      : null;
    if (!isCurrentLoad()) return false;
    const onRetractSide = (side, frame) => {
      if (!frame) return;
      openMatchActionConfirmation({
        title: "Confirm frame retraction",
        message: `Retract Frame ${frame.number} awarded to ${sideName(match, side)}? This audited action removes the result, preserves the player selection and clears its Dish or Counter Dish.`,
        confirmLabel: "Retract frame",
        submit: async () => {
          await request(`/api/matches/${encodeURIComponent(match.id)}/frames/${frame.number}/result`, { method: "DELETE" });
        },
        successMessage: "Frame result retracted and recorded in match history."
      });
    };
    const activeFrameReady = currentFrame
      ? isAutomaticSinglesMatch(match, currentFrame) || hasCompleteFrameSelections(currentFrame)
      : false;
    detail.append(buildCardHeader(match, framesList, permissions, currentView?.scoreFrameForSide, onRetractSide,
      activeFrameReady && !showTeamSelection));
    detail.append(buildRulesDialog(match));
    if (frameResultDialog) detail.append(frameResultDialog);

    if (result.publicSummary === true || match.publicSummary === true) {
      detail.append(textElement("p", "match-access-note",
        "Public read-only scoreboard. Frame-by-frame results and match controls are available only to authorised match participants and organisers."));
      updateMatchTimer();
      syncMatchPolling();
      return true;
    }

    if (permissions.canOperate !== true) {
      const access = textElement("p", "match-access-note", "Read-only match view. Scoreboard controls are limited to registered players in this match.");
      const login = textElement("a", "button button-quiet", "Log in");
      login.href = `login.html?next=${encodeURIComponent(`match.html?id=${match.id}`)}`;
      detail.append(access);
      if (!signedIn) detail.append(login);
    }
    if (permissions.canStart === true && match.status === "scheduled") {
      const start = textElement("button", "button button-gold", "Start Match");
      start.type = "button";
      start.addEventListener("click", () => {
        if (!startDialog || !startDialogMatchup) return;
        startDialogMatchup.textContent = matchLabel(match);
        if (startDialogStatus) startDialogStatus.textContent = "";
        startDialog.showModal();
        confirmStartButton?.focus();
      });
      detail.append(start);
    }
    if (permissions.canManageScoringControl === true && match.status === "in_progress") {
      const scoringControlPanel = await buildScoringControlPanel(match, permissions);
      if (!isCurrentLoad()) return false;
      detail.append(scoringControlPanel);
    }

    if (showTeamSelection) {
      const teamFrameSelection = await buildTeamFrameSelection(currentFrame, match);
      if (!isCurrentLoad()) return false;
      detail.append(teamFrameSelection);
    }
    if (currentView && !isAutomaticSinglesMatch(match, currentFrame)) {
      const active = textElement("section", "score-frame-active");
      active.setAttribute("aria-label", `Current frame ${currentFrame.number}`);
      active.append(currentView.element);
      detail.append(active);
    }
    detail.append(buildFrameHistoryTable(match, framesList, currentFrame));
    const upcomingFrames = framesList.filter((frame) => frame.status !== "completed" && frame.number !== currentFrame?.number);
    if (upcomingFrames.length) {
      const upcoming = textElement("details", "score-frame-group is-upcoming");
      const visibleUpcoming = upcomingFrames.slice(0, 10);
      upcoming.append(textElement("summary", "", `Upcoming frames · ${upcomingFrames.length}`));
      const cards = textElement("div", "score-frame-list");
      for (const frame of visibleUpcoming) {
        const view = await buildFrameCard(frame, match, permissions, false);
        if (!isCurrentLoad()) return false;
        cards.append(view.element);
      }
      if (visibleUpcoming.length < upcomingFrames.length) {
        cards.append(textElement("p", "match-read-only-note", `The next ${visibleUpcoming.length} frames are shown. Later frames will appear as the match progresses.`));
      }
      upcoming.append(cards);
      detail.append(upcoming);
    }
    if (!framesList.length) detail.append(textElement("p", "match-read-only-note", "Frame details are not available for this match."));

    if (permissions.canCorrectGuestName === true && match.guestOpponent?.displayName) {
      const correction = textElement("details", "match-guest-name-correction");
      correction.append(textElement("summary", "", "Correct guest display name"));
      const form = document.createElement("form");
      form.className = "match-dispute-form";
      const nameField = textElement("label", "match-field");
      nameField.append(textElement("span", "", "Guest opponent display name"));
      const guestName = document.createElement("input");
      guestName.name = "displayName";
      guestName.required = true;
      guestName.maxLength = 80;
      guestName.autocomplete = "off";
      guestName.value = match.guestOpponent.displayName;
      nameField.append(guestName);
      form.append(nameField);
      if (match.startedAt) {
        const reasonField = textElement("label", "match-field");
        reasonField.append(textElement("span", "", "Audited correction reason"));
        const reason = document.createElement("textarea");
        reason.name = "reason";
        reason.required = true;
        reason.maxLength = 1000;
        reason.rows = 3;
        reasonField.append(reason);
        form.append(reasonField);
      }
      const save = textElement("button", "button button-quiet", match.startedAt ? "Record audited name correction" : "Update guest name");
      save.type = "submit";
      form.append(save);
      form.addEventListener("submit", (event) => {
        event.preventDefault();
        if (!guestName.reportValidity()) return;
        const reason = form.elements.namedItem("reason");
        if (reason && !reason.reportValidity()) return;
        mutate(async () => {
          await request(`/api/matches/${encodeURIComponent(match.id)}/guest-opponent`, {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ displayName: guestName.value, ...(reason ? { reason: reason.value } : {}) })
          });
        }, "Guest display name updated in the match record and audit history.");
      });
      correction.append(form);
      detail.append(correction);
    }

    const confirmationSection = textElement("section", "match-confirmation-panel");
    confirmationSection.append(textElement("h3", "", isSingleAttestationMatch ? "Result attestation" : "Result confirmation"));
    const latest = latestConfirmations(result.confirmations);
    const confirmationIsCurrent = (side) => latest.get(side)?.action === "confirmed" && latest.get(side)?.isCurrent === true;
    const confirmed = [1, 2].filter(confirmationIsCurrent);
    const retractableSides = Array.isArray(result.permissions?.retractableSides) ? result.permissions.retractableSides.map(Number) : [];
    if (isOwnerAttestedMatch) {
      confirmationSection.append(textElement("p", "match-owner-attestation-note",
        match.ownerAttestationText || "Attested by the registered player; guest not independently confirmed."));
      confirmationSection.append(textElement("p", "", `Registered player: ${confirmationIsCurrent(1) ? "attested" : "awaiting attestation"} · Guest: not independently confirmed`));
    } else if (isEventOrganizerAttestedMatch) {
      confirmationSection.append(textElement("p", "match-owner-attestation-note",
        match.attestationText || "Attested by the authorized event organiser; guest entrants are not independently confirmed."));
      confirmationSection.append(textElement("p", "", `Authorized organiser: ${confirmationIsCurrent(1) ? "attested" : "awaiting attestation"} · Guest entrants: not independently confirmed`));
    } else {
      confirmationSection.append(textElement("p", "", `${sideName(match, 1)}: ${confirmationIsCurrent(1) ? "confirmed" : "awaiting confirmation"} · ${sideName(match, 2)}: ${confirmationIsCurrent(2) ? "confirmed" : "awaiting confirmation"}`));
    }
    const confirmableSides = Array.isArray(permissions.confirmableSides) ? permissions.confirmableSides.map(Number) : [];
    if (confirmableSides.length) {
      let confirmationSideSelect = null;
      if (match.type === "team_league" && confirmableSides.length > 1) {
        const sideField = makeSelect("Team side to confirm", confirmableSides.map((side) => ({ value: String(side), label: sideName(match, side) })), String(confirmableSides[0]));
        confirmationSideSelect = sideField.select;
        confirmationSection.append(sideField.wrapper);
      }
      const confirm = textElement("button", "button button-gold", isOwnerAttestedMatch
        ? "Attest result as registered player"
        : isEventOrganizerAttestedMatch ? "Attest result as event organiser"
        : match.type === "team_league" ? "Confirm result for selected side" : "Confirm my side's result");
      confirm.type = "button";
      confirm.addEventListener("click", () => mutate(async () => {
        const side = match.type === "team_league" ? Number(confirmationSideSelect?.value || confirmableSides[0]) : undefined;
        if (match.type === "team_league" && !confirmableSides.includes(side)) throw new Error("You are not authorised to confirm that side.");
        await request(`/api/matches/${encodeURIComponent(match.id)}/confirm`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(side ? { side } : {}) });
      }, "Confirmation recorded."));
      confirmationSection.append(confirm);
    }
    if (retractableSides.length) {
      let retractionSideSelect = null;
      if (match.type === "team_league" && retractableSides.length > 1) {
        const sideField = makeSelect("Team side to retract", retractableSides.map((side) => ({ value: String(side), label: sideName(match, side) })), String(retractableSides[0]));
        retractionSideSelect = sideField.select;
        confirmationSection.append(sideField.wrapper);
      }
      const retract = textElement("button", "button button-quiet", isSingleAttestationMatch
        ? "Retract my result attestation" : "Retract this side's confirmation");
      retract.type = "button";
      retract.addEventListener("click", () => mutate(async () => {
        const side = match.type === "team_league" ? Number(retractionSideSelect?.value || retractableSides[0]) : undefined;
        if (match.type === "team_league" && !retractableSides.includes(side)) throw new Error("You are not authorised to retract that side's confirmation.");
        await request(`/api/matches/${encodeURIComponent(match.id)}/confirm/retract`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(side ? { side } : {}) });
      }, "Confirmation retracted."));
      confirmationSection.append(retract);
    }
    if (permissions.canEndEarly === true && typeof match.revision === "string") {
      const endEarlyForm = document.createElement("form");
      endEarlyForm.className = "match-dispute-form match-end-early-form";
      endEarlyForm.append(textElement("p", "match-owner-attestation-note",
        "Ending early preserves saved frame results and records no match winner."));
      const reasonField = textElement("label", "match-field");
      reasonField.append(textElement("span", "", "Reason for ending early"));
      const reason = document.createElement("textarea");
      reason.required = true;
      reason.maxLength = 500;
      reason.rows = 2;
      reason.placeholder = "Briefly explain why the match cannot continue";
      reasonField.append(reason);
      const submit = textElement("button", "button button-quiet", "End match without a winner");
      submit.type = "submit";
      endEarlyForm.append(reasonField, submit);
      endEarlyForm.addEventListener("submit", (event) => {
        event.preventDefault();
        if (!reason.reportValidity()) return;
        openMatchActionConfirmation({
          title: "End this match early?",
          message: "The saved frames will remain in the record. This will not declare a match winner or advance an event.",
          confirmLabel: "End match early",
          submit: async () => {
            await request(`/api/matches/${encodeURIComponent(match.id)}/end-early`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ reason: reason.value, expectedRevision: match.revision })
            });
          },
          successMessage: "Match ended without a winner. Saved frame results remain recorded."
        });
      });
      confirmationSection.append(endEarlyForm);
    }
    if (match.status === "cancelled" && match.winnerSide == null && Number(match.framesCompleted) > 0) {
      confirmationSection.append(textElement("p", "match-final-note",
        `Match ended early without a winner. ${match.framesCompleted} saved frame result${Number(match.framesCompleted) === 1 ? "" : "s"} remain recorded.`));
    }
    if (permissions.canRaiseDispute === true) {
      const disputeForm = document.createElement("form");
      disputeForm.className = "match-dispute-form";
      const reasonField = textElement("label", "match-field");
      reasonField.append(textElement("span", "", "Raise a dispute"));
      const reason = document.createElement("textarea"); reason.required = true; reason.maxLength = 1000; reason.rows = 3; reason.placeholder = "Explain the result concern";
      reasonField.append(reason);
      const dispute = textElement("button", "button button-quiet", "Submit dispute"); dispute.type = "submit";
      disputeForm.append(reasonField, dispute);
      disputeForm.addEventListener("submit", (event) => {
        event.preventDefault();
        if (!reason.reportValidity()) return;
        mutate(async () => {
          await request(`/api/matches/${encodeURIComponent(match.id)}/disputes`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ reason: reason.value }) });
        }, "Dispute recorded.");
      });
      confirmationSection.append(disputeForm);
    }
    if (match.status === "completed") confirmationSection.append(textElement("p", "match-final-note", "This result is final. Confirmations and score changes remain in the audit history."));
    const requiredConfirmationCount = isSingleAttestationMatch ? 1 : 2;
    if (permissions.canFinalize === true && confirmed.length === requiredConfirmationCount && match.status === "awaiting_confirmation") {
      const finalize = textElement("button", "button button-gold", isSingleAttestationMatch ? "Complete attested result" : "Finalize result"); finalize.type = "button";
      finalize.addEventListener("click", () => mutate(async () => {
        await request(`/api/matches/${encodeURIComponent(match.id)}/finalize`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
      }, "Result finalized."));
      confirmationSection.append(finalize);
    }
    detail.append(confirmationSection);

    if (permissions.canViewAudit === true) {
      const audit = textElement("details", "match-audit-panel");
      audit.append(textElement("summary", "", "Match activity history"));
      const auditContent = textElement("ol", "match-audit-list", "Loading activity…");
      audit.append(auditContent);
      audit.addEventListener("toggle", async () => {
        if (!audit.open || audit.dataset.loaded) return;
        audit.dataset.loaded = "true";
        try {
          const payload = await request(`/api/matches/${encodeURIComponent(match.id)}/audit`);
          auditContent.replaceChildren();
          if (!payload.events?.length) auditContent.append(textElement("li", "", "No recorded actions yet."));
          for (const item of payload.events || []) auditContent.append(textElement("li", "", `${formatDate(item.occurred_at)} · ${item.action_type.replaceAll("_", " ")}`));
        } catch (error) { auditContent.textContent = error.message; }
      });
      detail.append(audit);
    }
    updateMatchTimer();
    syncMatchPolling();
    return true;
  }

  function matchSnapshot(result) {
    return JSON.stringify({ publicSummary: result.publicSummary, match: result.match, frames: result.frames,
      permissions: result.permissions, confirmations: result.confirmations, disputes: result.disputes });
  }

  function updateMatchTimer() {
    const match = matchData?.match;
    if (!match) return;
    const value = formatElapsedMatchTime(match, Date.now(), serverOffsetMs);
    detail.querySelectorAll("[data-match-timer]").forEach((timer) => {
      timer.textContent = value || (match.status === "scheduled" ? "Not started" : "Not recorded");
      timer.setAttribute("aria-label", value ? `Elapsed match time ${value}`
        : match.status === "scheduled" ? "Match timer. Not started." : "Elapsed match time was not recorded.");
    });
    const frameValue = formatCurrentFrameElapsedTime(match, matchData?.frames || [], Date.now(), serverOffsetMs);
    detail.querySelectorAll("[data-frame-timer]").forEach((timer) => {
      timer.textContent = frameValue || (match.status === "in_progress" ? "Not recorded" : "Not active");
      timer.setAttribute("aria-label", frameValue ? `Elapsed current frame time ${frameValue}`
        : match.status === "in_progress" ? "Current frame time was not recorded." : "No active frame timer.");
    });
  }

  function syncMatchPolling() {
    const match = matchData?.match;
    const shouldPoll = ["live", "in_progress", "awaiting_confirmation", "disputed"].includes(match?.status);
    if (shouldPoll && !matchPollTimer) {
      matchPollTimer = window.setInterval(refreshCurrentMatch, 4000);
      matchClockTimer = window.setInterval(updateMatchTimer, 1000);
    } else if (!shouldPoll) {
      if (matchPollTimer) window.clearInterval(matchPollTimer);
      if (matchClockTimer) window.clearInterval(matchClockTimer);
      matchPollTimer = null;
      matchClockTimer = null;
    }
    const shouldHeartbeat = shouldPoll && match?.status === "in_progress"
      && matchData?.permissions?.canScore === true
      && matchData?.permissions?.canManageScoringControl === true;
    if (shouldHeartbeat && !scoringHeartbeatTimer) {
      scoringHeartbeatTimer = window.setInterval(async () => {
        if (document.visibilityState !== "visible" || mutationPending || scoringHeartbeatInFlight || matchMutationRequiresReload
            || !matchData?.match?.id || !matchData?.match?.revision) return;
        scoringHeartbeatInFlight = true;
        try {
          const latest = await request(`/api/matches/${encodeURIComponent(matchData.match.id)}/scoring-control/heartbeat`, {
            method: "POST", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ expectedRevision: matchData.match.revision })
          });
          if (latest?.control && matchData?.match?.scoringControl) {
            matchData.match.scoringControl.leaseExpiresAt = latest.control.leaseExpiresAt;
            matchData.match.scoringControl.heartbeatAt = latest.control.heartbeatAt;
          }
        } catch (error) {
          window.clearInterval(scoringHeartbeatTimer);
          scoringHeartbeatTimer = null;
          setStatus(error.message || "Scoring control could not be renewed. Reload the saved match before continuing.", "error");
          void refreshCurrentMatch();
        } finally {
          scoringHeartbeatInFlight = false;
        }
      }, 20_000);
    } else if (!shouldHeartbeat && scoringHeartbeatTimer) {
      window.clearInterval(scoringHeartbeatTimer);
      scoringHeartbeatTimer = null;
    }
  }

  async function buildScoringControlPanel(match, permissions) {
    const panel = textElement("section", "match-scoring-control");
    panel.setAttribute("aria-label", "Scoring control and recovery");
    panel.append(textElement("h2", "match-scoring-control-title", "Scoring control"));
    const control = match.scoringControl || null;
    const leaseActive = Boolean(control?.leaseExpiresAt)
      && Date.parse(control.leaseExpiresAt) > Date.now() + serverOffsetMs;
    const operatorName = control?.operatorDisplayName || (control?.operatorUserId ? "the current scoring operator" : "no one");
    panel.append(textElement("p", "match-scoring-control-status",
      control?.operatorUserId
        ? `Scoring is assigned to ${operatorName}${leaseActive ? "." : "; the scoring lease has expired."}`
        : "No scoring operator is assigned. Claim control to restore the saved match."));
    if (control?.isCurrentOperator && !control?.canScore) {
      panel.append(textElement("p", "match-read-only-note", "Your previous scoring session is read-only until you recover control."));
    } else if (permissions.canScore !== true && control?.operatorUserId) {
      panel.append(textElement("p", "match-read-only-note", "This scoreboard is read-only on your device while another operator holds control."));
    }

    const runTransition = (action, fields = {}) => mutate(async () => {
      await request(`/api/matches/${encodeURIComponent(match.id)}/scoring-control`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action, ...fields })
      });
    }, action === "voluntary_transfer" ? "Scoring control transferred. The previous operator is now read-only."
      : "Saved match state restored and scoring control updated.");

    if (!control?.operatorUserId) {
      panel.append(actionButton("Claim scoring control", "button button-gold", "Claim scoring control for this match",
        () => void runTransition("recovery_claim", { reason: "Restore scoring on this device" })));
    } else if (control.isCurrentOperator && !leaseActive) {
      panel.append(actionButton("Recover my scoring control", "button button-gold", "Recover my expired scoring control",
        () => void runTransition("operator_recovery", { reason: "Reconnect and restore the saved scoreboard" })));
    } else if (!control.isCurrentOperator && !leaseActive) {
      const reasonField = document.createElement("label");
      reasonField.className = "match-field";
      reasonField.append(textElement("span", "", "Reason for taking over after disconnection"));
      const reason = document.createElement("textarea");
      reason.required = true; reason.maxLength = 500; reason.rows = 2;
      reasonField.append(reason);
      panel.append(reasonField);
      panel.append(actionButton("Take over after disconnection", "button button-quiet", "Take over scoring after the current operator disconnects",
        () => {
          if (!reason.reportValidity()) return;
          void runTransition("opponent_takeover", { reason: reason.value });
        }));
    }

    if (permissions.canScore === true) {
      const targetOptions = [];
      try {
        for (const side of [1, 2]) {
          for (const player of await loadEligiblePlayers(match.id, side)) {
            if (player.userId && player.userId !== control?.operatorUserId
                && !targetOptions.some((item) => item.value === player.userId)) {
              targetOptions.push({ value: player.userId, label: player.displayName || "Registered match player" });
            }
          }
        }
      } catch (error) {
        panel.append(textElement("p", "form-status", error.message || "Eligible players could not be loaded."));
      }
      if (targetOptions.length) {
        const target = makeSelect("Transfer scoring to", targetOptions);
        const transfer = actionButton("Transfer scoring control", "button button-quiet", "Transfer scoring control to the selected player", () => {
          if (!target.select.value) { target.select.focus(); return; }
          void runTransition("voluntary_transfer", { targetOperatorUserId: target.select.value });
        });
        panel.append(target.wrapper, transfer);
      }
    }
    if (permissions.canAdministerScoringControl === true) {
      const reasonField = document.createElement("label");
      reasonField.className = "match-field";
      reasonField.append(textElement("span", "", "Administrator takeover reason"));
      const reason = document.createElement("textarea");
      reason.required = true; reason.maxLength = 500; reason.rows = 2;
      reasonField.append(reason);
      panel.append(reasonField);
      panel.append(actionButton("Administrator takeover", "button button-quiet", "Authorized administrator takeover of scoring control", () => {
        if (!reason.reportValidity()) return;
        void runTransition("event_admin_takeover", { reason: reason.value });
      }));
    }
    return panel;
  }

  async function loadMatch(matchId, { quiet = false, onlyIfChanged = false } = {}) {
    const loadGeneration = ++matchLoadGeneration;
    const recoveringFromPageRestore = matchRecoveryRefreshRequired;
    if (!quiet) setStatus("Loading match details…", "pending");
    const requestStartedAt = Date.now();
    let result;
    try {
      result = await request(`/api/matches/${encodeURIComponent(matchId)}`, { cache: "no-store" });
    } catch (error) {
      if (loadGeneration !== matchLoadGeneration) return false;
      throw error;
    }
    if (loadGeneration !== matchLoadGeneration) return false;
    const requestFinishedAt = Date.now();
    const serverTime = Date.parse(result.serverTime || "");
    if (Number.isFinite(serverTime)) serverOffsetMs = serverTime - ((requestStartedAt + requestFinishedAt) / 2);
    const snapshot = matchSnapshot(result);
    if (onlyIfChanged && snapshot === lastRenderedSnapshot) {
      matchData = result;
      updateMatchTimer();
      matchRecoveryRefreshRequired = false;
      if (!quiet || recoveringFromPageRestore) setStatus("", "success");
      return true;
    }
    let rendered;
    try {
      rendered = await renderMatch(result, () => loadGeneration === matchLoadGeneration);
    } catch (error) {
      if (loadGeneration !== matchLoadGeneration) return false;
      throw error;
    }
    if (loadGeneration !== matchLoadGeneration || rendered !== true) return false;
    lastRenderedSnapshot = snapshot;
    matchRecoveryRefreshRequired = false;
    if (!quiet || recoveringFromPageRestore) setStatus("", "success");
    return true;
  }

  async function refreshCurrentMatch() {
    if (matchRefreshInFlight || mutationPending || frameResultDialog?.open
      || document.visibilityState !== "visible" || !matchData?.match?.id) return;
    const active = document.activeElement;
    const scoringControlFocused = detail.contains(active) && active.matches("select, input, textarea, button");
    if (scoringControlFocused || pendingFormChanges || detail.querySelector("details[open]")) return;
    matchRefreshInFlight = true;
    try {
      await loadMatch(matchData.match.id, { quiet: true, onlyIfChanged: true });
    } catch (error) {
      setStatus(error instanceof TypeError ? "Live updates are temporarily unavailable. The displayed score may be out of date." : error.message, "error");
    } finally {
      matchRefreshInFlight = false;
    }
  }

  async function mutate(action, successMessage) {
    if (matchRecoveryRefreshRequired) {
      setStatus("Checking the latest saved match state. Wait for the refresh to finish before scoring.", "pending");
      return false;
    }
    if (mutationPending || scoringHeartbeatInFlight || matchMutationRequiresReload) {
      if (scoringHeartbeatInFlight) setStatus("Renewing scoring control. Wait a moment, then continue.", "pending");
      return false;
    }
    if (typeof navigator !== "undefined" && navigator.onLine === false) {
      setStatus("You appear to be offline. No scoring change was sent. Reconnect and reload the saved match before continuing.", "error");
      return false;
    }
    const loadedMatch = matchData?.match;
    if (!loadedMatch?.id || typeof loadedMatch.revision !== "string" || !/^(0|[1-9]\d{0,18})$/u.test(loadedMatch.revision)) {
      matchMutationRequiresReload = true;
      setStatus("The saved match version is unavailable. Reload the authoritative match before making a scoring change.", "error");
      return false;
    }
    mutationPending = true;
    mutationMatchId = loadedMatch.id;
    mutationExpectedRevision = loadedMatch.revision;
    mutationAcceptedWrites = 0;
    let actionCompleted = false;
    const scrollPosition = window.scrollY;
    lastMutationScrollPosition = scrollPosition;
    const focusedControlLabel = document.activeElement?.closest?.("button")?.getAttribute("aria-label") || null;
    const buttons = detail.querySelectorAll("button");
    buttons.forEach((button) => { button.disabled = true; });
    setStatus("Saving scoreboard update…", "pending");
    try {
      await action();
      actionCompleted = true;
      pendingFormChanges = false;
      const id = new URLSearchParams(window.location.search).get("id");
      await loadMatch(id, { quiet: true });
      if (successMessage) setStatus(successMessage, "success");
      const replacementControl = focusedControlLabel
        ? Array.from(detail.querySelectorAll("button[aria-label]")).find((button) => button.getAttribute("aria-label") === focusedControlLabel && !button.disabled)
        : null;
      const focusTarget = replacementControl || status;
      focusTarget?.focus?.({ preventScroll: true });
      window.scrollTo(0, scrollPosition);
      requestAnimationFrame(() => window.scrollTo(0, scrollPosition));
      return true;
    } catch (error) {
      const outcomeUnknown = error instanceof TypeError || error?.matchOutcomeUnknown === true;
      const mustReload = actionCompleted || mutationAcceptedWrites > 0 || outcomeUnknown || error?.matchRevisionConflict === true;
      if (mustReload) {
        matchMutationRequiresReload = true;
        setStatus(error?.matchRevisionConflict
          ? "This match changed after you loaded it. Your change was not applied. Reload the saved scoreboard before continuing."
          : actionCompleted
          ? "The scoreboard update was accepted, but the latest match status could not be loaded. Do not submit it again. Reload the page to verify the saved result."
          : "The scoreboard update may have been saved. Do not submit it again until you reload and confirm the match status. If unclear, screenshot the BREAK DISH error notice and contact the owner.", "error");
        buttons.forEach((button) => { button.disabled = true; });
      } else {
        setStatus(error.message || "The scoreboard update was not applied. Review the message before trying again.", "error");
        buttons.forEach((button) => { button.disabled = false; });
      }
      return false;
    } finally {
      mutationPending = false;
      mutationMatchId = null;
      mutationExpectedRevision = null;
    }
  }

  detail.addEventListener("change", (event) => {
    if (frameResultDialog?.contains(event.target)) return;
    if (event.target.matches("select, input, textarea")) pendingFormChanges = true;
  });
  detail.addEventListener("input", (event) => {
    if (frameResultDialog?.contains(event.target)) return;
    if (event.target.matches("input, textarea")) pendingFormChanges = true;
  });
  confirmStartButton?.addEventListener("click", async () => {
    if (!matchData?.match?.id || mutationPending) return;
    confirmStartButton.disabled = true;
    const started = await mutate(async () => {
      await request(`/api/matches/${encodeURIComponent(matchData.match.id)}/start`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: "{}"
      });
    }, "Match started.");
    if (started) startDialog?.close();
    else if (startDialogStatus) startDialogStatus.textContent = status.textContent;
    confirmStartButton.disabled = matchMutationRequiresReload;
  });
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") {
      updateMatchTimer();
      refreshCurrentMatch();
    }
  });
  window.addEventListener("offline", () => {
    if (!matchData?.match?.id) return;
    setStatus("Connection lost. Scoreboard changes are paused. If a save was in flight, reload the saved match to check its status before submitting again.", "error");
  });
  window.addEventListener("online", () => {
    if (!matchData?.match?.id) return;
    if (matchMutationRequiresReload) {
      setStatus("Connection restored. Reload the saved match to verify the previous action before continuing.", "error");
      return;
    }
    setStatus("Connection restored. Checking the saved match…", "pending");
    refreshCurrentMatch();
  });
  window.addEventListener("pagehide", () => {
    if (matchData?.match?.id) matchRecoveryRefreshRequired = true;
    matchLoadGeneration++;
    if (matchPollTimer) window.clearInterval(matchPollTimer);
    if (matchClockTimer) window.clearInterval(matchClockTimer);
    if (scoringHeartbeatTimer) window.clearInterval(scoringHeartbeatTimer);
    matchPollTimer = null;
    matchClockTimer = null;
    scoringHeartbeatTimer = null;
  });
  window.addEventListener("pageshow", (event) => {
    if (!event.persisted || !matchData?.match?.id) return;
    // A back-forward-cache restore may have paused timers and left the
    // scoreboard's operator/lease state stale. Read authoritative state first;
    // renderMatch will restart only the timers permitted by that fresh state.
    matchRecoveryRefreshRequired = true;
    void loadMatch(matchData.match.id, { quiet: true }).catch((error) => {
      setStatus(error.message || "The saved match could not be refreshed after returning to the scoreboard.", "error");
    });
  });

  async function initialise() {
    await loadSession();
    bindGuestMatchForms();
    const search = new URLSearchParams(window.location.search);
    const matchId = search.get("id");
    filterLeagueId = search.get("leagueId");
    const requestedFilters = matchListFilters(search);
    previousMatches = requestedFilters.completedOnly;
    const scheduledMatches = requestedFilters.status === "scheduled";
    typeFilter = requestedFilters.type;
    if (matchId) {
      if (setupPanel) setupPanel.hidden = true;
      try {
        await loadMatch(matchId);
        if (search.get("recover") === "1") {
          setStatus(authoritativeRecoveryStatusMessage(matchData?.match?.status), "success");
        }
      }
      catch (error) { setStatus(error.message, "error"); }
      return;
    }
    if (previousMatches) {
      document.title = "Previous Matches | BREAK DISH";
      title.innerHTML = "PREVIOUS<br><em>MATCHES.</em>";
      sectionTitle.innerHTML = "COMPLETED<br><span>RESULTS.</span>";
      sectionKicker.textContent = "PREVIOUS MATCHES";
      intro.textContent = "Completed match scores and final details from leagues and competitions.";
      page.querySelector(".match-hero > p").textContent = "Browse finished matches and their confirmed final scores. Open any match to review its read-only result and frame details.";
      page.querySelector("[data-nav-previous-matches]")?.setAttribute("aria-current", "page");
      if (typeFilter === "singles_league") {
        title.replaceChildren(document.createTextNode("SINGLES "), document.createElement("br"));
        const emphasis = document.createElement("em"); emphasis.textContent = "RESULTS."; title.append(emphasis);
        sectionTitle.replaceChildren(document.createTextNode("COMPLETED "));
        const resultSpan = document.createElement("span"); resultSpan.textContent = "SINGLES MATCHES."; sectionTitle.append(resultSpan);
        intro.textContent = "Published, completed Singles League matches. Open a result to review the permission-checked frame record.";
      }
    } else if (filterLeagueId) {
      title.innerHTML = "LEAGUE<br><em>MATCHES.</em>";
      sectionTitle.innerHTML = "FIXTURES<br><span>&amp; RESULTS.</span>";
      sectionKicker.textContent = "LEAGUE MATCHES";
      intro.textContent = "Fixtures and recorded results for this league will appear here when organisers publish them.";
      const competitionLink = page.querySelector("[data-match-league-link]");
      if (competitionLink) competitionLink.href = `competition.html?id=${encodeURIComponent(filterLeagueId)}`;
    } else if (typeFilter === "singles_league") {
      title.replaceChildren(document.createTextNode("SINGLES "), document.createElement("br"));
      const emphasis = document.createElement("em"); emphasis.textContent = "MATCHES."; title.append(emphasis);
      sectionTitle.replaceChildren(document.createTextNode("SINGLES "));
      const matchSpan = document.createElement("span"); matchSpan.textContent = "FIXTURES & RESULTS."; sectionTitle.append(matchSpan);
      sectionKicker.textContent = "SINGLES LEAGUE";
      intro.textContent = "Published Singles League schedules and results. Open a match to see its real Race-to progress and authorized scoring actions.";
    } else if (typeFilter === "casual_singles") {
      document.title = "Casual Singles | BREAK DISH";
      title.replaceChildren(document.createTextNode("CASUAL "), document.createElement("br"));
      const emphasis = document.createElement("em"); emphasis.textContent = "SINGLES."; title.append(emphasis);
      sectionTitle.replaceChildren(document.createTextNode("PRIVATE "));
      const resultSpan = document.createElement("span"); resultSpan.textContent = "GUEST MATCHES."; sectionTitle.append(resultSpan);
      sectionKicker.textContent = "OWNER-ONLY / NON-OFFICIAL";
      intro.textContent = "Casual Singles guest matches remain private to their registered creator and separate from official league results and rankings.";
    } else if (scheduledMatches) {
      document.title = "Fixtures | BREAK DISH";
      title.replaceChildren(document.createTextNode("SCHEDULED "), document.createElement("br"));
      const emphasis = document.createElement("em"); emphasis.textContent = "FIXTURES."; title.append(emphasis);
      sectionTitle.replaceChildren(document.createTextNode("UPCOMING "));
      const fixtureSpan = document.createElement("span"); fixtureSpan.textContent = "FIXTURES."; sectionTitle.append(fixtureSpan);
      sectionKicker.textContent = "SCHEDULED MATCHES";
      intro.textContent = "Published matches with scheduled status. Open a saved fixture to review its Match Centre details.";
      page.querySelector(".match-hero > p").textContent = "Browse scheduled competition fixtures published by their organisers. Private Practice sessions and restricted event details remain permission-checked by the Match Engine.";
    }
    if (typeFilter === "practice") showPracticeExperience({ completedOnly: previousMatches });
    if (!previousMatches && !filterLeagueId && !["practice", "casual_singles"].includes(typeFilter)) await loadSinglesFixtureSetup();
    if (typeFilter === "practice" && !signedIn) {
      setStatus(practiceEmptyState({ signedIn: false, completedOnly: previousMatches }), "success");
      return;
    }
    setStatus(typeFilter === "practice"
      ? previousMatches ? "Loading your completed Practice Matches…" : "Loading your private Practice Matches…"
      : typeFilter === "casual_singles" ? "Loading your private Casual Singles matches…"
      : previousMatches ? "Loading completed matches…" : scheduledMatches ? "Loading scheduled fixtures…" : filterLeagueId ? "Loading this league’s matches…" : "Loading public matches…", "pending");
    try {
      const filters = new URLSearchParams();
      if (filterLeagueId) filters.set("leagueId", filterLeagueId);
      if (requestedFilters.status) filters.set("status", requestedFilters.status);
      if (typeFilter) filters.set("type", typeFilter);
      const query = filters.toString();
      const endpoint = query ? `/api/matches?${query}` : "/api/matches";
      const payload = await request(endpoint);
      if (filterLeagueId && payload.matches?.[0]?.leagueName) {
        intro.textContent = `${payload.matches[0].leagueName}: fixtures and recorded results published by league organisers.`;
      }
      renderMatchList(payload.matches || []);
    } catch (error) {
      setStatus(error instanceof TypeError ? "We couldn't reach the match service. Please try again later." : error.message, "error");
    }
  }

  initialise();
}
