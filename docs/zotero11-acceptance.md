# Zotero 11 真机验收记录（macOS）/ macOS Manual Acceptance — Zotero 11

> 状态：**全部待执行（Pending）**。本文件只是验收清单与记录模板；
> 自动化测试通过不能替代真机验收，完成前不得把任何一项改成“已验证”。
>
> Status: **all items are Pending**. This file is only a checklist and
> record template; automated tests do not replace manual acceptance.

## 验收前信息 / Test information（待填写）

| 项目 Item | 内容（待填写） |
| --- | --- |
| 日期 Date |  |
| 验收人 Tester |  |
| macOS 版本 |  |
| Zotero 版本 Version（About 界面） |  |
| 插件版本 Plugin version / 构建 commit |  |
| XPI 文件名 File name |  |
| 单测 / 构建结果 Unit test & build |  |

## 验收步骤 / Steps

每项执行后填写下方记录表：结果只能记 `待执行 / 通过 Pass / 失败 Fail / 不适用 N/A`，
并附证据（截图路径或备注）。Pass 必须有证据；没有证据就保持待执行。

| # | 验收项（中文） | Acceptance item (EN) | 操作与期望结果 Operation & expected result |
| --- | --- | --- | --- |
| 1 | 多主窗口 | Multiple main windows | 打开两个主窗口，在各自窗口打开不同文献的阅读器并翻译；两处任务与结果卡片互不覆盖。Open two main windows, translate in each reader; tasks/cards must not overwrite each other. |
| 2 | 无库视图窗口 | Window without library view | 在无文献库视图的主窗口中打开阅读器标签，侧栏区块应正常渲染、翻译可用且归属正确标签。In a window without library view, the reader section renders and translates under the correct tab. |
| 3 | 多库标签（Zotero 11） | Multiple library tabs (Zotero 11) | 在同一窗口开两个文献库标签并切换，阅读器上下文不串台；切到文献库标签时不应把旧阅读器任务显示到当前界面。Switch between two library tabs; reader results must not leak into the wrong tab. |
| 4 | 阅读器新窗口（Zotero 10 独立窗口形态） | Reader in a new window | 以独立窗口打开阅读器，划选翻译、快捷键与侧栏均可用；关闭该窗口后主窗口功能不受影响。Open the reader in its own window; selection translation, shortcut and sidebar work, and closing it leaves main windows unaffected. |
| 5 | 标签跨窗口移动（Zotero 11） | Move tab between windows | 把阅读器标签从窗口 A 移到窗口 B；移动前发起的翻译与移动后的渠道/结果仍归同一标签，卡片不丢失、不串到 A 的其他标签。Move a reader tab A→B; its task/channel/result follow the tab and are not lost or shown under another tab in A. |
| 6 | 同文献双标签隔离、选区共享 | Same item, two tabs: isolated tasks, shared selections | 同一文献开两个阅读器标签：分别划选翻译，结果卡片与渠道选择互不覆盖；跨区域选区按文献共享，两标签看到同一份选区。Open the same item in two tabs: separate results/channels, but cross-region selections are shared per item. |
| 7 | 全局历史单例 | Global history singleton | 在任意窗口打开全部历史，再从另一窗口打开：应聚焦同一个历史窗口并切到对应条目；关闭原发起窗口后仍可再次打开。Open history from any window twice: one singleton window is focused and switched to the requested item, even after the originating window closes. |
| 8 | 偏好页脚本无内联 | Preferences page without inline scripts | 打开插件偏好设置：页面正常加载、无脚本错误，改渠道顺序/开关后即时生效且重启后保留。Open plugin preferences: loads without script errors; changes apply immediately and persist after restart. |
| 9 | 快捷键翻译 | Shortcut translation | 在阅读器中划选后用快捷键翻译：只在发起标签的侧栏出现结果。After selecting text, trigger the shortcut; the result appears only in the originating tab's sidebar. |
| 10 | 总结（快捷键） | Summarize shortcut | 对已成功翻译的标签使用总结快捷键：总结应落在发起标签的侧栏；未翻译过的标签不应借用其他标签的最近成功任务。Summarize from a translated tab lands in that tab; an untranslated tab must not borrow another tab's last success. |
| 11 | 跳页 | Navigate to page | 在侧栏点击译文回跳到原文页：PDF 视图定位到对应页。Clicking a result jumps the PDF view to the corresponding page. |
| 12 | 划选弹层 | Text-selection popup | 在 PDF 中划选：弹层按钮可用，翻译结果显示在发起标签（同文献双标签时不串台）。Selecting text shows the popup; translation lands in the originating tab only. |
| 13 | 目标语言等共享偏好同步 | Shared preferences sync | 改目标语言/快捷键：所有已打开阅读器侧栏同步生效；各标签显式渠道选择保持各自独立。Changing target language/shortcuts syncs to all open sidebars, while per-tab explicit channels stay independent. |

## 记录表 / Records（待执行）

| # | 结果 Result | 日期 Date | 版本 Version | 证据 Evidence（截图路径/备注） | 备注 Notes |
| --- | --- | --- | --- | --- | --- |
| 1 | 待执行 |  |  |  |  |
| 2 | 待执行 |  |  |  |  |
| 3 | 待执行 |  |  |  |  |
| 4 | 待执行 |  |  |  |  |
| 5 | 待执行 |  |  |  |  |
| 6 | 待执行 |  |  |  |  |
| 7 | 待执行 |  |  |  |  |
| 8 | 待执行 |  |  |  |  |
| 9 | 待执行 |  |  |  |  |
| 10 | 待执行 |  |  |  |  |
| 11 | 待执行 |  |  |  |  |
| 12 | 待执行 |  |  |  |  |
| 13 | 待执行 |  |  |  |  |

## 发布门槛 / Release gates（手动验收待执行）

- [ ] 待执行：Zotero 11 beta 真机上完成上表全部必备项（1–13），并填写证据。
- [x] 已通过（2026-12-22）：自动化门槛（`npm run test:unit` 243 passing、`tsc --noEmit`、`npm run lint:check`、`npm run build`、双版本 CI 集成矩阵 run `51006817519`，Zotero `10.0.11` 与 `11.0-beta.15+738790170`）。
- [ ] 待执行：双门槛通过后才把 `strict_max_version` 由 `10.*` 改为 `11.*`，并先发布 `0.13.0-beta.1` 观察。
- [ ] 待执行：观察无回退后再发布 `0.13.0`；本文件记录与发布版本对应。

## 与自动化的对应关系 / Automation mapping

> **本机自动化记录（2026-12-22）**：macOS 27.3、Zotero 11.0
> （BuildID 20261221135807，Gecko 153），在临时副本
> `strict_max_version=11.*` 下运行真实集成矩阵，结果为 `20 passed`
> （另 1 项真实网络翻译用例按既有设计 pending）；当时仓库内 manifest 为
> `strict_max_version=10.*`、插件版本为 `0.12.1`。本机实际 Zotero 11.0
> 也已完成安装与激活验证（`active=true`、`appDisabled=false`）。
> macOS 上的 Zotero 10.0.11 本机真实集成测试为 `17 passed`（5 项 Zotero
> 11 专属用例按设计 pending）；GitHub Actions 双版本 CI（run
> `51006817519`）同样全部通过。
>
> **尚未执行**：上表 13 项 macOS 真机手动验收；真实按键、视觉、偏好页与
> 历史窗口手动切换仍需真机确认。下表描述集成测试覆盖范围；能力检测未命中
> 时的 skip 不算覆盖，也不得据此把任何真机项改为“通过”。
>
> **发布说明（2026-12-22）**：用户明确要求发布，本次按原计划先发布
> `0.13.0-beta.1` 预发布观察版，并将 `strict_max_version` 改为 `11.*`；
> 上表 13 项真机手动验收仍未逐项执行，均保持“待执行”。

集成测试计划位于 `test/zotero/`（真实 Zotero 进程内，只用公开 API：
`Reader.open` 返回值、`Reader.getByTabID`、`renderToolbar` 事件、
`Zotero_Tabs.moveToWindow/unload/addLibraryTab`、`openMainWindow` 等，
均做能力检测）。下表写计划覆盖范围，不把 skip 说成覆盖：

| 真机项 | 自动化计划覆盖（未执行，不替代真机） |
| --- | --- |
| 1 多主窗口 | 计划用例：`multi-window.test.ts` 多主窗口用例用 `Zotero.openMainWindow` 建第二窗口（能力检测），分别打开阅读器并检查任务只定向各自窗口/标签、`pickMainWindow` 显式选择；Zotero 10 虽有 `openMainWindow`，但 `Reader.open` 不支持 `window` 目标参数，该定向用例明确 skip（不算覆盖；Zotero 10 独立阅读器窗口由下方专门用例覆盖） |
| 2 无库视图窗口 | 计划的 Zotero 11 用例：`Reader.open(..., { openInWindow: true })` 打开 reader-only 主窗口，按公开字段检查有 `Zotero_Tabs` 且无 `libraryView`（或 `selectedIsLibrary===false`），卡片只出现在该窗口，原窗口不变；Zotero 10 形态走独立窗口用例 |
| 3 多库标签 | 计划的 Zotero 11 用例：`Zotero_Tabs.addLibraryTab` 开两个 library 标签并切换，检查选中 library 时 `getReaderForWindow` 为 undefined、切回 reader 后上下文与卡片不丢；API 不存在时明确 skip（不算覆盖） |
| 4 阅读器新窗口 | 计划用例按实际形态分支：Zotero 11 验证新主窗口的 reader 区块，Zotero 10 验证注入 `#ztr-standalone-reader-panel` 及工具栏/下拉/历史区域；均拟通过阅读器公开入口或上下文管理器检查任务定向，关闭后主窗口可用 |
| 5 标签跨窗口移动 | 计划的 Zotero 11 用例：`Zotero_Tabs.moveToWindow(id, target)` 返回新 tabID，同一 reader 实例 `tabID` 更新、`getByTabID(新ID)` 为同一实例，上下文 id/显式渠道/最近成功任务跟随，新窗口卡片恢复、源窗口不串，历史与选区共享；Zotero 10 明确 skip（不算覆盖） |
| 6 同文献双标签 | 计划的双标签用例：后台标签区块按自身 tabID 绑定，任务/渠道/卡片互不覆盖，历史与跨区域选区按条目共享，删单个上下文不清除选区 |
| 7 全局历史单例 | 计划的历史用例：任意窗口打开复用同一窗口并 `showItem` 切条目；快速双击竞态下用窗口枚举计数检查只有一个历史窗口；发起窗口关闭后历史复用仍须真机确认（见上方注记） |
| 8 偏好页无内联 | 计划以静态检查覆盖“无内联脚本”一项；偏好页加载与交互仍须真机手动确认（自动化不覆盖偏好页交互） |
| 9–13 快捷键/总结/跳页/弹层/同步 | 计划以现有阅读器回归集成用例（划选入口、弹层、卡片、历史落库）+ 上述多窗口用例的任务定向检查覆盖；真实按键、跳页视觉效果与偏好同步仍须真机手动验收 |
| 后台卸载重建（支撑 3/5） | 计划的 Zotero 11 用例：`Zotero_Tabs.unload` 卸载后台 reader 标签后重新 `select`，检查新实例恢复同一上下文 id、渠道、最近成功任务与卡片，选区共享；API 不存在时明确 skip（不算覆盖） |

## CI 固定版本 / Pinned CI versions

- Zotero 10 stable：`10.0.11`（`https://download.zotero.org/client/release/10.0.11/Zotero-10.0.11_linux-x86_64.tar.xz`）
- Zotero 11 beta：`11.0-beta.15+738790170`（`https://download.zotero.org/client/beta/11.0-beta.15%2B738790170/Zotero-11.0-beta.15%2B738790170_linux-x86_64.tar.xz`）
- CI 下载后解压 `.tar.xz`，用 `application.ini` 的 `Version=` 做精确比较断言；找不到、为空、多个候选或不相等时明确报错，不静默放行。两个固定包的 ini 原文均已核验：10 为 `Version=10.0.11`，11 为 `Version=11.0-beta.15+738790170`（均带完整写法，11 含 `+` 与 `beta`）。
- 以上版本仅为测试矩阵固定值；为准备 `0.13.0-beta.1` 预发布，仓库内 `strict_max_version` 已改为 `11.*`（手动验收仍待执行）。
