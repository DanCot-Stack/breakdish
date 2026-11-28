import { isSyntheticProfileBrowserEmail } from "./super-admin-profile-browser-safety.mjs";

/** A test-only Resend-compatible client that can deliver only into controller IPC. */
export function createSuperAdminProfileBrowserMailClient(sendToMailbox, reportFailure = () => {}) {
  if (typeof sendToMailbox !== "function") throw new TypeError("The local test mailbox transport is invalid.");
  if (typeof reportFailure !== "function") throw new TypeError("The local test mailbox diagnostic is invalid.");

  return {
    emails: {
      async send(message) {
        const recipient = Array.isArray(message?.to) && message.to.length === 1 ? message.to[0] : null;
        if (!isSyntheticProfileBrowserEmail(recipient) ||
            typeof message.subject !== "string" || message.subject.length > 200 ||
            typeof message.text !== "string" || message.text.length > 16_384) {
          throw new Error("The guarded test mailbox rejected the message.");
        }

        let accepted = false;
        try {
          accepted = await sendToMailbox({
            type: "test-email",
            to: recipient,
            subject: message.subject,
            text: message.text
          });
        } catch {
          accepted = false;
        }
        if (accepted !== true) {
          try { await reportFailure("local-test-mailbox-delivery-failed"); } catch { /* Keep failure diagnostics sanitized. */ }
          throw new Error("The guarded test mailbox did not accept the message.");
        }

        return { data: { id: "local-profile-browser-mail" }, error: null };
      }
    }
  };
}
