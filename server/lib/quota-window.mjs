export const WEEK_MINUTES = 7 * 24 * 60
export const WEEK_MS = WEEK_MINUTES * 60_000

export function isWeeklyWindow(w, spec) {
  return w.label?.trim().toLowerCase() === spec.weeklyLabel ||
    (spec.weeklyMinutes != null && w.window_minutes === spec.weeklyMinutes)
}

export function pickWeeklyWindow(windows, spec, nowMs) {
  let best = null
  for (const w of windows) {
    if (!isWeeklyWindow(w, spec) || Date.parse(w.resets_at) <= nowMs) continue
    if (!best || w.used_percent > best.used_percent) best = w
  }
  return best
}

// Null means a rolling seven days. An old reset must never extend that range.
export function weeklyWindowStart(windows, spec, nowMs) {
  const end = Date.parse(pickWeeklyWindow(windows, spec, nowMs)?.resets_at)
  return Number.isFinite(end) && end > nowMs ? end - WEEK_MS : null
}
