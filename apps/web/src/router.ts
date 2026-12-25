import { useEffect, useState } from 'react'

export type AppRoute = 'landing' | 'workbench'

export function routeFromPath(pathname: string): AppRoute {
  return pathname.startsWith('/workbench') ? 'workbench' : 'landing'
}

export function currentRoute(): AppRoute {
  return routeFromPath(window.location.pathname)
}

/** Push a lightweight History-API route and notify the router in App.tsx. */
export function navigate(to: string) {
  if (window.location.pathname === to) return
  window.history.pushState(null, '', to)
  window.dispatchEvent(new PopStateEvent('popstate'))
}

export function useRoute(): AppRoute {
  const [route, setRoute] = useState<AppRoute>(() => currentRoute())

  useEffect(() => {
    const onPop = () => setRoute(currentRoute())
    window.addEventListener('popstate', onPop)
    return () => window.removeEventListener('popstate', onPop)
  }, [])

  return route
}

export const prefersReducedMotion = () =>
  typeof window !== 'undefined' &&
  window.matchMedia('(prefers-reduced-motion: reduce)').matches
