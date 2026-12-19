// ---------------------------------------------------------------------------
// Licences — Ridwane Restaurant v2
// La validité d'une licence est vérifiée auprès du Supabase CENTRAL des
// licences (un seul projet, chez Eod). La base du restaurant (tenant) n'est
// jamais interrogée ici.
//   - ESSAI_7J : valide 7 jours (date_expiration), puis bloquée.
//   - A_VIE    : sans expiration.
//   - statut_actif = false : licence suspendue -> bloquée.
//   - Quota : max_appareils (défaut 3) ; chaque appareil est enregistré
//     (claim_device) et peut être libéré (release_device).
// Cache 24 h en localStorage + grâce hors-ligne de 7 jours si le central
// est injoignable (on réutilise alors la dernière validation connue).
// ---------------------------------------------------------------------------
import { createClient } from '@supabase/supabase-js'
import { getTenantConfig } from '@/lib/tenant-config'

// Projet central des licences : l'env prime, les valeurs ci-dessous sont
// les valeurs de secours (clé ANON = publique, conçue pour le front ; la
// sécurité vient des RPC security definer + de la RLS côté central).
export const LICENSE_SUPABASE_URL =
  process.env.NEXT_PUBLIC_LICENSE_SUPABASE_URL || 'https://cihqdzrqrxlbmdduyflf.supabase.co'
export const LICENSE_SUPABASE_ANON_KEY =
  process.env.NEXT_PUBLIC_LICENSE_SUPABASE_ANON_KEY || 'sb_publishable_7KyUsI5b4jQ-L2xWIaH5Kw_Y12gea5y'
export const SUPER_ADMIN_EMAIL = (process.env.NEXT_PUBLIC_SUPER_ADMIN_EMAIL || 'Eod3454@gmail.com').toLowerCase()
export const DEFAULT_MAX_DEVICES = 3

const CACHE_KEY = 'dugout_license_cache'
const DEVICE_KEY = 'dugout_device_id'
const CACHE_TTL_MS = 24 * 3600 * 1000 // 24 h
const OFFLINE_GRACE_MS = 7 * 24 * 3600 * 1000 // 7 jours

let centralClient = null

/** Client du Supabase central (session persistée pour le Super-Admin). */
export function getCentralClient() {
  if (!centralClient) {
    centralClient = createClient(LICENSE_SUPABASE_URL, LICENSE_SUPABASE_ANON_KEY, {
      auth: {
        persistSession: true,
        autoRefreshToken: true,
        detectSessionInUrl: false,
        storageKey: 'dugout-license-auth'
      }
    })
  }
  return centralClient
}

/** Identifiant stable de cet appareil (créé une fois, conservé). */
export function getDeviceId() {
  try {
    if (typeof window === 'undefined') return 'serveur'
    let id = window.localStorage.getItem(DEVICE_KEY)
    if (!id) {
      id =
        typeof crypto !== 'undefined' && crypto.randomUUID
          ? crypto.randomUUID()
          : 'dev-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10)
      window.localStorage.setItem(DEVICE_KEY, id)
    }
    return id
  } catch {
    return 'appareil-inconnu'
  }
}

/** Libellé lisible de l'appareil (pour le tableau Super-Admin). */
export function getDeviceLabel() {
  try {
    if (typeof window === 'undefined') return 'Serveur'
    if (typeof navigator !== 'undefined' && navigator.userAgent) {
      return navigator.userAgent.slice(0, 120)
    }
    return 'Navigateur'
  } catch {
    return 'Navigateur'
  }
}

function readCache() {
  try {
    if (typeof window === 'undefined') return null
    const raw = window.localStorage.getItem(CACHE_KEY)
    return raw ? JSON.parse(raw) : null
  } catch {
    return null
  }
}

function writeCache(entry) {
  try {
    if (typeof window === 'undefined') return
    window.localStorage.setItem(CACHE_KEY, JSON.stringify(entry))
  } catch {
    /* stockage indisponible : pas de cache */
  }
}

/**
 * Valide la licence de ce restaurant auprès du central.
 * @param {string} [licenceKey] - sinon la clé enregistrée dans la config tenant.
 * @returns {Promise<{valid:boolean, reason?:string, type?:string, expiresAt?:string|null,
 *   maxDevices?:number, devices?:number, offline?:boolean, cached?:boolean}>}
 * Raisons possibles : 'not_found' | 'suspended' | 'expired' | 'quota' |
 * 'offline' (central injoignable, sans cache valable) | 'no_key'.
 */
export async function validateLicense(licenceKey) {
  const key = (licenceKey || getTenantConfig().licenceKey || '').trim()
  if (!key) return { valid: false, reason: 'no_key' }

  const cache = readCache()
  const now = Date.now()

  // Cache frais (< 24 h) pour la même clé : pas d'appel réseau.
  if (cache && cache.key === key && now - cache.checkedAt < CACHE_TTL_MS) {
    return { ...cache.result, cached: true }
  }

  let result
  try {
    const { data, error } = await getCentralClient().rpc('claim_device', {
      p_key: key,
      p_device_id: getDeviceId(),
      p_device_label: getDeviceLabel()
    })
    if (error) throw error
    const d = data || {}
    result = {
      valid: d.ok === true,
      reason: d.ok === true ? undefined : d.reason || 'not_found',
      type: d.type_licence,
      expiresAt: d.date_expiration || null,
      maxDevices: d.max_appareils ?? DEFAULT_MAX_DEVICES,
      devices: d.appareils_actifs ?? 0,
      offline: false
    }
  } catch (e) {
    // Central injoignable : grâce hors-ligne de 7 jours sur la dernière validation.
    if (cache && cache.key === key && now - cache.checkedAt < OFFLINE_GRACE_MS) {
      return { ...cache.result, offline: true, cached: true }
    }
    return { valid: false, reason: 'offline', offline: true, error: e?.message || 'Central injoignable' }
  }

  writeCache({ key, checkedAt: now, result })
  return result
}

/** Libère cet appareil du quota de la licence (ex. appareil remplacé). */
export async function releaseLicenseDevice(licenceKey) {
  const key = (licenceKey || getTenantConfig().licenceKey || '').trim()
  if (!key) return { ok: false, reason: 'no_key' }
  const { data, error } = await getCentralClient().rpc('release_device', {
    p_key: key,
    p_device_id: getDeviceId()
  })
  if (error) return { ok: false, reason: 'error', error: error.message }
  try {
    if (typeof window !== 'undefined') window.localStorage.removeItem(CACHE_KEY)
  } catch {
    /* ignore */
  }
  return { ok: data?.ok === true, ...(data || {}) }
}
