# Laboratorio dei servizi online

Le prove usano dati sintetici e Postgres incorporato tramite PGlite. I moduli in `server/` sono separati dalla build Web e Android. Il laboratorio non richiede account reali, Neon, Vercel o uno storage remoto.

## Come ripetere le verifiche

```sh
npm ci
npm test
npm run build
```

| Confine | Codice e prova locale | Condizione per la fase successiva |
| --- | --- | --- |
| Accesso titolare | `ownerApi.ts` risponde a `GET /v1/workspaces/self`. `postgresWorkspace.ts` collega identità verificata e ruolo titolare. Il test esegue il DDL di riferimento con un ruolo senza privilegi di bypass RLS. Usa due workspace, due identità, scadenza, revoca e richieste che propongono uno spazio estraneo. | Collegare un provider reale, verificare origine cookie/CSRF su web, flusso di accesso/recupero Android e mantenere il contesto locale isolato quando cambia il titolare. |
| Sincronizzazione | Il laboratorio gestisce lease di scrittura, creazione e modifica dei clienti, gruppi PostgreSQL e lettura della copia iniziale. | Collegare runtime, registrazione dispositivi e archivio temporaneo con privilegi dedicati. Restano altri comandi, proiezioni del bootstrap, coda client e verifica su due dispositivi. |
| Accesso cliente | `publicCustomerApi.ts` rende consultabile e scaricabile il PDF attestato. Il test controlla impronta, scadenza, revoca durante la lettura, risposta neutra e intestazioni privacy. Per il laboratorio il token è casuale a 32 byte e il record ne conserva il digest. | Attestazione di servizio tramite confronto byte per byte, archivio immutabile e ponte di pubblicazione/revoca transazionale. Per recuperare lo stesso link dopo retry, usare derivazione con chiave versionata e separazione per ambiente secondo il contratto. |
| Ambiente di verifica | PGlite permette di ripetere le fixture senza account, live data o costi di hosting. | Verificare backup UE, accessi extra UE, ripristino, redazione log, rate limit e costo completo prima del pilot. Obiettivi già concordati: €0 prima del lancio, massimo €30 al mese dopo. |

## Verifica dell’originale PDF

Le nuove emissioni testuali usano il renderer 2 con gli stessi font Archivo nel browser e sul server, una versione fissata di jsPDF e metadati deterministici. Il laboratorio legge la proiezione cliente già approvata, rigenera il PDF e confronta tutti i byte con quelli della copia sigillata. La prova copre fusi orari diversi, campi media sconosciuti, copie troncate e alterazioni a parità di lunghezza. Le emissioni precedenti restano leggibili e ripristinabili dai byte archiviati.

`node scripts/verify-pdf-browser.mjs` serve due preventivi sintetici tramite Vite, emette i PDF con Chromium e confronta tutti i byte con la rigenerazione Node. La prova copre lo stile Essenziale su una pagina e Fascia verde su quattro pagine, accenti, prezzi in euro e il rifiuto di un file alterato di un byte. Impostare `MYLLO_CHROMIUM` se l’eseguibile Chromium ha un nome diverso. La prova usa la rete locale e font inclusi nel progetto.

Il servizio interno lega il controllo a workspace, preventivo, revisione ed epoca di ripristino. Ricalcola i digest SHA-256 della proiezione, della richiesta di rendering e dell’elenco media canonicalizzati secondo RFC 8785. Questa versione usa la proiezione testuale con elenco media vuoto. La richiesta include `rendererVersion`, `calculationVersion`, `snapshot` e `media`.

Il repository PostgreSQL usa due funzioni della migrazione additiva `002-pdf-attestation.sql`. Dopo il replay, acquisisce lock sulle righe e ricontrolla insieme epoca, revisione, preventivo e stato del PDF. Registra una sola ricevuta a parità di prova. Il ruolo verificatore ha soltanto `EXECUTE` sulle due funzioni. Il proprietario delle funzioni è un ruolo `NOLOGIN` soggetto a RLS. I test PGlite esercitano questi permessi, la ripetizione della richiesta e i cambi intervenuti durante la lettura del file. Una prova isolata su PostgreSQL 17.12 con due sessioni ha ottenuto una sola ricevuta da due richieste concorrenti e ha verificato che il passaggio concorrente dell’artefatto a `tombstoned` blocca la conferma.

La migrazione 002 è applicata su Neon staging. Le funzioni appartengono al ruolo `myllo_pdf_locker` e il ruolo `myllo_pdf_verifier` può eseguirle senza accesso diretto alle tabelle. Entrambi sono `NOLOGIN`. L’attivazione del servizio richiederà assegnare la capacità di verifica a un login dedicato. Per il pilot restano lo storage reale con lettura vincolata alla versione, il collaudo sul provider durante ripristino e rotazione dell’epoca, le verifiche di parità su altri motori target e il supporto per foto e note cliente.

## Sigillo e scelta dello storage

Il servizio di sigillo verifica tipo, dimensione (fino a 20 MB) e SHA-256 dei byte ricevuti nello staging privato. Scrive gli stessi byte a una chiave dedicata e rilegge l’identità sigillata prima di confermare l’artefatto. Un retry può recuperare un sigillo già scritto anche dopo la perdita dell’upload temporaneo. Il repository PostgreSQL conserva l’epoca originale della prenotazione e la confronta con l’epoca corrente nello stesso commit. La chiave temporanea include l’epoca, quindi un vecchio URL di upload punta a un percorso distinto anche se il ripristino permette di riprenotare lo stesso identificativo. Il ruolo `myllo_pdf_sealer` usa le tre funzioni dedicate senza accesso diretto alle tabelle. L’import ospite mantiene il percorso separato basato sull’intento di associazione. Il sigillo è un prerequisito dell’attestazione e il limite di pubblicazione resta 4 MB.

| Opzione | Esito per il pilot |
| --- | --- |
| Neon Object Storage | Francoforte e 5 GB per progetto sul piano Free. La compatibilità S3 restituisce `VersionId: null` e applica solo parzialmente Object Lock. Il ripristino point-in-time di Postgres lascia gli oggetti invariati. [Compatibilità S3](https://neon.com/docs/storage/s3-compatibility) · [Storage](https://neon.com/docs/storage/overview) · [Ripristino](https://neon.com/docs/postgres/backup-restore/branch-restore#overwrite-not-a-merge) |
| Vercel Blob | Lo store privato supporta il rifiuto delle collisioni per impostazione predefinita. Il servizio permette comunque la sovrascrittura e conserva la versione corrente. La gratuità documentata di Hobby si applica ai progetti personali o non commerciali entro le quote. [Migrazione e versioni](https://vercel.com/kb/guide/migrate-from-backblaze-b2-to-vercel-blob) · [Prezzi](https://vercel.com/docs/vercel-blob/usage-and-pricing) · [Termini](https://vercel.com/legal/terms) |
| Cloudflare R2 | Candidato per chiavi a scrittura unica, con giurisdizione UE e bucket lock contro sovrascrittura e cancellazione. Il piano Standard include 10 GB-mese gratuiti, con fatturazione oltre le quote. Un eventuale collaudo dovrà verificare i permessi del runtime, la durata del lock, i costi e il ripristino da una copia indipendente in UE. [Residenza](https://developers.cloudflare.com/r2/reference/data-location/#jurisdictional-restrictions) · [Bucket lock](https://developers.cloudflare.com/r2/buckets/bucket-locks/) · [Prezzi](https://developers.cloudflare.com/r2/pricing/) |

Le prove usano uno storage simulato e coprono upload incompleti, hash discrepanti, retry e doppia conferma, copia assente durante il recupero, epoca superata e sovrascrittura tardiva dello staging. Il test PostgreSQL collega l’adattatore al servizio di sigillo e verifica prenotazioni ripetute, conferme concorrenti, ripristino e isolamento delle chiavi temporanee. La configurazione dello storage rimane in attesa di qualificazione.

## API di caricamento PDF

Il gestore Fetch in `server/pdfUploadApi.ts` implementa `POST /v1/documents` e `POST /v1/documents/{documentId}/complete` per l’origine `workspace`. Usa il workspace del titolare verificato e richiede `Idempotency-Key` e `X-Myllo-Recovery-Epoch`. La topologia web prevista usa app e API sulla stessa origine, presente nell’elenco configurato. Android usa un bearer e può omettere l’intestazione `Origin`. I metadati JSON sono limitati a 2 KiB.

La prenotazione firma un PUT privato della durata massima di cinque minuti, vincolato alla chiave di staging dell’epoca. Un retry della prenotazione già verificata restituisce `document_already_verified` e il client può leggere l’esito tramite completamento. Il completamento può passare da `awaiting_bytes` a `verified` con la stessa chiave HTTP dopo il PUT. La risposta di completamento contiene ID, SHA-256 e stato. Prima di restituire questi dati o l’URL, il gestore ricontrolla titolarità ed epoca dopo l’I/O.

Il registro PostgreSQL lega workspace, epoca, azione e SHA-256 dei metadati canonicalizzati. Conserva solo il marker della richiesta. Un completamento ancora in attesa può avanzare con la stessa chiave HTTP. I test combinano gestore Fetch e PostgreSQL con sessioni e storage simulati. Su PostgreSQL 17, due richieste concorrenti equivalenti hanno prodotto una sola riga e la richiesta con impronta alternativa è stata rifiutata.

Il limite condiviso usa l’orologio di PostgreSQL dopo il lock e conserva al massimo due righe per workspace. Le soglie iniziali per lo staging sono quattro prenotazioni immediate, poi una ogni cinque secondi, e otto completamenti immediati, poi uno ogni due secondi. Il rifiuto restituisce `429` con `Retry-After` e lascia intatto il contatore. Le soglie andranno riviste con i dati del pilot.

Prima di esporre il gestore su Vercel servono il verificatore reale della sessione e uno store qualificato. Sullo store va provato che la firma vincoli metodo, chiave, durata e intestazioni e che il sigillo verifichi i limiti sui byte effettivi. Prima di attivare il sync, la scrittura del feed deve richiedere una ricevuta sync effettivamente commessa, con un test che rifiuti i marker di upload.

## Sessioni del titolare

Neon Managed Better Auth è attivo sul branch dedicato di staging a Francoforte. `server/neonSession.ts` verifica il bearer per una sola origine Auth configurata. Richiede firma EdDSA, issuer e audience del branch, `sub`, emissione e scadenza, con durata massima di 15 minuti. Il resolver prende in ingresso la coppia verificata `(iss, sub)`. I riferimenti al workspace che arrivano dal client o dai claim del provider sono esclusi dalla decisione di autorizzazione. [JWT Neon](https://neon.com/docs/auth/guides/plugins/jwt)

La prova diretta su Neon ha completato registrazione, login e logout di un solo account sintetico. Il codice ha verificato il JWT emesso dal provider con il JWKS reale. Il lookup del workspace era una fixture. La sessione cookie del provider è risultata chiusa dopo il logout.

Per il web resta da collaudare la sessione con cookie `HttpOnly` sulla stessa origine dell’app Vite. Per Android, `@capgo/capacitor-neon` 8.1.2 è un candidato compatibile con Capacitor 8. Può usare Neon Auth senza Data API. La versione esaminata usa `SharedPreferences` private per il token di sessione e continua il logout locale quando quello remoto fallisce. Servono un percorso di credenziali protetto con Keystore e prove su dispositivo di refresh, logout e recupero. Un JWT già emesso può restare utilizzabile fino alla scadenza. [Guida Android](https://neon.com/guides/capgo-capacitor-neon) · [Sorgente del pacchetto esaminato](https://registry.npmjs.org/@capgo/capacitor-neon/-/capacitor-neon-8.1.2.tgz)

Il lookup PostgreSQL usa `login_identity` e la membership attiva. Il ruolo `myllo_owner_session` può eseguire la funzione senza accedere direttamente alle tabelle. La risoluzione senza workspace già associato richiede un solo workspace attivo e ricontrolla poi quello selezionato. Due account sintetici nei test hanno confermato isolamento, revoca e risposta con l’epoca corrente. Su Neon, una transazione di prova con il ruolo limitato ha risolto il workspace autorizzato, respinto quello estraneo e annullato dati e grant temporanei.

La versione originaria usa Supabase Auth. L’attivazione sullo staging è una prova separata. In presenza di account effettivi, la continuità con Supabase resta un’opzione. Un eventuale passaggio richiede una mappatura verificata e un nuovo accesso degli utenti che usano password. Il runtime Vercel espone `GET /v1/workspaces/self` e accetta un bearer. `MYLLO_NEON_AUTH_BASE_URL` e `MYLLO_NEON_AUTH_JWKS_URL` contengono metadati pubblici del branch nelle preview. `MYLLO_OWNER_DATABASE_URL` è configurata come variabile sensibile delle sole preview, con `sslmode=verify-full` e destinazione `myllo_staging` sull’endpoint Neon UE. La verifica su Neon ha confermato che il login SQL dedicato `myllo_owner_runtime` eredita `myllo_owner_session`, può eseguire il lookup e non ha accesso diretto alle tabelle applicative né appartiene a `neon_superuser`. Il runtime usa transazioni in sola lettura. La build Vercel confeziona la funzione con Node 24 e importa i moduli JavaScript prodotti da TypeScript.

Prima del pilot restano il collaudo del lookup via Vercel con un bearer e un workspace associato, il recupero e il cambio account con modifiche pendenti. [Migrazione Supabase](https://neon.com/docs/auth/migrate/from-supabase)

### Metodi di accesso del pilota

La schermata facoltativa **Account** sul web usa Neon Auth con un codice temporaneo via email o con Google. L’email riunisce registrazione e accesso nello stesso percorso. Google torna alla radice dell’origine web autorizzata in Neon. Le credenziali Google condivise e il mittente email gestito sono riservati allo staging. Prima del lancio configurare credenziali OAuth del soggetto che pubblica Myllo e SMTP con dominio verificato. [Email OTP](https://neon.com/docs/auth/guides/plugins/email-otp) · [Google OAuth](https://neon.com/docs/auth/guides/setup-oauth)

La build espone l’accesso web quando è configurato `VITE_NEON_AUTH_URL`, l’URL pubblico di Neon Auth. I token restano gestiti dall’SDK. L’accesso apre una sessione, mentre la titolarità è verificata dal server. L’app conserva le bozze nel dispositivo e l’accesso da solo non carica, sposta o unisce archivi. La futura associazione presenterà al titolare le bozze locali prima di importarle nello spazio di lavoro verificato.

Su Android il primo avvio offline resta disponibile. Il login nativo richiede il flusso Google nel browser di sistema con rientro verificato nell’app e gestione protetta della sessione. Valutare Apple con l’uscita iOS. Rimandare l’SMS fino a quando il pilota mostra una necessità: Neon richiede un account esistente, il numero associato e un mittente SMS. [Phone Number](https://neon.com/docs/auth/guides/plugins/phone-number)

Il collaudo del pilota richiede il recapito del codice su una casella di prova autorizzata, il rientro da Google con un account di prova, il ripristino della sessione dopo il ricaricamento e il logout. Verificare anche la conservazione di più bozze dopo accesso, logout e cambio di account e il comportamento nei browser con cookie di terze parti bloccati.

La [preview protetta del pilota](https://myllo-v2-staging-8m0i6m51f-tyave-organization.vercel.app) usa la build `d589a33`. Le richieste anonime sono reindirizzate all’accesso Vercel. Dopo l’accesso Vercel, la pagina e il controllo del collegamento a Neon rispondono con HTTP 200. Il lookup senza bearer risponde con HTTP 401. Le intestazioni di risposta indicano l’esecuzione di entrambe le funzioni a Francoforte (`fra1`). Neon accetta l’origine della preview, rifiuta un codice errato e reindirizza l’accesso social ad accounts.google.com. L’APK di debug compila con Capacitor 8.6.3.

## Ricevute di sincronizzazione

La migrazione 007 impone che un gruppo del feed referenzi una ricevuta `applied` con lo stesso workspace, epoca, ID operazione e sequenza finale. La verifica del riferimento è differita al commit, così il gruppo e la ricevuta possono essere inseriti nella stessa transazione. Una prenotazione o un completamento del caricamento PDF conserva la propria ricevuta idempotente senza generare un gruppo del feed.

Su Neon staging con PostgreSQL 17 sono stati verificati i quattro vincoli e il checksum registrato. I test PGlite esercitano ricevute precedenti, mismatch di workspace, epoca o sequenza, commit differito e rollback su gruppi preesistenti incompatibili.

Il gestore Fetch per `GET /v1/sync/changes` usa il lettore PostgreSQL con una transazione in sola lettura a livello `REPEATABLE READ`. Il lettore ricontrolla la titolarità, applica lo scope RLS e scorre i gruppi per sequenza di commit. Il cursore di ripresa è firmato, legato a workspace ed epoca, e conserva la precisione `bigint` con sequenze decimali. Il client può riusarlo anche dopo l’ultima pagina. Una posizione precedente alla finestra conservata o di un’epoca precedente richiede un nuovo bootstrap. Sequenze parziali o incoerenti bloccano la pagina prima della consegna. I test integrano il gestore con un ruolo PostgreSQL di prova, con due pagine, revoca, estraneità del workspace, ritenzione e soglie di byte.

Il gestore è disponibile nel laboratorio. Per esporlo servono un ruolo di lettura dedicato, un segreto di firma per ambiente, la verifica del percorso di sessione, un timeout SQL e il limite delle richieste. Il login Vercel dell’API titolare mantiene il solo permesso di lookup. Il produttore deve convalidare l’intera proiezione `ReadChange` prima di registrarla. La creazione e modifica dei clienti usano il produttore descritto di seguito.

## Bootstrap dopo un ripristino

`GET /v1/sync/bootstrap` acquisisce la copia e la sua ultima sequenza in una transazione PostgreSQL in sola lettura. Le pagine successive leggono la stessa copia immutabile tramite il contratto di archivio temporaneo. Il cursore di pagina è firmato separatamente da quello del feed e vale per quello spazio e quella copia. L’ultima pagina consegna il cursore del feed sulla sequenza originale, anche se nel frattempo è stato registrato un nuovo commit. La scadenza, un cambio di epoca o una finestra di ritenzione che ha già superato quella sequenza richiedono un nuovo bootstrap. Ogni continuazione ricontrolla la titolarità.

Nel laboratorio la copia ha durata massima di 24 ore e limiti di 10.000 elementi e 5 MiB. Una pagina restituisce al massimo 500 elementi e circa 1 MiB. Il test usa un archivio temporaneo in memoria con copie indipendenti. La fonte PostgreSQL legge record attivi, attività e intestazioni commerciali o di accesso assente. Se trova revisioni, media confermati o link cliente per cui manca la proiezione completa, interrompe il bootstrap prima di consegnare una pagina. Per il pilota servono queste proiezioni, un archivio UE condiviso con scadenza effettiva e quota per titolare, e il client che riconcilia la copia preservando la coda locale.

## Consegna delle modifiche offline

I gestori Fetch `POST /v1/sync/leases` e `POST /v1/sync/commands` verificano sessione, origine, dispositivo autorizzato ed epoca. Il lease del laboratorio dura fino a 30 giorni ed è firmato per quello spazio, quell’epoca, quel dispositivo e quell’identità. Una modifica conserva il lease originale. Se il lease è scaduto, un nuovo comando richiede riconciliazione. Un retry esatto di una ricevuta già registrata e ancora accessibile conserva l’esito originale.

Il primo writer implementa `record.create` e `record.patch` per i clienti. PostgreSQL serializza le scritture dello stesso spazio, ricontrolla il titolare e registra record, campo, ricevuta, sequenza ed evento in una transazione per operazione. Una modifica disgiunta si unisce allo stato corrente. Una modifica divergente allo stesso campo restituisce un conflitto. Se un errore temporaneo interrompe il lotto, il retry ritrova le ricevute delle operazioni già confermate e può riprendere la consegna. I test verificano il passaggio dall’API al feed, il retry, l’isolamento per dispositivo e identità, la scadenza del lease e il rollback durante la scrittura.

Per attivare il writer servono registrazione e revoca durabili dei dispositivi, con un controllo del dispositivo nella transazione di scrittura. Restano anche permessi di esecuzione dedicati al confine SQL, verifica delle concorrenze su PostgreSQL e integrazione della coda sul client. I comandi per preventivi e altri dati, la cancellazione e l’importazione delle bozze ospite richiedono le rispettive regole. Gli endpoint di scrittura sono in laboratorio.

## Staging UE

Lo staging usa il progetto Neon Free `myllo-v2-staging` a Francoforte (`aws-eu-central-1`), la branch `staging` e il database `myllo_staging`. Il progetto Vercel `myllo-v2-staging` usa `fra1` per la funzione Node e protegge le preview con accesso Vercel. Il registro di staging contiene le migrazioni dalla 001 alla 007. La 006 aggiunge il lookup dell’identità titolare. La 005 abilita il limite condiviso per le richieste PDF. La 003 aggiunge la prenotazione dei PDF ordinari. La 004 registra le chiavi di retry e permette al ruolo `myllo_pdf_sealer` di eseguire la funzione senza accedere direttamente alla tabella. Il pilot usa dati sintetici.

- `npm run db:staging:check` controlla l’ordine, le impronte e i permessi delle migrazioni registrate. `npm run db:staging:apply` applica le migrazioni pendenti in un’unica transazione. Entrambi leggono `MYLLO_STAGING_DATABASE_URL`, una credenziale diretta da fornire solo nel contesto autorizzato di migrazione con TLS `verify-full`. Il runner rifiuta i nomi fuori dalla convenzione di staging. La gestione dei ruoli della 002 richiede PostgreSQL 16 o successivo, proprietario dello schema e `CREATEROLE`. Il database Neon di staging usa PostgreSQL 17.
- `GET /api/staging-ready` verifica il registro delle migrazioni. La variabile sensibile `MYLLO_STAGING_READONLY_URL` è configurata esclusivamente per le preview Vercel. Il ruolo `myllo_staging_probe` accede soltanto al registro delle migrazioni. La risposta indica disponibilità con HTTP 200 oppure indisponibilità con HTTP 503.
- Il workflow `Deploy staging preview` parte su richiesta dal branch predefinito. Richiede il secret `VERCEL_TOKEN` nell’environment GitHub `staging` e le variabili `VERCEL_ORG_ID`, `VERCEL_PROJECT_ID` e `VERCEL_CLI_VERSION`. Prima del deploy esegue test, build e compilazione Vercel. Il risultato è una preview protetta.

Il clone Git su Vercel è fallito. Il caricamento diretto ha distribuito l’app web del commit `64a8be7` nella [preview protetta](https://myllo-v2-staging-b904zaqdy-tyave-organization.vercel.app). La pagina iniziale, il service worker e il controllo del collegamento a Neon hanno restituito HTTP 200 dopo autenticazione Vercel. Il controllo ha risposto con `{"ready":true}`. Le richieste anonime alla pagina e al controllo hanno ricevuto HTTP 302 verso l’accesso.

Il workflow con CLI usa il checkout di GitHub Actions per compilare e caricare la preview. La creazione dell’environment GitHub `staging` richiede un account amministratore del repository. Limitare l’environment al branch `main` prima di configurare token e variabili. Prima del pilot verificare ripristino, accessi extra UE, costo totale e limiti di utilizzo.

Il limite di 4 MB per il PDF pubblico e l’intervallo tecnico 1 minuto–365 giorni sono guardrail del laboratorio. La preferenza di scadenza del titolare va raccolta in onboarding o prima della prima pubblicazione. Questo laboratorio non distribuisce file o account a clienti e non abilita condivisione dalla build Myllo.

Per proseguire: [ambiente #17](https://github.com/gabrielevaudano98/myllo-v2/issues/17), [account #18](https://github.com/gabrielevaudano98/myllo-v2/issues/18), [sync #19](https://github.com/gabrielevaudano98/myllo-v2/issues/19), [integrità #21](https://github.com/gabrielevaudano98/myllo-v2/issues/21) e [link cliente #22](https://github.com/gabrielevaudano98/myllo-v2/issues/22).
