import { OTHER_ROUTE } from '@agent-detection/shared'

/** The path part of the address, with query, fragment and matrix parameters cut off. Used locally only. */
export function currentPath(routing: 'path' | 'hash'): string {
  const raw = routing === 'path' ? location.pathname : location.hash.slice(1) || '/'
  return raw.split(/[?#;]/, 1)[0]!.replace(/(.)\/+$/, '$1')
}

/** Picks the site's own template for a path. Anything the site did not list becomes "other". */
export function routeFor(path: string, routes: string[]): string {
  if (routes.includes(path)) return path
  const parts = path.split('/')
  return routes.find((r) => {
    const want = r.split('/')
    return want.length === parts.length && want.every((w, i) => (w.startsWith(':') ? parts[i] !== '' : w === parts[i]))
  }) ?? OTHER_ROUTE
}
