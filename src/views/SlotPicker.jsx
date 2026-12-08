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

  return (
    <>
      <p className="booking-tz">Times are shown in your time zone: {timeZone.replace(/_/g, ' ')}</p>

      <div role="status" aria-live="polite" className="booking-live">
        {slotStatus === 'loading' && <p>Checking {memberName}'s calendar…</p>}
        {notice && <p className="booking-alert">{notice}</p>}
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
              disabled={page === 0 || disabled}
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
              disabled={page >= pageCount - 1 || disabled}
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
        </div>
      )}
    </>
  )
}

export default SlotPicker
