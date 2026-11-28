const PUBLIC_MATCH_TYPES = new Set(["team_league", "singles_league", "doubles_league"]);

export function selectPublicLiveMatches(matches) {
  return Array.isArray(matches)
    ? matches.filter((match) => match?.publicSummary === true && match.status === "live")
    : [];
}

export function selectPublicScheduledMatches(matches) {
  return Array.isArray(matches)
    ? matches.filter((match) => match?.isOfficial === true
      && match.testOnly !== true
      && PUBLIC_MATCH_TYPES.has(match.type)
      && match.status === "scheduled")
    : [];
}

export function selectOwnCompletedResults(matches) {
  return Array.isArray(matches)
    ? matches.filter((match) => match?.isOfficial === true
      && match.testOnly !== true
      && PUBLIC_MATCH_TYPES.has(match.type)
      && match.status === "completed")
    : [];
}

export function selectPublicLatestResults(matches) {
  return (Array.isArray(matches) ? matches : [])
    .filter((match) => match?.isOfficial === true
      && match.testOnly !== true
      && PUBLIC_MATCH_TYPES.has(match.type)
      && match.status === "completed"
      && typeof match.completedAt === "string"
      && Number.isFinite(Date.parse(match.completedAt)))
    .sort((left, right) => Date.parse(right.completedAt) - Date.parse(left.completedAt)
      || String(left.id).localeCompare(String(right.id)))
    .slice(0, 5);
}

export function selectPublicTournaments(events) {
  return Array.isArray(events)
    ? events.filter((event) => event?.publicationStatus === "published"
      && event.lifecycleStatus !== "cancelled")
    : [];
}

export function selectVerifiedVenues(venues) {
  return Array.isArray(venues)
    ? venues.filter((venue) => venue?.verificationStatus === "verified")
    : [];
}

export function validCoordinates(value) {
  return Boolean(value && Number.isFinite(Number(value.latitude)) && Number(value.latitude) >= -90
    && Number(value.latitude) <= 90 && Number.isFinite(Number(value.longitude))
    && Number(value.longitude) >= -180 && Number(value.longitude) <= 180);
}

export function coordinatesFromGeolocation(position) {
  const coordinates = position?.coords;
  if (typeof coordinates?.latitude !== "number" || typeof coordinates?.longitude !== "number") return null;
  const result = { latitude: Number(coordinates?.latitude), longitude: Number(coordinates?.longitude) };
  return validCoordinates(result) ? result : null;
}

export function geolocationFailureMessage(code) {
  if (code === 1) return "Location permission was denied. You can still browse all public matches.";
  if (code === 3) return "Location lookup timed out. Try again when ready.";
  return "Your location is currently unavailable. No location was used.";
}

export function requestGeolocation(geolocation, onSuccess, onFailure) {
  if (typeof geolocation?.getCurrentPosition !== "function") {
    onFailure(null);
    return;
  }
  try {
    geolocation.getCurrentPosition(onSuccess, onFailure, {
      enableHighAccuracy: false, timeout: 12000, maximumAge: 60000
    });
  } catch {
    onFailure(null);
  }
}

export function distanceMiles(origin, destination) {
  if (!validCoordinates(origin) || !validCoordinates(destination)) return null;
  const radians = (degrees) => degrees * Math.PI / 180;
  const latitudeDelta = radians(Number(destination.latitude) - Number(origin.latitude));
  const longitudeDelta = radians(Number(destination.longitude) - Number(origin.longitude));
  const originLatitude = radians(Number(origin.latitude));
  const destinationLatitude = radians(Number(destination.latitude));
  const haversine = Math.sin(latitudeDelta / 2) ** 2
    + Math.cos(originLatitude) * Math.cos(destinationLatitude) * Math.sin(longitudeDelta / 2) ** 2;
  return 3958.7613 * 2 * Math.atan2(Math.sqrt(haversine), Math.sqrt(Math.max(0, 1 - haversine)));
}

const NEARBY_PUBLIC_TYPES = new Set(["team_league", "singles_league", "doubles_league"]);
export function selectNearbyMatches(matches, origin, radiusMiles, status) {
  if (!validCoordinates(origin) || ![10, 25, 50].includes(Number(radiusMiles)) || !["live", "scheduled"].includes(status)) return [];
  return (Array.isArray(matches) ? matches : [])
    .filter((match) => match?.publicSummary === true && match?.isOfficial === true
      && match?.testOnly !== true && NEARBY_PUBLIC_TYPES.has(match?.type) && match?.status === status
      && match?.venueLocation?.verificationStatus === "verified"
      && match?.venueLocation?.publiclyAccessible === true && validCoordinates(match.venueLocation))
    .map((match) => ({ ...match, distanceMiles: distanceMiles(origin, match.venueLocation) }))
    .filter((match) => match.distanceMiles != null && match.distanceMiles <= Number(radiusMiles))
    .sort((left, right) => left.distanceMiles - right.distanceMiles || String(left.id).localeCompare(String(right.id)));
}

export function countUnmappedPublicMatches(matches, status) {
  return (Array.isArray(matches) ? matches : []).filter((match) => match?.publicSummary === true
    && match?.isOfficial === true && match?.testOnly !== true && NEARBY_PUBLIC_TYPES.has(match?.type)
    && match.status === status && (!match.venueLocation || match.venueLocation.verificationStatus !== "verified"
      || match.venueLocation.publiclyAccessible !== true || !validCoordinates(match.venueLocation))).length;
}

function displaySide(team, fallback) {
  if (typeof fallback === "string" && fallback.trim()) return fallback.trim();
  if (typeof team === "string" && team.trim()) return team.trim();
  if (team && typeof team === "object" && typeof team.name === "string") return team.name;
  return "Side details unavailable";
}

function displayDate(value) {
  if (typeof value !== "string") return "Schedule details unavailable";
  const date = new Date(value);
  return Number.isFinite(date.valueOf())
    ? date.toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" })
    : "Schedule details unavailable";
}

function makeElement(tag, className, text) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text !== undefined) element.textContent = String(text);
  return element;
}

function setStatus(element, message, state = "ready") {
  if (!element) return;
  element.textContent = message;
  element.dataset.state = state;
  element.hidden = false;
}

function setEmpty(element, visible, message) {
  if (!element) return;
  if (message) {
    const text = element.querySelector("h3, h4, p");
    if (text) text.textContent = message;
  }
  element.hidden = !visible;
}

function showUnavailable(status, empty, heading, detail) {
  if (!empty) {
    setStatus(status, heading, "error");
    return;
  }
  if (status) status.hidden = true;
  empty.hidden = false;
  empty.dataset.state = "error";
  empty.setAttribute("role", "status");
  empty.setAttribute("aria-live", "polite");
  const title = empty.querySelector("h3, h4");
  const copy = empty.querySelector("p");
  if (title) title.textContent = heading;
  if (copy) copy.textContent = title ? detail : `${heading} ${detail}`;
}

async function safeGet(path) {
  if (typeof window.BreakDishApi?.request !== "function") throw new Error("API unavailable");
  const { response, payload } = await window.BreakDishApi.request(path, { method: "GET" });
  return { ok: response.ok, status: response.status, payload: payload && typeof payload === "object" ? payload : {} };
}

function appendDataRow(container, { title, detail, trailing, href }) {
  if (!container) return;
  const row = document.createElement(href ? "a" : "div");
  row.className = "home-data-row";
  if (href) row.href = href;
  const copy = makeElement("span", "home-data-row-copy");
  copy.append(makeElement("strong", "", title));
  copy.append(makeElement("small", "", detail));
  row.append(copy);
  if (trailing) row.append(makeElement("em", "", trailing));
  container.append(row);
}

function setupCarousel(matches) {
  const carousel = document.querySelector("[data-live-carousel]");
  const controls = document.querySelector('[data-carousel-controls="live"]');
  const previous = document.querySelector('[data-carousel-previous="live"]');
  const next = document.querySelector('[data-carousel-next="live"]');
  const dots = document.querySelector("[data-live-dots]");
  if (!carousel || !controls || !dots) return;
  carousel.replaceChildren();
  dots.replaceChildren();
  for (const match of matches) {
    const card = makeElement("article", "home-live-card");
    const link = makeElement("a", "", undefined);
    link.href = `live-matches.html#match-${encodeURIComponent(String(match.id || ""))}`;
    link.setAttribute("aria-label", "View public live match");
    link.append(makeElement("span", "home-match-status", "LIVE · VERIFIED PUBLIC SCORE"));
    const sides = makeElement("span", "home-live-sides");
    sides.append(makeElement("span", "", displaySide(match.homeTeam, match.homeSideName)));
    sides.append(makeElement("strong", "", `${Number.isFinite(Number(match.homeScore)) ? Number(match.homeScore) : "–"} : ${Number.isFinite(Number(match.awayScore)) ? Number(match.awayScore) : "–"}`));
    sides.append(makeElement("span", "", displaySide(match.awayTeam, match.awaySideName)));
    link.append(sides);
    link.append(makeElement("small", "", "Public match summary"));
    card.append(link);
    carousel.append(card);
  }
  controls.hidden = false;
  if (previous) previous.disabled = matches.length < 2;
  if (next) next.disabled = matches.length < 2;
  matches.forEach((_, index) => {
    const dot = document.createElement("button");
    dot.type = "button";
    dot.setAttribute("aria-label", `Show live match ${index + 1}`);
    dot.setAttribute("aria-current", index === 0 ? "true" : "false");
    dot.addEventListener("click", () => {
      carousel.children[index]?.scrollIntoView({ behavior: "smooth", block: "nearest", inline: "start" });
    });
    dots.append(dot);
  });
  let current = 0;
  const move = (direction) => {
    if (!matches.length) return;
    current = (current + direction + matches.length) % matches.length;
    carousel.children[current]?.scrollIntoView({ behavior: "smooth", block: "nearest", inline: "start" });
    [...dots.children].forEach((dot, index) => dot.setAttribute("aria-current", String(index === current)));
  };
  previous?.addEventListener("click", () => move(-1));
  next?.addEventListener("click", () => move(1));
}

async function loadPublicLiveCarousel() {
  const status = document.querySelector("[data-live-status]");
  const empty = document.querySelector("[data-live-empty]");
  try {
    const { ok, payload } = await safeGet("/api/matches/live");
    if (!ok) throw new Error("request failed");
    const matches = selectPublicLiveMatches(payload.matches);
    setupCarousel(matches);
    status.hidden = true;
    setEmpty(empty, matches.length === 0, matches.length ? "" : "No public matches are live right now.");
  } catch {
    setupCarousel([]);
    showUnavailable(status, empty, "Live match availability could not be checked.", "No verified live scores are displayed until the public feed is available.");
  }
}

async function loadUpcomingFixtures() {
  const status = document.querySelector("[data-fixtures-status]");
  const empty = document.querySelector("[data-fixtures-empty]");
  const list = document.querySelector("[data-home-fixtures]");
  try {
    const { ok, payload } = await safeGet("/api/matches?status=scheduled");
    if (!ok) throw new Error("request failed");
    const matches = selectPublicScheduledMatches(payload.matches);
    list?.replaceChildren();
    for (const match of matches.slice(0, 4)) {
      if (!match.id) continue;
      appendDataRow(list, {
        title: `${displaySide(match.homeTeam, match.homeSideName)} vs ${displaySide(match.awayTeam, match.awaySideName)}`,
        detail: `${match.leagueName || "Official league fixture"} · ${displayDate(match.scheduledAt)}`,
        trailing: "FIXTURE",
        href: `match.html?id=${encodeURIComponent(String(match.id))}`
      });
    }
    if (status) status.hidden = true;
    setEmpty(empty, !list?.childElementCount);
  } catch {
    if (list) list.replaceChildren();
    showUnavailable(status, empty, "Fixture availability could not be checked.", "No fixture information is displayed until the public match service is available.");
  }
}

async function loadLatestResults() {
  const status = document.querySelector("[data-latest-results-status]");
  const empty = document.querySelector("[data-latest-results-empty]");
  const list = document.querySelector("[data-latest-results]");
  try {
    const { ok, payload } = await safeGet("/api/public/results/latest");
    if (!ok) throw new Error("request failed");
    const matches = selectPublicLatestResults(payload.matches);
    list?.replaceChildren();
    for (const match of matches.slice(0, 4)) {
      if (!match.id) continue;
      appendDataRow(list, {
        title: `${displaySide(match.homeTeam, match.homeSideName)} vs ${displaySide(match.awayTeam, match.awaySideName)}`,
        detail: `${match.leagueName || "Official league match"} · ${displayDate(match.completedAt)}`,
        trailing: `${Number(match.homeScore) || 0} : ${Number(match.awayScore) || 0}`,
        href: `match.html?id=${encodeURIComponent(String(match.id))}`
      });
    }
    if (status) status.hidden = true;
    setEmpty(empty, !list?.childElementCount);
  } catch {
    if (list) list.replaceChildren();
    showUnavailable(status, empty, "Result availability could not be checked.", "No scores are displayed until verified public results are available.");
  }
}

const nearbyState = { location: null, radius: 25, live: null, upcoming: null };

function setNearbyEmpty(kind, heading, copy, error = false) {
  const empty = document.querySelector(kind === "live" ? "[data-near-live-empty]" : "[data-upcoming-empty]");
  if (!empty) return;
  const title = empty.querySelector("h3");
  const detail = empty.querySelector("p");
  if (title) title.textContent = heading;
  if (detail) detail.textContent = copy;
  empty.hidden = false;
  if (error) empty.dataset.state = "error";
  else delete empty.dataset.state;
}

function renderNearby(kind) {
  const live = kind === "live";
  const status = document.querySelector(live ? "[data-near-live-status]" : "[data-upcoming-status]");
  const empty = document.querySelector(live ? "[data-near-live-empty]" : "[data-upcoming-empty]");
  const list = document.querySelector(live ? "[data-near-live-list]" : "[data-upcoming-list]");
  const dataset = nearbyState[kind];
  if (!status || !empty || !list) return;
  list.replaceChildren();
  if (!dataset) {
    status.hidden = true;
    setNearbyEmpty(kind, live ? "Live match availability could not be checked." : "Fixture availability could not be checked.",
      "The public nearby-match service is unavailable. Try again when the connection is restored.", true);
    return;
  }
  if (!nearbyState.location) {
    status.hidden = true;
    setNearbyEmpty(kind, "Use My Location to find public matches nearby.",
      "Your location stays on this device. You can clear it at any time; postcode lookup is pending a local licensed dataset.");
    return;
  }
  const statusValue = live ? "live" : "scheduled";
  const found = selectNearbyMatches(dataset, nearbyState.location, nearbyState.radius, statusValue);
  for (const match of found.slice(0, 5)) {
    const venue = match.venueLocation;
    const venueLabel = [venue.name, venue.town, venue.postcode].filter((part) => typeof part === "string" && part.trim()).join(" · ");
    const details = live
      ? `${venueLabel} · Public score ${Number(match.homeScore) || 0} : ${Number(match.awayScore) || 0}`
      : `${displayDate(match.scheduledAt)} · ${venueLabel} · Confirmed fixture`;
    appendDataRow(list, {
      title: `${displaySide(match.homeTeam, match.homeSideName)} vs ${displaySide(match.awayTeam, match.awaySideName)}`,
      detail: details,
      trailing: `≈ ${match.distanceMiles.toFixed(1)} mi · ${live ? "LIVE" : "UPCOMING"}`,
      href: `match.html?id=${encodeURIComponent(String(match.id))}`
    });
  }
  status.hidden = true;
  if (found.length) {
    empty.hidden = true;
    return;
  }
  const unmapped = countUnmappedPublicMatches(dataset, statusValue);
  if (unmapped) {
    setNearbyEmpty(kind, "Some public matches cannot be distance-ranked yet.",
      `${unmapped} eligible ${live ? "live match" : "upcoming fixture"}${unmapped === 1 ? " has" : "es have"} no current verified public venue point. Legacy venue text remains available in the regular public listings.`);
  } else {
    setNearbyEmpty(kind, `No public ${live ? "live matches" : "upcoming fixtures"} within ${nearbyState.radius} miles.`,
      "Try another radius, or check again later for eligible matches at verified public venues.");
  }
}

function renderNearbyBoth() {
  renderNearby("live");
  renderNearby("upcoming");
}

async function loadNearbyMatches() {
  const status = document.querySelector("[data-location-status]");
  const liveStatus = document.querySelector("[data-near-live-status]");
  const upcomingStatus = document.querySelector("[data-upcoming-status]");
  const [liveResult, upcomingResult] = await Promise.allSettled([
    safeGet("/api/public/matches/nearby?kind=live"),
    safeGet("/api/public/matches/nearby?kind=upcoming")
  ]);
  nearbyState.live = liveResult.status === "fulfilled" && liveResult.value.ok
    && Array.isArray(liveResult.value.payload.matches) ? liveResult.value.payload.matches : null;
  nearbyState.upcoming = upcomingResult.status === "fulfilled" && upcomingResult.value.ok
    && Array.isArray(upcomingResult.value.payload.matches) ? upcomingResult.value.payload.matches : null;
  const hasFailure = nearbyState.live === null || nearbyState.upcoming === null;
  if (status) setStatus(status, hasFailure
    ? "Nearby public matches could not be loaded. No location has been sent."
    : "Choose Use My Location to calculate distances privately on this device.", hasFailure ? "error" : "ready");
  if (liveStatus) liveStatus.hidden = nearbyState.live !== null;
  if (upcomingStatus) upcomingStatus.hidden = nearbyState.upcoming !== null;
  renderNearbyBoth();
}

function requestVisitorLocation() {
  const status = document.querySelector("[data-location-status]");
  const button = document.querySelector("[data-use-location]");
  const clear = document.querySelector("[data-clear-location]");
  nearbyState.location = null;
  if (clear) clear.hidden = true;
  if (!navigator.geolocation) {
    if (status) setStatus(status, "Location is unavailable in this browser. No location was collected.", "error");
    renderNearbyBoth();
    return;
  }
  if (button) button.disabled = true;
  if (status) setStatus(status, "Waiting for your location permission…");
  const onFailure = (error) => {
    if (button) button.disabled = false;
    if (status) setStatus(status, geolocationFailureMessage(error?.code), "error");
    nearbyState.location = null;
    if (clear) clear.hidden = true;
    renderNearbyBoth();
  };
  requestGeolocation(navigator.geolocation, (position) => {
      const location = coordinatesFromGeolocation(position);
      if (button) button.disabled = false;
      if (!location) {
        if (status) setStatus(status, "The browser returned an invalid location. No location was used.", "error");
        renderNearbyBoth();
        return;
      }
      nearbyState.location = location;
      if (status) setStatus(status, "Approximate distances calculated on this device. Your coordinates were not sent or saved.");
      if (clear) clear.hidden = false;
      renderNearbyBoth();
  }, onFailure);
}

function bindNearbyControls() {
  document.querySelector("[data-use-location]")?.addEventListener("click", requestVisitorLocation);
  document.querySelector("[data-clear-location]")?.addEventListener("click", () => {
    nearbyState.location = null;
    const clear = document.querySelector("[data-clear-location]");
    if (clear) clear.hidden = true;
    const status = document.querySelector("[data-location-status]");
    if (status) setStatus(status, "Location cleared from this page. Nothing was stored.");
    renderNearbyBoth();
  });
  document.querySelector("[data-nearby-radius]")?.addEventListener("change", (event) => {
    const radius = Number(event.currentTarget.value);
    if (![10, 25, 50].includes(radius)) return;
    nearbyState.radius = radius;
    renderNearbyBoth();
  });
}

async function loadLeagues() {
  const status = document.querySelector("[data-leagues-status]");
  const empty = document.querySelector("[data-leagues-empty]");
  const list = document.querySelector("[data-home-leagues]");
  try {
    const { ok, payload } = await safeGet("/api/leagues");
    if (!ok) throw new Error("request failed");
    const leagues = Array.isArray(payload.leagues) ? payload.leagues : [];
    for (const league of leagues.slice(0, 3)) {
      appendDataRow(list, { title: league.name || "League", detail: league.location || "UK league", trailing: "View", href: "join-league.html" });
    }
    status.hidden = true;
    setEmpty(empty, leagues.length === 0);
  } catch {
    showUnavailable(status, empty, "League availability could not be checked.", "Try again when the public league service is available.");
  }
}

async function loadTournaments() {
  const status = document.querySelector("[data-tournaments-status]");
  const empty = document.querySelector("[data-tournaments-empty]");
  const list = document.querySelector("[data-home-tournaments]");
  try {
    const { ok, payload } = await safeGet("/api/tournaments");
    if (!ok) throw new Error("request failed");
    const events = selectPublicTournaments(payload.events);
    for (const event of events.slice(0, 3)) {
      appendDataRow(list, { title: event.name || "Published event", detail: `${event.eventKind === "flyer" ? "Flyer" : "Tournament"} · ${displayDate(event.startsAt)}`, trailing: "Published", href: "events.html" });
    }
    status.hidden = true;
    setEmpty(empty, events.length === 0);
  } catch {
    showUnavailable(status, empty, "Event availability could not be checked.", "Try again when the published-event service is available.");
  }
}

async function loadVenues() {
  const status = document.querySelector("[data-venues-status]");
  const empty = document.querySelector("[data-venues-empty]");
  const list = document.querySelector("[data-home-venues]");
  try {
    const { ok, payload } = await safeGet("/api/venues?limit=3");
    if (!ok) throw new Error("request failed");
    const venues = selectVerifiedVenues(payload.venues);
    for (const venue of venues.slice(0, 3)) {
      appendDataRow(list, { title: venue.name || "Verified venue", detail: [venue.town, venue.postcode].filter(Boolean).join(" · ") || "Verified pool venue", trailing: "Verified", href: "venue-finder.html" });
    }
    status.hidden = true;
    setEmpty(empty, venues.length === 0);
  } catch {
    showUnavailable(status, empty, "Venue availability could not be checked.", "Try again when the verified-venue service is available.");
  }
}

async function loadPersonalSections() {
  const leagueStatus = document.querySelector("[data-my-leagues-status]");
  const resultStatus = document.querySelector("[data-my-results-status]");
  const leagueEmpty = document.querySelector("[data-my-leagues-empty]");
  const resultEmpty = document.querySelector("[data-my-results-empty]");
  const leagueList = document.querySelector("[data-my-leagues]");
  const resultList = document.querySelector("[data-my-results]");
  const leagueLink = document.querySelector("[data-my-leagues-link]");
  const resultLink = document.querySelector("[data-my-results-link]");
  try {
    const { ok: signedIn } = await safeGet("/api/me");
    if (!signedIn) {
      setStatus(leagueStatus, "Sign in to view your own leagues.");
      setStatus(resultStatus, "Sign in to view your own results.");
      return;
    }
    if (leagueLink) { leagueLink.href = "my-leagues.html"; leagueLink.textContent = "Open My Leagues"; }
    if (resultLink) { resultLink.href = "player-statistics.html?tab=history"; resultLink.textContent = "Open My Results"; }
    const [leaguesResult, historyResult] = await Promise.all([
      safeGet("/api/me/leagues"),
      safeGet("/api/me/matches?page=1&pageSize=5")
    ]);
    if (!leaguesResult.ok || !historyResult.ok) throw new Error("request failed");
    const leagues = Array.isArray(leaguesResult.payload.leagues) ? leaguesResult.payload.leagues : [];
    const matches = selectOwnCompletedResults(historyResult.payload.history?.matches);
    for (const league of leagues.slice(0, 3)) {
      appendDataRow(leagueList, { title: league.name || "Your league", detail: league.viewerRole || league.status || "Membership", trailing: "Member", href: "my-leagues.html" });
    }
    for (const match of matches.slice(0, 3)) {
      appendDataRow(resultList, {
        title: `${displaySide(match.homeTeam, match.homeSideName)} vs ${displaySide(match.awayTeam, match.awaySideName)}`,
        detail: displayDate(match.completedAt || match.scheduledAt),
        trailing: `${Number(match.homeScore) || 0} : ${Number(match.awayScore) || 0}`,
        href: "player-statistics.html?tab=history"
      });
    }
    setEmpty(leagueEmpty, leagues.length === 0);
    setEmpty(resultEmpty, matches.length === 0);
    leagueStatus.hidden = true;
    resultStatus.hidden = true;
  } catch {
    showUnavailable(leagueStatus, leagueEmpty, "Personal league information could not be checked.", "Try again after confirming your account connection.");
    showUnavailable(resultStatus, resultEmpty, "Personal match history could not be checked.", "Try again after confirming your account connection.");
  }
}

function setYear() {
  const year = document.querySelector("#year");
  if (year) year.textContent = String(new Date().getFullYear());
}

if (typeof document !== "undefined") {
  setYear();
  bindNearbyControls();
  const page = Promise.all([
    loadPublicLiveCarousel(), loadUpcomingFixtures(), loadLatestResults(), loadNearbyMatches(),
    loadLeagues(), loadTournaments(), loadVenues(), loadPersonalSections()
  ]);
  window.BreakDishHomepageReady = page;
}
