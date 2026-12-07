import { createAuthClient } from '@neon/auth'
import { useEffect, useRef, useState, type FormEvent } from 'react'

type AuthUser = { email: string }
type SessionResult = { data: { user: AuthUser } | null; error: { status?: number } | null }

const client = createAuthClient(import.meta.env.VITE_NEON_AUTH_URL as string)
// Neon registers Email OTP at runtime. SDK 0.8.2 omits these plugin methods from its public type.
const auth = client as typeof client & {
  emailOtp: { sendVerificationOtp(input: { email: string; type: 'sign-in' }): Promise<Pick<SessionResult, 'error'>> }
  signIn: { emailOtp(input: { email: string; otp: string }): Promise<SessionResult> }
}
const accessError = 'Accesso non disponibile. Riprova tra poco.'

export default function AccountPanel() {
  const [email, setEmail] = useState('')
  const [emailSentTo, setEmailSentTo] = useState('')
  const [code, setCode] = useState('')
  const [user, setUser] = useState<AuthUser | null>(null)
  const [pending, setPending] = useState(true)
  const [feedback, setFeedback] = useState('')
  const [offline, setOffline] = useState(!navigator.onLine)
  const sessionRequest = useRef<Promise<SessionResult> | undefined>(undefined)
  const codeInput = useRef<HTMLInputElement>(null)

  useEffect(() => {
    let active = true
    const connectionChanged = () => setOffline(!navigator.onLine)
    window.addEventListener('online', connectionChanged)
    window.addEventListener('offline', connectionChanged)
    if (navigator.onLine) {
      sessionRequest.current ??= auth.getSession()
      sessionRequest.current.then(({ data, error }) => {
        if (!active) return
        if (error) setFeedback(accessError)
        else setUser(data?.user ?? null)
      }).catch(() => { if (active) setFeedback(accessError) })
        .finally(() => { if (active) setPending(false) })
    } else {
      setPending(false)
    }
    return () => {
      active = false
      window.removeEventListener('online', connectionChanged)
      window.removeEventListener('offline', connectionChanged)
    }
  }, [])

  useEffect(() => { if (emailSentTo && !pending) codeInput.current?.focus() }, [emailSentTo, pending])

  async function perform(action: () => Promise<void>) {
    setPending(true)
    setFeedback('')
    try {
      await action()
    } catch {
      setFeedback(accessError)
    } finally {
      setPending(false)
    }
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (pending || offline) return
    void perform(async () => {
      if (emailSentTo) {
        const { data, error } = await auth.signIn.emailOtp({ email: emailSentTo, otp: code })
        if (error || !data?.user) {
          setFeedback(error?.status === 429
            ? 'Troppi tentativi. Aspetta qualche minuto e riprova.'
            : 'Il codice potrebbe essere errato o scaduto. Controllalo o chiedine uno nuovo.')
          return
        }
        setUser(data.user)
        setCode('')
        setEmailSentTo('')
      } else {
        const address = email.trim()
        const { error } = await auth.emailOtp.sendVerificationOtp({ email: address, type: 'sign-in' })
        if (error) {
          setFeedback('Non è stato possibile inviare il codice. Controlla l’indirizzo o riprova tra poco.')
          return
        }
        setEmailSentTo(address)
      }
    })
  }

  function resetCode() {
    setEmailSentTo('')
    setCode('')
    setFeedback('')
  }

  function signInWithGoogle() {
    void perform(async () => {
      const callback = new URL('/', window.location.origin)
      callback.searchParams.set('myllo_access', '1')
      const { error } = await auth.signIn.social({ provider: 'google', callbackURL: callback.href })
      if (error) setFeedback('Accesso con Google non disponibile. Puoi usare la tua email.')
    })
  }

  function signOut() {
    void perform(async () => {
      const { error } = await auth.signOut()
      if (error) throw error
      setUser(null)
      setEmail('')
    })
  }

  return <div className="account-panel" aria-busy={pending}>
    {user ? <>
      <p className="muted">Hai effettuato l’accesso come <strong>{user.email}</strong>.</p>
      <p>Le bozze sono salvate su questo dispositivo.</p>
      <button className="action secondary" type="button" disabled={pending || offline} onClick={signOut}>Esci dall’account</button>
    </> : <>
      <p className="muted">Puoi preparare preventivi su questo dispositivo anche senza un account.</p>
      <form className="account-panel" onSubmit={submit}>
        {emailSentTo ? <>
          <p>Controlla la posta di <strong>{emailSentTo}</strong>.</p>
          <label>Codice ricevuto via email
            <input ref={codeInput} required autoComplete="one-time-code" inputMode="numeric"
              maxLength={6} pattern="[0-9]{6}" value={code}
              onChange={event => setCode(event.target.value.replace(/\D/g, ''))} />
          </label>
        </> : <label>Indirizzo email
          <input required type="email" autoComplete="email" maxLength={254} value={email}
            onChange={event => setEmail(event.target.value)} />
        </label>}
        <button className="action primary" disabled={pending || offline}>
          {emailSentTo ? 'Accedi' : 'Ricevi un codice'}
        </button>
      </form>
      {emailSentTo
        ? <button className="action secondary" type="button" disabled={pending} onClick={resetCode}>Cambia email o chiedi un nuovo codice</button>
        : window.self === window.top && <button className="action secondary" type="button" disabled={pending || offline}
          onClick={signInWithGoogle}>Continua con Google</button>}
    </>}
    {pending && <p className="muted" role="status">Attendi…</p>}
    {offline && <p className="message" role="status">Serve una connessione per usare l’account.</p>}
    {feedback && <p className="message error" role="alert">{feedback}</p>}
  </div>
}
