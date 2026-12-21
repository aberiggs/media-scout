import { useCallback, useEffect, useId, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { Activity as ActivityIcon, Bot, Check, CheckCircle2, CircleAlert, Copy, Eye, EyeOff, Film, KeyRound, Radio, Search as SearchIcon, Settings2, SlidersHorizontal, Tv, Waves } from 'lucide-react'
import { defaults, mergeSettings, type Settings, type SettingsEnvelope } from './types'
import { SearchPage } from './Search'
import { ActivityPage, AutomationPage } from './Activity'
import { ResearchMcpSettings } from './ResearchMcpSettings'
import { HealthBadge, serviceHealth, shortHealthLabel, useHealth, type ServiceHealth } from './Health'

type Page = 'search' | 'activity' | 'automation' | 'settings'
function pageFromHash(): Page { const value = location.hash.slice(1); return ['activity', 'automation', 'settings'].includes(value) ? value as Page : 'search' }
const differentProwlarrSource = (a: Settings, b: Settings) =>
  a.integrations.prowlarr.url !== b.integrations.prowlarr.url || a.integrations.prowlarr.apiKey !== b.integrations.prowlarr.apiKey
const differentIntegrationConnection = (a: Settings, b: Settings) =>
  (['prowlarr', 'sonarr', 'radarr'] as const).some(service =>
    a.integrations[service].url !== b.integrations[service].url || a.integrations[service].apiKey !== b.integrations[service].apiKey)
const clearProwlarrClients = (settings: Settings): Settings => ({
  ...settings,
  integrations: { ...settings.integrations, prowlarr: { ...settings.integrations.prowlarr, tvClientId: null, movieClientId: null } },
})

export default function App() {
  const [page, setPage] = useState<Page>(pageFromHash), [selectedSearch, setSelectedSearch] = useState<{ id?: string; revision: number }>({ revision: 0 })
  const { health, failed: healthFailed, refresh: refreshHealth } = useHealth(page !== 'activity')
  const selectionRevision = useRef(0)
  const [settings, setSettings] = useState<Settings>(defaults), [committed, setCommitted] = useState<Settings | null>(null), [status, setStatus] = useState<SettingsEnvelope['status'] | null>(null)
  const [loading, setLoading] = useState(true), [saving, setSaving] = useState(false), [message, setMessage] = useState(''), [messageIsError, setMessageIsError] = useState(false), [saved, setSaved] = useState('')
  const [clientListRevision, setClientListRevision] = useState(0)
  const dirty = useMemo(() => JSON.stringify(settings) !== saved, [settings, saved])
  const unsavedProwlarr = !committed || differentProwlarrSource(settings, committed)
  const accept = (envelope: SettingsEnvelope) => { const next = mergeSettings(envelope.settings); setSettings(next); setCommitted(next); setStatus(envelope.status); setSaved(JSON.stringify(next)) }
  const load = useCallback(async () => {
    setLoading(true)
    try { const response = await fetch('/api/settings'); if (!response.ok) throw new Error(); accept(await response.json()); setMessage(''); setMessageIsError(false) }
    catch { setMessage('Could not load settings. Check that Media Scout is running.'); setMessageIsError(true) }
    finally { setLoading(false) }
  }, [])
  useEffect(() => { void load(); const change = () => setPage(pageFromHash()); window.addEventListener('hashchange', change); return () => window.removeEventListener('hashchange', change) }, [load])
  async function persist(next: Settings, preserveDraft = false) {
    const requestBody = committed && differentProwlarrSource(next, committed) ? clearProwlarrClients(next) : next
    const response = await fetch('/api/settings', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(requestBody) })
    if (!response.ok) {
      let payload: { issues?: Array<{ path?: Array<string | number>; message?: string }> } = {}
      try { payload = await response.json() } catch { /* The server may return a non-JSON proxy error. */ }
      const details = (payload.issues ?? []).map(issue => {
        const path = issue.path?.join('.') ?? ''
        const field = settingsFieldLabels[path] ?? path
        const reason = issue.message ?? 'is invalid'
        return `${field ? `${field}: ` : ''}${reason.replace('failureBackoffMinMinutes', 'Initial retry backoff (minutes)')}`
      })
      throw new Error(details.length ? `Settings could not be saved. ${details.join('; ')}` : `Settings could not be saved (HTTP ${response.status}). Check the values and try again.`)
    }
    const envelope = await response.json() as SettingsEnvelope
    const savedSettings = mergeSettings(envelope.settings)
    const connectionChanged = Boolean(committed && differentIntegrationConnection(savedSettings, committed))
    const sourceChanged = Boolean(committed && differentProwlarrSource(savedSettings, committed))
    if (sourceChanged) setClientListRevision(value => value + 1)
    if (connectionChanged) void refreshHealth(true)
    setCommitted(savedSettings)
    setSettings(draft => {
      if (!preserveDraft) return savedSettings
      const preserved: Settings = { ...draft, monitoring: { ...draft.monitoring, enabled: draft.monitoring.enabled === committed?.monitoring.enabled ? savedSettings.monitoring.enabled : draft.monitoring.enabled } }
      return sourceChanged || differentProwlarrSource(preserved, savedSettings) ? clearProwlarrClients(preserved) : preserved
    })
    setStatus(envelope.status); setSaved(JSON.stringify(savedSettings))
  }
  async function save(event: FormEvent) {
    event.preventDefault(); setSaving(true); setMessage(''); setMessageIsError(false)
    try { await persist(settings); setMessage('Settings saved.') }
    catch (failure) { setMessage(failure instanceof Error ? failure.message : 'Settings could not be saved.'); setMessageIsError(true) }
    finally { setSaving(false) }
  }
  async function toggleAutomation() {
    const response = await fetch('/api/settings')
    if (!response.ok) throw new Error('Settings unavailable')
    const current = (await response.json() as SettingsEnvelope).settings
    await persist({ ...current, monitoring: { ...current.monitoring, enabled: !current.monitoring.enabled } }, true)
  }
  const openSearch = (id: string) => {
    const revision = ++selectionRevision.current
    setSelectedSearch({ id, revision })
    setPage('search')
    location.hash = '#search'
  }
  const searchStarted = (id: string, startingRevision: number) => {
    if (selectionRevision.current !== startingRevision) return
    const revision = ++selectionRevision.current
    setSelectedSearch({ id, revision })
  }
  const labels: Record<Page, string> = { search: 'Search', activity: 'Activity', automation: 'Automation', settings: 'Settings' }
  const prowlarrConfigured = Boolean(committed?.integrations.prowlarr.url.trim() && committed.integrations.prowlarr.apiKey.trim())
  const modelConfigured = Boolean(committed?.ai.apiKey.trim() && committed.ai.model.trim() && committed.ai.baseUrl.trim())
  const sonarrConfigured = Boolean(committed?.integrations.sonarr.url.trim() && committed.integrations.sonarr.apiKey.trim())
  const radarrConfigured = Boolean(committed?.integrations.radarr.url.trim() && committed.integrations.radarr.apiKey.trim())
  const prowlarrRow = statusRow(prowlarrConfigured, health?.services?.prowlarr, healthFailed)
  const sonarrRow = statusRow(sonarrConfigured, health?.services?.sonarr, healthFailed)
  const radarrRow = statusRow(radarrConfigured, health?.services?.radarr, healthFailed)
  const prowlarrStale = healthFailed || Boolean(health?.services?.prowlarr?.stale)
  const requiredConnected = Boolean(status?.ready) && !prowlarrStale && prowlarrRow.tone === 'ok'
  const connectionHeading = !status?.ready
    ? { title: 'Setup needed', copy: 'Add the required services to get started.' }
    : prowlarrStale ? (health
      ? healthFailed
        ? { title: 'Connection status stale', copy: 'Showing the last known Prowlarr status; health check failed.' }
        : { title: 'Connection status paused', copy: 'Showing the last known Prowlarr status; checks are paused during search work or a provider cooldown.' }
      : { title: 'Connection status unavailable', copy: 'Health check failed; search still uses saved settings.' })
    : prowlarrRow.tone === 'ok' ? { title: 'Connected', copy: 'Search uses your saved Prowlarr and model settings.' }
    : prowlarrRow.tone === 'error' ? { title: 'Prowlarr unreachable', copy: 'Check the saved Prowlarr connection.' }
    : prowlarrRow.status === 'Not configured' ? { title: 'Prowlarr not configured', copy: 'Add a Prowlarr URL and API key in Settings.' }
    : prowlarrRow.status === 'Checking…' ? { title: 'Checking Prowlarr…', copy: 'Search uses your saved Prowlarr and model settings.' }
    : { title: 'Prowlarr status unknown', copy: 'Health checks are paused; search still uses saved settings.' }
  return <div className="app-shell">
    <aside className="sidebar" aria-label="Main navigation"><a className="brand" href="#search"><span className="brand-mark"><Waves size={19}/></span><span className="brand-name">media<span>scout</span></span></a><nav className="primary-nav" aria-label="Primary">{([['search', SearchIcon], ['activity', ActivityIcon], ['automation', Radio], ['settings', Settings2]] as const).map(([key, Icon]) => <a key={key} className={`nav-item ${page === key ? 'active' : ''}`} href={`#${key}`} aria-current={page === key ? 'page' : undefined}><Icon size={17}/>{labels[key]}</a>)}</nav></aside>
    <div className="main-column"><header className="topbar"><div className="crumb"><strong>{labels[page]}</strong></div><div className="topbar-right">{committed && <span className={`connection-chip ${committed.safety.dryRun ? '' : 'is-live'}`} title={committed.safety.dryRun ? 'Dry run blocks download submissions; searches still run.' : 'Download submissions are allowed for configured automation and confirmed searches.'}>Dry run: {committed.safety.dryRun ? 'on' : 'off'}</span>}{page === 'settings' && <button className="button button-primary" type="submit" form="settings-form" disabled={!dirty || loading || saving}>{saving ? 'Saving…' : dirty ? 'Save changes' : 'All changes saved'}</button>}</div></header>
      <main className="page-wrap" id={page}>
        <UnsavedNotice dirty={Boolean(committed) && dirty}/>
        {committed && <div id="search-workspace" hidden={page !== 'search'} aria-hidden={page !== 'search'}>
          <SearchPage settings={committed} searchId={selectedSearch.id} searchRevision={selectedSearch.revision} active={page === 'search'} onSearchStarted={searchStarted} health={health?.services?.prowlarr} healthFailed={healthFailed}/>
        </div>}
        {page === 'search' && !committed && <SettingsUnavailable loading={loading} message={message} retry={() => void load()}/>}
        {page === 'activity' && <ActivityPage onOpenSearch={openSearch}/>}
        {page === 'automation' && (committed ? <AutomationPage settings={committed} onOpenSearch={openSearch} onToggle={toggleAutomation} health={health ?? undefined}/> : <SettingsUnavailable loading={loading} message={message} retry={() => void load()}/>)}
        {page === 'settings' && <>
          <div className="page-heading"><div><h1>Settings<span className="heading-period">.</span></h1><p className="page-intro">Connect search services. Add Arr only if you want automation.</p></div></div>
           {message && <div className={`notice ${messageIsError ? 'notice-error' : 'notice-success'}`} role={messageIsError ? 'alert' : 'status'}>{messageIsError ? <CircleAlert size={17}/> : <CheckCircle2 size={17}/>}<span>{message}</span></div>}
          {loading ? <p role="status">Loading settings…</p> : <form id="settings-form" onSubmit={save}><div className="content-grid"><div className="settings-stack">
             <Section title="Search services" description="Connect the indexers and model Scout uses to find and compare releases." icon={<SearchIcon size={18}/>}>
              <Group title="Prowlarr" health={serviceHealth(health, 'prowlarr')} fields={[["Prowlarr URL", settings.integrations.prowlarr.url, 'url'], ["Prowlarr API key", settings.integrations.prowlarr.apiKey, 'apiKey']]} update={(key, value) => setSettings(s => ({ ...s, integrations: { ...s.integrations, prowlarr: { ...s.integrations.prowlarr, [key]: value, ...(key === 'url' || key === 'apiKey' ? { tvClientId: null, movieClientId: null } : {}) } } }))}/>
              <Group title="AI model" fields={[["AI API key", settings.ai.apiKey, 'apiKey'], ["Model", settings.ai.model, 'model'], ["AI API base URL", settings.ai.baseUrl, 'baseUrl']]} update={(key, value) => setSettings(s => ({ ...s, ai: { ...s.ai, [key]: value } }))}/>
            </Section>
             <Section title="Optional library connections" description="Connect Sonarr or Radarr to search from your existing library." icon={<Film size={18}/>}>
               <Group title="Sonarr" health={serviceHealth(health, 'sonarr')} fields={[["Sonarr URL", settings.integrations.sonarr.url, 'url'], ["Sonarr API key", settings.integrations.sonarr.apiKey, 'apiKey']]} update={(key, value) => setSettings(s => ({ ...s, integrations: { ...s.integrations, sonarr: { ...s.integrations.sonarr, [key]: value } } }))}/>
               <Group title="Radarr" health={serviceHealth(health, 'radarr')} fields={[["Radarr URL", settings.integrations.radarr.url, 'url'], ["Radarr API key", settings.integrations.radarr.apiKey, 'apiKey']]} update={(key, value) => setSettings(s => ({ ...s, integrations: { ...s.integrations, radarr: { ...s.integrations.radarr, [key]: value } } }))}/>
             </Section>
             <Section title="Search limits" description="Set bounds for how long Scout searches and how many service calls it makes." icon={<SlidersHorizontal size={18}/>}>
                <div className="field-grid">{(['maxDecisions', 'maxSearches', 'deadlineMinutes', 'concurrentSearches'] as const).map(key => <label className="field number-field" key={key}>{key === 'maxDecisions' ? 'Model decisions' : key === 'maxSearches' ? 'Indexer searches' : key === 'deadlineMinutes' ? 'Time limit (minutes)' : 'Concurrent searches'}<input type="number" min="1" max={key === 'concurrentSearches' ? 10 : key === 'deadlineMinutes' ? 30 : 100} step="1" required value={Number.isNaN(settings.search[key]) ? '' : settings.search[key]} onChange={event => setSettings(s => ({ ...s, search: { ...s.search, [key]: numericValue(event.target.value) } }))}/><span className="field-hint">1–{key === 'concurrentSearches' ? 10 : key === 'deadlineMinutes' ? 30 : 100}</span></label>)}</div><p className="field-hint">All returned candidates remain visible to the model. These limits bound calls and time, not a top-N result list.</p>
             </Section>
              <Section title="Automation and retries" description="Control scheduled Arr searches, download permission, preferences, and retry timing." icon={<Radio size={18}/>}>
               <Toggle label="Automatic monitoring" description="Monitor configured Arr libraries on the saved schedule." checked={settings.monitoring.enabled} onChange={enabled => setSettings(s => ({ ...s, monitoring: { ...s.monitoring, enabled } }))}/>
               <Toggle label="Allow automatic downloads" description="Explicit permission for automated searches to submit downloads. Off by default; dry-run still prevents submission." checked={settings.monitoring.allowDownloads} onChange={allowDownloads => setSettings(s => ({ ...s, monitoring: { ...s.monitoring, allowDownloads } }))}/>
               <Field label="Automation media preferences" value={settings.ai.preferences} multiline onChange={value => setSettings(s => ({ ...s, ai: { ...s.ai, preferences: value } }))}/>
               <p className="field-hint">Used by automated searches as a default. Manual searches can set their own preferences.</p>
               <DownloadClientField key={`tv:${clientListRevision}`} disabled={unsavedProwlarr} label="TV download client" value={settings.integrations.prowlarr.tvClientId} onChange={value => setSettings(s => ({ ...s, integrations: { ...s.integrations, prowlarr: { ...s.integrations.prowlarr, tvClientId: value } } }))}/>
               <DownloadClientField key={`movie:${clientListRevision}`} disabled={unsavedProwlarr} label="Movie download client" value={settings.integrations.prowlarr.movieClientId} onChange={value => setSettings(s => ({ ...s, integrations: { ...s.integrations, prowlarr: { ...s.integrations.prowlarr, movieClientId: value } } }))}/>
               <p className="field-hint">{unsavedProwlarr ? 'Save the Prowlarr connection first, then select its download clients.' : 'These are automation defaults; manual searches still choose a client explicitly before confirmation.'}</p>
              <Toggle label="Dry-run mode" description="Search and compare, but never submit a download. Live searches still use model/indexer calls." checked={settings.safety.dryRun} onChange={dryRun => setSettings(s => ({ ...s, safety: { dryRun } }))}/>
               <div className="field-grid">{([['Check interval (minutes)', 'intervalMinutes', 1, 35791], ['Delay after air time (minutes)', 'airingDelayMinutes', 0, 1440], ['Search-only retry (minutes)', 'searchRetryMinutes', 1, 525600], ['Initial retry backoff (minutes)', 'failureBackoffMinMinutes', 1, 35791], ['Maximum retry backoff (minutes)', 'failureBackoffMaxMinutes', 1, 35791], ['Queue appearance grace (minutes)', 'queueGraceMinutes', 1, 1440]] as const).map(([label, key, min, max]) => <label className="field number-field" key={key}>{label}<input type="number" min={min} max={max} step="1" required value={Number.isNaN(settings.monitoring[key]) ? '' : settings.monitoring[key]} onChange={event => setSettings(s => ({ ...s, monitoring: { ...s.monitoring, [key]: numericValue(event.target.value) } }))}/><span className="field-hint">{min}–{max.toLocaleString()}</span></label>)}</div>
              <p className="field-hint">The airing delay is added to every Sonarr episode's air time before each show's Hours early option is applied. After finite appearance grace, unmatched downloads may be retried. Scout does not inspect or cancel qBittorrent jobs.</p>
             </Section>
           </div><aside className="right-rail" aria-label="Instance information">
              <div className="rail-card setup-card"><div className="rail-overline">CONNECTION STATUS</div><div className="ready-visual"><div className={`ready-orbit ${requiredConnected ? 'orbit-ready' : ''}`}><span>{requiredConnected ? <CheckCircle2 size={20}/> : <CircleAlert size={20}/>}</span></div><div className="ready-copy"><strong>{connectionHeading.title}</strong><span>{connectionHeading.copy}</span></div></div><div className="rail-rule"/><div className="check-list"><StatusRow label="Prowlarr" status={prowlarrRow.status} tone={prowlarrRow.tone}/><StatusRow label="AI model" status={modelConfigured ? 'Set' : 'Missing'} tone={modelConfigured ? 'ok' : 'error'}/><StatusRow label="Sonarr" status={sonarrRow.status} tone={sonarrRow.tone}/><StatusRow label="Radarr" status={radarrRow.status} tone={radarrRow.tone}/></div></div>
             <div className="privacy-card"><div className="privacy-icon"><KeyRound size={16}/></div><div><strong>Keep this instance private</strong><p>API keys are stored here and visible to anyone with access. Only expose this app on a trusted network.</p></div></div>
            </aside></div></form>}
          {!loading && <div className="research-settings"><ResearchMcpSettings health={health?.researchMcp} onRefreshHealth={refreshHealth}/></div>}
        </>}
      </main>
    </div>
  </div>
}
function Section({ title, description, icon, children }: { title: string; description: string; icon: ReactNode; children: ReactNode }) { return <section className="settings-card"><div className="section-heading"><div className="section-icon">{icon}</div><div className="section-title"><h2>{title}</h2><p>{description}</p></div></div><div className="section-body">{children}</div></section> }
function UnsavedNotice({ dirty }: { dirty: boolean }) { return dirty ? <div className="notice notice-error" role="status"><CircleAlert size={17}/><span>Unsaved settings. Search and automation use the last saved settings.</span></div> : null }
function SettingsUnavailable({ loading, message, retry }: { loading: boolean; message: string; retry(): void }) { return <div className={`notice ${loading ? '' : 'notice-error'}`} role={loading ? 'status' : 'alert'}>{loading ? 'Loading committed settings…' : message}<button className="text-button" type="button" disabled={loading} onClick={retry}>Retry</button></div> }
function Field({ label, value, onChange, multiline = false }: { label: string; value: string; onChange(value: string): void; multiline?: boolean }) {
  const id = useId(), inputRef = useRef<HTMLInputElement>(null), [revealed, setRevealed] = useState(false), [copied, setCopied] = useState(false), [copyFailed, setCopyFailed] = useState(false), secret = label.includes('API key')
  useEffect(() => { if (!copied) return; const timeout = window.setTimeout(() => setCopied(false), 1600); return () => window.clearTimeout(timeout) }, [copied])
  async function copySecret() {
    setCopyFailed(false)
    try {
      if (!navigator.clipboard?.writeText) throw new Error('Clipboard API unavailable')
      await navigator.clipboard.writeText(value)
      setCopied(true)
    } catch {
      const input = inputRef.current
      let copiedWithFallback = false
      if (input) {
        const originalType = input.type
        try {
          input.type = 'text'
          input.select()
          copiedWithFallback = document.execCommand?.('copy') ?? false
        } catch { /* Clipboard fallback is not available in every browser. */ }
        finally { input.type = originalType; input.setSelectionRange(0, 0) }
      }
      if (copiedWithFallback) {
        setCopied(true)
      } else setCopyFailed(true)
    }
  }
  return <div className="field"><label htmlFor={id}>{label}</label>{multiline ? <textarea id={id} rows={3} value={value} onChange={event => onChange(event.target.value)}/> : secret ? <div className="secret-control"><input ref={inputRef} id={id} value={value} type={revealed ? 'text' : 'password'} autoComplete="off" onChange={event => onChange(event.target.value)}/><div className="secret-actions"><button className="icon-button" type="button" onClick={() => setRevealed(!revealed)} aria-label={`${revealed ? 'Hide' : 'Reveal'} ${label}`}>{revealed ? <EyeOff size={16}/> : <Eye size={16}/>}</button><button className={`icon-button ${copied ? 'copied' : ''}`} type="button" disabled={!value} onClick={() => void copySecret()} aria-label={`Copy ${label}`} title={copied ? 'Copied' : 'Copy API key'}>{copied ? <Check size={16}/> : <Copy size={16}/>}</button></div>{copied && <span className="sr-only" role="status">API key copied to clipboard</span>}{copyFailed && <span className="copy-error" role="status">Clipboard is unavailable. Reveal the key and copy it manually.</span>}</div> : <input id={id} value={value} type={label.endsWith('URL') ? 'url' : 'text'} onChange={event => onChange(event.target.value)}/>}</div>
}
const settingsFieldLabels: Record<string, string> = {
  'integrations.prowlarr.url': 'Prowlarr URL', 'integrations.prowlarr.apiKey': 'Prowlarr API key',
  'integrations.prowlarr.tvClientId': 'TV download client', 'integrations.prowlarr.movieClientId': 'Movie download client',
  'integrations.sonarr.url': 'Sonarr URL', 'integrations.sonarr.apiKey': 'Sonarr API key',
  'integrations.radarr.url': 'Radarr URL', 'integrations.radarr.apiKey': 'Radarr API key',
  'ai.apiKey': 'AI API key', 'ai.model': 'Model', 'ai.baseUrl': 'AI API base URL',
   'ai.preferences': 'Automation media preferences', 'monitoring.allowDownloads': 'Allow automatic downloads', 'monitoring.intervalMinutes': 'Check interval (minutes)',
  'monitoring.airingDelayMinutes': 'Delay after air time (minutes)',
  'monitoring.searchRetryMinutes': 'Search-only retry (minutes)', 'monitoring.failureBackoffMinMinutes': 'Initial retry backoff (minutes)',
  'monitoring.failureBackoffMaxMinutes': 'Maximum retry backoff (minutes)', 'monitoring.queueGraceMinutes': 'Queue appearance grace (minutes)',
  'search.maxDecisions': 'Model decisions', 'search.maxSearches': 'Indexer searches', 'search.deadlineMinutes': 'Time limit (minutes)', 'search.concurrentSearches': 'Concurrent searches',
}
const numericValue = (value: string): number => value.trim() === '' ? Number.NaN : Number(value)
function statusRow(configured: boolean, health: ServiceHealth | undefined, failed: boolean): { status: string; tone: 'ok' | 'error' | 'idle' } {
  if (!configured) return { status: 'Not configured', tone: 'idle' }
  if (!health) return failed ? { status: 'Unknown', tone: 'idle' } : { status: 'Checking…', tone: 'idle' }
  if (health.state === 'unconfigured') return { status: 'Not configured', tone: 'idle' }
  const stale = failed || Boolean(health.stale)
  return {
    status: shortHealthLabel(health, stale),
    tone: health.state === 'ok' ? (stale ? 'idle' : 'ok') : health.state === 'error' ? 'error' : 'idle',
  }
}
function Group({ title, fields, update, health }: { title: string; fields: Array<[string, string, string]>; update(key: string, value: string): void; health?: ServiceHealth }) { const Icon = title === 'Prowlarr' ? Waves : title === 'Sonarr' ? Tv : title === 'Radarr' ? Film : Bot; const saved = fields.every(([, value]) => value.trim()); return <div className="service-block"><div className="service-heading"><span className={`service-symbol ${title.toLowerCase()}-symbol`}><Icon size={17}/></span><div><h3>{title}</h3><p>{title === 'Prowlarr' ? 'Indexer manager and download routes' : title === 'Sonarr' ? 'Optional TV library' : title === 'Radarr' ? 'Optional movie library' : 'Ranking and search decisions'}</p></div>{health ? <HealthBadge health={health} className="service-health"/> : <span className={`service-badge ${saved ? 'configured' : ''}`}><span/>{saved ? 'Set' : 'Needs setup'}</span>}</div><div className="field-grid">{fields.map(([label, value, key]) => <Field key={key} label={label} value={value} onChange={value => update(key, value)}/>)}</div></div> }
function StatusRow({ label, status, tone }: { label: string; status: string; tone: 'ok' | 'error' | 'idle' }) { return <div className="check-row"><span className={`check-status ${tone === 'ok' ? 'done' : tone === 'error' ? 'error' : ''}`}>{tone === 'ok' ? <Check size={11}/> : <span/>}</span><span>{label}</span><span className={`check-label ${tone === 'ok' ? 'complete' : tone === 'error' ? 'error' : ''}`}>{status}</span></div> }
function Toggle({ label, description, checked, onChange }: { label: string; description: string; checked: boolean; onChange(value: boolean): void }) { return <div className="toggle-row"><div className="toggle-copy"><strong>{label}</strong><p>{description}</p></div><button className={`switch ${checked ? 'switch-on' : ''}`} role="switch" aria-label={label} aria-checked={checked} type="button" onClick={() => onChange(!checked)}><span/></button></div> }
function DownloadClientField({ label, value, disabled, onChange }: { label: string; value: number | null; disabled: boolean; onChange(value: number | null): void }) {
  const [clients, setClients] = useState<Array<{ id: number; name: string; protocol: string }>>([]), [loading, setLoading] = useState(true), [error, setError] = useState('')
  const hintId = label === 'TV download client' ? 'tv-client-hint' : 'movie-client-hint'
  const load = useCallback(async () => {
    setLoading(true); setError('')
    try { const response = await fetch('/api/v2/download-clients'); if (!response.ok) throw new Error(); const data = await response.json(); setClients(data.items ?? []) }
    catch { setError('Download clients could not be loaded. Saved value is unchanged.') }
    finally { setLoading(false) }
  }, [])
  useEffect(() => { void load() }, [load])
  const savedOption = value !== null && !clients.some(client => client.id === value)
  return <label className="field">{label}<select disabled={disabled || loading} value={value ?? ''} onChange={event => onChange(event.target.value === '' ? null : Number(event.target.value))} aria-describedby={hintId}>
    <option value="">No default client</option>
    {savedOption && <option value={value}>{`Saved client #${value}${loading || error ? '' : ' (unavailable)'}`}</option>}
    {clients.map(client => <option key={client.id} value={String(client.id)}>{client.name} · {client.protocol}</option>)}
  </select><span id={hintId} className="field-hint" role={error ? 'alert' : 'status'}>{loading ? 'Loading download clients…' : error ? <>{error} <button type="button" className="text-button" onClick={() => void load()}>Retry</button></> : clients.length ? 'Choose an automation default. An unresolved saved value is preserved until changed.' : 'No download clients are available. Check Prowlarr; saved value is unchanged.'}</span></label>
}
