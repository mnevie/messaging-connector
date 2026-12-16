# AGENTS.md

Guidance for AI coding agents working in `mnevie/messaging-connector`. Read this before making changes.

## Clean Local Tree Before Starting a New Ticket

Before starting work on a new ticket (and before editing any files or creating a branch), verify that your local checkout is clean and up to date with `origin/main`:

1. **Inspect current state.** Run `git status` and `git branch --show-current` in the repository root.
2. **Require a clean working tree.** If there are uncommitted changes, staged edits, or untracked files (`git status --porcelain` is non-empty), stop before switching branches or modifying files. Never silently discard, overwrite, or include unrelated changes from another session (do not run `git reset --hard` or `git clean -fd` without explicit user confirmation). Ask the user how to handle existing local changes (commit to a separate branch, stash, or discard) unless they explicitly asked you to build on top of them.
3. **Sync `main` from `origin`.** Once the working tree is clean, update `main` fast-forward only:
   ```bash
   git fetch origin
   git checkout main
   git pull --ff-only origin main
   ```
   If `git pull --ff-only origin main` fails because local `main` has diverged, stop and inspect (`git log --oneline origin/main..main`) instead of force-resetting or creating an unexpected merge commit.
4. **Create a fresh branch from the updated `main`.** Branch off the synced `main` for the new ticket (for example, `git checkout -b <type>/<issue-id>-<short-slug>`). Do not reuse a stale branch from a previous ticket.
5. **Repeat across repositories and sync dependencies.** For work spanning multiple repositories, verify a clean, up-to-date `main` in every affected repository before making changes. If lockfiles or vendored packages changed after pulling, install/sync dependencies before running checks or tests.

## Pull Request & Commit Requirements

- Work on a dedicated branch and open a pull request targeting `main` rather than pushing directly to `main`.
- Every commit in this Apache-2.0 repository **must** include a Developer Certificate of Origin (DCO) `Signed-off-by` trailer (`git commit -s`); see [CONTRIBUTING.md](CONTRIBUTING.md).
- Keep this repository OSS-clean: no symbolic links, no private packages, no secrets, no internal hostnames, and no PII (`pnpm run check:boundaries` enforces these rules).

## Local Verification

Before opening or updating a pull request, run the relevant checks:

```bash
pnpm install --frozen-lockfile
pnpm run lint
pnpm run build
pnpm run typecheck
pnpm run test
```
