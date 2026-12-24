'use client'

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { can, OP_CODE, effUnitPrice } from '@/lib/config'
import { openCashDrawer } from '@/lib/drawer'
import { compressImage } from '@/lib/image-compress'
import { mapDish, mapExpense, mapOrder } from '@/lib/orders'
import { supabaseBrowser } from '@/lib/supabase/browser'
import { toast } from '@/lib/toast'
import { enqueueGeneric, flushGeneric, listGeneric, REFUSED_KINDS, removeGeneric, resolveLocalOrderDependents, startAutoSyncGeneric, updateGeneric } from '@/lib/offline/outbox-generic'
import { EXPENSES_LOAD_LIMIT, loadSnapshot, mergeLoadedOrders, ORDERS_LOAD_LIMIT, ORDERS_RECENT_DAYS, saveSnapshot } from '@/lib/offline/cache'
import { newClientRef } from '@/lib/offline/outbox'
import { buildLocalTicket, resolveTicketStaff } from '@/lib/offline/pos-send'
import { registerOpHandler, sendOfflineOp as dispatchSend } from '@/lib/offline/dispatch'
import { applyPaymentOverlays } from '@/lib/offline/overlay'
import { mergePendingOrders, isLocalOrderId, cancelLocalOrderRefs, paymentDependencyRefs, setLocalItemQtyPayload } from '@/lib/offline/pending-orders'
import { MUTATION_KINDS, registerMutationHandlers } from '@/lib/offline/mutation-send'
import { OP_LABEL, probeOps } from '@/lib/offline/ops'
import { applyMutationOverlay } from '@/lib/offline/overlay-mutations'
import { isAutoPrintOn, printLocalTicket } from './PrintStation'

const PosCtx = createContext(null)

// Fluidité (Eod, 20/12 : « pas d'arrêt si le réseau part instantanément ») :
// si le réseau meurt sans que le téléphone le détecte (navigator.onLine
// reste vrai), un envoi peut pendre jusqu'à son délai de 10 s — le bouton
// restait sur « Envoi… » et l'écran semblait figé. On n'attend donc que
// 2,5 s la réponse immédiate : passé ce délai, l'opération est déjà en
// file IndexedDB, on libère l'écran tout de suite (« gardée, elle partira
// seule ») et l'envoi continue en arrière-plan ; s'il aboutit, on retire
// l'entrée de la file (client_ref déduplique côté serveur, aucun doublon).
const SEND_GRACE_MS = 2500
const raceGrace = promise =>
  Promise.race([
    promise.then(v => ({ settled: true, value: v }), e => ({ settled: true, error: e })),
    new Promise(r => setTimeout(() => r({ settled: false }), SEND_GRACE_MS))
  ])

/* ---- Cible d'une mutation (supersede, 20/12) ----
 * Une mutation lente part en file ; si une action contraire sur la MÊME
 * cible arrive ensuite (statut Prêt puis Attente, déplacement T2 puis
 * T3, annulation après un statut…), l'ancienne entrée en file est
 * remplacée (supersede) : sinon elle repartirait à la synchro APRÈS la
 * nouvelle et écraserait le dernier choix. Clé = kind + entité visée ;
 * l'annulation d'une commande remplace toutes ses mutations en file,
 * et toute mutation sur une commande remplace son annulation en file
 * (action contraire). Idem suppression de plat vs disponibilité/édition.
 * Une création (nouveau plat, dépense) n'a pas de cible : jamais remplacée. */
const ORDER_MUTATION_KINDS = ['status', 'cancel_order', 'close_order', 'move_order', 'reassign_order', 'set_note']
const mutationTargetKey = (kind, payload) => {
  const p = payload || {}
  if (ORDER_MUTATION_KINDS.includes(kind)) return p.orderId ? kind + ':' + p.orderId : null
  if (kind === 'item_qty') return p.itemId ? kind + ':' + p.itemId : null
  if (kind === 'dish_toggle' || kind === 'dish_delete') return p.dishId ? kind + ':' + p.dishId : null
  if (kind === 'dish_save') return p.id ? kind + ':' + p.id : null
  if (kind === 'expense_delete') return p.expenseId ? kind + ':' + p.expenseId : null
  return null
}
const mutationConflictKeys = (kind, payload) => {
  const own = mutationTargetKey(kind, payload)
  if (!own) return []
  const entity = own.slice(kind.length + 1)
  const keys = new Set([own])
  if (ORDER_MUTATION_KINDS.includes(kind)) {
    if (kind === 'cancel_order') ORDER_MUTATION_KINDS.forEach(k => keys.add(k + ':' + entity))
    else keys.add('cancel_order:' + entity)
  }
  if (kind === 'dish_delete') { keys.add('dish_toggle:' + entity); keys.add('dish_save:' + entity) }
  if (kind === 'dish_toggle' || kind === 'dish_save') keys.add('dish_delete:' + entity)
  return [...keys]
}

/** Entrées de file qui dépendent d'une commande SERVEUR (annulation,
 *  20/12) : ajouts sur elle, paiements sur elle, mutations sur elle ou
 *  sur ses articles, et transitivement tout ce qui vise ces entrées
 *  (paiement des articles d'un ajout en file, etc.). L'annulation en
 *  file elle-même n'en fait pas partie (actQueued la remplace). */
const serverOrderDependents = (entries, orderId, itemIds) => {
  const direct = e => {
    const p = e?.payload || {}
    if (e.kind === 'order') return p.type === 'add' && p.orderId === orderId
    if (e.kind === 'payment') return p.orderId === orderId || p.resolvedOrderId === orderId
    if (e.kind === 'item_qty') return itemIds.has(p.itemId)
    if (ORDER_MUTATION_KINDS.includes(e.kind)) return e.kind !== 'cancel_order' && p.orderId === orderId
    return false
  }
  const picked = new Map()
  for (const e of entries || []) if (direct(e)) picked.set(e.client_ref, e)
  let grew = true
  while (grew) {
    grew = false
    for (const e of entries || []) {
      if (picked.has(e.client_ref)) continue
      const p = e?.payload || {}
      const hits = [...picked.keys()].some(ref =>
        (p.dependencyClientRefs || []).includes(ref) ||
        p.orderId === 'local-' + ref ||
        p.orderClientRef === ref ||
        String(p.itemId || '').startsWith('local-' + ref + '-') ||
        (p.items || []).some(i => String(i?.id || '').startsWith('local-' + ref + '-'))
      )
      if (hits) { picked.set(e.client_ref, e); grew = true }
    }
  }
  return [...picked.values()]
}

/** Contexte partagé par tous les onglets : données + actions (toutes les actions
 *  repassent par les fonctions SQL sécurisées, jamais par une écriture directe). */
export function usePos() {
  const ctx = useContext(PosCtx)
  if (!ctx) throw new Error('usePos doit être utilisé dans <PosProvider>')
  return ctx
}

export default function PosProvider({ staff, children }) {
  const sb = supabaseBrowser()
  const [orders, setOrders] = useState([])
  const [menu, setMenu] = useState([])
  const [categories, setCategories] = useState([])
  const [expenses, setExpenses] = useState([])
  // Dépenses tronquées par la limite de chargement (20/12) : averti une
  // fois par toast + exposé dans l'api, jamais une disparition silencieuse.
  const [expensesTruncated, setExpensesTruncated] = useState(false)
  const expensesWarned = useRef(false)
  // Commandes tronquées par la limite de chargement (2000 par requête) :
  // averti une fois par toast + bandeau (PosApp), jamais en silence —
  // sinon les chiffres (Stats, reste à encaisser…) sont faux sans le dire.
  const [ordersTruncated, setOrdersTruncated] = useState(false)
  const ordersWarned = useRef(false)
  const noteOrdersTruncated = truncated => {
    setOrdersTruncated(!!truncated)
    if (truncated && !ordersWarned.current) {
      ordersWarned.current = true
      toast('Commandes : limite de ' + ORDERS_LOAD_LIMIT + ' atteinte, les plus anciennes ne sont pas chargées — les chiffres peuvent être incomplets.', 'error')
    } else if (!truncated) {
      ordersWarned.current = false
    }
  }
  const [serveuses, setServeuses] = useState([]) // serveuses actives (rôle serveur) : choix d'attribution
  const [tables, setTables] = useState([])   // liste publique (code + libellé)
  // Articles de cuisine sous leur seuil d'alerte (SQL 21) : affichés en
  // bandeau rouge en haut de l'appli, sur TOUS les profils.
  const [lowStock, setLowStock] = useState([])
  const [qrTables, setQrTables] = useState([]) // resto_tables + qr_token (équipe connectée)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(null)
  // Lectures hors-ligne (Phase 2, 05/12) : quand une lecture serveur échoue,
  // on sert le dernier snapshot local ; offlineSince = heure de la dernière
  // synchro réussie (null = en ligne). Le cache n'est JAMAIS lu en ligne.
  const [offlineSince, setOfflineSince] = useState(null)
  // Miroir ref de offlineSince : le tick (toutes les 2 s) tourne dans un
  // useEffect sans offlineSince en dépendance — sans ce ref, il ne verrait
  // jamais que le réseau est revenu et le bandeau resterait affiché.
  const offlineSinceRef = useRef(null)
  useEffect(() => { offlineSinceRef.current = offlineSince }, [offlineSince])
  const lastNewest = useRef(0)
  const audioCtx = useRef(null)
  const soundOn = useRef(true)

  // Message lisible quand la lecture est refusée : presque toujours une
  // session expirée (ou une adresse d'aperçu Vercel sans session) — l'app
  // tourne alors en anonyme et la base refuse tout. On dit quoi faire
  // au lieu d'afficher le message brut de la base.
  // (Eod, 26/11 : le paiement rapide ne passait plus sur la Liste paiement
  // alors que la liste s'affichait encore — session morte, l'erreur
  // générique « La demande n'a pas abouti » ne disait pas quoi faire.
  // On détecte aussi les erreurs JWT / 401 / expirées.)
  const friendlyError = msg => {
    if (!msg) return null
    if (/permission denied|jwt|expired|invalid token|unauthori[sz]ed|PGRST301|\b401\b/i.test(msg)) return 'Session expirée ou non connectée — verrouillez puis reconnectez-vous avec votre code.'
    return msg
  }

  // Une erreur de session/droits n'est PAS une coupure réseau : on ne la
  // masque jamais derrière le cache (même regex que friendlyError).
  const isSessionError = msg => /permission denied|jwt|expired|invalid token|unauthori[sz]ed|PGRST301|\b401\b/i.test(msg || '')

  const isAdmin = can(staff?.role, 'a')

  // mapOrder + identité client_ref si la vue l'expose : l'overlay d'un
  // paiement en file reconnaît alors SA commande devenue serveur.
  const enrichOrder = row => ({ ...mapOrder(row), clientRef: row.client_ref || null })

  const playTone = useCallback((freq, { at = 0, dur = 0.3, gain = 0.2, type = 'sine' } = {}) => {
    try {
      const AC = window.AudioContext || window.webkitAudioContext
      audioCtx.current = audioCtx.current || new AC()
      const ac = audioCtx.current
      ac.resume()
      const o = ac.createOscillator()
      const g = ac.createGain()
      const t = ac.currentTime + at
      o.type = type
      o.frequency.value = freq
      o.connect(g)
      g.connect(ac.destination)
      g.gain.setValueAtTime(0.0001, t)
      g.gain.exponentialRampToValueAtTime(gain, t + 0.02)
      g.gain.exponentialRampToValueAtTime(0.0001, t + dur)
      o.start(t)
      o.stop(t + dur + 0.02)
    } catch {
      /* audio indisponible */
    }
  }, [])

  /** Petit « ding-ding » : nouvelle commande, pour serveuses / gérant / admin. */
  const beep = useCallback(() => {
    if (!soundOn.current) return
    playTone(880, { at: 0, dur: 0.3, gain: 0.35 })
    playTone(1175, { at: 0.18, dur: 0.3, gain: 0.35 })
  }, [playTone])

  /** ALARME CUISINE — très forte : 3 salves stridentes, répétées 2 fois.
      (Le volume de la télé reste à monter côté cuisine : l'app joue au maximum.) */
  const alarmKitchen = useCallback(() => {
    if (!soundOn.current) return
    for (let round = 0; round < 2; round++) {
      const base = round * 1.4
      ;[0, 0.45, 0.9].forEach((d, i) => {
        playTone(i % 2 ? 1568 : 1046, { at: base + d, dur: 0.28, gain: 0.9, type: 'square' })
      })
    }
  }, [playTone])

  /** Alarme « plat prêt » : carillon montant, fort, deux salves — pour
      prévenir la serveuse. Répété par l'effet ci-dessous tant que
      l'alerte n'est pas arrêtée. */
  const readyChime = useCallback(() => {
    if (!soundOn.current) return
    for (let round = 0; round < 2; round++) {
      const base = round * 1.1
      playTone(660, { at: base, dur: 0.25, gain: 0.8 })
      playTone(880, { at: base + 0.2, dur: 0.25, gain: 0.8 })
      playTone(1318, { at: base + 0.4, dur: 0.4, gain: 0.8 })
    }
  }, [playTone])

  const prevStatus = useRef(new Map())
  const [readyAlerts, setReadyAlerts] = useState([])

  // Opérations hors-ligne en attente d'envoi (Eod, 04/12 commandes,
  // 05/12 paiements) : écrites en IndexedDB avant l'envoi, visibles
  // dans l'onglet Commandes tant qu'elles ne sont pas parties (badge +
  // sections « En attente »). La file mélange les kinds : on sépare
  // l'affichage, sinon la section commandes rendrait des entrées
  // paiement sans tableCode ni items.
  const [pendingOrders, setPendingOrders] = useState([])
  const [pendingPayments, setPendingPayments] = useState([])
  // Mutations hors-ligne en attente (Phase 3) : les 12 kinds de
  // MUTATION_KINDS (statut, quantité, annulation, dépense, plat…).
  // 'pay_whole' et 'stock_move' ne sont JAMAIS en file (voir rapport).
  const [pendingMutations, setPendingMutations] = useState([])
  // Opérations de gestion (stock, clôture, livreurs…) : lib/offline/ops.js.
  const [pendingOps, setPendingOps] = useState([])
  const refreshPending = useCallback(async () => {
    try {
      const all = await listGeneric()
      setPendingOrders(all.filter(e => e.kind === 'order'))
      setPendingPayments(all.filter(e => e.kind === 'payment'))
      setPendingMutations(all.filter(e => MUTATION_KINDS.includes(e.kind)))
      setPendingOps(all.filter(e => e.kind === 'op'))
    } catch {
      // Erreur IndexedDB (listGeneric lève, il ne renvoie plus []) : on
      // GARDE l'affichage actuel, sinon les commandes hors-ligne
      // disparaissent de l'écran (20/12).
    }
  }, [])

  const dismissReady = useCallback(id => {
    setReadyAlerts(list => list.filter(a => a.id !== id))
  }, [])

  /* ---- Envois en vol + annulations locales (20/12) ----
   * inFlightRefs : client_ref des entrées de file en train d'être
   * envoyées (envoi immédiat ou flush de synchro). Annuler localement
   * une entrée en vol ne l'arrêterait pas : la commande « annulée »
   * réapparaîtrait côté serveur à la fin de l'envoi. On BLOQUE donc
   * l'annulation pendant l'envoi (quelques secondes, puis la commande
   * est soit serveur — annulation normale — soit de retour en file).
   * cancelledRefs : entrées retirées volontairement de la file
   * (annulation locale, abandon, supersede, nettoyage de dépendants).
   * Un flush déjà parti tient une copie de la file en mémoire et
   * tenterait encore d'envoyer l'entrée retirée : sendOfflineOp la
   * reconnaît ici et ne l'envoie pas. Persisté en localStorage pour
   * couvrir aussi un autre onglet du même appareil. */
  const inFlightRefs = useRef(new Set())
  const directInFlight = useRef(new Map()) // clé cible mutation -> nb d'envois directs en vol
  const cancelledRefs = useRef(new Set())
  const CANCELLED_KEY = 'dugout:cancelled-refs'
  const readCancelledStore = useCallback(() => {
    try {
      const raw = JSON.parse(localStorage.getItem(CANCELLED_KEY) || '{}')
      return raw && typeof raw === 'object' ? raw : {}
    } catch {
      return {}
    }
  }, [])
  const markCancelled = useCallback(ref => {
    if (!ref) return
    cancelledRefs.current.add(ref)
    try {
      const store = readCancelledStore()
      const now = Date.now()
      for (const k of Object.keys(store)) if (now - store[k] > 7 * 864e5) delete store[k]
      store[ref] = now
      localStorage.setItem(CANCELLED_KEY, JSON.stringify(store))
    } catch { /* mémoire seule */ }
  }, [readCancelledStore])
  const unmarkCancelled = useCallback(ref => {
    if (!ref) return
    cancelledRefs.current.delete(ref)
    try {
      const store = readCancelledStore()
      delete store[ref]
      localStorage.setItem(CANCELLED_KEY, JSON.stringify(store))
    } catch { /* mémoire seule */ }
  }, [readCancelledStore])
  const isCancelledRef = useCallback(
    ref => !!ref && (cancelledRefs.current.has(ref) || !!readCancelledStore()[ref]),
    [readCancelledStore]
  )
  /** Retire des entrées de la file en les marquant annulées (un flush
   *  en cours ne les enverra pas). Renvoie les entrées retirées. */
  const dropQueuedEntries = useCallback(async entries => {
    for (const e of entries || []) {
      markCancelled(e.client_ref)
      await removeGeneric(e.client_ref)
    }
    return entries || []
  }, [markCancelled])
  /** Remet en file des entrées retirées (annulation refusée ensuite :
   *  on restaure l'état d'avant, mêmes client_ref). */
  const restoreQueuedEntries = useCallback(async entries => {
    for (const e of entries || []) {
      unmarkCancelled(e.client_ref)
      try {
        await enqueueGeneric({ kind: e.kind, client_ref: e.client_ref, payload: e.payload })
      } catch { /* file indisponible : l'erreur d'origine est déjà affichée */ }
    }
    if (entries?.length) await refreshPending()
  }, [unmarkCancelled, refreshPending])

  /** Tant qu'une alerte « plat prêt » est affichée, le carillon se
      répète toutes les 3 s : la serveuse l'arrête avec le bouton
      « J'arrive », ou l'alerte part quand la commande quitte « prêt ». */
  useEffect(() => {
    if (!readyAlerts.length) return
    const id = setInterval(readyChime, 3000)
    return () => clearInterval(id)
  }, [readyAlerts, readyChime])

  // Maintien de session (Eod, 25/11) : le jeton d'accès expire après 1 h.
  // Le renouvellement automatique de Supabase ne se déclenche pas quand
  // l'onglet est en arrière-plan ou le PC en veille — d'où le bandeau
  // « Session expirée » en pleine journée. On rafraîchit la session quand
  // l'onglet redevient visible et toutes les 15 min tant que l'appli est
  // ouverte, pour que la session ne meure pas pendant le service.
  useEffect(() => {
    const keepAlive = () => {
      sb?.auth.refreshSession().catch(() => {})
    }
    const onVisible = () => {
      if (document.visibilityState === 'visible') keepAlive()
    }
    document.addEventListener('visibilitychange', onVisible)
    const id = setInterval(keepAlive, 15 * 60 * 1000)
    return () => {
      document.removeEventListener('visibilitychange', onVisible)
      clearInterval(id)
    }
  }, [sb])

  /** Détecte les transitions de statut : un plat qui devient « prêt »
      prévient la serveuse (son + bannière). La cuisine est l'émettrice,
      elle n'est pas alertée. Au premier chargement, on mémorise sans alerter. */
  const detectChanges = useCallback(
    mapped => {
      const isKitchen = staff?.role === 'cuisine'
      const becameReady = []
      for (const o of mapped) {
        const prev = prevStatus.current.get(o.id)
        if (prev !== undefined && prev !== o.status) {
          if (o.status === 'pret' && !isKitchen) becameReady.push(o)
          if (prev === 'pret') setReadyAlerts(list => list.filter(a => a.id !== o.id))
        }
        prevStatus.current.set(o.id, o.status)
      }
      if (becameReady.length) {
        readyChime()
        setReadyAlerts(list => {
          const known = new Set(list.map(a => a.id))
          const fresh = becameReady
            .filter(o => !known.has(o.id))
            .map(o => ({ id: o.id, table: o.table, by: o.by || '', t: Date.now() }))
          return [...list, ...fresh]
        })
      }
    },
    [staff, readyChime]
  )

  /** Recharge uniquement les commandes (léger) : appelée dès que l'empreinte serveur change.
   *  Hors-ligne (Phase 2, 05/12) : lecture serveur en échec → dernier snapshot
   *  local ; succès → écriture cache fire-and-forget + retour en ligne. */
  /** Lecture des commandes : 30 derniers jours (historique) + TOUTES les
   *  commandes encore ouvertes, même plus vieilles (crédit mensuel, reste
   *  oublié) — une commande ouverte ne disparaît jamais de l'écran parce
   *  qu'elle a plus de 30 jours (20/12). Fusion dédupliquée par id. */
  const fetchOrders = useCallback(async () => {
    const since = new Date(Date.now() - ORDERS_RECENT_DAYS * 864e5).toISOString()
    const [recent, open] = await Promise.all([
      sb.from('v_orders_full').select('*').gte('opened_at', since).order('opened_at', { ascending: false }).limit(ORDERS_LOAD_LIMIT),
      sb.from('v_orders_full').select('*').lt('opened_at', since).is('closed_at', null).neq('status', 'annule').order('opened_at', { ascending: false }).limit(ORDERS_LOAD_LIMIT)
    ])
    const error = recent.error || open.error
    if (error) return { data: null, error }
    const truncated =
      (recent.data || []).length >= ORDERS_LOAD_LIMIT || (open.data || []).length >= ORDERS_LOAD_LIMIT
    return { data: mergeLoadedOrders(recent.data, open.data), error: null, truncated }
  }, [sb])

  const loadOrders = useCallback(async () => {
    if (!sb) return
    let o
    try {
      if (navigator.onLine === false) throw new Error('Failed to fetch')
      o = await fetchOrders()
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
          setOrders(snap.data.map(enrichOrder))
          setOfflineSince(snap.saved_at)
          setError(null)
          return
        }
      }
      return setError(friendlyError(o.error.message))
    }
    setError(null)
    setOfflineSince(null)
    noteOrdersTruncated(o.truncated)
    // Écriture cache fire-and-forget : jamais bloquante, jamais d'erreur visible.
    saveSnapshot('orders', o.data)
    const mappedOrders = o.data.map(enrichOrder)
    setOrders(mappedOrders)
    detectChanges(mappedOrders)
    const newest = Math.max(0, ...o.data.filter(x => !x.closed_at).map(x => new Date(x.opened_at).getTime()))
    if (lastNewest.current && newest > lastNewest.current) {
      if (staff?.role === 'cuisine') alarmKitchen()
      else beep()
    }
    if (newest > lastNewest.current) lastNewest.current = newest
  }, [sb, beep, alarmKitchen, detectChanges, staff, fetchOrders])

  const load = useCallback(async () => {
    if (!sb) return
    // Lecture serveur : TOUTE la fonction peut lever (fetch qui jette en
    // cas de coupure réseau) — on attrape ici pour basculer sur le cache.
    let res
    try {
      // Hors-ligne déclaré : copie locale tout de suite, sans attendre les
      // nouveaux essais du client Supabase (plusieurs secondes d'écran vide).
      if (navigator.onLine === false) throw new Error('Failed to fetch')
      res = await Promise.all([
        fetchOrders(),
        sb.from('menu_items').select('id,name,description,category_slug,price,image_url,is_available,sort_order,client_ref').order('sort_order'),
        sb.from('v_tables_public').select('code,label').order('code'),
        // Dépenses : admin ET gérant (lecture is_manager en base) — le
        // gérant fait la clôture, sans les dépenses son attendu tiroir
        // était faux (dépenses espèces jamais déduites).
        can(staff?.role, 'm')
          ? sb.from('expenses').select('id,label,amount,spent_at,client_ref').order('spent_at', { ascending: false }).limit(EXPENSES_LOAD_LIMIT)
          : Promise.resolve({ data: [] }),
        sb.from('resto_tables').select('code,label,seats,qr_token,is_active,zone,pos_x,pos_z').order('code'),
        sb.from('staff').select('id,full_name').eq('role', 'serveur').eq('is_active', true).order('full_name'),
        // Alerte stock cuisine (SQL 21) : silencieux si la fonction n'est
        // pas encore installée — pas de bandeau, pas d'erreur affichée.
        sb.rpc('stock_low_cuisine'),
        sb.from('categories').select('slug,label,icon_url,sort_order').order('sort_order')
      ])
    } catch {
      res = null // réseau coupé : tout vient du cache ci-dessous
    }
    const [o, m, tb, e, rt, sv, ls, cr] = res || [{}, {}, {}, {}, {}, {}, {}, {}]

    const firstError = o.error || m.error || rt.error
    setError(firstError ? friendlyError(firstError.message) : null)

    if (o.data) {
      noteOrdersTruncated(o.truncated)
      const mapped = o.data.map(enrichOrder)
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
        setOrders(snap.data.map(enrichOrder))
        setOfflineSince(snap.saved_at)
        setError(null)
      } else if (!o.error) {
        setError('Pas de connexion internet : vérifiez le Wi-Fi, puis réessayez.')
      }
    }
    if (m.data) {
      // clientRef conservé : l'overlay ne rajoute pas un plat déjà en
      // base sous le même client_ref (insert direct, réponse perdue).
      setMenu(m.data.map(d => ({ ...mapDish(d), clientRef: d.client_ref || null })))
      saveSnapshot('menu', m.data)
    } else {
      const snap = await loadSnapshot('menu')
      if (snap?.data) setMenu(snap.data.map(d => ({ ...mapDish(d), clientRef: d.client_ref || null })))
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
      setTables(rt.data.map(t => ({ code: t.code, label: t.label, seats: t.seats, zone: t.zone, pos_x: t.pos_x, pos_z: t.pos_z, is_active: t.is_active })))
      saveSnapshot('tables', rt.data)
    } else if (tb.data) {
      setTables(tb.data.map(t => ({ code: t.code, label: t.label })))
      saveSnapshot('tables_public', tb.data)
    } else {
      const snap = await loadSnapshot('tables')
      if (snap?.data?.length) {
        setTables(snap.data.map(t => ({ code: t.code, label: t.label, seats: t.seats, zone: t.zone, pos_x: t.pos_x, pos_z: t.pos_z, is_active: t.is_active })))
      } else {
        const snapPub = await loadSnapshot('tables_public')
        if (snapPub?.data) setTables(snapPub.data.map(t => ({ code: t.code, label: t.label })))
      }
    }
    if (e?.data) {
      setExpenses(e.data.map(x => ({ ...mapExpense(x), clientRef: x.client_ref || null })))
      saveSnapshot('expenses', e.data)
      const truncated = can(staff?.role, 'm') && e.data.length >= EXPENSES_LOAD_LIMIT
      setExpensesTruncated(truncated)
      if (truncated && !expensesWarned.current) {
        expensesWarned.current = true
        toast('Dépenses : limite de ' + EXPENSES_LOAD_LIMIT + ' atteinte, les plus anciennes ne sont pas affichées.', 'error')
      } else if (!truncated) {
        expensesWarned.current = false
      }
    } else {
      const snap = await loadSnapshot('expenses')
      if (snap?.data) setExpenses(snap.data.map(x => ({ ...mapExpense(x), clientRef: x.client_ref || null })))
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
      if (snap?.data) setServeuses(snap.data)
    }
    if (!ls?.error && Array.isArray(ls?.data)) {
      setLowStock(ls.data)
      saveSnapshot('lowStock', ls.data)
    } else {
      const snap = await loadSnapshot('lowStock')
      if (snap?.data) setLowStock(snap.data)
    }
    setLoading(false)
  }, [sb, isAdmin, beep, alarmKitchen, detectChanges, staff, fetchOrders])

  // Actualisation toutes les 2 s : on interroge une petite empreinte (orders_signature) et on ne recharge
  // les commandes que si elle change. Menu, tables, dépenses : toutes les 30 s.
  // Si la fonction SQL 10_actualisation.sql n'est pas installée : secours, rechargement toutes les ~6 s.
  const sigRef = useRef('')
  useEffect(() => {
    if (!sb) return
    load()
    let stop = false
    let busy = false
    let n = 0
    const tick = async () => {
      if (stop || busy) return
      busy = true
      try {
        n++
        const { data, error: e } = await sb.rpc('orders_signature')
        if (e) {
          if (n % 3 === 0) await loadOrders()
        } else if (offlineSinceRef.current !== null) {
          /* Réseau revenu (Eod, 05/12) : on recharge une fois — loadOrders()
             réussit en ligne et efface offlineSince, donc le bandeau
             « Hors-ligne » disparaît en ~2 s. Sans ça, il restait affiché
             jusqu'au rechargement complet (toutes les 30 s, n % 15). */
          await loadOrders()
          if (data !== sigRef.current) sigRef.current = data
        } else if (data !== sigRef.current) {
          sigRef.current = data
          await loadOrders()
        }
        if (n % 15 === 0) await load()
      } catch {
        /* réseau coupé en pleine session (Eod, 05/12) : comme pour une
           erreur de signature, on recharge les commandes tous les 3 tours
           (~6 s) — loadOrders() bascule sur le snapshot local et pose
           offlineSince, ce qui affiche le bandeau « Hors-ligne — données
           de HH:MM ». Sans ça, le wifi qui lâche en plein service ne
           montrait rien du tout : l'écran semblait juste figé. */
        if (n % 3 === 0) await loadOrders()
      } finally {
        busy = false
      }
    }
    const id = setInterval(tick, 2000)
    return () => {
      stop = true
      clearInterval(id)
    }
  }, [sb, load, loadOrders])

  /* ---------------- actions ---------------- */
  const act = useCallback(
    async (label, fn) => {
      if (!sb) return
      try {
        const { error: err } = (await fn()) || {}
        if (err) {
          toast(friendlyError(err.message), 'error')
          return false
        }
        try {
          // Un rechargement lent ne doit pas bloquer la confirmation : le
          // bouton restait sur « Envoi… » et la fenêtre ne se fermait pas
          // (ajout sur CD-0150, 24/11 au soir). Au-delà de 4 s on laisse
          // tomber l'attente — le chargement continue en arrière-plan et
          // l'actualisation auto (toutes les 2 s) remet l'écran à jour.
          await Promise.race([load(), new Promise(r => setTimeout(r, 1500))])
        } catch {
          // Écriture réussie mais rechargement raté (réseau coupé) : on ne
          // transforme pas un succès en échec — l'actualisation auto
          // (toutes les 2 s) remettra l'écran à jour.
        }
        if (label) toast(label)
        return true
      } catch (e) {
        // Sans ce garde, une coupure réseau pendant l'appel laissait le
        // bouton « Enregistrement… » bloqué pour toujours (le paiement par
        // produit restait coincé sur Kenza, 23/11 au soir).
        // Session morte (Eod, 26/11) : l'appel lève une erreur JWT / 401 —
        // on dit clairement de se reconnecter au lieu du message générique.
        // Ne pas accuser la connexion du client quand il en a une : une
        // demande peut échouer alors que le Wi-Fi marche (serveur
        // injoignable un instant, réponse perdue). Le message dit donc ce
        // qu'il faut faire : vérifier si c'est passé, puis réessayer.
        const sessionMsg = friendlyError(e?.message || e?.statusText || '')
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
    },
    [sb, load]
  )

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
   *  JAMAIS en file : le renvoi échouerait pareil.
   *  ANTI-DOUBLON (20/12) : le client_ref est tiré AVANT l'essai direct
   *  et passé à fn(clientRef) — dépense / nouveau plat l'insèrent en
   *  base ; si la réponse se perd et que la mutation part en file, elle
   *  garde LE MÊME client_ref et l'upsert de synchro retrouve la ligne
   *  déjà créée au lieu d'en créer une deuxième.
   *  Cible locale (commande/article en file, id local-…) : pas d'essai
   *  direct (la base ne la connaît pas), file + dépendance seulement.
   *  Stock / pay_whole : refusés, jamais en file, jamais envoyés. */
  const actQueued = useCallback(async (label, kind, payload, fn) => {
    if (!sb) return false
    if (REFUSED_KINDS.includes(kind)) {
      toast('Hors-ligne : le stock reste en ligne, cette opération n’est pas mise en file.', 'error')
      return false
    }
    const clientRef = newClientRef()
    const offlineNow = typeof navigator !== 'undefined' && navigator.onLine === false
    const localTarget = [payload?.orderId, payload?.itemId, payload?.dishId, payload?.expenseId, payload?.id]
      .some(v => typeof v === 'string' && v.startsWith('local-'))
    // SUPERSEDE même cible (20/12) : une mutation lente déjà en file sur
    // cette cible est remplacée par la nouvelle action — sinon elle
    // repartirait à la synchro après elle et écraserait le dernier
    // choix. Si l'ancienne est EN VOL (flush en cours), on ne peut pas
    // la retirer : la nouvelle part en file DERRIÈRE elle (jamais en
    // direct devant), l'ordre d'arrivée est préservé. Si un envoi
    // DIRECT contraire est encore en vol (réseau lent, pas encore en
    // file), on bloque brièvement : impossible de garantir l'ordre.
    const conflictKeys = mutationConflictKeys(kind, payload)
    const ownKey = mutationTargetKey(kind, payload)
    if (conflictKeys.some(k => directInFlight.current.get(k))) {
      toast('Modification en cours d’envoi : réessayez dans un instant.', 'error')
      return false
    }
    let superseded = []
    let forceQueue = false
    if (conflictKeys.length) {
      try {
        const queued = await listGeneric()
        const conflicts = queued.filter(e => conflictKeys.includes(mutationTargetKey(e.kind, e.payload)))
        if (conflicts.some(e => inFlightRefs.current.has(e.client_ref))) {
          forceQueue = true
        } else if (conflicts.length) {
          superseded = await dropQueuedEntries(conflicts)
          await refreshPending()
        }
      } catch {
        // File illisible : on garde le comportement actuel (l'envoi
        // direct / la mise en file décideront), sans rien retirer.
      }
    }
    if (!payload?.needsPhoto && !offlineNow && !localTarget && !forceQueue) {
      try {
        // 2,5 s max d'attente (fluidité 20/12) : réseau mort en silence =
        // on met en file tout de suite, l'appel direct continue derrière
        // (les mutations sont rejouables sans doublon, comme après une
        // réponse perdue).
        const direct = fn(clientRef)
        direct?.catch?.(() => {})
        if (ownKey) {
          directInFlight.current.set(ownKey, (directInFlight.current.get(ownKey) || 0) + 1)
          const release = () => {
            const n = (directInFlight.current.get(ownKey) || 1) - 1
            if (n > 0) directInFlight.current.set(ownKey, n)
            else directInFlight.current.delete(ownKey)
          }
          Promise.resolve(direct).then(release, release)
        }
        const raced = await raceGrace(Promise.resolve(direct))
        if (!raced.settled) throw new Error('Délai dépassé')
        if (raced.error) throw raced.error
        const { error: err } = raced.value || {}
        if (err) {
          // Supabase RENVOIE l'erreur réseau ({ error }) au lieu de la
          // lever : sans ce test, une annulation hors-ligne affichait
          // une erreur et ne partait jamais en file (Eod, 20/12).
          if (/failed to fetch|networkerror|network request failed|load failed/i.test(err.message || '')) {
            throw new Error('failed to fetch')
          }
          toast(friendlyError(err.message), 'error')
          await restoreQueuedEntries(superseded)
          return false
        }
        try {
          await Promise.race([load(), new Promise(r => setTimeout(r, 1500))])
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
          await restoreQueuedEntries(superseded)
          return false
        }
        // Échec réseau : on tombe dans la file ci-dessous.
      }
    }
    try {
      const entry = await enqueueGeneric({ kind, client_ref: clientRef, payload })
      // Affichage immédiat de l'overlay, même si la relecture IndexedDB
      // échoue ensuite (refreshPending conserve alors cet affichage).
      setPendingMutations(prev => (prev.some(e => e.client_ref === clientRef) ? prev : [...prev, entry]))
      await refreshPending()
      toast('Hors-ligne : ' + (QUEUE_LABEL[kind] || 'Modification') + ' gardé, il partira seul dès que le réseau revient.')
      return true
    } catch {
      toast('Pas de connexion internet : vérifiez le Wi-Fi, puis réessayez.', 'error')
      await restoreQueuedEntries(superseded)
      return false
    }
  }, [sb, load, refreshPending, dropQueuedEntries, restoreQueuedEntries])

  /* ---------------- commandes hors-ligne (Eod, 04/12) ----------------
   * « Même si le wifi est éteint je veut les commandes passe » : la
   * commande est écrite en IndexedDB AVANT l'envoi (elle survit à une
   * fermeture de l'appli), puis envoyée ; en cas d'échec, la file
   * réessaie seule (30 s + retour du réseau). Chaque opération porte
   * un client_ref unique : le serveur déduplique (SQL 34) — un renvoi
   * après une réponse perdue ne crée jamais de doublon.
   * Ticket : quand cet appareil imprime (Primax, « Impression auto »
   * ON), le bon cuisine + le ticket client sortent EN LOCAL dès la
   * prise de commande, sans attendre le réseau ; le bon créé à la
   * synchro est alors marqué déjà imprimé (p_ticket_printed) pour ne
   * pas être réimprimé. Sur les téléphones (impression OFF), rien ne
   * sort en local : le ticket s'imprime sur le Primax après la synchro.
   */
  // Envoi d'une opération de la file : le dispatch route par kind
  // (order → sendPosOrderOp, payment → sendPaymentOp, phases suivantes
  // via registerOpHandler — lib/offline/dispatch.js).
  const sendOfflineOp = useCallback(async entry => {
    // Entrée annulée localement après la lecture de la file par un
    // flush (annulation locale, abandon, supersede, nettoyage) : ne
    // jamais l'envoyer, sinon la commande/modification « annulée »
    // réapparaîtrait côté serveur. ok:true = le flush la retire de la
    // file sans la compter refusée ; ses dépendants ont été annulés
    // avec elle et seront sautés de la même façon.
    if (entry?.client_ref && isCancelledRef(entry.client_ref)) {
      return { ok: true, cancelledLocally: true }
    }
    if (entry?.client_ref) inFlightRefs.current.add(entry.client_ref)
    try {
      const res = await dispatchSend(sb, entry)
      // Annulée PENDANT l'envoi (autre onglet : ici l'annulation est
      // bloquée en vol) mais la commande est quand même créée côté
      // serveur : réconcilier en mettant son annulation en file.
      if (
        entry?.kind === 'order' &&
        entry?.payload?.type !== 'add' &&
        res?.orderId &&
        isCancelledRef(entry.client_ref)
      ) {
        try {
          await enqueueGeneric({ kind: 'cancel_order', client_ref: newClientRef(), payload: { orderId: res.orderId } })
          await refreshPending()
        } catch { /* la commande réapparaîtra dans la liste, annulable à la main */ }
        return res
      }
      // Commande synchronisée (id serveur connu, même si le déstockage
      // doit être rejoué) : réécrire cet id exact dans les paiements /
      // ajouts / mutations en file qui dépendent d'elle.
      if (entry?.kind === 'order' && res?.orderId) {
        try {
          await resolveLocalOrderDependents(entry.client_ref, res.orderId)
        } catch { /* repli : résolution par client_ref exact (pay-send) */ }
      }
      return res
    } finally {
      if (entry?.client_ref) inFlightRefs.current.delete(entry.client_ref)
    }
  }, [sb, isCancelledRef, refreshPending])

  // Handlers des autres mutations (Phase 3) : le dispatch route chaque
  // kind vers sendMutationOp (lib/offline/mutation-send.js). Sans ça,
  // dispatch renverrait 400 « kind sans envoyeur » et la file
  // supprimerait les mutations au lieu de les envoyer.
  useEffect(() => {
    if (!sb) return
    registerMutationHandlers(registerOpHandler, sb)
    probeOps(sb)
    if (navigator.onLine && 'serviceWorker' in navigator) {
      navigator.serviceWorker.ready.then(reg => reg.active?.postMessage({
        type: 'cache-pos',
        assets: performance.getEntriesByType('resource').map(r => new URL(r.name)).filter(u => u.origin === location.origin && u.pathname.startsWith('/_next/static/')).map(u => u.pathname)
      })).catch(() => {})
    }
    const onQueued = e => {
      refreshPending()
      if (e.detail && navigator.onLine === false) toast('Hors-ligne : ' + (OP_LABEL[e.detail] || 'Opération') + ' gardé, envoi automatique au retour du réseau.')
    }
    const onOnline = () => probeOps(sb)
    window.addEventListener('ridwane:queued', onQueued)
    window.addEventListener('online', onOnline)
    return () => {
      window.removeEventListener('ridwane:queued', onQueued)
      window.removeEventListener('online', onOnline)
    }
  }, [sb, refreshPending])

  // Synchro auto de la file : au démarrage, toutes les 30 s et au
  // retour du réseau. Après un envoi, on recharge les commandes pour
  // les afficher (l'actualisation auto toutes les 2 s le ferait aussi).
  useEffect(() => {
    if (!sb) return
    const stop = startAutoSyncGeneric(sendOfflineOp, async r => {
      await refreshPending()
      if (r.sent) loadOrders()
      if (r.rejected) toast(r.rejected + ' opération(s) refusée(s) par le serveur à la synchro : vérifiez Commandes et Liste paiement.', 'error')
    })
    refreshPending()
    const id = setInterval(refreshPending, 5000)
    return () => {
      stop()
      clearInterval(id)
    }
  }, [sb, sendOfflineOp, refreshPending, loadOrders])

  /** Renvoie maintenant les opérations en attente (bouton « Renvoyer »). */
  const retryPending = useCallback(async () => {
    const r = await flushGeneric(sendOfflineOp, { force: true })
    await refreshPending()
    if (r.storageError) {
      // IndexedDB illisible : rien n'a été envoyé ni supprimé, l'écran
      // garde les opérations affichées (refreshPending ne les efface pas).
      toast('Stockage local indisponible : les opérations en attente sont conservées à l’écran, réessayez.', 'error')
    } else if (r.rejected) {
      loadOrders()
      toast(r.rejected + ' opération(s) refusée(s) par le serveur : vérifiez Commandes et Liste paiement.', 'error')
    } else if (r.sent) {
      loadOrders()
      toast(r.sent + ' opération(s) envoyée(s)')
    } else if (r.failed) {
      toast('Toujours sans réseau : ' + r.remaining + ' opération(s) en attente.', 'error')
    } else if (r.waiting) {
      toast(r.waiting + ' opération(s) en attente de leur commande : elles partiront dès qu’elle sera synchronisée.', 'error')
    }
    return r
  }, [sendOfflineOp, refreshPending, loadOrders])

  /** Abandonne un paiement en conflit (bouton « Abandonner » de la
   *  section « Paiements en attente ») : l'article a été payé ailleurs,
   *  ce paiement ne partira jamais — on le retire de la file après
   *  vérification par l'utilisateur (la confirmation est dans l'UI). */
  const abandonPending = useCallback(async clientRef => {
    // Envoi en vol : abandonner maintenant ne l'arrêterait pas (il
    // aboutirait quand même) — on bloque, réessayer dans un instant.
    if (inFlightRefs.current.has(clientRef)) {
      toast('Synchronisation en cours : réessayez dans un instant.', 'error')
      return
    }
    try {
      // Marquée annulée avant le retrait : un flush déjà parti, qui
      // tient une copie de la file, ne l'enverra pas.
      markCancelled(clientRef)
      await removeGeneric(clientRef)
    } catch {
      toast('Stockage local indisponible : le paiement en conflit est conservé à l’écran.', 'error')
      return
    }
    await refreshPending()
  }, [refreshPending, markCancelled])

  /**
   * Envoie une commande (nouvelle ou ajout) via la file hors-ligne.
   * payload = { type:'new'|'add', tableCode, orderId?, orderStatus?,
   *             items:[{menu_item_id, qty, note, name, price}], note,
   *             byStaffId?, tableLabel? }.
   * Retour : { ok, queued, orderId? } — ok = envoyée, queued = gardée
   * en file (la commande est prise en compte, elle partira seule).
   */
  const sendOfflineOrder = useCallback(async rawPayload => {
    // Heure de création LOCALE figée dès la prise de commande : envoyée
    // en p_created_at à la synchro, la commande garde sa période.
    const payload = { ...rawPayload, createdAt: rawPayload?.createdAt || Date.now() }
    const clientRef = newClientRef()
    let entry
    try {
      entry = await enqueueGeneric({ kind: 'order', client_ref: clientRef, payload })
    } catch {
      // IndexedDB indisponible (navigateur privé…) : on tente l'envoi
      // direct, comme avant — sans file, pas de hors-ligne possible.
      toast('Stockage local indisponible : envoi direct, sans file hors-ligne.', 'error')
      const res = await sendOfflineOp({ client_ref: clientRef, kind: 'order', payload, tries: 0, created_at: payload.createdAt })
      if (res.ok) {
        try {
          await Promise.race([load(), new Promise(r => setTimeout(r, 1500))])
        } catch {}
        toast('Commande enregistrée')
        return { ok: true, queued: false, orderId: res.orderId || null }
      }
      toast('La demande n’a pas abouti : vérifiez dans la liste si elle est passée, puis réessayez si besoin.', 'error')
      return { ok: false, queued: false }
    }
    // Affichage immédiat dans Commandes / Liste paiement, sans attendre
    // la relecture IndexedDB (Eod, 20/12 : hors-ligne, ça n'apparaissait pas).
    setPendingOrders(prev => (prev.some(e => e.client_ref === clientRef) ? prev : [...prev, entry]))
    await refreshPending()
    const willPrint = isAutoPrintOn()
    // Le ticket local porte le nom de la serveuse ATTRIBUÉE (quand
    // l'admin ou le gérant saisit à sa place), pas celui de l'utilisateur
    // connecté — comme le bon en ligne, qui prend le nom du p_by.
    const ticketStaff = resolveTicketStaff(payload, staff, serveuses)
    // Impression locale (Primax) : le ticket sort sans attendre le
    // réseau. On marque l'entrée pour que le bon créé à la synchro ne
    // soit pas réimprimé (SQL 34, p_ticket_printed).
    const printLocal = async () => {
      try {
        const { ticket, order } = buildLocalTicket({ ...entry, printedLocally: true }, ticketStaff)
        printLocalTicket(ticket, order)
        await updateGeneric(clientRef, { printedLocally: true })
        await refreshPending()
      } catch {
        /* l'impression locale ne doit jamais bloquer la commande */
      }
    }
    // Réseau coupé : on garde la commande en file et on imprime en local.
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      if (willPrint) await printLocal()
      toast('Hors-ligne : commande gardée, elle partira seule dès que le réseau revient.')
      return { ok: false, queued: true }
    }
    // Envoi immédiat, 2,5 s d'attente max à l'écran (fluidité 20/12) —
    // avec p_ticket_printed = on imprimera en local si l'envoi réussit
    // (ticket déjà sorti = pas de doublon). Sans réponse dans le délai :
    // commande gardée en file, ticket local, écran libéré ; l'envoi
    // continue en arrière-plan et retire l'entrée s'il aboutit.
    const sendPromise = sendOfflineOp({ ...entry, printedLocally: willPrint })
    const raced = await raceGrace(sendPromise)
    if (!raced.settled) {
      sendPromise
        .then(async r => {
          if (r?.ok || r?.status === 400) {
            await removeGeneric(clientRef).catch(() => {})
            await refreshPending().catch(() => {})
            if (r?.ok) loadOrders()
          }
        })
        .catch(() => {})
      if (willPrint) await printLocal()
      toast('Réseau lent ou coupé : commande gardée, elle partira seule dès que le réseau revient.')
      return { ok: false, queued: true }
    }
    const res = raced.value || { ok: false, status: 500 }
    if (res.cancelledLocally) {
      // Annulée localement avant l'envoi : pas de ticket, pas de
      // « Commande enregistrée » — elle n'est jamais partie.
      await refreshPending()
      return { ok: false, queued: false, cancelled: true }
    }
    if (res.ok) {
      if (willPrint) await printLocal()
      await removeGeneric(clientRef)
      await refreshPending()
      try {
        await Promise.race([load(), new Promise(r => setTimeout(r, 1500))])
      } catch {
        // Écriture réussie mais rechargement raté : l'actualisation auto
        // (toutes les 2 s) remettra l'écran à jour.
      }
      toast('Commande enregistrée')
      if (res.stockAlerts?.length) toast('Stock bas : ' + res.stockAlerts.map(a => `${a.ingredient} (${a.remaining} ${a.unit})`).join(', '), 'error')
      return { ok: true, queued: false, orderId: res.orderId || null }
    }
    if (res.sessionError) {
      toast('Session expirée — verrouillez puis reconnectez-vous avec votre code, la commande partira ensuite.', 'error')
      return { ok: false, queued: true }
    }
    if (res.status === 400) {
      // Refusée par la validation : elle ne partira jamais — on la retire.
      await removeGeneric(clientRef)
      await refreshPending()
      toast('Commande refusée : vérifiez les articles et réessayez.', 'error')
      return { ok: false, queued: false }
    }
    // Échec réseau / délai dépassé / attente de dépendance (ajout sur
    // une commande locale pas encore synchronisée : jamais fusionné
    // dans une autre commande de la table) / déstockage à rejouer :
    // l'entrée reste en file, le ticket sort en local pour la cuisine.
    if (willPrint) await printLocal()
    toast(
      res.waiting
        ? 'Hors-ligne : ajout gardé, il partira dès que sa commande sera synchronisée.'
        : res.stockPending
          ? 'Commande enregistrée : déstockage gardé, il sera rejoué seul.'
          : 'Réseau lent ou coupé : commande gardée, elle partira seule dès que le réseau revient.'
    )
    return { ok: false, queued: true, orderId: res.orderId || null }
  }, [sb, staff, serveuses, load, loadOrders, refreshPending, sendOfflineOp])

  const api = useMemo(
    () => ({
      staff,
      isAdmin,
      // Commandes affichées = base + overlay des paiements en file
      // (Eod, 05/12) : un paiement gardé hors-ligne apparaît payé
      // (paidQty, Reste) tant qu'il n'est pas synchronisé — sinon la
      // serveuse pourrait l'encaisser une deuxième fois. L'overlay ne
      // lit QUE la file : une fois l'entrée envoyée elle disparaît de
      // la file, et la base connaît alors le paiement — pas de double
      // comptage. Les entrées en conflit ne sont pas appliquées.
      // Données affichées = base + overlay paiements (Phase 1) + overlay
      // mutations (Phase 3). Les deux overlays ne lisent QUE la file :
      // une fois l'entrée envoyée elle disparaît de la file et la base
      // reprend la main — pas de double comptage.
      // Commandes en file hors-ligne fusionnées comme de vraies
      // commandes (Eod, 20/12) : visibles et payables dans Commandes
      // et Liste paiement même sans réseau ; dès la synchro, l'entrée
      // quitte la file et la commande serveur prend sa place (jamais
      // de doublon).
      ...applyMutationOverlay(
        mergePendingOrders(orders, pendingOrders, { staffName: staff?.full_name, serveuses }).map(o =>
          applyPaymentOverlays(o, pendingPayments)
        ),
        expenses,
        menu,
        pendingMutations
      ),
      categories,
      serveuses,
      // Vrai si les dépenses chargées atteignent EXPENSES_LOAD_LIMIT
      // (les plus anciennes ne sont pas affichées — averti par toast).
      expensesTruncated,
      // Vrai si les commandes chargées atteignent ORDERS_LOAD_LIMIT (2000).
      ordersTruncated,
      // Choix de la serveuse attributaire (à la prise de commande et dans
      // la fenêtre « Modifier ») : admin, gérant et compte partagé Serveur.
      // La serveuse, sur son propre compte, n'ont pas ce choix.
      canPickServeuse:
        staff?.role === 'admin' ||
        staff?.role === 'gerant' ||
        (staff?.role === 'serveur' && staff?.full_name === 'Serveur'),
      pickServeuses: (serveuses || []).filter(s => s.full_name !== 'Serveur'),
      tables,
      qrTables,
      // Articles de cuisine sous leur seuil (SQL 21) — bandeau rouge en haut.
      lowStock,
      loading,
      error,
      refresh: load,
      beep,
      readyAlerts,
      dismissReady,
      // Commandes hors-ligne en attente d'envoi (Eod, 04/12).
      pendingOrders,
      // Paiements hors-ligne en attente d'envoi (Eod, 05/12, phase 1).
      pendingPayments,
      pendingPaymentsCount: pendingPayments.length,
      // Mutations hors-ligne en attente d'envoi (Eod, 05/12, phase 3).
      pendingMutations,
      pendingMutationsCount: pendingMutations.length,
      pendingOps,
      pendingCount: pendingOrders.length + pendingPayments.length + pendingMutations.length + pendingOps.length,
      // Lectures hors-ligne (Phase 2, 05/12) : heure de la dernière synchro
      // réussie (null = en ligne) ; les composants affichent le bandeau.
      offlineSince,
      offline: offlineSince !== null,
      refreshPending,
      retryPending,
      abandonPending,

      /** Prise de commande par l'équipe (serveur, gérant, admin). lines = [{ id, qty, note? }]
       *  byStaffId (optionnel) : id de la serveuse à qui attribuer la commande
       *  (l'admin / le gérant saisit la commande à sa place). Sans lui, la
       *  commande est attribuée à celui qui la saisit. Le paramètre p_by
       *  n'est envoyé que si une serveuse est choisie : sans le SQL 14, un
       *  appel avec p_by échouerait (fonction 4 arguments inconnue).
       *  Hors-ligne (Eod, 04/12) : la commande passe par la file
       *  (sendOfflineOrder) — elle part même sans réseau, sans doublon.
       *  Le nom et le prix de chaque article sont joints pour le ticket
       *  local (Lia ne les passe pas) ; le menu sert de repli.
       *  Retour : { ok, queued, orderId? } — ok = envoyée, queued =
       *  gardée en file (elle partira seule). */
      placeOrder: (tableCode, lines, note, byStaffId) =>
        sendOfflineOrder({
          type: 'new',
          tableCode,
          items: lines.map(l => {
            const m = menu.find(x => x.id === l.id)
            return { menu_item_id: l.id, qty: l.qty, note: l.note || null, name: l.name || m?.name || 'Article', price: l.price ?? m?.price ?? 0 }
          }),
          note: note || null,
          byStaffId: byStaffId || null,
          tableLabel: (tables.find(t => t.code === tableCode)?.label) || tableCode
        }),

      /** Ajout de produits à une commande déjà lancée (serveur, gérant, admin).
       *  L'ajout vise CETTE commande exacte (orderId serveur ->
       *  staff_add_items_to_order supposé, pos-send) — jamais la commande
       *  ouverte de la table par fusion. Si la commande est encore locale
       *  (en file), l'ajout attend sa synchro en file (dépendance).
       *  Déstockage : staff_deduct_recipe supposé idempotent, rappelé par
       *  pos-send après l'ajout comme après la création, renvois compris.
       *  Si la commande était « Prêt », elle repasse en « Attente » pour que
       *  la cuisine prépare les nouveaux produits.
       *  Hors-ligne (Eod, 04/12) : même file que la création
       *  (sendOfflineOrder). Retour : { ok, queued, orderId? }. */
      addItems: (order, lines, note) =>
        sendOfflineOrder({
          type: 'add',
          tableCode: order.tableCode,
          orderId: order.id,
          orderStatus: order.status,
          items: lines.map(l => {
            const m = menu.find(x => x.id === l.id)
            return { menu_item_id: l.id, qty: l.qty, note: l.note || null, name: l.name || m?.name || 'Article', price: l.price ?? m?.price ?? 0 }
          }),
          note: note || null,
          tableLabel: order.table || order.tableCode
        }),

      setStatus: (order, nextLabel) => {
        const status = { Attente: 'attente', Prêt: 'pret', Servi: 'servi' }[nextLabel]
        return actQueued('Statut mis à jour', 'status', { orderId: order, status }, () =>
          sb.rpc('staff_set_status', { p_order: order, p_status: status })
        )
      },

      pay: (orderId, amount, method, phone) =>
        act('Paiement enregistré', () =>
          sb.rpc('staff_record_payment', {
            p_order: orderId,
            p_amount: Number(amount),
            p_method: method,
            p_phone: phone || null
          })
        ),

      /** Paiement par produit, hors-ligne (Eod, 05/12, phase 1) : le
       *  paiement est écrit en file IndexedDB AVANT l'envoi (comme les
       *  commandes), puis envoyé immédiatement. items = [{ id, qty,
       *  takeaway? }], payments = [{ method (libellé FR), amount, phone }].
       *  Un produit payé « importé » coûte 60 MRU (TAKEAWAY_PRICE, SQL 19).
       *  En ligne, rien ne change : envoi direct par RPC comme avant
       *  (mêmes toasts, même tiroir), l'écriture en file est instantanée
       *  et invisible, la confirmation n'attend pas la file. Hors-ligne
       *  ou en échec, le paiement est gardé : l'overlay l'affiche comme
       *  payé (Reste à jour, pas de double encaissement) et il partira
       *  seul au retour du réseau, sans jamais se doubler (SQL 35,
       *  client_ref). Le tiroir s'ouvre aussi en local : l'argent est
       *  bien reçu, même sans réseau (pont localhost:8787 du Primax).
       *  Retour : true = paiement pris en compte (envoyé ou gardé) —
       *  les fenêtres se ferment ; false = refusé par la validation
       *  (la fenêtre reste ouverte pour corriger). */
      payItems: async (orderId, items, payments) => {
        // Commande encore en file hors-ligne (id local-…) ou articles
        // ajoutés hors-ligne : le paiement dépend des entrées de file
        // propriétaires (dependencyClientRefs) et ne part qu'après leur
        // synchro, vers la commande EXACTE (resolvedOrderId réécrit dans
        // la file, ou client_ref exact) — jamais une autre commande de
        // la même table avec le même plat (pay-send, flushGeneric).
        const order =
          orders.find(o => o.id === orderId) ||
          mergePendingOrders(orders, pendingOrders, { staffName: staff?.full_name, serveuses }).find(o => o.id === orderId)
        const clientRef = newClientRef()
        const dependencyClientRefs = paymentDependencyRefs(items, pendingOrders)
        if (isLocalOrderId(orderId)) {
          const ref = order?.clientRef || orderId.slice(6)
          if (!dependencyClientRefs.includes(ref)) dependencyClientRefs.push(ref)
        }
        const payload = {
          orderId,
          orderClientRef: isLocalOrderId(orderId) ? order?.clientRef || orderId.slice(6) : null,
          // Id serveur exact seulement si la commande/les articles sont
          // locaux ; un paiement normal sur commande serveur garde son
          // chemin direct inchangé.
          resolvedOrderId: order?.resolvedOrderId ||
            (items.some(i => String(i.id || '').startsWith('local-')) && !isLocalOrderId(orderId) ? orderId : null),
          dependencyClientRefs,
          tableCode: order?.tableCode || '',
          tableLabel: order?.table || order?.tableCode || '',
          byName: staff?.full_name || '',
          items: items.map(i => {
            const line = order?.items?.find(x => x.id === i.id)
            return { id: i.id, menu_item_id: line?.menu_item_id || null, note: line?.note || '', qty: i.qty, takeaway: !!i.takeaway, name: line?.name || 'Article', price: line ? effUnitPrice(line) : 0 }
          }),
          payments: payments.map(p => ({
            method: OP_CODE[p.method] || p.method,
            amount: Number(p.amount),
            phone: p.phone || null
          }))
        }
        let entry
        try {
          entry = await enqueueGeneric({ kind: 'payment', client_ref: clientRef, payload })
        } catch {
          // IndexedDB indisponible (navigateur privé…) : on tente l'envoi
          // direct, comme avant — sans file, pas de hors-ligne possible.
          const res = await sendOfflineOp({ client_ref: clientRef, kind: 'payment', payload, tries: 0 })
          if (res.ok) {
            try {
              await Promise.race([load(), new Promise(r => setTimeout(r, 1500))])
            } catch {}
            toast('Paiement enregistré')
            openCashDrawer()
            return true
          }
          toast(friendlyError(res.error) || 'Paiement refusé.', 'error')
          return false
        }
        // Overlay immédiat, même si la relecture IndexedDB échoue ensuite.
        setPendingPayments(prev => (prev.some(e => e.client_ref === clientRef) ? prev : [...prev, entry]))
        await refreshPending()
        // Réseau coupé, ou commande/ajout dont dépend ce paiement encore
        // en file : on garde le paiement en file (overlay + tiroir local),
        // la synchro enverra la commande d'abord, puis ce paiement vers
        // elle exactement. Jamais d'envoi immédiat vers une autre commande.
        let dependencyQueued = false
        if (dependencyClientRefs.length) {
          try {
            const queuedRefs = new Set((await listGeneric()).map(e => e.client_ref))
            dependencyQueued = dependencyClientRefs.some(ref => queuedRefs.has(ref))
          } catch {
            dependencyQueued = true // file illisible : on attend, on ne devine pas
          }
        }
        if (dependencyQueued || (typeof navigator !== 'undefined' && navigator.onLine === false)) {
          openCashDrawer()
          toast('Hors-ligne : paiement gardé, il partira seul dès que le réseau revient.')
          return true
        }
        // Envoi immédiat, 2,5 s d'attente max à l'écran (fluidité 20/12) :
        // sans réponse, paiement gardé en file (overlay + tiroir local),
        // écran libéré, envoi poursuivi en arrière-plan.
        const sendPromise = sendOfflineOp({ ...entry })
        const raced = await raceGrace(sendPromise)
        if (!raced.settled) {
          sendPromise
            .then(async r => {
              if (r?.ok || r?.status === 400) {
                await removeGeneric(clientRef).catch(() => {})
                await refreshPending().catch(() => {})
                if (r?.ok) loadOrders()
              }
            })
            .catch(() => {})
          openCashDrawer()
          toast('Hors-ligne : paiement gardé, il partira seul dès que le réseau revient.')
          return true
        }
        const res = raced.value || { ok: false, status: 500 }
        if (res.cancelledLocally) {
          await refreshPending()
          return false
        }
        if (res.ok) {
          await removeGeneric(clientRef)
          await refreshPending()
          try {
            await Promise.race([load(), new Promise(r => setTimeout(r, 1500))])
          } catch {
            // Écriture réussie mais rechargement raté : l'actualisation
            // auto (toutes les 2 s) remettra l'écran à jour.
          }
          toast('Paiement enregistré')
          openCashDrawer()
          return true
        }
        if (res.sessionError) {
          // Session expirée : le paiement est gardé en file, il partira
          // après reconnexion (le tiroir s'ouvre : l'argent est reçu).
          openCashDrawer()
          toast('Session expirée — verrouillez puis reconnectez-vous avec votre code, le paiement partira ensuite.', 'error')
          return true
        }
        if (res.status === 400) {
          // Refusé par la validation : il ne partira jamais — on le retire.
          await removeGeneric(clientRef)
          await refreshPending()
          toast(friendlyError(res.error) || 'Paiement refusé : vérifiez les articles et réessayez.', 'error')
          return false
        }
        if (res.conflict) {
          // Article payé ailleurs entre-temps : le paiement est gardé,
          // marqué en conflit, jamais repayé — voir « Paiements en
          // attente » pour l'abandonner après vérification.
          openCashDrawer()
          await refreshPending()
          toast('Conflit : cet article a déjà été payé ailleurs — voir « Paiements en attente ».', 'error')
          return true
        }
        // Échec réseau / délai dépassé : le paiement reste en file,
        // l'overlay l'affiche comme payé, le tiroir s'ouvre en local.
        openCashDrawer()
        toast('Hors-ligne : paiement gardé, il partira seul dès que le réseau revient.')
        return true
      },

      removeOrder: async (id) => {
        // Commande encore en file hors-ligne : elle n'est jamais partie
        // au serveur, annuler = retirer son entrée (et ses paiements /
        // ajouts en file). Sans ça, l'annulation visait un id local
        // inconnu de la base et ne partait pas (Eod, 20/12).
        if (isLocalOrderId(id)) {
          let refs
          try {
            refs = cancelLocalOrderRefs(await listGeneric(), id)
          } catch {
            // File illisible : on ne prétend pas annulée, l'écran garde
            // la commande affichée (refreshPending ne l'efface pas).
            toast('Stockage local indisponible : commande conservée à l’écran, réessayez.', 'error')
            return false
          }
          // Envoi en vol (commande ou un de ses dépendants) : annuler
          // maintenant ne l'arrêterait pas, la commande réapparaîtrait
          // côté serveur. On bloque quelques secondes ; ensuite elle
          // est serveur (annulation normale) ou de retour en file.
          if (refs.some(ref => inFlightRefs.current.has(ref))) {
            toast('Commande en cours d’envoi : réessayez dans un instant.', 'error')
            return false
          }
          try {
            // Marquées annulées avant le retrait : un flush déjà parti
            // (copie de la file en mémoire) ne les enverra pas.
            for (const ref of refs) {
              markCancelled(ref)
              await removeGeneric(ref)
            }
          } catch {
            toast('Stockage local indisponible : commande conservée à l’écran, réessayez.', 'error')
            return false
          }
          await refreshPending()
          toast('Commande annulée')
          return true
        }
        // Commande SERVEUR avec des dépendants encore en file (ajout,
        // paiement, mutation…) : un paiement en file BLOQUE
        // l'annulation (l'argent est déjà pris hors-ligne : il doit
        // d'abord partir — ou être abandonné s'il est en conflit —
        // sinon il viserait une commande annulée et sa trace serait
        // perdue). Les autres dépendants sont NETTOYÉS de la file :
        // un ajout/statut/déplacement en file ne doit pas s'appliquer
        // après l'annulation (articles ressuscités, statut écrasé).
        // Si l'annulation est refusée, les dépendants sont restaurés.
        let dependents = []
        try {
          const entries = await listGeneric()
          const order = orders.find(o => o.id === id)
          const itemIds = new Set((order?.items || []).map(i => i.id))
          dependents = serverOrderDependents(entries, id, itemIds)
        } catch {
          toast('Stockage local indisponible : commande conservée à l’écran, réessayez.', 'error')
          return false
        }
        if (dependents.some(e => e.kind === 'payment')) {
          toast('Paiement hors-ligne en attente sur cette commande : synchronisez-le d’abord (ou abandonnez-le s’il est en conflit), puis annulez.', 'error')
          return false
        }
        if (dependents.some(e => inFlightRefs.current.has(e.client_ref))) {
          toast('Synchronisation en cours sur cette commande : réessayez dans un instant.', 'error')
          return false
        }
        let dropped = []
        try {
          dropped = await dropQueuedEntries(dependents)
          if (dropped.length) await refreshPending()
        } catch {
          toast('Stockage local indisponible : commande conservée à l’écran, réessayez.', 'error')
          return false
        }
        // Annuler = statut « annule » (staff_cancel_order), JAMAIS une
        // suppression définitive — surtout une commande déjà payée :
        // la trace (lignes + paiements) doit rester en base, exclue des
        // chiffres par le statut. (Rejeu hors-ligne : le handler
        // cancel_order de lib/offline/mutation-send.js fait encore
        // delete-then-cancel — hors domaine ici, à corriger là-bas.)
        const cancelled = await actQueued('Commande annulée', 'cancel_order', { orderId: id }, () =>
          sb.rpc('staff_cancel_order', { p_order: id })
        )
        if (!cancelled) await restoreQueuedEntries(dropped)
        return cancelled
      },

      /** Annuler UNE unité d'un produit (Eod, 28/11) : chaque produit a son
       *  propre bouton « Annuler » dans la Liste paiement — un tap = une unité
       *  en moins (staff_set_item_qty ; qty 0 = la ligne disparaît).
       *  Le sous-total se recalcule tout seul (trigger order_items_recalc).
       *  Ne pas utiliser pour annuler toute une commande : c'est removeOrder. */
      setItemQty: async (itemId, qty) => {
        // Produit d'une commande encore en file : on réécrit l'entrée
        // de file (quantité absolue, 0 = article retiré, entrée vide
        // retirée) — la base ne connaît pas encore cet article.
        if (String(itemId || '').startsWith('local-')) {
          let entries
          try {
            entries = await listGeneric()
          } catch {
            toast('Stockage local indisponible : produit conservé à l’écran, réessayez.', 'error')
            return false
          }
          for (const entry of entries) {
            const payload = setLocalItemQtyPayload(entry, itemId, qty)
            if (payload === undefined) continue
            // Envoi en vol : réécrire/retirer l'entrée ne changerait
            // rien à l'envoi déjà parti (quantité perdue, commande
            // ressuscitée) — on bloque, réessayer dans un instant.
            if (inFlightRefs.current.has(entry.client_ref)) {
              toast('Commande en cours d’envoi : réessayez dans un instant.', 'error')
              return false
            }
            try {
              if (payload === null) {
                // Dernier article annulé = commande annulée : on retire
                // aussi ses paiements / ajouts en file, sans orphelin.
                const refs = cancelLocalOrderRefs(entries, 'local-' + entry.client_ref)
                if (refs.some(ref => inFlightRefs.current.has(ref))) {
                  toast('Commande en cours d’envoi : réessayez dans un instant.', 'error')
                  return false
                }
                for (const ref of refs) {
                  markCancelled(ref)
                  await removeGeneric(ref)
                }
              } else {
                await updateGeneric(entry.client_ref, { payload })
              }
            } catch {
              toast('Stockage local indisponible : produit conservé à l’écran, réessayez.', 'error')
              return false
            }
            await refreshPending()
            toast('Produit annulé')
            return true
          }
          toast('Produit pas encore synchronisé : réessayez quand le réseau sera revenu.', 'error')
          return false
        }
        return actQueued('Produit annulé', 'item_qty', { itemId, qty }, () =>
          sb.rpc('staff_set_item_qty', { p_item: itemId, p_qty: qty })
        )
      },

      moveOrder: (id, tableCode) =>
        actQueued('Table modifiée', 'move_order',
          { orderId: id, tableCode, tableLabel: (tables.find(t => t.code === tableCode)?.label) || tableCode },
          () => sb.rpc('staff_move_order', { p_order: id, p_table_code: tableCode })
        ),

      /** Changer la serveuse d'une commande déjà lancée (fenêtre « Modifier »). */
      reassignOrder: (id, byStaffId) =>
        actQueued('Serveuse modifiée', 'reassign_order',
          { orderId: id, byStaffId, byName: (serveuses.find(s => s.id === byStaffId)?.full_name) || null },
          () => sb.rpc('staff_reassign_order', { p_order: id, p_by: byStaffId })
        ),

      /** Changer la description d'une commande (fenêtre « Modifier », quand
       *  la serveuse choisie est l'Admin — SQL 20). Une description vide
       *  efface celle qui existe. */
      setOrderNote: (id, note) =>
        actQueued('Description enregistrée', 'set_note', { orderId: id, note }, () =>
          sb.rpc('staff_set_order_note', { p_order: id, p_note: note })
        ),

      /** Clôturer la commande d'un client mensuel après son paiement de fin
       *  de mois (SQL 22, admin / gérant). La commande reste ouverte tout
       *  le mois sinon — elle se remplit à chaque commande du client. */
      closeOrder: (id) =>
        actQueued('Commande clôturée', 'close_order', { orderId: id }, () =>
          sb.rpc('staff_close_order', { p_order: id })
        ),

      /** Tout supprimer sauf le menu (admin). La base fait une copie complète
       *  avant d'effacer (SQL ridwane_2026_12_24_remise_a_neuf_et_hors_ligne). Jamais en file hors-ligne.
       *  Retour : { backup_id, counts } ou null si refusé. */
      resetAll: async (word) => {
        try {
          const { data, error: err } = await sb.rpc('staff_reset_all', { p_confirm: word })
          if (err) {
            const missing = /PGRST202|could not find the function/i.test((err.code || '') + ' ' + (err.message || ''))
            toast(missing ? 'Fonction pas encore installée dans Supabase : rien n’a été effacé.' : friendlyError(err.message), 'error')
            return null
          }
          await load()
          return data
        } catch {
          toast('Réponse perdue : regardez la liste des commandes avant de recommencer.', 'error')
          return null
        }
      },

      saveDish: async (dish, id) => {
        // Plat encore en file (créé hors-ligne, pas synchronisé) : on ne
        // peut pas le modifier avant la synchro — son vrai id n'existe pas.
        if (id && String(id).startsWith('local-')) {
          toast('Plat pas encore synchronisé : réessayez quand le réseau sera revenu.', 'error')
          return false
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
              toast('Photo refusée : ' + e.message, 'error')
              return false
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
        return actQueued('Plat enregistré', 'dish_save',
          { ...row, id: id || null, needsPhoto: !!photoDataUrl, photoDataUrl },
          // Même client_ref en direct et en file (actQueued) : réponse
          // perdue -> l'upsert de synchro retrouve ce plat, pas de doublon.
          clientRef => id ? sb.from('menu_items').update(row).eq('id', id) : sb.from('menu_items').insert({ ...row, client_ref: clientRef })
        )
      },

      /** dataUrl = image carrée (PNG) ; '' ou null = rétablir l'icône par défaut. */
      saveCategoryIcon: async (slug, dataUrl) => {
        let url = null
        try {
          if (dataUrl) url = await uploadPhoto(sb, dataUrl, 'icones')
        } catch (e) {
          return toast('Icône refusée : ' + e.message, 'error')
        }
        await act('Icône enregistrée', () => sb.from('categories').update({ icon_url: url }).eq('slug', slug))
      },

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

      deleteDish: async (id) => {
        // Plat encore en file : on retire son entrée de la file.
        if (String(id || '').startsWith('local-')) {
          if (inFlightRefs.current.has(String(id).slice(6))) {
            toast('Plat en cours d’envoi : réessayez dans un instant.', 'error')
            return false
          }
          try {
            markCancelled(String(id).slice(6))
            await removeGeneric(String(id).slice(6))
          } catch {
            toast('Stockage local indisponible : plat conservé à l’écran, réessayez.', 'error')
            return false
          }
          await refreshPending()
          toast('Plat supprimé')
          return true
        }
        return actQueued('Plat supprimé', 'dish_delete', { dishId: id }, () =>
          sb.from('menu_items').delete().eq('id', id)
        )
      },

      /** Plan de salle modifiable par restaurant (Pilier 5, v2.1) :
       *  RPC security definer (admin/gérant) d'abord, écriture directe
       *  (RLS tables_admin, admin) en repli si la RPC n'est pas installée. */
      saveLayout: async layout => {
        const { error: rpcErr } = await sb.rpc('staff_save_layout', { p_layout: layout })
        if (!rpcErr) {
          await load()
          return true
        }
        const { error: sErr } = await sb.from('settings').update({ layout_json: layout }).eq('id', 1)
        if (!sErr) {
          await load()
          return true
        }
        throw rpcErr
      },

      addTable: async (code, label, seats, zone, x, z) => {
        const { error: rpcErr } = await sb.rpc('staff_add_table', {
          p_code: code, p_label: label, p_seats: Number(seats), p_zone: zone, p_x: Number(x), p_z: Number(z)
        })
        if (rpcErr) {
          const { error } = await sb.from('resto_tables').insert({ code, label, seats: Number(seats), zone, pos_x: Number(x), pos_z: Number(z) })
          if (error) {
            toast(error.message, 'error')
            return false
          }
        }
        await load()
        toast('Table ' + code + ' ajoutée')
        return true
      },

      renameTable: async (oldCode, code, label, seats, zone) => {
        const { error: rpcErr } = await sb.rpc('staff_rename_table', {
          p_old: oldCode, p_code: code, p_label: label, p_seats: Number(seats), p_zone: zone
        })
        if (rpcErr) {
          const { error } = await sb
            .from('resto_tables')
            .update({ code, label, seats: Number(seats), zone })
            .eq('code', oldCode)
          if (error) {
            toast(error.message, 'error')
            return false
          }
        }
        await load()
        toast('Table ' + code + ' enregistrée')
        return true
      },

      deleteTable: async code => {
        const { error: rpcErr } = await sb.rpc('staff_delete_table', { p_code: code })
        if (rpcErr) {
          if (/occupée/i.test(rpcErr.message || '')) {
            toast(rpcErr.message, 'error')
            return false
          }
          const { error } = await sb.from('resto_tables').delete().eq('code', code)
          if (error) {
            toast(error.message, 'error')
            return false
          }
        }
        await load()
        toast('Table ' + code + ' supprimée')
        return true
      },

      addExpense: (label, amount) =>
        actQueued('Dépense ajoutée', 'expense', { label, amount: Number(amount) }, clientRef =>
          // Même client_ref en direct et en file (actQueued) : réponse
          // perdue -> l'upsert de synchro retrouve cette dépense.
          sb.from('expenses').insert({ label, amount: Number(amount), client_ref: clientRef })
        ),

      deleteExpense: async (id) => {
        // Dépense encore en file : on retire son entrée de la file.
        if (String(id || '').startsWith('local-')) {
          if (inFlightRefs.current.has(String(id).slice(6))) {
            toast('Dépense en cours d’envoi : réessayez dans un instant.', 'error')
            return false
          }
          try {
            markCancelled(String(id).slice(6))
            await removeGeneric(String(id).slice(6))
          } catch {
            toast('Stockage local indisponible : dépense conservée à l’écran, réessayez.', 'error')
            return false
          }
          await refreshPending()
          return true
        }
        return actQueued(null, 'expense_delete', { expenseId: id }, () =>
          sb.from('expenses').delete().eq('id', id)
        )
      }
    }),
    [staff, isAdmin, orders, menu, categories, expenses, serveuses, tables, qrTables, lowStock, loading, error, load, act, actQueued, sb, beep, readyAlerts, dismissReady, sendOfflineOrder, sendOfflineOp, pendingOrders, pendingPayments, pendingMutations, pendingOps, refreshPending, retryPending, abandonPending, offlineSince, expensesTruncated, ordersTruncated, markCancelled, dropQueuedEntries, restoreQueuedEntries]
  )

  return <PosCtx.Provider value={api}>{children}</PosCtx.Provider>
}

/** Compresse la photo (WebP 400 px / 60 Ko max) puis l'envoie dans le bucket Storage « menu ». */
async function uploadPhoto(sb, dataUrl, folder = 'plats') {
  let blob = await (await fetch(dataUrl)).blob()
  try {
    // Les data URL déjà compressées (WebP) passent quasi telles quelles ;
    // les anciennes (JPEG 640 px, PNG) sont recompressées ici.
    blob = await compressImage(new File([blob], 'photo', { type: blob.type }), { maxSize: 400, maxKB: 60 })
  } catch {
    /* compression impossible : on envoie l'original */
  }
  const ext = blob.type === 'image/png' ? 'png' : blob.type === 'image/webp' ? 'webp' : 'jpg'
  const path = `${folder}/${folder}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}.${ext}`
  const { error } = await sb.storage
    .from('menu')
    .upload(path, blob, { contentType: blob.type || 'image/jpeg', cacheControl: '3600', upsert: false })
  if (error) throw error
  return sb.storage.from('menu').getPublicUrl(path).data.publicUrl
}
