import { createHash } from "node:crypto";
import { lstat, mkdir, readFile, readdir, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const outputName = "preview-dist";
const forbiddenRoots = new Set([
  "api", "backups", "design-references", "design-review-transfer", "frontend-release-candidate",
  "node_modules", "tools", "visual-review", "Rule Library"
]);
const publicAssetPattern = /(?:^|["'(\s])((?:assets\/)[^"')\s?#]+\.(?:png|jpe?g|webp|svg|woff2?))(?:[?#][^"')\s]*)?/giu;
const importPattern = /(?:\bimport|\bexport)\s+(?:[^"'()]*?\s+from\s*)?["']([^"']+)["']|\bimport\(\s*["']([^"']+)["']\s*\)/gu;
const sourceAttributePattern = /(?:src|href)\s*=\s*["']([^"']+)["']/giu;
const cssUrlPattern = /url\(\s*["']?([^"')]+)["']?\s*\)/giu;
const previewPages = Object.freeze([
  "account-activation.html", "account.html", "competition.html", "contact.html",
  "create-league.html", "events.html", "historic-results.html",
  "index.html", "live-matches.html", "login.html", "match.html", "my-leagues.html",
  "password-reset.html", "player-pro-membership.html", "player-pro.html",
  "player-statistics.html", "practice.html", "privacy.html", "rules-library.html",
  "signup.html", "standings.html", "terms.html", "venue-finder.html"
]);
const excludedPageNames = Object.freeze([
  "admin.html", "super-admin.html", "super-admin-players.html"
]);
const excludedPreviewFiles = Object.freeze([
  "soft-test-error-reporting.mjs", "events.mjs", "saved-event-drafts.mjs", "event-registration.mjs",
  "event-entry-management.mjs", "event-publication-controls.mjs", "event-persisted-draws.mjs",
  "event-administrators.mjs", "event-admin-centre.mjs", "event-result-approvals.mjs", "event-flyer-attendance.mjs",
  "venue-library-admin.mjs", "venue-directory.mjs", "venue-directory-api.mjs"
]);
const previewCsp = "default-src 'self'; base-uri 'self'; object-src 'none'; frame-src 'none'; connect-src 'none'; form-action 'none'; img-src 'self' data:; font-src 'self' data:; media-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'";
const noticeCss = `
.breakdish-preview-notice{box-sizing:border-box;position:relative;z-index:1000;padding:.55rem 1rem;background:#07162b;color:#eef7ff;border-bottom:2px solid #19b9ff;text-align:center;font:600 .86rem/1.4 system-ui,sans-serif}
.breakdish-preview-notice strong{color:#68caff}
`;

function normalizePreviewPath(reference, importer) {
  if (!reference || /^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/iu.test(reference)) return null;
  const clean = decodeURIComponent(reference.split(/[?#]/u, 1)[0]);
  if (!clean || clean.startsWith("data:") || clean.startsWith("/api/")) return null;
  const normalized = clean.startsWith("/") ? clean.slice(1) : path.posix.normalize(path.posix.join(path.posix.dirname(importer), clean));
  if (normalized === "." || normalized.startsWith("../") || path.posix.isAbsolute(normalized)) {
    throw new Error("A local preview dependency escapes the project root.");
  }
  const top = normalized.split("/")[0];
  if (forbiddenRoots.has(top)) {
    if (normalized === "api/round-robin.js") return normalized;
    throw new Error("A local preview dependency points into a restricted project area.");
  }
  return normalized;
}

async function projectFileExists(projectPath) {
  try {
    const info = await lstat(path.join(projectRoot, ...projectPath.split("/")));
    return info.isFile() && !info.isSymbolicLink();
  } catch (error) {
    if (error?.code === "ENOENT") return false;
    throw error;
  }
}

async function dependencyClosure(entrypoints = previewPages, { rewriteSource = (_path, source) => source } = {}) {
  if (!Array.isArray(entrypoints) || entrypoints.length === 0 || new Set(entrypoints).size !== entrypoints.length || typeof rewriteSource !== "function") {
    throw new Error("A unique preview page allowlist and source transformer are required.");
  }
  const queue = [...entrypoints];
  const sourcePaths = new Set(entrypoints);
  while (queue.length) {
    const importer = queue.shift();
    if (!(await projectFileExists(importer))) throw new Error("An allowlisted preview page is missing.");
    const source = rewriteSource(importer, await readFile(path.join(projectRoot, ...importer.split("/")), "utf8"));
    const references = [];
    const referencePattern = importer.endsWith(".css") ? cssUrlPattern : sourceAttributePattern;
    for (const match of source.matchAll(referencePattern)) references.push(match[1]);
    if (/\.(?:m?js)$/u.test(importer)) for (const match of source.matchAll(importPattern)) references.push(match[1] || match[2]);
    for (const match of source.matchAll(publicAssetPattern)) references.push(match[1]);
    for (const reference of references) {
      const dependency = normalizePreviewPath(reference, importer);
      if (!dependency || sourcePaths.has(dependency)) continue;
      if (!(await projectFileExists(dependency))) throw new Error("A local preview dependency is missing.");
      sourcePaths.add(dependency);
      if (/\.(?:html|css|js|mjs)$/u.test(dependency)) queue.push(dependency);
    }
  }
  return [...sourcePaths].sort();
}

function outputPathFor(sourcePath) {
  return sourcePath === "api/round-robin.js" ? "round-robin.js" : sourcePath;
}

function rewriteFrontendImports(sourcePath, contents) {
  if (sourcePath !== "events.mjs" && sourcePath !== "competition-engine.mjs") return contents;
  const matches = (contents.match(/from ["']\.\/api\/round-robin\.js["']/gu) || []).length;
  if (matches !== 1) throw new Error("The shared round-robin import changed unexpectedly.");
  return contents.replace(/from (["'])\.\/api\/round-robin\.js\1/u, "from $1./round-robin.js$1");
}

function rewritePreviewScript(source) {
  const pattern = /const softTestErrorReporterReady = import\("\.\/soft-test-error-reporting\.mjs"\)\s*\.then\(\(\{ installSoftTestErrorReporting \}\) => installSoftTestErrorReporting\(\{[\s\S]*?\n\s*\}\)\)\s*\.catch\(\(\) => null\);/u;
  const matches = source.match(pattern) || [];
  if (matches.length !== 1) throw new Error("The source error-reporting import changed; preview exclusion needs review.");
  let result = source.replace(pattern, "const softTestErrorReporterReady = Promise.resolve(null);");
  const adminStartToken = 'const adminPage = document.querySelector("[data-admin-page]");';
  const adminEndToken = 'const competitionPage = document.querySelector("[data-competition-page]");';
  const start = result.indexOf(adminStartToken);
  const end = result.indexOf(adminEndToken, start + adminStartToken.length);
  if (start < 0 || end < 0 || result.indexOf(adminStartToken, start + adminStartToken.length) >= 0 || result.indexOf(adminEndToken, end + adminEndToken.length) >= 0) {
    throw new Error("The shared admin-page block changed; preview exclusion needs review.");
  }
  result = result.slice(0, start) + result.slice(end);
  if (result.includes("[data-admin-page]")) {
    throw new Error("Administrator-only shared-page logic remains in the preview script.");
  }
  return result;
}

function stripExternalFontHints(source) {
  return source
    .replace(/<link\b(?=[^>]*\brel=["']preconnect["'])(?=[^>]*\bhref=["']https?:\/\/[^"']+["'])[^>]*>/giu, "")
    .replace(/<link\b(?=[^>]*\bhref=["']https?:\/\/fonts\.(?:googleapis|gstatic)\.com[^"']*["'])[^>]*>/giu, "");
}

function elementRangeByAttribute(source, tagName, attributeName, attributeValue = null) {
  const valuePattern = attributeValue === null
    ? `\\b${attributeName}(?:\\s|=|>)`
    : `\\b${attributeName}\\s*=\\s*["']${attributeValue.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}["']`;
  const openPattern = new RegExp(`<${tagName}\\b(?=[^>]*${valuePattern})[^>]*>`, "iu");
  const match = openPattern.exec(source);
  if (!match) return null;
  const elementStart = match.index;
  const tokenPattern = new RegExp(`<\\/?${tagName}\\b[^>]*>`, "giu");
  tokenPattern.lastIndex = elementStart;
  let depth = 0;
  let token;
  while ((token = tokenPattern.exec(source)) !== null) {
    if (/^<\//u.test(token[0])) depth -= 1;
    else if (!/\/>$/u.test(token[0])) depth += 1;
    if (depth === 0) return { start: elementStart, end: tokenPattern.lastIndex };
  }
  throw new Error(`An offline preview ${tagName} element did not close cleanly.`);
}

function removeElementByAttribute(source, tagName, attributeName, attributeValue = null) {
  const range = elementRangeByAttribute(source, tagName, attributeName, attributeValue);
  return range ? source.slice(0, range.start) + source.slice(range.end) : source;
}

function replaceElementByAttribute(source, tagName, attributeName, attributeValue, replacement) {
  const range = elementRangeByAttribute(source, tagName, attributeName, attributeValue);
  return range ? source.slice(0, range.start) + replacement + source.slice(range.end) : source;
}
function sanitizePublicEventsPage(source) {
  let result = source;
  for (const [tagName, attribute, value = null] of [
    ["section", "data-event-admin-centre"], ["section", "data-saved-event-drafts"],
    ["section", "data-event-player-registration"], ["section", "data-event-entry-management"],
    ["section", "data-event-publication-controls"], ["section", "data-flyer-attendance"],
    ["section", "data-persisted-event-draws"], ["section", "data-flyer-result-approvals"],
    ["section", "id", "event-administrator-management"], ["section", "class", "event-entry-paths"],
    ["section", "aria-labelledby", "studio-title"], ["section", "id", "event-preview"],
    ["section", "class", "review-demo"], ["aside", "class", "local-only-notice"]
  ]) {
    const valuePattern = value === null ? `\\b${attribute}(?:\\s|=|>)` : `\\b${attribute}\\s*=\\s*["']${value}["']`;
    while (new RegExp(`<${tagName}\\b(?=[^>]*${valuePattern})[^>]*>`, "iu").test(result)) {
      result = removeElementByAttribute(result, tagName, attribute, value);
    }
  }
  result = result.replace(/<script\b(?=[^>]*\bsrc=["'][^"']*(?:events|saved-event-drafts|event-registration|event-entry-management|event-publication-controls|event-persisted-draws|event-administrators|event-admin-centre|event-result-approvals|event-flyer-attendance)\.mjs["'])[^>]*>\s*<\/script>/giu, "");
  result = result.replace(/<a\b(?=[^>]*\bhref=["']events\.html\?create=(?:flyer|tournament)["'])[^>]*>[\s\S]*?<\/a>/giu, "");
  result = result.replace(/<p>Save a private Flyer or Tournament, manage authorised event access and entries, and prepare a persisted Main draw\. Match scheduling, scoring and full event operations remain under development\.<\/p>/u,
    "<p>View confirmed draws from published Flyers and Tournaments. Event creation and organiser tools are unavailable in this static preview.</p>");
  if (/SYNTHETIC DATA|preview-organiser|Load synthetic|data-start-event|data-event-admin-centre|data-saved-event-drafts|data-event-administrator-management/u.test(result)) {
    throw new Error("The public event preview still contains organiser or synthetic event controls.");
  }
  return result;
}

function addAttributeToOpeningTag(source, tagName, attributeName, attributeValue, addition) {
  const openPattern = new RegExp(`<${tagName}\\b(?=[^>]*\\b${attributeName}\\s*=["']${attributeValue}["'])[^>]*>`, "iu");
  const match = openPattern.exec(source);
  if (!match) return source;
  const openingEnd = match.index + match[0].length - 1;
  const opening = match[0].slice(0, -1);
  if (opening.includes(" disabled") || opening.includes(" aria-disabled=")) return source;
  return source.slice(0, openingEnd) + addition + source.slice(openingEnd);
}

function sanitizeVenueFinderPage(source) {
  let result = source;
  for (const [tagName, attribute, value = null] of [
    ["details", "data-live-only"], ["details", "class", "review-demo"],
    ["section", "class", "review-demo"], ["aside", "class", "local-only-notice"],
    ["p", "id", "suggestion-status"], ["p", "data-live-submission-help"], ["p", "data-static-review-only"]
  ]) {
    while (elementRangeByAttribute(result, tagName, attribute, value)) result = removeElementByAttribute(result, tagName, attribute, value);
  }
  result = result.replace("Search synthetic examples", "Unavailable in this static preview");
  result = replaceElementByAttribute(result, "p", "id", "venue-results-status",
    '<p id="venue-results-status" class="feature-status" role="status">Verified venue listings are unavailable in this static preview.</p>');
  result = replaceElementByAttribute(result, "div", "id", "venue-list",
    '<div id="venue-list" class="venue-list"><p class="feature-help">No live venue data is loaded in this preview.</p></div>');
  result = replaceElementByAttribute(result, "div", "id", "venue-map",
    '<div id="venue-map" class="venue-map-placeholder" hidden><div><strong>Map view is unavailable in this static preview.</strong></div></div>');
  result = result.replace("Suggestions need a private administrator review queue before any listing can be published.",
    "Venue suggestions are unavailable in this static preview.");
  result = replaceElementByAttribute(result, "form", "id", "venue-suggestion-form",
    '<p class="feature-help">This form is disabled here. No venue suggestion can be sent or saved.</p>');
  for (const [tagName, id] of [["input", "venue-search"], ["select", "venue-type"], ["select", "venue-table-type"], ["select", "venue-facility"]]) {
    result = addAttributeToOpeningTag(result, tagName, "id", id, ' disabled aria-disabled="true"');
  }
  result = addAttributeToOpeningTag(result, "button", "data-view", "map", ' disabled aria-disabled="true"');
  const forbidden = ["SYNTHETIC DATA", "synthetic examples", "preview organiser", "data-admin-", "data-live-only",
    "data-static-review-only", "data-venue-review-queue", "venue-library-admin", "candidate rows", "workbook", "venue-suggestion-form"];
  if (forbidden.some((value) => result.toLowerCase().includes(value.toLowerCase()))) {
    throw new Error("The venue preview still contains synthetic data, private review details or administrator controls.");
  }
  return result;
}
function rewritePreviewVenueScript() {
  return `const status = document.querySelector("#venue-results-status");\nif (status) status.textContent = "Verified venue listings are unavailable in this static preview.";\nfor (const control of document.querySelectorAll("#venue-search, #venue-type, #venue-table-type, #venue-facility, [data-view], #venue-load-more")) { control.disabled = true; control.setAttribute("aria-disabled", "true"); }\n`;
}

function rewritePreviewMatchScript(source) {
  const imagePattern = /    const ballReference = document\.createElement\("img"\);\r?\n(?:    ballReference\.[^\n]*\r?\n){7}/u;
  const matches = source.match(imagePattern) || [];
  if (matches.length !== 1 || (source.match(/header\.append\(identity, ballReference, fullscreenButton\);/gu) || []).length !== 1) {
    throw new Error("The match preview reference artwork changed; exclusion needs review.");
  }
  return source.replace(imagePattern, "")
    .replace("header.append(identity, ballReference, fullscreenButton);", "header.append(identity, fullscreenButton);");
}

function removeAdminNavigationLinks(source) {
  return source.replace(/<a\b(?=[^>]*\bhref=["'](?:admin|super-admin|super-admin-players)\.html(?:[?#][^"']*)?["'])[^>]*>[\s\S]*?<\/a>/giu, "");
}

function protectHtml(source) {
  source = removeAdminNavigationLinks(source);
  source = source.replace(/<meta\b(?=[^>]*\bname=["'](?:breakdish-api-url|breakdish-local-test-api-url|breakdish-local-preview)["'])[^>]*>/giu, "");
  if (!/<head\b[^>]*>/iu.test(source) || !/<body\b[^>]*>/iu.test(source) ||
      /http-equiv=["']Content-Security-Policy["']/iu.test(source)) {
    throw new Error("A page is missing the expected offline preview injection points.");
  }
  const secured = source.replace(/<head\b[^>]*>/iu, (head) => `${head}\n  <meta name="breakdish-local-preview" content="true">\n  <meta name="robots" content="noindex,nofollow">\n  <meta http-equiv="Content-Security-Policy" content="${previewCsp}">\n  <link rel="stylesheet" href="preview-notice.css">`);
  const protectedPage = secured.replace(/<body\b[^>]*>/iu, (body) => `${body}\n  <aside class="breakdish-preview-notice" role="status"><strong>Preview only.</strong> Navigation and page interactions can be reviewed; account access, saving, live data and match operations are unavailable.</aside>`);
  if (/name=["']breakdish-api-url["']|https?:\/\/(?:api\.)?break[-.]?dish\.[a-z]{2,}/iu.test(protectedPage)) {
    throw new Error("A production API origin remains in a preview page.");
  }
  return protectedPage;
}

function digest(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

async function listOutputFiles(directory, prefix = "") {
  const files = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) throw new Error("Existing preview output contains a symbolic link.");
    const name = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) files.push(...await listOutputFiles(path.join(directory, entry.name), name));
    else if (entry.isFile()) files.push(name);
    else throw new Error("Existing preview output contains an unsupported filesystem item.");
  }
  return files;
}

async function verifyPreviouslyGeneratedOutput(output) {
  const root = await lstat(output);
  if (!root.isDirectory() || root.isSymbolicLink()) throw new Error("Existing preview output is not a regular directory.");
  const manifestPath = path.join(output, "PREVIEW-MANIFEST.json");
  const previous = JSON.parse(await readFile(manifestPath, "utf8"));
  if (previous.publishDirectory !== outputName ||
      previous.purpose !== "Owner-reviewed hosted static preview package; offline and not a production deployment." ||
      !Array.isArray(previous.files) || previous.files.length < 1) {
    throw new Error("Existing preview output was not produced by the reviewed preview builder.");
  }
  const oldPaths = previous.files.map((entry) => entry.path);
  if (new Set(oldPaths).size !== oldPaths.length || oldPaths.some((name) => typeof name !== "string" ||
      path.posix.isAbsolute(name) || name.split("/").some((part) => !part || part === "." || part === ".." || part.startsWith(".")))) {
    throw new Error("Existing preview manifest contains unsafe paths.");
  }
  const actual = (await listOutputFiles(output)).filter((name) => name !== "PREVIEW-MANIFEST.json").sort();
  if (actual.join("\n") !== [...oldPaths].sort().join("\n")) {
    throw new Error("Existing preview output differs from its own manifest; refusing to overwrite it.");
  }
  const old = new Map();
  for (const entry of previous.files) {
    const bytes = await readFile(path.join(output, ...entry.path.split("/")));
    if (digest(bytes) !== entry.sha256) throw new Error("Existing generated preview file changed after its manifest was written.");
    old.set(entry.path, entry.sha256);
  }
  return old;
}

async function prepareRenderPreview() {
  const output = path.join(projectRoot, outputName);
  if (path.dirname(output) !== projectRoot || !output.startsWith(`${projectRoot}${path.sep}`)) {
    throw new Error("The preview output must be a direct project child.");
  }
  let existingFiles = new Map();
  let outputExists = false;
  try { await lstat(output); outputExists = true; }
  catch (error) { if (error?.code !== "ENOENT") throw error; }
  if (outputExists) existingFiles = await verifyPreviouslyGeneratedOutput(output);

  const closure = await dependencyClosure(previewPages, { rewriteSource(item, source) {
    if (item === "script.js") return rewritePreviewScript(source);
    if (item === "events.html") return sanitizePublicEventsPage(source);
    if (item === "venue-finder.html") return sanitizeVenueFinderPage(source);
    if (item === "venue-finder.mjs") return rewritePreviewVenueScript();
    if (item === "match.js") return rewritePreviewMatchScript(source);
    if (item.endsWith(".html")) return removeAdminNavigationLinks(source);
    return source;
  } });
  if (closure.some((item) => excludedPreviewFiles.includes(item))) {
    throw new Error("A private, event-administration or test helper entered the preview dependency closure.");
  }
  const sourceFiles = closure;
  const outputPaths = sourceFiles.map(outputPathFor);
  if (new Set(outputPaths).size !== outputPaths.length ||
      outputPaths.some((item) => item.split("/").some((part) => part.startsWith(".")) || /\.(?:test|spec|integration)\./iu.test(item))) {
    throw new Error("The preview file inventory contains a duplicate or non-public file.");
  }

  const generatedFiles = new Map();
  for (const item of sourceFiles) {
    const sourcePath = path.join(projectRoot, ...item.split("/"));
    const relativeTarget = outputPathFor(item);
    const target = path.join(output, ...relativeTarget.split("/"));
    if (!target.startsWith(`${output}${path.sep}`)) throw new Error("A preview dependency escaped the output directory.");
    const raw = await readFile(sourcePath);
    if (/\.(?:html|css|js|mjs)$/iu.test(item)) {
      let contents = raw.toString("utf8");
      if (item === "script.js") contents = rewritePreviewScript(contents);
      else if (item === "venue-finder.mjs") contents = rewritePreviewVenueScript();
      else if (item === "match.js") contents = rewritePreviewMatchScript(contents);
      else if (item === "events.mjs" || item === "competition-engine.mjs") contents = rewriteFrontendImports(item, contents);
      if (item === "events.html") contents = sanitizePublicEventsPage(contents);
      if (item === "venue-finder.html") contents = sanitizeVenueFinderPage(contents);
      if (item.endsWith(".html")) contents = protectHtml(stripExternalFontHints(contents));
      generatedFiles.set(relativeTarget, Buffer.from(contents));
    } else {
      generatedFiles.set(relativeTarget, raw);
    }
  }

  generatedFiles.set("preview-notice.css", Buffer.from(noticeCss));
  const files = [...generatedFiles.entries()].map(([relativeTarget, bytes]) => ({ path: relativeTarget, sha256: digest(bytes) }));
  const manifest = {
    purpose: "Owner-reviewed hosted static preview package; offline and not a production deployment.",
    previewPages,
    networkPolicy: { apiMetaInjected: false, apiHelperMode: "local-preview-offline", connectSrc: "none", formAction: "none", externalFontHintsRemoved: true },
    buildCommand: "node tools/prepare-render-preview.mjs && node tools/verify-render-preview.mjs",
    publishDirectory: outputName,
    files: files.sort((a, b) => a.path.localeCompare(b.path))
  };
  if (!outputExists) await mkdir(output, { recursive: false });
  for (const [relativeTarget, bytes] of generatedFiles) {
    const target = path.join(output, ...relativeTarget.split("/"));
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, bytes, { flag: existingFiles.has(relativeTarget) ? "w" : "wx" });
  }
  const manifestPath = path.join(output, "PREVIEW-MANIFEST.json");
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, { flag: outputExists ? "w" : "wx" });
  for (const oldPath of existingFiles.keys()) {
    if (generatedFiles.has(oldPath)) continue;
    const stalePath = path.join(output, ...oldPath.split("/"));
    if (!stalePath.startsWith(`${output}${path.sep}`)) throw new Error("A stale preview path escaped the output root.");
    await unlink(stalePath);
  }
  return { outputName, pageCount: previewPages.length, fileCount: files.length, refreshed: outputExists };
}

async function createRenderPreviewPublicationManifest() {
  const closure = await dependencyClosure(previewPages, { rewriteSource(item, source) {
    if (item === "script.js") return rewritePreviewScript(source);
    if (item === "events.html") return sanitizePublicEventsPage(source);
    if (item === "venue-finder.html") return sanitizeVenueFinderPage(source);
    if (item === "venue-finder.mjs") return rewritePreviewVenueScript();
    if (item === "match.js") return rewritePreviewMatchScript(source);
    if (item.endsWith(".html")) return removeAdminNavigationLinks(source);
    return source;
  } });
  const sourceFiles = [...new Set([...closure, "tools/prepare-render-preview.mjs", "tools/verify-render-preview.mjs"])].sort();
  const files = [];
  for (const item of sourceFiles) {
    const content = await readFile(path.join(projectRoot, ...item.split("/")));
    files.push({ path: item, sha256: digest(content) });
  }
  return {
    purpose: "Local owner-review manifest for the isolated BREAK DISH static preview; not publication authorization.",
    repository: "DanCot-Stack/breakdish",
    targetBranch: "website-preview",
    rootDirectory: ".",
    buildCommand: "node tools/prepare-render-preview.mjs && node tools/verify-render-preview.mjs",
    publishDirectory: outputName,
    automaticDeploy: false,
    runtime: { node: "24.22.1", environmentVariables: [] },
    previewPages,
    sourceFiles: files
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv[2] === "--write-source-manifest") {
    try {
      const manifest = await createRenderPreviewPublicationManifest();
      const manifestPath = path.join(projectRoot, "tools", "RENDER-STATIC-PREVIEW-PUBLICATION-MANIFEST.json");
      await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, { flag: "wx" });
      const manifestHash = digest(Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`));
      process.stdout.write(`previewSourceManifestCreated=true\nsourceFileCount=${manifest.sourceFiles.length}\nmanifestSha256=${manifestHash}\n`);
    } catch {
      process.stderr.write("previewSourceManifestCreated=false\nreason=manifest-preflight-failed-or-file-already-exists\n");
      process.exitCode = 1;
    }
  } else {
    try {
      const result = await prepareRenderPreview();
      process.stdout.write(`previewPackagePrepared=true\noutput=${result.outputName}\npages=${result.pageCount}\nfiles=${result.fileCount}\nrefreshed=${result.refreshed}\n`);
    } catch {
      process.stderr.write("previewPackagePrepared=false\nreason=allowlist-or-offline-safety-check-failed\n");
      process.exitCode = 1;
    }
  }
}

export { createRenderPreviewPublicationManifest, dependencyClosure, excludedPageNames, excludedPreviewFiles, outputPathFor, previewCsp, previewPages, prepareRenderPreview, protectHtml, removeAdminNavigationLinks, rewriteFrontendImports, rewritePreviewMatchScript, rewritePreviewScript, rewritePreviewVenueScript, sanitizePublicEventsPage, sanitizeVenueFinderPage, stripExternalFontHints };
