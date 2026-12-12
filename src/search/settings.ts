import { z } from 'zod';
import { retryBackoffMinutes as backoffMinutes } from './retry';

const serviceUrl = z.string().refine((value) => value === '' || (() => {
  try { const url = new URL(value); return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password; }
  catch { return false; }
})(), 'must be an http(s) URL without embedded credentials or empty');
const text = z.string();
export const settingsSchema = z.object({
  version: z.literal(6),
  integrations: z.object({
    prowlarr: z.object({ url: serviceUrl, apiKey: text, tvClientId: z.number().int().positive().nullable(), movieClientId: z.number().int().positive().nullable() }).strict(),
    sonarr: z.object({ url: serviceUrl, apiKey: text }).strict(),
    radarr: z.object({ url: serviceUrl, apiKey: text }).strict(),
  }).strict(),
  ai: z.object({ apiKey: text, model: text.min(1), baseUrl: serviceUrl, preferences: text.trim().max(4000) }).strict(),
  monitoring: z.object({
    enabled: z.boolean(), allowDownloads: z.boolean(), intervalMinutes: z.number().int().min(1).max(35_791), airingDelayMinutes: z.number().int().min(0).max(1440).default(0), searchRetryMinutes: z.number().int().min(1).max(525_600),
    failureBackoffMinMinutes: z.number().int().min(1).max(35_791), failureBackoffMaxMinutes: z.number().int().min(1).max(35_791), queueGraceMinutes: z.number().int().min(1).max(1440),
  }).strict().refine((value) => value.failureBackoffMaxMinutes >= value.failureBackoffMinMinutes, { path: ['failureBackoffMaxMinutes'], message: 'must be at least failureBackoffMinMinutes' }),
  search: z.object({ maxDecisions: z.number().int().min(1).max(100), maxSearches: z.number().int().min(1).max(100), deadlineMinutes: z.number().int().min(1).max(30), concurrentSearches: z.number().int().min(1).max(10).default(3) }).strict(),
  safety: z.object({ dryRun: z.boolean() }).strict(),
}).strict();

export type Settings = z.infer<typeof settingsSchema>;
export const defaultSettings: Settings = {
  version: 6,
  integrations: { prowlarr: { url: '', apiKey: '', tvClientId: null, movieClientId: null }, sonarr: { url: '', apiKey: '' }, radarr: { url: '', apiKey: '' } },
  ai: { apiKey: '', model: 'openai/gpt-6.1-sol', baseUrl: 'https://openrouter.ai/api/v1', preferences: '' },
  monitoring: { enabled: false, allowDownloads: false, intervalMinutes: 5, airingDelayMinutes: 0, searchRetryMinutes: 30, failureBackoffMinMinutes: 30, failureBackoffMaxMinutes: 1440, queueGraceMinutes: 30 },
  search: { maxDecisions: 100, maxSearches: 100, deadlineMinutes: 30, concurrentSearches: 3 }, safety: { dryRun: true },
};

/** Upgrade version 5 settings to version 6, moving the original failure-only defaults (5m/60m) to the shared retry schedule defaults (30m/24h). */
export function migrateSettings(value: unknown): unknown {
  if (!value || typeof value !== 'object') return value;
  const settings = value as { version?: unknown; monitoring?: { failureBackoffMinMinutes?: unknown; failureBackoffMaxMinutes?: unknown } };
  if (settings.version !== 5) return value;
  const monitoring = settings.monitoring ?? {};
  return {
    ...settings,
    version: 6,
    monitoring: {
      ...monitoring,
      failureBackoffMinMinutes: monitoring.failureBackoffMinMinutes === 5 ? 30 : monitoring.failureBackoffMinMinutes,
      failureBackoffMaxMinutes: monitoring.failureBackoffMaxMinutes === 60 ? 1440 : monitoring.failureBackoffMaxMinutes,
    },
  };
}

/** 30m → 1h → 3h → 6h → 12h → 1d, then once per day. */
export function retryBackoffMinutes(failCount: number, settings: Pick<Settings, 'monitoring'>): number {
  return backoffMinutes(failCount, settings.monitoring.failureBackoffMinMinutes, settings.monitoring.failureBackoffMaxMinutes);
}

export function missingSettings(settings: Settings): string[] {
  const required: Array<[string, string]> = [
    ['integrations.prowlarr.url', settings.integrations.prowlarr.url],
    ['integrations.prowlarr.apiKey', settings.integrations.prowlarr.apiKey],
    ['ai.baseUrl', settings.ai.baseUrl], ['ai.apiKey', settings.ai.apiKey], ['ai.model', settings.ai.model],
  ];
  return required.filter(([, value]) => !value.trim()).map(([key]) => key);
}
