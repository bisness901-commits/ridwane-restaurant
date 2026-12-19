// Résolution de l'alias Next.js '@/' pour les tests Node : les modules
// du repo (ex. lib/orders.js) importent '@/lib/config' — ce loader le
// résout vers le fichier réel sous tests/../. À enregistrer APRÈS
// loader.mjs : `register('./loader.mjs', ...)` puis
// `register('./alias-loader.mjs', ...)`.
import { existsSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import path from 'node:path'

export async function resolve(specifier, context, nextResolve) {
  if (specifier.startsWith('@/')) {
    const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
    const base = path.join(repoRoot, specifier.slice(2))
    for (const ext of ['.js', '.json']) {
      if (existsSync(base + ext)) {
        return { url: pathToFileURL(base + ext).href, shortCircuit: true }
      }
    }
    if (existsSync(base)) return { url: pathToFileURL(base).href, shortCircuit: true }
    throw new Error('Module introuvable (alias @/) : ' + specifier)
  }
  return nextResolve(specifier, context)
}
