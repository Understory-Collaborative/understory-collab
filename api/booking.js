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

async function createZoomMeeting(zoom, { topic, start, minutes, timeZone }) {
  if (!zoom.accountId || !zoom.clientId || !zoom.clientSecret) return ''
  try {
    const basic = Buffer.from(`${zoom.clientId}:${zoom.clientSecret}`).toString('base64')
    const tokenRes = await fetch(
      `https://zoom.us/oauth/token?grant_type=account_credentials&account_id=${encodeURIComponent(zoom.accountId)}`,
      { method: 'POST', headers: { Authorization: `Basic ${basic}` } },
    )
    if (!tokenRes.ok) throw new Error(`token ${tokenRes.status}`)
    const { access_token: token } = await tokenRes.json()
    const meetingRes = await fetch('https://api.zoom.us/v2/users/me/meetings', {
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
    if (!meetingRes.ok) throw new Error(`meeting ${meetingRes.status}`)
    return (await meetingRes.json()).join_url || ''
  } catch (error) {
    console.error('Zoom meeting failed:', error.message)
    return ''
  }
}

// ---------- invite + email ----------

const icsText = (s) => String(s).replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n')
const icsDate = (ms) => new Date(ms).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '')

function emailAddress(from) {
  const match = from.match(/<([^>]+)>/)
  return (match ? match[1] : from).trim()
}

function buildIcs({ uid, start, end, summary, description, location, organizer, guestName, guestEmail }) {
  return [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Understory Collaborative//Booking//EN',
    'METHOD:REQUEST',
    'BEGIN:VEVENT',
    `UID:${uid}`,
    `DTSTAMP:${icsDate(Date.now())}`,
    `DTSTART:${icsDate(start)}`,
    `DTEND:${icsDate(end)}`,
    `SUMMARY:${icsText(summary)}`,
    `DESCRIPTION:${icsText(description)}`,
    location ? `LOCATION:${icsText(location)}` : null,
    `ORGANIZER;CN=${icsText(organizer.name)}:mailto:${organizer.email}`,
    `ATTENDEE;CN=${icsText(guestName)};ROLE=REQ-PARTICIPANT;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:${guestEmail}`,
    'STATUS:CONFIRMED',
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

// Guest confirmation email. Inline styles and tables, since email clients ignore most CSS.
// Light palette from the site; every detail has a text label, never color alone.
function guestEmailHtml({ guestName, memberName, typeName, article, when, minutes, videoUrl }) {
  const ink = '#14200a'
  const muted = '#4d5a3a'
  const olive = '#47601e'
  const row = (label, value) =>
    `<tr><td style="padding:8px 16px 8px 0;color:${muted};font-size:14px;vertical-align:top;white-space:nowrap">${label}</td>` +
    `<td style="padding:8px 0;color:${ink};font-size:16px;font-weight:600">${value}</td></tr>`
  const join = videoUrl
    ? `<p style="margin:24px 0 0"><a href="${escapeHtml(videoUrl)}" style="display:inline-block;background:#8ed14f;color:#12300a;font-weight:700;text-decoration:none;padding:12px 20px;border-radius:8px">Join the call</a></p>`
    : ''
  return `<!doctype html><html><body style="margin:0;padding:0;background:#f3f1e4">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f3f1e4"><tr><td align="center" style="padding:32px 16px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#fbfaf3;border:1px solid #d9dcc8;border-radius:12px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif">
<tr><td style="padding:20px 28px;background:${ink};border-radius:12px 12px 0 0;color:#eeeee1;font-size:13px;font-weight:700;letter-spacing:0.08em;text-transform:uppercase">Understory Collaborative</td></tr>
<tr><td style="padding:28px">
<h1 style="margin:0 0 8px;font-size:24px;line-height:1.25;color:${ink}">You're booked</h1>
<p style="margin:0 0 20px;font-size:16px;line-height:1.5;color:${muted}">Hi ${escapeHtml(guestName)}, here are the details for your ${escapeHtml(typeName.toLowerCase())} with ${escapeHtml(memberName)}.</p>
<table role="presentation" cellpadding="0" cellspacing="0" style="border-top:2px solid ${olive};border-bottom:1px solid #d9dcc8;width:100%">
${row('What', `${escapeHtml(article === 'an' ? 'An' : 'A')} ${escapeHtml(typeName.toLowerCase())} with ${escapeHtml(memberName)}`)}
${row('When', escapeHtml(when))}
${row('Length', `${minutes} minutes`)}
${videoUrl ? row('Where', `<a href="${escapeHtml(videoUrl)}" style="color:${olive}">Video call link</a>`) : ''}
</table>
${join}
<p style="margin:24px 0 0;font-size:15px;line-height:1.5;color:${muted}">The calendar invite is attached. Need to change the time? Reply to this email.</p>
<p style="margin:24px 0 0;font-size:15px;line-height:1.5;color:${ink}">${escapeHtml(memberName)}<br><span style="color:${muted}">Understory Collaborative</span></p>
</td></tr></table>
</td></tr></table></body></html>`
}

// ---------- handlers ----------

async function handleGet(req, res, member, type, env) {
  const slots = await openSlots(member, type, env)
  res.setHeader('Cache-Control', 'no-store')
  return res.status(200).json({ ok: true, slots: slots.map((ms) => new Date(ms).toISOString()) })
}

async function handlePost(req, res, member, type, env, body) {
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
  const safeName = name.replace(/[\r\n]+/g, ' ')
  const summary = `${type.name}: ${safeName} + ${member.name}`
  // A fresh Zoom meeting per booking, on the member's own Zoom account. If Zoom is down
  // or not set up, fall back to the member's fixed link (if any) rather than fail.
  const zoomUrl = await createZoomMeeting(env.zoom, {
    topic: `${type.name}: ${safeName} + ${member.name}`,
    start,
    minutes: type.minutes,
    timeZone: member.timeZone,
  })
  const videoUrl = zoomUrl || env.videoUrl
  const descriptionLines = [
    `${type.name} with ${member.name} (Understory Collaborative).`,
    `Guest: ${safeName} <${email}>`,
    note ? `Note: ${note}` : null,
    videoUrl ? `Join: ${videoUrl}` : null,
  ].filter(Boolean)

  // Write to the member's booking calendar only.
  const token = await getAccessToken(env.googleUser)
  const eventRes = await fetch(
    `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(env.calendar)}/events?sendUpdates=none`,
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        summary,
        description: descriptionLines.join('\n'),
        location: videoUrl || undefined,
        start: { dateTime: new Date(start).toISOString(), timeZone: member.timeZone },
        end: { dateTime: new Date(end).toISOString(), timeZone: member.timeZone },
        reminders: { useDefault: true },
      }),
    },
  )
  if (!eventRes.ok) {
    console.error('Booking event insert failed with status', eventRes.status)
    return res.status(502).json({ ok: false, error: 'Could not save the booking' })
  }
  const event = await eventRes.json()

  const organizer = { name: `${member.name} (Understory Collaborative)`, email: emailAddress(env.from) }
  const ics = buildIcs({
    // Our own UID, not Google's iCalUID: reusing Google's makes Gmail match the invite to
    // the event on the member's Google calendar and show that account as the host.
    uid: `booking-${event.id}@understorycollab.com`,
    start,
    end,
    summary,
    description: descriptionLines.join('\n'),
    location: videoUrl,
    organizer,
    guestName: safeName,
    guestEmail: email,
  })

  const guestWhen = formatWhen(start, guestTimeZone || member.timeZone)
  const memberWhen = formatWhen(start, member.timeZone)
  const attachment = [
    {
      filename: 'invite.ics',
      content: Buffer.from(ics).toString('base64'),
      content_type: 'text/calendar; charset=utf-8; method=REQUEST',
    },
  ]

  const article = /^[aeiou]/i.test(type.name) ? 'an' : 'a'
  const guestText = [
    `Hi ${safeName},`,
    '',
    `You're booked for ${article} ${type.name.toLowerCase()} with ${member.name}.`,
    '',
    `When: ${guestWhen}`,
    `Length: ${type.minutes} minutes`,
    videoUrl ? `Join: ${videoUrl}` : null,
    '',
    'The calendar invite is attached. Need to change the time? Reply to this email.',
    '',
    `${member.name}`,
    'Understory Collaborative',
  ]
    .filter((line) => line !== null)
    .join('\n')

  const emailed = await sendEmail({
    from: env.from,
    to: [email],
    reply_to: organizer.email,
    subject: `Booked: ${type.name} with ${member.name}, ${guestWhen}`,
    text: guestText,
    html: guestEmailHtml({
      guestName: safeName,
      memberName: member.name,
      typeName: type.name,
      article,
      when: guestWhen,
      minutes: type.minutes,
      videoUrl: videoUrl,
    }),
    attachments: attachment,
  })

  if (env.notifyTo) {
    const notifyText = [
      `${type.name} booked for ${memberWhen}.`,
      `Guest: ${safeName} <${email}>`,
      note ? `Note: ${note}` : null,
      env.zoom.clientId && !zoomUrl ? 'WARNING: the Zoom meeting could not be created. Send the guest a link.' : null,
      emailed ? 'The guest was emailed the invite.' : 'WARNING: the guest email did not send. Reach out to them directly.',
    ]
      .filter(Boolean)
      .join('\n')
    await sendEmail({
      from: env.from,
      to: [env.notifyTo],
      reply_to: email,
      subject: `New booking: ${type.name} with ${safeName}`,
      text: notifyText,
      html: `<p style="white-space:pre-wrap">${escapeHtml(notifyText)}</p>`,
    })
  }

  return res.status(200).json({ ok: true, emailed })
}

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
  const member = getBookingMember(asString(params.member))
  const type = getMeetingType(member, asString(params.type))
  if (!member || !type) return res.status(404).json({ ok: false, error: 'Unknown member or meeting type' })

  const env = memberEnv(member)
  if (!process.env.BOOKING_GOOGLE_SA_KEY || env.busyCalendars.length === 0 || !env.calendar || !env.from) {
    console.error(`Booking not configured for ${member.slug}`)
    return res.status(503).json({ ok: false, error: 'Booking is not set up yet.' })
  }

  try {
    return req.method === 'GET'
      ? await handleGet(req, res, member, type, env)
      : await handlePost(req, res, member, type, env, body)
  } catch (error) {
    console.error('Booking error:', error.message)
    // The reason names no calendar or person (calendars are counted by position), so it
    // is safe to return and lets setup problems be seen without log access.
    return res.status(502).json({ ok: false, error: 'Calendar is unavailable right now.', reason: error.message })
  }
}
