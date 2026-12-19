# Phase 3 — Spec de branchement PosProvider (autres mutations hors-ligne)

> **À appliquer par le coordinateur. Ne modifie AUCUN autre fichier.**
> Fichiers Phase 3 déjà livrés (ne pas réécrire) :
> `lib/offline/mutation-send.js`, `lib/offline/overlay-mutations.js`,
> `supabase/36_mutations_hors_ligne_client_ref.sql`,
> `tests/offline-mutations.test.mjs` (14 tests, verts).
>
> **État du fichier au moment d'écrire cette spec** : `PosProvider.js`
> contient DÉJÀ les branchements Phases 1 (paiements : `dispatchSend`,
> `applyPaymentOverlays`, `pendingPayments`, `abandonPending`) et 2
> (cache). Les blocs `old_text` ci-dessous sont copiés sur CET état
> (vérifié par lecture le 05/12) — si le fichier a encore bougé, reprendre
> l'`old_text` sur le fichier réel avant d'appliquer.
>
> **Déjà en place, ne pas refaire** : `lib/offline/dispatch.js`
> (`registerOpHandler(kind, fn)` + `sendOfflineOp(sb, entry)`),
> `KINDS` étendu dans `outbox-generic.js` (contient les 12 kinds Phase 3
> + `pay_whole` + `stock_move`), `sendOfflineOp = dispatch` dans
> PosProvider, file + auto-synchro + `retryPending` génériques.

## Principe (contrainte Eod, 05/12, absolue)

En ligne, **rien ne change** : chaque mutation part en direct comme
aujourd'hui (même RPC, mêmes toasts), aucun délai ajouté. La file ne
s'enclenche QUE si l'envoi échoue réseau (`Failed to fetch…`,
`navigator.onLine === false`, délai dépassé) :

```
essai direct (comme act aujourd'hui)
  ├─ succès            → toast actuel, load(), terminé
  ├─ erreur renvoyée   → toast actuel, PAS de file
  │   (validation / droits : le renvoi échouerait pareil)
  ├─ exception session → toast actuel (« Session expirée… »), PAS de file
  │   (JWT / 401 : l'utilisateur doit se reconnecter et réessayer)
  └─ exception réseau  → enqueueGeneric + overlay + toast
      « Hors-ligne : <libellé> gardé, il partira seul dès que le réseau revient. »
```

Différence assumée avec `payItems` (Phase 2, qui enfile AVANT
l'envoi) : ici l'essai direct passe d'abord, comme le demande la
mission Phase 3. C'est sûr parce que **chaque rejeu est idempotent**
(valeurs absolues, deletes par id, upserts `client_ref` SQL 36) : si
l'envoi direct a réussi mais que la réponse s'est perdue, la mutation
est mise en file ET rejouée sans double effet.

## Bloc 1 — Imports

`old_text` :
```js
import { buildLocalTicket, resolveTicketStaff } from '@/lib/offline/pos-send'
import { sendOfflineOp as dispatchSend } from '@/lib/offline/dispatch'
import { applyPaymentOverlays } from '@/lib/offline/overlay'
```

`new_text` :
```js
import { buildLocalTicket, resolveTicketStaff } from '@/lib/offline/pos-send'
import { registerOpHandler, sendOfflineOp as dispatchSend } from '@/lib/offline/dispatch'
import { applyPaymentOverlays } from '@/lib/offline/overlay'
import { MUTATION_KINDS, registerMutationHandlers } from '@/lib/offline/mutation-send'
import { applyMutationOverlay } from '@/lib/offline/overlay-mutations'
```

## Bloc 2 — État `pendingMutations` (séparation de la file, comme `pendingPayments`)

`old_text` :
```js
  const [pendingOrders, setPendingOrders] = useState([])
  const [pendingPayments, setPendingPayments] = useState([])
  const refreshPending = useCallback(async () => {
    try {
      const all = await listGeneric()
      setPendingOrders(all.filter(e => e.kind === 'order'))
      setPendingPayments(all.filter(e => e.kind === 'payment'))
    } catch {
      setPendingOrders([])
      setPendingPayments([])
    }
  }, [])
```

`new_text` :
```js
  const [pendingOrders, setPendingOrders] = useState([])
  const [pendingPayments, setPendingPayments] = useState([])
  // Mutations hors-ligne en attente (Phase 3) : les 12 kinds de
  // MUTATION_KINDS (statut, quantité, annulation, dépense, plat…).
  // 'pay_whole' et 'stock_move' ne sont JAMAIS en file (voir rapport).
  const [pendingMutations, setPendingMutations] = useState([])
  const refreshPending = useCallback(async () => {
    try {
      const all = await listGeneric()
      setPendingOrders(all.filter(e => e.kind === 'order'))
      setPendingPayments(all.filter(e => e.kind === 'payment'))
      setPendingMutations(all.filter(e => MUTATION_KINDS.includes(e.kind)))
    } catch {
      setPendingOrders([])
      setPendingPayments([])
      setPendingMutations([])
    }
  }, [])
```

## Bloc 3 — Enregistrement des handlers auprès du dispatch

À insérer juste après la définition de `sendOfflineOp` (le dispatch
route déjà `order` et `payment` ; ceci ajoute les 12 kinds Phase 3).

`old_text` :
```js
  const sendOfflineOp = useCallback(entry => dispatchSend(sb, entry), [sb])

  // Synchro auto de la file : au démarrage, toutes les 30 s et au
```

`new_text` :
```js
  const sendOfflineOp = useCallback(entry => dispatchSend(sb, entry), [sb])

  // Handlers des autres mutations (Phase 3) : le dispatch route chaque
  // kind vers sendMutationOp (lib/offline/mutation-send.js). Sans ça,
  // dispatch renverrait 400 « kind sans envoyeur » et la file
  // supprimerait les mutations au lieu de les envoyer.
  useEffect(() => {
    if (!sb) return
    registerMutationHandlers(registerOpHandler, sb)
  }, [sb])

  // Synchro auto de la file : au démarrage, toutes les 30 s et au
```

## Bloc 4 — Helper `actQueued` (le cœur du branchement)

À insérer juste AVANT le commentaire `/* ---------------- commandes
hors-ligne (Eod, 04/12) ----------------` (donc juste après la fin du
`useCallback` de `act`). `act` reste inchangé et reste utilisé par
`pay`, `payItems`, `purge`, `wipeHistory`, `saveCategoryIcon`.

`old_text` :
```js
  /* ---------------- commandes hors-ligne (Eod, 04/12) ----------------
```

`new_text` :
```js
  /** Libellé court par kind, pour le toast « Hors-ligne : … gardé ». */
  const QUEUE_LABEL = {
    status: 'Statut', item_qty: 'Quantité', cancel_order: 'Annulation',
    close_order: 'Clôture', move_order: 'Déplacement',
    reassign_order: 'Changement de serveuse', set_note: 'Description',
    expense: 'Dépense', expense_delete: 'Suppression de la dépense',
    dish_save: 'Plat', dish_toggle: 'Disponibilité du plat',
    dish_delete: 'Suppression du plat'
  }

  /** Variante de act() avec file hors-ligne (Phase 3).
   *  En ligne : EXACTEMENT comme act (même appel direct, mêmes toasts,
   *  même load()). En échec réseau seulement : la mutation est mise en
   *  file générique (enqueueGeneric) et l'overlay l'affiche comme
   *  appliquée (composition dans `api`, bloc 5) jusqu'à la synchro.
   *  `payload.needsPhoto` (plat avec photo non envoyée) : pas d'essai
   *  direct — la mutation ne peut partir qu'avec sa photo, l'upload se
   *  fera à la synchro (sendMutationOp).
   *  Retour : true = envoyée OU gardée en file (prise en compte),
   *  false = refusée / session morte (toast affiché, rien en file).
   *  Une erreur renvoyée par la base (validation / droits) ne met
   *  JAMAIS en file : le renvoi échouerait pareil. */
  const actQueued = useCallback(async (label, kind, payload, fn) => {
    if (!sb) return false
    if (!payload?.needsPhoto) {
      try {
        const { error: err } = (await fn()) || {}
        if (err) {
          toast(friendlyError(err.message), 'error')
          return false
        }
        try {
          await Promise.race([load(), new Promise(r => setTimeout(r, 4000))])
        } catch {
          // Écriture réussie mais rechargement raté : l'actualisation
          // auto remettra l'écran à jour (comme act).
        }
        if (label) toast(label)
        return true
      } catch (e) {
        const msg = e?.message || ''
        const network =
          (typeof navigator !== 'undefined' && navigator.onLine === false) ||
          /failed to fetch|networkerror|network request failed|délai dépassé/i.test(msg)
        if (!network) {
          // Session morte ou autre : toast actuel, pas de file.
          const sessionMsg = friendlyError(msg || e?.statusText || '')
          toast(
            navigator.onLine === false
              ? 'Pas de connexion internet : vérifiez le Wi-Fi, puis réessayez.'
              : sessionMsg && sessionMsg.startsWith('Session expirée')
                ? sessionMsg
                : 'La demande n’a pas abouti : vérifiez dans la liste si elle est passée, puis réessayez si besoin.',
            'error'
          )
          return false
        }
        // Échec réseau : on tombe dans la file ci-dessous.
      }
    }
    try {
      await enqueueGeneric({ kind, client_ref: newClientRef(), payload })
      await refreshPending()
      toast('Hors-ligne : ' + (QUEUE_LABEL[kind] || 'Modification') + ' gardé, il partira seul dès que le réseau revient.')
      return true
    } catch {
      toast('Pas de connexion internet : vérifiez le Wi-Fi, puis réessayez.', 'error')
      return false
    }
  }, [sb, load, refreshPending])

  /* ---------------- commandes hors-ligne (Eod, 04/12) ----------------
```

> Note : `QUEUE_LABEL` est défini dans le corps du composant (comme
> `friendlyError`) pour rester à côté de `actQueued`. Le placer au
> niveau module est équivalent — ne pas le dupliquer aux deux endroits.

## Bloc 5 — Composition des overlays dans `api`

L'overlay ne fait QUE composer : les données affichées = base +
overlay paiements (Phase 1, déjà là) + overlay mutations (Phase 3).
Pas de `setOrders`/`setMenu`/`setExpenses` dans les actions : l'overlay
se recalcule à chaque rendu depuis `pendingMutations`, et disparaît
tout seul quand l'entrée part (règle d'or : l'overlay ne lit QUE la
file — pas de double comptage après synchro).

`old_text` :
```js
      orders: orders.map(o => applyPaymentOverlays(o, pendingPayments)),
      menu,
      categories,
      expenses,
```

`new_text` :
```js
      // Données affichées = base + overlay paiements (Phase 1) + overlay
      // mutations (Phase 3). Les deux overlays ne lisent QUE la file :
      // une fois l'entrée envoyée elle disparaît de la file et la base
      // reprend la main — pas de double comptage.
      ...applyMutationOverlay(
        orders.map(o => applyPaymentOverlays(o, pendingPayments)),
        expenses,
        menu,
        pendingMutations
      ),
      categories,
```

`old_text` (exposition + compteur, dans le même `api`) :
```js
      // Paiements hors-ligne en attente d'envoi (Eod, 05/12, phase 1).
      pendingPayments,
      pendingPaymentsCount: pendingPayments.length,
      pendingCount: pendingOrders.length + pendingPayments.length,
```

`new_text` :
```js
      // Paiements hors-ligne en attente d'envoi (Eod, 05/12, phase 1).
      pendingPayments,
      pendingPaymentsCount: pendingPayments.length,
      // Mutations hors-ligne en attente d'envoi (Eod, 05/12, phase 3).
      pendingMutations,
      pendingMutationsCount: pendingMutations.length,
      pendingCount: pendingOrders.length + pendingPayments.length + pendingMutations.length,
```

## Bloc 6 — Les 12 actions (une par kind)

Règle commune : on remplace `act(` par `actQueued(` avec le `kind` et
le `payload` exacts de `mutation-send.js`. **Ne pas changer les labels
de toast, les RPC, ni les commentaires existants** (repris tels quels
ci-dessous quand ils existent).

### 6.1 `setStatus` → kind `status`

`old_text` :
```js
      setStatus: (order, nextLabel) =>
        act('Statut mis à jour', () =>
          sb.rpc('staff_set_status', { p_order: order, p_status: { Attente: 'attente', Prêt: 'pret', Servi: 'servi' }[nextLabel] })
        ),
```

`new_text` :
```js
      setStatus: (order, nextLabel) => {
        const status = { Attente: 'attente', Prêt: 'pret', Servi: 'servi' }[nextLabel]
        return actQueued('Statut mis à jour', 'status', { orderId: order, status }, () =>
          sb.rpc('staff_set_status', { p_order: order, p_status: status })
        )
      },
```

### 6.2 `removeOrder` → kind `cancel_order`

`old_text` :
```js
      removeOrder: (id) =>
        act('Commande supprimée', async () => {
          const { error: e1 } = await sb.rpc('staff_delete_order', { p_order: id })
          if (!e1) return { error: null }
          return sb.rpc('staff_cancel_order', { p_order: id })
        }),
```

`new_text` :
```js
      removeOrder: (id) =>
        actQueued('Commande supprimée', 'cancel_order', { orderId: id }, async () => {
          const { error: e1 } = await sb.rpc('staff_delete_order', { p_order: id })
          if (!e1) return { error: null }
          return sb.rpc('staff_cancel_order', { p_order: id })
        }),
```

### 6.3 `setItemQty` → kind `item_qty`

`old_text` :
```js
      setItemQty: (itemId, qty) =>
        act('Produit annulé', () => sb.rpc('staff_set_item_qty', { p_item: itemId, p_qty: qty })),
```

`new_text` :
```js
      setItemQty: (itemId, qty) =>
        actQueued('Produit annulé', 'item_qty', { itemId, qty }, () =>
          sb.rpc('staff_set_item_qty', { p_item: itemId, p_qty: qty })
        ),
```

### 6.4 `moveOrder` → kind `move_order`

`old_text` :
```js
      moveOrder: (id, tableCode) =>
        act('Table modifiée', () => sb.rpc('staff_move_order', { p_order: id, p_table_code: tableCode })),
```

`new_text` :
```js
      moveOrder: (id, tableCode) =>
        actQueued('Table modifiée', 'move_order',
          { orderId: id, tableCode, tableLabel: (tables.find(t => t.code === tableCode)?.label) || tableCode },
          () => sb.rpc('staff_move_order', { p_order: id, p_table_code: tableCode })
        ),
```

### 6.5 `reassignOrder` → kind `reassign_order`

`old_text` :
```js
      reassignOrder: (id, byStaffId) =>
        act('Serveuse modifiée', () => sb.rpc('staff_reassign_order', { p_order: id, p_by: byStaffId })),
```

`new_text` :
```js
      reassignOrder: (id, byStaffId) =>
        actQueued('Serveuse modifiée', 'reassign_order',
          { orderId: id, byStaffId, byName: (serveuses.find(s => s.id === byStaffId)?.full_name) || null },
          () => sb.rpc('staff_reassign_order', { p_order: id, p_by: byStaffId })
        ),
```

### 6.6 `setOrderNote` → kind `set_note`

`old_text` :
```js
      setOrderNote: (id, note) =>
        act('Description enregistrée', () => sb.rpc('staff_set_order_note', { p_order: id, p_note: note })),
```

`new_text` :
```js
      setOrderNote: (id, note) =>
        actQueued('Description enregistrée', 'set_note', { orderId: id, note }, () =>
          sb.rpc('staff_set_order_note', { p_order: id, p_note: note })
        ),
```

### 6.7 `closeOrder` → kind `close_order`

`old_text` :
```js
      closeOrder: (id) =>
        act('Commande clôturée', () => sb.rpc('staff_close_order', { p_order: id })),
```

`new_text` :
```js
      closeOrder: (id) =>
        actQueued('Commande clôturée', 'close_order', { orderId: id }, () =>
          sb.rpc('staff_close_order', { p_order: id })
        ),
```

### 6.8 `saveDish` → kind `dish_save` (cas spécial : la photo)

La photo ne part JAMAIS hors-ligne : si elle n'est pas envoyée
(`data:`) et qu'on est hors-ligne (ou que l'upload échoue réseau),
on met le plat en file avec `needsPhoto: true` + la data URL —
l'upload se fera à la synchro, dans `sendMutationOp`. Si l'upload
échoue pour une autre raison (photo refusée), toast actuel, pas de file.
Un plat encore en file (`id` local) ne peut pas être modifié avant la
synchro : son vrai id n'existe pas encore.

`old_text` :
```js
      saveDish: async (dish, id) => {
        let img = dish.img || ''
        try {
          if (img.startsWith('data:')) img = await uploadPhoto(sb, img)
        } catch (e) {
          return toast('Photo refusée : ' + e.message, 'error')
        }
        const row = {
          name: dish.name,
          description: dish.desc || null,
          category_slug: dish.cat,
          price: Number(dish.price),
          image_url: img || null
        }
        await act('Plat enregistré', () =>
          id ? sb.from('menu_items').update(row).eq('id', id) : sb.from('menu_items').insert(row)
        )
      },
```

`new_text` :
```js
      saveDish: async (dish, id) => {
        // Plat encore en file (créé hors-ligne, pas synchronisé) : on ne
        // peut pas le modifier avant la synchro — son vrai id n'existe pas.
        if (id && String(id).startsWith('local-')) {
          toast('Plat pas encore synchronisé : réessayez quand le réseau sera revenu.', 'error')
          return
        }
        let img = dish.img || ''
        let photoDataUrl = null
        // Photo non envoyée + hors-ligne : on ne tente pas l'upload, on
        // met le plat en file avec la photo (needsPhoto) — l'upload se
        // fera à la synchro, quand le réseau sera revenu.
        if (img.startsWith('data:') && typeof navigator !== 'undefined' && navigator.onLine === false) {
          photoDataUrl = img
          img = ''
        } else {
          try {
            if (img.startsWith('data:')) img = await uploadPhoto(sb, img)
          } catch (e) {
            // Échec réseau pendant l'upload : file avec la photo.
            if (/failed to fetch|networkerror|network request failed/i.test(e?.message || '') ||
              (typeof navigator !== 'undefined' && navigator.onLine === false)) {
              photoDataUrl = img
              img = ''
            } else {
              return toast('Photo refusée : ' + e.message, 'error')
            }
          }
        }
        const row = {
          name: dish.name,
          description: dish.desc || null,
          category_slug: dish.cat,
          price: Number(dish.price),
          image_url: img || null
        }
        await actQueued('Plat enregistré', 'dish_save',
          { ...row, id: id || null, needsPhoto: !!photoDataUrl, photoDataUrl },
          () => id ? sb.from('menu_items').update(row).eq('id', id) : sb.from('menu_items').insert(row)
        )
      },
```

> Note : la photo d'un plat hors-ligne part **sans recompression**
> (60 Ko / WebP 400 px non appliqués sur le chemin synchro —
> `compressImage` est un module navigateur, `sendMutationOp` envoie la
> data URL telle quelle). Acceptable ; à surveiller si Eod envoie de
> grosses photos hors-ligne.

### 6.9 `toggleDish` → kind `dish_toggle`

`old_text` :
```js
      toggleDish: (dish) =>
        act(null, () => sb.from('menu_items').update({ is_available: !dish.on }).eq('id', dish.id)),
```

`new_text` :
```js
      toggleDish: (dish) => {
        // Plat encore en file : son vrai id n'existe pas — le basculement
        // attendra la synchro (sinon il serait perdu, la file ne connaît
        // que la création).
        if (String(dish.id || '').startsWith('local-')) {
          toast('Plat pas encore synchronisé : réessayez quand le réseau sera revenu.', 'error')
          return Promise.resolve(false)
        }
        return actQueued(null, 'dish_toggle', { dishId: dish.id, isAvailable: !dish.on }, () =>
          sb.from('menu_items').update({ is_available: !dish.on }).eq('id', dish.id)
        )
      },
```

### 6.10 `deleteDish` → kind `dish_delete`

Cas local : un plat encore en file n'existe pas en base — le supprimer
revient à retirer son entrée de la file (sinon il réapparaîtrait à la
synchro).

`old_text` :
```js
      deleteDish: (id) => act('Plat supprimé', () => sb.from('menu_items').delete().eq('id', id)),
```

`new_text` :
```js
      deleteDish: async (id) => {
        // Plat encore en file : on retire son entrée de la file.
        if (String(id || '').startsWith('local-')) {
          await removeGeneric(String(id).slice(6))
          await refreshPending()
          toast('Plat supprimé')
          return true
        }
        return actQueued('Plat supprimé', 'dish_delete', { dishId: id }, () =>
          sb.from('menu_items').delete().eq('id', id)
        )
      },
```

### 6.11 `addExpense` → kind `expense`

`old_text` :
```js
      addExpense: (label, amount) =>
        act('Dépense ajoutée', () => sb.from('expenses').insert({ label, amount: Number(amount) })),
```

`new_text` :
```js
      addExpense: (label, amount) =>
        actQueued('Dépense ajoutée', 'expense', { label, amount: Number(amount) }, () =>
          sb.from('expenses').insert({ label, amount: Number(amount) })
        ),
```

### 6.12 `deleteExpense` → kind `expense_delete`

Même cas local que `deleteDish` (dépense optimiste `local-…`).

`old_text` :
```js
      deleteExpense: (id) => act(null, () => sb.from('expenses').delete().eq('id', id))
```

`new_text` :
```js
      deleteExpense: async (id) => {
        // Dépense encore en file : on retire son entrée de la file.
        if (String(id || '').startsWith('local-')) {
          await removeGeneric(String(id).slice(6))
          await refreshPending()
          return true
        }
        return actQueued(null, 'expense_delete', { expenseId: id }, () =>
          sb.from('expenses').delete().eq('id', id)
        )
      },
```

## Bloc 7 — Dépendances du `useMemo` de `api`

`old_text` :
```js
    [staff, isAdmin, orders, menu, categories, expenses, serveuses, tables, qrTables, lowStock, loading, error, load, act, sb, beep, readyAlerts, dismissReady, sendOfflineOrder, sendOfflineOp, pendingOrders, pendingPayments, refreshPending, retryPending, abandonPending]
```

`new_text` :
```js
    [staff, isAdmin, orders, menu, categories, expenses, serveuses, tables, qrTables, lowStock, loading, error, load, act, actQueued, sb, beep, readyAlerts, dismissReady, sendOfflineOrder, sendOfflineOp, pendingOrders, pendingPayments, pendingMutations, refreshPending, retryPending, abandonPending]
```

## Ce qu'on NE change PAS

| Action | Raison |
|---|---|
| `pay` (`staff_record_payment`) | **Code mort** : aucun appelant (vérifié 05/12 — ni Lia ni l'UI ; `pay_table`/`pay_items` passent par `payItems`). Ne pas brancher, ne pas mettre en file. Le laisser tel quel ; si un jour quelqu'un l'appelle, c'est la Phase 2 (`payment`) qui devra le couvrir. Recommandé : retirer `'pay_whole'` de `KINDS` (Phase 1) pour ne pas laisser un kind sans envoyeur. |
| `payItems` | Phase 2 (kind `payment`), déjà branché. |
| `placeOrder` / `addItems` | Déjà couverts (kind `order`, `sendOfflineOrder`). `addItems` vérifié : il passe bien par `sendOfflineOrder` type `'add'` — **ne pas dupliquer**. |
| `saveLayout`, `addTable`, `renameTable`, `deleteTable` | **Restent en ligne.** Admin/gérant seulement, rares, et hors des `KINDS` Phase 1. Leur RPC + repli direct ne sont pas rejouables tels quels sans réflexion (ex. `renameTable` par ancien code : un rejeu après un renommage réussi ne retrouve plus l'ancien code). Si Eod les veut hors-ligne un jour, ce sera une phase dédiée. |
| `saveCategoryIcon` | Reste en ligne (upload d'icône Storage, comme les photos de plat sans file). |
| `purge`, `wipeHistory` | Destructeurs, admin seulement — **jamais en file**, ne jamais mettre en file une suppression de masse. |
| `act` | Inchangé, toujours utilisé par `pay`, `payItems`, `purge`, `wipeHistory`, `saveCategoryIcon`. |
| Stock (`StockTab`, `KitchenStockTab`, `InventoryTab`, `RecipesTab`, Lia `stock_*`) | **Reste en ligne.** Voir rapport Phase 3 § Stock. Ne jamais appeler `enqueueGeneric` avec un kind stock. |
| Scripts 4h, récaps | Non touchés. |

## Ordre d'application recommandé

1. Bloc 1 (imports) → 2. Bloc 2 (`pendingMutations`) → 3. Bloc 3
   (enregistrement) → 4. Bloc 4 (`actQueued`) → 5. Bloc 5 (composition)
   → 6. Blocs 6.1 à 6.12 → 7. Bloc 7 (deps).
2. `node --check` sur `PosProvider.js` (via `npx next build` ou
   `node --check` après extraction — le fichier est JSX, `next build`
   reste la vérification de référence).
3. Tests : `node --experimental-detect-module --test
   tests/offline-mutations.test.mjs` (14 tests, déjà verts sans le
   branchement) puis test navigateur (voir rapport § Vérification).
4. Ne pas oublier : appliquer le SQL 36 **avant** le déploiement (les
   upserts `client_ref` échoueraient sans l'index unique — la mutation
   resterait en file en 500, visible, sans perte de données).

## Cas limites connus (documentés, non bloquants)

- **Plat / dépense `local-…` modifié avant synchro** : `saveDish`
  (update) et `toggleDish` refusent avec un toast explicite ;
  `deleteDish` / `deleteExpense` retirent l'entrée de la file. Un plat
  créé hors-ligne puis commandé avant synchro échouera côté serveur
  (« Produit introuvable », 400, entrée retirée) — son id local n'est
  pas un vrai `menu_item_id`. Rare (fenêtre de quelques secondes) ;
  l'overlay l'affiche pourtant au menu : c'est le prix de l'optimisme.
- **Conflit sur `move_order`** : si la table cible est occupée entre
  la mise en file et le renvoi → 400, entrée retirée, la commande
  reste où elle était. L'utilisateur doit refaire le déplacement.
- **Droits** : une mutation mise en file par un profil puis renvoyée
  par un profil non autorisé (ex. serveuse → toggle plat, admin-only)
  reste en file en 500 (jamais supprimée) jusqu'à ce qu'un profil
  autorisé reprenne l'appareil. Comme les commandes (04/12).
- **Section « en attente »** : les mutations n'ont pas encore leur
  section dédiée dans `OrdersTab` (contrairement aux commandes et aux
  paiements). Elles sont visibles via `pendingCount` (badge) et leurs
  effets via l'overlay. Recommandé (non bloquant) : une section
  « Mutations en attente » calquée sur `PendingPaymentsSection`, avec
  abandon manuel (`abandonPending` existe déjà et marche pour tout
  `client_ref` — le renommer `abandonPending` est déjà générique).
