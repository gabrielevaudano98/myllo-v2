import { Capacitor } from '@capacitor/core'
import { lazy, Suspense, useEffect, useRef, useState, type ReactNode } from 'react'
import { CommercialPanel } from './CommercialPanel'
import { initialCommercial, type CommercialEvent } from './commercial'
import { CatalogPanel } from './CatalogPanel'
import { CrmPanel } from './CrmPanel'
import type { CatalogItem } from './catalog'
import { initialCrm, type CrmClient, type CrmJob, type CrmState } from './crm'
import { BackupPanel } from './BackupPanel'
import { downloadLocalFile } from './localFiles'
import { ArchiveUpgradeBlocked, DraftConflict, archiveCatalogItem, listCatalog, listDocuments, listDrafts, loadWorkspaceSettings, recordCommercial, saveCatalogItem, saveCrm, saveDraft, savePreferredPresentation } from './drafts'
import { pdfDigest, prepareDocument, visibleQuote, type ArchivedDocument } from './documents'
import { blankMeasures, defaultPresentation, displayTitle, estimate, euro, newDraft, newLine, newRoom, previewProblem, quantityText, roomSurfaces, type Draft, type Room, type RoomMeasures, type Presentation, type WorkLine, type MeasuredLine, type Mode, type Unit } from './quote'

type Screen = 'home' | 'editor' | 'preview' | 'crm' | 'history'
type Feedback = { message: string; error: boolean }

const AccountPanel = lazy(() => import('./AccountPanel'))
const webAccount = Boolean(import.meta.env.VITE_NEON_AUTH_URL) && !Capacitor.isNativePlatform()

function ChoiceDialog({ label, open, onClose, children }: { label: string; open: boolean; onClose: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const dialog = ref.current!
    if (open && !dialog.open) dialog.showModal()
    if (!open && dialog.open) dialog.close()
  }, [open])
  return <dialog ref={ref} aria-label={label} onClose={onClose}>
    <div className="dialog-head"><h2>{label}</h2><button className="action secondary" onClick={onClose}>Chiudi</button></div>
    {children}
  </dialog>
}

export function App() {
  const [screen, setScreen] = useState<Screen>('home')
  const [drafts, setDrafts] = useState<Draft[]>([])
  const [catalog, setCatalog] = useState<CatalogItem[]>([])
  const [crm, setCrm] = useState(initialCrm)
  const [commercial, setCommercial] = useState(initialCommercial)
  const [historyId, setHistoryId] = useState<string>()
  const [historyJobId, setHistoryJobId] = useState<string>()
  const [preferredPresentation, setPreferredPresentation] = useState<Presentation>()
  const fromJob = useRef<{ job: CrmJob; client?: CrmClient } | undefined>(undefined)
  const [archive, setArchive] = useState<ArchivedDocument[]>([])
  const [archived, setArchived] = useState<ArchivedDocument | null>(null)
  const [draft, setDraft] = useState<Draft | null>(null)
  const [dirty, setDirty] = useState(false)
  const [saving, setSaving] = useState(false)
  const savingRef = useRef(false)
  const [storageBlocked, setStorageBlocked] = useState(false)
  const [storage, setStorage] = useState<'loading' | 'ready' | 'failed'>('loading')
  const [notice, setNotice] = useState<Feedback | null>(null)
  const [issue, setIssue] = useState<ReturnType<typeof previewProblem>>(null)
  const [picker, setPicker] = useState(false)
  const [account, setAccount] = useState(() => webAccount && new URLSearchParams(location.search).has('myllo_access'))
  const [leave, setLeave] = useState(false)
  const [offlineReady, setOfflineReady] = useState(false)
  const heading = useRef<HTMLHeadingElement>(null)
  const pendingFocus = useRef('')
  const lastScreen = useRef<Screen>('home')

  function refresh(showLoading = true) {
    if (showLoading) setStorage('loading')
    Promise.all([listDrafts(), listDocuments(), listCatalog(), loadWorkspaceSettings()]).then(([draftList, documents, items, settings]) => {
      setCatalog(items)
      setCrm(settings.crm ?? initialCrm)
      setCommercial(settings.commercial ?? initialCommercial)
      setPreferredPresentation(settings.preferredPresentation)
      setDrafts(draftList)
      setArchive(documents)
      setStorageBlocked(false)
      setStorage('ready')
    }, error => { setStorageBlocked(error instanceof ArchiveUpgradeBlocked); setStorage('failed') })
  }

  useEffect(() => { refresh() }, [])
  useEffect(() => {
    const ready = () => setOfflineReady(true)
    void navigator.serviceWorker?.getRegistration().then(registration => {
      if (registration?.active) ready()
    }).catch(() => undefined)
    window.addEventListener('myllo:offline-ready', ready)
    return () => window.removeEventListener('myllo:offline-ready', ready)
  }, [])

  useEffect(() => {
    if (!dirty) return
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = true }
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [dirty])

  useEffect(() => {
    if (lastScreen.current !== screen) {
      window.scrollTo(0, 0)
      heading.current?.focus({ preventScroll: true })
      lastScreen.current = screen
    }
    if (pendingFocus.current) {
      document.getElementById(pendingFocus.current)?.focus()
      pendingFocus.current = ''
    }
  }, [draft, screen, issue])

  function leaveEditor() {
    if (savingRef.current || screen === 'home') return
    if (dirty) setLeave(true)
    else goHome()
  }

  function goHome() {
    setLeave(false)
    setDraft(null)
    setArchived(null)
    setDirty(false)
    setNotice(null)
    setScreen('home')
  }

  function startDraft(mode: Mode) {
    const linked = fromJob.current
    fromJob.current = undefined
    const base = newDraft(mode)
    edit({
      ...base,
      ...(preferredPresentation ? { presentation: preferredPresentation } : {}),
      ...(linked ? {
        jobId: linked.job.id,
        title: linked.job.title,
        client: linked.client?.name ?? '',
      } : {}),
    })
  }

  async function updateCatalog(item: CatalogItem) {
    await saveCatalogItem(item)
    setCatalog(await listCatalog())
  }

  async function removeCatalog(id: string) {
    await archiveCatalogItem(id)
    setCatalog(await listCatalog())
  }

  async function updateCrm(state: CrmState) {
    try {
      setCrm(await saveCrm(state))
    } catch (error) {
      if (error instanceof DraftConflict) {
        setCrm((await loadWorkspaceSettings()).crm ?? initialCrm)
        throw new Error('Dati aggiornati in un’altra scheda. Controlla le modifiche e riprova.')
      }
      throw error
    }
  }

  function openHistory(id?: string, jobId?: string) {
    setHistoryId(id)
    setHistoryJobId(jobId)
    setNotice(null)
    setScreen('history')
  }

  async function recordHistory(event: CommercialEvent, replaceCurrent: boolean) {
    try {
      const result = await recordCommercial(event, commercial.revision, replaceCurrent)
      setCommercial(result.commercial)
      setCrm(result.crm)
    } catch (error) {
      if (error instanceof DraftConflict) {
        const workspace = await loadWorkspaceSettings()
        setCommercial(workspace.commercial ?? initialCommercial)
        setCrm(workspace.crm ?? initialCrm)
        throw new Error('Lo storico è cambiato in un’altra scheda. Controlla la revisione e riprova.')
      }
      throw error
    }
  }

  async function setCurrentPresentationAsPreferred() {
    try {
      await savePreferredPresentation(presentation)
      setPreferredPresentation(presentation)
      setNotice({ message: 'Stile salvato per i prossimi preventivi.', error: false })
    } catch {
      setNotice({ message: 'Non è stato possibile salvare lo stile preferito.', error: true })
    }
  }

  function edit(value: Draft) {
    setPicker(false)
    setDraft(value)
    setArchived(archive.find(item => item.draftId === value.id && item.draftRevision === value.revision) ?? null)
    setDirty(value.revision === 0)
    setIssue(null)
    setNotice(null)
    setScreen('editor')
  }

  function change(update: (value: Draft) => Draft, field?: string) {
    if (savingRef.current) return
    if (field) pendingFocus.current = field
    setDraft(value => value && update(value))
    setDirty(true)
    setArchived(null)
    setNotice(null)
    setIssue(null)
  }

  async function save(exit = false) {
    if (!draft || savingRef.current || !dirty) return
    savingRef.current = true
    setSaving(true)
    try {
      const result = await saveDraft(draft)
      setDraft(result)
      setDrafts(items => [result, ...items.filter(item => item.id !== result.id)])
      setDirty(false)
      if (exit) goHome()
      else setNotice({ message: 'Bozza salvata su questo dispositivo.', error: false })
    } catch (error) {
      setNotice({ error: true, message: error instanceof DraftConflict
        ? 'La bozza è cambiata in un’altra scheda. Le modifiche sono ancora qui. Puoi salvarle in una nuova bozza.'
        : 'Salvataggio non riuscito. Le modifiche sono ancora nell’editor.' })
    } finally {
      savingRef.current = false
      setSaving(false)
    }
  }

  async function archivePdf() {
    if (!draft || savingRef.current || archived) return
    savingRef.current = true
    setSaving(true)
    setNotice(null)
    try {
      const file = await prepareDocument(draft)
      const saved = await saveDraft(draft, file)
      setDraft(saved)
      setDrafts(items => [saved, ...items.filter(item => item.id !== saved.id)])
      setArchive(items => [file, ...items])
      setArchived(file)
      setDirty(false)
      setNotice({ message: 'PDF archiviato. Puoi scaricare la copia originale.', error: false })
    } catch (error) {
      setNotice({ message: error instanceof DraftConflict
        ? 'La bozza è cambiata in un’altra scheda. Le modifiche sono ancora qui.'
        : error instanceof Error && error.name === 'PdfRenderingError'
          ? error.message
          : 'Il PDF non è stato archiviato. La bozza resta disponibile.', error: true })
    } finally {
      savingRef.current = false
      setSaving(false)
    }
  }

  async function downloadPdf(file: ArchivedDocument) {
    try {
      if (await pdfDigest(file.pdf) !== file.sha256) {
        setNotice({ message: 'La copia PDF non è leggibile. Recuperala da un backup.', error: true })
        return
      }
      await downloadLocalFile(file.pdf, `${file.snapshot.reference}.pdf`)
    } catch {
      setNotice({ message: 'Non è stato possibile scaricare la copia. Riprova dall’archivio.', error: true })
    }
  }

  function preview() {
    if (!draft) return
    const problem = previewProblem(draft)
    if (problem) {
      pendingFocus.current = problem.field
      setIssue(problem)
    } else {
      setScreen('preview')
    }
  }

  function field(fieldId: string, label: string, value: string, update: (value: string) => void, decimal = false, hint?: string, maxLength = 120) {
    const invalid = issue?.field === fieldId
    return <label htmlFor={fieldId}>{label}
      <input id={fieldId} value={value} onChange={event => update(event.target.value)}
        inputMode={decimal ? 'decimal' : undefined} maxLength={decimal ? 9 : maxLength}
        placeholder={hint} aria-invalid={invalid || undefined} aria-describedby={invalid ? `error-${fieldId}` : undefined} />
      {invalid && <span className="error-text" id={`error-${fieldId}`} role="alert">{issue.message}</span>}
    </label>
  }

  function editMeasures(roomId: string, update: (measures: RoomMeasures) => RoomMeasures, focus?: string) {
    change(value => ({ ...value, rooms: value.rooms.map(room => room.id === roomId
      ? { ...room, measures: update(room.measures ?? blankMeasures()) } : room) }), focus)
  }

  function roomMeasurements(room: Room) {
    const measures = room.measures ?? blankMeasures()
    const { walls, ceiling } = roomSurfaces(measures)
    return <details className="measurements">
      <summary>Misure e aperture</summary>
      <div className="measurement-fields">
        {(['length', 'width', 'height'] as const).map(dimension => <div key={dimension}>
          {field(`measure-${dimension}-${room.id}`, { length: 'Lunghezza (m)', width: 'Larghezza (m)', height: 'Altezza (m)' }[dimension],
            measures[dimension], text => editMeasures(room.id, current => ({ ...current, [dimension]: text })), true)}
        </div>)}
      </div>
      <div className="measurement-totals">
        <span>Pareti nette <strong className="money">{walls === null ? '—' : `${quantityText(walls)} m²`}</strong></span>
        <span>Soffitto <strong className="money">{ceiling === null ? '—' : `${quantityText(ceiling)} m²`}</strong></span>
      </div>
      {measures.openings.map((opening, index) => <fieldset className="opening" key={opening.id}>
        <legend>Apertura da detrarre {index + 1}</legend>
        <div className="row-values">
          {(['width', 'height'] as const).map(dimension => <div key={dimension}>
            {field(`opening-${opening.id}-${dimension}`, dimension === 'width' ? 'Larghezza apertura (m)' : 'Altezza apertura (m)',
              opening[dimension], text => editMeasures(room.id, current => ({ ...current, openings: current.openings.map(item =>
                item.id === opening.id ? { ...item, [dimension]: text } : item) })), true)}
          </div>)}
        </div>
        <button type="button" className="remove" aria-label={`Rimuovi apertura ${index + 1}`}
          onClick={() => editMeasures(room.id, current => ({ ...current, openings: current.openings.filter(item => item.id !== opening.id) }), `opening-add-${room.id}`)}>Rimuovi</button>
      </fieldset>)}
      <button type="button" id={`opening-add-${room.id}`} className="action secondary" onClick={() => {
        const opening = { id: crypto.randomUUID(), width: '', height: '' }
        editMeasures(room.id, current => ({ ...current, openings: [...current.openings, opening] }), `opening-${opening.id}-width`)
      }}>+ Detrarre un’apertura</button>
    </details>
  }

  function lineEditor(line: WorkLine | MeasuredLine, room?: Room) {
    const roomId = room?.id
    const source = 'area' in line ? line.source : undefined
    const linked = source && 'surface' in source
    const sourceValue = !source ? 'manual' : 'surface' in source ? source.surface : `replace:${source.replaces}`
    const hasReplacements = room?.lines.some(item => item.source && 'replaces' in item.source && item.source.replaces === line.id)
    const sourceError = issue?.field === `source-${line.id}` ? issue : null
    const billedArea = amounts?.rows.find(row => row.line.id === line.id)?.quantity
    const unit = 'area' in line ? 'sqm' : line.unit ?? 'fixed'
    const priceLabel = { fixed: 'Importo (€)', sqm: 'Prezzo al m² (€)', hour: 'Prezzo all’ora (€)' }[unit]
    function revise(patch: Partial<WorkLine & MeasuredLine>) {
      if (!roomId) change(value => ({ ...value, flat: value.flat.map(item => item.id === line.id ? { ...item, ...patch } : item) }))
      else change(value => ({ ...value, rooms: value.rooms.map(room => room.id === roomId
        ? { ...room, lines: room.lines.map(item => item.id === line.id ? { ...item, ...patch } : item) } : room) }))
    }
    function remove() {
      if (!roomId) change(value => ({ ...value, flat: value.flat.filter(item => item.id !== line.id) }), 'works')
      else change(value => ({ ...value, rooms: value.rooms.map(room => room.id === roomId
        ? { ...room, lines: room.lines.filter(item => item.id !== line.id) } : room) }), `add-${roomId}`)
    }
    return <div className="work-row" key={line.id}>
      <div className="row-head">
        {field(`name-${line.id}`, 'Lavorazione', line.label, label => revise({ label }), false, 'Es. Tinteggiatura pareti')}
        <button type="button" className="remove" disabled={hasReplacements} aria-label={line.label ? `Rimuovi ${line.label}` : 'Rimuovi lavorazione'} onClick={remove}>Rimuovi</button>
      </div>
      {hasReplacements && <p className="muted">Prima di rimuovere questa voce, scollega le finiture che la sostituiscono.</p>}
      <div className="row-values">
        {room && <label><span id={`source-label-${line.id}`}>Origine della superficie</span>
          <select id={`source-${line.id}`} aria-labelledby={`source-label-${line.id}`} value={sourceValue} aria-invalid={Boolean(sourceError) || undefined}
            aria-describedby={sourceError ? `source-error-${line.id}` : undefined} onChange={event => {
              const value = event.target.value
              revise({ source: value === 'manual' ? undefined : value === 'walls' || value === 'ceiling'
                ? { surface: value } : { replaces: value.slice('replace:'.length) } })
            }}>
            <option value="manual" disabled={hasReplacements}>m² manuali</option>
            <option value="walls">Dalle misure · Pareti</option>
            <option value="ceiling">Dalle misure · Soffitto</option>
            {!hasReplacements && room.lines.filter(item => item.id !== line.id && item.source && 'surface' in item.source).map(item =>
              <option key={item.id} value={`replace:${item.id}`}>Sostituisce · {item.label.trim() || 'Voce senza nome'}</option>)}
          </select>
          {sourceError && <span className="error-text" id={`source-error-${line.id}`} role="alert">{sourceError.message}</span>}
        </label>}
        {!('area' in line) && <label>Unità di prezzo
          <select value={unit} onChange={event => {
            const nextUnit = event.target.value as Unit
            if (nextUnit !== unit) revise({ unit: nextUnit, quantity: '', quantitySource: undefined })
          }}>
            <option value="fixed">A corpo</option><option value="sqm">Al m²</option><option value="hour">A ore</option>
          </select>
        </label>}
        {!('area' in line) && unit === 'sqm' && <label className="presentation-check">
          <input type="checkbox" checked={line.quantitySource === 'external'}
            onChange={event => revise({ quantitySource: event.target.checked ? 'external' : undefined })} />
          Usa la superficie esterna del lavoro
        </label>}
        {!('area' in line) && !line.quantitySource && unit !== 'fixed' && field(`quantity-${line.id}`, unit === 'sqm' ? 'Quantità in m²' : 'Ore', line.quantity ?? '', quantity => revise({ quantity }), true, '0,00')}
        {linked && <p className="surface-result">Superficie fatturata <strong className="money">{billedArea == null ? '—' : `${quantityText(billedArea)} m²`}</strong></p>}
        {'area' in line && !linked && field(`area-${line.id}`, source ? 'Superficie da sostituire in m²' : 'Superficie in m²', line.area, area => revise({ area }), true, '0,00')}
        {field(`price-${line.id}`, priceLabel, line.price, price => revise({ price }), true, '0,00')}
      </div>
    </div>
  }

  function add(mode: Mode) {
    if (mode === 'flat') {
      const item = newLine()
      change(value => ({ ...value, flat: [...value.flat, item] }), `name-${item.id}`)
    } else {
      const room = newRoom()
      change(value => ({ ...value, rooms: [...value.rooms, room] }), `room-${room.id}`)
    }
  }

  function addMeasuredLine(roomId: string) {
    const line = { ...newLine(), area: '' }
    change(value => ({ ...value, rooms: value.rooms.map(room => room.id === roomId
      ? { ...room, lines: [...room.lines, line] } : room) }), `name-${line.id}`)
  }

  function changePresentation(patch: Partial<Presentation>) {
    change(value => ({ ...value, presentation: { ...(value.presentation ?? defaultPresentation), ...patch } }))
  }

  const presentation = draft?.presentation ?? defaultPresentation
  const latest = drafts[0]
  const latestAmounts = latest && estimate(latest)
  const amounts = draft && estimate(draft)
  const publicCopy = draft && amounts && screen === 'preview' ? visibleQuote(draft, amounts) : null
  const total = amounts?.ready && amounts.total !== null ? euro(amounts.total) : '—'
  const totalLabel = amounts?.ready && amounts.ready < amounts.rows.length ? 'Totale parziale' : 'Totale'

  return <>
    <a className="skip" href="#main">Vai al contenuto</a>
    <header className="bar"><div className="shell bar-inner">
      <button className="brand" onClick={leaveEditor} aria-label="Myllo, Lavori"><i aria-hidden="true" />myllo</button>
      {screen === 'home' && webAccount
        ? <button className="action secondary" type="button" onClick={() => setAccount(true)}>Account</button>
        : <span className="local-label">Su questo dispositivo</span>}
    </div></header>
    <main className="shell" id="main">
      {screen === 'home' && <>
        <div className="page-head"><h1 tabIndex={-1} ref={heading}>Lavori</h1>
          <button className="action primary" disabled={storage !== 'ready'} onClick={() => setPicker(true)}>+ Nuovo preventivo</button>
        </div>
        {storage === 'loading' && <p role="status">Apro l’archivio locale…</p>}
        {storage === 'failed' && <div className="surface state"><h2>Archivio locale non disponibile</h2>
          <p>{storageBlocked ? 'Chiudi le altre schede di Myllo e riprova.' : 'Consenti l’archiviazione in questo browser e riprova.'}</p><button className="action secondary" onClick={() => refresh()}>Riprova</button></div>}
        {storage === 'ready' && !latest && <section className="feature empty"><div className="feature-body"><h2>Il tuo primo preventivo</h2>
          <p>Inizia dall’importo del lavoro oppure inserisci le misure stanza per stanza.</p></div><div className="feature-art" aria-hidden="true" /></section>}
        {storage === 'ready' && latest && <>
          <section className="feature"><div className="feature-body"><p className="eyebrow">Ultima bozza</p><h2>{displayTitle(latest)}</h2>
            <p>{latest.client.trim() || 'Cliente da indicare'}</p><div className="feature-foot">
              <strong className="money">{latestAmounts?.ready && latestAmounts.total !== null ? euro(latestAmounts.total) : 'Importo da definire'}</strong>
              <button className="action inverse" onClick={() => edit(latest)}>Riprendi bozza</button>
            </div></div><div className="feature-art" aria-hidden="true" /></section>
          {drafts.length > 1 && <section className="list-section"><h2>Altre bozze</h2><ul className="surface draft-list">
            {drafts.slice(1).map(item => <li key={item.id}><button onClick={() => edit(item)}>
              <strong>{displayTitle(item)}</strong><small>{item.client.trim() || 'Cliente da indicare'}</small>
            </button></li>)}
          </ul></section>}
        </>}
        {storage === 'ready' && archive.length > 0 && <section className="list-section">
          <h2>PDF archiviati</h2><ul className="surface draft-list">{archive.map(file => <li key={file.id}>
            <button type="button" onClick={() => void downloadPdf(file)}>
              <strong>{file.snapshot.title}</strong><small className="archive-reference">{file.snapshot.reference} · Scarica PDF</small>
            </button>
          </li>)}</ul>
        </section>}
        {notice?.error && <p className="message error" role="alert">{notice.message}</p>}
        {storage === 'ready' && <div className="archive-tools">
          <button type="button" className="action secondary" onClick={() => { setHistoryJobId(undefined); setScreen('crm') }}>Clienti e richieste</button>
          <CatalogPanel items={catalog} onSave={updateCatalog} onDelete={removeCatalog} />
          <button type="button" className="action secondary" onClick={() => openHistory()}>Storico commerciale</button>
          <BackupPanel onRestored={() => refresh(false)} />
        </div>}
        {offlineReady && <p className="offline-note muted">Myllo è disponibile anche senza rete su questo browser.</p>}
      </>}
      {screen === 'history' && <>
        <CommercialPanel documents={archive} state={commercial} initialId={historyId} backLabel={historyJobId ? 'Richiesta' : 'Lavori'} onBack={() => {
          if (historyJobId) { setScreen('crm'); setNotice(null) } else goHome()
        }} onDownload={downloadPdf} onRecord={recordHistory} />
        {notice?.error && <p className="message error" role="alert">{notice.message}</p>}
      </>}
      {screen === 'crm' && <section>
        <CrmPanel state={crm} onSave={updateCrm} onBack={goHome} initialJobId={historyJobId} onRevisionHistory={openHistory}
          draftsForJob={id => drafts.filter(item => item.jobId === id).map(item => ({ id: item.id, title: displayTitle(item) }))}
          onResumeDraft={id => { const selected = drafts.find(item => item.id === id); if (selected) edit(selected) }}
          revisionsForJob={id => {
            const ids = new Set(drafts.filter(item => item.jobId === id).map(item => item.id))
            return archive.filter(item => ids.has(item.draftId)).map(item => ({ id: item.id, reference: item.snapshot.reference }))
          }}
          onOpenRevision={id => { const selected = archive.find(item => item.id === id); if (selected) void downloadPdf(selected) }}
          onStartDraft={(job, client) => {
          fromJob.current = { job, client }
          setPicker(true)
        }} />
      </section>}
      {screen === 'editor' && draft && <div>
        <button className="back" onClick={leaveEditor}>← Lavori</button>
        <div className="page-head"><div><p className="eyebrow">{dirty ? 'Bozza · Modifiche da salvare' : 'Bozza · Salvata qui'}</p><h1 tabIndex={-1} ref={heading}>Preventivo</h1></div>
          <button type="button" className="action secondary jump-total" onClick={() => document.getElementById('quote-total-heading')?.focus()}>{totalLabel} <strong className="money">{total}</strong> ↓</button>
        </div>
        <form className="editor-layout" noValidate onSubmit={event => { event.preventDefault(); void save() }}>
          <fieldset className="editor-content" disabled={saving}>
            <section className="surface details-box"><h2>Dati del lavoro</h2><div className="details-fields">
              {field('title', 'Titolo del lavoro', draft.title, title => change(value => ({ ...value, title })), false, 'Es. Tinteggiatura appartamento', 160)}
              {field('client', 'Cliente · Facoltativo', draft.client, client => change(value => ({ ...value, client })), false, 'Nome o ragione sociale')}
            </div>
            {draft.flat.some(line => line.quantitySource === 'external') && <div className="external-field">
              {field('external-area', 'Superficie esterna (m²)', draft.externalArea ?? '',
                externalArea => change(value => ({ ...value, externalArea })), true, '0,00')}
            </div>}
            </section>
            <section className="scope" aria-labelledby="works-heading">
              <div className="section-head"><h2 id="works-heading">Lavorazioni</h2><div className="segments" role="group" aria-label="Tipo di voce da aggiungere">
                <button type="button" aria-pressed={draft.mode === 'flat'} onClick={() => change(value => ({ ...value, mode: 'flat' }))}>A corpo</button>
                <button type="button" aria-pressed={draft.mode === 'room'} onClick={() => change(value => ({ ...value, mode: 'room' }))}>Per ambienti</button>
              </div></div>
              {draft.flat.length > 0 && <div className="surface work-group"><h3>Voci del lavoro</h3>{draft.flat.map(line => lineEditor(line))}</div>}
              {draft.rooms.map(room => <div key={room.id} className="surface work-group">
                <div className="room-head">
                  {field(`room-${room.id}`, 'Ambiente', room.name, name => change(value => ({ ...value, rooms: value.rooms.map(item => item.id === room.id ? { ...item, name } : item) })), false, 'Es. Soggiorno', 80)}
                  {room.lines.length === 0 && <button type="button" className="remove" onClick={() => change(value => ({ ...value, rooms: value.rooms.filter(item => item.id !== room.id) }), 'works')}>Rimuovi ambiente</button>}
                </div>
                {roomMeasurements(room)}
                {room.lines.map(line => lineEditor(line, room))}
                <button type="button" id={`add-${room.id}`} className="action secondary group-action" onClick={() => addMeasuredLine(room.id)}>+ Aggiungi lavorazione</button>
              </div>)}
              <button type="button" id="works" className="action secondary add-work" onClick={() => add(draft.mode)} aria-describedby={issue?.field === 'works' ? 'work-error' : undefined}>{draft.mode === 'flat' ? '+ Aggiungi voce a corpo' : '+ Aggiungi ambiente'}</button>
              <CatalogPanel items={catalog} onSave={updateCatalog} onDelete={removeCatalog} disabled={saving}
                triggerLabel="Aggiungi da listino" onApply={line => {
                  change(value => ({ ...value, flat: [...value.flat, line] }), `name-${line.id}`)
                }} />
              {issue?.field === 'works' && <p className="message error" id="work-error" role="alert">{issue.message}</p>}
            </section>
          </fieldset>
          <aside className="summary surface"><div className="summary-heading"><div><h2 id="quote-total-heading" tabIndex={-1}>{totalLabel}</h2>
            <p className="muted">{amounts?.ready || 0} di {amounts?.rows.length || 0} voci con importo</p></div>
            <strong className="money">{total}</strong></div>
            {field('discount', 'Sconto (€) · Facoltativo', draft.discount ?? '', discount => change(value => ({ ...value, discount })), true, '0,00')}
            {amounts?.discount ? <p className="muted">Subtotale {euro(amounts.subtotal ?? 0)}</p> : null}
            <div className="summary-actions"><button type="button" className="action secondary" disabled={saving} onClick={preview}>Anteprima</button>
              <button className="action primary" disabled={saving || !dirty} type="submit">{saving ? 'Salvataggio…' : 'Salva bozza'}</button></div>
            {!leave && notice && <p className={notice.error ? 'message error' : 'message'} role={notice.error ? 'alert' : 'status'}>{notice.message}</p>}
            {notice?.message.includes('un’altra scheda') && <button type="button" className="action secondary" onClick={() => change(value => ({ ...value, id: crypto.randomUUID(), revision: 0 }))}>Prepara una nuova bozza</button>}
          </aside>
        </form>
      </div>}
      {screen === 'preview' && draft && publicCopy && <>
        <button className="back" disabled={saving} onClick={() => setScreen('editor')}>← Preventivo</button>
        <div className="page-head"><h1 tabIndex={-1} ref={heading}>Anteprima</h1>
          {archived
            ? <button className="action primary" onClick={() => void downloadPdf(archived)}>Scarica PDF originale</button>
            : <button className="action primary" disabled={saving} onClick={() => void archivePdf()}>{saving ? 'Archiviazione…' : 'Archivia PDF'}</button>}
        </div>
        <div className="preview-layout">
        <article className={presentation.style === 'band' ? 'document band' : 'document'}>
          <header className="document-heading"><p className="eyebrow">Preventivo lavori</p><h2>{publicCopy.title}</h2></header>
          {publicCopy.client && <p className="muted">Per {publicCopy.client}</p>}
          <ul className="doc-list">{publicCopy.rows.map(({ description, detail, amount }, index) => <li key={index}>
            <span>{description}{detail && <small>{detail}</small>}</span>
            {amount && <strong className="money">{amount}</strong>}</li>)}</ul>
          {publicCopy.discount && <dl className="document-breakdown">
            <div><dt>Subtotale</dt><dd className="money">{publicCopy.subtotal}</dd></div>
            <div><dt>Sconto</dt><dd className="money">− {publicCopy.discount}</dd></div>
          </dl>}
          <div className="document-total"><span>Totale prima dell’eventuale IVA</span><strong className="money">{publicCopy.total}</strong></div>
        </article>
        <aside className="surface presentation" aria-label="Presentazione del preventivo">
          <h2>Presentazione</h2>
          <div className="segments" role="group" aria-label="Stile del documento">
            <button type="button" aria-pressed={presentation.style === 'essential'} disabled={saving} onClick={() => changePresentation({ style: 'essential' })}>Essenziale</button>
            <button type="button" aria-pressed={presentation.style === 'band'} disabled={saving} onClick={() => changePresentation({ style: 'band' })}>Fascia verde</button>
          </div>
          <label className="presentation-check"><input type="checkbox" checked={presentation.showMeasures} disabled={saving}
            onChange={event => changePresentation({ showMeasures: event.target.checked })} />Mostra misure e tariffe</label>
          <label className="presentation-check"><input type="checkbox" checked={presentation.showRowAmounts} disabled={saving}
            onChange={event => changePresentation({ showRowAmounts: event.target.checked })} />Mostra importi delle singole voci</label>
          <button type="button" className="action secondary" disabled={saving || !dirty} onClick={() => void save()}>{saving ? 'Salvataggio…' : 'Salva bozza'}</button>
          <button type="button" className="action secondary" disabled={saving} onClick={() => void setCurrentPresentationAsPreferred()}>Usa per i prossimi preventivi</button>
          <button type="button" className="action secondary" disabled={saving} onClick={() => window.print()}>Stampa anteprima</button>
          {archived && <button type="button" className="action secondary" disabled={saving} onClick={() => openHistory(archived.id)}>Apri lo storico della copia</button>}
          {!leave && notice && <p className={notice.error ? 'message error' : 'message'} role={notice.error ? 'alert' : 'status'}>{notice.message}</p>}
        </aside>
        </div>
      </>}
    </main>
    <ChoiceDialog open={account} label="Il tuo account" onClose={() => {
      const url = new URL(location.href)
      if (url.searchParams.has('myllo_access')) {
        url.searchParams.delete('myllo_access')
        url.searchParams.delete('neon_auth_session_verifier')
        history.replaceState(history.state, '', url.href)
      }
      setAccount(false)
    }}>
      {account && <Suspense fallback={<p role="status">Apro l’account…</p>}><AccountPanel /></Suspense>}
    </ChoiceDialog>
    <ChoiceDialog open={picker} label="Nuovo preventivo" onClose={() => { fromJob.current = undefined; setPicker(false) }}>
      <div className="choices"><button onClick={() => startDraft('flat')}><strong>A corpo</strong><span>Un importo per il lavoro o per una voce.</span></button>
        <button onClick={() => startDraft('room')}><strong>Per ambienti</strong><span>Superfici e prezzi al m², stanza per stanza.</span></button></div>
    </ChoiceDialog>
    <ChoiceDialog open={leave} label="Uscire dalla bozza?" onClose={() => { if (!savingRef.current) setLeave(false) }}>
      <p>Ci sono modifiche da salvare su questo dispositivo.</p>
      <div className="leave-actions">
        <button className="action secondary" disabled={saving} onClick={goHome}>Esci senza salvare</button>
        <button className="action primary" disabled={saving} onClick={() => void save(true)}>Salva ed esci</button>
      </div>
      {notice?.error && <p className="message error" role="alert">{notice.message}</p>}
    </ChoiceDialog>
  </>
}
