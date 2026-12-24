// Booking pages: one per Understory member, at /book/<slug>.
//
// This file is public (it ships to the browser). It holds only what a visitor sees:
// the member's meeting types, working hours, and time zone. Which Google calendars are
// checked and which one a booking lands on are private and live in Vercel environment
// variables, read only by api/booking.js. See docs/booking.md.
//
// To add a member: add an entry here, then set their env vars (docs/booking.md).

export const BOOKING_MEMBERS = [
  {
    slug: 'webs',
    name: 'webs',
    // Shown under the open times, for guests who need a different one.
    email: 'webs@understorycollab.com',
    // IANA time zone the working hours below are in.
    timeZone: 'America/Los_Angeles',
    // Bookable hours per weekday (0 = Sunday). Times are 24h "HH:MM" in timeZone.
    // Sunday to Thursday match webs's Google appointment schedule ("Webs"), confirmed Dec 8 2026.
    workingHours: {
      0: [['07:00', '16:00']],
      1: [['07:00', '18:00']],
      2: [['07:00', '16:00']],
      3: [['07:00', '16:00']],
      4: [['07:00', '16:00']],
      // A day off, with a small window for guests who prefer Fridays (webs, Dec 24 2026).
      5: [['09:00', '11:00']],
    },
    minNoticeHours: 4, // earliest a slot can be booked, from now (webs, Dec 8 2026)
    daysAhead: 90, // how far ahead slots are offered: about 3 months (webs, Dec 24 2026)
    bufferMinutes: 15, // free time kept before and after each meeting (webs, Dec 8 2026)
    // Meeting types confirmed by webs, Dec 8 2026.
    meetingTypes: [
      {
        id: 'intro',
        name: 'Intro chat',
        minutes: 30,
        description: 'A short first conversation to get to know each other.',
      },
      {
        id: 'scoping',
        name: 'Scoping call',
        minutes: 45,
        description: 'Talk through a specific project and whether we are a fit.',
      },
      {
        id: 'paid',
        name: '1:1',
        minutes: 60,
        // Paid up front through Stripe, to Understory Collaborative's account. Amount is in
        // cents. Price and refund rule confirmed by webs, Dec 8 2026.
        price: { amount: 25000, currency: 'usd', label: '$250' },
        // Guests who cancel at least this many hours ahead get a full refund; later, none.
        refundHoursBefore: 24,
        description:
          'An hour on whatever has your team stuck: shipping, collaboration, AI rollout, or leading through change. Share some context when you book so we can dive right in.',
        // The guest must say what they want to work on (webs, Dec 9 2026).
        noteRequired: true,
        noteLabel: 'What would you like to work on?',
      },
    ],
  },
]

export function getBookingMember(slug) {
  return BOOKING_MEMBERS.find((member) => member.slug === slug) || null
}

export function getMeetingType(member, typeId) {
  return member?.meetingTypes.find((type) => type.id === typeId) || null
}
