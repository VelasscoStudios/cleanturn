import { prisma } from "./db";
import { todayStr, addDays } from "./dates";
import { parseIcs, feedUids, isCompleteCalendar } from "./ical";
import {
  reconcile,
  computeSameDay,
  feedSafetyError,
  cancelsStillInFeed,
  stillInFeedMessage,
  friendlyFeedError,
  createCoalescer,
  type ExistingBooking,
  type SameDayJobInput,
  type SameDayBookingInput,
} from "./sync-core";
import { demoEvents, eventsToIcs } from "./fixtures";
import { notifyCleaner, notifyAdmin } from "./notify";

export type SyncCounts = {
  created: number;
  moved: number;
  cancelled: number;
  errors: number;
};

const FETCH_TIMEOUT_MS = 15_000;
const MAX_RESPONSE_BYTES = 1024 * 1024; // 1MB cap
const MAX_REDIRECTS = 3;
const LOCAL_SHORT_CIRCUIT_MARKER = "/api/dev/ical/";
const ADMIN_ALERT_LOOKBACK_MS = 24 * 60 * 60 * 1000; // dedupe to 1/day
const FEED_ERROR_ALERT_THRESHOLD_MS = 6 * 60 * 60 * 1000; // 6h
const UNASSIGNED_WINDOW_DAYS = 2; // "within 48h"

/**
 * Registrable Airbnb domains whose calendar exports we accept. Airbnb serves
 * iCal from www.airbnb.<tld>; we allow each apex and any subdomain of it.
 *
 * This is an explicit allowlist rather than a loose regex on purpose: a
 * pattern like /airbnb\.[a-z.]+/ also matches lookalike hosts an attacker can
 * register — "airbnb.com.evil.com" and "airbnb.evil.com" both satisfy it —
 * which is exactly the SSRF bypass we must not permit. Matching against a
 * fixed set of registrable domains makes "airbnb" the registrable label, not
 * just any label in the name.
 */
const AIRBNB_DOMAINS = [
  "airbnb.com",
  "airbnb.ca",
  "airbnb.co.uk",
  "airbnb.com.au",
  "airbnb.de",
  "airbnb.fr",
  "airbnb.es",
  "airbnb.it",
  "airbnb.nl",
  "airbnb.ie",
  "airbnb.mx",
  "airbnb.pt",
  "airbnb.at",
  "airbnb.ch",
  "airbnb.dk",
  "airbnb.se",
];

function hostIsAllowed(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, ""); // strip trailing dot
  return AIRBNB_DOMAINS.some((d) => host === d || host.endsWith(`.${d}`));
}

/**
 * SSRF guard: accept only https:// URLs, with no embedded credentials, whose
 * hostname is one of the registrable Airbnb domains above (or a subdomain of
 * one). Re-run on every redirect hop — see fetchIcsWithTimeout.
 */
function isAllowedRemoteIcalUrl(rawUrl: string): boolean {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return false;
  }
  if (url.protocol !== "https:") return false;
  // Reject user:pass@host forms that can confuse allowlist reasoning.
  if (url.username || url.password) return false;
  return hostIsAllowed(url.hostname);
}

async function fetchIcsWithTimeout(url: string): Promise<string> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    // Follow redirects manually so the SSRF allowlist is re-checked on EVERY
    // hop. With the default redirect:"follow", the guard would only inspect
    // the first URL and an allowed host could 30x us onto an internal target.
    let currentUrl = url;
    let res: Response;
    for (let hop = 0; ; hop++) {
      res = await fetch(currentUrl, {
        signal: controller.signal,
        redirect: "manual",
        headers: { "User-Agent": "CleanTurn/1.0 (+localhost sync)" },
      });
      if (res.status >= 300 && res.status < 400) {
        if (hop >= MAX_REDIRECTS) {
          throw new Error("iCal fetch exceeded redirect limit");
        }
        const location = res.headers.get("location");
        if (!location) {
          throw new Error("iCal redirect response missing Location header");
        }
        const nextUrl = new URL(location, currentUrl).toString();
        if (!isAllowedRemoteIcalUrl(nextUrl)) {
          throw new Error("Refused to follow iCal redirect: SSRF guard rejected target");
        }
        currentUrl = nextUrl;
        continue;
      }
      break;
    }
    if (!res.ok) {
      throw new Error(`iCal fetch failed with status ${res.status}`);
    }
    const reader = res.body?.getReader();
    if (!reader) {
      const text = await res.text();
      if (text.length > MAX_RESPONSE_BYTES) {
        throw new Error("iCal response exceeded 1MB cap");
      }
      return text;
    }
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > MAX_RESPONSE_BYTES) {
          throw new Error("iCal response exceeded 1MB cap");
        }
        chunks.push(value);
      }
    }
    const combined = Buffer.concat(chunks.map((c) => Buffer.from(c)));
    return combined.toString("utf-8");
  } finally {
    clearTimeout(timeout);
  }
}

async function fetchIcsWithRetry(url: string): Promise<string> {
  try {
    return await fetchIcsWithTimeout(url);
  } catch (firstErr) {
    try {
      return await fetchIcsWithTimeout(url);
    } catch (secondErr) {
      throw secondErr instanceof Error ? secondErr : new Error(String(firstErr));
    }
  }
}

/**
 * Get the raw ICS text for a property. Local short-circuit: if the URL
 * contains /api/dev/ical/, generate the ICS in-process from lib/fixtures.ts
 * instead of making an HTTP request — but still run the result through
 * lib/ical.ts so the parser is exercised.
 */
async function getIcsTextForProperty(icalUrl: string): Promise<string> {
  const marker = LOCAL_SHORT_CIRCUIT_MARKER;
  const idx = icalUrl.indexOf(marker);
  if (idx !== -1) {
    const key = icalUrl.slice(idx + marker.length).split(/[/?#]/)[0];
    const events = demoEvents(key, todayStr());
    return eventsToIcs(events);
  }

  if (!isAllowedRemoteIcalUrl(icalUrl)) {
    throw new Error("Refused to fetch iCal URL: SSRF guard rejected host/protocol");
  }

  return fetchIcsWithRetry(icalUrl);
}

async function loadExistingBookingsForProperty(
  propertyId: string
): Promise<ExistingBooking[]> {
  const bookings = await prisma.booking.findMany({
    where: { propertyId },
    include: { job: true },
  });

  return bookings.map((b) => ({
    id: b.id,
    icalUid: b.icalUid,
    checkinDate: b.checkinDate,
    checkoutDate: b.checkoutDate,
    status: b.status as "active" | "cancelled",
    job: b.job
      ? {
          id: b.job.id,
          status: b.job.status,
          cleanerId: b.job.cleanerId,
        }
      : null,
  }));
}

async function applyCreates(
  propertyId: string,
  cleanCostCents: number,
  creates: { icalUid: string; checkinDate: string; checkoutDate: string }[]
): Promise<number> {
  let count = 0;
  for (const c of creates) {
    // Transactional so a mid-run kill (deploy restart) can't strand a booking
    // without its job — every booking must have one.
    const created = await prisma.$transaction(async (tx) => {
      // Guard against a rare race/duplicate within the same run.
      const existing = await tx.booking.findUnique({
        where: { propertyId_icalUid: { propertyId, icalUid: c.icalUid } },
      });
      if (existing) return false;

      const booking = await tx.booking.create({
        data: {
          propertyId,
          icalUid: c.icalUid,
          checkinDate: c.checkinDate,
          checkoutDate: c.checkoutDate,
          status: "active",
        },
      });

      await tx.job.create({
        data: {
          bookingId: booking.id,
          propertyId,
          date: c.checkoutDate,
          costCents: cleanCostCents,
          status: "assigned",
        },
      });
      return true;
    });

    if (created) count++;
  }
  return count;
}

async function applyMoves(
  moves: {
    bookingId: string;
    jobId: string;
    newCheckinDate: string;
    newCheckoutDate: string;
    resetCompletedJob: boolean;
  }[]
): Promise<number> {
  let count = 0;
  for (const m of moves) {
    // Booking dates and job date/status must move together — transactional
    // for the same kill-safety reason as applyCreates.
    await prisma.$transaction([
      prisma.booking.update({
        where: { id: m.bookingId },
        data: {
          checkinDate: m.newCheckinDate,
          checkoutDate: m.newCheckoutDate,
        },
      }),
      prisma.job.update({
        where: { id: m.jobId },
        data: m.resetCompletedJob
          ? {
              date: m.newCheckoutDate,
              status: "assigned",
              arrivedAt: null,
              leftAt: null,
              cleanedAt: null,
            }
          : {
              date: m.newCheckoutDate,
            },
      }),
    ]);

    count++;

    const job = await prisma.job.findUnique({
      where: { id: m.jobId },
      select: { cleanerId: true, status: true },
    });
    if (job?.cleanerId && job.status !== "cancelled") {
      await notifyCleaner("job_moved", m.jobId);
    }
  }
  return count;
}

async function applyCancels(
  cancels: { bookingId: string; jobId: string; hadAssignedCleaner: boolean }[]
): Promise<number> {
  let count = 0;
  for (const c of cancels) {
    await prisma.$transaction([
      prisma.booking.update({
        where: { id: c.bookingId },
        data: { status: "cancelled" },
      }),
      prisma.job.update({
        where: { id: c.jobId },
        data: { status: "cancelled" },
      }),
    ]);
    count++;

    if (c.hadAssignedCleaner) {
      await notifyCleaner("job_cancelled", c.jobId);
    }
  }
  return count;
}

/**
 * Undo a sync cancellation for bookings that are back in the feed. The job
 * returns to the status its own timestamps imply; a job an admin already
 * un-cancelled by hand keeps whatever status they gave it.
 */
async function applyReinstates(
  reinstates: { bookingId: string; jobId: string | null; checkinDate: string; checkoutDate: string }[]
): Promise<number> {
  let count = 0;
  for (const r of reinstates) {
    await prisma.$transaction(async (tx) => {
      await tx.booking.update({
        where: { id: r.bookingId },
        data: { status: "active", checkinDate: r.checkinDate, checkoutDate: r.checkoutDate },
      });
      if (!r.jobId) return;
      const job = await tx.job.findUnique({ where: { id: r.jobId } });
      if (!job) return;
      const status =
        job.status !== "cancelled"
          ? job.status
          : job.cleanedAt
            ? "completed"
            : job.arrivedAt
              ? "in_progress"
              : "assigned";
      await tx.job.update({ where: { id: r.jobId }, data: { status, date: r.checkoutDate } });
    });
    count++;
  }
  return count;
}

// Exported for reuse by the manual-clean create route: a manually added job
// must get the same-day-turnover flag if a booking checks in on its date.
export async function recomputeSameDayForProperty(propertyId: string, today: string): Promise<void> {
  const activeBookings = await prisma.booking.findMany({
    where: { propertyId, status: "active" },
    select: { propertyId: true, checkinDate: true, status: true },
  });

  const futureJobs = await prisma.job.findMany({
    where: {
      propertyId,
      date: { gte: today },
      status: { not: "cancelled" },
    },
    select: { id: true, propertyId: true, date: true },
  });

  const jobInputs: SameDayJobInput[] = futureJobs.map((j) => ({
    id: j.id,
    propertyId: j.propertyId,
    date: j.date,
  }));
  const bookingInputs: SameDayBookingInput[] = activeBookings.map((b) => ({
    propertyId: b.propertyId,
    checkinDate: b.checkinDate,
    status: b.status as "active" | "cancelled",
  }));

  const results = computeSameDay(jobInputs, bookingInputs);

  for (const r of results) {
    await prisma.job.update({
      where: { id: r.jobId },
      data: {
        sameDayTurnover: r.sameDayTurnover,
        nextCheckinNote: r.nextCheckinNote,
      },
    });
  }
}

async function maybeNotifyFeedError(propertyId: string, nickname: string): Promise<void> {
  const property = await prisma.property.findUnique({ where: { id: propertyId } });
  if (!property || property.syncStatus !== "error") return;

  // "failing for > 6h": use updatedAt-less signal — we approximate using
  // lastSyncAt (last time it was healthy) vs now. If lastSyncAt is null
  // (never synced OK, e.g. a brand-new property whose first sync failed),
  // fall back to createdAt so we still wait the full 6h before alerting
  // instead of alerting immediately on first-ever failure.
  const sinceHealthy = property.lastSyncAt
    ? Date.now() - property.lastSyncAt.getTime()
    : Date.now() - property.createdAt.getTime();

  if (sinceHealthy < FEED_ERROR_ALERT_THRESHOLD_MS) return;

  const dedupeMarker = `feed-error:${propertyId}`;

  const recentAlert = await prisma.notificationLog.findFirst({
    where: {
      template: "admin_alert",
      recipient: "admin",
      status: "sent",
      error: dedupeMarker,
      createdAt: { gte: new Date(Date.now() - ADMIN_ALERT_LOOKBACK_MS) },
    },
    orderBy: { createdAt: "desc" },
  });

  if (recentAlert) return;

  await notifyAdmin(`Feed error for "${nickname}" has persisted over 6h. Check its iCal URL.`);

  // Stamp a dedupe marker on the row we just wrote (best-effort; ignore
  // errors since notify already logged the primary row).
  try {
    const latest = await prisma.notificationLog.findFirst({
      where: { template: "admin_alert", recipient: "admin" },
      orderBy: { createdAt: "desc" },
    });
    if (latest) {
      await prisma.notificationLog.update({
        where: { id: latest.id },
        data: { error: dedupeMarker },
      });
    }
  } catch {
    // non-fatal
  }
}

async function maybeNotifyUnassignedDigest(today: string): Promise<void> {
  const cutoff = addDays(today, UNASSIGNED_WINDOW_DAYS);

  const unassignedCount = await prisma.job.count({
    where: {
      cleanerId: null,
      status: { notIn: ["completed", "cancelled"] },
      date: { gte: today, lte: cutoff },
    },
  });

  if (unassignedCount === 0) return;

  const dedupeMarker = "unassigned-digest";
  const recentAlert = await prisma.notificationLog.findFirst({
    where: {
      template: "admin_alert",
      recipient: "admin",
      error: dedupeMarker,
      createdAt: { gte: new Date(Date.now() - ADMIN_ALERT_LOOKBACK_MS) },
    },
    orderBy: { createdAt: "desc" },
  });

  if (recentAlert) return;

  await notifyAdmin(
    `${unassignedCount} clean${unassignedCount === 1 ? "" : "s"} unassigned in the next 48 hours.`
  );

  try {
    const latest = await prisma.notificationLog.findFirst({
      where: { template: "admin_alert", recipient: "admin" },
      orderBy: { createdAt: "desc" },
    });
    if (latest) {
      await prisma.notificationLog.update({
        where: { id: latest.id },
        data: { error: dedupeMarker },
      });
    }
  } catch {
    // non-fatal
  }
}

type PropertyForSync = {
  id: string;
  nickname: string;
  icalUrl: string;
  cleanCostCents: number;
};

export type PropertySyncResult = {
  created: number;
  moved: number;
  cancelled: number;
  /** Cancelled bookings restored because they are back in the feed. */
  reinstated: number;
  /** Cancellations the circuit breaker held back (not applied). */
  held: number;
  guardError: string | null;
};

/**
 * Sync ONE property against its feed. Creates and moves are always applied.
 * Cancellations are applied unless the circuit breaker trips, in which case
 * they are held and the property is marked `error` with the reason — except
 * those whose booking ids are in `approvedCancelBookingIds` (an admin
 * reviewed them on the Properties page and confirmed them in Airbnb).
 *
 * Throws on fetch/parse failures; the caller records those.
 */
export async function syncProperty(
  property: PropertyForSync,
  today: string,
  opts: { approvedCancelBookingIds?: ReadonlySet<string> } = {}
): Promise<PropertySyncResult> {
  const icsText = await getIcsTextForProperty(property.icalUrl);
  const parsedEvents = parseIcs(icsText);
  const existingBookings = await loadExistingBookingsForProperty(property.id);
  const { creates, moves, cancels, reinstates } = reconcile(existingBookings, parsedEvents, today);

  // Circuit breaker: a booking gone from a complete calendar was cancelled
  // and is applied. Cancels are held only when the feed is suspect — not a
  // complete calendar, or the booking's UID is still there under another
  // SUMMARY. New bookings and date moves always go through.
  const complete = isCompleteCalendar(icsText);
  const incomplete = feedSafetyError(existingBookings, complete, cancels, today) !== null;
  const summaries = feedUids(icsText);
  const suspect = incomplete ? cancels : cancelsStillInFeed(cancels, existingBookings, summaries);

  const approved = opts.approvedCancelBookingIds;
  if (incomplete && approved && approved.size > 0) {
    throw new Error(
      "Airbnb is sending an incomplete calendar right now, so nothing was cancelled. Try again after the next sync."
    );
  }

  const suspectIds = new Set(suspect.map((c) => c.bookingId));
  const toCancel = cancels.filter((c) => !suspectIds.has(c.bookingId) || approved?.has(c.bookingId));
  const heldList = cancels.filter((c) => !toCancel.includes(c));
  const held = heldList.length;
  const guardError =
    held === 0
      ? null
      : incomplete
        ? feedSafetyError(existingBookings, complete, heldList, today)
        : stillInFeedMessage(heldList, existingBookings, summaries, today);

  const created = await applyCreates(property.id, property.cleanCostCents, creates);
  const moved = await applyMoves(moves);
  const cancelled = await applyCancels(toCancel);
  const reinstated = await applyReinstates(reinstates);

  await recomputeSameDayForProperty(property.id, today);

  if (held > 0) {
    // lastSyncAt deliberately NOT bumped: it's the "last healthy" marker the
    // 6h feed-error alert measures from.
    await prisma.property.update({
      where: { id: property.id },
      data: { syncStatus: "error", syncError: guardError },
    });
  } else {
    await prisma.property.update({
      where: { id: property.id },
      data: { syncStatus: "ok", syncError: null, lastSyncAt: new Date() },
    });
  }

  return { created, moved, cancelled, reinstated, held, guardError: held > 0 ? guardError : null };
}

export type HeldCancellation = {
  bookingId: string;
  checkinDate: string;
  checkoutDate: string;
  cleanerName: string | null;
};

/**
 * Dry run for the admin review dialog: which future bookings the current feed
 * would cancel for this property. Read-only.
 */
export async function previewCancellations(propertyId: string): Promise<HeldCancellation[]> {
  const property = await prisma.property.findUnique({ where: { id: propertyId } });
  if (!property) throw new Error("Property not found");

  const icsText = await getIcsTextForProperty(property.icalUrl);
  const existing = await loadExistingBookingsForProperty(property.id);
  const { cancels } = reconcile(existing, parseIcs(icsText), todayStr());
  if (cancels.length === 0) return [];

  const rows = await prisma.booking.findMany({
    where: { id: { in: cancels.map((c) => c.bookingId) } },
    include: { job: { include: { cleaner: { select: { name: true } } } } },
    orderBy: { checkoutDate: "asc" },
  });
  return rows.map((b) => ({
    bookingId: b.id,
    checkinDate: b.checkinDate,
    checkoutDate: b.checkoutDate,
    cleanerName: b.job?.cleaner?.name ?? null,
  }));
}

/**
 * Admin-confirmed apply: re-sync the property, applying the held
 * cancellations the admin reviewed. A booking that has since reappeared in
 * the feed is simply not cancelled (it's no longer in reconcile's cancels).
 */
export async function applyApprovedCancellations(
  propertyId: string,
  bookingIds: string[]
): Promise<PropertySyncResult> {
  return withSyncLock(async () => {
    const property = await prisma.property.findUnique({ where: { id: propertyId } });
    if (!property) throw new Error("Property not found");
    return syncProperty(property, todayStr(), { approvedCancelBookingIds: new Set(bookingIds) });
  });
}

/**
 * runSync(): iterate active properties sequentially, reconcile bookings
 * against the freshly parsed calendar feed, apply changes via prisma,
 * recompute same-day flags, and fire admin alerts. Returns aggregate
 * counts. Never throws — a single property's failure is recorded on that
 * property (syncStatus/syncError) and counted as an error, and the loop
 * continues.
 */
export async function runSync(): Promise<SyncCounts> {
  const today = todayStr();
  const counts: SyncCounts = { created: 0, moved: 0, cancelled: 0, errors: 0 };
  let reinstatedTotal = 0;

  const properties = await prisma.property.findMany({
    where: { active: true },
    orderBy: { createdAt: "asc" },
  });

  for (const property of properties) {
    try {
      const r = await syncProperty(property, today);
      counts.created += r.created;
      counts.moved += r.moved;
      counts.cancelled += r.cancelled;
      reinstatedTotal += r.reinstated;
      if (r.guardError) {
        counts.errors += 1;
        console.error(`[sync] property ${property.id} (${property.nickname}) held ${r.held} cancel(s):`, r.guardError);
      }
    } catch (err) {
      counts.errors += 1;
      const message = err instanceof Error ? err.message : String(err);
      try {
        await prisma.property.update({
          where: { id: property.id },
          data: {
            syncStatus: "error",
            syncError: friendlyFeedError(message),
          },
        });
      } catch (updateErr) {
        console.error(`[sync] failed to record error for property ${property.id}:`, updateErr);
      }
      console.error(`[sync] property ${property.id} (${property.nickname}) failed:`, message);
    }
  }

  // Admin alerts, after all properties processed.
  try {
    const failingProperties = await prisma.property.findMany({
      where: { active: true, syncStatus: "error" },
    });
    for (const p of failingProperties) {
      await maybeNotifyFeedError(p.id, p.nickname);
    }
  } catch (err) {
    console.error("[sync] admin feed-error alert pass failed:", err);
  }

  try {
    await maybeNotifyUnassignedDigest(today);
  } catch (err) {
    console.error("[sync] admin unassigned-digest alert pass failed:", err);
  }

  // One summary line in the app's own journal: the timer's curl can time out
  // and log a failure while the run actually completes in-process, so the
  // authoritative record must not depend on the HTTP response reaching curl.
  console.log(
    `[sync] done: created=${counts.created} moved=${counts.moved} cancelled=${counts.cancelled} reinstated=${reinstatedTotal} errors=${counts.errors}`
  );

  return counts;
}

// Coalescer lives on globalThis (same pattern as the prisma client) so dev
// HMR re-evaluation can't mint a second lock. Assumes ONE node process — true
// under the systemd unit (`next start`); if this app ever runs as a cluster,
// this must become a cross-process lease instead.
const globalForSync = globalThis as unknown as {
  cleanturnSyncCoalescer?: (fn: () => Promise<SyncCounts>) => Promise<SyncCounts>;
  cleanturnSyncLock?: Promise<unknown>;
};

/**
 * Serialise writers to bookings: the full sync and an admin's single-property
 * apply must never interleave reconciles over the same rows.
 */
function withSyncLock<T>(fn: () => Promise<T>): Promise<T> {
  const prev = globalForSync.cleanturnSyncLock ?? Promise.resolve();
  const run = prev.catch(() => undefined).then(fn);
  globalForSync.cleanturnSyncLock = run.catch(() => undefined);
  return run;
}

/**
 * The only entry point routes should call. While a sync is running, further
 * calls (Sync-now button during a timer tick, overlapping timer ticks) join
 * the in-flight run instead of interleaving a second reconcile over the same
 * rows.
 */
export function runSyncExclusive(): Promise<SyncCounts> {
  const coalesce = (globalForSync.cleanturnSyncCoalescer ??= createCoalescer<SyncCounts>());
  return coalesce(() => withSyncLock(runSync));
}
