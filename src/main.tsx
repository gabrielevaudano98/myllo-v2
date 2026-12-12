import { Capacitor } from '@capacitor/core'
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { registerSW } from 'virtual:pwa-register'
import { App } from './App'
import './tokens.css'
import './ui.css'

createRoot(document.getElementById('root')!).render(<StrictMode><App /></StrictMode>)
if (!Capacitor.isNativePlatform() && 'serviceWorker' in navigator) {
  registerSW({ onOfflineReady: () => window.dispatchEvent(new Event('myllo:offline-ready')) })
}
