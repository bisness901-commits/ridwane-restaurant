import { redirect } from 'next/navigation'
import Link from 'next/link'
import SetupNotice from '@/components/SetupNotice'
import TenantGate from '@/components/TenantGate'
import AppGate from '@/components/AppGate'
import PosApp from '@/components/pos/PosApp'
import PosProvider from '@/components/pos/PosProvider'
import PosTenantBoot from '@/components/pos/PosTenantBoot'
import { isConfigured } from '@/lib/config'
import { getProfile } from '@/lib/supabase/server'

export const dynamic = 'force-dynamic'

export const metadata = { title: 'Espace équipe — Ridwane Restaurant' }

export default async function PosPage() {
  // BYOD (v2) sans .env : la config tenant est en localStorage, illisible
  // côté serveur. TenantGate décide côté navigateur (menu POS si tenant
  // configuré, sinon redirection vers /setup) ; PosTenantBoot authentifie
  // ensuite l'équipe avec le client tenant. SetupNotice reste l'écran
  // d'attente / de secours.
  if (!isConfigured()) {
    return (
      <TenantGate fallback={<SetupNotice />}>
        <AppGate>
          <PosTenantBoot />
        </AppGate>
      </TenantGate>
    )
  }

  const { user, staff } = await getProfile()
  if (!user) redirect('/login')

  if (!staff) {
    return (
      <main className="mx-auto flex min-h-dvh max-w-lg flex-col justify-center p-5">
        <div className="card p-6">
          <h1 className="serif text-xl font-bold">Compte sans rôle actif</h1>
          <p className="mut mt-2 text-sm">
            Le compte <b className="gt">{user.email}</b> existe, mais aucune ligne
            <code className="gt"> public.staff </code>ne lui donne de rôle. Demande à l’admin :
          </p>
          <pre className="mt-3 overflow-x-auto rounded-xl p-3 text-xs" style={{ background: 'rgba(20,5,9,.6)' }}>
{`select public.promote_staff('${user.email}', 'serveur', 'Prénom');`}
          </pre>
          <Link className="btn mt-4 w-full" href="/login">
            Changer de compte
          </Link>
        </div>
      </main>
    )
  }

  return (
    <AppGate>
      <PosProvider staff={staff}>
        <PosApp />
      </PosProvider>
    </AppGate>
  )
}
