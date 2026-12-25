"""Modal app `agent-detection-api`: the event API, and the few commands that look after its database.

Each function gets only the secrets it needs. The public API never sees the owner's or the admin's.
Nothing here prints addresses, database URLs or secrets. Results go back to the caller (ops.py), not to Modal's logs.
"""

import os
import signal
import subprocess
import threading
from pathlib import Path
from urllib.parse import quote

import modal

from node_image import node_image

APP = "/app"
CA_IN_IMAGE = "/app/supabase-ca.crt"
REGION, ROUTING_REGION = "eu", "eu-west"  # near an EU Supabase project; see README. The second cannot be changed later.

repo = Path(__file__).resolve().parent.parent
ca_file = Path(__file__).resolve().parent / "supabase-ca.crt"
if modal.is_local() and not ca_file.is_file():
    raise SystemExit("deploy/supabase-ca.crt is missing. Download it from the Supabase dashboard: see deploy/README.md, step 2.")

SKIP = ["**/node_modules", "**/dist"]
image = (
    node_image.run_commands("npm install -g pnpm@10.28.0")
    .add_local_dir(repo / "packages", f"{APP}/packages", copy=True, ignore=SKIP)
    .add_local_dir(repo / "db", f"{APP}/db", copy=True)
    .add_local_file(repo / "integrations/sauce-demo/site.json", f"{APP}/site.json", copy=True)
    .add_local_file(repo / "package.json", f"{APP}/package.json", copy=True)
    .add_local_file(repo / "pnpm-lock.yaml", f"{APP}/pnpm-lock.yaml", copy=True)
    .add_local_file(repo / "pnpm-workspace.yaml", f"{APP}/pnpm-workspace.yaml", copy=True)
    .add_local_file(repo / "tsconfig.base.json", f"{APP}/tsconfig.base.json", copy=True)
    .run_commands(
        f'cd {APP} && pnpm install --frozen-lockfile --filter "./packages/*" && pnpm --config.verify-deps-before-run=false build'
    )
    .add_local_file(ca_file, CA_IN_IMAGE, copy=True)
    .add_local_python_source("node_image")
)

app = modal.App("agent-detection-api", image=image)

owner = modal.Secret.from_name("agentdet-owner", required_keys=["Postgres_db_password"])
address = modal.Secret.from_name("agentdet-address", required_keys=["DB_USER", "DB_HOST"])
logins_secret = modal.Secret.from_name("agentdet-logins", required_keys=["INGEST_PASSWORD", "ADMIN_PASSWORD"])
api_secret = modal.Secret.from_name("agentdet-api", required_keys=["DATABASE_URL"])
admin_secret = modal.Secret.from_name("agentdet-admin", required_keys=["DATABASE_URL"])


def node_env(**extra: str) -> dict[str, str]:
    """Only what our programs need, not Modal's own variables."""
    return {"PATH": os.environ["PATH"], "DATABASE_CA_FILE": CA_IN_IMAGE, **extra}


@app.cls(
    secrets=[api_secret],
    min_containers=0,  # sleeps when nobody visits; 1 = always warm, and always charged
    max_containers=1,  # request limits are counted in memory, so there must be only one
    scaledown_window=300,
    cpu=0.25,
    memory=512,
    region=REGION,
    routing_region=ROUTING_REGION,
)
@modal.concurrent(max_inputs=200)
class Api:
    @modal.web_server(8080, label="agent-detection-api", startup_timeout=60)
    def web(self):
        self.stopping = False
        self.server = subprocess.Popen(
            ["node", "packages/api/src/server.ts"],
            cwd=APP,
            env=node_env(
                DATABASE_URL=os.environ["DATABASE_URL"],
                HOST="0.0.0.0",
                PORT="8080",
                # We cannot trust the visitor address Modal passes on (see README), so TRUSTED_PROXIES stays unset. All
                # visitors then look like one address, and this becomes the limit for everybody together.
                IP_LIMIT_PER_MINUTE="6000",
            ),
        )
        threading.Thread(target=self._watch, daemon=True).start()

    def _watch(self):
        """If the server dies by itself, end the container so that Modal starts a new one."""
        self.server.wait()
        if not self.stopping:
            os._exit(1)

    @modal.exit()
    def stop(self):
        """Let requests in progress finish. Modal allows 30 seconds."""
        self.stopping = True
        self.server.send_signal(signal.SIGTERM)
        try:
            self.server.wait(timeout=25)
        except subprocess.TimeoutExpired:
            self.server.kill()


def run_node(script: str, *args: str, **env: str) -> dict:
    """Returns the output instead of printing it: a test-run link is personal, and Modal keeps logs."""
    done = subprocess.run(
        ["node", f"packages/api/src/{script}", *args], cwd=APP, env=node_env(**env), capture_output=True, text=True
    )
    return {"ok": done.returncode == 0, "output": (done.stdout + done.stderr).strip()}


def run_admin(*args: str) -> dict:
    return run_node("admin.ts", *args, DATABASE_URL=os.environ["DATABASE_URL"])


def owner_url() -> str:
    e = os.environ
    return f"postgres://{e['DB_USER']}:{quote(e['Postgres_db_password'], safe='')}@{e['DB_HOST']}:5432/postgres"


@app.function(secrets=[owner, address], region=REGION)
def migrate() -> dict:
    return run_node("migrate.ts", DATABASE_URL=owner_url())


@app.function(secrets=[owner, address, logins_secret], region=REGION)
def logins() -> dict:
    return run_node(
        "logins.ts",
        DATABASE_URL=owner_url(),
        INGEST_PASSWORD=os.environ["INGEST_PASSWORD"],
        ADMIN_PASSWORD=os.environ["ADMIN_PASSWORD"],
    )


@app.function(secrets=[admin_secret], region=REGION)
def create_site(origin: str) -> dict:
    return run_admin("create-site", "site.json", "--origin", origin)


@app.function(secrets=[admin_secret], region=REGION)
def create_run(options: list[str]) -> dict:
    return run_admin("create-run", *options)


@app.function(secrets=[admin_secret], region=REGION)
def report() -> dict:
    return run_admin("report")


@app.function(secrets=[admin_secret], region=REGION)
def delete_session(session_id: str) -> dict:
    return run_admin("delete-session", session_id)


@app.function(secrets=[admin_secret], region=REGION, schedule=modal.Cron("17 2 * * *"))  # 03:17 in Lagos
def purge() -> dict:
    result = run_admin("purge")
    if not result["ok"]:
        raise RuntimeError("The daily purge failed. Run: python deploy/ops.py report")  # shows as failed in Modal
    return result
