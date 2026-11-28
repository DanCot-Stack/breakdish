export function buildPracticeInvitationPayload({ formatName, raceTo }) {
  const target = Number(raceTo);
  if (!Number.isInteger(target) || target < 1 || target > 250) {
    throw new RangeError("Choose a Race-to target from 1 to 250.");
  }
  const name = typeof formatName === "string" ? formatName.trim() : "";
  if (!name || name.length > 120) throw new RangeError("Enter a format name of 1 to 120 characters.");
  return {
    formatName: name,
    raceTo: target,
    frames: Array.from({ length: (2 * target) - 1 }, (_, index) => ({ frameNumber: index + 1, type: "singles" }))
  };
}

const MUTATING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

function setFeedback(element, message, state = "") {
  if (!element) return;
  element.textContent = message;
  element.dataset.state = state;
}

function makeButton(label, action, callback) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "button button-quiet button-compact";
  button.textContent = label;
  button.addEventListener("click", callback);
  button.dataset.practiceAction = action;
  return button;
}

function invitationStatusText(invitation) {
  if (invitation.status === "pending" && invitation.role === "creator") return "Waiting for the invited player to respond.";
  if (invitation.status === "accepted_pending_creator" && invitation.role === "creator") return "The player accepted. Review and confirm to create the session.";
  if (invitation.status === "accepted_pending_creator") return "You accepted. The creator must confirm before a Practice Match is created.";
  if (invitation.status === "declined") return "The invitation was declined.";
  if (invitation.status === "cancelled") return "The invitation was cancelled.";
  if (invitation.status === "expired") return "The invitation expired.";
  if (invitation.status === "consumed") return "Practice session created.";
  return "Invitation status unavailable.";
}

function initPracticeInvitations() {
  const form = document.querySelector("[data-practice-create]");
  if (!form) return;
  const status = document.querySelector("[data-practice-auth-status]");
  const claimForm = document.querySelector("[data-practice-claim]");
  const listSection = document.querySelector("[data-practice-invitations]");
  const items = document.querySelector("[data-practice-invitation-items]");
  const share = document.querySelector("[data-practice-share]");
  const shareToken = document.querySelector("[data-practice-share-token]");
  const api = window.BreakDishApi;
  if (!api?.request) {
    setFeedback(status, "Practice invitations are unavailable because the site API is not configured.", "error");
    return;
  }
  const request = async (path, options = {}) => {
    const method = typeof options.method === "string" ? options.method.toUpperCase() : "GET";
    let result;
    try {
      result = await api.request(path, {
        ...options,
        headers: { "Content-Type": "application/json", ...(options.headers || {}) }
      });
    } catch (error) {
      if (MUTATING_METHODS.has(method) && error && typeof error === "object" && error.breakDishActionOutcomeUnknown === true) {
        error.actionOutcomeUnknown = true;
      }
      throw error;
    }
    const { response, payload } = result;
    if (!response.ok) {
      const error = new Error(payload.error || "We could not complete that Practice invitation action.");
      const method = typeof options.method === "string" ? options.method.toUpperCase() : "GET";
      if (MUTATING_METHODS.has(method) && response.status >= 500) error.actionOutcomeUnknown = true;
      throw error;
    }
    return payload;
  };
  const refresh = async () => {
    const result = await request("/api/me/practice-invitations");
    items.replaceChildren();
    for (const invitation of result.invitations || []) {
      const card = document.createElement("article");
      card.className = "practice-invitation-card";
      const title = document.createElement("strong");
      title.textContent = invitation.otherPlayerName
        ? `${invitation.formatName} · ${invitation.otherPlayerName}`
        : invitation.formatName;
      const detail = document.createElement("p");
      detail.textContent = `${invitationStatusText(invitation)} Race to ${invitation.raceTo}. Expires ${new Date(invitation.expiresAt).toLocaleString()}.`;
      card.append(title, detail);
      if (invitation.status === "consumed" && invitation.matchId) {
        const matchLink = document.createElement("a");
        matchLink.className = "text-link";
        matchLink.href = `match.html?id=${encodeURIComponent(invitation.matchId)}`;
        matchLink.textContent = "Open saved Practice Match ↗";
        card.append(matchLink);
      }
      if (invitation.status === "accepted_pending_creator" && invitation.role === "creator") {
        card.append(makeButton("Confirm and create session", "confirm", async (event) => {
          const button = event.currentTarget;
          let matchCreationConfirmed = false;
          button.disabled = true;
          try {
            const created = await request(`/api/me/practice-invitations/${encodeURIComponent(invitation.id)}/confirm`, { method: "POST", body: "{}" });
            const matchId = created.match?.match?.id || created.match?.id;
            if (!matchId) {
              const error = new Error("The server did not return a usable saved Practice Match reference.");
              error.actionOutcomeUnknown = true;
              throw error;
            }
            matchCreationConfirmed = true;
            setFeedback(status, "Practice Match created and saved.", "success");
            await refresh();
          } catch (error) {
            const outcomeUnknown = matchCreationConfirmed || error instanceof TypeError || error.actionOutcomeUnknown === true;
            if (outcomeUnknown) {
              button.disabled = true;
              button.textContent = "Status unknown — do not retry";
              setFeedback(status, matchCreationConfirmed
                ? "The Practice Match was created, but invitation status could not be refreshed. Do not confirm again. Refresh this page and check for the saved match."
                : "The Practice Match may have been created. Do not confirm again until you refresh invitations and check its status. If unclear, screenshot the BREAK DISH error notice and contact the owner.", "error");
            } else {
              button.disabled = false;
              setFeedback(status, error.message, "error");
            }
          }
        }));
      }
      if (["pending", "accepted_pending_creator"].includes(invitation.status) && invitation.role === "creator") {
        card.append(makeButton("Cancel invitation", "cancel", async (event) => {
          const button = event.currentTarget;
          let cancellationConfirmed = false;
          button.disabled = true;
          try {
            await request(`/api/me/practice-invitations/${encodeURIComponent(invitation.id)}`, { method: "DELETE" });
            cancellationConfirmed = true;
            await refresh();
            setFeedback(status, "Invitation cancelled.", "success");
          } catch (error) {
            const outcomeUnknown = cancellationConfirmed || error instanceof TypeError || error.actionOutcomeUnknown === true;
            if (outcomeUnknown) {
              button.disabled = true;
              button.textContent = "Status unknown — refresh invitations";
              setFeedback(status, cancellationConfirmed
                ? "The invitation was cancelled, but its updated status could not be loaded. Refresh invitations before taking another action."
                : "The cancellation may have completed. Do not submit it again until you refresh invitations and check the status.", "error");
            } else {
              button.disabled = false;
              setFeedback(status, error.message, "error");
            }
          }
        }));
      }
      items.append(card);
    }
    if (!items.childElementCount) {
      const empty = document.createElement("p");
      empty.textContent = "You have no Practice invitations yet.";
      items.append(empty);
    }
  };

  request("/api/me").then(async (account) => {
    if (!account.user?.id) throw new Error("Sign in with a registered player account to create or respond to Practice invitations.");
    form.hidden = false;
    claimForm.hidden = false;
    listSection.hidden = false;
    setFeedback(status, "Signed in. Practice invitations are private to their participants.", "success");
    await refresh();
  }).catch((error) => {
    setFeedback(status, error.message, "error");
    if (error.message.toLowerCase().includes("sign in")) {
      const login = document.createElement("a");
      login.href = "login.html?next=practice.html";
      login.className = "text-link";
      login.textContent = "Log in to use Practice invitations";
      status.append(document.createElement("br"), login);
    }
  });

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!form.reportValidity()) return;
    const submit = form.querySelector("[type=submit]");
    const feedback = document.querySelector("[data-practice-create-feedback]");
    if (form.dataset.outcomeUnknown === "true") return;
    submit.disabled = true;
    let invitationAccepted = false;
    share.hidden = true;
    setFeedback(feedback, "Creating a private invitation…", "pending");
    try {
      const payload = buildPracticeInvitationPayload({
        formatName: form.elements.formatName.value,
        raceTo: form.elements.raceTo.value
      });
      const result = await request("/api/me/practice-invitations", { method: "POST", body: JSON.stringify(payload) });
      if (!result.invitation?.id || typeof result.shareToken !== "string") {
        const error = new Error("The server did not return a complete saved invitation confirmation.");
        error.actionOutcomeUnknown = true;
        throw error;
      }
      invitationAccepted = true;
      form.dataset.outcomeUnknown = "true";
      shareToken.value = result.shareToken;
      share.hidden = false;
      shareToken.focus();
      shareToken.select();
      setFeedback(feedback, "Invitation created. Copy the code now; it will not be shown again.", "success");
      await refresh();
      delete form.dataset.outcomeUnknown;
      submit.disabled = false;
    } catch (error) {
      const outcomeUnknown = invitationAccepted || error instanceof TypeError || error.actionOutcomeUnknown === true;
      if (outcomeUnknown) {
        form.dataset.outcomeUnknown = "true";
        submit.disabled = true;
        submit.textContent = "Status unknown — do not retry";
        setFeedback(feedback, invitationAccepted
          ? "The invitation was created, but its status could not be refreshed. Do not create it again. Keep the displayed one-time code and refresh invitations to verify the record."
          : "The invitation may have been created. Do not submit again until you refresh invitations and confirm its status. If unclear, screenshot the BREAK DISH error notice and contact the owner.", "error");
      } else {
        setFeedback(feedback, error.message, "error");
        submit.disabled = false;
      }
    }
  });

  document.querySelector("[data-practice-copy]")?.addEventListener("click", async () => {
    const feedback = document.querySelector("[data-practice-share-feedback]");
    try {
      await navigator.clipboard.writeText(shareToken.value);
      setFeedback(feedback, "Invitation code copied. Share it only with the intended player.", "success");
    } catch {
      shareToken.focus();
      shareToken.select();
      setFeedback(feedback, "The code is selected. Copy it and share it only with the intended player.", "pending");
    }
  });

  claimForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!claimForm.reportValidity()) return;
    const feedback = document.querySelector("[data-practice-claim-feedback]");
    const preview = document.querySelector("[data-practice-preview]");
    const submit = claimForm.querySelector("[type=submit]");
    const token = claimForm.elements.token.value.trim();
    submit.disabled = true;
    preview.hidden = true;
    setFeedback(feedback, "Checking invitation…", "pending");
    try {
      const result = await request("/api/practice-invitations/preview", { method: "POST", body: JSON.stringify({ token }) });
      const heading = document.createElement("strong");
      heading.textContent = `Practice invitation from ${result.invitation.creatorName}`;
      const detail = document.createElement("p");
      detail.textContent = `${result.invitation.formatName}. Race to ${result.invitation.raceTo}. Accepting lets the creator review your account name before creating a session.`;
      const accept = makeButton("Accept invitation", "accept", () => respond("accept"));
      const decline = makeButton("Decline invitation", "decline", () => respond("decline"));
      preview.replaceChildren(heading, detail, accept, decline);
      preview.hidden = false;
      setFeedback(feedback, "Review the invitation, then accept or decline.", "success");
      async function respond(decision) {
        accept.disabled = true;
        decline.disabled = true;
        let decisionConfirmed = false;
        try {
          const response = await request("/api/practice-invitations/respond", {
            method: "POST", body: JSON.stringify({ token, decision })
          });
          decisionConfirmed = true;
          claimForm.elements.token.value = "";
          preview.hidden = true;
          setFeedback(feedback, response.status === "declined"
            ? "Invitation declined. No Practice Match was created."
            : "Invitation accepted. The creator must confirm before a Practice Match is created.", "success");
          await refresh();
        } catch (error) {
          const outcomeUnknown = decisionConfirmed || error instanceof TypeError || error.actionOutcomeUnknown === true;
          if (outcomeUnknown) {
            accept.disabled = true;
            decline.disabled = true;
            setFeedback(feedback, decisionConfirmed
              ? "Your invitation response was accepted, but its status could not be refreshed. Do not respond again. Refresh this page and check the invitation list."
              : "Your invitation response may have been saved. Do not accept or decline again until you refresh and check its status.", "error");
          } else {
            accept.disabled = false;
            decline.disabled = false;
            setFeedback(feedback, error.message, "error");
          }
        }
      }
    } catch (error) { setFeedback(feedback, error.message, "error"); }
    finally { submit.disabled = false; }
  });
}

if (typeof document !== "undefined") {
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", initPracticeInvitations, { once: true });
  else initPracticeInvitations();
}
