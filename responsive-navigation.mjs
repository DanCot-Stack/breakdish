// Shared responsive navigation. This module only creates links to existing pages;
// protected destinations continue to rely on the server for authorization.
export const MOBILE_NAV_ITEMS = Object.freeze([
  { label: "Home", href: "index.html#home", section: "home", icon: "home" },
  { label: "Leagues", href: "join-league.html#league-directory", section: "leagues", icon: "leagues" },
  { label: "Matches", href: "live-matches.html", section: "matches", icon: "matches" },
  { label: "Players", href: "index.html#players", section: "players", icon: "players" }
]);

export const MORE_NAV_ROUTES = Object.freeze([
  { label: "Competitions", href: "competition.html" },
  { label: "Flyers & Tournaments", href: "events.html" },
  { label: "Venue Finder", href: "venue-finder.html" },
  { label: "League Tables", href: "standings.html" },
  { label: "Historic Results", href: "historic-results.html" },
  { label: "My Account", href: "player-statistics.html", requiresSignIn: true },
  { label: "Practice Mode", href: "practice.html" },
  { label: "My Leagues & Teams", href: "my-leagues.html", requiresSignIn: true },
  { label: "Create a League", href: "create-league.html", requiresSignIn: true },
  { label: "Join a League", href: "join-league.html" },
  { label: "Rules Library", href: "rules-library.html" },
  { label: "Account Settings", href: "account.html", requiresSignIn: true },
  { label: "Administration", href: "admin.html", requiresAdmin: true }
]);

const ICON_PATHS = Object.freeze({
  home: ["M3 10.5 12 3l9 7.5", "M5.5 9.5V21h13V9.5", "M9.5 21v-6h5v6"],
  leagues: ["M4 4h16v16H4z", "M8 8h8", "M8 12h8", "M8 16h5"],
  matches: ["M12 3v18", "M3 12h18", "M5.6 5.6l12.8 12.8", "M18.4 5.6 5.6 18.4"],
  players: ["M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8Z", "M4.5 21a7.5 7.5 0 0 1 15 0"],
  more: ["M5 12h.01", "M12 12h.01", "M19 12h.01"]
});

function pathFor(href, baseUrl) {
  return new URL(href, baseUrl).pathname.toLowerCase().replace(/\/+$/, "") || "/";
}

export function getMoreNavigationRoutes({ signedIn = false, hasAdmin = false, existingPaths = [] } = {}) {
  const existing = new Set(existingPaths.map((value) => {
    try { return pathFor(String(value), "https://break-dish.invalid/"); }
    catch { return ""; }
  }));
  return MORE_NAV_ROUTES.filter((route) => {
    if (route.requiresSignIn && !signedIn) return false;
    if (route.requiresAdmin && !hasAdmin) return false;
    return !existing.has(pathFor(route.href, "https://break-dish.invalid/"));
  });
}

export function getMobileNavigationSection(pathname, hash = "") {
  const page = String(pathname || "").split("/").pop()?.toLowerCase() || "index.html";
  const fragment = String(hash || "").toLowerCase();
  if (page === "index.html" && ["", "#home", "#about", "#contact"].includes(fragment)) return "home";
  if (page === "index.html" && ["#fixtures", "#results"].includes(fragment)) return "matches";
  if (page === "index.html" && ["#tables", "#leagues"].includes(fragment)) return "leagues";
  if (["join-league.html", "my-leagues.html", "create-league.html", "competition.html", "standings.html"].includes(page)) return "leagues";
  if (["live-matches.html", "match.html", "historic-results.html", "practice.html"].includes(page)) return "matches";
  if (page === "player-statistics.html" || (page === "index.html" && fragment === "#players")) return "players";
  return "more";
}

function createIcon(documentRef, iconName) {
  const namespace = "http://www.w3.org/2000/svg";
  const svg = documentRef.createElementNS(namespace, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("focusable", "false");
  for (const pathData of ICON_PATHS[iconName] || ICON_PATHS.more) {
    const elementName = pathData.startsWith("M") && pathData.includes(".01") ? "circle" : "path";
    const element = documentRef.createElementNS(namespace, elementName);
    if (elementName === "circle") {
      const [, x, y] = pathData.match(/M(\d+) (\d+)h\.01/) || [];
      element.setAttribute("cx", x || "12");
      element.setAttribute("cy", y || "12");
      element.setAttribute("r", "1.5");
    } else {
      element.setAttribute("d", pathData);
    }
    svg.append(element);
  }
  return svg;
}

function getExistingNavigationPaths(nav, baseUrl, excludedSubtree) {
  return [...nav.querySelectorAll("a[href]")]
    .filter((link) => !excludedSubtree?.contains(link))
    .map((link) => pathFor(link.getAttribute("href"), baseUrl));
}

export function installResponsiveNavigation(documentRef = globalThis.document) {
  if (!documentRef?.body || documentRef.documentElement.dataset.responsiveNavigationInstalled === "true") return false;
  const header = documentRef.querySelector(".site-header");
  const nav = documentRef.querySelector("#primary-nav");
  const menuButton = header?.querySelector(".menu-toggle");
  if (!header || !nav || !menuButton) return false;

  documentRef.documentElement.dataset.responsiveNavigationInstalled = "true";
  documentRef.body.classList.add("has-mobile-bottom-nav");

  const bottomNav = documentRef.createElement("nav");
  bottomNav.className = "mobile-bottom-nav";
  bottomNav.setAttribute("aria-label", "Mobile navigation");

  for (const item of MOBILE_NAV_ITEMS) {
    const link = documentRef.createElement("a");
    link.href = item.href;
    link.className = "mobile-bottom-nav-item";
    link.dataset.navSection = item.section;
    link.append(createIcon(documentRef, item.icon));
    const label = documentRef.createElement("span");
    label.className = "mobile-bottom-nav-label";
    label.textContent = item.label;
    link.append(label);
    bottomNav.append(link);
  }

  const moreButton = documentRef.createElement("button");
  moreButton.className = "mobile-bottom-nav-item mobile-bottom-nav-more";
  moreButton.type = "button";
  moreButton.setAttribute("aria-controls", nav.id);
  moreButton.setAttribute("aria-expanded", menuButton.getAttribute("aria-expanded") || "false");
  moreButton.setAttribute("aria-label", "Open More menu");
  moreButton.append(createIcon(documentRef, "more"));
  const moreLabel = documentRef.createElement("span");
  moreLabel.className = "mobile-bottom-nav-label";
  moreLabel.textContent = "More";
  moreButton.append(moreLabel);
  bottomNav.append(moreButton);
  header.after(bottomNav);

  const location = documentRef.defaultView?.location;
  const currentSection = getMobileNavigationSection(location?.pathname, location?.hash);
  const currentItem = bottomNav.querySelector(`[data-nav-section="${currentSection}"]`);
  if (currentItem) currentItem.setAttribute("aria-current", "page");
  moreButton.dataset.currentSection = String(currentSection === "more");

  const moreDetails = documentRef.createElement("details");
  moreDetails.className = "nav-dropdown responsive-more-dropdown";
  moreDetails.dataset.navDropdown = "";
  moreDetails.dataset.responsiveMore = "";
  const summary = documentRef.createElement("summary");
  summary.setAttribute("aria-expanded", "false");
  summary.append(documentRef.createTextNode("More "));
  const caret = documentRef.createElement("span");
  caret.setAttribute("aria-hidden", "true");
  caret.textContent = "▾";
  summary.append(caret);
  const moreMenu = documentRef.createElement("div");
  moreMenu.className = "nav-dropdown-menu";
  moreMenu.setAttribute("aria-label", "More sections");
  moreDetails.append(summary, moreMenu);

  const adminLink = nav.querySelector("[data-nav-admin]");
  const renderMoreMenu = ({ signedIn = documentRef.documentElement.dataset.accountSignedIn === "true" } = {}) => {
    const currentUrl = documentRef.defaultView?.location?.href || "https://break-dish.invalid/";
    const currentPaths = getExistingNavigationPaths(nav, currentUrl, moreDetails);
    const routes = getMoreNavigationRoutes({
      signedIn,
      hasAdmin: Boolean(adminLink && !adminLink.hidden),
      existingPaths: currentPaths
    });
    moreMenu.replaceChildren();
    for (const route of routes) {
      const link = documentRef.createElement("a");
      link.href = route.href;
      link.textContent = route.label;
      const pagePath = pathFor(route.href, currentUrl);
      if (pagePath === pathFor(documentRef.defaultView?.location?.pathname || "index.html", currentUrl)) link.setAttribute("aria-current", "page");
      moreMenu.append(link);
    }
    if (routes.length && !moreDetails.isConnected) nav.append(moreDetails);
    if (!routes.length && moreDetails.isConnected) moreDetails.remove();
  };

  renderMoreMenu();
  documentRef.defaultView?.addEventListener("breakdish:account-navigation", (event) => {
    renderMoreMenu({ signedIn: event.detail?.signedIn === true });
  });

  moreDetails.addEventListener("toggle", () => {
    summary.setAttribute("aria-expanded", String(moreDetails.open));
  });
  moreDetails.addEventListener("keydown", (event) => {
    if (event.key === "ArrowDown" && moreDetails.open) {
      const firstLink = moreMenu.querySelector("a[href]");
      if (firstLink) {
        event.preventDefault();
        firstLink.focus();
      }
    }
  });
  documentRef.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || !moreDetails.open) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    moreDetails.open = false;
    summary.focus();
  }, true);
  documentRef.addEventListener("pointerdown", (event) => {
    if (moreDetails.open && !moreDetails.contains(event.target)) moreDetails.open = false;
  });
  nav.addEventListener("click", (event) => {
    if (event.target.closest("a")) moreDetails.open = false;
  });

  const syncMenuState = () => {
    const expanded = menuButton.getAttribute("aria-expanded") === "true";
    moreButton.setAttribute("aria-expanded", String(expanded));
    moreButton.setAttribute("aria-label", expanded ? "Close More menu" : "Open More menu");
  };
  menuButton.addEventListener("click", syncMenuState);
  documentRef.addEventListener("keydown", () => documentRef.defaultView?.requestAnimationFrame(syncMenuState));
  documentRef.addEventListener("pointerdown", () => documentRef.defaultView?.requestAnimationFrame(syncMenuState));
  nav.addEventListener("click", syncMenuState);
  moreButton.addEventListener("click", () => {
    documentRef.defaultView.__breakDishMenuOpener = moreButton;
    menuButton.click();
    syncMenuState();
  });

  const isFormControl = (element) => element?.matches?.("input:not([type=button]):not([type=submit]):not([type=reset]), textarea, select, [contenteditable='true']");
  const updateFormFocusState = (element) => {
    documentRef.body.classList.toggle("is-editing-form", isFormControl(element) && element.closest("form"));
  };
  documentRef.addEventListener("focusin", (event) => updateFormFocusState(event.target));
  documentRef.addEventListener("focusout", () => documentRef.defaultView?.requestAnimationFrame(() => updateFormFocusState(documentRef.activeElement)));

  return true;
}
