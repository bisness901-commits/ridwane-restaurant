import { readFile } from 'node:fs/promises'
import path from 'node:path'

export const dynamic = 'force-dynamic'

/** Identifiant du build en cours (change à chaque déploiement).
    Utilisé par le surveilleur de version côté client : une page ouverte
    depuis des heures se recharge toute seule quand une nouvelle version sort. */
export async function GET() {
  let buildId = process.env.VERCEL_GIT_COMMIT_SHA || ''
  if (!buildId) {
    try {
      buildId = (await readFile(path.join(process.cwd(), '.next', 'BUILD_ID'), 'utf8')).trim()
    } catch {
      buildId = 'dev'
    }
  }
  return Response.json(
    { buildId },
    { headers: { 'Cache-Control': 'no-store, no-cache, must-revalidate' } }
  )
}
