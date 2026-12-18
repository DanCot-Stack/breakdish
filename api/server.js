import "dotenv/config";
import { pathToFileURL } from "node:url";
import express from "express";
import { rateLimit } from "express-rate-limit";
import helmet from "helmet";
import { fromNodeHeaders, toNodeHandler } from "better-auth/node";
import { createLeagueStore, LeagueStoreError } from "./league-store.js";
import { createCompetitionStore } from "./competition-store.js";
import { createMatchStore } from "./match-store.js";
import { createMatchResultNotificationStore, MatchResultNotificationStoreError } from "./match-result-notification-store.js";
import { createPracticeInvitationStore } from "./practice-invitation-store.js";
import { createCompetitiveSinglesInvitationStore } from "./competitive-singles-invitation-store.js";
import { createEmailSender } from "./mailer.js";
import { createProfileStore } from "./profile-store.js";
import { createStatisticsStore } from "./statistics-store.js";
import {
  createPlayerProEntitlementStore,
  PlayerProEntitlementConflictError,
  PlayerProEntitlementInputError,
  PlayerProEntitlementPermissionError
} from "./player-pro-entitlement-store.js";
import { canUseMembershipFeature } from "./player-pro-entitlement-policy.mjs";
import { createProblemReportStore, ProblemReportStoreError } from "./problem-report-store.js";
import { createStandingsStore } from "./standings-store.js";
import { StandingsConfigurationError } from "./standings.js";
import { createTournamentStore } from "./tournament-store.js";
import { createPlatformRoleStore, PlatformRoleError } from "./platform-role-store.js";
import { createSuperAdminReadStore, SuperAdminReadInputError } from "./super-admin-read-store.js";
import { createSuperAdminPlayerProfileStore, SuperAdminPlayerProfileError, validateSuperAdminPlayerProfileEdit } from "./super-admin-player-profile-store.js";
import { createSoftTestErrorReportStore, SoftTestErrorReportInputError } from "./soft-test-error-reports.js";
import { createTestFlyerMembershipAwardService } from "./flyer-membership-award-service.mjs";
import { withEventResultLock } from "./event-result-lock.mjs";
import {
  createSuperAdminProfileBrowserSignupGuard,
  getGuardedSuperAdminSignupFailureCategory,
  observeGuardedSuperAdminSignupResponse
} from "./super-admin-profile-browser-registration.mjs";
import { validateSubmission } from "./validation.js";
import { oneVisitClearanceCapabilityEnabled } from "./one-visit-clearance-capability.mjs";

const configuredPort = Number(process.env.PORT);
const port = Number.isInteger(configuredPort) && configuredPort >= 0 ? configuredPort : 3001;
let server;
let emailSender;
let authModulePromise;
let profileStorePromise;
let statisticsStorePromise;
let playerProEntitlementStorePromise;
let problemReportStorePromise;
let standingsStorePromise;
let leagueStorePromise;
let competitionStorePromise;
let matchStorePromise;
let matchResultNotificationStorePromise;
let practiceInvitationStorePromise;
let competitiveSinglesInvitationStorePromise;
let platformRoleStorePromise;
let tournamentStorePromise;
let superAdminReadStorePromise;
let superAdminPlayerProfileStorePromise;
let superAdminProfileDatabasePromise;
const softTestErrorReportStore = createSoftTestErrorReportStore();
const SUPER_ADMIN_PLAYER_PROFILE_EDITS_ENABLED = false;
const GUEST_MATCH_BODY_FIELDS = new Set(["guestDisplayName", "raceTo", "frames", "framePattern", "formatName", "scheduledAt", "venue"]);
const MATCH_REVISION_PATTERN = /^(0|[1-9]\d{0,18})$/u;

function isGuardedSuperAdminProfileBrowserProcess() {
  try {
    if (process.env.NODE_ENV !== "test" ||
        process.env.BREAKDISH_SUPER_ADMIN_PROFILE_BROWSER_ACCEPTANCE !== "1" ||
        process.env.BREAKDISH_HARNESS_TEST_DATABASE_NAME !== "breakdish_super_admin_profile_browser_test" ||
        process.env.BREAKDISH_EXPECTED_DB_HOST !== "127.0.0.1" ||
        process.env.BREAKDISH_EXPECTED_DB_NAME !== "breakdish_super_admin_profile_browser_test" ||
        process.env.BREAKDISH_EXPECTED_DB_ROLE !== "breakdish_api_runtime_test" ||
        process.env.BREAKDISH_EXPECTED_DB_TLS_MODE !== "verify-full" ||
        !process.env.BREAKDISH_EXPECTED_DB_PORT || !process.env.BREAKDISH_EXPECTED_DB_CA_FILE ||
        process.env.SUPER_ADMIN_PROFILE_DATABASE_ROLE !== "breakdish_super_admin_profile_test" ||
        !process.env.SUPER_ADMIN_PROFILE_DATABASE_URL ||
        process.env.BREAKDISH_PROFILE_MIGRATION_ROLE !== "breakdish_profile_migration_test" ||
        typeof process.send !== "function") return false;

    const runtime = new URL(process.env.DATABASE_URL || "");
    const fixture = new URL(process.env.TEST_DATABASE_URL || "");
    const profile = new URL(process.env.SUPER_ADMIN_PROFILE_DATABASE_URL);
    const expectedPort = process.env.BREAKDISH_EXPECTED_DB_PORT;
    const expectedCa = process.env.BREAKDISH_EXPECTED_DB_CA_FILE;
    const matches = (url, role) => url.protocol === "postgresql:" &&
      url.hostname === "127.0.0.1" && url.port === expectedPort &&
      decodeURIComponent(url.pathname.slice(1)) === "breakdish_super_admin_profile_browser_test" &&
      decodeURIComponent(url.username) === role && url.password === "" &&
      url.searchParams.get("sslmode") === "verify-full" &&
      url.searchParams.get("sslrootcert") === expectedCa &&
      !url.searchParams.has("options") && !url.searchParams.has("role");
    return matches(runtime, "breakdish_api_runtime_test") &&
      matches(fixture, "postgres") && matches(profile, "breakdish_super_admin_profile_test");
  } catch {
    return false;
  }
}

async function getConfiguredAuth() {
  authModulePromise ??= import("./auth.js");
  return (await authModulePromise).auth;
}

async function getConfiguredProfileStore() {
  profileStorePromise ??= import("./auth.js").then(({ database }) => createProfileStore(database));
  return profileStorePromise;
}

async function getConfiguredStatisticsStore() {
  statisticsStorePromise ??= import("./auth.js").then(({ database }) => createStatisticsStore(database, {
    oneVisitClearanceEnabled: oneVisitClearanceCapabilityEnabled()
  }));
  return statisticsStorePromise;
}

async function getConfiguredPlayerProEntitlementStore() {
  const scope = process.env.NODE_ENV === "production" ? "production" : process.env.NODE_ENV === "test" ? "test" : null;
  if (!scope) throw new Error("Membership environment scope is not configured.");
  playerProEntitlementStorePromise ??= import("./auth.js").then(({ database }) =>
    createPlayerProEntitlementStore(database, { scope }));
  return playerProEntitlementStorePromise;
}

async function getConfiguredProblemReportStore() {
  problemReportStorePromise ??= import("./auth.js").then(({ database }) => createProblemReportStore(database));
  return problemReportStorePromise;
}

async function getConfiguredStandingsStore() {
  standingsStorePromise ??= import("./auth.js").then(({ database }) => createStandingsStore(database));
  return standingsStorePromise;
}

async function getConfiguredLeagueStore() {
  leagueStorePromise ??= import("./auth.js").then(({ database }) => createLeagueStore(database));
  return leagueStorePromise;
}

async function getConfiguredCompetitionStore() {
  competitionStorePromise ??= import("./auth.js").then(({ database }) => createCompetitionStore(database));
  return competitionStorePromise;
}

async function getConfiguredMatchStore() {
  matchStorePromise ??= import("./auth.js").then(({ database }) => createMatchStore(database, {
    eventGuestMatchLifecycle: process.env.NODE_ENV !== "production" &&
      process.env.BREAKDISH_EVENT_GUEST_ENTRANTS_ENABLED === "true" &&
      process.env.BREAKDISH_EVENT_GUEST_MATCH_ENGINE_ENABLED === "true",
    shadowFlyerModeEnabled: process.env.NODE_ENV !== "production" &&
      process.env.BREAKDISH_SHADOW_FLYER_MODE_ENABLED === "true",
    delegatedFlyerDisputeResolution: process.env.NODE_ENV === "test" &&
      process.env.BREAKDISH_EVENT_RESULT_MANAGER_DISPUTE_RESOLUTION_ENABLED === "true",
    scoringControlEnabled: process.env.NODE_ENV !== "production" &&
      process.env.BREAKDISH_MATCH_SCORING_CONTROL_ENABLED === "true",
    competitiveSinglesInvitations: process.env.NODE_ENV !== "production" &&
      process.env.BREAKDISH_COMPETITIVE_SINGLES_INVITATIONS_ENABLED === "true",
    oneVisitClearanceEnabled: oneVisitClearanceCapabilityEnabled(),
    leagueTableReservationsEnabled: process.env.NODE_ENV !== "production" &&
      process.env.BREAKDISH_LEAGUE_TABLE_RESERVATIONS_ENABLED === "true"
  }));
  return matchStorePromise;
}

async function getConfiguredMatchResultNotificationStore() {
  matchResultNotificationStorePromise ??= import("./auth.js").then(({ database }) => createMatchResultNotificationStore(database));
  return matchResultNotificationStorePromise;
}

async function getConfiguredPracticeInvitationStore() {
  practiceInvitationStorePromise ??= Promise.all([
    import("./auth.js"), getConfiguredMatchStore()
  ]).then(([{ database }, matches]) => createPracticeInvitationStore(database, matches));
  return practiceInvitationStorePromise;
}

async function getConfiguredCompetitiveSinglesInvitationStore() {
  competitiveSinglesInvitationStorePromise ??= Promise.all([
    import("./auth.js"), getConfiguredMatchStore()
  ]).then(([{ database }, matches]) => createCompetitiveSinglesInvitationStore(database, matches));
  return competitiveSinglesInvitationStorePromise;
}

async function getConfiguredPlatformRoleStore() {
  platformRoleStorePromise ??= import("./auth.js").then(({ database }) => createPlatformRoleStore(database));
  return platformRoleStorePromise;
}

async function getConfiguredSuperAdminReadStore() {
  superAdminReadStorePromise ??= import("./auth.js").then(({ database }) => createSuperAdminReadStore(database));
  return superAdminReadStorePromise;
}

async function getConfiguredSuperAdminPlayerProfileStore() {
  superAdminPlayerProfileStorePromise ??= (async () => {
    superAdminProfileDatabasePromise ??= import("./super-admin-profile-database.js").then(({ createConfiguredSuperAdminProfileDatabase }) =>
      createConfiguredSuperAdminProfileDatabase(process.env));
    const profileDatabase = await superAdminProfileDatabasePromise;
    return createSuperAdminPlayerProfileStore(profileDatabase);
  })();
  return superAdminPlayerProfileStorePromise;
}

async function getConfiguredTournamentStore() {
  tournamentStorePromise ??= import("./auth.js").then(({ database }) => createTournamentStore(database, {
    shadowFlyerModeEnabled: process.env.NODE_ENV !== "production" &&
      process.env.BREAKDISH_SHADOW_FLYER_MODE_ENABLED === "true",
    flyerAttendanceEnabled: process.env.NODE_ENV !== "production" &&
      process.env.BREAKDISH_FLYER_ATTENDANCE_ENABLED === "true"
  }));
  return tournamentStorePromise;
}

function createConfiguredEmailSender() {
  const hasContactSettings = ["RESEND_API_KEY", "CONTACT_TO_EMAIL", "CONTACT_FROM_EMAIL"]
    .some((key) => typeof process.env[key] === "string" && process.env[key].trim());
  if (!hasContactSettings && process.env.NODE_ENV !== "production") return null;
  return createEmailSender();
}

const PUBLIC_COMPETITIVE_MATCH_TYPES = new Set([
  "team_league", "singles_league", "doubles_league"
]);

function isPublicCompetitiveMatch(match) {
  return match?.isOfficial === true
    && match?.testOnly !== true
    && PUBLIC_COMPETITIVE_MATCH_TYPES.has(match?.type)
    && ["scheduled", "in_progress", "awaiting_confirmation", "disputed", "completed"].includes(match?.status);
}

function publicMatchSummary(match) {
  return {
    id: match.id,
    type: match.type,
    status: match.status === "scheduled" ? "scheduled" : match.status === "completed" ? "completed" : "live",
    homeTeam: match.homeTeam ?? null,
    awayTeam: match.awayTeam ?? null,
    homeSideName: match.homeSideName ?? null,
    awaySideName: match.awaySideName ?? null,
    homeScore: Number(match.homeScore || 0),
    awayScore: Number(match.awayScore || 0),
    publicSummary: true
  };
}

function publicMatchDetail(result) {
  return {
    match: publicMatchSummary(result.match),
    publicSummary: true
  };
}

function publicLiveMatch(match) {
  return {
    ...publicMatchSummary(match),
    publicSummary: true
  };
}

function publicMatchListItem(match) {
  const {
    startedAt: _startedAt,
    framesTotal: _framesTotal,
    framesCompleted: _framesCompleted,
    framesRemaining: _framesRemaining,
    winnerSide: _winnerSide,
    raceTo: _raceTo,
    tournamentEventStatus: _tournamentEventStatus,
    currentFrame: _currentFrame,
    ...summary
  } = match;
  return summary;
}

function createApp({
  getAuthInstance = getConfiguredAuth,
  getProfileStore = getConfiguredProfileStore,
  getStatisticsStore = getConfiguredStatisticsStore,
  getPlayerProEntitlementStore = getConfiguredPlayerProEntitlementStore,
  getProblemReportStore = getConfiguredProblemReportStore,
  getLeagueStore = getConfiguredLeagueStore,
  getCompetitionStore = getConfiguredCompetitionStore,
  getMatchStore = getConfiguredMatchStore,
  getMatchResultNotificationStore = getConfiguredMatchResultNotificationStore,
  getPracticeInvitationStore = getConfiguredPracticeInvitationStore,
  getCompetitiveSinglesInvitationStore = getConfiguredCompetitiveSinglesInvitationStore,
  getPlatformRoleStore = getConfiguredPlatformRoleStore,
  getSuperAdminReadStore = getConfiguredSuperAdminReadStore,
  getSoftTestErrorReportStore = async () => softTestErrorReportStore,
  getSuperAdminPlayerProfileStore = getConfiguredSuperAdminPlayerProfileStore,
  getStandingsStore = getConfiguredStandingsStore,
  getTournamentStore = getConfiguredTournamentStore,
  getTestFlyerMembershipAwardService = null,
  enableSuperAdminProfileBrowserAcceptance = false,
  enableGuardedRegistrationIntegration = false,
  enablePlayerProMembershipRead = false,
  enableSuperAdminPlayerProMembershipRead = false,
  enableSuperAdminPlayerProMembershipWrites = false,
  enableTestFlyerAwardPreview = false,
  enableTestFlyerAwardApplication = false,
  enableDurableProblemReports = false,
  enableMatchResultNotifications = false
} = {}) {
  const app = express();
  const allowedOrigins = new Set(
    (process.env.ALLOWED_ORIGINS || "http://localhost:5500,http://127.0.0.1:5500")
      .split(",")
      .map((origin) => origin.trim())
      .filter(Boolean)
  );
  // This is a process-local capability supplied only by the dedicated guarded
  // disposable browser worker. Environment variables alone never open the gate.
  const registrationOnlyMarker = process.env.BREAKDISH_SUPER_ADMIN_REGISTRATION_INTEGRATION_ONLY;
  const guardedProfileBrowserAcceptanceEnabled = registrationOnlyMarker == null &&
    enableSuperAdminProfileBrowserAcceptance === true &&
    isGuardedSuperAdminProfileBrowserProcess();
  // The focused registration integration uses the same independently verified
  // disposable process context, but deliberately does not enable profile edits.
  const guardedRegistrationIntegrationEnabled = registrationOnlyMarker === "1" &&
    enableGuardedRegistrationIntegration === true &&
    isGuardedSuperAdminProfileBrowserProcess();
  const guardedSignupEnabled = guardedProfileBrowserAcceptanceEnabled || guardedRegistrationIntegrationEnabled;
  const profileEditingEnabled = SUPER_ADMIN_PLAYER_PROFILE_EDITS_ENABLED || guardedProfileBrowserAcceptanceEnabled;
  const playerProMembershipReadEnabled = enablePlayerProMembershipRead === true && process.env.NODE_ENV === "test";
  const superAdminPlayerProMembershipReadEnabled = enableSuperAdminPlayerProMembershipRead === true && process.env.NODE_ENV === "test";
  const playerProMembershipWritesEnabled = enableSuperAdminPlayerProMembershipWrites === true && process.env.NODE_ENV === "test";
  const competitiveSinglesInvitationsEnabled = process.env.NODE_ENV !== "production" &&
    process.env.BREAKDISH_COMPETITIVE_SINGLES_INVITATIONS_ENABLED === "true";
  const testFlyerAwardPreviewEnabled = enableTestFlyerAwardPreview === true && process.env.NODE_ENV === "test";
  const testFlyerAwardApplicationEnabled = enableTestFlyerAwardApplication === true && process.env.NODE_ENV === "test";
  const durableProblemReportsEnabled = enableDurableProblemReports === true && process.env.NODE_ENV === "test";
  let configuredTestFlyerAwardServicePromise;
  const requirePlayerProPersonalData = async (userId, res, featureKey) => {
    if (!playerProMembershipReadEnabled) {
      res.status(503).json({ error: "Personal statistics and history are temporarily unavailable." });
      return false;
    }
    try {
      const store = await getPlayerProEntitlementStore();
      if (typeof store?.getMembership !== "function") throw new Error("Membership projection is unavailable.");
      const membership = await store.getMembership(userId);
      const statusIsCoherent = membership?.status === "player_pro"
        ? membership.isPlayerPro === true
        : membership?.status === "free" && membership.isPlayerPro === false;
      if (!statusIsCoherent) throw new Error("Membership projection is inconsistent.");
      if (!canUseMembershipFeature({
        membershipStatus: membership.status,
        featureKey,
        featureTiers: { personal_statistics: "player_pro", personal_match_history: "player_pro" }
      })) {
        res.status(403).json({ error: "Active Player Pro is required to view your personal statistics and match history." });
        return false;
      }
      return true;
    } catch {
      res.status(503).json({ error: "Personal statistics and history are temporarily unavailable." });
      return false;
    }
  };
  const resolveTestFlyerAwardService = async () => {
    if (typeof getTestFlyerMembershipAwardService === "function") return getTestFlyerMembershipAwardService();
    if ((!testFlyerAwardPreviewEnabled && !testFlyerAwardApplicationEnabled) || process.env.NODE_ENV !== "test") return null;
    const approvedEventId = process.env.BREAKDISH_TEST_FLYER_EVENT_ID;
    if (typeof approvedEventId !== "string" || !isUuid(approvedEventId)) return null;
    configuredTestFlyerAwardServicePromise ??= (async () => {
      const [{ database }, eventStore, matchStore, membershipStore, platformRoles] = await Promise.all([
        import("./auth.js"), getConfiguredTournamentStore(), getConfiguredMatchStore(),
        getConfiguredPlayerProEntitlementStore(), getConfiguredPlatformRoleStore()
      ]);
      return createTestFlyerMembershipAwardService({
        approvedEventId,
        eventStore,
        matchStore,
        membershipStore,
        authorizeSuperAdmin: async (actorUserId) => {
          await platformRoles.requireSuperAdmin(actorUserId);
          return true;
        },
        withEventResultLock: (eventId, operation) => withEventResultLock(database, eventId, operation),
        enableApplication: testFlyerAwardApplicationEnabled
      });
    })();
    return configuredTestFlyerAwardServicePromise;
  };
  const guardedSignupDiagnosticRequests = new WeakSet();
  const sendGuardedSignupDiagnostic = (req, category) => {
    if (!req || guardedSignupDiagnosticRequests.has(req)) return;
    guardedSignupDiagnosticRequests.add(req);
    try {
      if (guardedSignupEnabled && process.connected && typeof process.send === "function") {
        process.send({ type: "diagnostic", category }, () => {});
      }
    } catch { /* Diagnostic IPC must never change API request handling. */ }
  };

  app.disable("x-powered-by");
  app.set("trust proxy", 1);
  app.use(helmet());

  app.use((req, res, next) => {
    const origin = req.get("origin");

    if (origin && !allowedOrigins.has(origin)) {
      return res.status(403).json({ error: "This website is not allowed to use the API." });
    }

    if (origin) {
      res.set("Access-Control-Allow-Origin", origin);
      res.set("Access-Control-Allow-Credentials", "true");
      res.vary("Origin");
      res.set("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS");
      res.set("Access-Control-Allow-Headers", "Content-Type, Authorization, X-Requested-With, Idempotency-Key");
    }

    if (req.method === "OPTIONS") return res.sendStatus(204);
    return next();
  });

  // Buffer auth request bodies with a strict cap, then restore their text for Better Call.
  // Better Auth's Node adapter supports an already-read req.body and rebuilds the stream.
  app.use("/api/auth", express.raw({ limit: "12kb", type: () => true }), (req, _res, next) => {
    if (Buffer.isBuffer(req.body)) req.body = req.body.toString("utf8");
    next();
  });

  if (guardedSignupEnabled) {
    app.post("/api/auth/sign-up/email", createSuperAdminProfileBrowserSignupGuard());
  }

  app.all("/api/auth/*splat", async (req, res, next) => {
    observeGuardedSuperAdminSignupResponse(req, res, {
      enabled: guardedSignupEnabled,
      report: (category) => sendGuardedSignupDiagnostic(req, category)
    });
    try {
      const auth = await getAuthInstance();
      return toNodeHandler(auth)(req, res, next);
    } catch (error) {
      return next(error);
    }
  });

  app.use((req, res, next) => {
    const isRoundRobinSave = /^\/api\/leagues\/[^/]+\/seasons\/[^/]+\/round-robin\/save\/?$/.test(req.path);
    return express.json({ limit: isRoundRobinSave ? "128kb" : "12kb", strict: true })(req, res, next);
  });

  const contactLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 5,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    handler: (_req, res) => {
      res.status(429).json({ error: "Too many enquiries from this connection. Please try again later." });
    }
  });
  const profileLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 30,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    handler: (_req, res) => {
      res.status(429).json({ error: "Too many profile requests. Please wait before trying again." });
    }
  });
  const superAdminReadLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 60,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    handler: (_req, res) => {
      res.status(429).json({ error: "Too many platform overview requests. Please wait before trying again." });
    }
  });
  const problemReportReadLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 60,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    handler: (_req, res) => res.status(429).json({ error: "Too many problem-report requests. Please wait before trying again." })
  });
  const problemReportMutationLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 20,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    handler: (_req, res) => res.status(429).json({ error: "Too many problem-report changes. Please wait before trying again." })
  });
  const softTestErrorReportLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 20,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    handler: (_req, res) => res.status(429).json({ error: "Too many test error reports. Please contact the BREAK DISH owner with the reference already shown." })
  });
  const superAdminProfileEditLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 10,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    handler: (_req, res) => res.status(429).json({ error: "Too many player profile edit requests. Please wait before trying again." })
  });
  const playerProMembershipMutationLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 10,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    handler: (_req, res) => res.status(429).json({ error: "Too many membership changes. Please wait before trying again." })
  });
  const leagueCreateLimiter = rateLimit({
    windowMs: 60 * 60 * 1000,
    limit: 5,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    handler: (_req, res) => res.status(429).json({ error: "Too many league creation attempts. Please try again later." })
  });
  const leagueMutationLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 30,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    handler: (_req, res) => res.status(429).json({ error: "Too many league requests. Please wait before trying again." })
  });
  const competitionMutationLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 60,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    handler: (_req, res) => res.status(429).json({ error: "Too many season or team changes. Please wait before trying again." })
  });
  const matchMutationLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 120,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    handler: (_req, res) => res.status(429).json({ error: "Too many scoreboard changes. Please wait before trying again." })
  });
  const practiceInvitationCreateLimiter = rateLimit({
    windowMs: 60 * 60 * 1000,
    limit: 5,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    handler: (_req, res) => res.status(429).json({ error: "Too many Practice invitations. Please try again later." })
  });
  const practiceInvitationActionLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 30,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    handler: (_req, res) => res.status(429).json({ error: "Too many Practice invitation requests. Please wait before trying again." })
  });
  const competitiveSinglesInvitationCreateLimiter = rateLimit({
    windowMs: 60 * 60 * 1000,
    limit: 5,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    handler: (_req, res) => res.status(429).json({ error: "Too many Competitive Singles challenges. Please try again later." })
  });
  const competitiveSinglesInvitationActionLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 30,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    handler: (_req, res) => res.status(429).json({ error: "Too many Competitive Singles invitation requests. Please wait before trying again." })
  });
  const platformRoleMutationLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 30,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    handler: (_req, res) => res.status(429).json({ error: "Too many platform role changes. Please wait before trying again." })
  });
  const eventAdministratorReadLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 60,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    handler: (_req, res) => res.status(429).json({ error: "Too many event administrator requests. Please wait before trying again." })
  });
  const eventAdministratorMutationLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 20,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    handler: (_req, res) => res.status(429).json({ error: "Too many event administrator changes. Please try again later." })
  });

  app.get("/healthz", (_req, res) => res.json({ ok: true }));

  app.get("/api/me", async (req, res, next) => {
    try {
      res.set("Cache-Control", "private, no-store, max-age=0");
      res.set("Pragma", "no-cache");
      const auth = await getAuthInstance();
      const session = await auth.api.getSession({ headers: fromNodeHeaders(req.headers) });
      if (!session) return res.status(401).json({ error: "Please sign in to continue." });
      return res.json({
        user: {
          id: session.user.id,
          name: session.user.name,
          email: session.user.email,
          emailVerified: session.user.emailVerified,
          image: session.user.image
        },
        session: { expiresAt: session.session.expiresAt }
      });
    } catch (error) {
      return next(error);
    }
  });

  app.get("/api/me/player-pro", profileLimiter, async (req, res, next) => {
    res.set("Cache-Control", "private, no-store, max-age=0");
    res.set("Pragma", "no-cache");
    try {
      const auth = await getAuthInstance();
      const session = await auth.api.getSession({ headers: fromNodeHeaders(req.headers) });
      if (!session) return res.status(401).json({ error: "Please sign in to view membership information." });
      if (!playerProMembershipReadEnabled) {
        return res.status(503).json({ error: "Membership records are not connected to this release." });
      }
      try {
        const store = await getPlayerProEntitlementStore();
        const membership = await store.getMembership(session.user.id);
        let allowance = { status: "unavailable" };
        if (typeof store.getFlyerAllowance === "function") {
          try {
            const projection = await store.getFlyerAllowance(session.user.id);
            if (projection?.status === "available") allowance = projection;
          } catch {
            // Allowance failure must not erase a separate, valid self-membership projection.
            // The client receives no stale balance and renders allowance as unavailable.
          }
        }
        return res.json({ membership, flyerAllowance: allowance.status === "available" ? allowance : { status: "unavailable" } });
      } catch {
        return res.status(503).json({ error: "Membership information is temporarily unavailable." });
      }
    } catch (error) {
      return next(error);
    }
  });

  app.get("/api/me/profile", profileLimiter, async (req, res, next) => {
    try {
      res.set("Cache-Control", "private, no-store, max-age=0");
      res.set("Pragma", "no-cache");
      const auth = await getAuthInstance();
      const session = await auth.api.getSession({ headers: fromNodeHeaders(req.headers) });
      if (!session) return res.status(401).json({ error: "Please sign in to continue." });
      const profiles = await getProfileStore();
      const accountName = typeof session.user.name === "string" && session.user.name.trim()
        ? session.user.name.trim()
        : "Player";
      const profile = await profiles.getOrCreate(session.user.id, accountName);
      return res.json({ profile });
    } catch (error) {
      return next(error);
    }
  });

  app.get("/api/me/statistics", profileLimiter, async (req, res, next) => {
    try {
      res.set("Cache-Control", "private, no-store, max-age=0");
      res.set("Pragma", "no-cache");
      const auth = await getAuthInstance();
      const session = await auth.api.getSession({ headers: fromNodeHeaders(req.headers) });
      if (!session) return res.status(401).json({ error: "Please sign in to view your player statistics." });
      if (!await requirePlayerProPersonalData(session.user.id, res, "personal_statistics")) return;
      const statistics = await (await getStatisticsStore()).getPersonalStatistics(session.user.id);
      return res.json({ statistics });
    } catch (error) {
      return next(error);
    }
  });

  app.get("/api/me/matches", profileLimiter, async (req, res, next) => {
    try {
      res.set("Cache-Control", "private, no-store, max-age=0");
      res.set("Pragma", "no-cache");
      const auth = await getAuthInstance();
      const session = await auth.api.getSession({ headers: fromNodeHeaders(req.headers) });
      if (!session) return res.status(401).json({ error: "Please sign in to view your match history." });
      const parsePositiveInteger = (value, fallback, maximum) => {
        if (value === undefined) return fallback;
        if (typeof value !== "string" || !/^[1-9]\d{0,5}$/.test(value)) return null;
        const parsed = Number(value);
        return Number.isSafeInteger(parsed) && parsed <= maximum ? parsed : null;
      };
      const page = parsePositiveInteger(req.query.page, 1, 100_000);
      const pageSize = parsePositiveInteger(req.query.pageSize, 20, 50);
      const view = req.query.view === undefined ? "history" : req.query.view;
      if (typeof view !== "string" || !["history", "upcoming"].includes(view)) {
        return res.status(400).json({ error: "Choose a supported match view." });
      }
      const type = typeof req.query.type === "string" && req.query.type ? req.query.type : null;
      if (!page || !pageSize) return res.status(400).json({ error: "Choose a valid match-history page." });
      const from = req.query.from;
      const to = req.query.to;
      if ((from !== undefined && typeof from !== "string") || (to !== undefined && typeof to !== "string")) {
        return res.status(400).json({ error: "Choose a valid match-history date range." });
      }
      if (view === "upcoming" && (type !== null || from !== undefined || to !== undefined)) {
        return res.status(400).json({ error: "Upcoming fixtures cannot use history filters." });
      }
      if (view === "history" && !await requirePlayerProPersonalData(session.user.id, res, "personal_match_history")) return;
      const historyOptions = { type, page, pageSize };
      if (from !== undefined) historyOptions.from = from;
      if (to !== undefined) historyOptions.to = to;
      historyOptions.upcomingOnly = view === "upcoming";
      const history = await (await getStatisticsStore()).getPersonalMatchHistory(session.user.id, historyOptions);
      return res.json({ history });
    } catch (error) {
      return next(error);
    }
  });

  app.put("/api/me/profile", profileLimiter, async (req, res, next) => {
    try {
      res.set("Cache-Control", "private, no-store, max-age=0");
      res.set("Pragma", "no-cache");
      const auth = await getAuthInstance();
      const session = await auth.api.getSession({ headers: fromNodeHeaders(req.headers) });
      if (!session) return res.status(401).json({ error: "Please sign in to continue." });

      const body = req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : {};
      const displayName = typeof body.displayName === "string" ? body.displayName.trim() : "";
      const location = body.location === undefined || body.location === null ? "" : body.location;
      const biography = body.biography === undefined || body.biography === null ? "" : body.biography;
      if (!displayName || displayName.length > 80) {
        return res.status(400).json({ error: "Display name is required and must be 80 characters or fewer." });
      }
      if (typeof location !== "string" || location.trim().length > 120) {
        return res.status(400).json({ error: "Location must be 120 characters or fewer." });
      }
      if (typeof biography !== "string" || biography.trim().length > 500) {
        return res.status(400).json({ error: "Biography must be 500 characters or fewer." });
      }

      const profiles = await getProfileStore();
      const profile = await profiles.update(session.user.id, {
        displayName,
        location: location.trim() || null,
        biography: biography.trim() || null
      });
      return res.json({ profile });
    } catch (error) {
      return next(error);
    }
  });

  app.get("/api/leagues", async (req, res, next) => {
    try {
      const auth = await getAuthInstance();
      const session = await auth.api.getSession({ headers: fromNodeHeaders(req.headers) });
      const leagues = await (await getLeagueStore()).listPublic(session?.user.id || null);
      return res.json({ leagues });
    } catch (error) {
      return next(error);
    }
  });

  app.get("/api/me/leagues", async (req, res, next) => {
    try {
      const auth = await getAuthInstance();
      const session = await auth.api.getSession({ headers: fromNodeHeaders(req.headers) });
      if (!session) return res.status(401).json({ error: "Please sign in to continue." });
      const leagues = await (await getLeagueStore()).listMine(session.user.id);
      return res.json({ leagues });
    } catch (error) {
      return next(error);
    }
  });

  app.get("/api/me/managed-leagues", async (req, res, next) => {
    try {
      const auth = await getAuthInstance();
      const session = await auth.api.getSession({ headers: fromNodeHeaders(req.headers) });
      if (!session) return res.status(401).json({ error: "Please sign in to view leagues you manage." });
      const leagues = await (await getLeagueStore()).listManaged(session.user.id);
      return res.json({ leagues });
    } catch (error) {
      return next(error);
    }
  });

  app.get("/api/leagues/:leagueId", async (req, res, next) => {
    try {
      if (!isUuid(req.params.leagueId)) return res.status(400).json({ error: "Enter a valid league ID." });
      const auth = await getAuthInstance();
      const session = await auth.api.getSession({ headers: fromNodeHeaders(req.headers) });
      const league = await (await getLeagueStore()).getPublicById(req.params.leagueId, session?.user.id || null);
      if (!league) return res.status(404).json({ error: "This public league could not be found." });
      return res.json({ league });
    } catch (error) {
      return next(error);
    }
  });

  app.post("/api/leagues", leagueCreateLimiter, async (req, res, next) => {
    try {
      const auth = await getAuthInstance();
      const session = await auth.api.getSession({ headers: fromNodeHeaders(req.headers) });
      if (!session) return res.status(401).json({ error: "Sign in to create a league." });
      const body = req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : {};
      const name = typeof body.name === "string" ? body.name.trim() : "";
      const description = body.description === undefined || body.description === null ? "" : body.description;
      const location = body.location === undefined || body.location === null ? "" : body.location;
      const joinPolicy = body.joinPolicy === undefined ? "approval" : body.joinPolicy;
      if (!name || name.length > 120) {
        return res.status(400).json({ error: "League name is required and must be 120 characters or fewer." });
      }
      if (typeof description !== "string" || description.trim().length > 1000) {
        return res.status(400).json({ error: "Description must be 1,000 characters or fewer." });
      }
      if (typeof location !== "string" || location.trim().length > 160) {
        return res.status(400).json({ error: "Location must be 160 characters or fewer." });
      }
      if (!["open", "approval"].includes(joinPolicy)) {
        return res.status(400).json({ error: "Choose open joining or approval required." });
      }
      const result = await (await getLeagueStore()).create(session.user.id, {
        name,
        description: description.trim() || null,
        location: location.trim() || null,
        joinPolicy
      });
      return res.status(201).json(result);
    } catch (error) {
      return next(error);
    }
  });

  app.post("/api/leagues/:leagueId/join", leagueMutationLimiter, async (req, res, next) => {
    try {
      if (!isUuid(req.params.leagueId)) return res.status(400).json({ error: "Enter a valid league ID." });
      const auth = await getAuthInstance();
      const session = await auth.api.getSession({ headers: fromNodeHeaders(req.headers) });
      if (!session) return res.status(401).json({ error: "Sign in to join or request to join this league." });
      const result = await (await getLeagueStore()).join(req.params.leagueId, session.user.id);
      return res.status(result.repeated ? 200 : 201).json(result);
    } catch (error) {
      return next(error);
    }
  });

  app.get("/api/leagues/:leagueId/requests", async (req, res, next) => {
    try {
      if (!isUuid(req.params.leagueId)) return res.status(400).json({ error: "Enter a valid league ID." });
      const auth = await getAuthInstance();
      const session = await auth.api.getSession({ headers: fromNodeHeaders(req.headers) });
      if (!session) return res.status(401).json({ error: "Sign in to manage league requests." });
      const requests = await (await getLeagueStore()).listPending(req.params.leagueId, session.user.id);
      return res.json({ requests });
    } catch (error) {
      return next(error);
    }
  });

  app.post("/api/leagues/:leagueId/requests/:userId", leagueMutationLimiter, async (req, res, next) => {
    try {
      if (!isUuid(req.params.leagueId)) return res.status(400).json({ error: "Enter a valid league ID." });
      if (!isValidAccountId(req.params.userId)) return res.status(400).json({ error: "Enter a valid member ID." });
      const auth = await getAuthInstance();
      const session = await auth.api.getSession({ headers: fromNodeHeaders(req.headers) });
      if (!session) return res.status(401).json({ error: "Sign in to manage league requests." });
      const action = req.body?.action;
      if (!["approve", "decline"].includes(action)) {
        return res.status(400).json({ error: "Choose approve or decline for this request." });
      }
      const membership = await (await getLeagueStore()).reviewRequest(
        req.params.leagueId, session.user.id, req.params.userId, action
      );
      return res.json({ membership });
    } catch (error) {
      return next(error);
    }
  });

  app.get("/api/leagues/:leagueId/members", async (req, res, next) => {
    try {
      if (!isUuid(req.params.leagueId)) return res.status(400).json({ error: "Enter a valid league ID." });
      const auth = await getAuthInstance();
      const session = await auth.api.getSession({ headers: fromNodeHeaders(req.headers) });
      if (!session) return res.status(401).json({ error: "Sign in to manage league members." });
      const members = await (await getLeagueStore()).listMembers(req.params.leagueId, session.user.id);
      return res.json({ members });
    } catch (error) {
      return next(error);
    }
  });

  app.patch("/api/leagues/:leagueId/members/:userId/role", leagueMutationLimiter, async (req, res, next) => {
    try {
      if (!isUuid(req.params.leagueId)) return res.status(400).json({ error: "Enter a valid league ID." });
      if (!isValidAccountId(req.params.userId)) return res.status(400).json({ error: "Enter a valid member ID." });
      const auth = await getAuthInstance();
      const session = await auth.api.getSession({ headers: fromNodeHeaders(req.headers) });
      if (!session) return res.status(401).json({ error: "Sign in to manage league members." });
      const role = req.body?.role;
      if (!["administrator", "member"].includes(role)) {
        return res.status(400).json({ error: "A member can be assigned administrator or member access. Ownership cannot be reassigned here." });
      }
      const membership = await (await getLeagueStore()).setMemberRole(
        req.params.leagueId, session.user.id, req.params.userId, role
      );
      return res.json({ membership });
    } catch (error) {
      return next(error);
    }
  });

  app.get("/api/leagues/:leagueId/competition", async (req, res, next) => {
    try {
      if (!isUuid(req.params.leagueId)) return res.status(400).json({ error: "Enter a valid league ID." });
      const auth = await getAuthInstance();
      const session = await auth.api.getSession({ headers: fromNodeHeaders(req.headers) });
      const competition = await (await getCompetitionStore()).getCompetition(req.params.leagueId, session?.user.id || null);
      if (!competition) return res.status(404).json({ error: "This public league could not be found." });
      return res.json({ competition });
    } catch (error) {
      return next(error);
    }
  });

  app.post("/api/leagues/:leagueId/seasons", competitionMutationLimiter, async (req, res, next) => {
    try {
      if (!isUuid(req.params.leagueId)) return res.status(400).json({ error: "Enter a valid league ID." });
      const auth = await getAuthInstance();
      const session = await auth.api.getSession({ headers: fromNodeHeaders(req.headers) });
      if (!session) return res.status(401).json({ error: "Sign in as a league owner or administrator to create a season." });
      const body = asRecord(req.body);
      const name = typeof body.name === "string" ? body.name.trim() : "";
      const dateError = validateDateRange(body.startsOn, body.endsOn);
      if (!name || name.length > 120) return res.status(400).json({ error: "Season name is required and must be 120 characters or fewer." });
      if (dateError) return res.status(400).json({ error: dateError });
      const season = await (await getCompetitionStore()).createSeason(req.params.leagueId, session.user.id, {
        name, startsOn: body.startsOn || null, endsOn: body.endsOn || null
      });
      return res.status(201).json({ season });
    } catch (error) {
      return next(error);
    }
  });

  app.get("/api/leagues/:leagueId/seasons/:seasonId/standings", async (req, res, next) => {
    try {
      if (!isUuid(req.params.leagueId) || !isUuid(req.params.seasonId)) {
        return res.status(400).json({ error: "Enter valid league and season IDs." });
      }
      const competitionType = req.query.format;
      if (!isStandingsType(competitionType)) return res.status(400).json({ error: "Choose Team, Singles or Doubles League standings." });
      const standings = await (await getStandingsStore()).getPublishedStandings(
        req.params.leagueId, req.params.seasonId, competitionType
      );
      res.set("Cache-Control", "no-store, max-age=0");
      if (!standings) return res.status(404).json({ error: "No official standings table has been published for this competition." });
      return res.json({ standings });
    } catch (error) {
      return next(error);
    }
  });

  app.get("/api/leagues/:leagueId/seasons/:seasonId/standings/:competitionType/rules", async (req, res, next) => {
    try {
      if (!isUuid(req.params.leagueId) || !isUuid(req.params.seasonId) || !isStandingsType(req.params.competitionType)) {
        return res.status(400).json({ error: "Enter valid league, season and competition format values." });
      }
      const session = await matchSession(req);
      if (!session) return res.status(401).json({ error: "Sign in as a league owner or administrator to view standings configuration." });
      const versions = await (await getStandingsStore()).listRuleVersions(
        req.params.leagueId, req.params.seasonId, session.user.id, req.params.competitionType
      );
      res.set("Cache-Control", "no-store, max-age=0");
      return res.json({ versions });
    } catch (error) {
      return next(error);
    }
  });

  app.put("/api/leagues/:leagueId/seasons/:seasonId/standings/:competitionType/rules", competitionMutationLimiter, async (req, res, next) => {
    try {
      if (!isUuid(req.params.leagueId) || !isUuid(req.params.seasonId) || !isStandingsType(req.params.competitionType)) {
        return res.status(400).json({ error: "Enter valid league, season and competition format values." });
      }
      const session = await matchSession(req);
      if (!session) return res.status(401).json({ error: "Sign in as a league owner or administrator to configure official standings." });
      const body = asRecord(req.body);
      if (body.competitionType !== req.params.competitionType) {
        return res.status(400).json({ error: "The rules format must match the selected league competition." });
      }
      const version = await (await getStandingsStore()).createRuleVersion(
        req.params.leagueId, req.params.seasonId, session.user.id, body
      );
      return res.status(201).json({ version });
    } catch (error) {
      return next(error);
    }
  });

  app.post("/api/leagues/:leagueId/seasons/:seasonId/standings/:competitionType/versions/:versionId/publish", competitionMutationLimiter, async (req, res, next) => {
    let diagnosticOperation = "standings-publication-authentication";
    try {
      if (!isUuid(req.params.leagueId) || !isUuid(req.params.seasonId) || !isUuid(req.params.versionId) ||
          !isStandingsType(req.params.competitionType)) {
        return res.status(400).json({ error: "Enter valid league, season, format and version values." });
      }
      const session = await matchSession(req);
      if (!session) return res.status(401).json({ error: "Sign in as a league owner or administrator to publish official standings." });
      diagnosticOperation = "standings-rule-version-list";
      const versions = await (await getStandingsStore()).listRuleVersions(
        req.params.leagueId, req.params.seasonId, session.user.id, req.params.competitionType
      );
      const selected = versions.find(({ id }) => id === req.params.versionId);
      if (!selected) return res.status(404).json({ error: "This standings rule version could not be found." });
      diagnosticOperation = "standings-rule-version-publication";
      const standings = await (await getStandingsStore()).publishRuleVersion(
        req.params.leagueId, req.params.seasonId, session.user.id, req.params.versionId
      );
      return res.json({ standings });
    } catch (error) {
      if (process.env.NODE_ENV === "test" && process.env.BREAKDISH_STANDINGS_PUBLICATION_DIAGNOSTICS === "1") {
        const sqlState = typeof error?.code === "string" && /^[0-9A-Z]{5}$/.test(error.code)
          ? error.code
          : null;
        console.error(`BREAKDISH_STANDINGS_PUBLICATION_FAILURE:${JSON.stringify({
          operation: diagnosticOperation,
          sqlState
        })}`);
      }
      return next(error);
    }
  });

  app.post("/api/leagues/:leagueId/seasons/:seasonId/standings/:competitionType/withdraw", competitionMutationLimiter, async (req, res, next) => {
    try {
      if (!isUuid(req.params.leagueId) || !isUuid(req.params.seasonId) || !isStandingsType(req.params.competitionType)) {
        return res.status(400).json({ error: "Enter valid league, season and competition format values." });
      }
      const session = await matchSession(req);
      if (!session) return res.status(401).json({ error: "Sign in as a league owner or administrator to withdraw official standings." });
      const result = await (await getStandingsStore()).withdrawPublishedRules(
        req.params.leagueId, req.params.seasonId, req.params.competitionType, session.user.id, req.body?.reason
      );
      return res.json(result);
    } catch (error) {
      return next(error);
    }
  });

  app.patch("/api/seasons/:seasonId", competitionMutationLimiter, async (req, res, next) => {
    try {
      if (!isUuid(req.params.seasonId)) return res.status(400).json({ error: "Enter a valid season ID." });
      const auth = await getAuthInstance();
      const session = await auth.api.getSession({ headers: fromNodeHeaders(req.headers) });
      if (!session) return res.status(401).json({ error: "Sign in as a league owner or administrator to manage this season." });
      const body = asRecord(req.body);
      const details = {};
      if (Object.hasOwn(body, "name")) {
        if (typeof body.name !== "string" || !body.name.trim() || body.name.trim().length > 120) {
          return res.status(400).json({ error: "Season name is required and must be 120 characters or fewer." });
        }
        details.name = body.name.trim();
      }
      if (Object.hasOwn(body, "startsOn")) details.startsOn = body.startsOn || null;
      if (Object.hasOwn(body, "endsOn")) details.endsOn = body.endsOn || null;
      if (Object.hasOwn(body, "status")) {
        if (!["draft", "active", "completed"].includes(body.status)) return res.status(400).json({ error: "Choose draft, active or completed." });
        details.status = body.status;
      }
      if (!Object.keys(details).length) return res.status(400).json({ error: "Provide a season name, date or status to update." });
      const dateError = validateDateRange(details.startsOn, details.endsOn);
      if (dateError) return res.status(400).json({ error: dateError });
      const season = await (await getCompetitionStore()).updateSeason(req.params.seasonId, session.user.id, details);
      return res.json({ season });
    } catch (error) {
      return next(error);
    }
  });

  app.post("/api/seasons/:seasonId/divisions", competitionMutationLimiter, async (req, res, next) => {
    try {
      if (!isUuid(req.params.seasonId)) return res.status(400).json({ error: "Enter a valid season ID." });
      const auth = await getAuthInstance();
      const session = await auth.api.getSession({ headers: fromNodeHeaders(req.headers) });
      if (!session) return res.status(401).json({ error: "Sign in as a league owner or administrator to create a division." });
      const name = typeof req.body?.name === "string" ? req.body.name.trim() : "";
      if (!name || name.length > 100) return res.status(400).json({ error: "Division name is required and must be 100 characters or fewer." });
      const division = await (await getCompetitionStore()).createDivision(req.params.seasonId, session.user.id, name);
      return res.status(201).json({ division });
    } catch (error) {
      return next(error);
    }
  });

  app.patch("/api/divisions/:divisionId", competitionMutationLimiter, async (req, res, next) => {
    try {
      if (!isUuid(req.params.divisionId)) return res.status(400).json({ error: "Enter a valid division ID." });
      const auth = await getAuthInstance();
      const session = await auth.api.getSession({ headers: fromNodeHeaders(req.headers) });
      if (!session) return res.status(401).json({ error: "Sign in as a league owner or administrator to manage divisions." });
      const name = typeof req.body?.name === "string" ? req.body.name.trim() : "";
      if (!name || name.length > 100) return res.status(400).json({ error: "Division name is required and must be 100 characters or fewer." });
      const division = await (await getCompetitionStore()).updateDivision(req.params.divisionId, session.user.id, name);
      return res.json({ division });
    } catch (error) {
      return next(error);
    }
  });

  app.post("/api/seasons/:seasonId/teams", competitionMutationLimiter, async (req, res, next) => {
    try {
      if (!isUuid(req.params.seasonId)) return res.status(400).json({ error: "Enter a valid season ID." });
      const auth = await getAuthInstance();
      const session = await auth.api.getSession({ headers: fromNodeHeaders(req.headers) });
      if (!session) return res.status(401).json({ error: "Sign in as a league owner or administrator to create a team." });
      const body = asRecord(req.body);
      const name = typeof body.name === "string" ? body.name.trim() : "";
      const homeVenue = body.homeVenue === undefined || body.homeVenue === null ? "" : body.homeVenue;
      const divisionId = body.divisionId || null;
      if (!name || name.length > 120) return res.status(400).json({ error: "Team name is required and must be 120 characters or fewer." });
      if (typeof homeVenue !== "string" || homeVenue.trim().length > 160) return res.status(400).json({ error: "Home venue must be 160 characters or fewer." });
      if (divisionId !== null && !isUuid(divisionId)) return res.status(400).json({ error: "Choose a valid division." });
      const team = await (await getCompetitionStore()).createTeam(req.params.seasonId, session.user.id, {
        name, homeVenue: homeVenue.trim() || null, divisionId
      });
      return res.status(201).json({ team });
    } catch (error) {
      return next(error);
    }
  });

  app.patch("/api/teams/:teamId", competitionMutationLimiter, async (req, res, next) => {
    try {
      if (!isUuid(req.params.teamId)) return res.status(400).json({ error: "Enter a valid team ID." });
      const auth = await getAuthInstance();
      const session = await auth.api.getSession({ headers: fromNodeHeaders(req.headers) });
      if (!session) return res.status(401).json({ error: "Sign in as a league owner or administrator to manage this team." });
      const body = asRecord(req.body);
      const details = {};
      if (Object.hasOwn(body, "name")) {
        if (typeof body.name !== "string" || !body.name.trim() || body.name.trim().length > 120) return res.status(400).json({ error: "Team name is required and must be 120 characters or fewer." });
        details.name = body.name.trim();
      }
      if (Object.hasOwn(body, "homeVenue")) {
        if (body.homeVenue !== null && typeof body.homeVenue !== "string") return res.status(400).json({ error: "Enter a valid home venue." });
        if (typeof body.homeVenue === "string" && body.homeVenue.trim().length > 160) return res.status(400).json({ error: "Home venue must be 160 characters or fewer." });
        details.homeVenue = typeof body.homeVenue === "string" ? body.homeVenue.trim() || null : null;
      }
      if (Object.hasOwn(body, "divisionId")) {
        if (body.divisionId !== null && !isUuid(body.divisionId)) return res.status(400).json({ error: "Choose a valid division." });
        details.divisionId = body.divisionId;
      }
      if (Object.hasOwn(body, "status")) {
        if (!["active", "inactive"].includes(body.status)) return res.status(400).json({ error: "Choose active or inactive team status." });
        details.status = body.status;
      }
      if (!Object.keys(details).length) return res.status(400).json({ error: "Provide a team name, venue, division or status to update." });
      const team = await (await getCompetitionStore()).updateTeam(req.params.teamId, session.user.id, details);
      return res.json({ team });
    } catch (error) {
      return next(error);
    }
  });

  app.get("/api/teams/:teamId/eligible-players", async (req, res, next) => {
    try {
      if (!isUuid(req.params.teamId)) return res.status(400).json({ error: "Enter a valid team ID." });
      const auth = await getAuthInstance();
      const session = await auth.api.getSession({ headers: fromNodeHeaders(req.headers) });
      if (!session) return res.status(401).json({ error: "Sign in to manage this roster." });
      const players = await (await getCompetitionStore()).eligiblePlayers(req.params.teamId, session.user.id);
      return res.json({ players });
    } catch (error) {
      return next(error);
    }
  });

  app.post("/api/teams/:teamId/members", competitionMutationLimiter, async (req, res, next) => {
    try {
      if (!isUuid(req.params.teamId)) return res.status(400).json({ error: "Enter a valid team ID." });
      const userId = req.body?.userId;
      if (!isValidAccountId(userId)) return res.status(400).json({ error: "Choose a valid registered league member." });
      const reason = validateSigningReason(req.body?.reason);
      if (reason.error) return res.status(400).json({ error: reason.error });
      const auth = await getAuthInstance();
      const session = await auth.api.getSession({ headers: fromNodeHeaders(req.headers) });
      if (!session) return res.status(401).json({ error: "Sign in to manage this roster." });
      const result = await (await getCompetitionStore()).addTeamMember(req.params.teamId, session.user.id, userId, reason.value);
      return res.status(result.repeated ? 200 : 201).json(result);
    } catch (error) {
      return next(error);
    }
  });

  app.post("/api/teams/:teamId/transfers", competitionMutationLimiter, async (req, res, next) => {
    try {
      if (!isUuid(req.params.teamId)) return res.status(400).json({ error: "Enter a valid team ID." });
      const userId = req.body?.userId;
      if (!isValidAccountId(userId)) return res.status(400).json({ error: "Choose a valid registered league member." });
      const reason = validateSigningReason(req.body?.reason);
      if (reason.error) return res.status(400).json({ error: reason.error });
      const auth = await getAuthInstance();
      const session = await auth.api.getSession({ headers: fromNodeHeaders(req.headers) });
      if (!session) return res.status(401).json({ error: "Sign in as a league owner or administrator to transfer a player." });
      const result = await (await getCompetitionStore()).transferTeamMember(req.params.teamId, session.user.id, userId, reason.value);
      return res.status(201).json(result);
    } catch (error) {
      return next(error);
    }
  });

  app.get("/api/teams/:teamId/signing-history", async (req, res, next) => {
    try {
      if (!isUuid(req.params.teamId)) return res.status(400).json({ error: "Enter a valid team ID." });
      const auth = await getAuthInstance();
      const session = await auth.api.getSession({ headers: fromNodeHeaders(req.headers) });
      if (!session) return res.status(401).json({ error: "Sign in as a league owner or administrator to view signing history." });
      const events = await (await getCompetitionStore()).getTeamSigningHistory(req.params.teamId, session.user.id);
      return res.json({ events });
    } catch (error) {
      return next(error);
    }
  });

  app.delete("/api/teams/:teamId/members/:userId", competitionMutationLimiter, async (req, res, next) => {
    try {
      if (!isUuid(req.params.teamId)) return res.status(400).json({ error: "Enter a valid team ID." });
      if (!isValidAccountId(req.params.userId)) return res.status(400).json({ error: "Enter a valid player ID." });
      const auth = await getAuthInstance();
      const session = await auth.api.getSession({ headers: fromNodeHeaders(req.headers) });
      if (!session) return res.status(401).json({ error: "Sign in to manage this roster." });
      const membership = await (await getCompetitionStore()).removeTeamMember(req.params.teamId, session.user.id, req.params.userId);
      return res.json({ membership });
    } catch (error) {
      return next(error);
    }
  });

  app.put("/api/teams/:teamId/captain", competitionMutationLimiter, async (req, res, next) => {
    try {
      if (!isUuid(req.params.teamId)) return res.status(400).json({ error: "Enter a valid team ID." });
      const userId = req.body?.userId;
      if (!isValidAccountId(userId)) return res.status(400).json({ error: "Choose a player on this team roster." });
      const auth = await getAuthInstance();
      const session = await auth.api.getSession({ headers: fromNodeHeaders(req.headers) });
      if (!session) return res.status(401).json({ error: "Sign in as a league owner or administrator to assign a captain." });
      const membership = await (await getCompetitionStore()).assignCaptain(req.params.teamId, session.user.id, userId);
      return res.json({ membership });
    } catch (error) {
      return next(error);
    }
  });

  app.delete("/api/teams/:teamId/captain", competitionMutationLimiter, async (req, res, next) => {
    try {
      if (!isUuid(req.params.teamId)) return res.status(400).json({ error: "Enter a valid team ID." });
      const auth = await getAuthInstance();
      const session = await auth.api.getSession({ headers: fromNodeHeaders(req.headers) });
      if (!session) return res.status(401).json({ error: "Sign in as a league owner or administrator to remove a captain." });
      const membership = await (await getCompetitionStore()).removeCaptain(req.params.teamId, session.user.id);
      return res.json({ membership });
    } catch (error) {
      return next(error);
    }
  });

  const platformSession = async (req) => {
    const auth = await getAuthInstance();
    return auth.api.getSession({ headers: fromNodeHeaders(req.headers) });
  };

  async function requireProblemReportSession(req, res) {
    res.set("Cache-Control", "private, no-store, max-age=0");
    res.set("Pragma", "no-cache");
    const session = await platformSession(req);
    if (!session?.user?.id) {
      res.status(401).json({ error: "Sign in to use problem reports." });
      return null;
    }
    if (!durableProblemReportsEnabled) {
      res.status(503).json({ error: "Durable problem reporting is not connected to this release." });
      return null;
    }
    return session;
  }

  app.post("/api/problem-reports", problemReportMutationLimiter, async (req, res, next) => {
    try {
      const session = await requireProblemReportSession(req, res);
      if (!session) return;
      const body = asRecord(req.body);
      const keys = Object.keys(body).sort();
      const expectedKeys = ["description", "eventId", "idempotencyKey", "kind", "matchId", "severity", "summaryCode"];
      if (keys.length !== expectedKeys.length || keys.some((key, index) => key !== expectedKeys[index])) {
        return res.status(400).json({ error: "The problem report is invalid." });
      }
      const result = await (await getProblemReportStore()).record(session.user.id, body);
      return res.status(result.duplicate ? 200 : 201).json(result);
    } catch (error) {
      if (error instanceof ProblemReportStoreError) return res.status(error.status).json({ error: error.message });
      return next(error);
    }
  });

  app.get("/api/problem-reports", problemReportReadLimiter, async (req, res, next) => {
    try {
      const session = await requireProblemReportSession(req, res);
      if (!session) return;
      const eventId = req.query.eventId === undefined ? null : req.query.eventId;
      const limit = req.query.limit === undefined ? 50 : Number(req.query.limit);
      const reports = await (await getProblemReportStore()).list(session.user.id, { eventId, limit });
      return res.json({ reports });
    } catch (error) {
      if (error instanceof ProblemReportStoreError) return res.status(error.status).json({ error: error.message });
      return next(error);
    }
  });

  app.patch("/api/problem-reports/:reportId", problemReportMutationLimiter, async (req, res, next) => {
    try {
      const session = await requireProblemReportSession(req, res);
      if (!session) return;
      const body = asRecord(req.body);
      const keys = Object.keys(body).sort();
      if (keys.some((key) => !["resolutionCode", "status"].includes(key)) ||
          !Object.hasOwn(body, "status") ||
          (body.status === "resolved") !== Object.hasOwn(body, "resolutionCode")) {
        return res.status(400).json({ error: "The problem-report update is invalid." });
      }
      const report = await (await getProblemReportStore()).transition(session.user.id, req.params.reportId, {
        status: body.status,
        resolutionCode: body.resolutionCode ?? null
      });
      return res.json({ report });
    } catch (error) {
      if (error instanceof ProblemReportStoreError) return res.status(error.status).json({ error: error.message });
      return next(error);
    }
  });

  const requireSuperAdminSession = async (req, res) => {
    res.set("Cache-Control", "private, no-store, max-age=0");
    res.set("Pragma", "no-cache");
    const session = await platformSession(req);
    if (!session?.user?.id) {
      res.status(401).json({ error: "Please sign in to continue." });
      return null;
    }
    await (await getPlatformRoleStore()).requireSuperAdmin(session.user.id);
    return session;
  };

  const preparePlayerProMembershipCommand = async (req, res, storeMethod, { allowedBodyKeys = ["reason"] } = {}) => {
    if (!playerProMembershipWritesEnabled) {
      res.status(503).json({ error: "Membership changes are not connected to this release." });
      return null;
    }
    const session = await requireSuperAdminSession(req, res);
    if (!session) return null;
    const body = req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : {};
    if (Object.keys(body).some((key) => !allowedBodyKeys.includes(key))) {
      res.status(400).json({ error: "The membership request contains unsupported fields." });
      return null;
    }
    const idempotencyKey = req.get("idempotency-key");
    if (!idempotencyKey) {
      res.status(400).json({ error: "An idempotency key is required." });
      return null;
    }
    const store = await getPlayerProEntitlementStore();
    if (!store || typeof store[storeMethod] !== "function") {
      res.status(503).json({ error: "Membership changes are not connected to this release." });
      return null;
    }
    return { session, store, ...body, idempotencyKey };
  };

  app.get("/api/platform/super-admin/test-flyer/membership-awards/preview", superAdminReadLimiter, async (req, res) => {
    res.set("Cache-Control", "private, no-store, max-age=0");
    res.set("Pragma", "no-cache");
    try {
      if (!testFlyerAwardPreviewEnabled) {
        return res.status(503).json({ error: "Test Flyer award preview is not connected to this release." });
      }
      const session = await requireSuperAdminSession(req, res);
      if (!session) return;
      const keys = Object.keys(req.query ?? {});
      const eventId = req.query?.eventId;
      if (keys.length !== 1 || keys[0] !== "eventId" || typeof eventId !== "string" || !isUuid(eventId)) {
        return res.status(400).json({ error: "Choose the configured Test Flyer event." });
      }
      const service = await resolveTestFlyerAwardService();
      if (typeof service?.preview !== "function") {
        return res.status(503).json({ error: "Test Flyer award preview is not connected to this release." });
      }
      const preview = await service.preview(session.user.id, eventId);
      return res.json({ preview });
    } catch (error) {
      if (error instanceof PlatformRoleError) return res.status(error.status).json({ error: error.message });
      if (error?.status === 401) return res.status(401).json({ error: "An authenticated Super Admin account is required." });
      if (error?.status === 403) return res.status(403).json({ error: "This action requires the BREAK DISH Super Admin." });
      return res.status(503).json({ error: "Test Flyer award preview is temporarily unavailable." });
    }
  });

  app.post("/api/platform/super-admin/test-flyer/membership-awards/apply", playerProMembershipMutationLimiter, async (req, res) => {
    res.set("Cache-Control", "private, no-store, max-age=0");
    res.set("Pragma", "no-cache");
    try {
      if (!testFlyerAwardApplicationEnabled) {
        return res.status(503).json({ error: "Test Flyer membership award application is not connected to this release." });
      }
      const session = await requireSuperAdminSession(req, res);
      if (!session) return;
      if (Object.keys(req.query ?? {}).length !== 0) {
        return res.status(400).json({ error: "Choose the configured Test Flyer event." });
      }
      const body = req.body;
      const keys = body && typeof body === "object" && !Array.isArray(body) ? Object.keys(body) : [];
      if (keys.length !== 1 || keys[0] !== "eventId" || typeof body.eventId !== "string" || !isUuid(body.eventId)) {
        return res.status(400).json({ error: "Choose the configured Test Flyer event." });
      }
      const service = await resolveTestFlyerAwardService();
      if (typeof service?.apply !== "function") {
        return res.status(503).json({ error: "Test Flyer membership award application is not connected to this release." });
      }
      // The service reloads persisted entries, the confirmed draw, final matches,
      // revision history and membership ledger under the shared event-result lock.
      // No client preview or client-provided award plan is accepted here.
      const result = await service.apply(session.user.id, body.eventId);
      return res.json({ result });
    } catch (error) {
      if (error instanceof PlatformRoleError) return res.status(error.status).json({ error: error.message });
      if (error?.status === 401) return res.status(401).json({ error: "An authenticated Super Admin account is required." });
      if (error?.status === 403) return res.status(403).json({ error: "This action requires the BREAK DISH Super Admin." });
      return res.status(503).json({ error: "Test Flyer membership awards could not be applied. Refresh the event review before trying again." });
    }
  });

  app.get("/api/platform/super-admin/players/:playerId/player-pro", superAdminReadLimiter, async (req, res) => {
    res.set("Cache-Control", "private, no-store, max-age=0");
    res.set("Pragma", "no-cache");
    try {
      if (!superAdminPlayerProMembershipReadEnabled) {
        return res.status(503).json({ error: "Membership administration is not connected to this release." });
      }
      const session = await requireSuperAdminSession(req, res);
      if (!session) return;
      const store = await getPlayerProEntitlementStore();
      if (!store || typeof store.getMembershipForSuperAdmin !== "function") {
        return res.status(503).json({ error: "Membership administration is not connected to this release." });
      }
      const membership = await store.getMembershipForSuperAdmin(req.params.playerId, session.user.id);
      return res.json({ membership });
    } catch (error) {
      if (error instanceof PlayerProEntitlementInputError) return res.status(error.status).json({ error: error.message });
      if (error instanceof PlayerProEntitlementPermissionError) return res.status(error.status).json({ error: error.message });
      if (error instanceof PlatformRoleError) return res.status(error.status).json({ error: error.message });
      return res.status(503).json({ error: "Membership information is temporarily unavailable." });
    }
  });

  app.post("/api/platform/super-admin/players/:playerId/player-pro/grants/complimentary-twelve-months", playerProMembershipMutationLimiter, async (req, res, next) => {
    try {
      const command = await preparePlayerProMembershipCommand(req, res, "grantComplimentaryTwelveMonths");
      if (!command) return;
      const grant = await command.store.grantComplimentaryTwelveMonths({
        userId: req.params.playerId,
        grantedBy: command.session.user.id,
        reason: command.reason,
        idempotencyKey: command.idempotencyKey
      });
      return res.status(grant.created ? 201 : 200).json({ grant });
    } catch (error) {
      if (error instanceof PlayerProEntitlementInputError || error instanceof PlayerProEntitlementConflictError ||
          error instanceof PlayerProEntitlementPermissionError) {
        return res.status(error.status).json({ error: error.message });
      }
      return next(error);
    }
  });

  app.post("/api/platform/super-admin/players/:playerId/player-pro/grants/complimentary-months", playerProMembershipMutationLimiter, async (req, res, next) => {
    try {
      const command = await preparePlayerProMembershipCommand(req, res, "grantComplimentaryMonths", {
        allowedBodyKeys: ["durationMonths", "reason"]
      });
      if (!command) return;
      if (![3, 6, 12, 18].includes(command.durationMonths)) {
        return res.status(400).json({ error: "Choose an approved grant of 3, 6, 12 or 18 calendar months." });
      }
      const grant = await command.store.grantComplimentaryMonths({
        userId: req.params.playerId,
        grantedBy: command.session.user.id,
        durationMonths: command.durationMonths,
        reason: command.reason,
        sourceReference: null,
        idempotencyKey: command.idempotencyKey
      });
      return res.status(grant.created ? 201 : 200).json({ grant });
    } catch (error) {
      if (error instanceof PlayerProEntitlementInputError || error instanceof PlayerProEntitlementConflictError ||
          error instanceof PlayerProEntitlementPermissionError) {
        return res.status(error.status).json({ error: error.message });
      }
      return next(error);
    }
  });

  app.post("/api/platform/super-admin/players/:playerId/player-pro/grants/:entitlementId/revoke", playerProMembershipMutationLimiter, async (req, res, next) => {
    try {
      const command = await preparePlayerProMembershipCommand(req, res, "revokeMembership");
      if (!command) return;
      const revocation = await command.store.revokeMembership({
        userId: req.params.playerId,
        entitlementId: req.params.entitlementId,
        revokedBy: command.session.user.id,
        reason: command.reason,
        idempotencyKey: command.idempotencyKey
      });
      return res.status(revocation.created ? 201 : 200).json({ revocation });
    } catch (error) {
      if (error instanceof PlayerProEntitlementInputError || error instanceof PlayerProEntitlementConflictError ||
          error instanceof PlayerProEntitlementPermissionError) {
        return res.status(error.status).json({ error: error.message });
      }
      return next(error);
    }
  });

  app.post("/api/test-errors", softTestErrorReportLimiter, async (req, res, next) => {
    try {
      const result = (await getSoftTestErrorReportStore()).record(req.body);
      return res.status(202).json({ recorded: true, reference: result.report.reference });
    } catch (error) {
      if (error instanceof SoftTestErrorReportInputError) {
        return res.status(error.status).json({ error: error.message });
      }
      return next(error);
    }
  });

  app.get("/api/platform/super-admin/test-errors", superAdminReadLimiter, async (req, res, next) => {
    try {
      const session = await requireSuperAdminSession(req, res);
      if (!session) return;
      const reports = (await getSoftTestErrorReportStore()).list(100);
      res.set("Cache-Control", "private, no-store, max-age=0");
      res.set("Pragma", "no-cache");
      return res.json({ reports, retentionHours: 72, storage: "process-memory" });
    } catch (error) {
      return next(error);
    }
  });

  app.get("/api/platform/super-admin/dashboard", superAdminReadLimiter, async (req, res, next) => {
    try {
      const session = await requireSuperAdminSession(req, res);
      if (!session) return;
      const summary = await (await getSuperAdminReadStore()).getDashboardSummary();
      res.set("Cache-Control", "private, no-store, max-age=0");
      res.set("Pragma", "no-cache");
      return res.json({ summary });
    } catch (error) {
      return next(error);
    }
  });

  app.get("/api/platform/super-admin/players", superAdminReadLimiter, async (req, res, next) => {
    try {
      const session = await requireSuperAdminSession(req, res);
      if (!session) return;
      const rawPage = req.query.page;
      const rawPageSize = req.query.pageSize;
      const page = rawPage === undefined ? 1 : Number(rawPage);
      const pageSize = rawPageSize === undefined ? 20 : Number(rawPageSize);
      if ((rawPage !== undefined && (typeof rawPage !== "string" || !/^[1-9]\d*$/.test(rawPage))) ||
          (rawPageSize !== undefined && (typeof rawPageSize !== "string" || !/^[1-9]\d*$/.test(rawPageSize)))) {
        return res.status(400).json({ error: "Choose a valid result page." });
      }
      const result = await (await getSuperAdminReadStore()).listPlayers({
        search: req.query.search,
        profileState: req.query.profileState,
        page,
        pageSize
      });
      res.set("Cache-Control", "private, no-store, max-age=0");
      res.set("Pragma", "no-cache");
      return res.json(result);
    } catch (error) {
      return next(error);
    }
  });

  app.get("/api/platform/super-admin/players/:playerId/profile", superAdminReadLimiter, async (req, res, next) => {
    try {
      const session = await requireSuperAdminSession(req, res);
      if (!session) return;
      if (!profileEditingEnabled) {
        return res.status(503).json({ error: "Player profile editing is disabled pending separate local activation approval." });
      }
      const profile = await (await getSuperAdminPlayerProfileStore()).getProfile(session.user.id, req.params.playerId);
      return res.json({ profile });
    } catch (error) {
      return next(error);
    }
  });

  app.patch("/api/platform/super-admin/players/:playerId/profile", superAdminProfileEditLimiter, async (req, res, next) => {
    try {
      const session = await requireSuperAdminSession(req, res);
      if (!session) return;
      if (!profileEditingEnabled) {
        return res.status(503).json({ error: "Player profile editing is disabled pending separate local activation approval." });
      }
      const { targetUserId, profile } = validateSuperAdminPlayerProfileEdit(req.params.playerId, req.body);
      const updatedProfile = await (await getSuperAdminPlayerProfileStore()).updateProfile(
        session.user.id, targetUserId, profile
      );
      return res.json({ profile: updatedProfile });
    } catch (error) {
      return next(error);
    }
  });

  app.get("/api/platform/roles/admins", async (req, res, next) => {
    try {
      const session = await platformSession(req);
      if (!session) return res.status(401).json({ error: "Please sign in to continue." });
      const admins = await (await getPlatformRoleStore()).listActivePlatformAdmins(session.user.id);
      return res.json({ admins });
    } catch (error) {
      return next(error);
    }
  });

  app.get("/api/platform/roles/history", async (req, res, next) => {
    try {
      const session = await platformSession(req);
      if (!session) return res.status(401).json({ error: "Please sign in to continue." });
      const rawLimit = req.query.limit;
      const limit = rawLimit === undefined ? 100 : Number(rawLimit);
      if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
        return res.status(400).json({ error: "History limit must be a whole number from 1 to 200." });
      }
      const events = await (await getPlatformRoleStore()).listRoleHistory(session.user.id, limit);
      return res.json({ events });
    } catch (error) {
      return next(error);
    }
  });

  app.post("/api/platform/roles/admins/:userId", platformRoleMutationLimiter, async (req, res, next) => {
    try {
      const session = await platformSession(req);
      if (!session) return res.status(401).json({ error: "Please sign in to continue." });
      if (!isValidAccountId(req.params.userId)) return res.status(400).json({ error: "Enter a valid account ID." });
      const roleStore = await getPlatformRoleStore();
      const result = await roleStore.grantPlatformAdmin(session.user.id, req.params.userId, req.body?.reason);
      return res.status(result.repeated ? 200 : 201).json(result);
    } catch (error) {
      return next(error);
    }
  });

  app.delete("/api/platform/roles/admins/:userId", platformRoleMutationLimiter, async (req, res, next) => {
    try {
      const session = await platformSession(req);
      if (!session) return res.status(401).json({ error: "Please sign in to continue." });
      if (!isValidAccountId(req.params.userId)) return res.status(400).json({ error: "Enter a valid account ID." });
      const result = await (await getPlatformRoleStore()).revokePlatformAdmin(
        session.user.id, req.params.userId, req.body?.reason
      );
      return res.json(result);
    } catch (error) {
      return next(error);
    }
  });

  const matchStore = () => getMatchStore();
  const matchResultNotificationStore = () => getMatchResultNotificationStore();
  const tournamentStore = () => getTournamentStore();
  const matchSession = async (req) => {
    const auth = await getAuthInstance();
    return auth.api.getSession({ headers: fromNodeHeaders(req.headers) });
  };
  const invitationSession = async (req, res) => {
    const session = await matchSession(req);
    if (!session) res.status(401).json({ error: "Sign in with a registered player account to continue." });
    return session;
  };

  app.get("/api/me/practice-invitations", practiceInvitationActionLimiter, async (req, res, next) => {
    try {
      const session = await invitationSession(req, res);
      if (!session) return;
      const result = await (await getPracticeInvitationStore()).list(session.user.id);
      res.set("Cache-Control", "private, no-store, max-age=0");
      return res.json(result);
    } catch (error) { return next(error); }
  });

  app.post("/api/me/practice-invitations", practiceInvitationCreateLimiter, async (req, res, next) => {
    try {
      const session = await invitationSession(req, res);
      if (!session) return;
      const submitted = asRecord(req.body);
      const details = {
        ...(Object.hasOwn(submitted, "formatName") ? { formatName: submitted.formatName } : {}),
        ...(Object.hasOwn(submitted, "raceTo") ? { raceTo: submitted.raceTo } : {}),
        ...(Object.hasOwn(submitted, "frames") ? { frames: submitted.frames } : {}),
        ...(Object.hasOwn(submitted, "framePattern") ? { framePattern: submitted.framePattern } : {})
      };
      const result = await (await getPracticeInvitationStore()).create(session.user.id, details);
      res.set("Cache-Control", "private, no-store, max-age=0");
      return res.status(201).json(result);
    } catch (error) { return next(error); }
  });

  app.post("/api/practice-invitations/preview", practiceInvitationActionLimiter, async (req, res, next) => {
    try {
      const session = await invitationSession(req, res);
      if (!session) return;
      const token = typeof req.body?.token === "string" ? req.body.token : "";
      const result = await (await getPracticeInvitationStore()).preview(session.user.id, token);
      res.set("Cache-Control", "private, no-store, max-age=0");
      return res.json(result);
    } catch (error) { return next(error); }
  });

  app.post("/api/practice-invitations/respond", practiceInvitationActionLimiter, async (req, res, next) => {
    try {
      const session = await invitationSession(req, res);
      if (!session) return;
      const token = typeof req.body?.token === "string" ? req.body.token : "";
      const decision = req.body?.decision;
      const result = await (await getPracticeInvitationStore()).respond(session.user.id, token, decision);
      res.set("Cache-Control", "private, no-store, max-age=0");
      return res.json(result);
    } catch (error) { return next(error); }
  });

  app.post("/api/me/practice-invitations/:invitationId/confirm", practiceInvitationActionLimiter, async (req, res, next) => {
    try {
      const session = await invitationSession(req, res);
      if (!session) return;
      if (!isUuid(req.params.invitationId)) return res.status(400).json({ error: "Enter a valid Practice invitation." });
      const result = await (await getPracticeInvitationStore()).confirm(session.user.id, req.params.invitationId);
      res.set("Cache-Control", "private, no-store, max-age=0");
      return res.status(201).json(result);
    } catch (error) { return next(error); }
  });

  app.delete("/api/me/practice-invitations/:invitationId", practiceInvitationActionLimiter, async (req, res, next) => {
    try {
      const session = await invitationSession(req, res);
      if (!session) return;
      if (!isUuid(req.params.invitationId)) return res.status(400).json({ error: "Enter a valid Practice invitation." });
      const result = await (await getPracticeInvitationStore()).cancel(session.user.id, req.params.invitationId);
      res.set("Cache-Control", "private, no-store, max-age=0");
      return res.json(result);
    } catch (error) { return next(error); }
  });

  const requireCompetitiveSinglesInvitations = (res) => {
    if (competitiveSinglesInvitationsEnabled) return true;
    res.status(503).json({ error: "Competitive Singles invitations are not enabled for this environment." });
    return false;
  };
  const onlyInvitationFields = (body, allowedFields, res) => {
    if (Object.keys(body).every((key) => allowedFields.has(key))) return true;
    res.status(400).json({ error: "This invitation request contains unsupported fields." });
    return false;
  };

  app.get("/api/me/competitive-singles-invitations/capability", competitiveSinglesInvitationActionLimiter, async (req, res, next) => {
    try {
      const session = await invitationSession(req, res);
      if (!session) return;
      res.set("Cache-Control", "private, no-store, max-age=0");
      return res.json({ enabled: competitiveSinglesInvitationsEnabled });
    } catch (error) { return next(error); }
  });

  app.get("/api/me/competitive-singles-invitations", competitiveSinglesInvitationActionLimiter, async (req, res, next) => {
    try {
      const session = await invitationSession(req, res);
      if (!session) return;
      if (!requireCompetitiveSinglesInvitations(res)) return;
      const result = await (await getCompetitiveSinglesInvitationStore()).list(session.user.id);
      res.set("Cache-Control", "private, no-store, max-age=0");
      return res.json(result);
    } catch (error) { return next(error); }
  });

  app.post("/api/me/competitive-singles-invitations", competitiveSinglesInvitationCreateLimiter, async (req, res, next) => {
    try {
      const session = await invitationSession(req, res);
      if (!session) return;
      if (!requireCompetitiveSinglesInvitations(res)) return;
      const submitted = asRecord(req.body);
      if (!onlyInvitationFields(submitted, new Set(["formatName", "raceTo", "frames", "framePattern"]), res)) return;
      const result = await (await getCompetitiveSinglesInvitationStore()).create(session.user.id, submitted);
      res.set("Cache-Control", "private, no-store, max-age=0");
      return res.status(201).json(result);
    } catch (error) { return next(error); }
  });

  app.post("/api/competitive-singles-invitations/preview", competitiveSinglesInvitationActionLimiter, async (req, res, next) => {
    try {
      const session = await invitationSession(req, res);
      if (!session) return;
      if (!requireCompetitiveSinglesInvitations(res)) return;
      const body = asRecord(req.body);
      if (!onlyInvitationFields(body, new Set(["token"]), res)) return;
      const token = typeof body.token === "string" ? body.token : "";
      const result = await (await getCompetitiveSinglesInvitationStore()).preview(session.user.id, token);
      res.set("Cache-Control", "private, no-store, max-age=0");
      return res.json(result);
    } catch (error) { return next(error); }
  });

  app.post("/api/competitive-singles-invitations/respond", competitiveSinglesInvitationActionLimiter, async (req, res, next) => {
    try {
      const session = await invitationSession(req, res);
      if (!session) return;
      if (!requireCompetitiveSinglesInvitations(res)) return;
      const body = asRecord(req.body);
      if (!onlyInvitationFields(body, new Set(["token", "decision"]), res)) return;
      const token = typeof body.token === "string" ? body.token : "";
      const result = await (await getCompetitiveSinglesInvitationStore()).respond(session.user.id, token, body.decision);
      res.set("Cache-Control", "private, no-store, max-age=0");
      return res.json(result);
    } catch (error) { return next(error); }
  });

  app.post("/api/me/competitive-singles-invitations/:invitationId/confirm", competitiveSinglesInvitationActionLimiter, async (req, res, next) => {
    try {
      const session = await invitationSession(req, res);
      if (!session) return;
      if (!requireCompetitiveSinglesInvitations(res)) return;
      if (!isUuid(req.params.invitationId)) return res.status(400).json({ error: "Enter a valid Competitive Singles invitation." });
      const result = await (await getCompetitiveSinglesInvitationStore()).confirm(session.user.id, req.params.invitationId);
      res.set("Cache-Control", "private, no-store, max-age=0");
      return res.status(201).json(result);
    } catch (error) { return next(error); }
  });

  app.delete("/api/me/competitive-singles-invitations/:invitationId", competitiveSinglesInvitationActionLimiter, async (req, res, next) => {
    try {
      const session = await invitationSession(req, res);
      if (!session) return;
      if (!requireCompetitiveSinglesInvitations(res)) return;
      if (!isUuid(req.params.invitationId)) return res.status(400).json({ error: "Enter a valid Competitive Singles invitation." });
      const result = await (await getCompetitiveSinglesInvitationStore()).cancel(session.user.id, req.params.invitationId);
      res.set("Cache-Control", "private, no-store, max-age=0");
      return res.json(result);
    } catch (error) { return next(error); }
  });

  const parseFrameNumber = (value) => {
    const number = Number(value);
    return Number.isInteger(number) && number >= 1 && number <= 99 ? number : null;
  };

  const requireMatchRevision = (req, res) => {
    const revision = asRecord(req.body).expectedRevision;
    if (typeof revision === "string" && MATCH_REVISION_PATTERN.test(revision)) return true;
    res.status(400).json({ error: "Reload the saved match before changing the scoreboard." });
    return false;
  };

  app.get("/api/historic-results", async (_req, res, next) => {
    try {
      const leagues = await (await matchStore()).listHistoricResultLeagues();
      res.set("Cache-Control", "no-store, max-age=0");
      return res.json({ leagues });
    } catch (error) {
      return next(error);
    }
  });

  app.get("/api/historic-results/:leagueId/seasons", async (req, res, next) => {
    try {
      if (!isUuid(req.params.leagueId)) return res.status(400).json({ error: "Enter a valid league ID." });
      const seasons = await (await matchStore()).listHistoricResultSeasons(req.params.leagueId);
      res.set("Cache-Control", "no-store, max-age=0");
      return res.json({ seasons });
    } catch (error) {
      return next(error);
    }
  });

  app.get("/api/historic-results/:leagueId/seasons/:seasonId/matches", async (req, res, next) => {
    try {
      if (!isUuid(req.params.leagueId) || !isUuid(req.params.seasonId)) {
        return res.status(400).json({ error: "Enter valid league and season IDs." });
      }
      const matches = await (await matchStore()).listMatches(
        { leagueId: req.params.leagueId, seasonId: req.params.seasonId }, null,
        { historicResults: true, unlimited: true }
      );
      res.set("Cache-Control", "no-store, max-age=0");
      return res.json({ matches: matches.map(publicMatchListItem) });
    } catch (error) {
      return next(error);
    }
  });

  app.get("/api/public/results/latest", async (_req, res, next) => {
    try {
      const matches = await (await matchStore()).listMatches({}, null, { publicLatestResults: true });
      res.set("Cache-Control", "public, max-age=30");
      res.set("Vary", "Origin");
      return res.json({ matches: matches.map(publicMatchListItem) });
    } catch (error) {
      return next(error);
    }
  });

  app.use("/api/matches", (_req, res, next) => {
    res.set("Cache-Control", "no-store, max-age=0");
    next();
  });

  app.post("/api/matches/:matchId/notifications/opponents", matchMutationLimiter, async (req, res, next) => {
    try {
      if (!isUuid(req.params.matchId)) return res.status(400).json({ error: "Enter a valid match ID." });
      const session = await matchSession(req);
      if (!session) return res.status(401).json({ error: "Sign in to send match statistics." });
      if (!enableMatchResultNotifications) return res.status(503).json({ error: "Match result notifications are not available yet." });
      const body = asRecord(req.body);
      if (Object.keys(body).some((key) => key !== "expectedRevision")) {
        return res.status(400).json({ error: "Only the saved match revision can be submitted." });
      }
      if (typeof body.expectedRevision !== "string" || !MATCH_REVISION_PATTERN.test(body.expectedRevision)) {
        return res.status(400).json({ error: "Reload the saved match before sending its result." });
      }
      const result = await (await matchResultNotificationStore()).sendToOpponents(
        req.params.matchId, session.user.id, body.expectedRevision
      );
      return res.json({
        sent: result.recipientCount > 0,
        newlyCreated: result.createdCount > 0,
        recipientCount: result.recipientCount
      });
    } catch (error) {
      if (error instanceof MatchResultNotificationStoreError) return res.status(error.status).json({ error: error.message });
      return next(error);
    }
  });

  app.get("/api/me/match-result-notifications/capability", async (req, res, next) => {
    try {
      const session = await matchSession(req);
      if (!session) return res.status(401).json({ error: "Sign in to view match notifications." });
      res.set("Cache-Control", "no-store, max-age=0");
      return res.json({ enabled: enableMatchResultNotifications === true });
    } catch (error) {
      return next(error);
    }
  });

  app.get("/api/me/match-result-notifications", async (req, res, next) => {
    try {
      const session = await matchSession(req);
      if (!session) return res.status(401).json({ error: "Sign in to view match notifications." });
      if (!enableMatchResultNotifications) return res.status(503).json({ error: "Match result notifications are not available yet." });
      const requestedLimit = req.query.limit === undefined ? 50 : Number(req.query.limit);
      if (!Number.isInteger(requestedLimit) || requestedLimit < 1 || requestedLimit > 100) {
        return res.status(400).json({ error: "Choose between 1 and 100 notifications." });
      }
      const notifications = await (await matchResultNotificationStore()).listForPlayer(session.user.id, requestedLimit);
      return res.json({ notifications });
    } catch (error) {
      if (error instanceof MatchResultNotificationStoreError) return res.status(error.status).json({ error: error.message });
      return next(error);
    }
  });

  app.post("/api/me/match-result-notifications/:notificationId/read", matchMutationLimiter, async (req, res, next) => {
    try {
      if (!isUuid(req.params.notificationId)) return res.status(400).json({ error: "Enter a valid notification ID." });
      const session = await matchSession(req);
      if (!session) return res.status(401).json({ error: "Sign in to update match notifications." });
      if (!enableMatchResultNotifications) return res.status(503).json({ error: "Match result notifications are not available yet." });
      const updated = await (await matchResultNotificationStore()).markRead(session.user.id, req.params.notificationId);
      if (!updated) return res.status(404).json({ error: "This notification could not be found." });
      return res.json({ updated: true });
    } catch (error) {
      if (error instanceof MatchResultNotificationStoreError) return res.status(error.status).json({ error: error.message });
      return next(error);
    }
  });

  app.get("/api/matches", async (req, res, next) => {
    try {
      const session = await matchSession(req);
      const filters = {};
      for (const key of ["leagueId", "seasonId", "tournamentEventId", "type", "status"]) {
        if (typeof req.query[key] === "string" && req.query[key]) filters[key] = req.query[key];
      }
      const matches = await (await matchStore()).listMatches(filters, session?.user.id || null);
      return res.json({ matches: matches.map(publicMatchListItem) });
    } catch (error) {
      return next(error);
    }
  });

  app.get("/api/public/matches/nearby", async (req, res, next) => {
    try {
      const kind = req.query.kind;
      if ((kind !== "live" && kind !== "upcoming")
        || Object.keys(req.query).some((key) => key !== "kind")) {
        return res.status(400).json({ error: "Choose live or upcoming public matches." });
      }
      // Visitor coordinates are never accepted here. Distance is calculated in
      // the browser against the public, verified venue point only.
      const matches = await (await matchStore()).listPublicNearbyMatches(kind);
      res.set("Cache-Control", "public, max-age=20");
      res.set("Vary", "Origin");
      return res.json({ matches });
    } catch (error) { return next(error); }
  });

  app.get("/api/matches/live", async (req, res, next) => {
    try {
      const session = await matchSession(req);
      const matches = await (await matchStore()).listMatches(
        { status: "in_progress" }, session?.user.id || null,
        { includeCurrentFrame: true, unlimited: true, excludeTestOnly: true }
      );
      res.set("Cache-Control", "no-store, max-age=0");
      const visibleMatches = matches.flatMap((match) => {
        const { viewerCanViewDetails, ...publicFields } = match;
        if (viewerCanViewDetails === true) return [publicFields];
        return isPublicCompetitiveMatch(match) ? [publicLiveMatch(match)] : [];
      });
      const mayUseMatchClock = matches.some((match) => match.viewerCanViewDetails === true);
      return res.json({
        matches: visibleMatches,
        ...(mayUseMatchClock ? { serverTime: new Date().toISOString() } : {})
      });
    } catch (error) {
      return next(error);
    }
  });

  app.post("/api/matches", matchMutationLimiter, async (req, res, next) => {
    try {
      const session = await matchSession(req);
      if (!session) return res.status(401).json({ error: "Sign in to create a match." });
      const details = asRecord(req.body);
      if (Object.hasOwn(details, "testOnly") || Object.hasOwn(details, "testRequestKey")) {
        return res.status(400).json({ error: "Test-only status can only be assigned through the protected test-practice endpoint." });
      }
      if (["guestDisplayName", "guestOpponentId", "guestParticipantId", "confirmationMode", "ownerAttestation"].some((key) => Object.hasOwn(details, key))) {
        return res.status(400).json({ error: "Guest identity and confirmation mode are assigned only by the authenticated guest-match workflow." });
      }
      if (details.type === "casual_singles") {
        return res.status(403).json({ error: "Create Casual Singles matches through the private guest-match workflow." });
      }
      if (details.type === "competitive_singles") {
        return res.status(403).json({ error: "Create Competitive Singles matches through an accepted player invitation." });
      }
      if (details.type === "practice") {
        return res.status(403).json({ error: "Create an ordinary Practice Match through a player invitation." });
      }
      const match = await (await matchStore()).createMatch(session.user.id, details);
      return res.status(201).json(match);
    } catch (error) {
      return next(error);
    }
  });

  for (const [path, type] of [
    ["/api/me/casual-singles", "casual_singles"],
    ["/api/me/practice-matches/guest", "practice"]
  ]) {
    app.post(path, matchMutationLimiter, async (req, res, next) => {
      try {
        const session = await matchSession(req);
        if (!session) return res.status(401).json({ error: "Sign in to create a match against a guest opponent." });
        const body = asRecord(req.body);
        if (Object.keys(body).some((key) => !GUEST_MATCH_BODY_FIELDS.has(key))) {
          return res.status(400).json({ error: "Guest match setup accepts only a guest display name and persisted Singles Race-to-Frames details." });
        }
        const { guestDisplayName, ...formatDetails } = body;
        const match = await (await matchStore()).createMatch(
          session.user.id,
          { ...formatDetails, type },
          { guestOpponentName: guestDisplayName }
        );
        return res.status(201).json(match);
      } catch (error) {
        return next(error);
      }
    });
  }

  app.post("/api/platform/test-practice-matches", matchMutationLimiter, async (req, res, next) => {
    try {
      const session = await matchSession(req);
      if (!session) return res.status(401).json({ error: "Sign in as the BREAK DISH Super Admin to create a test match." });
      const details = asRecord(req.body);
      if (details.type != null && details.type !== "practice") {
        return res.status(400).json({ error: "This endpoint creates Practice Matches only." });
      }
      if (!isUuid(req.get("Idempotency-Key"))) {
        return res.status(400).json({ error: "A unique UUID Idempotency-Key is required for this test match." });
      }
      if (Object.hasOwn(details, "testOnly") || Object.hasOwn(details, "testRequestKey")) {
        return res.status(400).json({ error: "Test-only status is assigned by this protected endpoint." });
      }
      await (await getPlatformRoleStore()).requireSuperAdmin(session.user.id);
      const match = await (await matchStore()).createMatch(
        session.user.id,
        { ...details, type: "practice" },
        { testOnly: true, idempotencyKey: req.get("Idempotency-Key") }
      );
      return res.status(201).json(match);
    } catch (error) {
      return next(error);
    }
  });

  app.get("/api/tournaments", async (req, res, next) => {
    try {
      const session = await matchSession(req);
      const store = await tournamentStore();
      const events = await store.listVisibleEvents(session?.user?.id ?? null);
      const matchCapabilities = (await matchStore()).capabilities;
      res.set("Cache-Control", "private, no-store, max-age=0");
      return res.json({ events, capabilities: {
        shadowFlyerModeAvailable: store.capabilities?.shadowFlyerModeAvailable === true,
        guestEventEntrantsAvailable: store.capabilities?.guestEventEntrantsAvailable === true,
        flyerAttendanceAvailable: store.capabilities?.flyerAttendanceAvailable === true,
        guestEventMatchLifecycleAvailable: matchCapabilities?.eventGuestMatchLifecycleAvailable === true
      } });
    } catch (error) {
      return next(error);
    }
  });

  app.post("/api/tournaments", matchMutationLimiter, async (req, res, next) => {
    try {
      const session = await matchSession(req);
      if (!session) return res.status(401).json({ error: "Sign in to organise a tournament or flyer." });
      const details = asRecord(req.body);
      const event = await (await tournamentStore()).createEvent(session.user.id, details);
      return res.status(201).json({ event });
    } catch (error) {
      return next(error);
    }
  });

  app.get("/api/tournaments/:eventId", async (req,res,next) => {
    try {
      const session=await matchSession(req);
      const event=await (await tournamentStore()).getEvent(session?.user?.id ?? null,req.params.eventId);
      res.set("Cache-Control","private, no-store, max-age=0");
      return res.json({event});
    } catch(error) { return next(error); }
  });

  app.get("/api/tournaments/:eventId/administrators", eventAdministratorReadLimiter, async (req,res,next)=>{
    try {
      const session=await matchSession(req);
      if(!session) return res.status(401).json({error:"Sign in to manage event administrators."});
      const result=await (await tournamentStore()).listEventAdministrators(session.user.id,req.params.eventId);
      res.set("Cache-Control","private, no-store, max-age=0");
      return res.json(result);
    } catch(error){return next(error);}
  });

  app.get("/api/tournaments/:eventId/administrator-candidates", eventAdministratorReadLimiter, async (req,res,next)=>{
    try {
      const session=await matchSession(req);
      if(!session) return res.status(401).json({error:"Sign in to appoint an event administrator."});
      const candidates=await (await tournamentStore()).listEventAdministratorCandidates(
        session.user.id,req.params.eventId,req.query.q
      );
      res.set("Cache-Control","private, no-store, max-age=0");
      return res.json({candidates});
    } catch(error){return next(error);}
  });

  app.patch("/api/tournaments/:eventId", matchMutationLimiter, async (req,res,next) => {
    try {
      const session=await matchSession(req);
      if(!session) return res.status(401).json({error:"Sign in to manage this event."});
      const event=await (await tournamentStore()).updateEvent(session.user.id,req.params.eventId,asRecord(req.body));
      return res.json({event});
    } catch(error) { return next(error); }
  });

  app.put("/api/tournaments/:eventId/publication", matchMutationLimiter, async (req,res,next) => {
    try {
      const session=await matchSession(req);
      if(!session) return res.status(401).json({error:"Sign in to manage event publication."});
      const event=await (await tournamentStore()).setPublicationStatus(session.user.id,req.params.eventId,asRecord(req.body).status);
      return res.json({event});
    } catch(error) { return next(error); }
  });

  app.put("/api/tournaments/:eventId/registration", matchMutationLimiter, async (req,res,next) => {
    try {
      const session=await matchSession(req);
      if(!session) return res.status(401).json({error:"Sign in to manage event registration."});
      const body=asRecord(req.body);
      const event=await (await tournamentStore()).setRegistrationStatus(session.user.id,req.params.eventId,body.status,{confirmed:body.confirmed===true,reason:body.reason});
      return res.json({event});
    } catch(error) { return next(error); }
  });

  app.put("/api/tournaments/:eventId/lifecycle", matchMutationLimiter, async (req,res,next) => {
    try {
      const session=await matchSession(req);
      if(!session) return res.status(401).json({error:"Sign in to manage this event."});
      const body=asRecord(req.body);
      const event=await (await tournamentStore()).setLifecycleStatus(session.user.id,req.params.eventId,body.status,{reason:body.reason});
      return res.json({event});
    } catch(error) { return next(error); }
  });

  app.post("/api/tournaments/:eventId/assignments", eventAdministratorMutationLimiter, async (req,res,next) => {
    try {
      const session=await matchSession(req);
      if(!session) return res.status(401).json({error:"Sign in to assign event permissions."});
      const assignment=await (await tournamentStore()).assignRole(session.user.id,req.params.eventId,asRecord(req.body));
      return res.status(201).json({assignment});
    } catch(error) { return next(error); }
  });

  app.delete("/api/tournaments/:eventId/assignments/:assignmentId", eventAdministratorMutationLimiter, async (req,res,next) => {
    try {
      const session=await matchSession(req);
      if(!session) return res.status(401).json({error:"Sign in to change event permissions."});
      const result=await (await tournamentStore()).revokeRole(session.user.id,req.params.eventId,req.params.assignmentId,asRecord(req.body).reason);
      return res.json(result);
    } catch(error) { return next(error); }
  });

  app.get("/api/tournaments/:eventId/entries", async (req,res,next) => {
    try {
      const session=await matchSession(req);
      if(!session) return res.status(401).json({error:"Sign in to view event entries."});
      const entries=await (await tournamentStore()).listEntries(session.user.id,req.params.eventId);
      res.set("Cache-Control","private, no-store, max-age=0");
      return res.json({entries});
    } catch(error) { return next(error); }
  });

  app.get("/api/tournaments/:eventId/attendance", async (req,res,next) => {
    try {
      const session=await matchSession(req);
      if(!session) return res.status(401).json({error:"Sign in to view Flyer attendance."});
      const entries=await (await tournamentStore()).listFlyerAttendance(session.user.id,req.params.eventId);
      res.set("Cache-Control","private, no-store, max-age=0");
      return res.json({entries});
    } catch(error) { return next(error); }
  });

  app.put("/api/tournaments/:eventId/entries/:entryId/attendance", eventAdministratorMutationLimiter, async (req,res,next) => {
    try {
      const session=await matchSession(req);
      if(!session) return res.status(401).json({error:"Sign in to record Flyer attendance."});
      const body=asRecord(req.body);
      const attendance=await (await tournamentStore()).recordFlyerEntryAttendance(
        session.user.id,req.params.eventId,req.params.entryId,{status:body.status,reason:body.reason}
      );
      res.set("Cache-Control","private, no-store, max-age=0");
      return res.json({attendance});
    } catch(error) { return next(error); }
  });

  app.post("/api/tournaments/:eventId/eligibility-snapshot", eventAdministratorMutationLimiter, async (req,res,next) => {
    try {
      const session=await matchSession(req);
      if(!session) return res.status(401).json({error:"Sign in to freeze Flyer eligibility."});
      const snapshot=await (await tournamentStore()).freezeFlyerEligibility(
        session.user.id,req.params.eventId,{reason:asRecord(req.body).reason}
      );
      res.set("Cache-Control","private, no-store, max-age=0");
      return res.status(201).json({snapshot});
    } catch(error) { return next(error); }
  });

  app.get("/api/tournaments/:eventId/eligibility-snapshot", async (req,res,next) => {
    try {
      const session=await matchSession(req);
      if(!session) return res.status(401).json({error:"Sign in to view the private Flyer eligibility snapshot."});
      const snapshot=await (await tournamentStore()).getFlyerEligibilitySnapshot(session.user.id,req.params.eventId);
      res.set("Cache-Control","private, no-store, max-age=0");
      return res.json({snapshot});
    } catch(error) { return next(error); }
  });

  app.post("/api/tournaments/:eventId/entries", matchMutationLimiter, async (req,res,next) => {
    try {
      const session=await matchSession(req);
      if(!session) return res.status(401).json({error:"Sign in to register for this event."});
      const entry=await (await tournamentStore()).registerEntry(session.user.id,req.params.eventId,asRecord(req.body));
      return res.status(201).json({entry});
    } catch(error) { return next(error); }
  });

  app.post("/api/tournaments/:eventId/guest-entrants", eventAdministratorMutationLimiter, async (req,res,next) => {
    try {
      const session=await matchSession(req);
      if(!session) return res.status(401).json({error:"Sign in to record a Flyer guest entrant."});
      const entry=await (await tournamentStore()).addGuestEventEntrant(session.user.id,req.params.eventId,asRecord(req.body),req.get("Idempotency-Key"));
      return res.status(201).json({entry});
    } catch(error) { return next(error); }
  });

  app.get("/api/tournaments/:eventId/guest-entrant-actions/status", eventAdministratorReadLimiter, async (req,res,next) => {
    try {
      const session=await matchSession(req);
      if(!session) return res.status(401).json({error:"Sign in to check a Flyer guest-entry action."});
      const result=await (await tournamentStore()).getGuestEventEntrantActionStatus(
        session.user.id,req.params.eventId,req.get("Idempotency-Key")
      );
      res.set("Cache-Control","private, no-store, max-age=0");
      return res.json({result});
    } catch(error) { return next(error); }
  });

  app.patch("/api/tournaments/:eventId/guest-entrants/:entryId", eventAdministratorMutationLimiter, async (req,res,next) => {
    try {
      const session=await matchSession(req);
      if(!session) return res.status(401).json({error:"Sign in to correct a Flyer guest entrant."});
      const entry=await (await tournamentStore()).updateGuestEventEntrant(session.user.id,req.params.eventId,req.params.entryId,asRecord(req.body),req.get("Idempotency-Key"));
      return res.json({entry});
    } catch(error) { return next(error); }
  });

  app.delete("/api/tournaments/:eventId/guest-entrants/:entryId", eventAdministratorMutationLimiter, async (req,res,next) => {
    try {
      const session=await matchSession(req);
      if(!session) return res.status(401).json({error:"Sign in to withdraw a Flyer guest entrant."});
      const result=await (await tournamentStore()).withdrawGuestEventEntrant(session.user.id,req.params.eventId,req.params.entryId,asRecord(req.body).reason,req.get("Idempotency-Key"));
      return res.json({entry:result});
    } catch(error) { return next(error); }
  });

  app.post("/api/tournaments/:eventId/entries/:entryId/confirm", matchMutationLimiter, async (req,res,next) => {
    try {
      const session=await matchSession(req);
      if(!session) return res.status(401).json({error:"Sign in to confirm this participation."});
      const result=await (await tournamentStore()).confirmEntryParticipation(session.user.id,req.params.eventId,req.params.entryId);
      return res.json(result);
    } catch(error) { return next(error); }
  });

  app.post("/api/tournaments/:eventId/entries/:entryId/review", matchMutationLimiter, async (req,res,next) => {
    try {
      const session=await matchSession(req);
      if(!session) return res.status(401).json({error:"Sign in to review this entry."});
      const body=asRecord(req.body);
      const result=await (await tournamentStore()).reviewEntry(session.user.id,req.params.eventId,req.params.entryId,body.decision,body.reason);
      return res.json(result);
    } catch(error) { return next(error); }
  });

  app.post("/api/tournaments/:eventId/teams", matchMutationLimiter, async(req,res,next)=>{
    try {
      const session=await matchSession(req);
      if(!session) return res.status(401).json({error:"Sign in to register an event team."});
      const team=await (await tournamentStore()).createEventTeam(session.user.id,req.params.eventId,asRecord(req.body));
      return res.status(201).json({team});
    } catch(error){return next(error);}
  });

  app.post("/api/tournaments/:eventId/teams/:teamId/invitations", matchMutationLimiter, async(req,res,next)=>{
    try {
      const session=await matchSession(req);
      if(!session) return res.status(401).json({error:"Sign in to invite an event team member."});
      const result=await (await tournamentStore()).inviteEventTeamMember(session.user.id,req.params.eventId,req.params.teamId,asRecord(req.body).userId);
      return res.status(201).json(result);
    } catch(error){return next(error);}
  });

  app.post("/api/tournaments/:eventId/teams/:teamId/confirm", matchMutationLimiter, async(req,res,next)=>{
    try {
      const session=await matchSession(req);
      if(!session) return res.status(401).json({error:"Sign in to confirm this event team invitation."});
      const result=await (await tournamentStore()).confirmEventTeamInvitation(session.user.id,req.params.eventId,req.params.teamId);
      return res.json(result);
    } catch(error){return next(error);}
  });

  app.get("/api/tournaments/:eventId/draws", async(req,res,next)=>{
    try {
      const session=await matchSession(req);
      const draws=await (await tournamentStore()).listDraws(session?.user?.id??null,req.params.eventId);
      res.set("Cache-Control","private, no-store, max-age=0");
      return res.json({draws});
    } catch(error){return next(error);}
  });

  app.post("/api/tournaments/:eventId/draws", matchMutationLimiter, async(req,res,next)=>{
    try {
      const session=await matchSession(req);
      if(!session) return res.status(401).json({error:"Sign in to prepare an event draw."});
      const draw=await (await tournamentStore()).prepareDraw(session.user.id,req.params.eventId,asRecord(req.body));
      return res.status(201).json({draw});
    } catch(error){return next(error);}
  });

  app.post("/api/tournaments/:eventId/draws/:drawId/confirm", matchMutationLimiter, async(req,res,next)=>{
    try {
      const session=await matchSession(req);
      if(!session) return res.status(401).json({error:"Sign in to confirm the event draw."});
      const result=await (await tournamentStore()).confirmDraw(session.user.id,req.params.eventId,req.params.drawId,asRecord(req.body));
      return res.json({draw:result});
    } catch(error){return next(error);}
  });

  app.put("/api/tournaments/:eventId/draws/:drawId/fixtures/:fixtureId/schedule", eventAdministratorMutationLimiter, async(req,res,next)=>{
    try {
      if (![req.params.eventId,req.params.drawId,req.params.fixtureId].every(isUuid)) {
        return res.status(400).json({error:"Enter valid event, draw and fixture IDs."});
      }
      const session=await matchSession(req);
      if(!session) return res.status(401).json({error:"Sign in to reschedule this event fixture."});
      const body=asRecord(req.body);
      if(Object.keys(body).some((key)=>!new Set(["scheduledAt","reason"]).has(key))) {
        return res.status(400).json({error:"Only the new fixture time and a reason can be submitted."});
      }
      const correction=await (await tournamentStore()).rescheduleDrawFixture(
        session.user.id,req.params.eventId,req.params.drawId,req.params.fixtureId,
        {scheduledAt:body.scheduledAt,reason:body.reason}
      );
      return res.status(correction.correction === "saved" ? 200 : 201).json(correction);
    } catch(error) { return next(error); }
  });

  app.post("/api/tournaments/:eventId/draws/:drawId/fixtures/:fixtureId/match", matchMutationLimiter, async(req,res,next)=>{
    try {
      if (![req.params.eventId,req.params.drawId,req.params.fixtureId].every(isUuid)) {
        return res.status(400).json({error:"Enter valid event, draw and fixture IDs."});
      }
      const session=await matchSession(req);
      if(!session) return res.status(401).json({error:"Sign in to create a saved match for this fixture."});
      if(Object.keys(asRecord(req.body)).length) {
        return res.status(400).json({error:"Fixture match participants and format are derived from saved event records."});
      }
      const match=await (await matchStore()).createMatch(session.user.id,{
        type:"tournament_flyer",
        tournamentEventId:req.params.eventId,
        drawId:req.params.drawId,
        drawFixtureId:req.params.fixtureId,
        formatName:"Saved Singles event format"
      },{eventFixture:true});
      return res.status(201).json(match);
    } catch(error){return next(error);}
  });

  app.get("/api/tournaments/:eventId/audit", async(req,res,next)=>{
    try {
      const session=await matchSession(req);
      if(!session) return res.status(401).json({error:"Sign in to view event history."});
      const audit=await (await tournamentStore()).listAudit(session.user.id,req.params.eventId);
      res.set("Cache-Control","private, no-store, max-age=0");
      return res.json({audit});
    } catch(error){return next(error);}
  });

  app.get("/api/venues", async (req, res, next) => {
    try {
      const venues = await (await tournamentStore()).listVerifiedVenues({
        postcode: req.query.postcode ?? null,
        town: req.query.town ?? null,
        query: req.query.q ?? null,
        limit: req.query.limit == null ? 50 : Number(req.query.limit),
        offset: req.query.offset == null ? 0 : Number(req.query.offset)
      });
      res.set("Cache-Control", "public, max-age=60");
      return res.json({ venues });
    } catch (error) { return next(error); }
  });

  app.get("/api/venues/:venueId", async (req, res, next) => {
    try {
      const venue = await (await tournamentStore()).getVerifiedVenue(req.params.venueId);
      res.set("Cache-Control", "public, max-age=60");
      return res.json({ venue });
    } catch (error) { return next(error); }
  });

  app.get("/api/venues/:venueId/tables", async (req, res, next) => {
    try {
      const session = await matchSession(req);
      if (!session) return res.status(401).json({ error: "Sign in to view selectable venue tables." });
      const tables = await (await tournamentStore()).listSelectableVenueTables(session.user.id, req.params.venueId);
      res.set("Cache-Control", "private, no-store, max-age=0");
      return res.json({ tables });
    } catch (error) { return next(error); }
  });

  app.post("/api/venues/suggestions", matchMutationLimiter, async (req, res, next) => {
    try {
      const session = await matchSession(req);
      if (!session) return res.status(401).json({ error: "Sign in to suggest a venue." });
      const venue = await (await tournamentStore()).submitVenueSuggestion(session.user.id, asRecord(req.body));
      return res.status(201).json({ venue });
    } catch (error) { return next(error); }
  });

  app.get("/api/platform/venues/suggestions", async (req, res, next) => {
    try {
      const session = await matchSession(req);
      if (!session) return res.status(401).json({ error: "Sign in to review venue suggestions." });
      await (await getPlatformRoleStore()).requireSuperAdmin(session.user.id);
      const suggestions = await (await tournamentStore()).listVenueSuggestions(session.user.id, {
        limit: req.query.limit == null ? 100 : Number(req.query.limit)
      });
      res.set("Cache-Control", "private, no-store, max-age=0");
      return res.json({ suggestions });
    } catch (error) { return next(error); }
  });

  app.put("/api/platform/venues/:venueId/verification", matchMutationLimiter, async (req, res, next) => {
    try {
      const session = await matchSession(req);
      if (!session) return res.status(401).json({ error: "Sign in to verify a venue." });
      await (await getPlatformRoleStore()).requireSuperAdmin(session.user.id);
      const body = asRecord(req.body);
      const venue = await (await tournamentStore()).reviewVenueSuggestion(session.user.id, req.params.venueId, body.status, body.reason);
      return res.json({ venue });
    } catch (error) { return next(error); }
  });

  app.post("/api/platform/venues/:venueId/location-verification", matchMutationLimiter, async (req, res, next) => {
    try {
      const session = await matchSession(req);
      if (!session) return res.status(401).json({ error: "Sign in to verify a venue location." });
      await (await getPlatformRoleStore()).requireSuperAdmin(session.user.id);
      const location = await (await tournamentStore()).recordVenueLocation(
        session.user.id, req.params.venueId, asRecord(req.body)
      );
      res.set("Cache-Control", "private, no-store, max-age=0");
      return res.status(201).json({ location });
    } catch (error) { return next(error); }
  });

  app.get("/api/platform/venues/:venueId/location-verification", async (req, res, next) => {
    try {
      const session = await matchSession(req);
      if (!session) return res.status(401).json({ error: "Sign in to review venue location history." });
      await (await getPlatformRoleStore()).requireSuperAdmin(session.user.id);
      const history = await (await tournamentStore()).listVenueLocationHistory(session.user.id, req.params.venueId);
      res.set("Cache-Control", "private, no-store, max-age=0");
      return res.json({ history });
    } catch (error) { return next(error); }
  });

  app.put("/api/platform/matches/:matchId/venue-mapping", matchMutationLimiter, async (req, res, next) => {
    try {
      const session = await matchSession(req);
      if (!session) return res.status(401).json({ error: "Sign in to map a match venue." });
      await (await getPlatformRoleStore()).requireSuperAdmin(session.user.id);
      const body = asRecord(req.body);
      const mapping = await (await matchStore()).mapMatchVenue(
        session.user.id, req.params.matchId, body.venueId ?? null, body.reason
      );
      res.set("Cache-Control", "private, no-store, max-age=0");
      return res.json({ mapping });
    } catch (error) { return next(error); }
  });

  app.get("/api/platform/matches/:matchId/venue-mapping", async (req, res, next) => {
    try {
      const session = await matchSession(req);
      if (!session) return res.status(401).json({ error: "Sign in to review match venue history." });
      await (await getPlatformRoleStore()).requireSuperAdmin(session.user.id);
      const history = await (await matchStore()).listMatchVenueMappingHistory(session.user.id, req.params.matchId);
      res.set("Cache-Control", "private, no-store, max-age=0");
      return res.json({ history });
    } catch (error) { return next(error); }
  });

  app.get("/api/platform/venues/:venueId/tables", async (req, res, next) => {
    try {
      const session = await matchSession(req);
      if (!session) return res.status(401).json({ error: "Sign in to review venue tables." });
      await (await getPlatformRoleStore()).requireSuperAdmin(session.user.id);
      const tables = await (await tournamentStore()).listVenueTables(session.user.id, req.params.venueId);
      res.set("Cache-Control", "private, no-store, max-age=0");
      return res.json({ tables });
    } catch (error) { return next(error); }
  });

  app.post("/api/platform/venues/:venueId/tables", matchMutationLimiter, async (req, res, next) => {
    try {
      const session = await matchSession(req);
      if (!session) return res.status(401).json({ error: "Sign in to maintain venue tables." });
      await (await getPlatformRoleStore()).requireSuperAdmin(session.user.id);
      const table = await (await tournamentStore()).addVenueTable(session.user.id, req.params.venueId, asRecord(req.body));
      return res.status(201).json({ table });
    } catch (error) { return next(error); }
  });

  app.put("/api/platform/venues/:venueId/tables/:tableId", matchMutationLimiter, async (req, res, next) => {
    try {
      const session = await matchSession(req);
      if (!session) return res.status(401).json({ error: "Sign in to correct physical table details." });
      await (await getPlatformRoleStore()).requireSuperAdmin(session.user.id);
      const table = await (await tournamentStore()).updateVenueTableMetadata(
        session.user.id, req.params.venueId, req.params.tableId, asRecord(req.body));
      res.set("Cache-Control", "private, no-store, max-age=0");
      return res.json({ table });
    } catch (error) { return next(error); }
  });

  app.delete("/api/platform/venues/:venueId/tables/:tableId", matchMutationLimiter, async (req, res, next) => {
    try {
      const session = await matchSession(req);
      if (!session) return res.status(401).json({ error: "Sign in to deactivate venue tables." });
      await (await getPlatformRoleStore()).requireSuperAdmin(session.user.id);
      const table = await (await tournamentStore()).deactivateVenueTable(session.user.id, req.params.venueId, req.params.tableId, asRecord(req.body).reason);
      return res.json({ table });
    } catch (error) { return next(error); }
  });

  app.put("/api/platform/venues/:venueId/table-mode", matchMutationLimiter, async (req,res,next) => {
    try {
      const session=await matchSession(req);
      if(!session) return res.status(401).json({error:"Sign in to change venue inventory mode."});
      await (await getPlatformRoleStore()).requireSuperAdmin(session.user.id);
      const body=asRecord(req.body);
      const venue=await (await tournamentStore()).setVenueTableInventoryMode(session.user.id,req.params.venueId,body.mode,body.reason);
      return res.json({venue});
    } catch(error) { return next(error); }
  });

  app.get("/api/tournaments/:eventId/venues", async (req, res, next) => {
    try {
      const session = await matchSession(req);
      const venues = await (await tournamentStore()).listEventVenues(session?.user?.id ?? null, req.params.eventId);
      res.set("Cache-Control", "private, no-store, max-age=0");
      return res.json({ venues });
    } catch (error) { return next(error); }
  });

  app.post("/api/tournaments/:eventId/venues", matchMutationLimiter, async (req, res, next) => {
    try {
      const session = await matchSession(req);
      if (!session) return res.status(401).json({ error: "Sign in to assign an event venue." });
      const link = await (await tournamentStore()).addEventVenue(session.user.id, req.params.eventId, asRecord(req.body).venueId);
      return res.status(201).json({ venue: link });
    } catch (error) { return next(error); }
  });

  app.get("/api/tournaments/:eventId/table-assignments", async (req, res, next) => {
    try {
      const session = await matchSession(req);
      if (!session) return res.status(401).json({ error: "Sign in to view event table assignments." });
      const assignments = await (await tournamentStore()).listEventTableAssignments(session.user.id, req.params.eventId);
      res.set("Cache-Control", "private, no-store, max-age=0");
      return res.json({ assignments });
    } catch (error) { return next(error); }
  });

  app.get("/api/tournaments/:eventId/table-inventory", async (req, res, next) => {
    try {
      const session = await matchSession(req);
      if (!session) return res.status(401).json({ error: "Sign in to view event table inventory." });
      const tables = await (await tournamentStore()).listEventTableInventory(session.user.id, req.params.eventId);
      res.set("Cache-Control", "private, no-store, max-age=0");
      return res.json({ tables });
    } catch (error) { return next(error); }
  });

  app.get("/api/tournaments/:eventId/table-queue", async (req, res, next) => {
    try {
      const session = await matchSession(req);
      if (!session) return res.status(401).json({ error: "Sign in to view the private event table queue." });
      const status = typeof req.query.status === "string" ? req.query.status : "queued";
      const queue = await (await tournamentStore()).listEventMatchQueue(session.user.id, req.params.eventId, { status });
      res.set("Cache-Control", "private, no-store, max-age=0");
      return res.json({ queue });
    } catch (error) { return next(error); }
  });

  app.patch("/api/tournaments/:eventId/table-queue/:queueId/priority", eventAdministratorMutationLimiter, async (req, res, next) => {
    try {
      const session = await matchSession(req);
      if (!session) return res.status(401).json({ error: "Sign in to reprioritise the private event table queue." });
      const body = asRecord(req.body);
      if (Object.keys(body).some((key) => !["priority", "reason"].includes(key))) {
        return res.status(400).json({ error: "Only a queue priority and reason can be submitted." });
      }
      const queueItem = await (await tournamentStore()).changeEventMatchQueuePriority(
        session.user.id, req.params.eventId, req.params.queueId, body.priority, body.reason
      );
      return res.json({ queueItem });
    } catch (error) { return next(error); }
  });

  app.delete("/api/tournaments/:eventId/table-queue/:queueId", eventAdministratorMutationLimiter, async (req, res, next) => {
    try {
      const session = await matchSession(req);
      if (!session) return res.status(401).json({ error: "Sign in to cancel a private event queue entry." });
      const result = await (await tournamentStore()).cancelEventMatchQueue(
        session.user.id, req.params.eventId, req.params.queueId, asRecord(req.body).reason
      );
      return res.json({ queueItem: result });
    } catch (error) { return next(error); }
  });

  app.post("/api/tournaments/:eventId/table-queue/process", eventAdministratorMutationLimiter, async (req, res, next) => {
    try {
      const session = await matchSession(req);
      if (!session) return res.status(401).json({ error: "Sign in to process the private event table queue." });
      const body = asRecord(req.body);
      if (Object.keys(body).length) return res.status(400).json({ error: "Queue processing accepts no client-authored scheduling data." });
      const store = await tournamentStore();
      const promoted = await store.promoteAvailableEventMatchQueue(req.params.eventId, session.user.id);
      return res.json({ promotedCount: promoted.length });
    } catch (error) { return next(error); }
  });

  app.post("/api/tournaments/:eventId/table-assignments", matchMutationLimiter, async (req, res, next) => {
    try {
      const session = await matchSession(req);
      if (!session) return res.status(401).json({ error: "Sign in to assign a table." });
      const assignment = await (await tournamentStore()).assignEventTable(session.user.id, req.params.eventId, asRecord(req.body));
      return res.status(201).json({ assignment });
    } catch (error) { return next(error); }
  });

  app.post("/api/tournaments/:eventId/table-assignments/auto", matchMutationLimiter, async (req, res, next) => {
    try {
      const session = await matchSession(req);
      if (!session) return res.status(401).json({ error: "Sign in to allocate a table for this event match." });
      const body = asRecord(req.body);
      if (Object.keys(body).some((key) => !["matchId", "startsAt", "endsAt"].includes(key))) {
        return res.status(400).json({ error: "Only the saved match and requested time interval can be submitted." });
      }
      const store = await tournamentStore();
      await store.promoteAvailableEventMatchQueue(req.params.eventId, session.user.id);
      const assignment = await store.allocateEventMatchTable(session.user.id, req.params.eventId, body);
      if (assignment.status === "queued") return res.status(202).json({ queueItem: assignment });
      return res.status(assignment.reused ? 200 : 201).json({ assignment });
    } catch (error) { return next(error); }
  });

  app.post("/api/tournaments/:eventId/table-assignments/:assignmentId/move", matchMutationLimiter, async (req, res, next) => {
    try {
      const session = await matchSession(req);
      if (!session) return res.status(401).json({ error: "Sign in to move an event table assignment." });
      const body = asRecord(req.body);
      if (Object.keys(body).some((key) => !["venueId", "venueTableId", "reason"].includes(key))) {
        return res.status(400).json({ error: "Only a verified event venue, active table and reason can be submitted." });
      }
      const assignment = await (await tournamentStore()).moveEventTable(
        session.user.id, req.params.eventId, req.params.assignmentId, body
      );
      try { await (await tournamentStore()).promoteAvailableEventMatchQueue(req.params.eventId, session.user.id); }
      catch { console.error("[BREAK DISH event queue] Promotion after table relocation deferred; the queue remains available to an authorised event manager."); }
      return res.status(assignment.reused ? 200 : 201).json({ assignment });
    } catch (error) { return next(error); }
  });

  app.delete("/api/tournaments/:eventId/table-assignments/:assignmentId", matchMutationLimiter, async (req, res, next) => {
    try {
      const session = await matchSession(req);
      if (!session) return res.status(401).json({ error: "Sign in to release a table assignment." });
      const assignment = await (await tournamentStore()).releaseEventTable(session.user.id, req.params.eventId, req.params.assignmentId, asRecord(req.body).reason);
      try { await (await tournamentStore()).promoteAvailableEventMatchQueue(req.params.eventId, session.user.id); }
      catch { console.error("[BREAK DISH event queue] Promotion after table release deferred; the queue remains available to an authorised event manager."); }
      return res.json({ assignment });
    } catch (error) { return next(error); }
  });

  app.get("/api/leagues/:leagueId/match-format", async (req, res, next) => {
    try {
      if (!isUuid(req.params.leagueId)) return res.status(400).json({ error: "Enter a valid league ID." });
      const format = await (await matchStore()).getLeagueFormat(req.params.leagueId);
      if (!format) return res.status(404).json({ error: "This league has not configured a match format yet." });
      return res.json({ format });
    } catch (error) {
      return next(error);
    }
  });

  app.get("/api/leagues/:leagueId/seasons/:seasonId/doubles-entries", async (req, res, next) => {
    try {
      if (!isUuid(req.params.leagueId) || !isUuid(req.params.seasonId)) {
        return res.status(400).json({ error: "Enter valid league and season IDs." });
      }
      const session = await matchSession(req);
      if (!session) return res.status(401).json({ error: "Sign in as a league owner or administrator to view approved Doubles League pairs." });
      const entries = await (await matchStore()).listApprovedDoublesEntries(
        req.params.leagueId, req.params.seasonId, session.user.id
      );
      return res.json({ entries });
    } catch (error) {
      return next(error);
    }
  });

  app.get("/api/leagues/:leagueId/seasons/:seasonId/round-robin/participants", async (req, res, next) => {
    try {
      if (!isUuid(req.params.leagueId) || !isUuid(req.params.seasonId)) {
        return res.status(400).json({ error: "Enter valid league and season IDs." });
      }
      const session = await matchSession(req);
      if (!session) return res.status(401).json({ error: "Sign in as a league owner or administrator to generate fixtures." });
      const participants = await (await matchStore()).listRoundRobinParticipants(
        req.params.leagueId, req.params.seasonId, session.user.id
      );
      return res.json({ participants });
    } catch (error) {
      return next(error);
    }
  });

  app.post("/api/leagues/:leagueId/seasons/:seasonId/round-robin/preview", matchMutationLimiter, async (req, res, next) => {
    try {
      if (!isUuid(req.params.leagueId) || !isUuid(req.params.seasonId)) {
        return res.status(400).json({ error: "Enter valid league and season IDs." });
      }
      const session = await matchSession(req);
      if (!session) return res.status(401).json({ error: "Sign in as a league owner or administrator to preview fixtures." });
      const preview = await (await matchStore()).previewRoundRobin(
        req.params.leagueId, req.params.seasonId, session.user.id, asRecord(req.body)
      );
      return res.json({ preview });
    } catch (error) {
      return next(error);
    }
  });

  app.post("/api/leagues/:leagueId/seasons/:seasonId/round-robin/save", matchMutationLimiter, async (req, res, next) => {
    try {
      if (!isUuid(req.params.leagueId) || !isUuid(req.params.seasonId)) {
        return res.status(400).json({ error: "Enter valid league and season IDs." });
      }
      const session = await matchSession(req);
      if (!session) return res.status(401).json({ error: "Sign in as a league owner or administrator to save fixtures." });
      const saved = await (await matchStore()).saveRoundRobin(
        req.params.leagueId, req.params.seasonId, session.user.id, asRecord(req.body)
      );
      return res.status(201).json(saved);
    } catch (error) {
      return next(error);
    }
  });

  app.put("/api/leagues/:leagueId/match-format", matchMutationLimiter, async (req, res, next) => {
    try {
      if (!isUuid(req.params.leagueId)) return res.status(400).json({ error: "Enter a valid league ID." });
      const session = await matchSession(req);
      if (!session) return res.status(401).json({ error: "Sign in as a league owner or administrator to set the match format." });
      const body = asRecord(req.body);
      if (!hasBoundedFormatFrameInput(body)) {
        return res.status(400).json({ error: "Provide 1–99 ordered Singles or Doubles frames or frame-pattern steps." });
      }
      const format = await (await matchStore()).setLeagueFormat(req.params.leagueId, session.user.id, body);
      return res.json({ format });
    } catch (error) {
      return next(error);
    }
  });

  app.post("/api/matches/:matchId/apply-league-format", matchMutationLimiter, async (req, res, next) => {
    try {
      if (!isUuid(req.params.matchId)) return res.status(400).json({ error: "Enter a valid match ID." });
      const session = await matchSession(req);
      if (!session) return res.status(401).json({ error: "Sign in as a league owner or administrator to update this fixture format." });
      const match = await (await matchStore()).applyLeagueFormatToMatch(req.params.matchId, session.user.id);
      return res.json(match);
    } catch (error) { return next(error); }
  });

  app.put("/api/matches/:matchId/format", matchMutationLimiter, async (req, res, next) => {
    try {
      if (!isUuid(req.params.matchId)) return res.status(400).json({ error: "Enter a valid match ID." });
      const session = await matchSession(req);
      if (!session) return res.status(401).json({ error: "Sign in as a league owner or administrator to edit this fixture format." });
      const body = asRecord(req.body);
      if (!hasBoundedFormatFrameInput(body)) {
        return res.status(400).json({ error: "Provide 1–99 ordered Singles or Doubles frames or frame-pattern steps." });
      }
      const match = await (await matchStore()).setMatchFormat(req.params.matchId, session.user.id, body);
      return res.json(match);
    } catch (error) { return next(error); }
  });

  app.patch("/api/matches/:matchId/schedule", matchMutationLimiter, async (req, res, next) => {
    try {
      if (!isUuid(req.params.matchId)) return res.status(400).json({ error: "Enter a valid match ID." });
      const session = await matchSession(req);
      if (!session) return res.status(401).json({ error: "Sign in as a league owner or administrator to edit this fixture." });
      const match = await (await matchStore()).updateScheduledMatch(req.params.matchId, session.user.id, asRecord(req.body));
      return res.json(match);
    } catch (error) { return next(error); }
  });

  app.put("/api/matches/:matchId/venue-mapping", matchMutationLimiter, async (req, res, next) => {
    try {
      if (!isUuid(req.params.matchId)) return res.status(400).json({ error: "Enter a valid match ID." });
      const session = await matchSession(req);
      if (!session) return res.status(401).json({ error: "Sign in as a league owner or administrator to choose this fixture's venue." });
      const body = asRecord(req.body);
      if (Object.keys(body).some((key) => !["venueId", "reason"].includes(key))) {
        return res.status(400).json({ error: "Only a verified venue and mapping reason can be submitted." });
      }
      const mapping = await (await matchStore()).mapLeagueFixtureVenue(req.params.matchId, session.user.id, body);
      res.set("Cache-Control", "private, no-store, max-age=0");
      return res.json({ mapping });
    } catch (error) { return next(error); }
  });

  app.get("/api/matches/:matchId/available-venues", async (req, res, next) => {
    try {
      if (!isUuid(req.params.matchId)) return res.status(400).json({ error: "Enter a valid match ID." });
      const session = await matchSession(req);
      if (!session) return res.status(401).json({ error: "Sign in as a league owner or administrator to choose a fixture venue." });
      if (Object.keys(req.query).some((key) => key !== "q")) {
        return res.status(400).json({ error: "Only the venue search query can be supplied." });
      }
      const venues = await (await matchStore()).listLeagueFixtureVenues(
        req.params.matchId, session.user.id, { query: req.query.q }
      );
      res.set("Cache-Control", "private, no-store, max-age=0");
      return res.json({ venues });
    } catch (error) { return next(error); }
  });

  app.get("/api/matches/:matchId/available-physical-tables", async (req, res, next) => {
    try {
      if (!isUuid(req.params.matchId)) return res.status(400).json({ error: "Enter a valid match ID." });
      const session = await matchSession(req);
      if (!session) return res.status(401).json({ error: "Sign in as a league owner or administrator to view available tables." });
      if (Object.keys(req.query).some((key) => !["startsAt", "endsAt"].includes(key))) {
        return res.status(400).json({ error: "Only the fixture booking interval can be requested." });
      }
      const tables = await (await matchStore()).listAvailableLeaguePhysicalTables(req.params.matchId, session.user.id, req.query);
      res.set("Cache-Control", "private, no-store, max-age=0");
      return res.json({ tables });
    } catch (error) { return next(error); }
  });

  app.get("/api/matches/:matchId/physical-table-booking", async (req, res, next) => {
    try {
      if (!isUuid(req.params.matchId)) return res.status(400).json({ error: "Enter a valid match ID." });
      const session = await matchSession(req);
      if (!session) return res.status(401).json({ error: "Sign in as a league owner or administrator to view this table booking." });
      const booking = await (await matchStore()).getLeaguePhysicalTableBooking(req.params.matchId, session.user.id);
      res.set("Cache-Control", "private, no-store, max-age=0");
      return res.json({ booking });
    } catch (error) { return next(error); }
  });

  app.post("/api/matches/:matchId/physical-table-booking", matchMutationLimiter, async (req, res, next) => {
    try {
      if (!isUuid(req.params.matchId)) return res.status(400).json({ error: "Enter a valid match ID." });
      const session = await matchSession(req);
      if (!session) return res.status(401).json({ error: "Sign in as a league owner or administrator to book a physical table." });
      const body = asRecord(req.body);
      if (Object.keys(body).some((key) => !["venueTableId", "startsAt", "endsAt", "reason"].includes(key))) {
        return res.status(400).json({ error: "Only the table, booking interval and reason can be submitted." });
      }
      const booking = await (await matchStore()).assignLeaguePhysicalTable(req.params.matchId, session.user.id, body);
      return res.status(201).json({ booking });
    } catch (error) { return next(error); }
  });

  app.put("/api/matches/:matchId/physical-table-booking", matchMutationLimiter, async (req, res, next) => {
    try {
      if (!isUuid(req.params.matchId)) return res.status(400).json({ error: "Enter a valid match ID." });
      const session = await matchSession(req);
      if (!session) return res.status(401).json({ error: "Sign in as a league owner or administrator to reassign a physical table." });
      const body = asRecord(req.body);
      if (Object.keys(body).some((key) => !["venueTableId", "startsAt", "endsAt", "reason"].includes(key))) {
        return res.status(400).json({ error: "Only the replacement table, booking interval and reason can be submitted." });
      }
      const booking = await (await matchStore()).moveLeaguePhysicalTable(req.params.matchId, session.user.id, body);
      return res.json({ booking });
    } catch (error) { return next(error); }
  });

  app.delete("/api/matches/:matchId/physical-table-booking", matchMutationLimiter, async (req, res, next) => {
    try {
      if (!isUuid(req.params.matchId)) return res.status(400).json({ error: "Enter a valid match ID." });
      const session = await matchSession(req);
      if (!session) return res.status(401).json({ error: "Sign in as a league owner or administrator to release a physical table." });
      const body = asRecord(req.body);
      if (Object.keys(body).some((key) => key !== "reason")) {
        return res.status(400).json({ error: "Only a booking release reason can be submitted." });
      }
      const booking = await (await matchStore()).releaseLeaguePhysicalTable(req.params.matchId, session.user.id, body.reason);
      return res.json({ booking });
    } catch (error) { return next(error); }
  });

  app.post("/api/matches/:matchId/cancel", matchMutationLimiter, async (req, res, next) => {
    try {
      if (!isUuid(req.params.matchId)) return res.status(400).json({ error: "Enter a valid match ID." });
      const session = await matchSession(req);
      if (!session) return res.status(401).json({ error: "Sign in as a league owner or administrator to cancel this fixture." });
      const match = await (await matchStore()).cancelScheduledMatch(req.params.matchId, session.user.id);
      return res.json(match);
    } catch (error) { return next(error); }
  });

  app.post("/api/matches/:matchId/end-early", matchMutationLimiter, async (req, res, next) => {
    try {
      if (!isUuid(req.params.matchId)) return res.status(400).json({ error: "Enter a valid match ID." });
      const session = await matchSession(req);
      if (!session) return res.status(401).json({ error: "Sign in as a player in this match to end it early." });
      const body = asRecord(req.body);
      if (Object.keys(body).some((key) => !["reason", "expectedRevision"].includes(key))) {
        return res.status(400).json({ error: "Only an early-ending reason and saved match revision may be supplied." });
      }
      const result = await (await matchStore()).endCasualMatchEarly(
        req.params.matchId, session.user.id,
        { reason: body.reason, expectedRevision: body.expectedRevision }
      );
      res.set("Cache-Control", "private, no-store, max-age=0");
      return res.json({ result });
    } catch (error) { return next(error); }
  });

  app.get("/api/matches/:matchId", async (req, res, next) => {
    try {
      if (!isUuid(req.params.matchId)) return res.status(400).json({ error: "Enter a valid match ID." });
      const session = await matchSession(req);
      const result = await (await matchStore()).getMatch(req.params.matchId, session?.user.id || null);
      if (!result) return res.status(404).json({ error: "This match could not be found." });
      res.set("Cache-Control", "no-store, max-age=0");
      if (result.permissions?.canViewDetails !== true) {
        if (isPublicCompetitiveMatch(result.match)) return res.json(publicMatchDetail(result));
        return res.status(404).json({ error: "This match could not be found." });
      }
      return res.json({ ...result, serverTime: new Date().toISOString() });
    } catch (error) {
      return next(error);
    }
  });

  app.get("/api/matches/:matchId/scoring-control", async (req, res, next) => {
    try {
      if (!isUuid(req.params.matchId)) return res.status(400).json({ error: "Enter a valid match ID." });
      const session = await matchSession(req);
      if (!session) return res.status(401).json({ error: "Sign in to view scoring control." });
      const control = await (await matchStore()).getScoringControl(req.params.matchId, session.user.id);
      res.set("Cache-Control", "private, no-store, max-age=0");
      return res.json({ control });
    } catch (error) { return next(error); }
  });

  app.post("/api/matches/:matchId/scoring-control", matchMutationLimiter, async (req, res, next) => {
    try {
      if (!isUuid(req.params.matchId)) return res.status(400).json({ error: "Enter a valid match ID." });
      const session = await matchSession(req);
      if (!session) return res.status(401).json({ error: "Sign in to manage scoring control." });
      const body = asRecord(req.body);
      if (Object.keys(body).some((key) => !["action", "targetOperatorUserId", "reason", "expectedRevision"].includes(key))) {
        return res.status(400).json({ error: "Only the scoring-control action, eligible target, reason and saved match version may be supplied." });
      }
      if (!requireMatchRevision(req, res)) return;
      const result = await (await matchStore()).transitionScoringControl(req.params.matchId, session.user.id, body);
      res.set("Cache-Control", "private, no-store, max-age=0");
      return res.json(result);
    } catch (error) { return next(error); }
  });

  app.post("/api/matches/:matchId/scoring-control/heartbeat", matchMutationLimiter, async (req, res, next) => {
    try {
      if (!isUuid(req.params.matchId)) return res.status(400).json({ error: "Enter a valid match ID." });
      const session = await matchSession(req);
      if (!session) return res.status(401).json({ error: "Sign in to continue scoring this match." });
      const body = asRecord(req.body);
      if (Object.keys(body).some((key) => key !== "expectedRevision")) {
        return res.status(400).json({ error: "Only the saved match version may be supplied for a scoring heartbeat." });
      }
      if (!requireMatchRevision(req, res)) return;
      const result = await (await matchStore()).heartbeatScoringControl(
        req.params.matchId, session.user.id, body.expectedRevision
      );
      res.set("Cache-Control", "private, no-store, max-age=0");
      return res.json(result);
    } catch (error) { return next(error); }
  });

  app.post("/api/matches/:matchId/start", matchMutationLimiter, async (req, res, next) => {
    try {
      if (!isUuid(req.params.matchId)) return res.status(400).json({ error: "Enter a valid match ID." });
      const session = await matchSession(req);
      if (!session) return res.status(401).json({ error: "Sign in to start this scoreboard." });
      if (!requireMatchRevision(req, res)) return;
      const match = await (await matchStore()).startMatch(req.params.matchId, session.user.id, req.body?.expectedRevision);
      return res.json(match);
    } catch (error) { return next(error); }
  });

  app.get("/api/matches/:matchId/eligible-players", async (req, res, next) => {
    try {
      if (!isUuid(req.params.matchId)) return res.status(400).json({ error: "Enter a valid match ID." });
      const session = await matchSession(req);
      if (!session) return res.status(401).json({ error: "Sign in to view eligible players." });
      const players = await (await matchStore()).eligiblePlayers(req.params.matchId, req.query.side, session.user.id);
      return res.json({ players });
    } catch (error) { return next(error); }
  });

  app.put("/api/matches/:matchId/guest-opponent", matchMutationLimiter, async (req, res, next) => {
    try {
      if (!isUuid(req.params.matchId)) return res.status(400).json({ error: "Enter a valid match ID." });
      const session = await matchSession(req);
      if (!session) return res.status(401).json({ error: "Sign in to correct this private guest match." });
      const body = asRecord(req.body);
      if (Object.keys(body).some((key) => !["displayName", "reason"].includes(key))) {
        return res.status(400).json({ error: "Only the guest display name and correction reason can be changed." });
      }
      const match = await (await matchStore()).updateGuestOpponentName(req.params.matchId, session.user.id, body);
      return res.json(match);
    } catch (error) {
      return next(error);
    }
  });

  app.put("/api/matches/:matchId/frames/:frameNumber/players", matchMutationLimiter, async (req, res, next) => {
    try {
      if (!isUuid(req.params.matchId)) return res.status(400).json({ error: "Enter a valid match ID." });
      const frameNumber = parseFrameNumber(req.params.frameNumber);
      if (!frameNumber) return res.status(400).json({ error: "Enter a valid frame number." });
      const session = await matchSession(req);
      if (!session) return res.status(401).json({ error: "Sign in to update this scoreboard." });
      if (!requireMatchRevision(req, res)) return;
      const players = req.body?.players;
      if (players !== undefined && (!Array.isArray(players) || players.length > 2 || players.some((id) => !isValidAccountId(id)))) {
        return res.status(400).json({ error: "Choose up to two valid registered players." });
      }
      const match = await (await matchStore()).setFramePlayers(req.params.matchId, frameNumber, session.user.id, asRecord(req.body));
      return res.json(match);
    } catch (error) { return next(error); }
  });

  app.put("/api/matches/:matchId/frames/:frameNumber/result", matchMutationLimiter, async (req, res, next) => {
    try {
      if (!isUuid(req.params.matchId)) return res.status(400).json({ error: "Enter a valid match ID." });
      const frameNumber = parseFrameNumber(req.params.frameNumber);
      if (!frameNumber) return res.status(400).json({ error: "Enter a valid frame number." });
      const session = await matchSession(req);
      if (!session) return res.status(401).json({ error: "Sign in to record a frame result." });
      if (!requireMatchRevision(req, res)) return;
      const match = await (await matchStore()).completeFrame(req.params.matchId, frameNumber, session.user.id, asRecord(req.body));
      return res.json(match);
    } catch (error) { return next(error); }
  });

  app.delete("/api/matches/:matchId/frames/:frameNumber/result", matchMutationLimiter, async (req, res, next) => {
    try {
      if (!isUuid(req.params.matchId)) return res.status(400).json({ error: "Enter a valid match ID." });
      const frameNumber = parseFrameNumber(req.params.frameNumber);
      if (!frameNumber) return res.status(400).json({ error: "Enter a valid frame number." });
      const session = await matchSession(req);
      if (!session) return res.status(401).json({ error: "Sign in to correct a frame result." });
      if (!requireMatchRevision(req, res)) return;
      const match = await (await matchStore()).retractFrameResult(req.params.matchId, frameNumber, session.user.id, req.body?.expectedRevision);
      return res.json(match);
    } catch (error) { return next(error); }
  });

  app.put("/api/matches/:matchId/frames/:frameNumber/event", matchMutationLimiter, async (req, res, next) => {
    try {
      if (!isUuid(req.params.matchId)) return res.status(400).json({ error: "Enter a valid match ID." });
      const frameNumber = parseFrameNumber(req.params.frameNumber);
      if (!frameNumber) return res.status(400).json({ error: "Enter a valid frame number." });
      const session = await matchSession(req);
      if (!session) return res.status(401).json({ error: "Sign in to update frame events." });
      if (!requireMatchRevision(req, res)) return;
      const match = await (await matchStore()).setFrameEvent(req.params.matchId, frameNumber, session.user.id, asRecord(req.body));
      return res.json(match);
    } catch (error) { return next(error); }
  });

  app.post("/api/matches/:matchId/confirm", matchMutationLimiter, async (req, res, next) => {
    try {
      if (!isUuid(req.params.matchId)) return res.status(400).json({ error: "Enter a valid match ID." });
      const session = await matchSession(req);
      if (!session) return res.status(401).json({ error: "Sign in to confirm this result." });
      if (!requireMatchRevision(req, res)) return;
      const match = await (await matchStore()).confirmSide(req.params.matchId, session.user.id, req.body?.side ?? null, req.body?.expectedRevision);
      return res.json(match);
    } catch (error) { return next(error); }
  });

  app.post("/api/matches/:matchId/confirm/retract", matchMutationLimiter, async (req, res, next) => {
    try {
      if (!isUuid(req.params.matchId)) return res.status(400).json({ error: "Enter a valid match ID." });
      const session = await matchSession(req);
      if (!session) return res.status(401).json({ error: "Sign in to retract your confirmation." });
      if (!requireMatchRevision(req, res)) return;
      const match = await (await matchStore()).retractConfirmation(req.params.matchId, session.user.id, req.body?.side, req.body?.expectedRevision);
      return res.json(match);
    } catch (error) { return next(error); }
  });

  app.post("/api/matches/:matchId/disputes", matchMutationLimiter, async (req, res, next) => {
    try {
      if (!isUuid(req.params.matchId)) return res.status(400).json({ error: "Enter a valid match ID." });
      const session = await matchSession(req);
      if (!session) return res.status(401).json({ error: "Sign in to dispute this result." });
      if (!requireMatchRevision(req, res)) return;
      const match = await (await matchStore()).raiseDispute(req.params.matchId, session.user.id, asRecord(req.body));
      return res.status(201).json(match);
    } catch (error) { return next(error); }
  });

  app.post("/api/matches/:matchId/disputes/:disputeId/resolve", matchMutationLimiter, async (req, res, next) => {
    try {
      if (!isUuid(req.params.matchId) || !isUuid(req.params.disputeId)) return res.status(400).json({ error: "Enter valid match and dispute IDs." });
      const session = await matchSession(req);
      if (!session) return res.status(401).json({ error: "Sign in as a competition administrator to resolve a dispute." });
      if (!requireMatchRevision(req, res)) return;
      const match = await (await matchStore()).resolveDispute(req.params.matchId, req.params.disputeId, session.user.id, req.body?.resolution, req.body?.expectedRevision);
      return res.json(match);
    } catch (error) { return next(error); }
  });

  app.post("/api/matches/:matchId/standings-decision", matchMutationLimiter, async (req, res, next) => {
    try {
      if (!isUuid(req.params.matchId)) return res.status(400).json({ error: "Enter a valid match ID." });
      const session = await matchSession(req);
      if (!session) return res.status(401).json({ error: "Sign in as the authorised league administrator to record a result decision." });
      const decision = await (await getStandingsStore()).recordResultDecision(
        req.params.matchId, session.user.id, asRecord(req.body)
      );
      return res.status(201).json({ decision });
    } catch (error) {
      return next(error);
    }
  });

  app.post("/api/matches/:matchId/finalize", matchMutationLimiter, async (req, res, next) => {
    try {
      if (!isUuid(req.params.matchId)) return res.status(400).json({ error: "Enter a valid match ID." });
      const session = await matchSession(req);
      if (!session) return res.status(401).json({ error: "Sign in to finalize this result." });
      if (!requireMatchRevision(req, res)) return;
      const match = await (await matchStore()).finalizeMatch(req.params.matchId, session.user.id, req.body?.expectedRevision);
      if (match.tournamentEventId) {
        try { await (await tournamentStore()).promoteAvailableEventMatchQueue(match.tournamentEventId, session.user.id); }
        catch {
          console.error("[BREAK DISH event queue] Automatic promotion deferred; queue remains available to an authorised event manager.");
        }
      }
      return res.json(match);
    } catch (error) { return next(error); }
  });

  app.post("/api/matches/:matchId/money-acknowledgements", matchMutationLimiter, async (req, res, next) => {
    try {
      if (!isUuid(req.params.matchId)) return res.status(400).json({ error: "Enter a valid match ID." });
      const session = await matchSession(req);
      if (!session) return res.status(401).json({ error: "Sign in to acknowledge Money Match terms." });
      const match = await (await matchStore()).acknowledgeMoneyMatch(req.params.matchId, session.user.id, req.body?.type);
      return res.json(match);
    } catch (error) { return next(error); }
  });

  app.get("/api/matches/:matchId/audit", async (req, res, next) => {
    try {
      if (!isUuid(req.params.matchId)) return res.status(400).json({ error: "Enter a valid match ID." });
      const session = await matchSession(req);
      if (!session) return res.status(401).json({ error: "Sign in to view this audit history." });
      const events = await (await matchStore()).getAudit(req.params.matchId, session.user.id);
      return res.json({ events });
    } catch (error) { return next(error); }
  });

  app.post("/api/contact", contactLimiter, async (req, res, next) => {
    try {
      const body = req.body && typeof req.body === "object" ? req.body : {};

      if (typeof body.website === "string" && body.website.trim()) {
        return res.status(202).json({ ok: true });
      }

      const submission = validateSubmission(body);
      if (submission.error) return res.status(400).json({ error: submission.error });
      if (!emailSender) {
        return res.status(503).json({ error: "We couldn't send your enquiry right now. Please try again shortly." });
      }

      await emailSender.sendContactEmail(submission.value);
      return res.status(202).json({ ok: true });
    } catch (error) {
      return next(error);
    }
  });

  app.use((error, req, res, _next) => {
    if (error instanceof MatchResultNotificationStoreError) {
      return res.status(error.status).json({ error: error.message });
    }
    if (error instanceof StandingsConfigurationError) {
      return res.status(error.status).json({ error: error.message });
    }
    if (error instanceof SuperAdminReadInputError) {
      return res.status(error.status).json({ error: error.message });
    }
    if (error instanceof SuperAdminPlayerProfileError) {
      return res.status(error.status).json({ error: error.message });
    }
    if (error instanceof PlayerProEntitlementInputError || error instanceof PlayerProEntitlementConflictError) {
      return res.status(error.status).json({ error: error.message });
    }
    if (error instanceof LeagueStoreError || error instanceof PlatformRoleError) {
      return res.status(error.status).json({ error: error.message,
        ...(error.clientCode === "MATCH_REVISION_CONFLICT" ? { code: error.clientCode } : {}) });
    }
    if (error.type === "entity.too.large") {
      return res.status(413).json({ error: "Your request is too large. Please shorten it and try again." });
    }
    if (error instanceof SyntaxError && "body" in error) {
      return res.status(400).json({ error: "The submitted data could not be read." });
    }

    const guardedSignupCategory = getGuardedSuperAdminSignupFailureCategory(req, error, {
      enabled: guardedSignupEnabled
    });
    if (guardedSignupCategory) sendGuardedSignupDiagnostic(req, guardedSignupCategory);
    else console.error("BREAK DISH API request failed.");
    return res.status(503).json({ error: "The service is temporarily unavailable. Please try again shortly." });
  });

  return app;
}

let app = createApp();

async function start(options = {}) {
  emailSender = Object.hasOwn(options, "emailSender") ? options.emailSender : createConfiguredEmailSender();
  const {
    listenHost = "0.0.0.0",
    getAuthInstance, getProfileStore, getLeagueStore, getCompetitionStore,
    getPlayerProEntitlementStore,
    getMatchStore, getPracticeInvitationStore, getCompetitiveSinglesInvitationStore, getPlatformRoleStore,
    getMatchResultNotificationStore,
    getSuperAdminReadStore, getStandingsStore, getTournamentStore,
    enableSuperAdminProfileBrowserAcceptance = false,
    enableGuardedRegistrationIntegration = false,
    enablePlayerProMembershipRead = false,
    enableSuperAdminPlayerProMembershipRead = false,
    enableSuperAdminPlayerProMembershipWrites = false,
    enableDurableProblemReports = false,
    enableMatchResultNotifications = false
  } = options;
  app = createApp({ getAuthInstance, getProfileStore, getLeagueStore, getCompetitionStore, getMatchStore,
    getPlayerProEntitlementStore,
    getProblemReportStore: options.getProblemReportStore,
    getPracticeInvitationStore, getCompetitiveSinglesInvitationStore, getPlatformRoleStore,
    getSuperAdminReadStore, getStandingsStore, getTournamentStore,
    getMatchResultNotificationStore,
    enableSuperAdminProfileBrowserAcceptance, enableGuardedRegistrationIntegration, enablePlayerProMembershipRead,
    enableSuperAdminPlayerProMembershipRead,
    enableSuperAdminPlayerProMembershipWrites,
    enableDurableProblemReports,
    enableMatchResultNotifications });
  server = app.listen(port, listenHost, () => {
    console.log(`BREAK DISH API listening on port ${server.address().port}`);
  });
  await new Promise((resolve, reject) => {
    server.once("listening", resolve);
    server.once("error", reject);
  });
  return server;
}

async function shutDown() {
  if (server) {
    const closed = new Promise((resolve) => server.close(resolve));
    server.closeAllConnections?.();
    await closed;
    server = undefined;
  }
  if (authModulePromise) {
    const { closeAuthDatabase } = await authModulePromise.catch(() => ({}));
    await closeAuthDatabase?.();
    authModulePromise = undefined;
  }
  if (superAdminProfileDatabasePromise) {
    const profileDatabase = await superAdminProfileDatabasePromise.catch(() => null);
    await profileDatabase?.end?.();
    superAdminProfileDatabasePromise = undefined;
  }
  profileStorePromise = undefined;
  standingsStorePromise = undefined;
  statisticsStorePromise = undefined;
  leagueStorePromise = undefined;
  competitionStorePromise = undefined;
  matchStorePromise = undefined;
  practiceInvitationStorePromise = undefined;
  competitiveSinglesInvitationStorePromise = undefined;
  platformRoleStorePromise = undefined;
  superAdminReadStorePromise = undefined;
  superAdminPlayerProfileStorePromise = undefined;
  playerProEntitlementStorePromise = undefined;
  problemReportStorePromise = undefined;
  tournamentStorePromise = undefined;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  start().catch((error) => {
    console.error("BREAK DISH API could not start:", error.message);
    process.exitCode = 1;
  });

  for (const signal of ["SIGTERM", "SIGINT"]) {
    process.once(signal, () => shutDown().catch(() => {
      console.error("BREAK DISH API shutdown failed.");
      process.exitCode = 1;
    }));
  }
}

export { app, createApp, start, shutDown };

function isUuid(value) {
  return typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

function isStandingsType(value) {
  return ["team_league", "singles_league", "doubles_league"].includes(value);
}

function isValidAccountId(value) {
  return typeof value === "string" && value.length > 0 && value.length <= 128 && !/[\u0000-\u001f\u007f]/u.test(value);
}

function validateSigningReason(value) {
  if (value === undefined || value === null || value === "") return { value: null };
  if (typeof value !== "string" || value.trim().length > 500) return { error: "The signing reason must be 500 characters or fewer." };
  return { value: value.trim() || null };
}

function asRecord(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

function hasBoundedFormatFrameInput(details) {
  const hasFrames = Object.hasOwn(details, "frames");
  const hasPattern = Object.hasOwn(details, "framePattern");
  if (hasFrames === hasPattern) return false;
  const steps = hasPattern ? details.framePattern : details.frames;
  return Array.isArray(steps) && steps.length >= 1 && steps.length <= 99;
}

function validateDateRange(startsOn, endsOn) {
  for (const [field, value] of [["Start date", startsOn], ["End date", endsOn]]) {
    if (value === undefined || value === null || value === "") continue;
    if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return `${field} must be a valid calendar date.`;
    const parsed = new Date(`${value}T00:00:00.000Z`);
    if (Number.isNaN(parsed.valueOf()) || parsed.toISOString().slice(0, 10) !== value) return `${field} must be a valid calendar date.`;
  }
  if (startsOn && endsOn && startsOn > endsOn) return "The end date must be on or after the start date.";
  return null;
}
