export const SYNTHETIC_VENUES = Object.freeze([
  { id: "demo-01", name: "The Example Cue Club", town: "Exampleton", postcode: "ZZ1 1ZZ", type: "Pool hall", tables: [1, 3, 8], tableType: "English pool", facilities: ["Step-free access", "Refreshments"] },
  { id: "demo-02", name: "North Testshire Sports Bar", town: "North Testshire", postcode: "ZZ2 2ZZ", type: "Sports bar", tables: [2, 5], tableType: "English pool", facilities: ["Food", "Refreshments"] },
  { id: "demo-03", name: "Sample Arms", town: "Sampleford", postcode: "ZZ3 3ZZ", type: "Pub", tables: [1], tableType: "English pool", facilities: ["Refreshments"] },
  { id: "demo-04", name: "Fictional Community Club", town: "Demo-on-Sea", postcode: "ZZ4 4ZZ", type: "Community centre", tables: [4, 7], tableType: "Snooker table", facilities: ["Step-free access", "Community sessions"] },
  { id: "demo-05", name: "Mockup Social Club", town: "Mockley", postcode: "ZZ5 5ZZ", type: "Social club", tables: [6], tableType: "English pool", facilities: ["Step-free access", "Refreshments"] },
  { id: "demo-06", name: "Placeholder Pool Rooms", town: "Placeholder Bay", postcode: "ZZ6 6ZZ", type: "Pool hall", tables: [1, 2, 3, 4], tableType: "American pool", facilities: ["Tournaments", "Refreshments"] }
]);

export function filterSyntheticVenues(venues, { query = "", type = "all", tableType = "all", facility = "all" } = {}) {
  if (!Array.isArray(venues)) throw new TypeError("Venue records must be a list.");
  const needle = String(query).trim().toLocaleLowerCase("en-GB");
  return venues.filter((venue) => {
    const text = `${venue.name} ${venue.town} ${venue.postcode}`.toLocaleLowerCase("en-GB");
    return (!needle || text.includes(needle))
      && (type === "all" || venue.type === type)
      && (tableType === "all" || venue.tableType === tableType)
      && (facility === "all" || venue.facilities.includes(facility));
  });
}

export function validateVenueSuggestion(input) {
  const name = typeof input?.name === "string" ? input.name.trim() : "";
  const town = typeof input?.town === "string" ? input.town.trim() : "";
  const address = typeof input?.address === "string" ? input.address.trim() : "";
  const postcode = typeof input?.postcode === "string" ? input.postcode.trim().toUpperCase() : "";
  const phone = typeof input?.phone === "string" ? input.phone.trim() : "";
  const website = typeof input?.website === "string" ? input.website.trim() : "";
  const tableCount = input?.tableCount == null || input.tableCount === "" ? null : Number(input.tableCount);
  if (!name || name.length > 160 || !town || town.length > 100 || !address || address.length > 240
    || !postcode || postcode.length > 12 || phone.length > 40 || website.length > 240) {
    return { valid: false, reason: "required-field-or-length" };
  }
  if (tableCount !== null && (!Number.isInteger(tableCount) || tableCount < 1 || tableCount > 100)) {
    return { valid: false, reason: "table-count" };
  }
  if (website) {
    try {
      const url = new URL(website);
      if (!/^https?:$/.test(url.protocol) || !url.hostname || url.username || url.password) return { valid: false, reason: "website-scheme" };
    } catch {
      return { valid: false, reason: "website-scheme" };
    }
  }
  if (input?.confirmed !== true) return { valid: false, reason: "preview-confirmation" };
  // Deliberately return only a boolean/reason. Contact details and address values
  // never enter logs, storage or a response from this local preview validator.
  return { valid: true, reason: null };
}

export function findPossibleVenueDuplicates(suggestion, venues) {
  if (!Array.isArray(venues)) throw new TypeError("Venue records must be a list.");
  const name = String(suggestion?.name || "").trim().toLocaleLowerCase("en-GB");
  const postcode = String(suggestion?.postcode || "").replace(/\s+/g, "").toLocaleUpperCase("en-GB");
  if (!name && !postcode) return [];
  return venues.filter((venue) => {
    const sameName = String(venue?.name || "").trim().toLocaleLowerCase("en-GB") === name;
    const samePostcode = String(venue?.postcode || "").replace(/\s+/g, "").toLocaleUpperCase("en-GB") === postcode;
    return (name && sameName) || (postcode && samePostcode);
  }).map((venue) => venue.id);
}

export function createLocalVenueSuggestionPreview(input, { id, duplicateMatchIds = [], createdAt = new Date().toISOString() } = {}) {
  const validation = validateVenueSuggestion({ ...input, confirmed: true });
  if (!validation.valid) return validation;
  if (typeof id !== "string" || !/^preview-suggestion-\d+$/.test(id)) throw new TypeError("A local preview ID is required.");
  if (!Array.isArray(duplicateMatchIds) || duplicateMatchIds.some((value) => typeof value !== "string")) throw new TypeError("Duplicate candidates are invalid.");
  if (Number.isNaN(Date.parse(createdAt))) throw new TypeError("A valid preview timestamp is required.");
  const fields = Object.fromEntries(["name", "town", "address", "postcode", "phone", "website", "tableType", "tableCount", "notes"]
    .map((key) => [key, typeof input?.[key] === "string" ? input[key].trim() : input?.[key] ?? ""]));
  fields.postcode = String(fields.postcode).toUpperCase();
  return {
    valid: true,
    item: {
      id, kind: "suggestion", fields,
      status: duplicateMatchIds.length ? "possible_duplicate" : "pending",
      duplicateMatchIds: [...new Set(duplicateMatchIds)],
      audit: [{ action: "submitted_for_local_preview", at: createdAt }]
    }
  };
}

export function createLocalVenueReportPreview({ id, venueId, category, details = "", createdAt = new Date().toISOString() } = {}) {
  const categories = new Set(["incorrect_details", "venue_closed", "missing_tables"]);
  if (typeof id !== "string" || !/^preview-report-\d+$/.test(id)
    || typeof venueId !== "string" || !/^demo-\d+$/.test(venueId)
    || !categories.has(category) || typeof details !== "string" || details.trim().length > 500
    || Number.isNaN(Date.parse(createdAt))) {
    throw new TypeError("A valid synthetic venue report is required.");
  }
  return {
    id, kind: "report", fields: { venueId, category, details: details.trim() },
    status: "pending", duplicateMatchIds: [], audit: [{ action: "reported_in_local_preview", at: createdAt }]
  };
}

export function reviewLocalVenueQueueItem(item, action, {
  reason = "", addressChecked = false, tableAvailabilityChecked = false,
  reviewedAt = new Date().toISOString()
} = {}) {
  if (!item || typeof item.id !== "string" || !Array.isArray(item.audit) || Number.isNaN(Date.parse(reviewedAt))) {
    throw new TypeError("A valid local preview queue item is required.");
  }
  const note = typeof reason === "string" ? reason.trim() : "";
  let status;
  if (action === "request_information" && item.kind === "suggestion" && ["pending", "possible_duplicate"].includes(item.status)) {
    if (note.length < 10 || note.length > 500) throw new TypeError("Enter a review reason from 10 to 500 characters.");
    status = "information_requested";
  } else if (action === "verify_details" && item.kind === "suggestion" && ["pending", "possible_duplicate", "information_requested"].includes(item.status)) {
    if (addressChecked !== true || tableAvailabilityChecked !== true) throw new TypeError("Both address and playable-table checks must be confirmed.");
    status = "verified";
  } else if (action === "approve_preview" && item.kind === "suggestion" && item.status === "verified") {
    status = "approved_in_preview";
  } else if (action === "reject" && item.status !== "rejected" && item.status !== "approved_in_preview" && item.status !== "closed_in_preview") {
    if (note.length < 10 || note.length > 500) throw new TypeError("Enter a review reason from 10 to 500 characters.");
    status = "rejected";
  } else if (action === "close_report" && item.kind === "report" && item.status === "pending") {
    if (note.length < 10 || note.length > 500) throw new TypeError("Enter a review reason from 10 to 500 characters.");
    status = "closed_in_preview";
  } else {
    throw new TypeError("That local preview review action is not valid for this queue item.");
  }
  return {
    ...item, status,
    audit: [...item.audit, { action, at: reviewedAt, ...(note ? { reason: note } : {}) }]
  };
}
