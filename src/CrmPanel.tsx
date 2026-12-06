import { useEffect, useRef, useState, type FormEvent } from 'react'
import {
  completeCrmRecall, crmAgenda, crmChannels, crmContact, crmDay, crmLimits, recallDayLabel,
  updateCrmJob, validRecallDay, type CrmChannel, type CrmClient, type CrmJob, type CrmRecall, type CrmState,
} from './crm'
import './crm.css'

type Revision = { id: string; reference: string }

type Props = {
  state: CrmState
  initialJobId?: string
  onSave: (next: CrmState) => Promise<void>
  onStartDraft: (job: CrmJob, client: CrmClient | undefined) => void
  onBack: () => void
  draftsForJob?: (id: string) => { id: string; title: string }[]
  onResumeDraft?: (id: string) => void
  revisionsForJob?: (id: string) => Revision[]
  onOpenRevision?: (id: string) => void
  onRevisionHistory?: (id: string, jobId: string) => void
}

type View = { type: 'list' } | { type: 'job'; id: string } | { type: 'editor'; id?: string }
type Filter = 'today' | 'upcoming' | 'requests' | 'clients'

const filters: Record<Filter, string> = {
  today: 'Oggi',
  upcoming: 'In programma',
  requests: 'Richieste',
  clients: 'Clienti',
}

function normalizeMatch(value: string) {
  return value.normalize('NFD').replace(/\p{M}/gu, '').toLocaleLowerCase('it-IT')
}

function JobForm({ state, job, onSave, onCancel, busy }: {
  state: CrmState
  job?: CrmJob
  onSave: (job: CrmJob, client?: CrmClient) => void
  onCancel: () => void
  busy: boolean
}) {
  const [title, setTitle] = useState(job?.title ?? '')
  const [clientId, setClientId] = useState(job?.clientId ?? '')
  const [name, setName] = useState('')
  const [phone, setPhone] = useState('')
  const [email, setEmail] = useState('')
  const [location, setLocation] = useState(job?.location ?? '')
  const [channel, setChannel] = useState<CrmChannel>(job?.channel ?? 'none')
  const [notes, setNotes] = useState(job?.notes ?? '')
  const [validation, setValidation] = useState('')
  const titleField = useRef<HTMLInputElement>(null)
  const nameField = useRef<HTMLInputElement>(null)

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!title.trim()) {
      setValidation('Scrivi l’oggetto della richiesta.')
      titleField.current?.focus()
      return
    }
    if (clientId === 'new' && !name.trim()) {
      setValidation('Scrivi il nome del cliente.')
      nameField.current?.focus()
      return
    }
    if ((clientId === 'new' && state.clients.length >= crmLimits.clients) || (!job && state.jobs.length >= crmLimits.jobs)) {
      setValidation('Hai raggiunto il limite dell’archivio locale.')
      return
    }
    const client = clientId === 'new' ? { id: crypto.randomUUID(), name: name.trim(), phone: phone.trim(), email: email.trim() } : undefined
    onSave({
      ...job,
      id: job?.id ?? crypto.randomUUID(),
      title: title.trim(),
      clientId: client?.id ?? (clientId || undefined),
      location: location.trim(),
      channel,
      notes: notes.trim(),
      createdAt: job?.createdAt ?? Date.now(),
    }, client)
  }

  return <form className="surface crm-card crm-fields" onSubmit={submit}>
    <fieldset disabled={busy} className="crm-fields">
      <label>Oggetto della richiesta
        <input ref={titleField} value={title} onChange={event => setTitle(event.target.value)} maxLength={crmLimits.title} required placeholder="Es. Tinteggiatura ingresso" />
      </label>
      <label htmlFor="crm-client">Cliente · Facoltativo</label>
      <select id="crm-client" value={clientId} onChange={event => setClientId(event.target.value)}>
        <option value="">Cliente da indicare</option><option value="new">+ Aggiungi un cliente</option>
        {state.clients.map(client => <option key={client.id} value={client.id}>
          {client.name}{client.phone || client.email ? ` · ${client.phone || client.email}` : ''}
        </option>)}
      </select>
      {clientId === 'new' && <div className="crm-fields crm-client-details">
        <label>Nome del cliente
          <input ref={nameField} value={name} onChange={event => setName(event.target.value)} maxLength={crmLimits.name} required />
        </label>
        <div className="crm-split">
          <label>Telefono del cliente
            <input type="tel" value={phone} onChange={event => setPhone(event.target.value)} maxLength={crmLimits.phone} />
          </label>
          <label>Email del cliente
            <input type="email" value={email} onChange={event => setEmail(event.target.value)} maxLength={crmLimits.email} />
          </label>
        </div>
      </div>}
      <div className="crm-split">
        <label>Luogo del lavoro
          <input value={location} onChange={event => setLocation(event.target.value)} maxLength={crmLimits.location} placeholder="Es. Via Roma 12" />
        </label>
        <div className="crm-field">
          <label htmlFor="crm-channel">Canale</label>
          <select id="crm-channel" value={channel} onChange={event => setChannel(event.target.value as CrmChannel)}>
            {(Object.keys(crmChannels) as CrmChannel[]).map(value => <option key={value} value={value}>{crmChannels[value]}</option>)}
          </select>
        </div>
      </div>
      <label>Note della richiesta
        <textarea value={notes} onChange={event => setNotes(event.target.value)} maxLength={crmLimits.notes} rows={3} />
      </label>
      {validation && <p className="message error" role="alert">{validation}</p>}
      <div className="crm-actions">
        <button className="action primary" type="submit">{busy ? 'Salvataggio…' : 'Salva richiesta'}</button>
        <button className="action secondary" type="button" onClick={onCancel}>Annulla</button>
      </div>
    </fieldset>
  </form>
}

function RecallForm({ value, revisions, onSave, onCancel, busy }: {
  value?: CrmRecall
  revisions: Revision[]
  onSave: (recall: CrmRecall) => void
  onCancel: () => void
  busy: boolean
}) {
  const [text, setText] = useState(value?.completedAt === undefined ? value?.text ?? '' : '')
  const [dueOn, setDueOn] = useState(value?.completedAt === undefined ? value?.dueOn ?? '' : '')
  const [documentId, setDocumentId] = useState(value?.completedAt === undefined ? value?.documentId ?? '' : '')
  const unavailableRevision = documentId && !revisions.some(item => item.id === documentId)
  return <form className="crm-fields" onSubmit={event => {
    event.preventDefault()
    if (dueOn && !validRecallDay(dueOn)) return
    onSave({ text: text.trim() || 'Richiama il cliente', dueOn, ...(documentId ? { documentId } : {}) })
  }}>
    <fieldset disabled={busy} className="crm-fields">
      <div className="crm-split">
        <label>Prossima azione
          <input autoFocus value={text} onChange={event => setText(event.target.value)} maxLength={crmLimits.recall} placeholder="Es. Richiama per il sopralluogo" />
        </label>
        <label>Data · Facoltativa
          <input type="date" value={dueOn} min="1900-01-01" max="9999-12-31" onChange={event => setDueOn(event.target.value)} />
        </label>
      </div>
      {(revisions.length > 0 || unavailableRevision) && <div className="crm-field">
        <label htmlFor="crm-recall-document">Preventivo da richiamare · Facoltativo</label>
        <select id="crm-recall-document" value={documentId} onChange={event => setDocumentId(event.target.value)}>
          <option value="">Nessun PDF collegato</option>
          {unavailableRevision && <option value={documentId}>PDF collegato non disponibile</option>}
          {revisions.map(item => <option key={item.id} value={item.id}>{item.reference}</option>)}
        </select>
      </div>}
      <div className="crm-actions">
        <button className="action primary" type="submit">Salva richiamo</button>
        <button className="action secondary" type="button" onClick={onCancel}>Annulla</button>
      </div>
    </fieldset>
  </form>
}

export function CrmPanel({
  state, initialJobId, onSave, onStartDraft, onBack, draftsForJob, onResumeDraft, revisionsForJob, onOpenRevision, onRevisionHistory,
}: Props) {
  const [view, setView] = useState<View>(() => initialJobId && state.jobs.some(job => job.id === initialJobId)
    ? { type: 'job', id: initialJobId } : { type: 'list' })
  const [filter, setFilter] = useState<Filter>('today')
  const [query, setQuery] = useState('')
  const [selectedClient, setSelectedClient] = useState('')
  const [recallForm, setRecallForm] = useState(false)
  const [notice, setNotice] = useState<{ text: string; error?: boolean }>()
  const [busy, setBusy] = useState(false)
  const [today, setToday] = useState(crmDay)
  const busyRef = useRef(false)
  const heading = useRef<HTMLHeadingElement>(null)
  const recallTrigger = useRef<HTMLButtonElement>(null)

  const currentJob = view.type !== 'list' ? state.jobs.find(job => job.id === view.id) : undefined
  const byClient = new Map(state.clients.map(client => [client.id, client]))
  const linkedDrafts = currentJob ? draftsForJob?.(currentJob.id) ?? [] : []
  const revisions = currentJob ? revisionsForJob?.(currentJob.id) ?? [] : []
  const recallRevision = revisions.find(item => item.id === currentJob?.recall?.documentId)
  const currentClient = byClient.get(currentJob?.clientId ?? '')
  const contact = currentJob ? crmContact(currentJob, currentClient) : undefined
  const agenda = crmAgenda(state.jobs, today)
  const cleanQuery = normalizeMatch(query.trim())
  const requests = [...state.jobs].sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id))
  const matchingRequests = requests.filter(job => (!selectedClient || job.clientId === selectedClient) &&
    (!cleanQuery || normalizeMatch(`${job.title} ${job.location} ${byClient.get(job.clientId ?? '')?.name ?? ''}`).includes(cleanQuery)))

  useEffect(() => {
    const update = () => setToday(crmDay())
    const timer = window.setInterval(update, 60_000)
    window.addEventListener('focus', update)
    return () => { window.clearInterval(timer); window.removeEventListener('focus', update) }
  }, [])

  useEffect(() => {
    heading.current?.focus({ preventScroll: true })
    window.scrollTo(0, 0)
  }, [view])

  function navigate(next: View) {
    setNotice(undefined)
    setRecallForm(false)
    setView(next)
  }

  async function save(next: CrmState, message: string, callback?: () => void) {
    if (busyRef.current) return
    busyRef.current = true
    setBusy(true)
    setNotice(undefined)
    try {
      await onSave(next)
      callback?.()
      setNotice({ text: message })
    } catch (error) {
      setNotice({ text: error instanceof Error ? error.message : 'Salvataggio non riuscito. Riprova.', error: true })
    } finally {
      busyRef.current = false
      setBusy(false)
    }
  }

  function goBack() {
    if (view.type === 'list') onBack()
    else if (view.type === 'editor' && currentJob) navigate({ type: 'job', id: currentJob.id })
    else navigate({ type: 'list' })
  }

  function jobList(jobs: CrmJob[], showRecall = false) {
    return <ul className="surface draft-list crm-list">{jobs.map(job => {
      const client = byClient.get(job.clientId ?? '')
      return <li key={job.id}><button type="button" onClick={() => navigate({ type: 'job', id: job.id })}>
        <span><strong>{job.title}</strong><small>{client?.name ?? 'Cliente da indicare'}{job.location && ` · ${job.location}`}</small>
          {showRecall && job.recall && <small>{job.recall.text}{job.recall.completedAt !== undefined ? ' · Concluso'
            : job.recall.dueOn ? ` · ${recallDayLabel(job.recall.dueOn)}` : ' · Da programmare'}</small>}
        </span><span className="crm-arrow" aria-hidden="true">→</span>
      </button></li>
    })}</ul>
  }

  let title = 'Oggi'
  if (view.type === 'editor') title = currentJob ? 'Modifica richiesta' : 'Nuova richiesta'
  else if (view.type === 'job') title = currentJob?.title ?? 'Richiesta'
  else title = filters[filter]

  return <section className="crm-panel" aria-labelledby="crm-title">
    <button className="back" type="button" onClick={goBack} disabled={busy}>← {view.type === 'list' ? 'Lavori' : view.type === 'editor' && currentJob ? 'Richiesta' : filters[filter]}</button>
    <div className="page-head">
      <h1 id="crm-title" tabIndex={-1} ref={heading}>{title}</h1>
      {view.type === 'list' && <button className="action primary" type="button" onClick={() => navigate({ type: 'editor' })}>+ Nuova richiesta</button>}
      {view.type === 'job' && currentJob && <button className="action primary" type="button" disabled={busy} onClick={() => onStartDraft(currentJob, currentClient)}>Nuovo preventivo</button>}
    </div>

    {notice && <p className={notice.error ? 'message error crm-notice' : 'message crm-notice'} role={notice.error ? 'alert' : 'status'}>{notice.text}</p>}

    {view.type === 'list' && <>
      <div className="segments crm-tabs" role="group" aria-label="Vista richieste">
        {(Object.keys(filters) as Filter[]).map(item => <button key={item} type="button" aria-pressed={filter === item} onClick={() => {
          setNotice(undefined)
          if (item === 'requests') { setSelectedClient(''); setQuery('') }
          setFilter(item)
        }}>{filters[item]}</button>)}
      </div>
      {filter === 'today' && <div className="crm-lists">
        {agenda.overdue.length > 0 && <section><h2>Arretrati</h2>{jobList(agenda.overdue, true)}</section>}
        {agenda.today.length > 0 && <section><h2>Da fare oggi</h2>{jobList(agenda.today, true)}</section>}
        {agenda.overdue.length + agenda.today.length === 0 && <p className="surface crm-card">Nessun richiamo da fare oggi.</p>}
      </div>}
      {filter === 'upcoming' && <div className="crm-lists">
        {agenda.upcoming.length ? jobList(agenda.upcoming, true) : <p className="surface crm-card">Nessun richiamo programmato.</p>}
      </div>}
      {filter === 'requests' && <div className="crm-lists">
        <div className="surface crm-card crm-field">
          {selectedClient && <div className="crm-actions"><strong>{byClient.get(selectedClient)?.name}</strong>
            <button type="button" className="action secondary" onClick={() => setSelectedClient('')}>Mostra tutte</button>
          </div>}
          <label>Cerca richiesta o cliente
            <input type="search" value={query} onChange={event => setQuery(event.target.value)} />
          </label>
        </div>
        {matchingRequests.length ? jobList(matchingRequests, true) : <p className="surface crm-card">{query ? 'Nessuna richiesta trovata.' : 'Nessuna richiesta salvata.'}</p>}
      </div>}
      {filter === 'clients' && <div className="crm-lists">
        {state.clients.length ? <ul className="surface draft-list crm-list">
          {state.clients.map(client => <li key={client.id}><button type="button" onClick={() => {
            setSelectedClient(client.id); setQuery(''); setFilter('requests')
          }}><span><strong>{client.name}</strong>{(client.phone || client.email) && <small>{client.phone || client.email}</small>}</span>
            <span className="crm-arrow" aria-hidden="true">→</span></button></li>)}
        </ul> : <p className="surface crm-card">Aggiungi un cliente mentre salvi una richiesta.</p>}
      </div>}
    </>}

    {view.type === 'editor' && <JobForm key={view.id ?? 'new'} state={state} job={currentJob} busy={busy} onCancel={goBack}
      onSave={(job, client) => {
        const updated = currentJob ? updateCrmJob(state, job) : { ...state, jobs: [job, ...state.jobs] }
        const next = client ? { ...updated, clients: [...updated.clients, client] } : updated
        void save(next, 'Richiesta salvata.', () => navigate({ type: 'job', id: job.id }))
      }} />}

    {view.type === 'job' && currentJob && <div className="crm-lists">
      <section className="surface crm-card crm-fields">
        <div className="section-head"><h2>Dati della richiesta</h2>
          <button type="button" className="action secondary" disabled={busy} onClick={() => navigate({ type: 'editor', id: currentJob.id })}>Modifica richiesta</button>
        </div>
        <dl className="crm-details">
          <div><dt>Cliente</dt><dd>{currentClient?.name ?? 'Da indicare'}</dd></div>
          {currentClient?.phone && <div><dt>Telefono</dt><dd>{currentClient.phone}</dd></div>}
          {currentClient?.email && <div><dt>Email</dt><dd>{currentClient.email}</dd></div>}
          {currentJob.location && <div><dt>Luogo</dt><dd>{currentJob.location}</dd></div>}
          {currentJob.channel !== 'none' && <div><dt>Canale</dt><dd>{crmChannels[currentJob.channel]}</dd></div>}
          {currentJob.notes && <div><dt>Note</dt><dd>{currentJob.notes}</dd></div>}
        </dl>
        {contact && <a className="action secondary crm-contact" href={contact.href}>{contact.label}</a>}
      </section>
      {onResumeDraft && linkedDrafts.length > 0 && <section>
        <h2>Bozze del lavoro</h2>
        <ul className="surface draft-list crm-list">{linkedDrafts.map(item => <li key={item.id}>
          <button type="button" disabled={busy} onClick={() => onResumeDraft(item.id)}>
            <span><strong>{item.title}</strong><small>Riprendi bozza</small></span><span className="crm-arrow" aria-hidden="true">→</span>
          </button>
        </li>)}</ul>
      </section>}
      {onRevisionHistory && revisions.length > 0 && <section>
        <h2>Copie archiviate</h2>
        <ul className="surface draft-list crm-list">{revisions.map(item => <li key={item.id}>
          <button type="button" disabled={busy} aria-label={`Apri storico della copia ${item.reference}`}
            onClick={() => onRevisionHistory(item.id, currentJob.id)}>
            <span><strong>{item.reference}</strong><small>Apri storico della copia</small></span><span className="crm-arrow" aria-hidden="true">→</span>
          </button>
        </li>)}</ul>
      </section>}
      <section className="surface crm-card crm-fields">
        <h2>Prossima azione</h2>
        {recallForm ? <RecallForm value={currentJob.recall} revisions={revisions} busy={busy}
          onCancel={() => { setRecallForm(false); window.requestAnimationFrame(() => recallTrigger.current?.focus()) }}
          onSave={recall => void save(updateCrmJob(state, { ...currentJob, recall }), 'Richiamo salvato.', () => setRecallForm(false))} />
          : <>
            {currentJob.recall ? <div>
              <p><strong>{currentJob.recall.text}</strong></p>
              <p className="muted">{currentJob.recall.completedAt !== undefined ? 'Concluso' : currentJob.recall.dueOn ? recallDayLabel(currentJob.recall.dueOn) : 'Da programmare'}</p>
              {currentJob.recall.documentId && <p className="muted">{recallRevision ? `Copia ${recallRevision.reference}` : 'PDF collegato non disponibile'}</p>}
            </div> : <p className="muted">Nessun richiamo.</p>}
            <div className="crm-actions">
              <button ref={recallTrigger} type="button" className="action secondary" disabled={busy} onClick={() => { setNotice(undefined); setRecallForm(true) }}>
                {currentJob.recall && currentJob.recall.completedAt === undefined ? 'Modifica richiamo' : 'Aggiungi richiamo'}
              </button>
              {recallRevision && onOpenRevision && <button type="button" className="action secondary" disabled={busy}
                onClick={() => onOpenRevision(recallRevision.id)}>Scarica PDF del richiamo</button>}
              {currentJob.recall && currentJob.recall.completedAt === undefined && <button type="button" className="action secondary" disabled={busy}
                onClick={() => void save(updateCrmJob(state, completeCrmRecall(currentJob)), 'Richiamo concluso.')}>Segna come concluso</button>}
            </div>
          </>}
      </section>
    </div>}
  </section>
}
