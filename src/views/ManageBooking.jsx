import { useEffect, useRef, useState } from 'react'
import SlotPicker from './SlotPicker.jsx'
import { getBookingMember } from '../data/bookingData.js'
import { fullLabel, visitorTimeZone } from '../lib/bookingTime.js'
import './Booking.css'

const CONTACT = 'contact@understorycollab.com'

function Hero({ title, children, headingRef }) {
  return (
    <header className="booking-manage-head">
      <p className="booking-eyebrow">Understory Collaborative</p>
      <h1 id="manage-heading" className="booking-title" ref={headingRef} tabIndex={-1}>
        {title}
      </h1>
      {children && <p className="booking-host-role">{children}</p>}
    </header>
  )
}

// Every state shares one centered column.
function Shell({ children }) {
  return (
    <div className="booking">
      <div className="section-container booking-manage">{children}</div>
    </div>
  )
}

// The page behind the Reschedule and Cancel links in booking emails. The link's `ref` is
// signed by the server, so it can act only on the one booking it names.
function ManageBooking() {
  const [ref, setRef] = useState('')
  const [mode, setMode] = useState('') // reschedule | cancel
  const [booking, setBooking] = useState(null)
  const [state, setState] = useState('loading') // loading | ready | cancelled | invalid | error
  const [timeZone, setTimeZone] = useState('UTC')
  const [slots, setSlots] = useState([])
  const [slotStatus, setSlotStatus] = useState('idle')
  const [start, setStart] = useState('')
  const [action, setAction] = useState('idle') // idle | sending | moved | cancelled | taken | error
  const [refunded, setRefunded] = useState(null) // paid bookings: true | false after cancelling
  const resultHeading = useRef(null)
  const confirmRef = useRef(null)

  // Read the link after mount: the page is static, so the server never sees the query.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search)
    const r = params.get('ref') || ''
    setRef(r)
    setMode(params.get('do') === 'cancel' ? 'cancel' : 'reschedule')
    setTimeZone(visitorTimeZone())
    if (!r) {
      setState('invalid')
      return
    }
    fetch(`/api/booking?action=lookup&ref=${encodeURIComponent(r)}`)
      .then(async (res) => {
        if (res.status === 404) return setState('invalid')
        if (!res.ok) throw new Error(String(res.status))
        const data = await res.json()
        setBooking(data)
        setState(data.status === 'cancelled' ? 'cancelled' : 'ready')
      })
      .catch(() => setState('error'))
  }, [])

  async function loadSlots(b) {
    setSlotStatus('loading')
    setStart('')
    try {
      const res = await fetch(`/api/booking?member=${encodeURIComponent(b.member)}&type=${encodeURIComponent(b.type)}`)
      if (!res.ok) throw new Error(String(res.status))
      const data = await res.json()
      setSlots(data.slots || [])
      setSlotStatus('ready')
    } catch {
      setSlotStatus('error')
    }
  }

  useEffect(() => {
    if (state === 'ready' && mode === 'reschedule' && booking) loadSlots(booking)
  }, [state, mode, booking])

  function chooseTime(iso) {
    setStart(iso)
    requestAnimationFrame(() => confirmRef.current?.focus())
  }

  async function act(kind) {
    setAction('sending')
    try {
      const res = await fetch('/api/booking', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: kind, ref, start: kind === 'reschedule' ? start : undefined }),
      })
      if (res.status === 409) {
        setAction('taken')
        loadSlots(booking)
        return
      }
      if (!res.ok) throw new Error(String(res.status))
      const data = await res.json()
      if (kind === 'cancel') setRefunded(data.refunded ?? null)
      setAction(kind === 'cancel' ? 'cancelled' : 'moved')
      requestAnimationFrame(() => resultHeading.current?.focus())
    } catch {
      setAction('error')
    }
  }

  const sending = action === 'sending'
  const bookAgain = booking ? `/book/${booking.member}` : '/contact'

  if (state === 'loading')
    return (
      <Shell>
        <Hero headingRef={resultHeading} title="Your booking">
          Loading…
        </Hero>
      </Shell>
    )
  if (state === 'invalid')
    return (
      <Shell>
        <Hero headingRef={resultHeading} title="This link doesn't work">
          It may be incomplete. Please use the link from your email, or write to {CONTACT}.
        </Hero>
      </Shell>
    )
  if (state === 'error')
    return (
      <Shell>
        <Hero headingRef={resultHeading} title="Something went wrong">
          We couldn't load your booking. Please try again, or write to {CONTACT}.
        </Hero>
      </Shell>
    )
  if (state === 'cancelled' || action === 'cancelled')
    return (
      <Shell>
        <Hero headingRef={resultHeading} title="This meeting is cancelled">
          {action === 'cancelled' ? 'Done. We emailed you a cancellation for your calendar.' : 'There is nothing left to change.'}
        </Hero>
        {action === 'cancelled' && refunded === true && (
          <p>Your {booking.paid?.label} refund is on its way. It usually reaches your card in 5 to 10 business days.</p>
        )}
        {action === 'cancelled' && refunded === false && <p>This cancellation wasn't refunded.</p>}
        <p>
          <a className="btn btn-primary" href={bookAgain}>
            Book a new time
          </a>
        </p>
      </Shell>
    )
  if (action === 'moved')
    return (
      <Shell>
        <div className="booking-panel booking-done">
          <p className="booking-done-mark" aria-hidden="true">
            ✓
          </p>
          <h1 id="manage-heading" className="booking-title" ref={resultHeading} tabIndex={-1}>
            Your time has changed
          </h1>
          <p>
            {booking.typeName} with {booking.memberName}, now {fullLabel(start, timeZone)}.
          </p>
          <p>We emailed you the updated invite.</p>
        </div>
      </Shell>
    )

  return (
    <Shell>
      <Hero headingRef={resultHeading} title={mode === 'cancel' ? 'Cancel your meeting?' : 'Pick a new time'}>
        {booking.typeName} with {booking.memberName}, {fullLabel(booking.start, timeZone)}.
      </Hero>

      <div className="booking-switch" role="group" aria-label="What do you want to do?">
        <button
          type="button"
          className="booking-time"
          aria-pressed={mode === 'reschedule'}
          onClick={() => setMode('reschedule')}
          disabled={sending}
        >
          Reschedule
        </button>
        <button
          type="button"
          className="booking-time"
          aria-pressed={mode === 'cancel'}
          onClick={() => setMode('cancel')}
          disabled={sending}
        >
          Cancel
        </button>
      </div>

      {action === 'error' && (
        <p className="booking-alert" role="alert">
          Something on our end kept this from going through. Please try again, or write to{' '}
          <a href={`mailto:${CONTACT}`}>{CONTACT}</a>.
        </p>
      )}

      {mode === 'cancel' && (
        <div className="booking-panel booking-form">
          <p>We'll take this off the calendar and email you a cancellation.</p>
          {booking.paid &&
            (booking.paid.refundable ? (
              <p>
                <strong>Refund:</strong> you get your {booking.paid.label} back in full.
              </p>
            ) : (
              <p>
                <strong>No refund:</strong> it's less than {booking.paid.refundHoursBefore} hours before the meeting. You
                can still pick a new time instead.
              </p>
            ))}
          <div className="booking-actions">
            <button type="button" className="btn btn-primary" onClick={() => act('cancel')} disabled={sending}>
              {sending ? 'Cancelling…' : 'Yes, cancel it'}
            </button>
            <button type="button" className="btn btn-secondary" onClick={() => setMode('reschedule')} disabled={sending}>
              No, pick a new time
            </button>
          </div>
        </div>
      )}

      {mode === 'reschedule' && (
        <>
          <SlotPicker
            key={slots.join()}
            slots={slots}
            slotStatus={slotStatus}
            timeZone={timeZone}
            start={start}
            onSelect={chooseTime}
            disabled={sending}
            memberName={booking.memberName}
            memberEmail={getBookingMember(booking.member)?.email}
            notice={action === 'taken' ? 'That time was just taken. Please pick another.' : ''}
          />
          {start && (
            <div className="booking-actions">
              <button type="button" ref={confirmRef} className="btn btn-primary" onClick={() => act('reschedule')} disabled={sending}>
                {sending ? 'Moving…' : `Move to ${fullLabel(start, timeZone)}`}
              </button>
            </div>
          )}
        </>
      )}
    </Shell>
  )
}

export default ManageBooking
