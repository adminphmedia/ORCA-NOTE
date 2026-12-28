# ORCA NOTE

Vlastní server pro poznámky, dokumenty, skeny, úkoly a projekty. Běží na vlastním linuxovém stroji, data nikam neodcházejí.

- **Instalace jednou:** [docs/instalace.md](docs/instalace.md)
- **Aktualizace tlačítkem ve správě serveru** nebo `sudo orca-note update`: [docs/aktualizace.md](docs/aktualizace.md)
- **Zálohy na dva Synology a obnova:** [docs/zalohy-synology.md](docs/zalohy-synology.md)
- **Aplikace pro Mac a Windows:** [docs/aplikace-pro-pocitac.md](docs/aplikace-pro-pocitac.md)
- **Architektura:** [docs/architecture/ORCA-NOTE-ARCHITECTURE.md](docs/architecture/ORCA-NOTE-ARCHITECTURE.md)
- **Napojení znalostního systému:** [docs/integrations/ORCA-MEMORY-INTEGRATION.md](docs/integrations/ORCA-MEMORY-INTEGRATION.md)
- **Popis celého rozhraní (OpenAPI):** [docs/openapi.json](docs/openapi.json), na běžícím serveru `/api/docs`
- **Vývoj a testy:** [docs/vyvoj.md](docs/vyvoj.md)

## Co server umí

Poznámky s verzemi, zápisníky, stohy, vnořené štítky, šablony, úkoly s opakováním, připomínky, odkazy mezi poznámkami, soubory všech typů, čtení textu ze skenů a PDF (česky i anglicky), české hledání včetně skloňování, sdílení s lidmi i odkazem, společné prostory, projekty, kontakty, zařízení, schůzky, import a export ENEX, synchronizace zařízení pro práci offline, správa uživatelů s povinným druhým faktorem, audit, zálohy a zkušební obnovy.

## Co zatím neumí

Společné psaní do jedné poznámky ve stejnou chvíli, přepis zvuku, funkce AI, ukládání poznámek e-mailem, načítání cizích kalendářů a přihlášení bez hesla (passkeys). Aplikace pro telefon zatím není, web funguje i v telefonu.
