# Scan mondial des actions en PAPER

La branche est basée sur `main` au commit `0fa5c5a2b84185e0341074ab3338259bfbf1a961`.
Elle reprend le catalogue, la file par place et le contrôle de taille de
`codex/world-equities-paper` (`41bd963`). Elle reprend le contrôle de fraîcheur
et le seuil de spread de 70 points de base du gestionnaire Shadow
`v10.24.6-dynamic-universe-manager` (`25c1215`).

## Lire le rapport

- `GET /scan` inclut `worldEquities`. La découverte s'effectue avant la décision IA,
  ce qui permet aussi de retourner le rapport si cette décision échoue.
- `GET /world-equity-status` restitue le dernier rapport en mémoire.
  `POST /world-equity-scan` exécute uniquement le cycle mondial en PAPER avec le
  mécanisme d'authentification existant et un corps vide.
- Par place, `discovered` mesure les cotations distinctes lues pendant le cycle,
  `analyzed` les historiques exploitables, `deferred` la file restant à traiter
  et `blocked` les analyses qui ont échoué. Les motifs figurent dans
  `deferredReasons` et `blockedReasons`. `rejectionReasons` compte les lignes
  du catalogue rejetées avant analyse et `paperBlockedReasons` détaille les
  contrôles d'admissibilité de la proposition. Plusieurs motifs PAPER peuvent
  s'appliquer à un seul instrument.
- Le catalogue et la file tournent par place en mémoire, avec des plafonds de
  500 identifiants eToro distincts et de 30 analyses par cycle. Les délais et
  quotas peuvent réduire ces volumes. Les positions détenues restent visibles.
  La file peut inclure des candidats de cycles précédents. `FIRST_SEEN_IN_CATALOG`
  indique quand Sentinel a observé le titre pour la première fois.

## Proposition et vérification

Le catalogue eToro fournit une catégorie générale `Stocks`. Pour proposer
une action ordinaire, le cycle vérifie le symbole exact, l'identifiant eToro,
la place, l'historique et un bid/ask frais. Il peut vérifier le type
`Common Stock` via la référence Twelve Data déjà configurable par
`TWELVE_DATA_API_KEY`, si le symbole et le MIC correspondent exactement.
Une place sans correspondance de référence garde son statut de découverte
eToro et le candidat reste bloqué par `ORDINARY_SHARE_UNVERIFIED`.

`PAPER_REVIEW_REQUIRED` présente une idée PAPER et les contrôles encore ouverts.
`PAPER_ELIGIBLE` inclut une taille simulée seulement si l'ensemble des pièces est
disponible, dont le LONG sous-jacent x1 rattaché au bon portefeuille agent,
l'unité de prix, les coûts, le cash et les limites d'exposition. Le contrat
d'éligibilité eToro consulté ne renvoie pas d'ID de portefeuille agent. Le
registre peut donc renseigner une proposition de revue mais ne prouve pas cette
liaison sur le compte. Le cycle n'enregistre aucun ordre virtuel.

`node --test test-world-equity-universe.js` teste le vrai `GET /scan` en PAPER
avec des réponses simulées et vérifie chaque appel eToro. Le seul POST eToro
utilisé est `/api/v2/trading/info/eligibility`, qui consulte les règles de
l'instrument. Un second rejeu fournit toutes les pièces synthétiques pour
`PAPERTEST.L`, absent des deux listes, et aboutit à une proposition de 10 USD.
Le test de charge synthétique atteint 500 découvertes et 30 analyses sur trois
places. Aucune mesure authentifiée du catalogue ou du compte Render n'a été
faite depuis cet environnement.

Contrats fournisseurs pour le [catalogue](https://api-portal.etoro.com/api-reference/market-data/search-for-instruments),
[les cours](https://api-portal.etoro.com/api-reference/market-data/get-instrument-market-rates),
[l'éligibilité](https://api-portal.etoro.com/api-reference/trading--real/check-instrument-trading-eligibility)
et [la référence actions](https://support.twelvedata.com/en/articles/5620513-how-to-find-all-available-symbols-at-twelve-data).
