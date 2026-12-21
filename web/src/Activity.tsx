import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Activity as ActivityIcon, ArrowRight, CheckCircle2, ChevronRight, Clock3, Database, Download, Film, Radio, RefreshCw, Search as SearchIcon, Settings as Gear, ShieldCheck, Tv } from 'lucide-react'
import type { Settings } from './types'
import { sourceLabel, statusLabel } from './labels'
import { HealthBadge, serviceHealth, type HealthResponse } from './Health'

type ActivityItem = { searchId: string; prompt: string; title?: string; status: string; createdAt: string; source: 'manual' | 'automation' | 'arr' | 'acquisition'; kind?: 'tv' | 'movie'; counts?: { candidates: number }; submission?: { outcome: string } }
type AutomationItem = { targetId: string; titleId: string; title: string; kind: 'tv' | 'movie'; seasonNumber?: number; episodeNumber?: number; status: string; eligible: boolean; observedAt?: string; metadataAirDate?: string; eligibleAt?: string; nextAttemptAt?: string; lastAttemptAt?: string }
type Automation = { enabled: boolean; allowDownloads?: boolean; dryRun: boolean; running: boolean; executionBlocked?: boolean; executionBlockedReason?: 'automation-disabled' | 'downloads-not-activated' | 'dry-run' | string; airingDelayMinutes?: number; providers: Array<{ provider: string; known: boolean; observedAt?: string; error?: string; unidentifiedQueueRows: number; unknownSeriesIds?: string[] }>; items: AutomationItem[]; airingOffsets: Array<{ titleId: string; title: string; hoursEarly: number }> }
const date = (value?: string) => value && Number.isFinite(Date.parse(value)) ? new Date(value).toLocaleString() : 'Not observed yet'
const watchTimeOptions = { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' } as const
const watchTime = new Intl.DateTimeFormat(undefined, watchTimeOptions)
const watchTimeWithYear = new Intl.DateTimeFormat(undefined, { ...watchTimeOptions, year: 'numeric' })
function shortWatchDate(value: string) {
  const time = new Date(value)
  if (!Number.isFinite(time.getTime())) return 'Unknown time'
  return (time.getFullYear() === new Date().getFullYear() ? watchTime : watchTimeWithYear).format(time)
}
const automationStatusLabel: Record<string, string> = {
  missing: 'Missing', downloading: 'Downloading', grace: 'Waiting for import', cooldown: 'Retry cooldown',
  backoff: 'Retry backoff', upcoming: 'Upcoming', 'no-air-date': 'No air date', 'waiting-for-radarr': 'Waiting for Radarr',
}
const waitingStatuses = new Set(['upcoming', 'no-air-date', 'waiting-for-radarr'])
const isWaitingItem = (item: AutomationItem) => waitingStatuses.has(item.status)
const activityStatusOptions = ['queued', 'running', 'matched', 'no-match', 'needs-input', 'budget-exhausted', 'failed', 'interrupted', 'dry-run', 'submitted', 'partial', 'rejected', 'uncertain', 'not-attempted', 'deferred'] as const

export function ActivityPage({ onOpenSearch }: { onOpenSearch(id: string): void }) {
  const [items, setItems] = useState<ActivityItem[]>([]), [total, setTotal] = useState<number | null>(null)
  const [q, setQ] = useState(''), [source, setSource] = useState(''), [status, setStatus] = useState('')
  const [kind, setKind] = useState(''), [createdAtFrom, setCreatedAtFrom] = useState(''), [createdAtTo, setCreatedAtTo] = useState('')
  const [offset, setOffset] = useState(0), [loading, setLoading] = useState(true), [error, setError] = useState('')
  const [retryVersion, setRetryVersion] = useState(0)
  const [retention, setRetention] = useState({ days: 30, maxEntries: 10000 })
  const [unlabeled, setUnlabeled] = useState(0)
  const [labeling, setLabeling] = useState(false), [labelNotice, setLabelNotice] = useState('')
  useEffect(() => {
    const controller = new AbortController()
    setLoading(true)
    setError('')
    setTotal(null)
    const params = new URLSearchParams({ limit: '50', offset: String(offset) })
    for (const [key, value] of Object.entries({ q, source, status, kind, createdAtFrom: createdAtFrom ? new Date(`${createdAtFrom}T00:00:00`).toISOString() : '', createdAtTo: createdAtTo ? new Date(`${createdAtTo}T23:59:59.999`).toISOString() : '' })) if (value) params.set(key, value)
    fetch(`/api/v2/activity?${params}`, { signal: controller.signal }).then(async response => {
      if (!response.ok) throw new Error('Activity could not be loaded.')
      const data = await response.json()
      if (controller.signal.aborted) return
      setItems(data.items); setTotal(data.total); setUnlabeled(data.unlabeled ?? 0); setRetention(data.retention ?? { days: 30, maxEntries: 10000 }); setError('')
    }).catch(failure => { if (!controller.signal.aborted) setError(failure instanceof Error ? failure.message : 'Activity could not be loaded.') })
      .finally(() => { if (!controller.signal.aborted) setLoading(false) })
    return () => controller.abort()
  }, [q, source, status, kind, createdAtFrom, createdAtTo, offset, retryVersion])
  async function generateLabels() {
    if (labeling) return
    setLabeling(true); setLabelNotice('')
    try {
      const response = await fetch('/api/v2/activity/labels', { method: 'POST' })
      if (!response.ok) throw new Error()
      const result = await response.json() as { labeled?: number; remaining?: number; busy?: boolean }
      if (result.busy) setLabelNotice('A search or label job is running, or the model is cooling down. Try again shortly.')
      else setLabelNotice(`${result.labeled ?? 0} ${result.labeled === 1 ? 'title' : 'titles'} generated.${result.remaining ? ` ${result.remaining} remaining.` : ''}`)
      setRetryVersion(version => version + 1)
    } catch { setLabelNotice('Titles could not be generated. Try again.') }
    finally { setLabeling(false) }
  }
  return <>
     <Heading title="Activity" intro="A record of searches, recommendations, and per-release submission outcomes."/>
    <div className="activity-layout"><div className="ops-page"><div className="ops-list-card">
      <div className="ops-controls activity-filters">
        <label className="field">Filter searches<input value={q} onChange={event => { setQ(event.target.value); setOffset(0) }} placeholder="Search request"/></label>
        <label className="field">Source<select value={source} onChange={event => { setSource(event.target.value); setOffset(0) }}><option value="">All sources</option><option value="manual">Manual</option><option value="automation">Automation</option><option value="acquisition">Acquisition</option><option value="arr">Arr</option></select></label>
        <label className="field">Media<select value={kind} onChange={event => { setKind(event.target.value); setOffset(0) }}><option value="">All media</option><option value="tv">TV</option><option value="movie">Movie</option><option value="other">Other / no context</option></select></label>
        <label className="field">Created from<input type="date" value={createdAtFrom} onChange={event => { setCreatedAtFrom(event.target.value); setOffset(0) }}/></label>
        <label className="field">Created through<input type="date" value={createdAtTo} onChange={event => { setCreatedAtTo(event.target.value); setOffset(0) }}/></label>
         <label className="field">Status<select value={status} onChange={event => { setStatus(event.target.value); setOffset(0) }}><option value="">All statuses</option>{activityStatusOptions.map(value => <option key={value} value={value}>{statusLabel(value)}</option>)}</select></label>
      </div>
      {unlabeled > 0 && <div className="activity-label-backfill" role="status"><span>{unlabeled} {unlabeled === 1 ? 'search has' : 'searches have'} no generated title. Generating sends the saved request to your configured model.</span><button className="text-button" type="button" disabled={labeling} onClick={() => void generateLabels()}>{labeling ? 'Generating…' : 'Generate missing titles'}</button></div>}
      {labelNotice && <p className="field-hint" role="status">{labelNotice}</p>}
      {error && <div role="alert" className="notice notice-error"><span>{error}</span><button className="text-button activity-open" type="button" onClick={() => setRetryVersion(version => version + 1)}>Retry</button></div>}
      {loading ? <p role="status" className="ops-state-panel">Loading activity…</p> : error ? null : !items.length ? <div className="ops-state-panel ops-empty"><span className="ops-empty-mark"><SearchIcon size={19}/></span><h2>No matching activity</h2><p>Search attempts will appear here, including unsuccessful searches.</p></div> : <div className="ops-activity-list">{items.map(item => <article className="ops-activity-row" key={item.searchId}>
         <div className="ops-activity-top"><div className="activity-request"><SearchIcon size={15}/><strong className="prompt-preview">{item.title ?? item.prompt}</strong></div><span className={`ops-status ${item.status === 'matched' ? 'status-mint' : item.status === 'failed' ? 'status-amber' : 'status-quiet'}`}>{statusLabel(item.status)}</span></div>
        <div className="activity-meta"><span><Clock3 size={14}/>{date(item.createdAt)}</span><span>{item.kind === 'tv' ? <Tv size={14}/> : item.kind === 'movie' ? <Film size={14}/> : <Database size={14}/>} {item.kind ?? 'Other media'}</span><span>{item.source === 'automation' ? <Radio size={14}/> : item.source === 'acquisition' ? <Download size={14}/> : <SearchIcon size={14}/>} {sourceLabel(item.source)}</span>{item.counts && <span>{item.counts.candidates} candidates</span>}{item.submission && <span>Submission: {statusLabel(item.submission.outcome)}</span>}</div>
        <button className="text-button activity-open" onClick={() => onOpenSearch(item.searchId)}>View search details <ArrowRight size={15}/></button>
      </article>)}</div>}
      <div className="ops-pagination"><span>{total === null ? 'Count unavailable' : `${total.toLocaleString()} searches`}</span><div><button className="button button-secondary" disabled={!offset || loading || !!error} onClick={() => setOffset(Math.max(0, offset - 50))}>Previous</button><button className="button button-secondary" disabled={total === null || offset + 50 >= total || loading || !!error} onClick={() => setOffset(offset + 50)}>Next</button></div></div>
    </div></div><aside className="right-rail activity-rail" aria-label="Activity information">
      <div className="rail-card"><div className="rail-overline">SEARCH HISTORY</div><div className="activity-total"><strong>{total === null ? '—' : total.toLocaleString()}</strong><span>{total === null ? 'Count unavailable' : 'recorded searches'}</span></div><div className="rail-rule"/><p>History is kept for up to {retention.days} days or {retention.maxEntries.toLocaleString()} entries. It stays on this Media Scout instance.</p></div>
    </aside></div>
  </>
}

export function AutomationPage({ settings, onOpenSearch, health }: { settings: Settings; onOpenSearch?: (id: string) => void; onToggle?: () => Promise<void>; health?: HealthResponse }) {
  const [data, setData] = useState<Automation | null>(null), [error, setError] = useState('')
  const [history, setHistory] = useState<ActivityItem[]>([]), [historyError, setHistoryError] = useState(''), [historyLoading, setHistoryLoading] = useState(true)
  const [busy, setBusy] = useState(false), [notice, setNotice] = useState('')
  const [saving, setSaving] = useState(false), [starting, setStarting] = useState<string | null>(null)
  const [showWaiting, setShowWaiting] = useState(false)
  const [selected, setSelected] = useState<{ id: string; title: string; saved: number; items: AutomationItem[] } | null>(null)
  const opener = useRef<HTMLButtonElement | null>(null), watchHeading = useRef<HTMLHeadingElement | null>(null), mounted = useRef(true)
  useEffect(() => { if (!selected && opener.current) { (opener.current.isConnected ? opener.current : watchHeading.current)?.focus(); opener.current = null } }, [selected])
  useEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])
  const viewVersion = useRef(0)
  async function refresh() {
    const version = ++viewVersion.current
    try { const response = await fetch('/api/v2/automation'); if (!response.ok) throw new Error('Saved Arr observations are unavailable.'); const result = await response.json(); if (version === viewVersion.current) { setData(result); setError('') } }
    catch (failure) { if (version === viewVersion.current) setError(failure instanceof Error ? failure.message : 'Automation status unavailable.') }
  }
  useEffect(() => {
    void refresh()
    fetch('/api/v2/activity?source=automation&limit=5').then(async response => { if (!response.ok) throw new Error(); const result = await response.json(); setHistory(result.items ?? []) }).catch(() => setHistoryError('Recent automation history is unavailable.')).finally(() => setHistoryLoading(false))
  }, [])
  async function poll() {
    setBusy(true); setNotice('')
    try {
      const response = await fetch('/api/v2/automation/poll', { method: 'POST' }), result = await response.json()
      if (!response.ok) throw new Error(result.error ?? 'Poll could not run.')
      setNotice(result.reason === 'already-running' ? 'An Arr check is already in progress. Try refreshing again after it finishes.'
        : result.reason === 'runtime-closing' ? 'The server is stopping; Arr observations were not refreshed.'
        : 'Arr observations refreshed. Observation-only; no searches or downloads were started.')
      await refresh()
    } catch (failure) { setError(failure instanceof Error ? failure.message : 'Poll failed.') }
    finally { setBusy(false) }
  }
  async function searchItem(item: AutomationItem) {
    if (starting) return
    const route = location.hash
    setStarting(item.targetId); setError(''); setNotice('')
    try {
      const response = await fetch(`/api/v2/automation/targets/${encodeURIComponent(item.targetId)}/search`, { method: 'POST' })
      const body = await response.json().catch(() => ({})) as { searchId?: unknown; error?: unknown }
      if (!response.ok || typeof body.searchId !== 'string') throw new Error(typeof body.error === 'string' ? body.error : 'The manual search could not start. Check Activity before trying again.')
      // A nav link changes the hash before App re-renders, so unmount alone does
      // not mean the operator left on purpose; only open the search if the route
      // is still the one the request started from.
      if (mounted.current && location.hash === route) onOpenSearch?.(body.searchId)
    } catch (failure) {
      if (mounted.current) setError(failure instanceof Error ? failure.message : 'The manual search could not start.')
    } finally { if (mounted.current) setStarting(null) }
  }
  async function saveOffset(titleId: string, hoursEarly: number) {
    ++viewVersion.current
    setSaving(true)
    try {
      const response = await fetch(`/api/v2/automation/airing-offsets/${encodeURIComponent(titleId)}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ hoursEarly }) })
      if (!response.ok) {
        const body = await response.json().catch(() => ({}))
        throw new Error(typeof body.error === 'string' ? body.error : 'Could not save the airing offset. Try again.')
      }
      const result: Automation = await response.json()
      setData(result)
    } finally { setSaving(false) }
  }
  const groups = new Map<string, { title: string; kind: 'tv' | 'movie'; items: AutomationItem[]; hoursEarly: number }>()
  for (const item of data?.items ?? []) {
    const group = groups.get(item.titleId) ?? { title: item.title, kind: item.kind, items: [], hoursEarly: 0 }
    group.items.push(item); groups.set(item.titleId, group)
  }
  for (const offset of data?.airingOffsets ?? []) {
    const group = groups.get(offset.titleId) ?? { title: offset.title, kind: 'tv' as const, items: [], hoursEarly: 0 }
    group.hoursEarly = offset.hoursEarly; groups.set(offset.titleId, group)
  }
  const orderedGroups = [...groups].sort(([, a], [, b]) => Number(b.items.some(item => item.eligible)) - Number(a.items.some(item => item.eligible)) || a.title.localeCompare(b.title))
  const isWaitingGroup = (group: { items: AutomationItem[] }) => group.items.length > 0 && group.items.every(isWaitingItem)
  const currentGroups = orderedGroups.filter(([, group]) => !isWaitingGroup(group))
  const waitingGroups = orderedGroups.filter(([, group]) => isWaitingGroup(group))
  const waitingItemCount = waitingGroups.reduce((total, [, group]) => total + group.items.length, 0)
  const configuredProviders = data?.providers.filter(provider => provider.error !== 'not-configured') ?? []
  const observationsComplete = configuredProviders.length > 0 && configuredProviders.every(provider => provider.known && !provider.unknownSeriesIds?.length && provider.unidentifiedQueueRows === 0)
  return <>
    <Heading title="Automation" intro="Monitor Arr libraries, review observations, and follow automated searches."/>
    <div className="automation-layout"><div className="ops-page">
      <div className="ops-page-toolbar"><p className="ops-scope-note"><ShieldCheck size={16}/><span>Monitoring: {data?.enabled ? 'on' : 'off'} · Automatic downloads: {data?.allowDownloads ? 'allowed' : 'not allowed'} · Dry-run: {data?.dryRun ?? settings.safety.dryRun ? 'on' : 'off'}{data?.airingDelayMinutes ? ` · Airing delay: ${data.airingDelayMinutes} min` : ''}{data?.running ? ' · Cycle running' : ''}{data?.executionBlocked ? ` · Execution paused: ${blockReason(data.executionBlockedReason)}` : ''}</span></p><div>
      <button className="button button-secondary" disabled={saving || busy} onClick={() => void refresh()}><RefreshCw size={15}/> Reload saved data</button>{' '}<button className="button button-primary" disabled={busy || saving} onClick={() => void poll()}>{busy ? <RefreshCw className="spin" size={15}/> : <ActivityIcon size={15}/>} {busy ? 'Reading…' : 'Check Arr now'}</button><p className="field-hint">Saved data is local. Check Arr now reads Sonarr and Radarr; neither starts searches or submits downloads.</p>
    </div></div>
    {error && <p role="alert" className="notice notice-error">{error}</p>}{notice && <p role="status" className="notice">{notice}</p>}
     {data && !data.enabled && <p className="field-hint">Nothing is scheduled while monitoring is off. Item eligibility still reflects saved Arr state.</p>}
    {!data ? <p role="status" className="ops-state-panel">Loading saved observations…</p> : <>
      <section className="settings-card"><div className="section-heading"><div className="section-icon"><Database size={17}/></div><div className="section-title"><h2>Arr observations</h2><p>Saved observations from your last Arr check. “Check Arr now” reads Sonarr and Radarr without searching or downloading.</p></div></div><div className="section-body provider-grid">{data.providers.map(provider => { const stale = Boolean(provider.observedAt && Date.now() - Date.parse(provider.observedAt) > 86_400_000); return <article className="provider-card" key={provider.provider}><div className={`provider-icon ${provider.known && !stale ? 'known' : 'unknown'}`}>{provider.provider.toLowerCase().includes('sonarr') ? <Tv size={17}/> : <Film size={17}/>}</div><div className="provider-main"><div className="provider-heading"><h3>{provider.provider}</h3><HealthBadge health={serviceHealth(health, provider.provider as 'sonarr' | 'radarr')}/></div><p>{provider.observedAt ? `Saved observation ${date(provider.observedAt)}${stale ? ' · older than a day' : ''}` : 'No saved observation yet'}</p>{provider.error && <p className="provider-error">{provider.error}</p>}{!!provider.unknownSeriesIds?.length && <p>Some episode inventories are unknown ({provider.unknownSeriesIds.join(', ')}).</p>}{provider.unidentifiedQueueRows > 0 && <p>{provider.unidentifiedQueueRows} unidentified queue rows</p>}</div></article> })}</div></section>
      <section className="settings-card automation-watch"><div className="section-heading"><div className="section-icon"><Film size={17}/></div><div className="section-title"><h2 ref={watchHeading} tabIndex={-1}>Items to watch</h2><p>Monitored shows and movies that are missing files.</p></div></div>
        {!observationsComplete && orderedGroups.length > 0 && <p className="automation-incomplete field-hint">One or more sources could not be fully checked, so this list may be incomplete. Check Arr now or review Settings.</p>}
        {!orderedGroups.length ? <div className="ops-state-panel ops-empty"><span className="ops-empty-mark"><CheckCircle2 size={19}/></span><h2>{observationsComplete ? 'No missing items in the saved observations' : 'No saved observations to show'}</h2><p>{observationsComplete ? 'No missing items or pending checks in the saved observations. Check Arr again later.' : 'One or more sources could not be fully checked, so this list may be incomplete. Check Arr now or review Settings.'}</p></div> : currentGroups.length ? <>
          <div className="watch-title-row watch-column-head" aria-hidden="true"><div className="watch-title-grid"><span className="watch-title">Title</span><span className="watch-count">Missing</span><span className="watch-next">Next check</span></div></div>
          {currentGroups.map(([id, group]) => <WatchGroup key={id} id={id} group={group} optionsDisabled={saving || busy} onSearchItem={searchItem} startingTargetId={starting}
            onOptions={group.kind === 'tv' ? (button, items) => { opener.current = button; setSelected({ id, title: group.title, saved: group.hoursEarly, items }) } : undefined}/>)}
        </> : <p className="ops-state-panel">Nothing is actionable right now. Waiting items are listed below.</p>}
      </section>
      {waitingGroups.length > 0 && <section className="settings-card automation-watch automation-waiting"><div className="section-heading"><div className="section-icon"><Clock3 size={17}/></div><div className="section-title"><h2>Waiting for air date or release</h2><p>Monitored targets that are not eligible yet. Searching one starts a manual search and does not trigger automation.</p></div></div><div className="section-body">
        <button type="button" className="watch-waiting-toggle" aria-expanded={showWaiting} aria-controls="automation-waiting-list" onClick={() => setShowWaiting(value => !value)}>
          <ChevronRight className="watch-chevron" aria-hidden="true" size={15}/>
          <span>{showWaiting ? 'Hide' : 'Show'} {waitingGroups.length} {waitingGroups.length === 1 ? 'title' : 'titles'} · {waitingItemCount} {waitingItemCount === 1 ? 'item' : 'items'}</span>
        </button>
        <div id="automation-waiting-list" hidden={!showWaiting}>
          <div className="watch-title-row watch-column-head" aria-hidden="true"><div className="watch-title-grid"><span className="watch-title">Title</span><span className="watch-count">Waiting</span><span className="watch-next">Next check</span></div></div>
          {waitingGroups.map(([id, group]) => <WatchGroup key={id} id={id} group={group} optionsDisabled={saving || busy} onSearchItem={searchItem} startingTargetId={starting}
            onOptions={group.kind === 'tv' ? (button, items) => { opener.current = button; setSelected({ id, title: group.title, saved: group.hoursEarly, items }) } : undefined}/>)}
        </div>
      </div></section>}
       <section className="settings-card"><div className="section-heading"><div className="section-icon"><ActivityIcon size={17}/></div><div className="section-title"><h2>Recent automated searches</h2><p>Open a saved search to inspect its plan and durable receipt.</p></div></div>{historyLoading ? <p role="status" className="ops-state-panel">Loading automated search history…</p> : historyError ? <p role="alert" className="ops-state-panel">{historyError}</p> : history.length ? <div className="ops-activity-list">{history.map(item => <article className="ops-activity-row" key={item.searchId}><div className="ops-activity-top"><strong className="prompt-preview">{item.title ?? item.prompt}</strong><span className="ops-status">{statusLabel(item.status)}</span></div><button className="text-button activity-open" type="button" onClick={() => onOpenSearch?.(item.searchId)}>View search details</button></article>)}</div> : <p className="ops-state-panel">No automated searches recorded yet.</p>}</section>
    </>}
    </div><aside className="right-rail automation-rail" aria-label="Automation guidance">
      <div className="rail-card activity-key"><div className="rail-icon"><Clock3 size={17}/></div><strong>Arr checks are explicit</strong><p>Reload saved data rereads local observations. Check Arr now contacts Sonarr and Radarr without starting searches or downloads.</p></div>
    </aside></div>
    {selected && <ConfigureShow key={selected.id} show={selected} airingDelay={data?.airingDelayMinutes ?? 0} saving={saving} onClose={() => setSelected(null)} onSave={async hours => { await saveOffset(selected.id, hours); setNotice(hours === 0 ? `Sonarr timing restored for ${selected.title}.` : `Options saved for ${selected.title}.`); setSelected(null) }}/>}
  </>
}

function WatchGroup({ id, group, optionsDisabled, onOptions, onSearchItem, startingTargetId }: {
  id: string; group: { title: string; kind: 'tv' | 'movie'; items: AutomationItem[] }; optionsDisabled: boolean;
  onOptions?(button: HTMLButtonElement, items: AutomationItem[]): void;
  onSearchItem(item: AutomationItem): void; startingTargetId?: string | null;
}) {
  const [expandedChoice, setExpanded] = useState<boolean>(), [showWaiting, setShowWaiting] = useState(false)
  const ordered = [...group.items].sort((a, b) => Number(b.eligible) - Number(a.eligible) || (a.nextAttemptAt ?? a.eligibleAt ?? '9999').localeCompare(b.nextAttemptAt ?? b.eligibleAt ?? '9999'))
  const current = ordered.filter(item => !isWaitingItem(item)), waiting = ordered.filter(isWaitingItem)
  const futureOnly = ordered.length > 0 && current.length === 0
  const expanded = expandedChoice ?? !futureOnly
  const ready = ordered.some(item => item.eligible)
  const nextPool = current.length ? current : waiting
  const nextAt = ready ? undefined : nextPool.map(item => item.nextAttemptAt ?? (item.status === 'upcoming' ? item.eligibleAt : undefined)).filter((value): value is string => !!value).sort()[0]
  const next = ready ? 'Next eligible poll' : nextAt ? shortWatchDate(nextAt) : futureOnly ? 'Waiting for air date' : undefined
  const unit = group.kind === 'movie' ? 'movie' : 'episode'
  const labelId = `watch-title-${id}`, detailsId = `watch-details-${id}`
  const itemLabel = (item: AutomationItem) => item.kind === 'tv' ? `${item.title} season ${item.seasonNumber ?? '?'} episode ${item.episodeNumber ?? '?'}` : item.title
  const row = (item: AutomationItem) => <article className="ops-work-row" key={item.targetId}><div className="ops-media-icon">{item.kind === 'tv' ? <Tv size={16}/> : <Film size={16}/>}</div><div className="ops-work-main"><div className="ops-work-title"><h3>{item.kind === 'tv' ? `Season ${item.seasonNumber ?? '?'} · Episode ${item.episodeNumber ?? '?'}` : item.title}</h3><span className={`ops-status ${item.eligible ? 'status-mint' : 'status-amber'}`}>{automationStatusLabel[item.status] ?? item.status}</span></div><p className="ops-work-meta">Saved observation {date(item.observedAt)} · {item.eligible ? 'Eligible' : 'Not currently eligible'}</p>
    <p className="ops-work-meta">Next attempt: {item.nextAttemptAt ? date(item.nextAttemptAt) : item.eligible ? 'Next eligible poll' : item.status === 'upcoming' && item.eligibleAt ? `After ${date(item.eligibleAt)}` : item.status === 'no-air-date' ? 'Waiting for air date' : item.status === 'waiting-for-radarr' ? 'Waiting for Radarr' : item.status === 'downloading' ? 'In Arr queue' : 'Waiting for next check'}{item.lastAttemptAt && ` · Last attempt ${date(item.lastAttemptAt)}`}</p></div>
    <div className="ops-work-actions"><button type="button" className="icon-button" aria-label={`Search for ${itemLabel(item)} now`} title="Start a manual search with your automation prompt. Automation is not triggered." disabled={startingTargetId != null} onClick={() => onSearchItem(item)}>{startingTargetId === item.targetId ? <RefreshCw className="spin" size={15}/> : <SearchIcon size={15}/>}</button></div>
  </article>;
  const rows = (items: AutomationItem[]) => <div className="ops-work-list">{items.map(row)}</div>;
  return <article className="automation-group">
    <div className="watch-title-row">
      <button type="button" className="watch-title-grid watch-disclosure" aria-labelledby={labelId} aria-describedby={`${labelId}-count${next ? ` ${labelId}-next` : ''}`}
        aria-controls={detailsId} aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
        <ChevronRight className="watch-chevron" aria-hidden="true" size={15}/>
        <span className="watch-title" id={labelId}>{group.title}</span>
        <span className="watch-count" id={`${labelId}-count`}>{ordered.length} {unit}{ordered.length === 1 ? '' : 's'}</span>
        <span className="watch-next" id={`${labelId}-next`} title={nextAt ? date(nextAt) : undefined}>
          {next ? <>{nextAt && <span className="watch-next-prefix">Next: </span>}{next}</> : <span className="watch-next-empty" aria-hidden="true">—</span>}
        </span>
      </button>
      {onOptions && <button type="button" className="icon-button show-options" aria-haspopup="dialog" aria-label={`Options for ${group.title}`}
        title="Options" disabled={optionsDisabled} onClick={event => onOptions(event.currentTarget, ordered)}><Gear size={17} aria-hidden="true"/></button>}
    </div>
    <div id={detailsId} hidden={!expanded}>
      {!ordered.length ? <p className="automation-incomplete field-hint">No missing episodes in the saved observations.</p> : <>
        {current.length > 0 && rows(current)}
        {waiting.length > 0 && (current.length === 0 ? rows(waiting) : <>
          <button type="button" className="watch-waiting-toggle" aria-expanded={showWaiting} aria-controls={`${detailsId}-waiting`} onClick={() => setShowWaiting(value => !value)}>
            <ChevronRight className="watch-chevron" aria-hidden="true" size={15}/>
            <span>{showWaiting ? 'Hide' : 'Show'} {waiting.length} waiting for air date or release</span>
          </button>
          <div id={`${detailsId}-waiting`} hidden={!showWaiting}>{rows(waiting)}</div>
        </>)}
      </>}
    </div>
  </article>
}

function ConfigureShow({ show, airingDelay, saving, onClose, onSave }: { show: { title: string; saved: number; items: AutomationItem[] }; airingDelay: number; saving: boolean; onClose(): void; onSave(hours: number): Promise<void> }) {
  const [draft, setDraft] = useState(String(show.saved)), [error, setError] = useState('')
  const dialog = useRef<HTMLDivElement>(null), input = useRef<HTMLInputElement>(null), submitting = useRef(false)
  useLayoutEffect(() => { (saving ? dialog.current : input.current)?.focus() }, [saving])
  useEffect(() => {
    const contain = (event: FocusEvent) => {
      if (dialog.current && !dialog.current.contains(event.target as Node))
        (input.current?.disabled ? dialog.current : input.current)?.focus()
    }
    document.addEventListener('focusin', contain)
    return () => document.removeEventListener('focusin', contain)
  }, [])
  async function submit(hours: number) {
    if (submitting.current) return
    if (!Number.isInteger(hours) || hours < 0 || hours > 168) { setError('Enter a whole number from 0 to 168 hours.'); return }
    submitting.current = true; setError('')
    try { await onSave(hours) }
    catch (failure) { setError(failure instanceof Error ? failure.message : 'Could not save the airing offset. Try again.') }
    finally { submitting.current = false }
  }
  const example = show.items.filter(item => item.metadataAirDate && item.eligibleAt && Number.isFinite(Date.parse(item.metadataAirDate)) && Number.isFinite(Date.parse(item.eligibleAt))).sort ( (a, b) => a.metadataAirDate!.localeCompare(b.metadataAirDate!) )[0]
  return <div className="ops-dialog-backdrop"><div className="ops-dialog show-dialog" role="dialog" aria-modal="true" aria-labelledby="show-dialog-title" aria-describedby="show-dialog-subject show-dialog-description" tabIndex={-1} ref={dialog} onKeyDown={event => {
    if (event.key === 'Escape' && !saving && !submitting.current) { event.preventDefault(); onClose() }
    if (event.key === 'Tab') {
      const controls = [...event.currentTarget.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled)')]
      if (!controls.length) { event.preventDefault(); return }
      const index = controls.indexOf(document.activeElement as HTMLElement)
      if (event.shiftKey && index <= 0) { event.preventDefault(); controls[controls.length - 1]?.focus() }
      else if (!event.shiftKey && index === controls.length - 1) { event.preventDefault(); controls[0]?.focus() }
    }
  }}>
    <div className="ops-dialog-head"><div><h2 id="show-dialog-title">Configure show</h2><p id="show-dialog-subject" className="show-dialog-title">{show.title}</p></div></div>
    <div className="ops-dialog-body"><div><h3>Airing offset</h3><p id="show-dialog-description" className="field-hint">Treat episodes as aired earlier than Sonarr reports. Enter 0 to use Sonarr timing{airingDelay > 0 ? ` plus the global ${airingDelay}-minute airing delay` : ''}. This changes Scout eligibility only; it does not refresh Arr or start a search.</p></div>
      <label className="field">Hours early<input ref={input} type="number" min="0" max="168" step="1" value={draft} disabled={saving} onChange={event => setDraft(event.target.value)}/></label>
      {example && <div className="show-timing"><strong>Season {example.seasonNumber ?? '?'} · Episode {example.episodeNumber ?? '?'}</strong><p>Sonarr air date: {/^\d{4}-\d{2}-\d{2}$/.test(example.metadataAirDate!) ? example.metadataAirDate : date(example.metadataAirDate)}</p><p>Saved Scout eligibility: {date(example.eligibleAt)}</p></div>}
      {error && <p role="alert" className="notice notice-error">{error}</p>}
      {show.saved > 0 && <button type="button" className="text-button show-reset" disabled={saving} onClick={() => void submit(0)}>Reset to Sonarr timing</button>}
      <div className="ops-dialog-actions"><button type="button" className="button button-secondary" disabled={saving} onClick={onClose}>Cancel</button><button type="button" className="button button-primary" disabled={saving} onClick={() => void submit(draft.trim() === '' ? NaN : Number(draft))}>Save</button></div>
    </div>
  </div></div>
}
function blockReason(reason?: string) { return reason === 'automation-disabled' ? 'monitoring is off' : reason === 'downloads-not-activated' ? 'automatic downloads are not allowed' : reason === 'dry-run' ? 'dry-run is on' : reason ?? 'execution is blocked' }
function Heading({ title, intro }: { title: string; intro: string }) { return <div className="page-heading ops-page-heading"><div><h1>{title}<span className="heading-period">.</span></h1><p className="page-intro">{intro}</p></div></div> }
