import { ApiError } from '../http';

export type HealthState = 'ok' | 'error' | 'unknown' | 'unconfigured';
export interface ServiceHealth {
  state: HealthState;
  message?: string;
  checkedAt: string | null;
  stale?: boolean;
}
export interface ResearchHealth extends ServiceHealth {
  id: string;
}
export interface IntegrationHealth {
  services: Record<'prowlarr' | 'sonarr' | 'radarr', ServiceHealth>;
  researchMcp: ResearchHealth[];
}

export const HEALTH_PROBE_TIMEOUT_MS = 3_000;
export const HEALTH_CACHE_TTL_MS = 15_000;

/** Safe, body-free health failures for the API and UI. */
export function safeHealthError(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.status === 0) return error.timedOut ? 'Timed out' : 'Unreachable';
    if (error.status >= 200 && error.status < 300) return 'Unexpected status response';
    if (error.status === 401 || error.status === 403) return 'Authentication failed';
    if (error.status === 404) return 'Status endpoint not found';
    return `Request failed (HTTP ${error.status})`;
  }
  return 'Unreachable';
}

/** Safe failure text for a research MCP connection check. */
export function safeResearchHealthError(error: unknown): string {
  const code = error instanceof Error ? error.message : '';
  switch (code) {
    case 'research-timeout': return 'Connection timed out';
    case 'research-auth-failed': return 'Authentication failed';
    case 'research-redirect-denied': return 'Redirects are not followed';
    case 'research-metadata-endpoint-denied': return 'Blocked metadata or link-local address';
    case 'research-endpoint-unavailable': return 'Endpoint hostname could not be resolved';
    case 'research-no-usable-tools': return 'Connected, but no usable tools were exposed';
    case 'research-tool-limit': return 'Too many tools or tool metadata';
    case 'research-settings-changed': return 'Connection settings changed while checking';
    default: return 'Connection failed';
  }
}
