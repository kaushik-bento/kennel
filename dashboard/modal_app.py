"""Modal deployment for the agent workload dashboard (TAG-43).

Deploy:  modal deploy dashboard/modal_app.py
"""

import os
import subprocess
from pathlib import Path

import modal

HERE = Path(__file__).parent

image = (
    modal.Image.debian_slim(python_version="3.12")
    .apt_install("curl", "ca-certificates", "gnupg")
    .run_commands(
        "curl -fsSL https://deb.nodesource.com/setup_22.x | bash -",
        "apt-get install -y nodejs",
        "node --version",
    )
    .add_local_dir(
        HERE,
        remote_path="/app",
        ignore=["node_modules", "**/node_modules", "shots", "e2e", "test", "fixtures", "test-results", "playwright-report", "*.py"],
    )
)

app = modal.App("agent-dashboard")


@app.function(
    image=image,
    secrets=[
        modal.Secret.from_name("agent-dashboard-kennel"),  # KENNEL_URL, KENNEL_TOKEN, CF_ACCESS_CLIENT_ID, CF_ACCESS_CLIENT_SECRET
        modal.Secret.from_name("agent-dashboard-gate"),  # DASHBOARD_PASSWORD, SESSION_SECRET
    ],
    min_containers=0,
)
@modal.concurrent(max_inputs=50)
@modal.web_server(8000, startup_timeout=60)
def web():
    env = {**os.environ, "PORT": "8000"}
    env.pop("KENNEL_FIXTURE_DIR", None)  # never serve fixtures in production
    subprocess.Popen(["node", "/app/server.mjs"], env=env)
