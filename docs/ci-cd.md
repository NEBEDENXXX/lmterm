# CI/CD

LM Terminal uses two GitHub Actions workflows in `.github/workflows/`:

- `ci.yml` — continuous integration for every push, pull request and manual dispatch.
- `release.yml` — release builds for Linux and Windows, publishing a GitHub Release for version tags.

Both workflows run on GitHub-hosted runners with `contents: read` at the workflow level; only the release publish job receives `contents: write`. Tests use an in-process mock LM Studio server, so CI needs no LM Studio installation, GPU, `lms` CLI or repository secrets.

## CI (`ci.yml`)

Triggers:

- `push` to any branch.
- `pull_request`.
- `workflow_dispatch` (Actions → CI → Run workflow).

Concurrency cancels superseded pull-request runs; push runs are kept.

The `test` job runs a matrix with `fail-fast: false` so Linux and Windows both report results:

| OS | Runner | Node.js |
| --- | --- | --- |
| Linux | `ubuntu-latest` | 26 |
| Windows | `windows-latest` | 26 |

Steps:

1. Checkout (`actions/checkout@v7`) and Node setup (`actions/setup-node@v7` with npm cache).
2. `npm ci`.
3. `npm run typecheck`.
4. `npm run build`.
5. `npm test` on Node 26 with the OpenTUI FFI flags configured in `package.json`; output is streamed and saved to `test-output.log`.
6. `npm pack --pack-destination artifacts` to produce the distributable npm tarball (this also re-runs the build via `prepare`).
7. Upload test output (always) and packaged tarball (on success).

Artifacts:

| Artifact | Uploaded | Contents |
| --- | --- | --- |
| `test-output-ubuntu-latest`, `test-output-windows-latest` | Always (warn if absent) | Full stdout/stderr from the test step (`test-output.log`), retained 14 days. |
| `lmterm-package-ubuntu-latest`, `lmterm-package-windows-latest` | On success | The generated `lmterm-<version>.tgz` npm tarball, retained 14 days. |

Failure reporting:

- The test step uses `set -o pipefail`, so a failing `npm test` fails the job even though output is piped through `tee`.
- On failure, the `Report failure` step prints the last 200 lines of `test-output.log` into a collapsible log group and emits a GitHub error annotation (`CI failed on <os>`).
- Each job writes a summary table (`Result`, Node version, artifact names) to the run's Summary page.

## Release (`release.yml`)

Triggers:

- Push of a tag matching `v*` (builds and publishes all platforms).
- `workflow_dispatch` with a required `version` input (for example `v0.1.0`), an optional `platforms` choice (`linux`, `windows` or `all`; default `linux` for manual runs), and an optional `dry_run` boolean that builds and tests the selected platforms without publishing a GitHub Release.

The workflow is intentionally split so the selected platforms are built and verified before anything is published:

1. **`prepare` job** selects the build matrix and artifact pattern from `platforms`: `linux` builds only `ubuntu-latest`, `windows` builds only `windows-latest`, and `all` builds both. A tag push defaults to `all`.
2. **`build` matrix** (`fail-fast: false`):
   - `npm ci`, `npm run typecheck`, `npm test` (same test suite as CI).
   - Packs the package into a platform-labelled folder and renames the tarball to `lmterm-<version>-<platform>.tgz`, copying `LICENSE` and `NOTICE` beside it.
   - Uploads `lmterm-release-linux` or `lmterm-release-windows` as artifacts.
   - On failure, uploads `release-test-output-<platform>` and emits an error annotation.
3. **`publish` job** (runs only if the selected builds succeed and `dry_run` is false):
   - Downloads only the selected artifact(s) with `actions/download-artifact@v8` (`merge-multiple: true`).
   - Verifies that the release tag equals `v<package.json version>`; a mismatch fails with a clear error before anything is published.
   - Generates `SHA256SUMS.txt` for every release asset.
   - Creates the GitHub Release with generated notes (`gh release create`) or, if the release already exists, replaces its assets (`gh release upload --clobber`). This makes re-running a failed publish idempotent.

The published assets for a Linux-only run (the default for manual dispatches) are:

- `lmterm-<version>-linux.tgz`
- `LICENSE`, `NOTICE`
- `SHA256SUMS.txt`

With `platforms: all` or a tag push, `lmterm-<version>-windows.tgz` is added to the same release. A Linux-only release never downloads or uploads the Windows artifact, and the Windows build job does not run for that dispatch.

The tarball is a standard npm package (installable with `npm install -g ./lmterm-<version>-linux.tgz`).

### Cutting a release

1. Bump the version in `package.json` and `src/meta.ts` (`VERSION`) and update the lockfile if needed (`npm install --package-lock-only`).
2. Run `npm run typecheck && npm test` locally.
3. Commit, then either dispatch the workflow or push a tag. A Linux-only release:
   ```sh
   gh workflow run release.yml -f version=v0.1.0 -f platforms=linux -f dry_run=false
   ```
   Or use Actions → Release → Run workflow with `version: v0.1.0`, `platforms: linux`, `dry_run: false`. The workflow tag check requires the input to match the version already committed on the selected branch. Set `dry_run: true` to verify the selected builds without creating the release.
   Pushing a tag publishes all platforms:
   ```sh
   git tag v0.1.0
   git push origin main --tags
   ```
4. Watch the run:
   ```sh
   gh run list --workflow release.yml
   gh run watch <run-id>
   ```

## Inspecting runs

### GitHub web UI

- Repository → **Actions** tab: select **CI** or **Release**, pick a run and open the job (`ubuntu-latest`, `windows-latest`, etc.).
- The **Summary** page shows each job's result and artifact names.
- Failed jobs show the annotations and the expanded `Report failure` step with the last 200 lines of test output.
- Run artifacts are listed at the bottom of the run summary.

### GitHub CLI

```sh
# Recent runs
gh run list --workflow ci.yml
gh run list --workflow release.yml

# Watch a run live
gh run watch <run-id>

# View only failing steps/logs
gh run view <run-id> --log-failed
gh run view <run-id> --json status,conclusion,jobs

# Re-run failed jobs after a fix
gh run rerun <run-id> --failed

# Download artifacts
gh run download <run-id> -n test-output-ubuntu-latest
gh run download <run-id> -n lmterm-package-ubuntu-latest
```

### Reproducing CI locally

```sh
npm ci
npm run typecheck
npm run build
npm test
npm pack --pack-destination /tmp/lmterm-pack
```

The test command in `package.json` already includes `--experimental-ffi --disable-warning=ExperimentalWarning --experimental-strip-types` for OpenTUI and Node's type stripping. On Windows, run the same commands from Git Bash or use the equivalent PowerShell commands; the test script itself is cross-platform.
