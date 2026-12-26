# Datový kontrakt 1.0

Hodnoty jsou jen ukázka.

```json
{
  "schema_version": "1.0",
  "source_system": "orca_note",
  "source_instance_id": "11111111-1111-4111-8111-111111111111",
  "object_id": "22222222-2222-4222-8222-222222222222",
  "object_type": "note",
  "workspace_id": "…", "notebook_id": "…", "parent_id": null,
  "project_ids": [], "linked_note_ids": [],
  "title": "Ukázka", "tags": ["technika"], "tag_ids": ["…"],
  "revision": 12, "content_revision": 9, "content_hash": "sha256:…",
  "created_at": "2026-01-01T10:00:00.000Z", "updated_at": "2026-01-02T10:00:00.000Z",
  "author_id": "…", "source_url": "https://note.example.com/poznamky/…",
  "knowledge_policy": "automatic", "ai_processing_policy": "local_only",
  "representation": "full", "state": "active", "deleted": false,
  "attachments": [{ "id": "…", "object_type": "document", "filename": "plan.pdf", "mime_type": "application/pdf", "size_bytes": 1000 }],
  "source": { "url": null, "author": null },
  "content_markdown": "…", "content_plaintext": "…"
}
```

## Identita

`source_system` + `source_instance_id` + `object_id`. Přejmenování, přesun, aktualizace serveru ani obnova ze zálohy ji nezmění.

## Revize a otisk

| Pole | Kdy se mění |
| --- | --- |
| `revision` | při každé změně objektu |
| `content_revision` | jen při změně obsahu; je to `revision`, ve které se obsah změnil naposledy |
| `content_hash` | jen při změně obsahu |

Název patří k obsahu. Štítky, zápisník a pravidla k němu nepatří, při jejich změně tedy není nutné znovu počítat embedding.

Výpočet `content_hash`, vždy SHA-256 malými šestnáctkovými číslicemi s předponou `sha256:`:

- poznámka: UTF-8 text `title + "\n\n" + content_markdown`
- dokument: bajty originálního souboru
- ostatní typy: JSON všech údajů včetně názvu s abecedně seřazenými klíči; klient s ním pracuje jako s neprůhlednou hodnotou

## Reprezentace

- `full`: vše.
- `metadata_only`: bez obsahu, vlastních dat, odkazů na poznámky a bez otisku (z otisku by šlo ověřovat domněnky o obsahu).

Seznamy, `/snapshot` a `/changes` obsah nikdy neobsahují, i když je `representation` rovno `full`. Načte se dotazem na jeden objekt.

## Dokumenty

Typ `document` má navíc `document`: `filename`, `mime_type`, `size_bytes`, `sha256`, `version`, `page_count`, `text_status` a `text_origin`:

| `text_origin` | Význam |
| --- | --- |
| `extracted` | text byl přímo v souboru |
| `ocr` | text přečetl stroj z obrázku, `text_machine_generated` je `true` a mohou v něm být chyby |

Přepisy (`transcript`) nesou v `data` příznak `machine_generated`.

## Ostatní typy

`project`, `task`, `contact`, `asset`, `meeting` a `tag` nesou vlastní údaje v `data`. Jejich pole popisuje [openapi.json](../openapi.json).

Vnitřní odkazy v Markdownu mají tvar `orcanote://note/<id>` a `orcanote://file/<id>`.
