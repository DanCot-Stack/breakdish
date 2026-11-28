import test from "node:test";
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import {
  coordinatesFromGeolocation,
  countUnmappedPublicMatches,
  distanceMiles,
  geolocationFailureMessage,
  requestGeolocation,
  selectPublicLatestResults,
  selectOwnCompletedResults,
  selectNearbyMatches,
  selectPublicLiveMatches,
  selectPublicScheduledMatches,
  selectPublicTournaments,
  selectVerifiedVenues,
  validCoordinates
} from "./homepage.mjs";

const html = await readFile(new URL("./index.html", import.meta.url), "utf8");
const css = await readFile(new URL("./homepage.css", import.meta.url), "utf8");
const homepageScript = await readFile(new URL("./homepage.mjs", import.meta.url), "utf8");
const siteScript = await readFile(new URL("./script.js", import.meta.url), "utf8");

test("homepage has the public discovery hierarchy and account destinations", () => {
  const required = ["home", "live-matches", "near-live-title", "upcoming-near-title", "active-leagues", "my-leagues", "my-results", "tournaments", "venues", "rankings", "news"];
  for (const id of required) assert.match(html, new RegExp(`id="${id}"`), `missing homepage section ${id}`);
  assert.match(html, /href="join-league\.html#league-directory"[^>]*>Join a League/);
  assert.match(html, /href="create-league\.html"[^>]*>Create a League/);
  assert.match(html, /href="events\.html"[^>]*>Enter a Competition/);
  assert.match(html, /href="#pro"[^>]*>Go Pro/);
  assert.match(html, /href="signup\.html"[^>]*>Sign Up/);
  assert.match(html, /href="login\.html"[^>]*>Log In/);
  assert.match(html, /<title>BREAK DISH \| Home of Pool<\/title>/);
  assert.match(html, /class="home-hero" id="home"/);
  assert.match(html, /class="home-eyebrow"><span><\/span> LEAGUES · FLYERS · TOURNAMENTS &amp; MUCH, MUCH MORE<\/p>/);
  assert.doesNotMatch(html, /UK 8-BALL POOL · LEAGUES · COMPETITIONS/);
  assert.match(html, /assets\/break-dish-pool-league-emblem\.png/);
  assert.match(html, /href="terms\.html">Rules &amp; Terms<\/a>/);
  assert.match(html, /href="#money-matches"/);
  assert.match(html, /href="#qr-access"/);
  assert.match(html, /data-home-fixtures/);
  assert.match(html, /data-latest-results/);
  assert.match(html, /class="header-account-actions public-home-actions"/);
  assert.match(html, /class="menu-toggle"/);
  assert.match(html, /homepage\.mjs/);
  assert.match(html, /homepage\.css/);
  assert.match(html, /href="contact\.html">Use the contact form<\/a>/);
  assert.doesNotMatch(html, /mailto:/i);
});

test("public contact route uses the existing guarded API form without publishing direct email addresses", async () => {
  const [contact, pro] = await Promise.all([
    readFile(new URL("./contact.html", import.meta.url), "utf8"),
    readFile(new URL("./player-pro.html", import.meta.url), "utf8")
  ]);
  for (const page of [html, pro]) assert.doesNotMatch(page, /mailto:|[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i);
  assert.match(contact, /id="contact-form"/);
  assert.match(contact, /name="name"[^>]*required/);
  assert.match(contact, /name="email" type="email"[^>]*required/);
  assert.match(contact, /name="topic"[^>]*required/);
  assert.match(contact, /name="message"[^>]*required/);
  assert.match(contact, /name="website"/);
  assert.match(contact, /id="form-status" role="status" aria-live="polite"/);
  assert.match(contact, /href="privacy\.html"/);
  assert.match(siteScript, /apiRequest\("\/api\/contact"[\s\S]*?credentials: "omit"/);
});

test("header emblem and HOME OF POOL caption scale to 200 percent without changing the footer logo", () => {
  assert.match(css, /\.public-home-header \.brand-emblem\s*\{\s*width:\s*116px;\s*height:\s*116px/);
  assert.match(css, /\.public-home-header \.brand-wordmark small\s*\{\s*font-size:\s*16px/);
  assert.match(css, /@media \(max-width:\s*1280px\)[\s\S]*?\.public-home-header \.brand-emblem\s*\{\s*width:\s*104px;\s*height:\s*104px/);
  assert.match(css, /@media \(max-width:\s*760px\)[\s\S]*?\.public-home-header \.brand-emblem\s*\{\s*width:\s*92px;\s*height:\s*92px/);
  assert.match(css, /@media \(max-width:\s*760px\)[\s\S]*?\.public-home-header \.brand-wordmark small\s*\{\s*font-size:\s*14px/);
  assert.match(css, /@media \(max-width:\s*430px\)[\s\S]*?\.public-home-header \.brand-emblem\s*\{\s*width:\s*80px;\s*height:\s*80px/);
  assert.match(css, /@media \(max-width:\s*430px\)[\s\S]*?\.public-home-header \.brand-wordmark small\s*\{\s*font-size:\s*12px/);
  assert.match(css, /@media \(max-width:\s*380px\)[\s\S]*?grid-template-areas:\s*"brand brand" "actions actions"/);
  assert.match(css, /\.public-home-footer \.brand-emblem\s*\{\s*width:\s*48px;\s*height:\s*48px/);
});

test("live feed accepts only explicitly public live summaries", () => {
  assert.deepEqual(selectPublicLiveMatches([
    { id: "public", status: "live", publicSummary: true },
    { id: "private", status: "live", publicSummary: false },
    { id: "scheduled", status: "scheduled", publicSummary: true },
    { id: "test", status: "live", testOnly: true }
  ]).map((match) => match.id), ["public"]);
  assert.deepEqual(selectPublicLiveMatches(null), []);
});

test("general fixture and result lists exclude nonofficial, test-only and unsupported match types", () => {
  const records = [
    { id: "official", isOfficial: true, type: "singles_league", status: "scheduled", venue: "Leeds" },
    { id: "practice", isOfficial: true, type: "practice", status: "scheduled", venue: "Leeds" },
    { id: "test", isOfficial: true, type: "team_league", status: "scheduled", testOnly: true, venue: "Leeds" },
    { id: "unpublished", isOfficial: false, type: "doubles_league", status: "scheduled", venue: "Leeds" },
    { id: "finished", isOfficial: true, type: "team_league", status: "completed" }
  ];
  assert.deepEqual(selectPublicScheduledMatches(records).map((match) => match.id), ["official"]);
  assert.deepEqual(selectOwnCompletedResults(records).map((match) => match.id), ["finished"]);
});

test("latest public result selection uses only recent, completed official league records", () => {
  const selected = selectPublicLatestResults([
    { id: "older", isOfficial: true, testOnly: false, type: "singles_league", status: "completed", completedAt: "2026-01-01T12:00:00Z" },
    { id: "newer", isOfficial: true, testOnly: false, type: "team_league", status: "completed", completedAt: "2026-02-01T12:00:00Z" },
    { id: "practice", isOfficial: true, testOnly: false, type: "practice", status: "completed", completedAt: "2026-03-01T12:00:00Z" },
    { id: "guest-casual", isOfficial: true, testOnly: false, type: "casual_singles", status: "completed", completedAt: "2026-04-01T12:00:00Z" },
    { id: "test", isOfficial: true, testOnly: true, type: "singles_league", status: "completed", completedAt: "2026-05-01T12:00:00Z" },
    { id: "pending", isOfficial: true, testOnly: false, type: "singles_league", status: "awaiting_confirmation", completedAt: "2026-06-01T12:00:00Z" },
    { id: "missing-date", isOfficial: true, testOnly: false, type: "singles_league", status: "completed" }
  ]);
  assert.deepEqual(selected.map((match) => match.id), ["newer", "older"]);
  assert.deepEqual(selectPublicLatestResults(null), []);
});

test("nearby match controls use explicit permission, shared radii and honest postcode-pending copy", () => {
  assert.match(html, /data-use-location/);
  assert.match(html, /value="25" selected>25 miles/);
  assert.match(html, /value="10">10 miles/);
  assert.match(html, /value="50">50 miles/);
  assert.match(html, /data-clear-location/);
  assert.match(html, /Postcode and town search are pending a locally hosted licensed lookup/);
  assert.match(homepageScript, /getCurrentPosition/);
  assert.match(homepageScript, /requestGeolocation\(navigator\.geolocation/,
    "The explicit location action uses the guarded geolocation request helper.");
  assert.match(homepageScript, /api\/public\/matches\/nearby\?kind=live/);
  assert.match(homepageScript, /api\/public\/matches\/nearby\?kind=upcoming/);
  assert.doesNotMatch(homepageScript, /localStorage|sessionStorage/);
  assert.doesNotMatch(homepageScript, /safeGet\([^)]*(?:latitude|longitude|coords)=/i,
    "Visitor coordinates are not placed in an API URL.");
});

test("nearby selection uses straight-line miles, enforces radius and sorts nearest first", () => {
  const origin = { latitude: 53.48, longitude: -2.24 };
  const atOrigin = {
    id: "venue-zero", status: "live", type: "singles_league", isOfficial: true, publicSummary: true,
    venueLocation: { latitude: 53.48, longitude: -2.24, verificationStatus: "verified", publiclyAccessible: true }
  };
  const near = { ...atOrigin, id: "venue-near", venueLocation: { ...atOrigin.venueLocation, longitude: -2.30 } };
  const outside = { ...atOrigin, id: "venue-outside", venueLocation: { ...atOrigin.venueLocation, longitude: -4.0 } };
  const selected = selectNearbyMatches([outside, near, atOrigin], origin, 10, "live");
  assert.deepEqual(selected.map((match) => match.id), ["venue-zero", "venue-near"]);
  assert.equal(selected[0].distanceMiles, 0);
  assert.ok(distanceMiles(origin, near.venueLocation) < 10);
  assert.equal(distanceMiles(origin, outside.venueLocation) > 50, true);
  const boundary = { ...atOrigin, id: "radius-boundary", status: "scheduled", venueLocation: {
    ...atOrigin.venueLocation,
    latitude: origin.latitude + 25 / 3958.7613 * 180 / Math.PI
  } };
  const beyond = { ...boundary, id: "beyond-boundary", venueLocation: {
    ...boundary.venueLocation, latitude: boundary.venueLocation.latitude + 0.002
  } };
  assert.ok(Math.abs(distanceMiles(origin, boundary.venueLocation) - 25) < 1e-8);
  assert.deepEqual(selectNearbyMatches([boundary, beyond], origin, 25, "scheduled").map((match) => match.id), ["radius-boundary"]);
  assert.equal(selectNearbyMatches([outside], origin, 50, "live").length, 0);
  assert.equal(distanceMiles({ latitude: 91, longitude: 0 }, origin), null);
  assert.deepEqual(selectNearbyMatches([atOrigin], origin, 25, "scheduled"), []);
});

test("nearby selection excludes private, test-only, unverified and unmapped records", () => {
  const origin = { latitude: 53, longitude: -2 };
  const venueLocation = { latitude: 53, longitude: -2, verificationStatus: "verified", publiclyAccessible: true };
  const base = { status: "scheduled", type: "team_league", isOfficial: true, publicSummary: true, venueLocation };
  const records = [
    { ...base, id: "eligible" },
    { ...base, id: "private", publicSummary: false },
    { ...base, id: "practice", type: "practice" },
    { ...base, id: "test", testOnly: true },
    { ...base, id: "unverified", venueLocation: { ...venueLocation, verificationStatus: "pending" } },
    { ...base, id: "unmapped", venueLocation: null }
  ];
  assert.deepEqual(selectNearbyMatches(records, origin, 25, "scheduled").map((match) => match.id), ["eligible"]);
  assert.equal(countUnmappedPublicMatches(records, "scheduled"), 2);
});

test("geolocation permission and malformed location states remain clear and non-persistent", () => {
  assert.deepEqual(coordinatesFromGeolocation({ coords: { latitude: 51.5, longitude: -0.12 } }), { latitude: 51.5, longitude: -0.12 });
  assert.equal(coordinatesFromGeolocation({ coords: { latitude: NaN, longitude: -0.12 } }), null);
  assert.equal(geolocationFailureMessage(1).includes("permission was denied"), true);
  assert.equal(geolocationFailureMessage(3).includes("timed out"), true);
  assert.equal(geolocationFailureMessage(2).includes("unavailable"), true);
  assert.equal(validCoordinates({ latitude: 54, longitude: -3 }), true);
  assert.equal(validCoordinates({ latitude: 54, longitude: 181 }), false);
});

test("geolocation granted, denied, unsupported and synchronous failure paths are handled", () => {
  let success;
  let failure;
  let options;
  const geolocation = {
    getCurrentPosition(onSuccess, onFailure, suppliedOptions) {
      success = onSuccess;
      failure = onFailure;
      options = suppliedOptions;
    }
  };
  let received = null;
  let errorMessage = null;
  requestGeolocation(geolocation, (position) => { received = coordinatesFromGeolocation(position); },
    (error) => { errorMessage = geolocationFailureMessage(error?.code); });
  assert.deepEqual(options, { enableHighAccuracy: false, timeout: 12000, maximumAge: 60000 });
  success({ coords: { latitude: 53.8, longitude: -1.5 } });
  assert.deepEqual(received, { latitude: 53.8, longitude: -1.5 });
  failure({ code: 1 });
  assert.match(errorMessage, /permission was denied/i);

  errorMessage = null;
  requestGeolocation(null, () => assert.fail("Unsupported geolocation must not succeed."),
    (error) => { errorMessage = geolocationFailureMessage(error?.code); });
  assert.match(errorMessage, /currently unavailable/i);

  errorMessage = null;
  requestGeolocation({ getCurrentPosition() { throw new Error("private implementation detail"); } },
    () => assert.fail("Synchronous browser failure must not succeed."),
    (error) => { errorMessage = geolocationFailureMessage(error?.code); });
  assert.match(errorMessage, /currently unavailable/i);
  assert.doesNotMatch(errorMessage, /private implementation detail/i);
});

test("event and venue cards show only published events and verified venues", () => {
  assert.deepEqual(selectPublicTournaments([
    { id: "published", publicationStatus: "published", lifecycleStatus: "registration_open" },
    { id: "draft", publicationStatus: "draft", lifecycleStatus: "registration_open" },
    { id: "cancelled", publicationStatus: "published", lifecycleStatus: "cancelled" }
  ]).map((event) => event.id), ["published"]);
  assert.deepEqual(selectVerifiedVenues([
    { id: "verified", verificationStatus: "verified" },
    { id: "pending", verificationStatus: "pending" }
  ]).map((venue) => venue.id), ["verified"]);
});

test("homepage uses the supplied cinematic and discovery artwork without fake data", () => {
  for (const asset of [
    "BREAK_DISH_Card_ActiveLeagues.png",
    "BREAK_DISH_Card_MyLeagues.png",
    "BREAK_DISH_Card_MyResults.png",
    "BREAK_DISH_Card_Tournaments.png"
  ]) assert.match(html, new RegExp(`assets/homepage/${asset}`));
  assert.match(html, /home-hero-photo[\s\S]*?id="home-title"/);
  assert.match(css, /url\("assets\/homepage\/BREAK_DISH_Hero_8Ball\.png"\)/);
  assert.doesNotMatch(html, /home-hero-emblem/);
  assert.doesNotMatch(html, /Player One|Player Two|Sample League|4\s*:\s*3/i);
});

test("approved Pro hero panel uses planned benefits and an information-only destination", async () => {
  const proInfo = await readFile(new URL("./player-pro.html", import.meta.url), "utf8");
  assert.match(html, /class="home-hero-content"[\s\S]*?<aside class="home-pro-card" id="pro"[\s\S]*?class="home-hero-edge"/);
  assert.match(html, /<h2 id="pro-title">BREAK DISH <em>PRO<\/em><\/h2>/);
  assert.match(html, /class="home-pro-crown" aria-hidden="true">♛<\/span>/);
  assert.match(html, /class="home-button home-pro-cta" href="player-pro\.html">Go Pro Now/);
  for (const benefit of ["Advanced player statistics", "Head-to-head comparisons", "Detailed match and performance history", "Enhanced player and team tools", "Practice analysis and progress tracking"]) {
    assert.ok(html.includes(benefit), `missing approved planned benefit: ${benefit}`);
    assert.ok(proInfo.includes(benefit), `information page omits planned benefit: ${benefit}`);
  }
  assert.match(html, /These benefits are not available yet\. Subscriptions and checkout are not active\./);
  assert.match(proInfo, /No subscription, checkout or payment is active/);
  assert.doesNotMatch(`${html}\n${proInfo}`, /Go Pro for 10\+ extra features/i,
    "The numerical claim is withheld because no verified catalogue supports it.");
  assert.doesNotMatch(`${html}\n${homepageScript}`, /home-pro-panel|MORE OF YOUR <em>GAME/);
  assert.doesNotMatch(proInfo, /<form\b|href="[^"]*(?:checkout|payment)|<button\b[^>]*(?:buy|subscribe)/i);
});

test("approved Pro hero panel has rounded premium depth without changing its content or layout hooks", () => {
  assert.match(css, /\.home-pro-card\s*\{[^}]*border-radius:\s*18px/);
  assert.match(css, /\.home-pro-card\s*\{[^}]*box-shadow:[^}]*0 20px 38px[^}]*inset 0 1px 0/);
  assert.match(css, /\.home-pro-card::before\s*\{[^}]*linear-gradient\(90deg, transparent,[^}]*content:\s*""/);
  assert.match(css, /\.home-pro-card > \*\s*\{\s*position:\s*relative;\s*z-index:\s*1;/);
  assert.match(css, /\.home-pro-cta\s*\{[^}]*border-radius:\s*10px;[^}]*box-shadow:[^}]*inset 0 1px 0/);
  assert.match(css, /\.home-pro-cta:hover\s*\{[^}]*transform:\s*translateY\(-1px\)/);
  assert.match(css, /\.home-pro-cta:active\s*\{[^}]*transform:\s*translateY\(2px\)/);
  assert.match(html, /class="home-hero-content"[\s\S]*?<aside class="home-pro-card" id="pro"[\s\S]*?class="home-hero-edge"/);
  assert.match(html, /class="home-button home-pro-cta" href="player-pro\.html">Go Pro Now/);
});

test("homepage omits the unapproved UK 8 POOL badge at every viewport and preserves core content", () => {
  assert.doesNotMatch(html, /home-hero-mark|<strong>8<\/strong>\s*<small>POOL<\/small>/i);
  assert.doesNotMatch(css, /home-hero-mark/);
  assert.match(html, /class="brand public-home-brand"[\s\S]*?assets\/break-dish-pool-league-emblem\.png/);
  for (const label of ["Join a League", "Create a League", "Enter a Competition", "Go Pro", "Live Matches", "Upcoming Fixtures", "Latest Results"]) {
    assert.ok(html.includes(label), `missing homepage content: ${label}`);
  }
});

test("all eight supplied homepage PNGs are present and valid image files", async () => {
  const files = await readdir(new URL("./assets/homepage/", import.meta.url));
  assert.equal(files.length, 8);
  for (const file of files) {
    assert.match(file, /^BREAK_DISH_(?:Hero|Card|News)_[A-Za-z0-9]+\.png$/);
    const bytes = await readFile(new URL(`./assets/homepage/${file}`, import.meta.url));
    assert.deepEqual([...bytes.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
    assert.ok(bytes.readUInt32BE(16) > 0 && bytes.readUInt32BE(20) > 0, `${file} has invalid dimensions`);
  }
});

test("news photography stays clearly illustrative until a verified public feed exists", () => {
  assert.match(html, /BREAK_DISH_News_Venue\.png[\s\S]*?BREAK_DISH_News_Fixtures\.png[\s\S]*?BREAK_DISH_News_PlayerCue\.png/);
  assert.match(html, /No verified articles are available yet/);
  assert.match(html, /illustrative artwork; no article or update is presented as published/);
  assert.doesNotMatch(html, /New Season Fixtures Announced|County Tour Returns|Top Tips: Improve Your Game/);
});

test("homepage does not contain sample match records and provides responsive/focus behavior", () => {
  assert.match(html, /No public matches are live right now/);
  assert.match(html, /No public leagues are listed yet/);
  assert.match(html, /No public tournaments or Flyers are published yet/);
  assert.match(html, /No verified articles are available yet/);
  assert.doesNotMatch(html, /Player One|Player Two|Sample League|4\s*:\s*3/i);
  assert.match(css, /@media \(max-width:\s*760px\)/);
  assert.match(css, /@media \(max-width:\s*430px\)/);
  assert.match(css, /@media \(max-width:\s*430px\)[\s\S]*?\.home-location-button, \.home-clear-location\s*\{[^}]*min-height:\s*46px/,
    "Nearby controls retain mobile-friendly tap targets.");
  assert.match(css, /:focus-visible\s*\{\s*outline:/);
  assert.match(css, /prefers-reduced-motion:\s*reduce/);
  assert.match(css, /\.home-hero-content\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)\s+minmax\(270px,\s*322px\)/);
  assert.match(css, /@media \(max-width:\s*760px\)[\s\S]*?\.home-hero-content\s*\{\s*grid-template-columns:\s*minmax\(0,\s*1fr\)\s*;/);
  assert.match(css, /@media \(max-width:\s*760px\)[\s\S]*?\.home-pro-card\s*\{\s*max-width:\s*440px/);
  assert.doesNotMatch(html, /home-hero-ball|home-art-balls|home-art-community|home-art-trophy/);
  assert.doesNotMatch(css, /home-hero-photo::before|home-hero-photo::after|\.home-hero-ball|\.home-discovery-art::before|\.home-discovery-art::after/);
  assert.match(html, /class="brand public-home-brand"[\s\S]*?assets\/break-dish-pool-league-emblem\.png/);
  assert.match(css, /home-hero-photo[\s\S]*?BREAK_DISH_Hero_8Ball\.png/);
  assert.match(css, /\.home-discovery-art[\s\S]*?object-fit:\s*cover/);
  assert.match(css, /\.home-news-art-row[\s\S]*?aspect-ratio:\s*2\.2\s*\/\s*1/);
});

test("empty carousel controls stay disabled and do not imply unverified content", () => {
  assert.match(html, /data-carousel-controls="live"/);
  assert.match(html, /data-carousel-previous="live"[^>]*disabled/);
  assert.match(html, /data-carousel-next="live"[^>]*disabled/);
  assert.match(html, /Use My Location to find public matches nearby/);
  assert.match(homepageScript, /controls\.hidden = false/);
});

test("API failures use one accessible unavailable state instead of stacked duplicate messages", () => {
  assert.match(homepageScript, /function showUnavailable\(status, empty, heading, detail\)/);
  assert.match(homepageScript, /empty\.setAttribute\("role", "status"\)/);
  assert.match(homepageScript, /empty\.setAttribute\("aria-live", "polite"\)/);
  assert.match(homepageScript, /showUnavailable\(status, empty, "Live match availability could not be checked\."/);
  assert.match(homepageScript, /The public nearby-match service is unavailable/);
  assert.match(homepageScript, /Promise\.allSettled\(/,
    "Live and upcoming public nearby sections report an unavailable feed without fabricating matches.");
  assert.match(homepageScript, /showUnavailable\(status, empty, "League availability could not be checked\."/);
  assert.match(homepageScript, /showUnavailable\(status, empty, "Venue availability could not be checked\."/);
  assert.match(css, /\.home-empty-state\[data-state="error"\]/);
});

test("static local homepage review disables every API request without changing normal routing", () => {
  assert.match(siteScript, /const localStaticReview = \["localhost", "127\.0\.0\.1", "\[::1\]"\]\.includes\(window\.location\.hostname\)[\s\S]*?get\("static-review"\) === "1"/);
  assert.match(siteScript, /document\.body\?\.classList\.contains\("public-home-body"\)/);
  assert.match(siteScript, /if \(localStaticReview\) \{\s*return \{ response: \{ ok: false, status: 503 \}/);
  assert.ok(siteScript.indexOf("if (localStaticReview)") < siteScript.indexOf("response = await fetch("),
    "Static review returns before any API request can reach the network.");
  assert.match(html, /<meta name="breakdish-api-url" content="https:\/\/api\.break-dish\.com">/);
});

test("supplied homepage photos use deliberate responsive crops", () => {
  assert.match(css, /\.home-discovery-art\s*\{[^}]*height:\s*clamp\(135px,\s*13vw,\s*195px\)/);
  assert.match(css, /@media \(max-width:\s*760px\)[\s\S]*?\.home-discovery-art\s*\{\s*height:\s*clamp\(105px,\s*27vw,\s*165px\)/);
  assert.match(css, /@media \(max-width:\s*430px\)[\s\S]*?\.home-discovery-art\s*\{\s*height:\s*170px/);
  assert.match(css, /\.home-news-art-row img\s*\{[^}]*aspect-ratio:\s*2\.2\s*\/\s*1/);
  assert.match(css, /radial-gradient\(ellipse at 70% 55%/);
});
