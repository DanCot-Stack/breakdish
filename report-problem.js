import {
  buildProblemReportPayload,
  composeProblemReportNarrative,
  createProblemReportHistoryClient,
  createProblemReportSubmissionClient,
  normalizeProblemReportHistory,
  problemReportHistoryFailureMessage,
  problemReportSubmissionFailureMessage,
  resolveProblemReportContext
} from "./problem-report-submission.mjs";

const form = document.querySelector("[data-problem-report-form]");
const fields = document.querySelector("[data-problem-report-fields]");
const submitButton = document.querySelector("[data-problem-report-submit]");
const status = document.querySelector("[data-problem-report-status]");
const historyStatus = document.querySelector("[data-problem-report-history-status]");
const historyList = document.querySelector("[data-problem-report-history-list]");
const summary = document.querySelector("#problem-summary-code");
const attempted = document.querySelector("#problem-attempted");
const happened = document.querySelector("#problem-happened");
const expected = document.querySelector("#problem-expected");
const couldContinue = document.querySelector("#problem-could-continue");
const severity = document.querySelector("#problem-severity");
const apiEnabled = document.querySelector('meta[name="breakdish-problem-reporting-enabled"]')?.content === "true";
const params = new URLSearchParams(window.location.search);
const localPreview = ["localhost", "127.0.0.1"].includes(window.location.hostname) && params.get("static-review") === "1";
const context = resolveProblemReportContext(window.location.search);

function setStatus(message, state = "info") {
  if (!status) return;
  status.textContent = message;
  status.dataset.state = state;
}

if (localPreview) {
  setStatus("Preview only. No report is sent from this page.");
  if (historyStatus) historyStatus.textContent = "Preview only. Saved reports are not requested.";
} else if (!context.valid) {
  setStatus("This report link is invalid. Open Report a Problem from the relevant event or match.", "error");
  if (historyStatus) historyStatus.textContent = "Open Report a Problem from a valid page link to view saved reports.";
} else if (!apiEnabled) {
  setStatus("Report submissions are not available in this release. No report has been sent.");
  if (historyStatus) historyStatus.textContent = "Saved report history is not available in this release.";
} else if (form && fields && submitButton && status && summary && attempted && happened && expected && couldContinue && severity) {
  let pending = null;
  let pendingMeta = null;
  const pendingStorageKey = `breakdish-problem-report-pending-v1:${context.eventId || "player"}:${context.matchId || "none"}`;
  let storageProblem = false;
  try {
    const stored = window.sessionStorage.getItem(pendingStorageKey);
    if (stored !== null) {
      const value = JSON.parse(stored);
      if (value.eventId !== context.eventId || value.matchId !== context.matchId ||
          typeof value.idempotencyKey !== "string") throw new Error("context-mismatch");
      buildProblemReportPayload({
        context,
        summaryCode: value.summaryCode,
        severity: value.severity,
        description: "Pending report description will be entered again.",
        idempotencyKey: value.idempotencyKey
      });
      pendingMeta = {
        eventId: context.eventId,
        matchId: context.matchId,
        summaryCode: value.summaryCode,
        severity: value.severity,
        idempotencyKey: value.idempotencyKey
      };
    }
  } catch {
    storageProblem = true;
    setStatus("A previous report could not be safely restored. No new report was sent; contact support.", "error");
  }
  fields.disabled = storageProblem;
  submitButton.disabled = storageProblem;
  if (pendingMeta) {
    summary.value = pendingMeta.summaryCode;
    severity.value = pendingMeta.severity;
    summary.disabled = true;
    severity.disabled = true;
    submitButton.textContent = "Retry this report";
    submitButton.disabled = false;
    setStatus("A previous result was not confirmed. Enter the same description to retry this report without creating a new reference.");
  }
  const apiBase = () => {
    if (["localhost", "127.0.0.1"].includes(window.location.hostname)) return "http://127.0.0.1:3001";
    const configured = document.querySelector('meta[name="breakdish-api-url"]')?.content.trim();
    if (configured) return configured.replace(/\/$/u, "");
    throw new Error("API unavailable");
  };
  const client = createProblemReportSubmissionClient({ getApiBaseUrl: apiBase });
  const historyClient = createProblemReportHistoryClient({ getApiBaseUrl: apiBase });
  fields.disabled = storageProblem;
  submitButton.disabled = storageProblem;
  if (pendingMeta && !storageProblem) submitButton.disabled = false;

  const loadHistory = async () => {
    if (!historyStatus || !historyList) return;
    historyStatus.textContent = "Loading saved reports…";
    historyList.replaceChildren();
    try {
      const { response, reports } = await historyClient.list();
      if (!response.ok) {
        historyStatus.textContent = problemReportHistoryFailureMessage(response.status);
        return;
      }
      const safeReports = normalizeProblemReportHistory({ reports });
      if (!safeReports) {
        historyStatus.textContent = problemReportHistoryFailureMessage(500);
        return;
      }
      if (!safeReports.length) {
        historyStatus.textContent = "No saved reports are available for this account.";
        return;
      }
      historyStatus.textContent = "Your reports and reports for events you are authorised to manage.";
      for (const report of safeReports) {
        const item = document.createElement("li");
        const heading = document.createElement("h3");
        heading.textContent = `${report.reference} · ${report.summaryCode.replaceAll("-", " ")}`;
        const state = document.createElement("p");
        state.textContent = `Status: ${report.status.replaceAll("-", " ")}`;
        const date = document.createElement("p");
        date.textContent = `Submitted: ${new Date(report.reportedAt).toLocaleString("en-GB")}`;
        const description = document.createElement("p");
        description.textContent = report.description;
        item.append(heading, state, date, description);
        if (report.resolutionCode) {
          const resolution = document.createElement("p");
          resolution.textContent = `Resolution: ${report.resolutionCode.replaceAll("-", " ")}`;
          item.append(resolution);
        }
        historyList.append(item);
      }
    } catch {
      historyStatus.textContent = problemReportHistoryFailureMessage(0);
    }
  };
  void loadHistory();

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (storageProblem || submitButton.disabled || !form.reportValidity()) return;
    if (!pending) {
      const idempotencyKey = pendingMeta?.idempotencyKey || window.crypto?.randomUUID?.();
      if (!idempotencyKey) {
        setStatus("This device cannot create a secure report reference. Contact support instead.", "error");
        return;
      }
      try {
        pending = buildProblemReportPayload({
          context,
          summaryCode: summary.value,
          severity: severity.value,
          description: composeProblemReportNarrative({
            attempted: attempted.value,
            happened: happened.value,
            expected: expected.value,
            couldContinue: couldContinue.value
          }),
          idempotencyKey
        });
      } catch {
        setStatus("Complete each problem description field and say whether the problem stopped you from continuing.", "error");
        return;
      }
      if (!pendingMeta) {
        pendingMeta = {
          eventId: context.eventId,
          matchId: context.matchId,
          summaryCode: pending.summaryCode,
          severity: pending.severity,
          idempotencyKey: pending.idempotencyKey
        };
        try { window.sessionStorage.setItem(pendingStorageKey, JSON.stringify(pendingMeta)); }
        catch {
          pending = null;
          pendingMeta = null;
          setStatus("A secure retry reference could not be saved in this tab. No report was sent; contact support instead.", "error");
          return;
        }
      }
      summary.disabled = true;
      severity.disabled = true;
      attempted.readOnly = true;
      happened.readOnly = true;
      expected.readOnly = true;
      couldContinue.disabled = true;
      submitButton.textContent = "Retry this report";
    }
    submitButton.disabled = true;
    setStatus("Sending your report…");
    try {
      const { response, payload } = await client.submit(pending);
      if (!response.ok) {
        setStatus(problemReportSubmissionFailureMessage(response.status), "error");
        submitButton.disabled = false;
        return;
      }
      if (typeof payload.report?.reference !== "string") {
        setStatus(problemReportSubmissionFailureMessage(500), "error");
        submitButton.disabled = false;
        return;
      }
      const message = payload.duplicate ? "This report was already received." : "Report received.";
      setStatus(`${message} Reference: ${payload.report.reference}`, "success");
      try { window.sessionStorage.removeItem(pendingStorageKey); } catch { /* A confirmed result remains confirmed. */ }
      void loadHistory();
      pending = null;
      pendingMeta = null;
      form.reset();
      summary.disabled = false;
      severity.disabled = false;
      attempted.readOnly = false;
      happened.readOnly = false;
      expected.readOnly = false;
      couldContinue.disabled = false;
      submitButton.textContent = "Send report";
      submitButton.disabled = false;
    } catch {
      setStatus(problemReportSubmissionFailureMessage(0), "error");
      submitButton.disabled = false;
    }
  });
}
