# Instalace

Instaluje se jen jednou. Další verze se už jen stahují, viz [aktualizace.md](aktualizace.md).

## Co je potřeba

- Virtuální stroj s Ubuntu 24.04 nebo novějším, případně Debian 13, procesor Intel/AMD.
- 4 jádra, 16 GB paměti a disk alespoň dvakrát větší než očekávaný objem souborů a databáze.
- Přístup na internet. Podle zvolené adresy buď doména a otevřené porty 80 a 443, nebo Cloudflare Tunnel, nebo jen místní síť.

## Klíč k balíčku na GitHubu

Hotový server je na GitHubu jako soukromý balíček, i když je repozitář veřejný. Díky tomu se nic nezmění, až se repozitář zavře.

1. Na GitHubu otevři Settings → Developer settings → Personal access tokens → Tokens (classic).
2. Vytvoř klíč jen s oprávněním **read:packages**. Jiná oprávnění nepřidávej.
3. Instalátor se na něj zeptá. Později ho vyměníš příkazem `sudo orca-note token`.

Balíček je možné v nastavení na GitHubu i zveřejnit, potom klíč není potřeba. GitHub ale veřejný balíček nedovolí vrátit na soukromý.

## Instalace

```
curl -fsSLO https://raw.githubusercontent.com/adminphmedia/ORCA-NOTE/main/deploy/install.sh
sudo bash install.sh
```

Instalátor doplní Docker, zeptá se na adresu, vytvoří klíče a spustí server. Na konci vypíše adresu a **instalační kód** pro založení prvního správce. Správce si hned nastaví heslo a druhý faktor.

| Volba adresy | Kdy ji použít |
| --- | --- |
| Vlastní doména | Porty 80 a 443 vedou z internetu na server, certifikát se vyřídí sám |
| Cloudflare Tunnel | Nic se neotevírá. V tunelu nastav službu `http://caddy:80` |
| Jen místní síť | Certifikát podepisuje server sám. Prohlížeče varují a mobilní aplikace ho bez instalace certifikátu odmítnou |

## Záchranný list

Instalátor uloží `/root/orca-note-zachranny-list.txt`. **Ulož ho mimo server** a z disku ho smaž. Bez šifrovacího klíče záloh se zálohy na Synology nedají otevřít.

Potom nastav zálohy: [zalohy-synology.md](zalohy-synology.md).

## Příkazy

| Příkaz | Co udělá |
| --- | --- |
| `sudo orca-note status` | Co běží a v jaké verzi |
| `sudo orca-note update` | Stáhne a nainstaluje novou verzi |
| `sudo orca-note logs` | Výpis událostí |
| `sudo orca-note restore` | Obnova ze zálohy |
| `sudo orca-note reset-login e-mail` | Nové heslo a druhý faktor, když se správce nedostane dovnitř |

## Kde co je

Vše leží v `/opt/orca-note`:

| Složka | Obsah |
| --- | --- |
| `config/orca.env` | Nastavení a klíče, aktualizace je nemění |
| `db/`, `files/` | Databáze a soubory |
| `backup/` | Místní kopie databáze a její žurnál |
| `updates/` | Tři poslední zálohy databáze před aktualizací |
| `compose.override.yaml` | Nepovinné vlastní úpravy služeb |
| `deploy/` | Dodávají aktualizace, neupravovat |
