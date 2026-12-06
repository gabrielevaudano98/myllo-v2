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
- L’anteprima è stampabile tramite browser. Emissione del PDF con profilo riutilizzabile, backup, wrapper Android, migrazione e account seguono le milestone esistenti.
- [Design system approvato](docs/design-system.md) · [Backlog](https://github.com/gabrielevaudano98/myllo-v2/milestones)
