# Vývoj

Node.js 24, TypeScript, PostgreSQL 18, Docker.

```
docker run -d --name orca-testpg -p 127.0.0.1:55432:5432 -e POSTGRES_PASSWORD=test \
  -e POSTGRES_INITDB_ARGS="--locale-provider=builtin --builtin-locale=C.UTF-8 --locale=C.UTF-8" postgres:18
npm ci
npm run typecheck
npm test          # čtení textu ze skenů se přeskočí, pokud chybí ocrmypdf a tesseract
npm run openapi   # po změně rozhraní; GitHub kontroluje, že docs/openapi.json odpovídá kódu
```

Celou sadu včetně skenů spouští GitHub uvnitř výsledného obrazu, viz [.github/workflows/release.yml](../.github/workflows/release.yml).

| Složka | Obsah |
| --- | --- |
| `src/routes` | rozhraní pro web a aplikace |
| `src/integration` | rozhraní pro znalostní systém, webhooky |
| `src/worker` | čtení souborů, import, export, zálohy, připomínky |
| `src/objects.ts` | jediné místo, kde vznikají a mění se objekty, revize a žurnál |
| `migrations` | změny databáze; vydanou migraci neupravuj, přidej další číslo |
| `deploy` | instalace a provoz |

Migrace musí nechat data použitelná a proběhnout najednou. Práva se rozhodují jen ve funkcích `access_level` a `integration_level` v databázi (`visible()` v `src/objects.ts` je jejich rychlá obdoba, shodu hlídá test).

Do repozitáře nikdy nepatří hesla, klíče ani skutečné adresy.
