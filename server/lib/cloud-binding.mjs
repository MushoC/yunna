// Resolve an account exactly once. Private profile values are only used in local argv.
import { createHash } from 'node:crypto'
import { redactEgressText } from './egress-redact.mjs'

export function cloudBinding(id, ledger) {
  const local = ledger[id]?.binding
  const shared = ledger.binding?.[id]
  const config = local ?? shared
  if (local != null && shared != null) return { mode: 'invalid', profile: null, key: null }
  if (config == null) return { mode: 'unbound', profile: null, key: 'unbound' }
  const authMode = id === 'colab' && (config.auth === 'adc' || config.auth === 'oauth2') && config.profile == null ? config.auth : null
  const name = config.profile
  const profile = !config.auth && typeof name === 'string' && /^[\p{L}\p{N}][\p{L}\p{N}._+@ -]{0,127}$/u.test(name)
    && name.trim() === name && !redactEgressText(name).counts.secret
  if (!authMode && !profile) return { mode: 'invalid', profile: null, key: null }
  const key = createHash('sha256').update(JSON.stringify([id, authMode ?? 'profile', name])).digest('hex')
  return { mode: authMode ?? 'profile', profile: authMode ? null : name, key }
}

export function publicBinding(binding) {
  return {
    mode: binding.mode,
    profile: binding.profile?.includes('@') ? '[REDACTED_EMAIL]' : binding.profile ? '[BOUND_PROFILE]' : null,
  }
}

/** @returns {[string, string[]]} */
export function boundCommand(id, binding, verb, args = [], opts = undefined) {
  if (binding.mode === 'invalid') throw new Error('invalid_binding')
  if (id === 'colab') {
    const prefix = binding.mode === 'adc' || binding.mode === 'oauth2'
      ? [`--auth=${binding.mode}`]
      : binding.profile ? ['-a', binding.profile] : []
    const probe = verb === 'sessions' && typeof opts?.probeConfig === 'string' && opts.probeConfig
      ? ['--config', opts.probeConfig] : []
    return ['colab', [...prefix, ...probe, verb, ...args]]
  }
  const profile = binding.profile ? ['--profile', binding.profile] : []
  const action = verb === 'credits' ? ['credits', 'user'] : ['video', 'generate']
  return ['gflow', [...action, ...profile, ...args]]
}

// Connect is local-only. Neither the endpoint nor the CSRF token is ever returned by a probe.
export function conversationEndpoint(env) {
  const address = env.ANTIGRAVITY_LS_ADDRESS ?? ''
  const match = /^(?:localhost|127\.0\.0\.1|\[::1\]):([1-9]\d{0,4})$/i.exec(address)
  if (!match || +match[1] > 65535 || !env.ANTIGRAVITY_CSRF_TOKEN?.trim()) return null
  return new URL('http://' + address + '/product.v1.ConversationService/')
}
