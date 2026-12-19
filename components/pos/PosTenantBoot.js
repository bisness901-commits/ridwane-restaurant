'use client'

import { useEffect, useState } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { supabaseBrowser } from '@/lib/supabase/browser'
import PosApp from '@/components/pos/PosApp'
import PosProvider from '@/components/pos/PosProvider'

/**
 * Démarrage du POS en mode BYOD (v2) : l'authentification ne peut pas passer
 * par le serveur (la config tenant est en localStorage), elle se fait donc
 * ici, côté navigateur, avec le client tenant.
 *   - Pas de session -> /login
 *   - Session sans ligne staff active -> écran « Compte sans rôle actif »
 *   - Sinon -> <PosProvider><PosApp /></PosProvider> (comme la voie .env)
 */
export default function PosTenantBoot() {
  const router = useRouter()
  const [state, setState] = useState({ status: 'checking', user: null, staff: null })

  useEffect(() => {
    let stop = false
    ;(async () => {
      const sb = supabaseBrowser()
      if (!sb) {
        router.replace('/setup')
        return
      }
      const {
        data: { user }
      } = await sb.auth.getUser()
      if (stop) return
      if (!user) {
        router.replace('/login')
        return
      }
      const { data } = await sb
        .from('staff')
        .select('full_name, role, is_active')
        .eq('id', user.id)
        .maybeSingle()
      if (stop) return
      if (!data || !data.is_active) {
        setState({ status: 'norole', user, staff: null })
        return
      }
      setState({ status: 'ok', user, staff: data })
    })()
    return () => {
      stop = true
    }
  }, [router])

  if (state.status === 'checking') {
    return (
      <main className="mx-auto flex min-h-dvh max-w-lg flex-col justify-center p-5">
        <div className="card p-6">
          <p className="mut text-sm">Connexion à votre base restaurant…</p>
        </div>
      </main>
    )
  }

  if (state.status === 'norole') {
    return (
      <main className="mx-auto flex min-h-dvh max-w-lg flex-col justify-center p-5">
        <div className="card p-6">
          <h1 className="serif text-xl font-bold">Compte sans rôle actif</h1>
          <p className="mut mt-2 text-sm">
            Le compte <b className="gt">{state.user?.email}</b> existe, mais aucune ligne
            <code className="gt"> public.staff </code>ne lui donne de rôle. Demande à l’admin :
          </p>
          <pre className="mt-3 overflow-x-auto rounded-xl p-3 text-xs" style={{ background: 'rgba(20,5,9,.6)' }}>
{`select public.promote_staff('${state.user?.email}', 'serveur', 'Prénom');`}
          </pre>
          <Link className="btn mt-4 w-full" href="/login">
            Changer de compte
          </Link>
        </div>
      </main>
    )
  }

  return (
    <PosProvider staff={state.staff}>
      <PosApp />
    </PosProvider>
  )
}
