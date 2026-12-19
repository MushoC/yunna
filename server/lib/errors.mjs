// Standardized coded error constructor for Yunna.
/**
 * @param {string} code
 * @param {string} message
 * @param {unknown} [details]
 * @returns {never}
 */
export function fail(code, message, details) {
  /** @type {Error & { code?: string, details?: unknown }} */
  const err = new Error(message)
  err.code = code
  if (details !== undefined) err.details = details
  throw err
}
