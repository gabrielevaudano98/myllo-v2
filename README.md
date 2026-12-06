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
