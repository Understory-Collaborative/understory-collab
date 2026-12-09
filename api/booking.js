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
 *   - The event is written to the member's own booking calendar only, never to anyone
 *     else's. Google sends no invite (no attendees are added); instead we email the guest
 *     an .ics invite from the member's Understory address, so nothing shows another
 *     company's name.
 *
 * Environment variables (set in Vercel, never committed). <SLUG> is the member slug in
 * upper case, e.g. WEBS. See docs/booking.md.
 *   BOOKING_GOOGLE_SA_KEY          — service account JSON key (shared by all members)
 *   BOOKING_<SLUG>_GOOGLE_USER     — optional: Workspace user to act as (domain-wide
 *                                    delegation). Without it the service account itself
 *                                    must have the calendars shared with it.
 *   BOOKING_<SLUG>_BUSY_CALENDARS  — comma-separated calendar IDs to check for busy time
 *   BOOKING_<SLUG>_CALENDAR        — calendar ID bookings are written to
 *   BOOKING_<SLUG>_FROM            — From address for the guest email, on a Resend-verified
 *                                    domain, e.g. "webs <webs@understorycollab.com>"
 *   BOOKING_<SLUG>_NOTIFY_TO       — where the member's "new booking" email goes
 *   BOOKING_<SLUG>_VIDEO_URL       — optional: video link put in the invite
 *   RESEND_API_KEY                 — already used by the contact form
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

function memberEnv(member) {
  const key = member.slug.toUpperCase().replace(/[^A-Z0-9]/g, '_')
  const get = (name) => (process.env[`BOOKING_${key}_${name}`] || '').trim()
  return {
    googleUser: get('GOOGLE_USER'),
    busyCalendars: get('BUSY_CALENDARS')
      .split(',')
      .map((id) => id.trim())
      .filter(Boolean),
    calendar: get('CALENDAR'),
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

// Busy intervals across every listed calendar. Throws if any calendar can't be read.
async function getBusy(token, calendarIds, timeMin, timeMax) {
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
  const token = await getAccessToken(env.googleUser)
  const busy = await getBusy(
    token,
    env.busyCalendars,
    candidates[0] - 3600_000,
    candidates[candidates.length - 1] + type.minutes * 60_000 + 3600_000,
  )
  return freeSlots(member, type, candidates, busy)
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

function makeRef(memberSlug, eventId) {
  return `${memberSlug}.${eventId}.${sign(`${memberSlug}.${eventId}`)}`
}

function readRef(ref) {
  const parts = String(ref || '').split('.')
  if (parts.length !== 3) return null
  const [memberSlug, eventId, signature] = parts
  const expected = Buffer.from(sign(`${memberSlug}.${eventId}`))
  const given = Buffer.from(signature)
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return null
  return { memberSlug, eventId }
}

function siteOrigin(req) {
  const host = req.headers?.['x-forwarded-host'] || req.headers?.host || 'understorycollab.com'
  return `https://${host}`
}

const manageUrl = (origin, ref, action) => `${origin}/book/manage?ref=${encodeURIComponent(ref)}&do=${action}`

// ---------- Google event read/write ----------

async function calendarFetch(env, path, options = {}) {
  const token = await getAccessToken(env.googleUser)
  return fetch(`https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(env.calendar)}${path}`, {
    ...options,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...(options.headers || {}) },
  })
}

// The booking behind a manage link, or null if it no longer exists or was cancelled.
async function loadBooking(env, eventId) {
  const res = await calendarFetch(env, `/events/${encodeURIComponent(eventId)}`)
  if (res.status === 404 || res.status === 410) return null
  if (!res.ok) throw new Error(`Event read failed: ${res.status}`)
  const event = await res.json()
  const props = event.extendedProperties?.private || {}
  if (event.status === 'cancelled' || props.booking !== '1') return null
  return {
    event,
    typeId: props.type,
    guestName: props.guestName,
    guestEmail: props.guestEmail,
    guestTimeZone: props.guestTimeZone,
    zoomId: props.zoomId,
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
async function sendUpdates(kind, { member, type, env, booking, eventId, sequence, origin, zoomFailed, previousStart }) {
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
  const attachments = [
    {
      filename: kind === 'cancelled' ? 'cancel.ics' : 'invite.ics',
      content: Buffer.from(ics).toString('base64'),
      content_type: `text/calendar; charset=utf-8; method=${kind === 'cancelled' ? 'CANCEL' : 'REQUEST'}`,
    },
  ]

  const ref = makeRef(member.slug, eventId)
  const links =
    kind === 'cancelled'
      ? null
      : { reschedule: manageUrl(origin, ref, 'reschedule'), cancel: manageUrl(origin, ref, 'cancel') }
  const guestWhen = formatWhen(start, guestTimeZone || member.timeZone)
  const memberWhen = formatWhen(start, member.timeZone)
  const what = `${type.name} with ${member.name}`

  const guestRows = [
    ['What', escapeHtml(what)],
    [kind === 'cancelled' ? 'Was' : 'When', escapeHtml(guestWhen)],
    previousStart ? ['Before', escapeHtml(formatWhen(previousStart, guestTimeZone || member.timeZone))] : null,
    kind === 'cancelled' ? null : ['Length', `${type.minutes} minutes`],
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
      note ? ['Note', escapeHtml(note)] : null,
      ...warnings.map((w) => ['Warning', escapeHtml(w)]),
    ].filter(Boolean)
    await sendEmail({
      from: env.from,
      to: [env.notifyTo],
      reply_to: guestEmail,
      subject: `${copy.memberSubject}: ${type.name} with ${guestName}, ${memberWhen}`,
      text: memberRows.map(([l, v]) => `${l}: ${v.replace(/<[^>]+>/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>')}`).join('\n'),
      html: emailHtml({
        heading: `${copy.memberSubject}: ${type.name}`,
        intro: `${type.name} with ${guestName}.`,
        rows: memberRows,
        videoUrl: kind === 'cancelled' ? '' : videoUrl,
        links,
      }),
    })
  }
  return emailed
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
  if (!Number.isFinite(start)) errors.push('start is invalid')
  if (errors.length > 0) return res.status(400).json({ ok: false, error: errors.join('; ') })

  // Re-check right before writing: the slot must still be one we'd offer now.
  const slots = await openSlots(member, type, env)
  if (!slots.includes(start)) {
    return res.status(409).json({ ok: false, error: 'That time was just taken. Please pick another.' })
  }

  const end = start + type.minutes * 60_000
  const guestName = name.replace(/[\r\n]+/g, ' ')
  // A fresh Zoom meeting per booking, on the member's own Zoom account. If Zoom is down
  // or not set up, fall back to the member's fixed link (if any) rather than fail.
  const zoom = await createZoomMeeting(env.zoom, {
    topic: `${type.name}: ${guestName} + ${member.name}`,
    start,
    minutes: type.minutes,
    timeZone: member.timeZone,
  })
  const videoUrl = zoom?.url || env.videoUrl

  // Write to the member's booking calendar only. No attendees, so Google emails no one.
  const eventRes = await calendarFetch(env, '/events?sendUpdates=none', {
    method: 'POST',
    body: JSON.stringify({
      summary: `${type.name}: ${guestName} + ${member.name}`,
      description: [
        `${type.name} with ${member.name} (Understory Collaborative).`,
        `Guest: ${guestName} <${email}>`,
        note ? `Note: ${note}` : null,
        videoUrl ? `Join: ${videoUrl}` : null,
      ]
        .filter(Boolean)
        .join('\n'),
      location: videoUrl || undefined,
      start: { dateTime: new Date(start).toISOString(), timeZone: member.timeZone },
      end: { dateTime: new Date(end).toISOString(), timeZone: member.timeZone },
      reminders: { useDefault: true },
      // Read back by the cancel/reschedule links. Private: only calendar editors see it.
      extendedProperties: {
        private: {
          booking: '1',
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
    booking: { guestName, guestEmail: email, guestTimeZone, start, end, videoUrl, note },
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
    })
  }

  const origin = siteOrigin(req)

  if (action === 'cancel') {
    const del = await calendarFetch(env, `/events/${encodeURIComponent(ref.eventId)}?sendUpdates=none`, {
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
    })
    return res.status(200).json({ ok: true, status: 'cancelled' })
  }

  if (action === 'reschedule') {
    const start = Date.parse(asString(params.start))
    if (!Number.isFinite(start)) return res.status(400).json({ ok: false, error: 'start is invalid' })
    const slots = await openSlots(member, type, env)
    if (!slots.includes(start)) {
      return res.status(409).json({ ok: false, error: 'That time was just taken. Please pick another.' })
    }
    const end = start + type.minutes * 60_000
    const patch = await calendarFetch(env, `/events/${encodeURIComponent(ref.eventId)}?sendUpdates=none`, {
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
