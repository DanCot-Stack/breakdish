export const TEST_ERROR_COPY = Object.freeze({
  heading: "BREAK DISH — Test Error Detected",
  message: "Something hasn't worked correctly. Please take a screenshot of this message and send it to the BREAK DISH owner so we can investigate."
});

const MUTATING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);
const API_BASE_NAME = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/iu;
let localReferenceSequence = 0;

function safePathname(path, origin = "http://localhost") {
  if (typeof path !== "string" || path.length > 512) return "/";
  try { return new URL(path, origin).pathname; } catch { return "/"; }
}

function workflowFor(pathname, pageName) {
  if (/\/api\/auth\/sign-up(?:\/|$)/iu.test(pathname) || /signup|register/iu.test(pageName)) return "registration";
  if (/\/api\/auth\/sign-in(?:\/|$)/iu.test(pathname) || /login/iu.test(pageName)) return "login";
  if (/password|verify-email/iu.test(pathname) || /password-reset/iu.test(pageName)) return "account";
  if (/profile/iu.test(pathname) || /account/iu.test(pageName)) return "profile";
  if (/\/api\/(?:matches|me\/(?:casual-singles|practice))/iu.test(pathname) || /match\.html/iu.test(pageName)) return "match-scoring";
  return "page";
}

const DESCRIPTIONS = Object.freeze({
  "api-server-error": "The application service returned an error while processing this request.",
  "api-network-error": "The application service could not be reached.",
  "match-save-conflict": "A saved match update could not be applied because the match state changed.",
  "frontend-runtime-error": "A page action could not be completed."
});

export function classifyApiFailure({ path, method = "GET", status = null, networkFailure = false, pageName = "" } = {}) {
  const pathname = safePathname(path);
  const normalizedMethod = typeof method === "string" ? method.toUpperCase() : "GET";
  const isMutation = MUTATING_METHODS.has(normalizedMethod);
  const isMatchMutation = isMutation && /\/api\/(?:matches|me\/(?:casual-singles|practice))/iu.test(pathname);
  let category;
  if (networkFailure) category = "api-network-error";
  else if (isMatchMutation && status === 409) category = "match-save-conflict";
  else if (Number.isInteger(status) && status >= 500) category = "api-server-error";
  else return null;
  const outcome = isMutation && (networkFailure || status >= 500) ? "unknown" : "failed";
  return Object.freeze({
    workflow: workflowFor(pathname, pageName),
    category,
    outcome,
    description: DESCRIPTIONS[category]
  });
}

export function describeFrontendFailure(pageName = "") {
  return Object.freeze({
    workflow: workflowFor("/", pageName),
    category: "frontend-runtime-error",
    outcome: "unknown",
    description: DESCRIPTIONS["frontend-runtime-error"]
  });
}

function createReference(cryptoApi, clock = Date.now) {
  try {
    if (typeof cryptoApi?.randomUUID === "function") return cryptoApi.randomUUID();
    if (typeof cryptoApi?.getRandomValues === "function") {
      const bytes = cryptoApi.getRandomValues(new Uint8Array(16));
      bytes[6] = (bytes[6] & 0x0f) | 0x40;
      bytes[8] = (bytes[8] & 0x3f) | 0x80;
      const hex = [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
      return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
    }
  } catch { /* Fall through to a local-only reference. */ }
  localReferenceSequence += 1;
  return `local-${clock().toString(36)}-${localReferenceSequence.toString(36)}`;
}

export function safeErrorDetails(incident) {
  const outcome = incident.outcome === "unknown" ? "Unknown — do not submit this action again until its status is checked."
    : incident.outcome === "succeeded" ? "Succeeded."
      : "Failed.";
  return [
    TEST_ERROR_COPY.heading,
    `Reference: ${incident.reference}`,
    `Workflow: ${incident.workflow}`,
    `Description: ${incident.description}`,
    `Action outcome: ${outcome}`,
    `Server receipt: ${incident.recorded ? "confirmed" : "not confirmed; the report may not have been recorded"}`
  ].join("\n");
}

function appendStyle(documentRef) {
  if (documentRef.querySelector('link[data-breakdish-test-error-style="true"]')) return;
  const link = documentRef.createElement("link");
  link.rel = "stylesheet";
  link.href = "soft-test-error.css";
  link.dataset.breakdishTestErrorStyle = "true";
  documentRef.head.append(link);
}

export function createSoftTestErrorReporter({
  documentRef = globalThis.document,
  windowRef = globalThis.window,
  fetchImpl = globalThis.fetch?.bind(globalThis),
  getApiBaseUrl = () => "",
  clock = Date.now,
  duplicateWindowMs = 30_000,
  handledErrors = new WeakSet()
} = {}) {
  if (!documentRef?.createElement || !documentRef.body || !windowRef?.addEventListener || typeof fetchImpl !== "function") {
    throw new TypeError("The test error reporter requires a browser document, window and fetch function.");
  }
  appendStyle(documentRef);
  const recent = new Map();
  const queue = [];
  let active = null;

  const updateReceipt = (incident) => {
    if (!incident.panel) return;
    const receipt = incident.panel.querySelector("[data-error-receipt]");
    if (receipt) receipt.textContent = incident.recorded
      ? "Report recorded on this test server; it is held in memory for up to 72 hours and is cleared if the API restarts."
      : "We could not confirm that this report was recorded. Include the reference in your message to the owner.";
    const copy = incident.panel.querySelector("[data-error-copy]");
    if (copy) copy.dataset.copyText = safeErrorDetails(incident);
  };

  const closeActive = () => {
    active?.panel.remove();
    active = null;
    showNext();
  };

  const buildPanel = (incident) => {
    const panel = documentRef.createElement("section");
    panel.className = "breakdish-test-error-banner";
    panel.setAttribute("role", "alert");
    panel.setAttribute("aria-labelledby", "breakdish-test-error-title");
    panel.setAttribute("aria-live", "assertive");
    const title = documentRef.createElement("h2");
    title.id = "breakdish-test-error-title";
    title.textContent = TEST_ERROR_COPY.heading;
    const message = documentRef.createElement("p");
    message.className = "breakdish-test-error-message";
    message.textContent = TEST_ERROR_COPY.message;
    const description = documentRef.createElement("p");
    description.textContent = `What failed: ${incident.description}`;
    const outcome = documentRef.createElement("p");
    outcome.textContent = `Action outcome: ${incident.outcome === "unknown" ? "Unknown. Do not submit this action again until its status is checked." : incident.outcome === "succeeded" ? "Succeeded." : "Failed."}`;
    const reference = documentRef.createElement("p");
    reference.textContent = `Error reference: ${incident.reference}`;
    const receipt = documentRef.createElement("p");
    receipt.dataset.errorReceipt = "true";
    const actions = documentRef.createElement("div");
    actions.className = "breakdish-test-error-actions";
    const copy = documentRef.createElement("button");
    copy.type = "button";
    copy.textContent = "Copy Error Details";
    copy.dataset.errorCopy = "true";
    copy.addEventListener("click", async () => {
      const copyStatus = panel.querySelector("[data-error-copy-status]");
      try {
        await windowRef.navigator.clipboard.writeText(safeErrorDetails(incident));
        if (copyStatus) copyStatus.textContent = "Copied.";
      } catch {
        if (copyStatus) copyStatus.textContent = "Copy unavailable. Please screenshot this message.";
      }
    });
    if (incident.outcome !== "unknown") {
      const close = documentRef.createElement("button");
      close.type = "button";
      close.textContent = "Close";
      close.addEventListener("click", closeActive);
      actions.append(copy, close);
    } else {
      actions.append(copy);
    }
    const copyStatus = documentRef.createElement("span");
    copyStatus.dataset.errorCopyStatus = "true";
    actions.append(copyStatus);
    panel.append(title, message, description, outcome, reference, receipt, actions);
    incident.panel = panel;
    updateReceipt(incident);
    return panel;
  };

  function showNext() {
    if (active || queue.length === 0) return;
    active = queue.shift();
    documentRef.body.append(buildPanel(active));
  }

  function showIncident(descriptor) {
    const key = `${descriptor.workflow}|${descriptor.category}|${descriptor.outcome}`;
    const lastAt = recent.get(key);
    if (Number.isFinite(lastAt) && clock() - lastAt < duplicateWindowMs) return { suppressed: true, reference: null };
    recent.set(key, clock());
    for (const [recentKey, at] of recent) if (clock() - at >= duplicateWindowMs) recent.delete(recentKey);
    if (queue.length >= 5) return { suppressed: true, reference: null };
    const incident = {
      reference: createReference(windowRef.crypto, clock),
      workflow: descriptor.workflow,
      category: descriptor.category,
      outcome: descriptor.outcome,
      description: descriptor.description,
      recorded: false,
      panel: null
    };
    queue.push(incident);
    showNext();
    void submit(incident);
    return { suppressed: false, reference: incident.reference };
  }

  async function submit(incident) {
    if (!API_BASE_NAME.test(incident.reference) || typeof getApiBaseUrl !== "function") return;
    try {
      const base = getApiBaseUrl();
      if (typeof base !== "string" || !base) return;
      const response = await fetchImpl(`${base}/api/test-errors`, {
        method: "POST",
        credentials: "include",
        cache: "no-store",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ reference: incident.reference, workflow: incident.workflow, category: incident.category, outcome: incident.outcome })
      });
      const payload = await response.json().catch(() => ({}));
      incident.recorded = response.ok && payload?.recorded === true && payload?.reference === incident.reference;
    } catch { incident.recorded = false; }
    updateReceipt(incident);
  }

  function reportApiFailure(details) {
    if (details?.error && typeof details.error === "object") handledErrors.add(details.error);
    const descriptor = classifyApiFailure({ ...details, pageName: windowRef.location?.pathname || "" });
    return descriptor ? showIncident(descriptor) : { suppressed: true, reference: null };
  }

  const pageError = (event) => {
    if (event?.error && handledErrors.has(event.error)) return;
    showIncident(describeFrontendFailure(windowRef.location?.pathname || ""));
  };
  const rejectedPromise = (event) => {
    if (event?.reason && typeof event.reason === "object" && handledErrors.has(event.reason)) return;
    showIncident(describeFrontendFailure(windowRef.location?.pathname || ""));
  };
  windowRef.addEventListener("error", pageError);
  windowRef.addEventListener("unhandledrejection", rejectedPromise);

  return Object.freeze({ reportApiFailure, reportFrontendFailure: () => showIncident(describeFrontendFailure(windowRef.location?.pathname || "")) });
}

export function installSoftTestErrorReporting(options = {}) {
  if (globalThis.window?.BreakDishSoftTestErrorReporter) return globalThis.window.BreakDishSoftTestErrorReporter;
  const reporter = createSoftTestErrorReporter(options);
  globalThis.window.BreakDishSoftTestErrorReporter = reporter;
  return reporter;
}
