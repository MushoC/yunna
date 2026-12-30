import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import App from './App'
import { LocaleProvider } from './lib/i18n'
import './index.css'

const rootEl = document.getElementById('root')
if (!rootEl) throw new Error('Missing #root mount element')

createRoot(rootEl).render(
  <StrictMode>
    <LocaleProvider>
      <App />
    </LocaleProvider>
  </StrictMode>,
)
