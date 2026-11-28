export const ACCOUNT_BROWSER_DEFAULT_API_PORT = 3001;
export const ACCOUNT_BROWSER_DEFAULT_PREVIEW_PORT = 5500;
export const ACCOUNT_BROWSER_DEFAULT_MAIL_PORT = 5501;
export const ACCOUNT_BROWSER_OLD_PORTS = Object.freeze([3001, 5500, 5501, 50479]);
export const ACCOUNT_BROWSER_PORT_ISOLATION_FLAG = "BREAKDISH_ACCOUNT_BROWSER_PORT_ISOLATION";

function parsePort(value) {
  if (typeof value !== "string" || !/^\d{1,5}$/u.test(value)) return null;
  const port = Number(value);
  return Number.isInteger(port) && port >= 1024 && port <= 65535 ? port : null;
}

export function isIsolatedAccountBrowserPortSelection(selection) {
  if (!selection || typeof selection !== "object") return false;
  const ports = [selection.apiPort, selection.previewPort, selection.mailboxPort, selection.databasePort];
  return ports.every((port) => Number.isInteger(port) && port >= 1024 && port <= 65535) &&
    new Set(ports).size === ports.length &&
    ports.every((port) => !ACCOUNT_BROWSER_OLD_PORTS.includes(port));
}

export function getAccountBrowserServicePortConfig(env) {
  const isolationMode = env?.[ACCOUNT_BROWSER_PORT_ISOLATION_FLAG];
  if (isolationMode !== undefined && isolationMode !== "1") return null;
  if (isolationMode === "1") {
    const apiPort = parsePort(env.BREAKDISH_ACCOUNT_BROWSER_API_PORT);
    const previewPort = parsePort(env.BREAKDISH_ACCOUNT_BROWSER_PREVIEW_PORT);
    const mailboxPort = parsePort(env.BREAKDISH_ACCOUNT_BROWSER_MAIL_PORT);
    if (!isIsolatedAccountBrowserPortSelection({ apiPort, previewPort, mailboxPort, databasePort: parsePort(env.BREAKDISH_ACCOUNT_BROWSER_DATABASE_PORT) })) {
      return null;
    }
    return { apiPort, previewPort, mailboxPort, databasePort: parsePort(env.BREAKDISH_ACCOUNT_BROWSER_DATABASE_PORT), isolated: true };
  }

  const mailboxText = env?.BREAKDISH_ACCOUNT_BROWSER_MAIL_PORT;
  if (typeof mailboxText !== "string" || !/^\d{4,5}$/u.test(mailboxText)) return null;
  const mailboxPort = Number(mailboxText);
  if (!Number.isInteger(mailboxPort) || mailboxPort < 5501 || mailboxPort > 5510) return null;
  return {
    apiPort: ACCOUNT_BROWSER_DEFAULT_API_PORT,
    previewPort: ACCOUNT_BROWSER_DEFAULT_PREVIEW_PORT,
    mailboxPort,
    databasePort: null,
    isolated: false
  };
}

export function accountBrowserApiOrigin(apiPort) {
  return `http://127.0.0.1:${apiPort}`;
}

export function accountBrowserAllowedOrigins(previewPort) {
  return `http://localhost:${previewPort},http://127.0.0.1:${previewPort}`;
}

export function isSafeAccountBrowserApiOrigin(origin) {
  if (typeof origin !== "string") return false;
  try {
    const url = new URL(origin);
    const port = parsePort(url.port);
    return url.protocol === "http:" && url.hostname === "127.0.0.1" && port !== null &&
      url.origin === origin && url.pathname === "/" && url.search === "" && url.hash === "" &&
      url.username === "" && url.password === "" && !ACCOUNT_BROWSER_OLD_PORTS.includes(port);
  } catch {
    return false;
  }
}

export function isAccountBrowserForbiddenPort(port) {
  return !Number.isInteger(port) || port < 1024 || port > 65535 || ACCOUNT_BROWSER_OLD_PORTS.includes(port);
}

export function isDistinctAccountBrowserPortSet(ports) {
  return Array.isArray(ports) && ports.length === 4 && ports.every((port) => !isAccountBrowserForbiddenPort(port)) &&
    new Set(ports).size === ports.length;
}
