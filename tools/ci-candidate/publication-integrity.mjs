import { createHash } from "node:crypto";
import path from "node:path";

const normalizedTextExtensions = new Set([
  ".cjs", ".css", ".csv", ".html", ".js", ".json", ".md", ".mjs", ".ps1", ".psm1",
  ".draft", ".example", ".inactive", ".py", ".sh", ".sql", ".svg", ".toml", ".tsv", ".txt", ".xml", ".yaml", ".yml"
]);
const normalizedTextBasenames = new Set([".gitignore"]);

export function canonicalPublicationBytes(projectPath, input) {
  const bytes = Buffer.isBuffer(input) ? input : Buffer.from(input);
  const normalizedPath = String(projectPath).toLowerCase();
  const normalizedText = normalizedTextExtensions.has(path.posix.extname(normalizedPath)) ||
    normalizedTextBasenames.has(path.posix.basename(normalizedPath));
  if (!normalizedText) return Buffer.from(bytes);

  const normalized = Buffer.allocUnsafe(bytes.length);
  let outputLength = 0;
  for (let index = 0; index < bytes.length; index += 1) {
    if (bytes[index] === 0x0d && bytes[index + 1] === 0x0a) continue;
    normalized[outputLength] = bytes[index];
    outputLength += 1;
  }
  return normalized.subarray(0, outputLength);
}

export function sha256CanonicalPublicationContent(projectPath, input) {
  return createHash("sha256").update(canonicalPublicationBytes(projectPath, input)).digest("hex");
}
