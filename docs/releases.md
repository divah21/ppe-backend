# Releases

How a change gets from `main` to Pickstone and Eureka. Both sites run the same code; what differs
between them is only the feature flags in each site's database (Settings → Features), never a
branch.

Site runbooks: [pickstone-deployment.md](pickstone-deployment.md) (Docker, pickstone-infra) and
[go-live-v2.md](go-live-v2.md) (Eureka, PM2 + nginx).

## Versions

Releases are tags `vX.Y.Z` on `ppe-backend` and `ppe-system`, both at the same number.

- **Patch** (`v1.4.1`): fixes only.
- **Minor** (`v1.5.0`): new features, usually behind a feature flag that starts off.
- **Major**: reserved for a change that needs downtime or a manual step at every site.

Pushing a tag runs `.github/workflows/release.yml`, which creates the GitHub release with notes
drafted from the pull requests merged since the previous tag. Edit the notes before telling the
sites.

## Release steps

1. Merge to `main`. Pickstone UAT deploys it within 10 minutes.
2. Test on UAT with the role accounts, with the new feature flags turned on there.
3. Tag both repos at the commits UAT runs:
   ```bash
   git tag v1.5.0 <sha> && git push origin v1.5.0
   ```
4. Pickstone production: release as in pickstone-deployment.md, with the tag as the source.
5. Eureka production: eureka-infra → Actions → Deploy, ref `v1.5.0` (see below). Until that is
   set up, run `.\deploy\deploy.ps1 -Ref v1.5.0` in each repo on the server.
6. Turn on new feature flags per site only when that site has asked for the feature.

## Hotfix

1. Branch `hotfix/<topic>` from the tag the site runs, fix, and open a pull request into `main`.
2. Tag the fix commit as the next patch (`v1.5.1`) and deploy that tag.
3. Merge the pull request so `main` has the fix too.

## Rollback

Deploy the previous tag. Each site runbook covers restoring a backup when a release changed data.

## Eureka: deploying from GitHub

Eureka has no runner yet, so releases there need a remote session today. One session sets it up
for good:

1. Create a private repo `eureka-infra` and add the workflow below as
   `.github/workflows/deploy.yml`.
2. On the Eureka server, install a GitHub Actions self-hosted runner for `eureka-infra` as a
   Windows service, with the label `eureka`. Run the service as the Windows account that owns
   the two checkouts and the PM2 daemon (the one that runs `pm2 list` today), not the default
   NETWORK SERVICE: PM2 keeps its processes per account, and git refuses checkouts owned by
   another user. The runner only makes outbound HTTPS calls to GitHub, so no inbound port is
   needed.
3. In `eureka-infra`, set the variables `API_DIR` and `WEB_DIR` to the server checkouts.
4. Decide who can release. Anyone with write access to `eureka-infra` can run Deploy, so keep
   that list to the people allowed to release to Eureka. Required reviewers on the
   `eureka-prod` environment add an approval step, but GitHub offers them on private repos only
   with GitHub Enterprise.
5. Run Deploy once with the tag Eureka already runs. It should report "Already deployed".

Each step calls that repo's `deploy\deploy.ps1`, which skips a commit that is already deployed,
so re-running a partly failed deploy only rebuilds what changed. The API script warns when a
release adds sequelize migrations; it does not run them.

```yaml
name: Deploy

on:
  workflow_dispatch:
    inputs:
      ref:
        description: Release tag (vX.Y.Z) or commit to deploy
        required: true
      component:
        description: What to deploy
        type: choice
        options: [both, api, web]
        default: both

concurrency:
  group: eureka-deploy
  cancel-in-progress: false

jobs:
  deploy:
    runs-on: [self-hosted, eureka]
    environment: eureka-prod
    defaults:
      run:
        shell: powershell
    # Passed as data, never pasted into the script text
    env:
      REF: ${{ inputs.ref }}
    steps:
      - name: Check the ref
        run: if ($env:REF -notmatch '^(v\d+\.\d+\.\d+|[0-9a-f]{7,40})$') { throw "Not a release tag or commit: $env:REF" }
      - name: API
        if: inputs.component != 'web'
        working-directory: ${{ vars.API_DIR }}
        run: |
          try { .\deploy\deploy.ps1 -Ref $env:REF }
          finally { "- API: $(Get-Content deploy\state\history.log -Tail 1)" | Out-File -Append -Encoding utf8 $env:GITHUB_STEP_SUMMARY }
      - name: Web
        if: inputs.component != 'api'
        working-directory: ${{ vars.WEB_DIR }}
        run: |
          try { .\deploy\deploy.ps1 -Ref $env:REF }
          finally { "- Web: $(Get-Content deploy\state\history.log -Tail 1)" | Out-File -Append -Encoding utf8 $env:GITHUB_STEP_SUMMARY }
```
