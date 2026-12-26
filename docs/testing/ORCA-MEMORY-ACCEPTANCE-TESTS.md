# Akceptační testy napojení

**Integrace jako celek není hotová.** Sloupec „ORCA NOTE“ říká, co ověřují automatické testy tohoto serveru proti skutečné databázi, s testovacím klientem místo konektoru. Sloupec „Společně“ čeká na konektor.

| # | Scénář | ORCA NOTE | Společně |
| --- | --- | --- | --- |
| 1 | Funguje bez připojeného znalostního systému | ověřeno | |
| 2 | Integrace je ve výchozím stavu vypnutá | ověřeno | |
| 3 | Autorizovaný klient získá povolené poznámky | ověřeno | čeká |
| 4 | Nepovolený klient nezíská nic | ověřeno | čeká |
| 5 | Soukromá poznámka se neobjeví | ověřeno | čeká |
| 6 | Dotaz podle ID neobejde oprávnění | ověřeno | |
| 7 | Nová poznámka vytvoří událost | ověřeno | čeká |
| 8 | Aktualizace zachová identitu a zvýší revizi | ověřeno | čeká |
| 9 | Opakované zpracování nevytvoří duplicitu | stejný ukazatel vrací stejné události | čeká |
| 10 | Zastaralá revize nepřepíše novější | revize jen roste | čeká |
| 11 | Smazání vytvoří tombstone | ověřeno, bez názvu a obsahu | čeká |
| 12 | Odebrání oprávnění se promítne | ověřeno na straně událostí | čeká |
| 13 | Výpadek druhé strany server nezablokuje | ověřeno s nefunkčním webhookem | čeká |
| 14 | Výpadek spojení neztratí změny | ověřeno návazností ukazatele | čeká |
| 15 | Nedoručený webhook nahradí pravidelná synchronizace | ověřeno | čeká |
| 16 | Originál jen s oprávněním | ověřeno | |
| 17 | Text ze skenu je odlišený od originálu | ověřeno | čeká |
| 18 | `local_only` nedostane klient, který ji neumí vynutit | ověřeno | čeká |
| 19 | Obnova serveru zachová identity | ověřeno, dřívější ukazatel vrátí 410 | čeká |
| 20 | Žádné falešné stavy indexace | server takový stav vůbec nemá | |
| 21 | Bez přímého přístupu k cizí databázi | platí z návrhu | čeká |
| 22 | Odpojení nepoškodí data | ověřeno | čeká |

Testy jsou v [test/integration.test.ts](../../test/integration.test.ts), spuštění popisuje [vyvoj.md](../vyvoj.md).
