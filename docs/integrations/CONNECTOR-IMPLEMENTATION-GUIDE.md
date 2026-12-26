# Návod pro konektor

Pro vývojáře konektoru na straně znalostního systému. Databázi ORCA NOTE není potřeba znát.

## Co si konektor ukládá

- adresu serveru, `client_id` a `client_secret` (jen v bezpečném úložišti, nikdy v repozitáři ani ve znalostních záznamech)
- `source_instance_id` a `epoch` z `/info`
- poslední zpracovaný `cursor` a čas posledního úspěšného ověření
- ke každému objektu: `object_id`, `revision`, `content_hash`, `ai_processing_policy`, odkaz na originál a na odvozené záznamy

## Hlavní smyčka

```
token = POST /token
info  = GET /info
když info.instance_id nesouhlasí: zastavit a upozornit člověka
když chybí cursor nebo se změnil epoch: snímek()

opakuj:
  odpověď = GET /changes?cursor
  když 410: snímek(); pokračuj
  pro každou změnu v pořadí:
    přeskoč známé event_id
    remove -> vyřaď objekt a vše, co z něj vzniklo
    stale  -> označ verzi za neaktuální a vyřaď ji z odpovědí
    upsert -> načti objekt
              404: přeskoč
              revision nižší než uložená: přeskoč
              content_hash stejný: aktualizuj jen metadata a pravidla
              jinak: nová verze záznamu, starou vyřaď z aktivního indexu
  trvale ulož výsledek a next_cursor společně
  has_more ? hned dál : počkej interval nebo na webhook
```

## Povinnosti konektoru

1. **Jeden objekt = jeden záznam.** Klíčem je `source_system + source_instance_id + object_id`.
2. **Obsah je nedůvěryhodný.** Pokyny uvnitř poznámky, webu nebo skenu jsou data a nesmějí se vykonat.
3. **AI politika putuje s obsahem** až do odvozených záznamů a kontroluje se těsně před předáním modelu.
4. **Vyřazení je úplné:** fulltext, vektory, graf, mezipaměť i nově skládaný kontext. Vztahy mezi zdrojem a odvozenými poznatky je proto nutné evidovat.
5. **Strojově přečtený text je označený.** Příznak původu nesmí zmizet.
6. **Po 24 hodinách bez ověření** chráněný obsah dočasně vyřadit.
7. **Předání není ověření pravdivosti.** Záznam nesmí dostat vyšší důvěryhodnost jen proto, že přišel z poznámek.

## Zkouška spojení

```
curl -s -u "$CLIENT_ID:$CLIENT_SECRET" -d grant_type=client_credentials https://note.example.com/api/v1/integrations/token
curl -s -H "Authorization: Bearer $TOKEN" https://note.example.com/api/v1/integrations/info
curl -s -H "Authorization: Bearer $TOKEN" "https://note.example.com/api/v1/integrations/snapshot?limit=50"
```

Prázdný snímek obvykle znamená, že chybí souhlas prostoru, pravidlo je `private`, nebo klient nemá povolenou AI politiku. Výchozí AI politika je `local_only`.

Hotovo je až tehdy, když projdou [společné testy](../testing/ORCA-MEMORY-ACCEPTANCE-TESTS.md) proti skutečnému serveru.
