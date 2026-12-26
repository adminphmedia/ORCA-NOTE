# Webhooky

Webhook jen upozorní, že je co načíst. Neobsahuje název ani obsah. Pravidelné volání `/changes` musí běžet i s ním.

## Požadavek

`POST` na nastavenou adresu, tělo je událost ve stejném tvaru jako v [`/changes`](SYNC-PROTOCOL.md) doplněná o `delivery_id`.

| Hlavička | Obsah |
| --- | --- |
| `X-Orca-Event` | typ události |
| `X-Orca-Delivery` | ID doručení, při opakování stejné |
| `X-Orca-Signature` | `t=<unixový čas>,v1=<podpis>` |

## Ověření podpisu

`v1` je HMAC-SHA256 textu `<t>.<tělo přesně tak, jak přišlo>` s klíčem webhooku, šestnáctkově.

1. Spočítat podpis z nezpracovaného těla a porovnat v konstantním čase.
2. Odmítnout požadavek, jehož `t` se liší o víc než 5 minut.
3. Odmítnout už zpracované `delivery_id`.

## Doručování

- Úspěch je stav 2xx do 10 sekund. Přesměrování se nenásleduje.
- Pokusů je nejvýš 8, odstup se zdvojnásobuje od 30 sekund. Potom doručení skončí jako `failed`, změna v žurnálu zůstává.
- Po 20 neúspěších v řadě se webhook pozastaví (`suspended`) a správce ho musí znovu zapnout.

## Cílové adresy

Veřejná adresa musí používat HTTPS. Adresa v privátní síti je zakázaná, dokud ji vlastník serveru nepovolí v `WEBHOOK_PRIVATE_HOSTS`. Server se připojuje přesně na adresu, kterou ověřil, změna DNS ho tedy dovnitř sítě nepřesměruje.

## Události

`<typ>.created`, `<typ>.updated`, `<typ>.deleted` pro všechny předávané typy, dále `document.ocr_completed`, `document.extraction_completed`, `knowledge.policy_changed`, `access.permission_changed` a `access.revoked`. Rozhodující je `action`, typ události slouží k filtrování a přehledu. Seznam může růst.
