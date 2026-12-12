# Motore di calcolo del preventivo

Prima consegna della issue [#8](https://github.com/gabrielevaudano98/myllo-v2/issues/8). Le schermate Mazzetta e l’archivio locale usano il modello già avviato. «A corpo» e «Per ambienti» determinano come iniziare la bozza. Una voce senza ambiente può essere a corpo, al m² o a ore.

- Le bozze salvate prima delle nuove unità conservano il significato delle voci. Una voce senza unità esplicita vale a corpo. Uno sconto assente vale zero.
- Il risultato del motore contiene versione, righe con quantità e tariffa normalizzate, subtotale, sconto e totale. Editor e anteprima leggono lo stesso risultato.
- Gli importi sono centesimi interi. Il prodotto quantità × tariffa arrotonda al centesimo per riga, con metà arrotondata per eccesso. Si sommano le righe e si sottrae lo sconto assoluto. Un valore vuoto richiede completamento. Il prezzo zero è gratuito. Una quantità zero esplicita nelle voci senza ambiente dà una riga di valore zero. Una superficie di rilievo deve essere positiva, come nella build precedente.
- Lo sconto maggiore del subtotale richiede correzione prima dell’anteprima. Questa è una scelta per le nuove bozze. Lo storico importato conserverà l’importo originale secondo [#23](https://github.com/gabrielevaudano98/myllo-v2/issues/23).
- La stampa mostra il totale prima dell’eventuale IVA. Le regole fiscali, l’emissione del PDF con snapshot/versione e le misure guidate proseguono in [#8](https://github.com/gabrielevaudano98/myllo-v2/issues/8), [#10](https://github.com/gabrielevaudano98/myllo-v2/issues/10) e [#13](https://github.com/gabrielevaudano98/myllo-v2/issues/13).

Le prove di dominio coprono €350 a corpo, €713,48 per ambienti e €513,28→€547,28 per finitura. Le fixture valorizzano geometrie già misurate e aree già assegnate alle lavorazioni. I test del rilievo dovranno produrre le stesse superfici a partire da dimensioni, aperture e regole di sostituzione.

## Rilievo collegato

Lunghezza, larghezza e altezza si inseriscono in metri, con due decimali. Il motore calcola le pareti come perimetro × altezza e il soffitto come lunghezza × larghezza. Sottrae le aperture rettangolari selezionate dalle pareti, poi arrotonda la superficie una sola volta a 0,01 m².

La singola lavorazione usa m² manuali, pareti nette, soffitto oppure una porzione che sostituisce una voce collegata. Le finiture sottraggono area solo alla voce selezionata. Una preparazione a parete resta valorizzata sulla superficie che richiede quel trattamento. Il motore blocca l’anteprima se le porzioni superano l’area della voce o mancano quote necessarie. L’operatore indica porzioni distinte. L’app controlla il totale delle aree.

I fixture calcolano ora €713,48 ed €513,28→€547,28 a partire dalle dimensioni e dall’apertura. Il rilievo guidato di esterni senza stanza e la verifica su Android restano da completare.

## Anteprima stampabile

Essenziale e Fascia verde usano le righe dello stesso risultato di calcolo. Chi prepara il preventivo può scegliere se stampare misure e tariffe e se mostrare gli importi delle singole voci. I totali restano visibili. Le preferenze si salvano nella singola bozza. La funzionalità usa la stampa del browser, con emissione autonoma, archiviazione immutabile e profili riusabili da completare in #10 e #14.

## Copie PDF emesse in locale

«Archivia PDF» salva la bozza e aggiunge il documento nella stessa transazione IndexedDB. Il record conserva proiezione cliente, risultato presentato, profilo, versioni di calcolo e renderer, revisione della bozza, riferimento UUID e SHA-256 dei byte. Il riferimento locale è provvisorio per il pilot. La pubblicazione e la numerazione commerciale vanno chiuse prima di usare dati reali. Una modifica alla bozza può generare una nuova copia. L’archivio riscarica l’originale dopo il controllo SHA-256.

Il generatore usa font Archivo locali e il bundle funziona senza rete dopo il primo caricamento Web. Il font copre l’italiano. Un carattere che manca nel font impedisce l’emissione e conserva la bozza. La stampa dell’anteprima resta disponibile.

## Listino e superficie esterna

Una voce di listino può avere un prezzo facoltativo, anche zero, con unità a corpo, m² o ora. Aggiungerla copia nome, unità e tariffa nella bozza. Modifica e archiviazione del listino lasciano intatte le righe copiate. I suggerimenti iniziali sono sempre senza prezzo.

Per un lavoro esterno, indica una sola superficie e collega le voci a m² che la usano. Il ricalcolo aggiorna solo quelle voci. Una riga con quantità manuale conserva la sua misura.

Nell’anteprima «Usa per i prossimi preventivi» salva lo stile e la visibilità come impostazione del dispositivo. Le bozze nuove ne ricevono una copia e possono usare opzioni diverse.

## Storico locale e invio dichiarato

Ogni evento commerciale richiama l’ID di un PDF archiviato. Scaricare o archiviare un PDF lascia invariata l’offerta corrente. La dichiarazione d’invio di una copia diversa richiede conferma esplicita e conserva le copie precedenti con i loro eventi. Una risposta tardiva resta sulla revisione a cui si riferisce. Una rettifica registra il motivo e il riferimento all’evento corretto.

Un richiamo del CRM può riferirsi a un PDF preciso. La risposta conclusiva o la sostituzione dell’offerta corrente chiude un richiamo associato alla copia interessata, nella stessa transazione. Telefonate e altri richiami senza una copia associata restano gestibili dalla scheda lavoro.

Il backup versione 3 conserva anche gli eventi. L’importazione verifica i riferimenti alle copie e può estendere lo storico locale con eventi successivi. In caso di storie divergenti mantiene quella locale, segnala il conflitto e lascia la copia importata nel file di partenza.
