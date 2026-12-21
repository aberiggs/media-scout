import { createHash, randomUUID } from 'node:crypto';
import { HTTPClient, OpenRouter } from '@openrouter/sdk';
import { ProwlarrCacheMiss, ProwlarrClient } from '../clients/prowlarr';
import { SonarrClient } from '../clients/sonarr';
import { RadarrClient } from '../clients/radarr';
import { Http } from '../http';
import { ArrObserver, arrFingerprint, type ArrProvider, type ArrTarget, type ProviderObservation } from './arr';
import { offsetEligibilityTime } from '../core/episode-timing';
import { buildAutomationPrompt } from './workload';
import { physicalRelease, safeReleaseObservation, safeText } from './release-observation';
import type { FinalizationLedger, ReleaseSet } from './agent-contracts';
import { AgentBudgetExhaustedError, ProwlarrConnectionError, runAgentSearch } from './agent';
import { RESEARCH_INSTRUCTIONS } from './prompt';
import { openSearchStore, type SearchStore, type SearchRecord } from './store';
import { enabledResearchServerConfigs, listResearchHealth } from './research-mcp';
import { HEALTH_CACHE_TTL_MS, HEALTH_PROBE_TIMEOUT_MS, safeHealthError, type HealthState, type IntegrationHealth, type ServiceHealth } from './health';
import { PROWLARR_INDEXERS_TIMEOUT_MS, PROWLARR_SEARCH_TIMEOUT_MS, prowlarrCandidateSnapshotSchema, type ProwlarrSearchInput } from './prowlarr-tools';
import { defaultSettings, migrateSettings, missingSettings, retryBackoffMinutes, settingsSchema, type Settings } from './settings';
import { retryDeadline } from './retry';
import type { SearchLabeler } from './label';
import { acquisitionRequestSchema, idempotencyKeySchema, searchRequestSchema, type SearchRequest, type SearchStatus } from './contracts';
import type { Release } from '../types/prowlarr';
import { ApiError } from '../http';

export interface RuntimeClients {
  prowlarr?: Pick<ProwlarrClient, 'getIndexers' | 'getIndexerStatuses' | 'search'> & Partial<Pick<ProwlarrClient, 'getDownloadClients' | 'grab' | 'getSystemStatus'>>;
  sonarr?: Pick<SonarrClient, 'getSeries' | 'getEpisodes' | 'getQueue'> & Partial<Pick<SonarrClient, 'getQualityProfiles' | 'getSystemStatus'>>;
  radarr?: Pick<RadarrClient, 'getMovies' | 'getQueue'> & Partial<Pick<RadarrClient, 'getQualityProfiles' | 'getSystemStatus'>>;
}
export interface SearchRuntimeOptions {
  store?: SearchStore;
  databasePath?: string;
  now?: () => number;
  clients?: (settings: Settings) => RuntimeClients;
  initialSettings?: Settings;
  labeler?: SearchLabeler;
  runner?: typeof runAgentSearch;
  retryWindowMs?: number;
}
export interface ActivityQuery { limit?: number; offset?: number; q?: string; status?: string; source?: 'manual' | 'automation' | 'arr' | 'acquisition'; kind?: 'tv' | 'movie' | 'other'; createdAtFrom?: string; createdAtTo?: string; downloadId?: string; downloadName?: string }
export interface ActivityDownload { executionId: string; candidateId: string; title?: string; outcome: string }
export interface ActivityItem { searchId: string; prompt: string; title?: string; status: string; createdAt: string; finishedAt?: string; source: 'manual' | 'automation' | 'arr' | 'acquisition'; kind?: 'tv' | 'movie'; counts?: AgentSearchResult['counts']; submission?: { outcome: string; outcomes?: Array<{candidateId:string;outcome:string}> }; downloads?: ActivityDownload[] }
export type AcquisitionStatus='queued'|'running'|'pending'|'submitted'|'partial'|'rejected'|'uncertain'|'dry-run'|'not-attempted'|'interrupted';
export interface EffectiveCategory { effectiveCategory:string|null;categoryRouting:'direct'|'configured-mapping'|'default-category';categoryNote:string;releaseCategoryIds:number[] }
export interface ExecutionConfirmation { confirmationId:string; searchId:string; planId:string; version:number; expiresAt:string; client:{id:number;name:string;protocol:string;defaultCategory:string|null;configuredCategories:Array<{clientCategory:string|null;categories:number[]|null}>}; dryRun:boolean; children:Array<{candidateId:string;title:string}&EffectiveCategory> }
export type ExecutionChildOutcome='prepared'|'sending'|'submitted'|'rejected'|'uncertain'|'not-attempted'|'dry-run';
export type ExecutionOutcome='running'|'submitted'|'partial'|'rejected'|'uncertain'|'dry-run'|'not-attempted';
export interface ExecutionReceipt {
  executionId:string;searchId:string;planId:string;version:number;outcome:ExecutionOutcome;updatedAt:string;
  client?:{id?:number;name:string;protocol?:string;defaultCategory?:string|null;configuredCategories?:Array<{clientCategory:string|null;categories:number[]|null}>};
  dryRun:boolean;children:Array<{candidateId:string;outcome:ExecutionChildOutcome;message?:string}&Partial<EffectiveCategory>>;message?:string;retryable?:boolean;
}
interface BoundExecution {
  planId:string; version:number; executionSource?:'manual'|'automation'|'acquisition'; automation?:AutomationAuthorization; acquisitionOwner?:string;
  snapshot:{source:string;client:import('../types/prowlarr').DownloadClient;dryRun:boolean};
  candidates:Array<{candidateId:string;release:Release;physicalKey:string;title:string;effectiveCategory:string|null;categoryRouting:'direct'|'configured-mapping'|'default-category';categoryNote:string;releaseCategoryIds:number[]}>;
}
interface AutomationAuthorization {
  passOwner:string; provider:ArrProvider; serviceId:number; mediaKey:string; targetKeys:string[];
  arrSource:string; prowlarrSource:string; downloadClientId:number; graceMs:number; attemptStartedAt:number;
  failureBackoffMinMs:number; failureBackoffMaxMs:number;
}
const mediaKey = (target: ArrTarget) => `${target.provider}:${target.sourceFingerprint}:${target.serviceId}:${target.externalId}`;
const titleId = (key: string) => createHash('sha256').update(`automation-title:${key}`).digest('hex').slice(0, 24);
const targetTitle = (target: ArrTarget) => typeof target.context.title === 'string' ? target.context.title : 'Unknown item';
function timingFor(target: ArrTarget, hoursEarly: number, delayMinutes: number, now: number) {
  const eligibleAt = target.provider === 'sonarr' ? offsetEligibilityTime(target.airAt, hoursEarly, delayMinutes) : undefined;
  const available = target.provider === 'sonarr' ? eligibleAt !== undefined && eligibleAt <= now : target.available;
  return { available, eligibleAt, eligible: available && target.monitored && !target.hasFile && !target.queued };
}
function attemptScope(key: string): { provider: ArrProvider; sourceFingerprint: string; serviceId: number } | null {
  const parts = key.split(':');
  if (parts.length !== 5) return null;
  const [provider, sourceFingerprint, serviceId] = parts;
  if ((provider !== 'sonarr' && provider !== 'radarr') || !sourceFingerprint || !/^[a-f0-9]{64}$/.test(sourceFingerprint) || !serviceId || !/^\d+$/.test(serviceId)) return null;
  return { provider, sourceFingerprint, serviceId: Number(serviceId) };
}
interface AutomationItem {
  targetId: string; titleId: string; title: string; kind: 'tv' | 'movie'; seasonNumber?: number; episodeNumber?: number;
  status: string; eligible: boolean; observedAt?: string; metadataAirDate?: string; eligibleAt?: string; nextAttemptAt?: string; lastAttemptAt?: string;
}
const automationClientId = (settings: Settings, provider: ArrProvider) =>
  provider === 'sonarr' ? settings.integrations.prowlarr.tvClientId : settings.integrations.prowlarr.movieClientId;
const AUTOMATION_REVALIDATION_MAX_MS = 15_000;
const isTransientVerificationError = (error: unknown): boolean =>
  error instanceof ApiError && (error.status === 0 || (error.status >= 500 && error.status <= 599));
const isMissingDownloadClient = (error: unknown): boolean =>
  error instanceof Error && error.message === 'download-client-unavailable';
export interface ArrObservationPass { observedAt: number; ran: boolean; reason?: string }
export const MAX_PROWLARR_MCP_CAPABILITY_TTL_MS = 35 * 60_000;
function sanitizePrivateText<T>(value: T, secrets: string[]): T {
  if (typeof value === 'string') return safeText(value, secrets) as T;
  if (Array.isArray(value)) return value.map(item => sanitizePrivateText(item, secrets)) as T;
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, sanitizePrivateText(item, secrets)])) as T;
  return value;
}
export interface PublicSearchStatus {
  searchId: string; status: string; createdAt: string; finishedAt?: string; prompt: string; title: string; source: 'manual' | 'arr' | 'automation' | 'acquisition'; manualExecutionEligible: boolean; manualExecutionBlockedReason?: string;
  automationWorkload?: {selectedTargets:number;deferredTargets:number};
  automationPending?: boolean;
  acquisition?: { downloadClientId:number; status:AcquisitionStatus; code?:string };
  plan?: ReleaseSet; candidates: unknown[]; events: unknown[]; receipts?: ExecutionReceipt[]; queuePosition?: number; waitingReason?: string; retryAt?: string;
  counts: { decisions: number; searches: number; candidates: number }; diagnostics?: { modelTurns: number; stopReason: string; elapsedMs?: number; usage?: { inputTokens?: number; outputTokens?: number; totalTokens?: number; cost?: number } }; message?: string; researchWarnings?: string[];
}
function acquisitionProjectionStatus(searchStatus:string,journalOutcome:ExecutionOutcome|undefined,stopCode:string|null|undefined,workLive:boolean):AcquisitionStatus {
  if(journalOutcome)return journalOutcome;
  if(stopCode)return 'not-attempted';
  if(searchStatus==='queued')return 'queued';
  if(searchStatus==='running')return 'running';
  if(searchStatus==='matched')return workLive?'pending':'interrupted';
  return 'not-attempted';
}
interface AgentSearchResult { version: 1; modelPrompt?: string; plan?: ReleaseSet; candidateEvidence?: unknown[]; status: string; message?: string; researchWarnings?: string[]; counts: { decisions: number; searches: number; candidates: number }; diagnostics?: { modelTurns: number; stopReason: string; elapsedMs?: number; usage?: { inputTokens?: number; outputTokens?: number; totalTokens?: number; cost?: number } } }
const iso = (time: number | undefined): string | undefined => time === undefined || !Number.isFinite(new Date(time).getTime()) ? undefined : new Date(time).toISOString();
const sourceFingerprint = (provider: ArrProvider | 'prowlarr', settings: Settings): string | null => {
  const source = settings.integrations[provider];
  if (!source.url || !source.apiKey) return null;
  return createHash('sha256').update(`${provider}\0${source.url}\0${source.apiKey}`).digest('hex');
};
function observationSource(provider: ArrProvider, settings: Settings): string | null {
  const source = settings.integrations[provider];
  return source.url && source.apiKey ? arrFingerprint(provider, { id: provider, ...source }) : null;
}
type StoredPrompt = { version?: number; prompt?: string; title?: string; kind?: string; request?: unknown; context?: unknown };
function readStoredPrompt(value: string): StoredPrompt {
  try {
    const parsed: unknown = JSON.parse(value);
    return parsed && typeof parsed === 'object' ? parsed as StoredPrompt : {};
  }
  catch { return {}; }
}
const promptSecrets = (settings: Settings): string[] =>
  [settings.ai.apiKey, ...Object.values(settings.integrations).flatMap(integration => [integration.apiKey, integration.url])];
const savedPromptText = (stored: StoredPrompt): string => {
  const prompt = (stored.request as {prompt?: unknown} | undefined)?.prompt ?? stored.prompt;
  return typeof prompt === 'string' ? prompt : 'Search request';
};
const ACTIVITY_PROMPT_LIMIT = 240;
function activityPromptPreview(prompt: string): string {
  if (prompt.length <= ACTIVITY_PROMPT_LIMIT) return prompt;
  let count = 0, end = 0;
  for (const character of prompt) {
    if (++count > ACTIVITY_PROMPT_LIMIT) return `${prompt.slice(0, end)}…`;
    if (count < ACTIVITY_PROMPT_LIMIT) end += character.length;
  }
  return prompt;
}
const ACTIVITY_TITLE_LIMIT = 180;
/** Stored from the label call at acceptance; never show an acquisition's provider prompt. */
function activityDisplayTitle(source: ActivityItem['source'], stored: StoredPrompt, prompt: string): string {
  const storedTitle = typeof stored.title === 'string' ? stored.title.trim() : '';
  const title = storedTitle || (source === 'acquisition' ? 'Acquisition search' : prompt.replace(/\s+/gu, ' ').trim());
  return title.length > ACTIVITY_TITLE_LIMIT ? `${title.slice(0, ACTIVITY_TITLE_LIMIT - 1)}…` : title;
}
/** Release states that may have created a download; rejected, dry-run, and unsent children did not. */
const ACTIVITY_DOWNLOAD_STATES = new Set(['sending', 'submitted', 'uncertain']);
const activityDownloadKey = (value: string): string => createHash('sha256').update(value.trim().toLocaleLowerCase()).digest('hex');
const ACTIVITY_REDACTION = /\[private identifier\]|\[private link\]|\[redacted\]/gu;
const ACTIVITY_MARKER = /\[(?:redacted|private link|private identifier)\]/iu;
const ACTIVITY_LOCATOR_CONTINUATION = /(?:%3A%2F%2F|&[a-z0-9._-]+=|\?[a-z0-9._-]+=|%3F[a-z0-9._-]+%3D|%26[a-z0-9._-]+%3D)/iu;
const UNSAFE_ACTIVITY_TITLE = /\[(?:redacted|private link|private identifier)\][^\s]*(?:\/|[?&#](?:apikey|api[_-]?key|passkey|password|token|auth|sig|signature|secret|key|tr|xt)=)/iu;
const isUnsafeActivityTitle = (title: string): boolean =>
  UNSAFE_ACTIVITY_TITLE.test(title) || (ACTIVITY_MARKER.test(title) && ACTIVITY_LOCATOR_CONTINUATION.test(title));
const activityMatchText = (value: string): string => value.toLocaleLowerCase().replace(ACTIVITY_REDACTION, '').replace(/\s+/gu, ' ').trim();
const activityTitle = (value: string, secrets: readonly string[]): string | undefined => {
  const title = safeText(value, secrets);
  return title.trim() && !isUnsafeActivityTitle(title) ? title : undefined;
};
function activityReleaseTitles(evidence: unknown, secrets: readonly string[]): Map<string, string[]> {
  const titles = new Map<string, string[]>();
  if (!Array.isArray(evidence)) return titles;
  for (const raw of evidence) {
    if (!raw || typeof raw !== 'object') continue;
    const entry = raw as { candidateId?: unknown; observations?: unknown };
    if (typeof entry.candidateId !== 'string' || !Array.isArray(entry.observations)) continue;
    const found = entry.observations.flatMap(observation => {
      if (!observation || typeof observation !== 'object' || typeof (observation as { title?: unknown }).title !== 'string') return [];
      const title = activityTitle((observation as { title: string }).title, secrets);
      return title ? [title] : [];
    });
    if (found.length) titles.set(entry.candidateId, [...new Set(found)]);
  }
  return titles;
}
const SAFE_INTERNAL_ERRORS = new Set([
  'runtime-closed', 'daemon-mcp-unavailable', 'search-ownership-lost',
  'finalization-not-staged', 'finalization-invalid',
]);
function statusCode(error: unknown): number | undefined {
  if (!error || typeof error !== 'object') return;
  const value = 'statusCode' in error ? error.statusCode : 'status' in error ? error.status : undefined;
  return typeof value === 'number' && Number.isInteger(value) && value >= 100 && value <= 599 ? value : undefined;
}
export function recoveryStep(readyAt: number, cutoff: number, now: number): 'retry' | 'wait' | 'abandon' {
  if (now >= cutoff || readyAt > cutoff) return 'abandon';
  return readyAt <= now ? 'retry' : 'wait';
}
function retryAfterSeconds(error: unknown, now = Date.now()): number | undefined {
  if (!error || typeof error !== 'object') return;
  if ('retryAfter' in error && typeof error.retryAfter === 'number' && Number.isFinite(error.retryAfter))
    return Math.max(1, Math.min(3600, error.retryAfter));
  if ('headers' in error && error.headers && typeof error.headers === 'object' && 'get' in error.headers && typeof error.headers.get === 'function') {
    const header = error.headers.get('retry-after');
    if (typeof header === 'string') {
      const seconds = Number(header);
      const duration = Number.isFinite(seconds) ? seconds : (Date.parse(header) - now) / 1000;
      if (Number.isFinite(duration) && duration > 0) return Math.max(1, Math.min(3600, duration));
    }
  }
  return undefined;
}
function safeSearchError(error: unknown): string {
  if (error instanceof ProwlarrConnectionError) return error.message;
  if (error instanceof ProwlarrResearchUnavailableError) return error.message;
  if (error instanceof AgentBudgetExhaustedError) return 'Search step budget exhausted';
  if (error instanceof ApiError) return `Search provider request failed (HTTP ${error.status})`;
  if (error instanceof Error && error.message === 'legacy-search-prompt') return 'This saved search uses a retired request format; resubmit it as a prompt-only search.';
  const code = statusCode(error);
  if (code === 429) return 'Model provider rate limited the search';
  if (code !== undefined) return `Search provider request failed (HTTP ${code})`;
  if (error instanceof Error && SAFE_INTERNAL_ERRORS.has(error.message)) return error.message;
  return 'Search failed; model or provider unavailable';
}
class ProwlarrResearchUnavailableError extends Error {
  constructor(unseenEvidence = false) {
    super(unseenEvidence
      ? 'Prowlarr returned candidate evidence that did not reach the search planner. Retry the search.'
      : 'Prowlarr research failed before a search could complete');
  }
}

/** Shared persisted runtime for HTTP/MCP adapters. Read projections never perform upstream calls. */
export class SearchRuntime {
  readonly store: SearchStore;
  private readonly clock: () => number;
  private readonly jobs = new Map<string, Promise<AgentSearchResult>>();
  private readonly workerControllers = new Map<string, AbortController>();
  private internalMcpUrl?: string;
  private closed = false;
  private closing = false;
  private lastRetryReconcile = 0;
  private closeJob?: Promise<void>;
  private passController?: AbortController;
  private pollJob?: Promise<ArrObservationPass>;
  private readonly maintenanceTimer: ReturnType<typeof setInterval>;
  private readonly prowlarrCapabilities = new Map<string, { searchId: string; owner?: string; settings: Settings; expiresAt: number; controller: AbortController; searches: number; maxSearches: number; researchFailed: boolean }>();
  private readonly prowlarrMcpSessions = new Map<string, { token: string; close: () => Promise<void> }>();
  private readonly mcpSessionCloseJobs = new Set<Promise<void>>();
  private readonly mcpOperations = new Set<Promise<unknown>>();
  private readonly executionOperations = new Set<Promise<unknown>>();
  private readonly labelQueue = new Map<string, string>();
  private readonly labelInFlight = new Set<string>();
  private labelRunner: Promise<void> | null = null;
  private labelCurrent: AbortController | null = null;
  private readonly labelPreemptedSearches = new Set<string>();
  private labelCursor: { createdAt: number; id: string } | null = null;
  private readonly retryWindowMs: number;
  private readonly healthCache = new Map<'prowlarr' | 'sonarr' | 'radarr', { fingerprint: string; health: ServiceHealth; expiresAt: number }>();
  private readonly healthProbes = new Map<string, Promise<ServiceHealth>>();
  private readonly healthOperations = new Set<Promise<unknown>>();
  private labelBackfill: Promise<{ labeled: number; remaining: number; busy: boolean }> | null = null;

  constructor(private readonly options: SearchRuntimeOptions) {
    this.clock = options.now ?? Date.now;
    this.retryWindowMs = options.retryWindowMs ?? 60_000;
    this.store = options.store ?? openSearchStore(options.databasePath ?? 'data/media-scout-search.db');
    const saved = this.store.getSetting('application-settings');
    const raw = saved ?? options.initialSettings ?? defaultSettings;
    const migrated = migrateSettings(raw);
    const parsed = settingsSchema.parse(migrated);
    if (!saved || migrated !== raw) this.store.setSetting('application-settings', parsed);
    if(!this.store.hasLiveLease('automation-pass',this.clock()))this.store.interruptQueuedAutomation(this.clock());
    this.store.recoverExecutions(this.clock());
    this.maintain();
    this.maintenanceTimer = setInterval(() => { try { this.maintain(); this.dispatchQueued(); this.runLabelQueue(); } catch { /* Request paths surface database failures safely. */ } }, 1_000);
    this.maintenanceTimer.unref();
    this.dispatchQueued();
  }

  getSettings(): Settings {
    const parsed = settingsSchema.safeParse(migrateSettings(this.store.getSetting('application-settings')));
    if (!parsed.success) throw new Error('Saved application settings are invalid');
    return parsed.data;
  }
  setInternalMcpUrl(url: string): void {
    const parsed = new URL(url);
    if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('invalid-internal-mcp-url');
    this.internalMcpUrl = parsed.toString();
    this.dispatchQueued();
  }
  /** Backend-only capability for one search worker; never exposed through an HTTP mint route. */
  createProwlarrMcpCapability(searchId: string, ttlMs = 15 * 60_000, owner?: string): { token: string; expiresAt: number } {
    if (this.closed || this.closing) throw new Error('runtime-closed');
    if (!searchId.trim()) throw new Error('invalid-search-scope');
    if (!this.store.getSearch(searchId)) throw new Error('search-not-found');
    if (!Number.isSafeInteger(ttlMs) || ttlMs < 1_000 || ttlMs > MAX_PROWLARR_MCP_CAPABILITY_TTL_MS) throw new Error('invalid-capability-lifetime');
    const token = randomUUID().replaceAll('-', '') + randomUUID().replaceAll('-', ''), expiresAt = this.clock() + ttlMs;
    const snapshot = structuredClone(this.getSettings());
    this.prowlarrCapabilities.set(token, { searchId, ...(owner ? { owner } : {}), settings: snapshot, expiresAt, controller: new AbortController(), searches: 0, maxSearches: snapshot.search.maxSearches, researchFailed: false });
    return { token, expiresAt };
  }
  revokeProwlarrMcpCapability(token: string): void {
    const cap = this.prowlarrCapabilities.get(token);
    if (cap) { cap.controller.abort(); this.prowlarrCapabilities.delete(token); }
    for (const [sessionId, session] of this.prowlarrMcpSessions) if (session.token === token) void this.closeProwlarrMcpSession(sessionId);
  }
  registerProwlarrMcpSession(sessionId: string, token: string, close: () => Promise<void>): boolean {
    if (!this.hasProwlarrMcpCapability(token) || this.prowlarrMcpSessions.has(sessionId)) return false;
    this.prowlarrMcpSessions.set(sessionId, { token, close });
    return true;
  }
  unregisterProwlarrMcpSession(sessionId: string): void { this.prowlarrMcpSessions.delete(sessionId); }
  hasProwlarrMcpSession(sessionId: string, token: string): boolean {
    const session = this.prowlarrMcpSessions.get(sessionId);
    return !!session && session.token === token && this.hasProwlarrMcpCapability(token);
  }
  async closeProwlarrMcpSessions(): Promise<void> {
    await Promise.allSettled([...this.prowlarrMcpSessions.keys()].map(id => this.closeProwlarrMcpSession(id)));
    while (this.mcpSessionCloseJobs.size) await Promise.allSettled([...this.mcpSessionCloseJobs]);
  }
  private closeProwlarrMcpSession(sessionId: string): Promise<void> {
    const session = this.prowlarrMcpSessions.get(sessionId);
    if (!session) return Promise.resolve();
    this.prowlarrMcpSessions.delete(sessionId);
    const job = Promise.resolve().then(session.close);
    this.mcpSessionCloseJobs.add(job);
    void job.then(() => this.mcpSessionCloseJobs.delete(job), () => this.mcpSessionCloseJobs.delete(job));
    return job;
  }
  hasProwlarrMcpCapability(token: string): boolean { return this.getProwlarrMcpCapability(token) !== null; }
  private getProwlarrMcpCapability(token: string) {
    const cap = this.prowlarrCapabilities.get(token);
    if (!cap || this.closing || this.closed || cap.expiresAt <= this.clock() || (cap.owner !== undefined && !this.store.ownsSearch(cap.searchId, cap.owner, this.clock()))) {
      if (cap) this.revokeProwlarrMcpCapability(token);
      return null;
    }
    return cap;
  }
  prowlarrIndexerDiscovery(token: string, requestSignal?: AbortSignal) {
    return this.trackMcpOperation(this.runProwlarrIndexerDiscovery(token, requestSignal));
  }
  private async runProwlarrIndexerDiscovery(token: string, requestSignal?: AbortSignal) {
    const cap = this.getProwlarrMcpCapability(token);
    if (!cap) throw new Error('unauthorized');
    if ((this.store.getProviderDeadline('prowlarr') ?? 0) > this.clock()) { cap.researchFailed = true; throw new Error('provider-cooldown'); }
    const client = this.clients(cap.settings).prowlarr;
    if (!client) { cap.researchFailed = true; throw new Error('prowlarr-unavailable'); }
    const controller = new AbortController(), abort = () => controller.abort(cap.controller.signal.reason), abortRequest = () => controller.abort(requestSignal?.reason);
    cap.controller.signal.addEventListener('abort', abort, { once: true });
    if (requestSignal?.aborted) abortRequest(); else requestSignal?.addEventListener('abort', abortRequest, { once: true });
    try {
      const [indexers, statuses] = await Promise.all([
        client.getIndexers({ signal: controller.signal, timeoutMs: PROWLARR_INDEXERS_TIMEOUT_MS }),
        client.getIndexerStatuses({ signal: controller.signal, timeoutMs: PROWLARR_INDEXERS_TIMEOUT_MS }),
      ]);
      controller.signal.throwIfAborted();
      if (this.getProwlarrMcpCapability(token) !== cap) throw new Error('capability-expired');
      const cooling = new Map(statuses.filter(s => s.disabledTill && Date.parse(s.disabledTill) > this.clock()).map(s => [s.indexerId, s.disabledTill]));
      if (!indexers.some(indexer => indexer.enable && indexer.supportsSearch !== false && !cooling.has(indexer.id))) cap.researchFailed = true;
      return indexers.map(({ id, name, enable, supportsSearch, supportsRss, categories, capabilities }) => ({
        id, name: safeText(name, [cap.settings.integrations.prowlarr.apiKey, cap.settings.integrations.prowlarr.url]), enabled: enable,
        available: enable && supportsSearch !== false && !cooling.has(id), coolingUntil: cooling.get(id) ?? null,
        supportsSearch: supportsSearch ?? true, supportsRss: supportsRss ?? false,
        categories: (categories ?? capabilities?.categories ?? []).map(category => ({ id: category.id, name: safeText(category.name, [cap.settings.integrations.prowlarr.apiKey, cap.settings.integrations.prowlarr.url]) })),
      }));
    } catch (error) {
      cap.researchFailed = true; this.recordProwlarrFailure(error);
      const timedOut = !requestSignal?.aborted && !cap.controller.signal.aborted && error instanceof ApiError && error.timedOut;
      throw new Error(timedOut ? 'Prowlarr discovery failed: timed out' : 'Prowlarr discovery failed');
    }
    finally { controller.abort(); cap.controller.signal.removeEventListener('abort', abort); requestSignal?.removeEventListener('abort', abortRequest); }
  }
  prowlarrSearch(token: string, input: ProwlarrSearchInput, requestSignal?: AbortSignal) {
    return this.trackMcpOperation(this.runProwlarrSearch(token, input, requestSignal));
  }
  private async runProwlarrSearch(token: string, input: ProwlarrSearchInput, requestSignal?: AbortSignal) {
    const cap = this.getProwlarrMcpCapability(token);
    if (!cap) throw new Error('unauthorized');
    if ((this.store.getProviderDeadline('prowlarr') ?? 0) > this.clock()) { cap.researchFailed = true; throw new Error('provider-cooldown'); }
    if (cap.searches >= cap.maxSearches) throw new Error('search-budget-exhausted');
    cap.searches++;
    const client = this.clients(cap.settings).prowlarr;
    if (!client) { cap.researchFailed = true; throw new Error('prowlarr-unavailable'); }
    const timeoutMs = Math.max(100, Math.min(input.timeoutMs ?? PROWLARR_SEARCH_TIMEOUT_MS, PROWLARR_SEARCH_TIMEOUT_MS));
    const controller = new AbortController(), abort = () => controller.abort(cap.controller.signal.reason), abortRequest = () => controller.abort(requestSignal?.reason);
    cap.controller.signal.addEventListener('abort', abort, { once: true });
    if (requestSignal?.aborted) abortRequest(); else requestSignal?.addEventListener('abort', abortRequest, { once: true });
    let timedOut = false;
    const timer = setTimeout(() => { if (!controller.signal.aborted) { timedOut = true; controller.abort(); } }, timeoutMs);
    try {
      const [indexes, statuses] = await Promise.all([
        client.getIndexers({ signal: controller.signal, timeoutMs }),
        client.getIndexerStatuses({ signal: controller.signal, timeoutMs }),
      ]);
      controller.signal.throwIfAborted();
      const cooling = new Set(statuses.filter(s => s.disabledTill && Date.parse(s.disabledTill) > this.clock()).map(s => s.indexerId));
      const eligible = indexes.filter(i => i.enable && i.supportsSearch !== false && !cooling.has(i.id)).map(i => i.id);
      if (!eligible.length) throw new Error('no-healthy-indexers');
      const selected = input.indexerIds === undefined ? eligible : [...new Set(input.indexerIds.filter(id => eligible.includes(id)))];
      if (!selected.length) throw new Error('no-healthy-indexers');
      const upstreamRows = await client.search({ query: input.query, categories: input.categories ?? [], indexerIds: selected, limit: Math.min(input.limit ?? 100, 100), ...(input.offset === undefined ? {} : { offset: input.offset }), ...(input.type ? { type: input.type } : {}) }, { signal: controller.signal, timeoutMs });
      controller.signal.throwIfAborted();
      if (this.getProwlarrMcpCapability(token) !== cap) throw new Error('capability-expired');
      const candidates = this.storeCandidates(cap.searchId, upstreamRows.filter(row => selected.includes(row.indexerId)), [cap.settings.integrations.prowlarr.apiKey, cap.settings.integrations.prowlarr.url], sourceFingerprint('prowlarr', cap.settings));
      return candidates;
    } catch (error) {
      cap.researchFailed = true; this.recordProwlarrFailure(error);
      if (timedOut || (!requestSignal?.aborted && !cap.controller.signal.aborted && error instanceof ApiError && error.timedOut))
        throw new Error('Prowlarr search failed: timed out');
      throw error instanceof Error && ['no-healthy-indexers','provider-cooldown','unauthorized'].includes(error.message) ? error : new Error('Prowlarr search failed');
    }
    finally { controller.abort(); clearTimeout(timer); cap.controller.signal.removeEventListener('abort', abort); requestSignal?.removeEventListener('abort', abortRequest); }
  }
  private storeCandidates(searchId: string, releases: Release[], secrets: string[], source: string | null) {
    const byKey = new Map<string, { candidateId: string; observations: ReturnType<typeof safeReleaseObservation>[] }>();
    for (const release of releases) {
      const key = physicalRelease(release);
      let entry = byKey.get(key);
      if (!entry) {
        const prior = this.store.listCandidates(searchId, this.clock()).find(row => (this.store.getCandidate(searchId, row.candidateId, this.clock())?.privateData as { physicalKey?: string } | undefined)?.physicalKey === key);
        entry = prior ? prior.safe as { candidateId: string; observations: ReturnType<typeof safeReleaseObservation>[] } : { candidateId: randomUUID(), observations: [] };
      }
      if (!entry) throw new Error('candidate registration failed');
      const safe = safeReleaseObservation(release, secrets, true);
      if (!entry.observations.some(o => JSON.stringify(o) === JSON.stringify(safe))) entry.observations.push(safe);
      byKey.set(key, entry);
      const record = { searchId, candidateId: entry.candidateId, safe: entry, privateData: { release, physicalKey: key, sourceFingerprint: source }, expiresAt: this.clock() + 2_400_000 };
      if (this.store.getCandidate(searchId, entry.candidateId, this.clock())) this.store.updateCandidate(record); else this.store.addCandidate(record);
    }
    return [...byKey.values()];
  }
  private recordProwlarrFailure(error: unknown): boolean {
    if (!(error instanceof ApiError) || error.status !== 429) return false;
    this.store.setProviderDeadline('prowlarr', this.clock() + (error.retryAfter ?? 60) * 1000);
    return true;
  }
  private async scheduledProwlarrRead<T>(read:()=>Promise<T>):Promise<T> {
    const checkCooldown=()=>{
      if((this.store.getProviderDeadline('prowlarr')??0)>this.clock()) throw new Error('provider-cooldown');
    };
    checkCooldown();
    try { return await read(); }
    catch(error) {
      if(!isTransientVerificationError(error))throw error;
      checkCooldown();
      return read();
    }
  }
  private trackMcpOperation<T>(operation: Promise<T>): Promise<T> {
    this.mcpOperations.add(operation);
    void operation.then(() => this.mcpOperations.delete(operation), () => this.mcpOperations.delete(operation));
    return operation;
  }
  missingSettings(settings = this.getSettings()): string[] { return missingSettings(settings); }
  private searchCanDispatch(): boolean { return Boolean(this.internalMcpUrl) && this.missingSettings().length === 0 }
  /** Queue the small, tool-free label call; it yields to every search and never blocks one. */
  private queueLabel(searchId: string, prompt: string): void {
    if (!this.options.labeler || this.closing || this.closed || !prompt.trim()) return;
    this.labelQueue.set(searchId, prompt);
    setImmediate(() => this.runLabelQueue());
  }
  private runLabelQueue(): void {
    if (this.labelRunner || this.labelBackfill || this.closing || this.closed || !this.options.labeler) return;
    if (this.jobs.size || this.pollJob) return;
    if (this.searchCanDispatch() && this.store.hasQueuedForeground()) return;
    if ((this.store.getProviderDeadline('model') ?? 0) > this.clock()) return;
    const next = this.labelQueue.entries().next();
    if (next.done) return;
    const [searchId, prompt] = next.value;
    this.labelQueue.delete(searchId);
    this.labelRunner = (async () => {
      const result = await this.labelOne(searchId, prompt);
      // A search preempted this label; keep it for the next idle window.
      if (result === 'aborted' && !this.closing && !this.closed) this.labelQueue.set(searchId, prompt);
      else if (result === 'cooldown' && !this.closing && !this.closed) this.labelQueue.set(searchId, prompt);
    })().finally(() => {
      this.labelRunner = null;
      this.runLabelQueue();
    });
  }
  private async labelOne(searchId: string, prompt: string): Promise<'saved' | 'failed' | 'aborted' | 'cooldown'> {
    if (!this.options.labeler || this.labelInFlight.size || this.closing || this.closed) return 'aborted';
    if ((this.store.getProviderDeadline('model') ?? 0) > this.clock()) return 'cooldown';
    const controller = new AbortController();
    this.labelCurrent = controller;
    this.labelInFlight.add(searchId);
    try {
      const settings = this.getSettings();
      const safePrompt = safeText(prompt, promptSecrets(settings), true);
      const title = await this.options.labeler({ prompt: safePrompt, model: settings.ai.model, settings, signal: controller.signal });
      if (controller.signal.aborted || this.closing || this.closed) return 'aborted';
      if (!title) return 'failed';
      return this.store.setSearchTitle(searchId, safeText(title, promptSecrets(settings))) ? 'saved' : 'failed';
    } catch { return controller.signal.aborted ? 'aborted' : 'failed'; }
    finally {
      this.labelInFlight.delete(searchId);
      if (this.labelCurrent === controller) this.labelCurrent = null;
    }
  }
  /** Let every label call settle before a search worker uses the shared model provider. */
  private async yieldLabelsForSearch(searchId: string, signal: AbortSignal): Promise<boolean> {
    if (!this.labelInFlight.size) return false;
    this.labelPreemptedSearches.add(searchId);
    this.labelCurrent?.abort();
    while (this.labelInFlight.size) {
      if (signal.aborted) throw signal.reason ?? new Error('Search interrupted');
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    return true;
  }
  private waitForRetry(ms: number, signal: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      if (signal.aborted) { reject(signal.reason ?? new Error('Search interrupted')); return; }
      let timer: ReturnType<typeof setTimeout>;
      const onAbort = () => { clearTimeout(timer); reject(signal.reason ?? new Error('Search interrupted')); };
      timer = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve(); }, Math.max(0, ms));
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }
  /** Explicit, bounded backfill for history rows created before labels existed. */
  labelMissingSearches(limit = 10): Promise<{ labeled: number; remaining: number; busy: boolean }> {
    if (this.labelBackfill) return this.labelBackfill;
    this.labelBackfill = (async () => {
      const remaining = () => this.store.countSearchesMissingTitle();
      if (!this.options.labeler || this.jobs.size || this.pollJob || this.labelRunner || this.labelInFlight.size
        || (this.searchCanDispatch() && this.store.hasQueuedForeground())
        || (this.store.getProviderDeadline('model') ?? 0) > this.clock()) return { labeled: 0, remaining: remaining(), busy: true };
      const batch = Math.max(1, Math.min(limit, 10));
      let rows = this.store.searchesMissingTitle(batch, this.labelCursor ?? undefined);
      if (!rows.length && this.labelCursor !== null) {
        this.labelCursor = null;
        rows = this.store.searchesMissingTitle(batch);
      }
      let labeled = 0, attempts = 0;
      for (const row of rows) {
        if (attempts >= batch || this.closing || this.closed) break;
        if (this.jobs.size || this.pollJob) break;
        if (this.searchCanDispatch() && this.store.hasQueuedForeground()) break;
        if (this.labelQueue.has(row.searchId) || this.labelInFlight.has(row.searchId)) continue;
        attempts++;
        const result = await this.labelOne(row.searchId, row.prompt);
        if (result === 'aborted' || result === 'cooldown') break;
        this.labelCursor = { createdAt: row.createdAt, id: row.searchId };
        if (result === 'saved') labeled++;
      }
      return { labeled, remaining: remaining(), busy: false };
    })().finally(() => { this.labelBackfill = null; });
    return this.labelBackfill;
  }
  saveSettings(value: unknown): { ok: true; settings: Settings } | { ok: false; issues: Array<{ path: PropertyKey[]; message: string; code: string }> } {
    const parsed = settingsSchema.safeParse(migrateSettings(value));
    if (!parsed.success) return { ok: false, issues: parsed.error.issues.map(({ path, message, code }) => ({ path, message, code })) };
    const before = this.getSettings().integrations.prowlarr, after = parsed.data.integrations.prowlarr;
    if (before.url !== after.url || before.apiKey !== after.apiKey) {
      after.tvClientId = null;
      after.movieClientId = null;
    }
    this.store.setSetting('application-settings', parsed.data);
    return { ok: true, settings: parsed.data };
  }

  private enqueueManualSearch(prompt: string, kind?: 'tv' | 'movie'): { searchId: string; status: 'queued' } {
    const searchId = randomUUID();
    this.store.enqueueSearch({ searchId, prompt: JSON.stringify({ version: 3, prompt, ...(kind ? { kind } : {}) }), now: this.clock(), source: 'manual' });
    this.dispatchQueued();
    this.queueLabel(searchId, prompt);
    return { searchId, status: 'queued' };
  }
  async startSearch(request: SearchRequest): Promise<{ searchId: string; status: 'queued' }> {
    if (this.closed || this.closing) throw new Error('runtime-closed');
    if (!this.internalMcpUrl) throw new Error('daemon-mcp-unavailable');
    const settings = this.getSettings();
    const effective = searchRequestSchema.parse(request);
    const prompt = safeText(effective.prompt, promptSecrets(settings), true);
    return this.enqueueManualSearch(prompt);
  }
  /** Start a manual search from a saved automation item with the scheduler's prompt format. */
  async startAutomationItemSearch(targetId: string): Promise<{ searchId: string; status: 'queued' }> {
    if (this.closed || this.closing) throw new Error('runtime-closed');
    if (!this.internalMcpUrl) throw new Error('daemon-mcp-unavailable');
    const settings = this.getSettings();
    const target = this.findObservedTarget(targetId, settings);
    if (!target) throw new Error('automation-target-not-found');
    let brief: ReturnType<typeof buildAutomationPrompt>;
    try {
      brief = buildAutomationPrompt({ targets: [target], preferences: settings.ai.preferences, secrets: promptSecrets(settings) });
    } catch { throw new Error('automation-prompt-unavailable'); }
    return this.enqueueManualSearch(safeText(brief.prompt, promptSecrets(settings), true), brief.kind);
  }
  private findObservedTarget(targetId: string, settings: Settings): ArrTarget | null {
    for (const provider of ['sonarr', 'radarr'] as const) {
      const cached = this.store.getObservation(provider);
      const payload = cached?.payload as ProviderObservation | undefined;
      if (!cached?.complete || !payload?.targets) continue;
      const source = observationSource(provider, settings);
      const sourceMatches = payload.sourceFingerprint === undefined
        ? !payload.targets.some(target => target.sourceFingerprint !== source) : payload.sourceFingerprint === source;
      if (!sourceMatches) continue;
      const target = payload.targets.find(item => this.targetId(item) === targetId);
      if (target && !target.hasFile && target.monitored) return target;
    }
    return null;
  }
  async startAcquisition(input:{prompt:string;downloadClientId:number;idempotencyKey:string}):Promise<{searchId:string;status:'queued'}>{
    if(this.closed||this.closing)throw new Error('runtime-closed');
    const request=acquisitionRequestSchema.parse({prompt:input.prompt,downloadClientId:input.downloadClientId}),key=idempotencyKeySchema.parse(input.idempotencyKey);
    const hash=createHash('sha256').update(JSON.stringify({prompt:request.prompt,downloadClientId:request.downloadClientId})).digest('hex');
    const settings=this.getSettings(), prompt=safeText(request.prompt,promptSecrets(settings),true);
    const accepted=this.store.acceptAcquisition({key,hash,now:this.clock(),snapshot:()=>{
      const source=sourceFingerprint('prowlarr',settings);
      if(!source)throw new Error('prowlarr-source-unavailable');
      return {prompt,clientId:request.downloadClientId,sourceFingerprint:source,dryRun:settings.safety.dryRun};
    }});
    if(accepted.status==='conflict')throw new Error('idempotency-conflict');
    if(accepted.status==='created'){
      try { this.dispatchQueued(); } catch { /* Durable acceptance is independent of dispatcher health. */ }
      this.queueLabel(accepted.searchId, prompt);
    }
    return {searchId:accepted.searchId,status:'queued'};
  }

  async getSearch(searchId: string): Promise<PublicSearchStatus | null> {
    this.maintain();
    const record = this.store.getSearch(searchId);
    if (!record) return null;
    const result = record.result as AgentSearchResult | undefined;
    if (record.result !== undefined && (result?.version !== 1 || (result.plan && result.plan.version !== 2))) return null;
    const stored = readStoredPrompt(record.prompt);
    const secrets = promptSecrets(this.getSettings());
    const prompt = stored.version === 3 ? savedPromptText(stored)
      : safeText(result?.modelPrompt ?? savedPromptText(stored), secrets, true);
    const liveCandidates = this.store.listCandidates(searchId, this.clock()).map(row => row.safe);
    const candidates = sanitizePrivateText(result?.candidateEvidence ?? liveCandidates, secrets);
    const events = sanitizePrivateText(this.store.getEvents(searchId), secrets);
    const counts = result?.counts ?? { decisions: 0, searches: 0, candidates: candidates.length };
    const searchContext=this.store.searchWorkContext(searchId) as {workload?:PublicSearchStatus['automationWorkload']}|undefined;
    const workload = searchContext?.workload;
    const savedSource=this.store.getSetting(`search-source:${searchId}`);
    const source: PublicSearchStatus['source'] = savedSource === 'automation' ? 'automation' : savedSource === 'arr' ? 'arr' : savedSource === 'acquisition' ? 'acquisition' : 'manual';
    const queued = record.status === 'queued';
    const settings = queued ? this.getSettings() : undefined;
    const cooldown = queued ? ['prowlarr','model'].map(provider => this.store.getProviderDeadline(provider) ?? 0).reduce((a,b)=>Math.max(a,b),0) : 0;
    const waitingReason = settings ? this.missingSettings(settings).length ? 'settings-incomplete' : cooldown > this.clock() ? 'provider-cooldown' : this.store.activeForegroundSearchCount(this.clock()) >= settings.search.concurrentSearches ? 'capacity' : undefined : undefined;
    const executions=this.store.executionsForSearch(searchId);
    let manualBlocked: string|undefined;
    if(savedSource==='automation') {
      const plan=result?.plan;
      if(record.status!=='matched'||plan?.version!==2||plan.status!=='matched'||!plan.selections.length) manualBlocked='plan-unavailable';
      else {
        manualBlocked=this.store.automationManualBlock(searchId,plan.planId,plan.version,this.clock())??undefined;
        if(!manualBlocked) {
          const settings=this.getSettings(), source=sourceFingerprint('prowlarr',settings);
          for(const selection of plan.selections) {
            const candidate=this.store.getCandidate(searchId,selection.candidateId,this.clock());
            if(!candidate){manualBlocked='candidate-expired';break;}
            if(!source||(candidate.privateData as {sourceFingerprint?:string}).sourceFingerprint!==source){manualBlocked='source-changed';break;}
          }
        }
      }
    }
    const acquisition=this.store.acquisition(searchId);
    const workOwner=!!acquisition&&this.store.searchWorkLive(searchId,this.clock());
    const journalOutcome=(executions[0]?.outcome??acquisition?.archivedOutcome??undefined) as ExecutionOutcome|undefined;
    const acquisitionStatus=acquisition?acquisitionProjectionStatus(record.status,journalOutcome,acquisition.stopCode,workOwner):undefined;
    return {
      searchId, status: record.status, createdAt: new Date(record.createdAt).toISOString(),
      source,
      manualExecutionEligible: savedSource === 'manual' || (savedSource==='automation'&&!manualBlocked),
      ...(manualBlocked?{manualExecutionBlockedReason:manualBlocked}:{}),
      ...(acquisition&&acquisitionStatus?{acquisition:{downloadClientId:acquisition.clientId,status:acquisitionStatus,...(!journalOutcome&&acquisition.stopCode?{code:acquisition.stopCode}:{})}}:{}),
      ...(record.finishedAt === undefined ? {} : { finishedAt: new Date(record.finishedAt).toISOString() }), prompt,
      title: safeText(activityDisplayTitle(source, stored, prompt), secrets),
      ...(savedSource === 'automation' && workload ? { automationWorkload: {
        selectedTargets: workload.selectedTargets, deferredTargets: workload.deferredTargets,
      } } : {}),
      ...(manualBlocked==='automation-pass-active'?{automationPending:true}:{}),
      ...(result?.plan ? { plan: result.plan } : {}),
      receipts: executions.map(row=>(row.receipt as ExecutionReceipt|null)??this.publicExecution(row)),
      ...(result?.diagnostics ? { diagnostics: result.diagnostics } : {}),
      ...(result?.researchWarnings?.length ? { researchWarnings: result.researchWarnings } : {}),
      candidates, events, counts, ...(result?.message ? { message: result.message } : {}),
      ...(queued ? { queuePosition: this.store.queuePosition(searchId) ?? undefined, ...(waitingReason ? { waitingReason } : {}), ...(cooldown > this.clock() ? { retryAt: new Date(cooldown).toISOString() } : {}) } : {}),
    };
  }

  activity(query: ActivityQuery = {}): { items: ActivityItem[]; total: number; unlabeled: number; retention: { days: 30; maxEntries: 10000 } } {
    this.maintain();
    const limit = Math.max(1, Math.min(query.limit ?? 50, 100));
    const offset = Math.max(0, query.offset ?? 0);
    const secrets = promptSecrets(this.getSettings());
    const term = query.q?.toLocaleLowerCase();
    const downloadKey = query.downloadId ? activityDownloadKey(query.downloadId) : undefined;
    const from = query.createdAtFrom ? Date.parse(query.createdAtFrom) : undefined, to = query.createdAtTo ? Date.parse(query.createdAtTo) : undefined;
    const items: ActivityItem[] = [];
    let total = 0;
    for (const record of this.store.listSearches(10000, false)) {
      if ((from !== undefined && record.createdAt < from) || (to !== undefined && record.createdAt > to)) continue;
      const item = this.activityItem(record, secrets, term, query, downloadKey);
      if (!item) continue;
      const kind = item.kind;
      if ((query.status && item.status !== query.status && item.submission?.outcome !== query.status) ||
        (query.source && item.source !== query.source) || (query.kind && (query.kind === 'other' ? !!kind : kind !== query.kind))) continue;
      if (total >= offset && items.length < limit) items.push(item);
      total++;
    }
    return { items, total, unlabeled: this.store.countSearchesMissingTitle(), retention: { days: 30, maxEntries: 10000 } };
  }

  /** Cached, bounded connection checks. Never changes search, queue, or provider state. */
  health(): Promise<IntegrationHealth> {
    const researchMcp = listResearchHealth(this.store);
    const settings = this.getSettings(), now = this.clock();
    const operation = Promise.all((['prowlarr', 'sonarr', 'radarr'] as const).map(async service => [service, await this.serviceHealth(service, settings, now)] as const))
      .then(entries => ({ services: Object.fromEntries(entries) as IntegrationHealth['services'], researchMcp }));
    this.healthOperations.add(operation);
    void operation.finally(() => { this.healthOperations.delete(operation); });
    return operation;
  }

  private serviceHealth(service: 'prowlarr' | 'sonarr' | 'radarr', settings: Settings, now: number): Promise<ServiceHealth> {
    const config = settings.integrations[service];
    if (!config.url.trim() || !config.apiKey.trim()) return Promise.resolve({ state: 'unconfigured', message: 'Not configured', checkedAt: null });
    const fingerprint = sourceFingerprint(service, settings)!;
    const cached = this.healthCache.get(service);
    if (cached && cached.fingerprint === fingerprint && cached.expiresAt > now) return Promise.resolve(cached.health);
    const underPressure = this.jobs.size > 0 || this.pollJob !== undefined
      || ['prowlarr', 'model', service].some(provider => (this.store.getProviderDeadline(provider) ?? 0) > now);
    if (underPressure) {
      if (cached && cached.fingerprint === fingerprint) return Promise.resolve({ ...cached.health, stale: true });
      return Promise.resolve({ state: 'unknown', message: 'Paused while search work or a provider cooldown is active', checkedAt: null });
    }
    const key = `${service}:${fingerprint}`;
    const pending = this.healthProbes.get(key);
    if (pending) return pending;
    const operation = (async (): Promise<ServiceHealth> => {
      const clients = this.clients(settings);
      const client = service === 'prowlarr' ? clients.prowlarr : service === 'sonarr' ? clients.sonarr : clients.radarr;
      const probe = client?.getSystemStatus;
      let result: { state: HealthState; message: string };
      if (!probe) result = { state: 'unknown', message: 'Health check unavailable' };
      else {
        try { await probe.call(client, { timeoutMs: HEALTH_PROBE_TIMEOUT_MS }); result = { state: 'ok', message: 'Connected' }; }
        catch (error) { result = { state: 'error', message: safeHealthError(error) }; }
      }
      const completedAt = this.clock();
      const health: ServiceHealth = { ...result, checkedAt: new Date(completedAt).toISOString() };
      if (!this.closed && sourceFingerprint(service, this.getSettings()) === fingerprint)
        this.healthCache.set(service, { fingerprint, health, expiresAt: completedAt + HEALTH_CACHE_TTL_MS });
      return health;
    })();
    this.healthProbes.set(key, operation);
    void operation.finally(() => { if (this.healthProbes.get(key) === operation) this.healthProbes.delete(key); });
    return operation;
  }

  async downloadClients(): Promise<Array<{id:number;name:string;protocol:string;defaultCategory:string|null;categoryMap:Array<{clientCategory:string|null;categories:number[]|null}>}>> {
    const settings=this.getSettings(), client=this.clients(settings).prowlarr;
    if(!client?.getDownloadClients) return [];
    const secrets=[settings.integrations.prowlarr.apiKey,settings.integrations.prowlarr.url];
    return (await client.getDownloadClients()).filter(item=>item.enable&&item.protocol!=='unknown').map(item=>({
      id:item.id,name:safeText(item.name,secrets),protocol:item.protocol,defaultCategory:item.defaultCategory==null?null:safeText(item.defaultCategory,secrets),
      categoryMap:item.categories.map(row=>({clientCategory:row.clientCategory===null?null:safeText(row.clientCategory,secrets),categories:row.categories})),
    }));
  }

  private publicCategoryMap(client:import('../types/prowlarr').DownloadClient,secrets:string[]) {
    return client.categories.map(row=>({clientCategory:row.clientCategory===null?null:safeText(row.clientCategory,secrets),categories:row.categories}));
  }
  private currentPlan(searchId:string,planId:string,version:number,source:'manual'|'automation'|'acquisition'='manual'):ReleaseSet {
    const record=this.store.getSearch(searchId),plan=(record?.result as AgentSearchResult|undefined)?.plan;
    const provenance=this.store.getSetting(`search-source:${searchId}`);
    if(!record||record.status!=='matched'||plan?.planId!==planId||plan.version!==version||(provenance!==source && !(source==='manual'&&provenance==='automation'))) throw new Error('plan-changed');
    return plan;
  }
  private async validateExecutionSnapshot(searchId:string,planId:string,version:number,snapshot:{source:string;client:import('../types/prowlarr').DownloadClient;dryRun:boolean},candidates:Array<{candidateId:string;release:Release;physicalKey:string}>,source:'manual'|'automation'|'acquisition'='manual'):Promise<NonNullable<RuntimeClients['prowlarr']>> {
    this.currentPlan(searchId,planId,version,source);
    const before=this.getSettings();
    if(before.safety.dryRun!==snapshot.dryRun) throw new Error('safety-changed');
    if(source==='automation'&&(!before.monitoring.enabled||!before.monitoring.allowDownloads))throw new Error('automation-not-authorized');
    if(source==='acquisition'&&(this.store.acquisition(searchId)?.sourceFingerprint!==snapshot.source||this.store.acquisition(searchId)?.dryRun!==snapshot.dryRun))throw new Error('source-changed');
    if(sourceFingerprint('prowlarr',before)!==snapshot.source) throw new Error('source-changed');
    for(const c of candidates) if(!this.store.getCandidate(searchId,c.candidateId,this.clock())) throw new Error('candidate-expired');
    const client=this.clients(before).prowlarr;
    if(!client?.getDownloadClients) throw new Error('download-client-unavailable');
    if(!before.safety.dryRun&&typeof client.grab!=='function') throw new Error('grab-adapter-unavailable');
    const entries=await client.getDownloadClients();
    const selected=entries.find(item=>item.id===snapshot.client.id&&item.enable&&item.protocol===snapshot.client.protocol);
    if(!selected||JSON.stringify(selected)!==JSON.stringify(snapshot.client)) throw new Error('client-changed');
    const after=this.getSettings();
    if(after.safety.dryRun!==snapshot.dryRun) throw new Error('safety-changed');
    if(source==='automation'&&(!after.monitoring.enabled||!after.monitoring.allowDownloads))throw new Error('automation-not-authorized');
    if(source==='acquisition'&&(this.store.acquisition(searchId)?.sourceFingerprint!==snapshot.source||this.store.acquisition(searchId)?.dryRun!==snapshot.dryRun))throw new Error('source-changed');
    if(sourceFingerprint('prowlarr',after)!==snapshot.source) throw new Error('source-changed');
    this.currentPlan(searchId,planId,version,source);
    for(const c of candidates) if(!this.store.getCandidate(searchId,c.candidateId,this.clock())) throw new Error('candidate-expired');
    return client;
  }
  private categoryForRelease(release:Release,client:import('../types/prowlarr').DownloadClient,secrets:string[]):EffectiveCategory {
    const ids=release.categories.map(category=>category.id);
    const mapping=client.categories.find(row=>row.categories?.some(id=>ids.includes(id)));
    const label=mapping?.clientCategory;
    if(mapping) return {effectiveCategory:label?safeText(label,secrets):label??null,categoryRouting:'direct',categoryNote:'Inferred from the direct Prowlarr mapping; Prowlarr owns final routing.',releaseCategoryIds:ids};
    if(client.categories.length===0) {
      const defaultCategory=client.defaultCategory;
      return {
        effectiveCategory:defaultCategory?safeText(defaultCategory,secrets):null,
        categoryRouting:'default-category',
        categoryNote:defaultCategory?'Configured qBittorrent default category.':'No configured default category; final routing is unknown.',
        releaseCategoryIds:ids,
      };
    }
    return {effectiveCategory:null,categoryRouting:'configured-mapping',categoryNote:'Prowlarr configured mapping may apply parent-category fallback; final category is unknown.',releaseCategoryIds:ids};
  }

  async prepareExecution(input:{searchId:string;planId:string;version:number;candidateIds:string[];downloadClientId:number}):Promise<ExecutionConfirmation> {
    return this.prepareExecutionAuthorized(input,'manual');
  }
  private async prepareExecutionAuthorized(input:{searchId:string;planId:string;version:number;candidateIds:string[];downloadClientId:number},executionSource:'manual'|'automation'|'acquisition',automation?:AutomationAuthorization,acquisitionOwner?:string):Promise<ExecutionConfirmation> {
    if(this.closed||this.closing) throw new Error('runtime-closing');
    const record=this.store.getSearch(input.searchId),result=record?.result as AgentSearchResult|undefined,plan=result?.plan;
    if(!record||record.status!=='matched'||!plan||plan.version!==2) throw new Error('plan-unavailable');
    const provenance=this.store.getSetting(`search-source:${input.searchId}`);
    if(provenance!==executionSource && !(executionSource==='manual'&&provenance==='automation')) throw new Error('search-source-not-manual');
    if(executionSource==='manual'&&provenance==='automation') {
      const blocked=this.store.automationManualBlock(input.searchId,input.planId,input.version,this.clock());
      if(blocked)throw new Error(blocked);
    }
    if(executionSource==='automation'&&(!automation||!this.automationAuthorized(automation))) throw new Error('automation-not-authorized');
    if(executionSource==='acquisition'&&(!acquisitionOwner||!this.store.ownsSearch(input.searchId,acquisitionOwner,this.clock())||!this.store.acquisition(input.searchId)))throw new Error('execution-ownership-lost');
    if(plan.planId!==input.planId||plan.version!==input.version) throw new Error('plan-changed');
    const selectedIds=plan.selections.map(selection=>selection.candidateId);
    if(new Set(input.candidateIds).size!==input.candidateIds.length||selectedIds.length!==input.candidateIds.length||selectedIds.some(id=>!input.candidateIds.includes(id))) throw new Error('whole-plan-selection-required');
    const settings=this.getSettings(),sourceFp=sourceFingerprint('prowlarr',settings);
    if(!sourceFp) throw new Error('prowlarr-source-unavailable');
    const secrets=[settings.integrations.prowlarr.apiKey,settings.integrations.prowlarr.url];
    const candidates:Array<{candidateId:string;release:Release;physicalKey:string;title:string}>=[];
    for(const candidateId of selectedIds) {
      const entry=this.store.getCandidate(input.searchId,candidateId,this.clock());
      const privateData=entry?.privateData as {release?:Release;physicalKey?:string;sourceFingerprint?:string}|undefined;
      if(!entry||!privateData?.release||!privateData.physicalKey) throw new Error('candidate-expired');
      if(!privateData.sourceFingerprint) throw new Error('candidate-source-unverified');
      if(privateData.sourceFingerprint!==sourceFp) throw new Error('source-changed');
      candidates.push({candidateId,release:privateData.release,physicalKey:privateData.physicalKey,title:safeReleaseObservation(privateData.release,secrets).title});
    }
    if(!candidates.length||new Set(candidates.map(c=>c.physicalKey)).size!==candidates.length) throw new Error('invalid-candidate-set');
    const client=this.clients(settings).prowlarr;
    if(!client?.getDownloadClients) throw new Error('download-client-unavailable');
    if(!settings.safety.dryRun&&typeof client.grab!=='function') throw new Error('grab-adapter-unavailable');
    const entries=await client.getDownloadClients();
    const after=this.getSettings();
    if(sourceFingerprint('prowlarr',after)!==sourceFp) throw new Error('source-changed');
    if(after.safety.dryRun!==settings.safety.dryRun) throw new Error('safety-changed');
    if(executionSource==='manual'&&provenance==='automation') {
      const blocked=this.store.automationManualBlock(input.searchId,input.planId,input.version,this.clock());
      if(blocked)throw new Error(blocked);
    }
    if(automation&&(!this.automationAuthorized(automation)||automation.downloadClientId!==input.downloadClientId))throw new Error('automation-not-authorized');
    const acquisition=executionSource==='acquisition'?this.store.acquisition(input.searchId):null;
    if(executionSource==='acquisition'&&(!acquisition||acquisition.clientId!==input.downloadClientId||acquisition.sourceFingerprint!==sourceFp||acquisition.dryRun!==settings.safety.dryRun||!acquisitionOwner||!this.store.ownsSearch(input.searchId,acquisitionOwner,this.clock())))throw new Error('source-changed');
    const selected=entries.find(item=>item.id===input.downloadClientId&&item.enable&&item.protocol!=='unknown');
    if(!selected) throw new Error('download-client-unavailable');
    if(candidates.some(candidate=>candidate.release.protocol!==selected.protocol)) throw new Error('download-client-protocol-mismatch');
    const snapshot={source:sourceFp,client:selected,dryRun:settings.safety.dryRun};
    const boundCandidates=candidates.map(candidate=>({...candidate,...this.categoryForRelease(candidate.release,selected,secrets)}));
    const confirmationId=randomUUID(),expiresAt=this.clock()+5*60_000;
    this.store.saveExecutionPreparation(confirmationId,input.searchId,expiresAt,{searchId:input.searchId,planId:plan.planId,version:plan.version,snapshot,candidates:boundCandidates,executionSource,automation,...(acquisitionOwner?{acquisitionOwner}:{})});
    return {confirmationId,searchId:input.searchId,planId:plan.planId,version:plan.version,expiresAt:new Date(expiresAt).toISOString(),client:{id:selected.id,name:safeText(selected.name,secrets),protocol:selected.protocol,defaultCategory:selected.defaultCategory==null?null:safeText(selected.defaultCategory,secrets),configuredCategories:this.publicCategoryMap(selected,secrets)},dryRun:settings.safety.dryRun,children:boundCandidates.map(({candidateId,title,effectiveCategory,categoryRouting,categoryNote,releaseCategoryIds})=>({candidateId,title,effectiveCategory,categoryRouting,categoryNote,releaseCategoryIds}))};
  }

  async commitExecution(input:{confirmationId:string;searchId:string;planId:string;version:number;idempotencyKey:string}):Promise<ExecutionReceipt> {
    let journalCreated=false;
    const operation=this.performExecution(input,'manual',undefined,()=>{journalCreated=true;});
    this.executionOperations.add(operation);
    try { return await operation; }
    catch (error) {
      // Another same-key request may have committed while this request awaited
      // client discovery. Reconcile before exposing a stale validation failure.
      if (!journalCreated && idempotencyKeySchema.safeParse(input.idempotencyKey).success) {
        const prior=this.store.executionByKey(input.idempotencyKey);
        const hash=createHash('sha256').update(JSON.stringify({confirmationId:input.confirmationId,searchId:input.searchId,planId:input.planId,version:input.version})).digest('hex');
        if(prior) {
          if((prior.payload as {automationMediaKey?:unknown}).automationMediaKey || prior.hash!==hash)throw new Error('idempotency-conflict');
          return (prior.receipt as ExecutionReceipt|null)??this.publicExecution(prior);
        }
      }
      throw error;
    } finally { this.executionOperations.delete(operation); }
  }
  private async performExecution(input:{confirmationId:string;searchId:string;planId:string;version:number;idempotencyKey:string},authorizedSource:'manual'|'automation'|'acquisition'='manual',passOwner?:string,onJournalCreated?:()=>void):Promise<ExecutionReceipt> {
    const validKey=authorizedSource==='acquisition'?input.idempotencyKey===`!acquisition:${input.searchId}`:idempotencyKeySchema.safeParse(input.idempotencyKey).success;
    if(!validKey) throw new Error('invalid-idempotency-key');
    this.store.recoverExecutions(this.clock());
    const requestHash=createHash('sha256').update(JSON.stringify({confirmationId:input.confirmationId,searchId:input.searchId,planId:input.planId,version:input.version})).digest('hex');
    const prior=this.store.executionByKey(input.idempotencyKey);
    if(prior && authorizedSource==='manual' && (prior.payload as {automationMediaKey?:unknown}).automationMediaKey) throw new Error('idempotency-conflict');
    if(prior) return prior.hash===requestHash ? (prior.receipt as ExecutionReceipt|null)??this.publicExecution(prior) : (()=>{throw new Error('idempotency-conflict');})();
    if(this.closed||this.closing) throw new Error('runtime-closing');
    const prep=this.store.getExecutionPreparation(input.confirmationId);
    if(!prep||prep.searchId!==input.searchId||prep.expiresAt<=this.clock()) throw new Error('confirmation-expired');
    const bound=prep.payload as BoundExecution;
    if(bound.planId!==input.planId||bound.version!==input.version) throw new Error('plan-changed');
    const automationManual=authorizedSource==='manual'&&this.store.getSetting(`search-source:${input.searchId}`)==='automation';
    if(automationManual) {
      const blocked=this.store.automationManualBlock(input.searchId,input.planId,input.version,this.clock());
      if(blocked)throw new Error(blocked);
    }
    const automation=bound.automation;
    if((bound.executionSource??'manual')!==authorizedSource || (authorizedSource==='automation'&&(!automation||!passOwner||automation.passOwner!==passOwner||!this.automationAuthorized(automation))) || (authorizedSource==='acquisition'&&(!passOwner||bound.acquisitionOwner!==passOwner||!this.store.ownsSearch(input.searchId,passOwner,this.clock())||!this.store.acquisition(input.searchId))))throw new Error('automation-not-authorized');
    const plan=this.currentPlan(input.searchId,bound.planId,bound.version,authorizedSource);
    if(JSON.stringify(plan.selections.map(selection=>selection.candidateId))!==JSON.stringify(bound.candidates.map(candidate=>candidate.candidateId))) throw new Error('plan-changed');
    const validate=()=>this.validateExecutionSnapshot(input.searchId,input.planId,input.version,bound.snapshot,bound.candidates,authorizedSource);
    if(automation) await this.scheduledProwlarrRead(()=>{
      if(!this.automationAuthorized(automation))throw new Error('automation-not-authorized');
      return validate();
    });
    else await validate();
    if(authorizedSource==='acquisition'&&(!passOwner||bound.acquisitionOwner!==passOwner||!this.store.ownsSearch(input.searchId,passOwner,this.clock())))throw new Error('execution-ownership-lost');
    if(automation&&!this.automationAuthorized(automation))throw new Error('automation-not-authorized');
    if(authorizedSource!=='automation'&&input.idempotencyKey.startsWith('automation:'))throw new Error('idempotency-conflict');
    const settings=this.getSettings(),secrets=[settings.integrations.prowlarr.apiKey,settings.integrations.prowlarr.url];
    const payload={confirmationId:input.confirmationId,searchId:input.searchId,planId:input.planId,version:input.version,sourceFingerprint:bound.snapshot.source,client:bound.snapshot.client,clientName:safeText(bound.snapshot.client.name,secrets),defaultCategory:bound.snapshot.client.defaultCategory==null?null:safeText(bound.snapshot.client.defaultCategory,secrets),configuredCategories:this.publicCategoryMap(bound.snapshot.client,secrets),dryRun:bound.snapshot.dryRun,candidateIds:bound.candidates.map(c=>c.candidateId),...(automation?{automationMediaKey:automation.mediaKey}:{})};
    const hash=requestHash;
    const owner=randomUUID(), id=randomUUID(), now=this.clock(), children=bound.candidates.map(c=>({candidateId:c.candidateId,physicalKey:c.physicalKey,title:c.title,state:'prepared' as const,effectiveCategory:c.effectiveCategory,categoryRouting:c.categoryRouting,categoryNote:c.categoryNote,releaseCategoryIds:c.releaseCategoryIds}));
    const begin=this.store.createExecution({id,key:input.idempotencyKey,hash,searchId:input.searchId,planId:input.planId,version:input.version,payload:{...payload,boundReleases:bound.candidates.map(c=>c.release)},children,owner,now,leaseUntil:now+30_000,guardAutomationManual:automationManual},this.clock);
    if(begin==='conflict') throw new Error('idempotency-conflict');
    if(begin==='busy') throw new Error('physical-release-busy');
    if(begin==='confirmation-expired') throw new Error(begin);
    if(begin==='automation-pass-active'||begin==='execution-active'||begin==='execution-send-risk'||begin==='plan-changed') throw new Error(begin);
     if(begin==='replay') { const prior=this.store.executionByKey(input.idempotencyKey)!; if(authorizedSource==='manual'&&(prior.payload as {automationMediaKey?:unknown}).automationMediaKey)throw new Error('idempotency-conflict'); return (prior.receipt as ExecutionReceipt|null)??this.publicExecution(prior); }
    onJournalCreated?.();
    const op=this.store.execution(id)!;
    if(settings.safety.dryRun) {
      for(let i=0;i<op.children.length;i++) if(!this.store.updateExecutionChild(id,owner,this.clock(),i,'dry-run','Dry-run: no request sent')) throw new Error('execution-ownership-lost');
      const receipt=this.publicExecution(this.store.execution(id)!,'dry-run');
      if(!this.store.finishExecution(id,owner,this.clock(),'dry-run',receipt)) throw new Error('execution-ownership-lost');
      return receipt;
    }
    let leaseLost=false;
    const grace = (at=this.clock()) => automation ? {mediaKey:automation.mediaKey,passOwner:automation.passOwner,graceUntil:at+automation.graceMs,
      attempt:{startedAt:automation.attemptStartedAt,targetKeys:automation.targetKeys,failureBackoffMinMs:automation.failureBackoffMinMs,failureBackoffMaxMs:automation.failureBackoffMaxMs}} : undefined;
    const heartbeat=setInterval(()=>{try{if(!this.store.renewExecution(id,owner,this.clock(),30_000))leaseLost=true;}catch{leaseLost=true;}},5_000);
    heartbeat.unref();
    const stoppedReceipt=(from:number,message:string,retryable=false):ExecutionReceipt=>{
      if(retryable&&!this.store.markExecutionRetryable(id,owner,this.clock(),true)) throw new Error('execution-ownership-lost');
      for(let j=from;j<op.children.length;j++) if(op.children[j]!.state==='prepared'&&!this.store.updateExecutionChild(id,owner,this.clock(),j,'not-attempted',message)) throw new Error('execution-ownership-lost');
      const current=this.store.execution(id)!;
      const outcome=this.executionOutcome(current.children);
      const receipt=this.publicExecution(current,outcome,message);
      if(retryable) receipt.retryable=true;
      if(!this.store.finishExecution(id,owner,this.clock(),outcome,receipt)) throw new Error('execution-ownership-lost');
      return receipt;
    };
    try { for(let i=0;i<op.children.length;i++) {
        if(leaseLost||!this.store.renewExecution(id,owner,this.clock(),30_000)) throw new Error('execution-ownership-lost');
       if(this.closing||this.closed) return stoppedReceipt(i,'Runtime is shutting down; remaining releases were not attempted.');
       if(authorizedSource==='acquisition'&&(!passOwner||!this.store.ownsSearch(input.searchId,passOwner,this.clock())))return stoppedReceipt(i,'Acquisition ownership lease was lost; remaining releases were not attempted.');
        const release=(op.payload as {boundReleases?:Release[]}).boundReleases?.[i];
        if(!release) throw new Error('execution-ownership-lost');
        let sendClient:NonNullable<RuntimeClients['prowlarr']>|undefined;
        try { if (!automation) sendClient=await this.validateExecutionSnapshot(input.searchId,input.planId,input.version,bound.snapshot,bound.candidates,authorizedSource); }
        catch (error) {
          if (authorizedSource === 'acquisition' && this.recordProwlarrFailure(error))
            return stoppedReceipt(i, 'Prowlarr rate-limited the download-client check; remaining releases were not attempted.', true);
          if (isMissingDownloadClient(error))
            return stoppedReceipt(i, 'Download client verification was unavailable; remaining releases were not attempted.', true);
          return stoppedReceipt(i, 'Source, plan, candidate, client, or safety settings changed; remaining releases were not attempted.');
        }
        if(automation) {
          let verified = false;
          for (let attempt=0; attempt<2; attempt++) {
            if(leaseLost||!this.store.renewExecution(id,owner,this.clock(),30_000)) throw new Error('execution-ownership-lost');
            if(!this.automationAuthorized(automation)) return stoppedReceipt(i,'Automation pass, source, or routing settings changed; remaining releases were not attempted.');
            if ((this.store.getProviderDeadline(automation.provider) ?? 0)>this.clock() || (this.store.getProviderDeadline('prowlarr') ?? 0)>this.clock())
              return stoppedReceipt(i,'Provider cooldown prevents verification; remaining releases were not attempted.',true);
            const started = this.clock();
            const freshUntil = started + AUTOMATION_REVALIDATION_MAX_MS;
            let provider: 'arr'|'prowlarr' = 'arr';
            let verifyTiming: (at: number) => boolean;
            try {
              const scope = await this.checkAutomationScope(automation,bound.candidates.slice(0,i).map(c=>c.release));
              if (!scope) return stoppedReceipt(i,'Automation pass, source, or Arr target scope changed; remaining releases were not attempted.');
              if (!scope.scopeValid) return stoppedReceipt(i,scope.timingValid
                ? 'Automation pass, source, or Arr target scope changed; remaining releases were not attempted.'
                : 'Scout airing eligibility changed before submission.');
              provider = 'prowlarr';
              sendClient=await this.validateExecutionSnapshot(input.searchId,input.planId,input.version,bound.snapshot,bound.candidates,authorizedSource);
              if (!this.automationAuthorized(automation)) return stoppedReceipt(i,'Automation pass, source, or routing settings changed; remaining releases were not attempted.');
              if (this.clock()>freshUntil) continue;
              provider = 'arr';
              if (!await scope.queueStillClear()) {
                const cooldown = (this.store.getProviderDeadline(automation.provider) ?? 0) > this.clock() || (this.store.getProviderDeadline('prowlarr') ?? 0) > this.clock();
                return stoppedReceipt(i, cooldown ? 'Provider cooldown prevents verification; remaining releases were not attempted.' : 'Arr queue or source changed; remaining releases were not attempted.', cooldown);
              }
              if (this.clock()>freshUntil) continue;
              verifyTiming = scope.verifyTiming;
            } catch (error) {
              if(error instanceof Error&&error.message==='execution-ownership-lost')throw error;
              if(provider==='prowlarr' && this.recordProwlarrFailure(error)) return stoppedReceipt(i,'Prowlarr rate-limited verification; remaining releases were not attempted.',true);
              if(error instanceof ApiError && error.status===429) return stoppedReceipt(i,'Arr rate-limited verification; remaining releases were not attempted.',true);
              if (isMissingDownloadClient(error))
                return stoppedReceipt(i,'Download client verification was unavailable; remaining releases were not attempted.',true);
              if (!isTransientVerificationError(error))
                return stoppedReceipt(i,'Source, plan, candidate, client, or safety settings changed; remaining releases were not attempted.');
              if ((this.store.getProviderDeadline(automation.provider) ?? 0)>this.clock() || (this.store.getProviderDeadline('prowlarr') ?? 0)>this.clock())
                return stoppedReceipt(i,'Provider cooldown prevents verification; remaining releases were not attempted.',true);
              continue;
            }
            if(leaseLost||!this.store.renewExecution(id,owner,this.clock(),30_000))throw new Error('execution-ownership-lost');
            const marked=this.store.beginAutomationSend(id,owner,i,this.clock,freshUntil,at=>{
              if(this.closing||this.closed)return 'Runtime is shutting down; remaining releases were not attempted.';
              if(!this.automationAuthorized(automation,at))return 'Automation pass or routing settings changed before submission.';
              if((this.store.getProviderDeadline(automation.provider)??0)>at||(this.store.getProviderDeadline('prowlarr')??0)>at)return 'Provider cooldown prevents submission; remaining releases were not attempted.';
              if(!verifyTiming(at))return 'Scout airing eligibility changed before submission.';
              if(bound.candidates.some(c=>!this.store.getCandidate(input.searchId,c.candidateId,at)))return 'Candidate expired before submission.';
              return undefined;
            },at=>grace(at)!);
            if(marked==='lost')throw new Error('execution-ownership-lost');
            if(marked==='stale')continue;
            if('blocked' in marked)return stoppedReceipt(i,marked.blocked,marked.blocked.includes('Provider cooldown'));
            // SQLite readers can delay the commit. Undo this intent only here,
            // where this worker knows it has not called grab.
            const timingValid = verifyTiming(this.clock());
            if(this.clock()>freshUntil || !timingValid) {
              if(!this.store.resetUnsentAutomationChild(id,owner,i,this.clock,marked.started))throw new Error('execution-ownership-lost');
              if (!timingValid) return stoppedReceipt(i,'Scout airing eligibility changed before submission.');
              continue;
            }
            verified=true; break;
          }
          if (!verified) return stoppedReceipt(i,'Arr or routing verification temporarily unavailable; remaining releases were not attempted.',true);
        }
       if(!automation) {
         if(this.closing||this.closed) return stoppedReceipt(i,'Runtime is shutting down; remaining releases were not attempted.');
         if(authorizedSource==='acquisition'&&(!passOwner||!this.store.ownsSearch(input.searchId,passOwner,this.clock())))return stoppedReceipt(i,'Acquisition ownership lease was lost; remaining releases were not attempted.');
         if(leaseLost||!this.store.renewExecution(id,owner,this.clock(),30_000)) throw new Error('execution-ownership-lost');
       }
       if(!sendClient) return stoppedReceipt(i,'Download client verification was unavailable; remaining releases were not attempted.',true);
       if(!automation && !this.store.updateExecutionChild(id,owner,this.clock(),i,'sending',undefined,grace())) throw new Error('execution-ownership-lost');
      try {
        await sendClient.grab!(release,bound.snapshot.client.id);
        if(leaseLost||!this.store.renewExecution(id,owner,this.clock(),30_000)||!this.store.updateExecutionChild(id,owner,this.clock(),i,'submitted',undefined,grace())) throw new Error('execution-ownership-lost');
      } catch(error) {
        if(error instanceof Error&&error.message==='execution-ownership-lost') throw error;
        if(leaseLost||!this.store.ownsExecution(id,owner,this.clock())) throw new Error('execution-ownership-lost');
        this.recordProwlarrFailure(error);
        const cacheMiss=(authorizedSource==='automation'||automationManual)&&error instanceof ProwlarrCacheMiss;
        if(cacheMiss)this.store.expireCandidateAt(input.searchId,op.children[i]!.candidateId,this.clock());
        const rejected=error instanceof ApiError&&error.status>=400&&error.status<500;
        const state=rejected?'rejected':'uncertain';
        if(!this.store.updateExecutionChild(id,owner,this.clock(),i,state,cacheMiss?'Prowlarr no longer has this release cached. Search again for current releases.':rejected?'Prowlarr rejected the submission':'Submission outcome is uncertain',grace())) throw new Error('execution-ownership-lost');
        const current=this.store.execution(id)!;
        for(let j=i+1;j<op.children.length;j++) if(current.children[j]!.state==='prepared'&&!this.store.updateExecutionChild(id,owner,this.clock(),j,'not-attempted')) throw new Error('execution-ownership-lost');
        const final=this.store.execution(id)!,outcome=this.executionOutcome(final.children),receipt=this.publicExecution(final,outcome);
        if(!this.store.finishExecution(id,owner,this.clock(),outcome,receipt)) throw new Error('execution-ownership-lost');
        return receipt;
      }
    } } finally { clearInterval(heartbeat); }
    if(leaseLost) throw new Error('execution-ownership-lost');
    const completed=this.store.execution(id)!,outcome=this.executionOutcome(completed.children),receipt=this.publicExecution(completed,outcome);
    if(!this.store.finishExecution(id,owner,this.clock(),outcome,receipt)) throw new Error('execution-ownership-lost');
    return receipt;
  }
  private executionOutcome(children:import('./store').ExecutionChild[]):ExecutionOutcome {
    if(children.some(child=>child.state==='sending'||child.state==='uncertain')) return 'uncertain';
    if(children.every(child=>child.state==='dry-run')) return 'dry-run';
    const submitted=children.some(child=>child.state==='submitted'),rejected=children.some(child=>child.state==='rejected'),notAttempted=children.some(child=>child.state==='not-attempted');
    if(submitted&&(rejected||notAttempted)) return 'partial';
    if(submitted) return 'submitted';
    if(rejected) return 'rejected';
    return 'not-attempted';
  }
  private publicExecution(record:import('./store').ExecutionRecord,outcome:ExecutionOutcome=record.outcome as ExecutionOutcome,message?:string):ExecutionReceipt {
    const payload=record.payload as {client?:import('../types/prowlarr').DownloadClient;clientName?:string;defaultCategory?:string|null;configuredCategories?:Array<{clientCategory:string|null;categories:number[]|null}>;dryRun?:boolean};
    return {executionId:record.id,searchId:record.searchId,planId:record.planId,version:record.version,outcome,updatedAt:new Date(record.updatedAt).toISOString(),...(payload.client?{client:{id:payload.client.id,name:payload.clientName??'Download client',protocol:payload.client.protocol,defaultCategory:payload.defaultCategory??null,configuredCategories:payload.configuredCategories}}:{}),dryRun:payload.dryRun??true,children:record.children.map(c=>({candidateId:c.candidateId,outcome:c.state,...(c.effectiveCategory!==undefined?{effectiveCategory:c.effectiveCategory}:{}),...(c.categoryRouting?{categoryRouting:c.categoryRouting}:{}),...(c.categoryNote?{categoryNote:c.categoryNote}:{}),...(c.releaseCategoryIds?{releaseCategoryIds:c.releaseCategoryIds}:{}),...(c.message?{message:c.message}:{})})),...(message?{message}:{})};
  }
  executionReceipt(id:string):ExecutionReceipt|null { const row=this.store.execution(id); return row ? (row.receipt as ExecutionReceipt|null)??this.publicExecution(row) : null; }

  /** Explicit poll; observers are refreshed even when automation is paused. */
  async poll(): Promise<ArrObservationPass> {
    return this.runObservationPass(false);
  }

  async runAutomation(): Promise<ArrObservationPass> {
    if (!this.getSettings().monitoring.enabled) return { observedAt: this.clock(), ran: false, reason: 'automation-disabled' };
    return this.runObservationPass(true);
  }

  private async runObservationPass(scheduled: boolean): Promise<ArrObservationPass> {
    if (this.closing || this.closed) return { observedAt: this.clock(), ran: false, reason: 'runtime-closing' };
    this.maintain();
    if (this.pollJob) return { observedAt: this.clock(), ran: false, reason: 'already-running' };
    const observer = this.createObserver();
    const passOwner = this.store.newOwner();
    if (!this.store.acquireLease('automation-pass', passOwner, this.clock(), 15 * 60_000))
      return { observedAt: this.clock(), ran: false, reason: 'already-running' };
    const passController = new AbortController();
    this.passController = passController;
    const passHeartbeat = setInterval(() => {
      try { if (!this.store.renewLease('automation-pass', passOwner, this.clock(), 15 * 60_000)) passController.abort(); }
      catch { passController.abort(); }
    }, 30_000);
    passHeartbeat.unref();
    const poll = async () => {
      if (scheduled) this.store.interruptQueuedAutomation(this.clock());
      const observedGrace = scheduled ? this.store.activeMediaGrace(this.clock()) : new Set<string>();
      const snapshot = await observer.observe(passController.signal);
      if (scheduled) return this.runAutomationWork(snapshot, passController, passOwner, observedGrace);
      return { observedAt: this.clock(), ran: false, reason: 'observation-only' };
    };
    this.pollJob = poll().finally(() => { clearInterval(passHeartbeat); this.store.releaseLease('automation-pass', passOwner); if (this.passController === passController) this.passController = undefined; this.pollJob = undefined; });
    return this.pollJob;
  }

  private async runAutomationWork(snapshot: Awaited<ReturnType<ArrObserver['observe']>>, controller: AbortController, passOwner: string, observedGrace:Set<string>): Promise<ArrObservationPass> {
    const now = this.clock(), settings = this.getSettings();
    const ownsPass = () => !this.closing && !this.closed && !controller.signal.aborted && this.store.ownsLease('automation-pass', passOwner, this.clock());
    if (!ownsPass()) return { observedAt: now, ran: false, reason: 'lease-lost' };
    if (!settings.monitoring.enabled) return { observedAt: now, ran: false, reason: 'automation-disabled' };
    if (!this.internalMcpUrl || this.missingSettings(settings).length) return { observedAt: now, ran: false, reason: 'settings-incomplete' };
    const sources = { sonarr: observationSource('sonarr', settings), radarr: observationSource('radarr', settings) };
    const sonarrSource = sources.sonarr;
    const offsets = new Map(sonarrSource ? this.store.airingOffsets(sonarrSource).map(offset => [offset.titleId, offset.hoursEarly]) : []);
    const delayMinutes = settings.monitoring.airingDelayMinutes;
    const timingByKey = new Map<string, ReturnType<typeof timingFor>>();
    for (const target of snapshot.targets) {
      timingByKey.set(target.key, timingFor(target, target.provider === 'sonarr' && offsets.size ? offsets.get(titleId(mediaKey(target))) ?? 0 : 0, delayMinutes, now));
    }
    // Reconcile retry state before capacity or provider gates so a moved item
    // does not keep a stale penalty. Absent targets only clear when the current
    // observation is authoritative for their provider and series.
    for (const attempt of this.store.automationAttempts()) {
      const scope = attemptScope(attempt.target);
      if (!scope) continue;
      const observation = snapshot[scope.provider];
      if (!observation.known || !observation.sourceFingerprint) continue;
      if (observation.sourceFingerprint !== scope.sourceFingerprint || scope.sourceFingerprint !== sources[scope.provider]) continue;
      const timing = timingByKey.get(attempt.target);
      if (timing) {
        if (!timing.available) this.store.setAutomationAttempt(attempt.target, { ...attempt, failCount: 0, deadline: 0, graceUntil: 0, physicalKey: null });
        continue;
      }
      if (scope.provider === 'sonarr' && observation.diagnostics.unknownSeriesIds?.includes(scope.serviceId)) continue;
      this.store.setAutomationAttempt(attempt.target, { ...attempt, failCount: 0, deadline: 0, graceUntil: 0, physicalKey: null });
    }
    if (this.store.activeForegroundSearchCount(now) >= settings.search.concurrentSearches || this.store.hasQueuedForeground()) return { observedAt: now, ran: false, reason: 'capacity' };
    if (['prowlarr','model'].some(provider => (this.store.getProviderDeadline(provider) ?? 0) > now)) return { observedAt: now, ran: false, reason: 'provider-cooldown' };
    const eligible = snapshot.targets.filter(target => snapshot[target.provider].known && target.sourceFingerprint === sources[target.provider]
      && timingByKey.get(target.key)!.eligible
      && !(target.provider === 'sonarr' && snapshot.sonarr.diagnostics.unknownSeriesIds?.includes(target.serviceId))
      && !observedGrace.has(mediaKey(target)) && !this.store.getMediaGrace(mediaKey(target),now)
      && (this.store.getAutomationAttempt(target.key)?.deadline ?? 0) <= now);
    const groups = new Map<string, ArrTarget[]>();
    for (const target of eligible) {
      const key = mediaKey(target), group = groups.get(key);
      if (group) group.push(target); else groups.set(key, [target]);
    }
    const ranked = [...groups.entries()].filter(([key])=>Number(this.store.getSetting(`automation-workload-retry:${key}`)??0)<=now).sort((a,b) =>
      Number(this.store.getSetting(`automation-group-last:${a[0]}`)??0) -
      Number(this.store.getSetting(`automation-group-last:${b[0]}`)??0) || a[0].localeCompare(b[0]));
    const selectedGroup=ranked[0],chosen=selectedGroup?.[1];
    if (!chosen?.length) return { observedAt: now, ran: false, reason: 'no-actionable-target' };
    const first = chosen[0]!, groupKey = selectedGroup![0];
    const workloadDeferred = () => {
      if (ownsPass()) {
        this.store.setSetting(`automation-workload-retry:${groupKey}`, now + settings.monitoring.failureBackoffMinMinutes * 60_000);
        const latestRank=Math.max(now,...[...groups.keys()].map(key=>Number(this.store.getSetting(`automation-group-last:${key}`)??0)));
        this.store.setSetting(`automation-group-last:${groupKey}`,latestRank+1);
      }
      return {observedAt:now,ran:false,reason:'workload-deferred'};
    };
    let brief: ReturnType<typeof buildAutomationPrompt>;
    try {
      const attempts = new Map(chosen.map(target => [target.key, this.store.getAutomationAttempt(target.key)?.lastAttempt ?? -1]));
      brief = buildAutomationPrompt({ targets: chosen, preferences: settings.ai.preferences, secrets: promptSecrets(settings),
        prioritize: (a, b) => attempts.get(a.key)! - attempts.get(b.key)! });
    } catch { return workloadDeferred(); }
    const { prompt, kind, selectedTargets, deferredTargets } = brief;
    if (!ownsPass()) return {observedAt:this.clock(),ran:false,reason:'lease-lost'};
    const searchId = randomUUID();
    const priorFailures=new Map(selectedTargets.map(target=>[target.key,this.store.getAutomationAttempt(target.key)?.failCount??0]));
    const timing = selectedTargets.map(target => ({
      titleId: titleId(mediaKey(target)),
      ...(typeof target.context.seasonNumber === 'number' ? { seasonNumber: target.context.seasonNumber } : {}),
      ...(typeof target.context.episodeNumber === 'number' ? { episodeNumber: target.context.episodeNumber } : {}),
      airAt: target.airAt,
      hoursEarly: target.provider === 'sonarr' && offsets.size ? offsets.get(titleId(mediaKey(target))) ?? 0 : 0,
      delayMinutes,
      eligibleAt: timingByKey.get(target.key)?.eligibleAt,
      now,
    }));
    this.store.enqueueSearch({ searchId, prompt: JSON.stringify({ version: 3, prompt, kind }), now, source: 'automation',
      context: { passOwner, workload:{selectedTargets:selectedTargets.length,deferredTargets}, timing,
        targetKeys: selectedTargets.map(target => target.key),
        priorFailures: Object.fromEntries(priorFailures),
        retryBackoffMinMs: settings.monitoring.failureBackoffMinMinutes * 60_000,
        retryBackoffMaxMs: settings.monitoring.failureBackoffMaxMinutes * 60_000,
        searchRetryMs: settings.monitoring.searchRetryMinutes * 60_000 } });
    const owner = this.store.newOwner(), work = this.store.claimAutomationSearchById(searchId, owner, now, 900_000);
    if (!work) {this.store.interruptAutomationSearch(searchId,this.clock());return { observedAt: this.clock(), ran: false, reason: 'claim-unavailable' };}
    this.store.setSetting(`automation-group-last:${selectedGroup![0]}`,now);
    const attemptDeadline = now + settings.monitoring.searchRetryMinutes * 60_000;
    for (const target of selectedTargets) this.store.setAutomationAttempt(target.key, { lastAttempt: now, failCount: priorFailures.get(target.key)??0, deadline: attemptDeadline, graceUntil: 0, physicalKey: searchId });
    const completion = this.executeWork(work, controller.signal);
    this.queueLabel(searchId, prompt);
    const result = await completion;
    if (!ownsPass()) return { observedAt: this.clock(), ran: false, reason: 'lease-lost' };
    let receipt:ExecutionReceipt|null=null, executionFailed=false;
    const arrSource=sourceFingerprint(first.provider,settings), prowlarrSource=sourceFingerprint('prowlarr',settings);
    const downloadClientId=automationClientId(settings,first.provider);
    if(result.status==='matched' && settings.monitoring.allowDownloads && !settings.safety.dryRun && arrSource && prowlarrSource) {
      try {
        if (downloadClientId === null) throw new Error('download-client-unavailable');
        receipt=await this.executeAutomationPlan(searchId,{passOwner,provider:first.provider,serviceId:first.serviceId,mediaKey:groupKey,
          targetKeys:selectedTargets.map(target=>target.key),arrSource,prowlarrSource,downloadClientId,graceMs:settings.monitoring.queueGraceMinutes*60_000,attemptStartedAt:now,
          failureBackoffMinMs:settings.monitoring.failureBackoffMinMinutes*60_000,failureBackoffMaxMs:settings.monitoring.failureBackoffMaxMinutes*60_000});
      } catch(error) {
        if(!ownsPass()) return {observedAt:this.clock(),ran:false,reason:'lease-lost'};
        executionFailed=true;
        this.recordProwlarrFailure(error);
        const code = error instanceof Error ? error.message : '';
        const message = code==='download-client-unavailable' ? 'Choose an enabled download client for this media type in Settings.'
          : code==='download-client-protocol-mismatch' ? 'The configured download client is incompatible with this release set.'
          : code==='physical-release-busy' ? 'A release in this set is still held by another execution.'
          : code==='provider-cooldown' ? 'Prowlarr cooldown prevented automatic execution.' : 'Automatic execution could not start safely.';
        this.store.appendEvent(searchId,{type:'submission',data:{outcome:'deferred',candidateIds:[],outcomes:[],message}},this.clock());
      }
    }
    if (!ownsPass()) return { observedAt: this.clock(), ran: false, reason: 'lease-lost' };
    const rejected = receipt?.outcome === 'rejected';
    const failed = ['failed','interrupted','budget-exhausted'].includes(result.status);
    const retryable = failed || result.status === 'no-match' || executionFailed || rejected || receipt?.retryable === true;
    const mediaGrace = this.store.getMediaGrace(groupKey,this.clock());
    for (const target of selectedTargets) {
      const failCount = retryable ? (priorFailures.get(target.key) ?? 0) + 1 : 0;
      const minutes = retryable ? retryBackoffMinutes(failCount, settings) : settings.monitoring.searchRetryMinutes;
      const deadline = retryDeadline(this.clock(), minutes, mediaGrace, retryable);
      this.store.setAutomationAttempt(target.key, { lastAttempt: now, failCount, deadline, graceUntil: 0, physicalKey: searchId });
    }
    this.store.markAutomationRetryReconciled(searchId);
    if (!this.store.ownsLease('automation-pass', passOwner, this.clock())) return { observedAt: this.clock(), ran: false, reason: 'lease-lost' };
    return { observedAt: this.clock(), ran: true, reason: rejected ? 'rejected' : result.status };
  }


  saveAiringOffset(id: string, hoursEarly: number): boolean {
    const source = observationSource('sonarr', this.getSettings());
    if (!source) return false;
    const cached = this.store.getObservation('sonarr');
    const payload = cached?.payload as ProviderObservation | undefined;
    const observed = cached?.complete && payload?.targets?.find(target => target.sourceFingerprint === source && titleId(mediaKey(target)) === id);
    const saved = this.store.airingOffsets(source).find(offset => offset.titleId === id);
    const title = observed ? safeText(targetTitle(observed)) : saved?.title;
    if (title === undefined) return false;
    this.store.saveAiringOffset(source, { titleId: id, title, hoursEarly });
    return true;
  }

  automationStatus() {
    const settings = this.getSettings();
    const now = this.clock(), items: AutomationItem[] = [];
    const sonarrSource = observationSource('sonarr', settings);
    const airingOffsets = sonarrSource ? this.store.airingOffsets(sonarrSource) : [];
    const offsets = new Map(airingOffsets.map(offset => [offset.titleId, offset.hoursEarly]));
    const airingDelayMinutes = settings.monitoring.airingDelayMinutes;
    const commonDeadline = Math.max(this.store.getProviderDeadline('prowlarr') ?? 0, this.store.getProviderDeadline('model') ?? 0);
    const providers = (['sonarr', 'radarr'] as const).map(provider => {
      const cached = this.store.getObservation(provider);
      const payload = cached?.payload as ProviderObservation | undefined;
      const source = observationSource(provider, settings);
      const sourceMatches = payload?.sourceFingerprint === undefined
        ? !payload?.targets?.some(target => target.sourceFingerprint !== source) : payload.sourceFingerprint === source;
      const known = !!cached?.complete && sourceMatches;
      const observedAt = iso(cached?.observedAt);
      if (known) {
        const providerDeadline = Math.max(commonDeadline, this.store.getProviderDeadline(provider) ?? 0);
        for (const target of payload?.targets ?? []) {
          if (target.hasFile || !target.monitored) continue;
          const media = mediaKey(target), id = titleId(media);
          const timing = timingFor(target, offsets.get(id) ?? 0, airingDelayMinutes, now);
          const attempt = this.store.getAutomationAttempt(target.key);
          const grace = this.store.getMediaGrace(media, now) ?? 0;
          const deadline = Math.max(attempt?.deadline ?? 0, providerDeadline);
          const status = target.queued ? 'downloading'
            : !timing.available ? provider === 'radarr' ? 'waiting-for-radarr' : timing.eligibleAt === undefined ? 'no-air-date' : 'upcoming'
            : grace ? 'grace' : deadline > now ? attempt?.failCount ? 'backoff' : 'cooldown' : 'missing';
          items.push({ targetId: this.targetId(target), titleId: id, title: safeText(targetTitle(target)), kind: provider === 'sonarr' ? 'tv' : 'movie',
            ...(provider === 'sonarr' ? { seasonNumber: target.context.seasonNumber as number, episodeNumber: target.context.episodeNumber as number } : {}),
            status, eligible: timing.eligible && !grace && deadline <= now, observedAt,
            metadataAirDate: target.metadataAirDate, eligibleAt: iso(timing.eligibleAt),
            nextAttemptAt: timing.eligible && Math.max(grace, deadline) > now ? iso(Math.max(grace, deadline)) : undefined,
            lastAttemptAt: iso(attempt?.lastAttempt) });
        }
      }
      const error = sourceMatches ? payload?.error : 'source-changed';
      return { provider, known, observedAt, ...(error ? { error } : {}),
        unidentifiedQueueRows: payload?.diagnostics?.unidentifiedQueueRows ?? 0,
        ...(payload?.diagnostics?.unknownSeriesIds ? { unknownSeriesIds: payload.diagnostics.unknownSeriesIds.map(String) } : {}) };
    });
    const executionBlocked=!settings.monitoring.enabled||!settings.monitoring.allowDownloads||settings.safety.dryRun;
    return { enabled: settings.monitoring.enabled, allowDownloads:settings.monitoring.allowDownloads, dryRun: settings.safety.dryRun, airingDelayMinutes, running: !!this.pollJob || this.store.hasLiveLease('automation-pass', now), executionBlocked, ...(executionBlocked?{executionBlockedReason:!settings.monitoring.enabled?'automation-disabled':!settings.monitoring.allowDownloads?'downloads-not-activated':'dry-run'}:{}), providers, items, airingOffsets };
  }

  async drain(): Promise<void> {
    while (this.jobs.size || this.pollJob || this.mcpOperations.size || this.mcpSessionCloseJobs.size || this.executionOperations.size || this.labelQueue.size || this.labelRunner || this.labelBackfill || this.healthOperations.size) {
      this.runLabelQueue();
      await Promise.allSettled([
        ...this.jobs.values(),
        ...(this.pollJob ? [this.pollJob.then(() => undefined)] : []),
        ...this.mcpOperations,
        ...this.mcpSessionCloseJobs,
        ...this.executionOperations,
        ...(this.labelRunner ? [this.labelRunner] : []),
        ...(this.labelBackfill ? [this.labelBackfill.then(() => undefined)] : []),
        ...this.healthOperations,
      ]);
      if (this.jobs.size || this.pollJob || this.mcpOperations.size || this.mcpSessionCloseJobs.size || this.executionOperations.size || this.labelQueue.size || this.labelRunner || this.labelBackfill || this.healthOperations.size) await new Promise(resolve => setTimeout(resolve, 25));
    }
  }
  async close(): Promise<void> {
    if (this.closeJob) return this.closeJob;
    if (this.closed) return;
    this.quiesce();
    this.closeJob = (async () => {
      await this.drain();
      this.closed = true; clearInterval(this.maintenanceTimer); this.store.close();
    })();
    return this.closeJob;
  }
  quiesce(): void {
    if (this.closed || this.closing) return;
    this.closing = true;
    this.labelCurrent?.abort();
    this.labelQueue.clear();
    this.passController?.abort();
    for (const controller of this.workerControllers.values()) controller.abort(new Error('runtime-closed'));
    for (const token of [...this.prowlarrCapabilities.keys()]) this.revokeProwlarrMcpCapability(token);
  }

  private targetId(target: ArrTarget): string { return createHash('sha256').update(target.key ?? `${target.provider}:${target.serviceId}:${target.episodeId ?? target.movieId}`).digest('hex').slice(0, 24); }

  private automationAuthorized(auth: AutomationAuthorization, now=this.clock()): boolean {
    const settings = this.getSettings();
    return !this.closing && !this.closed && this.store.ownsLease('automation-pass',auth.passOwner,now)
      && settings.monitoring.enabled && settings.monitoring.allowDownloads && !settings.safety.dryRun
      && sourceFingerprint(auth.provider,settings) === auth.arrSource
      && sourceFingerprint('prowlarr',settings) === auth.prowlarrSource
      && automationClientId(settings,auth.provider) === auth.downloadClientId;
  }

  private async checkAutomationScope(auth: AutomationAuthorization, sent: Release[]) {
    const observer = this.createObserver();
    const ignoreQueue = (row: import('./arr').QueueIdentity) => sent.some(release=>{
      // Do not infer episode coverage from a coarse row. Recognize an earlier
      // release by matching download identity, or exact release title when a hash is unavailable.
      if(row.downloadId) return !!release.infoHash && row.downloadId.trim().toLowerCase() === release.infoHash.trim().toLowerCase();
      return !!row.title && row.title.trim().toLowerCase() === release.title.trim().toLowerCase();
    });
    const observation = await observer.observeMedia(auth.provider,auth.serviceId,ignoreQueue);
    if(!observation.known||observation.diagnostics.unknownSeriesIds?.includes(auth.serviceId)) return null;
    const byKey = new Map(observation.targets.map(target=>[target.key,target]));
    const targets = auth.targetKeys.flatMap(key => byKey.get(key) ?? []);
    if (!targets.length || targets.length !== auth.targetKeys.length) return null;
    const id = titleId(auth.mediaKey), source = targets[0]!.sourceFingerprint;
    const verifyTiming = (at: number) => {
      const delayMinutes = this.getSettings().monitoring.airingDelayMinutes;
      const hoursEarly = auth.provider === 'sonarr' ? this.store.airingHours(source, id) : 0;
      return targets.every(target => timingFor(target, hoursEarly, delayMinutes, at).eligible);
    };
    const timingValidAt = (at: number) => {
      if (auth.provider !== 'sonarr') return true;
      const delayMinutes = this.getSettings().monitoring.airingDelayMinutes;
      const hoursEarly = this.store.airingHours(source, id);
      return targets.every(target => timingFor(target, hoursEarly, delayMinutes, at).available);
    };
    const scopeValid = verifyTiming(observation.observedAt);
    return { verifyTiming, timingValid: timingValidAt(observation.observedAt), scopeValid, queueStillClear: () => observer.queueStillClear(auth.provider,auth.serviceId,targets,ignoreQueue) };
  }

  private async executeAutomationPlan(searchId:string,auth:AutomationAuthorization):Promise<ExecutionReceipt|null> {
    if(!this.automationAuthorized(auth)) return null;
    const search=this.store.getSearch(searchId),result=search?.result as AgentSearchResult|undefined,plan=result?.plan;
    if(!search||search.status!=='matched'||!plan||plan.version!==2||!plan.selections.length)return null;
    const input={searchId,planId:plan.planId,version:plan.version,candidateIds:plan.selections.map(selection=>selection.candidateId),downloadClientId:auth.downloadClientId};
    const confirmation=await this.scheduledProwlarrRead(()=>this.prepareExecutionAuthorized(input,'automation',auth));
    const commit={confirmationId:confirmation.confirmationId,searchId,planId:plan.planId,version:plan.version,idempotencyKey:`automation:${searchId}`};
    const operation=this.performExecution(commit,'automation',auth.passOwner);
    this.executionOperations.add(operation);
    try{return await operation;}finally{this.executionOperations.delete(operation);}
  }

  private activityItem(record: SearchRecord, secrets: readonly string[], term?: string, query: Pick<ActivityQuery, 'downloadId' | 'downloadName'> = {}, downloadKey?: string): ActivityItem | undefined {
    const stored = readStoredPrompt(record.prompt);
    const prompt = safeText(savedPromptText(stored), secrets, true);
    if (term && !prompt.toLocaleLowerCase().includes(term)) return;
    const result = record.result as Pick<AgentSearchResult, 'counts'> | undefined;
    const executions = this.store.executionsForSearch(record.searchId);
    const execution = executions.at(-1);
    let evidenceTitles: Map<string, string[]> | undefined;
    const titlesFor = (candidateId: string): string[] => {
      evidenceTitles ??= activityReleaseTitles((this.store.getSearch(record.searchId)?.result as { candidateEvidence?: unknown } | undefined)?.candidateEvidence, secrets);
      return evidenceTitles.get(candidateId) ?? [];
    };
    const candidates = executions.flatMap(row => row.children
      .filter(child => ACTIVITY_DOWNLOAD_STATES.has(child.state))
      .map(child => ({ executionId: row.id, child })));
    const matches = downloadKey ? candidates.filter(item => item.child.physicalKey === downloadKey) : candidates;
    if (downloadKey && !matches.length) return;
    const found = matches.map(item => {
      const childTitle = item.child.title ? activityTitle(item.child.title, secrets) : undefined;
      const titles = (childTitle ? [childTitle] : titlesFor(item.child.candidateId)).filter(title => title.trim().length > 0);
      return { ...item, titles };
    });
    if (query.downloadName) {
      const needle = activityMatchText(safeText(query.downloadName, secrets));
      if (!needle) return;
      const matchesName = (title: string) => {
        const value = activityMatchText(title);
        return value.length > 0 && (value.includes(needle) || needle.includes(value));
      };
      if (!found.some(item => item.titles.some(matchesName))) return;
    }
    const downloads: ActivityDownload[] = found.map(item => ({ executionId: item.executionId, candidateId: item.child.candidateId, ...(item.titles[0] === undefined ? {} : { title: item.titles[0] }), outcome: item.child.state }));
    const event = !execution ? (this.store.getEvents(record.searchId) as Array<{type:string;data?:ActivityItem['submission']}>).findLast(e => e.type === 'submission') : undefined;
    const submission = execution ? {outcome:execution.outcome,outcomes:execution.children.map(c=>({candidateId:c.candidateId,outcome:c.state}))} : event?.data;
    const oldContext = stored.context && typeof stored.context === 'object' ? stored.context as {kind?:unknown} : undefined;
    const oldRequest = stored.request && typeof stored.request === 'object' ? stored.request as {kind?:unknown} : undefined;
    const media = stored.kind ?? oldContext?.kind ?? oldRequest?.kind;
    const kind = media === 'tv' || media === 'show' ? 'tv' : media === 'movie' ? 'movie' : undefined;
    const savedSource = this.store.getSetting(`search-source:${record.searchId}`);
    const source: ActivityItem['source'] = savedSource === 'automation' || savedSource === 'arr' || savedSource === 'acquisition' ? savedSource : 'manual';
    const title = safeText(activityDisplayTitle(source, stored, prompt), secrets);
    return { searchId: record.searchId, prompt: activityPromptPreview(prompt), title, status: record.status, createdAt: new Date(record.createdAt).toISOString(), ...(record.finishedAt === undefined ? {} : { finishedAt: new Date(record.finishedAt).toISOString() }), source, ...(kind ? { kind } : {}), ...(result?.counts ? { counts: result.counts } : {}), ...(submission ? { submission: { outcome: submission.outcome, outcomes: submission.outcomes } } : {}), ...(downloads.length ? { downloads } : {}) };
  }
  private clients(settings: Settings): RuntimeClients {
    if (this.options.clients) return this.options.clients(settings);
    const make = (url: string, key: string) => new Http({ baseUrl: url, apiKey: key });
    return {
      ...(settings.integrations.prowlarr.url && settings.integrations.prowlarr.apiKey ? { prowlarr: new ProwlarrClient(make(settings.integrations.prowlarr.url, settings.integrations.prowlarr.apiKey)) } : {}),
      ...(settings.integrations.sonarr.url && settings.integrations.sonarr.apiKey ? { sonarr: new SonarrClient(make(settings.integrations.sonarr.url, settings.integrations.sonarr.apiKey)) } : {}),
      ...(settings.integrations.radarr.url && settings.integrations.radarr.apiKey ? { radarr: new RadarrClient(make(settings.integrations.radarr.url, settings.integrations.radarr.apiKey)) } : {}),
    };
  }
  private createObserver(): ArrObserver {
    const clients = this.clients(this.getSettings());
    return new ArrObserver({
      source: () => { const current = this.getSettings(); return { ...(sourceFingerprint('sonarr', current) ? { sonarr: { id: 'sonarr', url: current.integrations.sonarr.url, apiKey: current.integrations.sonarr.apiKey } } : {}), ...(sourceFingerprint('radarr', current) ? { radarr: { id: 'radarr', url: current.integrations.radarr.url, apiKey: current.integrations.radarr.apiKey } } : {}) }; },
      sonarr: clients.sonarr,
      radarr: clients.radarr,
      store: this.store, clock: this.clock, onRetryAfter: (provider, seconds) => this.store.setProviderDeadline(provider, this.clock() + seconds * 1000),
    });
  }
  private maintain(): void {
    for (const [token, capability] of this.prowlarrCapabilities) if (capability.expiresAt <= this.clock()) this.revokeProwlarrMcpCapability(token);
    const now = this.clock();
    this.store.recoverExecutions(now);
    this.store.recoverExpiredSearchWork(now);
    if (now - this.lastRetryReconcile >= 30_000) { this.lastRetryReconcile = now; this.store.reconcileAutomationRetries(now); }
    this.store.maintain(now);
  }
  private dispatching = false;
  private dispatchQueued(): void {
    if (this.closed || this.closing || this.dispatching || !this.internalMcpUrl || this.missingSettings().length) return;
    if (['prowlarr','model'].some(provider => (this.store.getProviderDeadline(provider) ?? 0) > this.clock())) return;
    this.dispatching = true;
    try {
      const settings = this.getSettings(), clients = this.clients(settings);
      if (!clients.prowlarr) return;
      for (;;) {
        const owner = this.store.newOwner();
        const work = this.store.claimNextSearch(owner, this.clock(), 900_000);
        if (!work) break;
        if (this.labelInFlight.size) { this.labelPreemptedSearches.add(work.searchId); this.labelCurrent?.abort(); }
        void this.executeWork(work).catch(() => undefined);
      }
    } finally { this.dispatching = false; }
  }
  private executeWork(work: import('./store').SearchWork, externalSignal?: AbortSignal): Promise<AgentSearchResult> {
    const completion = this.runAgentWork(work, externalSignal);
    this.jobs.set(work.searchId, completion);
    void completion.catch(() => undefined).finally(() => { this.jobs.delete(work.searchId); });
    return completion;
  }

  private async runAgentWork(work: import('./store').SearchWork, externalSignal?: AbortSignal): Promise<AgentSearchResult> {
    const settings = this.getSettings();
    let stagedPlan: ReleaseSet | undefined;
    let modelTurns = 0;
    let capability: { token: string; expiresAt: number } | undefined;
    let preemptedLabel = false;
    const controller = new AbortController();
    const abort = () => controller.abort(externalSignal?.reason ?? new Error('Search interrupted'));
    if (externalSignal?.aborted) abort(); else externalSignal?.addEventListener('abort', abort, { once: true });
    const ttl = Math.min(settings.search.deadlineMinutes * 60_000 + 5 * 60_000, MAX_PROWLARR_MCP_CAPABILITY_TTL_MS);
    const started = this.clock();
    const deadline = started + settings.search.deadlineMinutes * 60_000;
    this.workerControllers.set(work.searchId, controller);
    const heartbeat = setInterval(() => {
      if (!this.store.renewSearchWork(work.searchId, work.owner, this.clock(), ttl)) abort();
    }, 15_000);
    heartbeat.unref();
    const deadlineTimer = setTimeout(() => controller.abort(new Error('Search deadline exceeded')), Math.max(1, deadline - this.clock()));
    const startedAt = this.clock();
    const modelUsage: { inputTokens?: number; outputTokens?: number; totalTokens?: number; cost?: number } = {};
    let hasUsage = false;
    const researchWarnings: string[] = [];
    let prowlarrTransportFailed = false;
    let receivedProwlarrSearch = false;
    const receivedObservations = new Map<string, number>();
    try {
      preemptedLabel = this.labelPreemptedSearches.delete(work.searchId);
      preemptedLabel = (await this.yieldLabelsForSearch(work.searchId, controller.signal)) || preemptedLabel;
      if (!this.internalMcpUrl) throw new Error('daemon-mcp-unavailable');
      const stored = readStoredPrompt(work.prompt);
      const privateValues = promptSecrets(settings);
      if (work.source === 'arr' || stored.version !== 3 || typeof stored.prompt !== 'string')
        throw new Error('legacy-search-prompt');
      if(work.source==='acquisition'){
        const accepted=this.store.acquisition(work.searchId);
        if(!accepted||accepted.sourceFingerprint!==sourceFingerprint('prowlarr',settings))throw new Error('source-changed');
        if(accepted.dryRun!==settings.safety.dryRun)throw new Error('safety-changed');
      }
      const modelInput = stored.prompt;
      if (!modelInput.trim()) throw new Error('legacy-search-prompt');
      if (!this.store.ownsSearch(work.searchId, work.owner, this.clock())) throw new Error('search-ownership-lost');
      capability = this.createProwlarrMcpCapability(work.searchId, ttl, work.owner);
      let searches = 0;
      const searchOptions = {
        client: new OpenRouter({
          apiKey: settings.ai.apiKey,
          serverURL: settings.ai.baseUrl,
          retryConfig: { strategy: 'none' },
          httpClient: new HTTPClient().addHook('beforeRequest', request => {
            if (new URL(request.url).origin !== 'https://openrouter.ai') return;
            // The Responses SDK has no app visibility option. Do not let Fetch
            // forward app attribution if the official endpoint redirects.
            request.headers.set('HTTP-Referer', 'https://github.com/aberiggs/media-scout');
            request.headers.set('X-OpenRouter-Title', 'Media Scout');
            request.headers.set('X-OpenRouter-App-Visibility', 'hidden'); // Applies only to new apps.
            return new Request(request, { redirect: 'error' });
          }),
        }),
        model: settings.ai.model,
        input: modelInput,
        instructions: RESEARCH_INSTRUCTIONS,
        mcpUrl: this.internalMcpUrl, capability: capability.token, signal: controller.signal,
        research: {
          servers: enabledResearchServerConfigs(this.store), privateValues: [...privateValues, capability.token],
          remainingJobMs: () => deadline - this.clock(), store: this.store,
        },
        maxSteps: settings.search.maxDecisions, requestTimeoutMs: 10 * 60_000,
        onModelTurn: turn => { modelTurns = turn; },
        onUsage: usage => {
          hasUsage = true;
          for (const key of ['inputTokens', 'outputTokens', 'totalTokens', 'cost'] as const)
            if (usage[key] !== undefined) modelUsage[key] = (modelUsage[key] ?? 0) + usage[key]!;
        },
        onResearchWarning: warning => { if (!researchWarnings.includes(warning)) researchWarnings.push(warning); },
        onProwlarrTransportFailure: () => {
          prowlarrTransportFailed = true;
        },
        onProwlarrSearchResult: candidates => {
          receivedProwlarrSearch = true;
          // Each response carries the candidate's cumulative, append-only
          // observations. Parallel replies may arrive out of order.
          for (const { candidateId, observations } of candidates)
            receivedObservations.set(candidateId, Math.max(receivedObservations.get(candidateId) ?? 0, observations.length));
        },
          ledger: (): FinalizationLedger => {
          const candidates = this.store.listCandidates(work.searchId, this.clock()).map(row => {
            const privateData = this.store.getCandidate(work.searchId, row.candidateId, this.clock())?.privateData as { physicalKey?: string } | undefined;
            return { id: row.candidateId, physicalId: privateData?.physicalKey ?? '' };
          });
          return { searchId: work.searchId, planId: work.searchId, candidates };
        },
        ownsSearch: () => !this.closing && !this.closed && this.store.ownsSearch(work.searchId, work.owner, this.clock()) && this.clock() < deadline && !controller.signal.aborted,
        sanitizeFinalizerInput: raw => sanitizePrivateText(raw, [...privateValues, capability!.token]),
        onFinalize: result => { stagedPlan = result; },
      } as Parameters<typeof runAgentSearch>[0];
      let plan: ReleaseSet;
      for (let attempt = 0; ; attempt++) {
        try { plan = await (this.options.runner ?? runAgentSearch)(searchOptions); break; }
        catch (error) {
          const recoverable = attempt === 0 && preemptedLabel && statusCode(error) === 429 && modelTurns === 0 && !receivedProwlarrSearch && !controller.signal.aborted;
          if (!recoverable) throw error;
          const retrySeconds = retryAfterSeconds(error, this.clock()) ?? 60;
          const providerReadyAt = this.clock() + retrySeconds * 1000;
          this.store.setProviderDeadline('model', Math.max(this.store.getProviderDeadline('model') ?? 0, providerReadyAt));
          const recoveryCutoff = this.clock() + this.retryWindowMs;
          for (;;) {
            const readyAt = this.store.getProviderDeadline('model') ?? 0;
            const step = recoveryStep(readyAt, recoveryCutoff, this.clock());
            if (step === 'abandon') throw error;
            if (step === 'retry') break;
            if (deadline - this.clock() <= readyAt - this.clock() + 5_000) throw error;
            await this.waitForRetry(readyAt - this.clock(), controller.signal);
          }
        }
      }
      if (this.closing || this.closed || controller.signal.aborted || !this.store.ownsSearch(work.searchId, work.owner, this.clock()) || this.clock() >= deadline) throw controller.signal.reason ?? new Error('Search ownership lost before finalization');
      if (stagedPlan !== plan) throw new Error('finalization-not-staged');
      const research = this.prowlarrCapabilities.get(capability.token);
      searches = research?.searches ?? 0;
      const candidateEvidence = this.store.listCandidates(work.searchId, this.clock()).map(row => row.safe);
      if (plan.status === 'no-match') {
        const unseenEvidence = candidateEvidence.some(evidence => {
          const { candidateId, observations } = prowlarrCandidateSnapshotSchema.parse(evidence);
          return observations.length > (receivedObservations.get(candidateId) ?? 0);
        });
        if (unseenEvidence) throw new ProwlarrResearchUnavailableError(true);
        if (!receivedProwlarrSearch && (searches > 0 || research?.researchFailed || prowlarrTransportFailed))
          throw new ProwlarrResearchUnavailableError();
      }
      const result: AgentSearchResult = { version: 1, plan, candidateEvidence, status: plan.status, ...(researchWarnings.length ? { researchWarnings } : {}), counts: { decisions: modelTurns, searches, candidates: candidateEvidence.length }, diagnostics: { modelTurns, stopReason: 'release-set-finalized', elapsedMs: Math.max(0, this.clock() - startedAt), ...(hasUsage ? { usage: modelUsage } : {}) } };
      const acquisition=work.source==='acquisition'?this.store.acquisition(work.searchId):null;
      if (!this.store.finishOwnedSearch(work.searchId, work.owner, plan.status, result, this.clock(),!!acquisition&&plan.status==='matched')) throw new Error('search-ownership-lost');
      if(acquisition&&plan.status==='matched') {
        try {
          const confirmed=await this.prepareExecutionAuthorized({searchId:work.searchId,planId:plan.planId,version:plan.version,candidateIds:plan.selections.map(item=>item.candidateId),downloadClientId:acquisition.clientId},'acquisition',undefined,work.owner);
          if(this.store.acquisition(work.searchId)?.dryRun!==this.getSettings().safety.dryRun)throw new Error('safety-changed');
          const execution=this.performExecution({confirmationId:confirmed.confirmationId,searchId:work.searchId,planId:plan.planId,version:plan.version,idempotencyKey:`!acquisition:${work.searchId}`},'acquisition',work.owner);
          this.executionOperations.add(execution);
          try { await execution; } finally { this.executionOperations.delete(execution); }
        } catch(error) {
          const code = this.recordProwlarrFailure(error) ? 'prowlarr-rate-limited'
            : error instanceof Error&&['source-changed','safety-changed','candidate-expired','download-client-unavailable','download-client-protocol-mismatch','prowlarr-source-unavailable','execution-ownership-lost','plan-changed'].includes(error.message)?error.message:'acquisition-preparation-failed';
          this.store.stopAcquisition(work.searchId,code,this.clock());
        } finally { this.store.releaseSearch(work.searchId,work.owner); }
      } else if(acquisition) this.store.releaseSearch(work.searchId,work.owner);
      return result;
    } catch (error) {
      const status = error instanceof AgentBudgetExhaustedError || (controller.signal.aborted && this.clock() >= deadline) ? 'budget-exhausted' : controller.signal.aborted ? 'interrupted' : 'failed';
      if (statusCode(error) === 429) this.store.setProviderDeadline('model', this.clock() + (retryAfterSeconds(error, this.clock()) ?? 60) * 1000);
      const message = safeSearchError(error);
      const candidateEvidence = this.store.listCandidates(work.searchId, this.clock()).map(row => row.safe);
      const result: AgentSearchResult = { version: 1, candidateEvidence, status, message, ...(researchWarnings.length ? { researchWarnings } : {}), counts: { decisions: modelTurns, searches: capability ? this.prowlarrCapabilities.get(capability.token)?.searches ?? 0 : 0, candidates: candidateEvidence.length }, diagnostics: { modelTurns, stopReason: status, elapsedMs: Math.max(0, this.clock() - startedAt), ...(hasUsage ? { usage: modelUsage } : {}) } };
      this.store.finishOwnedSearch(work.searchId, work.owner, status as SearchStatus, result, this.clock());
      if(work.source==='acquisition'){
        const code=error instanceof Error&&['source-changed','safety-changed'].includes(error.message)?error.message:'';
        if(code)this.store.stopAcquisition(work.searchId,code,this.clock());
      }
      return result;
    } finally {
      clearInterval(heartbeat);
      clearTimeout(deadlineTimer);
      this.labelPreemptedSearches.delete(work.searchId);
      externalSignal?.removeEventListener('abort', abort);
      this.workerControllers.delete(work.searchId);
      if (capability) this.revokeProwlarrMcpCapability(capability.token);
    }
  }
}

export { defaultSettings, missingSettings, settingsSchema } from './settings';
