import { useMemo, useState } from 'react'
import { dayKey, dayLabel, timeLabel } from '../lib/bookingTime.js'

// Open times as day columns, a few days at a time, like a week view. Shared by the
// booking page and the reschedule page. Times are shown in the visitor's own zone.

const DAYS_PER_PAGE = 5

// Give it a `key` that changes with `slots` so the week resets to the first page.
function SlotPicker({ slots, slotStatus, timeZone, start, onSelect, disabled, memberName, notice }) {
  const [page, setPage] = useState(0)

  const days = useMemo(() => {
    const map = new Map()
    for (const iso of slots) {
      const key = dayKey(iso, timeZone)
      if (!map.has(key)) map.set(key, { key, label: dayLabel(iso, timeZone), slots: [] })
      map.get(key).slots.push(iso)
    }
    return [...map.values()]
  }, [slots, timeZone])

  const pageCount = Math.max(1, Math.ceil(days.length / DAYS_PER_PAGE))
  const visibleDays = days.slice(page * DAYS_PER_PAGE, page * DAYS_PER_PAGE + DAYS_PER_PAGE)

  const weekday = (iso) => new Intl.DateTimeFormat('en-US', { timeZone, weekday: 'short' }).format(new Date(iso))
  const dayNum = (iso) => new Intl.DateTimeFormat('en-US', { timeZone, day: 'numeric' }).format(new Date(iso))
  const month = (iso) => new Intl.DateTimeFormat('en-US', { timeZone, month: 'short' }).format(new Date(iso))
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
        <p>No open times in the next few weeks. Please email {mailto}.</p>
      )}

      {days.length > 0 && (
        <>
          <div className="booking-week-nav">
            <p className="booking-week-range" aria-live="polite">
              {month(visibleDays[0].slots[0])} {dayNum(visibleDays[0].slots[0])} to{' '}
              {month(visibleDays.at(-1).slots[0])} {dayNum(visibleDays.at(-1).slots[0])}
            </p>
            <div className="booking-week-btns">
              <button
                type="button"
                className="booking-nav-btn"
                onClick={() => setPage((p) => p - 1)}
                disabled={page === 0 || disabled}
              >
                <span aria-hidden="true">‹</span> Earlier
              </button>
              <button
                type="button"
                className="booking-nav-btn"
                onClick={() => setPage((p) => p + 1)}
                disabled={page >= pageCount - 1 || disabled}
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
        </>
      )}
    </div>
  )
}

export default SlotPicker
