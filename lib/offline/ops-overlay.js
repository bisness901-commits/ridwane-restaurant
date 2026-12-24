/**
 * Affichage des opérations « op » encore en file (stock, clôture, livreurs…).
 * Fonctions pures : liste lue (serveur ou copie locale) + file -> liste affichée.
 * Une opération envoyée quitte la file, donc jamais de double comptage.
 * Une opération refusée (conflict) n'est pas appliquée à l'écran.
 */
const n = v => Number(v) || 0
const byName = (a, b) => String(a.name || a.label || '').localeCompare(String(b.name || b.label || ''))
const patch = (rows, id, fn) => rows.map(r => (r.id === id ? { ...r, ...fn(r) } : r))
const lows = r => ({
  is_low: n(r.min_qty) > 0 && n(r.qty_on_hand) <= n(r.min_qty),
  is_low_cuisine: n(r.min_cuisine) > 0 && n(r.qty_cuisine) <= n(r.min_cuisine)
})

const APPLY = {
  stock: (rows, op, a) => {
    const move = fn => patch(rows, a.id, r => { const next = { ...r, ...fn(r) }; return { ...next, ...lows(next) } })
    switch (op) {
      case 'stock_in': return move(r => ({ qty_on_hand: n(r.qty_on_hand) + n(a.qty), ...(a.unit_cost != null ? { last_unit_cost: a.unit_cost } : {}) }))
      case 'stock_out': return move(r => ({ qty_on_hand: n(r.qty_on_hand) - n(a.qty), qty_cuisine: n(r.qty_cuisine) + n(a.qty) }))
      case 'stock_use': return move(r => ({ qty_cuisine: n(r.qty_cuisine) - n(a.qty) }))
      case 'stock_count': return move(() => (a.location === 'cuisine' ? { qty_cuisine: n(a.counted) } : { qty_on_hand: n(a.counted) }))
      case 'stock_item_add':
        return rows.some(r => r.id === a.id) ? rows
          : [...rows, { ...a, is_active: true, qty_on_hand: 0, qty_cuisine: 0, ...lows({ ...a, qty_on_hand: 0, qty_cuisine: 0 }) }].sort(byName)
      case 'stock_item_update':
        if (a.is_active === false) return rows.filter(r => r.id !== a.id)
        return move(() => ({ ...(a.min_qty != null ? { min_qty: a.min_qty } : {}), ...(a.min_cuisine != null ? { min_cuisine: a.min_cuisine } : {}) }))
      default: return rows
    }
  },
  stock_archived: (rows, op, a) => (op === 'stock_item_update' && a.is_active ? rows.filter(r => r.id !== a.id) : rows),
  zones: (rows, op, a) =>
    op === 'zone_add' && !rows.some(r => r.id === a.id) ? [...rows, a].sort(byName)
      : op === 'zone_update' ? patch(rows, a.id, () => ({ fee: a.fee })) : rows,
  couriers: (rows, op, a) =>
    op === 'courier_add' && !rows.some(r => r.id === a.id) ? [...rows, { ...a, is_active: true }].sort(byName)
      : op === 'courier_active' ? patch(rows, a.id, () => ({ is_active: a.is_active })) : rows,
  order_couriers: (rows, op, a, at) => {
    if (op !== 'courier_assign' && op !== 'courier_unassign') return rows
    const others = rows.filter(r => r.order_id !== a.order_id)
    return op === 'courier_unassign' ? others : [{ ...a, assigned_at: new Date(at).toISOString() }, ...others]
  },
  closures: (rows, op, a, at) =>
    op === 'closure_add' && !rows.some(r => r.id === a.id) ? [{ ...a, created_at: new Date(at).toISOString() }, ...rows] : rows,
  charges: (rows, op, a) =>
    op === 'charge_add' && !rows.some(r => r.id === a.id) ? [...rows, a].sort(byName)
      : op === 'charge_delete' ? rows.filter(r => r.id !== a.id) : rows,
  ingredients: (rows, op, a) =>
    op === 'ingredient_add' && !rows.some(r => r.id === a.id) ? [...rows, a].sort(byName)
      : op === 'ingredient_stock' ? patch(rows, a.id, () => ({ stock_qty: a.stock_qty })) : rows,
  recipes: (rows, op, a) =>
    op !== 'recipe_save' ? rows
      : [...rows.filter(r => r.menu_item_id !== a.menu_item_id), ...(a.lines || []).map(l => ({ ...l, menu_item_id: a.menu_item_id }))],
  recipe_options: (rows, op, a) =>
    op !== 'recipe_save' || a.options == null ? rows
      : [...rows.filter(r => r.menu_item_id !== a.menu_item_id), ...a.options.map(o => ({ ...o, menu_item_id: a.menu_item_id }))]
}

/** @param entries entrées de file, triées de la plus ancienne à la plus récente */
export function applyOps(list, rows, entries) {
  const fn = APPLY[list]
  if (!fn) return rows
  return (entries || [])
    .filter(e => e.kind === 'op' && !e.conflict)
    .reduce((acc, e) => {
      const p = e.payload || {}
      const args = p.orderId ? { ...p.args, order_id: p.orderId } : p.args || {}
      return fn(acc, p.op, args, e.created_at || 0)
    }, rows || [])
}
