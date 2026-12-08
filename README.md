# Myllo V2

Preventivi per tinteggiatori e decoratori. La prima sezione dell’app permette di iniziare senza account, recuperare le bozze su questo dispositivo e controllare il preventivo prima di stamparlo.

## Sviluppo

Con Node.js 24 e npm:

```sh
npm ci
npm test
npm run build
npm run preview
```

Per modificare l’interfaccia usa `npm run dev`. Per provare l’avvio web offline usa la build di produzione in HTTPS o su localhost. Aspetta il messaggio di disponibilità offline prima di ricaricare senza rete.

## Prima tappa

- React, TypeScript e Vite per l’interfaccia. IndexedDB per le bozze del profilo ospite.
- Una bozza può combinare voci a corpo con lavorazioni misurate per stanza. Le regole di calcolo risiedono in `src/quote.ts`.
- L’anteprima è stampabile tramite browser. L’archivio e il backup funzionano localmente. Profili PDF riutilizzabili, collaudo Android, migrazione e account seguono le milestone esistenti.
- [Design system approvato](docs/design-system.md) · [Backlog](https://github.com/gabrielevaudano98/myllo-v2/milestones)

## Archivio locale e backup

Dall’anteprima usa **Archivia PDF** per conservare i byte originali e il riferimento locale. La sezione **PDF archiviati** permette di riscaricare la stessa copia dopo una modifica alla bozza.

Da **Backup e ripristino**, esporta le bozze e i PDF archiviati con una passphrase di almeno 10 caratteri. Conserva file e passphrase separatamente. Il ripristino controlla il contenuto prima di scrivere e conserva gli elementi già presenti con lo stesso identificativo. Il formato del pilot accetta fino a 10 MiB di contenuto prima della cifratura.

Per Android esegui `npm run build` e `npx cap sync android`. Il progetto usa Capacitor 8 e Java 21. Android SDK e un dispositivo o emulatore sono necessari per compilazione e collaudo con rete disattivata. Il package `it.myllo.pilot` è provvisorio.

Il workflow **Android offline pilot** costruisce entrambi gli APK, installa l’app su un emulatore Android 16 appena avviato e verifica l’assenza di una rete predefinita. Il test salva due bozze, a corpo e per ambienti, poi le riapre in un nuovo processo con la rete ancora disattivata. Per ripeterlo in locale, da `android/` esegui `./gradlew :app:assembleDebug :app:assembleDebugAndroidTest`. Dalla radice esegui `bash scripts/test-android-offline.sh` con un emulatore appena creato.

## Listino e richieste

**Listino personale** gestisce voci e suggerimenti senza prezzo. Dai preventivi **Aggiungi da listino** copia i dati in una nuova voce. La modifica della tariffa nel listino vale per gli inserimenti successivi.

**Clienti e richieste** registra gli interventi e i canali di origine, mostra i richiami arretrati, di oggi e futuri e apre le bozze collegate alla richiesta. L’apertura del telefono o dell’email rimanda alla rispettiva app. Gli invii e gli esiti si registrano nello storico della copia esatta. Le integrazioni di messaggistica sono nel backlog.

Il backup include anche listino, impostazione di presentazione, clienti, richieste e storico commerciale. La versione 3 può importare copie create con le versioni 1 e 2.

## Servizi online in laboratorio

`npm test` include verifiche sintetiche per separazione tra workspace, sincronizzazione e accesso cliente alla copia PDF. Account, servizi persistenti e pubblicazione remota seguono le milestone già definite. [Laboratorio dei servizi online](docs/laboratorio-servizi-online.md)
