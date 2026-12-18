import {
  APPROVED_PROGRAMME_KEY,
  applyEightPlayerTestFlyerAwardPlan,
  planEightPlayerTestFlyerAwards
} from "./flyer-membership-awards.mjs";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;

function unavailable(status, reasonCode) {
  return Object.freeze({ status, reasonCode, resultRevision: null,
    awards: Object.freeze([]), revocations: Object.freeze([]) });
}

function safeRevision(value) {
  if (typeof value !== "string" || !/^[1-9][0-9]{0,15}$/u.test(value)) return null;
  const revision = Number(value);
  return Number.isSafeInteger(revision) ? revision : null;
}

function awardHistoryFromMembership(userId, membership, eventId) {
  if (!Array.isArray(membership?.history)) throw new TypeError("The private membership history is unavailable.");
  const prefixes = [
    `test-flyer-placement:v1:${eventId}:`,
    `test-flyer-placement:v2:${eventId}:`
  ];
  return membership.history
    .filter((item) => prefixes.some((prefix) => typeof item?.sourceReference === "string" && item.sourceReference.startsWith(prefix)))
    .map((item) => ({
      id: item.reference,
      sourceReference: item.sourceReference,
      userId,
      durationMonths: item.durationMonths,
      revoked: item.state === "revoked",
      revocationReason: item.revocationReason ?? null
    }));
}

/**
 * Build a private award preview from the persisted event, entrant, draw, match,
 * and entitlement stores. The event ID is pinned by trusted server configuration;
 * neither a client-provided plan nor a programme key is accepted as evidence.
 */
export function createTestFlyerMembershipAwardService({
  approvedEventId,
  eventStore,
  matchStore,
  membershipStore,
  authorizeSuperAdmin,
  withEventResultLock,
  enableApplication = false
} = {}) {
  if (typeof approvedEventId !== "string" || !UUID.test(approvedEventId) ||
      typeof eventStore?.getEvent !== "function" || typeof eventStore?.listEntries !== "function" ||
      typeof eventStore?.listDraws !== "function" || typeof matchStore?.getMatch !== "function" ||
      typeof membershipStore?.getMembershipForSuperAdmin !== "function" ||
      typeof authorizeSuperAdmin !== "function") {
    throw new TypeError("The approved Test Flyer award preview dependencies are incomplete.");
  }

  async function prepare(actorUserId, eventId) {
    if (typeof actorUserId !== "string" || !actorUserId.trim() || actorUserId.length > 128) {
      const error = new Error("An authenticated Super Admin account is required.");
      error.status = 401;
      throw error;
    }
    if (typeof eventId !== "string" || !UUID.test(eventId) || eventId.toLowerCase() !== approvedEventId.toLowerCase()) {
      return unavailable("not_eligible", "event_is_not_the_configured_test_flyer");
    }
    const canonicalEventId = eventId.toLowerCase();
    if (await authorizeSuperAdmin(actorUserId) !== true) {
      const error = new Error("This action requires the BREAK DISH Super Admin.");
      error.status = 403;
      throw error;
    }

    const event = await eventStore.getEvent(actorUserId, canonicalEventId);
    if (event.eventMode !== "official") return unavailable("not_eligible", "shadow_or_unclassified_event");
    if (event.eventKind !== "flyer" || event.competitionType !== "singles") {
      return unavailable("not_eligible", "event_format_is_not_the_approved_singles_flyer");
    }
    if (event.lifecycleStatus !== "completed") return unavailable("not_ready", "event_is_not_completed");

    const [allEntries, draws] = await Promise.all([
      eventStore.listEntries(actorUserId, canonicalEventId),
      eventStore.listDraws(actorUserId, canonicalEventId)
    ]);
    if (!Array.isArray(allEntries) || !Array.isArray(draws) || draws.length === 0 ||
        draws.some((draw) => !Number.isSafeInteger(Number(draw?.version)) || Number(draw.version) < 1)) {
      return unavailable("not_ready", "saved_entries_or_draw_are_unavailable");
    }
    const latestVersion = Math.max(...draws.map((draw) => Number(draw?.version) || 0));
    const latestDraws = draws.filter((draw) => Number(draw?.version) === latestVersion);
    if (latestDraws.length !== 1 || latestDraws[0]?.status !== "confirmed") {
      return unavailable("not_ready", "latest_draw_is_not_confirmed");
    }
    const draw = latestDraws[0];
    if (draw.competitionFormat !== "single_elimination") {
      return unavailable("not_eligible", "draw_format_is_not_single_elimination");
    }

    const entrants = allEntries.filter((entry) => entry?.status === "approved");
    if (entrants.length !== 8 || entrants.some((entry) => entry?.type !== "singles")) {
      return unavailable("not_eligible", "exactly_eight_approved_singles_entries_are_required");
    }
    const entrantById = new Map();
    const entrantLabels = new Map();
    for (const entry of entrants) {
      if (typeof entry.id !== "string" || entrantById.has(entry.id)) {
        return unavailable("identity_review_required", "approved_entry_identity_is_missing_or_duplicated");
      }
      if (entry.identityKind === "guest") {
        return unavailable("identity_review_required", "all_award_recipients_must_be_registered_players");
      }
      const participants = Array.isArray(entry.participants) ? entry.participants : [];
      if (participants.length !== 1 || typeof participants[0]?.userId !== "string" ||
          participants[0].confirmationStatus !== "confirmed") {
        return unavailable("identity_review_required", "each_award_entry_needs_one_confirmed_registered_player");
      }
      entrantById.set(entry.id, {
        entryId: entry.id,
        identityKind: "registered",
        userId: participants[0].userId
      });
      entrantLabels.set(entry.id, String(participants[0].displayName || entry.label || "Registered player"));
    }
    const finishingPositions = draw.finishingPositions;
    const mainFixtures = Array.isArray(draw.fixtures)
      ? draw.fixtures.filter((fixture) => fixture?.type === "main") : [];
    if (!Array.isArray(finishingPositions) || finishingPositions.length !== 8 || mainFixtures.length !== 7 ||
        mainFixtures.some((fixture) => !fixture?.matchId || fixture.matchStatus !== "completed" ||
          ![1, 2].includes(Number(fixture.result?.winnerSide)) ||
          !entrantById.has(fixture.sideOneEntryId) || !entrantById.has(fixture.sideTwoEntryId) ||
          fixture.sideOneEntryId === fixture.sideTwoEntryId)) {
      return unavailable("not_ready", "all_seven_main_matches_must_have_confirmed_results");
    }

    const fixtureIds = new Set();
    const matchIds = new Set();
    const fixturesByRound = new Map();
    for (const fixture of mainFixtures) {
      if (typeof fixture.id !== "string" || !UUID.test(fixture.id) ||
          typeof fixture.matchId !== "string" || !UUID.test(fixture.matchId) ||
          fixtureIds.has(fixture.id) || matchIds.has(fixture.matchId) ||
          !Number.isSafeInteger(Number(fixture.round)) || Number(fixture.round) < 1 || Number(fixture.round) > 3 ||
          !Number.isSafeInteger(Number(fixture.number)) || Number(fixture.number) < 1) {
        return unavailable("not_ready", "main_fixture_identity_or_position_is_invalid");
      }
      fixtureIds.add(fixture.id);
      matchIds.add(fixture.matchId);
      const round = Number(fixture.round);
      const numbers = fixturesByRound.get(round) ?? new Set();
      if (numbers.has(Number(fixture.number))) {
        return unavailable("not_ready", "main_fixture_identity_or_position_is_invalid");
      }
      numbers.add(Number(fixture.number));
      fixturesByRound.set(round, numbers);
    }
    if (fixturesByRound.size !== 3 ||
        [[1, 4], [2, 2], [3, 1]].some(([round, count]) => {
          const numbers = fixturesByRound.get(round);
          return numbers?.size !== count || Array.from({ length: count }, (_, index) => index + 1)
            .some((number) => !numbers.has(number));
        })) {
      return unavailable("not_ready", "main_fixture_layout_is_not_a_complete_eight_player_knockout");
    }

    // The public tournament-store projection omits entry IDs from `entrants`.
    // Recover the initial field only from the saved first-round fixture sides,
    // and fail closed if that fixture set does not contain all eight approved
    // entrants exactly once.
    const firstRound = Math.min(...mainFixtures.map((fixture) => Number(fixture.round)));
    const firstRoundFixtures = mainFixtures.filter((fixture) => Number(fixture.round) === firstRound);
    const firstRoundEntryIds = firstRoundFixtures.flatMap((fixture) => [fixture.sideOneEntryId, fixture.sideTwoEntryId]);
    if (!Number.isSafeInteger(firstRound) || firstRound < 1 || firstRoundFixtures.length !== 4 || firstRoundEntryIds.length !== 8 ||
        new Set(firstRoundEntryIds).size !== 8 || firstRoundEntryIds.some((entryId) => !entrantById.has(entryId))) {
      return unavailable("not_ready", "first_round_does_not_match_the_eight_approved_players");
    }

    let resultRevision = 0;
    for (const fixture of mainFixtures) {
      const matchResult = await matchStore.getMatch(fixture.matchId, actorUserId);
      const match = matchResult?.match;
      const matchHomeScore = Number(match?.homeScore);
      const matchAwayScore = Number(match?.awayScore);
      const fixtureHomeScore = Number(fixture.result?.score?.[0]);
      const fixtureAwayScore = Number(fixture.result?.score?.[1]);
      const matchScoreWinner = matchHomeScore > matchAwayScore ? 1 : matchAwayScore > matchHomeScore ? 2 : null;
      const fixtureScoreWinner = fixtureHomeScore > fixtureAwayScore ? 1 : fixtureAwayScore > fixtureHomeScore ? 2 : null;
      if (!match || match.id !== fixture.matchId || match.type !== "tournament_flyer" ||
          match.tournamentEventId?.toLowerCase() !== canonicalEventId || match.status !== "completed" ||
          match.isOfficial !== true || match.testOnly !== false ||
          !Number.isSafeInteger(matchHomeScore) || matchHomeScore < 0 ||
          !Number.isSafeInteger(matchAwayScore) || matchAwayScore < 0 ||
          !Number.isSafeInteger(fixtureHomeScore) || fixtureHomeScore < 0 ||
          !Number.isSafeInteger(fixtureAwayScore) || fixtureAwayScore < 0 ||
          matchScoreWinner === null || fixtureScoreWinner === null ||
          Number(match.winnerSide) !== matchScoreWinner || Number(fixture.result.winnerSide) !== fixtureScoreWinner ||
          Number(match.winnerSide) !== Number(fixture.result.winnerSide) ||
          matchHomeScore !== fixtureHomeScore || matchAwayScore !== fixtureAwayScore) {
        return unavailable("not_ready", "saved_match_result_does_not_match_the_current_draw_projection");
      }
      const revision = safeRevision(match.revision);
      if (revision === null) return unavailable("not_ready", "saved_match_revision_is_missing_or_unsupported");
      // A maximum can remain unchanged when a correction updates a match whose
      // previous revision was below another match's. The sum of monotonic,
      // per-match audit revisions changes after any one of these seven matches
      // is corrected; reject overflow rather than issuing an ambiguous award key.
      resultRevision += revision;
      if (!Number.isSafeInteger(resultRevision)) {
        return unavailable("not_ready", "combined_match_revision_is_unsupported");
      }
    }

    const existingAwards = [];
    for (const entrant of entrantById.values()) {
      const membership = await membershipStore.getMembershipForSuperAdmin(entrant.userId, actorUserId);
      existingAwards.push(...awardHistoryFromMembership(entrant.userId, membership, canonicalEventId));
    }
    const plan = planEightPlayerTestFlyerAwards({
      eventId: canonicalEventId,
      programmeKey: APPROVED_PROGRAMME_KEY,
      competitionType: event.competitionType,
      competitionFormat: draw.competitionFormat,
      eventStatus: event.lifecycleStatus,
      drawStatus: draw.status,
      allResultsConfirmed: true,
      resultRevision,
      entrants: [...entrantById.values()],
      finishingPositions,
      existingAwards
    });

    const result = {
      status: plan.status,
      reasonCode: plan.reasonCode,
      eventId: canonicalEventId,
      resultRevision,
      awards: Object.freeze(plan.awards.map((award) => Object.freeze({
        entryId: award.entryId,
        playerName: entrantLabels.get(award.entryId),
        durationMonths: award.durationMonths
      }))),
      revocations: Object.freeze(plan.revocations.map((command) => Object.freeze({
        entryId: command.entryId,
        playerName: entrantLabels.get(command.entryId),
        sourceReference: command.sourceReference
      })))
    };
    Object.defineProperty(result, "internalPlan", { value: plan, enumerable: false });
    return Object.freeze(result);
  }

  async function preview(actorUserId, eventId) {
    const result = await prepare(actorUserId, eventId);
    return Object.freeze({
      status: result.status,
      reasonCode: result.reasonCode,
      ...(result.eventId ? { eventId: result.eventId } : {}),
      resultRevision: result.resultRevision,
      awards: result.awards,
      revocations: result.revocations
    });
  }

  async function apply(actorUserId, eventId) {
    if (enableApplication !== true) {
      throw new Error("Test Flyer membership award application is not enabled.");
    }
    if (typeof actorUserId !== "string" || !actorUserId.trim() || actorUserId.length > 128) {
      const error = new Error("An authenticated Super Admin account is required.");
      error.status = 401;
      throw error;
    }
    if (typeof eventId !== "string" || !UUID.test(eventId) || eventId.toLowerCase() !== approvedEventId.toLowerCase()) {
      return Object.freeze({
        status: "not_applied", reasonCode: "event_is_not_the_configured_test_flyer",
        awardsCreated: 0, awardsAlreadyRecorded: 0, revocationsCreated: 0, revocationsAlreadyRecorded: 0
      });
    }
    if (await authorizeSuperAdmin(actorUserId) !== true) {
      const error = new Error("This action requires the BREAK DISH Super Admin.");
      error.status = 403;
      throw error;
    }
    if (typeof withEventResultLock !== "function") {
      throw new TypeError("Shared event-result coordination is unavailable.");
    }

    return withEventResultLock(eventId.toLowerCase(), async (transactionClient) => {
      // Always rebuild from persisted entries, draw, matches and membership
      // history after acquiring the correction-shared lock. A prior preview is
      // display-only and is never accepted as an application command.
      const prepared = await prepare(actorUserId, eventId);
      const plan = prepared.internalPlan;
      if (!plan) {
        return Object.freeze({
          status: "not_applied", reasonCode: prepared.reasonCode ?? "award_plan_is_not_ready",
          awardsCreated: 0, awardsAlreadyRecorded: 0, revocationsCreated: 0, revocationsAlreadyRecorded: 0
        });
      }
      return applyEightPlayerTestFlyerAwardPlan({
        plan,
        actorUserId,
        membershipStore,
        authorizeSuperAdmin,
        transactionClient
      });
    });
  }

  return Object.freeze({ preview, apply });
}
