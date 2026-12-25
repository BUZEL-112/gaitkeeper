const MAX_PENDING = 20 // batches waiting for an answer, about 1000 events
const RETRIES = 3

interface Item { path: string; body: string; waiting: boolean; done?: () => void }
const pending = new Set<Item>()

/** true = finished (accepted, or refused for good), false = worth trying again */
async function post(api: string, item: Item): Promise<boolean> {
  try {
    // text/plain without credentials is a "simple" cross-origin request, so there is no preflight.
    // keepalive lets it finish after the page is gone. no-referrer keeps the page address out of the headers.
    const res = await fetch(api + item.path, {
      method: 'POST', body: item.body, keepalive: true, credentials: 'omit', mode: 'cors', cache: 'no-store', referrerPolicy: 'no-referrer'
    })
    return !(res.status === 429 || res.status >= 500)
  } catch { return false }
}

export const isFull = (): boolean => pending.size >= MAX_PENDING

export async function deliver(api: string, path: string, body: string, done?: () => void): Promise<void> {
  const item: Item = { path, body, waiting: false, ...(done ? { done } : {}) }
  pending.add(item)
  for (let tries = 0; ; tries++) {
    if (!pending.has(item)) return // resendNow() got it through
    if (await post(api, item)) { done?.(); break }
    if (tries === RETRIES) break
    item.waiting = true
    await new Promise((r) => setTimeout(r, 1000 * 2 ** tries))
    item.waiting = false
  }
  pending.delete(item)
}

/** The page is going away: do not wait for the next retry. The server ignores a batch it already has. */
export function resendNow(api: string): void {
  for (const item of pending) {
    if (item.waiting) void post(api, item).then((ok) => { if (ok && pending.delete(item)) item.done?.() })
  }
}

/** Only for browsers whose fetch has no keepalive. A beacon may carry cookies for our host; the API sets none. */
export function beacon(api: string, path: string, body: string): void {
  navigator.sendBeacon(api + path, body)
}
export const canKeepAlive = 'keepalive' in Request.prototype
