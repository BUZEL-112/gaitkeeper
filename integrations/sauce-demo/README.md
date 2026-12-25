# Sauce Demo, research copy

A changed copy of [saucelabs/sample-app-web](https://github.com/saucelabs/sample-app-web) ("Swag Labs"), a practice shop made for testing. MIT licence, copyright Sauce Labs; the licence is served at `/LICENSE.txt`. We are not connected with Sauce Labs.

`build.sh` fetches one exact upstream commit and applies three small patches. We keep no copy of the source here. If a patch no longer fits, the build stops.

| Patch | What it does |
|---|---|
| `1-no-third-parties` | Replaces the Backtrace error reporter with one that sends nothing, removes "reported to Backtrace" from two messages, removes Google Fonts |
| `2-notice-and-tag` | Adds the notice that is always on screen, and the place for our script |
| `3-find-and-review` | Adds the "Find & Review" page: a product search box and a review box. Both stay in the page's memory |

```sh
integrations/sauce-demo/build.sh /tmp/sauce-demo                 # needs Node 24.9 or later
TELEMETRY_ORIGIN=http://localhost:8080 SITE_KEY=pk_... node integrations/sauce-demo/server.mjs /tmp/sauce-demo
```

`server.mjs` puts the telemetry address and site key into the page when it starts, so changing them needs no new build. It keeps no access log.

## Good to know

- The password field is never recorded. The username is one of six public demo names, so its typing is timed as usual.
- Text falls back to Arial, because the DM Sans font came from Google.
- `problem_user`, `error_user` and `visual_user` have planted faults. Use `standard_user` for normal visits.
- The menu's "About" and the footer links lead to other websites. Nothing is loaded from them unless someone clicks.
- Upstream's stand-alone demo pages (`/frames`, `/shadow-dom`, `/mixed-nesting`) are left out: they load Google Fonts and lack our notice.
- `robots.txt` blocks nobody. The page and an `X-Robots-Tag` header say `noindex`, which a search engine must be able to read. A block would also turn away the well-behaved AI agents we want to observe.
