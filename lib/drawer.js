// Tiroir-caisse (Eod, 27/11) : ouverture automatique après chaque
// paiement réussi, au lieu du ticket de caisse. Le navigateur ne peut
// pas parler directement à l'imprimante USB (ni réseau) : il appelle un
// petit pont local installé sur le Primax (http://localhost:8787, script
// scripts/cash-drawer-bridge.ps1), qui envoie la commande d'ouverture
// (ESC/POS) au tiroir via l'imprimante (tiroir branché sur l'imprimante
// en RJ45). Si le pont n'est pas là, l'appel échoue silencieusement :
// l'encaissement n'est jamais bloqué.
const DRAWER_URL = 'http://localhost:8787/open-drawer'

// Vrai si le pont a répondu 2xx (octets envoyés à l'imprimante).
export async function testCashDrawer() {
  try {
    const r = await fetch(DRAWER_URL, {
      method: 'POST',
      mode: 'cors',
      credentials: 'omit',
      headers: { 'Content-Type': 'text/plain' },
      body: 'open',
      signal: AbortSignal.timeout(2000),
    })
    return r.ok
  } catch {
    return false
  }
}

// Ouverture automatique après chaque paiement réussi. Silencieux : un
// pont absent ou un tiroir injoignable n'empêche jamais le paiement.
export async function openCashDrawer() {
  await testCashDrawer()
}
