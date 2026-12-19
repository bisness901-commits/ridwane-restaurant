'use client'

import { createBrowserClient } from '@supabase/ssr'
import { SUPABASE_ANON_KEY, SUPABASE_URL, isConfigured } from '@/lib/config'
import { getTenantBrowserClient, isTenantConfigured } from '@/lib/tenant-config'

let client = null

/**
 * Client Supabase côté navigateur.
 * Priorité BYOD (v2) : si un tenant est configuré en localStorage, on utilise
 * SON projet Supabase. Sinon, repli historique sur les variables .env
 * (installation Dugout d'origine). Session en cookie (env) ou en
 * localStorage (tenant) selon le client choisi.
 */
export function supabaseBrowser() {
  if (isTenantConfigured()) return getTenantBrowserClient()
  if (!isConfigured()) return null
  if (!client) client = createBrowserClient(SUPABASE_URL, SUPABASE_ANON_KEY)
  return client
}
