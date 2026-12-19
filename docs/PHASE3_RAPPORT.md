# Phase 3 — Rapport : autres mutations hors-ligne

Date : 05/12/2026. Contrainte Eod : quand le wifi est allumé, tout marche
comme avant, en direct — la file ne s'enclenche que si l'envoi échoue.

## Ce qui a changé (nouveaux fichiers seulement, rien d'existant modifié)

| Fichier | Contenu |
|---|---|
| `lib/offline/mutation-send.js` | `sendMutationOp(sb, entry)` — même contrat que `sendPosOrderOp` (`{ok, status: 200\|400\|401\|500}`), timeout 10 s. Route 12 kinds. Refuse `pay_whole` et tout le stock sans rien appeler. `registerMutationHandlers(registerOpHandler, sb)` pour le dispatch (Phase 1). |
| `lib/offline/overlay-mutations.js` | Fonctions pures : une par kind + `applyMutationOverlay(orders, expenses, menu, entries)`. Règle d'or : ne lit QUE la file, affectations absolues, ajouts optimistes en `local-<client_ref>` dédupliqués. |
| `supabase/36_mutations_hors_ligne_client_ref.sql` | **Seul SQL nécessaire** : `client_ref uuid` + index unique sur `expenses` et `menu_items`. Aucune fonction touchée, aucune donnée modifiée. |
| `tests/offline-mutations.test.mjs` | 14 tests, verts (`node --experimental-detect-module --test`). |
| `docs/PHASE3_BRANCHEMENT_POSPROVIDER.md` | Spec de branchement PosProvider, blocs `old_text`/`new_text` exacts (vérifiés sur le fichier actuel, Phases 1+2 incluses). |

Vérifié : `node --check` sur les 3 fichiers JS ; 14/14 tests verts ;
suite `offline-pos` toujours verte (9/9) ; `git status` : aucun fichier
existant modifié par cette phase (les modifications visibles de
`PosProvider.js` / `outbox-generic.js` / `dispatch.js` sont celles des
Phases 1 et 2, déjà dans l'arbre).

## Par kind : file oui/non + pourquoi

| Kind | File | Pourquoi c'est sûr (rejeu après réponse perdue) |
|---|---|---|
| `status` | ✅ oui | Valeur absolue (`staff_set_status`). |
| `item_qty` | ✅ oui | Quantité absolue, 0 = ligne retirée ; sous-total recalculé via `tot()` (Emporté 60 MRU). |
| `cancel_order` | ✅ oui | `staff_delete_order` (no-op si déjà supprimée) + repli `staff_cancel_order` (comme `removeOrder` en ligne). |
| `close_order` | ✅ oui | `staff_close_order` : `closed_at` déjà posé → 0 ligne, pas d'erreur. |
| `move_order` | ✅ oui | `staff_move_order` : déjà sur la table cible → no-op. Conflit (table occupée entre-temps) → 400, entrée retirée. |
| `reassign_order` | ✅ oui | Affectation absolue (`staff_reassign_order`). Serveuse désactivée → 400. |
| `set_note` | ✅ oui | Valeur absolue (`staff_set_order_note`). |
| `expense` | ✅ oui | Insert par **upsert sur `client_ref` unique (SQL 36)** : le renvoi retrouve la dépense, pas de doublon. |
| `expense_delete` | ✅ oui | Delete par id (no-op si déjà parti). |
| `dish_save` | ✅ oui | Update par id = absolu ; insert = upsert `client_ref` (SQL 36). **Photo** : jamais uploadée hors-ligne — mise en file avec `needsPhoto` + data URL, upload à la synchro (sans recompression, voir spec §6.8). Sans data URL : gardé en file (500), rien créé. |
| `dish_toggle` | ✅ oui | Valeur absolue (`is_available`). |
| `dish_delete` | ✅ oui | Delete par id. |
| `pay_whole` | ❌ **non, et non implémenté** | **`api.pay` est du code mort — vérifié 05/12** : aucun appelant. Ni Lia (`pay_table`/`pay_items` → `payItems`, `lib/lia-ai.js`), ni l'UI (`PayDialog`, `QuickPayDialog`, `FloorPlan3D` → `payItems`). L'implémenter créerait un chemin de paiement non testé. Les paiements par produit sont la Phase 2 (kind `payment`). `sendMutationOp` le refuse (`refused: true`, 500 gardé). Recommandé : retirer `'pay_whole'` de `KINDS`. |
| `stock_move` (+ `stock_in/out/use/count`, `deduct_recipe`) | ❌ **non — reste en ligne** | **Non idempotents, tous** : `staff_stock_move`, `staff_kitchen_use` et `staff_stock_count` insèrent UNE LIGNE DE MOUVEMENT (delta) à chaque appel — un rejeu doublerait le mouvement ; `staff_stock_count` recalcule son delta sur le stock du moment — un rejeu après un autre mouvement annulerait ce mouvement ; `staff_deduct_recipe` déduit TOUTES les lignes de la commande à chaque appel — un rejeu doublerait la déduction (c'est déjà pour ça que `pos-send.js` ne l'appelle qu'au premier envoi). Sources vérifiées : `lib/api/stock.js` (`stockIn`/`stockOut` → `staff_stock_move`, `stockUse` → `staff_kitchen_use`, `stockCount` → `staff_stock_count`), `lib/api/pilier78.js` (`deductRecipe`), SQL 6 et 26. `sendMutationOp` refuse ces kinds sans rien appeler (test dédié). **Ne jamais les mettre en file.** |
| `order` (`addItems`) | — (déjà couvert) | Vérifié : `addItems` passe par `sendOfflineOrder` (kind `order`, type `add`). Non dupliqué ; `sendMutationOp` rejette kind `order` en 400 (test frontière). |
| `saveLayout`, `addTable`, `renameTable`, `deleteTable`, `saveCategoryIcon` | ❌ non — restent en ligne | Admin/gérant seulement, rares, hors `KINDS` Phase 1. RPC + repli direct non rejouables tels quels (ex. `renameTable` par ancien code). Phase dédiée si Eod les veut un jour. |
| `purge`, `wipeHistory` | ❌ non — jamais | Destructeurs, admin seulement. Jamais en file. |

Erreurs : session/JWT → 401 gardé ; validation → 400 retiré ;
autorisation (« Non autorisé », RLS admin-only sur `expenses` /
`menu_items`) → 500 gardé (partira quand un profil autorisé reprendra
l'appareil — même philosophie que les commandes du 04/12). Jamais de
suppression d'une vraie donnée sur échec.

## Comment vérifier (coordinateur)

1. **SQL 36** : l'appliquer UNE fois dans le SQL Editor Supabase
   (idempotent, `IF NOT EXISTS`). **Avant** le déploiement : sans
   l'index unique, les upserts `client_ref` échouent et les dépenses /
   nouveaux plats restent en file (500, visibles, sans perte).
2. **Branchement** : appliquer `docs/PHASE3_BRANCHEMENT_POSPROVIDER.md`
   (blocs 1 à 7, dans l'ordre), `node --check` / `next build`.
3. **Tests Node** : `node --experimental-detect-module --test
   tests/offline-mutations.test.mjs` → 14/14. Ils passent déjà sans le
   branchement (modules seuls) ; ils utilisent le vrai `enqueueGeneric`
   (les `KINDS` Phase 1 sont déjà étendus dans l'arbre).
4. **Test navigateur (test Obscura, par le coordinateur)** :
   - DevTools offline : changer un statut (KDS), annuler 1 unité
     (Liste paiement), ajouter une dépense (Stats), désactiver un plat
     (Menu) → toasts « Hors-ligne : … gardé », effets visibles aussitôt
     (overlay), puis retour online → synchro seule, effets identiques,
     file vide, aucun doublon (dépenses / plats : compter les lignes).
   - Réponse perdue : wifi lent + dépense → une seule ligne en base.
   - En ligne : vérifier qu'aucun toast « Hors-ligne » n'apparaît et
     que les RPC/toasts sont identiques à avant (contrainte Eod).
   - Stock : couper le wifi, faire une entrée de stock → doit rester
     en ligne (erreur réseau affichée, RIEN en file, rien de rejoué au
     retour — vérifier que le stock n'a pas bougé deux fois).
   - Plat avec photo hors-ligne : créer un plat avec photo sans réseau
     → gardé, puis online → photo uploadée, plat visible avec sa photo.
5. **Primax / service réel** : comme pour les commandes du 04/12 —
   tester avec l'état accumulé (commande ouverte la veille, etc.), pas
   seulement sur une table libre.

## Ce qui reste (hors de cette phase)

- **Branchement PosProvider** (spec fournie, à appliquer par le
  coordinateur) + **SQL 36** (à appliquer, voir §1) + **déploiement**.
- **Section « Mutations en attente »** dans `OrdersTab` (recommandée,
  non bloquante) : calquée sur `PendingPaymentsSection` ; `pendingMutations`
  est déjà exposé par la spec et `abandonPending` marche pour tout
  `client_ref`. Sans elle, une mutation bloquée (401) n'est visible que
  via le badge `pendingCount`.
- **Cas limites documentés dans la spec** : plat/dépense `local-…`
  modifié avant synchro (refus explicite, suppression = retrait de
  file) ; commande d'un plat créé hors-ligne avant synchro (400
  « Produit introuvable ») ; conflit `move_order` (400).
- **Stock** : si Eod veut le stock hors-ligne un jour, il faudra de
  l'idempotence côté serveur (ex. `client_ref` sur `stock_movements` +
  déduplication dans `staff_stock_move` / `staff_kitchen_use` /
  `staff_stock_count`, et un `deduct_recipe` rejouable) — **ne pas**
  bricoler un rejeu côté client, les deltas doubleraient.
