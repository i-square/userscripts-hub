# Gemini 实时用量圆环

在 Gemini **输入对话框右侧**悬浮显示一枚小巧的 **5h / 7d 圆环额度卡片**（含手动刷新按钮）。不修改 Gemini 原页面的排版和样式，数据只向 Google 官方域名请求，不上传到任何第三方。

**安装（油猴脚本）：** [点击安装（Greasy Fork）](https://greasyfork.org/zh-CN/scripts/612741) | [直接安装（GitHub Raw）](https://raw.githubusercontent.com/i-square/userscripts-hub/main/gemini/usage-display/gemini-usage-display.user.js)

> 本脚本基于开源的 Gemini.js（`https://share.ms.tn/raw/Gemini.js`，MIT License）二次修改。自 `v0.2.0` 起移除了模型与思考等级记忆功能，仅保留实时用量显示；`v0.2.3` 起 `@name` 正式更名为 **`Gemini 实时用量圆环`**（早期名称为 `Gemini 实时用量与模型记忆`）。
>
> **从旧名版本升级请注意**：由于 Tampermonkey 按「脚本名 + 命名空间」识别更新，改名后会作为新脚本安装。请在 Tampermonkey 面板中**手动删除旧名的 `Gemini 实时用量与模型记忆`**，避免两个条目并存混淆。

---

## 功能

- **悬浮圆环面板**：贴在输入对话框右缘 14px、垂直居中，随输入框变高、窗口缩放、页面滚动、侧栏收展实时跟随；右侧空间不足（窄屏）时自动隐藏，不遮挡输入框。
- **双圆环剩余额度（电量式语义）**：左环为当前周期（`5h`）、右环为本周（`7d`），环体弧度与中心数字统一表示**剩余百分比**（越满剩余越多），剩余 ≤20% 变琥珀色、≤5% 变红；数据超 90 秒未更新或同步失败时圆环变淡。
- **重置倒计时**：每个圆环正下方用「小闹钟图标 + 紧凑倒计时」直接显示距重置剩余时间（如 `2h14m`、`3d4h`、不足 1 小时显示 `45m`，到期显示 `重置中`），每分钟自动刷新显示；窗口到期后自动补刷一次额度。若接口未提供重置时间戳，则回退显示周期标识 `5h` / `7d`。
- **手动刷新与详情**：
  - `↻` 按钮原地刷新（刷新时图标旋转，悬停显示上次同步时间）；
  - 点击圆环在**新标签页**打开官方 `/usage` 页面；
  - 悬停圆环可查看剩余额度、重置时间、读取时间与取数通道。
- **自动同步**：默认每 30 秒同步一次（失败指数退避，上限 5 分钟）；页面切回前台自动刷新；回车（非空输入）或点击「发送」按钮后约 6s / 16s 补刷两次；多标签页之间通过存储监听同步最新额度。
- **多账号隔离**：按 `/u/<数字>` 前缀分别存储和显示各 Google 账号的额度，切换账号立即中止旧请求并刷新显示。

## 油猴菜单设置

| 菜单项 | 说明 |
| ------ | ---- |
| 立即刷新用量 | 忽略冷却立即同步一次 |
| 悬浮额度面板：显示/隐藏 | 开关悬浮卡片；隐藏时同时暂停后台自动取数以节省请求 |
| 用量刷新间隔 | 在 30 / 60 / 180 / 300 秒之间循环切换 |

## 取数原理（四级自动降级）

1. **官方 Oxygen GraphQL**：复用页面 `googleApiBridge` 登录头（或同源 `executeQuery`）请求 `UsagePageQuery`，读取 `GXU_FIVE_HOURLY` 与 `GXU_WEEKLY` 额度池比例及重置时间。
2. **batchexecute RPC**：用页面 `WIZ_global_data` 的令牌调用 RPC `jSf9Qc`。
3. **HTML Token + RPC**：拉取 `/usage` 页 HTML 提取 `WIZ_global_data`（缓存 5 分钟），再调上述 RPC。
4. **离屏 iframe**：后台隐藏 iframe 打开 `/usage`，读取其令牌走 RPC 或精确解析页面额度节点（在 `/usage` 页面本身则直接读 DOM）。

## 权限与隐私

| 权限 | 用途 |
| ---- | ---- |
| `GM_getValue` / `GM_setValue` | 保存刷新间隔、面板显隐配置与最近额度缓存 |
| `GM_addValueChangeListener` / `GM_removeValueChangeListener` | 多标签页同步额度更新 |
| `GM_xmlhttpRequest` | 请求 Google 官方 GraphQL 接口 |
| `GM_registerMenuCommand` / `GM_unregisterMenuCommand` | 油猴菜单设置项 |
| `unsafeWindow` | 只读页面 `WIZ_global_data` 与 `googleApiBridge`（获取官方鉴权头） |
| `@connect` | 仅 `gemini.google.com` 与 `oxygen.pa.clients6.google.com` |

## 注意事项

- 用量数据来自 Google 未公开的前端接口（固定 RPC ID 与 GraphQL 持久化查询 ID）。若 Google 改动接口或参数导致全部通道失败，圆环会变淡，悬停可查看失败原因（如 `GraphQL: ...`）；官方页面改版也可能影响 `/usage` 兜底解析。
- 如需清理旧版遗留的模型记忆缓存，可在 Tampermonkey 存储面板删除 `gq2:` 开头的键（不影响正常使用）。
