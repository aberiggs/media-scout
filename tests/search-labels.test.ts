import { afterEach, describe, expect, it } from 'vitest';
import { openSearchStore } from '../src/search/store';
import { SearchRuntime, recoveryStep, type SearchRuntimeOptions } from '../src/search/runtime';
import { defaultSettings, type Settings } from '../src/search/settings';
import { cleanSearchLabel } from '../src/search/label';

const runtimes: SearchRuntime[] = [];
afterEach(async () => { for (const runtime of runtimes.splice(0)) await runtime.close(); });

function setup(options: Partial<SearchRuntimeOptions> = {}) {
  const store = openSearchStore(':memory:');
  const settings = {
    ...defaultSettings,
    ai: { ...defaultSettings.ai, apiKey: 'private-model', model: 'test/label-model', baseUrl: 'https://example.test/v1' },
    integrations: { ...defaultSettings.integrations, prowlarr: { ...defaultSettings.integrations.prowlarr, url: 'http://prowlarr.test', apiKey: 'private-prowlarr' } },
  } satisfies Settings;
  const runtime = new SearchRuntime({ store, initialSettings: settings, ...options });
  runtimes.push(runtime);
  return { store, settings, runtime };
}

describe('search history labels', () => {
  it('normalizes a model-produced label without interpreting the request', () => {
    expect(cleanSearchLabel('  "Title: Blue Box S1E1"  ')).toBe('Blue Box S1E1')
    expect(cleanSearchLabel('Blue\n\nBox   S1E1')).toBe('Blue Box S1E1')
    expect(cleanSearchLabel('   ')).toBeUndefined()
    expect(cleanSearchLabel('***')).toBeUndefined()
    expect(cleanSearchLabel('千と千尋の神隠し')).toBe('千と千尋の神隠し')
    expect(cleanSearchLabel('x'.repeat(200))).toHaveLength(120)
  })

  it('does not retry after the recovery cutoff even when the cooldown expired', () => {
    expect(recoveryStep(59_000, 60_000, 58_000)).toBe('wait')
    expect(recoveryStep(58_000, 60_000, 59_000)).toBe('retry')
    expect(recoveryStep(61_000, 60_000, 59_000)).toBe('abandon')
    expect(recoveryStep(61_000, 60_000, 62_000)).toBe('abandon')
  })

  it('labels an acquisition with the configured model call and exposes it in Activity', async () => {
    const calls: Array<{ prompt: string; model: string }> = [];
    const { runtime } = setup({ labeler: async input => { calls.push({ prompt: input.prompt, model: input.model }); return 'A readable scene title'; } });
    const accepted = await runtime.startAcquisition({ prompt: 'Reference provider: stashdb; scene ID: 0000.\nTitle: A readable scene title', downloadClientId: 7, idempotencyKey: 'label-key' });
    await runtime.drain();
    expect(calls).toEqual([{ prompt: 'Reference provider: stashdb; scene ID: 0000.\nTitle: A readable scene title', model: 'test/label-model' }]);
    expect(await runtime.getSearch(accepted.searchId)).toMatchObject({ title: 'A readable scene title', source: 'acquisition' });
    expect(runtime.activity().items.find(item => item.searchId === accepted.searchId)).toMatchObject({ title: 'A readable scene title', source: 'acquisition' });
    expect(runtime.activity().unlabeled).toBe(0);
  })

  it('keeps the search usable when the label call fails', async () => {
    const { runtime } = setup({ labeler: async () => { throw new Error('label unavailable'); } });
    const accepted = await runtime.startAcquisition({ prompt: 'Find a movie', downloadClientId: 7, idempotencyKey: 'fail-key' });
    await runtime.drain();
    expect(await runtime.getSearch(accepted.searchId)).toMatchObject({ title: 'Acquisition search', source: 'acquisition' });
  })

  it('backfills only missing labels and reports the remaining count', async () => {
    const { runtime, store } = setup({ labeler: async input => `Label for ${input.prompt}` });
    store.enqueueSearch({ searchId: 'old-a', prompt: JSON.stringify({ version: 3, prompt: 'Old request A' }), now: 1, source: 'manual' });
    store.enqueueSearch({ searchId: 'old-b', prompt: JSON.stringify({ version: 3, prompt: 'Old request B' }), now: 2, source: 'manual' });
    store.enqueueSearch({ searchId: 'labeled', prompt: JSON.stringify({ version: 3, prompt: 'Already labeled', title: 'Keep me' }), now: 3, source: 'manual' });
    expect(runtime.activity().unlabeled).toBe(2);
    await expect(runtime.labelMissingSearches(10)).resolves.toEqual({ labeled: 2, remaining: 0, busy: false });
    expect(runtime.activity().items.find(item => item.searchId === 'labeled')).toMatchObject({ title: 'Keep me' });
    expect(runtime.activity().items.find(item => item.searchId === 'old-a')).toMatchObject({ title: 'Label for Old request A' });
  })

  it('keeps first title wins and scans past a persistently failing row', async () => {
    const { runtime, store } = setup({ labeler: async input => {
      if (input.prompt.includes('FAIL')) throw new Error('unusable label');
      return `Label for ${input.prompt}`;
    } });
    store.enqueueSearch({ searchId: 'older-ok', prompt: JSON.stringify({ version: 3, prompt: 'Older OK' }), now: 1, source: 'manual' });
    store.enqueueSearch({ searchId: 'newest-fails', prompt: JSON.stringify({ version: 3, prompt: 'FAIL newest' }), now: 3, source: 'manual' });
    store.enqueueSearch({ searchId: 'first-wins', prompt: JSON.stringify({ version: 3, prompt: 'Already titled' }), now: 4, source: 'manual' });
    expect(store.setSearchTitle('first-wins', 'First title')).toBe(true);
    expect(store.setSearchTitle('first-wins', 'Second title')).toBe(false);
    await expect(runtime.labelMissingSearches(1)).resolves.toEqual({ labeled: 0, remaining: 2, busy: false });
    await expect(runtime.labelMissingSearches(1)).resolves.toEqual({ labeled: 1, remaining: 1, busy: false });
    expect(runtime.activity().items.find(item => item.searchId === 'older-ok')).toMatchObject({ title: 'Label for Older OK' });
    expect(runtime.activity().items.find(item => item.searchId === 'first-wins')).toMatchObject({ title: 'First title' });
  })

  it('advances a stable cursor across rows tied on timestamp', async () => {
    const { runtime, store } = setup({ labeler: async input => {
      if (input.prompt.includes('FAIL')) throw new Error('unusable label');
      return `Label for ${input.prompt}`;
    } });
    store.enqueueSearch({ searchId: 'b-fail', prompt: JSON.stringify({ version: 3, prompt: 'FAIL tied' }), now: 10, source: 'manual' });
    store.enqueueSearch({ searchId: 'a-ok', prompt: JSON.stringify({ version: 3, prompt: 'OK tied' }), now: 10, source: 'manual' });
    await expect(runtime.labelMissingSearches(1)).resolves.toEqual({ labeled: 0, remaining: 2, busy: false });
    await expect(runtime.labelMissingSearches(1)).resolves.toEqual({ labeled: 1, remaining: 1, busy: false });
    expect(runtime.activity().items.find(item => item.searchId === 'a-ok')).toMatchObject({ title: 'Label for OK tied' });
  })

  it('waits for an in-flight label to settle before starting search work', async () => {
    let signalStarted!: () => void
    const labelStarted = new Promise<void>(resolve => { signalStarted = resolve })
    let aborted = false
    const { runtime, store } = setup({ labeler: input => new Promise((_resolve, reject) => {
      signalStarted()
      input.signal.addEventListener('abort', () => { aborted = true; reject(new Error('aborted')) }, { once: true })
    }) })
    store.enqueueSearch({ searchId: 'slow-label', prompt: JSON.stringify({ version: 3, prompt: 'Slow label' }), now: 1, source: 'manual' })
    const batch = runtime.labelMissingSearches(1)
    await labelStarted
    await (runtime as unknown as { yieldLabelsForSearch(searchId: string, signal: AbortSignal): Promise<boolean> }).yieldLabelsForSearch('slow-label', new AbortController().signal)
    expect(aborted).toBe(true)
    await batch
  })

  it('records a claimed search as interrupted when shutdown starts during the label handoff', async () => {
    let signalStarted!: () => void
    const labelStarted = new Promise<void>(resolve => { signalStarted = resolve })
    const { runtime, store } = setup({ labeler: input => new Promise((_resolve, reject) => {
      signalStarted()
      input.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
    }) })
    store.createSearch({ searchId: 'old-label', prompt: JSON.stringify({ version: 3, prompt: 'Old label' }), status: 'matched', createdAt: 1 })
    const batch = runtime.labelMissingSearches(1)
    await labelStarted
    runtime.setInternalMcpUrl('http://127.0.0.1:1/internal/mcp/prowlarr')
    const started = await runtime.startSearch({ prompt: 'Find something' })
    runtime.quiesce()
    await runtime.drain()
    expect((await runtime.getSearch(started.searchId))?.status).toBe('interrupted')
    await batch
  })

  it('retries the planner once when a preempted label caused the initial model 429', async () => {
    let calls = 0
    let signalStarted!: () => void
    const labelStarted = new Promise<void>(resolve => { signalStarted = resolve })
    const { runtime, store } = setup({
      labeler: input => input.prompt.includes('Old label')
        ? new Promise((_resolve, reject) => {
            signalStarted()
            input.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
          })
        : Promise.resolve('New search label'),
      runner: (async (options: any) => {
        calls++;
        if (calls === 1) throw Object.assign(new Error('rate limited'), { status: 429, retryAfter: 1 });
        const plan = { version: 2, planId: 'plan-1', status: 'no-match', selections: [], covered: [], gaps: [], deferred: [], scopeGaps: [] };
        await options.onFinalize(plan);
        return plan;
      }) as any,
    });
    store.createSearch({ searchId: 'old-label', prompt: JSON.stringify({ version: 3, prompt: 'Old label' }), status: 'matched', createdAt: 1 });
    const batch = runtime.labelMissingSearches(1);
    await labelStarted;
    runtime.setInternalMcpUrl('http://127.0.0.1:1/internal/mcp/prowlarr');
    const { searchId } = await runtime.startSearch({ prompt: 'Find something' });
    await runtime.drain();
    await batch;
    expect(calls).toBe(2);
    expect((await runtime.getSearch(searchId))?.status).toBe('no-match');
  })

  it('interrupts a search waiting in the 429 retry window on shutdown', async () => {
    let signalStarted!: () => void, runnerStarted!: () => void
    const labelStarted = new Promise<void>(resolve => { signalStarted = resolve })
    const retryStarted = new Promise<void>(resolve => { runnerStarted = resolve })
    const { runtime, store } = setup({
      labeler: input => input.prompt.includes('Old label')
        ? new Promise((_resolve, reject) => {
            signalStarted()
            input.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
          })
        : Promise.resolve('New search label'),
      runner: (async () => {
        runnerStarted();
        throw Object.assign(new Error('rate limited'), { status: 429, retryAfter: 30 });
      }) as any,
    });
    store.createSearch({ searchId: 'old-label', prompt: JSON.stringify({ version: 3, prompt: 'Old label' }), status: 'matched', createdAt: 1 });
    const batch = runtime.labelMissingSearches(1);
    await labelStarted;
    runtime.setInternalMcpUrl('http://127.0.0.1:1/internal/mcp/prowlarr');
    const { searchId } = await runtime.startSearch({ prompt: 'Find something' });
    await retryStarted;
    runtime.quiesce();
    await runtime.drain();
    expect((await runtime.getSearch(searchId))?.status).toBe('interrupted');
    await batch;
  })

  it('waits for the shared cooldown when another worker extends it during a retry', async () => {
    let calls = 0, first429At = 0
    const retryTimes: number[] = []
    let signalStarted!: () => void
    const labelStarted = new Promise<void>(resolve => { signalStarted = resolve })
    const { runtime, store } = setup({
      labeler: input => input.prompt.includes('Old label')
        ? new Promise((_resolve, reject) => {
            signalStarted()
            input.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
          })
        : Promise.resolve('New label'),
      runner: (async (options: any) => {
        calls++;
        if (calls === 1) { first429At = Date.now(); throw Object.assign(new Error('rate limited'), { status: 429, retryAfter: 1 }); }
        if (calls === 2) { await new Promise(resolve => setTimeout(resolve, 100)); throw Object.assign(new Error('rate limited'), { status: 429, retryAfter: 3 }); }
        retryTimes.push(Date.now());
        const plan = { version: 2, planId: `plan-${calls}`, status: 'no-match', selections: [], covered: [], gaps: [], deferred: [], scopeGaps: [] };
        await options.onFinalize(plan);
        return plan;
      }) as any,
    });
    const now = Date.now();
    store.createSearch({ searchId: 'old-label', prompt: JSON.stringify({ version: 3, prompt: 'Old label' }), status: 'matched', createdAt: now });
    store.enqueueSearch({ searchId: 'search-a', prompt: JSON.stringify({ version: 3, prompt: 'Search A' }), now: now - 2, source: 'manual' });
    store.enqueueSearch({ searchId: 'search-b', prompt: JSON.stringify({ version: 3, prompt: 'Search B' }), now: now - 1, source: 'manual' });
    const batch = runtime.labelMissingSearches(1);
    await labelStarted;
    runtime.setInternalMcpUrl('http://127.0.0.1:1/internal/mcp/prowlarr');
    await runtime.drain();
    await batch;
    expect(calls).toBeGreaterThanOrEqual(4);
    expect(retryTimes.length).toBeGreaterThanOrEqual(2);
    expect(retryTimes[0]! - first429At).toBeGreaterThanOrEqual(2500);
    expect((await runtime.getSearch('search-a'))?.status).toBe('no-match');
    expect((await runtime.getSearch('search-b'))?.status).toBe('no-match');
  }, 15_000)
  it('abandons a retry when an extension would exceed the recovery window', async () => {
    let calls = 0
    let signalStarted!: () => void
    const labelStarted = new Promise<void>(resolve => { signalStarted = resolve })
    const { runtime, store } = setup({
      retryWindowMs: 2000,
      labeler: input => input.prompt.includes('Old label')
        ? new Promise((_resolve, reject) => {
            signalStarted()
            input.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
          })
        : Promise.resolve('New label'),
      runner: (async (options: any) => {
        calls++;
        if (calls === 1) throw Object.assign(new Error('rate limited'), { status: 429, retryAfter: 1.2 });
        if (calls === 2) { await new Promise(resolve => setTimeout(resolve, 1000)); throw Object.assign(new Error('rate limited'), { status: 429, retryAfter: 1.2 }); }
        const plan = { version: 2, planId: `plan-${calls}`, status: 'no-match', selections: [], covered: [], gaps: [], deferred: [], scopeGaps: [] };
        await options.onFinalize(plan);
        return plan;
      }) as any,
    });
    const now = Date.now();
    store.createSearch({ searchId: 'old-label', prompt: JSON.stringify({ version: 3, prompt: 'Old label' }), status: 'matched', createdAt: now });
    store.enqueueSearch({ searchId: 'search-a', prompt: JSON.stringify({ version: 3, prompt: 'Search A' }), now: now - 2, source: 'manual' });
    store.enqueueSearch({ searchId: 'search-b', prompt: JSON.stringify({ version: 3, prompt: 'Search B' }), now: now - 1, source: 'manual' });
    const batch = runtime.labelMissingSearches(1);
    await labelStarted;
    runtime.setInternalMcpUrl('http://127.0.0.1:1/internal/mcp/prowlarr');
    await runtime.drain();
    await batch;
    const statuses = [(await runtime.getSearch('search-a'))?.status, (await runtime.getSearch('search-b'))?.status].sort();
    expect(statuses).toEqual(['failed', 'no-match']);
    expect(calls).toBe(3);
  }, 10_000)

  it('defers labels during an observation pass and the model cooldown', async () => {
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const { runtime } = setup({ labeler: async () => 'unused', clients: () => ({ sonarr: {
      getSeries: async () => { await gate; return [] },
      getEpisodes: async () => [],
      getQueue: async () => [],
    } }) })
    const settings = runtime.getSettings()
    runtime.saveSettings({ ...settings, integrations: { ...settings.integrations, sonarr: { url: 'http://sonarr.test', apiKey: 'sonarr-key' } } })
    const pass = runtime.poll()
    await expect(runtime.labelMissingSearches(1)).resolves.toMatchObject({ busy: true })
    release()
    await pass
    runtime.store.setProviderDeadline('model', Date.now() + 60_000)
    await expect(runtime.labelMissingSearches(1)).resolves.toMatchObject({ busy: true })
  })
})