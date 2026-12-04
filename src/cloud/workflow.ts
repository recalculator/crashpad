import { createHash } from "node:crypto";
import { REPAIR_BRANCH_PREFIX } from "./routine.ts";

/**
 * The one file Crashpad adds to a repository for cloud checks. It runs Crashpad on the
 * repository's own GitHub Actions runners (application code and disposable databases
 * never run inside the Crashpad service) and reports to the service with a short-lived
 * GitHub OIDC token, so no secret is stored in the repository. Pinned by commit: the
 * actions it uses and the Crashpad version it runs.
 */

export const WORKFLOW_PATH = ".github/workflows/crashpad.yml";
export const SETUP_BRANCH = "crashpad/setup-cloud-checks";
const CHECKOUT = "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1"; // v7.0.1
const SETUP_NODE = "actions/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1"; // v7.1.0
/** Crashpad's public repository; the workflow installs the pinned commit from its lockfile. */
export const CRASHPAD_REPO_URL = "https://github.com/recalculator/crashpad.git";

export interface WorkflowOptions {
  serviceUrl: string;
  /** Commit of Crashpad the runner installs (the deployed service's commit). */
  crashpadCommit: string;
  /** Start a disposable PostgreSQL 16 service container (the project uses a database). */
  postgres: boolean;
  nodeVersion?: string;
}

export function workflowYaml(o: WorkflowOptions): string {
  if (!/^https:\/\/[a-z0-9.-]+(:\d+)?$/i.test(o.serviceUrl.replace(/\/$/, ""))) throw new Error(`the service URL must be an https origin, not ${o.serviceUrl}`);
  if (!/^[0-9a-f]{40}$/.test(o.crashpadCommit)) throw new Error("the Crashpad commit must be a full 40-character SHA");
  const pg = o.postgres
    ? `    services:
      postgres:
        image: postgres:16
        env:
          POSTGRES_PASSWORD: crashpad
        ports: ["5432:5432"]
        options: >-
          --health-cmd pg_isready --health-interval 5s --health-timeout 5s --health-retries 20
`
    : "";
  return `# Crashpad cloud checks, added by the Crashpad GitHub App's setup pull request.
# Runs Crashpad's checks for pull requests on this repository's GitHub Actions runners,
# and verifies repairs proposed by your Claude cloud task (pushed to ${REPAIR_BRANCH_PREFIX}* branches).
# It reports to the Crashpad service with GitHub's short-lived OIDC token; no secrets are stored.
# Crashpad does not trust results from a pull request that changes this file.
name: Crashpad
on:
  pull_request:
    types: [opened, synchronize, reopened, ready_for_review]
  push:
    branches: ["${REPAIR_BRANCH_PREFIX}*"]
permissions:
  contents: read
  id-token: write
concurrency:
  group: crashpad-\${{ github.event.pull_request.number || github.ref }}
  cancel-in-progress: true
jobs:
  crashpad:
    # Runs the check. The result is the Crashpad check run that the service publishes.
    name: Crashpad runner
    runs-on: ubuntu-latest
    timeout-minutes: 45
${pg}    steps:
      - uses: ${CHECKOUT}
        with:
          fetch-depth: 0
          persist-credentials: false
      - uses: ${SETUP_NODE}
        with:
          node-version: "${o.nodeVersion ?? "22"}"
      - name: Install Crashpad ${o.crashpadCommit.slice(0, 12)}
        run: |
          git clone --quiet --filter=blob:none ${CRASHPAD_REPO_URL} "$RUNNER_TEMP/crashpad"
          git -C "$RUNNER_TEMP/crashpad" checkout --quiet --detach ${o.crashpadCommit}
          npm ci --prefix "$RUNNER_TEMP/crashpad" --no-audit --no-fund
          npm run --prefix "$RUNNER_TEMP/crashpad" build
          echo "Crashpad commit: $(git -C "$RUNNER_TEMP/crashpad" rev-parse HEAD)"
      - name: Crashpad
        run: node "$RUNNER_TEMP/crashpad/bin/crashpad.js" cloud run
        env:
          CRASHPAD_SERVICE: ${o.serviceUrl.replace(/\/$/, "")}
${o.postgres ? "          DATABASE_URL: postgres://postgres:crashpad@localhost:5432/postgres\n" : ""}`;
}

/** Git's blob id for file contents (what GitHub's contents API reports as `sha`). */
export function gitBlobSha(content: string): string {
  const b = Buffer.from(content, "utf8");
  return createHash("sha1").update(`blob ${b.length}\0`).update(b).digest("hex");
}
