import { afterEach, describe, expect, it } from 'vitest';
import nock from 'nock';
import pino from 'pino';
import { createServer } from 'node:http';
import { buildApp } from '../src/daemon';
import type { Stack } from '../src/compose';
import { SearchRuntime, type RuntimeClients } from '../src/search/runtime';
import { openSearchStore } from '../src/search/store';
import { defaultSettings } from '../src/search/settings';
import { HEALTH_CACHE_TTL_MS } from '../src/search/health';
import { checkResearchServer, listResearchHealth, saveResearchServer } from '../src/search/research-mcp';
import { ApiError, Http } from '../src/http';
import { ProwlarrClient } from '../src/clients/prowlarr';
import { SonarrClient } from '../src/clients/sonarr';
import { RadarrClient } from '../src/clients/radarr';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanups.splice(0)) await close();
  nock.cleanAll();
});

function buildTestApp(runtime: SearchRuntime) {
  const stack = { runtime, config: { HTTP_HOST: '127.0.0.1', HTTP_PORT: 7877, DB_PATH: ':memory:', LOG_LEVEL: 'silent' }, logger: pino({ level: 'silent' }) } as unknown as Stack;
  return buildApp(stack, { webRoot: '/nonexistent-ui' });
}

describe('integration health', () => {
  it('uses lightweight system/status probes for Prowlarr, Sonarr, and Radarr', async () => {
    const base = 'http://health-probe.test';
    const key = 'probe-key';
    for (const [client, path] of [
      [new ProwlarrClient(new Http({ baseUrl: base, apiKey: key })), '/api/v1/system/status'],
      [new SonarrClient(new Http({ baseUrl: base, apiKey: key })), '/api/v3/system/status'],
      [new RadarrClient(new Http({ baseUrl: base, apiKey: key })), '/api/v3/system/status'],
    ] as const) {
      const scope = nock(base).matchHeader('X-Api-Key', key).get(path).reply(200, { version: 'ignored' });
      await client.getSystemStatus({ timeoutMs: 100 });
      expect(scope.isDone()).toBe(true);
    }
    nock(base).get('/api/v3/system/status').delayConnection(80).reply(200, {});
    await expect(new SonarrClient(new Http({ baseUrl: base, apiKey: key })).getSystemStatus({ timeoutMs: 10 })).rejects.toMatchObject({ status: 0, timedOut: true });
  });

  it('reports cached, safe per-service health without credentials or raw bodies', async () => {
    let now = Date.parse('2026-12-21T12:00:00Z');
    const calls = { prowlarr: 0, sonarr: 0, radarr: 0 };
    let sonarrError: Error | null = new ApiError(401, 'http://sonarr.test/api/v3/system/status', 'PRIVATE-BODY-AND-KEY');
    const settings = {
      ...defaultSettings,
      integrations: {
        prowlarr: { url: 'http://prowlarr.test', apiKey: 'prowlarr-secret', tvClientId: null, movieClientId: null },
        sonarr: { url: 'http://sonarr.test', apiKey: 'sonarr-secret' },
        radarr: { url: '', apiKey: '' },
      },
    };
    const runtime = new SearchRuntime({
      store: openSearchStore(':memory:'), initialSettings: settings, now: () => now,
      clients: () => ({
        prowlarr: {
          getIndexers: async () => [], getIndexerStatuses: async () => [], search: async () => [],
          getSystemStatus: async () => { calls.prowlarr++; },
        },
        sonarr: {
          getSeries: async () => [], getEpisodes: async () => [], getQueue: async () => [],
          getSystemStatus: async () => { calls.sonarr++; if (sonarrError) throw sonarrError; },
        },
        radarr: {
          getMovies: async () => [], getQueue: async () => [],
          getSystemStatus: async () => { calls.radarr++; },
        },
      } as unknown as RuntimeClients),
    });
    const app = await buildTestApp(runtime);
    cleanups.push(async () => { await app.close(); await runtime.close(); });

    const first = await app.inject('/api/v2/health');
    expect(first.statusCode).toBe(200);
    expect(first.json().services).toMatchObject({
      prowlarr: { state: 'ok', message: 'Connected', checkedAt: '2026-12-21T12:00:00.000Z' },
      sonarr: { state: 'error', message: 'Authentication failed', checkedAt: '2026-12-21T12:00:00.000Z' },
      radarr: { state: 'unconfigured', message: 'Not configured', checkedAt: null },
    });
    expect(calls).toEqual({ prowlarr: 1, sonarr: 1, radarr: 0 });
    for (const secret of ['prowlarr-secret', 'sonarr-secret', 'PRIVATE-BODY-AND-KEY', 'http://prowlarr.test', 'http://sonarr.test'])
      expect(first.body).not.toContain(secret);

    const cached = await app.inject('/api/v2/health');
    expect(calls).toEqual({ prowlarr: 1, sonarr: 1, radarr: 0 });
    expect(cached.json().services.sonarr.checkedAt).toBe('2026-12-21T12:00:00.000Z');

    now += HEALTH_CACHE_TTL_MS + 1;
    sonarrError = new ApiError(0, 'http://sonarr.test/api/v3/system/status', 'raw network failure');
    const refreshed = await app.inject('/api/v2/health');
    expect(calls).toEqual({ prowlarr: 2, sonarr: 2, radarr: 0 });
    expect(refreshed.json().services.sonarr).toMatchObject({ state: 'error', message: 'Unreachable' });
    expect(refreshed.body).not.toContain('raw network failure');

    now += HEALTH_CACHE_TTL_MS + 1;
    runtime.store.setProviderDeadline('prowlarr', now + 60_000);
    const paused = await app.inject('/api/v2/health');
    expect(calls).toEqual({ prowlarr: 2, sonarr: 2, radarr: 0 });
    expect(paused.json().services.prowlarr).toMatchObject({ state: 'ok', stale: true });
  });

  it('returns unknown instead of probing when no cached health exists during a cooldown', async () => {
    let calls = 0;
    const runtime = new SearchRuntime({
      store: openSearchStore(':memory:'),
      initialSettings: { ...defaultSettings, integrations: { ...defaultSettings.integrations, prowlarr: { url: 'http://prowlarr.test', apiKey: 'secret', tvClientId: null, movieClientId: null } } },
      clients: () => ({ prowlarr: { getIndexers: async () => [], getIndexerStatuses: async () => [], search: async () => [], getSystemStatus: async () => { calls++; } } } as unknown as RuntimeClients),
    });
    cleanups.push(async () => { await runtime.close(); });
    runtime.store.setProviderDeadline('model', Date.now() + 60_000);
    const health = await runtime.health();
    expect(health.services.prowlarr).toMatchObject({ state: 'unknown', checkedAt: null });
    expect(health.services.prowlarr.message).toMatch(/Paused/);
    expect(calls).toBe(0);
  });

  it('keeps research MCP health as cached last-known state with an explicit manual check', async () => {
    const store = openSearchStore(':memory:');
    store.setSetting('research-mcp-servers-v1', [
      { id: 'known', name: 'Known', url: 'http://127.0.0.1:1234/mcp', enabled: true, modelPrefix: 'research_known_1234_', health: { state: 'ok', checkedAt: '2026-12-20T10:00:00.000Z' } },
      { id: 'never', name: 'Never', url: 'http://127.0.0.1:1235/mcp', enabled: true, modelPrefix: 'research_never_1234_' },
      { id: 'disabled', name: 'Disabled', url: 'http://127.0.0.1:1236/mcp', enabled: false, modelPrefix: 'research_disabled_1234_', health: { state: 'ok', checkedAt: '2026-12-20T10:00:00.000Z' } },
      { id: 'down', name: 'Down', url: 'http://127.0.0.1:1/mcp', enabled: true, modelPrefix: 'research_down_1234_', credential: { header: 'x-key', value: 'research-secret' } },
    ]);
    const runtime = new SearchRuntime({ store });
    const app = await buildTestApp(runtime);
    cleanups.push(async () => { await app.close(); await runtime.close(); });

    const read = await app.inject('/api/v2/health');
    expect(read.json().researchMcp).toEqual([
      { id: 'known', state: 'ok', checkedAt: '2026-12-20T10:00:00.000Z' },
      { id: 'never', state: 'unknown', message: 'Not checked yet', checkedAt: null },
      { id: 'disabled', state: 'unconfigured', message: 'Disabled', checkedAt: '2026-12-20T10:00:00.000Z' },
      { id: 'down', state: 'unknown', message: 'Not checked yet', checkedAt: null },
    ]);
    expect(read.body).not.toContain('research-secret');

    const checked = await app.inject({ method: 'POST', url: '/api/v2/health/research/down' });
    expect(checked.statusCode).toBe(200);
    expect(checked.json()).toMatchObject({ id: 'down', state: 'error', message: 'Connection failed' });
    expect(checked.body).not.toContain('research-secret');
    expect(listResearchHealth(store).find(item => item.id === 'down')).toMatchObject({ state: 'error', message: 'Connection failed' });
    expect((await app.inject({ method: 'POST', url: '/api/v2/health/research/disabled' })).json()).toMatchObject({ id: 'disabled', state: 'unconfigured', message: 'Disabled' });
    expect((await app.inject({ method: 'POST', url: '/api/v2/health/research/missing' })).statusCode).toBe(404);
  });

  it('coalesces concurrent probes and does not let a superseded probe populate the cache', async () => {
    let calls = 0;
    const pending: Array<() => void> = [];
    const runtime = new SearchRuntime({
      store: openSearchStore(':memory:'),
      initialSettings: { ...defaultSettings, integrations: { ...defaultSettings.integrations, prowlarr: { url: 'http://a.test', apiKey: 'key-a', tvClientId: null, movieClientId: null } } },
      clients: () => ({
        prowlarr: {
          getIndexers: async () => [], getIndexerStatuses: async () => [], search: async () => [],
          getSystemStatus: async () => { calls++; if (calls === 1) await new Promise<void>(resolve => pending.push(resolve)); },
        },
      } as unknown as RuntimeClients),
    });
    cleanups.push(async () => { await runtime.close(); });
    const first = runtime.health();
    const second = runtime.health();
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(calls).toBe(1);
    runtime.saveSettings({ ...runtime.getSettings(), integrations: { ...runtime.getSettings().integrations, prowlarr: { ...runtime.getSettings().integrations.prowlarr, url: 'http://b.test' } } });
    pending[0]!();
    const results = await Promise.all([first, second]);
    expect(results.map(result => result.services.prowlarr.state)).toEqual(['ok', 'ok']);
    const refreshed = await runtime.health();
    expect(calls).toBe(2);
    expect(refreshed.services.prowlarr.state).toBe('ok');
    await runtime.health();
    expect(calls).toBe(2);
  });

  it('does not change provider deadlines from health failures and does not probe from Activity', async () => {
    let probes = 0;
    const store = openSearchStore(':memory:');
    const runtime = new SearchRuntime({
      store,
      initialSettings: { ...defaultSettings, integrations: { ...defaultSettings.integrations, sonarr: { url: 'http://sonarr.test', apiKey: 'secret' } } },
      clients: () => ({
        sonarr: {
          getSeries: async () => [], getEpisodes: async () => [], getQueue: async () => [],
          getSystemStatus: async () => { probes++; throw new ApiError(429, 'http://sonarr.test/api/v3/system/status', 'private body', 60); },
        },
      } as unknown as RuntimeClients),
    });
    const app = await buildTestApp(runtime);
    cleanups.push(async () => { await app.close(); await runtime.close(); });
    expect((await app.inject('/api/v2/activity')).statusCode).toBe(200);
    expect(probes).toBe(0);
    const health = await runtime.health();
    expect(health.services.sonarr).toMatchObject({ state: 'error', message: 'Request failed (HTTP 429)' });
    expect(store.getProviderDeadline('sonarr')).toBeNull();
  });

  it('clears last-known research health when a disabled connection changes', async () => {
    const store = openSearchStore(':memory:');
    cleanups.push(async () => { store.close(); });
    store.setSetting('research-mcp-servers-v1', [{ id: 'srv', name: 'Srv', url: 'http://one.test/mcp', enabled: false, modelPrefix: 'research_srv_1234_', health: { state: 'ok', checkedAt: '2026-12-20T10:00:00.000Z' } }]);
    await saveResearchServer(store, 'srv', { name: 'Srv', url: 'http://two.test/mcp', enabled: false });
    expect(listResearchHealth(store)).toEqual([{ id: 'srv', state: 'unconfigured', message: 'Disabled', checkedAt: null }]);
  });

  it('does not let a stale research check overwrite a newer saved health result', async () => {
    const server = createServer((_request, response) => { setTimeout(() => response.writeHead(401).end('denied'), 80); });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); }));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Expected fixture listener');
    const store = openSearchStore(':memory:');
    cleanups.push(async () => { store.close(); });
    store.setSetting('research-mcp-servers-v1', [{ id: 'race', name: 'Race', url: `http://127.0.0.1:${address.port}/mcp`, enabled: true, modelPrefix: 'research_race_1234_' }]);
    const pending = checkResearchServer(store, 'race');
    await new Promise(resolve => setTimeout(resolve, 20));
    const rows = store.getSetting('research-mcp-servers-v1') as Array<Record<string, unknown>>;
    store.setSetting('research-mcp-servers-v1', rows.map(row => ({ ...row, health: { state: 'ok', checkedAt: '2026-12-21T12:05:00.000Z' } })));
    expect(await pending).toMatchObject({ id: 'race', state: 'ok', checkedAt: '2026-12-21T12:05:00.000Z' });
    expect(listResearchHealth(store)).toEqual([{ id: 'race', state: 'ok', checkedAt: '2026-12-21T12:05:00.000Z' }]);
  });
});
