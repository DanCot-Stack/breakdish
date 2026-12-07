const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const REVISION = /^(0|[1-9][0-9]{0,18})$/u;

function safeNotification(row) {
  if (!row || typeof row !== "object" || !UUID.test(row.id || "") || !UUID.test(row.matchId || "") ||
      !REVISION.test(String(row.resultRevision ?? "")) ||
      (row.readAt !== null && row.readAt !== undefined && typeof row.readAt !== "string") ||
      typeof row.sentAt !== "string" || !Number.isFinite(Date.parse(row.sentAt))) {
    throw new Error("notification-data-invalid");
  }
  return Object.freeze({
    id: row.id,
    matchId: row.matchId,
    resultRevision: String(row.resultRevision),
    sentAt: new Date(row.sentAt).toISOString(),
    readAt: row.readAt ? new Date(row.readAt).toISOString() : null
  });
}

export function createMatchResultNotificationsClient(request) {
  if (typeof request !== "function") throw new TypeError("A BREAK DISH API request function is required.");
  return Object.freeze({
    async load() {
      const capability = await request("/api/me/match-result-notifications/capability", { cache: "no-store" });
      if (!capability.response.ok) return Object.freeze({ enabled: false, notifications: [] });
      if (capability.payload?.enabled !== true) return Object.freeze({ enabled: false, notifications: [] });
      const result = await request("/api/me/match-result-notifications", { cache: "no-store" });
      if (!result.response.ok || !Array.isArray(result.payload?.notifications)) throw new Error("notification-inbox-unavailable");
      return Object.freeze({ enabled: true, notifications: Object.freeze(result.payload.notifications.map(safeNotification)) });
    },

    async markRead(notificationId) {
      if (typeof notificationId !== "string" || !UUID.test(notificationId)) throw new Error("notification-id-invalid");
      const result = await request(`/api/me/match-result-notifications/${encodeURIComponent(notificationId)}/read`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}"
      });
      if (!result.response.ok || result.payload?.updated !== true) throw new Error("notification-read-unconfirmed");
      return true;
    }
  });
}

function element(documentRef, tag, className, text) {
  const node = documentRef.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function formatSentAt(value) {
  return new Intl.DateTimeFormat("en-GB", { dateStyle: "medium", timeStyle: "short" }).format(new Date(value));
}

function renderNotifications(documentRef, list, notifications) {
  list.replaceChildren();
  if (!notifications.length) {
    list.append(element(documentRef, "p", "statistics-empty", "No match result notifications yet."));
    return;
  }
  for (const notification of notifications) {
    const card = element(documentRef, "article", "player-history-card match-result-notification");
    const text = element(documentRef, "div", "");
    const title = notification.readAt
      ? "Match result shared with you"
      : "New match result shared with you";
    text.append(element(documentRef, "h3", "", title));
    text.append(element(documentRef, "p", "", `Received ${formatSentAt(notification.sentAt)}.`));
    const actions = element(documentRef, "div", "match-result-notification-actions");
    const open = element(documentRef, "a", "text-link", "Open match result ↗");
    open.href = `match.html?id=${encodeURIComponent(notification.matchId)}`;
    actions.append(open);
    if (!notification.readAt) {
      const markRead = element(documentRef, "button", "button button-quiet", "Mark as read");
      markRead.type = "button";
      markRead.dataset.markNotificationRead = notification.id;
      actions.append(markRead);
    }
    card.append(text, actions);
    list.append(card);
  }
}

export function installMatchResultNotifications({ document: documentRef, root, api } = {}) {
  const section = root?.querySelector?.("[data-match-notifications]");
  const status = root?.querySelector?.("[data-match-notifications-status]");
  const list = root?.querySelector?.("[data-match-notifications-list]");
  const refresh = root?.querySelector?.("[data-match-notifications-refresh]");
  if (!section || !status || !list || !refresh || typeof api?.request !== "function") return false;
  const client = createMatchResultNotificationsClient((...args) => api.request(...args));
  let loading = false;

  const load = async () => {
    if (loading) return;
    loading = true;
    refresh.disabled = true;
    status.dataset.state = "pending";
    status.textContent = "Checking your match notifications…";
    try {
      const result = await client.load();
      if (!result.enabled) {
        list.replaceChildren();
        status.dataset.state = "unavailable";
        status.textContent = "Match notifications are not available yet.";
        return;
      }
      renderNotifications(documentRef, list, result.notifications);
      status.dataset.state = "success";
      status.textContent = `${result.notifications.length} match notification(s) loaded from your account.`;
    } catch {
      list.replaceChildren();
      status.dataset.state = "error";
      status.textContent = "Match notifications could not be loaded. Refresh to check again.";
    } finally {
      loading = false;
      refresh.disabled = false;
    }
  };

  refresh.addEventListener("click", () => { void load(); });
  list.addEventListener("click", async (event) => {
    const button = event.target?.closest?.("[data-mark-notification-read]");
    if (!button || !list.contains(button) || loading) return;
    button.disabled = true;
    status.dataset.state = "pending";
    status.textContent = "Updating notification…";
    try {
      await client.markRead(button.dataset.markNotificationRead);
      await load();
    } catch {
      button.disabled = false;
      status.dataset.state = "error";
      status.textContent = "We could not confirm that update. Refresh your notifications before trying again.";
    }
  });
  section.hidden = false;
  void load();
  return true;
}
