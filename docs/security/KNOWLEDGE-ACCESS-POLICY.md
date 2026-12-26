# Pravidla předávání do znalostního systému

| Režim | Význam |
| --- | --- |
| `private` | nic, ani informace, že objekt existuje |
| `metadata_only` | název, štítky, časy a zařazení, ne obsah |
| `manual_approval` | až po schválení konkrétní verze |
| `automatic` | podle nastavení samo |

## Dědění

Pravidlo má prostor, zápisník i každý objekt; soubor navíc podléhá poznámce, ke které patří. **Platí vždy to nejpřísnější na celé cestě.** Objekt tedy může pravidlo zpřísnit, ale nikdy uvolnit. Bez vlastního nastavení se dědí. Nový prostor je `private`.

`manual_approval` kdekoli na cestě znamená schvalování i tam, kde je níž `automatic`.

Výsledné pravidlo vrací rozhraní u každého objektu v `effective_knowledge_policy`.

## Schválení

Platí jen pro verzi obsahu, kterou člověk viděl. Po úpravě textu nebo názvu se čeká na nové. Klient, který měl starší verzi, dostane událost `stale`.

Schvalovat a měnit pravidla smí vlastník a správce prostoru. Kdo má objekt jen sdílený k úpravám, pravidla nezmění.

## Vynucení

Rozhoduje jediná databázová funkce `integration_level`, kterou používají seznamy, dotazy podle ID, snímek, změny i webhooky. Znalost ID ničemu nepomůže: nepovolený objekt odpovídá stejně jako neexistující.

Štítky předaného objektu se předávají jako názvy. Název štítku proto nemá obsahovat nic důvěrného.
