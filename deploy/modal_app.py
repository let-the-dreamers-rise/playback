# Playback on Modal: one container runs the Forge Remote (Rovo agent over A2A, issue-panel API,
# browser runner) and serves the landing page and the Harbor & Pine demo store.
#   modal deploy deploy/modal_app.py      (run from the repository root)
# Deploy-time settings (environment of the machine running `modal deploy`):
#   FORGE_APP_ID          the id from `forge register` (a placeholder works for the public site alone)
#   PLAYBACK_INSTALL_URL  the Forge install link, once the app is deployed
#   PLAYBACK_LLM_SECRET   name of a Modal secret holding LLM_BASE_URL, LLM_API_KEY, LLM_MODEL
import os
import subprocess
from pathlib import Path

import modal

ROOT = Path(__file__).resolve().parent.parent
# Modal's public URL for this function: https://<workspace>--playback-web.modal.run
PUBLIC = "https://let-the-dreamers-rise--playback-web.modal.run"
DEMO = {
    "PLAYBACK_DEFAULT_URL": f"{PUBLIC}/demo/",
    # Per-commit builds of the demo store, for the bisect demo.
    "PLAYBACK_BISECT_URL_TEMPLATE": f"{PUBLIC}/demo/?build={{short}}",
    "PLAYBACK_COMMITS_URL": f"{PUBLIC}/demo/commits.json",
    "OAUTH_PUBLIC_BASE_URL": PUBLIC,
    "SCENARIO_DIRECTORY": "/app/apps/scenarios",
}

image = (
    modal.Image.from_registry("mcr.microsoft.com/playwright:v1.63.0-noble", add_python="3.12")
    .apt_install("ffmpeg")
    .env(DEMO)
    .env({"NODE_ENV": "production", "PLAYWRIGHT_BROWSERS_PATH": "/ms-playwright", "PORT": "7860"})
    .add_local_file(ROOT / "package.json", "/app/package.json", copy=True)
    .add_local_file(ROOT / "package-lock.json", "/app/package-lock.json", copy=True)
    .add_local_file(ROOT / "tsconfig.json", "/app/tsconfig.json", copy=True)
    .add_local_dir(ROOT / "apps" / "remote", "/app/apps/remote", copy=True, ignore=["node_modules", "dist", "dist-test"])
    .add_local_file(ROOT / "apps" / "forge" / "package.json", "/app/apps/forge/package.json", copy=True)
    .add_local_dir(ROOT / "apps" / "scenarios", "/app/apps/scenarios", copy=True)
    .run_commands(
        # NODE_ENV=production is set above, so ask for devDependencies explicitly.
        "cd /app && npm ci --include=dev --workspace=apps/remote --include-workspace-root=false",
        # tsc is a root devDependency, which the workspace-only install skips; match its version.
        "npm install -g typescript@5.9",
        "cd /app && npm run --workspace=apps/remote build",
    )
    # Static site files last, so copy edits don't rebuild the node layer.
    .add_local_dir(ROOT / "apps" / "demo-shop", "/app/apps/demo-shop")
    .add_local_dir(ROOT / "apps" / "site", "/app/apps/site")
)

app = modal.App("playback")


@app.function(
    image=image,
    secrets=[
        modal.Secret.from_dict({
            "FORGE_APP_ID": os.environ.get("FORGE_APP_ID", "00000000-0000-0000-0000-000000000000"),
            "PLAYBACK_INSTALL_URL": os.environ.get("PLAYBACK_INSTALL_URL", ""),
        }),
        *([modal.Secret.from_name(os.environ["PLAYBACK_LLM_SECRET"])] if os.environ.get("PLAYBACK_LLM_SECRET") else []),
    ],
    # What is reserved while the container is awake; a browser run may use more for its few seconds.
    cpu=1.0,
    memory=4096,
    timeout=3600,
    # The issue panel polls live runs kept in memory, so keep a single container.
    max_containers=1,
    # Nothing runs (or costs) while nobody uses it: the container stops after ten quiet minutes.
    scaledown_window=600,
)
@modal.concurrent(max_inputs=50)
@modal.web_server(port=7860, startup_timeout=90)
def web():
    subprocess.Popen(["node", "apps/remote/dist/index.js"], cwd="/app", env={**os.environ, "PLAYBACK_APPS_DIR": "/app/apps/"})
