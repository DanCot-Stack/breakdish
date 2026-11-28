import test from "node:test";
import assert from "node:assert/strict";
import { projectPublicPlayerProfile } from "./player-profile-visibility-policy.mjs";

const ready = { noticeAccepted: true, legacyDataReviewed: true };

test("unreviewed existing profile data fails closed before any public projection", () => {
  assert.equal(projectPublicPlayerProfile({
    publication: { noticeAccepted: true },
    profile: { displayName: "Player", biography: "Previously collected" }
  }), null);
});

test("approved public profile includes name, supplied safe image, competitive data and default avatar marker", () => {
  const result = projectPublicPlayerProfile({
    publication: ready,
    profile: { displayName: "  Player One ", profileImageUrl: "/uploads/player-profiles/one.png" },
    competitive: { statistics: { matchesPlayed: 12, competitiveWinPercentage: 62.5, email: "private@example.invalid" } }
  });
  assert.deepEqual(result, {
    displayName: "Player One",
    profileImage: { url: "/uploads/player-profiles/one.png" },
    competitive: { statistics: { matchesPlayed: 12, competitiveWinPercentage: 62.5 } }
  });
  assert.deepEqual(projectPublicPlayerProfile({
    publication: ready, profile: { displayName: "Player Two" }
  }).profileImage, { useDefaultAvatar: true });
});

test("biography and town are public by default after review and respect private overrides", () => {
  const source = { publication: ready, profile: { displayName: "Player", biography: "Pool fan", town: "Stockport" } };
  assert.equal(projectPublicPlayerProfile(source).biography, "Pool fan");
  assert.equal(projectPublicPlayerProfile(source).town, "Stockport");
  const privateValues = projectPublicPlayerProfile({ ...source,
    publication: { ...ready, biographyPublic: false, townPublic: false }
  });
  assert.equal(Object.hasOwn(privateValues, "biography"), false);
  assert.equal(Object.hasOwn(privateValues, "town"), false);
});

test("home venue requires explicit opt-in and legacy generic location is never treated as town", () => {
  const source = { publication: ready, profile: { displayName: "Player", homeVenue: "Club A", location: "Residential detail" } };
  assert.equal(Object.hasOwn(projectPublicPlayerProfile(source), "homeVenue"), false);
  const optedIn = projectPublicPlayerProfile({ ...source,
    publication: { ...ready, homeVenuePublic: true }
  });
  assert.equal(optedIn.homeVenue, "Club A");
  assert.equal(Object.hasOwn(optedIn, "town"), false);
});

test("competitive results include only completed, published, non-Practice, non-guest records", () => {
  const result = projectPublicPlayerProfile({
    publication: ready,
    profile: { displayName: "Player" },
    competitive: { results: [
      { published: true, status: "completed", category: "casual_singles", opponentType: "registered", opponentDisplayName: "Opponent", framesWon: 3, framesLost: 1 },
      { published: true, status: "completed", category: "practice", opponentType: "registered", framesWon: 2, framesLost: 1 },
      { published: true, status: "completed", category: "casual_singles", opponentType: "guest", opponentDisplayName: "Guest", framesWon: 2, framesLost: 1 },
      { published: false, status: "completed", category: "league", opponentType: "registered" },
      { published: true, status: "in_progress", category: "league", opponentType: "registered" }
    ] }
  });
  assert.deepEqual(result.competitive.publishedResults, [{
    opponentDisplayName: "Opponent", framesWon: 3, framesLost: 1
  }]);
});

test("Practice data is omitted by default and remains under a separate opt-in namespace", () => {
  const source = {
    publication: ready,
    profile: { displayName: "Player" },
    competitive: { statistics: { matchesPlayed: 4 } },
    practice: {
      statistics: { matchesPlayed: 9, practiceWinPercentage: 50 },
      history: [{ status: "completed", opponentType: "registered", framesWon: 2, framesLost: 0 }]
    }
  };
  const hidden = projectPublicPlayerProfile(source);
  assert.equal(Object.hasOwn(hidden, "practice"), false);
  assert.deepEqual(hidden.competitive.statistics, { matchesPlayed: 4 });
  const shared = projectPublicPlayerProfile({ ...source,
    publication: { ...ready, practicePublic: true }
  });
  assert.deepEqual(shared.practice, {
    statistics: { matchesPlayed: 9, practiceWinPercentage: 50 },
    history: [{ framesWon: 2, framesLost: 0 }]
  });
  assert.deepEqual(shared.competitive.statistics, { matchesPlayed: 4 });
});

test("private account fields, generic location, unsafe image paths and guest Practice records never pass", () => {
  const result = projectPublicPlayerProfile({
    publication: { ...ready, practicePublic: true },
    profile: {
      displayName: "Player", profileImageUrl: "//private.example/image.png", location: "Address",
      email: "private@example.invalid", phone: "123", dateOfBirth: "2000-01-01", security: "secret"
    },
    practice: { history: [
      { status: "completed", opponentType: "guest", opponentDisplayName: "Private guest", framesWon: 1, framesLost: 0 }
    ] }
  });
  assert.deepEqual(result, { displayName: "Player", profileImage: { useDefaultAvatar: true } });
  for (const key of ["email", "phone", "dateOfBirth", "security", "location", "userId"]) {
    assert.equal(Object.hasOwn(result, key), false);
  }
});

test("statistics projection omits fabricated fractional counts and invalid percentages", () => {
  const result = projectPublicPlayerProfile({
    publication: ready,
    profile: { displayName: "Player" },
    competitive: { statistics: {
      matchesPlayed: 2.5, matchesWon: 2, winPercentage: 120, competitiveWinPercentage: 50.5
    } }
  });
  assert.deepEqual(result.competitive.statistics, { matchesWon: 2, competitiveWinPercentage: 50.5 });
});
