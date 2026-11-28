// Local feature-page navigation only. This module intentionally makes no API requests.
import { installResponsiveNavigation } from "./responsive-navigation.mjs";

const menuButton = document.querySelector(".menu-toggle");
const nav = document.querySelector("#primary-nav");
let menuOpener = null;

function closeMenu({ restoreFocus = false } = {}) {
  if (!menuButton || !nav) return;
  nav.classList.remove("is-open");
  menuButton.setAttribute("aria-expanded", "false");
  menuButton.setAttribute("aria-label", "Open navigation");
  if (restoreFocus) {
    const focusTarget = menuOpener?.isConnected ? menuOpener : menuButton;
    menuOpener = null;
    window.requestAnimationFrame(() => focusTarget.focus());
  } else {
    menuOpener = null;
  }
}

if (menuButton && nav) {
  menuButton.addEventListener("click", () => {
    const open = menuButton.getAttribute("aria-expanded") === "true";
    if (!open) menuOpener = window.__breakDishMenuOpener || menuButton;
    menuButton.setAttribute("aria-expanded", String(!open));
    menuButton.setAttribute("aria-label", open ? "Open navigation" : "Close navigation");
    nav.classList.toggle("is-open", !open);
    if (!open) {
      window.requestAnimationFrame(() => {
        const first = [...nav.querySelectorAll("a[href], summary")]
          .find((element) => !element.closest("[hidden]") && element.getClientRects().length > 0);
        (first || menuButton).focus();
      });
    } else if (menuOpener?.isConnected) {
      const focusTarget = menuOpener;
      menuOpener = null;
      window.requestAnimationFrame(() => focusTarget.focus());
    }
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && menuButton.getAttribute("aria-expanded") === "true") closeMenu({ restoreFocus: true });
  });
  document.addEventListener("pointerdown", (event) => {
    if (menuButton.getAttribute("aria-expanded") === "true" && !nav.contains(event.target) && !menuButton.contains(event.target) && !event.target.closest?.(".mobile-bottom-nav-more")) closeMenu();
  });
  nav.addEventListener("click", (event) => {
    if (event.target.closest("a")) closeMenu();
  });
}

installResponsiveNavigation();
