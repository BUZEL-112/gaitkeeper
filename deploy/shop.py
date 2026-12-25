"""Modal app `agent-detection-shop`: the Sauce Demo research copy. It has no secrets and no database access.

Deploy with TELEMETRY_ORIGIN and SITE_KEY set in your shell. Both are public: they are in the page every visitor gets.
"""

import os
import subprocess
from pathlib import Path

import modal

from node_image import node_image

source = Path(__file__).resolve().parent.parent / "integrations/sauce-demo"
settings = {name: os.environ.get(name, "") for name in ("TELEMETRY_ORIGIN", "SITE_KEY")}
if modal.is_local() and not all(settings.values()):
    raise SystemExit("Set TELEMETRY_ORIGIN and SITE_KEY first: see deploy/README.md, step 6.")

image = (
    node_image.add_local_dir(source, "/shop", copy=True)
    .run_commands("bash /shop/build.sh /shop-build")
    .add_local_python_source("node_image")
)
app = modal.App("agent-detection-shop", image=image)


@app.function(
    env=settings,
    min_containers=0,
    max_containers=2,
    scaledown_window=300,
    cpu=0.125,
    memory=256,
    region="eu",
    routing_region="eu-west",
)
@modal.concurrent(max_inputs=200)
@modal.web_server(3000, label="agent-detection-shop", startup_timeout=30)
def web():
    subprocess.Popen(
        ["node", "/shop/server.mjs", "/shop-build"],
        env={"PATH": os.environ["PATH"], "HOST": "0.0.0.0", "PORT": "3000", **settings},
    )
