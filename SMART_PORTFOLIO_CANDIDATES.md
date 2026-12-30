# Instruments relevés dans les Smart Portfolios

Le relevé du 30 décembre 2026 contient les 18 ETF de Core-Equity, 16 actions
supplémentaires de BigTech, 19 actions minières de GoldWorldWide et son ETC
WisdomTree Core Physical Gold (WGLD.L). Les tickers viennent des pages
Portefeuille eToro et sont conservés avec leur suffixe de cotation. WGLD.L
figure dans le rapport, hors export ETF et actions.

Le script s'exécute dans un environnement autorisé où `ETORO_API_KEY` et
`ETORO_USER_KEY` sont déjà définies. Il ne faut ni exporter des secrets de
production ni les saisir en argument.

```sh
node resolve-smart-portfolio-candidates.js > smart-portfolio-report.json
node --test test-resolve-smart-portfolio-candidates.js
```

Le script consulte uniquement la [recherche de marché officielle
eToro](https://api-portal.etoro.com/core/guides/get-instrument-id). Il impose une
correspondance exacte du symbole, écarte les identifiants ambigus et s'arrête sur
un refus d'accès ou une limite du fournisseur. Les détails d'éligibilité du
compte, le minimum exécutable et l'autorisation d'achat restent à vérifier.
Un statut de sortie non nul indique un rapport incomplet ou des vérifications
manquantes. Le script ne modifie aucun réglage et ne lance aucun scan de trading.

Le champ `analysisCandidates` fournit les entrées à examiner pour
`ANALYSIS_ONLY_CANDIDATES_JSON`. Avant tout chargement, comparer leurs identifiants
au registre en place et exclure les doublons; préserver les candidats existants.
Vérifier sur la branche cible que ces entrées restent hors du flux d'achat.
La configuration d'achat réel et le déploiement ne font pas partie du script.
