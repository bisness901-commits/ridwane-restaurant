/**
 * Plan 3D du restaurant — moteur léger sans dépendance (projection orthographique + tri des faces).
 * Fonctions pures : le même fichier sert à l'app Next.js (components/pos/FloorPlan.js) et à l'aperçu.
 * Repère : x = est-ouest, z = nord-sud, y = hauteur (en mètres).
 *
 * Style diorama (reel Instagram DfnTiWDInLZ, garage "ATELIER HERMES") :
 * bâtiment sans toit, murs bas, sol en dalles, vue isométrique low-poly
 * façon maison de poupée. Le rendu Three.js de FloorPlan3D.js reprend les
 * mêmes repères et les mêmes positions (DIORAMA ci-dessous) : cuisine,
 * bar/comptoir, plantes, personnages, route et zone en ligne. Le rendu SVG
 * ici reste le fallback léger (aucune dépendance) et dessine les mêmes
 * éléments en version simplifiée.
 */
export const VIEW_W = 1000
export const VIEW_H = 640

export const STATUS = {
  libre: { label: 'Libre', color: '#d6c6a4' },
  attente: { label: 'En préparation', color: '#ffb347' },
  pret: { label: 'Prêt à servir', color: '#4cc38a' },
  servi: { label: 'À encaisser', color: '#5aa9ff' }
}

export const ZONES = {
  Z1: { label: 'ZONE 1', color: '#4cc38a', tint: '#14684f', f: [-0.6, -7.4, 8.2, -0.9] },
  Z2: { label: 'ZONE 2', color: '#5aa9ff', tint: '#1f5f8a', f: [-0.6, 0.9, 8.2, 7.4] },
  Z3: { label: 'ZONE 3 · BORD DE ROUTE', color: '#ffb347', tint: '#8a6a1f', f: [10.2, -6.8, 13.0, 6.8] },
  SALLE: { label: 'SALLE', color: '#e8c552', tint: '#5a3b22', f: [-14.5, -6.4, -2.5, 6.4] }
}
const ROAD = [14.2, -9.6, 19.4, 9.6]

/** Diorama (style reel DfnTiWDInLZ) : positions partagées SVG ↔ Three.js.
 *  Cuisine au fond de la SALLE, bar/comptoir dans l'allée, plantes aux
 *  coins, zone en ligne / livraisons près de l'entrée, route devant Z3. */
export const DIORAMA = {
  wallH: 1.1,
  kitchen: { x: -13.2, z: -5.2, w: 3.4, d: 2.2, label: 'CUISINE' },
  bar: { x: 3.8, z: -0.0, w: 4.6, d: 1.0, label: 'BAR' },
  plants: [
    { x: -13.8, z: 5.6 }, { x: -3.2, z: -5.8 }, { x: 7.6, z: -6.8 },
    { x: 7.6, z: 6.8 }, { x: 13.6, z: -7.6 }, { x: -13.8, z: -0.5 }
  ],
  // Personnages décoratifs (serveurs en bleu, clients assis) : positions
  // fixes ; FloorPlan3D ajoute en plus un client assis à chaque table occupée.
  staff: [
    { x: -11.0, z: -4.0, color: '#2563eb' },
    { x: 4.5, z: 1.6, color: '#2563eb' },
    { x: 11.6, z: 1.0, color: '#2563eb' }
  ],
  clients: [
    { x: -9.5, z: 2.0, color: '#e11d48' },
    { x: 3.0, z: -4.5, color: '#f59e0b' }
  ],
  onlineZone: { x: 11.6, z: 8.2, w: 3.2, d: 2.0, label: 'EN LIGNE / LIVRAISON' },
  roadLabel: 'ROUTE · GOUDRON'
}

/** Positions par défaut : Z1 et Z2 = 3 × 3 tables, Z3 = 4 tables alignées le long de la route, salle = grille. */
export function defaultPos(code, i = 0) {
  let m = /^Z([12])T(\d+)$/.exec(code)
  if (m) {
    const k = +m[2] - 1
    return { x: 1.2 + (k % 3) * 2.8, z: (m[1] === '1' ? -6.2 : 2.2) + Math.floor(k / 3) * 1.9 }
  }
  m = /^Z3T(\d+)$/.exec(code)
  if (m) return { x: 11.6, z: -4.8 + (+m[1] - 1) * 3.2 }
  m = /^S(\d+)$/.exec(code)
  const k = m ? +m[1] - 1 : i
  return { x: -11.6 + (k % 3) * 3.6, z: -2.6 + Math.floor(k / 3) * 5.2 }
}
export const zoneOf = code => {
  const m = /^Z([123])T/.exec(code)
  return m ? 'Z' + m[1] : 'SALLE'
}

/** Plan modifiable par restaurant : grille d'accrochage, limites, zone par position. */
export const snapPos = (x, z, step = 0.5) => ({ x: Math.round(x / step) * step, z: Math.round(z / step) * step })
export const clampPos = (x, z) => ({ x: Math.min(21, Math.max(-18, x)), z: Math.min(11, Math.max(-11, z)) })
export const zoneFromPos = (x, z) => {
  if (x >= 10.2 && z >= -6.8 && z <= 6.8) return 'Z3'
  if (x >= -0.6 && x <= 8.2 && z >= -7.4 && z <= -0.9) return 'Z1'
  if (x >= -0.6 && x <= 8.2 && z >= 0.9 && z <= 7.4) return 'Z2'
  return 'SALLE'
}
export const isValidTableCode = code => /^[A-Z0-9]{2,8}$/.test(String(code || '').toUpperCase())
/** Prochain code libre : T{max+1} en SALLE (codes T01.. existants), sinon Z1T/Z2T/Z3T/S{max+1}. */
export function nextTableCode(tables, zone = 'SALLE') {
  const codes = new Set((tables || []).map(t => String(t.code || '').toUpperCase()))
  const prefix = zone === 'Z1' ? 'Z1T' : zone === 'Z2' ? 'Z2T' : zone === 'Z3' ? 'Z3T' : null
  if (prefix) {
    for (let n = 1; n <= 99; n++) { const c = prefix + n; if (!codes.has(c)) return c }
    return prefix + '1'
  }
  const tNums = [...codes].map(c => (/^T(\d+)$/.exec(c) || [])[1]).filter(Boolean).map(Number)
  if (tNums.length) return 'T' + String(Math.max(...tNums) + 1).padStart(2, '0')
  for (let n = 1; n <= 99; n++) { const c = 'S' + n; if (!codes.has(c)) return c }
  return 'S1'
}

const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])
const money = n => Number(n || 0).toLocaleString('fr-FR') + ' MRU'
const shade = (hex, k) => {
  const [r, g, b] = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16))
  return `rgb(${Math.round(r * k)},${Math.round(g * k)},${Math.round(b * k)})`
}
const LIGHT = [-0.4, 0.85, -0.35]

/** Caméra orthographique : yaw = rotation autour de la scène, pitch = hauteur de vue (90° = vue de dessus). */
export function camera({ yaw = 35, pitch = 48, zoom = 0.9 } = {}) {
  const th = (yaw * Math.PI) / 180
  const ph = (pitch * Math.PI) / 180
  const ct = Math.cos(th), st = Math.sin(th), cp = Math.cos(ph), sp = Math.sin(ph)
  const s = 24 * zoom
  const cx = VIEW_W / 2, cy = VIEW_H / 2 + 24, ox = 3, oz = 0
  return {
    s, st, ct, sp, cp,
    p: (x, y, z) => {
      const dx = x - ox, dz = z - oz
      const X = dx * ct - dz * st, Z = dx * st + dz * ct
      return [cx + s * X, cy - s * (y * cp + Z * sp), Z * cp - y * sp] // x écran, y écran, profondeur (grand = loin)
    },
    /** écran -> sol (y = 0) : sert à déplacer une table à la souris / au doigt */
    inv: (sx, sy) => {
      const X = (sx - cx) / s, Z = (cy - sy) / (s * sp)
      return { x: X * ct + Z * st + ox, z: -X * st + Z * ct + oz }
    }
  }
}

const pts = a => a.map(v => v[0].toFixed(1) + ',' + v[1].toFixed(1)).join(' ')
const flat = (cam, c, y = 0) => c.map(([x, z]) => cam.p(x, y, z))
const rect = (x0, z0, x1, z1) => [[x0, z0], [x1, z0], [x1, z1], [x0, z1]]
const poly = (cam, c, fill, extra = '') => `<polygon points="${pts(flat(cam, c))}" fill="${fill}"${extra}/>`

function box(cam, x, z, w, d, h, color, extra = '') {
  const x0 = x - w / 2, x1 = x + w / 2, z0 = z - d / 2, z1 = z + d / 2
  const faces = [
    { n: [1, 0, 0], v: [[x1, 0, z0], [x1, 0, z1], [x1, h, z1], [x1, h, z0]] },
    { n: [-1, 0, 0], v: [[x0, 0, z1], [x0, 0, z0], [x0, h, z0], [x0, h, z1]] },
    { n: [0, 0, 1], v: [[x1, 0, z1], [x0, 0, z1], [x0, h, z1], [x1, h, z1]] },
    { n: [0, 0, -1], v: [[x0, 0, z0], [x1, 0, z0], [x1, h, z0], [x0, h, z0]] }
  ]
  let o = ''
  for (const f of faces) {
    if (f.n[0] * cam.st + f.n[2] * cam.ct >= 0) continue // face tournée vers l'arrière
    const k = 0.5 + 0.5 * Math.max(0, f.n[0] * LIGHT[0] + f.n[1] * LIGHT[1] + f.n[2] * LIGHT[2])
    o += `<polygon points="${pts(f.v.map(q => cam.p(...q)))}" fill="${shade(color, k)}"${extra}/>`
  }
  const top = [[x0, h, z0], [x1, h, z0], [x1, h, z1], [x0, h, z1]].map(q => cam.p(...q))
  return o + `<polygon points="${pts(top)}" fill="${shade(color, 0.95)}"${extra}/>`
}

function cyl(cam, x, z, r, h, y0, color) {
  const [bx, by] = cam.p(x, y0, z), [tx, ty] = cam.p(x, y0 + h, z)
  const rx = r * cam.s, ry = r * cam.s * cam.sp
  const side = `M${(bx - rx).toFixed(1)},${by.toFixed(1)} A${rx.toFixed(1)},${ry.toFixed(1)} 0 0 0 ${(bx + rx).toFixed(1)},${by.toFixed(1)} L${(tx + rx).toFixed(1)},${ty.toFixed(1)} A${rx.toFixed(1)},${ry.toFixed(1)} 0 0 1 ${(tx - rx).toFixed(1)},${ty.toFixed(1)} Z`
  return `<path d="${side}" fill="${shade(color, 0.68)}"/><ellipse cx="${tx.toFixed(1)}" cy="${ty.toFixed(1)}" rx="${rx.toFixed(1)}" ry="${ry.toFixed(1)}" fill="${shade(color, 1)}"/>`
}

function tableSvg(cam, t, st, selected, edit, pal) {
  const s = (pal && pal[st.key]) || STATUS[st.key] || STATUS.attente
  const [gx, gy] = cam.p(t.x, 0, t.z)
  const ry = cam.s * cam.sp
  const parts = [{ d: 0, s: cyl(cam, t.x, t.z, 0.08, 0.72, 0, '#9aa7a2') }]
  for (let k = 0; k < 4; k++) {
    const a = Math.PI / 4 + (k * Math.PI) / 2
    const cx = t.x + Math.cos(a) * 1.05, cz = t.z + Math.sin(a) * 1.05
    parts.push({ d: cam.p(cx, 0.25, cz)[2], s: cyl(cam, cx, cz, 0.26, 0.5, 0, '#27463d') })
  }
  parts[0].d = cam.p(t.x, 0.4, t.z)[2]
  parts.push({ d: cam.p(t.x, 0.76, t.z)[2] - 0.01, s: cyl(cam, t.x, t.z, 0.68, 0.07, 0.72, s.color) })
  parts.sort((a, b) => b.d - a.d)
  const glow = st.key === 'libre' ? '' : `<ellipse cx="${gx.toFixed(1)}" cy="${gy.toFixed(1)}" rx="${(1.95 * cam.s).toFixed(1)}" ry="${(1.95 * ry).toFixed(1)}" fill="${s.color}" opacity=".22"${st.key === 'pret' ? ' class="pulse"' : ''}/>`
  const ring = selected ? `<ellipse cx="${gx.toFixed(1)}" cy="${gy.toFixed(1)}" rx="${(1.75 * cam.s).toFixed(1)}" ry="${(1.75 * ry).toFixed(1)}" fill="none" stroke="#e8c552" stroke-width="3"/>` : ''
  const dash = edit ? `<ellipse cx="${gx.toFixed(1)}" cy="${gy.toFixed(1)}" rx="${(1.6 * cam.s).toFixed(1)}" ry="${(1.6 * ry).toFixed(1)}" fill="none" stroke="#fff" stroke-width="1.4" stroke-dasharray="5 4" opacity=".8"/>` : ''
  const hit = `<ellipse cx="${gx.toFixed(1)}" cy="${gy.toFixed(1)}" rx="${(1.5 * cam.s).toFixed(1)}" ry="${(1.5 * ry + 6).toFixed(1)}" fill="transparent"/>`
  return `<g data-code="${esc(t.code)}" style="cursor:${edit ? 'grab' : 'pointer'}">${glow}${ring}${dash}${parts.map(p => p.s).join('')}${hit}</g>`
}

/** model = { cam, tables:[{code,label,x,z}], status:{code:{key,count,total}}, selected, edit, palette? } -> contenu SVG (viewBox 1000×640).
 *  `palette` (optionnel) remplace STATUS pour les couleurs/libellés : utilisé par
 *  components/pos/FloorPlan3D.js pour les couleurs imposées (Vert Libre, Orange
 *  Commande en cours, Bleu Paiement partiel, Rouge Plat prêt). Sans palette,
 *  le rendu historique est inchangé. */
export function renderSvg(m) {
  const cam = camera(m.cam)
  const pal = m.palette || STATUS
  const palOf = k => (pal && pal[k]) || STATUS[k] || STATUS.attente
  const f = (m.ts || 1) * Math.min(1.25, Math.max(0.85, cam.s / 24)) // taille du texte (adaptée à l'écran)
  let g = poly(cam, rect(-19, -12, 22, 12), '#061a15')
  const zf = k => ZONES[k].f
  const zone = k => {
    const [x0, z0, x1, z1] = zf(k)
    return poly(cam, rect(x0, z0, x1, z1), ZONES[k].tint, ` fill-opacity="${k === 'SALLE' ? 0.85 : 0.4}" stroke="${ZONES[k].color}" stroke-opacity=".55" stroke-width="1.5"`)
  }
  g += zone('Z1') + zone('Z2') + zone('Z3') + zone('SALLE')
  g += poly(cam, rect(-0.6, -0.9, 8.2, 0.9), '#0e3b30', ' fill-opacity=".8"') // allée centrale « c »
  g += poly(cam, rect(...ROAD), '#262b30') + poly(cam, rect(13.6, -9.6, 14.2, 9.6), '#59615f') // route (goudron) + trottoir
  for (let z = -9; z < 9; z += 2.4) g += poly(cam, rect(16.6, z, 16.8, z + 1.2), '#e9e2c4', ' fill-opacity=".85"')
  // Diorama (fallback SVG) : dalles au sol, cuisine, bar, plantes, zone en ligne.
  for (let x = -18; x < 20; x += 2) g += `<polyline points="${pts(flat(cam, [[x, -11], [x, 11]]))}" stroke="#ffffff" stroke-opacity=".05"/>`
  for (let z = -10; z <= 10; z += 2) g += `<polyline points="${pts(flat(cam, [[-18, z], [21, z]]))}" stroke="#ffffff" stroke-opacity=".05"/>`
  const dk = DIORAMA.kitchen
  g += box(cam, dk.x, dk.z, dk.w, dk.d, 1.0, '#b45309') // cuisine (fourneaux)
  g += box(cam, dk.x, dk.z, dk.w * 0.5, dk.d * 0.5, 1.5, '#78716c')
  const db = DIORAMA.bar
  g += box(cam, db.x, db.z, db.w, db.d, 1.0, '#92400e') // bar / comptoir
  g += box(cam, db.x, db.z, db.w, db.d * 0.4, 1.25, '#f6ead6')
  for (const p of DIORAMA.plants) g += cyl(cam, p.x, p.z, 0.32, 0.55, 0, '#15803d') // plantes
  const oz = DIORAMA.onlineZone
  g += poly(cam, rect(oz.x - oz.w / 2, oz.z - oz.d / 2, oz.x + oz.w / 2, oz.z + oz.d / 2), '#7c3aed', ' fill-opacity=".35" stroke="#a78bfa" stroke-width="1.5" stroke-dasharray="4 3"')
  if (m.edit) {
    for (let x = -18; x <= 21; x++) g += `<polyline points="${pts(flat(cam, [[x, -11], [x, 11]]))}" stroke="#fff" stroke-opacity=".06"/>`
    for (let z = -11; z <= 11; z++) g += `<polyline points="${pts(flat(cam, [[-18, z], [21, z]]))}" stroke="#fff" stroke-opacity=".06"/>`
  }
  const items = []
  const [sx0, sz0, sx1, sz1] = zf('SALLE')
  const scx = (sx0 + sx1) / 2, scz = (sz0 + sz1) / 2, dC = cam.p(scx, 1.2, scz)[2]
  const wall = (x, z, w, d) => {
    const dW = cam.p(x, 1.2, z)[2]
    items.push({ d: dW, s: box(cam, x, z, w, d, 2.5, '#9fb3ad', dW < dC ? ' fill-opacity=".16"' : ' fill-opacity=".78"') })
  }
  wall(scx, sz0, sx1 - sx0, 0.25); wall(scx, sz1, sx1 - sx0, 0.25); wall(sx0, scz, 0.25, sz1 - sz0); wall(sx1, scz, 0.25, sz1 - sz0)
  const sel = m.selected
  for (const t of m.tables) {
    const st = m.status[t.code] || { key: 'libre' }
    items.push({ d: cam.p(t.x, 0.4, t.z)[2], s: tableSvg(cam, t, st, sel === t.code, m.edit, pal) })
  }
  items.sort((a, b) => b.d - a.d)
  let o = g + items.map(i => i.s).join('')
  // étiquettes (toujours au premier plan)
  for (const z of Object.values(ZONES)) {
    const [x0, z0, x1, z1] = z.f
    const c = flat(cam, rect(x0, z0, x1, z1)).sort((p, q) => q[1] - p[1])[0]
    o += `<text x="${c[0].toFixed(1)}" y="${(c[1] + 15 * f).toFixed(1)}" text-anchor="middle" font-size="${(13 * f).toFixed(1)}" font-weight="800" letter-spacing="2" fill="${z.color}">${z.label}</text>`
  }
  const [rx, ry] = cam.p(16.9, 0, 9.9)
  o += `<text x="${rx.toFixed(1)}" y="${ry.toFixed(1)}" text-anchor="middle" font-size="${(12 * f).toFixed(1)}" font-weight="700" letter-spacing="2" fill="#9aa7a2">ROUTE · GOUDRON</text>`
  // Étiquettes diorama : cuisine, bar, zone en ligne.
  for (const [lbl, px, pz] of [[DIORAMA.kitchen.label, DIORAMA.kitchen.x, DIORAMA.kitchen.z], [DIORAMA.bar.label, DIORAMA.bar.x, DIORAMA.bar.z], [DIORAMA.onlineZone.label, DIORAMA.onlineZone.x, DIORAMA.onlineZone.z]]) {
    const [lx, ly] = cam.p(px, 1.7, pz)
    o += `<text x="${lx.toFixed(1)}" y="${ly.toFixed(1)}" text-anchor="middle" font-size="${(10 * f).toFixed(1)}" font-weight="800" letter-spacing="1.5" fill="#f6ead6">${lbl}</text>`
  }
  // Personnages (petits pions) : serveurs en bleu, clients en couleur.
  for (const p of [...DIORAMA.staff, ...DIORAMA.clients]) {
    const [cx2, cy2] = cam.p(p.x, 0.55, p.z)
    o += `<circle cx="${cx2.toFixed(1)}" cy="${cy2.toFixed(1)}" r="${(7 * f).toFixed(1)}" fill="${p.color}" stroke="#f6ead6" stroke-width="1.2"/>`
  }
  for (const t of m.tables) {
    const st = m.status[t.code] || { key: 'libre' }
    const [tx, ty] = cam.p(t.x, 0.8, t.z)
    o += `<text x="${tx.toFixed(1)}" y="${(ty + 5 * f).toFixed(1)}" text-anchor="middle" font-size="${(13 * f).toFixed(1)}" font-weight="800" fill="#0b2a22" pointer-events="none">${esc(t.label)}</text>`
    if (st.key !== 'libre') {
      const [bx, by] = cam.p(t.x, 2.0, t.z), c = palOf(st.key).color
      o += `<g transform="translate(${bx.toFixed(1)} ${by.toFixed(1)}) scale(${f.toFixed(2)})" pointer-events="none"><rect x="-58" y="-38" width="116" height="36" rx="9" fill="rgba(2,24,19,.93)" stroke="${c}" stroke-width="1.6"/><text y="-23" text-anchor="middle" font-size="12" font-weight="800" fill="${c}">${esc(palOf(st.key).label)}</text><text y="-9" text-anchor="middle" font-size="12" fill="#f6ead6">${esc(st.count)} art · ${esc(money(st.total))}</text><path d="M-5,-2 L5,-2 L0,5 Z" fill="${c}"/></g>`
    }
  }
  return `<defs><style>.pulse{animation:pl 1.3s ease-in-out infinite}@keyframes pl{50%{opacity:.08}}</style></defs>` + o
}

/** Statut de chaque table à partir des commandes ouvertes de l'app (mapOrder). */
export function tableStatus(orders) {
  const by = {}
  for (const o of orders || []) {
    if (o.closed || o.status === 'annule' || !o.tableCode) continue
    if (by[o.tableCode] && by[o.tableCode].t > o.t) continue
    by[o.tableCode] = {
      key: o.status === 'pret' ? 'pret' : o.status === 'servi' ? 'servi' : 'attente',
      count: (o.items || []).reduce((a, i) => a + i.qty, 0),
      total: o.subtotal, paid: o.paid, rest: Math.max(0, o.subtotal - o.paid), order: o, t: o.t
    }
  }
  return by
}
