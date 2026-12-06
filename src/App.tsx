import { useEffect, useRef, useState, type ReactNode } from 'react'
import { DraftConflict, listDrafts, saveDraft } from './drafts'
import { displayTitle, estimate, euro, newDraft, newLine, newRoom, previewProblem, quantityText, type Draft, type WorkLine, type MeasuredLine, type Mode, type Unit } from './quote'

type Screen = 'home' | 'editor' | 'preview'
type Feedback = { message: string; error: boolean }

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
  const [draft, setDraft] = useState<Draft | null>(null)
  const [dirty, setDirty] = useState(false)
  const [saving, setSaving] = useState(false)
  const savingRef = useRef(false)
  const [storage, setStorage] = useState<'loading' | 'ready' | 'failed'>('loading')
  const [notice, setNotice] = useState<Feedback | null>(null)
  const [issue, setIssue] = useState<ReturnType<typeof previewProblem>>(null)
  const [picker, setPicker] = useState(false)
  const [leave, setLeave] = useState(false)
  const [offlineReady, setOfflineReady] = useState(false)
  const heading = useRef<HTMLHeadingElement>(null)
  const pendingFocus = useRef('')
  const lastScreen = useRef<Screen>('home')

  function refresh() {
    setStorage('loading')
    listDrafts().then(items => { setDrafts(items); setStorage('ready') }, () => setStorage('failed'))
  }

  useEffect(refresh, [])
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
    setDirty(false)
    setNotice(null)
    setScreen('home')
  }

  function edit(value: Draft) {
    setPicker(false)
    setDraft(value)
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
    setNotice(null)
    setIssue(null)
  }

  async function save(exit = false) {
    if (!draft || savingRef.current) return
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

  function lineEditor(line: WorkLine | MeasuredLine, roomId?: string) {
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
        <button type="button" className="remove" aria-label={line.label ? `Rimuovi ${line.label}` : 'Rimuovi lavorazione'} onClick={remove}>Rimuovi</button>
      </div>
      <div className="row-values">
        {!('area' in line) && <label>Unità di prezzo
          <select value={unit} onChange={event => {
            const nextUnit = event.target.value as Unit
            if (nextUnit !== unit) revise({ unit: nextUnit, quantity: '' })
          }}>
            <option value="fixed">A corpo</option><option value="sqm">Al m²</option><option value="hour">A ore</option>
          </select>
        </label>}
        {!('area' in line) && unit !== 'fixed' && field(`quantity-${line.id}`, unit === 'sqm' ? 'Quantità in m²' : 'Ore', line.quantity ?? '', quantity => revise({ quantity }), true, '0,00')}
        {'area' in line && field(`area-${line.id}`, 'Superficie in m²', line.area, area => revise({ area }), true, '0,00')}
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

  const latest = drafts[0]
  const latestAmounts = latest && estimate(latest)
  const amounts = draft && estimate(draft)
  const total = amounts?.ready && amounts.total !== null ? euro(amounts.total) : '—'
  const totalLabel = amounts?.ready && amounts.ready < amounts.rows.length ? 'Totale parziale' : 'Totale'

  return <>
    <a className="skip" href="#main">Vai al contenuto</a>
    <header className="bar"><div className="shell bar-inner">
      <button className="brand" onClick={leaveEditor} aria-label="Myllo, Lavori"><i aria-hidden="true" />myllo</button>
      <span className="local-label">Su questo dispositivo</span>
    </div></header>
    <main className="shell" id="main">
      {screen === 'home' && <>
        <div className="page-head"><h1 tabIndex={-1} ref={heading}>Lavori</h1>
          <button className="action primary" disabled={storage !== 'ready'} onClick={() => setPicker(true)}>+ Nuovo preventivo</button>
        </div>
        {storage === 'loading' && <p role="status">Apro l’archivio locale…</p>}
        {storage === 'failed' && <div className="surface state"><h2>Archivio locale non disponibile</h2>
          <p>Consenti l’archiviazione in questo browser e riprova.</p><button className="action secondary" onClick={refresh}>Riprova</button></div>}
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
        {offlineReady && <p className="offline-note muted">Myllo è disponibile anche senza rete su questo browser.</p>}
      </>}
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
            </div></section>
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
                {room.lines.map(line => lineEditor(line, room.id))}
                <button type="button" id={`add-${room.id}`} className="action secondary group-action" onClick={() => addMeasuredLine(room.id)}>+ Aggiungi lavorazione</button>
              </div>)}
              <button type="button" id="works" className="action secondary add-work" onClick={() => add(draft.mode)} aria-describedby={issue?.field === 'works' ? 'work-error' : undefined}>{draft.mode === 'flat' ? '+ Aggiungi voce a corpo' : '+ Aggiungi ambiente'}</button>
              {issue?.field === 'works' && <p className="message error" id="work-error" role="alert">{issue.message}</p>}
            </section>
          </fieldset>
          <aside className="summary surface"><div className="summary-heading"><div><h2 id="quote-total-heading" tabIndex={-1}>{totalLabel}</h2>
            <p className="muted">{amounts?.ready || 0} di {amounts?.rows.length || 0} voci con importo</p></div>
            <strong className="money">{total}</strong></div>
            {field('discount', 'Sconto (€) · Facoltativo', draft.discount ?? '', discount => change(value => ({ ...value, discount })), true, '0,00')}
            {amounts?.discount ? <p className="muted">Subtotale {euro(amounts.subtotal ?? 0)}</p> : null}
            <div className="summary-actions"><button type="button" className="action secondary" disabled={saving} onClick={preview}>Anteprima</button>
              <button className="action primary" disabled={saving} type="submit">{saving ? 'Salvataggio…' : 'Salva bozza'}</button></div>
            {!leave && notice && <p className={notice.error ? 'message error' : 'message'} role={notice.error ? 'alert' : 'status'}>{notice.message}</p>}
            {notice?.message.includes('un’altra scheda') && <button type="button" className="action secondary" onClick={() => change(value => ({ ...value, id: crypto.randomUUID(), revision: 0 }))}>Prepara una nuova bozza</button>}
          </aside>
        </form>
      </div>}
      {screen === 'preview' && draft && amounts && <>
        <button className="back" onClick={() => setScreen('editor')}>← Preventivo</button>
        <div className="page-head"><h1 tabIndex={-1} ref={heading}>Anteprima</h1><button className="action primary" onClick={() => window.print()}>Stampa o salva PDF</button></div>
        <article className="document"><p className="eyebrow">Preventivo lavori</p><h2>{displayTitle(draft)}</h2>
          {draft.client.trim() && <p className="muted">Per {draft.client.trim()}</p>}
          <ul className="doc-list">{amounts.rows.map(({ line, room, unit, quantity, rate, amount }) => <li key={line.id}><span>{room ? `${room.name} · ` : ''}{line.label}
            {unit !== 'fixed' && quantity !== null && rate !== null && <small>{quantityText(quantity)} {unit === 'sqm' ? 'm²' : 'h'} × {euro(rate)}/{unit === 'sqm' ? 'm²' : 'h'}</small>}</span>
            <strong className="money">{amount === null ? '—' : euro(amount)}</strong></li>)}</ul>
          {amounts.discount > 0 && amounts.subtotal !== null && <dl className="document-breakdown">
            <div><dt>Subtotale</dt><dd className="money">{euro(amounts.subtotal)}</dd></div>
            <div><dt>Sconto</dt><dd className="money">− {euro(amounts.discount)}</dd></div>
          </dl>}
          <div className="document-total"><span>Totale prima dell’eventuale IVA</span><strong className="money">{total}</strong></div>
        </article>
      </>}
    </main>
    <ChoiceDialog open={picker} label="Nuovo preventivo" onClose={() => setPicker(false)}>
      <div className="choices"><button onClick={() => edit(newDraft('flat'))}><strong>A corpo</strong><span>Un importo per il lavoro o per una voce.</span></button>
        <button onClick={() => edit(newDraft('room'))}><strong>Per ambienti</strong><span>Superfici e prezzi al m², stanza per stanza.</span></button></div>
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
