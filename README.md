# agent-detection

Records how visitors move, scroll, click, tap and time their typing on a website, so that human visitors and AI browsing agents can be compared later. This first slice only collects and stores. It does not score, block or label anyone by itself.

Three parts:

1. **Browser script** (`packages/browser`): one file, no dependencies.
2. **Event API** (`packages/api`): serves the script, checks every batch against a strict list, writes it to Postgres.
3. **Storage** (`db/migrations`): events in typed columns, test-run labels in separate tables.

## What it collects

Times and positions of mouse, touch and scroll; times of clicks, key presses, input, change and paste; page visible/hidden; page views as a route template such as `/order/:id`. Each event has a coarse element kind (button, link, text input) and whether the browser or a script caused it. [PRIVACY.md](PRIVACY.md) has the exact list.

## What it never collects

Which key was pressed, any text, clipboard content, web addresses, search terms, element names or labels, IP address, user agent, cookies or fingerprints. On password, one-time-code and card fields it records nothing, not even timing.

## Install on a site

```html
<script async src="https://TELEMETRY_HOST/v1/t.js" data-site-key="pk_..."></script>
```

Site settings (allowed origins, sample rate, routes, excluded areas, retention) are columns in the `agentdet.sites` table. To exclude an area, add `data-telemetry="off"` to it, or add a CSS selector to `excluded_selectors`. An invalid selector turns recording off for the site. If the host page has a Content-Security-Policy, allow the telemetry host in `script-src` and `connect-src`.

## Run it

Needs Node 22.18 or later, pnpm 10 and Postgres 16.

```sh
pnpm install && pnpm build
DATABASE_URL=<owner login>  pnpm db:migrate
```

Everything is in the schema `agentdet`. The owner need not be a superuser, only able to create roles. Then create the two logins, or change their passwords, with:

```sh
DATABASE_URL=<owner login> INGEST_PASSWORD=... ADMIN_PASSWORD=... pnpm db:logins
```

`api_login` can add events and read site settings, nothing else. `admin_login` is for labels, analysis and deletion. The command sends the database a scrambled form of each password (a SCRAM verifier), so the real one cannot end up in its logs.

A database on another machine is reached only over TLS with its certificate checked. Set `DATABASE_CA_FILE` if it has its own CA, as Supabase does. [.env.example](.env.example) lists every setting.

```sh
DATABASE_URL=<admin_login> pnpm admin create-site integrations/sauce-demo/site.json --origin https://shop.example
DATABASE_URL=<api_login>   PORT=8080 pnpm start
```

An applied migration file is frozen: the runner stores its checksum and refuses to run if it changes. Add a new file instead.

To put it online with Modal and Supabase, follow [deploy/README.md](deploy/README.md).

**Behind a reverse proxy**, all visitors appear to come from the proxy and share one rate limit. Set `TRUSTED_PROXIES` to the proxy's address or range. It is off by default, because otherwise anyone could fake `X-Forwarded-For`. Your proxy has its own access log, which this project does not control: turn off addresses there too.

## Label a test run

```sh
pnpm admin create-run --site pk_... --visitor human --task buy-backpack --participant P001
pnpm admin create-run --site pk_... --visitor agent --agent some-agent --task buy-backpack
```

Each prints a link such as `https://shop.example/?run=CODE`. The script reads the code, takes it out of the address bar and sends it apart from the events. The API gives the same empty answer for every code. A code works for one session and expires after 24 hours (`--hours` changes that). Only its hash is stored. Make a new link for every run: anything that opens it first, such as a link preview that runs scripts, uses it up. The site's own server log will still contain the code.

## Delete data

`pnpm admin purge` deletes sessions older than each site's `retention_days`. Schedule it daily; the Modal deployment does. `pnpm admin delete-session <id>` deletes one session and its label. `pnpm admin report` shows totals only.

## Read the data

`agentdet.window_event_counts` gives raw event counts per session for 5, 15 and 30 second windows. Windows count from the start of the session and continue across page loads. A window without events of a type has no row. NULL means "unknown or not applicable".

A gap in `batches.seq` is a lost batch, `dropped` counts events lost to a full queue, and `cap` shows that a session reached its volume limit (30,000 movements or 50,000 events).

## Tests

```sh
eval "$(scripts/test-pg.sh start /tmp/agentdet-pg)"   # throwaway Postgres on port 55432
pnpm typecheck && pnpm test
scripts/test-pg.sh stop /tmp/agentdet-pg
```

Browser tests need Playwright's Chromium and use a made-up page. `pnpm test:sauce-demo` walks the practice shop; set `SAUCE_DEMO_DIR` to the output of its `build.sh` and `SHOTS_DIR` for screenshots. See [integrations/sauce-demo](integrations/sauce-demo/README.md). GitHub runs both on every push.

## Choices worth knowing

- **No double counting.** Mouse and pen come from pointer events, touch from touch events. Pointer events for touch are skipped, and the imitation mouse events after a tap are never listened to.
- **Page views without patching history.** Routers call `history.pushState`, which fires no classic event. The script listens to the Navigation API, and where that is missing it compares the address four times a second. A change to the query alone is not a page view.
- **Recording starts after the settings arrive**, because only then are the excluded areas known. The first moments of a page are missing.
- **Clicks and taps on secret fields are dropped too**, because positions on an on-screen keypad give digits away. Pointer movement elsewhere continues while a password field has focus.
- **Clicks are a time only.** They show tools that call `element.click()`, which leaves no pointer trace. Pressing Enter in a form makes the browser click the submit button; from a secret field that click is dropped, because it would time a key press there.
- **One-line text boxes: scrolling is dropped**, because it shows how long the text is.

## Known limits

- **The data is untrusted.** The site key is public, and a program outside a browser can fake the `Origin` header. Anyone can send made-up but well-formed events. The checks keep free text out; they cannot prove a visitor is real.
- Secret fields are recognised by type, `autocomplete` and English words in name, id, label or placeholder. A card field labelled only in another language, or by nearby text that is not a `<label>`, is missed: use `data-telemetry="off"` or `excluded_selectors`, and check each new site.
- Typing into custom widgets that are not standard inputs is not recorded, since they could hide a password field.
- One action can give two `click` rows: clicking a label also makes the browser click its field. Do not count clicks as actions.
- `click` has no position, so a real click cannot be matched to its `down` and `up` except by time.
- Row-level security is on as a second barrier, but Supabase's `service_role` ignores it by design. For that role only the missing grants protect the data: never grant it anything in `agentdet`.
- Labels do not follow a visitor into a new tab, or past 30 minutes idle. Both start a new session. A duplicated tab shares its session.
- Rate limits are in memory, per process. Several API processes each count separately, and a restart resets them.
- Content inside iframes is not seen.
- Failed requests appear in the browser's own console. The script cannot prevent that.
