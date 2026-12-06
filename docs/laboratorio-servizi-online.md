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
| Sincronizzazione | `sync.ts` è il modello di riferimento di dominio. Verifica precondizioni, ricevute, operazioni atomiche, conflitti, isolamento per spazio e dispositivo e cursori che avanzano per gruppo. | Adattare il modello allo schema OpenAPI completo. Persistenza Postgres, lease firmato, transazioni durabili, paginazione del bootstrap e coda client richiedono implementazione e prove end-to-end. |
| Accesso cliente | `publicCustomerApi.ts` rende consultabile e scaricabile il PDF attestato. Il test controlla impronta, scadenza, revoca durante la lettura, risposta neutra e intestazioni privacy. Per il laboratorio il token è casuale a 32 byte e il record ne conserva il digest. | Attestazione di servizio tramite confronto byte per byte, archivio immutabile e ponte di pubblicazione/revoca transazionale. Per recuperare lo stesso link dopo retry, usare derivazione con chiave versionata e separazione per ambiente secondo il contratto. |
| Ambiente di verifica | PGlite permette di ripetere le fixture senza account, live data o costi di hosting. | Prima di creare risorse, confermare regione UE per dati e backup, accessi extra UE, isolamento staging, restore, redazione log, rate limit e costo completo. Obiettivi già concordati: €0 prima del lancio, massimo €30 al mese dopo. |

Il limite di 4 MB per il PDF pubblico e l’intervallo tecnico 1 minuto–365 giorni sono guardrail del laboratorio. La preferenza di scadenza del titolare va raccolta in onboarding o prima della prima pubblicazione. Questo laboratorio non distribuisce file o account a clienti e non abilita condivisione dalla build Myllo.

Per proseguire: [ambiente #17](https://github.com/gabrielevaudano98/myllo-v2/issues/17), [account #18](https://github.com/gabrielevaudano98/myllo-v2/issues/18), [sync #19](https://github.com/gabrielevaudano98/myllo-v2/issues/19), [integrità #21](https://github.com/gabrielevaudano98/myllo-v2/issues/21) e [link cliente #22](https://github.com/gabrielevaudano98/myllo-v2/issues/22).
