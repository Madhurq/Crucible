import { useEffect } from 'react'
import { useRoute } from './router'
import LandingPage from './pages/LandingPage'
import WorkbenchPage from './pages/WorkbenchPage'

/**
 * Lightweight History-API routing:
 *   `/`          → Obsidian Forge landing page (GSAP + Lenis live here)
 *   `/workbench` → the original Phase 1/2 Workbench UI, untouched
 *
 * Leaving the landing unmounts it, which destroys Lenis and reverts every
 * ScrollTrigger (useGSAP cleanup), so the workbench starts with plain
 * native scrolling — no stuck locks, no leaked pins.
 */
export default function App() {
  const route = useRoute()

  useEffect(() => {
    window.scrollTo(0, 0)
  }, [route])

  return route === 'workbench' ? <WorkbenchPage /> : <LandingPage />
}
