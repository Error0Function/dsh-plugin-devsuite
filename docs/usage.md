# DevSuite Plugin Setup and Usage

The package and CLI are both named `dsh-plugin-devsuite`. Run the commands below in your plugin project. To test DevSuite itself, see the [maintenance guide](maintenance.md).

Test DSH plugins from an archive or a Git repository. DevSuite installs the plugin in a temporary DSH home, checks the configuration exported by DSH, and then runs your probes against the installed entry points. Your project defines the expected behavior.

For example, a tool that counts characters can load correctly yet return the wrong count for emoji. [Tool cases](../examples/simple/cases.mjs) compare tool output with expected values through the Host's own tool execution path.

## Installation and version pinning

Use Node `^24.22.3 || >=26.13.1` and pin pnpm in `packageManager`. When using the example workflows, also record the Node version in `.node-version` at the project root. Pin all `@deepseek-ai/dsh*` development dependencies to the same exact version. Set `test:code` to run the source tests; when the plugin needs a build, use `prepack`.

Place the DevSuite archive at `vendor/kit.tgz` and write its lowercase SHA-256 into the adjacent `vendor/kit.tgz.sha256` file (other archive names use `<archive>.sha256`). Add it as a development dependency:

```sh
pnpm add -D ./vendor/kit.tgz
```

The project launcher `scripts/kit.mjs` verifies and extracts the archive specified by `file:`. Once that version is published to npm, you can also install it directly and pin the version:

```sh
pnpm add -D --save-exact dsh-plugin-devsuite@0.1.0
```

When you use an exact version, the launcher prefers an installed package whose version matches. Jobs that skip dependency installation still need `vendor/kit.tgz` and its digest file. The launcher verifies the digest, checks the archive version against any exact pin, and imports only entry points declared as string exports. `DSH_KIT_ARCHIVE` and `DSH_KIT_SHA256` override the default archive path and digest. Version ranges, tags, and version mismatches all fail. Keep the archive, digest, and lockfile together in Git; exclude them from the published plugin.

## Testing a tool

Copy [cases.mjs](../examples/simple/cases.mjs) to `tests/native/cases.mjs`. Set `tool` to the registered tool name; each case provides `input` and the exact JSON result in `expected`. Add `rendered` to check a single text block. The Host executes calls through `ctx.tools.execute()`. A rejected call, invalid output, or a rendering error fails the case even if you omit `rendered`. This does not test whether the model will choose the tool. When the tool needs a live session or other services, use a custom probe.

```js
// tests/native/cases.mjs
export default {
  tool: 'text_digest',
  cases: {
    unicode: {
      input: { text: 'Café lights 💡 — on at 6.' },
      expected: { codePoints: 24, sha256: 'caaefde65a07c418c9292fd37f20ee20494bdcbe12f8ec878ca0a7e2ee12da56' },
    },
  },
}
```

For local use, set `test` to `dsh-plugin-devsuite local` and run `pnpm test`, or call the CLI directly. `recheck` verifies the given digest before installing the plugin and never rebuilds:

```sh
pnpm test
pnpm exec dsh-plugin-devsuite recheck --tgz dist/<plugin>.tgz --sha256 <recorded-digest> --version 0.3.0-rc.3
```

## Adding project files

| File in DevSuite | Copy to | Purpose |
| --- | --- | --- |
| [examples/kit.mjs](../examples/kit.mjs) | `scripts/kit.mjs` | Loads the verified DevSuite with or without `node_modules` |
| [examples/simple/ci.mjs](../examples/simple/ci.mjs) or [examples/ci.mjs](../examples/ci.mjs) | `scripts/ci.mjs` | Project policy; the full version adds `suite` and `watch` settings |
| [examples/simple/ci.yml](../examples/simple/ci.yml) or [examples/ci.yml](../examples/ci.yml) | `.github/workflows/ci.yml` | Packs once, shares the archive, runs matrix checks, and provides the required summary |
| [examples/simple/cases.mjs](../examples/simple/cases.mjs) | `tests/native/cases.mjs` | Built-in single-tool cases |
| [examples/native-probe.mjs](../examples/native-probe.mjs) | `tests/native/probe.mjs` | Custom native probe |
| [examples/installed-page.mjs](../examples/installed-page.mjs) | Use in `tests/web/probe.mjs` | Tests the installed plugin in the Web UI with `withInstalledWeb` |
| [examples/model.mjs](../examples/model.mjs) | Run from the package or copy | Two-request adapter example |
| [examples/release.yml](../examples/release.yml) | `.github/workflows/release.yml` | Publishes to npm and GitHub Releases after tag CI passes, then verifies both downloads |
| [examples/dsh-watch.yml](../examples/dsh-watch.yml) | `.github/workflows/dsh-watch.yml` | DSH version watch |

The examples are included in the package; after installation you can copy them from `node_modules/dsh-plugin-devsuite/examples/`. Place `kit.mjs` and `ci.mjs` side by side in `scripts/`; the CI YAML must match the `ci.mjs` you use. Examples under `examples/` have no effect until copied to the corresponding location in the project.

`local` packs once and runs source checks, native probes, and optional Web probes in parallel against the development target. `test` builds first when a `build` script exists, then runs only source checks. `compat` covers the selected DSH versions with the same temporary archive. `recheck` verifies the given digest before installing and never rebuilds the plugin; `recheck-web` does the same for the Web probe. For a retained candidate, run `pack`, `verify`, and `consume` in that order in the same checkout. `source` tests the Git installation on its own.

`project.suite.checks` in `scripts/ci.mjs` determines the source scripts; each script runs in its own temporary home. By default, at most two native probes and one Web probe run concurrently; adjust this with `suite.nativeConcurrency` and `suite.webConcurrency`. Put builds in `build` and `prepack`, not in these scripts.

By default, only one DSH version is selected and no Web tests run. Setting `dsh.ci.dshRange` to `true` includes every published version between the minimum `engines.dsh` version (`>=` plus an exact version) and the development target. Setting `dsh.ci.web` to `true` adds a separate browser check for each selected version. `dsh.ci` accepts only these two boolean keys.

Native probes run on six hosted runners for a single version or for each endpoint of a range. Intermediate versions run on Linux x64 and Windows x64. Web checks run on Linux x64. The simple example does not allow Web or a DSH version range; use the full example for these scenarios.

## Native and Web evidence

A custom project can use [native-probe.mjs](../examples/native-probe.mjs) as `tests/native/probe.mjs`. Export `expectedCases` and write the observed values to `DSH_NATIVE_PROBE_REPORT`. Each project uses only one native probe format: either `tests/native/probe.mjs` or `tests/native/cases.mjs`. `tests/native/patch.mjs` can add patch lines through `insert` or `patches(bin)`.

For project-specific reports, export `assertEvidence(report, context)` from `tests/native/patch.mjs` or `tests/web/probe.mjs`. Both report types require `ok: true`, `actualCliVersion`, and `runtimeLoad.ok: true`; native reports also require `functional.ok: true`. DevSuite checks the native configuration export itself. A Web report must specify the enabled entry points and `profile` in `configurationExport`, and provide `requestedCases` consistent with the hook's `requiredCases` and passing `cases`. Declare optional named subsets in `scopes` for use with `recheck-web --cases <name>`; only the full scope counts as CI evidence. The check fails if the observed behavior differs from the expected result, even if the report claims success.

Set `dsh.ci.web` to `true` and add `tests/web/probe.mjs` exporting `probe(context)` and an optional `prepare(context)`. Use `expectedCases` for simple comparisons; use `requiredCases` and `assertEvidence` for project-specific reports. Hooks receive the isolated `env`, `scratch`, `archive`, `dshCliBin`, `manifest`, target `version`, `run`, `read`, and `log`; `probe` also receives `packed`, `identity`, and `cases`.

A simple Web report requires `configurationExport.profile: "web"`, an `entryName` matching the package root or a real subpath, `enabled: true`, and a positive integer `entryCount`. If `version` is provided, it must match `actualCliVersion` and the target. To check a report directly, pass `{ packageName, expectedVersion, expectedCases }` to `assertWebProbeEvidence` from `dsh-plugin-devsuite/web`.

## Testing model interactions

Scripted replay uses the `@deepseek-ai/dsh-llm-replay` bundled with the target version. When replies depend on live requests or tool results, run `node examples/model.mjs <absolute path to the DSH CLI entry>` inside the package. This [two-request example](../examples/model.mjs) tests the adapter with synthetic messages and does not involve installed tools.

`scriptedModel` from `dsh-plugin-devsuite/host` extends the official `LlmAdapter` you pass in. Inside a CLI probe, omit the class parameter to resolve it from the running Host. `observe(request)` records every request, including auxiliary calls and intermediate steps. `reply(request)` returns text, a composite of `reasoning`, `text`, and `toolCall`, or a `failure`; `auxiliaryReply` handles titles and other non-conversation requests. Async handlers can use `request.signal`. `requestEnvelope(request, extractTextContent)` returns a stable `type`, the actual `sessionId`, `purpose`, and ordered user prompts; when running outside the CLI, pass the official extractor. `messageText(message, extractTextContent)` likewise accepts the consumer's own official extractor; the single-argument form resolves it from the running CLI.

To call a handle saved before a hot reload, invoke that definition directly with `callTool(definition, agent, input, { signal })`. It does not test Host policy, rendering, or deferred context. Use the official tool test package for pipeline tests and native probes for installation verification.

## Testing installed Web pages

The [installed page example](../examples/installed-page.mjs) checks that the plugin card is still present after a Host restart. It does not prove the plugin works. In your own probe, call `openPluginSettings(page, name)`, change a setting, and check its effect on the next operation.

In the project that runs the probe, install `@deepseek-ai/dsh-loader-smoke` and its same-version dependencies as development dependencies matching your target version. `installedProfile({ bin, cwd, env })` uses the consumer's official loader-smoke driver and does not bundle DSH; it provides `profile.add`, `config`, `observe`, and `remove` in the same home directory. `observe` requires a Host fixture that exits on its own and prints one line of prefixed JSON.

A live-session probe passes `bin`, `cwd`, `env`, `archive`, `name`, `chromium`, `patchFile`, and `traceFile` to `withInstalledWeb(options, async web => { ... })`. It verifies the exported configuration, opens an isolated workspace, checks for browser errors, and closes the Host and browser. A `browser` you pass in remains owned by the caller. `web.restart()` reuses the home directory and opens a new page, requiring the same `DSH_HOME` and `DSH_AGENTS_HOME`; pass `patchFile` and `env` to `restart` to change the overlay. `checkConfig(dump, file)` replaces the default enabled check, which is useful when the plugin is deliberately disabled. Pass `connect: false` when you only need to check the page.

In the observer module, use `observeWeb(ctx, traceFile, searchProvider)` to record state and obtain a JSONL writer function. Each main model request is recorded with `type: "llm-request"`, `sessionId`, `purpose: null`, and ordered `userPrompts` (actual user input only). `await web.newSession(preset)` selects the mode. `await web.turn(text)` returns the visible session ID, its main `requests`, and all new `events` once the session is idle. Use `settled` to wait for additional events, such as a child session ending; use `interruptAt` instead of the idle wait to stop mid-turn. Assert actual calls and effects separately.

The project needs Playwright Chromium installed; `assertChromiumAvailable` and `launchChromium` report missing executables or system libraries. `web-operations` does not import Playwright. `saveWebFailure` from `dsh-plugin-devsuite/web-failure` writes local diagnostics only outside CI and only when a directory and a sanitization function are provided; the screenshot mask covers editable input fields and cannot mask arbitrary pixels.

## Automated version watch and releases

The simple and full project CI workflows both pack once and share the archive across jobs. In a public plugin repository, the [release workflow](../examples/release.yml) starts after tag CI succeeds. It checks the original run and existing assets, skips uploads when the downloaded bytes match, and stops on conflicts. It verifies both npm and GitHub Releases after publishing. A partial release can continue on the same tag using the original CI run ID.

A single-tool project with only one DSH development dependency can use the [version watch](../examples/dsh-watch.yml). It runs hourly and calls `node scripts/ci.mjs watch` to test a source rebuild against the selected DSH versions. Release tags also check the original npm archive against the registry's SHA-512 integrity and run the same cases. Set `DSH_WATCH_ENABLED=true` to enable the scheduled check; manual triggers run on demand.

A custom project sets `project.watch.baselinePackage` and `project.watch.checks` in [ci.mjs](../examples/ci.mjs). DevSuite verifies the Host, changes all DSH development dependencies to the target version in a Git copy, and runs these scripts before packing. Adding `drift` runs a separate TAP script, and `hostFiles` can provide versioned Host fixtures (`packageName`, `path`, `variable`). Each selected version runs again on Linux and Windows. The main branch checks source only; tags require both the source and that exact published version to pass.

## API and limitations

The package has no runtime dependencies. Import only from these public subpaths:

- `dsh-plugin-devsuite/commands`: process and CLI helpers such as `run`, `read`, `fetchDsh`, `cliEntry`
- `/versions`: DSH version selection and validation (`resolveDshSelection`, `resolveDshVersionRange`, `validateVersionInventory`, `readCiOptions`)
- `/inventory`: queries the registry for published versions and validates version ranges
- `/checks`: archive and evidence checks such as `verifyArchive`, `probeArchive`, `expectedCiJobs`, `hostedPlatforms`, `assertNativeProbeEvidence`, `assertProbeEvidence`, and `assertNativeConfigExport`
- `/ci`: `runCiTask` orchestration
- `/web`: `assertWebProbeEvidence`, `assertCaseScope`, and `formatWebConsumeSummary`
- `/host`: `scriptedModel`, `requestEnvelope`, `messageText`, `callTool`, and `observeWeb`
- `/profile`: `installedProfile` and `webOverlay`
- `/web-operations`: process and page helpers for testing installed plugins in the Web UI, including `withInstalledWeb`, `startWebServer`, `sendTurn`, `openPluginSettings`, and `createTraceReader`; does not import Playwright
- `/web-failure`: `saveWebFailure`
- `/release`: release checks and verification such as `inspectRelease`, `verifyNpm`, `verifyRelease`, `releaseCheck`, and `dispatchRelease`
- `/suite`: `runSuite`
- `/watch-plan` and `/watch`: `watchPlan` together with `createWatch`

`/host`, `/web`, `/web-operations`, and `/ci` provide type declarations; the remaining subpaths are JavaScript only. The declarations cover the supported authoring patterns and do not include every overload of DSH or Playwright.

Note the following limitations:

- By default, DevSuite tests only the DSH version pinned by the project. The reference targets are `0.3.0-rc.1` through `0.3.0-rc.3`; later versions are not guaranteed.
- The `engines.dsh` range mode accepts only `>=<exact version>`.
