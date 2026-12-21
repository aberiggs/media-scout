import { useCallback, useEffect, useRef, useState } from 'react'

export type HealthState = 'ok' | 'error' | 'unknown' | 'unconfigured'
export interface ServiceHealth { state: HealthState; message?: string; checkedAt?: string | null; stale?: boolean }
export interface ResearchHealth extends ServiceHealth { id: string }
export interface HealthResponse {
  services?: Partial<Record<'prowlarr' | 'sonarr' | 'radarr', ServiceHealth>>
  researchMcp?: ResearchHealth[]
}
export const HEALTH_POLL_MS = 20_000
const checking: ServiceHealth = { state: 'unknown', message: 'Checking…', checkedAt: null }

export function serviceHealth(health: HealthResponse | null | undefined, service: 'prowlarr' | 'sonarr' | 'radarr'): ServiceHealth {
  return health?.services?.[service] ?? checking
}
export function healthLabel(health: ServiceHealth): string {
  const label = health.state === 'ok' ? 'Connected'
    : health.state === 'error' ? health.message || 'Unreachable'
    : health.state === 'unconfigured' ? health.message || 'Not configured'
    : health.message || 'Unknown'
  return health.stale ? `${label} (last known)` : label
}
export function shortHealthLabel(health: ServiceHealth, stale = false): string {
  const retained = stale || Boolean(health.stale)
  if (health.state === 'ok') return retained ? 'Connected (last known)' : 'Connected'
  if (health.state === 'error') return retained ? 'Unreachable (last known)' : 'Unreachable'
  if (health.state === 'unconfigured') return 'Not configured'
  return retained ? 'Unknown (last known)' : health.message === 'Checking…' ? 'Checking…' : 'Unknown'
}
export function formatHealthTime(checkedAt?: string | null): string {
  if (!checkedAt || !Number.isFinite(Date.parse(checkedAt))) return ''
  return new Date(checkedAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
}
export function HealthBadge({ health, className = '' }: { health: ServiceHealth; className?: string }) {
  const checked = formatHealthTime(health.checkedAt)
  return <span className={`health-badge health-${health.state} ${className}`.trim()} title={checked ? `Checked ${new Date(health.checkedAt!).toLocaleString()}` : undefined}>
    <span className="health-dot"/>{healthLabel(health)}{checked && <small> · checked {checked}</small>}
  </span>
}

export function useHealth(enabled = true, pollMs = HEALTH_POLL_MS) {
  const [health, setHealth] = useState<HealthResponse | null>(null)
  const [failed, setFailed] = useState(false)
  const generation = useRef(0)
  const refresh = useCallback(async (invalidate = false) => {
    const token = ++generation.current
    if (invalidate) { setHealth(null); setFailed(false) }
    try {
      const response = await fetch('/api/v2/health')
      if (!response.ok) throw new Error()
      const next = await response.json() as HealthResponse
      if (generation.current === token) { setHealth(next); setFailed(false) }
    } catch {
      if (generation.current === token) setFailed(true)
    }
  }, [])
  useEffect(() => {
    if (!enabled) return
    let stopped = false, timer: number | undefined, inFlight = false
    const isVisible = () => document.visibilityState !== 'hidden'
    const clearTimer = () => {
      if (timer !== undefined) window.clearTimeout(timer)
      timer = undefined
    }
    const schedule = () => {
      clearTimer()
      if (!stopped && isVisible()) timer = window.setTimeout(() => { timer = undefined; void load() }, pollMs)
    }
    const load = async () => {
      if (stopped || inFlight || !isVisible()) return
      inFlight = true
      const token = ++generation.current
      try {
        const response = await fetch('/api/v2/health')
        if (!response.ok) throw new Error()
        const next = await response.json() as HealthResponse
        if (!stopped && generation.current === token) { setHealth(next); setFailed(false) }
      } catch {
        if (!stopped && generation.current === token) setFailed(true)
      } finally { inFlight = false; schedule() }
    }
    const onVisibility = () => {
      clearTimer()
      if (isVisible()) void load()
    }
    void load()
    document.addEventListener('visibilitychange', onVisibility)
    return () => { stopped = true; ++generation.current; clearTimer(); document.removeEventListener('visibilitychange', onVisibility) }
  }, [enabled, pollMs])
  return { health, failed, refresh }
}
