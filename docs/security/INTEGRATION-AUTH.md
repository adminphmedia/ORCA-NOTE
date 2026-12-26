# Přihlášení integračních klientů

- Klient je samostatná identita, ne uživatel. Heslo ani token člověka či telefonu na integračním rozhraní neplatí a naopak.
- Používá se OAuth 2.0 Client Credentials: `client_id` a `client_secret` se vymění za token na 1 hodinu.
- Klíč se ukáže jednou při založení. Server si ukládá jen otisk.

| Oprávnění | Umožní |
| --- | --- |
| `integration:read` | základní údaje o serveru |
| `workspaces:read`, `notebooks:read`, `notes:read`, `documents:read`, `projects:read`, `tasks:read`, `contacts:read`, `assets:read`, `meetings:read`, `transcripts:read`, `tags:read` | čtení daného typu |
| `changes:read` | snímek a změny |
| `documents:download` | originály souborů; výchozí klient ho nemá a prostor to musí povolit zvlášť |

Oprávnění k zápisu neexistuje.

## Odebrání

| Krok | Účinek |
| --- | --- |
| Vypnout integraci nebo klienta | okamžitě, i pro vydané tokeny |
| Zúžit oprávnění | okamžitě, i pro vydané tokeny |
| Vyměnit klíč | starý klíč i tokeny hned přestanou platit |
| Odebrat klienta | natrvalo, webhooky se vypnou, historie zůstane |
| Zrušit souhlas prostoru | objekty se klientovi ohlásí k vyřazení |

Vypnutý nebo odebraný klient se už nedozví, co má vyřadit, protože nemá přístup. Proto platí 24hodinová lhůta na jeho straně. Pro řízené odebrání nejdřív zruš souhlasy, počkej na načtení změn a teprve potom klienta odeber.

## Dohled

Každé čtení je v auditu a v historii klienta je, které objekty, ve které verzi a v jaké podobě načetl. Neúspěšná přihlášení se zaznamenávají a po 10 pokusech za 15 minut se adresa dočasně odmítne.
