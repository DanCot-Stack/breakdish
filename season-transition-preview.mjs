import { buildSeasonTransitionProposal } from "./season-transition-planner.mjs";

const completedSeason = {
  id: "synthetic-summer-2026",
  name: "Synthetic Summer Season 2026",
  status: "completed",
  divisions: [
    {
      id: "synthetic-north",
      name: "Northern Cue Circuit",
      tierOrder: 1,
      finalTable: [
        { teamId: "team-amber", name: "Amber Breakers", position: 1 },
        { teamId: "team-corner", name: "Corner Pocket Club", position: 2 },
        { teamId: "team-eight", name: "Eight Ball Union", position: 3 },
        { teamId: "team-felt", name: "Felt & Found", position: 4 }
      ]
    },
    {
      id: "synthetic-south",
      name: "Southern Table League",
      tierOrder: 2,
      finalTable: [
        { teamId: "team-golden", name: "Golden Rail", position: 1 },
        { teamId: "team-red", name: "Red Triangle", position: 2 },
        { teamId: "team-side", name: "Side Pocket Six", position: 3 },
        { teamId: "team-velvet", name: "Velvet Baize", position: 4 }
      ]
    }
  ]
};

const candidates = completedSeason.divisions.flatMap((division) => division.finalTable.map((row) => ({
  id: row.teamId,
  name: row.name,
  currentDivisionId: division.id,
  eligible: true,
  registrationApproved: true,
  isNew: false
})));
const nextDivisions = [
  { id: "synthetic-next-north", name: "Northern Cue Circuit", tierOrder: 1, capacity: 4 },
  { id: "synthetic-next-south", name: "Southern Table League", tierOrder: 2, capacity: 4 }
];
let newTeamCounter = 0;

const sourceTables = document.querySelector("#source-tables");
const divisionConfig = document.querySelector("#division-config");
const teamDecisions = document.querySelector("#team-decisions");
const form = document.querySelector("#transition-form");
const status = document.querySelector("#transition-status");
const proposal = document.querySelector("#proposal");

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = String(text);
  return node;
}

function renderSourceTables() {
  sourceTables.replaceChildren();
  for (const division of completedSeason.divisions) {
    const card = element("article", "transition-division");
    card.append(element("h3", "", division.name));
    const list = document.createElement("ol");
    for (const team of division.finalTable) list.append(element("li", "", team.name));
    card.append(list);
    sourceTables.append(card);
  }
}

function renderDivisionConfig() {
  divisionConfig.replaceChildren();
  for (const division of nextDivisions) {
    const row = element("div", "transition-config-row");
    row.dataset.divisionId = division.id;
    const title = element("strong", "", `Division ${division.tierOrder}`);
    const nameLabel = element("label", "", "Custom division name");
    const name = document.createElement("input");
    name.value = division.name;
    name.maxLength = 100;
    name.required = true;
    name.setAttribute("aria-label", `Name for division ${division.tierOrder}`);
    name.addEventListener("input", () => {
      division.name = name.value;
      teamDecisions.querySelectorAll("select option").forEach((option) => {
        if (option.value === division.id) option.textContent = division.name || `Division ${division.tierOrder}`;
      });
      proposal.hidden = true;
    });
    nameLabel.append(name);
    const orderLabel = element("label", "", "Tier order");
    const order = document.createElement("input");
    order.type = "number"; order.min = "1"; order.step = "1"; order.value = String(division.tierOrder);
    order.setAttribute("aria-label", `Tier order for ${division.name}`);
    order.addEventListener("input", () => {
      division.tierOrder = Number(order.value);
      title.textContent = `Division ${order.value || "—"}`;
      proposal.hidden = true;
    });
    orderLabel.append(order);
    const capacityLabel = element("label", "", "Team capacity (blank = no fixed limit)");
    const capacity = document.createElement("input");
    capacity.type = "number"; capacity.min = "0"; capacity.step = "1";
    capacity.value = division.capacity === null ? "" : String(division.capacity);
    capacity.setAttribute("aria-label", `Team capacity for ${division.name}`);
    capacity.addEventListener("input", () => { division.capacity = capacity.value === "" ? null : Number(capacity.value); });
    capacityLabel.append(capacity);
    const remove = element("button", "button button-quiet", "Remove");
    remove.type = "button";
    remove.disabled = nextDivisions.length <= 1;
    remove.setAttribute("aria-label", `Remove ${division.name || `division ${division.tierOrder}`} from the local proposal`);
    remove.addEventListener("click", () => {
      if (nextDivisions.length <= 1) return;
      const index = nextDivisions.findIndex((entry) => entry.id === division.id);
      if (index >= 0) nextDivisions.splice(index, 1);
      renderDivisionConfig();
      renderTeamDecisions();
      proposal.hidden = true;
      status.textContent = "Division removed from the local proposal. Review each team's next-season choice again.";
    });
    row.append(title, nameLabel, orderLabel, capacityLabel, remove);
    divisionConfig.append(row);
  }
}

function renderTeamDecisions() {
  const previousSelections = new Map([...teamDecisions.querySelectorAll("[data-team-id] select")]
    .map((select) => [select.closest("[data-team-id]").dataset.teamId, select.value]));
  teamDecisions.replaceChildren();
  const heading = element("div", "transition-team-row transition-muted");
  heading.append(element("strong", "", "Team / source"), element("strong", "", "Final position"), element("strong", "", "Following-season decision"));
  teamDecisions.append(heading);
  for (const team of candidates) {
    const row = element("div", "transition-team-row");
    row.dataset.teamId = team.id;
    const info = element("div", "transition-team-name");
    info.append(element("strong", "", team.name));
    const currentName = team.currentDivisionId
      ? completedSeason.divisions.find((division) => division.id === team.currentDivisionId)?.name || "Completed season"
      : "New team candidate";
    info.append(element("small", "", `${currentName} · eligible: ${team.eligible ? "yes" : "no"} · registration approved: ${team.registrationApproved ? "yes" : "no"}`));
    const place = element("span", "", team.finalPosition == null ? "—" : `Position ${team.finalPosition}`);
    if (team.isNew) place.textContent = "New entry";
    const label = element("label", "", "Choose a division or removal");
    const select = document.createElement("select");
    select.setAttribute("aria-label", `Next-season decision for ${team.name}`);
    const prompt = element("option", "", "Choose a decision"); prompt.value = ""; select.append(prompt);
    for (const division of nextDivisions) {
      const option = element("option", "", division.name || `Division ${division.tierOrder}`);
      option.value = division.id; select.append(option);
    }
    const exclude = element("option", "", "Do not register next season"); exclude.value = "__exclude__"; select.append(exclude);
    const oldSelection = previousSelections.get(team.id);
    if ([...select.options].some((option) => option.value === oldSelection)) select.value = oldSelection;
    label.append(select);
    row.append(info, place, label);
    teamDecisions.append(row);
  }
}

function readDivisions() {
  return nextDivisions.map((division) => ({
    ...division,
    name: divisionConfig.querySelector(`[data-division-id="${CSS.escape(division.id)}"] input[aria-label^="Name"]`)?.value ?? division.name,
    tierOrder: Number(divisionConfig.querySelector(`[data-division-id="${CSS.escape(division.id)}"] input[aria-label^="Tier order"]`)?.value),
    capacity: (() => {
      const input = divisionConfig.querySelector(`[data-division-id="${CSS.escape(division.id)}"] input[aria-label^="Team capacity"]`);
      return input?.value === "" ? null : Number(input?.value);
    })()
  }));
}

function renderProposal(plan) {
  const divisionContainer = document.querySelector("#proposal-divisions");
  divisionContainer.replaceChildren();
  for (const division of plan.divisions) {
    const card = element("article", "transition-division");
    card.append(element("h3", "", division.divisionName));
    card.append(element("p", "", division.capacity === null
      ? `${division.assigned} assigned · no fixed team limit`
      : `${division.assigned} of ${division.capacity} places used · ${division.availablePlaces} available`));
    const list = document.createElement("ul");
    for (const team of division.teams) list.append(element("li", "", team.teamName));
    if (!division.teams.length) list.append(element("li", "", "No teams assigned"));
    card.append(list);
    divisionContainer.append(card);
  }
  const tableWrap = document.querySelector("#proposal-movements");
  tableWrap.replaceChildren();
  const table = document.createElement("table");
  const caption = element("caption", "", "Explicit team decisions for the synthetic following season");
  table.append(caption);
  const head = document.createElement("thead");
  const header = document.createElement("tr");
  for (const value of ["Team", "Completed-season division", "Final position", "Decision", "Following-season division"]) {
    const th = element("th", "", value); th.scope = "col"; header.append(th);
  }
  head.append(header); table.append(head);
  const body = document.createElement("tbody");
  for (const item of plan.assignments) {
    const team = candidates.find((candidate) => candidate.id === item.teamId);
    const row = document.createElement("tr");
    const oldName = team?.currentDivisionId ? completedSeason.divisions.find((division) => division.id === team.currentDivisionId)?.name || "—" : "New team";
    const nextName = item.nextDivisionId ? plan.divisions.find((division) => division.divisionId === item.nextDivisionId)?.divisionName || "—" : "Not registered";
    const movement = item.movement === "promote" ? "Promoted by administrator choice"
      : item.movement === "relegate" ? "Relegated by administrator choice"
        : item.movement === "remain" ? "Remains by administrator choice"
          : item.movement === "new team" ? "New registration"
            : "Not returning";
    for (const value of [item.teamName, oldName, item.finalPosition ?? "—", movement, nextName]) row.append(element("td", "", value));
    body.append(row);
  }
  table.append(body); tableWrap.append(table);
  document.querySelector("#proposal-summary").textContent = `${plan.assignments.length} explicit decisions · ${plan.divisions.length} custom-named divisions · local draft only. No placement was inferred from league-table position.`;
  proposal.hidden = false;
  proposal.focus?.();
  proposal.scrollIntoView({ block: "start", behavior: "smooth" });
}

function clearProposal() {
  proposal.hidden = true;
  document.querySelector("#proposal-divisions").replaceChildren();
  document.querySelector("#proposal-movements").replaceChildren();
  status.textContent = "Local proposal cleared. No league data was changed.";
}

form.addEventListener("submit", (event) => {
  event.preventDefault();
  status.textContent = "";
  try {
    const selections = {};
    for (const team of candidates) {
      const value = teamDecisions.querySelector(`[data-team-id="${CSS.escape(team.id)}"] select`)?.value;
      if (value) selections[team.id] = value === "__exclude__" ? null : value;
    }
    const plan = buildSeasonTransitionProposal({
      completedSeason,
      nextSeasonId: "synthetic-autumn-2026",
      nextDivisions: readDivisions(),
      candidates,
      selections
    });
    renderProposal(plan);
    status.textContent = "Proposal validated in page memory only. Nothing was saved or published.";
  } catch (error) {
    proposal.hidden = true;
    status.textContent = error?.message || "The local proposal could not be validated.";
  }
});

document.querySelector("#add-new-team").addEventListener("click", () => {
  const nameInput = document.querySelector("#new-team-name");
  const name = nameInput.value.trim();
  if (!name) { status.textContent = "Enter a synthetic team name first."; nameInput.focus(); return; }
  if (candidates.some((team) => team.name.localeCompare(name, "en-GB", { sensitivity: "base" }) === 0)) {
    status.textContent = "That team name is already in this local preview."; nameInput.focus(); return;
  }
  newTeamCounter += 1;
  candidates.push({
    id: `synthetic-new-${newTeamCounter}`,
    name,
    currentDivisionId: null,
    finalPosition: null,
    eligible: document.querySelector("#new-team-eligible").checked,
    registrationApproved: document.querySelector("#new-team-approved").checked,
    isNew: true
  });
  nameInput.value = "";
  document.querySelector("#new-team-eligible").checked = false;
  document.querySelector("#new-team-approved").checked = false;
  renderTeamDecisions();
  status.textContent = "Synthetic new-team candidate added. Mark eligibility and registration approval, then make an explicit allocation or exclusion decision.";
});

document.querySelector("#clear-preview").addEventListener("click", clearProposal);
document.querySelector("#add-division").addEventListener("click", () => {
  const nextOrder = Math.max(0, ...nextDivisions.map((division) => Number(division.tierOrder) || 0)) + 1;
  nextDivisions.push({
    id: `synthetic-next-${nextOrder}-${Date.now().toString(36)}`,
    name: `Custom Division ${nextOrder}`,
    tierOrder: nextOrder,
    capacity: null
  });
  renderDivisionConfig();
  renderTeamDecisions();
  proposal.hidden = true;
  status.textContent = "Custom division added. Choose its name, tier order and optional capacity.";
});
renderSourceTables();
renderDivisionConfig();
renderTeamDecisions();
