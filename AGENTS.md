# Repository workflow (for every agent working in this repo)

This repository is the public source of truth for the MC companion runtime.

## Commit and push every change

- After **each completed modification**, run `git add <only your files>`, `git commit`, and `git push`.
- Do not leave finished work only in the working tree. Do not batch unrelated changes into one commit.
- Before committing: `git fetch origin && git status --short`. If the branch has diverged, integrate with `git pull --rebase` (or merge) before pushing.
- Never stage or commit:
  - `node_modules/`, `bots/*/memory.json`, logs, `.env`, `keys.json`, credentials
  - another agent's staged changes
  - files outside the scope of your change
- On this Windows host GPG signing may fail (`gpg-agent` socket); use:
  `git -c commit.gpgsign=false commit -m "<type>(<scope>): <summary>"`
- Push to the current branch; when the change is complete and tested, fast-forward `main` and push `main`:
  `git checkout main && git pull --ff-only origin main && git merge --ff-only <branch> && git push origin main`
- If you cannot push (auth/network), say so explicitly in your handoff instead of pretending it was pushed.

## Runtime changes

- Production path on the Baidu server: `/opt/mc/brain-v7/` (brain), `/opt/mc/body-mcp/` (body), `/opt/mc/bridge/` (QQ bridge).
- The old `mc-brain.service` is disabled; `mc-bridge.service` must not `Wants=`/`After=` it.
- Do not re-enable `DISABLE_CEREBELLUM=0` or `ALLOW_SELF_MODIFY=1` without an explicit user decision and a sandbox/rollback plan.
- After deploying runtime code, verify with the real body (`get_state`, one small task) and record the evidence in the commit message or `docs/`.

## Handoff

Leave the repo clean: `git status --short` should show only changes you intentionally did not commit (and explain why).
