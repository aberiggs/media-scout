import { afterEach, describe, expect, it, vi } from 'vitest';
import pino from 'pino';
import { buildApp } from '../src/daemon';
import type { Stack } from '../src/compose';
import { SearchRuntime, type RuntimeClients } from '../src/search/runtime';
import { openSearchStore } from '../src/search/store';
import { defaultSettings } from '../src/search/settings';
import { releaseSchema } from '../src/types/prowlarr';
import { physicalRelease } from '../src/search/release-observation';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { ApiError, Http } from '../src/http';
import { ProwlarrClient } from '../src/clients/prowlarr';
import { seriesListSchema } from '../src/types/sonarr';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanups.splice(0)) await close(); });
async function fixture(clientOverride?: RuntimeClients, now?: () => number) {
  let reads = 0, grabs = 0;
  const initialSettings = { ...defaultSettings, ai: { ...defaultSettings.ai, apiKey: 'private-model' }, integrations: { ...defaultSettings.integrations, prowlarr: { ...defaultSettings.integrations.prowlarr, url: 'http://indexer.test', apiKey: 'private-indexer' }, sonarr: { url: 'http://sonarr.test', apiKey: 'private-sonarr' }, radarr: { url: '', apiKey: '' } } };
  const runtime = new SearchRuntime({
    store: openSearchStore(':memory:'), initialSettings, now,
    clients: () => clientOverride ?? ({
      prowlarr: {
         getIndexers: async () => { reads++; return [{ id: 1, name: 'Index', enable: true }]; },
         getIndexerStatuses: async () => { reads++; return []; }, search: async () => { reads++; return []; },
         getDownloadClients: async () => { reads++; return [{ id: 7, name: 'TV', protocol: 'torrent', enable: true, supportsCategories: true, categories: [] }]; },
        grab: async () => { grabs++; },
      },
    } as unknown as RuntimeClients),
  });
  const stack = { runtime, config: { HTTP_HOST: '127.0.0.1', HTTP_PORT: 7877, DB_PATH: ':memory:', LOG_LEVEL: 'silent' }, logger: pino({ level: 'silent' }) } as unknown as Stack;
  const app = await buildApp(stack, { webRoot: '/nonexistent-ui' });
  cleanups.push(async () => { await app.close(); await runtime.close(); });
  return { app, runtime, reads: () => reads, grabs: () => grabs };
}
async function drainScheduled(runtime:SearchRuntime):Promise<void>{await new Promise<void>(resolve=>setImmediate(resolve));await runtime.drain();}

describe('search-first HTTP contract', () => {
  it('lists future and undated work and saves a local offset for only the observed show', async () => {
    const now = Date.parse('2026-11-24T12:00:00Z');
    let reads = 0, caughtUp = false, offline = false;
    const series = [4, 5, 6].map(id => ({ id, tvdbId: id * 10, title: `Show ${id}`, titleSlug: `show-${id}`, seriesType: 'standard' as const, monitored: true, seasons: [], alternateTitles: [] }));
    const { app, runtime } = await fixture({
      sonarr: {
        getSeries: async () => { reads++; if (offline) throw new Error('offline'); return series; },
        getEpisodes: async id => [{ id: id * 10, seriesId: id, seasonNumber: 1, episodeNumber: 1, absoluteEpisodeNumber: null,
          title: 'Episode', airDate: id === 6 ? null : '2026-11-27', airDateUtc: id === 6 ? null : '2026-11-27T12:00:00Z', monitored: true, hasFile: caughtUp }],
        getQueue: async () => [],
      },
      radarr: { getMovies: async () => [{ id: 8, tmdbId: 80, title: 'Movie 8', titleSlug: 'movie-8', year: 2026, monitored: true, hasFile: false, isAvailable: false, sizeOnDisk: null }], getQueue: async () => [] },
    }, () => now);
    const settings = runtime.getSettings();
    runtime.saveSettings({ ...settings, integrations: { ...settings.integrations, radarr: { url: 'http://radarr.test', apiKey: 'fixture-key' } } });
    const status = async () => (await app.inject({ url: '/api/v2/automation' })).json();
    await runtime.poll();
    const initial = await status();
    expect(initial.items.map((item: { status: string }) => item.status)).toEqual(['upcoming', 'upcoming', 'no-air-date', 'waiting-for-radarr']);
    const titleId = initial.items[0].titleId;
    const save = (id: string, hoursEarly: number, origin?: string) => app.inject({ method: 'PUT', url: `/api/v2/automation/airing-offsets/${id}`, payload: { hoursEarly }, ...(origin ? { headers: { origin } } : {}) });
    expect((await save(titleId, 169)).statusCode).toBe(400);
    expect((await save(titleId, 72, 'https://remote.example')).statusCode).toBe(403);
    expect((await save(initial.items[3].titleId, 72)).statusCode).toBe(404);
    expect((await save(titleId, 72)).statusCode).toBe(200);
    expect(reads).toBe(1);
    expect(runtime.activity().items).toHaveLength(0);
    expect((await status()).items).toMatchObject([
      { title: 'Show 4', status: 'missing', eligible: true, metadataAirDate: '2026-11-27T12:00:00.000Z', eligibleAt: '2026-11-24T12:00:00.000Z' },
      { title: 'Show 5', status: 'upcoming', eligible: false },
      { title: 'Show 6', status: 'no-air-date', eligible: false },
      { title: 'Movie 8', status: 'waiting-for-radarr', eligible: false },
    ]);
    caughtUp = true;
    await runtime.poll();
    expect((await status()).airingOffsets).toEqual([{ titleId, title: 'Show 4', hoursEarly: 72 }]);
    offline = true;
    await runtime.poll();
    expect((await status()).airingOffsets).toHaveLength(1);
    expect((await save(titleId, 0)).statusCode).toBe(200);
    expect((await status()).airingOffsets).toEqual([]);
  });

  it('starts a manual search from a waiting automation movie with the automation prompt style', async () => {
    const now = Date.parse('2026-11-24T12:00:00Z');
    let hasFile = false, monitored = true;
    const { app, runtime } = await fixture({
      radarr: {
        getMovies: async () => [{ id: 8, tmdbId: 80, title: 'Movie 8', titleSlug: 'movie-8', year: 2026, monitored, hasFile, isAvailable: false, sizeOnDisk: null }],
        getQueue: async () => [],
      },
    }, () => now);
    const settings = runtime.getSettings();
    runtime.saveSettings({ ...settings,
      integrations: { ...settings.integrations, radarr: { url: 'http://radarr.test', apiKey: 'private-radarr' } },
      ai: { ...settings.ai, preferences: 'Prefer 1080p; never echo private-model' },
    });
    await runtime.poll();
    const item = runtime.automationStatus().items[0]!;
    expect(item).toMatchObject({ title: 'Movie 8', status: 'waiting-for-radarr', eligible: false });
    await app.listen({ host: '127.0.0.1', port: 0 });
    runtime.store.setProviderDeadline('model', Date.now() + 60_000);
    const started = await app.inject({ method: 'POST', url: `/api/v2/automation/targets/${item.targetId}/search` });
    expect(started.statusCode, started.body).toBe(202);
    const { searchId } = started.json() as { searchId: string };
    const search = await runtime.getSearch(searchId);
    expect(search).toMatchObject({ source: 'manual', status: 'queued' });
    expect(search?.prompt).toContain('Find releases for the movie "Movie 8" (2026).');
    expect(search?.prompt).toContain('Saved automation preferences and requirements:');
    expect(search?.prompt).toContain('Prefer 1080p; never echo [redacted]');
    expect(search?.prompt).not.toContain('private-model');
    expect(runtime.activity().items[0]).toMatchObject({ source: 'manual', kind: 'movie' });
    expect(runtime.automationStatus().items[0]).toMatchObject({ status: 'waiting-for-radarr', eligible: false });
    const observed = runtime.store.getObservation('radarr')?.payload as { targets: Array<{ key: string }> } | undefined;
    expect(runtime.store.getAutomationAttempt(observed!.targets[0]!.key)).toBeNull();
    expect((await app.inject({ method: 'POST', url: `/api/v2/automation/targets/${item.targetId}/search`, headers: { origin: 'https://remote.example' } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url: '/api/v2/automation/targets/aaaaaaaaaaaaaaaaaaaaaaaa/search' })).statusCode).toBe(404);
    expect((await app.inject({ method: 'POST', url: '/api/v2/automation/targets/bad/search' })).statusCode).toBe(400);

    const legacy = runtime.store.getObservation('radarr')!;
    const legacyPayload = { ...(legacy.payload as Record<string, unknown>) };
    delete legacyPayload.sourceFingerprint;
    runtime.store.saveObservation('radarr', { observedAt: legacy.observedAt, complete: true, payload: legacyPayload });
    expect((await app.inject({ method: 'POST', url: `/api/v2/automation/targets/${item.targetId}/search` })).statusCode).toBe(202);

    hasFile = true;
    await runtime.poll();
    expect((await app.inject({ method: 'POST', url: `/api/v2/automation/targets/${item.targetId}/search` })).statusCode).toBe(404);
    hasFile = false;
    monitored = false;
    await runtime.poll();
    expect((await app.inject({ method: 'POST', url: `/api/v2/automation/targets/${item.targetId}/search` })).statusCode).toBe(404);
    monitored = true;
    await runtime.poll();
    const changed = runtime.getSettings();
    runtime.saveSettings({ ...changed, integrations: { ...changed.integrations, radarr: { ...changed.integrations.radarr, url: 'http://changed.test' } } });
    expect((await app.inject({ method: 'POST', url: `/api/v2/automation/targets/${item.targetId}/search` })).statusCode).toBe(404);
  });

  it('delays every Sonarr episode and composes with a per-show early offset', async () => {
    let now = Date.parse('2026-11-24T12:00:00Z');
    const { app, runtime } = await fixture({
      sonarr: {
        getSeries: async () => [{ id: 4, tvdbId: 40, title: 'Show 4', titleSlug: 'show-4', seriesType: 'standard' as const, monitored: true, seasons: [], alternateTitles: [] }],
        getEpisodes: async id => [{ id: 40, seriesId: id, seasonNumber: 1, episodeNumber: 1, absoluteEpisodeNumber: null,
          title: 'Episode', airDate: '2026-11-24', airDateUtc: '2026-11-24T12:00:00Z', monitored: true, hasFile: false }],
        getQueue: async () => [],
      },
    }, () => now);
    const settings = runtime.getSettings();
    runtime.saveSettings({ ...settings, monitoring: { ...settings.monitoring, airingDelayMinutes: 60 } });
    await runtime.poll();
    expect(runtime.automationStatus()).toMatchObject({ airingDelayMinutes: 60, items: [{ status: 'upcoming', eligible: false, eligibleAt: '2026-11-24T13:00:00.000Z' }] });
    now = Date.parse('2026-11-24T12:59:59Z');
    expect(runtime.automationStatus().items[0]).toMatchObject({ status: 'upcoming', eligible: false });
    now = Date.parse('2026-11-24T13:00:00Z');
    expect(runtime.automationStatus().items[0]).toMatchObject({ status: 'missing', eligible: true });
    const titleId = runtime.automationStatus().items[0]!.titleId;
    expect((await app.inject({ method: 'PUT', url: `/api/v2/automation/airing-offsets/${titleId}`, payload: { hoursEarly: 72 } })).statusCode).toBe(200);
    expect(runtime.automationStatus().items[0]).toMatchObject({ status: 'missing', eligible: true, eligibleAt: '2026-11-21T13:00:00.000Z' });
    expect(runtime.automationStatus().airingOffsets).toEqual([{ titleId, title: 'Show 4', hoursEarly: 72 }]);
  });

  it('does not start a scheduled pass before the global delay elapses', async () => {
    let now = Date.parse('2026-11-24T12:00:00Z'), calls = 0;
    const responses = createServer(async (request, response) => {
      for await (const _chunk of request) { /* consume */ }
      calls++;
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ id: `delay-pass-${calls}`, object: 'response', created_at: 1, completed_at: 1, status: 'completed', error: null, incomplete_details: null, instructions: null, model: 'fixture/model',
        output: [{ id: 'delay-final', type: 'function_call', call_id: 'delay-final', name: 'finalize_release_set', arguments: JSON.stringify({ status: 'no-match', selections: [], covered: [], gaps: ['No suitable release observed'], deferred: [], broadCoverage: 'none', scopeGaps: [] }), status: 'completed' }],
        parallel_tool_calls: false, tool_choice: 'auto', tools: [], usage: null, metadata: null, frequency_penalty: null, presence_penalty: null, temperature: null, top_p: null }));
    });
    await new Promise<void>(resolve => responses.listen(0, '127.0.0.1', resolve));
    const address = responses.address();
    if (!address || typeof address === 'string') throw new Error('Missing delay pass fixture');
    const { app, runtime } = await fixture({
      sonarr: {
        getSeries: async () => [{ id: 4, tvdbId: 40, title: 'Show 4', titleSlug: 'show-4', seriesType: 'standard' as const, monitored: true, seasons: [], alternateTitles: [] }],
        getEpisodes: async id => [{ id: 40, seriesId: id, seasonNumber: 1, episodeNumber: 1, absoluteEpisodeNumber: null,
          title: 'Episode', airDate: '2026-11-24', airDateUtc: '2026-11-24T12:00:00Z', monitored: true, hasFile: false }],
        getQueue: async () => [],
      },
    }, () => now);
    try {
      const settings = runtime.getSettings();
      runtime.saveSettings({ ...settings, ai: { ...settings.ai, baseUrl: `http://127.0.0.1:${address.port}`, model: 'fixture/model' }, monitoring: { ...settings.monitoring, enabled: true, airingDelayMinutes: 60 } });
      await app.listen({ host: '127.0.0.1', port: 0 });
      now = Date.parse('2026-11-24T12:59:59Z');
      await expect(runtime.runAutomation()).resolves.toMatchObject({ ran: false, reason: 'no-actionable-target' });
      expect(calls).toBe(0);
      expect(runtime.activity().items).toHaveLength(0);
      now = Date.parse('2026-11-24T13:00:00Z');
      await expect(runtime.runAutomation()).resolves.toMatchObject({ ran: true, reason: 'no-match' });
      expect(calls).toBe(1);
    } finally {
      await new Promise<void>((resolve, reject) => responses.close(error => error ? reject(error) : resolve()));
    }
  });

  it('accepts an idempotent acquisition without upstream calls before durable queueing', async () => {
    const { app, runtime, reads } = await fixture();
    runtime.store.setProviderDeadline('model',Date.now()+60_000);
    await app.listen({ host: '127.0.0.1', port: 0 });
    const address=app.server.address();if(!address||typeof address==='string')throw new Error('Missing daemon listener');
    const base=`http://127.0.0.1:${address.port}`;
    const payload = { prompt: 'Find the film', downloadClientId: 7 };
    const post=(key:string,body=payload)=>fetch(`${base}/api/v2/acquisitions`,{method:'POST',headers:{'content-type':'application/json','idempotency-key':key},body:JSON.stringify(body)});
    const [first,replay] = await Promise.all([
      post('intake-33'),
      post('intake-33'),
    ]);
    expect(first.status).toBe(202);
    const firstBody=await first.json() as {searchId:string;status:string;statusUrl:string},replayBody=await replay.json() as {searchId:string},searchId=firstBody.searchId;
    expect(firstBody).toMatchObject({ searchId, status: 'queued', statusUrl: `/api/v2/searches/${searchId}` });
    expect(reads()).toBe(0);
    expect(replay.status).toBe(202);
    expect(replayBody.searchId).toBe(searchId);
    expect((await post('intake-33',{...payload,prompt:'Other'})).status).toBe(409);
    expect((await fetch(`${base}/api/v2/acquisitions`,{method:'POST',headers:{'content-type':'application/json','idempotency-key':'bad'},body:JSON.stringify({...payload,extra:true})})).status).toBe(400);
    expect((await fetch(`${base}/api/v2/acquisitions`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(payload)})).status).toBe(400);
    expect((await post('bad key')).status).toBe(400);
    expect((await post('bad-client',{...payload,downloadClientId:0})).status).toBe(400);
    await runtime.drain();
    const detail=await fetch(`${base}${firstBody.statusUrl}`);
    expect(await detail.json()).toMatchObject({ source: 'acquisition', manualExecutionEligible: false, acquisition: { downloadClientId: 7 } });
  });
  it('deduplicates before requiring configuration and never turns a durable acceptance into an error',async()=>{
    const {app,runtime}=await fixture();
    runtime.store.setProviderDeadline('model',Date.now()+60_000);
    await app.listen({host:'127.0.0.1',port:0});
    const runtimeInternals=runtime as unknown as {dispatchQueued:()=>void};
    const dispatch=runtimeInternals.dispatchQueued;
    runtimeInternals.dispatchQueued=()=>{throw new Error('simulated dispatch failure');};
    const payload={prompt:'Same request',downloadClientId:7},headers={'idempotency-key':'settings-independent-key'};
    const accepted=await app.inject({method:'POST',url:'/api/v2/acquisitions',headers,payload});
    await new Promise<void>(resolve=>setImmediate(resolve));
    runtimeInternals.dispatchQueued=dispatch;
    expect(accepted.statusCode).toBe(202);
    const {searchId}=accepted.json();
    const settings=runtime.getSettings();
    runtime.saveSettings({...settings,integrations:{...settings.integrations,prowlarr:{...settings.integrations.prowlarr,url:'',apiKey:'',tvClientId:null,movieClientId:null}}});
    expect((await app.inject({method:'POST',url:'/api/v2/acquisitions',headers,payload})).json().searchId).toBe(searchId);
    expect((await app.inject({method:'POST',url:'/api/v2/acquisitions',headers,payload:{...payload,prompt:'Different'}})).statusCode).toBe(409);
  });
  it('queues a mixed socket burst in FIFO order and applies a new saved capacity without restarting',async()=>{
    let started=0,releaseFirst!:()=>void,releaseTail!:()=>void,firstTwo!:()=>void,firstThree!:()=>void,allFive!:()=>void;
    const firstGate=new Promise<void>(resolve=>{releaseFirst=resolve;}),tailGate=new Promise<void>(resolve=>{releaseTail=resolve;});
    const initialCapacityReached=new Promise<void>(resolve=>{firstTwo=resolve;});
    const firstStarted=new Promise<void>(resolve=>{firstThree=resolve;}),tailStarted=new Promise<void>(resolve=>{allFive=resolve;});
    const startedPrompts:string[]=[];
    const model=createServer(async(req,res)=>{
      const chunks:Buffer[]=[];for await(const chunk of req)chunks.push(Buffer.from(chunk));
      const body=JSON.parse(Buffer.concat(chunks).toString()) as {input:string};
      started++;startedPrompts.push(body.input);
      if(started===2)firstTwo();if(started===3)firstThree();if(started===5)allFive();
      await(started<=3?firstGate:tailGate);
      res.writeHead(200,{'content-type':'application/json'});
      res.end(JSON.stringify({id:`burst-${started}`,object:'response',created_at:1,completed_at:1,status:'completed',error:null,incomplete_details:null,instructions:null,model:'fixture/model',output:[{id:`final-${started}`,type:'function_call',call_id:`final-${started}`,name:'finalize_release_set',arguments:JSON.stringify({status:'no-match',selections:[],covered:[],gaps:['No release observed'],deferred:[],broadCoverage:'none',scopeGaps:[]}),status:'completed'}],parallel_tool_calls:false,tool_choice:'auto',tools:[],usage:null,metadata:null,frequency_penalty:null,presence_penalty:null,temperature:null,top_p:null}));
    });
    await new Promise<void>(resolve=>model.listen(0,'127.0.0.1',resolve));const modelAddress=model.address();if(!modelAddress||typeof modelAddress==='string')throw new Error('No gated model listener');
    const {app,runtime}=await fixture();
    try{
      const settings=runtime.getSettings();
      runtime.saveSettings({...settings,search:{...settings.search,concurrentSearches:2},ai:{...settings.ai,baseUrl:`http://127.0.0.1:${modelAddress.port}`}});
      await app.listen({host:'127.0.0.1',port:0});const listener=app.server.address();if(!listener||typeof listener==='string')throw new Error('No daemon listener');
      const base=`http://127.0.0.1:${listener.port}`;
      const ids:string[]=[];
      for(let i=0;i<5;i++){
        // Order HTTP acceptance, but don't release any of the search workers.
        const acquisition=i%2===1;
        const response=await fetch(`${base}/api/v2/${acquisition?'acquisitions':'searches'}`,{method:'POST',headers:{'content-type':'application/json',...(acquisition?{'idempotency-key':`burst-${i}`}:{})},body:JSON.stringify({prompt:`Burst prompt ${i}`,...(acquisition?{downloadClientId:7}:{})})});
        expect(response.status).toBe(202);
        ids.push((await response.json() as {searchId:string}).searchId);
      }
      await Promise.race([initialCapacityReached,new Promise((_,reject)=>setTimeout(()=>reject(new Error('first two workers did not start')),10_000))]);
      const queued=await Promise.all(ids.map(async id=>(await (await fetch(`${base}/api/v2/searches/${id}`)).json() as {status:string;queuePosition?:number;waitingReason?:string})));
      expect(queued.map(job=>job.status)).toEqual(['running','running','queued','queued','queued']);
      expect(queued.slice(2).map(job=>[job.queuePosition,job.waitingReason])).toEqual([[1,'capacity'],[2,'capacity'],[3,'capacity']]);
      const liveSettings=runtime.getSettings();
      expect((await fetch(`${base}/api/settings`,{method:'PUT',headers:{'content-type':'application/json'},body:JSON.stringify({...liveSettings,search:{...liveSettings.search,concurrentSearches:3}})})).status).toBe(200);
      await Promise.race([firstStarted,new Promise((_,reject)=>setTimeout(()=>reject(new Error('third worker did not start after raising capacity')),10_000))]);
      const before=await Promise.all(ids.map(async id=>(await (await fetch(`${base}/api/v2/searches/${id}`)).json() as {status:string}).status));
      expect(before.filter(status=>status==='running')).toHaveLength(3);
      expect(before.filter(status=>status==='queued')).toHaveLength(2);
      expect(before.slice(0,3)).toEqual(['running','running','running']);
      expect(before.slice(3)).toEqual(['queued','queued']);
      expect(new Set(startedPrompts)).toEqual(new Set(['Burst prompt 0','Burst prompt 1','Burst prompt 2']));
      releaseFirst();
      await Promise.race([tailStarted,new Promise((_,reject)=>setTimeout(()=>reject(new Error('queued tail did not dispatch')),10_000))]);
      expect(new Set(startedPrompts)).toEqual(new Set(ids.map((_,i)=>`Burst prompt ${i}`)));
      const duringTail=await Promise.all(ids.map(async id=>(await (await fetch(`${base}/api/v2/searches/${id}`)).json() as {status:string}).status));
      expect(duringTail.filter(status=>status==='running')).toHaveLength(2);
      expect(duringTail.filter(status=>status==='no-match')).toHaveLength(3);
      expect(duringTail.slice(0,3)).toEqual(['no-match','no-match','no-match']);
      expect(duringTail.slice(3)).toEqual(['running','running']);
      releaseTail();await runtime.drain();
    }finally{
      releaseFirst();releaseTail();await app.close();await runtime.close();await new Promise<void>(resolve=>model.close(()=>resolve()));
    }
  },30_000);
  it.each([true,false])('acquisition executes the entire selected set with dryRun=%s', async dryRun => {
    let runtimeRef:SearchRuntime|undefined,calls=0,grabs=0;
    const releases=[0,1].map(i=>releaseSchema.parse({guid:`acq-${i}`,age:1,size:100,files:null,grabs:null,indexerId:1,indexer:'Index',subGroup:null,title:`Film 2020 part ${i}`,tvdbId:null,tmdbId:null,publishDate:'',downloadUrl:null,indexerFlags:[],categories:[],magnetUrl:null,infoHash:String(i+1).repeat(40),seeders:1,leechers:0,protocol:'torrent',downloadClientId:null}));
    const model=createServer(async(req,res)=>{
      const chunks:Buffer[]=[];for await(const chunk of req)chunks.push(Buffer.from(chunk));
      const body=JSON.parse(Buffer.concat(chunks).toString()) as {tools?:Array<{name?:string}>};calls++;
      const searchId=runtimeRef!.activity().items[0]!.searchId,ids=runtimeRef!.store.listCandidates(searchId).map(x=>x.candidateId);
      const name=calls===1?(body.tools?.find(t=>t.name?.includes('prowlarr_search'))?.name??'prowlarr_search'):'finalize_release_set';
      const args=name.includes('prowlarr_search')?{query:'Film'}:{status:'matched',selections:ids.map(candidateId=>({candidateId,coverage:'The requested films',reason:'Observed in Prowlarr',uncertainty:''})),covered:['The requested films'],gaps:[],deferred:[],broadCoverage:'complete',scopeGaps:[]};
      res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({id:`acquisition-${calls}`,object:'response',created_at:1,completed_at:1,status:'completed',error:null,incomplete_details:null,instructions:null,model:'fixture/model',output:[{id:`call-${calls}`,type:'function_call',call_id:`call-${calls}`,name,arguments:JSON.stringify(args),status:'completed'}],parallel_tool_calls:false,tool_choice:'auto',tools:[],usage:null,metadata:null,frequency_penalty:null,presence_penalty:null,temperature:null,top_p:null}));
    });
    await new Promise<void>(resolve=>model.listen(0,'127.0.0.1',resolve));const address=model.address();if(!address||typeof address==='string')throw new Error('No model fixture');
    const {app,runtime}=await fixture({prowlarr:{getIndexers:async()=>[{id:1,name:'Index',enable:true}],getIndexerStatuses:async()=>[],search:async()=>releases,getDownloadClients:async()=>[{id:7,name:'TV',protocol:'torrent',enable:true,supportsCategories:true,categories:[]}],grab:async()=>{grabs++;}}});
    runtimeRef=runtime;
    try{
      runtime.saveSettings({...runtime.getSettings(),ai:{...runtime.getSettings().ai,baseUrl:`http://127.0.0.1:${address.port}`},safety:{dryRun}});
      await app.listen({host:'127.0.0.1',port:0});
      const accepted=await app.inject({method:'POST',url:'/api/v2/acquisitions',headers:{'idempotency-key':`acq-${dryRun}`},payload:{prompt:'Find two films',downloadClientId:7}});
      expect(accepted.statusCode).toBe(202);
      await drainScheduled(runtime);
      const detail=(await app.inject(accepted.json().statusUrl)).json();
      expect(detail).toMatchObject({status:'matched',manualExecutionEligible:false,acquisition:{downloadClientId:7,status:dryRun?'dry-run':'submitted'},receipts:[{children:[{outcome:dryRun?'dry-run':'submitted'},{outcome:dryRun?'dry-run':'submitted'}]}]});
      const manualPrepare=await app.inject({method:'POST',url:'/api/v2/executions/prepare',payload:{searchId:detail.searchId,planId:detail.plan.planId,version:detail.plan.version,candidateIds:detail.plan.selections.map((item:{candidateId:string})=>item.candidateId),downloadClientId:7}});
      expect(manualPrepare.statusCode).toBe(409);
      expect(grabs).toBe(dryRun?0:2);
    }finally{await app.close();await runtime.close();await new Promise<void>(resolve=>model.close(()=>resolve()));}
  });
  it.each(['submitted','no-match','disabled-client','protocol-mismatch','routing-changed','rate-limited','rate-limited-validation','rate-limited-tail'] as const)('uses the real Prowlarr HTTP adapter for acquisition outcome %s',async scenario=>{
    let runtimeRef:SearchRuntime|undefined,modelCalls=0,clientReads=0;const grabs:Array<{downloadClientId:number;guid:string}>=[];
    const release=releaseSchema.parse({guid:'real-http-grab',age:1,size:100,files:null,grabs:null,indexerId:1,indexer:'Index',subGroup:null,title:'Film 2020',tvdbId:null,tmdbId:null,publishDate:'',downloadUrl:'http://prowlarr.test/download',indexerFlags:[],categories:[],magnetUrl:null,infoHash:'e'.repeat(40),seeders:1,leechers:0,protocol:'torrent',downloadClientId:null});
    const releases=[release,{...release,guid:'real-http-grab-2',title:'Film 2021',infoHash:'f'.repeat(40)}];
    const prowlarrServer=createServer(async(req,res)=>{
      const url=new URL(req.url??'/',`http://${req.headers.host}`);
      if(req.method==='GET'&&url.pathname==='/api/v1/indexer')return res.end(JSON.stringify([{id:1,name:'Index',enable:true}]));
      if(req.method==='GET'&&url.pathname==='/api/v1/indexerstatus')return res.end('[]');
      if(req.method==='GET'&&url.pathname==='/api/v1/search')return res.end(JSON.stringify(releases));
      if(req.method==='GET'&&url.pathname==='/api/v1/downloadclient'){
        clientReads++;
        if(scenario==='rate-limited'||(scenario==='rate-limited-validation'&&clientReads===2)||(scenario==='rate-limited-tail'&&grabs.length)){
          res.writeHead(429,{'retry-after':'37'});return res.end('{"error":"PRIVATE-UPSTREAM-CANARY"}');
        }
        return res.end(JSON.stringify([{id:7,name:'Selected',enable:scenario!=='disabled-client'&&!(scenario==='routing-changed'&&grabs.length),protocol:scenario==='protocol-mismatch'?'usenet':'torrent',supportsCategories:true,categories:[]}]));
      }
      if(req.method==='POST'&&url.pathname==='/api/v1/search'){
        const chunks:Buffer[]=[];for await(const chunk of req)chunks.push(Buffer.from(chunk));
        grabs.push(JSON.parse(Buffer.concat(chunks).toString()));res.writeHead(200,{'content-type':'application/json'});return res.end('{}');
      }
      res.writeHead(404);res.end();
    });
    await new Promise<void>(resolve=>prowlarrServer.listen(0,'127.0.0.1',resolve));const pAddress=prowlarrServer.address();if(!pAddress||typeof pAddress==='string')throw new Error('No Prowlarr HTTP fixture');
    const model=createServer(async(req,res)=>{
      for await(const _chunk of req) { /* consume */ }modelCalls++;
      const searchId=runtimeRef!.activity().items[0]!.searchId,candidates=runtimeRef!.store.listCandidates(searchId).map(item=>item.candidateId);
      const name=modelCalls===1?'prowlarr_search':'finalize_release_set';
      const args=name==='prowlarr_search'?{query:'Film'}:scenario==='no-match'?{status:'no-match',selections:[],covered:[],gaps:['No suitable release'],deferred:[],broadCoverage:'none',scopeGaps:[]}:{status:'matched',selections:candidates.map(candidateId=>({candidateId,coverage:'The films',reason:'Observed release',uncertainty:''})),covered:['The films'],gaps:[],deferred:[],broadCoverage:'complete',scopeGaps:[]};
      res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({id:`http-${modelCalls}`,object:'response',created_at:1,completed_at:1,status:'completed',error:null,incomplete_details:null,instructions:null,model:'fixture/model',output:[{id:`call-${modelCalls}`,type:'function_call',call_id:`call-${modelCalls}`,name,arguments:JSON.stringify(args),status:'completed'}],parallel_tool_calls:false,tool_choice:'auto',tools:[],usage:null,metadata:null,frequency_penalty:null,presence_penalty:null,temperature:null,top_p:null}));
    });
    await new Promise<void>(resolve=>model.listen(0,'127.0.0.1',resolve));const mAddress=model.address();if(!mAddress||typeof mAddress==='string')throw new Error('No model fixture');
    const adapter=new ProwlarrClient(new Http({baseUrl:`http://127.0.0.1:${pAddress.port}`,apiKey:'fixture-key'}));
    const now=Date.now();
    const {app,runtime}=await fixture({prowlarr:adapter as unknown as RuntimeClients['prowlarr']},()=>now);runtimeRef=runtime;
    try{
      runtime.saveSettings({...runtime.getSettings(),ai:{...runtime.getSettings().ai,baseUrl:`http://127.0.0.1:${mAddress.port}`},safety:{dryRun:false}});
      await app.listen({host:'127.0.0.1',port:0});
      const response=await app.inject({method:'POST',url:'/api/v2/acquisitions',headers:{'idempotency-key':`real-${scenario}`},payload:{prompt:'Find Film',downloadClientId:7}});
      expect(response.statusCode).toBe(202);await drainScheduled(runtime);
      const detail=await runtime.getSearch(response.json().searchId);
      if(scenario==='rate-limited'||scenario==='rate-limited-validation'||scenario==='rate-limited-tail'){
        if(scenario!=='rate-limited-tail'){
          expect(detail).toMatchObject({status:'matched',acquisition:{status:'not-attempted',code:'prowlarr-rate-limited'},receipts:[]});
          expect(grabs).toHaveLength(0);
        }else{
          expect(detail).toMatchObject({status:'matched',acquisition:{status:'partial'},receipts:[{children:[
            {outcome:'submitted'}, {outcome:'not-attempted',message:expect.stringMatching(/Prowlarr rate-limited/)}
          ]}]});
          expect(grabs).toEqual([{indexerId:1,downloadClientId:7,guid:release.guid}]);
        }
        expect(JSON.stringify(detail)).not.toContain('PRIVATE-UPSTREAM-CANARY');
        const next=await app.inject({method:'POST',url:'/api/v2/acquisitions',headers:{'idempotency-key':'queued-during-prowlarr-cooldown'},payload:{prompt:'Find another film',downloadClientId:7}});
        expect(next.statusCode).toBe(202);
        await drainScheduled(runtime);
        expect((await app.inject(next.json().statusUrl)).json()).toMatchObject({status:'queued',waitingReason:'provider-cooldown',retryAt:new Date(now+37_000).toISOString()});
        expect(modelCalls).toBe(2);
      }else if(scenario==='no-match'){
        expect(detail).toMatchObject({status:'no-match',acquisition:{status:'not-attempted'}});
        expect(grabs).toHaveLength(0);
      }else if(scenario==='disabled-client'||scenario==='protocol-mismatch'){
        expect(detail).toMatchObject({status:'matched',acquisition:{status:'not-attempted',code:scenario==='disabled-client'?'download-client-unavailable':'download-client-protocol-mismatch'}});
        expect(grabs).toHaveLength(0);
      }else if(scenario==='routing-changed'){
        expect(detail).toMatchObject({status:'matched',acquisition:{status:'partial'},receipts:[{children:[{outcome:'submitted'},{outcome:'not-attempted'}]}]});
        expect(grabs).toEqual([{indexerId:1,downloadClientId:7,guid:release.guid}]);
      }else{
        expect(detail).toMatchObject({status:'matched',acquisition:{status:'submitted'},receipts:[{children:[{outcome:'submitted'},{outcome:'submitted'}]}]});
        expect(grabs).toEqual(releases.map(item=>({indexerId:1,downloadClientId:7,guid:item.guid})));
      }
    }finally{
      await app.close();await runtime.close();
      await Promise.all([new Promise<void>(resolve=>model.close(()=>resolve())),new Promise<void>(resolve=>prowlarrServer.close(()=>resolve()))]);
    }
  });
  it.each(['dry-run','prowlarr-source'] as const)('stops an accepted acquisition before research when %s changes while queued', async change=>{
    let now=Date.now();const {app,runtime,reads}=await fixture(undefined,()=>now);
    runtime.store.setProviderDeadline('model',now+100);
    await app.listen({host:'127.0.0.1',port:0});
    const accepted=await app.inject({method:'POST',url:'/api/v2/acquisitions',headers:{'idempotency-key':'queued-settings-change'},payload:{prompt:'Find a title',downloadClientId:7}});
    expect(accepted.statusCode).toBe(202);
    if(change==='dry-run')runtime.saveSettings({...runtime.getSettings(),safety:{dryRun:false}});
    else {
      const current=runtime.getSettings();
      runtime.saveSettings({...current,integrations:{...current.integrations,prowlarr:{...current.integrations.prowlarr,url:'http://changed-indexer.test',apiKey:'changed-key'}}});
    }
    now+=101;
    runtime.setInternalMcpUrl('http://127.0.0.1:1/internal/mcp/prowlarr');
    await runtime.drain();
    const detail=(await app.inject(accepted.json().statusUrl)).json();
    expect(detail).toMatchObject({status:'failed',acquisition:{status:'not-attempted',code:change==='dry-run'?'safety-changed':'source-changed'}});
    expect(reads()).toBe(0);
  });
  it('dispatches unclaimed acquisitions but does not replay started acquisitions after a listener restart',async()=>{
    const directory=mkdtempSync(join(tmpdir(),'acquisition-restart-')),path=join(directory,'state.sqlite');
    let modelCalls=0;
    const model=createServer(async(req,res)=>{
      for await(const _chunk of req) { /* consume */ }modelCalls++;
      res.writeHead(200,{'content-type':'application/json'});
      res.end(JSON.stringify({id:'restart-no-match',object:'response',created_at:1,completed_at:1,status:'completed',error:null,incomplete_details:null,instructions:null,model:'fixture/model',output:[{id:'restart-finalize',type:'function_call',call_id:'restart-finalize',name:'finalize_release_set',arguments:JSON.stringify({status:'no-match',selections:[],covered:[],gaps:['No suitable release observed'],deferred:[],broadCoverage:'none',scopeGaps:[]}),status:'completed'}],parallel_tool_calls:false,tool_choice:'auto',tools:[],usage:null,metadata:null,frequency_penalty:null,presence_penalty:null,temperature:null,top_p:null}));
    });
    await new Promise<void>(resolve=>model.listen(0,'127.0.0.1',resolve));const modelAddress=model.address();if(!modelAddress||typeof modelAddress==='string')throw new Error('No restart model fixture');
    const settings={...defaultSettings,ai:{...defaultSettings.ai,apiKey:'fixture-model',baseUrl:`http://127.0.0.1:${modelAddress.port}`},integrations:{...defaultSettings.integrations,prowlarr:{...defaultSettings.integrations.prowlarr,url:'http://indexer.test',apiKey:'fixture-indexer'}}};
    const sourceFingerprint=createHash('sha256').update(`prowlarr\0${settings.integrations.prowlarr.url}\0${settings.integrations.prowlarr.apiKey}`).digest('hex');
    const seeded=openSearchStore(path);
    const now=Date.now(),startedAt=now-60_000;
    const seedRequest=(key:string,prompt:string,at:number)=>seeded.acceptAcquisition({key,hash:createHash('sha256').update(JSON.stringify({prompt,downloadClientId:7})).digest('hex'),now:at,snapshot:()=>({prompt,clientId:7,sourceFingerprint,dryRun:true})});
    const matched=seedRequest('before-journal','Matched before crash',startedAt);
    expect(seeded.claimNextSearch('worker',startedAt,5_000)?.searchId).toBe(matched.searchId);
    expect(seeded.finishOwnedSearch(matched.searchId,'worker','matched',{version:1},startedAt+1,true)).toBe(true);
    const sending=seedRequest('sending','Sending before crash',startedAt+2);
    expect(seeded.claimNextSearch('worker-2',startedAt+3,5_000)?.searchId).toBe(sending.searchId);
    expect(seeded.finishOwnedSearch(sending.searchId,'worker-2','matched',{version:1},startedAt+4,true)).toBe(true);
    expect(seeded.createExecution({id:'sending-execution',key:`!acquisition:${sending.searchId}`,hash:'execution',searchId:sending.searchId,planId:'plan',version:2,payload:{dryRun:false},children:[{candidateId:'release',physicalKey:'release',state:'prepared'}],owner:'sender',now:startedAt+5,leaseUntil:startedAt+5_000})).toBe('created');
    expect(seeded.updateExecutionChild('sending-execution','sender',startedAt+6,0,'sending')).toBe(true);
    const accepted=seedRequest('survives-restart','Search after restart',now);
    expect(seeded.getSearch(accepted.searchId)?.status).toBe('queued');
    seeded.setSetting('application-settings',settings);seeded.close();
    let grabs=0;
    const runtime=new SearchRuntime({databasePath:path,clients:()=>({prowlarr:{getIndexers:async()=>[],getIndexerStatuses:async()=>[],search:async()=>[],getDownloadClients:async()=>[],grab:async()=>{grabs++;}}}),initialSettings:settings});
    const stack={runtime,config:{HTTP_HOST:'127.0.0.1',HTTP_PORT:7877,DB_PATH:path,LOG_LEVEL:'silent'},logger:pino({level:'silent'})} as unknown as Stack;
    const app=await buildApp(stack,{webRoot:'/nonexistent-ui'});
    try{
      const base=await app.listen({host:'127.0.0.1',port:0});
      const replay=async(key:string,prompt:string)=>{
        const response=await fetch(`${base}/api/v2/acquisitions`,{method:'POST',headers:{'content-type':'application/json','idempotency-key':key},body:JSON.stringify({prompt,downloadClientId:7})});
        expect(response.status).toBe(202);
        return response.json();
      };
      expect(await replay('before-journal','Matched before crash')).toMatchObject({searchId:matched.searchId});
      expect(await replay('sending','Sending before crash')).toMatchObject({searchId:sending.searchId});
      await drainScheduled(runtime);
      expect(modelCalls).toBe(1);
      expect(await runtime.getSearch(accepted.searchId)).toMatchObject({status:'no-match',acquisition:{status:'not-attempted'},receipts:[]});
      expect(await runtime.getSearch(matched.searchId)).toMatchObject({acquisition:{status:'interrupted'},receipts:[]});
      expect(await runtime.getSearch(sending.searchId)).toMatchObject({acquisition:{status:'uncertain'},receipts:[{outcome:'uncertain',children:[{outcome:'uncertain'}]}]});
      expect(grabs).toBe(0);
    }finally{
      await app.close();await runtime.close();await new Promise<void>(resolve=>model.close(()=>resolve()));rmSync(directory,{recursive:true,force:true});
    }
  },15_000);
  it('bounds activity prompt previews without losing tail search or detail', async () => {
    const { app, runtime } = await fixture();
    const prefix = `${'x'.repeat(238)}🧪`;
    const long = `${prefix}\nDistinctive-tail`;
    const now = Date.now();
    runtime.store.createSearch({ searchId: 'long', prompt: JSON.stringify({ version: 3, prompt: long, kind: 'tv' }), status: 'no-match', createdAt: now });
    runtime.store.setSetting('search-source:long', 'automation');
    runtime.store.createSearch({ searchId: 'short', prompt: JSON.stringify({ version: 1, request: { prompt: 'Short legacy title' } }), status: 'no-match', createdAt: now - 1 });
    const response = await app.inject({ method: 'GET', url: '/api/v2/activity?q=distinctive-tail&source=automation&kind=tv' });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ total: 1, items: [{ searchId: 'long', prompt: `${prefix}…` }] });
    const page = await app.inject({ method: 'GET', url: '/api/v2/activity?limit=1&offset=1' });
    expect(page.json()).toMatchObject({ total: 2, items: [{ searchId: 'short', prompt: 'Short legacy title' }] });
    const detail = await app.inject({ method: 'GET', url: '/api/v2/searches/long' });
    expect(detail.statusCode).toBe(200);
    expect(detail.json().prompt).toBe(long);
  });
  it('correlates Activity with submitted downloads by release name or torrent info hash', async () => {
    const { app, runtime } = await fixture(), now = Date.now();
    const release = releaseSchema.parse({ guid: 'download-guid', indexerId: 1, indexer: 'Index', title: 'Show 4 S01E01 1080p WEB-DL', publishDate: '', protocol: 'torrent', infoHash: 'a'.repeat(40) });
    const rejected = { ...release, guid: 'rejected-guid', title: 'Show 4 S01E01 2160p WEB-DL', infoHash: 'b'.repeat(40) };
    const evidence = (candidateId: string, title: string) => ({ candidateId, observations: [{ title, indexer: 'Index', size: 1, seeders: 1, leechers: 0, grabs: 0, age: 1, protocol: 'torrent', indexerFlags: [] }] });
    runtime.store.createSearch({ searchId: 'download-match', prompt: JSON.stringify({ version: 3, prompt: 'Find Show 4 season 1' }), status: 'matched', createdAt: now, result: { version: 1, status: 'matched', candidateEvidence: [evidence('candidate-a', release.title), evidence('candidate-b', rejected.title)], counts: { decisions: 1, searches: 1, candidates: 2 } } });
    runtime.store.setSetting('search-source:download-match', 'automation');
    expect(runtime.store.createExecution({ id: 'download-execution', key: 'download-key', hash: 'download-hash', searchId: 'download-match', planId: 'download-match', version: 2, payload: {}, children: [{ candidateId: 'candidate-a', physicalKey: physicalRelease(release), state: 'submitted' }, { candidateId: 'candidate-b', physicalKey: physicalRelease(rejected), state: 'rejected' }], owner: 'worker', now, leaseUntil: now + 30_000 })).toBe('created');
    expect(runtime.store.finishExecution('download-execution', 'worker', now, 'partial', null)).toBe(true);
    const byName = await app.inject('/api/v2/activity?downloadName=show%204%20s01e01%201080p');
    expect(byName.statusCode).toBe(200);
    expect(byName.json()).toMatchObject({ total: 1, items: [{ searchId: 'download-match', prompt: 'Find Show 4 season 1', downloads: [{ executionId: 'download-execution', candidateId: 'candidate-a', title: 'Show 4 S01E01 1080p WEB-DL', outcome: 'submitted' }] }] });
    expect((await app.inject('/api/v2/activity?downloadName=Show%204%20S01E01%201080p%20WEB-DL%20copy')).json()).toMatchObject({ total: 1, items: [{ searchId: 'download-match' }] });
    expect((await app.inject(`/api/v2/activity?downloadId=${'A'.repeat(40)}`)).json()).toMatchObject({ total: 1, items: [{ searchId: 'download-match' }] });
    expect((await app.inject(`/api/v2/activity?downloadId=${'a'.repeat(40)}`)).json()).toMatchObject({ total: 1, items: [{ searchId: 'download-match' }] });
    expect((await app.inject(`/api/v2/activity?downloadId=${'b'.repeat(40)}`)).json()).toMatchObject({ total: 0, items: [] });
    expect((await app.inject('/api/v2/activity?downloadName=2160p')).json()).toMatchObject({ total: 0, items: [] });
    expect((await app.inject('/api/v2/activity?downloadName=1080p&status=no-match')).json()).toMatchObject({ total: 0, items: [] });
    expect((await app.inject('/api/v2/activity?downloadId=not-an-info-hash')).statusCode).toBe(400);
    expect((await app.inject('/api/v2/activity?downloadId=')).statusCode).toBe(400);
    expect((await app.inject('/api/v2/activity?downloadName=')).statusCode).toBe(400);
    expect((await app.inject('/api/v2/activity?downloadName=%20')).statusCode).toBe(400);
    expect((await app.inject('/api/v2/searches/download-match')).json()).toMatchObject({ prompt: 'Find Show 4 season 1', receipts: [{ children: [{ candidateId: 'candidate-a', outcome: 'submitted' }, { candidateId: 'candidate-b', outcome: 'rejected' }] }] });
  });
  it('prefers the grabbed release title on new executions over candidate evidence', async () => {
    const { app, runtime } = await fixture(), now = Date.now();
    runtime.store.createSearch({ searchId: 'grabbed-title', prompt: JSON.stringify({ version: 3, prompt: 'Find the film' }), status: 'matched', createdAt: now, result: { version: 1, status: 'matched', candidateEvidence: [{ candidateId: 'candidate', observations: [{ title: 'Indexer listing title', indexer: 'Index', size: 1, seeders: 1, leechers: 0, grabs: 0, age: 1, protocol: 'torrent', indexerFlags: [] }] }], counts: { decisions: 1, searches: 1, candidates: 1 } } });
    expect(runtime.store.createExecution({ id: 'grabbed-execution', key: 'grabbed-key', hash: 'grabbed-hash', searchId: 'grabbed-title', planId: 'grabbed-title', version: 2, payload: {}, children: [{ candidateId: 'candidate', physicalKey: 'physical', title: 'Grabbed release name', state: 'submitted' }], owner: 'worker', now, leaseUntil: now + 30_000 })).toBe('created');
    expect((await app.inject('/api/v2/activity?downloadName=grabbed%20release')).json()).toMatchObject({ total: 1, items: [{ searchId: 'grabbed-title', downloads: [{ title: 'Grabbed release name', outcome: 'submitted' }] }] });
    expect((await app.inject('/api/v2/activity?downloadName=indexer%20listing')).json()).toMatchObject({ total: 0, items: [] });
  });
  it('does not let a blank stored release title match every download name', async () => {
    const { app, runtime } = await fixture(), now = Date.now(), hash = 'c'.repeat(40);
    const release = releaseSchema.parse({ guid: 'blank-guid', indexerId: 1, indexer: 'Index', title: '   ', publishDate: '', protocol: 'torrent', infoHash: hash });
    runtime.store.createSearch({ searchId: 'blank-title', prompt: JSON.stringify({ version: 3, prompt: 'Find the film' }), status: 'matched', createdAt: now, result: { version: 1, status: 'matched', candidateEvidence: [{ candidateId: 'candidate', observations: [{ title: '   ', indexer: 'Index', size: 1, seeders: 1, leechers: 0, grabs: 0, age: 1, protocol: 'torrent', indexerFlags: [] }] }], counts: { decisions: 1, searches: 1, candidates: 1 } } });
    expect(runtime.store.createExecution({ id: 'blank-execution', key: 'blank-key', hash: 'blank-hash', searchId: 'blank-title', planId: 'blank-title', version: 2, payload: {}, children: [{ candidateId: 'candidate', physicalKey: physicalRelease(release), state: 'submitted' }], owner: 'worker', now, leaseUntil: now + 30_000 })).toBe('created');
    expect((await app.inject('/api/v2/activity?downloadName=unrelated-torrent')).json()).toMatchObject({ total: 0, items: [] });
    const byHash = (await app.inject(`/api/v2/activity?downloadId=${hash}`)).json();
    expect(byHash).toMatchObject({ total: 1, items: [{ searchId: 'blank-title', downloads: [{ candidateId: 'candidate', outcome: 'submitted' }] }] });
    expect(byHash.items[0].downloads[0]).not.toHaveProperty('title');
  });
  it('redacts a known info hash from projected download titles', async () => {
    const { app, runtime } = await fixture(), now = Date.now(), hash = 'd'.repeat(40), leaked = `Show_${hash.toUpperCase()}.1080p`;
    const release = releaseSchema.parse({ guid: 'redaction-guid', indexerId: 1, indexer: 'Index', title: leaked, publishDate: '', protocol: 'torrent', infoHash: hash });
    runtime.store.createSearch({ searchId: 'redaction', prompt: JSON.stringify({ version: 3, prompt: 'Find the show' }), status: 'matched', createdAt: now, result: { version: 1, status: 'matched', candidateEvidence: [{ candidateId: 'candidate', observations: [{ title: leaked, indexer: 'Index', size: 1, seeders: 1, leechers: 0, grabs: 0, age: 1, protocol: 'torrent', indexerFlags: [] }] }], counts: { decisions: 1, searches: 1, candidates: 1 } } });
    expect(runtime.store.createExecution({ id: 'redaction-execution', key: 'redaction-key', hash: 'redaction-hash', searchId: 'redaction', planId: 'redaction', version: 2, payload: {}, children: [{ candidateId: 'candidate', physicalKey: physicalRelease(release), title: leaked, state: 'submitted' }], owner: 'worker', now, leaseUntil: now + 30_000 })).toBe('created');
    const response = await app.inject('/api/v2/activity');
    expect(response.body.toLowerCase()).not.toContain(hash);
    expect(response.body).not.toContain(hash.toUpperCase());
    expect(response.json().items[0].downloads[0].title).toBe('Show_[private identifier].1080p');
    expect((await app.inject(`/api/v2/activity?downloadName=${encodeURIComponent(leaked)}`)).json()).toMatchObject({ total: 1, items: [{ searchId: 'redaction' }] });
    expect((await app.inject('/api/v2/activity?downloadName=identifier')).json()).toMatchObject({ total: 0, items: [] });
  });
  it('does not treat redaction placeholders as searchable title text', async () => {
    const { app, runtime } = await fixture(), now = Date.now(), hash = 'a'.repeat(40);
    runtime.store.createSearch({ searchId: 'placeholder-only', prompt: JSON.stringify({ version: 3, prompt: 'Find placeholder' }), status: 'matched', createdAt: now, result: { version: 1, status: 'matched', counts: { decisions: 1, searches: 1, candidates: 1 } } });
    expect(runtime.store.createExecution({ id: 'placeholder-execution', key: 'placeholder-key', hash: 'placeholder-hash', searchId: 'placeholder-only', planId: 'placeholder-only', version: 2, payload: {}, children: [{ candidateId: 'candidate', physicalKey: 'physical', title: '[private identifier]', state: 'submitted' }], owner: 'worker', now, leaseUntil: now + 30_000 })).toBe('created');
    expect((await app.inject('/api/v2/activity?downloadName=identifier')).json()).toMatchObject({ total: 0, items: [] });
    expect((await app.inject(`/api/v2/activity?downloadName=${encodeURIComponent(`Show_${hash}.1080p`)}`)).json()).toMatchObject({ total: 0, items: [] });
  });
  it('projects only sending, submitted, and uncertain children as downloads', async () => {
    const { app, runtime } = await fixture(), now = Date.now();
    const states = ['prepared', 'sending', 'submitted', 'rejected', 'uncertain', 'not-attempted', 'dry-run'] as const;
    runtime.store.createSearch({ searchId: 'states', prompt: JSON.stringify({ version: 3, prompt: 'Find states' }), status: 'matched', createdAt: now, result: { version: 1, status: 'matched', counts: { decisions: 1, searches: 1, candidates: states.length } } });
    expect(runtime.store.createExecution({ id: 'states-execution', key: 'states-key', hash: 'states-hash', searchId: 'states', planId: 'states', version: 2, payload: {}, children: states.map(state => ({ candidateId: `candidate-${state}`, physicalKey: `physical-${state}`, title: `Title ${state}`, state })), owner: 'worker', now, leaseUntil: now + 30_000 })).toBe('created');
    const downloads = (await app.inject('/api/v2/activity')).json().items[0].downloads as Array<{ outcome: string }>;
    expect(downloads.map(download => download.outcome).sort()).toEqual(['sending', 'submitted', 'uncertain']);
    for (const state of ['prepared', 'rejected', 'not-attempted', 'dry-run']) {
      expect((await app.inject(`/api/v2/activity?downloadName=${encodeURIComponent(`Title ${state}`)}`)).json()).toMatchObject({ total: 0, items: [] });
    }
  });
  it('redacts long legacy hex runs even without an execution title', async () => {
    const { app, runtime } = await fixture(), now = Date.now(), hash = 'b'.repeat(64), legacyTitle = `Show_${hash}Extended`;
    const release = releaseSchema.parse({ guid: 'legacy-long-guid', indexerId: 1, indexer: 'Index', title: legacyTitle, publishDate: '', protocol: 'torrent', infoHash: hash });
    runtime.store.createSearch({ searchId: 'legacy-long', prompt: JSON.stringify({ version: 3, prompt: 'Find legacy' }), status: 'matched', createdAt: now, result: { version: 1, status: 'matched', candidateEvidence: [{ candidateId: 'candidate', observations: [{ title: legacyTitle, indexer: 'Index', size: 1, seeders: 1, leechers: 0, grabs: 0, age: 1, protocol: 'torrent', indexerFlags: [] }] }], counts: { decisions: 1, searches: 1, candidates: 1 } } });
    expect(runtime.store.createExecution({ id: 'legacy-long-execution', key: 'legacy-long-key', hash: 'legacy-long-hash', searchId: 'legacy-long', planId: 'legacy-long', version: 2, payload: {}, children: [{ candidateId: 'candidate', physicalKey: physicalRelease(release), state: 'submitted' }], owner: 'worker', now, leaseUntil: now + 30_000 })).toBe('created');
    const response = await app.inject(`/api/v2/activity?downloadId=${hash}`);
    expect(response.statusCode).toBe(200);
    expect(response.body).not.toContain(hash);
    const downloads = response.json().items[0].downloads as Array<{ title?: string }>;
    expect(downloads[0]?.title).toContain('[private identifier]');
    expect(downloads[0]?.title).not.toContain(hash);
  });
  it.each([
    'Show [redacted]/download/123?apikey=private-passkey',
    'Show [redacted]download/123?apikey=private-passkey',
    'Show [private link] Show&tr=https%3A%2F%2Ftracker.invalid%2Fannounce%3Fpasskey%3Dprivate-passkey',
    'Show [private link] Show&ws=https%3A%2F%2Fwebseed.invalid%2Ffile%3Ftoken%3Dprivate-passkey',
  ])('omits unsafe legacy Activity titles while keeping hash correlation (%s)', async unsafeTitle => {
    const { app, runtime } = await fixture(), now = Date.now(), hash = '8'.repeat(40);
    const release = releaseSchema.parse({ guid: 'legacy-unsafe-guid', indexerId: 1, indexer: 'Index', title: 'Show', publishDate: '', protocol: 'torrent', infoHash: hash });
    runtime.store.createSearch({ searchId: 'legacy-unsafe', prompt: JSON.stringify({ version: 3, prompt: 'Find legacy unsafe' }), status: 'matched', createdAt: now, result: { version: 1, status: 'matched', candidateEvidence: [{ candidateId: 'candidate', observations: [{ title: unsafeTitle, indexer: 'Index', size: 1, seeders: 1, leechers: 0, grabs: 0, age: 1, protocol: 'torrent', indexerFlags: [] }] }], counts: { decisions: 1, searches: 1, candidates: 1 } } });
    expect(runtime.store.createExecution({ id: 'legacy-unsafe-execution', key: 'legacy-unsafe-key', hash: 'legacy-unsafe-hash', searchId: 'legacy-unsafe', planId: 'legacy-unsafe', version: 2, payload: {}, children: [{ candidateId: 'candidate', physicalKey: physicalRelease(release), state: 'submitted' }], owner: 'worker', now, leaseUntil: now + 30_000 })).toBe('created');
    const response = await app.inject(`/api/v2/activity?downloadId=${hash}`);
    expect(response.statusCode).toBe(200);
    expect(response.body).not.toContain('private-passkey');
    const downloads = response.json().items[0].downloads as Array<{ title?: string }>;
    expect(downloads[0]).not.toHaveProperty('title');
    expect((await app.inject('/api/v2/activity?downloadName=Show')).json()).toMatchObject({ total: 0, items: [] });
  });
  it('keeps research MCP credentials out of API reads and stores disabled connections without probing', async () => {
    const store = openSearchStore(':memory:');
    const runtime = new SearchRuntime({ store });
    const stack = { runtime, config: {}, logger: pino({ level: 'silent' }) } as unknown as Stack;
    const app = await buildApp(stack, { webRoot: '/nonexistent-ui' });
    cleanups.push(async () => { await app.close(); await runtime.close(); });
    const created = await app.inject({ method: 'POST', url: '/api/research-mcp', payload: { name: 'Local', url: 'http://127.0.0.1:4141/mcp', enabled: false, credential: { mode: 'replace', header: 'X-Key', value: 'never-echo-this' } } });
    expect(created.statusCode).toBe(201);
    expect(created.body).not.toContain('never-echo-this');
    const read = await app.inject({ method: 'GET', url: '/api/research-mcp' });
    expect(read.json()).toMatchObject({ servers: [{ id: created.json().id, name: 'Local', url: 'http://127.0.0.1:4141/mcp', enabled: false, credentialConfigured: true, toolNames: [] }] });
    expect(read.body).not.toContain('never-echo-this');
  });

  it('keeps scheduled automation disabled until explicitly activated', async () => {
    const { runtime, reads } = await fixture();
    await expect(runtime.runAutomation()).resolves.toMatchObject({ ran: false, reason: 'automation-disabled' });
    expect(reads()).toBe(0);
  });
  it('does not apply saved automation preferences to an explicit manual search', async () => {
    const { app, runtime } = await fixture();
    await app.listen({ host: '127.0.0.1', port: 0 });
    runtime.saveSettings({ ...runtime.getSettings(), ai: { ...runtime.getSettings().ai, preferences: 'automation-only-note' } });
    runtime.store.setProviderDeadline('model', Date.now() + 60_000);
    const started = await runtime.startSearch({ prompt: 'Manual preference scope\nPrefer HEVC; omit private-sonarr' });
    const status = await runtime.getSearch(started.searchId);
    expect(status?.prompt).toBe('Manual preference scope\nPrefer HEVC; omit [redacted]');
    expect(status).not.toHaveProperty('normalizedRequest');
    await app.close(); await runtime.close();
  });
  it('scheduled pass observes complete state under the shared lease but does not create work when nothing is missing', async () => {
    const { app, runtime } = await fixture({
      sonarr: {
        getSeries: async () => [{ id: 4, tvdbId: 44, title: 'Owned Show', titleSlug: 'owned-show', seriesType: 'standard', monitored: true, seasons: [], alternateTitles: [] }],
        getEpisodes: async () => [{ id: 40, seriesId: 4, seasonNumber: 1, episodeNumber: 1, absoluteEpisodeNumber: 1, title: 'Owned', airDate: '2020-01-01', airDateUtc: null, finaleType: null, monitored: true, hasFile: true }],
        getQueue: async () => [],
      },
    });
    await app.listen({ host: '127.0.0.1', port: 0 });
    runtime.saveSettings({ ...runtime.getSettings(), monitoring: { ...runtime.getSettings().monitoring, enabled: true } });
    await expect(runtime.runAutomation()).resolves.toMatchObject({ ran: false, reason: 'no-actionable-target' });
    expect(runtime.activity().items).toHaveLength(0);
    expect(runtime.store.hasLiveLease('automation-pass', Date.now())).toBe(false);
    await app.close(); await runtime.close();
  });
  it('schedules one canonical show workload as an automation-owned search', async () => {
    let calls = 0;
    const modelPrompts: string[] = [];
    const responses = createServer(async (request, response) => {
      calls++;
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      modelPrompts.push(JSON.parse(Buffer.concat(chunks).toString()).input);
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({
        id: 'scheduled-fixture', object: 'response', created_at: 1, completed_at: 1, status: 'completed',
        error: null, incomplete_details: null, instructions: null, model: 'fixture/model',
        output: [{ id: 'scheduled-call', type: 'function_call', call_id: 'scheduled-call', name: 'finalize_release_set',
          arguments: JSON.stringify({ status: 'no-match', selections: [], covered: [], gaps: ['No suitable release observed'], deferred: [], broadCoverage: 'none', scopeGaps: [] }), status: 'completed' }],
        parallel_tool_calls: false, tool_choice: 'auto', tools: [], usage: null, metadata: null,
        frequency_penalty: null, presence_penalty: null, temperature: null, top_p: null,
      }));
    });
    await new Promise<void>(resolve => responses.listen(0, '127.0.0.1', resolve));
    const upstream = responses.address();
    if (!upstream || typeof upstream === 'string') throw new Error('Missing scheduled Responses fixture');
    const { app, runtime } = await fixture({
      sonarr: {
        getSeries: async () => seriesListSchema.parse([4, 5].map(id => ({ id, tvdbId: id * 10, title: `Show ${id}`, titleSlug: `show-${id}`, seriesType: 'standard', monitored: true, seasons: [], alternateTitles: [{ title: `Show ${id} S2` }, { title: `Show ${id} Cour Two`, seasonNumber: 2 }] }))),
        getEpisodes: async id => [1, 2, 3, 4].map(n => ({ id: id * 10 + n, seriesId: id, seasonNumber: n === 4 ? 2 : 1, episodeNumber: n === 4 ? 1 : n, absoluteEpisodeNumber: n, title: `Episode ${n}`, airDate: '2020-01-01', airDateUtc: null, finaleType: null, monitored: n !== 4, hasFile: n === 2 })),
        getQueue: async () => [],
      },
    });
    try {
      runtime.saveSettings({ ...runtime.getSettings(), ai: { ...runtime.getSettings().ai, preferences: 'Original audio, 1080p', baseUrl: `http://127.0.0.1:${upstream.port}` }, monitoring: { ...runtime.getSettings().monitoring, enabled: true } });
      await app.listen({ host: '127.0.0.1', port: 0 });
      const pass = await runtime.runAutomation();
      const search = runtime.activity().items[0] && await runtime.getSearch(runtime.activity().items[0]!.searchId);
      expect({ pass, search }).toMatchObject({ pass: { ran: true, reason: 'no-match' }, search: { status: 'no-match' } });
      await expect(runtime.runAutomation()).resolves.toMatchObject({ ran: true, reason: 'no-match' });
      expect(calls).toBe(2);
      expect(runtime.activity().items).toHaveLength(2);
      const searches=await Promise.all(runtime.activity().items.map(item=>runtime.getSearch(item.searchId)));
      expect(searches.every(item=>item?.source==='automation'&&!item.manualExecutionEligible&&item.status==='no-match')).toBe(true);
      expect(searches.map(item => item?.prompt).sort()).toEqual(modelPrompts.sort());
      for (const prompt of modelPrompts) {
        expect(prompt).toMatch(/\["Show [45]","Show [45] S2",\{"title":"Show [45] Cour Two","providerSeasons":\[2\]\}\]/);
        expect(prompt).toContain('{"season":1,"episode":1,"absoluteEpisode":1,"title":"Episode 1"}');
        expect(prompt).toContain('{"season":1,"episode":3,"absoluteEpisode":3,"title":"Episode 3"}');
        expect(prompt).toMatch(/start [^\n]*S01E20/i);
        expect(prompt).toMatch(/if needed[^.]*season pack/i);
        expect(prompt).toMatch(/for (?:a )?large [^\n]*season or batch/i);
        expect(prompt.match(/Original audio, 1080p/g)).toHaveLength(1);
        expect(prompt).toContain('S1+S2 and S2+S3');
        expect(prompt).not.toMatch(/Episode [24]|"season":2|2020-01-01|tvdb|targetId|unmonitored/i);
      }
      expect(runtime.store.getSetting(`search-source:${runtime.activity().items[0]!.searchId}`)).toBe('automation');
    } finally {
      await app.close(); await runtime.close();
      await new Promise<void>((resolve, reject) => responses.close(error => error ? reject(error) : resolve()));
    }
  });
  it('internally executes only the persisted automation selection as an automation receipt', async () => {
    let calls=0,runtimeRef:SearchRuntime|undefined,autoGrabs=0, newlyAired=false, arrCaughtUp=false, clock=Date.now();
    const release=releaseSchema.parse({guid:'scheduled-release',age:1,size:100,files:null,grabs:null,indexerId:1,indexer:'Index',subGroup:null,title:'Show 4 S01 1080p',tvdbId:40,tmdbId:null,publishDate:'',downloadUrl:null,indexerFlags:[],categories:[],magnetUrl:null,infoHash:'a'.repeat(40),seeders:1,leechers:0,protocol:'torrent',downloadClientId:null});
    const responses=createServer(async(request,response)=>{
      const chunks:Buffer[]=[];for await(const chunk of request)chunks.push(Buffer.from(chunk));
      const body=JSON.parse(Buffer.concat(chunks).toString()) as {tools?:Array<{name?:string}>};
      calls++;
      const name=calls===1?(body.tools?.find(tool=>tool.name?.includes('prowlarr_search'))?.name??'prowlarr_search'):'finalize_release_set';
      const candidate=runtimeRef?.store.listCandidates(runtimeRef.activity().items[0]?.searchId??'')[0]?.candidateId;
      const args=calls>2?{status:'no-match',selections:[],covered:[],gaps:['Still missing'],deferred:[],broadCoverage:'none',scopeGaps:[]}:name==='prowlarr_search'?{query:'Show 4'}:{status:'matched',selections:[{candidateId:candidate,coverage:'The requested episodes',reason:'The release covers the requested episodes',uncertainty:''}],covered:['The requested episodes'],gaps:[],deferred:[],broadCoverage:'complete',scopeGaps:[]};
      response.writeHead(200,{'content-type':'application/json'});
      response.end(JSON.stringify({id:`scheduled-${calls}`,object:'response',created_at:1,completed_at:1,status:'completed',error:null,incomplete_details:null,instructions:null,model:'fixture/model',output:[{id:`call-${calls}`,type:'function_call',call_id:`call-${calls}`,name,arguments:JSON.stringify(args),status:'completed'}],parallel_tool_calls:false,tool_choice:'auto',tools:[],usage:null,metadata:null,frequency_penalty:null,presence_penalty:null,temperature:null,top_p:null}));
    });
    await new Promise<void>(resolve=>responses.listen(0,'127.0.0.1',resolve));
    const address=responses.address(); if(!address||typeof address==='string')throw new Error('Missing automation execution fixture');
    const {app,runtime,grabs}=await fixture({
      prowlarr:{getIndexers:async()=>[{id:1,name:'Index',enable:true}],getIndexerStatuses:async()=>[],search:async()=>[release],getDownloadClients:async()=>[{id:7,name:'TV',protocol:'torrent',enable:true,supportsCategories:true,categories:[]}],grab:async()=>{autoGrabs++;}},
      sonarr:{getSeries:async()=>[{id:4,tvdbId:40,title:'Show 4',titleSlug:'show-4',seriesType:'standard',monitored:true,seasons:[],alternateTitles:[]}],getEpisodes:async id=>(newlyAired?[1,2,3]:[1,2]).map(n=>({id:40+n,seriesId:id,seasonNumber:n,episodeNumber:n,absoluteEpisodeNumber:n,title:`Episode ${n}`,airDate:'2020-01-01',airDateUtc:null,finaleType:null,monitored:true,hasFile:arrCaughtUp&&n===2})),getQueue:async()=>arrCaughtUp?[{seriesId:4,episodeId:41,status:'downloading'}]:[]},
    },()=>clock);
    runtimeRef=runtime;
    try{
      runtime.saveSettings({...runtime.getSettings(),ai:{...runtime.getSettings().ai,baseUrl:`http://127.0.0.1:${address.port}`,preferences:'Prefer 1080p, never send private-sonarr'},integrations:{...runtime.getSettings().integrations,prowlarr:{...runtime.getSettings().integrations.prowlarr,tvClientId:7}},monitoring:{...runtime.getSettings().monitoring,enabled:true,allowDownloads:true},safety:{dryRun:false}});
      await app.listen({host:'127.0.0.1',port:0});
      await expect(runtime.runAutomation()).resolves.toMatchObject({ran:true,reason:'matched'});
      const searchId=runtime.activity().items[0]!.searchId;
      expect(await runtime.getSearch(searchId)).toMatchObject({source:'automation',manualExecutionEligible:false,status:'matched',receipts:[{outcome:'submitted',children:[{outcome:'submitted'}]}]});
      expect(autoGrabs).toBe(1);
      newlyAired=true;
      await expect(runtime.runAutomation()).resolves.toMatchObject({ran:false,reason:'no-actionable-target'});
      expect(runtime.automationStatus().items.find(item=>item.seasonNumber===3)).toMatchObject({status:'grace',eligible:false});
      expect(JSON.stringify(await runtime.getSearch(searchId))).not.toContain('private-sonarr');
      expect(calls).toBe(2);
      arrCaughtUp=true;clock+=30*60_000;
      await expect(runtime.runAutomation()).resolves.toMatchObject({ran:true,reason:'no-match'});
      const next=await runtime.getSearch(runtime.activity().items[0]!.searchId);
      expect(next?.prompt).toContain('{"season":3,"episode":3,"absoluteEpisode":3,"title":"Episode 3"}');
      expect(next?.prompt).not.toMatch(/Episode [12]|observed-in-queue|already-owned/);
      expect(autoGrabs).toBe(1);
      expect(grabs()).toBe(0);
    }finally{
      await app.close();await runtime.close();
      await new Promise<void>((resolve,reject)=>responses.close(error=>error?reject(error):resolve()));
    }
  });
  it('records the airing timing used for an automation search', async () => {
    const now = Date.parse('2026-11-24T12:00:00Z');
    const { app, runtime } = await fixture({
      sonarr: {
        getSeries: async () => [{ id: 4, tvdbId: 40, title: 'Show 4', titleSlug: 'show-4', seriesType: 'standard', monitored: true, seasons: [], alternateTitles: [] }],
        getEpisodes: async id => [{ id: 41, seriesId: id, seasonNumber: 1, episodeNumber: 1, absoluteEpisodeNumber: 1, title: 'Episode 1', airDate: '2026-11-24', airDateUtc: '2026-11-24T11:00:00Z', finaleType: null, monitored: true, hasFile: false }],
        getQueue: async () => [],
      },
    }, () => now);
    runtime.saveSettings({ ...runtime.getSettings(), monitoring: { ...runtime.getSettings().monitoring, enabled: true, allowDownloads: true, airingDelayMinutes: 60 } });
    await app.listen({ host: '127.0.0.1', port: 0 });
    await runtime.poll();
    const payload = runtime.store.getObservation('sonarr')?.payload as { sourceFingerprint: string; targets: Array<{ key: string; serviceId: number; externalId: number }> };
    const target = payload.targets[0]!;
    const titleId = createHash('sha256').update(`automation-title:sonarr:${payload.sourceFingerprint}:4:40`).digest('hex').slice(0, 24);
    expect(titleId).toHaveLength(24);
    (runtime as any).executeWork = async (work: { searchId: string }) => {
      runtime.store.finishSearch(work.searchId, 'no-match', {}, now);
      return { status: 'no-match', counts: { decisions: 0, searches: 0, candidates: 0 } };
    };
    const owner = runtime.store.newOwner();
    runtime.store.acquireLease('automation-pass', owner, now, 900_000);
    const snapshot = { observedAt: now, sonarr: { ...payload, targets: [target] }, radarr: { known: false, observedAt: now, targets: [], queue: [], diagnostics: { unidentifiedQueueRows: 0 } }, targets: [target] };
    const result = await (runtime as any).runAutomationWork(snapshot, new AbortController(), owner, new Set());
    expect(result).toMatchObject({ ran: true });
    const searchId = runtime.store.listSearches(1, true)[0]!.searchId;
    expect(runtime.store.searchWorkContext(searchId)).toMatchObject({ timing: [{ titleId, seasonNumber: 1, episodeNumber: 1, airAt: Date.parse('2026-11-24T11:00:00Z'), hoursEarly: 0, delayMinutes: 60, eligibleAt: now, now }] });
  });
  it('advances an existing retry streak for a retryable execution stop', async () => {
    const now = Date.parse('2026-11-24T12:00:00Z');
    const { app, runtime } = await fixture({
      sonarr: {
        getSeries: async () => [{ id: 4, tvdbId: 40, title: 'Show 4', titleSlug: 'show-4', seriesType: 'standard', monitored: true, seasons: [], alternateTitles: [] }],
        getEpisodes: async id => [{ id: 41, seriesId: id, seasonNumber: 1, episodeNumber: 1, absoluteEpisodeNumber: 1, title: 'Episode 1', airDate: '2026-11-24', airDateUtc: '2026-11-24T11:00:00Z', finaleType: null, monitored: true, hasFile: false }],
        getQueue: async () => [],
      },
    }, () => now);
    runtime.saveSettings({ ...runtime.getSettings(), monitoring: { ...runtime.getSettings().monitoring, enabled: true, allowDownloads: true }, safety: { dryRun: false }, integrations: { ...runtime.getSettings().integrations, prowlarr: { ...runtime.getSettings().integrations.prowlarr, tvClientId: 7 } } });
    await app.listen({ host: '127.0.0.1', port: 0 });
    await runtime.poll();
    const payload = runtime.store.getObservation('sonarr')?.payload as { targets: Array<{ key: string }> };
    const target = payload.targets[0]!;
    runtime.store.setAutomationAttempt(target.key, { lastAttempt: now - 60_000, failCount: 2, deadline: now, graceUntil: 0 });
    (runtime as any).executeWork = async (work: { searchId: string }) => {
      runtime.store.finishSearch(work.searchId, 'matched', { version: 1, plan: { version: 2, status: 'matched', selections: [], covered: [], gaps: [], deferred: [], broadCoverage: 'none', scopeGaps: [] }, counts: { decisions: 0, searches: 0, candidates: 0 } }, now);
      return { status: 'matched', counts: { decisions: 0, searches: 0, candidates: 0 } };
    };
    (runtime as any).executeAutomationPlan = async () => ({ executionId: 'e', searchId: 's', planId: 'p', version: 2, outcome: 'not-attempted', updatedAt: new Date(now).toISOString(), dryRun: false, children: [], retryable: true });
    const owner = runtime.store.newOwner();
    runtime.store.acquireLease('automation-pass', owner, now, 900_000);
    const snapshot = { observedAt: now, sonarr: { ...payload, targets: [target] }, radarr: { known: false, observedAt: now, targets: [], queue: [], diagnostics: { unidentifiedQueueRows: 0 } }, targets: [target] };
    await expect((runtime as any).runAutomationWork(snapshot, new AbortController(), owner, new Set())).resolves.toMatchObject({ ran: true });
    expect(runtime.store.getAutomationAttempt(target.key)).toMatchObject({ failCount: 3, deadline: now + 180 * 60_000 });
  });
  it('clears an automation retry backoff when the target is no longer due', async () => {
    const now = Date.parse('2026-11-24T12:00:00Z');
    const { app, runtime } = await fixture({
      sonarr: {
        getSeries: async () => [{ id: 4, tvdbId: 40, title: 'Show 4', titleSlug: 'show-4', seriesType: 'standard', monitored: true, seasons: [], alternateTitles: [] }],
        getEpisodes: async id => [{ id: 41, seriesId: id, seasonNumber: 1, episodeNumber: 1, absoluteEpisodeNumber: 1, title: 'Episode 1', airDate: '2026-11-27', airDateUtc: '2026-11-27T12:00:00Z', finaleType: null, monitored: true, hasFile: false }],
        getQueue: async () => [],
      },
    }, () => now);
    runtime.saveSettings({ ...runtime.getSettings(), monitoring: { ...runtime.getSettings().monitoring, enabled: true, allowDownloads: true } });
    await app.listen({ host: '127.0.0.1', port: 0 });
    await runtime.poll();
    const payload = runtime.store.getObservation('sonarr')?.payload as { targets: Array<{ key: string }> };
    const target = payload.targets[0]!;
    runtime.store.setAutomationAttempt(target.key, { lastAttempt: now - 60_000, failCount: 5, deadline: now + 3_600_000, graceUntil: 0 });
    await expect(runtime.runAutomation()).resolves.toMatchObject({ ran: false, reason: 'no-actionable-target' });
    expect(runtime.store.getAutomationAttempt(target.key)).toMatchObject({ failCount: 0, deadline: 0 });
  });
  it('clears a pending zero-count attempt when the target is no longer due', async () => {
    const now = Date.parse('2026-11-24T12:00:00Z');
    const { app, runtime } = await fixture({
      sonarr: {
        getSeries: async () => [{ id: 4, tvdbId: 40, title: 'Show 4', titleSlug: 'show-4', seriesType: 'standard', monitored: true, seasons: [], alternateTitles: [] }],
        getEpisodes: async id => [{ id: 41, seriesId: id, seasonNumber: 1, episodeNumber: 1, absoluteEpisodeNumber: 1, title: 'Episode 1', airDate: '2026-11-27', airDateUtc: '2026-11-27T12:00:00Z', finaleType: null, monitored: true, hasFile: false }],
        getQueue: async () => [],
      },
    }, () => now);
    runtime.saveSettings({ ...runtime.getSettings(), monitoring: { ...runtime.getSettings().monitoring, enabled: true, allowDownloads: true } });
    await app.listen({ host: '127.0.0.1', port: 0 });
    await runtime.poll();
    const payload = runtime.store.getObservation('sonarr')?.payload as { targets: Array<{ key: string }> };
    const target = payload.targets[0]!;
    runtime.store.setAutomationAttempt(target.key, { lastAttempt: now, failCount: 0, deadline: now + 30 * 60_000, graceUntil: 0, physicalKey: 'pending-search' });
    await expect(runtime.runAutomation()).resolves.toMatchObject({ ran: false, reason: 'no-actionable-target' });
    expect(runtime.store.getAutomationAttempt(target.key)).toMatchObject({ failCount: 0, deadline: 0, physicalKey: null });
  });
  it('keeps an automation retry streak when the provider observation fails', async () => {
    const now = Date.parse('2026-11-24T12:00:00Z');
    let offline = false;
    const { app, runtime } = await fixture({
      sonarr: {
        getSeries: async () => { if (offline) throw new Error('offline'); return [{ id: 4, tvdbId: 40, title: 'Show 4', titleSlug: 'show-4', seriesType: 'standard', monitored: true, seasons: [], alternateTitles: [] }]; },
        getEpisodes: async id => [{ id: 41, seriesId: id, seasonNumber: 1, episodeNumber: 1, absoluteEpisodeNumber: 1, title: 'Episode 1', airDate: '2026-11-27', airDateUtc: '2026-11-27T12:00:00Z', finaleType: null, monitored: true, hasFile: false }],
        getQueue: async () => [],
      },
    }, () => now);
    runtime.saveSettings({ ...runtime.getSettings(), monitoring: { ...runtime.getSettings().monitoring, enabled: true, allowDownloads: true } });
    await app.listen({ host: '127.0.0.1', port: 0 });
    await runtime.poll();
    const payload = runtime.store.getObservation('sonarr')?.payload as { targets: Array<{ key: string }> };
    const target = payload.targets[0]!;
    runtime.store.setAutomationAttempt(target.key, { lastAttempt: now - 60_000, failCount: 5, deadline: now + 3_600_000, graceUntil: 0 });
    offline = true;
    await expect(runtime.runAutomation()).resolves.toMatchObject({ ran: false });
    expect(runtime.store.getAutomationAttempt(target.key)).toMatchObject({ failCount: 5, deadline: now + 3_600_000 });
  });
  it('keeps an automation retry streak when one series read fails', async () => {
    const now = Date.parse('2026-11-24T12:00:00Z');
    let episodesOffline = false;
    const { app, runtime } = await fixture({
      sonarr: {
        getSeries: async () => [{ id: 4, tvdbId: 40, title: 'Show 4', titleSlug: 'show-4', seriesType: 'standard', monitored: true, seasons: [], alternateTitles: [] }],
        getEpisodes: async id => { if (episodesOffline) throw new Error('episodes offline'); return [{ id: 41, seriesId: id, seasonNumber: 1, episodeNumber: 1, absoluteEpisodeNumber: 1, title: 'Episode 1', airDate: '2026-11-27', airDateUtc: '2026-11-27T12:00:00Z', finaleType: null, monitored: true, hasFile: false }]; },
        getQueue: async () => [],
      },
    }, () => now);
    runtime.saveSettings({ ...runtime.getSettings(), monitoring: { ...runtime.getSettings().monitoring, enabled: true, allowDownloads: true } });
    await app.listen({ host: '127.0.0.1', port: 0 });
    await runtime.poll();
    const payload = runtime.store.getObservation('sonarr')?.payload as { targets: Array<{ key: string }> };
    const target = payload.targets[0]!;
    runtime.store.setAutomationAttempt(target.key, { lastAttempt: now - 60_000, failCount: 5, deadline: now + 3_600_000, graceUntil: 0 });
    episodesOffline = true;
    await expect(runtime.runAutomation()).resolves.toMatchObject({ ran: false });
    expect(runtime.store.getAutomationAttempt(target.key)).toMatchObject({ failCount: 5, deadline: now + 3_600_000 });
  });
  it('keeps an automation retry streak when the Arr source changes', async () => {
    const now = Date.parse('2026-11-24T12:00:00Z');
    const { app, runtime } = await fixture({
      sonarr: {
        getSeries: async () => [{ id: 4, tvdbId: 40, title: 'Show 4', titleSlug: 'show-4', seriesType: 'standard', monitored: true, seasons: [], alternateTitles: [] }],
        getEpisodes: async id => [{ id: 41, seriesId: id, seasonNumber: 1, episodeNumber: 1, absoluteEpisodeNumber: 1, title: 'Episode 1', airDate: '2026-11-27', airDateUtc: '2026-11-27T12:00:00Z', finaleType: null, monitored: true, hasFile: false }],
        getQueue: async () => [],
      },
    }, () => now);
    runtime.saveSettings({ ...runtime.getSettings(), monitoring: { ...runtime.getSettings().monitoring, enabled: true, allowDownloads: true } });
    await app.listen({ host: '127.0.0.1', port: 0 });
    await runtime.poll();
    const payload = runtime.store.getObservation('sonarr')?.payload as { targets: Array<{ key: string }> };
    const target = payload.targets[0]!;
    runtime.store.setAutomationAttempt(target.key, { lastAttempt: now - 60_000, failCount: 5, deadline: now + 3_600_000, graceUntil: 0 });
    const settings = runtime.getSettings();
    runtime.saveSettings({ ...settings, integrations: { ...settings.integrations, sonarr: { url: 'http://sonarr-b.test', apiKey: 'private-sonarr-b' } } });
    await expect(runtime.runAutomation()).resolves.toMatchObject({ ran: false });
    expect(runtime.store.getAutomationAttempt(target.key)).toMatchObject({ failCount: 5, deadline: now + 3_600_000 });
  });
  it('does not clear a present target from another Arr source', async () => {
    const now = Date.parse('2026-11-24T12:00:00Z');
    const { app, runtime } = await fixture({
      sonarr: {
        getSeries: async () => [{ id: 4, tvdbId: 40, title: 'Show 4', titleSlug: 'show-4', seriesType: 'standard', monitored: true, seasons: [], alternateTitles: [] }],
        getEpisodes: async id => [{ id: 41, seriesId: id, seasonNumber: 1, episodeNumber: 1, absoluteEpisodeNumber: 1, title: 'Episode 1', airDate: '2026-11-27', airDateUtc: '2026-11-27T12:00:00Z', finaleType: null, monitored: true, hasFile: false }],
        getQueue: async () => [],
      },
    }, () => now);
    runtime.saveSettings({ ...runtime.getSettings(), monitoring: { ...runtime.getSettings().monitoring, enabled: true, allowDownloads: true } });
    await app.listen({ host: '127.0.0.1', port: 0 });
    await runtime.poll();
    const payload = runtime.store.getObservation('sonarr')?.payload as { targets: Array<{ key: string }> };
    const target = payload.targets[0]!;
    runtime.store.setAutomationAttempt(target.key, { lastAttempt: now - 60_000, failCount: 5, deadline: now + 3_600_000, graceUntil: 0 });
    const settings = runtime.getSettings();
    runtime.saveSettings({ ...settings, integrations: { ...settings.integrations, sonarr: { url: 'http://sonarr-b.test', apiKey: 'private-sonarr-b' } } });
    const owner = runtime.store.newOwner();
    runtime.store.acquireLease('automation-pass', owner, now, 900_000);
    const snapshot = { observedAt: now, sonarr: { ...payload, targets: [target] }, radarr: { known: false, observedAt: now, targets: [], queue: [], diagnostics: { unidentifiedQueueRows: 0 } }, targets: [target] };
    await expect((runtime as any).runAutomationWork(snapshot, new AbortController(), owner, new Set())).resolves.toMatchObject({ ran: false, reason: 'no-actionable-target' });
    expect(runtime.store.getAutomationAttempt(target.key)).toMatchObject({ failCount: 5, deadline: now + 3_600_000 });
  });
  it('clears an automation retry streak when the same Arr source confirms removal', async () => {
    const now = Date.parse('2026-11-24T12:00:00Z');
    let removed = false;
    const { app, runtime } = await fixture({
      sonarr: {
        getSeries: async () => removed ? [] : [{ id: 4, tvdbId: 40, title: 'Show 4', titleSlug: 'show-4', seriesType: 'standard', monitored: true, seasons: [], alternateTitles: [] }],
        getEpisodes: async id => [{ id: 41, seriesId: id, seasonNumber: 1, episodeNumber: 1, absoluteEpisodeNumber: 1, title: 'Episode 1', airDate: '2026-11-27', airDateUtc: '2026-11-27T12:00:00Z', finaleType: null, monitored: true, hasFile: false }],
        getQueue: async () => [],
      },
    }, () => now);
    runtime.saveSettings({ ...runtime.getSettings(), monitoring: { ...runtime.getSettings().monitoring, enabled: true, allowDownloads: true } });
    await app.listen({ host: '127.0.0.1', port: 0 });
    await runtime.poll();
    const payload = runtime.store.getObservation('sonarr')?.payload as { targets: Array<{ key: string }> };
    const target = payload.targets[0]!;
    runtime.store.setAutomationAttempt(target.key, { lastAttempt: now - 60_000, failCount: 5, deadline: now + 3_600_000, graceUntil: 0 });
    removed = true;
    await expect(runtime.runAutomation()).resolves.toMatchObject({ ran: false, reason: 'no-actionable-target' });
    expect(runtime.store.getAutomationAttempt(target.key)).toMatchObject({ failCount: 0, deadline: 0 });
  });
  it('clears an automation retry streak before a provider cooldown gate', async () => {
    const now = Date.parse('2026-11-24T12:00:00Z');
    const { app, runtime } = await fixture({
      sonarr: {
        getSeries: async () => [{ id: 4, tvdbId: 40, title: 'Show 4', titleSlug: 'show-4', seriesType: 'standard', monitored: true, seasons: [], alternateTitles: [] }],
        getEpisodes: async id => [{ id: 41, seriesId: id, seasonNumber: 1, episodeNumber: 1, absoluteEpisodeNumber: 1, title: 'Episode 1', airDate: '2026-11-27', airDateUtc: '2026-11-27T12:00:00Z', finaleType: null, monitored: true, hasFile: false }],
        getQueue: async () => [],
      },
    }, () => now);
    runtime.saveSettings({ ...runtime.getSettings(), monitoring: { ...runtime.getSettings().monitoring, enabled: true, allowDownloads: true } });
    await app.listen({ host: '127.0.0.1', port: 0 });
    await runtime.poll();
    const payload = runtime.store.getObservation('sonarr')?.payload as { targets: Array<{ key: string }> };
    const target = payload.targets[0]!;
    runtime.store.setAutomationAttempt(target.key, { lastAttempt: now - 60_000, failCount: 5, deadline: now + 3_600_000, graceUntil: 0 });
    runtime.store.setProviderDeadline('prowlarr', now + 60_000);
    await expect(runtime.runAutomation()).resolves.toMatchObject({ ran: false, reason: 'provider-cooldown' });
    expect(runtime.store.getAutomationAttempt(target.key)).toMatchObject({ failCount: 0, deadline: 0 });
  });
  it.each(['title-offset','title-offset-reset','delay-changed','delay-changed-early','early-first-transient','early-second-transient','early-cooldown','early-retry-cooldown','early-429','queue-cooldown','journal-stale-once','post-journal-stale-once','post-journal-stale-tail-once','route','route-during-arr','new-queue','late-queue','stale-observation','stale-once','stale-queue','stale-settings','retry-settings','arr-transient','episode-transient','queue-transient','arr-exhausted','routing-transient','routing-exhausted','routing-429','arr-429','same-plan-tail','tail-transient-exhausted','external-tail','identity-mismatch-same-title','grab-429','dry-run','journal-stale','post-journal-stale','post-journal-stale-tail'] as const)('fences automatic sending at the %s boundary', async mode => {
    let calls=0,lists=0,scopeReads=0,queueReads=0,runtimeRef:SearchRuntime|undefined,grabs=0,queued=false,categoryChanged=false;
    const grabbedGuids:string[]=[];
    let now = Date.now();
    const offsetMode = mode === 'title-offset' || mode === 'title-offset-reset';
    const airDateUtc = offsetMode ? new Date(now + 72 * 3_600_000 + 1).toISOString() : mode === 'delay-changed' || mode === 'delay-changed-early' ? new Date(now - 30 * 60_000).toISOString() : null;
    let offsetUrl = '';
    const release=releaseSchema.parse({guid:'client-race-release',age:1,size:100,files:null,grabs:null,indexerId:1,indexer:'Index',subGroup:null,title:'Show 4 S01 1080p',tvdbId:40,tmdbId:null,publishDate:'',downloadUrl:null,indexerFlags:[],categories:[],magnetUrl:null,infoHash:'b'.repeat(40),seeders:1,leechers:0,protocol:'torrent',downloadClientId:null});
    const tail=mode==='same-plan-tail'||mode==='tail-transient-exhausted'||mode==='external-tail'||mode==='identity-mismatch-same-title'||mode==='post-journal-stale-tail'||mode==='post-journal-stale-tail-once';
    const responses=createServer(async(request,response)=>{
      const chunks:Buffer[]=[];for await(const chunk of request)chunks.push(Buffer.from(chunk));
      const body=JSON.parse(Buffer.concat(chunks).toString()) as {tools?:Array<{name?:string}>};
      calls++;
      const name=calls===1?(body.tools?.find(tool=>tool.name?.includes('prowlarr_search'))?.name??'prowlarr_search'):'finalize_release_set';
       const candidates=runtimeRef?.store.listCandidates(runtimeRef.activity().items[0]?.searchId??'')??[];
       if(mode==='dry-run'&&name==='finalize_release_set')runtimeRef!.saveSettings({...runtimeRef!.getSettings(),safety:{dryRun:false}});
       if(mode==='early-cooldown'&&name==='finalize_release_set')runtimeRef!.store.setProviderDeadline('prowlarr',now+37_000);
      const args=name==='prowlarr_search'?{query:'Show 4'}:{status:'matched',selections:candidates.map(({candidateId})=>({candidateId,coverage:'The requested episode',reason:'Observed release',uncertainty:''})),covered:['The requested episode'],gaps:[],deferred:[],broadCoverage:'complete',scopeGaps:[]};
      response.writeHead(200,{'content-type':'application/json'});
      response.end(JSON.stringify({id:`client-race-${calls}`,object:'response',created_at:1,completed_at:1,status:'completed',error:null,incomplete_details:null,instructions:null,model:'fixture/model',output:[{id:`call-${calls}`,type:'function_call',call_id:`call-${calls}`,name,arguments:JSON.stringify(args),status:'completed'}],parallel_tool_calls:false,tool_choice:'auto',tools:[],usage:null,metadata:null,frequency_penalty:null,presence_penalty:null,temperature:null,top_p:null}));
    });
    await new Promise<void>(resolve=>responses.listen(0,'127.0.0.1',resolve));
    const address=responses.address();if(!address||typeof address==='string')throw new Error('Missing client race Responses fixture');
    const {app,runtime}=await fixture({
      prowlarr:{getIndexers:async()=>[{id:1,name:'Index',enable:true}],getIndexerStatuses:async()=>[],search:async()=>tail?[(mode==='identity-mismatch-same-title'?{...release,infoHash:null}:release),{...release,guid:'tail-release',infoHash:'c'.repeat(40),title:'Show 4 E02 1080p'}]:[release],getDownloadClients:async()=>{
        lists++;
        if (lists===1&&mode==='early-retry-cooldown') {
          runtimeRef!.store.setProviderDeadline('prowlarr',now+37_000);
          throw new ApiError(503,'http://indexer.test','private');
        }
        if (lists===1&&mode==='early-429') throw new ApiError(429,'http://indexer.test','private',37);
        if ((mode==='early-first-transient'&&lists===1)||(mode==='early-second-transient'&&lists===2)) throw new ApiError(503,'http://indexer.test','private');
        if(lists===3&&mode==='route')runtimeRef!.saveSettings({...runtimeRef!.getSettings(),integrations:{...runtimeRef!.getSettings().integrations,prowlarr:{...runtimeRef!.getSettings().integrations.prowlarr,tvClientId:8}}});
        if(lists===3&&mode==='late-queue')queued=true;
        if(lists===3&&mode==='title-offset-reset')
          expect((await app.inject({ method: 'PUT', url: offsetUrl, payload: { hoursEarly: 0 } })).statusCode).toBe(200);
        if(lists===2&&mode==='delay-changed-early')
          runtimeRef!.saveSettings({...runtimeRef!.getSettings(),monitoring:{...runtimeRef!.getSettings().monitoring,airingDelayMinutes:60}});
        if(lists===3&&mode==='delay-changed')
          runtimeRef!.saveSettings({...runtimeRef!.getSettings(),monitoring:{...runtimeRef!.getSettings().monitoring,airingDelayMinutes:60}});
        if(lists>=3&&(mode==='stale-observation'||(lists===3&&(mode==='stale-once'||mode==='stale-queue'||mode==='stale-settings'))))now+=16_000;
        if(lists===3&&mode==='stale-queue')queued=true;
        if(lists===3&&mode==='stale-settings')runtimeRef!.saveSettings({...runtimeRef!.getSettings(),safety:{dryRun:true}});
        if(lists>=3&&(mode==='routing-exhausted'||(lists===3&&(mode==='routing-transient'||mode==='retry-settings'))))throw new ApiError(503,'http://indexer.test','private');
        if(lists===3&&mode==='routing-429')throw new ApiError(429,'http://indexer.test','private',37);
        if(mode==='route-during-arr'&&categoryChanged)return [{id:7,name:'TV',protocol:'torrent',enable:true,supportsCategories:true,categories:[{clientCategory:'changed',categories:[5000]}]}];
        return [{id:7,name:'TV',protocol:'torrent',enable:true,supportsCategories:true,categories:[]}];
      },grab:async grabbed=>{grabs++;grabbedGuids.push(grabbed.guid);if(mode==='grab-429')throw new ApiError(429,'http://indexer.test/api/v1/indexer/grab','rate limited',37);if(tail)queued=true;}},
       sonarr:{getSeries:async()=>{if(calls>=2){scopeReads++;if(mode==='new-queue'&&scopeReads===1)queued=true;if(mode==='retry-settings'&&scopeReads===2)runtimeRef!.saveSettings({...runtimeRef!.getSettings(),safety:{dryRun:true}});if(mode==='arr-exhausted'||(mode==='tail-transient-exhausted'&&grabs>0)||(scopeReads===1&&mode==='arr-transient'))throw new ApiError(0,'http://sonarr.test','private');if(scopeReads===1&&mode==='arr-429')throw new ApiError(429,'http://sonarr.test','private',37);}return [{id:4,tvdbId:40,title:'Show 4',titleSlug:'show-4',seriesType:'standard',monitored:true,seasons:[],alternateTitles:[]}];},getEpisodes:async id=>{if(mode==='episode-transient'&&scopeReads===1)throw new ApiError(503,'http://sonarr.test','private');return (tail?[1,2]:[1]).map(n=>({id:40+n,seriesId:id,seasonNumber:n,episodeNumber:n,absoluteEpisodeNumber:n,title:'Episode',airDate:airDateUtc?.slice(0,10)??'2020-01-01',airDateUtc,finaleType:null,monitored:true,hasFile:false}));},getQueue:async()=>{if(calls>=2)queueReads++;if(mode==='queue-transient'&&queueReads===2)throw new ApiError(0,'http://sonarr.test','private');if(mode==='queue-cooldown'&&calls>=1)runtimeRef!.store.setProviderDeadline('sonarr',now+37_000);if(mode==='route-during-arr'&&calls>=2)categoryChanged=true;return queued?[{seriesId:4,status:'downloading',downloadId:mode==='same-plan-tail'||mode==='post-journal-stale-tail'||mode==='post-journal-stale-tail-once'?release.infoHash:mode==='identity-mismatch-same-title'?'c'.repeat(40):'d'.repeat(40),...(mode==='identity-mismatch-same-title'?{title:release.title}:{})}]:[];}},
    },()=>now);
    runtimeRef=runtime;
    if(mode==='journal-stale'||mode==='journal-stale-once') {
      const renew=runtime.store.renewExecution.bind(runtime.store);
      let lastDelayed=0;
      runtime.store.renewExecution=(...args)=>{const result=renew(...args);if(queueReads>=2&&queueReads%2===0&&queueReads!==lastDelayed&&(mode==='journal-stale'||lastDelayed===0)){lastDelayed=queueReads;now+=16_000;}return result;};
    }
    if(mode==='post-journal-stale'||mode==='post-journal-stale-tail'||mode==='post-journal-stale-once'||mode==='post-journal-stale-tail-once') {
      const begin=runtime.store.beginAutomationSend.bind(runtime.store);
      let delayed=false;
      runtime.store.beginAutomationSend=(...args)=>{
        const result=begin(...args);
        if(typeof result==='object'&&'started' in result&&args[2]===(mode==='post-journal-stale'||mode==='post-journal-stale-once'?0:1)&&(!mode.endsWith('-once')||!delayed)) {
          delayed=true;
          expect(runtime.store.execution(args[0])?.children[args[2]]?.state).toBe('sending');
          now+=16_000;
        }
        return result;
      };
    }
    try{
      runtime.saveSettings({...runtime.getSettings(),ai:{...runtime.getSettings().ai,baseUrl:`http://127.0.0.1:${address.port}`,model:'fixture-model'},integrations:{...runtime.getSettings().integrations,prowlarr:{...runtime.getSettings().integrations.prowlarr,tvClientId:7}},monitoring:{...runtime.getSettings().monitoring,enabled:true,allowDownloads:true},safety:{dryRun:mode==='dry-run'}});
      await app.listen({host:'127.0.0.1',port:0});
      await expect(runtime.poll()).resolves.toMatchObject({ran:false,reason:'observation-only'});
      if (offsetMode) {
        const item = runtime.automationStatus().items[0]!;
        expect(item.status).toBe('upcoming');
        offsetUrl = `/api/v2/automation/airing-offsets/${item.titleId}`;
        expect((await app.inject({ method: 'PUT', url: offsetUrl, payload: { hoursEarly: 72 } })).statusCode).toBe(200);
        await expect(runtime.runAutomation()).resolves.toMatchObject({ ran: false, reason: 'no-actionable-target' });
        now++;
      }
      expect(calls).toBe(0);
      if (mode === 'queue-cooldown') {
        const payload = runtime.store.getObservation('sonarr')?.payload as { targets: Array<{ key: string }> };
        const target = payload.targets[0]!;
        runtime.store.setAutomationAttempt(target.key, { lastAttempt: now - 60_000, failCount: 2, deadline: now, graceUntil: 0 });
      }
      await expect(runtime.runAutomation()).resolves.toMatchObject({ran:true,reason:mode==='grab-429'?'rejected':'matched'});
      const search=await runtime.getSearch(runtime.activity().items[0]!.searchId);
      if(mode==='route-during-arr') expect(categoryChanged).toBe(true);
      const earlyStop=mode==='early-cooldown'||mode==='early-retry-cooldown'||mode==='early-429';
      if(earlyStop) {
        expect(lists).toBe(mode==='early-cooldown'?0:1);
        expect(runtime.store.getProviderDeadline('prowlarr')).toBe(now+37_000);
        expect(search?.events).toContainEqual(expect.objectContaining({type:'submission',data:expect.objectContaining({outcome:'deferred'})}));
      }
      const succeeds=mode==='title-offset'||mode==='early-first-transient'||mode==='early-second-transient'||mode==='journal-stale-once'||mode==='post-journal-stale-once'||mode==='post-journal-stale-tail-once'||mode==='stale-once'||mode==='arr-transient'||mode==='episode-transient'||mode==='queue-transient'||mode==='routing-transient';
      const partial=['external-tail','tail-transient-exhausted','identity-mismatch-same-title','post-journal-stale-tail'].includes(mode);
      expect(grabs).toBe(mode==='same-plan-tail'||mode==='post-journal-stale-tail-once'?2:partial||mode==='grab-429'||succeeds?1:0);
      expect(search?.receipts?.map(receipt=>receipt.outcome)).toEqual(mode==='dry-run'||earlyStop?[]:[mode==='same-plan-tail'||succeeds?'submitted':partial?'partial':mode==='grab-429'?'rejected':'not-attempted']);
      if (mode === 'title-offset-reset') {
        expect(search?.receipts?.[0]?.message).toMatch(/airing eligibility changed/i);
        expect(runtime.store.activeMediaGrace(now).size).toBe(0);
      }
      if(mode==='delay-changed'||mode==='delay-changed-early')expect(search?.receipts?.[0]?.message).toMatch(/airing eligibility changed/i);
      if(mode==='new-queue')expect(search?.receipts?.[0]?.message).toMatch(/scope changed/i);
      if(mode==='post-journal-stale-tail-once')expect(grabbedGuids).toEqual([release.guid,'tail-release']);
      if(mode==='tail-transient-exhausted')expect(search?.receipts?.[0]?.children.map(child=>child.outcome)).toEqual(['submitted','not-attempted']);
      if(mode==='journal-stale')expect(search?.receipts?.[0]).toMatchObject({outcome:'not-attempted',children:[{outcome:'not-attempted'}]});
      if(mode==='post-journal-stale'||mode==='post-journal-stale-tail') {
        expect(search?.receipts?.[0]?.children.map(child=>child.outcome)).toEqual(mode==='post-journal-stale'?['not-attempted']:['submitted','not-attempted']);
        expect(runtime.store.activeMediaGrace(now).size).toBe(mode==='post-journal-stale'?0:1);
      }
      if(mode==='stale-observation'||mode==='arr-exhausted'||mode==='routing-exhausted') expect(search?.receipts?.[0]?.message).toMatch(/temporarily unavailable/i);
      if(mode==='arr-exhausted'||mode==='routing-exhausted') expect(runtimeRef!.store.automationAttempts()).toEqual([expect.objectContaining({failCount:1})]);
      if(mode==='queue-cooldown') {
        expect(search?.receipts?.[0]).toMatchObject({ retryable: true });
        expect(search?.receipts?.[0]?.message).toMatch(/Provider cooldown/i);
        expect(runtimeRef!.store.automationAttempts()).toEqual([expect.objectContaining({ failCount: 3, deadline: now + 180 * 60_000 })]);
      }
      if(mode==='routing-429'){expect(runtime.store.getProviderDeadline('prowlarr')).toBe(now+37_000);expect(runtime.store.getProviderDeadline('sonarr')).toBeNull();}
      if(mode==='arr-429'){expect(runtime.store.getProviderDeadline('sonarr')).toBe(now+37_000);expect(runtime.store.getProviderDeadline('prowlarr')).toBeNull();}
      if(['stale-once','stale-queue','retry-settings','arr-transient','episode-transient','queue-transient','arr-exhausted','routing-transient','routing-exhausted'].includes(mode))expect(scopeReads).toBe(2);
      if(['new-queue','late-queue','route','route-during-arr','routing-429','arr-429','stale-settings','delay-changed','delay-changed-early'].includes(mode))expect(scopeReads).toBe(1);
      if(['stale-observation','arr-exhausted','routing-exhausted'].includes(mode))expect(JSON.stringify(search?.receipts)).not.toContain('private');
      if(mode==='grab-429')expect(runtime.store.getProviderDeadline('prowlarr')).toBeGreaterThan(Date.now());
      expect(search?.automationPending).toBeUndefined();
    }finally{
      await app.close();await runtime.close();
      await new Promise<void>((resolve,reject)=>responses.close(error=>error?reject(error):resolve()));
    }
  });
  it.each([false, true])('canonicalizes a fresh Radarr movie despite older invalid work (invalid=%s)', async (invalidFirst) => {
    let now = Date.now();
    const responses=createServer(async(_request,response)=>{
      for await(const _chunk of _request) { /* consume */ }
      response.writeHead(200,{'content-type':'application/json'});
      response.end(JSON.stringify({id:'movie-schedule',object:'response',created_at:1,completed_at:1,status:'completed',error:null,incomplete_details:null,instructions:null,model:'fixture/model',output:[{id:'movie-final',type:'function_call',call_id:'movie-final',name:'finalize_release_set',arguments:JSON.stringify({status:'no-match',selections:[],covered:[],gaps:['No suitable movie release observed'],deferred:[],broadCoverage:'none',scopeGaps:[]}),status:'completed'}],parallel_tool_calls:false,tool_choice:'auto',tools:[],usage:null,metadata:null,frequency_penalty:null,presence_penalty:null,temperature:null,top_p:null}));
    });
    await new Promise<void>(resolve=>responses.listen(0,'127.0.0.1',resolve));
    const address=responses.address();if(!address||typeof address==='string')throw new Error('Missing movie automation fixture');
    const {app,runtime}=await fixture({radarr:{
      getMovies:async()=>[{id:77,tmdbId:770,title:'Observed Movie',titleSlug:'observed-movie',year:2020,monitored:true,hasFile:false,isAvailable:true,sizeOnDisk:0,qualityProfileId:1,tags:[]},
        ...(invalidFirst ? [{id:11,tmdbId:110,title:'Too large '.repeat(5000),titleSlug:'oversize-movie',year:0,monitored:true,hasFile:false,isAvailable:true,sizeOnDisk:0,qualityProfileId:1,tags:[]}] : [])],
      getQueue:async()=>[],
    }},()=>now);
    try{
      runtime.saveSettings({...runtime.getSettings(),ai:{...runtime.getSettings().ai,baseUrl:`http://127.0.0.1:${address.port}`},integrations:{...runtime.getSettings().integrations,radarr:{url:'http://radarr.test',apiKey:'private-radarr'}},monitoring:{...runtime.getSettings().monitoring,enabled:true}});
      await app.listen({host:'127.0.0.1',port:0});
      if (invalidFirst) {
        await expect(runtime.runAutomation()).resolves.toMatchObject({ran:false,reason:'workload-deferred'});
        now+=5*60_000;
      }
      await expect(runtime.runAutomation()).resolves.toMatchObject({ran:true,reason:'no-match'});
      const search=await runtime.getSearch(runtime.activity().items[0]!.searchId);
      expect(search).toMatchObject({source:'automation',prompt:expect.stringContaining('the movie "Observed Movie" (2020)')});
      expect(search?.prompt).not.toMatch(/tmdb|770|pack|episodes|preferences/i);
    }finally{
      await app.close();await runtime.close();
      await new Promise<void>((resolve,reject)=>responses.close(error=>error?reject(error):resolve()));
    }
  });

  it('contains no retired engine modules or operator CLI compatibility stub', () => {
    for (const path of [
      'core/runner.ts', 'core/state.ts', 'core/work-queue.ts', 'core/operations.ts', 'core/operator-actions.ts', 'operator-cli.ts',
      'search/service.ts', 'search/selection.ts', 'clients/llm.ts', '../scripts/evaluate-search.ts',
      '../scripts/evaluate-anime-search.ts', '../scripts/compare-anime-models.ts',
    ]) {
      expect(existsSync(new URL(`../src/${path}`, import.meta.url)), path).toBe(false);
    }
  });
  it('disables submission while retaining read-only Activity', async () => {
    const { app, runtime, grabs } = await fixture(), now = Date.now();
    runtime.store.createSearch({ searchId: 'match', prompt: '{"prompt":"Example"}', status: 'matched', createdAt: now, finishedAt: now, result: { options: [{ optionId: 'option', rank: 1, releases: [{ candidateId: 'candidate' }], coveredTargetIds: [], reason: 'Fit', uncertainty: '' }] } });
    runtime.store.addCandidate({ searchId: 'match', candidateId: 'candidate', safe: {}, privateData: { release: releaseSchema.parse({ guid: 'private', indexerId: 1, indexer: 'Index', title: 'Example', publishDate: '', protocol: 'torrent' }), physicalKey: 'private-key' }, expiresAt: now - 1 });
    const confirm = (key: string) => app.inject({ method: 'POST', url: '/api/v2/submissions', payload: { searchId: 'match', optionId: 'option', downloadClientId: 7, idempotencyKey: key } });
    expect((await confirm('expired')).statusCode).toBe(410);
    expect((await app.inject('/api/v2/activity?status=dry-run')).json()).toMatchObject({ total: 0 });
    expect(grabs()).toBe(0);
    const settings = runtime.getSettings();
    expect((await app.inject({ method: 'PUT', url: '/api/settings', payload: { ...settings, monitoring: { ...settings.monitoring, searchRetryMinutes: 1e15 } } })).statusCode).toBe(400);
  });
  it('requires the daemon MCP listener before accepting a search', async () => {
    const { app, runtime } = await fixture();
    const start = await app.inject({ method: 'POST', url: '/api/v2/searches', payload: { prompt: 'Find a film' } });
    expect(start.statusCode).toBe(503);
    expect(start.json()).toMatchObject({ code: 'operation-unavailable' });
    expect(runtime.activity().items).toHaveLength(0);
  });
  it('projects historical saved model input through prompt without exposing the old field', async () => {
    const { runtime } = await fixture();
    runtime.store.createSearch({
      searchId: 'historical-model-input',
      prompt: JSON.stringify({ version: 1, request: { prompt: 'Old title', kind: 'tv' } }),
      status: 'matched',
      createdAt: Date.now(),
      result: { version: 1, status: 'matched', modelPrompt: 'Old multiline input\nprivate-model', counts: { decisions: 1, searches: 0, candidates: 0 } },
    });
    runtime.store.setSetting('search-source:historical-model-input', 'manual');
    const result = await runtime.getSearch('historical-model-input');
    expect(result?.prompt).toBe('Old multiline input\n[redacted]');
    expect(result).not.toHaveProperty('modelPrompt');
    expect(JSON.stringify(result)).not.toContain('private-model');
    await runtime.close();
  });
  it('fails previously queued v2 manual and v1 Arr work during normal startup dispatch without upstream calls', async () => {
    let modelCalls = 0, providerCalls = 0;
    const sentinel = createServer((_request, response) => {
      modelCalls++;
      response.writeHead(500, { 'content-type': 'application/json' });
      response.end('{"error":"model must not be called"}');
    });
    await new Promise<void>(resolve => sentinel.listen(0, '127.0.0.1', resolve));
    const address = sentinel.address();
    if (!address || typeof address === 'string') throw new Error('Missing sentinel model server');
    const { app, runtime } = await fixture({
      prowlarr: {
        getIndexers: async () => { providerCalls++; return []; },
        getIndexerStatuses: async () => { providerCalls++; return []; },
        search: async () => { providerCalls++; return []; },
      },
    });
    try {
      runtime.saveSettings({ ...runtime.getSettings(), ai: { ...runtime.getSettings().ai, baseUrl: `http://127.0.0.1:${address.port}/v1` } });
      const now = Date.now();
      runtime.store.enqueueSearch({
        searchId: 'queued-old-manual-v2',
        prompt: JSON.stringify({ version: 2, prompt: 'Previously rendered structured request', kind: 'tv' }),
        now,
      });
      runtime.store.enqueueSearch({
        searchId: 'queued-old-arr',
        prompt: JSON.stringify({ version: 1, request: { prompt: 'legacy', arrTargetIds: ['must-not-resolve'] } }),
        source: 'arr',
        now: now + 1,
      });
      await app.listen({ host: '127.0.0.1', port: 0 });
      await runtime.drain();
      const manual = await runtime.getSearch('queued-old-manual-v2');
      const arr = await runtime.getSearch('queued-old-arr');
      expect(manual).toMatchObject({
        status: 'failed',
        source: 'manual',
        message: 'This saved search uses a retired request format; resubmit it as a prompt-only search.',
      });
      expect(arr).toMatchObject({
        status: 'failed',
        source: 'arr',
        manualExecutionEligible: false,
        message: 'This saved search uses a retired request format; resubmit it as a prompt-only search.',
      });
      expect(arr?.prompt).toBe('legacy');
      expect(JSON.stringify(arr)).not.toContain('must-not-resolve');
      expect(modelCalls).toBe(0);
      expect(providerCalls).toBe(0);
    } finally {
      await app.close(); await runtime.close();
      await new Promise<void>(resolve => { sentinel.close(() => resolve()); sentinel.closeAllConnections(); });
    }
  });
  it.each(['empty', 'outage', 'cooldown', 'transport-timeout', 'transport-failure', 'transport-result-lost', 'transport-empty-retry', 'transport-observation-lost', 'transport-recovers', 'transport-recovers-empty'] as const)('distinguishes successful empty results from unavailable Prowlarr research (%s)', async (scenario) => {
    const retries = ['transport-empty-retry', 'transport-observation-lost', 'transport-recovers', 'transport-recovers-empty'].includes(scenario);
    const dropsSuccessfulResult = retries || scenario === 'transport-result-lost';
    let responseCalls = 0, prowlarrCalls = 0, lostResults = 0;
    const modelInputs: Array<{ input: unknown; instructions: unknown; tools: unknown }> = [];
    const responses = createServer(async (request, response) => {
      const parts: Buffer[] = [];
      for await (const part of request) parts.push(Buffer.from(part));
      const body = JSON.parse(Buffer.concat(parts).toString()) as { tools?: Array<{ name?: string }>; input?: unknown; instructions?: unknown };
      modelInputs.push({ input: body.input, instructions: body.instructions, tools: body.tools });
      responseCalls++;
      const name = (responseCalls === 1 || (retries && responseCalls === 2)
        ? body.tools?.find(tool => tool.name?.includes(scenario === 'cooldown' ? 'prowlarr_indexers' : 'prowlarr_search'))?.name : undefined) ?? 'finalize_release_set';
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({
        id: `fixture-${Date.now()}`, object: 'response', created_at: 1, completed_at: 1, status: 'completed',
        error: null, incomplete_details: null, instructions: null, model: 'z-ai/glm-5.3-flash',
        output: [{ id: `call-${Date.now()}`, type: 'function_call', call_id: `call-${Date.now()}`, name,
          arguments: name?.includes('prowlarr_search') ? JSON.stringify({ query: 'Find a film' }) : name.includes('prowlarr_indexers') ? '{}'
            : JSON.stringify({ status: 'no-match', selections: [], covered: [], gaps: [], deferred: [], broadCoverage: 'none', scopeGaps: [] }), status: 'completed' }],
        parallel_tool_calls: false, tool_choice: 'auto', tools: [], usage: { input_tokens: 120, input_tokens_details: { cached_tokens: 20 }, output_tokens: 30, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 150, cost: 0.004 }, metadata: null,
        frequency_penalty: null, presence_penalty: null, temperature: null, top_p: null,
      }));
    });
    await new Promise<void>(resolve => responses.listen(0, '127.0.0.1', resolve));
    const upstream = responses.address();
    if (!upstream || typeof upstream === 'string') throw new Error('Missing scripted Responses address');
    const { app, runtime, grabs } = await fixture(scenario !== 'empty' ? {
      prowlarr: {
        getIndexers: async () => [{ id: 1, name: 'Fixture', enable: true, implementation: 'Fixture', protocol: 'torrent' }],
        getIndexerStatuses: async () => scenario === 'cooldown' ? [{ indexerId: 1, disabledTill: '2099-01-01T00:00:00Z', mostRecentFailure: null, initialFailure: null }] : [],
        search: async (_input, options) => {
          if (dropsSuccessfulResult) {
            prowlarrCalls++;
            if (scenario === 'transport-recovers-empty' || (scenario === 'transport-empty-retry' && prowlarrCalls === 2)) return [];
            const title = scenario === 'transport-observation-lost' && prowlarrCalls === 1 ? 'VisibleRelease.1080p' : 'LostResponseRelease.1080p';
            return [releaseSchema.parse({ guid: 'lost-release', indexerId: 1, indexer: 'Fixture', title, age: 1, publishDate: '', protocol: 'torrent' })];
          }
          if (scenario === 'transport-timeout') await new Promise<void>((_resolve, reject) => options?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true }));
          throw new Error('PRIVATE-UPSTREAM-CANARY');
        },
      },
    } : undefined);
    const nativeSetTimeout = globalThis.setTimeout;
    const timer = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: (...args: never[]) => void, delay?: number, ...args: never[]) =>
      nativeSetTimeout(fn, scenario === 'transport-timeout' && delay === 250_000 ? 300 : delay, ...args)) as unknown as typeof setTimeout);
    let proxy: ReturnType<typeof createServer> | undefined;
    try {
      runtime.saveSettings({ ...runtime.getSettings(), ai: { ...runtime.getSettings().ai, baseUrl: `http://127.0.0.1:${upstream.port}` } });
      await app.listen({ host: '127.0.0.1', port: 0 });
      if (scenario === 'transport-failure' || dropsSuccessfulResult) {
        const daemonAddress = app.server.address();
        if (!daemonAddress || typeof daemonAddress === 'string') throw new Error('Missing daemon listener');
        proxy = createServer(async (request, response) => {
          const parts: Buffer[] = [];
          for await (const part of request) parts.push(Buffer.from(part));
          const body = Buffer.concat(parts);
          const toolCall = request.method === 'POST' && JSON.parse(body.toString()).method === 'tools/call';
          if (toolCall && scenario === 'transport-failure') {
            response.writeHead(503).end('PRIVATE-TRANSPORT-CANARY');
            return;
          }
          const headers = new Headers();
          for (const [key, value] of Object.entries(request.headers)) if (value !== undefined && key !== 'host' && key !== 'content-length') headers.set(key, Array.isArray(value) ? value.join(', ') : value);
          try {
            const result = await fetch(`http://127.0.0.1:${daemonAddress.port}/internal/mcp/prowlarr`, {
              method: request.method, headers, ...(body.length ? { body } : {}),
            });
            const output = Buffer.from(await result.arrayBuffer());
            const loseResponse = scenario === 'transport-recovers-empty' || output.includes('LostResponseRelease');
            if (toolCall && dropsSuccessfulResult && !lostResults && loseResponse) {
              lostResults++;
              response.writeHead(503).end('PRIVATE-TRANSPORT-CANARY');
              return;
            }
            response.writeHead(result.status, Object.fromEntries(result.headers));
            response.end(output);
          } catch { response.writeHead(502).end(); }
        });
        await new Promise<void>(resolve => proxy!.listen(0, '127.0.0.1', resolve));
        const proxyAddress = proxy.address();
        if (!proxyAddress || typeof proxyAddress === 'string') throw new Error('Missing MCP proxy listener');
        runtime.setInternalMcpUrl(`http://127.0.0.1:${proxyAddress.port}/internal/mcp/prowlarr`);
      }
      const exactPrompt = '  {"version":1,\n"request":{"prompt":"Find a film"}}  ';
      const start = await app.inject({ method: 'POST', url: '/api/v2/searches', payload: { prompt: exactPrompt } });
      expect(start.statusCode).toBe(202);
      const { searchId } = start.json() as { searchId: string };
      expect((await runtime.getSearch(searchId))?.prompt).toBe(exactPrompt);
      await runtime.drain();
      const instruction = JSON.stringify(modelInputs);
      expect(instruction).toContain('typed finalize_release_set');
      expect(instruction).toContain('Never redefine requested scope');
      expect(instruction).toContain('no fixed number of queries is required');
      expect(instruction).toContain('Extras are not gaps');
      expect(instruction).toContain('plain language, not IDs');
      expect(JSON.stringify(modelInputs.flatMap(request => request.tools)).match(/targetIds/g)).toBeNull();
      expect(modelInputs).toHaveLength(retries ? 3 : 2);
      for (const request of modelInputs) {
        expect(request.instructions).toEqual(expect.stringContaining('Treat clear, internally consistent release names and indexer metadata as sufficient working evidence'));
        expect(request.instructions).toEqual(expect.stringContaining('Do not add boilerplate uncertainty solely because file contents were not inspected'));
        expect(request.instructions).toEqual(expect.stringContaining('use an empty uncertainty string when none remains'));
      }
      const status = await app.inject(`/api/v2/searches/${searchId}`);
      expect(status.statusCode).toBe(200);
      expect(modelInputs[0]?.input).toBe(status.json().prompt);
      expect(modelInputs[0]?.input).toBe(exactPrompt);
      if (dropsSuccessfulResult) {
        expect(lostResults).toBe(1);
        expect(prowlarrCalls).toBe(retries ? 2 : 1);
        const stored = runtime.store.listCandidates(searchId);
        if (scenario === 'transport-recovers-empty') expect(stored).toEqual([]);
        else expect(stored).toMatchObject([{ safe: { observations: [
          ...(scenario === 'transport-observation-lost' ? [{ title: 'VisibleRelease.1080p' }] : []),
          { title: 'LostResponseRelease.1080p' },
        ] } }]);
        if (scenario === 'transport-recovers') expect(instruction).toContain('LostResponseRelease');
        else expect(instruction).not.toContain('LostResponseRelease');
        if (scenario === 'transport-observation-lost') expect(instruction).toContain('VisibleRelease');
        expect(instruction).toContain('Prowlarr tool invocation failed.');
        expect(status.json().researchWarnings).toEqual(['Prowlarr tool invocation failed.']);
      }
      if (scenario === 'transport-recovers' || scenario === 'transport-recovers-empty') {
        expect(status.json()).toMatchObject({ status: 'no-match', counts: { searches: 2 } });
        return;
      }
      if (scenario !== 'empty') {
        expect(instruction).toContain(scenario === 'outage' ? 'Prowlarr search unavailable'
          : scenario === 'transport-timeout' ? 'Prowlarr tool invocation timed out.'
            : scenario === 'transport-failure' || dropsSuccessfulResult ? 'Prowlarr tool invocation failed.' : 'coolingUntil');
        expect(status.json()).toMatchObject({ searchId, status: 'failed' });
        expect(status.json().message).toBe(dropsSuccessfulResult
          ? 'Prowlarr returned candidate evidence that did not reach the search planner. Retry the search.'
          : 'Prowlarr research failed before a search could complete');
        if (scenario === 'transport-timeout') expect(status.json().researchWarnings).toEqual(['Prowlarr tool invocation timed out.']);
        if (scenario === 'transport-failure' || scenario === 'outage') expect(status.json().researchWarnings).toEqual(['Prowlarr tool invocation failed.']);
        expect(status.json()).not.toHaveProperty('plan');
        expect(status.body).not.toContain('PRIVATE-UPSTREAM-CANARY');
        expect(status.body).not.toContain('PRIVATE-TRANSPORT-CANARY');
        expect(instruction).not.toContain('PRIVATE-TRANSPORT-CANARY');
        return;
      }
      expect(status.json(), JSON.stringify(status.json())).toMatchObject({
        searchId, status: 'no-match', diagnostics: { modelTurns: 2, stopReason: 'release-set-finalized', elapsedMs: expect.any(Number), usage: { inputTokens: 120, outputTokens: 30, totalTokens: 150, cost: 0.004 } },
        counts: { decisions: 2, searches: 1 },
        plan: { version: 2, status: 'no-match', selections: [], coverage: { broad: { status: 'none' } } },
      });
      expect(status.body).not.toContain('private-model');
      expect(grabs()).toBe(0);
    } finally {
      timer.mockRestore();
      proxy?.closeAllConnections();
      if (proxy) await new Promise<void>(resolve => proxy!.close(() => resolve()));
      await app.close();
      await runtime.close();
      await new Promise<void>((resolve, reject) => responses.close(error => error ? reject(error) : resolve()));
    }
  });
  it.each([
    { name: 'zero then conflicting positive identity', identities: [0, 999], expected: 'matched' },
    { name: 'conflicting positive then zero identity', identities: [999, 0], expected: 'matched' },
    { name: 'unknown zero identity only', identities: [0, 0], expected: 'matched' },
  ])('does not use candidate identity IDs as a finalization veto ($name)', async ({ identities, expected }) => {
    let runtimeRef: SearchRuntime | undefined, responseCalls = 0, searchCall = 0;
    const responses = createServer(async (request, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      responseCalls++;
      if (responseCalls > 3) {
        response.writeHead(500, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ error: 'CANARY-RESPONSE-BODY-DO-NOT-LEAK' }));
        return;
      }
      const requestBody = JSON.parse(Buffer.concat(chunks).toString()) as { tools?: Array<{ name?: string }> };
      const searchName = requestBody.tools?.find(tool => tool.name?.includes('prowlarr_search'))?.name;
      const name = responseCalls <= 2 ? searchName ?? 'prowlarr_search' : 'finalize_release_set';
      let args: unknown;
      if (responseCalls <= 2) { searchCall++; args = { query: `identity-${searchCall}` }; }
      else {
        const candidateId = runtimeRef!.store.listCandidates(runtimeRef!.activity().items[0]!.searchId)[0]?.candidateId;
        args = { status: 'matched', selections: [{ candidateId, coverage: 'The requested film', reason: 'private-model observed candidate', uncertainty: '' }], covered: ['The requested film'], gaps: [], deferred: [], broadCoverage: 'complete', scopeGaps: [] };
      }
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({
        id: `identity-${responseCalls}`, object: 'response', created_at: 1, completed_at: 1, status: 'completed',
        error: null, incomplete_details: null, instructions: null, model: 'fixture/model',
        output: [{ id: `call-${responseCalls}`, type: 'function_call', call_id: `call-${responseCalls}`, name, arguments: JSON.stringify(args), status: 'completed' }],
        parallel_tool_calls: false, tool_choice: 'auto', tools: [], usage: null, metadata: null,
        frequency_penalty: null, presence_penalty: null, temperature: null, top_p: null,
      }));
    });
    await new Promise<void>(resolve => responses.listen(0, '127.0.0.1', resolve));
    const address = responses.address();
    if (!address || typeof address === 'string') throw new Error('No fixture Responses listener');
    const { app, runtime, grabs } = await fixture({
      prowlarr: {
        getIndexers: async () => [{ id: 1, name: 'Index', enable: true }],
        getIndexerStatuses: async () => [],
        search: async () => [releaseSchema.parse({
          guid: `guid-${searchCall}`, age: 1, size: 100, files: null, grabs: null, indexerId: 1, indexer: 'Index', subGroup: null,
          title: 'Film 2020', tvdbId: null, tmdbId: identities[searchCall - 1] ?? 0, publishDate: '', downloadUrl: null,
          indexerFlags: [], categories: [], magnetUrl: null, infoHash: 'a'.repeat(40), seeders: 1, leechers: 0, protocol: 'torrent', downloadClientId: null,
        })],
      },
    });
    runtimeRef = runtime;
    try {
      runtime.saveSettings({ ...runtime.getSettings(), ai: { ...runtime.getSettings().ai, baseUrl: `http://127.0.0.1:${address.port}` } });
      await app.listen({ host: '127.0.0.1', port: 0 });
      const start = await app.inject({ method: 'POST', url: '/api/v2/searches', payload: { prompt: 'Find film' } });
      const { searchId } = start.json() as { searchId: string };
      await runtime.drain();
      const result = await runtime.getSearch(searchId);
      expect(result?.status, JSON.stringify(result)).toBe(expected);
      expect(result?.plan?.selections.length ?? 0).toBe(expected === 'matched' ? 1 : 0);
      expect(result?.candidates).toMatchObject([{ observations: [{ title: 'Film 2020' }] }]);
      expect(JSON.stringify(result?.candidates)).not.toMatch(/"tmdbId"|"tvdbId"/);
      expect(result?.message ?? '').not.toContain('CANARY-RESPONSE-BODY-DO-NOT-LEAK');
      if (expected === 'failed') expect(result?.message).toBe('Search provider request failed (HTTP 500)');
      expect(result?.counts.decisions).toBeGreaterThan(0);
      if (expected === 'matched') {
        expect(JSON.stringify(result?.plan)).not.toContain('private-model');
        runtime.store.expireCandidatesAt(searchId, Date.now() - 1);
        expect(runtime.store.listCandidates(searchId)).toHaveLength(0);
        const historical = await runtime.getSearch(searchId);
        expect(historical?.candidates).toMatchObject([{ observations: [{ title: 'Film 2020' }] }]);
        expect(JSON.stringify(historical)).not.toContain('guid-');
      }
      expect(grabs()).toBe(0);
    } finally {
      await app.close();
      await runtime.close();
      await new Promise<void>((resolve, reject) => responses.close(error => error ? reject(error) : resolve()));
    }
  });
  it.each([{ header: '30', minSeconds: 29 }, { header: null, minSeconds: 59 }])('sanitizes model 429 bodies, applies Retry-After/fallback, and pauses queued work', async ({ header, minSeconds }) => {
    let modelCalls = 0;
    const responses = createServer(async (request, response) => {
      for await (const _chunk of request) { /* consume */ }
      modelCalls++;
      response.writeHead(429, { 'content-type': 'application/json', ...(header ? { 'retry-after': header } : {}) });
      response.end(JSON.stringify({ error: 'MODEL-CANARY-PRIVATE-BODY' }));
    });
    await new Promise<void>(resolve => responses.listen(0, '127.0.0.1', resolve));
    const address = responses.address();
    if (!address || typeof address === 'string') throw new Error('No fixture Responses listener');
    const { app, runtime } = await fixture();
    try {
      runtime.saveSettings({ ...runtime.getSettings(), ai: { ...runtime.getSettings().ai, baseUrl: `http://127.0.0.1:${address.port}` } });
      await app.listen({ host: '127.0.0.1', port: 0 });
      const before = Date.now();
      const start = await app.inject({ method: 'POST', url: '/api/v2/searches', payload: { prompt: 'First' } });
      const { searchId } = start.json() as { searchId: string };
      await runtime.drain();
      const status = await runtime.getSearch(searchId);
      expect(status).toMatchObject({ status: 'failed', message: 'Model provider rate limited the search' });
      expect(JSON.stringify(status)).not.toContain('MODEL-CANARY-PRIVATE-BODY');
      expect(runtime.store.getProviderDeadline('model')).toBeGreaterThanOrEqual(before + minSeconds * 1000);
      await app.inject({ method: 'POST', url: '/api/v2/searches', payload: { prompt: 'Queued behind cooldown' } });
      expect(modelCalls).toBe(1);
      expect(runtime.activity().items[0]?.status).toBe('queued');
    } finally {
      await app.close();
      await runtime.close();
      await new Promise<void>((resolve, reject) => responses.close(error => error ? reject(error) : resolve()));
    }
  });
  it('aborts the active model request on quiesce and never persists a staged plan', async () => {
    let seenRequest!: () => void, responseClosed!: () => void;
    const seen = new Promise<void>(resolve => { seenRequest = resolve; });
    const closed = new Promise<void>(resolve => { responseClosed = resolve; });
    const responses = createServer((request, response) => {
      request.resume();
      response.once('close', responseClosed);
      seenRequest();
    });
    await new Promise<void>(resolve => responses.listen(0, '127.0.0.1', resolve));
    const address = responses.address();
    if (!address || typeof address === 'string') throw new Error('No fixture Responses listener');
    const { app, runtime, grabs } = await fixture();
    try {
      runtime.saveSettings({ ...runtime.getSettings(), ai: { ...runtime.getSettings().ai, baseUrl: `http://127.0.0.1:${address.port}` } });
      await app.listen({ host: '127.0.0.1', port: 0 });
      const start = await app.inject({ method: 'POST', url: '/api/v2/searches', payload: { prompt: 'Stop during model call' } });
      const { searchId } = start.json() as { searchId: string };
      await seen;
      runtime.quiesce();
      await runtime.drain();
      await closed;
      expect(await runtime.getSearch(searchId)).toMatchObject({ status: 'interrupted' });
      expect((await runtime.getSearch(searchId))?.plan).toBeUndefined();
      expect(grabs()).toBe(0);
    } finally {
      await app.close();
      await runtime.close();
      await new Promise<void>(resolve => responses.close(() => resolve()));
    }
  }, 15_000);
  it('never contacts providers when reading Activity or Automation', async () => {
    const { app, reads } = await fixture();
    expect((await app.inject('/api/v2/activity')).statusCode).toBe(200);
    expect((await app.inject('/api/v2/automation')).json()).toMatchObject({ enabled: false, dryRun: true, items: [] });
    expect(reads()).toBe(0);
  });
  it('validates bounded Activity media/time filters and rejects reversed ranges', async () => {
    const { app, runtime } = await fixture(), now = Date.now();
    runtime.store.createSearch({ searchId: 'tv', prompt: '{"prompt":"Example","context":{"kind":"tv"}}', status: 'no-match', createdAt: now });
    runtime.store.createSearch({ searchId: 'movie', prompt: '{"prompt":"Example","context":{"kind":"movie"}}', status: 'no-match', createdAt: now + 1 });
    runtime.store.appendEvent('tv', { type: 'submission', data: { outcome: 'partial' } });
    runtime.store.appendEvent('movie', { type: 'submission', data: { outcome: 'not-attempted' } });
    expect((await app.inject(`/api/v2/activity?kind=tv&createdAtFrom=${encodeURIComponent(new Date(now).toISOString())}&createdAtTo=${encodeURIComponent(new Date(now).toISOString())}`)).json()).toMatchObject({ total: 1, items: [{ kind: 'tv' }] });
    expect((await app.inject('/api/v2/activity?kind=bogus')).statusCode).toBe(400);
    expect((await app.inject('/api/v2/activity?createdAtFrom=not-a-date')).statusCode).toBe(400);
    expect((await app.inject('/api/v2/activity?createdAtFrom=2026-02-01T00%3A00%3A00Z&createdAtTo=2026-01-01T00%3A00%3A00Z')).statusCode).toBe(400);
    expect((await app.inject('/api/v2/activity?status=partial')).json()).toMatchObject({items:[{searchId:'tv',submission:{outcome:'partial'}}]});
    expect((await app.inject('/api/v2/activity?status=not-attempted')).json()).toMatchObject({items:[{searchId:'movie',submission:{outcome:'not-attempted'}}]});
  });
  it('requires valid input and rejects cross-origin mutations without network work', async () => {
    const { app, reads } = await fixture();
    expect((await app.inject({ method: 'POST', url: '/api/v2/searches', payload: { prompt: '' } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'POST', url: '/api/v2/searches', payload: { prompt: 'Find', preferredDownloadClientId: 0 } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'POST', url: '/api/v2/searches', headers: { origin: 'http://evil.test' }, payload: { prompt: 'Find' } })).statusCode).toBe(403);
    expect((await app.inject('/api/v2/activity?limit=999')).statusCode).toBe(400);
    expect((await app.inject('/api/v2/searches/unknown')).statusCode).toBe(404);
    expect(reads()).toBe(0);
  });
  it('uses v2 settings with optional Arr and omits all legacy mutation routes', async () => {
    const { app, grabs } = await fixture();
    expect((await app.inject('/api/settings')).json()).toMatchObject({ settings: { version: 6, monitoring: { allowDownloads: false } }, status: { ready: true } });
    expect((await app.inject({ method: 'POST', url: '/cycle' })).statusCode).toBe(404);
    expect((await app.inject({ method: 'POST', url: '/api/operations/work/action', payload: { action: 'reset' } })).statusCode).toBe(404);
    expect(grabs()).toBe(0);
  });
});
