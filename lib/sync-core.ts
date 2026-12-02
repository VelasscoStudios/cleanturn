import type { ParsedBookingEvent } from "./ical";

/**
 * Minimal shape of an existing booking + its job, as needed by the pure
 * reconciliation logic. Callers (lib/sync.ts) map their Prisma rows into
 * this shape.
 */
export type ExistingBooking = {
  id: string;
  icalUid: string;
  checkinDate: string; // YYYY-MM-DD
  checkoutDate: string; // YYYY-MM-DD
  status: "active" | "cancelled";
  job: {
    id: string;
    status: string; // assigned|in_progress|completed|cancelled
    cleanerId: string | null;
  } | null;
};

export type ReconcileCreate = {
  icalUid: string;
  checkinDate: string;
  checkoutDate: string;
};

export type ReconcileMove = {
  bookingId: string;
  jobId: string;
  newCheckinDate: string;
  newCheckoutDate: string;
  /** true when this move takes a completed job's date into the future — job should reset to assigned + clear timestamps */
  resetCompletedJob: boolean;
};

export type ReconcileCancel = {
  bookingId: string;
  jobId: string;
  hadAssignedCleaner: boolean;
};

export type ReconcileReinstate = {
  bookingId: string;
  jobId: string | null;
  checkinDate: string;
  checkoutDate: string;
};

export type ReconcileResult = {
  creates: ReconcileCreate[];
  moves: ReconcileMove[];
  cancels: ReconcileCancel[];
  /** Cancelled bookings that are back in the feed as reservations. */
  reinstates: ReconcileReinstate[];
};

/**
 * PURE reconciliation of existing bookings against freshly parsed iCal
 * events for a single property. No I/O, no prisma. Rules (brief §9 / spec
 * §4.2):
 *
 *  - New UID                          -> create
 *  - Existing UID, checkin/checkout changed -> move (keep cleaner & status
 *    unless the job is completed; a completed job whose checkout moves to a
 *    future date gets reset to assigned with cleared timestamps by the caller)
 *  - UID disappeared from the feed, booking still active, checkout >= today
 *    -> cancel
 *  - Cancelled booking whose UID is back in the feed as a reservation
 *    -> reinstate with the feed's dates. Airbnb sometimes serves a valid
 *    calendar with reservations missing for a sync or two; without this, one
 *    such response cancels bookings for good.
 *  - Never touch a booking that is fully in the past (checkout < today),
 *    whether it disappeared or not.
 */
export function reconcile(
  existingBookings: ExistingBooking[],
  parsedEvents: ParsedBookingEvent[],
  todayStr: string
): ReconcileResult {
  const creates: ReconcileCreate[] = [];
  const moves: ReconcileMove[] = [];
  const cancels: ReconcileCancel[] = [];
  const reinstates: ReconcileReinstate[] = [];

  const existingByUid = new Map<string, ExistingBooking>();
  for (const b of existingBookings) {
    existingByUid.set(b.icalUid, b);
  }

  const eventsByUid = new Map<string, ParsedBookingEvent>();
  for (const e of parsedEvents) {
    eventsByUid.set(e.uid, e);
  }

  // New or moved bookings.
  for (const event of parsedEvents) {
    const existing = existingByUid.get(event.uid);

    if (!existing) {
      creates.push({
        icalUid: event.uid,
        checkinDate: event.checkin,
        checkoutDate: event.checkout,
      });
      continue;
    }

    if (existing.status === "cancelled") {
      // Back in the feed as a reservation, so it is not cancelled — whatever
      // its dates. (A stay that just ended still needs its clean paid.)
      reinstates.push({
        bookingId: existing.id,
        jobId: existing.job?.id ?? null,
        checkinDate: event.checkin,
        checkoutDate: event.checkout,
      });
      continue;
    }

    const checkinChanged = existing.checkinDate !== event.checkin;
    const checkoutChanged = existing.checkoutDate !== event.checkout;

    if (!checkinChanged && !checkoutChanged) {
      continue; // no-op, nothing to reconcile
    }

    if (!existing.job) {
      // Shouldn't normally happen (booking always has a job), but guard.
      continue;
    }

    const wasCompleted = existing.job.status === "completed";
    const movesToFuture = event.checkout >= todayStr;
    const resetCompletedJob = wasCompleted && movesToFuture;

    moves.push({
      bookingId: existing.id,
      jobId: existing.job.id,
      newCheckinDate: event.checkin,
      newCheckoutDate: event.checkout,
      resetCompletedJob,
    });
  }

  // Disappeared bookings -> cancel, unless fully in the past.
  for (const existing of existingBookings) {
    if (existing.status === "cancelled") continue;
    if (eventsByUid.has(existing.icalUid)) continue;

    const isFullyPast = existing.checkoutDate < todayStr;
    if (isFullyPast) continue; // never touch bookings fully in the past

    if (!existing.job) continue;
    if (existing.job.status === "cancelled") continue;

    cancels.push({
      bookingId: existing.id,
      jobId: existing.job.id,
      hadAssignedCleaner: existing.job.cleanerId != null,
    });
  }

  return {
    creates,
    moves,
    cancels,
    reinstates,
  };
}

/**
 * Circuit breaker for broken feeds. A cancellation is inferred from a UID
 * *disappearing* from the feed, and once applied it is permanent (reconcile
 * never reinstates a cancelled UID). Policy: if a booking is gone from a
 * COMPLETE Airbnb calendar, it was cancelled — apply it, however many go at
 * once. Cancels are held only when the feed itself is suspect:
 *
 *  - the body is not a complete calendar (HTTP 200 error page, cut-off
 *    download): checked here;
 *  - the booking's UID is still in the feed under a different SUMMARY (Airbnb
 *    renamed "Reserved"): checked by the caller per booking (heldCancels).
 *
 * The caller still applies creates and moves when cancels are held. Held
 * cancels can be applied by an admin from the Properties page.
 *
 * Returns a human-readable reason, or null when the cancels are safe.
 */
export function feedSafetyError(
  existingBookings: ExistingBooking[],
  feedIsComplete: boolean,
  cancels: ReconcileCancel[],
  todayStr: string
): string | null {
  if (feedIsComplete || cancels.length === 0) return null;

  const futureActive = existingBookings.filter(
    (b) =>
      b.status === "active" &&
      b.checkoutDate >= todayStr &&
      b.job !== null &&
      b.job.status !== "cancelled"
  ).length;
  if (futureActive === 0) return null;

  const n = cancels.length;
  return (
    `Airbnb sent an incomplete calendar (an error page or a cut-off download), so ` +
    `${plural(n, "cancellation is", "cancellations are")} on hold to protect your schedule — ` +
    `${checkoutList(cancels, existingBookings, todayStr)}. ` +
    `Usually this clears on the next sync; if it keeps showing, re-copy the iCal export link from Airbnb.`
  );
}

/**
 * Cancels whose booking UID is still present in the feed as some other kind
 * of event (e.g. SUMMARY no longer "Reserved"). Real Airbnb cancellations
 * remove the UID entirely; a UID that is still there means our parsing no
 * longer recognises it, so cancelling would be wrong.
 */
export function cancelsStillInFeed(
  cancels: ReconcileCancel[],
  existingBookings: ExistingBooking[],
  feedUids: ReadonlySet<string> | ReadonlyMap<string, string>
): ReconcileCancel[] {
  const uidById = new Map(existingBookings.map((b) => [b.id, b.icalUid]));
  return cancels.filter((c) => feedUids.has(uidById.get(c.bookingId) ?? ""));
}

/** Admin-facing message for cancels held by cancelsStillInFeed. */
export function stillInFeedMessage(
  held: ReconcileCancel[],
  existingBookings: ExistingBooking[],
  feedSummaries: ReadonlyMap<string, string>,
  todayStr: string
): string {
  const uidById = new Map(existingBookings.map((b) => [b.id, b.icalUid]));
  const labels = [...new Set(held.map((c) => feedSummaries.get(uidById.get(c.bookingId) ?? "") ?? "?"))];
  const n = held.length;
  return (
    `${plural(n, "booking is", "bookings are")} still in the Airbnb calendar but now labelled ` +
    `${labels.map((l) => `"${l}"`).join(", ")} instead of "Reserved", so ${n === 1 ? "it was" : "they were"} not cancelled (on hold) — ` +
    `${checkoutList(held, existingBookings, todayStr)}. ` +
    `Check ${n === 1 ? "it" : "them"} in Airbnb, then use Review cancellations if ${n === 1 ? "it is" : "they are"} really cancelled.`
  );
}

/**
 * Plain-English version of a feed fetch/parse failure, for the Properties
 * page. Unknown errors pass through unchanged.
 */
export function friendlyFeedError(raw: string): string {
  const status = raw.match(/iCal fetch failed with status (\d{3})/);
  if (status) {
    const code = Number(status[1]);
    if (code === 404 || code === 410) {
      return `Airbnb says this calendar link doesn't exist (HTTP ${code}). The iCal link was probably reset or the listing removed — copy the current export link from Airbnb (Calendar → Availability → Connect calendars) and paste it into this property.`;
    }
    if (code === 401 || code === 403) {
      return `Airbnb refused this calendar link (HTTP ${code}). The link may be outdated — copy the current export link from Airbnb and paste it into this property.`;
    }
    if (code === 429) {
      return `Airbnb is rate-limiting calendar downloads (HTTP 429). Nothing to do — the next sync will retry.`;
    }
    if (code >= 500) {
      return `Airbnb's calendar service had an error (HTTP ${code}). Nothing to do — the next sync will retry.`;
    }
    return `Airbnb returned an unexpected response (HTTP ${code}) for this calendar link. If it keeps showing, re-copy the iCal export link from Airbnb.`;
  }
  if (/SSRF guard/.test(raw)) {
    return `This iCal link isn't an https Airbnb link, so it wasn't downloaded. Paste the export link from Airbnb (it starts with https://www.airbnb.).`;
  }
  if (/redirect/i.test(raw)) {
    return `Airbnb redirected the calendar link somewhere unexpected, so it wasn't followed. Re-copy the iCal export link from Airbnb.`;
  }
  if (/1MB cap/.test(raw)) {
    return `Airbnb sent an unexpectedly large calendar (over 1 MB), so it was skipped. Re-copy the iCal export link from Airbnb.`;
  }
  if (/abort|timed? ?out|ETIMEDOUT/i.test(raw)) {
    return `Couldn't reach Airbnb in time (download timed out). Nothing to do — the next sync will retry.`;
  }
  if (/fetch failed|ENOTFOUND|ECONNRESET|ECONNREFUSED|EAI_AGAIN/i.test(raw)) {
    return `Couldn't connect to Airbnb (network error). Nothing to do — the next sync will retry.`;
  }
  return raw;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "2026-12-13" -> "Dec 13" (adds the year when it isn't today's year). */
export function shortDate(d: string, todayStr: string): string {
  const [y, m, day] = d.split("-");
  const base = `${MONTHS[Number(m) - 1]} ${Number(day)}`;
  return y === todayStr.slice(0, 4) ? base : `${base}, ${y}`;
}

function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** "checkouts Dec 13, Dec 20, Dec 29 + 2 more" */
function checkoutList(cancels: ReconcileCancel[], existingBookings: ExistingBooking[], todayStr: string): string {
  const byId = new Map(existingBookings.map((b) => [b.id, b]));
  const dates = cancels
    .map((c) => byId.get(c.bookingId)?.checkoutDate)
    .filter((d): d is string => !!d)
    .sort();
  const shown = dates.slice(0, 5).map((d) => shortDate(d, todayStr));
  const more = dates.length > 5 ? ` + ${dates.length - 5} more` : "";
  return `${dates.length === 1 ? "checkout" : "checkouts"} ${shown.join(", ")}${more}`;
}

/**
 * Coalesce concurrent invocations of an async task: while one run is in
 * flight, further calls join it (receiving the same promise) instead of
 * starting a second run. Once settled, the next call starts fresh.
 */
export function createCoalescer<T>(): (fn: () => Promise<T>) => Promise<T> {
  let inFlight: Promise<T> | null = null;
  return (fn) => {
    if (inFlight) return inFlight;
    const run = Promise.resolve()
      .then(fn)
      .finally(() => {
        inFlight = null;
      });
    inFlight = run;
    return run;
  };
}

/**
 * Minimal job shape needed for same-day-turnover computation.
 */
export type SameDayJobInput = {
  id: string;
  propertyId: string;
  date: string; // YYYY-MM-DD, == booking checkout
};

export type SameDayBookingInput = {
  propertyId: string;
  checkinDate: string; // YYYY-MM-DD
  status: "active" | "cancelled";
};

export type SameDayResult = {
  jobId: string;
  sameDayTurnover: boolean;
  nextCheckinNote: string | null;
};

/**
 * Compute the same-day-turnover flag for a set of jobs against the set of
 * currently-active bookings for the same properties. same-day = another
 * active booking at the same property has checkin == job.date.
 */
export function computeSameDay(
  jobs: SameDayJobInput[],
  activeBookings: SameDayBookingInput[]
): SameDayResult[] {
  // Map propertyId -> set of checkin dates for active bookings.
  const checkinsByProperty = new Map<string, Set<string>>();
  for (const b of activeBookings) {
    if (b.status !== "active") continue;
    let set = checkinsByProperty.get(b.propertyId);
    if (!set) {
      set = new Set();
      checkinsByProperty.set(b.propertyId, set);
    }
    set.add(b.checkinDate);
  }

  return jobs.map((job) => {
    const checkins = checkinsByProperty.get(job.propertyId);
    const sameDayTurnover = checkins ? checkins.has(job.date) : false;
    return {
      jobId: job.id,
      sameDayTurnover,
      // Airbnb date-only feeds carry no check-in time, so there is nothing
      // useful to add beyond the same-day flag itself; UI renders the flag
      // alone when the note is null.
      nextCheckinNote: null,
    };
  });
}
