# GitHub App permissions, and why checks need a workflow file

This page lists every permission the Crashpad GitHub App asks for, the API calls that need it, and which features stop working without it. It also explains why checks still need one workflow file in each repository, and what an install-only path would require.

## Permissions

The list below was made by reading every GitHub API call in `src/service/` (the service) and comparing it with the App manifest (`src/service/config.ts`).

| Permission | Used for (API calls) | Needed by |
|---|---|---|
| **Metadata: read** | Repository information (`GET /repos/{repo}`), a user's permission on a repository before settings change (`GET /repos/{repo}/collaborators/{user}/permission`), the installation's repository list | Everything. GitHub requires it for every App. |
| **Checks: write** | Create and update the result check run (**Crashpad — Database compatibility**, or **Crashpad** for repositories set up before that name was introduced, and for the companion path) (`POST /repos/{repo}/check-runs`, `PATCH …/check-runs/{id}`), its **Run Crashpad** / **Repair with Claude** buttons | Checks |
| **Contents: read** | Read the files discovery needs on the setup page (`GET …/git/trees/{commit}`, `GET …/git/blobs/{sha}`), resolve branches (`GET …/git/ref/heads/{branch}`), compare commits (`GET …/compare/…`), read the workflow file (`GET …/contents/{path}`) | Checks, setup page |
| **Contents: write** | Create branches (`POST …/git/refs`): the setup pull request's branch and verified fix branches; write fix commits (`POST …/git/blobs`, `…/git/trees`, `…/git/commits`); delete Claude's proposal and test branches after verification (`DELETE …/git/refs/heads/{branch}`); write the workflow file on the setup branch (`PUT …/contents/{path}`) | Setup pull request, repairs |
| **Pull requests: write** | Read pull requests and their changed files (`GET …/pulls/{n}`, `…/pulls/{n}/files`); open the setup pull request and draft fix pull requests (`POST …/pulls`) | Checks (read), setup pull request and repairs (write) |
| **Workflows: write** (optional) | Write `.github/workflows/crashpad.yml` on the setup pull request's branch. GitHub refuses that write without this permission, even with Contents: write. | Only **Open setup pull request** |

Events: `pull_request` (start a check) and `check_run` (the buttons on a check). GitHub also sends `installation` and `installation_repositories` to every App.

The service never writes to a default branch. Every change reaches one through a pull request someone merges.

### Checks without the Workflows permission

**Workflows: write** is only needed for the App to open the setup pull request. The setup page also offers **Add the workflow file yourself**: it opens GitHub's new-file page with the exact file filled in, and you commit it directly or through your own pull request. Then the App doesn't need the Workflows permission at all.

A pull request that changes the workflow file is normally not trusted: results reported by a modified workflow can't be relied on. For a workflow added by hand, the service trusts it only if the file is exactly the one it generated for that repository. The comparison is by Git blob, and also tolerates CRLF line endings and the final newline, which GitHub's editor may change. Any other edit is refused.

### Checks without Claude

Checks need no Claude account, task, token or handoff test. A repository is **Ready for checks** once the workflow is on its default branch and one run has reported. Connecting a Claude cloud task is an optional later step. Until a task is connected, failing checks don't show **Repair with Claude**: their summary points to the optional setup instead.

## Why checks need a workflow file (and what install-only would take)

An install-only path means installing the App and having the next pull request checked, with no file in the repository. It needs somewhere to run the pull request's code:

- **The service can't run it.** The service holds the App's private key, the webhook secret, the encryption key for stored credentials, and signed-in users' GitHub tokens. Pull request code is untrusted: it could read any of those. The service is designed never to run repository code.
- **What a safe runner needs:**
  - a separate, disposable machine or container per run, which never sees the service's credentials;
  - a short-lived installation token scoped to one repository with Contents: read;
  - CPU, memory, disk and time limits;
  - outbound network limited to what checks need;
  - a disposable PostgreSQL;
  - cleanup after every run;
  - a channel back to the service that, like the cloud workflow's one-time run secret, can't be replayed.
- **Why it's not built yet:** that's new infrastructure: a job queue and isolated runners with their own hosting cost. This work was done without adding paid infrastructure, so install-only checks aren't available.

The existing options that avoid it:

- **GitHub Actions (cloud path).** Checks run on the repository's own Actions runners, which GitHub isolates per job. This is why each repository needs `.github/workflows/crashpad.yml`. Adding that file is the remaining step after installing the App: through the setup pull request, or by hand without the Workflows permission.
- **Companion.** The App plus `crashpad companion` on your own computer: no file in the repository, but checks only run while that computer is on.

**Remaining dependency:** install-only checks need an isolated runner service, as described above. Until one exists, installing the App and adding the workflow file is the shortest path, and checks don't need Claude.
