# Aplikace pro Mac a Windows

Stejné obrazovky jako na webu, k tomu práce bez internetu, upozornění na připomínky a otevírání příloh ve Wordu, Excelu a dalších programech. Po instalaci je prázdná, dokud ji nepřipojíš ke svému účtu na vlastním serveru.

## Instalace

Instalátory jsou v [Releases](https://github.com/adminphmedia/ORCA-NOTE/releases), vydání s názvem **ORCA NOTE pro počítač**.

Aplikace zatím není podepsaná placeným certifikátem, proto se systém při prvním spuštění zeptá:

- **Mac:** otevři `.dmg` a přetáhni ORCA NOTE do Aplikací. Spusť ji a varování zavři. Potom otevři Nastavení systému → Soukromí a zabezpečení, sjeď dolů a klikni na **Přesto otevřít**.
- **Windows:** spusť `.exe`. V modrém okně klikni na **Další informace** a **Přesto spustit**.

## Připojení k serveru

1. Na webu ORCA NOTE otevři Nastavení → Zabezpečení a klikni na **Přidat zařízení**.
2. Do aplikace opiš adresu serveru a kód. Platí 10 minut a jen jednou.
3. Přihlas se svým e-mailem, heslem a kódem z ověřovací aplikace.

Server musí mít platný certifikát (vlastní doména nebo Cloudflare Tunnel). Při instalaci „jen místní síť“ nejdřív do počítače nainstaluj certifikát serveru.

## Bez internetu

Poznámky, zápisníky, štítky, úkoly, projekty, kontakty, zařízení a schůzky jsou v počítači celé. Dají se číst, hledat, zakládat, upravovat i mazat. Soubory se stahují do 50 MB, hranice jde změnit v nabídce **Nastavení v tomto počítači**.

Po připojení se změny samy odešlou. Když stejnou poznámku mezitím změnil někdo jiný, zůstanou obě verze: tvoje se uloží vedle jako „(konflikt, …)“. Změnu, kterou server odmítne, aplikace nezahodí a zeptá se, co s ní.

Připojení potřebuje: sdílení, správa serveru, připomínky, starší verze poznámek, které jsi ještě neotevřel, import a export. Hledání bez připojení umí slova, `tag:`, `notebook:`, `intitle:` a `type:`.

## Nové verze

Obrazovky si aplikace bere ze serveru, takže se s aktualizací serveru změní samy při dalším spuštění. Na novou verzi samotné aplikace upozorní lišta dole. Nainstaluje se přes starou, data i připojení zůstanou.

## Bezpečnost

- Klíč k serveru je v systémové klíčence (Mac) nebo chráněný účtem Windows.
- Stažené poznámky a soubory leží v počítači nezašifrované. Zapni **FileVault** (Mac) nebo **BitLocker** (Windows).
- Ztracený počítač odpoj na webu v Nastavení → Zabezpečení. Při dalším spojení ze sebe všechna data smaže.
- Aplikace mluví jen s tvým serverem a jednou denně se ptá GitHubu na novou verzi. Kontrola pravopisu ve Windows je proto vypnutá, stahovala by slovníky od Googlu.

## Vývoj

```
npm ci && npm ci --prefix desktop
cd desktop
npm run typecheck
npm test     # potřebuje PostgreSQL jako testy serveru, viz vyvoj.md
npm start
```

| Soubor | Obsah |
| --- | --- |
| `src/engine.ts` | spojení se serverem, fronta změn, soubory |
| `src/local.ts` | odpovědi na stejné adresy jako server z místní kopie |
| `src/store.ts` | místní databáze a hledání |
| `src/ui.ts` | obrazovky stažené ze serveru |
| `src/main.ts` | okna, nabídky, párování |
| `panel/` | okno pro připojení, lišta stavu a nastavení v počítači |

Když přibude typ objektu nebo se změní pravidlo na serveru (`src/objects.ts`, `src/routes/content.ts`), uprav i `desktop/src/local.ts`.
