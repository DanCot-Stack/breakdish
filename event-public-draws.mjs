const EVENT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function selectPublicDrawEvents(events) {
  return Array.isArray(events)
    ? events.filter((event) => event && EVENT_ID.test(String(event.id || ""))
      && event.publicationStatus === "published" && event.lifecycleStatus !== "cancelled")
    : [];
}

export function formatPublicFixtureResult(fixture) {
  if (fixture?.matchStatus !== "completed" || !fixture.result ||
      typeof fixture.result !== "object" || Array.isArray(fixture.result)) return null;
  const { score, winnerSide } = fixture.result;
  if (!Array.isArray(score) || score.length !== 2 ||
      !score.every((value) => Number.isSafeInteger(value) && value >= 0) ||
      ![1, 2].includes(winnerSide)) return null;
  const winner = winnerSide === 1 ? fixture.sideOne : fixture.sideTwo;
  if (typeof winner !== "string" || !winner.trim()) return null;
  return `Final result: ${score[0]}–${score[1]} · Winner: ${winner.trim()}`;
}

export function formatPublicFixtureStatus(fixture) {
  const labels = {
    scheduled: "Scheduled",
    in_progress: "Live",
    awaiting_confirmation: "Awaiting result confirmation",
    disputed: "Result disputed"
  };
  return typeof fixture?.matchStatus === "string" && Object.hasOwn(labels, fixture.matchStatus)
    ? labels[fixture.matchStatus] : null;
}

/** Distinguish a real first-round bye from a fixture waiting on an earlier winner. */
export function formatPublicFixtureSides(fixture) {
  const sideLabel = (value) => typeof value === "string" && value.trim()
    ? value.trim()
    : fixture?.awaitsWinners === true ? "Awaiting winner" : "Bye";
  return `${sideLabel(fixture?.sideOne)} vs ${sideLabel(fixture?.sideTwo)}`;
}

export function createPublicDrawClient(request) {
  if (typeof request !== "function") throw new TypeError("A BREAK DISH event API request function is required.");
  return Object.freeze({
    async listEvents() {
      const { response, payload } = await request("/api/tournaments", { method: "GET", cache: "no-store" });
      if (!response?.ok || !Array.isArray(payload?.events)) throw new Error("Published events could not be loaded.");
      return selectPublicDrawEvents(payload.events);
    },
    async listConfirmedDraws(eventId) {
      if (typeof eventId !== "string" || !EVENT_ID.test(eventId)) throw new TypeError("Choose a valid public event.");
      const { response, payload } = await request(`/api/tournaments/${encodeURIComponent(eventId)}/draws`, { method: "GET", cache: "no-store" });
      if (!response?.ok || !Array.isArray(payload?.draws)) throw new Error("Published event draws could not be loaded.");
      return payload.draws.filter((draw) => draw?.status === "confirmed");
    }
  });
}

export function installPublicEventDrawViewer(documentRef = document, api = window.BreakDishApi) {
  const root = documentRef.querySelector("[data-public-event-draws]");
  if (!root) return;
  const status = root.querySelector("[data-public-draw-status]");
  const select = root.querySelector("[data-public-draw-event]");
  const output = root.querySelector("[data-public-draw-output]");
  const refresh = root.querySelector("[data-public-draw-refresh]");
  if (!api?.request || !status || !select || !output || !refresh) {
    if (status) status.textContent = "Published draw viewing is unavailable in this page context.";
    return;
  }
  const client = createPublicDrawClient(api.request);
  let events = [];

  function text(parent, tag, value) {
    const element = documentRef.createElement(tag);
    element.textContent = value;
    parent.append(element);
    return element;
  }

  async function loadDraws() {
    output.replaceChildren();
    const event = events.find((item) => item.id === select.value);
    if (!event) {
      status.textContent = "Choose a published event to view its confirmed draw.";
      status.dataset.state = "pending";
      return;
    }
    status.textContent = "Loading confirmed event draws…";
    status.dataset.state = "pending";
    try {
      const draws = await client.listConfirmedDraws(event.id);
      for (const draw of draws) {
        const card = documentRef.createElement("article");
        card.className = "registration-entry";
        text(card, "h3", `${event.name} · Draw v${draw.version}`);
        text(card, "p", `${draw.entrants.length} entrants · ${draw.fixtures.length} fixtures · ${draw.competitionFormat.replaceAll("_", " ")}`);
        if (draw.entrants.length) {
          const entrants = documentRef.createElement("ol");
          for (const entrant of draw.entrants) text(entrants, "li", `Position ${entrant.position}: ${entrant.label}`);
          card.append(entrants);
        }
        if (draw.fixtures.length) {
          const fixtures = documentRef.createElement("ol");
          for (const fixture of draw.fixtures) {
            const sides = formatPublicFixtureSides(fixture);
            const awaiting = fixture.awaitsWinners ? " · awaits prior-round winner(s)" : "";
            const scheduled = fixture.scheduledAt ? ` · ${new Date(fixture.scheduledAt).toLocaleString()}` : "";
            const item = text(fixtures, "li", `Round ${fixture.round}, fixture ${fixture.number}: ${sides}${awaiting}${scheduled}`);
            const fixtureStatus = formatPublicFixtureStatus(fixture);
            if (fixtureStatus) {
              const badge = text(item, "span", fixtureStatus);
              badge.className = fixture.matchStatus === "in_progress"
                ? "event-public-fixture-status event-public-fixture-status--live"
                : "event-public-fixture-status";
            }
            const finalResult = formatPublicFixtureResult(fixture);
            if (finalResult) {
              const result = text(item, "span", finalResult);
              result.className = "event-public-fixture-result";
            }
          }
          card.append(fixtures);
        }
        output.append(card);
      }
      status.dataset.state = "success";
      status.textContent = draws.length
        ? "Showing event-confirmed draw versions for this published event. The event service hides drafts and superseded versions."
        : "No confirmed draw is available for this event yet.";
    } catch {
      status.dataset.state = "error";
      status.textContent = "Published event draws could not be loaded. Refresh the page and try again.";
    }
  }

  async function loadEvents() {
    status.textContent = "Loading published events…";
    status.dataset.state = "pending";
    select.disabled = true;
    output.replaceChildren();
    try {
      events = await client.listEvents();
      select.replaceChildren();
      const placeholder = documentRef.createElement("option");
      placeholder.value = "";
      placeholder.textContent = "Choose a published event";
      select.append(placeholder);
      for (const event of events) {
        const option = documentRef.createElement("option");
        option.value = event.id;
        option.textContent = `${event.name || "Unnamed event"} · ${event.eventKind === "flyer" ? "Flyer" : "Tournament"}`;
        select.append(option);
      }
      select.disabled = false;
      status.dataset.state = events.length ? "success" : "pending";
      status.textContent = events.length ? "Only published events can be selected. Only confirmed draw versions are displayed." : "No published event draws are available yet.";
      await loadDraws();
    } catch {
      select.disabled = true;
      status.dataset.state = "error";
      status.textContent = "Published events could not be loaded. Refresh the page and try again.";
    }
  }

  select.addEventListener("change", loadDraws);
  refresh.addEventListener("click", loadEvents);
  loadEvents();
}

if (typeof document !== "undefined") installPublicEventDrawViewer();
