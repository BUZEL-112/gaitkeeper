# Put it online: Supabase + Modal

Two separate Modal apps and one Supabase database:

| | What it is | Secrets it can see |
|---|---|---|
| `agent-detection-shop` | the practice shop | none |
| `agent-detection-api` | the event API | only a login that can add events |
| same app, separate functions | set-up, reports, daily purge | owner or admin login, each only where needed |

First deployed on 26 December 2026, on Postgres 17. Then: both logins worked through the pooler; two scripted visits were stored with no lost events; no typed text, password or address was found in the database; Modal's own request list showed no visitor addresses. Repeat the steps marked **check** after bigger changes.

**Your data leaves Nigeria.** Neither guide lists a Supabase region there. These files choose the EU: create the database in West EU (Ireland), and Modal runs the containers in `eu` and routes traffic through `eu-west`. Say so in your notice to test participants, and check what your data protection rules ask for.

## First time

Use a new Supabase project and keep Qorelly and customer data out of it. Run everything from the repository folder.

**1. Create the Supabase project.** Region: West EU (Ireland). Choose a database password with letters and digits only.

**2. Get its certificate.** Dashboard → Database settings → SSL Configuration → download. Save it as `deploy/supabase-ca.crt` and commit it: it is public. Get it only from the dashboard. The API refuses to deploy without it.

**3. Create the secrets.** By hand, in the Modal dashboard (Secrets → Custom): a secret named `agentdet-owner` with the key `Postgres_db_password` and your database password as its value. Then let the script make the rest. The host and project reference are in Supabase under Connect → **Session pooler** (port 5432); neither is a password.

```sh
python deploy/make_secrets.py aws-0-REGION.pooler.supabase.com PROJECT-REF
```

It makes two random passwords, stores them in `agentdet-logins`, `agentdet-api` and `agentdet-admin`, stores the address in `agentdet-address`, and shows none of them.

**4. Deploy the API and set up the database.**

```sh
pip install -r deploy/requirements.txt
modal deploy deploy/api.py
python deploy/ops.py migrate
python deploy/ops.py logins
python deploy/ops.py report      # check: the admin login works through the pooler
```

If `report` says a password is wrong (`Failed: 28P01`), wait a minute and try again: the pooler may remember old passwords. We send Supabase a scrambled form of each password so the real one never reaches its logs. **Check** that the pooler accepts that.

**5. Register the shop.** `WORKSPACE` is your Modal workspace name; `modal deploy` printed it in the API's address.

```sh
python deploy/ops.py create-site https://WORKSPACE--agent-detection-shop.eu-west.modal.run
```

It prints the site key, `pk_...`. The key is not a secret.

**6. Deploy the shop.**

```sh
export TELEMETRY_ORIGIN=https://WORKSPACE--agent-detection-api.eu-west.modal.run
export SITE_KEY=pk_...
modal deploy deploy/shop.py
```

**7. Check it live.**

- Open the shop, log in as `standard_user`, search, write a review, buy something. `python deploy/ops.py report` should then show one session and its events.
- In the browser's network panel, only the two `modal.run` addresses should appear.
- In Supabase → Integrations → Data API, `agentdet` must not be in the exposed schemas. The migrations also shut out its roles.
- Look at both apps' logs in Modal. Our servers log no visits, but Modal may show its own request list. See whether that has visitor addresses or full paths, because a test link's `?run=CODE` is in the path.

## Test links

```sh
python deploy/ops.py create-run --site pk_... --visitor human --participant P001 --task buy-backpack
python deploy/ops.py create-run --site pk_... --visitor agent --agent some-agent --task buy-backpack
```

The link appears on your screen only. One link per visit.

## Change something

- **API:** `modal deploy deploy/api.py`. If there is a new migration file, run `python deploy/ops.py migrate` straight after. For a few seconds the old and new containers may both run, each with its own request count.
- **Shop:** set the two variables from step 6, then `modal deploy deploy/shop.py`.
- **Passwords:** delete `agentdet-address`, `agentdet-logins`, `agentdet-api` and `agentdet-admin`, run `make_secrets.py` again, deploy the API, then run `ops.py logins`. Events sent in between are lost.

## Go back

Check out the last good commit and deploy it again. (`modal app rollback` does this faster but needs a paid Modal team plan.) Database changes are not undone: an applied migration file is frozen, so write a new one.

To stop collecting at once: `modal app stop agent-detection-api`. The shop keeps working without it.

## Delete everything

1. `modal app stop agent-detection-shop` and `modal app stop agent-detection-api`.
2. Delete the five `agentdet-` secrets in Modal.
3. Delete the Supabase project. This also deletes its backups. To keep the project and remove only our data, run this in its SQL editor:

```sql
DROP SCHEMA agentdet CASCADE;
DROP ROLE api_login, admin_login, agentdet_ingest, agentdet_admin;
```

## Sleeping or always on

Both apps sleep after 5 minutes without visitors. Sleeping costs nothing. The first visitor afterwards waits a few seconds for the shop, and the recorder starts late on that visit, so its first moments are missing. **Before a planned test session, open the shop once to wake it.**

For no waiting, set `min_containers=1` in `api.py`. The API then runs, and is charged, all day. See [Modal's prices](https://modal.com/pricing); choosing a region adds to the base price.

Supabase pauses free projects after about a week with little activity. Events sent while it is paused are lost. The daily purge touches the database, but do not rely on that: watch for the warning email, or use a paid plan for real collection.

## Visitor addresses and request limits

Modal adds the visitor's address to `X-Forwarded-For`, but in its current client (1.7.1) a caller can influence both ends of that list by sending their own header. So we do not trust it. Every visitor counts as the same address, and the limit of 6,000 requests a minute applies to everyone together. The cost: one person can use up the limit, and other visitors' events are then refused until the minute is over. That is acceptable for invited tests, not for a busy public site.

**Check before changing this:** send requests to a test app with no header, with a made-up `X-Forwarded-For`, and with a made-up one that also contains your own address, and see what arrives. Set `TRUSTED_PROXIES` only if one position is always the real address.
