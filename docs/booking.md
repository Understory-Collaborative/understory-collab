# Member booking pages

Each member gets a page at `/book/<slug>`. The page only offers times when the member is free
across every calendar they list. A booking goes on that member's booking calendar only.

## How it works

| Piece | File | Public? |
|---|---|---|
| Meeting types, hours, time zone | `src/data/bookingData.js` | Yes, ships to the browser |
| Which calendars to check and write to | Vercel env vars | No |
| Free/busy check + booking | `api/booking.js` | Server only |
| Page | `src/pages/book/[slug].astro`, `src/views/Booking.jsx` | Yes |

- **Free/busy:** one Google query over all of the member's calendars. If any calendar can't be
  read, no times are offered at all (fail closed), so a broken share never causes a double booking.
- **Booking:** re-checked right before it's written, then added to the member's booking calendar.
  Google sends no invite. The guest gets an email with a calendar invite from the member's
  Understory address, through Resend.

- **Cancel and reschedule:** every email (guest's and member's) has Reschedule and Cancel buttons.
  They open `/book/manage`, which acts only on the booking named by its signed link. The link holds
  no names or emails; details are read back from the Google event's private properties. Moving or
  cancelling updates the Google event and the Zoom meeting, and emails the guest an updated or
  cancelled invite.
- **Zoom (optional):** with a member's Zoom app set, each booking gets its own Zoom meeting.

## One-time setup (shared)

1. Create a Google Cloud service account with the Calendar API turned on. Make a JSON key.
2. In Vercel, set `BOOKING_GOOGLE_SA_KEY` to the whole JSON key. Never commit it.

## Adding a member

1. Add an entry to `src/data/bookingData.js` with their meeting types and hours.
2. In each of their Google calendars, open **Settings and sharing > Share with specific people** and
   add the service account's email:
   - Calendars to check: **See only free/busy**.
   - The calendar bookings go on: **Make changes to events**.
3. Set these in Vercel (`WEBS` is the slug in upper case):

| Variable | Example | What it is |
|---|---|---|
| `BOOKING_WEBS_BUSY_CALENDARS` | `a@x.com,b@group.calendar.google.com` | Every calendar to check, comma-separated. Include the booking calendar. |
| `BOOKING_WEBS_CALENDAR` | `b@group.calendar.google.com` | Where bookings go |
| `BOOKING_WEBS_FROM` | `webs <webs@understorycollab.com>` | Sender of the guest's invite email |
| `BOOKING_WEBS_NOTIFY_TO` | `webs@understorycollab.com` | Where "new booking" alerts go |
| `BOOKING_WEBS_VIDEO_URL` | `https://meet.google.com/...` | Optional video link in the invite |
| `BOOKING_WEBS_GOOGLE_USER` | `webs@studiowlabs.com` | Optional. Act as this Workspace user (domain-wide delegation) instead of sharing calendars with the service account. |
| `BOOKING_WEBS_ZOOM_ACCOUNT_ID` | from Zoom | Optional. With the two below, each booking gets its own Zoom meeting on the member's Zoom account (Server-to-Server OAuth app, scope `meeting:write:meeting`). Mark the secret as Sensitive. |
| `BOOKING_WEBS_ZOOM_CLIENT_ID` | from Zoom | |
| `BOOKING_WEBS_ZOOM_CLIENT_SECRET` | from Zoom | Secret |

Calendar IDs are in each calendar's **Settings > Integrate calendar**.

How far ahead times are offered is `daysAhead` in `src/data/bookingData.js`.

## Changing which calendar bookings go on

1. Share the new calendar with the account the booking page acts as (`BOOKING_WEBS_GOOGLE_USER`, or
   the service account if that isn't set), with **Make changes to events**. Do this first: if any
   listed calendar can't be read, no times are offered.
2. In Vercel, add the new calendar to `BOOKING_WEBS_BUSY_CALENDARS`. Keep the old one listed, so
   guests who already booked can still reschedule or cancel from their emails.
3. Set `BOOKING_WEBS_CALENDAR` to the new calendar, then redeploy.

## Paid meeting types (Stripe)

A meeting type with a `price` in `src/data/bookingData.js` is paid up front. Payments go to Understory Collaborative's Stripe account.

| Step | What happens |
|---|---|
| Guest clicks **Continue to payment** | The slot is re-checked, then the guest goes to Stripe Checkout. Nothing is booked yet. |
| Guest pays | Stripe sends them back to `/book/<slug>?paid=<session>`. The page asks the API to confirm; the API reads the session from Stripe, then books, creates the Zoom meeting, and emails. |
| Time was taken while they paid | Full refund, and the guest and member are emailed. |
| Guest cancels `refundHoursBefore` or more ahead | Full refund |
| Guest cancels later | No refund. Rescheduling is still open. |
| Member cancels (from their own email's link) | Always a full refund |

Setup:

| Variable | Where | Notes |
|---|---|---|
| `BOOKING_STRIPE_SECRET_KEY` | Vercel | UC's Stripe key: a restricted key (`rk_live_…`) on Production, a test key (`sk_test_…` or `rk_test_…`) on Preview. Mark Sensitive. Permissions: Checkout Sessions, Payment Intents, and Refunds write; Charges read. |

Optional backup: in Stripe, add a webhook to `https://understorycollab.com/api/booking` for `checkout.session.completed`. It books the meeting even if the guest closes the tab before returning. No signing secret is needed: the API re-reads every session from Stripe with the secret key, so a forged event can't book or refund anything.
