import { useEffect, useId, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { hundredths, type Unit, type WorkLine } from './quote'
import { copyCatalogItemToWorkLine, normalizeCatalogItem, type CatalogInput, type CatalogItem } from './catalog'
import './catalog.css'

const units: { value: Unit; label: string; short: string }[] = [
  { value: 'fixed', label: 'A corpo', short: 'a corpo' },
  { value: 'sqm', label: 'Al metro quadrato', short: 'm²' },
  { value: 'hour', label: 'A ore', short: 'ora' },
]

const suggestions: CatalogItem[] = [
  { id: 'template-protezione', name: 'Protezione di pavimenti e arredi', unit: 'fixed' },
  { id: 'template-preparazione', name: 'Preparazione delle pareti', unit: 'sqm' },
  { id: 'template-tinteggiatura', name: 'Tinteggiatura delle pareti', unit: 'sqm' },
]

type Props = {
  items: CatalogItem[]
  onSave: (item: CatalogItem) => void | Promise<void>
  onDelete: (id: string) => void | Promise<void>
  onApply?: (line: WorkLine) => void
  disabled?: boolean
  triggerLabel?: string
}

export function CatalogPanel({ items, onSave, onDelete, onApply, disabled = false, triggerLabel = 'Listino personale' }: Props) {
  const titleId = useId()
  const [open, setOpen] = useState(false)
  const [editing, setEditing] = useState<CatalogItem | null>(null)
  const [name, setName] = useState('')
  const [unit, setUnit] = useState<Unit>('fixed')
  const [price, setPrice] = useState('')
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)
  const dialog = useRef<HTMLDialogElement>(null)
  const nameField = useRef<HTMLInputElement>(null)

  useEffect(() => {
    const node = dialog.current
    if (!node) return
    if (open && !node.open) node.showModal()
    if (!open && node.open) node.close()
  }, [open])

  function start(item?: CatalogItem, asNew = false) {
    setEditing(asNew ? null : item ?? null)
    setName(item?.name ?? '')
    setUnit(item?.unit ?? 'fixed')
    setPrice(item?.price ?? '')
    setError('')
    nameField.current?.focus()
  }

  async function save() {
    if (saving) return
    if (!name.trim()) { setError('Inserisci il nome della lavorazione.'); nameField.current?.focus(); return }
    if (price.trim() && hundredths(price) === null) { setError('Inserisci un prezzo valido, per esempio 18,50.'); return }
    const input: CatalogInput = { id: editing?.id, name, unit, price: price.trim() }
    setSaving(true)
    try {
      await onSave(normalizeCatalogItem(input))
      setEditing(null)
      setName('')
      setPrice('')
      setError('')
    } catch {
      setError('Non è stato possibile salvare. Riprova.')
    } finally { setSaving(false) }
  }

  function apply(item: CatalogItem) {
    onApply?.(copyCatalogItemToWorkLine(item))
    if (onApply) setOpen(false)
  }

  const available = items.filter(item => !item.archived)
  const archived = items.filter(item => item.archived)
  return <>
    <button type="button" className="action secondary catalog-open" onClick={() => setOpen(true)} disabled={disabled}>{triggerLabel}</button>
    {createPortal(<dialog ref={dialog} className="catalog-dialog" aria-labelledby={titleId} onClose={() => setOpen(false)}>
      <div className="catalog-head">
        <div><p className="eyebrow">LE TUE LAVORAZIONI</p><h2 id={titleId}>Listino personale</h2></div>
        <button type="button" className="action secondary" onClick={() => setOpen(false)}>Chiudi</button>
      </div>
      <p className="catalog-intro">Salva i nomi che usi spesso. Ogni volta puoi cambiare prezzo e quantità nel preventivo.</p>

      <details className="catalog-suggestions"><summary>Suggerimenti senza prezzo</summary>
        <ul className="catalog-list">{suggestions.map(item => <li key={item.id} className="catalog-item">
          <strong>{item.name}</strong>
          <div className="catalog-item-actions">
            {onApply && <button type="button" className="action secondary" onClick={() => apply(item)}>Usa nel preventivo</button>}
            <button type="button" className="catalog-text-action" onClick={() => start(item, true)}>Personalizza</button>
          </div>
        </li>)}</ul>
      </details>

      <form className="catalog-form" onSubmit={event => { event.preventDefault(); event.stopPropagation(); void save() }}>
        <h3>{editing ? 'Modifica lavorazione' : 'Aggiungi al listino'}</h3>
        <label>Nome lavorazione
          <input ref={nameField} value={name} maxLength={120} placeholder="Es. Tinteggiatura pareti" onChange={event => setName(event.target.value)} />
        </label>
        <div className="catalog-fields">
          <label>Unità di prezzo
            <select value={unit} onChange={event => setUnit(event.target.value as Unit)}>
              {units.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
            </select>
          </label>
          <label>Prezzo predefinito <span className="muted">facoltativo</span>
            <input value={price} inputMode="decimal" maxLength={9} placeholder="Lascia vuoto" onChange={event => setPrice(event.target.value)} />
          </label>
        </div>
        {error && <p className="catalog-error" role="alert">{error}</p>}
        <div className="catalog-form-actions">
          {editing && <button type="button" className="action secondary" onClick={() => { setEditing(null); setName(''); setPrice(''); setError('') }}>Annulla modifica</button>}
          <button type="submit" className="action primary" disabled={saving}>{saving ? 'Salvataggio…' : editing ? 'Salva modifiche' : 'Salva nel listino'}</button>
        </div>
      </form>

      <section className="catalog-list" aria-label="Lavorazioni salvate">
        <div className="catalog-list-head"><h3>Le tue lavorazioni</h3><span>{available.length}</span></div>
        {available.length === 0 ? <p className="catalog-empty">Il listino è vuoto. Aggiungi una lavorazione che usi spesso.</p> :
          available.map(item => <article className="catalog-item" key={item.id}>
            <div className="catalog-item-main"><strong>{item.name}</strong><span>{units.find(entry => entry.value === item.unit)?.short} · {item.price ? `€ ${item.price}` : 'prezzo da inserire'}</span></div>
            <div className="catalog-item-actions">
              {onApply && <button type="button" className="action primary" onClick={() => apply(item)} disabled={disabled}>Aggiungi</button>}
              <button type="button" className="catalog-text-action" onClick={() => start(item)}>Modifica</button>
              <button type="button" className="catalog-text-action" onClick={async () => {
                try { await onDelete(item.id); if (editing?.id === item.id) setEditing(null) }
                catch { setError('Non è stato possibile archiviare la voce. Riprova.') }
              }}>Archivia</button>
            </div>
          </article>)}
      </section>
      {archived.length > 0 && <details className="catalog-suggestions"><summary>Lavorazioni archiviate</summary>
        <ul className="catalog-list">{archived.map(item => <li key={item.id} className="catalog-item">
          <strong>{item.name}</strong>
          <button type="button" className="action secondary" onClick={async () => {
            try { await onSave({ ...item, archived: false }); setError('') }
            catch { setError('Non è stato possibile riattivare la voce. Riprova.') }
          }}>Riattiva</button>
        </li>)}</ul>
      </details>}
    </dialog>, document.body)}
  </>
}
