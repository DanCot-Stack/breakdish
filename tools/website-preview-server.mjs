import { createReadStream } from "node:fs";
import { readFile } from "node:fs/promises";
import { lstat, realpath } from "node:fs/promises";
import { createServer } from "node:http";
import { extname, isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { isSafeAccountBrowserApiOrigin } from "../api/account-browser-port-config.mjs";

export const PREVIEW_HOST = "127.0.0.1";
export const PREVIEW_PORT = 5500;

const REPOSITORY_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const ROOT_FILE_EXTENSIONS = new Set([".html", ".css", ".js", ".mjs", ".svg", ".ico"]);
const PUBLIC_ASSET_EXTENSIONS = new Set([
  ".avif", ".gif", ".ico", ".jpeg", ".jpg", ".otf", ".png", ".svg", ".ttf", ".webp", ".woff", ".woff2"
]);

const CONTENT_TYPES = new Map([
  [".avif", "image/avif"], [".css", "text/css; charset=utf-8"], [".gif", "image/gif"],
  [".html", "text/html; charset=utf-8"], [".ico", "image/x-icon"], [".jpeg", "image/jpeg"],
  [".jpg", "image/jpeg"], [".js", "text/javascript; charset=utf-8"], [".mjs", "text/javascript; charset=utf-8"],
  [".otf", "font/otf"], [".png", "image/png"], [".svg", "image/svg+xml"], [".ttf", "font/ttf"],
  [".webp", "image/webp"], [".woff", "font/woff"], [".woff2", "font/woff2"]
]);

function isContainedPath(root, target) {
  const result = relative(root, target);
  return result === "" || (result !== ".." && !result.startsWith(`..${sep}`) && !isAbsolute(result));
}

export function publicRelativePath(requestTarget) {
  if (typeof requestTarget !== "string" || !requestTarget.startsWith("/")) return null;
  const queryStart = requestTarget.indexOf("?");
  const rawPath = queryStart < 0 ? requestTarget : requestTarget.slice(0, queryStart);
  let decodedPath;
  try {
    decodedPath = decodeURIComponent(rawPath);
  } catch {
    return null;
  }

  if (!decodedPath.startsWith("/") || decodedPath.includes("\\") || decodedPath.includes("\0") || decodedPath.startsWith("//")) return null;
  if (decodedPath === "/") return "index.html";

  const segments = decodedPath.slice(1).split("/");
  if (segments.some((segment) => !segment || segment === "." || segment === ".." || segment.startsWith("."))) return null;
  if (segments.some((segment) => !/^[\p{L}\p{N}._-]+$/u.test(segment))) return null;

  const extension = extname(segments.at(-1)).toLowerCase();
  if (segments[0] === "assets") {
    if (segments.length < 2 || !PUBLIC_ASSET_EXTENSIONS.has(extension)) return null;
    return segments.join(sep);
  }

  if (segments.length !== 1 || !ROOT_FILE_EXTENSIONS.has(extension)) return null;
  if (/(?:^|[.-])(?:test|spec|integration)(?:[.-]|$)/i.test(segments[0])) return null;
  return segments[0];
}

export function injectGuardedAccountBrowserApiUrl(html, apiOrigin) {
  if (typeof html !== "string" || !isSafeAccountBrowserApiOrigin(apiOrigin) || !/<head\b[^>]*>/iu.test(html) ||
      /<meta\b[^>]*name=["']breakdish-local-test-api-url["']/iu.test(html)) return null;
  const apiMeta = `<meta name="breakdish-local-test-api-url" content="${apiOrigin}">`;
  return html.replace(/<head\b[^>]*>/iu, (head) => `${head}${apiMeta}`)
    .replace(/<html\b/iu, '<html data-breakdish-account-browser-mode="isolated"');
}

export async function resolvePublicFile(root, requestTarget) {
  const publicPath = publicRelativePath(requestTarget);
  if (!publicPath) return null;

  let canonicalRoot;
  try {
    canonicalRoot = await realpath(root);
  } catch {
    return null;
  }

  const pathSegments = publicPath.split(sep);
  let currentPath = canonicalRoot;
  for (let index = 0; index < pathSegments.length; index += 1) {
    currentPath = resolve(currentPath, pathSegments[index]);
    if (!isContainedPath(canonicalRoot, currentPath)) return null;
    try {
      const entry = await lstat(currentPath);
      if (entry.isSymbolicLink()) return null;
      if (index < pathSegments.length - 1 && !entry.isDirectory()) return null;
      if (index === pathSegments.length - 1 && !entry.isFile()) return null;
    } catch {
      return null;
    }
  }

  try {
    const canonicalFile = await realpath(currentPath);
    if (!isContainedPath(canonicalRoot, canonicalFile)) return null;
    return {
      path: canonicalFile,
      contentType: CONTENT_TYPES.get(extname(canonicalFile).toLowerCase()) || "application/octet-stream"
    };
  } catch {
    return null;
  }
}

function sendText(response, statusCode, message) {
  response.writeHead(statusCode, {
    "Cache-Control": "no-store",
    "Content-Length": Buffer.byteLength(message),
    "Content-Type": "text/plain; charset=utf-8",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer"
  });
  response.end(message);
}

export function createPreviewRequestHandler(root = REPOSITORY_ROOT, {
  offline = false,
  strictNetworkIsolation = false,
  port = PREVIEW_PORT,
  guardedSuperAdminProfileBrowser = false,
  guardedAccountBrowser = false,
  apiOrigin = null
} = {}) {
  if (guardedAccountBrowser && !isSafeAccountBrowserApiOrigin(apiOrigin)) {
    throw new Error("The guarded account preview API origin is invalid.");
  }
  return async (request, response) => {
    const remoteAddress = request.socket.remoteAddress;
    const loopbackClient = remoteAddress === "127.0.0.1" || remoteAddress === "::ffff:127.0.0.1";
    if (!loopbackClient || !isAllowedPreviewHostHeader(request.headers.host, port)) {
      sendText(response, 403, "Forbidden\n");
      return;
    }
    if (request.method !== "GET" && request.method !== "HEAD") {
      response.setHeader("Allow", "GET, HEAD");
      sendText(response, 405, "Method not allowed\n");
      return;
    }

    const file = await resolvePublicFile(root, request.url || "/");
    if (!file) {
      sendText(response, 404, "Not found\n");
      return;
    }

    try {
      const fileInfo = await lstat(file.path);
      const sourceHtml = offline && file.contentType.startsWith("text/html")
        ? removeExternalFontHints(await readFile(file.path, "utf8"))
        : null;
      let offlineHtml = sourceHtml;
      if (offlineHtml !== null && guardedAccountBrowser) {
        offlineHtml = injectGuardedAccountBrowserApiUrl(offlineHtml, apiOrigin);
        if (offlineHtml === null) {
          sendText(response, 500, "The guarded account preview page is incomplete.\n");
          return;
        }
      }
      if (offlineHtml !== null && guardedSuperAdminProfileBrowser && request.url?.split("?", 1)[0] === "/super-admin-players.html") {
        offlineHtml = offlineHtml.replace(/<html\b/iu, '<html data-breakdish-profile-editor-mode="guarded-disposable-super-admin-test"');
      }
      response.writeHead(200, {
        "Cache-Control": "no-store",
        "Content-Length": offlineHtml === null ? fileInfo.size : Buffer.byteLength(offlineHtml),
        "Content-Type": file.contentType,
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "no-referrer",
        "Cross-Origin-Resource-Policy": "same-origin",
        ...(offline && file.contentType.startsWith("text/html")
          ? { "Content-Security-Policy": strictNetworkIsolation ? STRICT_OFFLINE_PREVIEW_CSP :
              (guardedAccountBrowser ? createAccountBrowserPreviewCsp(apiOrigin) : ACCOUNT_BROWSER_PREVIEW_CSP) }
          : {})
      });
      if (request.method === "HEAD") {
        response.end();
        return;
      }
      if (offlineHtml !== null) {
        response.end(offlineHtml);
        return;
      }
      const stream = createReadStream(file.path);
      stream.on("error", () => {
        if (response.headersSent) response.destroy();
        else sendText(response, 404, "Not found\n");
      });
      stream.pipe(response);
    } catch {
      sendText(response, 404, "Not found\n");
    }
  };
}

export function isAllowedPreviewHostHeader(host, port = PREVIEW_PORT) {
  return host === `${PREVIEW_HOST}:${port}` || host === `localhost:${port}`;
}

export const ACCOUNT_BROWSER_PREVIEW_CSP = [
  "default-src 'self'",
  "base-uri 'self'",
  "object-src 'none'",
  "frame-src 'none'",
  "frame-ancestors 'none'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "font-src 'self' data:",
  "media-src 'self'",
  "connect-src 'self' http://localhost:3001 http://127.0.0.1:3001",
  "form-action 'self' http://localhost:3001 http://127.0.0.1:3001"
].join("; ");

export function createAccountBrowserPreviewCsp(apiOrigin) {
  if (!isSafeAccountBrowserApiOrigin(apiOrigin)) throw new Error("The guarded preview API origin is not allowed.");
  const apiPort = new URL(apiOrigin).port;
  return [
    "default-src 'self'", "base-uri 'self'", "object-src 'none'", "frame-src 'none'", "frame-ancestors 'none'",
    "script-src 'self'", "style-src 'self' 'unsafe-inline'", "img-src 'self' data:", "font-src 'self' data:",
    "media-src 'self'", `connect-src 'self' http://localhost:${apiPort} ${apiOrigin}`,
    `form-action 'self' http://localhost:${apiPort} ${apiOrigin}`
  ].join("; ");
}

export const STRICT_OFFLINE_PREVIEW_CSP = [
  "default-src 'self'",
  "base-uri 'self'",
  "object-src 'none'",
  "frame-src 'none'",
  "frame-ancestors 'none'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "font-src 'self' data:",
  "media-src 'self'",
  "connect-src 'none'",
  "form-action 'none'"
].join("; ");

export function removeExternalFontHints(html) {
  return String(html)
    .replace(/<link\b(?=[^>]*\brel=["']preconnect["'])(?=[^>]*\bhref=["']https?:\/\/[^"']+["'])[^>]*>/giu, "")
    .replace(/<link\b(?=[^>]*\bhref=["']https?:\/\/fonts\.(?:googleapis|gstatic)\.com[^"']*["'])[^>]*>/giu, "");
}

export function parsePreviewPort(value, fallback = PREVIEW_PORT) {
  if (value === undefined || value === "") return fallback;
  if (typeof value !== "string" || !/^\d{1,5}$/.test(value)) throw new Error("Preview port must be a numeric TCP port.");
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error("Preview port must be between 1024 and 65535.");
  return port;
}

function startPreviewServer() {
  let port;
  try {
    port = parsePreviewPort(process.env.BREAKDISH_PREVIEW_PORT);
  } catch {
    console.error("The configured local preview port is invalid. No listener was started.");
    process.exitCode = 1;
    return;
  }
  const strictNetworkIsolation = process.env.BREAKDISH_PREVIEW_STRICT_OFFLINE === "1";
  const server = createServer(createPreviewRequestHandler(REPOSITORY_ROOT, {
    offline: strictNetworkIsolation,
    strictNetworkIsolation,
    port
  }));
  server.on("error", (error) => {
    if (error.code === "EADDRINUSE") {
      console.error(`The local preview port ${port} is already in use. No existing process was changed.`);
    } else {
      console.error("The local preview server could not start.");
    }
    process.exitCode = 1;
  });
  server.listen(port, PREVIEW_HOST, () => {
    console.log(`Static BREAK DISH preview ready at ${PREVIEW_HOST}:${port} (frontend files only; no API or PostgreSQL started).`);
    if (strictNetworkIsolation) console.log("Strict offline mode: CSP blocks all network connections and form submissions from the page.");
    console.log(`Home: http://${PREVIEW_HOST}:${port}/`);
    console.log(`Sign Up: http://${PREVIEW_HOST}:${port}/signup.html`);
    console.log(`Log In: http://${PREVIEW_HOST}:${port}/login.html`);
    console.log("Data-backed sections show unavailable or empty states in strict offline mode.");
    console.log("Press Ctrl+C to stop the preview.");
  });

  let closing = false;
  const close = () => {
    if (closing) return;
    closing = true;
    console.log("Stopping the local preview...");
    server.close(() => {
      console.log("Local preview stopped.");
    });
  };
  process.once("SIGINT", close);
  process.once("SIGTERM", close);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) startPreviewServer();
