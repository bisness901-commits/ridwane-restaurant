# Phase 2 — Lectures hors-ligne : spec de branchement (coordinateur)

**Livré par l'agent Phase 2 (05/12) :** `lib/offline/cache.js` + `tests/offline-cache.test.mjs`
(+ `tests/alias-loader.mjs`, utilitaire de test) — 11 tests verts.
**Ce document ne modifie rien :** il donne les blocs `old_text` / `new_text` EXACTS
à appliquer dans les fichiers existants. Vérifiés caractère par caractère
contre le code actuel (build LIVE f5feb7a).

## 0. PRÉREQUIS BLOQUANT — alignement des versions IndexedDB (à faire AVANT ou EN MÊME TEMPS)

**Fait vérifié 05/12 (spec IndexedDB, confirmé en Node + fake-indexeddb) :**
ouvrir une base avec une version INFÉRIEURE à sa version actuelle lève
`VersionError`. Dès que `cache.js` ouvre `cafe-dugout` en **v3**, `outbox.js`
(v1) et `outbox-generic.js` (v2) **ne peuvent plus l'ouvrir du tout** —
`enqueueGeneric` / `flushGeneric` / `listGeneric` échouent et la file des
commandes hors-ligne (livrée 04/12) casse. Test dédié dans
`tests/offline-cache.test.mjs` : « après upgrade v3, une ouverture en v2
échoue (VersionError) » — `listGeneric()` y rend une file vide (erreur avalée).

**Donc, au branchement, monter les deux versions à 3** (leurs
`onupgradeneeded` créent déjà les stores manquants : la montée est sans
effet sur les données, les files survivent — prouvé par le test d'upgrade
v2 → v3).

### Bloc V1 — `lib/offline/outbox-generic.js`

old_text :
```
const DB_NAME = 'cafe-dugout'
const DB_VERSION = 2
```

new_text :
```
const DB_NAME = 'cafe-dugout'
const DB_VERSION = 3
```

### Bloc V2 — `lib/offline/outbox.js`

old_text :
```
const DB_NAME = 'cafe-dugout'
const DB_VERSION = 1
```

new_text :
```
const DB_NAME = 'cafe-dugout'
const DB_VERSION = 3
```

---

## 1. `components/pos/PosProvider.js`

Principe : **en ligne, rien ne change** — lectures serveur directes, tick 2 s
inchangé, AUCUNE lecture cache, AUCUN délai ajouté. Le cache n'est lu QUE
quand une lecture serveur échoue, et n'est écrit qu'en fire-and-forget
(`saveSnapshot` sans `await`, erreurs silencieuses).

### Bloc P1 — import du cache

old_text :
```
import { enqueueGeneric, flushGeneric, listGeneric, removeGeneric, startAutoSyncGeneric, updateGeneric } from '@/lib/offline/outbox-generic'
```

new_text :
```
import { enqueueGeneric, flushGeneric, listGeneric, removeGeneric, startAutoSyncGeneric, updateGeneric } from '@/lib/offline/outbox-generic'
import { loadSnapshot, saveSnapshot } from '@/lib/offline/cache'
```

### Bloc P2 — helper « erreur de session » (après `friendlyError`, avant `isAdmin`)

Une erreur de session/droits n'est PAS une coupure réseau : on ne la masque
jamais derrière le cache (l'utilisateur doit se reconnecter — message actuel
conservé). Même regex que `friendlyError` ; comme lui, c'est une fonction
simple du corps du composant, utilisée dans les callbacks sans être dans
leurs deps (même pattern que `friendlyError` aujourd'hui).

old_text :
```
    return msg
  }

  const isAdmin = can(staff?.role, 'a')
```

new_text :
```
    return msg
  }

  // Une erreur de session/droits n'est PAS une coupure réseau : on ne la
  // masque jamais derrière le cache (même regex que friendlyError).
  const isSessionError = msg => /permission denied|jwt|expired|invalid token|unauthori[sz]ed|PGRST301|\b401\b/i.test(msg || '')

  const isAdmin = can(staff?.role, 'a')
```

### Bloc P3 — nouvel état `offlineSince` (après `loading` / `error`)

`offlineSince` = timestamp de la dernière synchro réussie (`null` = en ligne).
C'est lui qui pilote les bandeaux (PosApp / SyncBadge / StatsTab).

old_text :
```
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(null)
```

new_text :
```
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(null)
  // Lectures hors-ligne (Phase 2, 05/12) : quand une lecture serveur échoue,
  // on sert le dernier snapshot local ; offlineSince = heure de la dernière
  // synchro réussie (null = en ligne). Le cache n'est JAMAIS lu en ligne.
  const [offlineSince, setOfflineSince] = useState(null)
```

### Bloc P4 — `loadOrders()` : fallback cache + write-through

Remplace TOUTE la fonction. Changements : `try/catch` autour de la lecture
(le `fetch` peut lever en cas de coupure — aujourd'hui l'exception remonte
au `catch` silencieux du tick) ; en cas d'erreur réseau → snapshot mappé
avec `mapOrder` ; en cas de succès → `saveSnapshot('orders', o.data)` SANS
`await` + `setOfflineSince(null)`. Pas de `detectChanges` sur le snapshot
(les statuts du snapshot sont identiques ou plus anciens que le dernier
état live : aucune fausse alerte « prêt » ; les alertes existantes restent
jusqu'à la reconnexion).

old_text :
```
  /** Recharge uniquement les commandes (léger) : appelée dès que l'empreinte serveur change. */
  const loadOrders = useCallback(async () => {
    if (!sb) return
    const since = new Date(Date.now() - 30 * 864e5).toISOString()
    const o = await sb.from('v_orders_full').select('*').gte('opened_at', since).order('opened_at', { ascending: false }).limit(500)
    if (o.error) return setError(friendlyError(o.error.message))
    setError(null)
    setOrders(o.data.map(mapOrder))
    detectChanges(o.data.map(mapOrder))
    const newest = Math.max(0, ...o.data.filter(x => !x.closed_at).map(x => new Date(x.opened_at).getTime()))
    if (lastNewest.current && newest > lastNewest.current) {
      if (staff?.role === 'cuisine') alarmKitchen()
      else beep()
    }
    if (newest > lastNewest.current) lastNewest.current = newest
  }, [sb, beep, alarmKitchen, detectChanges, staff])
```

new_text :
```
  /** Recharge uniquement les commandes (léger) : appelée dès que l'empreinte serveur change.
   *  Hors-ligne (Phase 2, 05/12) : lecture serveur en échec → dernier snapshot
   *  local ; succès → écriture cache fire-and-forget + retour en ligne. */
  const loadOrders = useCallback(async () => {
    if (!sb) return
    const since = new Date(Date.now() - 30 * 864e5).toISOString()
    let o
    try {
      o = await sb.from('v_orders_full').select('*').gte('opened_at', since).order('opened_at', { ascending: false }).limit(500)
    } catch (e) {
      o = { error: e, data: null }
    }
    if (o.error) {
      // Coupure réseau (pas une erreur de session) → snapshot local.
      // Une erreur de session/droits n'est JAMAIS masquée par le cache :
      // l'utilisateur doit se reconnecter (message actuel conservé).
      if (!isSessionError(o.error.message)) {
        const snap = await loadSnapshot('orders')
        if (snap?.data) {
          setOrders(snap.data.map(mapOrder))
          setOfflineSince(snap.saved_at)
          setError(null)
          return
        }
      }
      return setError(friendlyError(o.error.message))
    }
    setError(null)
    setOfflineSince(null)
    // Écriture cache fire-and-forget : jamais bloquante, jamais d'erreur visible.
    saveSnapshot('orders', o.data)
    setOrders(o.data.map(mapOrder))
    detectChanges(o.data.map(mapOrder))
    const newest = Math.max(0, ...o.data.filter(x => !x.closed_at).map(x => new Date(x.opened_at).getTime()))
    if (lastNewest.current && newest > lastNewest.current) {
      if (staff?.role === 'cuisine') alarmKitchen()
      else beep()
    }
    if (newest > lastNewest.current) lastNewest.current = newest
  }, [sb, beep, alarmKitchen, detectChanges, staff])
```

### Bloc P5 — `load()` : fallback par clé + write-through par clé

Remplace TOUTE la fonction. Changements :
- `Promise.all` enveloppé en `try/catch` : en cas de coupure, `res = null`
  et CHAQUE clé bascule sur son snapshot (aujourd'hui, l'exception fait
  rejeter `load()` et le tick l'avale en silence — écran figé sans rien dire).
- Succès par clé → `saveSnapshot('<clé>', données brutes)` sans `await`.
  Clés : `orders`, `menu`, `categories`, `tables`, `tables_public`,
  `expenses`, `serveuses`, `qrTables`, `lowStock` (données BRUTES serveur,
  jamais mappées — le mapping se fait au moment de servir).
- Échec commandes → snapshot `orders` + `setOfflineSince(saved_at)` +
  `setError(null)` ; sans snapshot et sans erreur serveur (coupure totale
  au premier chargement) → message réseau explicite, jamais un écran vide
  silencieux.
- La lecture `categories` (hors `Promise.all` aujourd'hui) est protégée
  par `try/catch` pour la même raison.
- Le `firstError` / `setError` initial est inchangé ; le fallback
  commandes l'efface seulement quand il sert un snapshot réseau (pas une
  erreur de session).

old_text :
```
  const load = useCallback(async () => {
    if (!sb) return
    const since = new Date(Date.now() - 30 * 864e5).toISOString()
    const [o, m, tb, e, rt, sv, ls] = await Promise.all([
      sb.from('v_orders_full').select('*').gte('opened_at', since).order('opened_at', { ascending: false }).limit(500),
      sb.from('menu_items').select('*').order('sort_order'),
      sb.from('v_tables_public').select('code,label').order('code'),
      isAdmin
        ? sb.from('expenses').select('id,label,amount,spent_at').order('spent_at', { ascending: false }).limit(200)
        : Promise.resolve({ data: [] }),
      sb.from('resto_tables').select('code,label,seats,qr_token,is_active,zone,pos_x,pos_z,credit_customer_id').order('code'),
      sb.from('staff').select('id,full_name').eq('role', 'serveur').eq('is_active', true).order('full_name'),
      // Alerte stock cuisine (SQL 21) : silencieux si la fonction n'est
      // pas encore installée — pas de bandeau, pas d'erreur affichée.
      sb.rpc('stock_low_cuisine')
    ])

    const firstError = o.error || m.error || rt.error
    setError(firstError ? friendlyError(firstError.message) : null)

    if (o.data) {
      const mapped = o.data.map(mapOrder)
      setOrders(mapped)
      detectChanges(mapped)
      const newest = Math.max(0, ...o.data.filter(x => !x.closed_at).map(x => new Date(x.opened_at).getTime()))
      if (lastNewest.current && newest > lastNewest.current) {
        if (staff?.role === 'cuisine') alarmKitchen()
        else beep()
      }
      if (newest > lastNewest.current) lastNewest.current = newest
    }
    if (m.data) setMenu(m.data.map(mapDish))
    const cr = await sb.from('categories').select('slug,label,icon_url,sort_order').order('sort_order')
    if (cr.data) setCategories(cr.data)
    // Tables enrichies : resto_tables porte places / zone / pos_x / pos_z
    // (chaque restaurant a ses propres tables) ; v_tables_public en repli.
    if (rt.data?.length) setTables(rt.data.map(t => ({ code: t.code, label: t.label, seats: t.seats, zone: t.zone, pos_x: t.pos_x, pos_z: t.pos_z, is_active: t.is_active, credit_customer_id: t.credit_customer_id || null })))
    else if (tb.data) setTables(tb.data.map(t => ({ code: t.code, label: t.label })))
    if (e?.data) setExpenses(e.data.map(mapExpense))
    if (rt.data) setQrTables(rt.data)
    if (sv?.data) setServeuses(sv.data)
    if (!ls?.error && Array.isArray(ls?.data)) setLowStock(ls.data)
    setLoading(false)
  }, [sb, isAdmin, beep, alarmKitchen, detectChanges, staff])
```

new_text :
```
  const load = useCallback(async () => {
    if (!sb) return
    const since = new Date(Date.now() - 30 * 864e5).toISOString()
    // Lecture serveur : TOUTE la fonction peut lever (fetch qui jette en
    // cas de coupure réseau) — on attrape ici pour basculer sur le cache.
    let res
    try {
      res = await Promise.all([
        sb.from('v_orders_full').select('*').gte('opened_at', since).order('opened_at', { ascending: false }).limit(500),
        sb.from('menu_items').select('*').order('sort_order'),
        sb.from('v_tables_public').select('code,label').order('code'),
        isAdmin
          ? sb.from('expenses').select('id,label,amount,spent_at').order('spent_at', { ascending: false }).limit(200)
          : Promise.resolve({ data: [] }),
        sb.from('resto_tables').select('code,label,seats,qr_token,is_active,zone,pos_x,pos_z,credit_customer_id').order('code'),
        sb.from('staff').select('id,full_name').eq('role', 'serveur').eq('is_active', true).order('full_name'),
        // Alerte stock cuisine (SQL 21) : silencieux si la fonction n'est
        // pas encore installée — pas de bandeau, pas d'erreur affichée.
        sb.rpc('stock_low_cuisine')
      ])
    } catch {
      res = null // réseau coupé : tout vient du cache ci-dessous
    }
    const [o, m, tb, e, rt, sv, ls] = res || [{}, {}, {}, {}, {}, {}, {}]

    const firstError = o.error || m.error || rt.error
    setError(firstError ? friendlyError(firstError.message) : null)

    if (o.data) {
      const mapped = o.data.map(mapOrder)
      setOrders(mapped)
      detectChanges(mapped)
      const newest = Math.max(0, ...o.data.filter(x => !x.closed_at).map(x => new Date(x.opened_at).getTime()))
      if (lastNewest.current && newest > lastNewest.current) {
        if (staff?.role === 'cuisine') alarmKitchen()
        else beep()
      }
      if (newest > lastNewest.current) lastNewest.current = newest
      // Écriture cache fire-and-forget (sans await) + retour en ligne.
      saveSnapshot('orders', o.data)
      setOfflineSince(null)
    } else {
      // Commandes illisibles → snapshot local ; sans snapshot et sans
      // erreur serveur (coupure totale au premier chargement), on dit
      // clairement qu'il n'y a pas de réseau — jamais un écran vide.
      const snap = !isSessionError(o.error?.message) ? await loadSnapshot('orders') : null
      if (snap?.data) {
        setOrders(snap.data.map(mapOrder))
        setOfflineSince(snap.saved_at)
        setError(null)
      } else if (!o.error) {
        setError('Pas de connexion internet : vérifiez le Wi-Fi, puis réessayez.')
      }
    }
    if (m.data) {
      setMenu(m.data.map(mapDish))
      saveSnapshot('menu', m.data)
    } else {
      const snap = await loadSnapshot('menu')
      if (snap?.data) setMenu(snap.data.map(mapDish))
    }
    let cr = null
    if (res) {
      try {
        cr = await sb.from('categories').select('slug,label,icon_url,sort_order').order('sort_order')
      } catch {
        cr = null
      }
    }
    if (cr?.data) {
      setCategories(cr.data)
      saveSnapshot('categories', cr.data)
    } else {
      const snap = await loadSnapshot('categories')
      if (snap?.data) setCategories(snap.data)
    }
    // Tables enrichies : resto_tables porte places / zone / pos_x / pos_z
    // (chaque restaurant a ses propres tables) ; v_tables_public en repli.
    if (rt.data?.length) {
      setTables(rt.data.map(t => ({ code: t.code, label: t.label, seats: t.seats, zone: t.zone, pos_x: t.pos_x, pos_z: t.pos_z, is_active: t.is_active, credit_customer_id: t.credit_customer_id || null })))
      saveSnapshot('tables', rt.data)
    } else if (tb.data) {
      setTables(tb.data.map(t => ({ code: t.code, label: t.label })))
      saveSnapshot('tables_public', tb.data)
    } else {
      const snap = await loadSnapshot('tables')
      if (snap?.data?.length) {
        setTables(snap.data.map(t => ({ code: t.code, label: t.label, seats: t.seats, zone: t.zone, pos_x: t.pos_x, pos_z: t.pos_z, is_active: t.is_active, credit_customer_id: t.credit_customer_id || null })))
      } else {
        const snapPub = await loadSnapshot('tables_public')
        if (snapPub?.data) setTables(snapPub.data.map(t => ({ code: t.code, label: t.label })))
      }
    }
    if (e?.data) {
      setExpenses(e.data.map(mapExpense))
      saveSnapshot('expenses', e.data)
    } else {
      const snap = await loadSnapshot('expenses')
      if (snap?.data) setExpenses(snap.data.map(mapExpense))
    }
    if (rt.data) {
      setQrTables(rt.data)
      saveSnapshot('qrTables', rt.data)
    } else {
      const snap = await loadSnapshot('qrTables')
      if (snap?.data) setQrTables(snap.data)
    }
    if (sv?.data) {
      setServeuses(sv.data)
      saveSnapshot('serveuses', sv.data)
    } else {
      const snap = await loadSnapshot('serveuses')
      if (snap?.data) setServeuses(sv.data)
    }
    if (!ls?.error && Array.isArray(ls?.data)) {
      setLowStock(ls.data)
      saveSnapshot('lowStock', ls.data)
    } else {
      const snap = await loadSnapshot('lowStock')
      if (snap?.data) setLowStock(snap.data)
    }
    setLoading(false)
  }, [sb, isAdmin, beep, alarmKitchen, detectChanges, staff])
```

### Bloc P6 — exposer `offlineSince` dans le contexte (objet `api`)

> Note 05/12 : la Phase 1 a déjà atterri dans ce fichier pendant la
> rédaction de cette spec (`pendingPayments`, `applyPaymentOverlays` sur
> les `orders` exposées, `abandonPending`). Les blocs ci-dessous sont
> vérifiés contre le fichier ACTUEL — ne pas utiliser l'ancienne forme
> (`pendingCount: pendingOrders.length` seul).

old_text :
```
      // Commandes hors-ligne en attente d'envoi (Eod, 04/12).
      pendingOrders,
      // Paiements hors-ligne en attente d'envoi (Eod, 05/12, phase 1).
      pendingPayments,
      pendingPaymentsCount: pendingPayments.length,
      pendingCount: pendingOrders.length + pendingPayments.length,
      refreshPending,
      retryPending,
      abandonPending,
```

new_text :
```
      // Commandes hors-ligne en attente d'envoi (Eod, 04/12).
      pendingOrders,
      // Paiements hors-ligne en attente d'envoi (Eod, 05/12, phase 1).
      pendingPayments,
      pendingPaymentsCount: pendingPayments.length,
      pendingCount: pendingOrders.length + pendingPayments.length,
      // Lectures hors-ligne (Phase 2, 05/12) : heure de la dernière synchro
      // réussie (null = en ligne) ; les composants affichent le bandeau.
      offlineSince,
      offline: offlineSince !== null,
      refreshPending,
      retryPending,
      abandonPending,
```

### Bloc P7 — deps du `useMemo` de l'`api` (ajouter `offlineSince`)

old_text :
```
    [staff, isAdmin, orders, menu, categories, expenses, serveuses, tables, qrTables, lowStock, loading, error, load, act, sb, beep, readyAlerts, dismissReady, sendOfflineOrder, sendOfflineOp, pendingOrders, pendingPayments, refreshPending, retryPending, abandonPending]
```

new_text :
```
    [staff, isAdmin, orders, menu, categories, expenses, serveuses, tables, qrTables, lowStock, loading, error, load, act, sb, beep, readyAlerts, dismissReady, sendOfflineOrder, sendOfflineOp, pendingOrders, pendingPayments, refreshPending, retryPending, abandonPending, offlineSince]
```

### Bloc P8 — le tick 2 s : AUCUN CHANGEMENT

Le tick appelle déjà `loadOrders()` (quand l'empreinte change, ou 1 fois
sur 3 quand le `rpc('orders_signature')` échoue) et `load()` complet tous
les 15 tours (30 s). Le fallback vit DANS `loadOrders` / `load` — le tick
n'a rien à faire de plus. Précisions :
- Réseau coupé : le `rpc('orders_signature')` lève → `catch` du tick (inchangé,
  « réseau coupé : on réessaie au prochain tour ») → tous les 3 tours (~6 s)
  `loadOrders()` sert le snapshot ; tous les 15 tours `load()` sert tous
  les snapshots.
- Retour réseau : `loadOrders()` réussit → `setOfflineSince(null)` → le
  bandeau disparaît au tour suivant ; les données live remplacent le snapshot.

---

## 2. `components/pos/PosApp.js` + `components/pos/SyncBadge.js`

### Bloc A1 — import `snapshotAge` dans PosApp

old_text :
```
import SyncBadge from './SyncBadge'
```

new_text :
```
import SyncBadge from './SyncBadge'
import { snapshotAge } from '@/lib/offline/cache'
```

### Bloc A2 — déstructurer `offlineSince` dans PosApp

old_text :
```
  const { staff, orders, menu, tables, loading, error, refresh, readyAlerts, dismissReady, lowStock, pendingCount } = usePos()
```

new_text :
```
  const { staff, orders, menu, tables, loading, error, refresh, readyAlerts, dismissReady, lowStock, pendingCount, offlineSince } = usePos()
```

### Bloc A3 — pastille hors-ligne pour les serveuses (elles n'ont pas SyncBadge)

À insérer AVANT la pastille « N en attente » existante, dans la branche
`staff?.role === 'serveur'`.

old_text :
```
              {pendingCount > 0 && (
                <span className="rounded-full px-2 py-1 text-xs font-bold" style={{ background: 'rgba(255,179,71,.15)', color: '#ffb347', border: '1px solid #ffb347' }}>
                  ● {pendingCount} en attente
                </span>
              )}
```

new_text :
```
              {offlineSince !== null && (
                <span className="rounded-full px-2 py-1 text-xs font-bold" style={{ background: 'rgba(255,179,71,.15)', color: '#ffb347', border: '1px solid #ffb347' }}>
                  ● Hors-ligne — données de {snapshotAge(offlineSince).hhmm}
                </span>
              )}
              {pendingCount > 0 && (
                <span className="rounded-full px-2 py-1 text-xs font-bold" style={{ background: 'rgba(255,179,71,.15)', color: '#ffb347', border: '1px solid #ffb347' }}>
                  ● {pendingCount} en attente
                </span>
              )}
```

### Bloc A4 — passer `offlineSince` à SyncBadge (branche non-serveuse)

old_text :
```
              <SyncBadge pendingCount={pendingCount} onBackupNow={backupNow} />
```

new_text :
```
              <SyncBadge pendingCount={pendingCount} offlineSince={offlineSince} onBackupNow={backupNow} />
```

### Bloc S1 — import `snapshotAge` dans SyncBadge

old_text :
```
import { chooseBackupFolder, getBackupFolderName, isFileSystemAccessSupported } from '@/lib/hybrid-backup'
```

new_text :
```
import { chooseBackupFolder, getBackupFolderName, isFileSystemAccessSupported } from '@/lib/hybrid-backup'
import { snapshotAge } from '@/lib/offline/cache'
```

### Bloc S2 — doc de la prop `offlineSince` (commentaire d'en-tête)

old_text :
```
 *   - pendingCount?: number   (par défaut : 0 ; le parent peut passer
 *                              getSyncStatus().pending, mis à jour toutes les 30 s)
```

new_text :
```
 *   - pendingCount?: number   (par défaut : 0 ; le parent peut passer
 *                              getSyncStatus().pending, mis à jour toutes les 30 s)
 *   - offlineSince?: number|null  (heure de la dernière synchro réussie ;
 *                              null = en ligne — les lectures viennent du serveur)
```

### Bloc S3 — signature du composant

old_text :
```
export default function SyncBadge({ online, pendingCount = 0, onChooseFolder, onBackupNow }) {
```

new_text :
```
export default function SyncBadge({ online, pendingCount = 0, offlineSince = null, onChooseFolder, onBackupNow }) {
```

### Bloc S4 — `synced` doit tenir compte de `offlineSince`

Sans ça, `navigator.onLine === true` + `pending === 0` afficherait
« Synchronisé » alors que les lectures serveur échouent (Wi-Fi allumé,
base injoignable). Le reste du composant (boutons Dossier / Sauvegarder)
est inchangé.

old_text :
```
  const effectiveOnline = online !== undefined ? online : liveOnline
  const pending = Number(pendingCount) || 0
  const synced = effectiveOnline && pending === 0
```

new_text :
```
  const effectiveOnline = online !== undefined ? online : liveOnline
  const pending = Number(pendingCount) || 0
  // Hors-ligne = lectures serveur en échec (offlineSince non null), même si
  // navigator.onLine dit vrai (Wi-Fi allumé, base injoignable).
  const synced = effectiveOnline && pending === 0 && offlineSince === null
```

### Bloc S5 — libellé du badge (heure de la dernière synchro)

old_text :
```
        {synced ? 'Synchronisé' : 'Hors-ligne — Sauvegardé sur le PC'}
```

new_text :
```
        {synced ? 'Synchronisé' : offlineSince !== null ? 'Hors-ligne — données de ' + snapshotAge(offlineSince).hhmm : 'Hors-ligne — Sauvegardé sur le PC'}
```

Cas conservés : en ligne sans attente → « Synchronisé » ; en ligne avec
opérations en attente → « Hors-ligne — Sauvegardé sur le PC (N en
attente) » (libellé actuel, inchangé). Le `title` du badge est inchangé.

---

## 3. `components/pos/StatsTab.js` — bandeau hors-ligne (minimal)

### Bloc T1 — import `snapshotAge`

old_text :
```
import { usePos } from './PosProvider'
```

new_text :
```
import { usePos } from './PosProvider'
import { snapshotAge } from '@/lib/offline/cache'
```

### Bloc T2 — déstructurer `offlineSince`

old_text :
```
  const { orders, expenses, addExpense, deleteExpense, tables, staff, refresh } = usePos()
```

new_text :
```
  const { orders, expenses, addExpense, deleteExpense, tables, staff, refresh, offlineSince } = usePos()
```

### Bloc T3 — bandeau en haut de la page (avant les boutons de période)

old_text :
```
  return (
    <div className="space-y-4">
      {/* Période (Eod, 29/11) : pilote les cartes du haut ET le rapport. */}
```

new_text :
```
  return (
    <div className="space-y-4">
      {offlineSince !== null && (
        <div className="rounded-xl px-3 py-2 text-sm font-bold" style={{ background: 'rgba(255,179,71,.15)', color: '#ffb347', border: '1px solid #ffb347' }}>
          Hors-ligne — chiffres calculés sur les données de {snapshotAge(offlineSince).hhmm}, paiements en attente inclus
        </div>
      )}
      {/* Période (Eod, 29/11) : pilote les cartes du haut ET le rapport. */}
```

### Vérification StatsTab (affirmé après lecture du code)

**Tous les calculs affichés sont des `useMemo` purs sur `orders` /
`expenses` / `tables` du provider — aucun appel serveur direct.** Ils
fonctionnent donc tels quels sur les données locales (snapshot + overlay
Phase 1, branché par le coordinateur) :
- Recette / commandes / espèces nettes / mobile (`rep.*`, `stats.*`) :
  calculés depuis `o.pays` (montants + moyens) et `expenses`.
- Reste à encaisser (`stats.due`) : `rest(o)` (depuis `o.items` /
  `o.pays`, `effUnitPrice` incl. Emporté 60 MRU) + `isCreditTable(tables, …)`
  — vérifié en test : rest = 110 MRU sur une commande snapshot
  (2×50 + 1×60 Emporté − 50 payés).
- Top ventes (`stats.top`) : depuis `o.items` (qty × price).
- Paiements reçus (`stats.pays`), par moyen (`rep.byMethod`, `stats.byMethod`),
  revenus/dépenses 7 jours (`stats.byDay`) : depuis `o.pays` / `expenses`.
- Tableau « Récap tickets » (`recapFor`) : agrégation depuis `orders`
  seulement — les totaux par période s'affichent hors-ligne.
- **Paiements en file inclus :** oui — et c'est déjà branché : la Phase 1
  a appliqué l'overlay sur les `orders` EXPOSÉES par le provider
  (`orders: orders.map(o => applyPaymentOverlays(o, pendingPayments))`,
  PosProvider.js l.505). Les stats lisent ce même tableau `orders`, donc
  dès que les blocs P4/P5 servent le snapshot, un paiement en file y
  apparaît comme payé (recette / espèces / par-moyen / Reste) sans aucun
  changement dans StatsTab — et sans double comptage (l'entrée disparaît
  de la file une fois envoyée, la base connaît alors le paiement).

**Ce qui dépend d'un appel serveur direct et RESTE EN LIGNE (hors périmètre) :**
- `printRecap` : `sb.rpc('staff_place_order')` + lecture `order_tickets`
  (attente d'impression, max 60 s) + `sb.rpc('staff_delete_order')` —
  la réimpression d'un récap reste en ligne, comme demandé. Le bouton
  « Imprimer » échouera hors-ligne avec le toast actuel ; les totaux du
  tableau, eux, restent visibles.
- `addExpense` / `deleteExpense` : `insert` / `delete` directs sur
  `expenses` via `act()` — ce sont des ÉCRITURES, pas des lectures :
  hors-ligne, l'insert lève et le toast d'erreur actuel s'affiche ; leur
  mise en file relève du dispatch Phase 1, pas de cette phase. L'affichage
  des dépenses, lui, vient du snapshot `expenses`.

---

## 4. Fichiers livrés (nouveaux seulement — aucun fichier existant modifié)

| Fichier | Contenu |
|---|---|
| `lib/offline/cache.js` | IndexedDB `cafe-dugout` v3, store `offline_cache` ; `saveSnapshot` (fire-and-forget, jamais d'erreur visible), `loadSnapshot` → `{data, saved_at} \| null`, `clearSnapshots`, `snapshotAge` → `{hhmm, ageMinutes}`, `isStale` (> 24 h, servi quand même), `CACHE_KEYS`, `STALE_AFTER_MS`. Autonome : n'importe PAS `overlay.js` / `dispatch.js`. |
| `tests/offline-cache.test.mjs` | 11 tests (voir §5). |
| `tests/alias-loader.mjs` | Loader Node qui résout l'alias Next.js `@/` (nécessaire car `lib/orders.js` importe `@/lib/config`). Usage : `register('./loader.mjs')` puis `register('./alias-loader.mjs')`. |
| `PHASE2-SPEC-BRANCHEMENT.md` | Ce document. |

## 5. Tests — comment vérifier

```
cd ~/workspace/cafe-dugout/cafe-dugout-v2
node --check lib/offline/cache.js
node --experimental-detect-module --test tests/offline-cache.test.mjs
```

**11 tests, tous verts (05/12) :**
1. Upgrade v2 → v3 sans perte (file `outbox_generic` intacte + 3 stores présents).
2. Après upgrade v3, ouverture en v2 échoue (`VersionError`) — documente le
   prérequis §0 (`listGeneric()` rend alors une file vide).
3. Save/load round-trip pour les 9 clés.
4. `clearSnapshots()` efface les snapshots sans toucher aux files.
5. Fallback erreur serveur → snapshot servi, mappé avec le vrai `mapOrder`.
6. Fallback exception réseau (`throw`) → snapshot servi aussi.
7. Fallback sans snapshot : échec signalé, pas de données inventées.
8. En ligne : succès serveur → le snapshot n'est JAMAIS lu (lectures
   comptées = 0) ; la write-through a bien eu lieu.
9. Âge / affichage HH:MM (`snapshotAge`, `isStale`).
10. Snapshot > 24 h : toujours servi, avec son âge affiché.
11. Mapping menu / dépenses depuis les snapshots (vrais `mapDish` / `mapExpense`).

**Non-régression :** `tests/offline-pos.test.mjs` repasse vert (9/9) — mes
fichiers ne touchent à aucun fichier existant, donc `npm run build` n'est
pas impacté (rien n'est branché tant que cette spec n'est pas appliquée).

## 6. Ce qui reste (coordinateur)

1. **Appliquer les blocs §0–§3** (versions v3 + PosProvider + PosApp/SyncBadge
   + StatsTab) et vérifier que `npm run build` passe.
2. **Overlay Phase 1 — déjà branché sur les `orders` exposées** (vérifié
   05/12 dans le fichier actuel, l.505) : rien à faire de plus ici — dès
   que P4/P5 servent le snapshot, l'overlay s'applique dessus
   automatiquement. Vérifier seulement que les commandes en file
   (créées hors-ligne, pas encore envoyées) apparaissent aussi dans les
   onglets — ça, c'est la jonction overlay + cache, à valider par le
   coordinateur en test navigateur (l'overlay actuel ne couvre que les
   paiements : `applyPaymentOverlays`).
3. **Test navigateur (Obscura / Primax, DevTools offline)** : couper le Wi-Fi
   en plein service → l'écran reste sur les dernières données avec le
   bandeau « Hors-ligne — données de HH:MM » ; rallumer → retour en ligne,
   bandeau disparu, données live ; vérifier que le tick 2 s et les stats ne
   ralentissent pas en ligne (aucune lecture cache, aucune écriture bloquante).
4. Vérifier le cas « premier chargement sans réseau et sans snapshot » :
   message « Pas de connexion internet… » (bloc P5), pas d'écran vide.
