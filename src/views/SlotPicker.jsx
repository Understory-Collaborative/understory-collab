import { useMemo, useState } from 'react'
import { dayKey, dayLabel, timeLabel } from '../lib/bookingTime.js'

// Open times as day columns, a few days at a time, like a week view. Shared by the
// booking page and the reschedule page. Times are shown in the visitor's own zone.

const DAYS_PER_PAGE = 5

// Give it a `key` that changes with `slots` so the week resets to the first page.
function SlotPicker({ slots, slotStatus, timeZone, start, onSelect, disabled, memberName, memberEmail, notice }) {
  const [first, setFirst] = useState(0) // index of the first day shown

  const days = useMemo(() => {
    const map = new Map()
    for (const iso of slots) {
      const key = dayKey(iso, timeZone)
      if (!map.has(key)) map.set(key, { key, label: dayLabel(iso, timeZone), slots: [] })
      map.get(key).slots.push(iso)
    }
    return [...map.values()]
  }, [slots, timeZone])

  const visibleDays = days.slice(first, first + DAYS_PER_PAGE)

  // Shortcuts to the first open day of each month, so far-off dates aren't many clicks away.
  const months = useMemo(() => {
    const map = new Map()
    days.forEach((d, index) => {
      const key = d.key.slice(0, 7)
      if (!map.has(key)) map.set(key, { key, index, iso: d.slots[0] })
    })
    return [...map.values()]
  }, [days])

  const weekday = (iso) => new Intl.DateTimeFormat('en-US', { timeZone, weekday: 'short' }).format(new Date(iso))
  const dayNum = (iso) => new Intl.DateTimeFormat('en-US', { timeZone, day: 'numeric' }).format(new Date(iso))
  const month = (iso) => new Intl.DateTimeFormat('en-US', { timeZone, month: 'short' }).format(new Date(iso))
  const monthName = (iso) =>
    new Intl.DateTimeFormat('en-US', { timeZone, month: 'long', year: 'numeric' }).format(new Date(iso))
  const mailto = <a href="mailto:contact@understorycollab.com">contact@understorycollab.com</a>

  return (
    <div className="booking-panel booking-picker">
      <div role="status" aria-live="polite" className="booking-live">
        {slotStatus === 'loading' && <p className="booking-muted">Checking {memberName}'s calendar…</p>}
        {notice && <p className="booking-alert">{notice}</p>}
      </div>
      {slotStatus === 'error' && (
        <p className="booking-alert" role="alert">
          We couldn't load times right now. Please try again, or email {mailto}.
        </p>
      )}
      {slotStatus === 'unconfigured' && (
        <p className="booking-alert" role="alert">
          Booking isn't open yet. Please email {mailto}.
        </p>
      )}
      {slotStatus === 'ready' && days.length === 0 && (
        <p>No open times in the next few months. Please email {mailto}.</p>
      )}

      {days.length > 0 && (
        <>
          {months.length > 1 && (
            <div className="booking-months" role="group" aria-label="Jump to a month">
              {months.map((m) => (
                <button
                  key={m.key}
                  type="button"
                  className="booking-nav-btn booking-month-btn"
                  aria-pressed={visibleDays[0].key.startsWith(m.key)}
                  aria-label={monthName(m.iso)}
                  onClick={() => setFirst(m.index)}
                  disabled={disabled}
                >
                  {month(m.iso)}
                </button>
              ))}
            </div>
          )}

          <div className="booking-week-nav">
            <p className="booking-week-range" aria-live="polite">
              {month(visibleDays[0].slots[0])} {dayNum(visibleDays[0].slots[0])} to{' '}
              {month(visibleDays.at(-1).slots[0])} {dayNum(visibleDays.at(-1).slots[0])}
            </p>
            <div className="booking-week-btns">
              <button
                type="button"
                className="booking-nav-btn"
                onClick={() => setFirst((i) => Math.max(0, i - DAYS_PER_PAGE))}
                disabled={first === 0 || disabled}
              >
                <span aria-hidden="true">‹</span> Earlier
              </button>
              <button
                type="button"
                className="booking-nav-btn"
                onClick={() => setFirst((i) => i + DAYS_PER_PAGE)}
                disabled={first + DAYS_PER_PAGE >= days.length || disabled}
              >
                Later <span aria-hidden="true">›</span>
              </button>
            </div>
          </div>

          <div className="booking-columns">
            {visibleDays.map((d) => (
              <div key={d.key} className="booking-column">
                <h3 className="booking-day" id={`booking-day-${d.key}`} aria-label={d.label}>
                  <span className="booking-day-name">{weekday(d.slots[0])}</span>
                  <span className="booking-day-num">{dayNum(d.slots[0])}</span>
                </h3>
                <ul className="booking-times" aria-labelledby={`booking-day-${d.key}`}>
                  {d.slots.map((iso) => (
                    <li key={iso}>
                      <button
                        type="button"
                        className="booking-time"
                        aria-pressed={iso === start}
                        aria-label={`${d.label}, ${timeLabel(iso, timeZone)}`}
                        onClick={() => onSelect(iso)}
                        disabled={disabled}
                      >
                        {timeLabel(iso, timeZone)}
                      </button>
                    </li>
                  ))}
                </ul>
              </div>
            ))}
          </div>

          {memberEmail && (
            <p className="booking-other-time">
              Don't see a time that works? Email <a href={`mailto:${memberEmail}`}>{memberEmail}</a> and we'll find one.
            </p>
          )}
        </>
      )}
    </div>
  )
}

export default SlotPicker
