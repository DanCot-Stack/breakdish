import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const page = await readFile(new URL("../signup.html", import.meta.url), "utf8");
const styles = await readFile(new URL("../styles.css", import.meta.url), "utf8");
const script = await readFile(new URL("../script.js", import.meta.url), "utf8");

test("Design 12 registration composition and supported account form are present", () => {
  assert.match(page, /class="design12-signup-page"/);
  assert.match(page, /class="design12-registration"/);
  assert.match(page, /class="design12-preview-card"/);
  assert.match(page, /class="design12-form-card"/);
  assert.match(page, /class="design12-rules-column"/);
  assert.match(page, /Create Your <span>Player<\/span> Account/);
  assert.doesNotMatch(page, /MAKE YOUR/i);
  assert.match(page, /data-auth-form="signup"/);
  assert.match(page, /name="name"[^>]*required/);
  assert.match(page, /name="email"[^>]*required/);
  assert.match(page, /name="password"[^>]*required/);
  assert.match(page, /name="password-confirm"[^>]*required/);
  assert.match(page, /Email verification is required before a sign-in session is created/);
  assert.match(page, /data-signup-profile-preview-name/);
  assert.match(page, /data-signup-name-display-preview/);
  assert.match(page, /design12-biography-placeholder/);
});

test("unsupported Design 12 profile details are clearly unavailable and not submitted as fields", () => {
  for (const label of ["Nickname", "Phone Number", "Town", "Club / Practice Venue", "Private Date of Birth", "Player Photo"]) {
    assert.ok(page.includes(label), `Design 12 gap is identified: ${label}`);
  }
  assert.match(page, /Unsupported profile details are not collected here/i);
  assert.doesNotMatch(page, /<input\b[^>]*name="(?:nickname|phone|dateOfBirth|dob|town|homeVenue|biography|photo)"/i);
  assert.doesNotMatch(page, /type="file"/i);
  assert.match(script, /kind === "signup"\s*\? \{ name: values\.get\("name"\)\.trim\(\), email: values\.get\("email"\)\.trim\(\), password: values\.get\("password"\)/);
  assert.match(script, /signupNameInput\.addEventListener\("input", updateSignupNamePreview\)/,
    "The name preview uses the supported name field without creating another submitted field.");
  assert.match(script, /signupNameDisplayPreview\.textContent = name \|\| "Your name will appear after registration"/);
  assert.match(page, /role="note" aria-label="Nickname is not collected during registration"/);
});

test("browser validation failures announce a visible form error before any API request", () => {
  const submitHandler = script.slice(script.indexOf('form.addEventListener("submit"'));
  assert.match(submitHandler, /if \(!form\.reportValidity\(\)\) \{\s*setStatus\(status, "Please complete the required fields and make sure both passwords match\.", "error"\);\s*return;\s*\}/);
  assert.ok(submitHandler.indexOf("setStatus(status, \"Please complete") < submitHandler.indexOf("const values = new FormData(form)"));
});

test("an HTTP 5xx signup response stays on the error path and cannot report a successful account", () => {
  const responseHandling = script.slice(
    script.indexOf("if (!response.ok) {", script.indexOf('const path = kind === "signup"')),
    script.indexOf("} catch (error)", script.indexOf('const path = kind === "signup"'))
  );
  assert.match(responseHandling, /if \(!response\.ok\)[\s\S]*?throw new Error\(message\)/);
  assert.ok(responseHandling.indexOf("throw new Error(message)") < responseHandling.indexOf('setStatus(status, kind === "signup" ? "Your account is ready'));
  assert.match(responseHandling, /response\.status < 500/);
});

test("Design 12 registration styling includes desktop panels and narrow-screen reflow", () => {
  assert.match(styles, /\.design12-registration\s*\{[\s\S]*?grid-template-areas: "preview form rules"/);
  assert.match(styles, /assets\/homepage\/BREAK_DISH_Hero_8Ball\.png/,
    "The signup page uses the existing BREAK DISH UK 8-ball artwork rather than generic green-felt imagery.");
  assert.match(styles, /@media \(max-width: 760px\)\s*\{[\s\S]*?\.design12-signup-page/);
  assert.match(styles, /@media \(max-width: 390px\)\s*\{[\s\S]*?\.design12-registration/);
  assert.match(styles, /:focus-within/);
  const designStyles = styles.slice(styles.indexOf("/* Design 12 —"), styles.indexOf(".create-league-page .design5-header .brand"));
  assert.doesNotMatch(designStyles, /assets\/hero-pool\.jpg/,
    "The Design 12 page does not mix the existing UK 8-ball artwork with the generic green-felt image.");
});
