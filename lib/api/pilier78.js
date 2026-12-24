// ---------------------------------------------------------------------------
// API Pilier 7 & 8 — accès direct (lecture/écriture simple) aux tables créées
// par supabase/13_pilier78.sql. Les opérations sensibles (paiement, commande)
// restent dans PosProvider / fonctions RPC ; ici on ne gère que les tables
// de gestion (clôture, livraison, recettes, comptabilité), protégées
// par RLS (manager / équipe, voir 13_pilier78.sql).
// Toutes les fonctions renvoient null + toast si les tables ne sont pas
// installées, au lieu de casser l'onglet.
// ---------------------------------------------------------------------------
import { supabaseBrowser } from '@/lib/supabase/browser'
import { newRowId, readList, runOp } from '@/lib/offline/ops'
import { toast } from '@/lib/toast'

export const RECIPE_UNITS = ['g', 'ml', 'pcs']
export const LOSS_REASONS = ['perime', 'casse', 'offert']
export const LOSS_LABELS = { perime: 'Périmé', casse: 'Casse', offert: 'Offert' }

const sb = () => {
  const c = supabaseBrowser()
  if (!c) throw new Error('Supabase non configuré')
  return c
}

const unwrap = ({ data, error }) => {
  if (error) throw error
  return data
}

/** Ajoute une ligne (id créé ici) et la renvoie, envoyée ou gardée en file. */
const addRow = async (op, table, row, extra = {}) => {
  const full = { id: newRowId(), ...row }
  await runOp(sb(), op, { ...full, ...extra }, { legacy: () => sb().from(table).insert(full).then(unwrap) })
  return { created_at: new Date().toISOString(), ...full }
}

/** Vrai si la table existe (13_pilier78.sql installé), faux sinon. */
export async function pilier78Installed() {
  try {
    const { error } = await sb().from('ingredients').select('id').limit(1)
    return !error
  } catch {
    return false
  }
}

/** Affiche le message d'installation manquante une fois par onglet. */
export function needPilier78() {
  toast('Installez supabase/13_pilier78.sql dans le SQL Editor Supabase', 'error')
  return null
}

/** Appel protégé : en cas d'erreur « table absente », toast + null. */
export async function safeQuery(fn) {
  try {
    return await fn()
  } catch (e) {
    const msg = String(e?.message || e)
    if (/relation .* does not exist|Could not find the table|PGRST205/i.test(msg)) {
      needPilier78()
      return null
    }
    toast(msg, 'error')
    return null
  }
}

// --- Ingrédients / recettes -------------------------------------------------
export const listIngredients = () => readList('ingredients', () => sb().from('ingredients').select('*').order('name').then(unwrap))
export const addIngredient = row => addRow('ingredient_add', 'ingredients', row)
export const setIngredientStock = (id, stock_qty) =>
  runOp(sb(), 'ingredient_stock', { id, stock_qty }, { legacy: () => sb().from('ingredients').update({ stock_qty }).eq('id', id).then(unwrap) })
export const updateIngredient = (id, patch) => sb().from('ingredients').update(patch).eq('id', id).then(unwrap)

export const listRecipes = () => readList('recipes', () => sb().from('recipes').select('*').then(unwrap))
export const saveRecipe = (menuItemId, lines, options = null) =>
  runOp(sb(), 'recipe_save', { menu_item_id: menuItemId, lines, options }, {
    legacy: () => sb().rpc('staff_save_recipe', { p_menu_item: menuItemId, p_lines: lines, p_options: options }).then(unwrap)
  })
export const saveRecipeLines = (menuItemId, lines) => saveRecipe(menuItemId, lines, null)
export const listRecipeOptions = () => readList('recipe_options', () => sb().from('recipe_options').select('*').then(unwrap))
export const saveRecipeOptions = async (menuItemId, options) => {
  const lines = await sb().from('recipes').select('ingredient_id,qty,unit').eq('menu_item_id', menuItemId).then(unwrap)
  return saveRecipe(menuItemId, lines, options)
}

/** Déduction du stock après une commande (fonction SQL staff_deduct_recipe). */
export const deductRecipe = orderId => sb().rpc('staff_deduct_recipe', { p_order: orderId }).then(unwrap)

// --- Clôture ----------------------------------------------------------------
/** marker : texte du service dans la note ; la base refuse une 2e clôture. */
export const saveClosure = (row, marker) => addRow('closure_add', 'cash_closures', row, { marker })
export const listClosures = () => readList('closures', () => sb().from('cash_closures').select('*').order('created_at', { ascending: false }).limit(30).then(unwrap))

// --- Livraison --------------------------------------------------------------
export const listZones = () => readList('zones', () => sb().from('delivery_zones').select('*').order('name').then(unwrap))
export const addZone = ({ name, fee }) => addRow('zone_add', 'delivery_zones', { name: name.trim(), fee: Number(fee) })
export const updateZone = (id, { fee }) =>
  runOp(sb(), 'zone_update', { id, fee }, { legacy: () => sb().from('delivery_zones').update({ fee }).eq('id', id).then(unwrap) })
export const listCouriers = () => readList('couriers', () => sb().from('couriers').select('*').order('name').then(unwrap))
export const addCourier = ({ name, phone }) => addRow('courier_add', 'couriers', { name: name.trim(), phone: phone?.trim() || null })
export const setCourierActive = (id, active) =>
  runOp(sb(), 'courier_active', { id, is_active: active }, { legacy: () => sb().from('couriers').update({ is_active: active }).eq('id', id).then(unwrap) })
export const listOrderCouriers = () => readList('order_couriers', () => sb().from('order_courier').select('*').order('assigned_at', { ascending: false }).limit(200).then(unwrap))
export const assignCourier = ({ orderId, courierId, zoneId }) =>
  runOp(sb(), 'courier_assign', { courier_id: courierId, zone_id: zoneId || null }, {
    orderId,
    legacy: () => sb().from('order_courier').upsert(
      { order_id: orderId, courier_id: courierId, zone_id: zoneId || null, assigned_at: new Date().toISOString() },
      { onConflict: 'order_id' }
    ).then(unwrap)
  })
export const unassignCourier = orderId =>
  runOp(sb(), 'courier_unassign', {}, { orderId, legacy: () => sb().from('order_courier').delete().eq('order_id', orderId).then(unwrap) })

// --- Comptabilité -----------------------------------------------------------
export const listFixedCharges = () => readList('charges', () => sb().from('fixed_charges').select('*').order('label').then(unwrap))
export const addFixedCharge = ({ label, amount, frequency }) =>
  addRow('charge_add', 'fixed_charges', { label: label.trim(), amount: Number(amount), frequency: frequency || 'mensuel' })
export const deleteFixedCharge = id =>
  runOp(sb(), 'charge_delete', { id }, { legacy: () => sb().from('fixed_charges').delete().eq('id', id).then(unwrap) })
export const listLosses = () => readList('losses', () => sb().from('losses').select('*').order('created_at', { ascending: false }).limit(100).then(unwrap))
export const addLoss = row => sb().from('losses').insert(row).select().single().then(unwrap)
