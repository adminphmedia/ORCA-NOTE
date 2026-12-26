# Integrační rozhraní

Základ: `/api/v1/integrations`. Všechno kromě získání tokenu je `GET`. Závazný strojový popis je [openapi.json](../openapi.json), skupina `integrations`.

| Cesta | Oprávnění | Vrací |
| --- | --- | --- |
| `POST /token` | klíč klienta | přístupový token na 1 hodinu |
| `/info` | `integration:read` | ID instance, `epoch`, verze, typy, doporučený interval |
| `/workspaces`, `/notebooks`, `/notes`, `/documents`, `/projects`, `/tasks`, `/contacts`, `/assets`, `/meetings`, `/transcripts`, `/tags` | `<typ>:read` | stránkovaný seznam bez obsahu |
| tytéž s `/{id}` | `<typ>:read` | jeden objekt s obsahem |
| `/notes/{id}/content?format=` | `notes:read` | `markdown`, `plaintext`, `html` nebo `native` |
| `/notes/{id}/versions` | `notes:read` | čísla a časy verzí, starší znění se nepředává |
| `/documents/{id}/metadata` | `documents:read` | údaje o souboru |
| `/documents/{id}/text` | `documents:read` | přečtený text a jeho původ |
| `/documents/{id}/download` | `documents:read` + `documents:download` + souhlas prostoru | originál, umí `Range` |
| `/snapshot` | `changes:read` | všechny povolené objekty po stránkách |
| `/changes?cursor=` | `changes:read` | změny od ukazatele |

## Stránkování

Seznamy: `limit` (1–200) a `cursor`, další stránka je v `next_cursor`. Snímek: `limit` (1–500) a `page`, další stránka je v `next_page`.

## Chyby

`{"error": {"code": "...", "message": "...", "details": {}}}`

| Stav | `code` | Co dělat |
| --- | --- | --- |
| 401 | `unauthenticated` | získat nový token; když nepomůže, klíč neplatí |
| 403 | `integration_disabled` | integrace je vypnutá, zkoušet s delším odstupem |
| 403 | `insufficient_scope` | chybí oprávnění |
| 403 | `metadata_only` | obsah není povolený |
| 404 | `not_found` | neexistuje, nebo k němu klient nesmí. Schválně se to nerozlišuje |
| 410 | `cursor_expired` | načíst celý `/snapshot` |
| 429 | `rate_limited` | počkat; limit je 600 požadavků za minutu |
| 503 | `updating`, `unavailable` | opakovat po `Retry-After` |

Číslo verze v cestě se zvýší jen při nekompatibilní změně. Nová pole mohou přibýt kdykoli, neznámá klient ignoruje.
