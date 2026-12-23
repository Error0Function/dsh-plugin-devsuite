# DevSuite Development and Maintenance

## Run the test suite

Use the Node version from [.node-version](../.node-version) and the pnpm version from [`package.json`](../package.json). Run these commands in this repository. See the [usage guide](usage.md) for plugin integration and test cases.

```sh
node -v
pnpm --version
pnpm install --frozen-lockfile
pnpm test
```

## Inspect the package archive

The [repository CI workflow](../.github/workflows/ci.yml) packs once on Linux x64. All four check jobs use that same archive. Linux x64 tests Node 24.22.3 and 26.13.1; Windows x64 and macOS ARM64 test Node 26.13.1.

From the repository root, pack into an empty `dist/` directory and inspect the file list:

```sh
pnpm pack --out dist/kit.tgz
tar -tzf dist/kit.tgz
```

The package contains its manifest, MIT [license](../LICENSE), source, type declarations, and examples. pnpm removes `packageManager` from the packed manifest. The documentation stays in Git and is not included in the npm package.

The pack job runs the release command with `--dry-run --offline --json`. Keep the `./` in `npm publish ./dist/kit.tgz`: npm can interpret `dist/kit.tgz` as a GitHub repository. The [archive verification script](../scripts/artifact.mjs) checks the preview’s package ID and SHA-512 integrity against the tarball before `record` saves the commit, run ID, tag, and digest.

Its `verify` command checks the archive against `EXPECTED_SHA256`, imports the public entry points from outside the checkout, and runs the CLI. To verify the type declarations, set `TSC_PATH` to the TypeScript 6.0.3 `bin/tsc`.

## Publish a stable version

The [DevSuite release workflow](../.github/workflows/release.yml) publishes this library. For a plugin, use the [plugin release workflow](../examples/release.yml) instead.

Before pushing a stable tag, configure the GitHub `release` environment for version tags only. In npm, authorize `Error0Function/dsh-plugin-devsuite`, workflow `release.yml`, environment `release` for direct trusted publishing. Do not store an npm write token.

A push to `main` only builds and tests the package. To release, push a stable tag matching the package version exactly (for example, `0.1.0`, without a `v` prefix). After tag CI succeeds, the default branch [checks the candidate](../scripts/delivery.mjs) and all five jobs, then dispatches the release workflow on that tag. The workflow publishes the original archive to npm via OIDC, checks provenance and signatures, then uploads the same archive and checksum to GitHub Releases and verifies both downloads.

To resume an interrupted release, select the **original tag** in the release workflow. Use its successful CI run ID as `candidate_run` and the SHA-256 of its `kit.tgz` as `digest`. Matching uploads are skipped. Stop on a mismatch; do not move a tag, rebuild the package, or overwrite an asset.
