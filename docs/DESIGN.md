# Design notes — dsh-plugin-health-inspector

These notes record the DSH facts the implementation relies on (verified against
DSH 0.3.0-rc.4 on 2026-12-19) and the reasoning behind its compatibility
stance.

## What DSH exposes about failed plugins

| Fact | Source |
| --- | --- |
| `pluginManager.listBundles()` returns `BundleInfo[]`. A bundle that cannot load is still listed with `enabled: true` (that field is only the saved selection) and an `error: ManagementError`. For a version refusal `error.code === 'incompatible-version'` and `error.incompatible[]` carries `{ name, version, runtimeVersion, requirements: { 'engines.dsh': ... } }`. Its `rows` are empty. | `@deepseek-ai/dsh-plugin-manager` `PluginManager.listBundles`; `@deepseek-ai/dsh-app-boot` `loadProfileDirectory` |
| `pluginManager.listPlugins()` returns `PluginInfo[]` = `PluginInventoryEntry` plus `patchId` or `readOnlyReason`. Each entry has `entryId`, `moduleName`, `enabled`, `fiberPhase: 'pending' \| 'loading' \| 'active' \| 'failed' \| 'unloading' \| null`, and `diagnostic` only for a failed Fiber. | `@deepseek-ai/dsh-host-plugin-inventory` `readPluginInventory`; `@deepseek-ai/dsh-plugin-manager` `listPlugins` |
| The same snapshot exists as the `pluginInventory/list` Remote, but that service is Remote-only and deliberately not a same-process Cordis service. Host plugins use `pluginManager` (or the Loader) instead. | `@deepseek-ai/dsh-host-plugin-inventory` README |
| A refused ordinary row is printed to stderr only: `dsh: disabling profile plugin ...`; a skipped bundle: `dsh: skipping profile bundle ...`. Both are produced before any plugin-owned logger exists, so there is no Event or Service to subscribe to. The state is read back from `listBundles` / `listPlugins`. | `@deepseek-ai/dsh-app-boot` `prepareProfileEntries`, `reportSkippedBundles` |
| On startup the launcher provides `ctx.appReady` (`AppReady.onReady(listener)`), committed only after `boot()` succeeds and the Host is active. `onReady` calls an already-registered listener immediately after commit. | `@deepseek-ai/dsh-cmdline`; `@deepseek-ai/dsh/profile-boot.ts` `createAppReady` |
| After plugin manager operations: event `plugin-manager/changed`; after profile patches are reconciled: `app-boot/config-reload`. | host `Event.listEvents` catalog |
| `ctx.loader.entries()` gives every Loader entry. `entry.disabled` is effective disabled state, `entry.fiber.state` is a numeric FiberState (0 pending, 1 loading, 2 active, 3 failed, 4 disposed, 5 unloading), and a failed Fiber's `await()` rejects with its error. | `@deepseek-ai/cordis-plugin-loader` `src/config/entry.ts`; `@deepseek-ai/dsh-host-plugin-inventory` phase map |
| Version admission: when `engines.dsh` exists it alone decides and prereleases participate in matching (semver `includePrerelease: true`); without it every `@deepseek-ai/dsh*` peer range must match; with neither declaration the plugin loads on any version. | `@deepseek-ai/dsh-app-boot` `evaluatePluginCompatibility`; dsh-doc `dsh-version.md` |

## Detection pipeline

1. `apply(ctx, config)` → `createHealthCheck` → `start()`.
2. `start()` registers the optional prompt section and `/plugin-health` command, then
   subscribes to `appReady.onReady` for the first check and to
   `plugin-manager/changed` + `app-boot/config-reload` for later checks.
   Without `appReady` it falls back to a one-second timer.
3. `collectHealth(ctx, config)` reads, separately and defensively:

   - `pluginManager.listBundles()` → bundle-level problems (`error`,
     `availability === 'missing'`);
   - `pluginManager.listPlugins()` → entry-level problems (`fiberPhase` other
     than `active` while `enabled === true`).

   If `listPlugins` is unavailable it maps `ctx.loader.entries()` to the same
   shape. If `listBundles` is unavailable it reads the profile manifest's
   `dsh.profile.bundles` and compares it with `profileContext.startedBundles`
   (a declared bundle not present there was skipped during startup).
4. `analyzePlugins` is a pure function: it applies `watch` (empty = every enabled
   item; match bundle package name, rowId, module name or entryId) and emits
   issue objects:

   - `incompatible-version` (bundle error)
   - `bundle-error`, `bundle-missing`
   - `entry-failed` (diagnostic included)
   - `entry-not-ready` (pending / loading / unloading)
   - `entry-not-running` (enabled, `fiberPhase: null`)
   - `unknown-target` (watch name matched nothing)

   Disabled items (`enabled: false`) are counted separately and never called
   failed.
5. `renderPromptText(report)` produces the `[plugin-health-check]` section only
   when there is an issue, an unavailable result, or `showHealthy` and
   `healthy`. `renderCommandText(report)` is the full `/plugin-health` output.
6. `writeLastReport` writes the JSON to
   `$DSH_HOME/plugin-data/plugin-health-check/last-report.json`.

## Why the checker survives DSH updates

- `engines.dsh` is `>=0.3.0-rc.4` (floor only). A caret range on a
  prerelease (`^0.3.0-rc.4`) only accepts 0.3.x; the DSH compatibility gate
  would then silently skip the checker on the next minor. With an open range
  DSH still admits the plugin and the runtime guards decide what to do.
- No `export const inject`: the plugin does not become pending when a service
  name disappears. `ctx.get()` is tried and `typeof` checked.
- Multiple independent sources and per-call try/catch: one broken API shape
  cannot stop the whole check. Unknown values are ignored.
- No `@deepseek-ai/*` runtime imports and no build step: only Node built-ins.
- The report distinguishes `unavailable` from healthy and says so in the
  prompt; a partial source failure adds `notes` and sets `status: degraded`.

### Limits

`fiberPhase === 'active'` proves the plugin mounted, not that every behaviour
it used to have still works. There is no general way to test that from the
outside. This checker is a *load health* check: the failures DSH knows about
and normally only prints to stderr, nothing deeper.
