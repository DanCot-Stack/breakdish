import { betterAuth } from "better-auth";
import { Resend } from "resend";
import {
  GUARDED_RESEND_TEST_MAX_SENDS,
  isAllowedGuardedResendRecipient,
  sanitizeResendDeliveryDiagnostic,
  validateGuardedResendEmailTestEnvironment
} from "./guarded-resend-email-test.mjs";
import { isValidEmailAddress } from "./validation.js";

function parseTrustedOrigins(env) {
  const origins = (env.ALLOWED_ORIGINS || "http://localhost:5500,http://127.0.0.1:5500")
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean);
  return origins.map((origin) => {
    let parsed;
    try {
      parsed = new URL(origin);
    } catch {
      throw new Error("ALLOWED_ORIGINS must contain valid website origins.");
    }
    if (!["http:", "https:"].includes(parsed.protocol) || parsed.origin !== origin || parsed.username || parsed.password) {
      throw new Error("ALLOWED_ORIGINS must contain exact website origins without paths.");
    }
    if (env.NODE_ENV === "production" && parsed.protocol !== "https:") {
      throw new Error("ALLOWED_ORIGINS must use HTTPS in production.");
    }
    return parsed.origin;
  });
}

function classifyAuthEmailDeliveryFailure(error, thrown = false) {
  const statusCode = typeof error?.statusCode === "number" &&
    Number.isInteger(error.statusCode) && error.statusCode >= 400 && error.statusCode <= 599
    ? error.statusCode
    : null;

  let category;
  if (statusCode === 401 || statusCode === 403) category = "provider-authorization";
  else if (statusCode === 429) category = "provider-rate-limited";
  else if (statusCode !== null && statusCode >= 500) category = "provider-unavailable";
  else if (statusCode !== null) category = "provider-request-rejected";
  else if (thrown) category = "provider-transport-or-sdk";
  else if (error) category = "provider-rejected";
  else category = "provider-response-invalid";

  return { category, ...(statusCode === null ? {} : { providerStatusCode: statusCode }) };
}

function logAuthEmailDeliveryFailure(operation, error, thrown = false) {
  // Keep the diagnostic on an explicit allowlist. Provider error objects, message
  // bodies, recipients and action URLs can contain private data or live tokens.
  const details = classifyAuthEmailDeliveryFailure(error, thrown);
  const diagnostic = sanitizeResendDeliveryDiagnostic(operation, details.category, details.providerStatusCode);
  if (!diagnostic) return;
  console.error("BREAK DISH authentication email delivery failed.", diagnostic);
  return diagnostic;
}

function createAuthEmailSender(env, resendClient, {
  guardedResendDatabaseIdentityVerified = false,
  onEmailDeliveryDiagnostic = () => {}
} = {}) {
  const apiKey = typeof env.RESEND_API_KEY === "string" ? env.RESEND_API_KEY.trim() : "";
  const from = typeof env.CONTACT_FROM_EMAIL === "string" ? env.CONTACT_FROM_EMAIL.trim() : "";
  const authorizedRecipient = typeof env.RESEND_TEST_RECIPIENT === "string"
    ? env.RESEND_TEST_RECIPIENT.trim()
    : "";
  const realResendTestRequested = env.BREAKDISH_RESEND_REAL_EMAIL_TEST === "1";
  let realResendTest = false;
  if (realResendTestRequested) {
    const configuration = validateGuardedResendEmailTestEnvironment(env, {
      databaseIdentityVerified: guardedResendDatabaseIdentityVerified
    });
    if (!configuration.valid || env.NODE_ENV === "production") {
      throw new Error("The guarded Resend real-email test configuration is not verified.");
    }
    realResendTest = true;
  } else if (env.NODE_ENV !== "production" && (
    (apiKey && (!resendClient || apiKey.startsWith("re_"))) ||
    (from && !from.toLowerCase().endsWith(".test"))
  )) {
    throw new Error("Real authentication email requires the separately guarded Resend test mode.");
  }

  if (!apiKey || !isValidEmailAddress(from)) {
    if (realResendTestRequested) throw new Error("The guarded Resend real-email test configuration is incomplete.");
    return null;
  }

  const resend = resendClient || new Resend(apiKey);
  let providerSendAttempts = 0;
  const reportFailure = (operation, error, thrown = false, fallbackCategory = null) => {
    const diagnostic = fallbackCategory
      ? sanitizeResendDeliveryDiagnostic(operation, fallbackCategory)
      : logAuthEmailDeliveryFailure(operation, error, thrown);
    if (diagnostic) {
      try { onEmailDeliveryDiagnostic(diagnostic); } catch { /* Diagnostics never change auth/email handling. */ }
    }
  };
  return async ({ to, subject, text }, operation) => {
    if (realResendTest && !isAllowedGuardedResendRecipient(to, authorizedRecipient)) {
      reportFailure(operation, null, false, "recipient-not-allowlisted");
      throw new Error("The authentication email could not be sent.");
    }
    if (realResendTest && providerSendAttempts >= GUARDED_RESEND_TEST_MAX_SENDS) {
      reportFailure(operation, null, false, "session-send-limit-reached");
      throw new Error("The authentication email could not be sent.");
    }
    if (realResendTest) providerSendAttempts += 1;

    let result;
    try {
      result = await resend.emails.send({ from, to: [to], subject, text });
    } catch (error) {
      reportFailure(operation, error, true);
      throw new Error("The authentication email could not be sent.");
    }

    if (result?.error || !result?.data?.id) {
      reportFailure(operation, result?.error || null);
      throw new Error("The authentication email could not be sent.");
    }
    return result;
  };
}

export function createAuth({
  env = process.env,
  database,
  resendClient,
  guardedResendDatabaseIdentityVerified = false,
  onEmailDeliveryDiagnostic = () => {}
} = {}) {
  const secret = typeof env.BETTER_AUTH_SECRET === "string" ? env.BETTER_AUTH_SECRET : "";
  const baseURL = typeof env.BETTER_AUTH_URL === "string" ? env.BETTER_AUTH_URL.trim() : "";
  const emailSender = createAuthEmailSender(env, resendClient, {
    guardedResendDatabaseIdentityVerified,
    onEmailDeliveryDiagnostic
  });

  if (!database) throw new Error("DATABASE_URL is required for account services.");
  if (secret.length < 32) throw new Error("BETTER_AUTH_SECRET must contain at least 32 characters.");
  let authUrl;
  try {
    authUrl = new URL(baseURL);
  } catch {
    throw new Error("BETTER_AUTH_URL must be a valid absolute URL.");
  }
  if (!["http:", "https:"].includes(authUrl.protocol) || authUrl.username || authUrl.password ||
    authUrl.pathname !== "/" || authUrl.search || authUrl.hash) {
    throw new Error("BETTER_AUTH_URL must be a valid absolute URL.");
  }
  if (env.NODE_ENV === "production" && authUrl.protocol !== "https:") {
    throw new Error("BETTER_AUTH_URL must use HTTPS in production.");
  }
  if (env.NODE_ENV === "production" && !emailSender) {
    throw new Error("Authentication email delivery must be configured in production.");
  }

  // Return the provider promise so Better Auth's configured callback observes
  // completion or rejection. Better Auth keeps account-enumerating responses
  // neutral and handles callback failures through its own generic logger.
  const dispatchAuthEmail = (message, operation) => emailSender(message, operation);

  return betterAuth({
    appName: "BREAK DISH",
    baseURL,
    secret,
    trustedOrigins: parseTrustedOrigins(env),
    database,
    session: {
      expiresIn: 60 * 60 * 24 * 14,
      disableSessionRefresh: true
    },
    emailAndPassword: {
      enabled: true,
      minPasswordLength: 12,
      maxPasswordLength: 128,
      // A password reset may follow account compromise; invalidate every session
      // so a previously stolen session cannot remain authenticated.
      revokeSessionsOnPasswordReset: true,
      requireEmailVerification: Boolean(emailSender),
      ...(emailSender ? {
        sendResetPassword: async ({ user, url }) => dispatchAuthEmail({
          to: user.email,
          subject: "Reset your BREAK DISH password",
          text: `Use this link to reset your password. It expires shortly.\n\n${url}\n\nIf you did not request this, you can ignore this email.`
        }, "password-reset")
      } : {})
    },
    ...(emailSender ? {
      emailVerification: {
        sendOnSignUp: true,
        expiresIn: 60 * 60,
        sendVerificationEmail: async ({ user, url }) => dispatchAuthEmail({
          to: user.email,
          subject: "Verify your BREAK DISH account",
          text: `Use this link to verify your email address. It expires in one hour.\n\n${url}\n\nIf you did not create this account, you can ignore this email.`
        }, "verification")
      }
    } : {}),
    rateLimit: {
      enabled: true,
      storage: "database",
      window: 60,
      max: 60,
      customRules: {
        "/sign-up/email": { window: 60 * 60, max: 5 },
        "/sign-in/email": { window: 60, max: 8 },
        "/request-password-reset": { window: 60 * 60, max: 5 },
        "/send-verification-email": { window: 60 * 60, max: 3 }
      }
    },
    advanced: {
      useSecureCookies: env.NODE_ENV === "production"
    }
  });
}
