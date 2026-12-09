import { useEffect, useRef, useState } from 'react'
import SlotPicker from './SlotPicker.jsx'
import { fullLabel, timeZoneName, visitorTimeZone } from '../lib/bookingTime.js'
import './Booking.css'

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const MAX = { name: 200, email: 320, note: 2000 }

function Booking({ member, host = {} }) {
  const [typeId, setTypeId] = useState('')
  const [slots, setSlots] = useState([])
  const [slotStatus, setSlotStatus] = useState('idle') // idle | loading | ready | error | unconfigured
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

  const sending = status === 'sending'
  const booked = status === 'booked'

  return (
    <div className="booking">
      <div className="section-container booking-layout">
        {/* Who you're meeting and what you've picked so far, always in view. */}
        <aside className="booking-host" aria-labelledby="booking-heading">
          {host.photo && <img className="booking-host-photo" src={host.photo} alt={host.photoAlt || ''} width="96" height="96" />}
          <p className="booking-eyebrow">Understory Collaborative</p>
          <h1 id="booking-heading" className="booking-title">
            Book time with {member.name}
          </h1>
          {host.role && <p className="booking-host-role">{host.role}</p>}
          <dl className="booking-facts">
            <div>
              <dt>Meeting</dt>
              <dd>{type ? type.name : 'Not picked yet'}</dd>
            </div>
            <div>
              <dt>Length</dt>
              <dd>{type ? `${type.minutes} minutes` : '–'}</dd>
            </div>
            <div>
              <dt>When</dt>
              <dd>{start ? fullLabel(start, timeZone) : 'Not picked yet'}</dd>
            </div>
            <div>
              <dt>Time zone</dt>
              <dd>{timeZoneName(timeZone)}</dd>
            </div>
          </dl>
        </aside>

        <div className="booking-main">
          {booked ? (
            <section className="booking-panel booking-done" aria-labelledby="booking-done">
              <p className="booking-done-mark" aria-hidden="true">✓</p>
              <h2 id="booking-done" ref={doneHeading} tabIndex={-1}>
                You're booked
              </h2>
              <p>
                {type.name} with {member.name}, {fullLabel(start, timeZone)}.
              </p>
              <p>A calendar invite is on its way to {values.email.trim()}. It has links to reschedule or cancel.</p>
            </section>
          ) : (
            <>
              {/* Step 1: meeting type */}
              <fieldset className="booking-step">
                <legend className="booking-step-title">
                  <span className="booking-step-num" aria-hidden="true">1</span>
                  Pick a meeting
                </legend>
                <div className="booking-types">
                  {member.meetingTypes.map((t) => (
                    <label key={t.id} className="booking-type">
                      <input
                        className="sr-only"
                        type="radio"
                        name="meeting-type"
                        value={t.id}
                        checked={t.id === typeId}
                        onChange={() => chooseType(t.id)}
                        disabled={sending}
                      />
                      <span className="booking-type-top">
                        {/* Radio-style mark: an empty ring says "choose one", a filled check says chosen. */}
                        <span className="booking-type-mark" aria-hidden="true" />
                        <span className="booking-type-name">{t.name}</span>
                        <span className="booking-type-length">{t.minutes} min</span>
                      </span>
                      <span className="booking-type-desc">{t.description}</span>
                    </label>
                  ))}
                </div>
              </fieldset>

              {/* Step 2: day and time */}
              {type && (
                <section className="booking-step" aria-labelledby="booking-step-2">
                  <h2 className="booking-step-title" id="booking-step-2">
                    <span className="booking-step-num" aria-hidden="true">2</span>
                    Pick a time
                  </h2>
                  <SlotPicker
                    key={slots.join()}
                    slots={slots}
                    slotStatus={slotStatus}
                    timeZone={timeZone}
                    start={start}
                    onSelect={chooseTime}
                    disabled={sending}
                    memberName={member.name}
                    notice={status === 'taken' ? 'That time was just taken. Please pick another.' : ''}
                  />
                </section>
              )}

              {/* Step 3: details */}
              {type && start && (
                <form className="booking-step" onSubmit={handleSubmit} noValidate aria-labelledby="booking-step-3">
                  <h2 className="booking-step-title" id="booking-step-3" ref={formHeading} tabIndex={-1}>
                    <span className="booking-step-num" aria-hidden="true">3</span>
                    Your details
                  </h2>
                  <div className="booking-panel booking-form">
                    {status === 'error' && (
                      <p className="booking-alert" role="alert">
                        Something on our end kept this from booking. Please try again, or email{' '}
                        <a href="mailto:contact@understorycollab.com">contact@understorycollab.com</a>.
                      </p>
                    )}

                    <div className="booking-field-row">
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
                    </div>

                    <div className="booking-field">
                      <label htmlFor="booking-note">
                        Anything to share ahead of time? <span className="booking-hint">(optional)</span>
                      </label>
                      <textarea
                        id="booking-note"
                        name="note"
                        rows={3}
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

                    {/* Repeat what they're booking right by the button, so nobody has to scroll
                        back up to check (COGA: keep context next to the action). */}
                    <p className="booking-confirm-line">
                      <strong>{type.name}</strong>, {fullLabel(start, timeZone)} ({type.minutes} minutes)
                    </p>

                    <div className="booking-submit-row">
                      <button type="submit" className="btn btn-primary" disabled={sending}>
                        {sending ? 'Booking…' : 'Book it'}
                      </button>
                      <p className="booking-privacy">
                        We use your details only for this meeting. See our <a href="/privacy">Privacy Policy</a>.
                      </p>
                    </div>
                  </div>
                </form>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  )
}

export default Booking
