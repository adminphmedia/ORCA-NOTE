# Napojení ORCA MEMORY

Stav: **strana ORCA NOTE je hotová a otestovaná sama o sobě. Konektor na druhé straně neexistuje, integrace proto není dokončená** a společné testy teprve přijdou ([přehled](../testing/ORCA-MEMORY-ACCEPTANCE-TESTS.md)).

ORCA MEMORY je volitelný klient, který si čte povolený obsah. Ve výchozím stavu je všechno vypnuté.

## Co musí nastat, než se cokoli předá

Všechny podmínky platí současně:

1. Správce zapnul integraci a založil klienta.
2. Vlastník nebo správce prostoru dal klientovi souhlas s tímto prostorem, případně jen s vybranými zápisníky a typy. Správce serveru to za cizí prostor udělat nemůže.
3. Pravidlo předávání na celé cestě prostor → zápisník → poznámka to dovoluje ([pravidla](../security/KNOWLEDGE-ACCESS-POLICY.md)).
4. Klient umí vynutit AI politiku objektu ([AI politika](../security/AI-PROCESSING-POLICY.md)).
5. Klient má oprávnění pro daný typ ([přihlášení](../security/INTEGRATION-AUTH.md)).

## Průběh

1. Klient načte `/snapshot` a uloží si `cursor`.
2. Každých 5 minut volá `/changes`. Webhook ho může upozornit dřív.
3. U `upsert` načte objekt, u `remove` ho vyřadí ze všech indexů, u `stale` přestane starou verzi vydávat za aktuální.

Podrobnosti: [rozhraní](INTEGRATION-API.md), [data](DATA-CONTRACT.md), [synchronizace](SYNC-PROTOCOL.md), [webhooky](WEBHOOKS.md), [návod pro konektor](CONNECTOR-IMPLEMENTATION-GUIDE.md).

## Stavy u poznámky

| `memory_state` | Význam |
| --- | --- |
| `integration_off` | integrace je vypnutá |
| `private` | pravidlo nedovoluje předání |
| `blocked` | pravidlo dovoluje, ale žádný klient obsah nesmí dostat (souhlas, typ, AI politika) |
| `awaiting_approval` | čeká na schválení této verze |
| `allowed` | povoleno, zatím nenačteno |
| `fetched` | klient tuto verzi načetl |
| `update_pending` | klient má starší verzi |
| `revoked` | přístup byl odebrán |

Stavy „čeká na indexaci“ a „zaindexováno“ se neukazují, protože je ORCA NOTE nemůže ověřit. Přibudou, až je druhá strana bude umět potvrdit.

## Požadavky na druhou stranu

- konektor podle [návodu](CONNECTOR-IMPLEMENTATION-GUIDE.md) a bezpečné uložení klíče klienta
- řízený příjem, aktualizace a vyřazování externích záznamů s původem
- vynucení AI politiky až k jednotlivým AI klientům; dokud není doložené, nesmí se klientovi v `enforceable_ai_policies` zapnout
- vyřazení obsahu po 24 hodinách bez ověřeného přístupu
- později rozhraní, které potvrdí zaindexování
