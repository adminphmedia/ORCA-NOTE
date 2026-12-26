# Aktualizace

## Jak vznikne nová verze

Každá změna v hlavní větvi `main` na GitHubu projde automatickými testy. Když uspějí, GitHub sestaví novou verzi a nabídne ji serverům. Když neuspějí, nic se nevydá.

Sestavené obrazovky z Lovable jsou ve složce `web`. Aby se nová podoba přibalila sama, nastav v repozitáři (Settings → Secrets and variables → Actions):

- proměnnou (Variables) `UI_REPOSITORY` s názvem repozitáře obrazovek, například `vlastnik/orca-note-ui`,
- je-li soukromý, ještě secret `UI_TOKEN` s právem jeho obsah číst (Contents: Read-only).

Po změně obrazovek potom spusť v ORCA-NOTE vydání ručně: Actions → Kontrola a vydání → Run workflow. Složka `web` se při takovém vydání nahradí čerstvým sestavením. Ručně ji vytvoří `bun run build:server` v repozitáři obrazovek, výsledek je v jeho složce `dist`.

## Jak se dostane na server

Server se každou půlhodinu podívá, jestli je nová verze. Správce ji nainstaluje tlačítkem ve správě serveru, nebo příkazem `sudo orca-note update`. Sama se nenainstaluje.

1. Aplikace se zastaví a uloží se kopie databáze.
2. Spustí se nová verze a upraví databázi, pokud to potřebuje. Lidé zatím vidí, že se instaluje nová verze.
3. Server projde zkouškou nad skutečnými daty: seznamy, hledání, zápis poznámky, správa.
4. Když zkouška neprojde, vrátí se předchozí verze i databáze. Důvod je v `updates/posledni-chyba.log`.

Výpadek trvá obvykle několik sekund, u velké databáze o dobu její kopie déle. Poznámky, soubory, nastavení, klíče ani přihlášení se nemění.

## Zavření repozitáře

Balíček s hotovým serverem je veřejný stejně jako repozitář a **zavřením repozitáře se sám nezavře**. GitHub navíc nedovolí změnit veřejný balíček na soukromý. Postup:

1. Repozitář přepni na soukromý.
2. V balíčku `orca-note` otevři Package settings a smaž ho.
3. Actions → Kontrola a vydání → Run workflow. Balíček vznikne znovu; v jeho nastavení zkontroluj, že je soukromý.
4. Na serveru ulož klíč ke stahování: `sudo orca-note token` ([instalace.md](instalace.md)).

Běžící server a data se tím nezmění. Testy a sestavování v soukromém repozitáři čerpají minuty z tarifu GitHubu.

## Omezení

Přechod na novou hlavní verzi PostgreSQL (18 → 19) tímto způsobem neproběhne, chystá se jako samostatný krok.
