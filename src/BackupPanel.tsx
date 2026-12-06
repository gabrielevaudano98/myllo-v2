import { useRef, useState } from 'react'
import { exportLocalBackup, restoreLocalBackup } from './localBackup'
import { downloadLocalFile } from './localFiles'

export function BackupPanel({ onRestored }: { onRestored: () => void }) {
  const panel = useRef<HTMLDialogElement>(null)
  const picker = useRef<HTMLInputElement>(null)
  const [mode, setMode] = useState<'export' | 'import'>('export')
  const [password, setPassword] = useState('')
  const [confirmed, setConfirmed] = useState('')
  const [file, setFile] = useState<File>()
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState('')
  const busyRef = useRef(false)

  async function submit() {
    if (busyRef.current) return
    if (mode === 'export' && (password.length < 10 || password !== confirmed)) {
      setNotice('Scegli una passphrase di almeno 10 caratteri e ripetila nei due campi.')
      return
    }
    if (mode === 'import' && !file) {
      setNotice('Scegli il file di backup.')
      return
    }
    busyRef.current = true
    setBusy(true)
    setNotice('')
    try {
      if (mode === 'export') {
        const exportFile = await exportLocalBackup(password)
        const delivery = await downloadLocalFile(exportFile, `myllo-backup-${new Date().toISOString().slice(0, 10)}.myllo`)
        if (delivery === 'cancelled') {
          setNotice('Esportazione annullata.')
          return
        }
        setNotice('Backup preparato. Conserva il file e la passphrase.')
      } else if (file) {
        const result = await restoreLocalBackup(file, password)
        onRestored()
        setNotice(`Bozze importate: ${result.drafts}. PDF importati: ${result.documents}. ${result.addedCatalog || result.addedClients || result.addedJobs ? `Voci di listino: ${result.addedCatalog}. Contatti: ${result.addedClients}. Richieste: ${result.addedJobs}. ` : ''}Elementi già presenti mantenuti: ${result.skipped}.${result.conflicts ? ` Conflitti: ${result.conflicts}. Sono state mantenute le versioni locali. Le altre versioni restano nel file di backup.` : ''}`)
      }
      setPassword('')
      setConfirmed('')
    } catch {
      setNotice(mode === 'export'
        ? 'Backup non riuscito. Riprova dopo aver controllato lo spazio e il formato delle copie locali.'
        : 'Ripristino non riuscito. Controlla la passphrase e il file. I dati locali sono rimasti intatti.')
    } finally {
      busyRef.current = false
      setBusy(false)
    }
  }

  return <>
    <button className="action secondary" onClick={() => panel.current?.showModal()}>Backup e ripristino</button>
    <dialog ref={panel} aria-labelledby="backup-heading" onCancel={event => {
      if (busyRef.current) event.preventDefault()
    }} onClose={() => {
      setPassword('')
      setConfirmed('')
      setFile(undefined)
      if (picker.current) picker.current.value = ''
      setNotice('')
    }}>
      <div className="dialog-head"><h2 id="backup-heading">Backup e ripristino</h2>
        <button className="action secondary" disabled={busy} onClick={() => panel.current?.close()}>Chiudi</button>
      </div>
      <div className="segments" role="group" aria-label="Operazione di backup">
        {(['export', 'import'] as const).map(item => <button key={item} type="button" disabled={busy} aria-pressed={mode === item}
          onClick={() => { setMode(item); setNotice(''); setPassword(''); setConfirmed(''); setFile(undefined) }}>
          {item === 'export' ? 'Esporta copia' : 'Ripristina copia'}
        </button>)}
      </div>
      <form className="backup-form" onSubmit={event => { event.preventDefault(); void submit() }}>
        <p>{mode === 'export' ? 'Bozze, PDF, listino e clienti verranno protetti da una passphrase. Ti servirà per il ripristino.'
          : 'I dati già presenti sul dispositivo verranno conservati.'}</p>
        {mode === 'import' && <label>File di backup<input ref={picker} type="file" accept=".myllo,application/octet-stream" disabled={busy}
          onChange={event => setFile(event.target.files?.[0])} /></label>}
        <label>Passphrase<input type="password" autoComplete={mode === 'export' ? 'new-password' : 'current-password'}
          maxLength={1024} disabled={busy} required value={password} onChange={event => setPassword(event.target.value)} /></label>
        {mode === 'export' && <label>Ripeti passphrase<input type="password" autoComplete="new-password" maxLength={1024}
          disabled={busy} required value={confirmed} onChange={event => setConfirmed(event.target.value)} /></label>}
        <button className="action primary" type="submit" disabled={busy}>{busy ? 'Operazione in corso…' : mode === 'export' ? 'Crea backup' : 'Ripristina backup'}</button>
        {notice && <p className="message" role="status">{notice}</p>}
      </form>
    </dialog>
  </>
}
