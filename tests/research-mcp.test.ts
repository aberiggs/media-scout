import { describe, expect, it } from 'vitest';
import { assertResearchEndpointSafe, canonicalEndpoint, enabledResearchServerConfigs, safeHeaderName } from '../src/search/research-mcp';
import { deleteResearchServer, listResearchServers, reconcileResearchServerTools, saveResearchServer } from '../src/search/research-mcp';
import { openSearchStore } from '../src/search/store';

describe('research MCP endpoint safety', () => {
  it('accepts only canonical exact HTTP endpoints and rejects URL components that can redirect identity', () => {
    expect(canonicalEndpoint('http://127.0.0.1:8080/mcp')).toBe('http://127.0.0.1:8080/mcp');
    for (const value of ['http://example.test/mcp?x=1', 'http://example.test/#x', 'http://u:p@example.test/mcp', 'file:///tmp/mcp']) {
      expect(() => canonicalEndpoint(value)).toThrow();
    }
    expect(canonicalEndpoint('HTTP://example.test/mcp')).toBe('http://example.test/mcp');
  });

  it('rejects protocol and hop-by-hop custom credential headers', () => {
    expect(safeHeaderName('X-Api-Key')).toBe('X-Api-Key');
    for (const value of ['Host', 'Connection', 'Transfer-Encoding', 'Content-Length', 'Cookie', 'Authorization']) {
      expect(() => safeHeaderName(value)).toThrow();
    }
  });
  it('preserves IDs and credentials on rename/disable, clears credentials on URL change, and derives unique tool names', async () => {
    const store = openSearchStore(':memory:');
    try {
      const saved = await saveResearchServer(store, undefined, { name: 'One', url: 'http://one.test/mcp', enabled: false, credential: { mode: 'replace', header: 'X-Key', value: 'secret' } });
      const renamed = await saveResearchServer(store, saved.id, { name: 'Renamed', url: saved.url, enabled: false });
      expect(renamed).toMatchObject({ id: saved.id, name: 'Renamed', credentialConfigured: true, toolNames: [] });
      const changed = await saveResearchServer(store, saved.id, { name: 'Renamed', url: 'http://two.test/mcp', enabled: false });
      expect(changed).toMatchObject({ id: saved.id, url: 'http://two.test/mcp', credentialConfigured: false, toolNames: [] });
      expect(JSON.stringify(listResearchServers(store))).not.toContain('secret');
      expect(store.getSetting('application-settings')).toBeNull();
      expect(deleteResearchServer(store, saved.id)).toBe(true);
    } finally { store.close(); }
  });
  it('blocks metadata and link-local literal endpoints but permits local and private LAN addresses', async () => {
    await expect(assertResearchEndpointSafe('http://169.254.169.254/latest/meta-data')).rejects.toThrow('research-metadata-endpoint-denied');
    await expect(assertResearchEndpointSafe('http://[fe80::1]/mcp')).rejects.toThrow('research-metadata-endpoint-denied');
    await expect(assertResearchEndpointSafe('http://metadata.google.internal/mcp')).rejects.toThrow('research-metadata-endpoint-denied');
    await expect(assertResearchEndpointSafe('http://127.0.0.1:8080/mcp')).resolves.toBeUndefined();
    await expect(assertResearchEndpointSafe('http://192.168.1.2/mcp')).resolves.toBeUndefined();
  });
  it('reads legacy records under the existing setting key without exposing credentials or changing IDs', async () => {
    const store = openSearchStore(':memory:');
    const id = 'legacy-server-id';
    store.setSetting('research-mcp-servers-v1', [{
      id, name: 'Legacy', namespace: 'old-name', url: 'http://127.0.0.1:1234/mcp', enabled: false,
      credential: { header: 'authorization', value: 'Bearer old-secret' }, approvedTools: [],
    }]);
    try {
      expect(listResearchServers(store)).toEqual([{
        id, name: 'Legacy', url: 'http://127.0.0.1:1234/mcp', enabled: false,
        credentialConfigured: true, toolNames: [],
      }]);
      const renamed = await saveResearchServer(store, id, { name: 'Legacy renamed', url: 'http://127.0.0.1:1234/mcp', enabled: false });
      expect(renamed.id).toBe(id);
      expect(store.getSetting('research-mcp-servers-v1')).toMatchObject([{ id, credential: { value: 'Bearer old-secret' } }]);
      expect(JSON.stringify(renamed)).not.toContain('old-secret');
    } finally { store.close(); }
  });
  it('clears the cached tools when a disabled connection changes', async () => {
    const store = openSearchStore(':memory:');
    try {
      const saved = await saveResearchServer(store, undefined, { name: 'One', url: 'http://one.test/mcp', enabled: false });
      const rows = store.getSetting('research-mcp-servers-v1') as Array<Record<string, unknown>>;
      store.setSetting('research-mcp-servers-v1', rows.map(row => ({ ...row, discoveredTools: [{ name: 'old', description: '' }] })));
      const changed = await saveResearchServer(store, saved.id, { name: 'One', url: 'http://two.test/mcp', enabled: false });
      expect(changed.toolNames).toEqual([]);
      expect((store.getSetting('research-mcp-servers-v1') as Array<Record<string, unknown>>)[0]).not.toHaveProperty('discoveredTools');
    } finally { store.close(); }
  });
  it('keeps enabled servers connected even when their cached tool list is empty', () => {
    const store = openSearchStore(':memory:');
    store.setSetting('research-mcp-servers-v1', [
      { id: 'empty', name: 'Empty', url: 'http://empty.test/mcp', enabled: true, discoveredTools: [] },
      { id: 'absent', name: 'Absent', url: 'http://absent.test/mcp', enabled: true },
      { id: 'disabled', name: 'Disabled', url: 'http://disabled.test/mcp', enabled: false, discoveredTools: [{ name: 'tool', description: '' }] },
    ]);
    try {
      expect(enabledResearchServerConfigs(store).map(server => server.id)).toEqual(['empty', 'absent']);
    } finally { store.close(); }
  });
  it('refreshes the saved tool cache only for the same connection identity', () => {
    const store = openSearchStore(':memory:');
    const row = {
      id: 'server', name: 'Server', url: 'http://127.0.0.1:1234/mcp', enabled: true,
      modelPrefix: 'research_server_abcdef12_',
      discoveredTools: [{ name: 'old', description: 'Old' }],
    };
    store.setSetting('research-mcp-servers-v1', [row, { ...row, id: 'other' }]);
    try {
      reconcileResearchServerTools(store, { id: 'server', url: row.url, modelPrefix: row.modelPrefix },
        [{ name: 'new', description: 'New' }]);
      expect(listResearchServers(store).find(server => server.id === 'server')?.toolNames)
        .toEqual(['research_server_abcdef12_new']);

      reconcileResearchServerTools(store, { id: 'server', url: 'http://changed.test/mcp', modelPrefix: row.modelPrefix },
        [{ name: 'wrong', description: 'Wrong' }]);
      expect(listResearchServers(store).find(server => server.id === 'server')?.toolNames)
        .toEqual(['research_server_abcdef12_new']);
      expect(listResearchServers(store).find(server => server.id === 'other')?.toolNames)
        .toEqual(['research_server_abcdef12_old']);

      reconcileResearchServerTools(store, { id: 'server', url: row.url, modelPrefix: row.modelPrefix }, []);
      expect(listResearchServers(store).find(server => server.id === 'server')?.toolNames).toEqual([]);
    } finally { store.close(); }
  });
});
