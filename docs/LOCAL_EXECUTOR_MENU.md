# 本地补丁维护指南：执行器两级菜单（Execulator Two-Level Menu）

> 本文记录 **仅存在于本机** 的「执行器模型 / 思考深度两级菜单」补丁的分支结构、升级回注流程与冲突排查要点。
> 该补丁尚未提交上游。曾经的 PR [#282](https://github.com/RMvdesi/obsidian-prism/pull/282)（双图标与 `Orchestrator` 行空隙修复）已由上游在 `v1.0.9-beta.4` 从架构根因原生解决并关闭，本地对应的 `dca7fc7` 已移除。
> 维护分支：`local/executor-menu`。

---

## 1. 分支与提交结构

`local/executor-menu` 已变基到 `v1.1.0-beta.1`（`7a8f205`），在其之上叠加以下本地提交：

| 提交 | 类型 | 范围 | 说明 |
| --- | --- | --- | --- |
| 首个本地提交 | `feat(effort-slider)` | `vendor/effort-slider/upstream-client.js` | 执行器两级菜单（L2 模型家族 / L3 思考深度）+ 本文档 |
| 末个本地提交 | `fix(effort-slider)` | `vendor/effort-slider/upstream-client.js` | 二级子菜单离开后残留的兜底收起 |
| 外置菜单提交 | `feat(context-menu)` | `context-menu-btw.js`、`src/channels/builders-runtime.cjs`、`context-menu-custom.example.json`、`test/local-context-menu-custom.test.mjs` | 外置 JSON 驱动的自定义右键菜单项与二级子菜单 |

> **`v1.1.0-beta.1` 迁移要点（当前基线）**
>
> - 上游将 Ch16 重构为「四区 16px 菜单 + 原生 `submenu` / `openSub` / `closeSub` / 键盘 `ArrowRight`/`ArrowLeft`」并拆出 `vendor/context-menu/*`，因此外置自定义菜单不再自带二级菜单实现，而是直接生成原生 `submenu` 行，跟随上游的定位、翻转与动画。
> - 自定义项归一化（`normCmdStr` / `normCustomNode` / `setCustomItems`）全部位于 `context-menu-btw.js` 控制器内部，非法 id、与内置项（`copy`/`btw`/`compact`/`learn`/`grill-me`/`plan`）冲突的 id 会被丢弃。
> - `mkSvg` 额外支持裸 16×16 SVG path 图标（外置配置里的 `icon` 可为路径字符串），未提供时回退到上游图标表。
> - `triggerSlashCommand(cmd, selTxt, opts)` 第三参支持 `{ args, passSelection }`，用于 `pro-review pro` 这类参数后缀档位。
> - 回归测试独立在 `test/local-context-menu-custom.test.mjs`（3 组用例），**不改上游** `test/v107-context-menu-btw.test.mjs`，避免后续升级冲突。
>
> 变更命令：`git checkout -B local/executor-menu origin/main` 后 `git cherry-pick <执行器提交> <兜底提交>`；`SLIDER_CSS` 冲突用「执行器 CSS 前缀 + 上游新版滑块 CSS」拼接（见 `scratch/merge-css-v11.cjs` 思路）。

`v1.0.9-beta.4` 已退役旧版 `.ag-cs-model-glyph` / `BRAND_PATHS` 图标注入（统一切到宿主 `[data-testid="model-selector-icon"]`），因此本地不再需要 `model-glyph-crystal.js` 与 `style.css` 的行图标补丁，`dca7fc7` 已从分支移除。

> 历史变基命令示例：`git rebase --onto v1.0.9-beta.4 dca7fc7 local/executor-menu`。上游每次重构 `upstream-client.js`（`SLIDER_CSS` 扩容、变量声明拆分、`scan()` 尾部钩子）时，冲突通常落在 `SLIDER_CSS`、模块级变量声明与 `scan()` 尾部三处。

---

## 2. 上游发布新版后的升级与回注流程

```powershell
cd "D:\AI WorkSpace\Gemini\obsidian-prism"
git fetch origin --tags
git checkout local/executor-menu
git rebase origin/main            # 或 git rebase v1.0.9 之类的目标 tag
node tools/install-plugin.cjs --install
```

关键点：

- `node tools/install-plugin.cjs --install` 会把仓库文件同步到 `C:\Users\zhuzh\.gemini\config\plugins\obsidian-prism`，通过 CDP 热注入生效，**无需重启 Antigravity**。
- 安装器会自动保留用户配置 `config.json`（返回 `preservedConfig: true`）。
- 升级后建议跑一次定向验证：

```powershell
node --test test/bundle.test.mjs test/css-compositor-zero-has.test.mjs test/model-selector-resilience.test.mjs
```

期望 `fail 0`。

---

## 3. 冲突排查要点

`rebase` 的冲突几乎只会出现在以下位置，按顺序处理：

1. **`vendor/effort-slider/upstream-client.js` 的 `SLIDER_CSS` 字符串开头**
   - `.ces-ag-exec-*` 全部样式必须写在 `SLIDER_CSS` 字符串的**最前面（顶层作用域）**。
   - 如果追加到字符串末尾，会落入上游已有的嵌套块（`html[data-ag-cs-style]:is(...)`），被解析成后代选择器而**整体失效**（表现为缩进不生效、浮层无毛玻璃）。
2. **`scan()` 末尾的 `_syncExecPicker(panel, ctx)` 调用点**，以及 `if (!panel)` 分支中的 `_unmntExecWrap()`。
3. **`_bindPnl` 的 `rKeep` 豁免列表**：需要保留 `.ces-ag-exec-wrap`、`.ces-ag-exec-flyout`。
4. **`_unmntSec()`**：需要调用 `_unmntExecWrap()` 以在面板关闭时清理浮层。

红线（与上游门禁一致）：

- `SLIDER_CSS` 中禁止 `:has()`，禁止 `*` 通配符（`test/css-compositor-zero-has.test.mjs` 会失败）。
- 新增 CSS 只能在 `SLIDER_CSS` 字符串开头追加，不要改动 Channel 1 相关文件。
- 不要在 `test/gates/*` 中放宽任何阈值或加白名单。

---

## 4. 升级时的注意事项

- **不要使用插件内置的「一键更新」**。它会直接覆盖 `C:\Users\zhuzh\.gemini\config\plugins\obsidian-prism` 中的文件，从而冲掉本地补丁。
- 如果补丁被覆盖：回到仓库执行 `node tools/install-plugin.cjs --install` 即可重新注入（`config.json` 会自动保留）。
- 如果本地仓库也被覆盖（例如 `git checkout .`）：执行 `git checkout local/executor-menu` 恢复。
- 备份补丁（可选，便于无分支场景）：

```powershell
git diff v1.0.9-beta.4 -- vendor/effort-slider/upstream-client.js > "D:\AI WorkSpace\Gemini\executor-menu.patch"
# 恢复：
git apply --3way "D:\AI WorkSpace\Gemini\executor-menu.patch"
```

---

## 5. 关键实现索引

| 项目 | 位置 / 值 |
| --- | --- |
| 宿主偏好键 | `orchestratorExecutorModel`（通过 React context store 的 `getPrefValue` / `setPrefValue` 读写，值即模型 `value` 数字） |
| 执行器条与浮层样式 | `vendor/effort-slider/upstream-client.js` 中 `SLIDER_CSS` 的 `.ces-ag-exec-wrap`、`.ces-ag-exec-bar`、`.ces-ag-exec-flyout`、`.ces-ag-exec-opt` |
| L2 / L3 浮层挂载 | `document.body` + `position: fixed`，规避 `[data-testid="model-selector-panel"]` 的 `overflow: hidden` 裁切 |
| 主题 token | `--ag-cs-menu-bg`、`--ag-cs-menu-sheen`、`--ag-cs-menu-bd`、`--ag-cs-accent`；浅色走 `--ag-cs-menu-bg-l` 与独立渐变/描边/阴影 |
| 性能降级 | `html[data-ag-cs-style]:is([data-ag-cs-perf-mode='performance'],[data-ag-cs-motion='off'])` 下移除 `backdrop-filter` |
| 交互形态 | 挂在 `Orchestrator` 行正下方、左侧缩进 22px；悬停/点击向右弹出；选中后浮层收起但外层模型面板保持打开 |

---

## 6. 上游 PR 状态

- PR #282：`fix(model-glyph): skip duplicate row glyphs when host icon exists and collapse empty icon placeholder gap`
- 状态：**CLOSED（未合入）** —— 维护者 `RMvdesi` 说明 `v1.0.9-beta.4` 适配 Antigravity `v2.38.0` 官方彩色模型图标时已彻底退役旧的 `.ag-cs-model-glyph` 注入，重复图标与占位对齐问题从架构根源消除，因此致谢关闭。
- 结论：本地 `model-glyph-crystal.js` / `style.css` 的图标补丁不再需要，已从 `local/executor-menu` 移除。
- 执行器菜单如需上游化，应按 AI 政策先开 Issue / RFC 对齐通道与范围。

---

## 7. 外置右键菜单扩展（`context-menu-custom.json`）

本地新增 `feat(context-menu)`：右键菜单支持由**外置 JSON** 驱动自定义项。文件不存在时默认不加载任何自定义项，行为与上游 100% 一致。

### 7.1 配置位置与格式

- 运行时读取（插件目录）：`C:\Users\zhuzh\.gemini\config\plugins\obsidian-prism\context-menu-custom.json`
- 仓库模板：`context-menu-custom.example.json`
- 支持直接数组 `[...]` 或 `{ "items": [...] }`；解析失败、缺文件均安全回落到「无自定义项」

```json
{
  "items": [
    {
      "id": "claude-review",
      "command": "/claude-review",
      "label": "Claude 评审",
      "labels": { "zh-CN": "Claude 评审", "zh-TW": "Claude 評審", "en": "Claude review" },
      "icon": "M8 1.8l4.6 2v4.1c0 2.9-2 5.2-4.6 6.1-2.6-.9-4.6-3.2-4.6-6.1V3.8zM5.9 8.1l1.7 1.7 3-3.2",
      "selectionOnly": false,
      "passSelection": true
    }
  ]
}
```

`items` 支持多项，运行时按数组顺序依次渲染。本机已配置两项：

| id | 命令 | 用途 |
| --- | --- | --- |
| `claude-review` | `/claude-review` | 走本机 Claude（PAL `clink`）做跨模型评审 |
| `pro-review` | `/pro-review` | 走 Antigravity 内置模型（只读子代理）做独立评审；悬停可直接在二级菜单点选 `pro`/`flash`/`flash_lite`/`inherit` 档位一步直达，直接点父项则弹窗选档 |

`pro-review` 的档位既可写在命令后（`/pro-review pro`），也可不写、由技能弹窗让用户选。

### 7.2 字段说明

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `id` | string | 必填。小写字母/数字/`-`/`_`；**不得**与内置项（`copy`/`btw`/`plan`/`compact`/`learn`/`grill-me`）重名，非法项会被静默丢弃 |
| `command` | string | 点击后发送的斜杠命令，默认 `/<id>`（子项缺省时继承父项） |
| `args` | string | 可选。命中斜杠命令后追加的单行参数后缀（如 `"pro"`、`"flash"`） |
| `kbd` | string | 可选。右侧徽章文案（有 `children` 时默认为 `›`，否则优先 `args` 或 `command`） |
| `label` | string | 兜底文案（无匹配语言时使用） |
| `labels` | object | 多语言文案，键可用 `zh-CN`/`zh-TW`/`en`/`ja`/`ko`/`es`/`fr`/`de`/`tr` |
| `icon` | string | SVG `path` 的 `d` 值，留空回落到父项或内置默认图标 |
| `selectionOnly` | bool | `true` 时仅在有选中文字时显示 |
| `passSelection` | bool | 默认 `true`（子项缺省继承父项）；设为 `false` 时只发命令、不附加选区内容 |
| `children` | array | 可选（最多 1 层嵌套）。悬停或按 `→` 展开的二级子菜单项数组 |

### 7.3 实现位置

| 文件 | 改动 |
| --- | --- |
| `context-menu-btw.js` | `BUILTIN_IDS`、`normalizeCustomEntry()` / `normalizeCustomItems()`、`customById`/`customByCmd` 映射、`openSubMenu()` / `closeSubMenu()` / `clearSubActive()`、`openAt()` 追加分隔线与二级子菜单、`runAction()` 分派、`triggerSlashCommand()` 放行与参数拼接、`sync({ customItems })` 热更新 |
| `src/channels/builders-runtime.cjs` | 新增 `readCustomContextMenuItems()`，并在 Channel 16 的 `syncOpts` 中注入 `customItems` |
| `test/v107-context-menu-btw.test.mjs` | 测试 16～18：自定义项渲染与热更新、二级子菜单与参数后缀、以及 `passSelection` 混配/焦点重置/`flipX` 边界回归 |

### 7.4 升级回注

`context-menu-custom.json` 属于**用户配置**，不进入仓库。升级流程：

```powershell
cd "D:\AI WorkSpace\Gemini\obsidian-prism"
git fetch origin --tags
git checkout local/executor-menu
git rebase origin/main
node tools/install-plugin.cjs --install
# 若插件目录的 context-menu-custom.json 被覆盖，从模板复制回来：
Copy-Item .\context-menu-custom.example.json "$env:USERPROFILE\.gemini\config\plugins\obsidian-prism\context-menu-custom.json"
```

改完配置后需要让守护进程重建 Channel 16（`pollIntervalMs` 默认 2500ms 轮询）。最稳妥的方式是触碰一次 `context-menu-btw.js` 的 mtime，或在设置面板里关闭再打开「右键菜单」。

### 7.5 定向验证

```powershell
node --test test/v107-context-menu-btw.test.mjs test/context-menu-portal.test.mjs test/bundle.test.mjs
```

期望 `fail 0`。
