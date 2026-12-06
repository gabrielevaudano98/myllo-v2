# Design system · Mazzetta V3

**Approvato per Myllo V2 · 6 dicembre 2026.** La prima implementazione copre Lavori, scelta iniziale, editor e anteprima stampabile.

Il preventivo ha due contesti. Il titolare lavora su superfici raggruppate e riconosce le azioni dalle etichette. Il cliente legge un documento con intestazione, lavorazioni e totale.

## Fondamenta

| Ruolo | Token e regola |
| --- | --- |
| Fondo | `--canvas` · Carta `#F6F8F1` |
| Foglio e gruppi | `--surface` · Bianco. `--fill` · Salvia `#E9EEE2` per campi e controlli secondari |
| Testo | `--ink` · Verde inchiostro `#14251B`. `--muted` per testo secondario e indicazioni |
| Accento | `--accent` · Lime `#D9F63E` per l’azione primaria della vista |
| Focus e stati | `--focus` per il focus visibile da tastiera. `--error` e `--error-bg` per errori con istruzioni in testo |
| Tipografia | Archivo per lettura e azioni. IBM Plex Mono per importi, misure e token |
| Forma | 12 px per controlli, 20 px per gruppi, 28 px per superfici in evidenza e dialoghi. Nessun contorno permanente sui controlli |
| Spaziatura | Scala di 4 px. Separazione tra righe con divisore sottile quando serve continuità visiva |
| Interazione | 48 px per le azioni primarie e i campi. Almeno 44 px per segmenti e comandi di riga. Focus visibile, feedback testuale e input associati a etichette |

## Componenti e comportamento

| Componente | Uso ed esiti |
| --- | --- |
| Azione primaria | Fondo lime, verbo esplicito, un’azione dominante per schermata. Lo stato disabilitato usa l’attributo nativo. |
| Azione secondaria | Fondo salvia o bianco in base alla superficie. Il ritorno usa testo e freccia. |
| Campo | Fondo salvia e label persistente. All’errore usa fondo dedicato, `aria-invalid` e descrizione collegata. |
| Controllo segmentato | Due comandi quando la selezione cambia la prossima azione o lo stile. Espone lo stato attraverso `aria-pressed`. |
| Pannello di scelta | Dialogo nativo centrato su desktop, pannello dal basso su telefono con area sicura. Chiusura accessibile e ritorno al controllo di apertura. |
| Riga lavorazione | Nome sempre presente. Importo a corpo oppure superficie e prezzo per m². Preparazione e finitura possono convivere nello stesso ambiente come righe distinte. |
| Riepilogo | Mostra totale o totale parziale, più conteggio delle righe valutate. Su desktop resta vicino ai campi durante lo scorrimento. Su mobile segue il modulo. Il totale in testata porta direttamente al riepilogo. |
| Documento | Due stili con contenuto condiviso. I controlli di presentazione appartengono alla vista titolare. La stampa nasconde la navigazione e le azioni. |

## Risorse per lo sviluppo

- [Token CSS](../src/tokens.css) · [Componenti e regole responsive](../src/ui.css) · [Flusso React](../src/App.tsx)
- Archivo e IBM Plex Mono sono inclusi localmente con le rispettive licenze OFL. La foto della mazzetta è un asset generato per il progetto.
- Le varianti del documento, le impostazioni di visibilità e la pagina cliente appartengono alla specifica approvata. Il primo incremento offre l’anteprima di stampa essenziale. Seguire le issue [#10](https://github.com/gabrielevaudano98/myllo-v2/issues/10) e [#22](https://github.com/gabrielevaudano98/myllo-v2/issues/22) per il resto.
