'use client'

import { hm } from '@/lib/config'
import { OP_LABEL } from '@/lib/offline/ops'
import { usePos } from './PosProvider'

/** Opérations de gestion refusées par la base à la synchro : gardées et
 *  montrées jusqu'à ce que quelqu'un les retire. Rien ne disparaît en silence. */
export default function PendingOps() {
  const { pendingOps, abandonPending } = usePos()
  const refused = (pendingOps || []).filter(e => e.conflict)
  if (!refused.length) return null
  return (
    <section className="card mb-3 space-y-2 p-3" role="alert">
      <h3 className="font-bold">{refused.length} opération(s) faite(s) sans réseau à revoir</h3>
      {refused.map(e => (
        <div key={e.client_ref} className="row">
          <span className="min-w-0 flex-1 text-sm">
            <b>{OP_LABEL[e.payload?.op] || 'Opération'}</b>
            {e.payload?.args?.name || e.payload?.args?.label ? ' · ' + (e.payload.args.name || e.payload.args.label) : ''}
            {e.payload?.args?.qty ? ' · ' + e.payload.args.qty : ''} · {hm(e.created_at)}
            <span className="mut block text-xs">{e.conflictDetail}</span>
          </span>
          <button className="btn sm" onClick={() => window.confirm('Retirer cette opération ? Elle ne sera pas enregistrée.') && abandonPending(e.client_ref)}>
            Retirer
          </button>
        </div>
      ))}
    </section>
  )
}
