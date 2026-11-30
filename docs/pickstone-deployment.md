# Deploying PPE at Pickstone Peerless Mine

This runbook covers the **Pickstone** installation: Docker on the Pickstone Windows server.

It is separate from the Eureka installation, which runs on PM2 and nginx and is covered by
[go-live-v2.md](go-live-v2.md). The two share this repository and `ppe-system`, and nothing in
either repo is specific to Pickstone.

The deployment tooling lives in the private repo
[`divah21/pickstone-infra`](https://github.com/divah21/pickstone-infra), cloned on the server at
`C:\systems\ppe-infra`. Its README is the full reference. This page is the short version for
whoever is releasing PPE.

## Environments

| | Web | API | Database |
|---|---|---|---|
| Production | https://pickstone-ppe.pickstonepeerless.biz | https://ppe-system-api.pickstonepeerless.biz | `ppe_prod` |
| UAT | https://ppe-system-uat.pickstonepeerless.biz | https://ppe-system-uat-api.pickstonepeerless.biz | `ppe_uat` |

Each web domain also serves `/api/*`, so the browser talks to one origin.

Runtime:

| Part | What runs it |
|---|---|
| Containers | Docker Engine inside the `Ubuntu` WSL distro, started at boot by a scheduled task. Docker Desktop is not used. |
| Proxy and certificates | Caddy, with automatic Let's Encrypt certificates on port 443. Port 80 is not used. |
| Database | PostgreSQL 19 on the host |

Production runs 2 web replicas and 1 API.

## Releasing

**UAT follows `main` automatically.**

- A GitHub Actions runner on the server checks every 10 minutes.
- If `main` of `ppe-backend` or `ppe-system` has moved, it deploys both repos' `main` to UAT.
- Runs are listed under
  [pickstone-infra → Actions](https://github.com/divah21/pickstone-infra/actions).
- A failed commit pair is not retried until a newer commit arrives.

**Production is released by hand, after testing UAT.**

1. Go to [pickstone-infra → Actions → Deploy → Run workflow](https://github.com/divah21/pickstone-infra/actions/workflows/deploy.yml).
2. Choose system `ppe` and environment `prod`.
3. Leave *source* empty. Production then gets exactly the commits UAT runs.

The same button deploys a branch or commit to UAT by hand.

On the server, the same thing from PowerShell as Administrator:

```powershell
cd C:\systems\ppe-infra
.\scripts\deploy.ps1 -Environment uat                    # latest origin/main of ppe-backend + ppe-system -> UAT
.\scripts\deploy.ps1 -Environment prod -PromoteFrom uat  # exactly the commits UAT runs -> production
```

What `deploy.ps1` does, in order:

1. Fetches from GitHub, so it deploys pushed code, never the local working folder.
2. Builds images from a clean `git archive` of each commit, tagged with the commit. An image
   that already exists is reused, so promoting to production does not rebuild anything.
3. Creates the database and its role if they don't exist.
4. Takes a `pg_dump` backup to `C:\ppe-backups\<db>\`.
5. Bootstraps or migrates the database: an empty database gets the schema and `sysadmin`;
   otherwise pending migrations run.
6. Starts the new containers and waits for the health checks:
   - `/health`
   - `/api/v2/health`
   - `/v2/login`
7. On failure, restores the previous images automatically.
8. Records what was deployed in `state\history.log`.

Other forms:

```powershell
.\scripts\deploy.ps1 -Environment uat -Ref origin/my-branch          # a branch, tag or commit, both repos
.\scripts\deploy.ps1 -Environment uat -BackendRef <sha>              # backend only; the web stays as is
.\scripts\deploy.ps1 -Environment prod -BackendRef <sha> -FrontendRef <sha>   # pin or roll back
Get-Content .\state\history.log                                      # what ran where, and when
```

## What a change in this repo needs to stay deployable

- **Configuration comes only from environment variables.**
  - The real values are in `C:\systems\ppe-infra\env\prod.env` and `uat.env`. They are gitignored
    and live only on the server.
  - When you add a setting, add it to `compose/app.yaml` and the `env/*.env.example` templates in
    `pickstone-infra`. Never commit a value.
- **Migrations must be additive.** A failed rollout restores the previous images but does *not*
  roll the database back, so the previous release has to keep working on the new schema.
- **Run exactly one API.** Cron emails, the scheduled backups and the rate limits run in-process,
  so the API is pinned to 1 replica. Don't add anything that assumes otherwise.
- **The web build is tenant-branded.**
  - The Docker build sets `NEXT_PUBLIC_TENANT=pickstone`, the profile in `ppe-system/lib/tenant.ts`.
  - Name the mine through `tenant.*`, never as literal text.
- **Health endpoints are part of the contract.** The deploy fails if `/health` or
  `/api/v2/health` stops answering 200.

## Settings that live in the database

The system name, organisation name, sender address and time zone are rows in the `settings`
table, edited under **Admin → Settings**. They are per environment. A deploy never changes them.

## When something is wrong

Run these on the server:

```powershell
wsl -d Ubuntu -u root docker ps                                   # every container and its health
wsl -d Ubuntu -u root docker logs --tail 100 ppe-prod-api-1       # API log (ppe-uat-api-1 for UAT)
Get-Content C:\ppe-data\wsl-docker-start.log -Tail 20            # boot task: engine and port 443
```

Grafana at http://localhost:3001, on the server only, has the overview dashboard. It also has
every container's logs, under Explore → Loki, for example `{env="prod", service="api"}`.

If the engine is stuck:

```powershell
Stop-ScheduledTask 'PPE container engine'; wsl --shutdown; Start-ScheduledTask 'PPE container engine'
```

Restore a backup:

```powershell
& 'C:\Program Files\PostgreSQL\19\bin\pg_restore.exe' -h 127.0.0.1 -U postgres -d ppe_prod --clean --if-exists <file>.dump
```

Backups are taken before every deploy and nightly at 01:30. They are kept 14 days in
`C:\ppe-backups`.

## Email

The app sends as `pickstone.ppe@dallaglio.co.zw` through `smtp.office365.com:587`.

This needs **Authenticated SMTP** enabled on that mailbox. A Microsoft 365 admin turns it on in
the admin centre: Users → the mailbox → Mail → Manage email apps. Until it is on, password-reset
and notification emails fail with `535 5.7.139`.
