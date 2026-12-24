/**
 * Inventaire du magasin — requêtes réutilisables (admin + gérant).
 * Le stock n'est jamais écrit directement : il résulte des mouvements enregistrés
 * par les fonctions SQL staff_stock_move / staff_stock_count (voir supabase/6_inventory.sql).
 */
import { supabaseBrowser } from '@/lib/supabase/browser'
import { newRowId, readList, runOp } from '@/lib/offline/ops'

export const UNITS = ['unité', 'kg', 'g', 'L', 'carton', 'sac', 'paquet', 'boîte', 'plaquette']
export const REASONS = ['Utilisé', 'Perte', 'Casse']

const sb = () => {
  const c = supabaseBrowser()
  if (!c) throw new Error('Supabase non configuré')
  return c
}
const unwrap = ({ data, error }) => {
  if (error) throw error
  return data
}

/** Stock actuel de tous les articles actifs (vue v_stock). */
export const listStock = () => readList('stock', () => sb().from('v_stock').select('*').eq('is_active', true).order('name').then(unwrap))

/** Articles archivés (invisibles dans v_stock, mais restaurables). */
export const listArchivedStock = () =>
  readList('stock_archived', () => sb().from('stock_items').select('id,name,unit,category,min_qty,min_cuisine').eq('is_active', false).order('name').then(unwrap))

/** Derniers mouvements. kind = 'entree' | 'sortie' | 'ajustement' | null (tous). */
export function listMovements({ kind = null, location = null, limit = 200 } = {}) {
  let q = sb()
    .from('stock_movements')
    .select('id,kind,location,qty,unit_cost,party,note,by_name,moved_at,stock_items(name,unit)')
    .order('moved_at', { ascending: false })
    .limit(limit)
  if (kind) q = q.eq('kind', kind)
  if (location) q = q.eq('location', location)
  return readList(['moves', kind || 'tous', location || 'tous'].join(':'), () => q.then(unwrap))
}

export const addStockItem = ({ name, unit, category, minQty, minCuisine }) => {
  const row = { name: name.trim(), unit, category: category?.trim() || null, min_qty: Number(minQty) || 0, min_cuisine: Number(minCuisine) || 0 }
  return runOp(sb(), 'stock_item_add', { id: newRowId(), ...row }, { legacy: () => sb().from('stock_items').insert(row).then(unwrap) })
}

/** patch : is_active, min_qty, min_cuisine. */
export const updateStockItem = (id, patch) =>
  runOp(sb(), 'stock_item_update', { id, ...patch }, { legacy: () => sb().from('stock_items').update(patch).eq('id', id).then(unwrap) })
export const archiveStockItem = id => updateStockItem(id, { is_active: false })

/** Entrée au magasin (achat / réception). */
export const stockIn = ({ item, qty, unitCost, supplier, note }) => {
  const cost = unitCost === '' || unitCost == null ? null : Number(unitCost)
  return runOp(sb(), 'stock_in', { id: item, qty, unit_cost: cost, party: supplier || null, note: note || null }, {
    legacy: () => sb().rpc('staff_stock_move', { p_item: item, p_kind: 'entree', p_qty: qty, p_unit_cost: cost, p_party: supplier || null, p_note: note || null }).then(unwrap)
  })
}

/** Envoi du MAGASIN vers la CUISINE : retire du stock magasin et ajoute au stock cuisine (une seule opération). */
export const stockOut = ({ item, qty, note }) =>
  runOp(sb(), 'stock_out', { id: item, qty, note: note || null }, {
    legacy: () => sb().rpc('staff_stock_move', { p_item: item, p_kind: 'sortie', p_qty: qty, p_note: note || null }).then(unwrap)
  })

/** Cuisine : déclare une consommation (reason = 'Utilisé' | 'Perte' | 'Casse'). Refusé si le stock cuisine est insuffisant. */
export const stockUse = ({ item, qty, reason, note }) =>
  runOp(sb(), 'stock_use', { id: item, qty, reason: reason || 'Utilisé', note: note || null }, {
    legacy: () => sb().rpc('staff_kitchen_use', { p_item: item, p_qty: qty, p_reason: reason || 'Utilisé', p_note: note || null }).then(unwrap)
  })

/** Comptage physique : fixe le stock du lieu ('magasin' ou 'cuisine') à `counted`. */
export const stockCount = ({ item, counted, note, location = 'magasin' }) =>
  runOp(sb(), 'stock_count', { id: item, counted, note: note || null, location }, {
    legacy: () => sb().rpc('staff_stock_count', { p_item: item, p_counted: counted, p_note: note || null, p_location: location }).then(unwrap)
  })

/** Vider tout le stock d'un lieu ('magasin' ou 'cuisine') : supprime tous ses
 *  mouvements, ce qui remet ses quantités à zéro (SQL 29, admin seulement).
 *  Les articles eux-mêmes sont gardés. */
export const clearStock = location => sb().rpc('staff_clear_stock', { p_location: location }).then(unwrap)
