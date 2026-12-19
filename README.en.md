# Plugin health check (dsh-plugin-health-inspector)

After DSH starts, check whether the watched plugins failed at load time and put *which plugin, what reason* into the system prompt. You can also run `/plugin-health` at any time to check again.

This covers failures DSH knows about but does not proactively surface:

- a bundle whose declared DSH version requirement rejects the running DSH version is skipped silently (`pluginManager.listBundles()` -> `error.code === 'incompatible-version'`; `incompatible[].requirements` carries the rejected `engines.dsh` range);
- an entry that fails to load or start (`pluginManager.listPlugins()` -> `fiberPhase === 'failed'`, with `diagnostic`);
- an enabled entry that is still `pending` / `loading` / `unloading` after startup, or has no live Fiber (`fiberPhase: null`).

## Install

**Plugin market**: DSH Desktop → **Plugins → Discover → Add index source**, add a catalogue source that lists this package (for example `https://cdn.dsh.so/market/index.json`), then search for `dsh-plugin-health-inspector` and install it.

**Command line**:

```bash
dsh plugin --profile desktop add dsh-plugin-health-inspector
```

The plugin is composed at startup: fully quit and relaunch DSH after installing; refreshing the page is not enough. For a local directory, use DSH **Plugins → Add plugin** and pick this directory, or point `plugin_manager`'s `install_bundle` at its absolute path.

## Usage

Works with no configuration. The first check runs after DSH commits a successful startup (`appReady`); further checks follow `plugin-manager/changed` and `app-boot/config-reload`.

1. While something is wrong, every model request's system prompt contains a `[plugin-health-check] ...` section listing the failed plugins and reasons, and telling the assistant to report them to the user.
2. Run `/plugin-health` in the composer to re-check immediately and get the full text report (checked, healthy and disabled counts included).
3. The latest report is written to `$DSH_HOME/plugin-data/plugin-health-check/last-report.json`.

When everything is healthy nothing is added to the prompt (unless `showHealthy` is true).

## Configuration

Override the row's whole `config` in the profile's `cordis.patch.yml`:

```yaml
- id: plugin-health-check
  config:
    watch:
      - dsh-global-composer-history
      - dsh-prompt-polish-newz-max
```

| Field | Default | Meaning |
| --- | --- | --- |
| `watch` | `[]` | Names to watch: bundle package name, rowId, module name or entryId. Empty means every enabled bundle and plugin entry. A watch name that matches nothing is reported as `unknown-target` so typos are visible. |
| `showHealthy` | `false` | Also add a one-line healthy summary to the system prompt. |
| `checkOnStartup` | `true` | Run the first check after a successful DSH startup. |
| `checkOnChange` | `true` | Re-check after plugin manager changes or profile composition reloads. |
| `prompt` | `true` | Put an unhealthy report in the system prompt. Set false to keep only `/plugin-health` and the report file. |

An entry with `enabled: false` is counted as disabled, not as a failure.

## How the checker avoids being broken by the next DSH release

1. **Open-ended `engines.dsh`.** It declares `>=0.3.0-rc.4` with no upper bound. DSH's compatibility preflight would skip a `^0.3.0-rc.4` plugin as soon as 0.4.0 ships — the checker would die of the disease it detects. The open range accepts future versions; real compatibility is handled at runtime by the points below.
2. **Optional services only.** It never declares `export const inject`. `pluginManager`, `systemPrompt`, `commands`, `appReady`, `profileContext` and `loader` are read through `ctx.get(...)`; a missing or renamed service degrades to a note, never to a failed `apply`.
3. **Several data paths, field-level guards.** Prefer `pluginManager.listBundles()` / `listPlugins()`; when the service or a method is missing or throws, fall back to `ctx.loader.entries()` (core Loader fiber state) and to the profile manifest plus `startedBundles` for "declared but not loaded" bundles. Every call has its own try/catch and accepts only arrays and known string fields. With no source at all the status is `unavailable` and the prompt says so — it never claims healthy.
4. **No DSH runtime imports.** Only Node built-ins; no build step and no `@deepseek-ai/*` module import that a new release could rename.

One limitation cannot be engineered away: if the loader cannot import this plugin at all, nobody is left to report it. That is why the plugin stays tiny, dependency-free and unbuilt.

## Known limits

- Load-time only: incompatible versions, load/start failures, never-ready entries. Silent behavioural regression after a successful load is not visible from fiber state.
- The report file is overwritten on each check; no history across restarts.
- Host half only — no UI button. Reports go through the system prompt, `/plugin-health`, and the JSON file.

## Files

| Path | Purpose |
| --- | --- |
| `index.js` | Host plugin: `apply`, detection, reporting, `/plugin-health` |
| `cordis.patch.yml` | bundle insert row (id: `plugin-health-check`) |
| `locale/*.json` | Plugin page title and description |
| `icon.svg` | Plugin icon |
| `test/health-check.test.mjs` | Detection, fallback, rendering and startup wiring tests |
| `docs/DESIGN.md` | Implementation notes and DSH facts (API names, fields) |

## Development

```bash
npm test
node --check index.js
```

Local install: DSH **Plugins → Add plugin** and choose this directory, or point `plugin_manager`'s `install_bundle` at this directory's absolute path.

## License

MIT
