export const SOFT_TEST_ERROR_RETENTION_MS = 72 * 60 * 60 * 1000;
export const SOFT_TEST_ERROR_MAX_REPORTS = 250;

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const WORKFLOWS = new Set(["registration", "login", "account", "profile", "match-scoring", "page"]);
const CATEGORIES = new Set([
  "api-server-error", "api-network-error", "match-save-conflict", "frontend-runtime-error"
]);
const OUTCOMES = new Set(["succeeded", "failed", "unknown"]);

// These policies are deliberately pure. They produce safe dashboard notification
// intents for an authorized repository/dispatcher to persist later; they do not
// send notifications or claim that an intent was delivered.
const INCIDENT_CLASSIFICATIONS = new Set(["event", "system"]);
const INCIDENT_SEVERITIES = new Set(["info", "warning", "high", "critical"]);
const INCIDENT_STATUSES = new Set(["reported", "acknowledged", "investigating", "escalated", "resolved"]);
const INCIDENT_ACTIONS = new Set(["acknowledge", "escalate", "resolve"]);
const SAFE_INCIDENT_SUMMARIES = new Set([
  "scoring-dispute", "incorrect-result", "fixture-problem", "player-eligibility",
  "event-administration", "authentication-failure", "database-failure",
  "match-save-failure", "platform-outage", "security-incident", "cross-event-impact"
]);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;

const DESCRIPTION = Object.freeze({
  "api-server-error": "The application service returned an error while processing this request.",
  "api-network-error": "The application service could not be reached.",
  "match-save-conflict": "A saved match update could not be applied because the match state changed.",
  "frontend-runtime-error": "A page action could not be completed."
});

function cleanIds(values) {
  if (!Array.isArray(values)) return [];
  return [...new Set(values.filter(isSafeAccountId))];
}

function isSafeAccountId(value) {
  return typeof value === "string" && value.length >= 1 && value.length <= 128 &&
    !/[\u0000-\u001f\u007f]/u.test(value);
}

/**
 * Build sanitized in-platform notification intents from trusted, server-resolved
 * routing context. Never pass request-provided role or recipient lists here.
 * Returned intents are not persisted or delivered by this module.
 */
export function buildIncidentNotificationIntents(incident, trustedRouting = {}) {
  if (!incident || typeof incident !== "object" || Array.isArray(incident) ||
      !UUID.test(incident.reference || "") ||
      !INCIDENT_CLASSIFICATIONS.has(incident.classification) ||
      !INCIDENT_SEVERITIES.has(incident.severity) ||
      !SAFE_INCIDENT_SUMMARIES.has(incident.summaryCode)) {
    throw new TypeError("Incident notification input is invalid.");
  }

  const intents = new Map();
  const addIntent = ({ userId, scope, eventId = null, templateCode, priority = "normal", reference = null, summaryCode = null }) => {
    if (!isSafeAccountId(userId)) return;
    const key = `${userId}\u0000${scope}\u0000${eventId || ""}`;
    const prior = intents.get(key);
    const rank = (value) => value === "critical" ? 3 : value === "priority" ? 2 : 1;
    if (prior && rank(prior.priority) > rank(priority)) return;
    intents.set(key, Object.freeze({
      recipientUserId: userId,
      channel: "dashboard",
      deliveryStatus: "not-sent",
      scope,
      eventId,
      reference,
      templateCode,
      summaryCode,
      priority,
      dedupeKey: `incident:${incident.reference}:${userId}:${scope}:${eventId || "platform"}:dashboard`
    }));
  };

  const superAdmins = cleanIds(trustedRouting.superAdminUserIds);
  const attended = new Set(cleanIds(trustedRouting.attendingSuperAdminUserIds));

  if (incident.classification === "event") {
    if (!UUID.test(incident.eventId || "")) throw new TypeError("Event incident scope is invalid.");
    const eventAdmins = cleanIds(trustedRouting.eventAdministratorUserIds);
    for (const userId of eventAdmins) {
      addIntent({
        userId, scope: "event", eventId: incident.eventId,
        templateCode: "event-incident-reported", reference: incident.reference,
        summaryCode: incident.summaryCode, priority: "normal"
      });
    }
    if (incident.escalated === true) {
      for (const userId of superAdmins) {
        addIntent({
          userId, scope: "event", eventId: incident.eventId,
          templateCode: "event-incident-escalated", reference: incident.reference,
          summaryCode: incident.summaryCode, priority: "priority"
        });
      }
    }
    for (const userId of superAdmins) {
      if (!attended.has(userId)) continue;
      addIntent({
        userId, scope: "event", eventId: incident.eventId,
        templateCode: "attended-event-incident", reference: incident.reference,
        summaryCode: incident.summaryCode, priority: "priority"
      });
    }
  } else {
    const priority = incident.severity === "critical" ? "critical" : "normal";
    for (const userId of superAdmins) {
      addIntent({
        userId, scope: "platform", templateCode: "system-incident",
        reference: incident.reference, summaryCode: incident.summaryCode, priority
      });
    }
    const impactedEvents = Array.isArray(trustedRouting.impactedEvents) ? trustedRouting.impactedEvents : [];
    for (const impacted of impactedEvents) {
      if (!impacted || !UUID.test(impacted.eventId || "")) continue;
      const eventAdminIds = cleanIds(impacted.eventAdministratorUserIds);
      for (const userId of eventAdminIds) {
        if (superAdmins.includes(userId)) continue;
        // Event staff receive only a safe impact notice for their own event. Do
        // not include the system incident reference or diagnostic category.
        addIntent({
          userId, scope: "event", eventId: impacted.eventId,
          templateCode: "system-event-impact", priority: "normal"
        });
      }
    }
  }

  return [...intents.values()].map((intent) => Object.freeze({
    ...intent,
    deliveryStatus: "not-sent"
  }));
}

/**
 * Pure authorization contract for incident acknowledgements and state actions.
 * Caller must load actor roles and exact event scope from trusted server-side data.
 */
export function authorizeIncidentAction(incident, action, actorContext = {}) {
  if (!incident || typeof incident !== "object" || Array.isArray(incident) ||
      !INCIDENT_CLASSIFICATIONS.has(incident.classification) ||
      !INCIDENT_STATUSES.has(incident.status) || !INCIDENT_ACTIONS.has(action) ||
      !isSafeAccountId(actorContext.userId)) {
    return Object.freeze({ allowed: false, reason: "invalid-or-unsupported" });
  }

  const isSuperAdmin = actorContext.isSuperAdmin === true;
  if (action === "escalate" && incident.classification !== "event") {
    return Object.freeze({ allowed: false, reason: "system-incidents-route-directly" });
  }
  if (incident.status === "resolved") {
    return Object.freeze({ allowed: false, reason: "incident-resolved" });
  }
  if (isSuperAdmin) return Object.freeze({ allowed: true, reason: "super-admin" });
  if (incident.classification === "event" && UUID.test(incident.eventId || "") &&
      Array.isArray(actorContext.authorizedEventIds) && actorContext.authorizedEventIds.includes(incident.eventId)) {
    return Object.freeze({ allowed: true, reason: "authorized-event-administrator" });
  }
  return Object.freeze({ allowed: false, reason: "scope-not-authorized" });
}

export class SoftTestErrorReportInputError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function validateReport(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new SoftTestErrorReportInputError(400, "The test error report is invalid.");
  }
  const keys = Object.keys(input).sort();
  if (keys.join(",") !== "category,outcome,reference,workflow" ||
      typeof input.reference !== "string" || !UUID_V4.test(input.reference) ||
      !WORKFLOWS.has(input.workflow) || !CATEGORIES.has(input.category) || !OUTCOMES.has(input.outcome)) {
    throw new SoftTestErrorReportInputError(400, "The test error report is invalid.");
  }
  return { reference: input.reference.toLowerCase(), workflow: input.workflow, category: input.category, outcome: input.outcome };
}

export function createSoftTestErrorReportStore({
  clock = () => Date.now(),
  retentionMs = SOFT_TEST_ERROR_RETENTION_MS,
  maximumReports = SOFT_TEST_ERROR_MAX_REPORTS
} = {}) {
  if (typeof clock !== "function" || !Number.isFinite(retentionMs) || retentionMs <= 0 ||
      !Number.isSafeInteger(maximumReports) || maximumReports < 1) {
    throw new TypeError("Invalid soft-test error-report store configuration.");
  }

  let reports = [];
  const prune = () => {
    const cutoff = clock() - retentionMs;
    reports = reports.filter((report) => Date.parse(report.reportedAt) >= cutoff);
  };

  return Object.freeze({
    record(input) {
      const safe = validateReport(input);
      prune();
      const prior = reports.find((report) => report.reference === safe.reference);
      if (prior) {
        const sameReport = prior.workflow === safe.workflow && prior.category === safe.category && prior.outcome === safe.outcome;
        if (!sameReport) throw new SoftTestErrorReportInputError(409, "This test error reference is already in use.");
        return { report: { ...prior }, duplicate: true };
      }
      const report = Object.freeze({
        reference: safe.reference,
        status: "unreviewed",
        reportedAt: new Date(clock()).toISOString(),
        workflow: safe.workflow,
        category: safe.category,
        outcome: safe.outcome,
        description: DESCRIPTION[safe.category]
      });
      reports.unshift(report);
      if (reports.length > maximumReports) reports = reports.slice(0, maximumReports);
      return { report: { ...report }, duplicate: false };
    },
    list(limit = 100) {
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
        throw new SoftTestErrorReportInputError(400, "Choose a valid report limit.");
      }
      prune();
      return reports.slice(0, limit).map((report) => ({ ...report }));
    },
    diagnostics() {
      prune();
      return { retainedCount: reports.length, retentionHours: retentionMs / (60 * 60 * 1000), maximumReports };
    }
  });
}
