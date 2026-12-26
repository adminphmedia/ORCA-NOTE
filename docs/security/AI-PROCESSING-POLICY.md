# AI politika

Říká, kterým modelům se smí obsah předat. Je oddělená od pravidla, zda se obsah vůbec smí načíst.

| Hodnota | Význam |
| --- | --- |
| `ai_disabled` | žádný model |
| `local_only` | jen modely na vlastním zařízení (výchozí) |
| `approved_providers` | jen výslovně schválení poskytovatelé |
| `external_allowed` | bez omezení |

Dědí se stejně jako [pravidla předávání](KNOWLEDGE-ACCESS-POLICY.md), platí nejpřísnější hodnota na cestě.

## Kdo ji vynucuje

ORCA NOTE neumí ohlídat, co se s obsahem stane po předání. Proto má každý klient seznam `enforceable_ai_policies`: politiky, které umí **prokazatelně** vynutit. Objekt s jinou politikou nedostane, ani jeho metadata. `external_allowed` nic nevynucuje a seznam nepotřebuje.

Nový klient má seznam prázdný. Správce hodnotu přidá, až si vynucení ověří, například `local_only` teprve tehdy, když znalostní systém doloží, že takový obsah nepošle cloudovému modelu ani přes připojeného AI klienta.

Změna politiky přijde jako událost s `policy` v `changed`. Když po ní klient objekt nesmí mít, dostane `remove`.

Obsah už odeslaný externímu modelu se odebráním přístupu nevrátí.
