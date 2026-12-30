/*
 * /api/booking — member booking pages (Vercel Node function).
 *
 *   GET  /api/booking?member=webs&type=intro  → open slots for that meeting type
 *   POST /api/booking                         → book one slot
 *
 * How it stays correct across a member's calendars:
 *   - Open times come from ONE Google Calendar free/busy query over every calendar the
 *     member lists. If Google can't read any one of them, we offer no times at all
 *     (fail closed) rather than risk a double booking.
 *   - A booking is re-checked against free/busy right before it is written.
 *   - The event is written to the member's own booking calendar only.
 *
 * Shared events: when the member's Understory Google account has given permission
 * (GOOGLE_REFRESH_TOKEN below), we check free/busy and write the event as that account, and
 * add the guest to it.
 * Google sends the invite, and any change the member makes in Google Calendar reaches the
 * guest. Our own email still goes out, with the Reschedule and Cancel buttons. Without that
 * permission, no guest is added and our email carries an .ics invite instead. Each event
 * remembers which kind it is (`shared`), so earlier bookings keep working the way they began.
 *
 * Environment variables (set in Vercel, never committed). <SLUG> is the member slug in
 * upper case, e.g. WEBS. See docs/booking.md.
 *   BOOKING_GOOGLE_SA_KEY          — service account JSON key (shared by all members)
 *   BOOKING_<SLUG>_GOOGLE_USER     — optional: Workspace user to act as (domain-wide
 *                                    delegation). Without it the service account itself
 *                                    must have the calendars shared with it.
 *   BOOKING_<SLUG>_BUSY_CALENDARS  — comma-separated calendar IDs to check for busy time
 *   BOOKING_<SLUG>_CALENDAR        — calendar ID bookings are written to
 *   BOOKING_<SLUG>_GOOGLE_REFRESH_TOKEN — optional: permission to act as the Google
 *                                    account that owns CALENDAR (shared events, above)
 *   BOOKING_GOOGLE_OAUTH_CLIENT_ID, BOOKING_GOOGLE_OAUTH_CLIENT_SECRET — the Google app that
 *                                    permission was given to (shared by all members)
 *   BOOKING_<SLUG>_FROM            — From address for the guest email, on a Resend-verified
 *                                    domain, e.g. "webs <webs@understorycollab.com>"
 *   BOOKING_<SLUG>_NOTIFY_TO       — where the member's "new booking" email goes
 *   BOOKING_<SLUG>_VIDEO_URL       — optional: video link put in the invite
 *   RESEND_API_KEY                 — already used by the contact form
 *   BOOKING_STRIPE_SECRET_KEY      — Understory Collaborative's Stripe secret key, for
 *                                    meeting types with a price (paid up front)
 *
 * Paid meeting types (a `price` in bookingData.js):
 *   - POST books nothing yet. It re-checks the slot and returns a Stripe Checkout URL.
 *   - After paying, Stripe sends the guest back to /book/<slug>?paid=<session id>, and the
 *     page asks us to confirm. A Stripe webhook (checkout.session.completed) can do the same
 *     thing as a backup, in case the guest closes the tab. Either way we read the session
 *     back from Stripe with our secret key, so neither request is trusted on its own.
 *   - The calendar event's ID is derived from the Checkout session, so confirming twice
 *     books once.
 *   - The slot is not held while the guest pays. If it was taken meanwhile, we refund in
 *     full and email the guest.
 *   - Cancelling refunds in full when the guest cancels at least `refundHoursBefore` hours
 *     ahead, or when the member cancels (the member's email has its own links).
 *
 * Privacy: never logs a guest's name, email, or note, and never returns calendar IDs or
 * event details to the browser, only open start times.
 */

import crypto from 'node:crypto'
import { getBookingMember, getMeetingType } from '../src/data/bookingData.js'

const LIMITS = { name: 200, email: 320, note: 2000 }
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const SLOT_STEP_MINUTES = 30
const SCOPES = [
  'https://www.googleapis.com/auth/calendar.freebusy',
  'https://www.googleapis.com/auth/calendar.events',
].join(' ')

// ---------- small helpers ----------

function readBody(req) {
  if (req.body && typeof req.body === 'object') return req.body
  if (typeof req.body === 'string' && req.body.length > 0) {
    try {
      return JSON.parse(req.body)
    } catch {
      return null
    }
  }
  return {}
}

const asString = (value) => (typeof value === 'string' ? value.trim() : '')

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function ownerLogin(refreshToken) {
  const clientId = (process.env.BOOKING_GOOGLE_OAUTH_CLIENT_ID || '').trim()
  const clientSecret = (process.env.BOOKING_GOOGLE_OAUTH_CLIENT_SECRET || '').trim()
  return refreshToken && clientId && clientSecret ? { refreshToken, clientId, clientSecret } : null
}

function memberEnv(member) {
  const key = member.slug.toUpperCase().replace(/[^A-Z0-9]/g, '_')
  const get = (name) => (process.env[`BOOKING_${key}_${name}`] || '').trim()
  return {
    googleUser: get('GOOGLE_USER'),
    // Set only when all three parts are there. Turns on shared events.
    owner: ownerLogin(get('GOOGLE_REFRESH_TOKEN')),
    busyCalendars: get('BUSY_CALENDARS')
      .split(',')
      .map((id) => id.trim())
      .filter(Boolean),
    calendar: get('CALENDAR'),
    bookingCalendar: get('CALENDAR'), // stays put when `calendar` is swapped for an older one
    from: get('FROM'),
    notifyTo: get('NOTIFY_TO'),
    videoUrl: get('VIDEO_URL'),
    zoom: {
      accountId: get('ZOOM_ACCOUNT_ID'),
      clientId: get('ZOOM_CLIENT_ID'),
      clientSecret: get('ZOOM_CLIENT_SECRET'),
    },
  }
}

// ---------- time zones (no library: Intl does the work) ----------

// Milliseconds the zone is ahead of UTC at a given instant.
function tzOffsetMs(instantMs, timeZone) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    })
      .formatToParts(new Date(instantMs))
      .map((p) => [p.type, p.value]),
  )
  const asUtc = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour, +parts.minute, +parts.second)
  return asUtc - Math.floor(instantMs / 1000) * 1000
}

// Wall-clock time in a zone → UTC milliseconds. Handles DST shifts.
function zonedToUtc(year, month, day, hour, minute, timeZone) {
  const guess = Date.UTC(year, month, day, hour, minute)
  let t = guess - tzOffsetMs(guess, timeZone)
  const second = guess - tzOffsetMs(t, timeZone)
  if (second !== t) t = second
  return t
}

function todayInZone(timeZone) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' })
      .formatToParts(new Date())
      .map((p) => [p.type, p.value]),
  )
  return { year: +parts.year, month: +parts.month - 1, day: +parts.day }
}

// ---------- Google auth + calendar ----------

let cachedToken = null // { key, token, expires }

async function getAccessToken(subject) {
  const raw = process.env.BOOKING_GOOGLE_SA_KEY
  if (!raw) throw Object.assign(new Error('BOOKING_GOOGLE_SA_KEY not set'), { configured: false })
  const sa = JSON.parse(raw)
  const cacheKey = `${sa.client_email}|${subject}`
  if (cachedToken && cachedToken.key === cacheKey && cachedToken.expires > Date.now() + 60_000) {
    return cachedToken.token
  }

  const now = Math.floor(Date.now() / 1000)
  const b64 = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url')
  const claims = { iss: sa.client_email, scope: SCOPES, aud: sa.token_uri || 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600 }
  if (subject) claims.sub = subject
  const unsigned = `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64(claims)}`
  const signature = crypto.createSign('RSA-SHA256').update(unsigned).sign(sa.private_key).toString('base64url')

  const res = await fetch(claims.aud, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: `${unsigned}.${signature}`,
    }),
  })
  if (!res.ok) {
    const detail = await res.json().catch(() => ({}))
    throw new Error(`Google token request failed: ${res.status} ${detail.error || ''}`.trim())
  }
  const data = await res.json()
  cachedToken = { key: cacheKey, token: data.access_token, expires: Date.now() + data.expires_in * 1000 }
  return data.access_token
}

const ownerTokens = new Map() // refresh token → { token, expires }

// Sign in as the Google account that owns the booking calendar.
async function getOwnerToken(owner) {
  const cached = ownerTokens.get(owner.refreshToken)
  if (cached && cached.expires > Date.now() + 60_000) return cached.token
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: owner.refreshToken,
      client_id: owner.clientId,
      client_secret: owner.clientSecret,
    }),
  })
  if (!res.ok) {
    const detail = await res.json().catch(() => ({}))
    throw new Error(`Calendar owner sign-in failed: ${res.status} ${detail.error || ''}`.trim())
  }
  const data = await res.json()
  ownerTokens.set(owner.refreshToken, { token: data.access_token, expires: Date.now() + data.expires_in * 1000 })
  return data.access_token
}

// Who reads free/busy: the calendar owner when signed in, so no other company's account is
// involved. That also means no times are offered if the sign-in stops working, rather than
// failing after a guest has filled in the form or paid.
const busyToken = (env) => (env.owner ? getOwnerToken(env.owner) : getAccessToken(env.googleUser))

// Free/busy is asked for in chunks, so a long booking window never depends on how wide a
// range Google accepts in one request.
const BUSY_CHUNK_MS = 30 * 24 * 3600_000

// Busy intervals across every listed calendar. Throws if any calendar can't be read.
async function getBusy(token, calendarIds, timeMin, timeMax) {
  const chunks = []
  for (let from = timeMin; from < timeMax; from += BUSY_CHUNK_MS) {
    chunks.push(getBusyChunk(token, calendarIds, from, Math.min(from + BUSY_CHUNK_MS, timeMax)))
  }
  return (await Promise.all(chunks)).flat()
}

async function getBusyChunk(token, calendarIds, timeMin, timeMax) {
  const res = await fetch('https://www.googleapis.com/calendar/v3/freeBusy', {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      timeMin: new Date(timeMin).toISOString(),
      timeMax: new Date(timeMax).toISOString(),
      items: calendarIds.map((id) => ({ id })),
    }),
  })
  if (!res.ok) {
    const detail = await res.json().catch(() => ({}))
    throw new Error(`Free/busy request failed: ${res.status} ${detail.error?.status || ''}`.trim())
  }
  const data = await res.json()
  const busy = []
  calendarIds.forEach((id, index) => {
    const cal = data.calendars?.[id]
    if (!cal || (cal.errors && cal.errors.length > 0)) {
      // Log which calendar (by position, not ID) so setup problems are findable.
      throw new Error(`Calendar #${index + 1} could not be read: ${cal?.errors?.[0]?.reason || 'missing'}`)
    }
    for (const b of cal.busy || []) busy.push([Date.parse(b.start), Date.parse(b.end)])
  })
  return busy
}

// ---------- slot math ----------

function candidateSlots(member, type, nowMs) {
  const { timeZone, workingHours, daysAhead, minNoticeHours } = member
  const earliest = nowMs + minNoticeHours * 3600_000
  const today = todayInZone(timeZone)
  const slots = []
  for (let i = 0; i <= daysAhead; i++) {
    const date = new Date(Date.UTC(today.year, today.month, today.day + i))
    const windows = workingHours[date.getUTCDay()] || []
    for (const [from, to] of windows) {
      const [fh, fm] = from.split(':').map(Number)
      const [th, tm] = to.split(':').map(Number)
      const y = date.getUTCFullYear()
      const m = date.getUTCMonth()
      const d = date.getUTCDate()
      const windowEnd = zonedToUtc(y, m, d, th, tm, timeZone)
      for (
        let start = zonedToUtc(y, m, d, fh, fm, timeZone);
        start + type.minutes * 60_000 <= windowEnd;
        start += SLOT_STEP_MINUTES * 60_000
      ) {
        if (start >= earliest) slots.push(start)
      }
    }
  }
  return slots
}

function freeSlots(member, type, candidates, busy) {
  const pad = (member.bufferMinutes || 0) * 60_000
  return candidates.filter((start) => {
    const end = start + type.minutes * 60_000
    return !busy.some(([bs, be]) => bs < end + pad && be > start - pad)
  })
}

async function openSlots(member, type, env) {
  const candidates = candidateSlots(member, type, Date.now())
  if (candidates.length === 0) return []
  const token = await busyToken(env)
  const busy = await getBusy(
    token,
    env.busyCalendars,
    candidates[0] - 3600_000,
    candidates[candidates.length - 1] + type.minutes * 60_000 + 3600_000,
  )
  return freeSlots(member, type, candidates, busy)
}

// For a paid booking confirmed after checkout: the time only has to be in the future and
// still free (with buffer). The notice window is not re-applied, since the guest picked the
// slot while it was open and may have spent a while paying.
async function slotStillFree(member, type, env, start) {
  if (start <= Date.now()) return false
  const token = await busyToken(env)
  const end = start + type.minutes * 60_000
  const busy = await getBusy(token, env.busyCalendars, start - 3600_000, end + 3600_000)
  return freeSlots(member, type, [start], busy).length === 1
}

// ---------- Zoom (Server-to-Server OAuth app on the member's Zoom account) ----------
// Every Zoom call is best effort: a Zoom problem never blocks a booking, a move, or a
// cancellation. The member's notice email says when Zoom failed.

const hasZoom = (zoom) => Boolean(zoom.accountId && zoom.clientId && zoom.clientSecret)

async function zoomToken(zoom) {
  const basic = Buffer.from(`${zoom.clientId}:${zoom.clientSecret}`).toString('base64')
  const res = await fetch(
    `https://zoom.us/oauth/token?grant_type=account_credentials&account_id=${encodeURIComponent(zoom.accountId)}`,
    { method: 'POST', headers: { Authorization: `Basic ${basic}` } },
  )
  if (!res.ok) throw new Error(`token ${res.status}`)
  return (await res.json()).access_token
}

async function createZoomMeeting(zoom, { topic, start, minutes, timeZone }) {
  if (!hasZoom(zoom)) return null
  try {
    const token = await zoomToken(zoom)
    const res = await fetch('https://api.zoom.us/v2/users/me/meetings', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        topic: topic.slice(0, 200),
        type: 2, // scheduled
        start_time: new Date(start).toISOString(),
        duration: minutes,
        timezone: timeZone,
        settings: { waiting_room: true, join_before_host: false },
      }),
    })
    if (!res.ok) throw new Error(`create ${res.status}`)
    const meeting = await res.json()
    return { id: String(meeting.id), url: meeting.join_url }
  } catch (error) {
    console.error('Zoom meeting failed:', error.message)
    return null
  }
}

async function updateZoomMeeting(zoom, id, { start, minutes, timeZone }) {
  if (!hasZoom(zoom) || !id) return false
  try {
    const token = await zoomToken(zoom)
    const res = await fetch(`https://api.zoom.us/v2/meetings/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ start_time: new Date(start).toISOString(), duration: minutes, timezone: timeZone }),
    })
    if (!res.ok) throw new Error(`update ${res.status}`)
    return true
  } catch (error) {
    console.error('Zoom update failed:', error.message)
    return false
  }
}

async function deleteZoomMeeting(zoom, id) {
  if (!hasZoom(zoom) || !id) return false
  try {
    const token = await zoomToken(zoom)
    const res = await fetch(`https://api.zoom.us/v2/meetings/${encodeURIComponent(id)}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${token}` },
    })
    if (!res.ok && res.status !== 404) throw new Error(`delete ${res.status}`)
    return true
  } catch (error) {
    console.error('Zoom delete failed:', error.message)
    return false
  }
}

// ---------- manage links (cancel / reschedule) ----------
// A link carries only "<member>.<eventId>.<signature>": no names or emails in URLs. The
// signing key is derived from the service account key, so there is no extra secret to set.
// Everything else about the booking is read back from the Google event.

function linkKey() {
  const sa = JSON.parse(process.env.BOOKING_GOOGLE_SA_KEY)
  return crypto.createHash('sha256').update(`booking-links:${sa.private_key}`).digest()
}

const sign = (value) => crypto.createHmac('sha256', linkKey()).update(value).digest('base64url').slice(0, 32)

// Guest links: "<member>.<eventId>.<sig>". The member's own links add an "m" marker
// ("<member>.<eventId>.m.<sig>") so a member cancelling always refunds a paid booking.
function makeRef(memberSlug, eventId, forMember = false) {
  const body = forMember ? `${memberSlug}.${eventId}.m` : `${memberSlug}.${eventId}`
  return `${body}.${sign(body)}`
}

function readRef(ref) {
  const parts = String(ref || '').split('.')
  if (parts.length !== 3 && !(parts.length === 4 && parts[2] === 'm')) return null
  const signature = parts.pop()
  const body = parts.join('.')
  const expected = Buffer.from(sign(body))
  const given = Buffer.from(signature)
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return null
  return { memberSlug: parts[0], eventId: parts[1], isMember: parts.length === 3 }
}

function siteOrigin(req) {
  const host = req.headers?.['x-forwarded-host'] || req.headers?.host || 'understorycollab.com'
  return `https://${host}`
}

const manageUrl = (origin, ref, action) => `${origin}/book/manage?ref=${encodeURIComponent(ref)}&do=${action}`

// ---------- Google event read/write ----------

// The owner's sign-in handles the booking calendar. Earlier bookings may be on a calendar the
// owner can't edit, so while GOOGLE_USER is still set, those are reached through it. Remove
// GOOGLE_USER once they're past.
async function calendarFetch(env, path, options = {}) {
  const asOwner = env.owner && (env.calendar === env.bookingCalendar || !env.googleUser)
  const token = asOwner ? await getOwnerToken(env.owner) : await getAccessToken(env.googleUser)
  return fetch(`https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(env.calendar)}${path}`, {
    ...options,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...(options.headers || {}) },
  })
}

// Finds a booking's event. Looks on the booking calendar first, then on the member's other
// listed calendars, so bookings made before the booking calendar changed can still be managed.
// Returns { event, calendar }, or null if it's on none of them.
async function findEvent(env, eventId) {
  const path = `/events/${encodeURIComponent(eventId)}`
  const res = await calendarFetch(env, path)
  if (res.ok) return { event: await res.json(), calendar: env.calendar }
  if (res.status !== 404 && res.status !== 410) throw new Error(`Event read failed: ${res.status}`)
  for (const calendar of env.busyCalendars) {
    if (calendar === env.calendar) continue
    const other = await calendarFetch({ ...env, calendar }, path)
    if (other.ok) return { event: await other.json(), calendar }
    // 403: a calendar shared as free/busy only, which can't hold bookings.
    if (![403, 404, 410].includes(other.status)) throw new Error(`Event read failed: ${other.status}`)
  }
  return null
}

// The booking behind a manage link, or null if it no longer exists or was cancelled.
async function loadBooking(env, eventId) {
  const found = await findEvent(env, eventId)
  if (!found) return null
  const { event, calendar } = found
  const props = event.extendedProperties?.private || {}
  if (event.status === 'cancelled' || props.booking !== '1') return null
  return {
    event,
    calendar, // where the event lives, which may not be the current booking calendar
    shared: props.shared === '1', // the guest is on the Google event, so Google tells them
    typeId: props.type,
    guestName: props.guestName,
    guestEmail: props.guestEmail,
    guestTimeZone: props.guestTimeZone,
    zoomId: props.zoomId,
    paymentIntent: props.paymentIntent || '',
    videoUrl: event.location || '',
    note: props.note || '',
    start: Date.parse(event.start.dateTime),
    end: Date.parse(event.end.dateTime),
  }
}

// ---------- invite + email ----------

const icsText = (s) => String(s).replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n')
const icsDate = (ms) => new Date(ms).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '')

function emailAddress(from) {
  const match = from.match(/<([^>]+)>/)
  return (match ? match[1] : from).trim()
}

// Our own UID, not Google's iCalUID: reusing Google's makes Gmail match the invite to the
// event on the member's Google calendar and show that account as the host.
const inviteUid = (eventId) => `booking-${eventId}@understorycollab.com`

function buildIcs({ method, sequence, uid, start, end, summary, description, location, organizer, guestName, guestEmail }) {
  return [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Understory Collaborative//Booking//EN',
    `METHOD:${method}`,
    'BEGIN:VEVENT',
    `UID:${uid}`,
    `SEQUENCE:${sequence}`,
    `DTSTAMP:${icsDate(Date.now())}`,
    `DTSTART:${icsDate(start)}`,
    `DTEND:${icsDate(end)}`,
    `SUMMARY:${icsText(summary)}`,
    `DESCRIPTION:${icsText(description)}`,
    location ? `LOCATION:${icsText(location)}` : null,
    `ORGANIZER;CN=${icsText(organizer.name)}:mailto:${organizer.email}`,
    `ATTENDEE;CN=${icsText(guestName)};ROLE=REQ-PARTICIPANT;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:${guestEmail}`,
    `STATUS:${method === 'CANCEL' ? 'CANCELLED' : 'CONFIRMED'}`,
    'END:VEVENT',
    'END:VCALENDAR',
  ]
    .filter(Boolean)
    .join('\r\n')
}

async function sendEmail(payload) {
  const key = process.env.RESEND_API_KEY
  if (!key) return false
  try {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    })
    if (!res.ok) console.error('Booking email failed with status', res.status)
    return res.ok
  } catch {
    console.error('Booking email request failed')
    return false
  }
}

function formatWhen(ms, timeZone) {
  return new Intl.DateTimeFormat('en-US', {
    timeZone,
    weekday: 'long',
    month: 'long',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    timeZoneName: 'short',
  }).format(new Date(ms))
}

// Booking emails. Inline styles and tables, since email clients ignore most CSS. Light
// palette from the site; every detail has a text label, never color alone.
const INK = '#14200a'
const MUTED = '#4d5a3a'
const OLIVE = '#47601e'

function button(href, label, primary) {
  const style = primary
    ? 'background:#8ed14f;color:#12300a;border:2px solid #8ed14f'
    : `background:transparent;color:${OLIVE};border:2px solid ${OLIVE}`
  return `<a href="${escapeHtml(href)}" style="display:inline-block;${style};font-weight:700;text-decoration:none;padding:10px 18px;border-radius:8px;margin:0 8px 8px 0">${escapeHtml(label)}</a>`
}

function emailHtml({ heading, intro, rows, videoUrl, links, closing, signature }) {
  const row = ([label, value]) =>
    `<tr><td style="padding:8px 16px 8px 0;color:${MUTED};font-size:14px;vertical-align:top;white-space:nowrap">${escapeHtml(label)}</td>` +
    `<td style="padding:8px 0;color:${INK};font-size:16px;font-weight:600">${value}</td></tr>`
  const actions = [
    videoUrl ? button(videoUrl, 'Join the call', true) : '',
    links ? button(links.reschedule, 'Reschedule', false) + button(links.cancel, 'Cancel', false) : '',
  ].join('')
  return `<!doctype html><html><body style="margin:0;padding:0;background:#f3f1e4">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f3f1e4"><tr><td align="center" style="padding:32px 16px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#fbfaf3;border:1px solid #d9dcc8;border-radius:12px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif">
<tr><td style="padding:20px 28px;background:${INK};border-radius:12px 12px 0 0;color:#eeeee1;font-size:13px;font-weight:700;letter-spacing:0.08em;text-transform:uppercase">Understory Collaborative</td></tr>
<tr><td style="padding:28px">
<h1 style="margin:0 0 8px;font-size:24px;line-height:1.25;color:${INK}">${escapeHtml(heading)}</h1>
<p style="margin:0 0 20px;font-size:16px;line-height:1.5;color:${MUTED}">${escapeHtml(intro)}</p>
<table role="presentation" cellpadding="0" cellspacing="0" style="border-top:2px solid ${OLIVE};border-bottom:1px solid #d9dcc8;width:100%">
${rows.map(row).join('\n')}
</table>
${actions ? `<p style="margin:24px 0 0">${actions}</p>` : ''}
${closing ? `<p style="margin:16px 0 0;font-size:15px;line-height:1.5;color:${MUTED}">${escapeHtml(closing)}</p>` : ''}
${signature ? `<p style="margin:24px 0 0;font-size:15px;line-height:1.5;color:${INK}">${escapeHtml(signature)}<br><span style="color:${MUTED}">Understory Collaborative</span></p>` : ''}
</td></tr></table>
</td></tr></table></body></html>`
}

const COPY = {
  booked: { guestHeading: "You're booked", subject: 'Booked', memberSubject: 'New booking' },
  moved: { guestHeading: 'Your time has changed', subject: 'Rescheduled', memberSubject: 'Rescheduled' },
  cancelled: { guestHeading: 'Your meeting is cancelled', subject: 'Cancelled', memberSubject: 'Cancelled' },
}

// Email the guest (with the calendar update) and the member about a booking change.
// `payment` (paid types only): { label: '$250', refunded: true | false } — refunded is set
// on cancellation only.
async function sendUpdates(kind, { member, type, env, booking, eventId, sequence, origin, zoomFailed, previousStart, payment }) {
  const copy = COPY[kind]
  const { guestName, guestEmail, guestTimeZone, start, end, videoUrl, note } = booking
  const organizer = { name: `${member.name} (Understory Collaborative)`, email: emailAddress(env.from) }
  const summary = `${type.name}: ${guestName} + ${member.name}`
  const description = [
    `${type.name} with ${member.name} (Understory Collaborative).`,
    videoUrl && kind !== 'cancelled' ? `Join: ${videoUrl}` : null,
  ]
    .filter(Boolean)
    .join('\n')
  const ics = buildIcs({
    method: kind === 'cancelled' ? 'CANCEL' : 'REQUEST',
    sequence,
    uid: inviteUid(eventId),
    start,
    end,
    summary,
    description,
    location: kind === 'cancelled' ? '' : videoUrl,
    organizer,
    guestName,
    guestEmail,
  })
  // Shared events: Google sends the calendar part, and a second copy would show up twice.
  const attachments = booking.shared ? undefined : [
    {
      filename: kind === 'cancelled' ? 'cancel.ics' : 'invite.ics',
      content: Buffer.from(ics).toString('base64'),
      content_type: `text/calendar; charset=utf-8; method=${kind === 'cancelled' ? 'CANCEL' : 'REQUEST'}`,
    },
  ]

  const linksFor = (ref) =>
    kind === 'cancelled' ? null : { reschedule: manageUrl(origin, ref, 'reschedule'), cancel: manageUrl(origin, ref, 'cancel') }
  const links = linksFor(makeRef(member.slug, eventId))
  const memberLinks = linksFor(makeRef(member.slug, eventId, true))
  const paymentRow = !payment
    ? null
    : kind === 'cancelled'
      ? ['Refund', payment.refunded ? `${payment.label}, back to the card used, usually in 5 to 10 business days` : `None (cancelled less than ${type.refundHoursBefore} hours before)`]
      : kind === 'booked'
        ? ['Paid', payment.label]
        : null
  const guestWhen = formatWhen(start, guestTimeZone || member.timeZone)
  const memberWhen = formatWhen(start, member.timeZone)
  const what = `${type.name} with ${member.name}`

  const guestRows = [
    ['What', escapeHtml(what)],
    [kind === 'cancelled' ? 'Was' : 'When', escapeHtml(guestWhen)],
    previousStart ? ['Before', escapeHtml(formatWhen(previousStart, guestTimeZone || member.timeZone))] : null,
    kind === 'cancelled' ? null : ['Length', `${type.minutes} minutes`],
    paymentRow,
  ].filter(Boolean)
  const guestIntro =
    kind === 'booked'
      ? `Hi ${guestName}, here are the details for your ${type.name.toLowerCase()} with ${member.name}.`
      : kind === 'moved'
        ? `Hi ${guestName}, your ${type.name.toLowerCase()} with ${member.name} has a new time.`
        : `Hi ${guestName}, your ${type.name.toLowerCase()} with ${member.name} is cancelled.`
  const guestClosing =
    kind === 'cancelled'
      ? `Want to find another time? Book again at ${origin}/book/${member.slug}`
      : booking.shared
        ? `${kind === 'moved' ? 'Your calendar invite is updated too.' : 'A calendar invite is on its way in a separate email.'} Use the buttons above to change or cancel.`
        : 'The calendar invite is attached. Use the buttons above to change or cancel.'
  const guestText = [
    guestIntro,
    '',
    ...guestRows.map(([label, value]) => `${label}: ${value.replace(/<[^>]+>/g, '')}`),
    videoUrl && kind !== 'cancelled' ? `Join: ${videoUrl}` : null,
    links ? `Reschedule: ${links.reschedule}` : null,
    links ? `Cancel: ${links.cancel}` : null,
    '',
    guestClosing,
    '',
    member.name,
    'Understory Collaborative',
  ]
    .filter((line) => line !== null)
    .join('\n')

  const emailed = await sendEmail({
    from: env.from,
    to: [guestEmail],
    reply_to: organizer.email,
    subject: `${copy.subject}: ${what}, ${guestWhen}`,
    text: guestText,
    html: emailHtml({
      heading: copy.guestHeading,
      intro: guestIntro,
      rows: guestRows,
      videoUrl: kind === 'cancelled' ? '' : videoUrl,
      links,
      closing: guestClosing,
      signature: member.name,
    }),
    attachments,
  })

  if (env.notifyTo) {
    const warnings = [
      zoomFailed ? 'The Zoom meeting could not be updated. Check Zoom and send the guest a link if needed.' : null,
      emailed ? null : 'The guest email did not send. Reach out to them directly.',
    ].filter(Boolean)
    const memberRows = [
      ['Guest', `${escapeHtml(guestName)} &lt;${escapeHtml(guestEmail)}&gt;`],
      [kind === 'cancelled' ? 'Was' : 'When', escapeHtml(memberWhen)],
      previousStart ? ['Before', escapeHtml(formatWhen(previousStart, member.timeZone))] : null,
      paymentRow,
      note ? ['Note', escapeHtml(note)] : null,
      ...warnings.map((w) => ['Warning', escapeHtml(w)]),
    ].filter(Boolean)
    await sendEmail({
      from: env.from,
      to: [env.notifyTo],
      reply_to: guestEmail,
      subject: `${copy.memberSubject}: ${type.name} with ${guestName}, ${memberWhen}`,
      text: [
        ...memberRows.map(([l, v]) => `${l}: ${v.replace(/<[^>]+>/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>')}`),
        memberLinks ? `Reschedule: ${memberLinks.reschedule}` : null,
        memberLinks ? `Cancel: ${memberLinks.cancel}` : null,
      ]
        .filter(Boolean)
        .join('\n'),
      html: emailHtml({
        heading: `${copy.memberSubject}: ${type.name}`,
        intro: `${type.name} with ${guestName}.`,
        rows: memberRows,
        videoUrl: kind === 'cancelled' ? '' : videoUrl,
        links: memberLinks,
      }),
    })
  }
  return emailed
}

// The calendar event a booking writes, minus its private properties.
// `shared` puts the guest on the event itself, so they can see everything in it.
function eventBody({ member, type, guestName, email, note, videoUrl, start, end, label, shared }) {
  return {
    summary: `${type.name}: ${guestName} + ${member.name}`,
    description: [
      `${type.name} with ${member.name} (Understory Collaborative).`,
      shared ? null : `Guest: ${guestName} <${email}>`,
      label ? `Paid: ${label}` : null,
      note ? `Note: ${note}` : null,
      videoUrl ? `Join: ${videoUrl}` : null,
    ]
      .filter(Boolean)
      .join('\n'),
    location: videoUrl || undefined,
    start: { dateTime: new Date(start).toISOString(), timeZone: member.timeZone },
    end: { dateTime: new Date(end).toISOString(), timeZone: member.timeZone },
    reminders: { useDefault: true },
    ...(shared ? { attendees: [{ email, displayName: guestName }] } : {}),
  }
}

// ---------- Stripe (paid meeting types) ----------
// Plain REST calls with the secret key: no SDK. Stripe takes form-encoded bodies.

const stripeKey = () => (process.env.BOOKING_STRIPE_SECRET_KEY || '').trim()

function formEncode(value, prefix = '', out = new URLSearchParams()) {
  for (const [key, v] of Object.entries(value)) {
    if (v === undefined || v === null || v === '') continue
    const name = prefix ? `${prefix}[${key}]` : key
    if (typeof v === 'object') formEncode(v, name, out)
    else out.append(name, String(v))
  }
  return out
}

async function stripeFetch(path, { method = 'GET', params, idempotencyKey } = {}) {
  const headers = { Authorization: `Bearer ${stripeKey()}` }
  if (params) headers['Content-Type'] = 'application/x-www-form-urlencoded'
  if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey
  const res = await fetch(`https://api.stripe.com/v1${path}`, {
    method,
    headers,
    body: params ? formEncode(params).toString() : undefined,
  })
  const data = await res.json().catch(() => ({}))
  return { ok: res.ok, status: res.status, data, replayed: res.headers.get('idempotent-replayed') === 'true' }
}

// One calendar event per Checkout session. Google event IDs allow 0-9 and a-v; hex fits.
const paidEventId = (sessionId) => `pd${crypto.createHash('sha256').update(sessionId).digest('hex').slice(0, 40)}`

const guestCanRefund = (type, start, now = Date.now()) => now <= start - (type.refundHoursBefore || 0) * 3600_000

// Step 1 of a paid booking: hand the guest to Stripe Checkout. Nothing is booked yet.
async function startCheckout(req, res, member, type, guest) {
  if (!stripeKey()) {
    console.error('BOOKING_STRIPE_SECRET_KEY not set')
    return res.status(503).json({ ok: false, error: 'Payments are not set up yet.' })
  }
  const origin = siteOrigin(req)
  const { guestName, email, note, guestTimeZone, start } = guest
  const result = await stripeFetch('/checkout/sessions', {
    method: 'POST',
    params: {
      mode: 'payment',
      customer_email: email,
      line_items: [
        {
          quantity: 1,
          price_data: {
            currency: type.price.currency,
            unit_amount: type.price.amount,
            product_data: {
              name: `${type.name} with ${member.name}`,
              description: `${type.minutes} minutes, ${formatWhen(start, guestTimeZone || member.timeZone)}`,
            },
          },
        },
      ],
      // Stripe's shortest allowed expiry. The slot is re-checked when payment comes back.
      expires_at: Math.floor(Date.now() / 1000) + 30 * 60,
      // Read back when payment completes. Only readable with our secret key.
      metadata: {
        booking: '1',
        member: member.slug,
        type: type.id,
        start: String(start),
        guestName,
        guestEmail: email,
        guestTimeZone,
        note: note.slice(0, 500),
        origin,
      },
      payment_intent_data: {
        description: `${type.name} with ${member.name}`,
        metadata: { member: member.slug, type: type.id },
      },
      success_url: `${origin}/book/${member.slug}?paid={CHECKOUT_SESSION_ID}`,
      cancel_url: `${origin}/book/${member.slug}`,
    },
  })
  if (!result.ok || !result.data.url) {
    console.error('Stripe checkout failed with status', result.status, result.data?.error?.code || '')
    return res.status(502).json({ ok: false, error: 'Could not start payment right now.' })
  }
  return res.status(200).json({ ok: true, checkoutUrl: result.data.url })
}

// The guest paid but the time was taken while they were paying.
async function sendTakenEmails({ member, type, env, guestName, guestEmail, guestTimeZone, start, label, origin }) {
  const when = formatWhen(start, guestTimeZone || member.timeZone)
  const intro = `Hi ${guestName}, someone else booked ${when} while you were paying, so we couldn't book it for you.`
  const rows = [
    ['What', escapeHtml(`${type.name} with ${member.name}`)],
    ['Time you picked', escapeHtml(when)],
    ['Refund', `${escapeHtml(label)}, in full, back to the card used, usually in 5 to 10 business days`],
  ]
  const closing = `Please pick another time at ${origin}/book/${member.slug}. Sorry for the trouble.`
  const emailed = await sendEmail({
    from: env.from,
    to: [guestEmail],
    reply_to: emailAddress(env.from),
    subject: `Refunded: ${type.name} with ${member.name}, that time was just taken`,
    text: [intro, '', ...rows.map(([l, v]) => `${l}: ${v.replace(/<[^>]+>/g, '')}`), '', closing, '', member.name, 'Understory Collaborative'].join('\n'),
    html: emailHtml({ heading: 'That time was just taken', intro, rows, closing, signature: member.name }),
  })
  if (env.notifyTo) {
    const memberRows = [
      ['Guest', `${escapeHtml(guestName)} &lt;${escapeHtml(guestEmail)}&gt;`],
      ['Time they picked', escapeHtml(formatWhen(start, member.timeZone))],
      ['Refund', `${escapeHtml(label)}, in full`],
      emailed ? null : ['Warning', 'The guest email did not send. Reach out to them directly.'],
    ].filter(Boolean)
    await sendEmail({
      from: env.from,
      to: [env.notifyTo],
      reply_to: guestEmail,
      subject: `Refunded: ${type.name} with ${guestName}, the time was taken during payment`,
      text: memberRows.map(([l, v]) => `${l}: ${v.replace(/<[^>]+>/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>')}`).join('\n'),
      html: emailHtml({
        heading: `Refunded: ${type.name}`,
        intro: `${guestName} paid, but the time was booked by someone else first. We refunded them in full.`,
        rows: memberRows,
      }),
    })
  }
}

// Step 2 of a paid booking: payment is back. Safe to call more than once for one session
// (success page and webhook may both call it): the event ID is fixed per session, and
// refunds use an idempotency key.
// Returns { status: 'booked' | 'refunded' | 'cancelled' | 'unpaid' | 'invalid', ... }.
async function finalizePaid(sessionId) {
  if (!/^cs_[A-Za-z0-9_]{10,200}$/.test(sessionId) || !stripeKey()) return { status: 'invalid' }
  const fetched = await stripeFetch(
    `/checkout/sessions/${encodeURIComponent(sessionId)}?expand[]=payment_intent.latest_charge`,
  )
  if (fetched.status === 404) return { status: 'invalid' }
  if (!fetched.ok) throw new Error(`Stripe session read failed: ${fetched.status}`)
  const session = fetched.data
  const meta = session.metadata || {}
  const member = meta.booking === '1' ? getBookingMember(meta.member) : null
  const type = getMeetingType(member, meta.type)
  if (!member || !type?.price) return { status: 'invalid' }

  const start = Number(meta.start)
  const result = { member, type, start }
  if (session.payment_status !== 'paid') return { ...result, status: 'unpaid' }

  const env = memberEnv(member)
  const intent = session.payment_intent || {}
  const eventId = paidEventId(session.id)

  // Already booked (or booked, then cancelled)?
  const existing = await findEvent(env, eventId)
  if (existing) return { ...result, status: existing.event.status === 'cancelled' ? 'cancelled' : 'booked' }
  if (intent.metadata?.bookingCancelled === '1') return { ...result, status: 'cancelled' }
  if ((intent.latest_charge?.amount_refunded || 0) > 0) return { ...result, status: 'refunded' }

  const guestName = meta.guestName
  const guestEmail = meta.guestEmail
  const guestTimeZone = meta.guestTimeZone || ''
  const note = meta.note || ''
  const origin = meta.origin || 'https://understorycollab.com'
  const label = type.price.label

  if (!(await slotStillFree(member, type, env, start))) {
    const refund = await stripeFetch('/refunds', {
      method: 'POST',
      params: { payment_intent: intent.id, reason: 'requested_by_customer', metadata: { why: 'slot_taken' } },
      idempotencyKey: `slot-taken-${session.id}`,
    })
    if (!refund.ok) throw new Error(`Refund failed: ${refund.status}`)
    if (!refund.replayed) {
      await sendTakenEmails({ member, type, env, guestName, guestEmail, guestTimeZone, start, label, origin })
    }
    return { ...result, status: 'refunded' }
  }

  // Claim the slot first with the fixed event ID: a second caller gets 409 and stops here.
  const end = start + type.minutes * 60_000
  // The guest is added after that, once there's a Zoom link to send them.
  const privateProps = (zoomId, shared) => ({
    booking: '1',
    shared: shared ? '1' : '',
    type: type.id,
    guestName,
    guestEmail,
    guestTimeZone,
    zoomId,
    note: note.slice(0, 900),
    paymentIntent: intent.id || '',
  })
  const insert = await calendarFetch(env, '/events?sendUpdates=none', {
    method: 'POST',
    body: JSON.stringify({
      id: eventId,
      ...eventBody({ member, type, guestName, email: guestEmail, note, videoUrl: env.videoUrl, start, end, label }),
      extendedProperties: { private: privateProps('', false) },
    }),
  })
  if (insert.status === 409) return { ...result, status: 'booked' }
  if (!insert.ok) throw new Error(`Event insert failed: ${insert.status}`)

  const zoom = await createZoomMeeting(env.zoom, {
    topic: `${type.name}: ${guestName} + ${member.name}`,
    start,
    minutes: type.minutes,
    timeZone: member.timeZone,
  })
  const videoUrl = zoom?.url || env.videoUrl
  let shared = Boolean(env.owner)
  if (zoom || shared) {
    const patch = await calendarFetch(env, `/events/${eventId}?sendUpdates=${shared ? 'all' : 'none'}`, {
      method: 'PATCH',
      body: JSON.stringify({
        ...eventBody({ member, type, guestName, email: guestEmail, note, videoUrl, start, end, label, shared }),
        extendedProperties: { private: privateProps(zoom?.id || '', shared) },
      }),
    })
    if (!patch.ok) {
      console.error('Paid booking patch failed with status', patch.status)
      shared = false // the guest isn't on the event, so our email carries the invite
    }
  }

  const emailed = await sendUpdates('booked', {
    member,
    type,
    env,
    booking: { shared, guestName, guestEmail, guestTimeZone, start, end, videoUrl, note },
    eventId,
    sequence: 0,
    origin,
    zoomFailed: hasZoom(env.zoom) && !zoom,
    payment: { label },
  })
  return { ...result, status: 'booked', emailed }
}

// ---------- handlers ----------

async function handleSlots(req, res, member, type, env) {
  const slots = await openSlots(member, type, env)
  res.setHeader('Cache-Control', 'no-store')
  return res.status(200).json({ ok: true, slots: slots.map((ms) => new Date(ms).toISOString()) })
}

async function handleBook(req, res, member, type, env, body) {
  const name = asString(body.name)
  const email = asString(body.email)
  const note = asString(body.note)
  const guestTimeZone = asString(body.timeZone)
  const start = Date.parse(asString(body.start))

  const errors = []
  if (!name) errors.push('name is required')
  else if (name.length > LIMITS.name) errors.push('name is too long')
  if (!email) errors.push('email is required')
  else if (email.length > LIMITS.email || !EMAIL_RE.test(email)) errors.push('email is invalid')
  if (note.length > LIMITS.note) errors.push('note is too long')
  if (type.noteRequired && !note) errors.push('note is required')
  if (!Number.isFinite(start)) errors.push('start is invalid')
  if (errors.length > 0) return res.status(400).json({ ok: false, error: errors.join('; ') })

  // Re-check right before writing: the slot must still be one we'd offer now.
  const slots = await openSlots(member, type, env)
  if (!slots.includes(start)) {
    return res.status(409).json({ ok: false, error: 'That time was just taken. Please pick another.' })
  }

  const guestName = name.replace(/[\r\n]+/g, ' ')
  if (type.price) return startCheckout(req, res, member, type, { guestName, email, note, guestTimeZone, start })

  const end = start + type.minutes * 60_000
  // A fresh Zoom meeting per booking, on the member's own Zoom account. If Zoom is down
  // or not set up, fall back to the member's fixed link (if any) rather than fail.
  const zoom = await createZoomMeeting(env.zoom, {
    topic: `${type.name}: ${guestName} + ${member.name}`,
    start,
    minutes: type.minutes,
    timeZone: member.timeZone,
  })
  const videoUrl = zoom?.url || env.videoUrl

  // Write to the member's booking calendar only. Shared: Google invites the guest.
  const shared = Boolean(env.owner)
  const eventRes = await calendarFetch(env, `/events?sendUpdates=${shared ? 'all' : 'none'}`, {
    method: 'POST',
    body: JSON.stringify({
      ...eventBody({ member, type, guestName, email, note, videoUrl, start, end, shared }),
      // Read back by the cancel/reschedule links. Private: only calendar editors see it.
      extendedProperties: {
        private: {
          booking: '1',
          shared: shared ? '1' : '',
          type: type.id,
          guestName,
          guestEmail: email,
          guestTimeZone,
          zoomId: zoom?.id || '',
          note: note.slice(0, 900),
        },
      },
    }),
  })
  if (!eventRes.ok) {
    console.error('Booking event insert failed with status', eventRes.status)
    await deleteZoomMeeting(env.zoom, zoom?.id)
    return res.status(502).json({ ok: false, error: 'Could not save the booking' })
  }
  const event = await eventRes.json()

  const emailed = await sendUpdates('booked', {
    member,
    type,
    env,
    booking: { shared, guestName, guestEmail: email, guestTimeZone, start, end, videoUrl, note },
    eventId: event.id,
    sequence: 0,
    origin: siteOrigin(req),
    zoomFailed: hasZoom(env.zoom) && !zoom,
  })
  return res.status(200).json({ ok: true, emailed })
}

// Cancel and reschedule come from a signed link, so they act only on the booking it names.
async function handleManage(req, res, params) {
  const ref = readRef(asString(params.ref))
  const member = ref && getBookingMember(ref.memberSlug)
  if (!ref || !member) return res.status(404).json({ ok: false, error: 'This link is not valid.' })
  const env = memberEnv(member)
  const action = asString(params.action)

  const booking = await loadBooking(env, ref.eventId)
  const type = booking && getMeetingType(member, booking.typeId)
  if (!booking || !type) {
    return res.status(200).json({ ok: true, status: 'cancelled', member: member.slug, memberName: member.name })
  }

  if (action === 'lookup') {
    res.setHeader('Cache-Control', 'no-store')
    return res.status(200).json({
      ok: true,
      status: 'confirmed',
      member: member.slug,
      memberName: member.name,
      type: type.id,
      typeName: type.name,
      minutes: type.minutes,
      start: new Date(booking.start).toISOString(),
      // Paid bookings: what cancelling now would mean for a refund.
      paid: booking.paymentIntent
        ? {
            label: type.price?.label || '',
            refundHoursBefore: type.refundHoursBefore || 0,
            refundable: ref.isMember || guestCanRefund(type, booking.start),
          }
        : null,
    })
  }

  const origin = siteOrigin(req)
  const bookingEnv = { ...env, calendar: booking.calendar }
  const eventPath = `/events/${encodeURIComponent(ref.eventId)}?sendUpdates=${booking.shared ? 'all' : 'none'}`

  if (action === 'cancel') {
    // Paid: refund first (in full, or not at all), so a failed refund leaves the booking in
    // place rather than cancelled without the money back.
    let payment
    if (booking.paymentIntent) {
      const refunded = ref.isMember || guestCanRefund(type, booking.start)
      if (refunded) {
        const refund = await stripeFetch('/refunds', {
          method: 'POST',
          params: { payment_intent: booking.paymentIntent, reason: 'requested_by_customer', metadata: { why: 'cancelled' } },
          idempotencyKey: `cancel-${ref.eventId}`,
        })
        // Already refunded counts as done.
        if (!refund.ok && refund.data?.error?.code !== 'charge_already_refunded') {
          console.error('Booking refund failed with status', refund.status, refund.data?.error?.code || '')
          return res.status(502).json({ ok: false, error: 'Could not refund right now, so nothing was cancelled.' })
        }
      }
      // Mark the payment so a late Stripe webhook never re-books it.
      await stripeFetch(`/payment_intents/${encodeURIComponent(booking.paymentIntent)}`, {
        method: 'POST',
        params: { metadata: { bookingCancelled: '1' } },
      })
      payment = { label: type.price?.label || '', refunded }
    }
    const del = await calendarFetch(bookingEnv, eventPath, {
      method: 'DELETE',
    })
    if (!del.ok && del.status !== 404 && del.status !== 410) {
      console.error('Booking cancel failed with status', del.status)
      return res.status(502).json({ ok: false, error: 'Could not cancel right now.' })
    }
    const zoomOk = booking.zoomId ? await deleteZoomMeeting(env.zoom, booking.zoomId) : true
    await sendUpdates('cancelled', {
      member,
      type,
      env,
      booking,
      eventId: ref.eventId,
      sequence: (booking.event.sequence || 0) + 1,
      origin,
      zoomFailed: !zoomOk,
      payment,
    })
    return res.status(200).json({ ok: true, status: 'cancelled', refunded: payment ? payment.refunded : null })
  }

  if (action === 'reschedule') {
    const start = Date.parse(asString(params.start))
    if (!Number.isFinite(start)) return res.status(400).json({ ok: false, error: 'start is invalid' })
    const slots = await openSlots(member, type, env)
    if (!slots.includes(start)) {
      return res.status(409).json({ ok: false, error: 'That time was just taken. Please pick another.' })
    }
    const end = start + type.minutes * 60_000
    const patch = await calendarFetch(bookingEnv, eventPath, {
      method: 'PATCH',
      body: JSON.stringify({
        start: { dateTime: new Date(start).toISOString(), timeZone: member.timeZone },
        end: { dateTime: new Date(end).toISOString(), timeZone: member.timeZone },
      }),
    })
    if (!patch.ok) {
      console.error('Booking reschedule failed with status', patch.status)
      return res.status(502).json({ ok: false, error: 'Could not move the booking right now.' })
    }
    const updated = await patch.json()
    const zoomOk = booking.zoomId
      ? await updateZoomMeeting(env.zoom, booking.zoomId, { start, minutes: type.minutes, timeZone: member.timeZone })
      : true
    await sendUpdates('moved', {
      member,
      type,
      env,
      booking: { ...booking, start, end },
      eventId: ref.eventId,
      sequence: Math.max((updated.sequence || 0), (booking.event.sequence || 0) + 1),
      origin,
      zoomFailed: !zoomOk,
      previousStart: booking.start,
    })
    return res.status(200).json({ ok: true, status: 'confirmed', start: new Date(start).toISOString() })
  }

  return res.status(400).json({ ok: false, error: 'Unknown action' })
}

const isConfigured = (env) =>
  Boolean(process.env.BOOKING_GOOGLE_SA_KEY && env.busyCalendars.length > 0 && env.calendar && env.from)

export default async function handler(req, res) {
  if (req.method !== 'GET' && req.method !== 'POST') {
    res.setHeader('Allow', 'GET, POST')
    return res.status(405).json({ ok: false, error: 'Method not allowed' })
  }

  const body = req.method === 'POST' ? readBody(req) : {}
  if (body === null) return res.status(400).json({ ok: false, error: 'Invalid request body' })

  // Honeypot: a filled hidden field means a bot. Pretend success and drop it.
  if (req.method === 'POST' && asString(body.hp_referral)) return res.status(200).json({ ok: true })

  const params = req.method === 'GET' ? req.query || {} : body

  try {
    // Stripe webhook (checkout.session.completed). The body is only a hint: finalizePaid
    // reads the session back from Stripe, so a forged event can't book or refund anything.
    if (req.method === 'POST' && body.object === 'event') {
      const sessionId = body.type === 'checkout.session.completed' ? asString(body.data?.object?.id) : ''
      if (sessionId) await finalizePaid(sessionId)
      return res.status(200).json({ received: true })
    }

    // The booking page, back from Stripe Checkout.
    if (req.method === 'POST' && params.action === 'confirmPaid') {
      const done = await finalizePaid(asString(params.session))
      if (done.status === 'invalid') return res.status(404).json({ ok: false, error: 'Payment not found.' })
      return res.status(200).json({
        ok: true,
        status: done.status,
        type: done.type.id,
        typeName: done.type.name,
        minutes: done.type.minutes,
        start: new Date(done.start).toISOString(),
        emailed: done.emailed,
      })
    }

    if (params.ref) {
      if (!process.env.BOOKING_GOOGLE_SA_KEY) return res.status(503).json({ ok: false, error: 'Booking is not set up yet.' })
      return await handleManage(req, res, params)
    }

    const member = getBookingMember(asString(params.member))
    const type = getMeetingType(member, asString(params.type))
    if (!member || !type) return res.status(404).json({ ok: false, error: 'Unknown member or meeting type' })

    const env = memberEnv(member)
    if (!isConfigured(env)) {
      console.error(`Booking not configured for ${member.slug}`)
      return res.status(503).json({ ok: false, error: 'Booking is not set up yet.' })
    }

    return req.method === 'GET'
      ? await handleSlots(req, res, member, type, env)
      : await handleBook(req, res, member, type, env, body)
  } catch (error) {
    console.error('Booking error:', error.message)
    // The reason names no calendar or person (calendars are counted by position), so it
    // is safe to return and lets setup problems be seen without log access.
    return res.status(502).json({ ok: false, error: 'Calendar is unavailable right now.', reason: error.message })
  }
}
