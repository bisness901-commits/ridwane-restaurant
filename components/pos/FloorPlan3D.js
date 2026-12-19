/**
 * Salle 3D — Pilier 5.
 *
 * Plan du restaurant (Z1 / Z2 / Z3 bord de route / SALLE) avec l'état de
 * chaque table en temps réel, couleurs IMPOSÉES :
 *   - Vert   Libre                (aucune commande ouverte)
 *   - Orange Commande en cours    (attente / servi, rien payé)
 *   - Bleu   Paiement partiel     (payé > 0 et reste > 0)
 *   - Rouge  Plat prêt            (status 'pret' — prioritaire sur le partiel)
 *
 * Moteur principal : lib/plan3d.js `renderSvg` (SVG pur, sans dépendance,
 * projection orthographique + tri des faces). La palette imposée est passée
 * à `renderSvg` via son option `palette` (ajout rétro-compatible).
 *
 * Vue 3D (three.js) — DIORAMA, style reel Instagram DfnTiWDInLZ
 * ("ATELIER HERMES") : bâtiment sans toit, murs bas, sol en dalles, vue
 * isométrique low-poly façon maison de poupée. `three` EST une dépendance
 * (package.json) ; le `dynamic import('three')` reste en try/catch et le
 * fallback SVG léger est conservé si le paquet est absent.
 * Scène : cuisine, bar/comptoir, plantes, personnages (serveurs en bleu,
 * clients assis aux tables occupées), route + terrasse Z3, zone en ligne /
 * livraisons. Clic sur une table = zoom sur la table + panneau latéral
 * "FICHE TABLE" façon papier beige (comme la fiche VELAR du reel).
 * Léger pour 4 Go de RAM : géométries simples, pas d'ombres, 1 seul
 * renderer, pixelRatio plafonné à 2.
 *
 * Données : par défaut celles de PosProvider (tables, orders, staff).
 * Les props permettent de surcharger / brancher les actions — le composant
 * n'invente AUCUN appel métier :
 *   - onPay(order)         : encaissement total (défaut : ouvre PayDialog,
 *                            montant pré-rempli = reste à payer)
 *   - onPayPartial(order)  : encaissement partiel (défaut : ouvre PayDialog,
 *                            l'utilisateur saisit le montant)
 *   - saveLayout(layout)   : appelé par « Sauvegarder positions » avec
 *                            { CODE: { x, z, zone } } (défaut : localStorage)
 *
 * Positions des tables, par ordre de priorité :
 *   1. resto_tables.pos_x / pos_z / zone (après supabase/13_pilier56.sql,
 *      quand PosProvider les sélectionnera)
 *   2. localStorage (clé LAYOUT_KEY) — positions déplacées sur ce poste
 *   3. lib/plan3d.js defaultPos(code) — Z1/Z2 = 3×3, Z3 = 4 le long de la
 *      route, SALLE = grille ; les codes T01..T20 du seed actuel tombent
 *      dans la grille SALLE (defaultPos(code, index)).
 *
 * Mode édition « Modifier le plan » (admin / gérant) : chaque restaurant
 * dispose ses propres tables — glisser-déposer à la souris ou au doigt,
 * en 3D comme en SVG (conversion écran -> sol via camera().inv en SVG,
 * intersection rayon/plan y=0 en Three.js, accrochage 0,5 m, zone recalculée
 * depuis la position), ajout / renommage (code, libellé, places, zone) /
 * suppression d'une table, boutons « Enregistrer mon plan » / « Annuler » /
 * « Réinitialiser ». En mode normal, le clic ouvre la Fiche Table.
 * Sauvegarde : RPC staff_save_layout (puis settings.layout_json en repli,
 * puis localStorage sur ce poste si hors-ligne / RPC absente).
 *
 * Zone spéciale : les commandes sans table (en ligne / livraison / à
 * emporter = code EMP ou table inconnue) sont listées à part dans le
 * panneau latéral, avec les mêmes couleurs et le même détail.
 */
'use client'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { M, can, dt, hm, paid, rest, ticketNo, tot } from '@/lib/config'
import { camera, clampPos, defaultPos, DIORAMA, isValidTableCode, nextTableCode, renderSvg, snapPos, VIEW_H, VIEW_W, zoneFromPos, zoneOf, ZONES } from '@/lib/plan3d'
import { toast } from '@/lib/toast'
import { usePos } from './PosProvider'
import PayDialog from './PayDialog'
import { OrderLines } from './OrdersTab'

/** Couleurs imposées (Pilier 5). `servi` n'est pas un état affiché : une
 *  commande servie non soldée retombe sur 'attente' (orange). */
export const FLOOR_COLORS = {
  libre: { label: 'Libre', color: '#22c55e' },
  attente: { label: 'Commande en cours', color: '#f97316' },
  partiel: { label: 'Paiement partiel', color: '#3b82f6' },
  pret: { label: 'Plat prêt', color: '#ef4444' },
  servi: { label: 'À encaisser', color: '#f97316' }
}

const LAYOUT_KEY = 'dugout-layout-v1'
const TAKEAWAY_CODES = new Set(['EMP'])
const clamp = (v, a, b) => Math.min(b, Math.max(a, v))

/** Statut de chaque table à partir des commandes ouvertes (la plus récente gagne). */
export function statusByTable(orders) {
  const by = {}
  for (const o of orders || []) {
    if (o.closed || o.status === 'annule' || !o.tableCode) continue
    const prev = by[o.tableCode]
    if (prev && prev.t > o.t) continue
    const p = paid(o)
    const r = rest(o)
    // Priorité : plat prêt (rouge) > paiement partiel (bleu) > en cours (orange).
    let key = 'attente'
    if (o.status === 'pret') key = 'pret'
    else if (p > 0 && r > 0) key = 'partiel'
    by[o.tableCode] = {
      key,
      count: (o.items || []).reduce((a, i) => a + (i.qty || 0), 0),
      total: tot(o),
      paid: p,
      rest: r,
      order: o,
      t: o.t
    }
  }
  return by
}

/** Commandes ouvertes sans table de salle : en ligne / livraison / à emporter. */
export function onlineOrders(orders, tables) {
  const known = new Set((tables || []).map(t => t.code))
  return (orders || []).filter(
    o => !o.closed && o.status !== 'annule' && (!o.tableCode || TAKEAWAY_CODES.has(o.tableCode) || !known.has(o.tableCode))
  )
}

function loadStoredLayout() {
  try {
    return JSON.parse(localStorage.getItem(LAYOUT_KEY) || '{}') || {}
  } catch {
    return {}
  }
}

function resolveTables(tables, stored) {
  return (tables || []).map((t, i) => {
    const d = defaultPos(t.code, i)
    const s = stored?.[t.code] || {}
    return {
      code: t.code,
      label: t.label || t.code,
      seats: Number(t.seats ?? 4),
      is_active: t.is_active !== false,
      credit_customer_id: t.credit_customer_id || null,
      x: Number(t.pos_x ?? s.x ?? d.x),
      z: Number(t.pos_z ?? s.z ?? d.z),
      zone: t.zone || s.zone || zoneOf(t.code)
    }
  })
}

export default function FloorPlan3D({ tables: tablesProp, orders: ordersProp, staff: staffProp, onPay, onPayPartial, saveLayout }) {
  const pos = usePos()
  const tables = tablesProp ?? pos.tables
  const orders = ordersProp ?? pos.orders
  const staff = staffProp ?? pos.staff
  const canPay = can(staff?.role, 'o')
  const canEditLayout = staff?.role === 'admin' || staff?.role === 'gerant'

  const [cam, setCam] = useState({ yaw: 35, pitch: 48, zoom: 0.9 })
  const [mode, setMode] = useState('3d') // '3d' (diorama) | 'svg' (fallback léger)
  const [threeState, setThreeState] = useState('idle') // idle | loading | ready | missing
  const [selected, setSelected] = useState(null) // code de table, ou 'online:<orderId>'
  const [edit, setEdit] = useState(false)
  const [stored, setStored] = useState(null) // layout localStorage (null = pas encore lu)
  const [positions, setPositions] = useState(null) // { code: { x, z, zone } } — déplacements en cours
  const [localTables, setLocalTables] = useState([]) // tables ajoutées hors-ligne (brouillons, ce poste)
  const [editForm, setEditForm] = useState(null) // { code, label, seats, zone } de la table sélectionnée en édition
  const [payOrder, setPayOrder] = useState(null)
  const [saving, setSaving] = useState(false)
  const svgWrapRef = useRef(null)
  const threeWrapRef = useRef(null)
  const threeCamRef = useRef({ yaw: 0.6, pitch: 0.85, dist: 26, tx: 3, tz: 0 }) // cible orbitale 3D (zoom sur table au clic)
  const dragRef = useRef(null)
  const editRef = useRef(false)
  const setPositionsRef = useRef(null)
  useEffect(() => { editRef.current = edit }, [edit])
  useEffect(() => { setPositionsRef.current = setPositions }, [])

  useEffect(() => {
    setStored(loadStoredLayout())
  }, [])

  const planTables = useMemo(() => {
    // Les « tables » à crédit (Moc, Vh, Br — liées à un client, SQL 22)
    // ne sont pas des tables de la salle : elles n'apparaissent pas sur le plan.
    const base = resolveTables(tables, stored || {}).filter(x => !x.credit_customer_id)
    const known = new Set(base.map(x => x.code))
    const merged = [...base, ...localTables.filter(x => !known.has(x.code))]
    if (!positions) return merged
    return merged.map(x => (positions[x.code] ? { ...x, ...positions[x.code] } : x))
  }, [tables, stored, positions, localTables])

  const status = useMemo(() => statusByTable(orders), [orders])
  const online = useMemo(() => onlineOrders(orders, tables), [orders, tables])
  const counts = useMemo(() => {
    const c = { libre: 0, attente: 0, partiel: 0, pret: 0 }
    for (const t of planTables) c[(status[t.code]?.key || 'libre')]++
    return c
  }, [planTables, status])

  const svg = useMemo(
    () =>
      renderSvg({
        cam,
        tables: planTables,
        status,
        selected: selected && !String(selected).startsWith('online:') ? selected : null,
        edit,
        palette: FLOOR_COLORS
      }),
    [cam, planTables, status, selected, edit]
  )

  const selectedOrder = useMemo(() => {
    if (!selected) return null
    if (String(selected).startsWith('online:')) return online.find(o => o.id === String(selected).slice(7)) || null
    return status[selected]?.order || null
  }, [selected, status, online])

  const selectedTable = useMemo(
    () => (selected && !String(selected).startsWith('online:') ? planTables.find(t => t.code === selected) : null),
    [selected, planTables]
  )

  // Le formulaire ne se réinitialise qu'au changement de sélection (pas à
  // chaque déplacement : sinon la saisie serait effacée en cours d'édition).
  useEffect(() => {
    if (!selectedTable) return setEditForm(null)
    setEditForm({ code: selectedTable.code, label: selectedTable.label, seats: selectedTable.seats || 4, zone: selectedTable.zone })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected])

  const history = useMemo(() => {
    if (!selectedTable) return []
    return (orders || [])
      .filter(o => o.tableCode === selectedTable.code && o.id !== selectedOrder?.id)
      .sort((a, b) => b.t - a.t)
      .slice(0, 5)
  }, [orders, selectedTable, selectedOrder])

  /* ---------------- sélection + déplacement (SVG) ---------------- */
  const svgPoint = useCallback(e => {
    const rect = svgWrapRef.current?.getBoundingClientRect()
    if (!rect) return null
    return {
      sx: ((e.clientX - rect.left) / rect.width) * VIEW_W,
      sy: ((e.clientY - rect.top) / rect.height) * VIEW_H
    }
  }, [])

  const onPointerDown = e => {
    if (!edit) return
    const g = e.target.closest?.('[data-code]')
    if (!g) return
    const code = g.getAttribute('data-code')
    dragRef.current = { code, x0: e.clientX, y0: e.clientY, moved: false }
    e.currentTarget.setPointerCapture?.(e.pointerId)
  }

  const onPointerMove = e => {
    const d = dragRef.current
    if (!d || !edit) return
    if (Math.abs(e.clientX - d.x0) + Math.abs(e.clientY - d.y0) > 4) d.moved = true
    if (!d.moved) return
    const p = svgPoint(e)
    if (!p) return
    const { x, z } = camera(cam).inv(p.sx, p.sy)
    const snapped = snapPos(x, z)
    const c = clampPos(snapped.x, snapped.z)
    setPositions(prev => ({ ...(prev || {}), [d.code]: { x: c.x, z: c.z, zone: zoneFromPos(c.x, c.z) } }))
  }

  const onPointerUp = e => {
    const d = dragRef.current
    dragRef.current = null
    if (!d) return
    if (!d.moved) setSelected(d.code) // clic simple en mode édition = sélectionner
  }

  const onSvgClick = e => {
    if (edit || dragRef.current?.moved) return
    const g = e.target.closest?.('[data-code]')
    if (g) setSelected(g.getAttribute('data-code'))
  }

  const savePositions = async () => {
    const layout = {}
    for (const x of planTables) {
      if (x.localDraft) continue
      layout[x.code] = { x: x.x, z: x.z, zone: x.zone }
    }
    setSaving(true)
    try {
      const save = pos.saveLayout || saveLayout
      if (save) {
        await save(layout)
        toast('Plan enregistré pour ce restaurant')
      } else {
        localStorage.setItem(LAYOUT_KEY, JSON.stringify(layout))
        toast('Plan sauvegardé sur ce poste (local)')
      }
      try { localStorage.setItem(LAYOUT_KEY, JSON.stringify(layout)) } catch { /* ignore */ }
      setStored(layout)
      setPositions(null)
      setEdit(false)
    } catch (e) {
      // Hors-ligne ou RPC absente : le plan reste gardé sur ce poste.
      try { localStorage.setItem(LAYOUT_KEY, JSON.stringify(layout)) } catch { /* ignore */ }
      setStored(layout)
      setPositions(null)
      toast('Sauvegarde en ligne impossible : plan gardé sur ce poste', 'error')
    } finally {
      setSaving(false)
    }
  }

  const cancelEdit = () => {
    setPositions(null)
    setEdit(false)
    setSelected(null)
  }

  /** Ajouter une table : en base via le provider, brouillon local si hors-ligne. */
  const addTable = async () => {
    const code = nextTableCode(planTables, 'SALLE')
    const spot = { x: -8, z: 0 }
    const label = 'Table ' + code
    const ok = await pos.addTable?.(code, label, 4, 'SALLE', spot.x, spot.z)
    if (ok) {
      setSelected(code)
      return
    }
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      setLocalTables(prev => [...prev, { code, label, seats: 4, zone: 'SALLE', x: spot.x, z: spot.z, localDraft: true }])
      setSelected(code)
      toast('Table ajoutée localement sur ce poste (hors-ligne)')
    }
  }

  const renameSelected = async () => {
    if (!selectedTable || !editForm) return
    const code = String(editForm.code || '').trim().toUpperCase()
    if (!isValidTableCode(code)) return toast('Code invalide : 2 à 8 lettres/chiffres (ex. T21, Z1T10)', 'error')
    const ok = await pos.renameTable?.(selectedTable.code, code, (editForm.label || '').trim() || code, Number(editForm.seats) || 4, editForm.zone)
    if (ok) {
      setPositions(prev => {
        if (!prev?.[selectedTable.code]) return prev
        const n = { ...prev }
        n[code] = prev[selectedTable.code]
        delete n[selectedTable.code]
        return n
      })
      setSelected(code)
    }
  }

  const deleteSelected = async () => {
    if (!selectedTable) return
    if (status[selectedTable.code]) return toast('Table occupée : encaissez ou annulez sa commande avant de la supprimer', 'error')
    if (!confirm('Supprimer ' + selectedTable.label + ' ?')) return
    const wasDraft = localTables.some(x => x.code === selectedTable.code)
    const ok = await pos.deleteTable?.(selectedTable.code)
    if (wasDraft) setLocalTables(prev => prev.filter(x => x.code !== selectedTable.code))
    if (ok || wasDraft) setSelected(null)
  }

  const resetPositions = () => {
    try {
      localStorage.removeItem(LAYOUT_KEY)
    } catch {
      /* ignore */
    }
    setStored({})
    setPositions(null)
    toast('Positions par défaut restaurées')
  }

  /* ---------------- vue 3D low-poly (three.js, optionnel) ---------------- */
  useEffect(() => {
    if (mode !== '3d') return
    let cancelled = false
    let cleanup = () => {}
    setThreeState('loading')
    ;(async () => {
      let THREE
      try {
        THREE = await import('three') // three n'est PAS une dépendance : absent = fallback SVG
      } catch {
        if (!cancelled) {
          setThreeState('missing')
          toast('three.js non installé : vue SVG utilisée (npm i three pour la vue 3D).', 'error')
          setMode('svg')
        }
        return
      }
      if (cancelled || !threeWrapRef.current) return
      const el = threeWrapRef.current
      const W = el.clientWidth || 800
      const H = 560
      const renderer = new THREE.WebGLRenderer({ antialias: true })
      renderer.setSize(W, H)
      renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2))
      el.innerHTML = ''
      el.appendChild(renderer.domElement)
      const scene = new THREE.Scene()
      scene.background = new THREE.Color('#0b2a22')
      const cam3 = new THREE.PerspectiveCamera(50, W / H, 0.1, 200)
      scene.add(new THREE.AmbientLight(0xffffff, 0.85))
      const sun = new THREE.DirectionalLight(0xfff2d9, 1.0)
      sun.position.set(8, 14, 6)
      scene.add(sun)
      // --- Diorama (reel DfnTiWDInLZ) : sol en dalles + zones, sans toit ---
      const std = c => new THREE.MeshStandardMaterial({ color: c, roughness: 0.9 })
      const floor = new THREE.Mesh(new THREE.PlaneGeometry(41, 24), std('#c9b18c'))
      floor.rotation.x = -Math.PI / 2
      floor.position.set(1.5, 0, 0)
      scene.add(floor)
      const grid = new THREE.GridHelper(40, 20, '#8a6f4d', '#b39a72')
      grid.position.set(1.5, 0.01, 0)
      grid.material.transparent = true
      grid.material.opacity = 0.35
      scene.add(grid)
      for (const [key, z] of Object.entries(ZONES)) {
        const [x0, z0, x1, z1] = z.f
        const m = new THREE.Mesh(
          new THREE.BoxGeometry(x1 - x0, 0.06, z1 - z0),
          new THREE.MeshStandardMaterial({ color: z.tint, transparent: true, opacity: 0.55 })
        )
        m.position.set((x0 + x1) / 2, 0.03, (z0 + z1) / 2)
        scene.add(m)
      }
      const boxAt = (x, z, w, d, h, color, y0 = 0) => {
        const m = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), std(color))
        m.position.set(x, y0 + h / 2, z)
        scene.add(m)
        return m
      }
      const cylAt = (x, z, r, h, color, y0 = 0, seg = 16) => {
        const m = new THREE.Mesh(new THREE.CylinderGeometry(r, r, h, seg), std(color))
        m.position.set(x, y0 + h / 2, z)
        scene.add(m)
        return m
      }
      const person = (x, z, shirt, skin = '#e8b98a') => {
        const g = new THREE.Group()
        const body = new THREE.Mesh(new THREE.CylinderGeometry(0.22, 0.26, 0.62, 10), std(shirt))
        body.position.y = 0.55
        const head = new THREE.Mesh(new THREE.SphereGeometry(0.2, 12, 10), std(skin))
        head.position.y = 1.02
        const apron = new THREE.Mesh(new THREE.BoxGeometry(0.3, 0.4, 0.05), std('#f6ead6'))
        apron.position.set(0, 0.5, 0.24)
        g.add(body, head, apron)
        g.position.set(x, 0, z)
        scene.add(g)
        return g
      }
      // Murs bas de la SALLE (maison de poupée, pas de toit).
      const [sx0, sz0, sx1, sz1] = ZONES.SALLE.f
      const wallC = '#f3e9d2'
      boxAt((sx0 + sx1) / 2, sz0, sx1 - sx0, 0.25, DIORAMA.wallH, wallC)
      boxAt((sx0 + sx1) / 2, sz1, sx1 - sx0, 0.25, DIORAMA.wallH, wallC)
      boxAt(sx0, (sz0 + sz1) / 2, 0.25, sz1 - sz0, DIORAMA.wallH, wallC)
      boxAt(sx1, (sz0 + sz1) / 2, 0.25, sz1 - sz0, DIORAMA.wallH, wallC)
      // Cuisine (fond de salle) : fourneaux + passe.
      const dk = DIORAMA.kitchen
      boxAt(dk.x, dk.z, dk.w, dk.d, 1.0, '#b45309')
      boxAt(dk.x, dk.z, dk.w * 0.55, dk.d * 0.5, 1.45, '#78716c')
      cylAt(dk.x - 0.9, dk.z, 0.35, 0.25, '#374151', 1.0)
      cylAt(dk.x + 0.9, dk.z, 0.35, 0.25, '#374151', 1.0)
      // Bar / comptoir.
      const db = DIORAMA.bar
      boxAt(db.x, db.z, db.w, db.d, 1.0, '#92400e')
      boxAt(db.x, db.z, db.w, db.d * 0.45, 1.25, '#f6ead6')
      for (let i = 0; i < 3; i++) cylAt(db.x - 1.4 + i * 1.4, db.z + 0.2, 0.12, 0.35, '#0ea5e9', 1.0)
      // Plantes.
      for (const pl of DIORAMA.plants) {
        cylAt(pl.x, pl.z, 0.28, 0.35, '#92400e')
        const leaf = new THREE.Mesh(new THREE.SphereGeometry(0.42, 10, 8), std('#15803d'))
        leaf.position.set(pl.x, 0.75, pl.z)
        scene.add(leaf)
      }
      // Personnages : serveurs en bleu + clients.
      for (const s of DIORAMA.staff) person(s.x, s.z, s.color)
      for (const c of DIORAMA.clients) person(c.x, c.z, c.color)
      // Route (goudron) + trottoir devant Z3.
      boxAt(16.8, 0, 5.2, 19.2, 0.04, '#262b30')
      for (let z = -8; z < 9; z += 2.4) boxAt(16.8, z, 0.25, 1.2, 0.05, '#e9e2c4')
      // Zone en ligne / livraisons : kiosque + colis.
      const oz = DIORAMA.onlineZone
      boxAt(oz.x, oz.z, oz.w, oz.d, 0.9, '#7c3aed')
      boxAt(oz.x - 0.7, oz.z - 0.4, 0.7, 0.7, 0.5, '#d97706', 0.9)
      boxAt(oz.x + 0.7, oz.z + 0.3, 0.7, 0.7, 0.5, '#d97706', 0.9)
      const tableMeshes = []
      const pulseRings = []
      for (const t of planTables) {
        const st = status[t.code]?.key || 'libre'
        const color = new THREE.Color(FLOOR_COLORS[st]?.color || '#22c55e')
        const g = new THREE.Group()
        const top = new THREE.Mesh(new THREE.CylinderGeometry(0.68, 0.68, 0.07, 24), new THREE.MeshStandardMaterial({ color }))
        top.position.y = 0.76
        const leg = new THREE.Mesh(new THREE.CylinderGeometry(0.08, 0.08, 0.72, 12), new THREE.MeshStandardMaterial({ color: '#9aa7a2' }))
        leg.position.y = 0.38
        g.add(top, leg)
        for (let k = 0; k < 4; k++) {
          const a = Math.PI / 4 + (k * Math.PI) / 2
          const chair = new THREE.Mesh(new THREE.BoxGeometry(0.5, 0.5, 0.5), new THREE.MeshStandardMaterial({ color: '#27463d' }))
          chair.position.set(Math.cos(a) * 1.05, 0.25, Math.sin(a) * 1.05)
          g.add(chair)
        }
        // Client assis à chaque table occupée + anneau pulsant si plat prêt.
        if (st !== 'libre') {
          const seated = person(0, 0, '#e11d48')
          seated.position.set(1.05, 0, 0)
          seated.scale.setScalar(0.85)
          g.add(seated)
        }
        if (st === 'pret') {
          const ring = new THREE.Mesh(
            new THREE.TorusGeometry(1.05, 0.06, 8, 32),
            new THREE.MeshBasicMaterial({ color: '#ef4444' })
          )
          ring.rotation.x = -Math.PI / 2
          ring.position.y = 0.06
          g.add(ring)
          pulseRings.push(ring)
        }
        g.position.set(t.x, 0, t.z)
        g.userData.code = t.code
        scene.add(g)
        tableMeshes.push(g)
      }
      // Orbite manuelle (pas d'OrbitControls : évite three/addons).
      // Cible = threeCamRef : zoom animé sur la table sélectionnée (FICHE TABLE).
      const orb = threeCamRef.current
      const applyCam = () => {
        cam3.position.set(
          orb.tx + Math.sin(orb.yaw) * Math.cos(orb.pitch) * orb.dist,
          Math.sin(orb.pitch) * orb.dist,
          orb.tz + Math.cos(orb.yaw) * Math.cos(orb.pitch) * orb.dist
        )
        cam3.lookAt(orb.tx, 0.4, orb.tz)
      }
      applyCam()
      const focusTable = code => {
        const tb = planTables.find(x => x.code === code)
        if (!tb) return
        orb.tx = tb.x
        orb.tz = tb.z
        orb.dist = 11
        orb.pitch = 0.9
        applyCam()
      }
      const resetView = () => {
        Object.assign(orb, { yaw: 0.6, pitch: 0.85, dist: 26, tx: 3, tz: 0 })
        applyCam()
      }
      threeWrapRef.current._diorama = {
        focusTable, resetView, topView: () => { Object.assign(orb, { pitch: 1.45, dist: 30 }); applyCam() },
        zoomBy: d => { orb.dist = clamp(orb.dist + d, 8, 45); applyCam() },
        tableGroups: Object.fromEntries(tableMeshes.map(g => [g.userData.code, g])),
        setTablePos: (code, x, z) => { const g = tableMeshes.find(m => m.userData.code === code); if (g) g.position.set(x, 0, z) }
      }
      const ray = new THREE.Raycaster()
      const ptr = new THREE.Vector2()
      const groundPlane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0)
      const pickTable = e => {
        const r = renderer.domElement.getBoundingClientRect()
        ptr.set(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1)
        ray.setFromCamera(ptr, cam3)
        const hit = ray.intersectObjects(tableMeshes, true)[0]
        if (!hit) return null
        let o = hit.object
        while (o && !o.userData.code) o = o.parent
        return o?.userData.code || null
      }
      const groundPoint = e => {
        const r = renderer.domElement.getBoundingClientRect()
        ptr.set(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1)
        ray.setFromCamera(ptr, cam3)
        const pt = new THREE.Vector3()
        const hit = ray.ray.intersectPlane(groundPlane, pt)
        return hit ? { x: pt.x, z: pt.z } : null
      }
      let downAt = null
      let drag3d = null // { code, moved, pending } — déplacement en mode édition
      const onDown = e => {
        if (editRef.current) {
          const code = pickTable(e)
          if (code) {
            drag3d = { code, moved: false, pending: null }
            setSelected(code)
            return
          }
        }
        downAt = { x: e.clientX, y: e.clientY }
      }
      const onMove = e => {
        if (drag3d) {
          if (e.buttons !== 1) return
          const gp = groundPoint(e)
          if (!gp) return
          const snapped = snapPos(gp.x, gp.z)
          const c = clampPos(snapped.x, snapped.z)
          drag3d.moved = true
          drag3d.pending = { x: c.x, z: c.z, zone: zoneFromPos(c.x, c.z) }
          const g = tableMeshes.find(m => m.userData.code === drag3d.code)
          if (g) g.position.set(c.x, 0, c.z)
          return
        }
        if (!downAt || e.buttons !== 1) return
        orb.yaw -= (e.clientX - downAt.x) * 0.005
        orb.pitch = clamp(orb.pitch + (e.clientY - downAt.y) * 0.004, 0.25, 1.45)
        downAt = { x: e.clientX, y: e.clientY }
        applyCam()
      }
      const onUp = e => {
        if (drag3d) {
          const d = drag3d
          drag3d = null
          if (d.moved && d.pending && setPositionsRef.current) {
            setPositionsRef.current(prev => ({ ...(prev || {}), [d.code]: d.pending }))
          }
          return
        }
        if (!downAt) return
        const moved = Math.abs(e.clientX - downAt.x) + Math.abs(e.clientY - downAt.y)
        downAt = null
        if (moved > 5) return
        const r = renderer.domElement.getBoundingClientRect()
        ptr.set(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1)
        ray.setFromCamera(ptr, cam3)
        const hit = ray.intersectObjects(tableMeshes, true)[0]
        if (hit) {
          let o = hit.object
          while (o && !o.userData.code) o = o.parent
          if (o?.userData.code) { setSelected(o.userData.code); focusTable(o.userData.code) }
        }
      }
      const onWheel = e => {
        orb.dist = clamp(orb.dist + e.deltaY * 0.02, 8, 45)
        applyCam()
      }
      renderer.domElement.addEventListener('pointerdown', onDown)
      renderer.domElement.addEventListener('pointermove', onMove)
      renderer.domElement.addEventListener('pointerup', onUp)
      renderer.domElement.addEventListener('wheel', onWheel, { passive: true })
      let raf = 0
      const loop = () => {
        raf = requestAnimationFrame(loop)
        const s = 1 + 0.12 * Math.sin(performance.now() / 300)
        for (const r of pulseRings) r.scale.setScalar(s)
        renderer.render(scene, cam3)
      }
      loop()
      setThreeState('ready')
      cleanup = () => {
        cancelAnimationFrame(raf)
        renderer.domElement.removeEventListener('pointerdown', onDown)
        renderer.domElement.removeEventListener('pointermove', onMove)
        renderer.domElement.removeEventListener('pointerup', onUp)
        renderer.domElement.removeEventListener('wheel', onWheel)
        renderer.dispose()
        el.innerHTML = ''
      }
    })()
    return () => {
      cancelled = true
      cleanup()
    }
  }, [mode, planTables, status])

  const pay = (order, partial) => {
    if (!order) return
    if (partial && onPayPartial) return onPayPartial(order)
    if (!partial && onPay) return onPay(order)
    setPayOrder(order) // défaut : PayDialog (montant = reste, modifiable pour le partiel)
  }

  return (
    <div className="space-y-3">
      {/* Barre d'outils */}
      <div className="card flex flex-wrap items-center gap-2 p-2">
        <div className="flex gap-1">
          <button className={'btn sm ' + (mode === '3d' ? 'on' : '')} onClick={() => setMode('3d')} title="Diorama 3D isométrique low-poly (style Atelier Hermès)">
            Diorama 3D {threeState === 'loading' ? '…' : threeState === 'missing' ? '(indisponible)' : ''}
          </button>
          <button className={'btn sm ' + (mode === 'svg' ? 'on' : '')} onClick={() => setMode('svg')}>
            Plan léger (SVG)
          </button>
        </div>
        {mode === 'svg' && (
          <div className="flex gap-1">
            <button className="btn sm" onClick={() => setCam(c => ({ ...c, yaw: c.yaw - 15 }))} title="Tourner à gauche">⟲</button>
            <button className="btn sm" onClick={() => setCam(c => ({ ...c, yaw: c.yaw + 15 }))} title="Tourner à droite">⟳</button>
            <button className="btn sm" onClick={() => setCam({ yaw: 35, pitch: 90, zoom: 0.9 })} title="Vue de dessus">Vue dessus</button>
            <button className="btn sm" onClick={() => setCam(c => ({ ...c, zoom: clamp(c.zoom + 0.15, 0.5, 1.6) }))} title="Zoomer">＋</button>
            <button className="btn sm" onClick={() => setCam(c => ({ ...c, zoom: clamp(c.zoom - 0.15, 0.5, 1.6) }))} title="Dézoomer">－</button>
          </div>
        )}
        {mode === '3d' && (
          <div className="flex gap-1">
            <button className="btn sm" onClick={() => threeWrapRef.current?._diorama?.resetView()} title="Vue d'ensemble du restaurant">Vue d&rsquo;ensemble</button>
            <button className="btn sm" onClick={() => threeWrapRef.current?._diorama?.topView()} title="Vue de dessus">Dessus</button>
            <button className="btn sm" onClick={() => threeWrapRef.current?._diorama?.zoomBy(-4)} title="Zoomer">＋</button>
            <button className="btn sm" onClick={() => threeWrapRef.current?._diorama?.zoomBy(4)} title="Dézoomer">－</button>
          </div>
        )}
        {canEditLayout && (
          <div className="ml-auto flex gap-1">
            <button className={'btn sm ' + (edit ? 'gold' : '')} onClick={() => setEdit(e => !e)}>
              {edit ? 'Fin édition' : 'Déplacer les tables'}
            </button>
            {edit && (
              <>
                <button className="btn sm gold" onClick={savePositions} disabled={saving}>
                  {saving ? 'Enregistrement…' : 'Enregistrer mon plan'}
                </button>
                <button className="btn sm" onClick={addTable} title="Ajouter une table à votre plan">
                  ＋ Ajouter une table
                </button>
                <button className="btn sm" onClick={resetPositions}>
                  Réinitialiser
                </button>
                <button className="btn sm" onClick={cancelEdit}>
                  Annuler
                </button>
              </>
            )}
          </div>
        )}
      </div>
      {edit && <p className="mut text-xs">Mode « Modifier le plan » : glissez une table à la souris ou au doigt (accrochage 0,5 m, zone recalculée), cliquez sur une table pour la renommer ou la supprimer, puis « Enregistrer mon plan ». En mode normal, le clic ouvre la Fiche Table.</p>}

      {/* Légende */}
      <div className="flex flex-wrap gap-3 text-xs">
        {['libre', 'attente', 'partiel', 'pret'].map(k => (
          <span key={k} className="inline-flex items-center gap-1.5">
            <span className="inline-block h-3 w-3 rounded-full" style={{ background: FLOOR_COLORS[k].color }} />
            {FLOOR_COLORS[k].label} ({counts[k]})
          </span>
        ))}
        <span className="mut">· {online.length} commande(s) en ligne / livraison</span>
      </div>

      <div className="grid gap-3 lg:grid-cols-[1fr_320px]">
        {/* Plan : largeur min. 560 px + défilement horizontal sur téléphone,
            pour que les tables restent lisibles et touchables. En mode normal
            le défilement tactile reste actif ; en mode édition, touch-none
            pour le glisser-déposer. */}
        <div className="card overflow-x-auto p-1">
          {mode === 'svg' ? (
            <div className="relative w-full min-w-[560px]">
              <div
                ref={svgWrapRef}
                className={'w-full select-none ' + (edit ? 'touch-none' : '')}
                style={{ cursor: edit ? 'grab' : undefined }}
                onPointerDown={onPointerDown}
                onPointerMove={onPointerMove}
                onPointerUp={onPointerUp}
                onClick={onSvgClick}
                dangerouslySetInnerHTML={{
                  __html: `<svg viewBox="0 0 ${VIEW_W} ${VIEW_H}" width="100%" role="img" aria-label="Plan de la salle">${svg}</svg>`
                }}
              />
              {/* Montants au-dessus de chaque table occupée : Total / Payé / Reste.
                  Positionnés en % sur le conteneur (repère SVG 1000×640), ancrés
                  à 3,0 m de haut, donc au-dessus du badge SVG de la table. */}
              {planTables
                .filter(t => status[t.code])
                .map(t => {
                  const st = status[t.code]
                  const [sx, sy] = camera(cam).p(t.x, 3.0, t.z)
                  return (
                    <button
                      key={t.code}
                      type="button"
                      className="absolute z-10 whitespace-nowrap rounded-full px-2 py-0.5 text-[11px] font-bold leading-tight sm:text-xs"
                      style={{
                        left: `${(sx / VIEW_W) * 100}%`,
                        top: `${(sy / VIEW_H) * 100}%`,
                        transform: 'translate(-50%,-100%)',
                        color: '#f6ead6',
                        background: 'rgba(2,24,19,.93)',
                        border: '1px solid ' + FLOOR_COLORS[st.key].color
                      }}
                      onClick={() => setSelected(t.code)}
                      title={`${t.label} — Total ${M(st.total)}, déjà payé ${M(st.paid)}, reste ${M(st.rest)}`}
                    >
                      Total {M(st.total)} · Payé {M(st.paid)} · Reste {M(st.rest)}
                    </button>
                  )
                })}
            </div>
          ) : (
            <div ref={threeWrapRef} className="relative w-full" style={{ minHeight: 560 }} />
          )}
        </div>

        {/* Panneau latéral : détail + en ligne / livraisons */}
        <aside className="space-y-3">
          {edit && selectedTable && editForm && (
            <div className="card space-y-2 p-3 text-sm" style={{ borderColor: 'var(--gold)' }}>
              <b className="serif text-base">Modifier la table</b>
              <label className="block">
                Code
                <input className="inp mt-1 w-full" value={editForm.code} maxLength={8} onChange={e => setEditForm(f => ({ ...f, code: e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, '') }))} />
              </label>
              <label className="block">
                Nom affiché
                <input className="inp mt-1 w-full" value={editForm.label} maxLength={40} onChange={e => setEditForm(f => ({ ...f, label: e.target.value }))} />
              </label>
              <div className="grid grid-cols-2 gap-2">
                <label className="block">
                  Places
                  <input type="number" min="1" max="50" className="inp mt-1 w-full" value={editForm.seats} onChange={e => setEditForm(f => ({ ...f, seats: e.target.value }))} />
                </label>
                <label className="block">
                  Zone
                  <select className="inp mt-1 w-full" value={editForm.zone} onChange={e => setEditForm(f => ({ ...f, zone: e.target.value }))}>
                    {['SALLE', 'Z1', 'Z2', 'Z3'].map(z => (
                      <option key={z} value={z}>{z === 'SALLE' ? 'Salle' : 'Zone ' + z.slice(1)}</option>
                    ))}
                  </select>
                </label>
              </div>
              <p className="mut text-xs">
                Position : x {selectedTable.x} · z {selectedTable.z} — déplacez la table dans le plan pour changer sa zone.
              </p>
              <div className="grid grid-cols-2 gap-2">
                <button className="btn gold sm" onClick={renameSelected}>
                  Enregistrer
                </button>
                <button className="btn sm red" onClick={deleteSelected}>
                  Supprimer
                </button>
              </div>
            </div>
          )}
          {selectedOrder ? (
            <div className="space-y-2 rounded-xl p-4 text-sm shadow-lg" style={{ background: '#f6ead6', color: '#2b2118' }}>
              <div className="border-b-2 border-dashed pb-2 text-center" style={{ borderColor: '#b39a72' }}>
                <div className="serif text-lg font-bold tracking-wide">FICHE TABLE</div>
                <div className="text-xs font-bold">{selectedTable ? selectedTable.label : selectedOrder.table || 'En ligne / Livraison'} · Ridwane Restaurant</div>
              </div>
              <div className="flex items-baseline justify-between gap-2">
                <b className="serif text-base">{selectedTable ? selectedTable.label : selectedOrder.table || 'En ligne / Livraison'}</b>
                <span className="text-xs opacity-70">
                  {hm(selectedOrder.t)} · {ticketNo(selectedOrder)}
                </span>
              </div>
              <span
                className="inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-xs font-bold"
                style={{
                  color: FLOOR_COLORS[statusByTable([selectedOrder])[selectedOrder.tableCode]?.key || 'attente']?.color || '#f97316',
                  border: '1px solid currentColor'
                }}
              >
                ● {selectedOrder.st}
              </span>
              <OrderLines items={selectedOrder.items} />
              <div className="bd space-y-0.5 border-t pt-2 font-bold">
                <div className="flex justify-between">
                  <span>Total</span>
                  <span className="gt">{M(tot(selectedOrder))}</span>
                </div>
                <div className="flex justify-between font-normal">
                  <span>Déjà payé</span>
                  <span>{M(paid(selectedOrder))}</span>
                </div>
                <div className={'flex justify-between ' + (rest(selectedOrder) > 0 ? 'text-red-300' : 'text-emerald-400')}>
                  <span>Reste</span>
                  <span>{rest(selectedOrder) > 0 ? M(rest(selectedOrder)) : 'Soldé'}</span>
                </div>
              </div>
              {selectedOrder.pays?.length > 0 && (
                <div className="mut text-xs">
                  Paiements : {selectedOrder.pays.map(p => M(p.amt) + ' · ' + p.op).join(' — ')}
                </div>
              )}
              {canPay && rest(selectedOrder) > 0 && (
                <div className="grid grid-cols-2 gap-2 pt-1">
                  <button className="btn gold sm" onClick={() => pay(selectedOrder, false)}>
                    Encaisser total ({M(rest(selectedOrder))})
                  </button>
                  <button className="btn sm" onClick={() => pay(selectedOrder, true)}>
                    Encaisser partiel
                  </button>
                </div>
              )}
              <button className="btn sm w-full" onClick={() => setSelected(null)}>
                Fermer
              </button>
              {history.length > 0 && (
                <div className="bd border-t pt-2">
                  <div className="mut mb-1 text-xs font-bold">Historique de la table</div>
                  {history.map(o => (
                    <div key={o.id} className="flex justify-between gap-2 py-0.5 text-xs">
                      <span>
                        {dt(o.t)} · {ticketNo(o)} · {o.st}
                      </span>
                      <span className="whitespace-nowrap">{M(tot(o))}</span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          ) : (
            <div className="card p-3 text-sm">
              <p className="mut">Cliquez sur une table pour voir sa commande, ses montants et son historique.</p>
            </div>
          )}

          {/* Zone spéciale : commandes en ligne / livraisons */}
          <div className="card p-3 text-sm">
            <div className="mb-2 flex items-baseline justify-between">
              <b className="serif text-base">Commandes en ligne / Livraisons</b>
              <span className="mut text-xs">{online.length}</span>
            </div>
            {online.length === 0 ? (
              <p className="mut">Aucune commande en ligne ou livraison en cours.</p>
            ) : (
              <ul className="space-y-2">
                {online.map(o => {
                  const st = statusByTable([o])[o.tableCode]
                  const key = st?.key || 'attente'
                  return (
                    <li key={o.id}>
                      <button
                        className={'flex w-full items-center justify-between gap-2 rounded-lg border px-2 py-1.5 text-left ' + (selected === 'online:' + o.id ? 'gold' : '')}
                        style={{ borderColor: FLOOR_COLORS[key].color + '55' }}
                        onClick={() => setSelected('online:' + o.id)}
                      >
                        <span>
                          <span className="mr-1.5 inline-block h-2.5 w-2.5 rounded-full" style={{ background: FLOOR_COLORS[key].color }} />
                          <b>{o.table || 'En ligne'}</b> · {ticketNo(o)} · {hm(o.t)}
                          <span className="mut block text-xs">
                            {(o.items || []).reduce((a, i) => a + i.qty, 0)} art. · Total {M(tot(o))} · Reste {M(rest(o))}
                          </span>
                        </span>
                        <span className="whitespace-nowrap font-bold">{M(tot(o))}</span>
                      </button>
                    </li>
                  )
                })}
              </ul>
            )}
          </div>
        </aside>
      </div>

      {payOrder && <PayDialog order={payOrder} onClose={() => setPayOrder(null)} />}
    </div>
  )
}
