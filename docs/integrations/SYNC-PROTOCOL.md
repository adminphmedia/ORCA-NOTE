# Synchronizační protokol

## První načtení

1. `GET /snapshot` a postupně všechny `next_page`. `cursor` je na každé stránce stejný.
2. Objekty uložit, obsah načíst po jednom.
3. Co klient má a ve snímku chybí, vyřadit.
4. Teprve po zpracování poslední stránky uložit `cursor`.

Změny, které nastanou během čtení snímku, přijdou v `/changes`, protože ukazatel je z jeho začátku.

## Průběžně

`GET /changes?cursor=…` a opakovat s `next_cursor`, dokud je `has_more`. Doporučený interval je v `/info`, výchozí 300 sekund.

```json
{
  "changes": [{
    "event_id": "…", "sequence": 18425, "event_type": "note.updated",
    "action": "upsert", "reason": null,
    "object_id": "…", "object_type": "note", "revision": 12,
    "changed": ["content"], "occurred_at": "2026-01-02T10:00:00.000Z"
  }],
  "next_cursor": "…", "has_more": false
}
```

| `action` | `reason` | Co má klient udělat |
| --- | --- | --- |
| `upsert` | | načíst objekt; když je `changed` bez `content`, stačí obnovit metadata |
| `remove` | `trashed`, `deleted`, `access_revoked` | vyřadit z vyhledávání, vektorů, grafu, mezipaměti i nově skládaných odpovědí |
| `stale` | `awaiting_approval` | nová verze čeká na schválení; předanou už nevydávat za aktuální |

`changed`: `created`, `content`, `metadata`, `access`, `policy`, `state`. Klient neznámou hodnotu bere jako důvod načíst objekt celý.

## Zaručené vlastnosti

- **Nic se neztratí.** Zápis do žurnálu je součástí stejné transakce jako změna a pořadí odpovídá potvrzení.
- **Opakování neškodí.** Stejný ukazatel vrací stejné události. Akce ale vždy odpovídá *současným* právům, takže dřívější `upsert` se po odebrání přístupu změní na `remove`.
- **Mezery v `sequence` jsou v pořádku.** Patří objektům, o kterých klient nesmí vědět. Že nic nechybí, zaručuje návaznost ukazatelů, ne souvislá čísla.
- **Tombstone nic neprozradí.** Obsahuje jen ID, typ a důvod. O objektu, který klient nikdy nedostal, žádný nepřijde.

## Pravidla pro klienta

- Ukazatel posunout až po trvalém uložení změn.
- Zpracované `event_id` přeskočit.
- Objekt s nižší `revision`, než jakou už má, zahodit.
- `404` při načítání po `upsert` není chyba: práva se mezitím změnila a `remove` přijde v dalších změnách.

## Neplatný ukazatel

`410 cursor_expired` přijde, když je ukazatel starší než uchovávaný žurnál (výchozí 90 dní), nebo když byl server obnoven ze zálohy a zvýšil se `epoch`. Klient načte celý snímek. Po obnově mohou mít některé objekty **nižší** `revision` než dřív, proto při změně `epoch` ochranu proti starší revizi pro tento snímek vypnout.

## Kontrolní synchronizace

Doporučuje se jednou týdně načíst `/snapshot` a porovnat `object_id`, `revision` a `content_hash`.

## Když ORCA NOTE neodpovídá

Klient smí pracovat s posledním stavem nejvýš `permission_max_age_seconds` (24 hodin). Potom chráněný obsah dočasně vyřadí, dokud se přístup znovu neověří úspěšným `/changes`.
