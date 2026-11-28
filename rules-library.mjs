import { RULESET_CATALOG } from "./rules-library-catalog.mjs";

function appendText(documentRef, parent, tag, className, value) {
  const element = documentRef.createElement(tag);
  if (className) element.className = className;
  element.textContent = String(value ?? "");
  parent.append(element);
  return element;
}

function sourceLink(documentRef, parent, href, label) {
  const link = documentRef.createElement("a");
  link.href = href;
  link.target = "_blank";
  link.rel = "noopener noreferrer";
  link.textContent = label;
  parent.append(link);
  return link;
}

export function renderRulesLibrary(container, catalog = RULESET_CATALOG) {
  if (!container?.ownerDocument || !Array.isArray(catalog)) throw new TypeError("A rules-library container is required.");
  const documentRef = container.ownerDocument;
  container.replaceChildren();
  for (const ruleset of catalog) {
    const card = documentRef.createElement("article");
    card.className = "studio-card ruleset-card";
    appendText(documentRef, card, "p", "section-kicker", ruleset.authority);
    appendText(documentRef, card, "h2", "", ruleset.title);
    appendText(documentRef, card, "p", "ruleset-version", ruleset.versionLabel);
    appendText(documentRef, card, "p", "", ruleset.summary);
    if (ruleset.notes) appendText(documentRef, card, "p", "ruleset-note", ruleset.notes);
    const links = documentRef.createElement("div");
    links.className = "ruleset-sources";
    sourceLink(documentRef, links, ruleset.documentUrl, "Open current rules document");
    sourceLink(documentRef, links, ruleset.sourceUrl, `Visit ${ruleset.authority}`);
    if (ruleset.supplementaryUrl) sourceLink(documentRef, links, ruleset.supplementaryUrl, "Blackball.UK visual guide (supplementary)");
    card.append(links);
    container.append(card);
  }
}

if (typeof document !== "undefined") {
  const root = document.querySelector("[data-rules-library]");
  if (root) renderRulesLibrary(root);
}
