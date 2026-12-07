import { createHash } from "node:crypto";
import { lstat, readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const previewRoot = path.join(projectRoot, "preview-dist");

async function walk(directory, prefix = "") {
  const files = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) throw new Error("Preview contains a symbolic link.");
    const relativeName = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) files.push(...await walk(path.join(directory, entry.name), relativeName));
    else if (entry.isFile()) files.push(relativeName);
    else throw new Error("Preview contains an unsupported filesystem entry.");
  }
  return files;
}

function sha256(content) {
  return createHash("sha256").update(content).digest("hex");
}

export async function verifyRenderPreview() {
  if (path.dirname(previewRoot) !== projectRoot || !previewRoot.startsWith(`${projectRoot}${path.sep}`)) {
    throw new Error("Preview output location is unsafe.");
  }
  const rootInfo = await lstat(previewRoot);
  if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) throw new Error("Preview output root is not a real directory.");
  const manifest = JSON.parse(await readFile(path.join(previewRoot, "PREVIEW-MANIFEST.json"), "utf8"));
  if (manifest.publishDirectory !== "preview-dist" || manifest.networkPolicy?.connectSrc !== "none" ||
      manifest.networkPolicy?.formAction !== "none" || manifest.networkPolicy?.apiMetaInjected !== false ||
      !Array.isArray(manifest.files) || !Array.isArray(manifest.previewPages)) {
    throw new Error("Preview manifest policy or schema is invalid.");
  }
  const listed = manifest.files.map((item) => item.path);
  if (new Set(listed).size !== listed.length || listed.some((item) =>
    typeof item !== "string" || path.posix.isAbsolute(item) || item.split("/").some((part) => !part || part === "." || part === ".." || part.startsWith(".")))) {
    throw new Error("Preview manifest contains duplicate or unsafe paths.");
  }
  const actual = (await walk(previewRoot)).filter((item) => item !== "PREVIEW-MANIFEST.json").sort();
  if (actual.join("\n") !== [...listed].sort().join("\n")) throw new Error("Preview file inventory differs from its manifest.");
  for (const entry of manifest.files) {
    if (/^(?:admin|super-admin|super-admin-players)\.html$/iu.test(entry.path) ||
        /(?:^|\/)(?:venue-library-admin|event-admin-centre|event-administrators|event-result-approvals)(?:\.|\/)/iu.test(entry.path) ||
        entry.path === "assets/ultimate-pool-pro-reference.png" ||
        /\.(?:md|sql|ps1|env|test\.[^.]+)$/iu.test(entry.path)) throw new Error("A restricted file is in the published preview.");
    const content = await readFile(path.join(previewRoot, ...entry.path.split("/")));
    if (sha256(content) !== entry.sha256) throw new Error("A preview content hash does not match its manifest.");
    if (/\.(?:html|css|js|mjs|json)$/iu.test(entry.path)) {
      const text = content.toString("utf8");
      if (/https?:\/\/api\.break[-.]?dish\.[a-z]{2,}|\bDATABASE_URL\b|-----BEGIN (?:RSA|OPENSSH|EC) PRIVATE KEY-----/iu.test(text) ||
          /example\.test|preview-organiser|SYNTHETIC DATA|synthetic examples|John Cooper|Mike Reeves|Alan Brooks|\[data-admin-page\]|data-admin-/iu.test(text)) {
        throw new Error("A preview text file contains a production endpoint, secret marker, synthetic fixture or administrator-only control.");
      }
    }
    if (entry.path.endsWith(".html")) {
      const html = content.toString("utf8");
      if (!/name="breakdish-local-preview" content="true"/u.test(html) ||
          !/connect-src 'none'/u.test(html) || !/form-action 'none'/u.test(html) ||
          !/name="robots" content="noindex,nofollow"/u.test(html) ||
          /name=["'](?:breakdish-api-url|breakdish-local-test-api-url)["']|https?:\/\/(?:api\.)?break[-.]?dish\.[a-z]{2,}/iu.test(html) ||
          /<(?:script|img|iframe|source|audio|video)\b[^>]*(?:src|poster)=["']https?:\/\//iu.test(html) ||
          /<link\b[^>]*\bhref=["']https?:\/\//iu.test(html)) {
        throw new Error("A preview page is missing offline protections or contains a remote API/resource reference.");
      }
    }
  }
  return { verified: true, pageCount: manifest.previewPages.length, fileCount: manifest.files.length,
    manifestHash: sha256(Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`)) };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const result = await verifyRenderPreview();
    process.stdout.write(`previewIntegrityVerified=${result.verified}\npages=${result.pageCount}\nfiles=${result.fileCount}\nmanifestSha256=${result.manifestHash}\nproductionApiReferences=false\n`);
  } catch {
    process.stderr.write("previewIntegrityVerified=false\nreason=manifest-or-offline-policy-check-failed\n");
    process.exitCode = 1;
  }
}
