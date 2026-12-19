// ---------------------------------------------------------------------------
// Configuration TENANT (BYOD) — Ridwane Restaurant v2
// Chaque restaurant possède SON projet Supabase gratuit. Ses coordonnées sont
// stockées dans le localStorage de l'appareil (jamais dans le code ni dans
// .env) : l'app n'héberge aucune donnée restaurant.
// Clés localStorage : tenant_supabase_url, tenant_supabase_anon_key,
// licence_key, restaurant_name.
// ---------------------------------------------------------------------------
import { createClient } from '@supabase/supabase-js'

export const TENANT_STORAGE_KEYS = {
  url: 'tenant_supabase_url',
  anonKey: 'tenant_supabase_anon_key',
  licenceKey: 'licence_key',
  restaurantName: 'restaurant_name'
}

function read(key) {
  try {
    if (typeof window === 'undefined') return ''
    return window.localStorage.getItem(key) || ''
  } catch {
    return ''
  }
}

/** Config tenant brute (chaînes vides si absente). */
export function getTenantConfig() {
  return {
    url: read(TENANT_STORAGE_KEYS.url).trim().replace(/\/$/, ''),
    anonKey: read(TENANT_STORAGE_KEYS.anonKey).trim(),
    licenceKey: read(TENANT_STORAGE_KEYS.licenceKey).trim(),
    restaurantName: read(TENANT_STORAGE_KEYS.restaurantName).trim()
  }
}

/**
 * Sauvegarde la config tenant (localStorage uniquement). Les champs non
 * fournis (undefined) conservent leur valeur actuelle ; une chaîne vide
 * efface le champ.
 */
export function saveTenantConfig({ url, anonKey, licenceKey, restaurantName }) {
  if (typeof window === 'undefined') return
  const cur = getTenantConfig()
  const norm = (v, old) => (v === undefined ? old : String(v || '').trim())
  const put = (k, v) => {
    if (!v) window.localStorage.removeItem(k)
    else window.localStorage.setItem(k, v)
  }
  put(TENANT_STORAGE_KEYS.url, norm(url, cur.url).replace(/\/$/, ''))
  put(TENANT_STORAGE_KEYS.anonKey, norm(anonKey, cur.anonKey))
  put(TENANT_STORAGE_KEYS.licenceKey, norm(licenceKey, cur.licenceKey))
  put(TENANT_STORAGE_KEYS.restaurantName, norm(restaurantName, cur.restaurantName))
  cached = null // la config a changé : le client sera recréé
}

/** Efface toute la config tenant (réinitialisation). */
export function clearTenantConfig() {
  if (typeof window === 'undefined') return
  Object.values(TENANT_STORAGE_KEYS).forEach(k => {
    try {
      window.localStorage.removeItem(k)
    } catch {
      /* stockage indisponible */
    }
  })
  cached = null
}

/** Vrai si une URL + une clé anon plausibles sont enregistrées. */
export function isTenantConfigured() {
  const { url, anonKey } = getTenantConfig()
  if (!/^https?:\/\/\S+$/i.test(url)) return false
  if (anonKey.length < 20) return false
  return !/VOTRE|COLLEZ|xxxx/i.test(url + anonKey)
}

let cached = null // { url, anonKey, client }

/**
 * Client Supabase du restaurant (tenant), créé dynamiquement depuis la
 * config localStorage. Session persistée en localStorage (clé dédiée
 * `dugout-tenant-auth`) : la connexion équipe survit au rechargement.
 * Retourne null si le tenant n'est pas configuré.
 */
export function getTenantClient() {
  const { url, anonKey } = getTenantConfig()
  if (!/^https?:\/\/\S+$/i.test(url) || anonKey.length < 20) return null
  if (cached && cached.url === url && cached.anonKey === anonKey) return cached.client
  const client = createClient(url, anonKey, {
    auth: {
      persistSession: true,
      autoRefreshToken: true,
      detectSessionInUrl: false,
      storageKey: 'dugout-tenant-auth'
    }
  })
  cached = { url, anonKey, client }
  return client
}

/** Alias navigateur (même client : session en localStorage). */
export function getTenantBrowserClient() {
  return getTenantClient()
}
