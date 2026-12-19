// ---------------------------------------------------------------------------
// Compression d'image côté navigateur — Ridwane Restaurant v2
// Redimensionne (400 px max) + convertit en WebP avec une qualité adaptative
// (0.85 -> 0.5) jusqu'à tenir dans maxKB. Les photos du menu restent légères
// pour le bucket Storage « menu » et pour les connexions lentes.
// ---------------------------------------------------------------------------

/**
 * Compresse un fichier image.
 * @param {File|Blob} file - image source (JPG/PNG/WebP…)
 * @param {{ maxSize?: number, maxKB?: number }} opts - côté max (px) et poids max (Ko)
 * @returns {Promise<Blob>} - image WebP compressée
 */
export async function compressImage(file, { maxSize = 400, maxKB = 60 } = {}) {
  if (!file || typeof file.type !== 'string' || !file.type.startsWith('image/')) {
    throw new Error('Fichier image invalide')
  }
  if (file.type === 'image/svg+xml') throw new Error('SVG non accepté')

  const url = URL.createObjectURL(file)
  try {
    const img = await loadImage(url)
    const scale = Math.min(1, maxSize / Math.max(img.naturalWidth, img.naturalHeight))
    const width = Math.max(1, Math.round(img.naturalWidth * scale))
    const height = Math.max(1, Math.round(img.naturalHeight * scale))

    const canvas = document.createElement('canvas')
    canvas.width = width
    canvas.height = height
    const ctx = canvas.getContext('2d')
    ctx.drawImage(img, 0, 0, width, height)

    // Qualité adaptative : on descend de 0.85 à 0.5 tant que le poids dépasse maxKB.
    let quality = 0.85
    let blob = await canvasToBlob(canvas, quality)
    while (blob.size > maxKB * 1024 && quality > 0.5) {
      quality = Math.max(0.5, quality - 0.1)
      blob = await canvasToBlob(canvas, quality)
    }
    return blob
  } finally {
    URL.revokeObjectURL(url)
  }
}

function loadImage(url) {
  return new Promise((resolve, reject) => {
    const img = new Image()
    img.onload = () => resolve(img)
    img.onerror = () => reject(new Error('Image illisible'))
    img.src = url
  })
}

function canvasToBlob(canvas, quality) {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      b => (b ? resolve(b) : reject(new Error('Compression impossible'))),
      'image/webp',
      quality
    )
  })
}

/** Convertit un Blob en data URL (pour l'aperçu avant envoi). */
export function blobToDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(reader.result)
    reader.onerror = () => reject(new Error('Lecture image impossible'))
    reader.readAsDataURL(blob)
  })
}
