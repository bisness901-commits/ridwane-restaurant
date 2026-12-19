import { redirect } from 'next/navigation'
import SetupNotice from '@/components/SetupNotice'
import TenantGate from '@/components/TenantGate'
import AppGate from '@/components/AppGate'
import LoginForm from '@/components/auth/LoginForm'
import { isConfigured } from '@/lib/config'
import { getProfile } from '@/lib/supabase/server'

export const dynamic = 'force-dynamic'

export const metadata = { title: 'Connexion équipe — Ridwane Restaurant' }

export default async function LoginPage() {
  // BYOD (v2) sans .env : la config tenant est en localStorage, illisible
  // côté serveur. TenantGate décide côté navigateur (formulaire si tenant
  // configuré — LoginForm utilise alors le client tenant — sinon /setup).
  if (!isConfigured()) {
    return (
      <TenantGate fallback={<SetupNotice />}>
        <AppGate>
          <LoginForm />
        </AppGate>
      </TenantGate>
    )
  }

  const { user, staff } = await getProfile()
  if (user && staff) redirect('/pos')

  return (
    <AppGate>
      <LoginForm email={user?.email || ''} noRole={Boolean(user) && !staff} />
    </AppGate>
  )
}
