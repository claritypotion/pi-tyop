# Releasing

Releases are published from GitHub Actions with npm trusted publishing.
No npm token is stored anywhere.

1. Bump `version` in `package.json` and update `CHANGELOG.md` in a PR, then merge it.
2. Tag the merged commit on `main` and push the tag:

   ```sh
   git switch main && git pull --ff-only
   git tag vX.Y.Z
   git push origin vX.Y.Z
   ```

3. The `Release` workflow checks that the tag matches `package.json` and is on `main`,
   runs the checks, packs the tarball, smoke-tests it, and stages that same tarball on npm.
4. Approve the staged version with 2FA, on npmjs.com (Staged Packages) or, after
   `npm login`, with:

   ```sh
   npm stage list pi-tyop
   npm stage approve <id>
   ```

The workflow can only stage. Nothing reaches users until a maintainer approves it.

Release tags cannot be moved or deleted. If the workflow fails for a flaky reason,
re-run the job. If the tag or the release itself is wrong, fix it on `main` and
release the next patch version.
