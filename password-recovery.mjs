const REQUEST_RESET_PATH = "/api/auth/request-password-reset";
const RESET_PASSWORD_PATH = "/api/auth/reset-password";

export const PASSWORD_RECOVERY_MESSAGES = Object.freeze({
  requestSubmitted: "If an eligible account exists, the system will attempt password recovery. This response does not confirm whether the address has an account or whether an email was delivered.",
  requestUnavailable: "Password recovery is temporarily unavailable. Please try again later or contact BREAK DISH.",
  requestLimited: "Too many reset requests. Please wait before trying again.",
  resetInvalid: "This reset link is invalid or expired. Request a new link to continue.",
  resetUnavailable: "We could not update the password. Request a new reset link or contact BREAK DISH.",
  resetLimited: "Too many reset attempts. Please wait before trying again.",
  resetSuccess: "Your password has been updated. You can now log in."
});

export function getPasswordResetRedirectUrl(origin) {
  let parsed;
  try {
    parsed = new URL(origin);
  } catch {
    return null;
  }
  if (!(["http:", "https:"].includes(parsed.protocol)) || parsed.origin !== origin || parsed.username || parsed.password) return null;
  return new URL("/password-reset.html", parsed.origin).href;
}

export function readPasswordResetLink(windowRef) {
  let params;
  try {
    params = new URLSearchParams(windowRef.location.search);
  } catch {
    return { state: "invalid-link", token: null };
  }

  const token = params.get("token");
  const hasResetResult = params.has("token") || params.has("error");
  if (!hasResetResult) return { state: "request", token: null };

  try {
    // Remove reset tokens and callback flags from the address/history before rendering.
    windowRef.history.replaceState(null, "", windowRef.location.pathname);
  } catch {
    return { state: "invalid-link", token: null };
  }

  if (params.has("error") || !token || token.length > 512) return { state: "invalid-link", token: null };
  return { state: "reset", token };
}

export async function requestPasswordReset(api, email, redirectTo) {
  const normalizedEmail = typeof email === "string" ? email.trim() : "";
  if (!normalizedEmail || !redirectTo || typeof api?.request !== "function") return "unavailable";

  try {
    const { response } = await api.request(REQUEST_RESET_PATH, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: normalizedEmail, redirectTo }),
      credentials: "omit",
      referrerPolicy: "no-referrer"
    });
    if (response?.ok) return "submitted";
    if (response?.status === 429) return "rate-limited";
    return "unavailable";
  } catch {
    return "unavailable";
  }
}

export async function completePasswordReset(api, { token, newPassword, confirmation } = {}) {
  if (typeof token !== "string" || !token || token.length > 512) return "invalid-link";
  if (typeof newPassword !== "string" || newPassword.length < 12 || newPassword.length > 128) return "invalid-password";
  if (newPassword !== confirmation) return "password-mismatch";
  if (typeof api?.request !== "function") return "unavailable";

  try {
    const { response } = await api.request(RESET_PASSWORD_PATH, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token, newPassword }),
      credentials: "omit",
      referrerPolicy: "no-referrer"
    });
    if (response?.ok) return "success";
    if (response?.status === 429) return "rate-limited";
    if (response?.status === 400) return "invalid-link";
    return "unavailable";
  } catch {
    return "unavailable";
  }
}

function setStatus(element, message, state) {
  if (!element) return;
  element.textContent = message;
  element.dataset.state = state;
}

function setBusy(form, busy, label) {
  const button = form?.querySelector("[type='submit']");
  if (!button) return;
  if (!button.dataset.originalLabel) button.dataset.originalLabel = button.textContent;
  button.disabled = busy;
  button.textContent = busy ? label : button.dataset.originalLabel;
}

export function installPasswordRecoveryPage(documentRef, windowRef, api) {
  const page = documentRef?.querySelector("[data-password-recovery-page]");
  if (!page || !api?.request) return false;

  const requestForm = page.querySelector("[data-password-request-form]");
  const requestStatus = page.querySelector("[data-password-request-status]");
  const resetForm = page.querySelector("[data-password-reset-form]");
  const resetStatus = page.querySelector("[data-password-reset-status]");
  const linkStatus = page.querySelector("[data-password-link-status]");
  const completeNotice = page.querySelector("[data-password-reset-complete]");
  const resetLink = readPasswordResetLink(windowRef);
  let token = resetLink.token;

  if (resetLink.state === "reset") {
    requestForm.hidden = true;
    resetForm.hidden = false;
  } else if (resetLink.state === "invalid-link") {
    linkStatus.hidden = false;
    setStatus(linkStatus, PASSWORD_RECOVERY_MESSAGES.resetInvalid, "error");
  }

  requestForm?.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!requestForm.reportValidity()) return;
    const email = requestForm.elements.email.value;
    const redirectTo = getPasswordResetRedirectUrl(windowRef.location.origin);
    setBusy(requestForm, true, "Sending…");
    setStatus(requestStatus, "Checking password recovery…", "pending");

    const result = await requestPasswordReset(api, email, redirectTo);
    const messages = {
      submitted: [PASSWORD_RECOVERY_MESSAGES.requestSubmitted, "success"],
      "rate-limited": [PASSWORD_RECOVERY_MESSAGES.requestLimited, "error"],
      unavailable: [PASSWORD_RECOVERY_MESSAGES.requestUnavailable, "error"]
    };
    const [message, state] = messages[result] || messages.unavailable;
    setStatus(requestStatus, message, state);
    if (result === "submitted") requestForm.elements.email.value = "";
    setBusy(requestForm, false, "");
  });

  const passwordField = resetForm?.elements.newPassword;
  const confirmationField = resetForm?.elements.confirmPassword;
  const validateConfirmation = () => {
    confirmationField?.setCustomValidity(
      confirmationField.value && confirmationField.value !== passwordField.value
        ? "The passwords do not match."
        : ""
    );
  };
  passwordField?.addEventListener("input", validateConfirmation);
  confirmationField?.addEventListener("input", validateConfirmation);

  resetForm?.addEventListener("submit", async (event) => {
    event.preventDefault();
    validateConfirmation();
    if (!resetForm.reportValidity()) return;
    const submitButton = resetForm.querySelector("[type='submit']");
    setBusy(resetForm, true, "Updating…");
    setStatus(resetStatus, "Updating your password…", "pending");
    const result = await completePasswordReset(api, {
      token,
      newPassword: passwordField.value,
      confirmation: confirmationField.value
    });
    const messages = {
      success: [PASSWORD_RECOVERY_MESSAGES.resetSuccess, "success"],
      "invalid-link": [PASSWORD_RECOVERY_MESSAGES.resetInvalid, "error"],
      "password-mismatch": ["The passwords do not match. Please check both fields.", "error"],
      "invalid-password": ["Choose a password between 12 and 128 characters.", "error"],
      "rate-limited": [PASSWORD_RECOVERY_MESSAGES.resetLimited, "error"],
      unavailable: [PASSWORD_RECOVERY_MESSAGES.resetUnavailable, "error"]
    };
    const [message, state] = messages[result] || messages.unavailable;
    setStatus(resetStatus, message, state);
    if (result === "success") {
      token = null;
      passwordField.value = "";
      confirmationField.value = "";
      resetForm.hidden = true;
      completeNotice.hidden = false;
    }
    setBusy(resetForm, false, "");
    if (result === "success") completeNotice.querySelector("a")?.focus();
    else submitButton?.focus();
  });

  return true;
}

if (typeof document !== "undefined" && typeof window !== "undefined") {
  const start = () => {
    const page = document.querySelector("[data-password-recovery-page]");
    if (!page) return;
    const api = window.BreakDishApi;
    if (!api?.request) {
      const status = page.querySelector("[data-password-request-status]");
      setStatus(status, PASSWORD_RECOVERY_MESSAGES.requestUnavailable, "error");
      return;
    }
    installPasswordRecoveryPage(document, window, api);
  };
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start, { once: true });
  else start();
}
