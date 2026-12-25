# What is recorded, field by field

This is the full list. The API rejects a batch that contains anything else.

## Every event

| Stored as | Meaning |
|---|---|
| `kind` | One of the event types below |
| `t_page_ms`, `t_session_ms` | Time since the page and the session started, to 0.1 ms |
| `window_5s` | 5 second block, calculated from the session time |
| `trusted` | Whether the browser marked it as a real user event. Empty for a page view that no event caused |
| `element` | page, button, link, text_input, textarea, select, checkbox, radio, editable or other |

## By event type

| Event | Extra fields |
|---|---|
| Mouse or pen `move` | `x`, `y`, `pointer` (mouse or pen) |
| Mouse or pen `down`, `up` | the same, and `button` number |
| `touchstart`, `touchmove`, `touchend`, `touchcancel` | `x`, `y`, `touch_count`, and if the device reports them `touch_rx`, `touch_ry`, `touch_force` |
| `scroll` | scroll position `x`, `y`, `scroll_on` (window or element) |
| `scrollend` | the same, and `fallback` (our timer, not the browser, decided it ended) |
| `keydown` | `key_class` (delete or other), `key_repeat`, `press_no` |
| `keyup` | `key_class`, `press_no` |
| `input` | `input_type`, from a fixed list such as insertText or deleteContentBackward |
| `click`, `change`, `paste` | nothing: the time only |
| `visible`, `hidden` | nothing |
| `view` | `route`: a template the site declared, or `other` |

`key_class` says only whether the key was Backspace/Delete. `press_no` counts 1, 2, 3 on each page to match a press with its release.

## Per session and batch

Random session id and page id, site, time first seen, time received, batch number, page start time, events dropped, and whether a volume limit was reached. The session id is in `sessionStorage`: it goes when the tab closes and changes after 30 minutes idle. No cookies.

## Test runs only

For links made by the operator: human or agent, agent name, task name, and a participant code such as P001. No names. These sit in separate tables that the public API cannot read. Whoever keeps the list matching codes to people must keep it elsewhere.

## Never recorded

- Which key was pressed, typed text, field values, pasted or copied text
- Web addresses, query strings, fragments, search terms, page titles
- Element ids, names, classes, labels or text
- IP address, user agent, headers, cookies, location, device fingerprint
- Anything typed or pasted, including timing, and any click or tap, on the following. (A script that clicks elsewhere on the page is still recorded.)
  - password fields, including while the password is shown
  - one-time-code and card fields (`autocomplete`, or English words in the name, id, label or placeholder)
  - areas marked `data-telemetry="off"` or excluded for the site

The words used to recognise such fields are read in the browser and never sent. If a check fails, the event is dropped.

The API uses the IP address in memory to limit request rates, only as a hash with a random key that is lost when the process stops. It is never written to the log or the database.

## Still personal data

Typing rhythm and movement can be distinctive. Treat this as personal data about a pseudonymous visitor: tell visitors, have a lawful basis or consent, say which country it is stored in, keep it no longer than `retention_days`, and run the purge on a schedule.
