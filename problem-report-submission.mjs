const UUID_V4 = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/iu;
const SUMMARY_CODES = new Set([
  "scoring-dispute", "incorrect-result", "fixture-problem", "player-eligibility",
  "event-administration", "authentication-failure", "database-failure",
  "match-save-failure", "platform-outage", "security-incident", "cross-event-impact",
  "api-server-error", "api-network-error", "match-save-conflict", "frontend-runtime-error", "other"
]);
const SEVERITIES = new Set(["info", "warning"]);

export class ProblemReportSubmissionInputError extends Error {
  constructor(message = "Complete the report description and choose a valid category and impact level.") {
    super(message);
    this.name = "ProblemReportSubmissionInputError";
  }
}

export function normalizeProblemDescription(value) {
  if (typeof value !== "string") throw new ProblemReportSubmissionInputError();
  const description = value.replace(/\r\n?/gu, "\n").normalize("NFC").trim();
  const length = Array.from(description).length;
  if (length < 10 || length > 2000 || /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/u.test(description)) {
    throw new ProblemReportSubmissionInputError("Describe the problem in 10 to 2,000 characters. Do not include passwords, payment details or private contact information.");
  }
  return description;
}

export function composeProblemReportNarrative({ attempted, happened, expected, couldContinue } = {}) {
  const parts = [
    ["What I was trying to do", attempted, 550],
    ["What happened", happened, 700],
    ["What I expected", expected, 550]
  ];
  const normalized = parts.map(([label, value, maximum]) => {
    if (typeof value !== "string") throw new ProblemReportSubmissionInputError();
    const text = value.replace(/\r\n?/gu, "\n").normalize("NFC").trim();
    const length = Array.from(text).length;
    if (length < 3 || length > maximum || /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/u.test(text)) {
      throw new ProblemReportSubmissionInputError("Complete each problem description field using plain text.");
    }
    return `${label}: ${text}`;
  });
  if (!["yes", "no"].includes(couldContinue)) {
    throw new ProblemReportSubmissionInputError("Choose whether the problem stopped you from continuing.");
  }
  return normalizeProblemDescription([
    ...normalized,
    `Could I continue? ${couldContinue === "yes" ? "Yes" : "No"}`
  ].join("\n\n"));
}

export function resolveProblemReportContext(search = "") {
  const params = new URLSearchParams(search);
  const eventValues = params.getAll("eventId");
  const matchValues = params.getAll("matchId");
  if (eventValues.length > 1 || matchValues.length > 1) return { valid: false };
  const eventId = eventValues[0] || null;
  const matchId = matchValues[0] || null;
  if ((eventId !== null && !UUID_V4.test(eventId)) ||
      (matchId !== null && (!eventId || !UUID_V4.test(matchId)))) return { valid: false };
  return Object.freeze({
    valid: true,
    kind: eventId ? "event_incident" : "player_report",
    eventId: eventId?.toLowerCase() ?? null,
    matchId: matchId?.toLowerCase() ?? null
  });
}

export function buildProblemReportContextUrl({ eventId, matchId } = {}) {
  if (typeof eventId !== "string" || !UUID_V4.test(eventId) ||
      (matchId != null && (typeof matchId !== "string" || !UUID_V4.test(matchId)))) {
    return "report-problem.html";
  }
  const params = new URLSearchParams({ eventId: eventId.toLowerCase() });
  if (typeof matchId === "string") params.set("matchId", matchId.toLowerCase());
  return `report-problem.html?${params.toString()}`;
}

export function buildProblemReportPayload({ context, summaryCode, severity, description, idempotencyKey } = {}) {
  let safeDescription;
  try { safeDescription = normalizeProblemDescription(description); }
  catch { throw new ProblemReportSubmissionInputError(); }
  if (!context?.valid || !["player_report", "event_incident"].includes(context.kind) ||
      (context.kind === "event_incident") !== Boolean(context.eventId) ||
      (context.eventId !== null && !UUID_V4.test(context.eventId)) ||
      (context.matchId !== null && (!context.eventId || !UUID_V4.test(context.matchId))) ||
      !SUMMARY_CODES.has(summaryCode) || !SEVERITIES.has(severity) || !UUID_V4.test(idempotencyKey)) {
    throw new ProblemReportSubmissionInputError();
  }
  return Object.freeze({
    kind: context.kind,
    eventId: context.eventId,
    matchId: context.matchId,
    summaryCode,
    severity,
    description: safeDescription,
    idempotencyKey: idempotencyKey.toLowerCase()
  });
}

export function createProblemReportSubmissionClient({ fetchImpl = globalThis.fetch?.bind(globalThis), getApiBaseUrl } = {}) {
  if (typeof fetchImpl !== "function" || typeof getApiBaseUrl !== "function") {
    throw new TypeError("A fetch function and API base URL are required.");
  }
  return Object.freeze({
    async submit(payload) {
      const validated = buildProblemReportPayload({
        context: {
          valid: true,
          kind: payload?.kind,
          eventId: payload?.eventId,
          matchId: payload?.matchId
        },
        summaryCode: payload?.summaryCode,
        severity: payload?.severity,
      description: payload?.description,
        idempotencyKey: payload?.idempotencyKey
      });
      const base = getApiBaseUrl();
      if (typeof base !== "string" || !base.trim()) throw new TypeError("The API base URL is unavailable.");
      const response = await fetchImpl(`${base.replace(/\/$/u, "")}/api/problem-reports`, {
        method: "POST",
        credentials: "include",
        cache: "no-store",
        headers: { accept: "application/json", "content-type": "application/json" },
        body: JSON.stringify(validated)
      });
      const result = await response.json().catch(() => ({}));
      return { response, payload: result };
    }
  });
}

const HISTORY_STATUSES = new Set(["reported", "acknowledged", "investigating", "escalated", "resolved"]);
const HISTORY_RESOLUTIONS = new Set(["corrected", "duplicate", "not-reproducible", "referred", "no-action", "other"]);

/** Return only bounded display fields from the permission-filtered private history API. */
export function normalizeProblemReportHistory(payload) {
  if (!payload || !Array.isArray(payload.reports) || payload.reports.length > 50) return null;
  const reports = [];
  for (const row of payload.reports) {
    if (!row || typeof row !== "object" || typeof row.reference !== "string" || row.reference.length > 40 ||
        typeof row.summaryCode !== "string" || !SUMMARY_CODES.has(row.summaryCode) ||
        !HISTORY_STATUSES.has(row.status) || typeof row.description !== "string" ||
        Array.from(row.description).length > 2000 || typeof row.reportedAt !== "string" ||
        !Number.isFinite(Date.parse(row.reportedAt)) ||
        (row.resolutionCode !== null && !HISTORY_RESOLUTIONS.has(row.resolutionCode))) return null;
    reports.push(Object.freeze({
      reference: row.reference,
      summaryCode: row.summaryCode,
      status: row.status,
      description: row.description,
      resolutionCode: row.resolutionCode,
      reportedAt: row.reportedAt
    }));
  }
  return Object.freeze(reports);
}

export function createProblemReportHistoryClient({ fetchImpl = globalThis.fetch?.bind(globalThis), getApiBaseUrl } = {}) {
  if (typeof fetchImpl !== "function" || typeof getApiBaseUrl !== "function") {
    throw new TypeError("A fetch function and API base URL are required.");
  }
  return Object.freeze({
    async list() {
      const base = getApiBaseUrl();
      if (typeof base !== "string" || !base.trim()) throw new TypeError("The API base URL is unavailable.");
      const response = await fetchImpl(`${base.replace(/\/$/u, "")}/api/problem-reports?limit=50`, {
        method: "GET",
        credentials: "include",
        cache: "no-store",
        headers: { accept: "application/json" }
      });
      const payload = await response.json().catch(() => ({}));
      return { response, reports: response.ok ? normalizeProblemReportHistory(payload) : null };
    }
  });
}

export function problemReportHistoryFailureMessage(status) {
  if (status === 401) return "Sign in to view saved problem reports.";
  if (status === 503) return "Saved reports are not available in this release.";
  if (status === 429) return "Report history is temporarily busy. Try loading it again later.";
  return "Saved report history could not be loaded. No report data was changed.";
}

export function problemReportSubmissionFailureMessage(status) {
  if (status === 400) return "This report could not be validated. Review the selected options and contact support if the problem continues.";
  if (status === 401) return "Sign in to send a problem report.";
  if (status === 403) return "You are not authorised to report on this event.";
  if (status === 409) return "The report could not be reconciled. Refresh and check your reports before trying again.";
  if (status === 429) return "Too many requests. Wait a moment before trying this same report again.";
  if (status === 503) return "Problem reporting is not available in this release. No report was marked as saved.";
  return "The report result could not be confirmed. Retry only by using the same pending report.";
}
