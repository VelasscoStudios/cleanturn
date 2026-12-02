import { describe, it, expect } from "vitest";
import { parseIcs, feedUids, isCompleteCalendar } from "../lib/ical";
import {
  reconcile,
  computeSameDay,
  feedSafetyError,
  cancelsStillInFeed,
  stillInFeedMessage,
  friendlyFeedError,
  shortDate,
  createCoalescer,
  type ExistingBooking,
} from "../lib/sync-core";

const TODAY = "2026-07-06";

function icsWith(events: { uid: string; start: string; end: string; summary: string }[]): string {
  const toIcsDate = (d: string) => d.replace(/-/g, "");
  const lines: string[] = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Test//EN",
    "CALSCALE:GREGORIAN",
  ];
  for (const e of events) {
    lines.push(
      "BEGIN:VEVENT",
      `UID:${e.uid}`,
      `DTSTART;VALUE=DATE:${toIcsDate(e.start)}`,
      `DTEND;VALUE=DATE:${toIcsDate(e.end)}`,
      `SUMMARY:${e.summary}`,
      "END:VEVENT"
    );
  }
  lines.push("END:VCALENDAR");
  return lines.join("\r\n");
}

describe("parseIcs", () => {
  it("parses Reserved events into {uid, checkin, checkout}", () => {
    const ics = icsWith([
      { uid: "abc-1@cleanturn.demo", start: "2026-07-01", end: "2026-07-05", summary: "Reserved" },
    ]);
    const events = parseIcs(ics);
    expect(events).toEqual([
      { uid: "abc-1@cleanturn.demo", checkin: "2026-07-01", checkout: "2026-07-05" },
    ]);
  });

  it("ignores 'Airbnb (Not available)' blocks", () => {
    const ics = icsWith([
      { uid: "abc-1@cleanturn.demo", start: "2026-07-01", end: "2026-07-05", summary: "Reserved" },
      { uid: "blocked-1@cleanturn.demo", start: "2026-07-05", end: "2026-07-06", summary: "Airbnb (Not available)" },
    ]);
    const events = parseIcs(ics);
    expect(events).toHaveLength(1);
    expect(events[0].uid).toBe("abc-1@cleanturn.demo");
  });

  it("returns an empty array when there are no Reserved events", () => {
    const ics = icsWith([
      { uid: "blocked-1@cleanturn.demo", start: "2026-07-05", end: "2026-07-06", summary: "Airbnb (Not available)" },
    ]);
    expect(parseIcs(ics)).toEqual([]);
  });

  it("parses multiple Reserved events, preserving order", () => {
    const ics = icsWith([
      { uid: "a@cleanturn.demo", start: "2026-07-01", end: "2026-07-03", summary: "Reserved" },
      { uid: "b@cleanturn.demo", start: "2026-07-03", end: "2026-07-06", summary: "Reserved" },
    ]);
    const events = parseIcs(ics);
    expect(events.map((e) => e.uid)).toEqual(["a@cleanturn.demo", "b@cleanturn.demo"]);
  });
});

function booking(overrides: Partial<ExistingBooking>): ExistingBooking {
  return {
    id: "booking-1",
    icalUid: "uid-1",
    checkinDate: "2026-07-01",
    checkoutDate: "2026-07-05",
    status: "active",
    job: { id: "job-1", status: "assigned", cleanerId: "cleaner-1" },
    ...overrides,
  };
}

describe("reconcile — new bookings", () => {
  it("creates a booking for a brand-new UID", () => {
    const result = reconcile([], [{ uid: "new-1", checkin: "2026-07-10", checkout: "2026-07-14" }], TODAY);
    expect(result.creates).toEqual([
      { icalUid: "new-1", checkinDate: "2026-07-10", checkoutDate: "2026-07-14" },
    ]);
    expect(result.moves).toEqual([]);
    expect(result.cancels).toEqual([]);
  });
});

describe("reconcile — moved bookings", () => {
  it("detects a checkout date change and keeps cleaner/status (non-completed job)", () => {
    const existing = [
      booking({
        icalUid: "uid-1",
        checkinDate: "2026-07-01",
        checkoutDate: "2026-07-05",
        job: { id: "job-1", status: "assigned", cleanerId: "cleaner-1" },
      }),
    ];
    const events = [{ uid: "uid-1", checkin: "2026-07-01", checkout: "2026-07-07" }];
    const result = reconcile(existing, events, TODAY);

    expect(result.creates).toEqual([]);
    expect(result.cancels).toEqual([]);
    expect(result.moves).toEqual([
      {
        bookingId: "booking-1",
        jobId: "job-1",
        newCheckinDate: "2026-07-01",
        newCheckoutDate: "2026-07-07",
        resetCompletedJob: false,
      },
    ]);
  });

  it("flags resetCompletedJob when a completed job's checkout moves into the future", () => {
    const existing = [
      booking({
        icalUid: "uid-1",
        checkinDate: "2026-07-01",
        checkoutDate: "2026-07-03",
        job: { id: "job-1", status: "completed", cleanerId: "cleaner-1" },
      }),
    ];
    // Moves to a date in the future relative to TODAY.
    const events = [{ uid: "uid-1", checkin: "2026-07-01", checkout: "2026-07-20" }];
    const result = reconcile(existing, events, TODAY);

    expect(result.moves).toEqual([
      {
        bookingId: "booking-1",
        jobId: "job-1",
        newCheckinDate: "2026-07-01",
        newCheckoutDate: "2026-07-20",
        resetCompletedJob: true,
      },
    ]);
  });

  it("does not flag resetCompletedJob when a completed job's checkout changes but stays in the past", () => {
    const existing = [
      booking({
        icalUid: "uid-1",
        checkinDate: "2026-06-01",
        checkoutDate: "2026-06-03",
        job: { id: "job-1", status: "completed", cleanerId: "cleaner-1" },
      }),
    ];
    const events = [{ uid: "uid-1", checkin: "2026-06-01", checkout: "2026-06-04" }];
    const result = reconcile(existing, events, TODAY);

    expect(result.moves).toEqual([
      {
        bookingId: "booking-1",
        jobId: "job-1",
        newCheckinDate: "2026-06-01",
        newCheckoutDate: "2026-06-04",
        resetCompletedJob: false,
      },
    ]);
  });

  it("detects a checkin-only change too", () => {
    const existing = [
      booking({
        icalUid: "uid-1",
        checkinDate: "2026-07-01",
        checkoutDate: "2026-07-05",
        job: { id: "job-1", status: "assigned", cleanerId: null },
      }),
    ];
    const events = [{ uid: "uid-1", checkin: "2026-07-02", checkout: "2026-07-05" }];
    const result = reconcile(existing, events, TODAY);
    expect(result.moves).toHaveLength(1);
    expect(result.moves[0].newCheckinDate).toBe("2026-07-02");
  });
});

describe("reconcile — reinstating cancelled bookings", () => {
  const cancelled = () => [
    booking({
      icalUid: "uid-1",
      checkinDate: "2026-07-03",
      checkoutDate: "2026-07-08",
      status: "cancelled",
      job: { id: "job-1", status: "cancelled", cleanerId: "cleaner-1" },
    }),
  ];

  it("reinstates a cancelled booking that is back in the feed, with the feed's dates", () => {
    const result = reconcile(cancelled(), [{ uid: "uid-1", checkin: "2026-07-04", checkout: "2026-07-09" }], TODAY);
    expect(result.reinstates).toEqual([
      { bookingId: "booking-1", jobId: "job-1", checkinDate: "2026-07-04", checkoutDate: "2026-07-09" },
    ]);
    expect(result.creates).toEqual([]);
    expect(result.moves).toEqual([]);
    expect(result.cancels).toEqual([]);
  });

  it("reinstates even when the stay has already ended, so the clean still counts", () => {
    const result = reconcile(cancelled(), [{ uid: "uid-1", checkin: "2026-07-01", checkout: "2026-07-05" }], TODAY);
    expect(result.reinstates).toHaveLength(1);
  });

  it("does not reinstate a cancelled booking that is still missing from the feed", () => {
    expect(reconcile(cancelled(), [], TODAY).reinstates).toEqual([]);
  });
});

describe("reconcile — cancelled bookings", () => {
  it("cancels a booking whose UID disappeared and checkout is today or future", () => {
    const existing = [
      booking({
        icalUid: "uid-1",
        checkinDate: "2026-07-03",
        checkoutDate: "2026-07-08",
        job: { id: "job-1", status: "assigned", cleanerId: "cleaner-1" },
      }),
    ];
    const result = reconcile(existing, [], TODAY);
    expect(result.cancels).toEqual([
      { bookingId: "booking-1", jobId: "job-1", hadAssignedCleaner: true },
    ]);
  });

  it("reports hadAssignedCleaner: false when no cleaner was assigned", () => {
    const existing = [
      booking({
        icalUid: "uid-1",
        checkinDate: "2026-07-03",
        checkoutDate: "2026-07-08",
        job: { id: "job-1", status: "assigned", cleanerId: null },
      }),
    ];
    const result = reconcile(existing, [], TODAY);
    expect(result.cancels).toEqual([
      { bookingId: "booking-1", jobId: "job-1", hadAssignedCleaner: false },
    ]);
  });

  it("never touches a booking that is fully in the past, even if its UID disappeared", () => {
    const existing = [
      booking({
        icalUid: "uid-1",
        checkinDate: "2026-06-01",
        checkoutDate: "2026-06-05", // < TODAY
        job: { id: "job-1", status: "completed", cleanerId: "cleaner-1" },
      }),
    ];
    const result = reconcile(existing, [], TODAY);
    expect(result.cancels).toEqual([]);
    expect(result.moves).toEqual([]);
    expect(result.creates).toEqual([]);
  });

  it("does not cancel a booking that is already cancelled", () => {
    const existing = [
      booking({
        icalUid: "uid-1",
        checkinDate: "2026-07-03",
        checkoutDate: "2026-07-08",
        status: "cancelled",
        job: { id: "job-1", status: "cancelled", cleanerId: null },
      }),
    ];
    const result = reconcile(existing, [], TODAY);
    expect(result.cancels).toEqual([]);
  });
});

describe("reconcile — idempotency", () => {
  it("running reconcile a second time with the resulting state as 'existing' yields zero actions", () => {
    // First run: new booking appears.
    const events = [{ uid: "uid-1", checkin: "2026-07-10", checkout: "2026-07-14" }];
    const first = reconcile([], events, TODAY);
    expect(first.creates).toHaveLength(1);

    // Simulate applying the create, then reconciling again against the
    // same events (as a real duplicate-run would).
    const existingAfterFirstRun: ExistingBooking[] = [
      booking({
        icalUid: "uid-1",
        checkinDate: "2026-07-10",
        checkoutDate: "2026-07-14",
        job: { id: "job-1", status: "assigned", cleanerId: null },
      }),
    ];

    const second = reconcile(existingAfterFirstRun, events, TODAY);
    expect(second.creates).toEqual([]);
    expect(second.moves).toEqual([]);
    expect(second.cancels).toEqual([]);
  });

  it("a full duplicate run (same bookings + same events) is a total no-op across multiple bookings", () => {
    const existing: ExistingBooking[] = [
      booking({
        id: "b1",
        icalUid: "uid-1",
        checkinDate: "2026-07-01",
        checkoutDate: "2026-07-05",
        job: { id: "job-1", status: "completed", cleanerId: "cleaner-1" },
      }),
      booking({
        id: "b2",
        icalUid: "uid-2",
        checkinDate: "2026-07-10",
        checkoutDate: "2026-07-14",
        job: { id: "job-2", status: "assigned", cleanerId: "cleaner-2" },
      }),
    ];
    const events = [
      { uid: "uid-1", checkin: "2026-07-01", checkout: "2026-07-05" },
      { uid: "uid-2", checkin: "2026-07-10", checkout: "2026-07-14" },
    ];
    const result = reconcile(existing, events, TODAY);
    expect(result).toEqual({ creates: [], moves: [], cancels: [], reinstates: [] });
  });
});

describe("computeSameDay", () => {
  it("flags a job whose date matches another active booking's checkin at the same property", () => {
    const jobs = [{ id: "job-1", propertyId: "prop-1", date: "2026-07-05" }];
    const activeBookings = [
      { propertyId: "prop-1", checkinDate: "2026-07-05", status: "active" as const },
    ];
    const result = computeSameDay(jobs, activeBookings);
    expect(result).toEqual([
      { jobId: "job-1", sameDayTurnover: true, nextCheckinNote: null },
    ]);
  });

  it("does not flag when no booking checks in on that date", () => {
    const jobs = [{ id: "job-1", propertyId: "prop-1", date: "2026-07-05" }];
    const activeBookings = [
      { propertyId: "prop-1", checkinDate: "2026-07-06", status: "active" as const },
    ];
    const result = computeSameDay(jobs, activeBookings);
    expect(result).toEqual([
      { jobId: "job-1", sameDayTurnover: false, nextCheckinNote: null },
    ]);
  });

  it("does not flag same-day using a booking at a different property", () => {
    const jobs = [{ id: "job-1", propertyId: "prop-1", date: "2026-07-05" }];
    const activeBookings = [
      { propertyId: "prop-2", checkinDate: "2026-07-05", status: "active" as const },
    ];
    const result = computeSameDay(jobs, activeBookings);
    expect(result[0].sameDayTurnover).toBe(false);
  });

  it("ignores cancelled bookings when computing same-day turnover", () => {
    const jobs = [{ id: "job-1", propertyId: "prop-1", date: "2026-07-05" }];
    const activeBookings = [
      { propertyId: "prop-1", checkinDate: "2026-07-05", status: "cancelled" as const },
    ];
    const result = computeSameDay(jobs, activeBookings);
    expect(result[0].sameDayTurnover).toBe(false);
  });
});

describe("feedSafetyError / cancelsStillInFeed (circuit breaker)", () => {
  function activeBooking(uid: string, checkout: string, jobStatus = "assigned"): ExistingBooking {
    return {
      id: `b-${uid}`,
      icalUid: uid,
      checkinDate: "2026-07-01",
      checkoutDate: checkout,
      status: "active",
      job: { id: `j-${uid}`, status: jobStatus, cleanerId: null },
    };
  }
  const cancelsFor = (bs: ExistingBooking[]) =>
    bs.map((b) => ({ bookingId: b.id, jobId: b.job!.id, hadAssignedCleaner: false }));
  const four = [
    activeBooking("u1", "2026-07-10"),
    activeBooking("u2", "2026-07-15"),
    activeBooking("u3", "2026-07-20"),
    activeBooking("u4", "2026-07-25"),
  ];

  it("complete calendar: any number of cancels is trusted (gone from Airbnb = cancelled)", () => {
    expect(feedSafetyError(four, true, cancelsFor(four), TODAY)).toBeNull();
    expect(feedSafetyError(four, true, cancelsFor(four.slice(0, 3)), TODAY)).toBeNull();
  });

  it("incomplete feed (error page / cut-off) holds cancels while future bookings exist", () => {
    expect(feedSafetyError(four, false, cancelsFor(four.slice(1)), TODAY)).toBe(
      "Airbnb sent an incomplete calendar (an error page or a cut-off download), so 3 cancellations are on hold " +
        "to protect your schedule — checkouts Jul 15, Jul 20, Jul 25. Usually this clears on the next sync; " +
        "if it keeps showing, re-copy the iCal export link from Airbnb."
    );
  });

  it("incomplete feed that cancels nothing is fine", () => {
    expect(feedSafetyError(four, false, [], TODAY)).toBeNull();
  });

  it("ignores cancelled and past bookings when sizing what's at risk", () => {
    const cancelled: ExistingBooking = { ...activeBooking("u1", "2026-07-10"), status: "cancelled" };
    const past = activeBooking("u2", "2026-06-01");
    expect(feedSafetyError([cancelled, past], false, cancelsFor([past]), TODAY)).toBeNull();
  });

  it("holds a cancel whose UID is still in the feed under another SUMMARY", () => {
    const text = icsWith([
      { uid: "u1", start: "2026-07-08", end: "2026-07-10", summary: "Booked" }, // Airbnb renamed "Reserved"
      { uid: "blk", start: "2027-01-01", end: "2027-02-01", summary: "Airbnb (Not available)" },
    ]);
    const existing = [activeBooking("u1", "2026-07-10"), activeBooking("u2", "2026-07-15")];
    const { cancels } = reconcile(existing, parseIcs(text), TODAY);
    expect(cancels.map((c) => c.bookingId)).toEqual(["b-u1", "b-u2"]);
    const held = cancelsStillInFeed(cancels, existing, feedUids(text));
    expect(held.map((c) => c.bookingId)).toEqual(["b-u1"]);
    expect(stillInFeedMessage(held, existing, feedUids(text), TODAY)).toBe(
      '1 booking is still in the Airbnb calendar but now labelled "Booked" instead of "Reserved", so it was not ' +
        "cancelled (on hold) — checkout Jul 10. Check it in Airbnb, then use Review cancellations if it is really cancelled."
    );
  });
});

describe("isCompleteCalendar / feedUids", () => {
  it("a feed with only 'Not available' blocks is a complete calendar", () => {
    const text = icsWith([{ uid: "blk", start: "2027-08-07", end: "2027-11-12", summary: "Airbnb (Not available)" }]);
    expect(parseIcs(text)).toHaveLength(0);
    expect(isCompleteCalendar(text)).toBe(true);
    expect([...feedUids(text)]).toEqual([["blk", "Airbnb (Not available)"]]);
  });

  it("an HTML error page is not a calendar and has no UIDs", () => {
    const html = "<!doctype html><html><body>oops</body></html>";
    expect(isCompleteCalendar(html)).toBe(false);
    expect(feedUids(html).size).toBe(0);
  });

  it("a truncated body is not a complete calendar", () => {
    const text = icsWith([{ uid: "u1", start: "2026-07-10", end: "2026-07-12", summary: "Reserved" }]);
    expect(isCompleteCalendar(text.slice(0, text.length - 20))).toBe(false);
  });
});

describe("createCoalescer", () => {
  it("coalesces concurrent calls into one run", async () => {
    const coalesce = createCoalescer<number>();
    let runs = 0;
    let release: (v: number) => void = () => {};
    const gate = new Promise<number>((r) => (release = r));
    const fn = () => {
      runs++;
      return gate;
    };

    const p1 = coalesce(fn);
    const p2 = coalesce(fn);
    release(42);
    expect(await p1).toBe(42);
    expect(await p2).toBe(42);
    expect(runs).toBe(1);
  });

  it("runs again after the previous run settles", async () => {
    const coalesce = createCoalescer<number>();
    let runs = 0;
    const fn = async () => ++runs;
    expect(await coalesce(fn)).toBe(1);
    expect(await coalesce(fn)).toBe(2);
    expect(runs).toBe(2);
  });

  it("clears the in-flight slot after a rejection", async () => {
    const coalesce = createCoalescer<number>();
    await expect(coalesce(() => Promise.reject(new Error("boom")))).rejects.toThrow("boom");
    expect(await coalesce(async () => 7)).toBe(7);
  });
});

describe("friendlyFeedError / shortDate (plain-English sync errors)", () => {
  it("explains HTTP failures by what the admin should do", () => {
    expect(friendlyFeedError("iCal fetch failed with status 404")).toMatch(/link doesn't exist \(HTTP 404\).*copy the current export link/);
    expect(friendlyFeedError("iCal fetch failed with status 403")).toMatch(/refused this calendar link \(HTTP 403\)/);
    expect(friendlyFeedError("iCal fetch failed with status 503")).toMatch(/Airbnb's calendar service had an error \(HTTP 503\).*retry/);
    expect(friendlyFeedError("iCal fetch failed with status 429")).toMatch(/rate-limiting/);
  });

  it("explains network, timeout, bad-link and size failures", () => {
    expect(friendlyFeedError("This operation was aborted")).toMatch(/timed out.*retry/);
    expect(friendlyFeedError("fetch failed")).toMatch(/network error/);
    expect(friendlyFeedError("Refused to fetch iCal URL: SSRF guard rejected host/protocol")).toMatch(/isn't an https Airbnb link/);
    expect(friendlyFeedError("Refused to follow iCal redirect: SSRF guard rejected target")).toMatch(/isn't an https Airbnb link/);
    expect(friendlyFeedError("iCal fetch exceeded redirect limit")).toMatch(/redirected/);
    expect(friendlyFeedError("iCal response exceeded 1MB cap")).toMatch(/over 1 MB/);
  });

  it("passes unknown errors through unchanged", () => {
    expect(friendlyFeedError("something odd")).toBe("something odd");
  });

  it("formats dates, adding the year only when it differs", () => {
    expect(shortDate("2026-12-13", "2026-11-10")).toBe("Dec 13");
    expect(shortDate("2027-07-11", "2026-11-10")).toBe("Jul 11, 2027");
  });
});
