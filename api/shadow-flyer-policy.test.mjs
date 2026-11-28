import assert from "node:assert/strict";
import test from "node:test";
import {
  mayViewShadowFlyer,
  normalizeShadowFlyerMode,
  shadowFlyerMayBePublished
} from "./shadow-flyer-policy.mjs";

test("Shadow/Test mode is opt-in and limited to Singles Flyers", () => {
  assert.equal(normalizeShadowFlyerMode(undefined), "official");
  assert.throws(() => normalizeShadowFlyerMode("shadow_test", {
    enabled: false, eventKind: "flyer", competitionType: "singles"
  }), /unavailable until the isolated event schema is accepted/);
  assert.throws(() => normalizeShadowFlyerMode("shadow_test", {
    enabled: true, eventKind: "tournament", competitionType: "singles"
  }), /only for Singles Flyers/);
  assert.throws(() => normalizeShadowFlyerMode("shadow_test", {
    enabled: true, eventKind: "flyer", competitionType: "teams"
  }), /only for Singles Flyers/);
  assert.equal(normalizeShadowFlyerMode("shadow_test", {
    enabled: true, eventKind: "flyer", competitionType: "singles"
  }), "shadow_test");
});

test("Shadow/Test visibility is limited to the creator and authorized private event managers", () => {
  assert.equal(mayViewShadowFlyer({ eventMode: "shadow_test", actorId: null, creatorId: "owner" }), false);
  assert.equal(mayViewShadowFlyer({ eventMode: "shadow_test", actorId: "entrant", creatorId: "owner" }), false);
  assert.equal(mayViewShadowFlyer({ eventMode: "shadow_test", actorId: "owner", creatorId: "owner" }), true);
  assert.equal(mayViewShadowFlyer({ eventMode: "shadow_test", actorId: "staff", creatorId: "owner", permissions: { viewPrivate: true } }), true);
  assert.equal(mayViewShadowFlyer({ eventMode: "shadow_test", actorId: "staff", creatorId: "owner", permissions: { manageEvent: true } }), true);
  assert.equal(mayViewShadowFlyer({ eventMode: "official", actorId: null, creatorId: "owner" }), true);
  assert.equal(shadowFlyerMayBePublished("shadow_test"), false);
  assert.equal(shadowFlyerMayBePublished("official"), true);
});
