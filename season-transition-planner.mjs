/**
 * Builds an in-memory next-season allocation proposal from an explicitly
 * completed season. It never persists, publishes, or recommends placements.
 */
export class SeasonTransitionValidationError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "SeasonTransitionValidationError";
    this.code = code;
  }
}

function reject(code, message) {
  throw new SeasonTransitionValidationError(code, message);
}

function requireText(value, code, message) {
  if (typeof value !== "string" || !value.trim()) reject(code, message);
  return value.trim();
}

function indexUnique(items, getId, code, message) {
  const result = new Map();
  for (const item of items) {
    const id = requireText(getId(item), code, message);
    if (result.has(id)) reject(code, message);
    result.set(id, item);
  }
  return result;
}

function validateDivisionSet(divisions, label) {
  if (!Array.isArray(divisions) || divisions.length === 0) {
    reject("divisions-required", `Add at least one ${label} division.`);
  }
  const byId = indexUnique(divisions, (division) => division.id, "division-id", `The ${label} division list contains a missing or duplicate division ID.`);
  const orders = new Set();
  const normalizedNames = new Set();
  for (const division of divisions) {
    if (typeof division.name !== "string" || !division.name.trim()) {
      reject("division-name", `Every ${label} division needs a name.`);
    }
    if (!Number.isSafeInteger(division.tierOrder) || division.tierOrder < 1 || orders.has(division.tierOrder)) {
      reject("division-order", `Give every ${label} division a distinct positive order number.`);
    }
    orders.add(division.tierOrder);
    const normalizedName = division.name.trim().toLocaleLowerCase("en-GB");
    if (normalizedNames.has(normalizedName)) reject("division-name-duplicate", `The ${label} division names must be unique.`);
    normalizedNames.add(normalizedName);
    if (division.capacity != null && (!Number.isSafeInteger(division.capacity) || division.capacity < 0)) {
      reject("division-capacity", `Use a non-negative whole-number capacity or leave it unlimited for ${label} divisions.`);
    }
  }
  return byId;
}

function movementLabel(currentDivision, nextDivision) {
  if (!currentDivision) return "new team";
  if (currentDivision.tierOrder === nextDivision.tierOrder) return "remain";
  return nextDivision.tierOrder > currentDivision.tierOrder ? "promote" : "relegate";
}

export function buildSeasonTransitionProposal({
  completedSeason,
  nextSeasonId,
  nextDivisions,
  candidates,
  selections
}) {
  if (!completedSeason || completedSeason.status !== "completed") {
    reject("season-not-completed", "Promotion and relegation planning opens only after the overall source season is completed.");
  }
  const sourceSeasonId = requireText(completedSeason.id, "source-season", "Choose a completed source season.");
  const targetSeasonId = requireText(nextSeasonId, "next-season", "Choose the following season.");
  if (sourceSeasonId === targetSeasonId) reject("same-season", "Allocations must apply to a different, following season.");

  const currentDivisions = validateDivisionSet(completedSeason.divisions, "completed-season");
  const targetDivisions = validateDivisionSet(nextDivisions, "following-season");
  const finalRows = [];
  for (const division of completedSeason.divisions) {
    if (!Array.isArray(division.finalTable)) reject("final-table", "Every completed division needs its final table before planning.");
    for (const row of division.finalTable) {
      if (!Number.isSafeInteger(row.position) || row.position < 1) reject("final-position", "The completed season contains an invalid final table position.");
      finalRows.push({ ...row, currentDivisionId: division.id });
    }
  }
  const finalById = indexUnique(finalRows, (row) => row.teamId, "final-team-duplicate", "A team appears more than once in the completed season tables.");
  if (!Array.isArray(candidates)) reject("candidates", "Provide the season's existing and newly registered team candidates.");
  const candidateById = indexUnique(candidates, (team) => team.id, "candidate-id", "The team candidate list contains a missing or duplicate team ID.");

  for (const [id, team] of candidateById) {
    if (team.isNew === true) {
      if (finalById.has(id) || team.currentDivisionId != null) reject("new-team-history", "A new team cannot also have a completed-season division assignment.");
    } else {
      const finalRow = finalById.get(id);
      if (!finalRow || team.currentDivisionId !== finalRow.currentDivisionId) {
        reject("historical-team", "Every returning team must match exactly one team in the completed season tables.");
      }
    }
    if (typeof team.eligible !== "boolean") reject("eligibility", "Each candidate needs an explicit eligibility decision.");
    if (typeof team.registrationApproved !== "boolean") {
      reject("registration-approval", "Each candidate needs an explicit following-season registration decision.");
    }
    if (typeof team.name !== "string" || !team.name.trim()) reject("team-name", "Every team candidate needs a display name.");
  }
  if (finalById.size !== [...candidateById.values()].filter((team) => team.isNew !== true).length) {
    reject("missing-candidate", "Every team in the completed season must receive an explicit next-season decision.");
  }
  if (!selections || typeof selections !== "object" || Array.isArray(selections)) {
    reject("selections", "Choose a next-season division or removal decision for every team.");
  }
  for (const id of Object.keys(selections)) {
    if (!candidateById.has(id)) reject("unknown-selection", "A selection references a team outside this season transition.");
  }

  const assignedCounts = new Map([...targetDivisions.keys()].map((id) => [id, 0]));
  const assignments = [];
  for (const [id, team] of candidateById) {
    if (!Object.hasOwn(selections, id)) reject("decision-required", "Select a destination or explicitly remove every team from the following season.");
    const destinationId = selections[id];
    if (destinationId === null) {
      assignments.push({
        teamId: id,
        teamName: team.name.trim(),
        currentDivisionId: team.currentDivisionId ?? null,
        nextDivisionId: null,
        finalPosition: finalById.get(id)?.position ?? null,
        movement: "not registered"
      });
      continue;
    }
    if (typeof destinationId !== "string" || !targetDivisions.has(destinationId)) {
      reject("destination", "Choose an available following-season division or explicitly remove the team.");
    }
    if (team.eligible !== true || team.registrationApproved !== true) {
      reject("approval-required", "Only eligible teams with approved following-season registration can be assigned.");
    }
    assignedCounts.set(destinationId, assignedCounts.get(destinationId) + 1);
    const current = team.currentDivisionId == null ? null : currentDivisions.get(team.currentDivisionId);
    const next = targetDivisions.get(destinationId);
    assignments.push({
      teamId: id,
      teamName: team.name.trim(),
      currentDivisionId: team.currentDivisionId ?? null,
      nextDivisionId: destinationId,
      finalPosition: finalById.get(id)?.position ?? null,
      movement: movementLabel(current, next)
    });
  }

  const allocation = [...targetDivisions.values()]
    .sort((a, b) => a.tierOrder - b.tierOrder)
    .map((division) => {
      const assigned = assignedCounts.get(division.id);
      if (division.capacity != null && assigned > division.capacity) {
        reject("capacity-exceeded", `The proposed allocation exceeds the available places in ${division.name.trim()}.`);
      }
      return {
        divisionId: division.id,
        divisionName: division.name.trim(),
        tierOrder: division.tierOrder,
        capacity: division.capacity ?? null,
        assigned,
        availablePlaces: division.capacity == null ? null : division.capacity - assigned,
        teams: assignments.filter((team) => team.nextDivisionId === division.id)
          .sort((a, b) => a.teamName.localeCompare(b.teamName, "en-GB"))
      };
    });

  return {
    sourceSeasonId,
    nextSeasonId: targetSeasonId,
    sourceSeasonStatus: "completed",
    proposalStatus: "local-draft-only",
    assignments: assignments.sort((a, b) => a.teamName.localeCompare(b.teamName, "en-GB")),
    divisions: allocation,
    auditRequiredBeforePublication: true,
    persisted: false,
    published: false
  };
}
