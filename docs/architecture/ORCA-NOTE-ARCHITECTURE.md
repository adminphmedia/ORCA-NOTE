# Architektura ORCA NOTE

ORCA NOTE je samostatná aplikace. K provozu nepotřebuje žádný jiný systém, znalostní systém je volitelný klient.

```
prohlížeč, mobil, počítač
        │ HTTPS
      caddy ── api ──┬── PostgreSQL 18 (objekty, obsah, žurnál změn, práva)
                     ├── files/ (originály podle otisku SHA-256)
      worker ────────┘
        ├── čtení textu, náhledy, import, export, připomínky
        ├── webhooky
        └── zálohy ──► NAS 1, NAS 2
```

| Část | Úloha |
| --- | --- |
| `caddy` | HTTPS a předávání požadavků |
| `api` | celé rozhraní, přihlášení, práva; vydává i webové obrazovky |
| `worker` | práce na pozadí; jeho výpadek ukládání poznámek nezastaví |
| `db` | jediný zdroj pravdy kromě obsahu souborů |
| `orca-note` na hostiteli | aktualizace s návratem, obnova |

## Datový model

- Všechny typy (prostor, zápisník, stoh, poznámka, šablona, soubor, štítek, úkol, projekt, kontakt, zařízení, schůzka, přepis) mají společnou hlavičku: `id`, `workspace_id`, `notebook_id`, `parent_id`, `owner_id`, `revision`, `content_revision`, `content_hash`, stav a pravidla.
- `id` je UUID, vzniká jednou a nemění se přejmenováním, přesunem ani obnovou ze zálohy.
- Po trvalém smazání zůstane prázdný řádek (tombstone) bez názvu a obsahu.
- Obsah poznámky je strukturovaný dokument editoru. Markdown a prostý text se z něj ukládají zároveň.
- Každá změna zapíše ve stejné transakci řádek do žurnálu. Pořadová čísla odpovídají pořadí potvrzení, takže čtenář nemůže pozdě potvrzenou změnu přeskočit.

## Hlavní rozhodnutí

| Rozhodnutí | Důvod |
| --- | --- |
| Vlastní API nad PostgreSQL místo hotové platformy | Jedna sada pravidel pro web, aplikace i integrace, méně částí k zálohování a údržbě |
| Soubory na disku podle otisku | Stejný soubor zabere místo jednou, zálohují se jen nové |
| Česká slova se před indexací krátí na kmen | Hledání najde skloňované tvary i text bez diakritiky, bez doplňku do databáze |
| Práva počítají databázové funkce | Stejné rozhodnutí platí v seznamech, hledání, synchronizaci i integraci |

## Zabezpečení

Hesla argon2id, povinný druhý faktor, citlivé akce chtějí jeho čerstvé zadání. Webová relace je v cookie nedostupné skriptům a mění data jen z vlastní adresy. Tokeny jsou v databázi jen jako otisky; klíče k NAS, webhookům a druhým faktorům jsou zašifrované hlavním klíčem aplikace. Nahraný obsah se nikdy nespouští jako stránka. Text z dokumentů je pro server vždy jen data.

## Dostupnost

Provozuje se jeden server. Druhý stroj v jiné lokalitě se dnes zprovozní obnovou z NAS, při níž zůstanou identifikátory, revize, integrační klienti i žurnál. Automatické převzetí druhým serverem zatím neexistuje; adresa `PUBLIC_URL` je nezávislá na stroji, takže ho půjde doplnit bez změny klientů.
