const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const REPORT_KINDS = new Set(["player_report", "event_incident"]);
const SUMMARY_CODES = new Set([
  "scoring-dispute", "incorrect-result", "fixture-problem", "player-eligibility",
  "event-administration", "authentication-failure", "database-failure",
  "match-save-failure", "platform-outage", "security-incident", "cross-event-impact",
  "api-server-error", "api-network-error", "match-save-conflict", "frontend-runtime-error", "other"
]);
const PLAYER_REPORT_SEVERITIES = new Set(["info", "warning"]);
const STATUSES = new Set(["acknowledged", "investigating", "escalated", "resolved"]);
const RESOLUTION_CODES = new Set(["corrected", "duplicate", "not-reproducible", "referred", "no-action", "other"]);
const LIST_COLUMNS = `id,reference,report_kind,event_id,match_id,summary_code,severity,status,
  description,resolution_code,reported_at,updated_at,resolved_at`;

export class ProblemReportStoreError extends Error {
  constructor(status, message) {
    super(message);
    this.name = "ProblemReportStoreError";
    this.status = status;
  }
}

function fail(status, message) { throw new ProblemReportStoreError(status, message); }

function actor(value) {
  if (typeof value !== "string" || !value.trim() || value.length > 256) {
    fail(401, "Sign in to use problem reports.");
  }
  return value.trim();
}

function validateReport(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) fail(400, "The problem report is invalid.");
  const keys = Object.keys(input).sort();
  const expected = ["description", "eventId", "idempotencyKey", "kind", "matchId", "severity", "summaryCode"];
  if (keys.length !== expected.length || keys.some((key, index) => key !== expected[index])) {
    fail(400, "The problem report is invalid.");
  }
  if (!REPORT_KINDS.has(input.kind) || !SUMMARY_CODES.has(input.summaryCode) ||
      !PLAYER_REPORT_SEVERITIES.has(input.severity) ||
      (input.eventId !== null && (typeof input.eventId !== "string" || !UUID_V4.test(input.eventId))) ||
      (input.matchId !== null && (typeof input.matchId !== "string" || !UUID_V4.test(input.matchId))) ||
      typeof input.idempotencyKey !== "string" || !UUID_V4.test(input.idempotencyKey)) {
    fail(400, "The problem report is invalid.");
  }
  if (typeof input.description !== "string") fail(400, "Describe the problem before sending the report.");
  const description = input.description.replace(/\r\n?/gu, "\n").normalize("NFC").trim();
  const descriptionLength = Array.from(description).length;
  if (descriptionLength < 10 || descriptionLength > 2000 ||
      /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/u.test(description)) {
    fail(400, "Describe the problem in 10 to 2,000 characters. Do not include passwords, payment details or private contact information.");
  }
  if ((input.kind === "event_incident") !== Boolean(input.eventId)) {
    fail(400, "The problem report scope is invalid.");
  }
  if (input.matchId && !input.eventId) fail(400, "A match report requires its event.");
  return {
    kind: input.kind,
    eventId: input.eventId?.toLowerCase() ?? null,
    matchId: input.matchId?.toLowerCase() ?? null,
    summaryCode: input.summaryCode,
    severity: input.severity,
    description,
    idempotencyKey: input.idempotencyKey.toLowerCase()
  };
}

function mapRow(row) {
  return {
    id: row.id,
    reference: row.reference,
    kind: row.report_kind,
    eventId: row.event_id,
    matchId: row.match_id,
    summaryCode: row.summary_code,
    severity: row.severity,
    description: row.description,
    status: row.status,
    resolutionCode: row.resolution_code,
    reportedAt: row.reported_at,
    updatedAt: row.updated_at,
    resolvedAt: row.resolved_at
  };
}

export function createProblemReportStore(pool) {
  if (!pool || typeof pool.connect !== "function") throw new TypeError("A PostgreSQL pool is required.");

  async function transact(actorId, callback) {
    const connection = await pool.connect();
    try {
      await connection.query("BEGIN");
      await connection.query("SET LOCAL statement_timeout = '5s'");
      await connection.query("SET LOCAL lock_timeout = '2s'");
      await connection.query("SELECT pg_catalog.set_config('breakdish.actor_user_id',$1,true)", [actorId]);
      const result = await callback(connection);
      await connection.query("COMMIT");
      return result;
    } catch (error) {
      await connection.query("ROLLBACK").catch(() => {});
      if (error instanceof ProblemReportStoreError) throw error;
      if (error?.code === "42501") fail(403, "You are not authorised to manage this report.");
      if (error?.code === "23505") fail(409, "This report reference has already been used.");
      fail(503, "Problem reporting is temporarily unavailable.");
    } finally {
      connection.release();
    }
  }

  return Object.freeze({
    async record(actorId, input) {
      const safeActor = actor(actorId);
      const report = validateReport(input);
      return transact(safeActor, async (connection) => {
        const inserted = await connection.query(
          `INSERT INTO public.breakdish_problem_reports(
             report_kind,reporter_user_id,event_id,match_id,summary_code,severity,description,idempotency_key
           ) VALUES($1,$2,$3,$4,$5,$6,$7,$8)
           ON CONFLICT DO NOTHING RETURNING ${LIST_COLUMNS}`,
          [report.kind,safeActor,report.eventId,report.matchId,report.summaryCode,report.severity,report.description,report.idempotencyKey]
        );
        if (inserted.rows[0]) return { report: mapRow(inserted.rows[0]), duplicate: false };
        const existing = await connection.query(
          `SELECT ${LIST_COLUMNS} FROM public.breakdish_problem_reports
            WHERE report_kind=$1 AND reporter_user_id=$2 AND idempotency_key=$3`,
          [report.kind,safeActor,report.idempotencyKey]
        );
        const row = existing.rows[0];
        if (!row || row.event_id !== report.eventId || row.match_id !== report.matchId ||
            row.summary_code !== report.summaryCode || row.severity !== report.severity ||
            row.description !== report.description) {
          fail(409, "This report reference has already been used.");
        }
        return { report: mapRow(row), duplicate: true };
      });
    },

    async list(actorId, { eventId = null, limit = 50 } = {}) {
      const safeActor = actor(actorId);
      if (!Number.isInteger(limit) || limit < 1 || limit > 100 ||
          (eventId !== null && (typeof eventId !== "string" || !UUID_V4.test(eventId)))) {
        fail(400, "Choose a valid problem-report filter.");
      }
      return transact(safeActor, async (connection) => {
        const result = await connection.query(
          `SELECT ${LIST_COLUMNS}
             FROM public.breakdish_problem_reports report_row
            WHERE ($2::uuid IS NULL OR report_row.event_id=$2::uuid)
              AND (report_row.reporter_user_id=$1 OR
                   (report_row.event_id IS NOT NULL AND
                    public.breakdish_event_has_permission(report_row.event_id,$1,'manage_disputes')) OR
                   EXISTS (SELECT 1 FROM public.platform_roles role_row
                            WHERE role_row.user_id=$1 AND role_row.role='super_admin'))
            ORDER BY report_row.reported_at DESC,report_row.id DESC LIMIT $3`,
          [safeActor,eventId?.toLowerCase() ?? null,limit]
        );
        return result.rows.map(mapRow);
      });
    },

    async transition(actorId, reportId, { status, resolutionCode = null } = {}) {
      const safeActor = actor(actorId);
      if (typeof reportId !== "string" || !UUID_V4.test(reportId) || !STATUSES.has(status) ||
          (resolutionCode !== null && !RESOLUTION_CODES.has(resolutionCode)) ||
          (status === "resolved") !== Boolean(resolutionCode)) {
        fail(400, "The problem-report update is invalid.");
      }
      return transact(safeActor, async (connection) => {
        const updated = await connection.query(
          `UPDATE public.breakdish_problem_reports
              SET status=$2,resolution_code=$3,
                  resolved_by=CASE WHEN $2='resolved' THEN $4 ELSE NULL END,
                  resolved_at=CASE WHEN $2='resolved' THEN pg_catalog.clock_timestamp() ELSE NULL END
            WHERE id=$1 RETURNING ${LIST_COLUMNS}`,
          [reportId.toLowerCase(),status,resolutionCode,safeActor]
        );
        if (!updated.rows[0]) fail(404, "The problem report could not be found.");
        return mapRow(updated.rows[0]);
      });
    }
  });
}
