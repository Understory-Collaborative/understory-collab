import { useEffect, useMemo, useRef, useState } from 'react'
import './Booking.css'

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const MAX = { name: 200, email: 320, note: 2000 }

// The visitor's own time zone. Times are listed in it so nobody has to convert.
function visitorTimeZone() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
  } catch {
    return 'UTC'
  }
}

const dayKey = (iso, timeZone) =>
  new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(iso))
const dayLabel = (iso, timeZone) =>
  new Intl.DateTimeFormat('en-US', { timeZone, weekday: 'short', month: 'short', day: 'numeric' }).format(new Date(iso))
const timeLabel = (iso, timeZone) =>
  new Intl.DateTimeFormat('en-US', { timeZone, hour: 'numeric', minute: '2-digit' }).format(new Date(iso))
const fullLabel = (iso, timeZone) =>
  new Intl.DateTimeFormat('en-US', {
    timeZone,
    weekday: 'long',
    month: 'long',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    timeZoneName: 'short',
  }).format(new Date(iso))

function Booking({ member }) {
  const [typeId, setTypeId] = useState('')
  const [slots, setSlots] = useState([])
  const [slotStatus, setSlotStatus] = useState('idle') // idle | loading | ready | error | unconfigured
  const [page, setPage] = useState(0)
  const [start, setStart] = useState('')
  const [values, setValues] = useState({ name: '', email: '', note: '', hp_referral: '' })
  const [errors, setErrors] = useState({})
  const [status, setStatus] = useState('idle') // idle | sending | booked | taken | error
  const [timeZone, setTimeZone] = useState('UTC')

  const formHeading = useRef(null)
  const doneHeading = useRef(null)
  const nameRef = useRef(null)
  const emailRef = useRef(null)

  // Read after mount: the page also renders on the server, which has no visitor zone.
  useEffect(() => setTimeZone(visitorTimeZone()), [])

  const type = member.meetingTypes.find((t) => t.id === typeId)

  async function loadSlots(id) {
    setSlotStatus('loading')
    setSlots([])
    setPage(0)
    setStart('')
    try {
      const res = await fetch(`/api/booking?member=${encodeURIComponent(member.slug)}&type=${encodeURIComponent(id)}`)
      if (res.status === 503) return setSlotStatus('unconfigured')
      if (!res.ok) throw new Error(String(res.status))
      const data = await res.json()
      setSlots(data.slots || [])
      setSlotStatus('ready')
    } catch {
      setSlotStatus('error')
    }
  }

  function chooseType(id) {
    setTypeId(id)
    setStatus('idle')
    loadSlots(id)
  }

  const days = useMemo(() => {
    const map = new Map()
    for (const iso of slots) {
      const key = dayKey(iso, timeZone)
      if (!map.has(key)) map.set(key, { key, label: dayLabel(iso, timeZone), slots: [] })
      map.get(key).slots.push(iso)
    }
    return [...map.values()]
  }, [slots, timeZone])

  // Show a few days at a time as columns, like a week view.
  const DAYS_PER_PAGE = 5
  const pageCount = Math.max(1, Math.ceil(days.length / DAYS_PER_PAGE))
  const visibleDays = days.slice(page * DAYS_PER_PAGE, page * DAYS_PER_PAGE + DAYS_PER_PAGE)

  function chooseTime(iso) {
    setStart(iso)
    requestAnimationFrame(() => formHeading.current?.focus())
  }

  function handleChange(event) {
    const { name, value } = event.target
    setValues((prev) => ({ ...prev, [name]: value }))
  }

  async function handleSubmit(event) {
    event.preventDefault()
    if (status === 'sending') return

    const next = {}
    const name = values.name.trim()
    const email = values.email.trim()
    if (!name) next.name = 'Please enter your name.'
    else if (name.length > MAX.name) next.name = `Please keep your name under ${MAX.name} characters.`
    if (!email) next.email = 'Please enter your email address.'
    else if (email.length > MAX.email || !EMAIL_RE.test(email))
      next.email = 'Please enter a valid email address, like name@example.com.'
    if (values.note.trim().length > MAX.note) next.note = `Please keep your note under ${MAX.note} characters.`
    setErrors(next)
    if (next.name) return nameRef.current?.focus()
    if (next.email) return emailRef.current?.focus()
    if (next.note) return

    setStatus('sending')
    try {
      const res = await fetch('/api/booking', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          member: member.slug,
          type: typeId,
          start,
          timeZone,
          name,
          email,
          note: values.note.trim(),
          hp_referral: values.hp_referral,
        }),
      })
      if (res.status === 409) {
        setStatus('taken')
        loadSlots(typeId)
        return
      }
      if (!res.ok) throw new Error(String(res.status))
      setStatus('booked')
      requestAnimationFrame(() => doneHeading.current?.focus())
    } catch {
      setStatus('error')
    }
  }

  if (status === 'booked') {
    return (
      <div className="booking">
        <section className="page-hero" aria-labelledby="booking-done">
          <div className="page-hero-content">
            <h1 id="booking-done" ref={doneHeading} tabIndex={-1}>
              You're booked
            </h1>
            <p className="page-hero-description">
              {type.name} with {member.name}, {fullLabel(start, timeZone)}. A calendar invite is on its
              way to {values.email.trim()}.
            </p>
          </div>
        </section>
      </div>
    )
  }

  const sending = status === 'sending'

  return (
    <div className="booking">
      <section className="page-hero" aria-labelledby="booking-heading">
        <div className="page-hero-content">
          <h1 id="booking-heading">Book time with {member.name}</h1>
          <p className="page-hero-description">Pick what you'd like to talk about, then a time that works for you.</p>
        </div>
      </section>

      <section className="booking-content">
        <div className="section-container booking-steps">
          {/* Step 1: meeting type */}
          <fieldset className="booking-step">
            <legend className="booking-step-title">
              <span className="booking-step-num">Step 1</span> What's this about?
            </legend>
            <div className="booking-types">
              {member.meetingTypes.map((t) => (
                <label key={t.id} className={`booking-type${t.id === typeId ? ' is-selected' : ''}`}>
                  <input
                    type="radio"
                    name="meeting-type"
                    value={t.id}
                    checked={t.id === typeId}
                    onChange={() => chooseType(t.id)}
                    disabled={sending}
                  />
                  <span className="booking-type-name">{t.name}</span>
                  <span className="booking-type-length">{t.minutes} minutes</span>
                  <span className="booking-type-desc">{t.description}</span>
                </label>
              ))}
            </div>
          </fieldset>

          {/* Step 2: day and time */}
          {type && (
            <div className="booking-step">
              <h2 className="booking-step-title">
                <span className="booking-step-num">Step 2</span> Pick a time
              </h2>
              <p className="booking-tz">Times are shown in your time zone: {timeZone.replace(/_/g, ' ')}</p>

              <div role="status" aria-live="polite" className="booking-live">
                {slotStatus === 'loading' && <p>Checking {member.name}'s calendar…</p>}
                {status === 'taken' && <p className="booking-alert">That time was just taken. Please pick another.</p>}
              </div>
              {slotStatus === 'error' && (
                <p className="booking-alert" role="alert">
                  We couldn't load times right now. Please try again, or email{' '}
                  <a href="mailto:contact@understorycollab.com">contact@understorycollab.com</a>.
                </p>
              )}
              {slotStatus === 'unconfigured' && (
                <p className="booking-alert" role="alert">
                  Booking isn't open yet. Please email{' '}
                  <a href="mailto:contact@understorycollab.com">contact@understorycollab.com</a>.
                </p>
              )}
              {slotStatus === 'ready' && days.length === 0 && (
                <p>
                  No open times in the next few weeks. Please email{' '}
                  <a href="mailto:contact@understorycollab.com">contact@understorycollab.com</a>.
                </p>
              )}

              {days.length > 0 && (
                <div className="booking-week">
                  <div className="booking-week-nav">
                    <button
                      type="button"
                      className="btn btn-secondary booking-week-btn"
                      onClick={() => setPage((p) => p - 1)}
                      disabled={page === 0 || sending}
                    >
                      ← Earlier
                    </button>
                    <p className="booking-week-range" aria-live="polite">
                      {visibleDays[0].label} to {visibleDays[visibleDays.length - 1].label}
                    </p>
                    <button
                      type="button"
                      className="btn btn-secondary booking-week-btn"
                      onClick={() => setPage((p) => p + 1)}
                      disabled={page >= pageCount - 1 || sending}
                    >
                      Later →
                    </button>
                  </div>
                  <div className="booking-columns">
                    {visibleDays.map((d) => (
                      <div key={d.key} className="booking-column">
                        <h3 className="booking-day" id={`booking-day-${d.key}`}>
                          {d.label}
                        </h3>
                        <ul className="booking-times" aria-labelledby={`booking-day-${d.key}`}>
                          {d.slots.map((iso) => (
                            <li key={iso}>
                              <button
                                type="button"
                                className="booking-chip"
                                aria-pressed={iso === start}
                                aria-label={`${d.label}, ${timeLabel(iso, timeZone)}`}
                                onClick={() => chooseTime(iso)}
                                disabled={sending}
                              >
                                {timeLabel(iso, timeZone)}
                              </button>
                            </li>
                          ))}
                        </ul>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}

          {/* Step 3: details */}
          {type && start && (
            <form className="booking-step booking-form" onSubmit={handleSubmit} noValidate>
              <h2 className="booking-step-title" ref={formHeading} tabIndex={-1}>
                <span className="booking-step-num">Step 3</span> Your details
              </h2>
              <p className="booking-summary">
                <strong>{type.name}</strong>, {fullLabel(start, timeZone)} ({type.minutes} minutes)
              </p>

              {status === 'error' && (
                <p className="booking-alert" role="alert">
                  Something on our end kept this from booking. Please try again, or email{' '}
                  <a href="mailto:contact@understorycollab.com">contact@understorycollab.com</a>.
                </p>
              )}

              <div className="booking-field">
                <label htmlFor="booking-name">
                  Name <span className="booking-hint">(required)</span>
                </label>
                <input
                  id="booking-name"
                  name="name"
                  type="text"
                  ref={nameRef}
                  value={values.name}
                  onChange={handleChange}
                  autoComplete="name"
                  maxLength={MAX.name}
                  required
                  aria-required="true"
                  aria-invalid={errors.name ? 'true' : undefined}
                  aria-describedby={errors.name ? 'booking-name-error' : undefined}
                  disabled={sending}
                />
                {errors.name && (
                  <p className="booking-error" id="booking-name-error">
                    {errors.name}
                  </p>
                )}
              </div>

              <div className="booking-field">
                <label htmlFor="booking-email">
                  Email <span className="booking-hint">(required)</span>
                </label>
                <input
                  id="booking-email"
                  name="email"
                  type="email"
                  ref={emailRef}
                  value={values.email}
                  onChange={handleChange}
                  autoComplete="email"
                  maxLength={MAX.email}
                  required
                  aria-required="true"
                  aria-invalid={errors.email ? 'true' : undefined}
                  aria-describedby={errors.email ? 'booking-email-error' : undefined}
                  disabled={sending}
                />
                {errors.email && (
                  <p className="booking-error" id="booking-email-error">
                    {errors.email}
                  </p>
                )}
              </div>

              <div className="booking-field">
                <label htmlFor="booking-note">
                  Anything to share ahead of time? <span className="booking-hint">(optional)</span>
                </label>
                <textarea
                  id="booking-note"
                  name="note"
                  rows={4}
                  value={values.note}
                  onChange={handleChange}
                  maxLength={MAX.note}
                  aria-invalid={errors.note ? 'true' : undefined}
                  aria-describedby={errors.note ? 'booking-note-error' : undefined}
                  disabled={sending}
                />
                {errors.note && (
                  <p className="booking-error" id="booking-note-error">
                    {errors.note}
                  </p>
                )}
              </div>

              {/* Honeypot, as on the contact form. */}
              <div className="sr-only" aria-hidden="true">
                <label htmlFor="booking-hp">Leave this field empty</label>
                <input
                  id="booking-hp"
                  name="hp_referral"
                  type="text"
                  value={values.hp_referral}
                  onChange={handleChange}
                  tabIndex={-1}
                  autoComplete="off"
                  data-1p-ignore="true"
                  data-lpignore="true"
                  data-form-type="other"
                />
              </div>

              <p className="booking-privacy">
                We use your details only for this meeting. See our <a href="/privacy">Privacy Policy</a>.
              </p>

              <button type="submit" className="btn btn-primary" disabled={sending}>
                {sending ? 'Booking…' : 'Book it'}
              </button>
            </form>
          )}
        </div>
      </section>
    </div>
  )
}

export default Booking
