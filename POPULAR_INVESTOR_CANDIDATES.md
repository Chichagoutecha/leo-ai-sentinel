# Actions et ETF observés chez les Popular Investors eToro

Le rapport classe les cinq Popular Investors actifs ayant le plus de copieurs.
Il relève leurs positions directes, acheteuses et sans levier, ouvertes au
cours des trente derniers jours et toujours visibles. Le catalogue eToro
confirme le symbole et la catégorie de chaque instrument. Le premier critère
de tri est le nombre de profils observés ayant ouvert une position sur le
titre, suivi de la date d'ouverture la plus récente.

Le portefeuille public fournit la date d'ouverture des positions visibles.
Les positions clôturées depuis leur ouverture, les portefeuilles inaccessibles
et les positions retenues par les limites de la source ne peuvent pas figurer
dans le rapport. Un même profil compte une fois par instrument.

Lancer dans un environnement autorisé où `ETORO_API_KEY` et
`ETORO_USER_KEY` sont déjà définies.

```sh
node discover-popular-investor-candidates.js > popular-investor-report.json
node --test test-discover-popular-investor-candidates.js test-trader-observer.js
```

Le rapport fournit la couverture, les profils consultés, les instruments
non résolus et `analysisCandidates`, au format existant
`ANALYSIS_ONLY_CANDIDATES_JSON`. Avant de charger les candidats, relire la
couverture et fusionner les lignes retenues par identifiant eToro et symbole
avec les listes existantes, dont les Smart Portfolios. Conserver une liste
d'achat explicite ainsi que ses catégories actuelles lors d'un chargement
destiné au suivi. Le rapport s'exécute indépendamment de la boucle de trading
et ne change ni la configuration ni le portefeuille.

Sources officielles eToro

- [Classement des investisseurs](https://api-portal.etoro.com/api-reference/rankings/get-paginated-investor-rankings)
- [Portefeuilles visibles](https://api-portal.etoro.com/api-reference/users-info/get-user-live-portfolio)
- [Catalogue des instruments](https://api-portal.etoro.com/api-reference/market-data/search-for-securities-instruments-by-id-or-symbol)
