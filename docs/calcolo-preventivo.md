# Motore di calcolo del preventivo

Prima consegna della issue [#8](https://github.com/gabrielevaudano98/myllo-v2/issues/8). Le schermate Mazzetta e l’archivio locale usano il modello già avviato. «A corpo» e «Per ambienti» determinano come iniziare la bozza. Una voce senza ambiente può essere a corpo, al m² o a ore.

- Le bozze salvate prima delle nuove unità conservano il significato delle voci. Una voce senza unità esplicita vale a corpo. Uno sconto assente vale zero.
- Il risultato del motore contiene versione, righe con quantità e tariffa normalizzate, subtotale, sconto e totale. Editor e anteprima leggono lo stesso risultato.
- Gli importi sono centesimi interi. Il prodotto quantità × tariffa arrotonda al centesimo per riga, con metà arrotondata per eccesso. Si sommano le righe e si sottrae lo sconto assoluto. Un valore vuoto richiede completamento. Il prezzo zero è gratuito. Una quantità zero esplicita nelle voci senza ambiente dà una riga di valore zero. Una superficie di rilievo deve essere positiva, come nella build precedente.
- Lo sconto maggiore del subtotale richiede correzione prima dell’anteprima. Questa è una scelta per le nuove bozze. Lo storico importato conserverà l’importo originale secondo [#23](https://github.com/gabrielevaudano98/myllo-v2/issues/23).
- La stampa mostra il totale prima dell’eventuale IVA. Le regole fiscali, l’emissione del PDF con snapshot/versione e le misure guidate proseguono in [#8](https://github.com/gabrielevaudano98/myllo-v2/issues/8), [#10](https://github.com/gabrielevaudano98/myllo-v2/issues/10) e [#13](https://github.com/gabrielevaudano98/myllo-v2/issues/13).

Le prove di dominio coprono €350 a corpo, €713,48 per ambienti e €513,28→€547,28 per finitura. Le fixture valorizzano geometrie già misurate e aree già assegnate alle lavorazioni. I test del rilievo dovranno produrre le stesse superfici a partire da dimensioni, aperture e regole di sostituzione.
