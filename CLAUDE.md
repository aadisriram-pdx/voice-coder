# Voice Coder — repo rules

These hold for every package and every change. `npm run check:rules` enforces them (it also runs first in `npm test`); a failing check blocks the change.
Deploy target is Railway. Background: https://railway.com/guides/vibe-coding-deploy

## 1. No hardcoded secrets
- Secrets (API keys, tokens, passwords, private keys, credentialed DB URLs) live only in Railway service variables and are read from `process.env` at runtime.
- Never commit `.env` or `.env.*`. `.env.example` is the only env file in git and lists variable **names only**, no values.
- Add every new variable to `.env.example` with a one-line comment.
- Tests use obviously fake values. A line that must contain a key-shaped fixture carries `// rules:allow no-secrets (reason)`.
- Child processes the agent spawns must not inherit secret env vars (`scrubEnv` in the bash tool drops *KEY/TOKEN/SECRET/PASSWORD/… names; covered by a test).
- The app server never runs open: every API call and socket needs `APP_ACCESS_TOKEN`.

## 2. Dynamic port binding
- Anything that serves HTTP listens on `Number(process.env.PORT)` and host `0.0.0.0`. A literal port is allowed only as a local-dev fallback on the same line (`Number(process.env.PORT) || 5173`).
- Never bind to `localhost` / `127.0.0.1` outside tests — Railway can't reach it.
- Every deployable package has a `start` script that does exactly this.

## 3. No local databases in prod
- Databases run as separate Railway services (Postgres, Redis, …). Code reads their URL from env (`DATABASE_URL`, `REDIS_URL`) with no localhost fallback.
- No embedded or file-backed databases at runtime: SQLite (incl. `node:sqlite`, `bun:sqlite`), lowdb, NeDB, LevelDB, LMDB, PouchDB, DuckDB, JSON-file stores. They may be `devDependencies` for tests only.
- Don't commit database files (`*.db`, `*.sqlite`, …). The container filesystem is not durable; persist to a database or a Railway volume/bucket.

## Opt-outs
`// rules:allow <rule> (reason)` on a single line, for test fixtures or the checker itself. Every opt-out is visible in review; don't use one to ship a real violation.
