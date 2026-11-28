import { createServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { spawn } from "node:child_process";
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { lstatSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline";
import { isSafeAccountJourneyTarget } from "../api/core-pilot-account-server.mjs";
import {
  ACCOUNT_BROWSER_OLD_PORTS,
  ACCOUNT_BROWSER_PORT_ISOLATION_FLAG,
  accountBrowserAllowedOrigins,
  accountBrowserApiOrigin,
  getAccountBrowserServicePortConfig,
  isAccountBrowserForbiddenPort,
  isDistinctAccountBrowserPortSet,
  isSafeAccountBrowserApiOrigin
} from "../api/account-browser-port-config.mjs";
import {
  sanitizeResendDeliveryDiagnostic,
  validateGuardedResendEmailTestEnvironment
} from "../api/guarded-resend-email-test.mjs";
import { createSinglesScoreboardVisualReviewFixture } from "./singles-scoreboard-visual-review.mjs";
import {
  buildSuperAdminProfileBrowserApiEnvironment,
  isSafeSuperAdminProfileBrowserEnvironment,
  isSyntheticProfileBrowserEmail
} from "../api/super-admin-profile-browser-safety.mjs";
import { createPreviewRequestHandler, PREVIEW_HOST, PREVIEW_PORT } from "./website-preview-server.mjs";

export const ACCOUNT_BROWSER_API_HOST = "127.0.0.1";
export const ACCOUNT_BROWSER_API_PORT = 3001;
// The guarded PowerShell parent waits 59 minutes. Begin an automatic graceful
// shutdown at 50 minutes, leaving nine minutes for API acknowledgement, process
// exit, listener closure, and the parent's independent checks.
export const ACCOUNT_BROWSER_AUTO_SHUTDOWN_MS = 50 * 60 * 1000;
export const ACCOUNT_BROWSER_HARNESS_TIMEOUT_MS = 59 * 60 * 1000;
export const ACCOUNT_BROWSER_API_SHUTDOWN_ACK_TIMEOUT_MS = 60 * 1000;
export const ACCOUNT_BROWSER_API_EXIT_TIMEOUT_MS = 30 * 1000;
export const ACCOUNT_BROWSER_API_IPC_SEND_TIMEOUT_MS = 5 * 1000;
export const ACCOUNT_BROWSER_MAIL_HOST = "127.0.0.1";
export const ACCOUNT_BROWSER_MAIL_PORT = 5501;
export const ACCOUNT_BROWSER_MAIL_PORT_MAX = 5510;
export const ACCOUNT_BROWSER_DATABASE = "breakdish_account_journey_test";
export const ACCOUNT_BROWSER_API_ORIGIN = "http://127.0.0.1:3001";
export const ACCOUNT_BROWSER_PREVIEW_ORIGIN = "http://127.0.0.1:5500";
export const LOCAL_MAILBOX_CONTENT_SECURITY_POLICY =
  "default-src 'self'; base-uri 'none'; object-src 'none'; frame-ancestors 'none'; form-action 'self' http://127.0.0.1:3001 http://127.0.0.1:5500; script-src 'self'; style-src 'unsafe-inline' 'self'; connect-src 'self'";

const API_DIRECTORY = fileURLToPath(new URL("../api/", import.meta.url));
const API_WORKER = fileURLToPath(new URL("../api/core-pilot-account-server.mjs", import.meta.url));
const PROFILE_BROWSER_API_WORKER = fileURLToPath(new URL("../api/super-admin-profile-browser-server.mjs", import.meta.url));
const GUARDED_REGISTRATION_DIAGNOSTICS = new Set([
  "local-test-mailbox-delivery-failed",
  "guarded-registration-api-5xx",
  "guarded-registration-database-permission-denied",
  "guarded-registration-database-connection-failed",
  "guarded-registration-database-authentication-failed",
  "guarded-registration-database-query-failed",
  "guarded-registration-api-error"
]);

function safeRegularFile(path, { allowEmpty = false } = {}) {
  try {
    const stat = lstatSync(path);
    return stat.isFile() && !stat.isSymbolicLink() && (allowEmpty || stat.size > 0);
  } catch {
    return false;
  }
}

export function isValidAccountBrowserMailboxPort(value) {
  if (typeof value !== "string" || !/^\d{4,5}$/u.test(value)) return false;
  const port = Number(value);
  return Number.isInteger(port) && port >= ACCOUNT_BROWSER_MAIL_PORT && port <= ACCOUNT_BROWSER_MAIL_PORT_MAX;
}

export function getAccountBrowserServiceUrls(mailboxPort) {
  const value = String(mailboxPort);
  if (!isValidAccountBrowserMailboxPort(value)) throw new Error("The selected local mailbox port is outside its approved range.");
  return {
    website: `${ACCOUNT_BROWSER_PREVIEW_ORIGIN}/`,
    api: `${ACCOUNT_BROWSER_API_ORIGIN}/`,
    mailbox: `http://${ACCOUNT_BROWSER_MAIL_HOST}:${value}/`
  };
}

export function getAccountBrowserUrlsForPorts({ apiPort, previewPort, mailboxPort }) {
  const ports = [apiPort, previewPort, mailboxPort];
  if (!ports.every((port) => Number.isInteger(port) && port >= 1024 && port <= 65535) ||
      new Set(ports).size !== 3 || ports.some((port) => isAccountBrowserForbiddenPort(port))) {
    throw new Error("The isolated local browser ports are invalid.");
  }
  const apiOrigin = accountBrowserApiOrigin(apiPort);
  const previewOrigin = `http://127.0.0.1:${previewPort}`;
  return { website: `${previewOrigin}/`, api: `${apiOrigin}/`, mailbox: `http://127.0.0.1:${mailboxPort}/` };
}

export function isIpv4LoopbackPortAvailable(port) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) return Promise.resolve(false);
  return new Promise((resolvePort) => {
    const probe = createNetServer();
    let settled = false;
    const finish = (available) => {
      if (settled) return;
      settled = true;
      resolvePort(available);
    };
    probe.once("error", () => finish(false));
    probe.listen({ host: "127.0.0.1", port, exclusive: true }, () => {
      probe.close((error) => finish(!error));
    });
  });
}

function getEphemeralIpv4LoopbackPort() {
  return new Promise((resolvePort, rejectPort) => {
    const probe = createNetServer();
    probe.once("error", rejectPort);
    probe.listen({ host: "127.0.0.1", port: 0, exclusive: true }, () => {
      const port = probe.address()?.port;
      probe.close((error) => error ? rejectPort(error) : resolvePort(port));
    });
  });
}

export async function selectIsolatedAccountBrowserPorts({
  getCandidatePort = getEphemeralIpv4LoopbackPort,
  isAvailable = isIpv4LoopbackPortAvailable,
  maxAttemptsPerPort = 32
} = {}) {
  const selected = [];
  for (let index = 0; index < 4; index += 1) {
    let chosen = null;
    for (let attempt = 0; attempt < maxAttemptsPerPort; attempt += 1) {
      let candidate;
      try { candidate = await getCandidatePort(); } catch { continue; }
      if (isAccountBrowserForbiddenPort(candidate) || selected.includes(candidate) || !await isAvailable(candidate)) continue;
      chosen = candidate;
      break;
    }
    if (chosen === null) {
      return { portsAvailable: false, apiPort: null, previewPort: null, mailboxPort: null, databasePort: null };
    }
    selected.push(chosen);
  }
  const [apiPort, previewPort, mailboxPort, databasePort] = selected;
  if (!isDistinctAccountBrowserPortSet(selected) || selected.some((port) => ACCOUNT_BROWSER_OLD_PORTS.includes(port))) {
    return { portsAvailable: false, apiPort: null, previewPort: null, mailboxPort: null, databasePort: null };
  }
  return { portsAvailable: true, apiPort, previewPort, mailboxPort, databasePort };
}

export async function areIsolatedAccountBrowserPortsAvailable(ports, isAvailable = isIpv4LoopbackPortAvailable) {
  if (!ports || !isDistinctAccountBrowserPortSet([ports.apiPort, ports.previewPort, ports.mailboxPort, ports.databasePort]) ||
      [ports.apiPort, ports.previewPort, ports.mailboxPort, ports.databasePort].some((port) => ACCOUNT_BROWSER_OLD_PORTS.includes(port))) return false;
  for (const port of [ports.apiPort, ports.previewPort, ports.mailboxPort]) {
    if (!await isAvailable(port)) return false;
  }
  return true;
}

export async function selectAccountBrowserAcceptancePorts(isAvailable = isIpv4LoopbackPortAvailable) {
  for (const fixedPort of [ACCOUNT_BROWSER_API_PORT, PREVIEW_PORT]) {
    if (!await isAvailable(fixedPort)) return { fixedPortsAvailable: false, mailboxPort: null };
  }
  for (let port = ACCOUNT_BROWSER_MAIL_PORT; port <= ACCOUNT_BROWSER_MAIL_PORT_MAX; port += 1) {
    if (await isAvailable(port)) return { fixedPortsAvailable: true, mailboxPort: port };
  }
  return { fixedPortsAvailable: true, mailboxPort: null };
}

export async function checkSuperAdminRegistrationApiPort(isAvailable = isIpv4LoopbackPortAvailable) {
  return {
    apiPort: ACCOUNT_BROWSER_API_PORT,
    apiPortAvailable: await isAvailable(ACCOUNT_BROWSER_API_PORT)
  };
}

export async function areAccountBrowserPortsAvailable(mailboxPort, isAvailable = isIpv4LoopbackPortAvailable) {
  if (!isValidAccountBrowserMailboxPort(String(mailboxPort))) return false;
  for (const port of [ACCOUNT_BROWSER_API_PORT, PREVIEW_PORT, Number(mailboxPort)]) {
    if (!await isAvailable(port)) return false;
  }
  return true;
}

export function isSafeAccountBrowserEnvironment(env, { realResendEmailTest = false } = {}) {
  try {
    const ports = getAccountBrowserServicePortConfig(env);
    const emailModeSafe = realResendEmailTest
      ? validateGuardedResendEmailTestEnvironment(env, {
        databaseIdentityVerified: env.BREAKDISH_RESEND_DATABASE_TARGET_VERIFIED === "1"
      }).valid
      : env.BREAKDISH_RESEND_REAL_EMAIL_TEST == null &&
        env.RESEND_API_KEY === "breakdish-local-no-network-test-adapter" &&
        env.CONTACT_FROM_EMAIL === "noreply@break-dish.test" &&
        env.RESEND_TEST_RECIPIENT == null && env.RESEND_SENDER_DOMAIN == null;
    if (env.BREAKDISH_ACCOUNT_BROWSER_ACCEPTANCE !== "1" || !ports ||
        env.BREAKDISH_HARNESS_TEST_DATABASE_NAME !== ACCOUNT_BROWSER_DATABASE ||
        env.NODE_ENV !== "test" || env.PORT !== String(ports.apiPort) ||
        env.BETTER_AUTH_URL !== accountBrowserApiOrigin(ports.apiPort) ||
        env.BETTER_AUTH_SECRET !== "local-only-migration-runner-integration-secret-32-characters-minimum" ||
        env.ALLOWED_ORIGINS !== accountBrowserAllowedOrigins(ports.previewPort) ||
        !emailModeSafe ||
        env.NODE_OPTIONS || env.NODE_TLS_REJECT_UNAUTHORIZED ||
        env.PGHOST || env.PGHOSTADDR || env.PGPORT || env.PGUSER || env.PGPASSWORD ||
        env.PGDATABASE || env.PGSSLMODE || env.PGSSLROOTCERT || env.PGSERVICE || env.PGSERVICEFILE ||
        !env.DATABASE_URL || env.DATABASE_URL !== env.TEST_DATABASE_URL ||
        env.BREAKDISH_MIGRATION015_TARGET_PREFLIGHT !== "1" ||
        env.BREAKDISH_EXPECTED_DB_HOST !== ACCOUNT_BROWSER_API_HOST ||
        env.BREAKDISH_EXPECTED_DB_PORT !== new URL(env.DATABASE_URL).port ||
        env.BREAKDISH_EXPECTED_DB_NAME !== ACCOUNT_BROWSER_DATABASE ||
        env.BREAKDISH_EXPECTED_DB_ROLE !== "postgres" ||
        env.BREAKDISH_EXPECTED_DB_TLS_MODE !== "verify-full" ||
        !env.BREAKDISH_EXPECTED_DB_CA_FILE ||
        !env.BREAKDISH_EXPECTED_PGPASSFILE ||
        env.PGPASSFILE !== env.BREAKDISH_EXPECTED_PGPASSFILE ||
        !env.DOTENV_CONFIG_PATH || safeRegularFile(env.DOTENV_CONFIG_PATH)) return false;

    const url = new URL(env.DATABASE_URL);
    const caPath = url.searchParams.get("sslrootcert");
    if (ports.isolated && (env.BREAKDISH_ACCOUNT_BROWSER_DATABASE_PORT !== url.port ||
        env.BREAKDISH_EXPECTED_DB_PORT !== env.BREAKDISH_ACCOUNT_BROWSER_DATABASE_PORT)) return false;
    if (!isSafeAccountJourneyTarget({
      ...env,
      BREAKDISH_ACCOUNT_JOURNEY_ONLY: "1"
    }) ||
        url.hostname !== ACCOUNT_BROWSER_API_HOST || Number(url.port) !== Number(env.BREAKDISH_EXPECTED_DB_PORT) ||
        decodeURIComponent(url.pathname.slice(1)) !== ACCOUNT_BROWSER_DATABASE ||
        decodeURIComponent(url.username) !== "postgres" || url.password !== "" ||
        url.searchParams.get("sslmode") !== "verify-full" || !caPath ||
        resolve(caPath) !== resolve(env.BREAKDISH_EXPECTED_DB_CA_FILE) ||
        !safeRegularFile(caPath) || !safeRegularFile(env.PGPASSFILE, { allowEmpty: true }) ||
        lstatSync(env.PGPASSFILE).size !== 0) return false;
    return true;
  } catch {
    return false;
  }
}

export function isSafeSinglesScoreboardVisualReviewTarget(env) {
  // This visual fixture mode uses the existing verified 001-016 account
  // browser target. It deliberately has no profile-editor environment switch
  // or alternate database/worker configuration.
  return isSafeAccountBrowserEnvironment(env);
}

export function buildAccountBrowserApiEnvironment(env, { realResendEmailTest = false } = {}) {
  if (!isSafeAccountBrowserEnvironment(env, { realResendEmailTest })) {
    throw new Error("The guarded account browser target is not verified.");
  }
  const browserPorts = getAccountBrowserServicePortConfig(env);
  const child = Object.create(null);
  for (const name of ["SystemRoot", "WINDIR", "TEMP", "TMP", "USERPROFILE", "HOMEDRIVE", "HOMEPATH"]) {
    if (env[name]) child[name] = env[name];
  }
  Object.assign(child, {
    DATABASE_URL: env.DATABASE_URL,
    TEST_DATABASE_URL: env.TEST_DATABASE_URL,
    BREAKDISH_HARNESS_TEST_DATABASE_NAME: ACCOUNT_BROWSER_DATABASE,
    BREAKDISH_ACCOUNT_JOURNEY_ONLY: "0",
    BREAKDISH_ACCOUNT_BROWSER_ACCEPTANCE: "1",
    BREAKDISH_ACCOUNT_BROWSER_MAIL_PORT: env.BREAKDISH_ACCOUNT_BROWSER_MAIL_PORT,
    BREAKDISH_MIGRATION015_TARGET_PREFLIGHT: "1",
    BREAKDISH_EXPECTED_DB_HOST: env.BREAKDISH_EXPECTED_DB_HOST,
    BREAKDISH_EXPECTED_DB_PORT: env.BREAKDISH_EXPECTED_DB_PORT,
    BREAKDISH_EXPECTED_DB_NAME: ACCOUNT_BROWSER_DATABASE,
    BREAKDISH_EXPECTED_DB_ROLE: "postgres",
    BREAKDISH_EXPECTED_DB_TLS_MODE: "verify-full",
    BREAKDISH_EXPECTED_DB_CA_FILE: env.BREAKDISH_EXPECTED_DB_CA_FILE,
    BREAKDISH_EXPECTED_PGPASSFILE: env.BREAKDISH_EXPECTED_PGPASSFILE,
    PGPASSFILE: env.PGPASSFILE,
    DOTENV_CONFIG_PATH: env.DOTENV_CONFIG_PATH,
    NODE_EXTRA_CA_CERTS: env.BREAKDISH_EXPECTED_DB_CA_FILE,
    NODE_ENV: "test",
    PORT: String(browserPorts.apiPort),
    BETTER_AUTH_URL: accountBrowserApiOrigin(browserPorts.apiPort),
    BETTER_AUTH_SECRET: "local-only-migration-runner-integration-secret-32-characters-minimum",
    ALLOWED_ORIGINS: accountBrowserAllowedOrigins(browserPorts.previewPort),
    // auth.js constructs its legacy module-level auth instance before the
    // worker injects the isolated mailbox client. Keep that eager import from
    // mistaking a local sentinel for provider credentials. The active worker
    // auth instance receives its sentinel together with the in-memory client.
    RESEND_API_KEY: realResendEmailTest ? env.RESEND_API_KEY : "",
    CONTACT_FROM_EMAIL: realResendEmailTest ? env.CONTACT_FROM_EMAIL : "noreply@break-dish.test"
  });
  if (browserPorts.isolated) {
    Object.assign(child, {
      [ACCOUNT_BROWSER_PORT_ISOLATION_FLAG]: "1",
      BREAKDISH_ACCOUNT_BROWSER_API_PORT: String(browserPorts.apiPort),
      BREAKDISH_ACCOUNT_BROWSER_PREVIEW_PORT: String(browserPorts.previewPort),
      BREAKDISH_ACCOUNT_BROWSER_DATABASE_PORT: env.BREAKDISH_ACCOUNT_BROWSER_DATABASE_PORT
    });
  }
  if (realResendEmailTest) {
    Object.assign(child, {
      BREAKDISH_RESEND_REAL_EMAIL_TEST: "1",
      BREAKDISH_RESEND_DATABASE_TARGET_VERIFIED: "1",
      BREAKDISH_RESEND_DOMAIN_VERIFIED_CONFIRMED: "1",
      BREAKDISH_RESEND_SENDING_SCOPE_CONFIRMED: "1",
      BREAKDISH_RESEND_RECIPIENT_AUTHORIZED: "1",
      BREAKDISH_RESEND_TEST_KEY_CONFIRMED: "1",
      RESEND_TEST_RECIPIENT: env.RESEND_TEST_RECIPIENT,
      RESEND_TEST_RECIPIENT_CONFIRMATION: env.RESEND_TEST_RECIPIENT_CONFIRMATION,
      RESEND_SENDER_DOMAIN: env.RESEND_SENDER_DOMAIN
    });
  }
  return child;
}

function isAllowedMailboxApiOrigin(apiOrigin) {
  return apiOrigin === ACCOUNT_BROWSER_API_ORIGIN || isSafeAccountBrowserApiOrigin(apiOrigin);
}

function isAllowedMailboxPreviewOrigin(previewOrigin) {
  if (previewOrigin === ACCOUNT_BROWSER_PREVIEW_ORIGIN) return true;
  if (typeof previewOrigin !== "string") return false;
  try {
    const url = new URL(previewOrigin);
    const port = Number(url.port);
    return url.protocol === "http:" && url.hostname === ACCOUNT_BROWSER_API_HOST &&
      Number.isInteger(port) && port >= 1024 && port <= 65535 &&
      url.origin === previewOrigin && url.pathname === "/" && url.search === "" && url.hash === "" &&
      url.username === "" && url.password === "" && !isAccountBrowserForbiddenPort(port);
  } catch {
    return false;
  }
}

export function buildLocalMailboxContentSecurityPolicy(
  apiOrigin = ACCOUNT_BROWSER_API_ORIGIN,
  previewOrigin = ACCOUNT_BROWSER_PREVIEW_ORIGIN
) {
  if (!isAllowedMailboxApiOrigin(apiOrigin)) throw new Error("The local mailbox API origin is not allowed.");
  if (!isAllowedMailboxPreviewOrigin(previewOrigin) || previewOrigin === apiOrigin) {
    throw new Error("The local mailbox preview origin is not allowed.");
  }
  return `default-src 'self'; base-uri 'none'; object-src 'none'; frame-ancestors 'none'; form-action 'self' ${apiOrigin} ${previewOrigin}; script-src 'self'; style-src 'unsafe-inline' 'self'; connect-src 'self'`;
}

export function extractLocalAccountActionUrl(text, apiOrigin = ACCOUNT_BROWSER_API_ORIGIN) {
  if (!isAllowedMailboxApiOrigin(apiOrigin)) return null;
  if (typeof text !== "string" || text.length > 16_384) return null;
  for (const line of text.split(/\r?\n/u)) {
    const candidate = line.trim();
    if (!candidate.startsWith("http://")) continue;
    try {
      const url = new URL(candidate);
      const allowedVerify = url.origin === apiOrigin &&
        /^\/api\/auth\/verify-email(?:\/[^/]+)?$/u.test(url.pathname);
      const allowedReset = url.origin === apiOrigin &&
        /^\/api\/auth\/reset-password(?:\/[^/]+)?$/u.test(url.pathname);
      if (allowedVerify || allowedReset) return url.href;
    } catch {
      return null;
    }
  }
  return null;
}

export function isExpectedAccountApiExit({ shutdownRequested, shutdownAcknowledged, code, signal }) {
  return shutdownRequested === true && shutdownAcknowledged === true && code === 0 && signal === null;
}

function sameCapability(candidate, expected) {
  if (typeof candidate !== "string" || typeof expected !== "string") return false;
  const a = Buffer.from(candidate, "utf8");
  const b = Buffer.from(expected, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

const MAILBOX_HTML = `<!doctype html>
<html lang="en-GB"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="no-referrer"><title>BREAK DISH Local Test Mailbox</title>
<style>body{font:16px system-ui,sans-serif;max-width:760px;margin:2rem auto;padding:0 1rem;background:#111;color:#f5f5f5}input,button{font:inherit;padding:.7rem;margin:.3rem 0}button{cursor:pointer}article{border:1px solid #777;padding:1rem;margin:1rem 0}small{color:#ccc}.warning{color:#ffd979}</style>
<script src="/mailbox.mjs" type="module"></script></head>
<body><main><h1>BREAK DISH local test mailbox</h1>
<p class="warning">Messages and action links are held only in memory for this disposable test run. Do not use a real account.</p>
<form id="unlock"><label for="access">Temporary mailbox access code</label><br><input id="access" type="password" autocomplete="off" required><br><button>Open test inbox</button></form>
<p id="status" role="status" aria-live="polite">Enter the code shown once in the owner PowerShell window.</p>
<section id="messages" aria-live="polite"></section></main></body></html>`;

export const LOCAL_MAILBOX_SCRIPT = `const form=document.querySelector("#unlock");const input=document.querySelector("#access");const status=document.querySelector("#status");const list=document.querySelector("#messages");let code="";
function text(tag,value){const node=document.createElement(tag);node.textContent=value;return node}
form.addEventListener("submit",async event=>{event.preventDefault();code=input.value;input.value="";await loadMessages()});
async function loadMessages(){list.replaceChildren();status.textContent="Checking the local inbox…";try{const response=await fetch("/api/messages",{headers:{Authorization:"Bearer "+code},cache:"no-store",credentials:"omit"});if(!response.ok)throw new Error("The access code was rejected or the local inbox is unavailable.");const payload=await response.json();if(!Array.isArray(payload.messages))throw new Error("The local inbox response was invalid.");status.textContent=payload.messages.length?"Test messages are available.":"No test messages have arrived yet.";for(const message of payload.messages){const card=document.createElement("article");const heading=text("h2",message.subject);const recipient=text("p","To: "+message.to);const date=text("small",message.receivedAt);card.append(heading,recipient,date);const action=document.createElement("form");action.method="post";action.action="/open/"+encodeURIComponent(message.id);action.target="_blank";const secret=document.createElement("input");secret.type="hidden";secret.name="capability";secret.value=code;const button=text("button","Open local account link");button.type="submit";action.append(secret,button);card.append(action);list.append(card)}}catch(error){status.textContent=error.message;list.replaceChildren()}}
`;

function isLoopbackRequest(request) {
  return request.socket.remoteAddress === "127.0.0.1" || request.socket.remoteAddress === "::ffff:127.0.0.1";
}

function send(response, status, body, contentType = "text/plain; charset=utf-8", headers = {}) {
  response.writeHead(status, {
    "Cache-Control": "no-store",
    "Content-Length": Buffer.byteLength(body),
    "Content-Type": contentType,
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
    "Cross-Origin-Resource-Policy": "same-origin",
    "Content-Security-Policy": LOCAL_MAILBOX_CONTENT_SECURITY_POLICY,
    ...headers
  });
  response.end(body);
}

async function readCapability(request) {
  let body = "";
  for await (const chunk of request) {
    body += chunk.toString("utf8");
    if (Buffer.byteLength(body) > 1024) return null;
  }
  const values = new URLSearchParams(body);
  return values.get("capability");
}

export function createMailboxRequestHandler({
  capability, outbox, port = ACCOUNT_BROWSER_MAIL_PORT,
  apiOrigin = ACCOUNT_BROWSER_API_ORIGIN, previewOrigin = ACCOUNT_BROWSER_PREVIEW_ORIGIN
}) {
  const contentSecurityPolicy = buildLocalMailboxContentSecurityPolicy(apiOrigin, previewOrigin);
  const sendMailbox = (response, status, body, contentType, headers = {}) => send(
    response, status, body, contentType,
    { ...headers, "Content-Security-Policy": contentSecurityPolicy }
  );
  return async (request, response) => {
    if (!isLoopbackRequest(request) || request.headers.host !== `${ACCOUNT_BROWSER_MAIL_HOST}:${port}`) {
      sendMailbox(response, 403, "Forbidden\n");
      return;
    }
    const requestPath = (request.url || "").split("?", 1)[0];
    if (request.method === "GET" && requestPath === "/") {
      sendMailbox(response, 200, MAILBOX_HTML, "text/html; charset=utf-8");
      return;
    }
    if (request.method === "GET" && requestPath === "/mailbox.mjs") {
      sendMailbox(response, 200, LOCAL_MAILBOX_SCRIPT, "text/javascript; charset=utf-8");
      return;
    }
    if (request.method === "GET" && requestPath === "/api/messages") {
      if (!sameCapability(request.headers.authorization?.replace(/^Bearer\s+/iu, ""), capability)) {
        sendMailbox(response, 401, JSON.stringify({ error: "Mailbox access was not verified." }), "application/json; charset=utf-8");
        return;
      }
      const messages = outbox.map(({ id, to, subject, receivedAt }) => ({ id, to, subject, receivedAt }));
      sendMailbox(response, 200, JSON.stringify({ messages }), "application/json; charset=utf-8");
      return;
    }
    const openPath = /^\/open(?:\/[^/]*)?$/iu.test(requestPath);
    if (openPath && request.method !== "POST") {
      response.setHeader("Allow", "POST");
      sendMailbox(response, 405, "Open the account action using its button in the local mailbox.\n");
      return;
    }
    const openMatch = request.method === "POST" && /^\/open\/([0-9a-f-]{36})$/iu.exec(requestPath);
    if (openMatch) {
      if (request.headers["content-type"] !== "application/x-www-form-urlencoded") {
        sendMailbox(response, 415, "Unsupported local mailbox request.\n");
        return;
      }
      const submittedCapability = await readCapability(request);
      const message = outbox.find((entry) => entry.id === openMatch[1]);
      const actionUrl = message ? extractLocalAccountActionUrl(message.text, apiOrigin) : null;
      if (!sameCapability(submittedCapability, capability) || !message || !actionUrl) {
        sendMailbox(response, 404, "Local message action unavailable.\n");
        return;
      }
      response.writeHead(303, {
        "Cache-Control": "no-store",
        "Location": actionUrl,
        "Referrer-Policy": "no-referrer",
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": contentSecurityPolicy
      });
      response.end();
      return;
    }
    if (request.method === "POST" && requestPath.startsWith("/open/")) {
      sendMailbox(response, 404, "Local message action unavailable.\n");
      return;
    }
    if (request.method !== "GET" && request.method !== "HEAD" && request.method !== "POST") {
      response.setHeader("Allow", "GET, HEAD, POST");
      sendMailbox(response, 405, "Method not allowed\n");
      return;
    }
    sendMailbox(response, 404, "Not found\n");
  };
}

function listen(server, host, port) {
  return new Promise((resolveListen, reject) => {
    const onError = (error) => {
      server.off("listening", onListening);
      reject(error);
    };
    const onListening = () => {
      server.off("error", onError);
      resolveListen();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(port, host);
  });
}

function lifecycleError(stage, message, details = {}) {
  const error = new Error(message);
  error.lifecycleStage = stage;
  if (SAFE_API_FAILURE_CATEGORIES.has(details.failureCategory)) error.failureCategory = details.failureCategory;
  if (SAFE_API_FAILURE_CATEGORIES.has(details.cleanupFailureCategory)) error.cleanupFailureCategory = details.cleanupFailureCategory;
  if (SAFE_SHUTDOWN_STAGES.has(details.cleanupFailureStage)) error.cleanupFailureStage = details.cleanupFailureStage;
  if (SAFE_API_STARTUP_STAGES.has(details.apiStartupStage)) error.apiStartupStage = details.apiStartupStage;
  if (SAFE_PROCESS_ERROR_CODES.has(details.errorCode)) error.errorCode = details.errorCode;
  for (const name of ["workerCreated", "apiReadinessReached", "shutdownCompleted"]) {
    if (typeof details[name] === "boolean") error[name] = details[name];
  }
  if (Number.isSafeInteger(details.connectionCountAtCloseTimeout) && details.connectionCountAtCloseTimeout >= 0) {
    error.connectionCountAtCloseTimeout = details.connectionCountAtCloseTimeout;
  }
  if (Number.isSafeInteger(details.cleanupConnectionCountAtCloseTimeout) && details.cleanupConnectionCountAtCloseTimeout >= 0) {
    error.cleanupConnectionCountAtCloseTimeout = details.cleanupConnectionCountAtCloseTimeout;
  }
  return error;
}

const SAFE_SHUTDOWN_STAGES = new Set([
  "loopback-startup",
  "website-listen",
  "mailbox-listen",
  "api-startup",
  "interactive-session",
  "api-ipc-unavailable",
  "api-shutdown-request",
  "api-shutdown-acknowledgement",
  "api-process-exit",
  "website-close",
  "mailbox-close",
  "session-shutdown"
]);

const SAFE_API_FAILURE_CATEGORIES = new Set([
  "browser-session-failed", "local-listener-close-timeout", "local-listener-close-error",
  "unsafe-test-target", "api-process-start-failed", "api-worker-startup-failed", "api-startup-timeout",
  "browser-session-cancelled-before-ready",
  "api-module-resolution-failed", "api-module-evaluation-failed", "api-module-export-mismatch",
  "api-database-startup-query-failed", "api-server-listen-failed", "api-auth-initialization-failed",
  "api-ready-notification-failed", "api-worker-startup-cleanup-timeout",
  "resend-real-email-test-configuration-rejected", "resend-real-email-database-identity-failed",
  "api-worker-readiness-mismatch", "api-process-exited-before-ready", "api-process-error",
  "api-ipc-epipe", "api-ipc-send-failed", "api-ipc-send-timeout", "api-ipc-disconnected", "api-ipc-disconnected-before-ready",
  "api-shutdown-acknowledgement-failed", "graceful-shutdown-failed", "target-verification-failed",
  "migration-ledger-mismatch", "super-admin-profile-browser-start-failed",
  "super-admin-profile-environment-invalid", "super-admin-profile-trust-files-invalid",
  "super-admin-profile-test-database-connection-failed", "super-admin-profile-test-database-authentication-failed",
  "super-admin-profile-test-database-permission-denied", "super-admin-profile-test-database-query-failed",
  "super-admin-profile-database-name-mismatch", "super-admin-profile-session-role-mismatch",
  "super-admin-profile-effective-role-mismatch", "super-admin-profile-server-address-mismatch",
  "super-admin-profile-server-version-mismatch", "super-admin-profile-tls-not-active",
  "super-admin-profile-migration-count-mismatch", "super-admin-profile-migration-ledger-mismatch",
  "super-admin-profile-runtime-role-permissions-mismatch", "super-admin-profile-db-configuration-invalid",
  "super-admin-profile-db-query-not-allowed", "super-admin-profile-db-tls-unverified",
  "super-admin-profile-db-connection-failed", "super-admin-profile-db-authentication-failed",
  "super-admin-profile-db-permission-denied", "super-admin-profile-db-session-role-mismatch",
  "super-admin-profile-db-effective-role-mismatch", "super-admin-profile-db-role-attributes-mismatch",
  "super-admin-profile-db-function-execute-missing", "super-admin-profile-db-function-owner-isolation-failed",
  "super-admin-profile-db-prohibited-direct-privilege", "super-admin-profile-db-function-authorization-denied",
  "super-admin-profile-db-query-failed", "super-admin-profile-db-verification-failed",
  "super-admin-profile-api-module-resolution-failed", "super-admin-profile-api-module-evaluation-failed",
  "super-admin-profile-api-module-export-mismatch",
  "super-admin-profile-target-verification-failed", "super-admin-profile-api-module-load-failed",
  "super-admin-profile-api-listen-failed", "super-admin-profile-auth-initialization-failed",
  "super-admin-profile-ready-notification-failed",
  "singles-scoreboard-review-target-check-failed", "singles-scoreboard-synthetic-registration-failed",
  "singles-scoreboard-verification-mailbox-failed", "singles-scoreboard-email-verification-failed",
  "singles-scoreboard-synthetic-login-failed", "singles-scoreboard-league-creation-failed",
  "singles-scoreboard-synthetic-login-request-transport-failed",
  "singles-scoreboard-synthetic-login-http-auth-rejected-failed",
  "singles-scoreboard-synthetic-login-http-server-error-failed",
  "singles-scoreboard-synthetic-login-http-unexpected-status-failed",
  "singles-scoreboard-synthetic-login-response-invalid-failed",
  "singles-scoreboard-synthetic-login-session-cookie-missing-failed",
  "singles-scoreboard-synthetic-login-authenticated-user-id-invalid-failed",
  "singles-scoreboard-synthetic-login-authenticated-user-email-mismatch-failed",
  "singles-scoreboard-synthetic-login-authenticated-user-not-verified-failed",
  "singles-scoreboard-synthetic-login-session-check-transport-failed",
  "singles-scoreboard-synthetic-login-session-check-http-auth-rejected-failed",
  "singles-scoreboard-synthetic-login-session-check-http-server-error-failed",
  "singles-scoreboard-synthetic-login-session-check-http-unexpected-status-failed",
  "singles-scoreboard-synthetic-login-session-check-response-invalid-failed",
  "singles-scoreboard-synthetic-login-session-check-identity-invalid-failed",
  "singles-scoreboard-league-join-failed", "singles-scoreboard-season-creation-failed",
  "singles-scoreboard-format-configuration-failed", "singles-scoreboard-singles-match-creation-failed",
  "singles-scoreboard-match-start-failed", "singles-scoreboard-frame-player-selection-failed",
  "singles-scoreboard-frame-result-recording-failed", "singles-scoreboard-saved-match-verification-failed"
]);

const SAFE_API_STARTUP_STAGES = new Set([
  "module-auth-factory", "module-profile-store", "module-server", "module-auth",
  "module-export-validation", "database-target-query", "api-listen",
  "auth-initialization", "ready-notification", "worker-spawn", "worker-readiness"
]);

const SAFE_PROCESS_ERROR_CODES = new Set([
  "ENOENT", "EACCES", "EPERM", "EINVAL", "ENOTDIR", "EISDIR", "EMFILE", "ENFILE", "UNKNOWN",
  "ERR_INVALID_ARG_TYPE", "ERR_INVALID_ARG_VALUE", "ERR_OUT_OF_RANGE"
]);

function safeApiFailureCategory(value, fallback = "api-worker-startup-failed") {
  return SAFE_API_FAILURE_CATEGORIES.has(value) ? value : fallback;
}

export function preserveLifecycleFailure(primaryError, cleanupError = null, finalStatus = {}) {
  const stage = SAFE_SHUTDOWN_STAGES.has(primaryError?.lifecycleStage)
    ? primaryError.lifecycleStage
    : "interactive-session";
  const cleanupFailureStage = SAFE_SHUTDOWN_STAGES.has(cleanupError?.lifecycleStage)
    ? cleanupError.lifecycleStage
    : cleanupError ? "api-process-exit" : null;
  return lifecycleError(stage,
    "The account browser session did not complete safely; preserve disposable resources unless shutdown is independently verified.", {
      failureCategory: safeApiFailureCategory(primaryError?.failureCategory, "browser-session-failed"),
      cleanupFailureStage,
      cleanupFailureCategory: cleanupError
        ? safeApiFailureCategory(cleanupError?.failureCategory, "graceful-shutdown-failed")
        : null,
      connectionCountAtCloseTimeout: primaryError?.connectionCountAtCloseTimeout,
      cleanupConnectionCountAtCloseTimeout: cleanupError?.cleanupConnectionCountAtCloseTimeout ?? cleanupError?.connectionCountAtCloseTimeout,
      apiStartupStage: primaryError?.apiStartupStage,
      errorCode: primaryError?.errorCode,
      workerCreated: typeof finalStatus.workerCreated === "boolean" ? finalStatus.workerCreated : primaryError?.workerCreated,
      apiReadinessReached: typeof finalStatus.apiReadinessReached === "boolean" ? finalStatus.apiReadinessReached : primaryError?.apiReadinessReached,
      shutdownCompleted: typeof finalStatus.shutdownCompleted === "boolean" ? finalStatus.shutdownCompleted : primaryError?.shutdownCompleted
    });
}

export function createAccountBrowserCommandQueue(input) {
  if (!input || typeof input.on !== "function" || typeof input.off !== "function") {
    throw new TypeError("The account-browser input stream is invalid.");
  }
  const lines = [];
  const waiters = [];
  let closed = false;
  const onLine = (line) => {
    const waiter = waiters.shift();
    if (waiter) waiter(line);
    else lines.push(line);
  };
  const onClose = () => {
    closed = true;
    while (waiters.length) waiters.shift()(null);
  };
  input.on("line", onLine);
  input.on("close", onClose);
  return {
    next() {
      if (lines.length) return Promise.resolve(lines.shift());
      if (closed) return Promise.resolve(null);
      return new Promise((resolveLine) => waiters.push(resolveLine));
    },
    async consumeThroughQuit() {
      let line;
      do { line = await this.next(); }
      while (line !== null && String(line).trim().toLowerCase() !== "q");
      return line !== null;
    },
    async nextQuit() {
      let line;
      do { line = await this.next(); }
      while (line !== null && String(line).trim().toLowerCase() !== "q");
      return line !== null;
    },
    close() {
      input.off("line", onLine);
      input.off("close", onClose);
      onClose();
    }
  };
}

export function createAccountBrowserEarlyQuitSignal(input) {
  if (!input || typeof input.on !== "function" || typeof input.off !== "function") {
    throw new TypeError("The account-browser startup input is invalid.");
  }
  let resolveQuit;
  let requested = false;
  const promise = new Promise((resolveQuitSignal) => { resolveQuit = resolveQuitSignal; });
  const onLine = (line) => {
    if (String(line).trim().toLowerCase() !== "q" || requested) return;
    requested = true;
    resolveQuit();
  };
  input.on("line", onLine);
  return {
    promise,
    requested: () => requested,
    cancel: () => input.off("line", onLine)
  };
}

export async function raceAccountBrowserStartupWithQuit(startupPromise, earlyQuitPromise) {
  const startup = Promise.resolve(startupPromise).then(
    (value) => ({ ok: true, value }),
    (error) => ({ ok: false, error })
  );
  const first = await Promise.race([
    startup.then((outcome) => ({ kind: "startup", outcome })),
    Promise.resolve(earlyQuitPromise).then(() => ({ kind: "quit" }))
  ]);
  if (first.kind === "quit") return { kind: "quit", outcome: await startup };
  return { kind: "startup", outcome: first.outcome };
}

const serverCloseOperations = new WeakMap();

function waitForServerClose(server, operation, stage, timeoutMs) {
  if (operation.state === "closed") return Promise.resolve();
  if (operation.state === "failed") return Promise.reject(operation.error);
  return new Promise((resolve, reject) => {
    let settled = false;
    let diagnosticsTimer = null;
    const finish = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (diagnosticsTimer) clearTimeout(diagnosticsTimer);
      if (error) reject(error);
      else resolve();
    };
    const timer = setTimeout(() => {
      const reportTimeout = (connectionCount) => {
        if (operation.state === "closed") return finish();
        if (operation.state === "failed") return finish(operation.error);
        finish(lifecycleError(stage,
          "A local loopback service did not close before its bounded shutdown deadline.", {
            failureCategory: "local-listener-close-timeout",
            connectionCountAtCloseTimeout: connectionCount
          }));
      };
      if (typeof server.getConnections !== "function") return reportTimeout();
      diagnosticsTimer = setTimeout(() => reportTimeout(), 250);
      try {
        server.getConnections((error, count) => {
          if (error || !Number.isSafeInteger(count) || count < 0) reportTimeout();
          else reportTimeout(count);
        });
      } catch {
        reportTimeout();
      }
    }, timeoutMs);
    operation.promise.then(
      () => finish(),
      () => finish(operation.error || lifecycleError(stage, "A local loopback service reported a shutdown error.", {
        failureCategory: "local-listener-close-error"
      }))
    );
  });
}

export function closeServer(server, stage, timeoutMs = 15_000) {
  if (!server) return Promise.resolve();
  const existing = serverCloseOperations.get(server);
  if (existing) return waitForServerClose(server, existing, stage, timeoutMs);
  if (!server.listening) return Promise.resolve();

  const operation = { state: "closing", error: null, promise: null };
  operation.promise = new Promise((resolve, reject) => {
    let callbackSettled = false;
    const finish = (error) => {
      if (callbackSettled) return;
      callbackSettled = true;
      if (error) {
        operation.state = "failed";
        operation.error = lifecycleError(stage, "A local loopback service reported a shutdown error.", {
          failureCategory: "local-listener-close-error"
        });
        reject(operation.error);
      } else {
        operation.state = "closed";
        resolve();
      }
    };
    try {
      server.close(finish);
      server.closeIdleConnections?.();
    } catch {
      finish(new Error("local listener close failed"));
    }
  });
  operation.promise.catch(() => {});
  serverCloseOperations.set(server, operation);
  return waitForServerClose(server, operation, stage, timeoutMs);
}

export function createAccountBrowserShutdownRequest({ api, closeInput }) {
  if (!api || typeof api.hasUnexpectedExit !== "function" || typeof api.hasProcess !== "function" ||
      typeof api.stop !== "function" || typeof closeInput !== "function") {
    throw new TypeError("The account browser shutdown controls are invalid.");
  }
  let inFlight = null;
  return async function requestShutdown() {
    if (inFlight) return inFlight;
    inFlight = (async () => {
      if (!api.hasUnexpectedExit() && api.hasProcess()) {
        try {
          await api.stop();
        } catch (error) {
          const stage = SAFE_SHUTDOWN_STAGES.has(error?.lifecycleStage)
            ? error.lifecycleStage
            : "api-process-exit";
          return { closed: false, failedStage: stage };
        }
      }
      if (api.hasProcess()) return { closed: false, failedStage: "api-process-exit" };
      closeInput();
      return { closed: true };
    })();
    try {
      return await inFlight;
    } finally {
      inFlight = null;
    }
  };
}

export function scheduleAccountBrowserSessionShutdown({
  stdout,
  requestShutdown,
  setTimeoutImpl = setTimeout,
  clearTimeoutImpl = clearTimeout
}) {
  if (!stdout || typeof stdout.write !== "function" || typeof requestShutdown !== "function" ||
      typeof setTimeoutImpl !== "function" || typeof clearTimeoutImpl !== "function") {
    throw new TypeError("The account browser session shutdown controls are invalid.");
  }
  const timer = setTimeoutImpl(async () => {
    stdout.write("The 50-minute session limit has been reached. Beginning automatic graceful shutdown before the 59-minute harness deadline.\n");
    try {
      const result = await requestShutdown();
      if (result?.closed) {
        stdout.write("Automatic API shutdown was acknowledged and the API process exited. The controller is closing the website and mailbox; keep this console open until the harness confirms PostgreSQL cleanup.\n");
      } else {
        const stage = SAFE_SHUTDOWN_STAGES.has(result?.failedStage) ? result.failedStage : "session-shutdown";
        stdout.write(`Automatic shutdown is unverified at ${stage}. No process was force-stopped and database resources remain preserved unless all later checks pass. Keep this console open and retry Q.\n`);
      }
    } catch {
      stdout.write("Automatic graceful shutdown did not complete at session-shutdown. No process was force-stopped; keep this console open and retry Q.\n");
    }
  }, ACCOUNT_BROWSER_AUTO_SHUTDOWN_MS);
  return () => clearTimeoutImpl(timer);
}

export function createApiController(env, onEmail, onUnexpectedExit = () => {}, {
  profileEditorBrowser = false,
  registrationOnlyTest = false,
  realResendEmailTest = false,
  onDiagnostic = () => {},
  onEmailDeliveryDiagnostic = () => {},
  spawnImpl = spawn,
  apiEnvironmentBuilder,
  startupTimeoutMs = 15_000,
  shutdownAckTimeoutMs = ACCOUNT_BROWSER_API_SHUTDOWN_ACK_TIMEOUT_MS,
  processExitTimeoutMs = ACCOUNT_BROWSER_API_EXIT_TIMEOUT_MS,
  ipcSendTimeoutMs = ACCOUNT_BROWSER_API_IPC_SEND_TIMEOUT_MS
} = {}) {
  // In the real-email mode retain a private copy for the API worker only. The
  // parent controller clears its inherited environment copy once constructed.
  const controllerEnvironment = realResendEmailTest ? { ...env } : env;
  const accountBrowserPorts = getAccountBrowserServicePortConfig(controllerEnvironment) || {
    apiPort: ACCOUNT_BROWSER_API_PORT,
    previewPort: PREVIEW_PORT,
    mailboxPort: ACCOUNT_BROWSER_MAIL_PORT,
    isolated: false
  };
  const expectedApiOrigin = accountBrowserApiOrigin(accountBrowserPorts.apiPort);
  let child = null;
  let ready = false;
  let exitDetails = null;
  let shutdownRequested = false;
  let shutdownAcknowledged = false;
  let unexpectedExit = false;
  let ipcFailureCategory = null;
  let workerFailureCategory = null;
  let workerFailureStage = null;
  let workerFailureErrorCode = null;
  let workerWasCreated = false;
  let apiReadinessReached = false;
  let apiWorkerShutdownCompleted = true;
  let stopInFlight = null;
  let shutdownSendAttempted = false;
  const waiters = [];
  const queued = [];
  let resolveExit;
  let exitPromise = Promise.resolve(null);

  const takeMessage = (predicate, timeoutMs = startupTimeoutMs, timeoutCategory = "api-startup-timeout") => {
    const index = queued.findIndex(predicate);
    if (index >= 0) return Promise.resolve(queued.splice(index, 1)[0]);
    let cancelWaiter = () => {};
    const pending = new Promise((resolveMessage, reject) => {
      let timer;
      const waiter = {
        predicate,
        resolve(message) { clearTimeout(timer); resolveMessage(message); },
        reject(error) { clearTimeout(timer); reject(error); }
      };
      timer = setTimeout(() => {
        const indexToRemove = waiters.indexOf(waiter);
        if (indexToRemove >= 0) waiters.splice(indexToRemove, 1);
        waiter.reject(lifecycleError("api-startup", "The local API process did not respond before the bounded wait expired.", {
          failureCategory: timeoutCategory
        }));
      }, timeoutMs);
      cancelWaiter = () => {
        clearTimeout(timer);
        const indexToRemove = waiters.indexOf(waiter);
        if (indexToRemove >= 0) waiters.splice(indexToRemove, 1);
      };
      waiters.push(waiter);
    });
    Object.defineProperty(pending, "cancel", { value: () => cancelWaiter() });
    return pending;
  };

  const settleWaiters = (message) => {
    const index = waiters.findIndex((waiter) => waiter.predicate(message));
    if (index < 0) queued.push(message);
    else waiters.splice(index, 1)[0].resolve(message);
  };

  const rejectWaiters = (error) => {
    for (const waiter of waiters.splice(0)) waiter.reject(error);
  };

  const waitForProcessExit = async (stage, category) => {
    if (exitDetails) return exitDetails;
    let timer;
    try {
      return await Promise.race([
        exitPromise,
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(lifecycleError(stage,
            "The local API process did not exit within the bounded wait; its resources must be preserved.", {
              failureCategory: category
            })), processExitTimeoutMs);
        })
      ]);
    } finally {
      clearTimeout(timer);
    }
  };

  const sendIpc = (processRef, message, stage) => new Promise((resolveSend, rejectSend) => {
    if (!processRef?.connected) {
      rejectSend(lifecycleError("api-ipc-unavailable", "The local API IPC channel is disconnected.", {
        failureCategory: ipcFailureCategory || "api-ipc-disconnected"
      }));
      return;
    }
    let settled = false;
    const finish = (error, category = null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (!error) { resolveSend(); return; }
      ipcFailureCategory = category;
      rejectSend(lifecycleError(stage, "The local API IPC message could not be delivered.", {
        failureCategory: category
      }));
    };
    const timer = setTimeout(() => finish(new Error("IPC send timed out"), "api-ipc-send-timeout"), ipcSendTimeoutMs);
    try {
      processRef.send(message, (error) => {
        finish(error, error ? error.code === "EPIPE" ? "api-ipc-epipe" : "api-ipc-send-failed" : null);
      });
    } catch (error) {
      const category = error?.code === "EPIPE" ? "api-ipc-epipe" : "api-ipc-send-failed";
      finish(error, category);
    }
  });

  async function start() {
    if (child) throw new Error("The local API process is already running.");
    if (registrationOnlyTest && !profileEditorBrowser) {
      throw new Error("Registration-only integration requires the guarded Super Admin disposable worker.");
    }
    exitDetails = null;
    shutdownRequested = false;
    shutdownAcknowledged = false;
    unexpectedExit = false;
    ipcFailureCategory = null;
    workerFailureCategory = null;
    workerFailureStage = null;
    workerFailureErrorCode = null;
    workerWasCreated = false;
    apiReadinessReached = false;
    apiWorkerShutdownCompleted = true;
    shutdownSendAttempted = false;
    queued.length = 0;
    exitPromise = new Promise((resolveExitMessage) => { resolveExit = resolveExitMessage; });
    const workerPath = profileEditorBrowser ? PROFILE_BROWSER_API_WORKER : API_WORKER;
    const childEnvironment = apiEnvironmentBuilder
      ? apiEnvironmentBuilder(controllerEnvironment)
      : profileEditorBrowser
        ? buildSuperAdminProfileBrowserApiEnvironment(controllerEnvironment, { registrationOnly: registrationOnlyTest })
        : buildAccountBrowserApiEnvironment(controllerEnvironment, { realResendEmailTest });
    try {
      const workerArguments = [workerPath];
      if (profileEditorBrowser && registrationOnlyTest) workerArguments.push("--registration-only");
      child = spawnImpl(process.execPath, workerArguments, {
        cwd: API_DIRECTORY,
        env: childEnvironment,
        stdio: ["ignore", "ignore", "ignore", "ipc"],
        windowsHide: true
      });
      workerWasCreated = Number.isSafeInteger(child?.pid) && child.pid > 0;
      apiWorkerShutdownCompleted = !workerWasCreated;
    } catch (spawnError) {
      workerFailureCategory = "api-process-start-failed";
      workerFailureStage = "worker-spawn";
      workerFailureErrorCode = SAFE_PROCESS_ERROR_CODES.has(spawnError?.code) ? spawnError.code : null;
      throw lifecycleError("api-startup", "The local API worker could not be created.", {
        failureCategory: workerFailureCategory,
        apiStartupStage: workerFailureStage,
        errorCode: workerFailureErrorCode,
        workerCreated: false,
        apiReadinessReached: false,
        shutdownCompleted: false
      });
    } finally {
      if (realResendEmailTest) {
        // spawn copies the explicitly constructed environment to the child.
        // Drop the redundant object copy in the controller immediately.
        for (const name of [
          "RESEND_API_KEY", "CONTACT_FROM_EMAIL", "RESEND_TEST_RECIPIENT", "RESEND_TEST_RECIPIENT_CONFIRMATION", "RESEND_SENDER_DOMAIN",
          "BREAKDISH_RESEND_REAL_EMAIL_TEST", "BREAKDISH_RESEND_DATABASE_TARGET_VERIFIED",
          "BREAKDISH_RESEND_DOMAIN_VERIFIED_CONFIRMED", "BREAKDISH_RESEND_SENDING_SCOPE_CONFIRMED",
          "BREAKDISH_RESEND_RECIPIENT_AUTHORIZED", "BREAKDISH_RESEND_TEST_KEY_CONFIRMED"
        ]) delete childEnvironment[name];
      }
    }
    const processRef = child;
    child.on("message", (message) => {
      if (message?.type === "email-diagnostic") {
        if (!realResendEmailTest) return;
        const diagnostic = sanitizeResendDeliveryDiagnostic(
          message.operation, message.category, message.providerStatusCode
        );
        if (diagnostic) {
          try { onEmailDeliveryDiagnostic(diagnostic); } catch { /* Diagnostics must not disrupt lifecycle handling. */ }
        }
        return;
      }
      if (message?.type === "diagnostic" && GUARDED_REGISTRATION_DIAGNOSTICS.has(message.category)) {
        try { onDiagnostic(message.category); } catch { /* Diagnostics must not disrupt lifecycle handling. */ }
        return;
      }
      if (message?.type === "test-email" && typeof message.to === "string" &&
          typeof message.subject === "string" && typeof message.text === "string" && message.text.length <= 16_384) {
        onEmail({ id: randomUUID(), to: message.to, subject: message.subject, text: message.text, receivedAt: new Date().toISOString() });
        return;
      }
      if (message?.type === "stopped" && shutdownRequested) shutdownAcknowledged = true;
      if (message?.type === "failed") {
        workerFailureCategory = safeApiFailureCategory(message.category);
        workerFailureStage = SAFE_API_STARTUP_STAGES.has(message.startupStage) ? message.startupStage : null;
        workerFailureErrorCode = SAFE_PROCESS_ERROR_CODES.has(message.errorCode) ? message.errorCode : null;
        message = {
          type: "failed",
          category: workerFailureCategory,
          ...(workerFailureStage ? { startupStage: workerFailureStage } : {}),
          ...(workerFailureErrorCode ? { errorCode: workerFailureErrorCode } : {})
        };
      }
      settleWaiters(message);
    });
    child.on("error", (error) => {
      ipcFailureCategory = error?.code === "EPIPE" ? "api-ipc-epipe" : "api-process-error";
      const errorCode = SAFE_PROCESS_ERROR_CODES.has(error?.code) ? error.code : null;
      if (!ready) {
        if (!workerWasCreated) {
          workerFailureCategory = "api-process-start-failed";
          workerFailureStage = "worker-spawn";
          workerFailureErrorCode = errorCode;
          settleWaiters({ type: "failed", category: workerFailureCategory, startupStage: workerFailureStage, ...(errorCode ? { errorCode } : {}) });
        } else {
          settleWaiters({ type: "failed", category: ipcFailureCategory, startupStage: "worker-readiness", ...(errorCode ? { errorCode } : {}) });
        }
      } else {
        settleWaiters({ type: "failed", category: ipcFailureCategory });
        rejectWaiters(lifecycleError("api-ipc-unavailable", "The local API IPC channel reported an error.", {
          failureCategory: ipcFailureCategory, errorCode,
          workerCreated: workerWasCreated, apiReadinessReached, shutdownCompleted: false
        }));
      }
    });
    child.on("disconnect", () => {
      const category = workerFailureCategory || ipcFailureCategory ||
        (ready ? "api-ipc-disconnected" : "api-ipc-disconnected-before-ready");
      if (!ready) settleWaiters({ type: "failed", category });
      rejectWaiters(lifecycleError("api-ipc-unavailable", "The local API IPC channel closed before the pending operation completed.", {
        failureCategory: category
      }));
    });
    child.once("exit", (code, signal) => {
      exitDetails = { code, signal };
      apiWorkerShutdownCompleted = true;
      if (!isExpectedAccountApiExit({ shutdownRequested, shutdownAcknowledged, code, signal })) {
        unexpectedExit = true;
        // A pre-ready worker failure is reported by start()/the outer catch.
        // The controller's input reader is already active, so an early Q is
        // captured without presenting startup as an interactive-ready session.
        if (ready && !workerFailureCategory) onUnexpectedExit();
      }
      resolveExit(exitDetails);
      if (!ready) settleWaiters({ type: "failed", category: workerFailureCategory || ipcFailureCategory || "api-process-exited-before-ready" });
      rejectWaiters(lifecycleError("api-process-exit", "The local API process exited before completing its action.", {
        failureCategory: workerFailureCategory || ipcFailureCategory || "api-process-exited-before-ready"
      }));
      if (child === processRef) child = null;
      ready = false;
    });
    let message;
    try {
      message = await takeMessage((candidate) => candidate?.type === "ready" || candidate?.type === "failed", startupTimeoutMs);
    } catch (error) {
      throw lifecycleError("api-startup", "The local API worker did not complete startup before its bounded readiness wait.", {
        failureCategory: safeApiFailureCategory(error?.failureCategory, "api-startup-timeout"),
        apiStartupStage: "worker-readiness",
        errorCode: workerFailureErrorCode,
        workerCreated: workerWasCreated,
        apiReadinessReached,
        shutdownCompleted: false
      });
    }
    if (message.type !== "ready" || message.processId !== processRef.pid ||
        message.endpoint !== expectedApiOrigin) {
      const category = message.type === "failed"
        ? safeApiFailureCategory(message.category)
        : "api-worker-readiness-mismatch";
      throw lifecycleError("api-startup", "The local API worker did not complete its verified startup handshake.", {
        failureCategory: category,
        apiStartupStage: message.startupStage || workerFailureStage || "worker-readiness",
        errorCode: message.errorCode || workerFailureErrorCode,
        workerCreated: workerWasCreated,
        apiReadinessReached: false,
        shutdownCompleted: false
      });
    }
    ready = true;
    apiReadinessReached = true;
    return message;
  }

  async function stop() {
    if (stopInFlight) return stopInFlight;
    const current = child;
    if (!current) return exitDetails;
    stopInFlight = (async () => {
      if (!current.pid) return exitDetails;
      if (exitDetails || current.exitCode !== null || current.signalCode !== null) {
        return exitDetails ?? await waitForProcessExit("api-process-exit", "api-process-exited-before-ready");
      }
      if (workerFailureCategory && !ready) {
        // A failed-startup worker is already closing its own listener/pool and
        // will disconnect when that cleanup finishes. Do not race it with a
        // second shutdown IPC request; wait for its bounded process exit and
        // let the PowerShell parent independently verify listeners/DB identity.
        return await waitForProcessExit("api-process-exit", "api-worker-startup-cleanup-timeout");
      }
      if (!ready) {
        // Do not send shutdown IPC to a worker until its private readiness
        // handshake proves the expected PID and loopback endpoint. If startup
        // never becomes verifiable, preserve the process and let the owner
        // retry Q after this bounded wait; never force-terminate it.
        let startupMessage;
        try {
          startupMessage = await takeMessage(
            (message) => message?.type === "ready" || message?.type === "failed",
            startupTimeoutMs,
            "api-startup-timeout"
          );
        } catch {
          throw lifecycleError("api-process-exit", "The API worker did not reach a verifiable state; preserve it and retry Q after the bounded diagnostic.", {
            failureCategory: "api-startup-timeout",
            apiStartupStage: "worker-readiness",
            errorCode: workerFailureErrorCode,
            workerCreated: workerWasCreated,
            apiReadinessReached: false,
            shutdownCompleted: false
          });
        }
        if (startupMessage?.type === "failed") {
          workerFailureCategory = safeApiFailureCategory(startupMessage.category);
          workerFailureStage = SAFE_API_STARTUP_STAGES.has(startupMessage.startupStage) ? startupMessage.startupStage : null;
          workerFailureErrorCode = SAFE_PROCESS_ERROR_CODES.has(startupMessage.errorCode) ? startupMessage.errorCode : workerFailureErrorCode;
          return await waitForProcessExit("api-process-exit", "api-worker-startup-cleanup-timeout");
        }
        if (startupMessage?.type !== "ready" || startupMessage.processId !== current.pid ||
            startupMessage.endpoint !== expectedApiOrigin) {
          throw lifecycleError("api-startup", "The API worker did not provide a verifiable shutdown handshake.", {
            failureCategory: "api-worker-readiness-mismatch",
            apiStartupStage: "worker-readiness",
            workerCreated: workerWasCreated,
            apiReadinessReached: false,
            shutdownCompleted: false
          });
        }
        ready = true;
        apiReadinessReached = true;
      }
      if (!current.connected) {
        await waitForProcessExit("api-process-exit", ipcFailureCategory || "api-ipc-disconnected");
        throw lifecycleError("api-ipc-unavailable", "The API exited without an acknowledged shutdown over its disconnected IPC channel.", {
          failureCategory: ipcFailureCategory || workerFailureCategory || "api-ipc-disconnected"
        });
      }

      if (shutdownSendAttempted) {
        throw lifecycleError("api-shutdown-request", "A graceful shutdown message was already attempted; the controller will not send a duplicate over an uncertain IPC channel.", {
          failureCategory: ipcFailureCategory || "api-ipc-send-failed"
        });
      }
      const stoppedPromise = takeMessage(
        (message) => message?.type === "stopped" || message?.type === "failed",
        shutdownAckTimeoutMs,
        "api-shutdown-acknowledgement-failed"
      );
      shutdownSendAttempted = true;
      shutdownRequested = true;
      try {
        await sendIpc(current, { type: "shutdown" }, "api-shutdown-request");
      } catch (error) {
        // Attach a rejection handler immediately so a later child exit or timeout
        // cannot turn an IPC send failure into an unhandled promise rejection.
        void stoppedPromise.catch(() => {});
        stoppedPromise.cancel?.();
        if (!current.connected) {
          await waitForProcessExit("api-process-exit", error.failureCategory || "api-ipc-disconnected").catch(() => {});
        }
        throw error;
      }

      let stopped;
      try { stopped = await stoppedPromise; } catch (error) {
        throw lifecycleError("api-shutdown-acknowledgement", "The local API did not acknowledge graceful shutdown before the bounded wait expired.", {
          failureCategory: error?.failureCategory || "api-shutdown-acknowledgement-failed"
        });
      }
      if (stopped.type !== "stopped") {
        throw lifecycleError("api-shutdown-acknowledgement", "The local API did not acknowledge graceful shutdown.", {
          failureCategory: safeApiFailureCategory(stopped.category, "graceful-shutdown-failed")
        });
      }
      const exit = await waitForProcessExit("api-process-exit", "api-process-exited-before-ready");
      if (exit?.code !== 0 || exit.signal !== null) {
        throw lifecycleError("api-process-exit", "The local API process exit could not be verified as clean.", {
          failureCategory: "graceful-shutdown-failed"
        });
      }
      apiWorkerShutdownCompleted = true;
      return exit;
    })();
    try {
      return await stopInFlight;
    } finally {
      stopInFlight = null;
    }
  }

  async function restart() {
    if (unexpectedExit) throw new Error("The local API process exited unexpectedly; this session cannot count as a verified restart.");
    if (child) await stop();
    const result = await start();
    return result;
  }

  async function runFixtureCommand(type, email) {
    if (!profileEditorBrowser || !isSyntheticProfileBrowserEmail(email) || !child?.connected) {
      throw new Error("Synthetic profile fixture command rejected.");
    }
    const requestId = randomUUID();
    const resultPromise = takeMessage(
      (message) => message?.type === "fixture-result" && message.requestId === requestId,
      10_000
    );
    try {
      await sendIpc(child, { type, email, requestId }, "api-ipc-unavailable");
    } catch (error) {
      void resultPromise.catch(() => {});
      resultPromise.cancel?.();
      throw error;
    }
    const result = await resultPromise;
    if (!result.ok) throw new Error("Synthetic profile fixture command did not pass its guarded checks.");
    return result;
  }

  return {
    start, stop, restart, runFixtureCommand,
    isRunning: () => ready,
    hasProcess: () => Boolean(child?.pid && child.exitCode === null && child.signalCode === null),
    hasUnexpectedExit: () => unexpectedExit,
    getProcessId: () => child?.pid ?? null,
    workerWasCreated: () => workerWasCreated,
    apiReadinessReached: () => apiReadinessReached,
    workerShutdownCompleted: () => apiWorkerShutdownCompleted
  };
}

export async function startLocalAccountBrowserAcceptance({
  env = process.env, stdin = process.stdin, stdout = process.stdout, mode = "account"
} = {}) {
  const profileEditorBrowser = mode === "super-admin-profile-editor";
  const singlesScoreboardVisualReview = mode === "singles-scoreboard-visual-review";
  const realResendEmailTest = mode === "resend-real-email-test";
  if (profileEditorBrowser ? !isSafeSuperAdminProfileBrowserEnvironment(env) :
      (singlesScoreboardVisualReview
        ? !isSafeSinglesScoreboardVisualReviewTarget(env)
        : realResendEmailTest
          ? !isSafeAccountBrowserEnvironment(env, { realResendEmailTest: true })
          : mode !== "account" || !isSafeAccountBrowserEnvironment(env))) {
    throw new Error("The selected guarded disposable browser target is not verified.");
  }
  if (!stdin.isTTY || !stdout.isTTY) throw new Error("The browser acceptance session requires the owner's interactive PowerShell console.");
  const browserPorts = getAccountBrowserServicePortConfig(env);
  if (!browserPorts) throw new Error("The selected guarded browser port configuration is invalid.");
  const mailboxPort = browserPorts.mailboxPort;
  const accountOrigin = accountBrowserApiOrigin(browserPorts.apiPort);
  const previewOrigin = `http://127.0.0.1:${browserPorts.previewPort}`;
  const portAvailability = browserPorts.isolated
    ? await areIsolatedAccountBrowserPortsAvailable(browserPorts)
    : await areAccountBrowserPortsAvailable(mailboxPort);
  if (!portAvailability) {
    throw new Error("A selected loopback service port is no longer available; no existing listener was changed.");
  }

  const outbox = [];
  const capability = randomBytes(32).toString("base64url");
  const previewServer = createServer(createPreviewRequestHandler(undefined, {
    offline: true,
    port: browserPorts.previewPort,
    apiOrigin: accountOrigin,
    guardedAccountBrowser: browserPorts.isolated,
    guardedSuperAdminProfileBrowser: profileEditorBrowser
  }));
  const mailboxServer = createServer(createMailboxRequestHandler({
    capability, outbox, port: mailboxPort, apiOrigin: accountOrigin, previewOrigin
  }));
  const api = createApiController(env, (message) => {
    if (outbox.length >= 100) outbox.shift();
    outbox.push(message);
  }, () => stdout.write("The API exited unexpectedly. This acceptance session cannot pass; enter Q to close the local services and let guarded cleanup run.\n"), {
    profileEditorBrowser,
    realResendEmailTest,
    onEmailDeliveryDiagnostic: (diagnostic) => {
      const status = diagnostic.providerStatusCode == null ? "" : `; providerStatusCode=${diagnostic.providerStatusCode}`;
      stdout.write(`Resend auth-email delivery failed: operation=${diagnostic.operation}; category=${diagnostic.category}${status}. The message/token was not logged.\n`);
    },
    onDiagnostic: (category) => {
      if (category === "local-test-mailbox-delivery-failed") {
        stdout.write("Guarded registration could not hand verification email to the local test mailbox. The disposable account may already exist unverified; do not retry the same address in this session.\n");
      } else if (category === "guarded-registration-database-permission-denied") {
        stdout.write("Guarded registration failed on a database permission check. Account state is unconfirmed; do not retry the same address in this session.\n");
      } else if (category === "guarded-registration-database-connection-failed") {
        stdout.write("Guarded registration failed while connecting to its disposable database. Account state is unconfirmed; do not retry the same address in this session.\n");
      } else if (category === "guarded-registration-database-authentication-failed") {
        stdout.write("Guarded registration failed database authentication. Account state is unconfirmed; do not retry the same address in this session.\n");
      } else if (category === "guarded-registration-database-query-failed") {
        stdout.write("Guarded registration failed during a database operation. Account state is unconfirmed; do not retry the same address in this session.\n");
      } else if (category === "guarded-registration-api-error" || category === "guarded-registration-api-5xx") {
        stdout.write("Guarded registration returned a server error without a safe database classification. Account state is unconfirmed; do not retry the same address in this session.\n");
      }
    }
  });
  const input = createInterface({ input: stdin, crlfDelay: Infinity });
  const commandQueue = createAccountBrowserCommandQueue(input);
  const earlyQuitSignal = createAccountBrowserEarlyQuitSignal(input);
  let apiClosed = false;
  const requestShutdown = createAccountBrowserShutdownRequest({
    api,
    closeInput: () => {
      apiClosed = true;
      input.close();
      commandQueue.close();
      earlyQuitSignal.cancel();
    }
  });
  if (realResendEmailTest && env === process.env) {
    // The controller keeps only the private copy held by createApiController;
    // remove credentials and owner configuration from its inherited process
    // environment before any loopback listener is opened.
    for (const name of [
      "RESEND_API_KEY", "CONTACT_FROM_EMAIL", "RESEND_TEST_RECIPIENT", "RESEND_TEST_RECIPIENT_CONFIRMATION", "RESEND_SENDER_DOMAIN",
      "BREAKDISH_RESEND_REAL_EMAIL_TEST", "BREAKDISH_RESEND_DATABASE_TARGET_VERIFIED",
      "BREAKDISH_RESEND_DOMAIN_VERIFIED_CONFIRMED", "BREAKDISH_RESEND_SENDING_SCOPE_CONFIRMED",
      "BREAKDISH_RESEND_RECIPIENT_AUTHORIZED", "BREAKDISH_RESEND_TEST_KEY_CONFIRMED"
    ]) delete process.env[name];
  }
  let previewListening = false;
  let mailboxListening = false;
  let apiStarted = false;
  let cancelTimeoutShutdown = () => {};
  let lifecycleStage = "loopback-startup";

  try {
    lifecycleStage = "website-listen";
    await listen(previewServer, PREVIEW_HOST, browserPorts.previewPort);
    previewListening = true;
    lifecycleStage = "mailbox-listen";
    await listen(mailboxServer, ACCOUNT_BROWSER_MAIL_HOST, mailboxPort);
    mailboxListening = true;
    lifecycleStage = "api-startup";
    const startupResult = await raceAccountBrowserStartupWithQuit(api.start(), earlyQuitSignal.promise);
    earlyQuitSignal.cancel();
    if (!startupResult.outcome.ok) throw startupResult.outcome.error;
    const apiReady = startupResult.outcome.value;
    apiStarted = true;
    if (startupResult.kind === "quit") {
      await commandQueue.consumeThroughQuit();
      stdout.write("Q was received before API readiness. The verified worker is stopping through its private graceful-shutdown handshake; no process will be force-stopped.\n");
      const result = await requestShutdown();
      if (!result.closed) {
        throw lifecycleError(result.failedStage || "api-process-exit", "The API shutdown could not be verified after early Q input.", {
          failureCategory: "graceful-shutdown-failed",
          apiStartupStage: "worker-readiness",
          workerCreated: api.workerWasCreated(),
          apiReadinessReached: api.apiReadinessReached(),
          shutdownCompleted: false
        });
      }
      throw lifecycleError("api-startup", "The owner requested shutdown before the browser session became ready.", {
        failureCategory: "browser-session-cancelled-before-ready",
        apiStartupStage: "worker-readiness",
        workerCreated: api.workerWasCreated(),
        apiReadinessReached: api.apiReadinessReached(),
        shutdownCompleted: false
      });
    }
    lifecycleStage = "interactive-session";
    stdout.write(profileEditorBrowser
      ? "\nBREAK DISH isolated Super Admin profile-editor browser environment is ready.\n"
      : realResendEmailTest
        ? "\nBREAK DISH guarded Resend real-email test is ready on the disposable local database. Only the authorized test inbox is allowed; contact email is disabled.\n"
      : "\nBREAK DISH isolated account browser environment is ready.\n");
    const serviceUrls = browserPorts.isolated
      ? getAccountBrowserUrlsForPorts(browserPorts)
      : getAccountBrowserServiceUrls(mailboxPort);
    stdout.write(`Website: ${serviceUrls.website}\n`);
    stdout.write(`API: ${serviceUrls.api}\n`);
    stdout.write(`Sign up: ${serviceUrls.website}signup.html\n`);
    stdout.write(`Log in: ${serviceUrls.website}login.html\n`);
    stdout.write(`Account: ${serviceUrls.website}account.html\n`);
    stdout.write(`Password recovery: ${serviceUrls.website}password-reset.html\n`);
    if (realResendEmailTest) {
      stdout.write("Email delivery: guarded Resend; up to five verification/password-reset messages to the explicitly authorized inbox. No recipient address or API key is displayed.\n");
      stdout.write("For verification navigation, use Chrome Network with Preserve log and report only request stage/method/status. Never copy URLs, query strings, headers, cookies, tokens or a HAR.\n");
    } else {
      stdout.write(`Local test mailbox: ${serviceUrls.mailbox}\n`);
      stdout.write(`Temporary mailbox access code (enter in the local mailbox; do not share): ${capability}\n`);
    }
    stdout.write(`API process ID for this run: ${apiReady.processId}. The database remains available if you choose R below.\n`);
    if (singlesScoreboardVisualReview) {
      lifecycleStage = "interactive-session";
      stdout.write("Creating two synthetic verified players and one saved Singles match through the local Better Auth and Match Engine APIs. No production account, match or service is used.\n");
      const fixture = await createSinglesScoreboardVisualReviewFixture({
        endpoint: apiReady.endpoint,
        outbox,
        fetchImpl: fetch
      });
      stdout.write("Saved match verified against the guarded disposable database through the authenticated Match Engine API.\n");
      stdout.write(`Match Centre URL (local only): ${fixture.url}\n`);
      stdout.write(`Saved disposable match ID: ${fixture.matchId}\n`);
      stdout.write(`Player 1: ${fixture.playerOne.displayName} — ${fixture.playerOne.email}\n`);
      stdout.write(`Player 2: ${fixture.playerTwo.displayName} — ${fixture.playerTwo.email}\n`);
      stdout.write(`Temporary password for either synthetic player (this session only): ${fixture.password}\n`);
      stdout.write(`Persisted frame score: ${fixture.frameScore.sideOne}–${fixture.frameScore.sideTwo}; saved frame events: ${fixture.frameEvents.join(", ")}.\n`);
      stdout.write("Use either synthetic player to sign in before checking scoring controls. Set-score panels, timer pause/reset and One-Visit Clearance recording are not enabled by this fixture.\n");
      stdout.write("The exact Match Centre URL is printed only after the authenticated saved-match response, participant permissions, match type and frame-only state have been verified.\n");
    }
    if (profileEditorBrowser) {
      stdout.write("Register four synthetic players only, using email addresses beginning bd-test- and ending @example.test: a Super Admin, an ordinary player, a Platform Admin and a separate target profile. Verify each through the local test mailbox.\n");
      stdout.write("After verification, enter S <bd-test-super-admin-1@example.test> to bootstrap the Super Admin fixture; P <bd-test-platform-admin-1@example.test> to assign a Platform Admin fixture; A <bd-test-target-1@example.test> to inspect sanitized audit evidence.\n");
      stdout.write("Fixture changes use the controller's private IPC channel and the verified disposable database. No fixture operation is exposed as an HTTP endpoint.\n");
    }
    stdout.write(realResendEmailTest
      ? "Enter Q then Enter to stop the services and return to verified disposable-database cleanup. API restart is disabled in real-email mode to preserve its five-message session limit.\n\n"
      : "Enter R then Enter to gracefully restart only the API; enter Q then Enter to stop services and return to verified disposable-database cleanup.\n\n");
    let restartInFlight = null;
    let shutdownInitiated = false;
    const requestSessionShutdown = async () => {
      shutdownInitiated = true;
      if (restartInFlight) await restartInFlight.catch(() => {});
      return requestShutdown();
    };
    cancelTimeoutShutdown = scheduleAccountBrowserSessionShutdown({
      stdout,
      requestShutdown: requestSessionShutdown
    });
    const interruptHandler = () => {
      stdout.write("Ctrl+C received. Requesting the same graceful shutdown as Q; no process will be force-stopped.\n");
      void requestSessionShutdown().then((result) => {
        if (!result.closed) stdout.write(`API shutdown could not be verified at ${result.failedStage}; the session remains open. Keep this console open and retry Q.\n`);
      }).catch(() => stdout.write("Graceful shutdown could not be verified at session-shutdown. The session remains open; keep this console open and retry Q.\n"));
    };
    process.on("SIGINT", interruptHandler);
    try {
      while (true) {
        const rawLine = await commandQueue.next();
        if (rawLine === null) break;
        const rawCommand = rawLine.trim();
        const command = rawCommand.toLowerCase();
        const fixtureMatch = profileEditorBrowser ? /^([spa])\s+(.+)$/iu.exec(rawCommand) : null;
        if (fixtureMatch) {
          const email = fixtureMatch[2].trim().toLowerCase();
          if (!isSyntheticProfileBrowserEmail(email)) {
            stdout.write("Use only a synthetic bd-test-…@example.test account. No fixture change was sent.\n");
            continue;
          }
          const fixtureType = fixtureMatch[1].toLowerCase() === "s" ? "fixture-bootstrap-super-admin" :
            fixtureMatch[1].toLowerCase() === "p" ? "fixture-grant-platform-admin" : "fixture-inspect-profile-audit";
          try {
            const result = await api.runFixtureCommand(fixtureType, email);
            if (fixtureType === "fixture-inspect-profile-audit") {
              stdout.write(`Sanitized audit check: events=${result.eventCount}; actorMatchesSuperAdmin=${result.actorMatches}; changedFields=${(result.changedFields || []).join(",") || "none"}.\n`);
            } else {
              stdout.write(fixtureType === "fixture-bootstrap-super-admin"
                ? "Synthetic Super Admin fixture bootstrapped; sign in as that verified test account.\n"
                : "Synthetic Platform Admin fixture assigned; verify that its session is denied Super Admin access.\n");
            }
          } catch {
            stdout.write("The requested synthetic fixture action was rejected or failed; no security check was bypassed.\n");
          }
          continue;
        }
        if (command === "r") {
          if (realResendEmailTest) {
            stdout.write("API restart is disabled in real-email mode to preserve the one-session message limit. Enter Q to close the local services safely.\n");
            continue;
          }
          if (shutdownInitiated) {
            stdout.write("Shutdown is already in progress or awaiting a safe retry. API restart is disabled for the remainder of this session.\n");
            continue;
          }
          const restartTask = api.restart();
          restartInFlight = restartTask;
          try {
            const restarted = await restartTask;
            stdout.write(`API restarted successfully as process ${restarted.processId}; the same disposable database and in-memory mailbox remain active.\n`);
          } catch {
            stdout.write("API restart did not complete safely. The database is still controlled by the guarded harness; no process was force-stopped. Retry R or enter Q to request shutdown.\n");
          } finally {
            if (restartInFlight === restartTask) restartInFlight = null;
          }
        } else if (command === "q") {
          const result = await requestSessionShutdown();
          if (!result.closed) {
            stdout.write(`API shutdown could not be verified at ${result.failedStage}. The session remains open; no force-stop was attempted. Wait and retry Q.\n`);
          }
        } else if (command) {
          stdout.write(profileEditorBrowser
            ? "Use S <synthetic email>, P <synthetic email>, A <synthetic email>, R to restart the API or Q to finish this local session.\n"
            : "Use R to restart the API or Q to finish this local acceptance session.\n");
        }
      }
    } finally {
      process.off("SIGINT", interruptHandler);
      input.close();
      commandQueue.close();
      earlyQuitSignal.cancel();
    }
    if (api.hasUnexpectedExit()) throw new Error("The API process exited unexpectedly during browser acceptance.");
    if (!apiClosed) throw new Error("The account acceptance console closed before API shutdown was verified.");
    lifecycleStage = "mailbox-close";
    await closeServer(mailboxServer, lifecycleStage);
    mailboxListening = false;
    lifecycleStage = "website-close";
    await closeServer(previewServer, lifecycleStage);
    previewListening = false;
    outbox.length = 0;
    stdout.write("Local website, mailbox, and API are closed. The guarded PowerShell harness will now stop and verify the disposable PostgreSQL instance.\n");
    return { success: true };
  } catch (error) {
    if (error?.lifecycleStage === "api-startup") {
      const category = safeApiFailureCategory(error.failureCategory);
      const startupStage = SAFE_API_STARTUP_STAGES.has(error.apiStartupStage)
        ? `; apiStartupStage=${error.apiStartupStage}`
        : "";
      const earlyQuit = earlyQuitSignal.requested() ? "; qReceivedBeforeReadiness=true" : "; qReceivedBeforeReadiness=false";
      stdout.write(`The API did not reach readiness (category=${category}${startupStage}${earlyQuit}). A Q entered during startup is captured; cleanup waits only for bounded, verified worker state and never force-stops a process.\n`);
    }
    let cleanupError = null;
    if (apiStarted || api.hasProcess()) {
      try {
        await api.stop();
        apiClosed = true;
      } catch (errorDuringCleanup) {
        cleanupError = errorDuringCleanup;
        while (api.hasProcess()) {
          const stage = SAFE_SHUTDOWN_STAGES.has(cleanupError?.lifecycleStage)
            ? cleanupError.lifecycleStage
            : "api-process-exit";
          stdout.write(`API shutdown remains unverified at ${stage}; its process and local dependencies are preserved. Enter Q to retry the bounded graceful check. No force-stop will be attempted.\n`);
          if (!await commandQueue.nextQuit()) break;
          try {
            await api.stop();
            apiClosed = true;
            cleanupError = null;
          } catch (retryError) {
            cleanupError = retryError;
          }
        }
      }
    }
    if (api.hasProcess()) {
      throw preserveLifecycleFailure(error, cleanupError, {
        workerCreated: api.workerWasCreated(),
        apiReadinessReached: api.apiReadinessReached(),
        shutdownCompleted: false
      });
    }
    if (mailboxListening) {
      try { await closeServer(mailboxServer, "mailbox-close"); mailboxListening = false; }
      catch (errorDuringCleanup) {
        cleanupError ??= errorDuringCleanup;
      }
    }
    if (previewListening) {
      try { await closeServer(previewServer, "website-close"); previewListening = false; }
      catch (errorDuringCleanup) {
        cleanupError ??= errorDuringCleanup;
      }
    }
    outbox.length = 0;
    const localShutdownComplete = !api.hasProcess() && !mailboxListening && !previewListening;
    if (localShutdownComplete) {
      input.close();
      commandQueue.close();
      earlyQuitSignal.cancel();
    }
    throw preserveLifecycleFailure(error, cleanupError, {
      workerCreated: api.workerWasCreated(),
      apiReadinessReached: api.apiReadinessReached(),
      shutdownCompleted: localShutdownComplete && api.workerShutdownCompleted()
    });
  } finally {
    cancelTimeoutShutdown();
    Buffer.from(capability, "utf8").fill(0);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url) &&
    process.argv[2] === "--select-isolated-account-browser-ports") {
  selectIsolatedAccountBrowserPorts().then((selection) => {
    process.stdout.write(`${JSON.stringify(selection)}\n`);
  }).catch(() => {
    process.stdout.write('{"portsAvailable":false,"apiPort":null,"previewPort":null,"mailboxPort":null,"databasePort":null}\n');
  });
} else if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url) &&
    process.argv[2] === "--check-super-admin-registration-api-port") {
  checkSuperAdminRegistrationApiPort().then((result) => {
    process.stdout.write(`${JSON.stringify(result)}\n`);
  }).catch(() => {
    process.stdout.write('{"apiPort":3001,"apiPortAvailable":false}\n');
  });
} else if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url) &&
    process.argv[2] === "--select-account-browser-ports") {
  selectAccountBrowserAcceptancePorts().then((selection) => {
    process.stdout.write(`${JSON.stringify(selection)}\n`);
  }).catch(() => {
    process.stdout.write('{"fixedPortsAvailable":false,"mailboxPort":null}\n');
  });
} else if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const mode = process.argv[2] === "--resend-real-email-test" ? "resend-real-email-test" :
    process.argv[2] === "--super-admin-profile-editor" ? "super-admin-profile-editor" :
    process.argv[2] === "--singles-scoreboard-visual-review" ? "singles-scoreboard-visual-review" : "account";
  startLocalAccountBrowserAcceptance({ mode }).then(() => {
    process.exitCode = 0;
  }).catch((error) => {
    const stage = SAFE_SHUTDOWN_STAGES.has(error?.lifecycleStage)
      ? error.lifecycleStage
      : "account-browser-session";
    const category = safeApiFailureCategory(error?.failureCategory, "browser-session-failed");
    const apiStartupStage = SAFE_API_STARTUP_STAGES.has(error?.apiStartupStage)
      ? `; apiStartupStage: ${error.apiStartupStage}`
      : "";
    const errorCode = SAFE_PROCESS_ERROR_CODES.has(error?.errorCode) ? `; errorCode: ${error.errorCode}` : "; errorCode: unavailable";
    const workerCreated = typeof error?.workerCreated === "boolean" ? String(error.workerCreated) : "unknown";
    const readinessReached = typeof error?.apiReadinessReached === "boolean" ? String(error.apiReadinessReached) : "unknown";
    const shutdownCompleted = typeof error?.shutdownCompleted === "boolean" ? String(error.shutdownCompleted) : "unknown";
    const cleanup = error?.cleanupFailureStage && SAFE_SHUTDOWN_STAGES.has(error.cleanupFailureStage)
      ? `; cleanupStage: ${error.cleanupFailureStage}; cleanupCategory: ${safeApiFailureCategory(error.cleanupFailureCategory, "graceful-shutdown-failed")}`
      : "";
    const connectionCount = Number.isSafeInteger(error?.connectionCountAtCloseTimeout)
      ? `; connectionsAtCloseTimeout: ${error.connectionCountAtCloseTimeout}`
      : "";
    const cleanupConnectionCount = Number.isSafeInteger(error?.cleanupConnectionCountAtCloseTimeout)
      ? `; cleanupConnectionsAtCloseTimeout: ${error.cleanupConnectionCountAtCloseTimeout}`
      : "";
    console.error(`The guarded local account browser environment did not complete safely (stage: ${stage}; category: ${category}${apiStartupStage}${errorCode}; workerCreated: ${workerCreated}; apiReadinessReached: ${readinessReached}; shutdownCompleted: ${shutdownCompleted}${connectionCount}${cleanup}${cleanupConnectionCount}). No PostgreSQL process was force-stopped; keep disposable resources for verified recovery.`);
    process.exitCode = 1;
  });
}
