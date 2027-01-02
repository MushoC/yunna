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

export function pickDisplayWindow(windows, spec, nowMs) {
  if (spec.displayWindow !== 'monthly') {
    return pickWeeklyWindow(windows, spec, nowMs) ?? windows.find(w => isWeeklyWindow(w, spec)) ?? null
  }
  const total = windows.find(w => w.key === 'monthTotal') ?? windows.find(w =>
    w.key !== 'monthCode' && !/code/i.test(w.label) && (/month/i.test(w.label) || w.window_minutes >= 28 * 1440))
  if (total) return { ...total, period: 'monthly' }
  const first = windows.find(w => !w.expired && !(Date.parse(w.resets_at) <= nowMs)) ?? windows[0]
  if (!first) return null
  const fiveHours = first.window_minutes === 300 || first.key === 'limit5h' || /\b5[ -]?h(?:ours?)?\b/i.test(first.label)
  return fiveHours ? { ...first, period: '5h' } : first
}

// Null means a rolling seven days. An old reset must never extend that range.
export function weeklyWindowStart(windows, spec, nowMs) {
  if (spec.displayWindow === 'monthly') return null
  const end = Date.parse(pickWeeklyWindow(windows, spec, nowMs)?.resets_at)
  return Number.isFinite(end) && end > nowMs ? end - WEEK_MS : null
}
