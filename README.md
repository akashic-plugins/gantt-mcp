# gantt-mcp

Akashic 侧栏甘特图插件（Plugin API v3）。把 Google 日历里的日程按时间画成横条，
分类着色、图例过滤、周/月缩放，亮暗主题自动跟随。

## 数据从哪来

复用同实例上 `calendar@github`（akashic-plugins/calendar-mcp）已保存的 OAuth 令牌，
直接用标准库 `urllib` 调 Google Calendar REST API：

- 令牌：`<workspace>/plugin-data/calendar-github/.gcp-saved-tokens.json`（**只读**，不在磁盘回写；刷新出的新 access_token 只在进程内内存缓存，带锁同步）
- 端点：`GET /calendar/v3/users/me/calendarList` 和 `GET /calendar/v3/calendars/{id}/events`
- 时间窗：**视口驱动**。前端按面板宽度和焦点日期算出约 3 屏的时间范围，后端只拉该范围两侧各加 14 天缓冲；单次跨度上限 540 天，跳 2030 也不会把窗口撑成几年
- 分页：按 `nextPageToken` 循环翻页拉全（每页 `maxResults=2500`，每日历最多 20 页），不再有"最多 500 条"的限制
- 缓存：最近 8 个视口快照 LRU，同视口 30 秒内复用；并发请求按窗口覆盖关系合并，不重复打 Google

**前置条件**：必须先在「Google 日历」插件里完成 OAuth 授权。本插件不自带授权流程，
只借用它的令牌。令牌刷新失败时，面板会提示去重新授权。

## 用什么

侧栏底部「插件面板」按钮（或 **Alt+U**）打开抽屉 → 点「甘特图」。

- **时间导航**：工具条 `‹` / `今天` / `›` 翻页，日期选择器可跳到任意年份（如 2030）；滚到时间轴左右边缘会自动平移视口并补拉数据
- **视口自适应**：轨道长度按面板宽度展开约 3 屏，窄面板不浪费刻度、宽面板不露白；翻页/滑屏统一步长（约 0.8 屏）
- 图例 chip 点击可过滤分类（记忆在 localStorage）
- 日/周/月 三视图，`+`/`−` 调整每天宽度（缩放后保持当前视口位置），`刷新` 强制重新拉数据
- 点横条打开右侧详情（与甘特图并列分栏，不覆盖；340～380px 独立占位，内容区单独滚动，底部操作固定）；双击或点「编辑」可修改；详情里可删除（二次确认）
- 开关详情只改变可视宽度：日期锚点、横向滚动位置、缩放档位都不动；窄屏详情改为独占面板的整页视图（甘特图 `display:none`，关闭详情后恢复），并用 JS 按宿主容器可用高度锁定窄面板高度
- 表单可新建/修改日程，标题、日历、全天、起止日期与时间、分类、地点、备注（重绘不丢已输入草稿，提交带在途防重守卫）；改期到其他年份会自动跳转到该视口
- 手动排序同时支持桌面标签拖拽、触屏手柄指针拖拽与键盘 `↑`/`↓` 调整；甘特条与行名支持键盘 `Tab` + `Enter`/空格打开详情
- 面板右上角可展开成宽视图，甘特图横向更舒展；移动端（窄屏）左列收窄、手指横滑
- 桌面模态窗口固定约 70vh（`min-height: min(560px, calc(100dvh - 64px))` / `max-height: 88vh`），任务行固定高度，任务多时甘特图内部纵向滚动，不随任务数量伸缩

## 分类着色

两个维度分开表达：

- **圆点 = 日历归属**（谁的日程：主日历 / 美国节假日 / 内置中国节假日…），取日历色（sky/sage/lavender/sand/rose/slate/teal/orange）
- **横条底色 = 事件分类**：优先读显式标记（`extendedProperties.private.category`，或描述里的 `[category:xxx]`），否则按标题/日历名关键词推断（考试 / DDL / 复习 / 待核）；都没匹配到就是「无分类」（中性 slate 色）

分类色与日历色是两套独立 class（`cat-c-*` / `cal-c-*`），不会互相冒充。

## 内置中国节假日

中国节假日**数据源分两层**：

1. **Google 官方「中国节假日」日历**（`zh-cn.china#holiday@group.v.calendar.google.com`）：算法生成、覆盖任意年份（2026 / 2027 / 2028 …），按 ID 直接读，不需要订阅。只保留真正放假的节日（元旦 / 春节 / 清明 / 劳动节 / 端午 / 中秋 / 国庆），植树节、七夕、教师节、圣诞这类纪念日会被过滤；连续的天合并成一根条，若两个节日连在一起（如中秋落在国庆假期）会并列标注成「国庆节、中秋节·2028」。
2. **官方放假安排修正层**（`CN_HOLIDAYS_2027`）：国务院办公厅已公布年份用它的精确放假范围覆盖 Google 的粗数据——因为 Google 只给节日当天，不含调休拼出的连休（比如 2027 元旦、清明）。

读 Google 失败时自动退回只用内置数据，不影响面板。节假日是虚拟日历，只读：不可编辑/删除。只含放假日期，不含调休上班日。

## 文件

- `plugin.py`：数据层（token/API/事件规范化/内置节假日）+ 侧栏 UI 注册
- `plugin_ui.js`：甘特图渲染器（`sidebar.panels` slot）
- `plugin_ui.css`：主题 token 样式
- `tests/`：`test_plugin.py`（后端 16 例）+ `test_ui.mjs`（前端 9 例，本地 mock）

## 测试

```sh
# 后端
python3 -m unittest discover -s tests -v
# 前端（需要 Node 18+，在项目根执行）
node --test tests/test_ui.mjs
```

后端测试也可用带 `agent` 依赖的解释器跑（加载真实插件合同）：
`PYTHONPATH=/path/to/akashic-agent <venv>/bin/python -m unittest discover -s tests -v`

## 安装（本地）

```sh
# 用运行实例匹配的解释器（带 tomlkit）和 core
PY=/Users/lfegg/Documents/GitHub/akashic-agent/.akashic-start/prepare-65lv6zi8/env/bin/python
CORE=/Users/lfegg/Documents/GitHub/akashic-agent/.akashic-start/prepare-65lv6zi8/core/main.py
cd /Users/lfegg/Documents/GitHub/gantt-mcp
SHA=$(git rev-parse HEAD)
"$PY" "$CORE" plugin-install --source "$PWD" --marketplace local --ref "$SHA" \
  --config ~/akashic-new/config.toml --workspace ~/akashic-new/workspace
# 再确认到 active：
"$PY" "$CORE" plugin-status <update_id> --config ~/akashic-new/config.toml --workspace ~/akashic-new/workspace
```

`plugin-install` 返回的 `input_ref` 与首次快照里的 `active_input_ref` 可能不同，以轮询到相等、`state=active`、`terminal=true` 为准。

> 注意：进程本身可能跑 Homebrew Python 3.14，但 CLI 要用实例 `prepare-*` 目录下带 `tomlkit` 的 `env/bin/python`，否则会报缺依赖。

无第三方依赖，不需要 `requirements*.txt`；测试同样无第三方依赖（Node 内置 `node:test`）。
