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
export const listIngredients = () => sb().from('ingredients').select('*').order('name').then(unwrap)
export const addIngredient = row => sb().from('ingredients').insert(row).select().single().then(unwrap)
export const updateIngredient = (id, patch) => sb().from('ingredients').update(patch).eq('id', id).then(unwrap)

export const listRecipes = () => sb().from('recipes').select('*').then(unwrap)
export const saveRecipe = (menuItemId, lines, options = null) =>
  sb().rpc('staff_save_recipe', { p_menu_item: menuItemId, p_lines: lines, p_options: options }).then(unwrap)
export const saveRecipeLines = (menuItemId, lines) => saveRecipe(menuItemId, lines, null)
export const listRecipeOptions = () => sb().from('recipe_options').select('*').then(unwrap)
export const saveRecipeOptions = async (menuItemId, options) => {
  const lines = await sb().from('recipes').select('ingredient_id,qty,unit').eq('menu_item_id', menuItemId).then(unwrap)
  return saveRecipe(menuItemId, lines, options)
}

/** Déduction du stock après une commande (fonction SQL staff_deduct_recipe). */
export const deductRecipe = orderId => sb().rpc('staff_deduct_recipe', { p_order: orderId }).then(unwrap)

// --- Clôture ----------------------------------------------------------------
export const saveClosure = row => sb().from('cash_closures').insert(row).select().single().then(unwrap)
export const listClosures = () => sb().from('cash_closures').select('*').order('created_at', { ascending: false }).limit(30).then(unwrap)

// --- Livraison --------------------------------------------------------------
export const listZones = () => sb().from('delivery_zones').select('*').order('name').then(unwrap)
export const addZone = ({ name, fee }) => sb().from('delivery_zones').insert({ name: name.trim(), fee: Number(fee) }).select().single().then(unwrap)
export const updateZone = (id, patch) => sb().from('delivery_zones').update(patch).eq('id', id).then(unwrap)
export const listCouriers = () => sb().from('couriers').select('*').order('name').then(unwrap)
export const addCourier = ({ name, phone }) =>
  sb().from('couriers').insert({ name: name.trim(), phone: phone?.trim() || null }).select().single().then(unwrap)
export const setCourierActive = (id, active) => sb().from('couriers').update({ is_active: active }).eq('id', id).then(unwrap)
export const listOrderCouriers = () => sb().from('order_courier').select('*').order('assigned_at', { ascending: false }).limit(200).then(unwrap)
export const assignCourier = ({ orderId, courierId, zoneId }) =>
  sb().from('order_courier').upsert({ order_id: orderId, courier_id: courierId, zone_id: zoneId || null }, { onConflict: 'order_id' }).then(unwrap)

// --- Comptabilité -----------------------------------------------------------
export const listFixedCharges = () => sb().from('fixed_charges').select('*').order('label').then(unwrap)
export const addFixedCharge = ({ label, amount, frequency }) =>
  sb().from('fixed_charges').insert({ label: label.trim(), amount: Number(amount), frequency: frequency || 'mensuel' }).select().single().then(unwrap)
// .select() indispensable : sans lui PostgREST renvoie data=null même
// quand la suppression réussit, et l'écran (qui distingue null = erreur
// safeQuery) ne retirait jamais la charge supprimée. Avec select, on
// reçoit les lignes réellement supprimées ([] si déjà partie / RLS).
export const deleteFixedCharge = id => sb().from('fixed_charges').delete().eq('id', id).select('id').then(unwrap)
export const listLosses = () => sb().from('losses').select('*').order('created_at', { ascending: false }).limit(100).then(unwrap)
export const addLoss = row => sb().from('losses').insert(row).select().single().then(unwrap)
