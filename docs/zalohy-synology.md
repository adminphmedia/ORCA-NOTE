# Zálohy na Synology

Zálohuje se všechno: databáze, soubory i nastavení serveru. Na každý NAS zvlášť, takže výpadek jednoho druhý nezdrží. Data odcházejí šifrovaná, na NAS je bez klíče ze záchranného listu nikdo nepřečte.

| Co | Jak často |
| --- | --- |
| Změny a nové soubory | každých 5 minut |
| Úplná kopie databáze | jednou za noc |
| Kontrola uložených dat | jednou týdně |
| Zkušební obnova vedle běžícího serveru | jednou měsíčně, střídavě z obou NAS |

Když záloha přes hodinu neprojde, správce dostane upozornění.

## Příprava každého NAS (doporučený způsob)

1. V Synology nainstaluj **Container Manager**.
2. Ve File Station vytvoř složku, například `docker/orca-zaloha`, a v ní podsložku `data`.
3. Container Manager → Projekt → Vytvořit, vyber tuto složku a vlož [deploy/synology/compose.yaml](../deploy/synology/compose.yaml). Spusť.
4. Kontejner `rest-server` → Terminál → vytvoř přístup: `create_user orca-note silne-heslo`. Na každém NAS použij jiné heslo. Změna se projeví do půl minuty.
5. Ve správě ORCA NOTE → Zálohy → Přidat cíl typu `rest`: adresa `http://adresa-nas:8000/orca-note/`, jméno `orca-note` a heslo. Poslední část adresy se musí shodovat se jménem.
6. Spusť zálohu a potom zkušební obnovu.

NAS v jiné lokalitě propoj přes VPN (například WireGuard nebo Tailscale). Port 8000 neotevírej do internetu.

V tomto režimu smí server zálohy jen přidávat. Kdo by ovládl server, staré zálohy nesmaže.

### Mazání starých záloh

Místo na NAS jinak jen přibývá. Volitelná služba `cleanup` v tomtéž souboru jednou denně nechá 48 hodinových, 30 denních, 12 týdenních a 12 měsíčních záloh. Vyžaduje soubor `heslo.txt` se šifrovacím klíčem vedle `compose.yaml`; ten, kdo má přístup k NAS, pak zálohy dokáže přečíst. Zapneš ji profilem `cleanup`.

## Jiné možnosti

- **SFTP:** zapni ho v Synology, přidej cíl typu `sftp` a zobrazený klíč vlož do `~/.ssh/authorized_keys`. Server v tomto režimu může zálohy i smazat.
- **Připojená složka (NFS, SMB):** připoj ji do `/opt/orca-note/backup-targets/nazev` a přidej cíl typu `folder`.

## Obnova

Na stejném nebo úplně novém stroji:

1. Na novém stroji nejdřív [nainstaluj server](instalace.md), správce nezakládej.
2. `sudo orca-note restore`
3. Zadej adresu a heslo NAS a šifrovací klíč ze záchranného listu.
4. Volitelně zadej čas, ke kterému se vrátit. Bez něj se použije nejnovější stav.

Server zálohu nejdřív rozbalí stranou a vypíše, co našel. Data vymění až po potvrzení a původní nechá v `/opt/orca-note/pred-obnovou-…`. Po obnově se zařízení i napojené systémy samy načtou znovu.

Nejhorší možná ztráta při zničení serveru je práce za posledních zhruba 5 minut, pokud byl v tu dobu aspoň jeden NAS dostupný.
