import { useEffect, useRef, useState } from 'react'
import { crmDay, recallDayLabel } from './crm'
import {
  commercialChannels, commercialOutcome, currentSentDocument,
  type CommercialChannel, type CommercialEvent, type CommercialState,
} from './commercial'
import type { ArchivedDocument } from './documents'

type Action = 'sent' | 'accepted' | 'rejected' | 'correction'
type Props = {
  documents: ArchivedDocument[]
  state: CommercialState
  initialId?: string
  onBack: () => void
  backLabel?: string
  onDownload: (file: ArchivedDocument) => Promise<void>
  onRecord: (event: CommercialEvent, replaceCurrent: boolean) => Promise<void>
}

const labels = {
  sent: 'Invio dichiarato',
  accepted: 'Accettata',
  rejected: 'Rifiutata',
  correction: 'Rettifica registrata',
} as const

export function CommercialPanel({ documents, state, initialId, onBack, onDownload, onRecord, backLabel = 'Lavori' }: Props) {
  const [documentId, setDocumentId] = useState(initialId ?? documents[0]?.id ?? '')
  const [type, setType] = useState<Action>('sent')
  const [channel, setChannel] = useState<CommercialChannel>('email')
  const [date, setDate] = useState(crmDay)
  const [note, setNote] = useState('')
  const [replace, setReplace] = useState(false)
  const [targetEventId, setTargetEventId] = useState('')
  const [correctedType, setCorrectedType] = useState<Exclude<Action, 'correction'>>('sent')
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<{ text: string; error?: boolean }>()
  const pending = useRef(false)
  const heading = useRef<HTMLHeadingElement>(null)
  useEffect(() => { heading.current?.focus({ preventScroll: true }) }, [])
  const selected = documents.find(document => document.id === documentId)
  const active = selected ? currentSentDocument(state, selected.draftId) : undefined
  const activeFile = documents.find(document => document.id === active)
  const events = state.events.filter(event => event.documentId === documentId)
  const outcome = commercialOutcome(state, documentId)
  const target = events.find(event => event.id === targetEventId)
  const issuedOn = selected ? crmDay(new Date(selected.snapshot.issuedAt)) : '1900-01-01'
  const requiresReplacement = type === 'sent' && !!active && active !== documentId

  function select(id: string) {
    setDocumentId(id)
    setType('sent')
    setDate(crmDay())
    setChannel('email')
    setTargetEventId('')
    setReplace(false)
    setNotice(undefined)
    setNote('')
  }

  async function record() {
    if (!selected || pending.current) return
    if (requiresReplacement && !replace) {
      setNotice({ text: 'Conferma la sostituzione del preventivo corrente.', error: true })
      return
    }
    const base = {
      id: crypto.randomUUID(), draftId: selected.draftId, documentId: selected.id,
      occurredOn: date, recordedAt: Math.max(Date.now(), state.events.at(-1)?.recordedAt ?? 0), channel,
      ...(note.trim() ? { note: note.trim() } : {}),
    }
    if (type === 'correction' && !target) {
      setNotice({ text: 'Scegli l’evento da rettificare.', error: true })
      return
    }
    const event: CommercialEvent = type === 'correction'
      ? { ...base, type, correctedType, correctionOfEventId: targetEventId }
      : { ...base, type }
    pending.current = true
    setBusy(true)
    setNotice(undefined)
    try {
      await onRecord(event, replace)
      setNotice({ text: 'Evento registrato su questa copia.' })
      setNote('')
      setTargetEventId('')
      setReplace(false)
    } catch (error) {
      setNotice({ text: error instanceof Error ? error.message : 'Impossibile registrare l’evento. Riprova.', error: true })
    } finally {
      pending.current = false
      setBusy(false)
    }
  }

  return <>
    <button className="back" type="button" disabled={busy} onClick={onBack}>← {backLabel}</button>
    <div className="page-head"><h1 ref={heading} tabIndex={-1}>Storico commerciale</h1></div>
    {!selected ? <p className="surface state">Archivia un PDF per registrare invio o risposta.</p> : <div className="commercial-layout">
      <section className="surface state commercial-files">
        <h2>Copia del preventivo</h2>
        <label>Revisione archiviata
          <select value={selected.id} onChange={event => select(event.target.value)} disabled={busy}>
            {documents.map(file => <option value={file.id} key={file.id}>
              {file.snapshot.title} · rev. {file.draftRevision} · {file.snapshot.total} · {file.snapshot.reference}
            </option>)}
          </select>
        </label>
        <p className="revision-ref">{selected.snapshot.reference}</p>
        <p>Revisione {selected.draftRevision} · <strong className="money">{selected.snapshot.total}</strong></p>
        {selected.snapshot.client && <p>Per {selected.snapshot.client}</p>}
        <p>{active === selected.id ? 'Offerta corrente' : active ? 'Copia precedente o da inviare' : 'Invio da confermare'}</p>
        {outcome && <p>Esito della copia: {labels[outcome]}</p>}
        <button type="button" className="action secondary" onClick={() => void onDownload(selected)}>Scarica PDF originale</button>
        {active && active !== selected.id && <p className="message">Le risposte registrate qui restano su questa copia. L’offerta corrente è {activeFile?.snapshot.reference ?? 'un’altra revisione'}.</p>}
        <h2>Eventi della copia</h2>
        {events.length ? <ol className="commercial-events">{events.slice().reverse().map(event => (
          <li key={event.id}>
            <strong>{labels[event.type]}{event.type === 'correction' ? ` · ${labels[event.correctedType]}` : ''}</strong><small>{recallDayLabel(event.occurredOn)} · {commercialChannels[event.channel]}</small>
            {event.note && <p>{event.note}</p>}
          </li>
        ))}</ol> : <p className="muted">Nessun invio o esito registrato.</p>}
      </section>
      <form className="surface state commercial-form" onSubmit={event => { event.preventDefault(); void record() }}>
        <h2>Registra un evento</h2>
        <p className="muted">Registra qui ciò che è già avvenuto con il cliente.</p>
        <fieldset disabled={busy}>
          <label>Tipo di evento
            <select value={type} onChange={event => { setType(event.target.value as Action); setReplace(false); setNotice(undefined) }}>
              <option value="sent">Ho inviato questa copia</option>
              <option value="accepted">Il cliente ha accettato</option>
              <option value="rejected">Il cliente ha rifiutato</option>
              {events.length > 0 && <option value="correction">Rettifica un evento</option>}
            </select>
          </label>
          {type === 'correction' && <>
            <label>Evento da rettificare
              <select value={targetEventId} required onChange={event => {
                const item = events.find(entry => entry.id === event.target.value)
                setTargetEventId(event.target.value)
                setCorrectedType(item?.type === 'correction' ? item.correctedType : item?.type ?? 'sent')
                if (item) { setDate(item.occurredOn); setChannel(item.channel) }
              }}>
                <option value="">Scegli l’evento</option>
                {events.map(item =>
                  <option value={item.id} key={item.id}>{labels[item.type]} · {recallDayLabel(item.occurredOn)} · {commercialChannels[item.channel]}</option>)}
              </select>
            </label>
            {target && target.type !== 'sent' && (target.type !== 'correction' || target.correctedType !== 'sent') && <label>Esito corretto
              <select value={correctedType} onChange={event => setCorrectedType(event.target.value as 'accepted' | 'rejected')}>
                <option value="accepted">Accettata</option><option value="rejected">Rifiutata</option>
              </select>
            </label>}
          </>}
          <label>Data dell’evento<input type="date" value={date} min={issuedOn} max={crmDay()} required onChange={event => setDate(event.target.value)} /></label>
          <label>Canale
            <select value={channel} onChange={event => setChannel(event.target.value as CommercialChannel)}>
              {Object.entries(commercialChannels).map(([key, label]) => <option value={key} key={key}>{label}</option>)}
            </select>
          </label>
          <label>{type === 'correction' ? 'Motivo della rettifica' : 'Nota interna · Facoltativa'}
            <input maxLength={500} required={type === 'correction'} value={note} onChange={event => setNote(event.target.value)} />
          </label>
          {requiresReplacement && <label className="presentation-check">
            <input type="checkbox" checked={replace} onChange={event => setReplace(event.target.checked)} />
            Imposta questa copia come offerta corrente
          </label>}
          <button type="submit" className="action primary">{busy ? 'Registrazione…' : 'Registra evento'}</button>
        </fieldset>
        {notice && <p className={notice.error ? 'message error' : 'message'} role={notice.error ? 'alert' : 'status'}>{notice.text}</p>}
      </form>
    </div>}
  </>
}
