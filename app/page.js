import ClientMenu from '@/components/client/ClientMenu'
import SetupNotice from '@/components/SetupNotice'
import TenantGate from '@/components/TenantGate'
import { isConfigured } from '@/lib/config'

export const dynamic = 'force-dynamic'

export default function Page({ searchParams }) {
  const t = String(searchParams?.t || '').toUpperCase().slice(0, 8)
  const k = String(searchParams?.k || '').slice(0, 64)
  const s = String(searchParams?.s || '').slice(0, 200)
  // Installation historique (.env) : menu direct.
  if (isConfigured()) return <ClientMenu t={t} k={k} s={s} />
  // BYOD (v2) : la config tenant est en localStorage, illisible côté serveur.
  // TenantGate décide côté navigateur : menu si tenant configuré, sinon
  // redirection vers /setup. SetupNotice reste l'écran d'attente / de secours.
  return (
    <TenantGate fallback={<SetupNotice />}>
      <ClientMenu t={t} k={k} s={s} />
    </TenantGate>
  )
}
