import { describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openSearchStore } from '../src/search/store';

describe('execution journal', () => {
  it('writes automation grace atomically with sending and clears its own grace on rejection', () => {
    const dir=mkdtempSync(join(tmpdir(),'execution-grace-')),path=join(dir,'search.db');
    let store = openSearchStore(path);
    try {
      const now=1_800_000_000_000;
      store.createExecution({id:'auto-exec',key:'auto-key',hash:'hash',searchId:'auto-search',planId:'plan',version:2,payload:{},children:[{candidateId:'candidate',physicalKey:'physical',state:'prepared'}],owner:'owner',now,leaseUntil:now+30_000});
      const grace={mediaKey:'sonarr:show',graceUntil:now+30*60_000,attempt:{startedAt:now,targetKeys:['episode-1'],failureBackoffMinMs:60_000,failureBackoffMaxMs:10*60_000}};
      store.setAutomationAttempt('episode-1',{lastAttempt:now,failCount:1,deadline:now+120*60_000,graceUntil:0,physicalKey:'auto-search'});
      expect(store.updateExecutionChild('auto-exec','owner',now,0,'sending',undefined,grace)).toBe(true);
      store.close();store=openSearchStore(path);
      expect(store.getMediaGrace('sonarr:show',now)).toBe(grace.graceUntil);
      expect(store.updateExecutionChild('auto-exec','owner',now+1,0,'rejected',undefined,grace)).toBe(true);
      store.close();store=openSearchStore(path);
      expect(store.recoverExecutions(now+30_000)).toBe(1);
      expect(store.execution('auto-exec')?.outcome).toBe('rejected');
      expect(store.getMediaGrace('sonarr:show',now+30_000)).toBeNull();
      expect(store.getAutomationAttempt('episode-1')).toMatchObject({deadline:now+1+2*60_000,failCount:2});
    } finally {store.close();rmSync(dir,{recursive:true,force:true});}
  });
  it('preserves a retryable stop and media grace through execution recovery', () => {
    const store = openSearchStore(':memory:');
    const now = 1_800_000_000_000;
    store.createExecution({ id: 'retryable-crash', key: 'automation:search', hash: 'hash', searchId: 'search', planId: 'plan', version: 2, payload: { automationMediaKey: 'sonarr:show' }, children: [{ candidateId: 'c1', physicalKey: 'p1', state: 'prepared' }, { candidateId: 'c2', physicalKey: 'p2', state: 'prepared' }], owner: 'owner', now, leaseUntil: now + 30_000 });
    expect(store.markExecutionRetryable('retryable-crash', 'owner', now, true)).toBe(true);
    const grace = { mediaKey: 'sonarr:show', graceUntil: now + 30 * 60_000 };
    expect(store.updateExecutionChild('retryable-crash', 'owner', now + 1, 0, 'sending', undefined, grace)).toBe(true);
    expect(store.updateExecutionChild('retryable-crash', 'owner', now + 2, 0, 'submitted', undefined, grace)).toBe(true);
    expect(store.recoverExecutions(now + 30_000)).toBe(1);
    expect(store.execution('retryable-crash')?.receipt).toMatchObject({ retryable: true });
    expect(store.getMediaGrace('sonarr:show', now + 30_000)).not.toBeNull();
    store.close();
  });
  it('reconciles a retryable stop after reopening the journal', () => {
    const dir = mkdtempSync(join(tmpdir(), 'execution-retry-reconcile-')), path = join(dir, 'search.db');
    let store = openSearchStore(path);
    try {
      const now = 1_800_000_000_000, searchId = 'auto-search', target = 'sonarr:source:4:40:41';
      store.enqueueSearch({ searchId, prompt: 'scheduled', now, source: 'automation', context: { targetKeys: [target], priorFailures: { [target]: 1 }, retryBackoffMinMs: 30 * 60_000, retryBackoffMaxMs: 1440 * 60_000 } });
      store.claimAutomationSearchById(searchId, 'owner', now, 1000);
      store.setAutomationAttempt(target, { lastAttempt: now, failCount: 1, deadline: now + 30 * 60_000, graceUntil: 0, physicalKey: searchId });
      store.finishSearch(searchId, 'matched', { version: 1, status: 'matched', counts: { decisions: 0, searches: 0, candidates: 0 } }, now);
      store.createExecution({ id: 'auto-exec', key: `automation:${searchId}`, hash: 'hash', searchId, planId: 'plan', version: 2, payload: { automationMediaKey: 'sonarr:show' }, children: [{ candidateId: 'c1', physicalKey: 'p1', state: 'prepared' }, { candidateId: 'c2', physicalKey: 'p2', state: 'prepared' }], owner: 'owner', now, leaseUntil: now + 30_000 });
      const grace = { mediaKey: 'sonarr:show', graceUntil: now + 30 * 60_000 };
      expect(store.updateExecutionChild('auto-exec', 'owner', now + 1, 0, 'sending', undefined, grace)).toBe(true);
      expect(store.updateExecutionChild('auto-exec', 'owner', now + 2, 0, 'submitted', undefined, grace)).toBe(true);
      expect(store.markExecutionRetryable('auto-exec', 'owner', now + 3, true)).toBe(true);
      store.close();
      store = openSearchStore(path);
      expect(store.recoverExecutions(now + 30_000)).toBe(1);
      expect(store.execution('auto-exec')?.receipt).toMatchObject({ retryable: true });
      expect(store.reconcileAutomationRetries(now + 30_001)).toBe(1);
      expect(store.getAutomationAttempt(target)).toMatchObject({ failCount: 2, deadline: now + 3 + 60 * 60_000 });
      expect(store.getMediaGrace('sonarr:show', now + 30_001)).not.toBeNull();
    } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
  });
  it('clears a seeded streak when a successful execution is recovered', () => {
    const dir = mkdtempSync(join(tmpdir(), 'execution-success-reconcile-')), path = join(dir, 'search.db');
    let store = openSearchStore(path);
    try {
      const now = 1_800_000_000_000, searchId = 'auto-success', target = 'sonarr:source:4:40:41';
      store.enqueueSearch({ searchId, prompt: 'scheduled', now, source: 'automation', context: { targetKeys: [target], priorFailures: { [target]: 2 }, retryBackoffMinMs: 30 * 60_000, retryBackoffMaxMs: 1440 * 60_000, searchRetryMs: 120 * 60_000 } });
      store.claimAutomationSearchById(searchId, 'owner', now, 1000);
      store.setAutomationAttempt(target, { lastAttempt: now, failCount: 2, deadline: now + 30 * 60_000, graceUntil: 0, physicalKey: searchId });
      store.finishSearch(searchId, 'matched', { version: 1, status: 'matched', counts: { decisions: 0, searches: 0, candidates: 0 } }, now);
      store.createExecution({ id: 'auto-exec', key: `automation:${searchId}`, hash: 'hash', searchId, planId: 'plan', version: 2, payload: { automationMediaKey: 'sonarr:show' }, children: [{ candidateId: 'c1', physicalKey: 'p1', state: 'prepared' }], owner: 'owner', now, leaseUntil: now + 30_000 });
      const grace = { mediaKey: 'sonarr:show', graceUntil: now + 30 * 60_000 };
      expect(store.updateExecutionChild('auto-exec', 'owner', now + 1, 0, 'sending', undefined, grace)).toBe(true);
      expect(store.updateExecutionChild('auto-exec', 'owner', now + 2, 0, 'submitted', undefined, grace)).toBe(true);
      store.close();
      store = openSearchStore(path);
      expect(store.recoverExecutions(now + 45 * 60_000)).toBe(1);
      expect(store.reconcileAutomationRetries(now + 45 * 60_000 + 1)).toBe(1);
      expect(store.getAutomationAttempt(target)).toMatchObject({ failCount: 0, deadline: now + 30 * 60_000 });
      expect(store.getMediaGrace('sonarr:show', now + 45 * 60_000)).toBeNull();
    } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
  });
  it.each([false, true])('reconciles an undone send without its provisional grace (earlier submission: %s)', priorSend => {
    const dir = mkdtempSync(join(tmpdir(), 'execution-undo-reconcile-')), path = join(dir, 'search.db');
    let store = openSearchStore(path);
    try {
      const now = 1_800_000_000_000, searchId = 'auto-undo', target = 'sonarr:source:4:40:41', index = priorSend ? 1 : 0;
      store.enqueueSearch({ searchId, prompt: 'scheduled', now, source: 'automation', context: { targetKeys: [target], priorFailures: { [target]: 1 }, retryBackoffMinMs: 30 * 60_000, retryBackoffMaxMs: 1440 * 60_000, searchRetryMs: 120 * 60_000 } });
      store.claimAutomationSearchById(searchId, 'owner', now, 1000);
      store.setAutomationAttempt(target, { lastAttempt: now, failCount: 1, deadline: now + 30 * 60_000, graceUntil: 0, physicalKey: searchId });
      store.finishSearch(searchId, 'matched', { version: 1, status: 'matched', counts: { decisions: 0, searches: 0, candidates: 0 } }, now);
      const children = Array.from({ length: priorSend ? 2 : 1 }, (_, i) => ({ candidateId: `c${i}`, physicalKey: `p${i}`, state: 'prepared' as const }));
      store.createExecution({ id: 'auto-exec', key: `automation:${searchId}`, hash: 'hash', searchId, planId: 'plan', version: 2, payload: { automationMediaKey: 'sonarr:show' }, children, owner: 'owner', now, leaseUntil: now + 30_000 });
      expect(store.acquireLease('automation-pass', 'pass', now, 900_000)).toBe(true);
      const grace = { mediaKey: 'sonarr:show', passOwner: 'pass', graceUntil: now + 30 * 60_000, attempt: { startedAt: now, targetKeys: [target], failureBackoffMinMs: 30 * 60_000, failureBackoffMaxMs: 1440 * 60_000 } };
      if (priorSend) {
        expect(store.updateExecutionChild('auto-exec', 'owner', now + 1, 0, 'sending', undefined, grace)).toBe(true);
        expect(store.updateExecutionChild('auto-exec', 'owner', now + 2, 0, 'submitted', undefined, grace)).toBe(true);
      }
      const provisional = { ...grace, graceUntil: now + 45 * 60_000 };
      const marked = store.beginAutomationSend('auto-exec', 'owner', index, () => now + 3, now + 15_000, () => undefined, () => provisional);
      if (typeof marked !== 'object' || !('started' in marked)) throw new Error('Sending intent was not recorded');
      expect(store.resetUnsentAutomationChild('auto-exec', 'owner', index, () => now + 4, marked.started)).toBe(true);
      store.close();
      store = openSearchStore(path);
      expect(store.recoverExecutions(now + 200 * 60_000)).toBe(1);
      if (priorSend) expect(store.execution('auto-exec')?.graceUntil).toBe(now + 30 * 60_000);
      expect(store.reconcileAutomationRetries(now + 200 * 60_000 + 1)).toBe(1);
      expect(store.getAutomationAttempt(target)).toMatchObject(priorSend
        ? { failCount: 0, deadline: now + 30 * 60_000 }
        : { failCount: 0, deadline: now + 30_000 + 120 * 60_000 });
    } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
  });
  it('retains grace for a possibly accepted send recovered after process restart', () => {
    const dir=mkdtempSync(join(tmpdir(),'execution-recovery-grace-')),path=join(dir,'search.db');
    let store=openSearchStore(path);
    try {
      store.createExecution({id:'auto-crash',key:'crash-key',hash:'hash',searchId:'auto-search',planId:'plan',version:2,payload:{},children:[{candidateId:'candidate',physicalKey:'physical',state:'prepared'}],owner:'owner',now:100,leaseUntil:200});
      store.setAutomationAttempt('movie-7',{lastAttempt:100,failCount:0,deadline:720_000,graceUntil:0,physicalKey:'auto-search'});
      store.updateExecutionChild('auto-crash','owner',101,0,'sending',undefined,{mediaKey:'radarr:movie:7',graceUntil:180_000,attempt:{startedAt:100,targetKeys:['movie-7'],failureBackoffMinMs:60_000,failureBackoffMaxMs:600_000}});
      store.close();store=openSearchStore(path);
      expect(store.recoverExecutions(201)).toBe(1);
      expect(store.execution('auto-crash')?.children[0]?.state).toBe('uncertain');
      expect(store.getMediaGrace('radarr:movie:7',201)).toBe(180_000);
      expect(store.getAutomationAttempt('movie-7')?.deadline).toBe(180_000);
    } finally {store.close();rmSync(dir,{recursive:true,force:true});}
  });
  it.each([false,true])('undoes only the unsent child’s scheduling changes (earlier submission: %s)', priorSend => {
    const store = openSearchStore(':memory:');
    try {
      const now=1_000, leaseUntil=31_000, initialDeadline=61_000;
      const attempt={startedAt:now,targetKeys:['target'],failureBackoffMinMs:60_000,failureBackoffMaxMs:600_000};
      const grace={mediaKey:'movie',passOwner:'pass',graceUntil:181_000,attempt};
      const children=Array.from({length:priorSend?2:1},(_,i)=>({candidateId:`c${i}`,physicalKey:`physical${i}`,state:'prepared' as const}));
      expect(store.acquireLease('automation-pass','pass',now,900_000)).toBe(true);
      store.setAutomationAttempt('target',{lastAttempt:now,failCount:1,deadline:initialDeadline,graceUntil:0,physicalKey:'search'});
      expect(store.createExecution({id:'exec',key:'key',hash:'hash',searchId:'search',planId:'plan',version:2,payload:{automationMediaKey:grace.mediaKey},children,owner:'owner',now,leaseUntil})).toBe('created');
      if(priorSend) {
        expect(store.updateExecutionChild('exec','owner',now+1,0,'sending',undefined,grace)).toBe(true);
        expect(store.updateExecutionChild('exec','owner',now+2,0,'submitted',undefined,grace)).toBe(true);
      }
      const index=priorSend?1:0, provisional={...grace,graceUntil:200_000};
      const marked=store.beginAutomationSend('exec','owner',index,()=>now+3,now+15_000,()=>undefined,()=>provisional);
      if(typeof marked!=='object'||!('started' in marked))throw new Error('Sending intent was not recorded with an undo checkpoint');
      expect(store.getAutomationAttempt('target')?.deadline).toBe(provisional.graceUntil);
      expect(store.resetUnsentAutomationChild('exec','owner',index,()=>now+16_000,marked.started)).toBe(true);
      expect(store.execution('exec')?.children[index]?.state).toBe('prepared');
      expect(store.createExecution({id:'other',key:'other',hash:'hash',searchId:'other',planId:'plan',version:2,payload:{},children:[children[index]!],owner:'other',now:now+16_000,leaseUntil})).toBe('busy');
      expect(store.recoverExecutions(leaseUntil)).toBe(1);
      expect(store.execution('exec')?.outcome).toBe(priorSend?'partial':'not-attempted');
      expect(store.getMediaGrace(grace.mediaKey,leaseUntil)).toBe(priorSend?grace.graceUntil:null);
      expect(store.getAutomationAttempt('target')).toMatchObject({deadline:priorSend?grace.graceUntil:initialDeadline,failCount:1});
    } finally { store.close(); }
  });
  it('recovers only expired operation ownership and never replays sending children', () => {
    const dir=mkdtempSync(join(tmpdir(),'execution-journal-')),path=join(dir,'search.db');
    let store = openSearchStore(path);
    try {
      store.createExecution({ id: 'op', key: 'key', hash: 'h', searchId: 's', planId: 'p', version: 2, payload: {boundReleases:[{downloadUrl:'private'}]}, children: [
        { candidateId: 'a', physicalKey: 'physical-a', state: 'sending' },
        { candidateId: 'b', physicalKey: 'physical-b', state: 'prepared' },
      ], owner: 'owner', now: 100, leaseUntil: 200 });
      store.close();
      store=openSearchStore(path);
      expect(store.recoverExecutions(199)).toBe(0);
      expect(store.recoverExecutions(200)).toBe(1);
      expect(store.execution('op')?.children.map(child => child.state)).toEqual(['uncertain', 'not-attempted']);
      expect(store.executionByKey('key')?.outcome).toBe('uncertain');
      expect(JSON.stringify(store.executionByKey('key'))).not.toContain('private');
      expect(store.executionByKey('key')?.receipt).toMatchObject({outcome:'uncertain'});
    } finally { store.close(); rmSync(dir,{recursive:true,force:true}); }
  });
  it('strips private release locators at terminal state and retains a bounded idempotency tombstone',()=>{
    const store=openSearchStore(':memory:');
    try {
      store.createExecution({id:'terminal',key:'old-key',hash:'hash',searchId:'s',planId:'p',version:2,payload:{boundReleases:[{magnetUrl:'magnet:secret'}]},children:[{candidateId:'c',physicalKey:'p',state:'prepared'}],owner:'owner',now:100,leaseUntil:100_000});
      store.updateExecutionChild('terminal','owner',101,0,'sending');
      store.updateExecutionChild('terminal','owner',102,0,'uncertain');
      store.finishExecution('terminal','owner',103,'uncertain',{outcome:'uncertain'});
      expect(JSON.stringify(store.execution('terminal'))).not.toContain('magnet:secret');
      store.maintain(31*86_400_000);
      expect(store.execution('terminal')).toBeNull();
      expect(store.createExecution({id:'again',key:'old-key',hash:'hash',searchId:'s',planId:'p',version:2,payload:{},children:[{candidateId:'c',physicalKey:'p',state:'prepared'}],owner:'again',now:31*86_400_000,leaseUntil:31*86_400_000+1000})).toBe('conflict');
    } finally {store.close();}
  });
  it('fences an expired owner and atomically reserves overlapping physical releases',()=>{
    const store=openSearchStore(':memory:');
    try {
      const first=store.createExecution({id:'one',key:'one-key',hash:'one-hash',searchId:'s',planId:'p',version:2,payload:{},children:[{candidateId:'a',physicalKey:'same',state:'prepared'}],owner:'owner-a',now:10,leaseUntil:20});
      expect(first).toBe('created');
      expect(store.createExecution({id:'two',key:'two-key',hash:'two-hash',searchId:'s',planId:'p',version:2,payload:{},children:[{candidateId:'b',physicalKey:'same',state:'prepared'}],owner:'owner-b',now:11,leaseUntil:21})).toBe('busy');
      expect(store.updateExecutionChild('one','owner-a',21,0,'sending')).toBe(false);
      expect(store.renewExecution('one','owner-a',21,30)).toBe(false);
    } finally {store.close();}
  });
  it('checks expiry at claim time rather than the earlier execution timestamp',()=>{
    const store=openSearchStore(':memory:');
    try {
      store.saveExecutionPreparation('confirmation','s',100,{});
      const outcome=store.createExecution({id:'op',key:'key',hash:'hash',searchId:'s',planId:'p',version:2,payload:{confirmationId:'confirmation'},children:[{candidateId:'c',physicalKey:'p',state:'prepared'}],owner:'owner',now:99,leaseUntil:30_099},()=>100);
      expect(outcome).toBe('confirmation-expired');
      expect(store.executionByKey('key')).toBeNull();
    } finally {store.close();}
  });
});
