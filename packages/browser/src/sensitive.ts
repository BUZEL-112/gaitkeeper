// Decides whether an event may be recorded at all. Everything here runs inside the browser; none of the text it reads
// (names, labels, placeholders) is ever sent. Callers must treat a thrown error as "sensitive".
import type { ElementKind } from '@agent-detection/shared'

const AUTOCOMPLETE = /(^|\s)(current-password|new-password|one-time-code|cc-[a-z-]+)(\s|$)/i

// Matched against name, id, aria-label, placeholder and <label> text, after splitting camelCase and joining punctuation.
const SECRET_WORDS = new RegExp([
  'pass ?(word|code|phrase|wd)', '\\bpwd\\b', '\\bpin\\b', '\\botp\\b', '\\btotp\\b', '\\bmfa\\b', '\\b2 ?fa\\b', 'one time',
  '(verification|authenticat\\w*|two factor|security) ?(code|token|answer|question)', 'secret', 'private key', 'seed phrase', 'mnemonic',
  'card ?(num|no\\b|nr\\b|holder|name|code|exp)', 'name on card', '\\bcc ?(num|no\\b|name|exp|csc|cvc|cvv|number)?\\b', '\\bpan\\b',
  '(credit|debit|payment) ?card', '\\b(cvv|cvc|csc|cvn)2?\\b', 'expir(y|ation|es)', '\\biban\\b', 'account ?(num|no\\b)', 'sort code', 'routing num'
].join('|'), 'i')

// Typing is recorded only on these, or in contenteditable. Other elements may hide a closed shadow root with a password in it.
const TYPING_TARGETS = new Set(['input', 'textarea', 'select', 'button', 'a', 'summary', 'body', 'html'])

const everPassword = new WeakSet<Element>()
const watched = new WeakSet<Node>()
let excluded: string[] = []

const isPassword = (el: Element) => el.localName === 'input' && (el.getAttribute('type') ?? '').toLowerCase() === 'password'

/** Remembers inputs whose type changes away from password (show-password buttons). */
function watch(root: Node): void {
  if (watched.has(root)) return
  watched.add(root)
  new MutationObserver((changes) => {
    for (const c of changes) if (c.oldValue?.toLowerCase() === 'password') everPassword.add(c.target as Element)
  }).observe(root, { subtree: true, attributes: true, attributeFilter: ['type'], attributeOldValue: true })
}

/** Throws if a selector is invalid, so a bad site setting means nothing is recorded. */
export function setup(selectors: string[]): void {
  for (const s of selectors) document.querySelector(s)
  excluded = selectors
  watch(document)
}

function isSecretField(el: Element): boolean {
  if (!/^(input|textarea|select)$/.test(el.localName) && !(el as HTMLElement).isContentEditable) return false
  if (isPassword(el)) everPassword.add(el)
  if (everPassword.has(el) || AUTOCOMPLETE.test(el.getAttribute('autocomplete') ?? '')) return true
  // Text shown as dots by CSS instead of type=password.
  const dots = getComputedStyle(el).getPropertyValue('-webkit-text-security')
  if (dots && dots !== 'none') return true
  const labels = Array.from((el as HTMLInputElement).labels ?? [], (l) => (l.textContent ?? '').slice(0, 200))
  const words = ['name', 'id', 'aria-label', 'placeholder'].map((a) => el.getAttribute(a) ?? '').concat(labels).join(' | ')
    .replace(/([a-z])([A-Z0-9])/g, '$1 $2').replace(/[_\-.\s]+/g, ' ')
  return SECRET_WORDS.test(words)
}

/** True if any element on the event's path is a secret field or inside an excluded area. */
export function isSensitivePath(path: EventTarget[]): boolean {
  let sensitive = false
  for (const node of path) {
    if (node instanceof ShadowRoot) watch(node)
    if (!(node instanceof Element)) continue
    if (node.getAttribute('data-telemetry') === 'off' || excluded.some((s) => node.matches(s)) || isSecretField(node)) sensitive = true
  }
  return sensitive
}

function pathFrom(el: Element | null): EventTarget[] {
  const path: EventTarget[] = []
  for (let n: Node | null = el; n; n = n.parentNode ?? (n instanceof ShadowRoot ? n.host : null)) path.push(n)
  return path
}

function focused(): Element | null {
  let el = document.activeElement
  while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement
  return el
}

/** True while the cursor is in a secret field. */
export const isFocusSecret = (): boolean => isSensitivePath(pathFrom(focused()))

/** For keys, input, change and paste: both the target and the focused element must be safe. */
export function isTypingAllowed(path: EventTarget[]): boolean {
  const target = path[0]
  if (!(target instanceof HTMLElement)) return false
  if (!TYPING_TARGETS.has(target.localName) && !target.isContentEditable) return false
  return !isSensitivePath(path) && !isFocusSecret()
}

const INPUT_KINDS: Record<string, ElementKind> = {
  checkbox: 'checkbox', radio: 'radio', button: 'button', submit: 'button', reset: 'button', image: 'button',
  range: 'other', color: 'other', file: 'other'
}
const ROLE_KINDS: Record<string, ElementKind> = {
  button: 'button', link: 'link', checkbox: 'checkbox', switch: 'checkbox', radio: 'radio', combobox: 'select', listbox: 'select', option: 'select'
}

/** Coarse kind of the nearest meaningful element, so a click on an icon inside a button counts as a button. */
export function elementKind(path: EventTarget[]): ElementKind {
  if (!(path[0] instanceof Element)) return 'page'
  for (const el of path) {
    if (!(el instanceof Element)) continue
    const tag = el.localName
    if (tag === 'input') return INPUT_KINDS[(el as HTMLInputElement).type] ?? 'text_input'
    if (tag === 'textarea' || tag === 'button') return tag
    if (tag === 'select' || tag === 'option') return 'select'
    if (tag === 'a' && el.hasAttribute('href')) return 'link'
    if ((el as HTMLElement).isContentEditable) return 'editable'
    const kind = ROLE_KINDS[el.getAttribute('role') ?? '']
    if (kind) return kind
    if (tag === 'body' || tag === 'html') break
  }
  return 'other'
}
