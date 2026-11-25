# gantt-mcp

Akashic 侧栏甘特图插件（Plugin API v3）。把 Google 日历里的日程按时间画成横条，
分类着色、图例过滤、周/月缩放，亮暗主题自动跟随。

## 数据从哪来

复用同实例上 `calendar@github`（akashic-plugins/calendar-mcp）已保存的 OAuth 令牌，
直接用标准库 `urllib` 调 Google Calendar REST API：

- 令牌：`<workspace>/plugin-data/calendar-github/.gcp-saved-tokens.json`（只读，过期时写回新 access_token）
- 端点：`GET /calendar/v3/users/me/calendarList` 和 `GET /calendar/v3/calendars/{id}/events`
- 时间窗：过去 30 天 ~ 未来 120 天，单次最多 500 条/日历
- 快照缓存 30 秒，避免频繁打 API

**前置条件**：必须先在「Google 日历」插件里完成 OAuth 授权。本插件不自带授权流程，
只借用它的令牌。令牌刷新失败时，面板会提示去重新授权。

## 用什么

侧栏底部「插件面板」按钮（或 **Alt+U**）打开抽屉 → 点「甘特图」。

- 图例 chip 点击可过滤分类（记忆在 localStorage）
- `+`/`−` 调整每天宽度，`刷新` 强制重新拉数据
- 点横条弹出详情（时间、地点、描述、Google 日历链接）
- 面板右上角可展开成宽视图，甘特图横向更舒展

## 分类着色

优先读事件的显式分类标记（extendedProperties.private.category，或描述里的 `[category:xxx]`），
否则按标题/日历名关键词推断（考试/DDL/复习/待核），再否则按日历颜色散列到 8 套透亮色板。
色板与作者 calendar 插件一致：sky/sage/lavender/sand/rose/slate/teal/orange。

## 文件

- `plugin.py`：数据层（token/API/事件规范化）+ 侧栏 UI 注册
- `plugin_ui.js`：甘特图渲染器（`sidebar.panels` slot）
- `plugin_ui.css`：主题 token 样式

## 安装（本地）

```sh
cd /Users/lfegg/Documents/GitHub/gantt-mcp
SHA=$(git rev-parse HEAD)
python main.py plugin-install --source "$PWD" --marketplace local --ref "$SHA" \
  --config ~/akashic-new/config.toml --workspace ~/akashic-new/workspace
```

无第三方依赖，不需要 `requirements*.txt`。
