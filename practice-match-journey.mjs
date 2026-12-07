export function practiceEmptyState({ signedIn = false, completedOnly = false } = {}) {
  if (!signedIn) return "Sign in to view private Practice Matches linked to your account.";
  return completedOnly
    ? "No completed Practice Matches are linked to your account yet."
    : "No saved Practice Matches are linked to your account yet.";
}

