import { afterEach, describe, expect, it } from 'vitest';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { createSearchMcpServer } from '../src/search/mcp';
import { SearchRuntime, type SearchRuntimeOptions } from '../src/search/runtime';
import { openSearchStore } from '../src/search/store';
import { defaultSettings } from '../src/search/settings';
import { physicalRelease } from '../src/search/release-observation';
import { releaseSchema } from '../src/types/prowlarr';

let client: Client | undefined;
let transport: InMemoryTransport | undefined;
let runtime: SearchRuntime | undefined;
afterEach(async () => { await client?.close(); await transport?.close(); await runtime?.close(); client = undefined; transport = undefined; runtime = undefined; });

async function connect(settings = defaultSettings, options: Partial<SearchRuntimeOptions> = {}) {
  runtime = new SearchRuntime({ ...options, store: openSearchStore(':memory:'), initialSettings: settings });
  const server = createSearchMcpServer(runtime);
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair(); transport = serverSide;
  await Promise.all([server.connect(serverSide), clientSide.start()]);
  client = new Client({ name: 'search-mcp-test', version: '1.0.0' }); await client.connect(clientSide);
  return client;
}

describe('search MCP adapter', () => {
  it('shares asynchronous search, expiry and Activity contracts with HTTP without live calls', async () => {
    const settings = structuredClone(defaultSettings);
    settings.ai.apiKey = 'synthetic'; settings.integrations.prowlarr.url = 'http://indexer.test'; settings.integrations.prowlarr.apiKey = 'synthetic';
    const mcp = await connect(settings, {
      clients: () => ({ prowlarr: { getIndexers: async () => [{ id: 1, name: 'Index', enable: true }], getIndexerStatuses: async () => [], search: async () => [], getDownloadClients: async () => [], grab: async () => { throw new Error('must not grab'); } } }),
    });
    expect((await mcp.callTool({ name: 'ma_search_v2', arguments: { prompt: 'Find Example' } })).isError).toBe(true);
  });
  it('exposes only the search-first tools, and unknown status lookup is a stored safe 404', async () => {
    const mcp = await connect();
    const tools = await mcp.listTools();
    expect(tools.tools.map(t => t.name).sort()).toEqual(['ma_activity_v2','ma_automation_poll_v2','ma_automation_status_v2','ma_search_status_v2','ma_search_v2','ma_status'].sort());
    const result = await mcp.callTool({ name: 'ma_search_status_v2', arguments: { searchId: 'missing-id' } });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).toContain('404');
  });

  it('reports readiness without making upstream calls and bounds activity inputs', async () => {
    const mcp = await connect();
    const status = await mcp.callTool({ name: 'ma_status', arguments: {} });
    expect(status.isError).not.toBe(true);
    const invalid = await mcp.callTool({ name: 'ma_activity_v2', arguments: { limit: 101, offset: 0 } });
    expect(invalid.isError).toBe(true);
  });

  it('marks search and observation polling read-only', async () => {
    const tools = (await (await connect()).listTools()).tools;
    expect(tools.find(t => t.name === 'ma_automation_poll_v2')?.annotations?.readOnlyHint).toBe(true);
    expect(tools.find(t => t.name === 'ma_search_v2')?.annotations?.readOnlyHint).toBe(true);
  });

  it('filters Activity by media/time and rejects invalid or reversed timestamps', async () => {
    const mcp = await connect(), now = Date.now();
    runtime!.store.createSearch({ searchId: 'tv', prompt: '{"prompt":"Example","context":{"kind":"tv"}}', status: 'no-match', createdAt: now });
    const result = await mcp.callTool({ name: 'ma_activity_v2', arguments: { kind: 'tv', createdAtFrom: new Date(now).toISOString(), createdAtTo: new Date(now).toISOString() } });
    expect(JSON.parse((result.content as Array<{ text: string }>)[0]!.text)).toMatchObject({ total: 1, items: [{ kind: 'tv' }] });
    for (const args of [{ kind: 'invalid' }, { createdAtFrom: 'not-a-date' }, { createdAtFrom: '2026-02-01T00:00:00Z', createdAtTo: '2026-01-01T00:00:00Z' }]) {
      expect((await mcp.callTool({ name: 'ma_activity_v2', arguments: args })).isError).toBe(true);
    }
  });

  it('filters Activity by a submitted download name or torrent info hash', async () => {
    const mcp = await connect(), now = Date.now();
    const release = releaseSchema.parse({ guid: 'mcp-guid', indexerId: 1, indexer: 'Index', title: 'Example S01E01 1080p', publishDate: '', protocol: 'torrent', infoHash: 'd'.repeat(40) });
    runtime!.store.createSearch({ searchId: 'download', prompt: JSON.stringify({ version: 3, prompt: 'Find Example' }), status: 'matched', createdAt: now, result: { version: 1, status: 'matched', candidateEvidence: [{ candidateId: 'candidate', observations: [{ title: release.title, indexer: 'Index', size: 1, seeders: 1, leechers: 0, grabs: 0, age: 1, protocol: 'torrent', indexerFlags: [] }] }], counts: { decisions: 1, searches: 1, candidates: 1 } } });
    expect(runtime!.store.createExecution({ id: 'mcp-execution', key: 'mcp-key', hash: 'mcp-hash', searchId: 'download', planId: 'download', version: 2, payload: {}, children: [{ candidateId: 'candidate', physicalKey: physicalRelease(release), state: 'submitted' }], owner: 'worker', now, leaseUntil: now + 30_000 })).toBe('created');
    const text = (result: Awaited<ReturnType<typeof mcp.callTool>>) => JSON.parse((result.content as Array<{ text: string }>)[0]!.text);
    expect(text(await mcp.callTool({ name: 'ma_activity_v2', arguments: { downloadName: 's01e01 1080p' } }))).toMatchObject({ total: 1, items: [{ searchId: 'download', downloads: [{ candidateId: 'candidate', title: 'Example S01E01 1080p', outcome: 'submitted' }] }] });
    expect(text(await mcp.callTool({ name: 'ma_activity_v2', arguments: { downloadId: 'D'.repeat(40) } }))).toMatchObject({ total: 1, items: [{ searchId: 'download' }] });
    expect((await mcp.callTool({ name: 'ma_activity_v2', arguments: { downloadId: 'not-a-hash' } })).isError).toBe(true);
  });
});
