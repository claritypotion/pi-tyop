# Releasing

Releases are published from GitHub Actions with npm trusted publishing.
No npm token is stored anywhere.

1. Bump `version` in `package.json` and update `CHANGELOG.md` in a PR, then merge it.
2. Tag the merge commit on `main` and push the tag:

   ```sh
   git tag vX.Y.Z
   git push origin vX.Y.Z
   ```

3. The `Release` workflow checks that the tag matches `package.json` and is on `main`,
   runs the checks, and stages the version on npm.
4. Approve the staged version with 2FA, on npmjs.com (Staged Packages) or with:

   ```sh
   npm stage list pi-tyop
   npm stage approve <id>
   ```

The workflow can only stage. Nothing reaches users until a maintainer approves it.
