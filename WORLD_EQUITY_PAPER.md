# Univers mondial et contrôle PAPER

Base examinée le 10 décembre 2026 à partir de `main` (`0fa5c5a`). Le registre
`etoro-instrument-eligibility.js` interprète une configuration technique
eToro et la met en cache. La politique de trading exige une liste explicite
pour DEMO et LIVE. Le dimensionnement ordinaire renvoie
`NO_ALLOCATION_TARGET` en l’absence de cible. Le lot PAPER calcule la taille
d’une proposition au minimum compatible avec les incréments vérifiés, dans
la marge la plus basse des contraintes existantes.

## Collecte et rapport

- Le cycle découvre les places et le type actions auprès d’eToro, puis contrôle
  l’identité, la place et le statut des lignes renvoyées. Au plus 500 identifiants
  distincts sont collectés par cycle et 30 historiques sont examinés. Les pages
  et la file d’analyse tournent par place. La file, le catalogue et le rapport
  sont en mémoire et repartent d’une référence vierge au redémarrage.
- Les compteurs par place indiquent les cotations distinctes lues pendant le
  cycle, les historiques exploitables, le nombre de candidats encore en attente
  et les analyses bloquées. Le nombre en attente peut inclure des cycles
  précédents. Le rapport indique les places non visitées ou inaccessibles, ainsi
  que les lignes dont les champs contredisent la requête.
- Les nouvelles entrées sont datées `FIRST_SEEN_IN_CATALOG` après le premier
  cycle. Cette date mesure la première observation de Sentinel. Une cotation
  en bourse peut être bien antérieure. Le catalogue ne fournit pas de date
  d’admission.
- Les positions détenues et leur suivi habituel restent visibles. Les titres
  détenus détectés hors liste passent en priorité dans la file de leur place.
  Un lot tournant de cinq positions de place inconnue au plus peut être analysé
  par identifiant de portefeuille. Les ETF connus sont dans leur propre section.
- En PAPER, une action candidate hors des listes existantes passe une recherche
  par symbole exact, puis une lecture de prix et d’éligibilité. Les réponses du
  registre d’éligibilité restent informatives. Chaque preuve porte son statut,
  sa source lorsque disponible et son motif de blocage. Aucun enregistrement
  d’achat dans le portefeuille virtuel n’est créé par ce contrôle.
- `GET /world-equity-status` restitue le dernier rapport en mémoire.
  `POST /world-equity-scan` exécute uniquement ce cycle en PAPER avec le
  mécanisme d’authentification existant et un corps vide. Le scan ordinaire
  publie aussi son rapport sous `worldEquities`. La limite locale réserve
  une partie du quota eToro aux autres appels. Le cycle respecte les
  indications de quota de la réponse et la limite locale de temps.

## Relevé public et test du portefeuille

Les symboles ci-dessous sont absents de la `WATCHLIST` versionnée. La liste
d’achat résolue est une intersection avec cette watchlist, après d’éventuels
ajouts par configuration. La configuration de l’instance Render n’a pas été
utilisée pour vérifier les listes effectives. Les pages publiques établissent
la cotation et l’unité affichée. Elles ne fournissent pas l’identité numérique
du compte agent ni une cotation API fraîche à utiliser pour une taille.

| Titre | Cotation et action | Unité du prix public | Achat en PAPER |
| --- | --- | --- | --- |
| LSEG.L | [eToro](https://www.etoro.com/markets/lseg.l) et [LSE, action ordinaire GB00B0SWJX34](https://www.londonstockexchange.com/en/quote/equity/LSEG/london-stock-exchange-group-plc) | GBX. À la clôture du 9 décembre, 10 615 GBX représentent 106,15 GBP avant FX. | ID eToro issu de l’API et preuves du compte indisponibles. |
| AI.PA | [eToro](https://www.etoro.com/fr/markets/ai.pa) et [Euronext Paris, FR0000120073](https://live.euronext.com/en/product/equities/FR0000120073-XPAR/market-information) | EUR | ID eToro issu de l’API et preuves du compte indisponibles. |
| 0700.HK | [eToro](https://www.etoro.com/markets/0700.hk) et [déclaration HKEX](https://www.hkexnews.hk/listedco/listconews/sehk/2026/0407/2026040700251.pdf) | HKD | ID eToro issu de l’API et preuves du compte indisponibles. |

Pour ces trois symboles, la lecture publique ne prouve ni le LONG sur le
sous-jacent à x1 pour le portefeuille agent, ni un bid/ask API frais, ni le
minimum, les incréments, les coûts, le cash ou l’exposition de ce portefeuille.
Le workspace de vérification ne disposait pas de la paire de clés. La requête
anonyme sur le catalogue a reçu HTTP 401. Le contrat documenté d’éligibilité
ne renvoie pas d’ID de portefeuille agent permettant de lier le résultat
au portefeuille. Les coûts, la précision, la devise et l’unité réelles du flux
restent des preuves à fournir et la couverture d’exposition dépend des
positions, des compositions accessibles et de la taxonomie.

## Rejeu synthétique

`node --test test-world-equity-universe.js` valide les limites, la rotation,
l’identité, la séparation ETF et l’isolation des ordres. Pour `PAPERTEST.L`,
les données générées démontrent la chaîne identité → action ordinaire →
portefeuille agent → LONG sous-jacent x1 → ask de 800 GBX et FX de 1,25 →
minimum broker de 5 USD et minimum de politique de 10 USD → incréments de
0,01 USD et 0,001 unité → coûts de 0,50 USD → cash de 25 USD et réserve de
5 USD → exposition disponible. Taille simulée **10 USD**, soit une unité.
Avec 13 USD de cash, le minimum reste **10 USD** et la capacité tombe à
**7,50 USD**, le cash agent après réserve et coûts étant la contrainte.

Sources de contrat eToro pour le
[catalogue](https://api-portal.etoro.com/api-reference/market-data/search-for-instruments),
[les cours](https://api-portal.etoro.com/api-reference/market-data/get-instrument-market-rates)
et [l’éligibilité](https://api-portal.etoro.com/api-reference/trading--real/check-instrument-trading-eligibility).
