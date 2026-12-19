# 插件失效检查（dsh-plugin-health-inspector）

DSH 启动完成后，自动检查受监视的插件是否在加载阶段失效，并把「哪个插件、什么原因」写进系统提示；也可以随时输入 `/plugin-health` 主动复查。

这里说的失效，是 DSH 已经知道却不会主动提醒你的那几种：

- 插件包声明的 DSH 版本要求拒绝了当前版本，整个 bundle 被静默跳过（`pluginManager.listBundles()` 的 `error.code === 'incompatible-version'`，`incompatible[].requirements` 会给出被拒绝的 `engines.dsh` 范围）；
- 插件条目加载或启动时失败（`pluginManager.listPlugins()` 的 `fiberPhase === 'failed'`，`diagnostic` 带上原因）；
- 条目已启用，但启动结束时仍是 `pending` / `loading` / `unloading`，或根本没有运行中的 Fiber（`fiberPhase: null`）。

## 安装

**插件市场**：DSH Desktop →「插件 → 发现 → 添加索引源」，填入收录本包的目录源（如 `https://cdn.dsh.so/market/index.json`），搜索 `dsh-plugin-health-inspector` 安装。

**命令行**：

```bash
dsh plugin --profile desktop add dsh-plugin-health-inspector
```

插件在启动时组合，安装后需**完整退出 DSH 再启动**，刷新页面不生效。本地目录安装可在 DSH「插件 → 添加插件」选择本目录，或让 `plugin_manager` 的 `install_bundle` 指向本目录的绝对路径。

## 使用

装好即生效，无需配置。DSH 成功启动（`appReady`）后跑第一次检查，并在 `plugin-manager/changed`、`app-boot/config-reload` 之后再查。

1. 有失效项时，每次模型请求的系统提示会多一段 `[plugin-health-check] ...`，直接列出失效插件和原因，并提示助手告诉用户。
2. 在输入框运行 `/plugin-health`，立即重新检查并显示完整报告（包括正常、已停用和已检查的数量）。
3. 最近一次报告写在 `$DSH_HOME/plugin-data/plugin-health-check/last-report.json`。

没有失效时不写系统提示（除非把 `showHealthy` 设为 `true`），不打扰正常对话。

## 配置

在 profile 的 `cordis.patch.yml` 里按行 id 覆盖 `config`（会替换整段 config）：

```yaml
- id: plugin-health-check
  config:
    watch:
      - dsh-global-composer-history
      - dsh-prompt-polish-newz-max
```

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `watch` | `[]` | 要检查的名字，可写 bundle 包名、行 id（rowId）、模块名或 entryId。空数组 = 检查所有已启用的插件包和插件条目。写错的 `watch` 项会以 `unknown-target` 报告，方便发现拼写错误。 |
| `showHealthy` | `false` | 全部正常时也在系统提示里说一句。 |
| `checkOnStartup` | `true` | DSH 成功启动后自动跑第一次检查。 |
| `checkOnChange` | `true` | 插件管理操作（`plugin-manager/changed`）或配置重载（`app-boot/config-reload`）后再查。 |
| `prompt` | `true` | 把失效报告写进系统提示。设为 `false` 只保留 `/plugin-health` 和报告文件。 |

已停用（`enabled: false`）的条目不当作「失效」，只计入已停用数量。如果某个 `watch` 名字匹配不到任何已安装插件包或插件条目，报告会明确给出 `unknown-target`。

## 它自己怎么避免「新版本把它也搞失效」

一个自检测插件最容易死在它要检测的那种问题上，所以这里专门做了四件事：

1. **版本门槛只设下限。** `engines.dsh` 写的是 `>=0.3.0-rc.4`，没有上界。DSH 的兼容性预检会用 `engines.dsh` 拒绝它不接受的版本；写成 `^0.3.0-rc.4` 的话，下一个 0.4.0 一发布，检查器会和别的插件一起被静默跳过。开区间的代价是未来版本的真实不兼容只能在运行期发现，所以还有下面三条。
2. **只通过 `ctx.get(...)` 读可选服务，不写 `export const inject`。** `pluginManager`、`systemPrompt`、`commands`、`appReady`、`profileContext`、`loader` 少一个或改了名，插件照样加载；对应能力缺席或抛错只会变成一条 `notes` 诊断，不会让 `apply` 失败。
3. **读数据有多条路，逐字段容错。** 首选 `pluginManager.listBundles()` / `listPlugins()`；没有这个服务或调用抛错时，回退到 `ctx.loader.entries()`（核心 Loader 的 fiber 状态）；bundle 列表还能从 profile 的 `package.json` 和 `startedBundles` 推断「声明了但没有加载」。每次调用单独 try/catch，只接收数组和已知的字符串字段；什么数据源都没有时状态是 `unavailable`，提示里明确说「这不代表插件正常」，而不是假报健康。
4. **零 DSH 运行时依赖。** 只有 Node 内建模块（`node:fs`、`node:fs/promises`、`node:os`、`node:path`），不需要构建，也没有可被新版本改掉的 `@deepseek-ai/*` 导入；配置也只手写普通对象读取，不依赖 schema 库的 API。

还有一个绕不过去的边界：如果 DSH 的加载器在导入这个插件之前就挂了，或它自己的入口文件不在了，检查器当然没法报告自己。所以它保持极小、无依赖、无构建。

## 已知限制

- 只判断**加载阶段**的健康：版本被拒、加载/启动失败、未就绪。插件加载成功但行为悄悄退化（挂的 hook 不再被调用等）无法从 fiber 状态判断。
- `watch: []` 会检查所有已启用项，输出里只列失效项；`/plugin-health` 会给出已检查总数。
- 报告文件每次检查覆盖上一次，不保留历史；没有跨重启的累计趋势。
- 只有 Host 半，没有界面按钮；报告走系统提示、`/plugin-health` 和 JSON 文件。

## 文件

| 路径 | 作用 |
| --- | --- |
| `index.js` | Host 插件：`apply`、检测、报告、`/plugin-health` |
| `cordis.patch.yml` | bundle 插入行（id: `plugin-health-check`） |
| `locale/*.json` | 插件页标题与描述 |
| `icon.svg` | 插件图标 |
| `test/health-check.test.mjs` | 检测、降级、渲染与启动接线测试 |
| `docs/DESIGN.md` | 实现说明和 DSH 事实（API 名称、字段） |

## 开发

```bash
npm test
node --check index.js
```

本地安装：DSH「插件 → 添加插件」选择本目录，或让 `plugin_manager` 的 `install_bundle` 指向本目录绝对路径。

## 许可证

MIT
