# Artifact runner

This public repository runs the scheduled crawl and build for the private `moooohung/tidepool` repository. It publishes the `site` and `avatar-library` releases without authentication.

The workflows check out `moooohung/tidepool` at `main` with a read-only deploy key. The report job loads a write key only in its final push step. That step uses the `snapshot-push` environment, restricted to `main`. No application source is stored here. Runner logs are public. The private repository keeps the source-neutral guard and test suites.

GitHub disables public scheduled workflows after 60 days without repository activity. The monthly keepalive makes an empty commit on `main`, which records activity and prevents that timeout. See [Events that trigger workflows](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows).

Required Actions secrets:

- `PRIVATE_REPO_READ_KEY`
- `PRIVATE_REPO_WRITE_KEY` in the `snapshot-push` environment
- `MEKI_ACTIONS_AGE_IDENTITY`
- `MEKI_PRIVATE_KEY`
- `MEKI_SUB_MASTERS`
- `SOURCE_BASE_URL`
- `SOURCE_REGISTRY_URL`
- `SITE_ORIGIN`

The deploy key needs write access so daily snapshot commits can return to the private repository. Releases use this repository's `GITHUB_TOKEN`.

See `docs/runner-split.md` in the private repository for the cutover and rollback procedure.
