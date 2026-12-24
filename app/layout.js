import './globals.css'
import Toaster from '@/components/Toaster'
import PwaRegister from '@/components/PwaRegister'
import VersionWatcher from '@/components/VersionWatcher'
import { BRAND } from '@/lib/config'
import localFont from 'next/font/local'

// Police dans le dépôt (Playfair Display variable, latin, licence OFL) :
// la construction ne dépend plus de Google Fonts, dont la réponse faisait
// échouer `next build` par intermittence.
const playfair = localFont({ src: './fonts/playfair-display-latin.woff2', weight: '400 900', display: 'swap', variable: '--font-playfair' })

export const metadata = {
  title: {
    default: BRAND.n + ' — Commande à table',
    template: '%s · ' + BRAND.n
  },
  description: 'Menu, commande à table et encaissement du ' + BRAND.n,
  applicationName: BRAND.n,
  manifest: '/manifest.webmanifest',
  appleWebApp: {
    capable: true,
    title: BRAND.n,
    statusBarStyle: 'black-translucent'
  },
  icons: {
    icon: [
      { url: '/favicon.png', type: 'image/png' },
      { url: '/icon-192.png', sizes: '192x192', type: 'image/png' },
      { url: '/icon-512.png', sizes: '512x512', type: 'image/png' }
    ],
    apple: [{ url: '/apple-touch-icon.png', sizes: '180x180' }]
  },
  formatDetection: { telephone: false }
}

export const viewport = {
  width: 'device-width',
  initialScale: 1,
  maximumScale: 1,
  userScalable: false,
  viewportFit: 'cover',
  themeColor: '#141613'
}

export default function RootLayout({ children }) {
  return (
    <html lang="fr" suppressHydrationWarning className={playfair.variable}>
      <body>
        {/* Thème clair/sombre gardé sur l'appareil : posé avant
            l'affichage pour éviter un flash au rechargement. */}
        <script dangerouslySetInnerHTML={{ __html: "try{if(localStorage.getItem('ridwane-theme')==='dark')document.documentElement.dataset.theme='dark'}catch(e){}" }} />
        {children}
        <Toaster />
        <PwaRegister />
        <VersionWatcher />
      </body>
    </html>
  )
}
