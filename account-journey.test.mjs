import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { getMoreNavigationRoutes } from "./responsive-navigation.mjs";

const projectRoot = new URL("./", import.meta.url);
const readProjectFile = (name) => readFile(new URL(name, projectRoot), "utf8");

test("Sign Up, Login and Password Recovery expose a consistent account route", async () => {
  const [signup, login, recovery, client] = await Promise.all([
    readProjectFile("signup.html"), readProjectFile("login.html"),
    readProjectFile("password-reset.html"), readProjectFile("script.js")
  ]);

  for (const page of [signup, login, recovery]) {
    assert.match(page, /class="site-header/);
    assert.match(page, /id="primary-nav"/);
    assert.match(page, /assets\/break-dish-pool-league-emblem\.png/);
    assert.match(page, /href="login\.html"/);
    assert.match(page, /href="signup\.html"/);
    assert.match(page, /<script src="script\.js" defer>/,
      "Account pages use the shared initializer that installs responsive navigation.");
    assert.match(page, /<a class="skip-link" href="#main">/);
  }

  const signedOutNavigation = getMoreNavigationRoutes();
  const signedInNavigation = getMoreNavigationRoutes({ signedIn: true });
  assert.ok(!signedOutNavigation.some(({ href }) => href === "player-statistics.html"),
    "Signed-out visitors do not receive the authenticated My Account route.");
  assert.ok(signedInNavigation.some(({ label, href, requiresSignIn }) =>
    label === "My Account" && href === "player-statistics.html" && requiresSignIn === true),
  "The shared responsive-navigation module supplies My Account only after sign-in.");
  assert.ok(signedInNavigation.some(({ label, href, requiresSignIn }) =>
    label === "Account Settings" && href === "account.html" && requiresSignIn === true),
  "The existing protected account editor remains reachable as Account Settings.");

  assert.match(signup, /data-auth-form="signup"/);
  assert.match(signup, /name="name"[^>]*required/);
  assert.match(signup, /name="email"[^>]*required/);
  assert.match(signup, /name="password"[^>]*minlength="12"/);
  assert.match(signup, /href="login\.html" data-auth-switch>Log in/i);
  assert.match(login, /data-auth-form="login"/);
  assert.match(login, /href="password-reset\.html">Forgot your password\?/);
  assert.doesNotMatch(login, /href="password-reset\.html"[^>]*data-auth-switch/,
    "Forgot Password must retain its direct recovery-page destination.");
  assert.match(login, /href="signup\.html" data-auth-switch>Sign up/i,
    "Only the Login-to-Sign-Up switch receives the authentication continuation target.");
  assert.match(client, /form\.querySelector\("\[data-auth-switch\]"\)/,
    "The auth-form handler must not rewrite unrelated member links such as Forgot Password.");
  assert.match(login, /name="rememberMe"/);
  assert.match(recovery, /data-password-request-form/);
  assert.match(recovery, /data-password-reset-form/);

  assert.match(client, /"\/api\/auth\/sign-up\/email"/);
  assert.match(client, /"\/api\/auth\/sign-in\/email"/);
  assert.match(client, /return "http:\/\/127\.0\.0\.1:3001"/,
    "The local browser uses the same IPv4 loopback address on which the guarded API listens.");
  assert.match(client, /const \{ response: sessionResponse \} = await apiRequest\("\/api\/me"\)/);
  assert.match(client, /function getSafeNextPage\(candidate\)/);
  assert.match(client, /const fallback = "player-statistics\.html"/);
  assert.match(client, /accountLink\.href = "player-statistics\.html"/);
  assert.match(client, /mobileAccountLink\.href = "player-statistics\.html"/);
  assert.match(client, /"account\.html"/,
    "An explicit protected edit-page return target remains allowlisted.");
  assert.match(client, /Sign-in requires a verified email address/);
  assert.match(client, /does not confirm account creation or email delivery/);
  assert.match(client, /sessionResponse\.status === 401/,
    "Only the verification-required response should enter the neutral verification state.");
  assert.match(client, /couldn't verify your sign-in status/,
    "Other session-check failures must not be misreported as verification-required success.");
});

test("email verification redirects to a clear safe login result", async () => {
  const client = await readProjectFile("script.js");
  const authForm = client.slice(
    client.indexOf('document.querySelectorAll("[data-auth-form]")'),
    client.indexOf('const signupNameInput = document.querySelector("#signup-name")')
  );

  assert.match(authForm, /callbackURL:\s*window\.location\.origin\s*\+\s*"\/login\.html\?email-verified=1"/,
    "New verification links should return players to the login form rather than a generic homepage.");
  assert.match(authForm, /if \(loginQuery\.has\("error"\)\)[\s\S]*?couldn't verify that link[\s\S]*?else if \(loginQuery\.get\("email-verified"\) === "1"\)[\s\S]*?Your email is verified\. Please log in to continue\./,
    "Login should show a fixed safe outcome for expired/invalid links and successful verification.");
  assert.doesNotMatch(authForm, /loginQuery\.get\("error"\)[^\n]*setStatus\(status,[^\n]*loginQuery/,
    "Raw Better Auth error codes must never be shown to the player.");
});

test("Account profile and logout use only the signed-in user's existing API routes", async () => {
  const [account, client, server] = await Promise.all([
    readProjectFile("account.html"), readProjectFile("script.js"), readProjectFile("api/server.js")
  ]);

  assert.match(account, /data-account-page/);
  assert.match(account, /data-account-status[^>]*role="status"/);
  assert.match(account, /data-account-retry/);
  assert.match(account, /data-profile-form/);
  assert.match(account, /data-profile-status[^>]*role="status"/);
  assert.match(account, /data-logout/);
  assert.match(account, /Your player profile is private to your account/);
  assert.doesNotMatch(account, /name="(?:dateOfBirth|dob|phone|venue|photo|profileImage)"/i,
    "Unsupported private registration fields are not collected without backend and safeguarding approval.");

  assert.match(client, /apiRequest\("\/api\/me\/profile"\)/);
  assert.match(client, /apiRequest\("\/api\/me\/profile",\s*\{\s*method: "PUT"/);
  assert.match(client, /profileForm\.elements\.displayName\.value = profile\.displayName/);
  assert.match(client, /window\.location\.replace\("login\.html\?next=account\.html"\)/);
  assert.match(client, /"\/api\/auth\/sign-out"/);
  assert.match(client, /window\.location\.assign\("login\.html\?signed-out=1"\)/);
  assert.match(client, /You are still signed in\. Please try again/);

  const profileGet = server.slice(server.indexOf('app.get("/api/me/profile"'), server.indexOf('app.get("/api/me/statistics"'));
  const profilePut = server.slice(server.indexOf('app.put("/api/me/profile"'), server.indexOf('app.get("/api/leagues"'));
  assert.match(profileGet, /if \(!session\) return res\.status\(401\)/);
  assert.match(profileGet, /profiles\.getOrCreate\(session\.user\.id/);
  assert.match(profilePut, /if \(!session\) return res\.status\(401\)/);
  assert.match(profilePut, /profiles\.update\(session\.user\.id/);
});

test("auth forms prevent a duplicate registration or sign-in after an unknown outcome", async () => {
  const client = await readProjectFile("script.js");
  const authFlow = client.slice(
    client.indexOf('document.querySelectorAll("[data-auth-form]")'),
    client.indexOf('const signupNameInput = document.querySelector("#signup-name")')
  );

  assert.ok(authFlow.length > 0, "The authentication form handler must be present.");
  assert.match(authFlow, /if \(response\.status >= 500\) authOutcomeUnknown = true/,
    "A server failure after a mutating auth request must be treated as an unknown outcome.");
  assert.match(client, /if \(mutatingApiMethods\.has\(method\.toUpperCase\(\)\)\)[\s\S]*?error\.breakDishActionOutcomeUnknown = true/,
    "Aborted or otherwise rejected fetches for mutating requests must be marked as uncertain.");
  assert.match(authFlow, /error\?\.breakDishActionOutcomeUnknown === true/);
  assert.match(authFlow, /if \(error instanceof TypeError \|\| error\?\.breakDishActionOutcomeUnknown === true\) authOutcomeUnknown = true/,
    "A rejected transport on an authentication mutation must not invite a duplicate request.");
  assert.match(authFlow, /signupRequestAccepted = true/,
    "A successful registration response must prevent re-submitting the registration form.");
  assert.match(authFlow, /Do not submit registration again/);
  assert.match(authFlow, /Do not submit the form again yet/);
  assert.match(authFlow, /if \(submitButton && !authSubmissionLocked\)/,
    "Only known-safe failures should re-enable submission.");
  assert.doesNotMatch(authFlow, /details are still here; please try again/i,
    "Ambiguous auth writes must not display retry guidance.");
});

test("Core Pilot account scenario is prepared for isolated email verification and persistence checks", async () => {
  const [scenario, authFactory, harness] = await Promise.all([
    readProjectFile("api/core-pilot.integration.test.js"),
    readProjectFile("api/auth-factory.js"),
    readProjectFile("tools/test-migration-runner-local.ps1")
  ]);
  const accountScenarioTitle = "core pilot 1/5: account registration, authentication and private profile";
  assert.ok(scenario.includes(`test("${accountScenarioTitle}"`),
    "The exact account scenario selected by the guarded harness must exist in the integration test source.");
  assert.ok(harness.includes(`'^${accountScenarioTitle}$'`),
    "The guarded AccountJourneyOnly selector must remain anchored to the account scenario title.");
  assert.match(harness, /\$accountJourneyScenarioOutputVerified = \$testText\.Contains\(\$accountJourneyExpectedScenarioTitle\)/,
    "The guarded selector must reject a file-level pass when the selected scenario title is absent from output.");
  assert.match(authFactory, /revokeSessionsOnPasswordReset:\s*true/,
    "Password recovery must revoke sessions that may have been compromised.");
  const requirements = [
    [/function safeDisposableUrl\(value\)/, "The scenario must retain its exact local TLS-target guard."],
    [/testDatabaseUrl/, "The scenario must use only the harness-supplied database target."],
    [/no network client and never uses a real email provider/, "Email delivery must remain locally stubbed."],
    [/async send\(message\)/, "The local test mail adapter must capture messages."],
    [/async function createPendingPlayer\(label\)/, "Registration must be exercised without an assumed session."],
    [/Unverified registration must not create a signed-in session/, "The unverified response must have no token."],
    [/unverified account must not create an authenticated session/i, "Login must be blocked before verification."],
    [/verificationReplay/, "The valid verification-link replay behavior must be checked."],
    [/const otherPlayer = await registerPlayer/, "The scenario must create two separate accounts."],
    [/caller-supplied account identifier must not switch/, "Profile ownership must remain session-scoped."],
    [/spawn\(process\.execPath, \[workerPath\][\s\S]*?await stopAccountApiProcess\(accountProcess\)[\s\S]*?startAccountApiProcess\(\)[\s\S]*?assert\.notEqual\(restartedProcess\.processId, firstProcessId/, "The account-only scenario must stop one real API OS process and start a distinct process against the same disposable database."],
    [/reverseCrossAccountRead[\s\S]*?reverseCrossAccountWrite/, "Both players' profile isolation must be checked in both directions."],
    [/UPDATE "session" SET "expiresAt"/, "Expired persistent sessions must be rejected."],
    [/UPDATE verification SET "expiresAt"/, "Expired password-reset tokens must be rejected."],
    [/A consumed password-reset token must not be reusable/, "Password-reset token replay must be rejected."],
    [/successful password reset must revoke every session issued before the reset/, "The disposable account scenario must verify that reset revokes prior sessions."],
    [/Known and unknown addresses must receive the same password-reset response/, "Password recovery must resist account enumeration."],
    [/Logout must invalidate the current session/, "Logout must invalidate the current session."]
  ];
  for (const [pattern, message] of requirements) assert.ok(pattern.test(scenario), message);
  assert.ok(!/new Resend\(/.test(scenario),
    "The Core Pilot's test email path must never instantiate a network email provider.");
});

test("AccountJourneyOnly keeps eager auth imports provider-free and injects only the local mail sink", async () => {
  const [scenario, worker] = await Promise.all([
    readProjectFile("api/core-pilot.integration.test.js"),
    readProjectFile("api/core-pilot-account-server.mjs")
  ]);
  const workerEnvironment = scenario.slice(
    scenario.indexOf("function buildAccountWorkerEnvironment()"),
    scenario.indexOf("async function startAccountApiProcess()")
  );
  const testSetup = scenario.slice(
    scenario.indexOf("before(async () => {"),
    scenario.indexOf("after(async () => {")
  );

  assert.match(workerEnvironment, /childEnv\.RESEND_API_KEY = ""/,
    "The account API worker must not inherit a provider-shaped key before auth.js is imported.");
  assert.match(testSetup, /process\.env\.RESEND_API_KEY = "";[\s\S]*?import\("\.\/auth\.js"\)/,
    "The parent test process must clear provider credentials before the eager auth module import.");
  assert.match(testSetup, /if \(accountJourneyOnly\) return;[\s\S]*?process\.env\.RESEND_API_KEY = LOCAL_TEST_EMAIL_ADAPTER_KEY;[\s\S]*?resendClient: testResendClient/,
    "The non-account Core Pilot auth instance must use the in-memory adapter sentinel only after module initialization.");
  assert.doesNotMatch(scenario, /re_synthetic_test_key_not_for_delivery/,
    "A provider-shaped synthetic key must not be used by the account integration fixture.");
  assert.match(worker, /const LOCAL_MAIL_ADAPTER_KEY = "breakdish-local-no-network-test-adapter"/);
  assert.match(worker, /const localMailAdapterActive = !realResendEmailTest &&[\s\S]*?typeof resendClient\?\.emails\?\.send === "function"/);
  assert.match(worker, /RESEND_API_KEY: LOCAL_MAIL_ADAPTER_KEY/,
    "The worker injects the sentinel only alongside its local mail adapter.");
});
