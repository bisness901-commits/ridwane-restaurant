'use client'

import { useEffect, useState } from 'react'
import { useRouter } from 'next/navigation'
import { isConfigured } from '@/lib/config'
import { isTenantConfigured } from '@/lib/tenant-config'

/**
 * Garde BYOD (v2) — à placer dans les pages serveur qui ne peuvent pas lire
 * le localStorage : la décision se prend côté navigateur.
 *   - Tenant configuré (localStorage) OU .env historique configuré -> on
 *     affiche les enfants.
 *   - Sinon -> redirection vers /setup (l'assistant d'installation).
 * `fallback` s'affiche pendant la vérification (par défaut rien).
 */
export default function TenantGate({ children, fallback = null }) {
  const router = useRouter()
  const [ready, setReady] = useState(false)

  useEffect(() => {
    if (isTenantConfigured() || isConfigured()) {
      setReady(true)
    } else {
      router.replace('/setup')
    }
  }, [router])

  if (!ready) return fallback
  return children
}
