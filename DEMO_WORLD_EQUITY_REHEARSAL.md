# Recette d’exécution eToro DEMO

La commande `npm run demo:rehearsal` utilise le catalogue mondial Sentinel. Elle se lance manuellement dans un environnement de test dédié. Chaque journal couvre un seul achat, suivi au plus d’une clôture totale.

## Configuration du service de test

| Variable | Valeur |
| --- | --- |
| `TRADING_MODE`, `ETORO_ACCOUNT_ENV` | `DEMO` |
| `ETORO_EXPECTED_DEMO_ACCOUNT_ID`, `ETORO_EXPECTED_DEMO_PORTFOLIO_ID` | Identifiants du compte et du portefeuille cible |
| `ETORO_DEMO_OAUTH_RESPONSE_FILE` | Fichier secret contenant la réponse OAuth eToro et son champ `scope` |
| `ETORO_DEMO_API_KEY`, `ETORO_DEMO_USER_KEY` | Alternative pour le préflight en lecture |
| `TWELVE_DATA_API_KEY` | Référentiel de l’action, de la place et du taux de conversion |
| `DEMO_REHEARSAL_JOURNAL_DIR` | Répertoire existant et privé sur le volume persistant du service de test |
| `DEMO_REHEARSAL_ARMED` | `true` pour autoriser les commandes manuelles d’achat et de clôture |

Le préflight vérifie les identifiants dans la réponse authentifiée de `GET /api/v1/trading/info/demo/pnl`. Si eToro omet ces champs dans la réponse du portefeuille, la recette s’arrête. L’envoi exige le scope `etoro-public:demo:write` ou `etoro-public:trade.demo:write` dans la réponse OAuth délivrée par eToro. La lecture effective est vérifiée par le préflight.

Le processus de test utilise le même répertoire de journal entre ses relances et le partage avec tous les déclenchements de la recette. Une nouvelle recette utilise un journal neuf après rapprochement de la précédente. Le stockage doit supporter les liens physiques atomiques et la synchronisation du répertoire.

## Commandes

1. `npm run demo:rehearsal -- preflight` vérifie le compte, le portefeuille, le relevé et le grant d’écriture disponible.
2. `npm run demo:rehearsal -- plan` découvre des actions hors des deux listes et vérifie leur cotation, leur éligibilité DEMO et les coûts estimés. Transmettre la proposition horodatée à l’opérateur pour validation de l’achat.
3. `npm run demo:rehearsal -- buy <confirmation>` soumet l’achat approuvé après une nouvelle lecture du portefeuille et une nouvelle vérification de la cotation.
4. `npm run demo:rehearsal -- reconcile` reprend la preuve d’une intention déjà enregistrée. Après confirmation de l’achat, transmettre à l’opérateur la position exacte et les unités pour validation de sa clôture totale.
5. `npm run demo:rehearsal -- close <closeConfirmation>` soumet la clôture totale approuvée. Relancer `reconcile` jusqu’à la preuve de clôture ou jusqu’à l’identification d’un état qui exige une vérification eToro.

Le budget est de 10 USD d’exposition engagée et d’un ordre d’entrée de 10 USD maximum, au levier 1. Le préflight d’achat inclut tous les ordres d’ouverture en attente dans l’exposition et bloque l’achat en présence de positions ou d’ordres. Le prix converti en USD doit concorder avec les données eToro. Pour une cotation GBX, la conversion applique d’abord le facteur 1/100 vers GBP. L’achat est libellé en USD avec précision au centime. La validation distingue les unités fractionnables et entières et rapproche les quantités exactes renvoyées par le courtier.

## Journal de preuve

| Étape | Fichiers dans le journal | Vérification |
| --- | --- | --- |
| Achat | `buy.json`, `buy-response.json`, `buy-proof.json` | Relevé avant, intention durable, accusé HTTP, ordre rempli avec un seul `positionId`, quantité exacte dans le relevé après |
| Clôture | `close.json`, `close-response.json`, `close-proof.json` | Relevé avant, clôture complète du `positionId`, ordre rempli et quantité intégrale clôturée, absence de la position dans le relevé après |

Après un timeout ou un HTTP 2xx sans effet, la reprise interroge la référence d’origine sans renvoyer l’ordre. Si une réponse de clôture manque, elle essaie de retrouver l’ordre exact par référence et exige ensuite son détail de clôture. Un résultat absent ou ambigu reste à réconcilier.

Documentation eToro

- [Scopes OAuth et authentification](https://api-portal.etoro.com/core/getting-started/sso-oauth)
- [Achat DEMO](https://api-portal.etoro.com/api-reference/trading--demo/create-an-order)
- [Clôture DEMO](https://api-portal.etoro.com/api-reference/trading--demo/close-demo-position-by-units)
- [Rapprochement par référence](https://api-portal.etoro.com/api-reference/trading--demo/get-order-information-and-position-details)
