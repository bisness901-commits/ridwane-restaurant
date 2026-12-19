// Résolution des imports relatifs sans extension (style Next.js) pour
// les tests Node : lib/offline/outbox-generic.js importe './outbox'
// sans '.js', ce que l'ESM de Node refuse. Ce loader ajoute l'extension
// quand le fichier existe.
import { existsSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import path from 'node:path'

export async function resolve(specifier, context, nextResolve) {
  if (specifier.startsWith('./') || specifier.startsWith('../')) {
    try {
      return await nextResolve(specifier, context)
    } catch {
      const parentPath = fileURLToPath(context.parentURL)
      const base = path.resolve(path.dirname(parentPath), specifier)
      for (const ext of ['.js', '.json']) {
        if (existsSync(base + ext)) {
          return { url: pathToFileURL(base + ext).href, shortCircuit: true }
        }
      }
      throw new Error('Module introuvable : ' + specifier)
    }
  }
  return nextResolve(specifier, context)
}
