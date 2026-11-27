"""gantt-mcp —— 把 Google 日历的日程画成侧栏甘特图。

复用 calendar-mcp 已保存的 OAuth 令牌（只读），用标准库直接调 Google Calendar
REST API；日历数据的解析与分类着色沿用作者 calendar 插件的形状，保持视觉一致。
"""

from __future__ import annotations

import asyncio
import json
import time
from collections.abc import Mapping
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.parse import quote, urlencode
from urllib.request import Request, urlopen

from agent.plugin_composition import Context
from plugins.ui.contract import UI_SLOTS, PluginUiDefinition, PluginUiRpcInvalidRequest

api_version = 3
name = "gantt"
version = "0.1.0"
desc = "侧栏甘特图：把 Google 日历日程按时间画成横条，分类着色、图例过滤"
inject = (UI_SLOTS,)

CALENDAR_API = "https://www.googleapis.com/calendar/v3"
TOKEN_REL = Path("plugin-data") / "calendar-github" / ".gcp-saved-tokens.json"
PALETTE = ("sky", "sage", "lavender", "sand", "rose", "slate", "teal", "orange")
BEIJING = timezone(timedelta(hours=8))  # 全插件统一用北京时间：派生字段、排序、创建都按 UTC+8

# 时间窗口：基础窗口 + 按需扩展（照作者 calendar 插件 / FullCalendar 的做法）
WINDOW_PAST_DAYS = 30
WINDOW_FUTURE_DAYS = 120
WINDOW_PAD_DAYS = 14       # 按需扩展时往外多留的缓冲
SNAPSHOT_TTL = 30          # 秒，窗口够用时的缓存有效期
MAX_PAGES_PER_CAL = 20     # 翻页硬上限，防 API 异常时无限循环

# 2027 年中国大陆法定节假日放假安排（国务院办公厅 2026-11-05 发布，国办发明电〔2026〕10号）
# 只列"放假"日期，不含调休上班日。元组 = (名称, 起始, 结束含当天)。
CN_HOLIDAYS_2027 = (
    ("元旦·2027",   "2027-01-01", "2027-01-03"),  # 3 天
    ("春节·2027",   "2027-02-05", "2027-02-13"),  # 9 天（除夕→初八）
    ("清明节·2027", "2027-04-03", "2027-04-05"),  # 3 天
    ("劳动节·2027", "2027-05-01", "2027-05-05"),  # 5 天
    ("端午节·2027", "2027-06-09", "2027-06-09"),  # 1 天
    ("中秋节·2027", "2027-09-15", "2027-09-15"),  # 1 天
    ("国庆节·2027", "2027-10-01", "2027-10-07"),  # 7 天
)
CN_HOLIDAY_CAL_ID = "cn-holiday@builtin"
CN_HOLIDAY_CAL_NAME = "中国节假日"


# ---- token 与 Google API -------------------------------------------------

def _token_path(ctx: Context) -> Path:
    """从自己的 data_root 推算 workspace，再定位 calendar 的令牌文件。"""
    data_root = Path(ctx.data_root)
    # data_root = <workspace>/plugin-data/gantt-github；上两级是 workspace。
    workspace = data_root.parent.parent
    return workspace / TOKEN_REL


def _load_token(ctx: Context) -> dict[str, object]:
    path = _token_path(ctx)
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        raise RuntimeError("没有找到日历授权令牌，请先在「Google 日历」插件里完成 OAuth 授权") from None
    except (OSError, ValueError) as error:
        raise RuntimeError(f"读取日历授权令牌失败：{error}") from error
    if not isinstance(raw, dict) or not raw.get("refresh_token"):
        raise RuntimeError("日历授权令牌不完整，请重新在「Google 日历」插件里授权")
    return raw


def _http_json(url: str, *, method: str = "GET", body: bytes | None = None,
               headers: Mapping[str, str] | None = None, timeout: float = 20.0) -> dict[str, object]:
    req = Request(url, data=body, method=method,
                  headers={"Content-Type": "application/json", **(headers or {})})
    try:
        with urlopen(req, timeout=timeout) as response:
            payload = json.loads(response.read())
    except HTTPError as error:
        detail = error.read().decode("utf-8", "replace")[:300]
        raise RuntimeError(f"Google 日历 API {error.code}: {detail}") from error
    except (URLError, TimeoutError, ValueError) as error:
        raise RuntimeError(f"Google 日历 API 请求失败：{error}") from error
    return payload if isinstance(payload, dict) else {}


def _access_token(ctx: Context) -> str:
    """读令牌；过期则用 refresh_token 换新并写回 calendar 的令牌文件。"""
    token = _load_token(ctx)
    expiry = str(token.get("expiry") or "")
    access = str(token.get("token") or "")
    now = datetime.now(timezone.utc)
    fresh = False
    if expiry:
        try:
            exp = datetime.fromisoformat(expiry.replace("Z", "+00:00"))
            fresh = exp > now + timedelta(minutes=2) and bool(access)
        except ValueError:
            fresh = False
    if fresh:
        return access

    body = urlencode({
        "client_id": str(token.get("client_id") or ""),
        "client_secret": str(token.get("client_secret") or ""),
        "refresh_token": str(token.get("refresh_token") or ""),
        "grant_type": "refresh_token",
    }).encode()
    uri = str(token.get("token_uri") or "https://oauth2.googleapis.com/token")
    try:
        req = Request(uri, data=body, method="POST",
                      headers={"Content-Type": "application/x-www-form-urlencoded"})
        with urlopen(req, timeout=20) as response:
            grant = json.loads(response.read())
    except (HTTPError, URLError, TimeoutError, ValueError) as error:
        raise RuntimeError(f"刷新日历令牌失败，请在「Google 日历」插件里重新授权：{error}") from error
    new_access = str(grant.get("access_token") or "")
    if not new_access:
        raise RuntimeError("刷新日历令牌失败：没有拿到 access_token")
    token["token"] = new_access
    if grant.get("expires_in") is not None:
        exp = datetime.now(timezone.utc) + timedelta(seconds=int(grant["expires_in"]))
        token["expiry"] = exp.isoformat().replace("+00:00", "Z")
    try:
        _token_path(ctx).write_text(json.dumps(token, ensure_ascii=False), encoding="utf-8")
    except OSError:
        pass  # 写不回也能用本次的新令牌
    return new_access


# ---- 事件规范化（沿用 calendar 插件字段） --------------------------------

_EXPLICIT_CAT = __import__("re").compile(r"\[category:([^\]]+)\]")


def _parse_iso(value: str, tz) -> datetime:
    try:
        dt = datetime.fromisoformat(value.replace("Z", "+00:00"))
        return dt if dt.tzinfo else dt.replace(tzinfo=tz)
    except ValueError:
        return datetime.now(tz)


def _color_key(cal_id: str, color_id: str | None, primary: bool, idx: int) -> str:
    if color_id and color_id.isdigit():
        return PALETTE[int(color_id) % len(PALETTE)]
    import hashlib
    digest = hashlib.sha1(cal_id.encode()).digest()[0]
    return PALETTE[digest % len(PALETTE)]


def _normalize(raw: Mapping[str, object], *, cal_id: str, cal_name: str,
               cal_color: str, tz) -> dict[str, object] | None:
    if raw.get("status") == "cancelled":
        return None
    start = raw.get("start")
    end = raw.get("end")
    if not isinstance(start, Mapping):
        return None
    s_date, s_dt = start.get("date"), start.get("dateTime")
    e_date = end.get("date") if isinstance(end, Mapping) else None
    e_dt = end.get("dateTime") if isinstance(end, Mapping) else None
    all_day = False
    if isinstance(s_date, str) and not s_dt:
        all_day = True
        sd = date.fromisoformat(s_date[:10])
        ed = date.fromisoformat(e_date[:10]) if isinstance(e_date, str) else sd + timedelta(days=1)
        if ed <= sd:
            ed = sd + timedelta(days=1)
        s_str, e_str = sd.isoformat(), ed.isoformat()
        s_inst, e_inst = datetime(sd.year, sd.month, sd.day, tzinfo=tz), datetime(ed.year, ed.month, ed.day, tzinfo=tz)
    elif isinstance(s_dt, str):
        s_inst = _parse_iso(s_dt, tz)
        e_inst = _parse_iso(e_dt, tz) if isinstance(e_dt, str) else s_inst + timedelta(minutes=30)
        if e_inst <= s_inst:
            e_inst = s_inst + timedelta(minutes=15)
        s_str, e_str = s_inst.astimezone(tz).isoformat(), e_inst.astimezone(tz).isoformat()
    else:
        return None

    description = str(raw.get("description") or "").strip()
    explicit = ""
    ext = raw.get("extendedProperties")
    if isinstance(ext, Mapping):
        priv = ext.get("private")
        if isinstance(priv, Mapping) and isinstance(priv.get("category"), str):
            explicit = priv["category"].strip()
    if not explicit:
        m = _EXPLICIT_CAT.search(description)
        explicit = m.group(1).strip() if m else ""

    return {
        "id": str(raw.get("id") or f"{cal_id}:{s_str}:{raw.get('summary')}"),
        "calendar_id": cal_id,
        "calendar_name": cal_name,
        "color": cal_color,
        "summary": str(raw.get("summary") or "（无标题日程）").strip() or "（无标题日程）",
        "location": str(raw.get("location") or "").strip(),
        "description": description[:1200],
        "html_link": str(raw.get("htmlLink") or "").strip(),
        "all_day": all_day,
        "start": s_str,
        "end": e_str,
        "start_ts": s_inst.timestamp(),
        "end_ts": e_inst.timestamp(),
        "explicit_category": explicit,
    }


def _builtin_holidays(tz) -> list[dict[str, object]]:
    """把内置中国节假日转成与 _normalize 同形状的事件。

    全量注入、不受拉取窗口裁剪：节假日只有几条，让它们撑开甘特图时间轴，
    lazyFetching 检测到末端节日贴边才会把 Google 事件窗口扩到全年。
    """
    out: list[dict[str, object]] = []
    for name, s_raw, e_raw in CN_HOLIDAYS_2027:
        sd = date.fromisoformat(s_raw)
        ed_exclusive = date.fromisoformat(e_raw) + timedelta(days=1)  # Google 全天 end 是 exclusive
        s_inst = datetime(sd.year, sd.month, sd.day, tzinfo=tz)
        e_inst = datetime(ed_exclusive.year, ed_exclusive.month, ed_exclusive.day, tzinfo=tz)
        out.append({
            "id": f"{CN_HOLIDAY_CAL_ID}:{name}",
            "calendar_id": CN_HOLIDAY_CAL_ID,
            "calendar_name": CN_HOLIDAY_CAL_NAME,
            "color": "orange",
            "summary": name,
            "location": "",
            "description": "国务院办公厅公布的 2027 年放假安排（仅放假日期，不含调休上班日）",
            "html_link": "https://www.gov.cn/zhengce/content/202611/content_7085101.htm",
            "all_day": True,
            "start": sd.isoformat(),
            "end": ed_exclusive.isoformat(),
            "start_ts": s_inst.timestamp(),
            "end_ts": e_inst.timestamp(),
            "explicit_category": "",
        })
    return out


# ---- 快照（带短时缓存） --------------------------------------------------

class GanttSource:
    def __init__(self) -> None:
        self._cache: dict[str, object] | None = None
        self._cached_at = 0.0
        self._inflight: asyncio.Task | None = None
        # 历史已扩到的最宽窗口：扩窗只增不减，避免后续请求把之前拉到的远年日程甩掉。
        self._window_start: date | None = None
        self._window_end: date | None = None

    @staticmethod
    def _parse_day(value: object) -> date | None:
        if isinstance(value, str) and len(value) >= 10:
            try:
                return date.fromisoformat(value[:10])
            except ValueError:
                return None
        return None

    async def snapshot(self, ctx: Context, *, start: object = None, end: object = None,
                       refresh: bool = False) -> dict[str, object]:
        need_start = self._parse_day(start)
        need_end = self._parse_day(end)
        # 与历史最宽窗口取并集：本次没带旧边界时也不回缩，保住之前拉到的远年日程。
        if self._window_start is not None:
            need_start = min(need_start, self._window_start) if need_start else self._window_start
        if self._window_end is not None:
            need_end = max(need_end, self._window_end) if need_end else self._window_end
        # 记录合并后的请求边界（不含 _fetch 的 PAD），供后续取并集；只增不减。
        if need_start is not None:
            self._window_start = min(need_start, self._window_start) if self._window_start else need_start
        if need_end is not None:
            self._window_end = max(need_end, self._window_end) if self._window_end else need_end
        now = time.monotonic()
        cached = self._cache
        covers = (
            cached is not None
            and (need_start is None or str(cached.get("window_start", "")) <= need_start.isoformat())
            and (need_end is None or str(cached.get("window_end", "")) >= need_end.isoformat())
        )
        if not refresh and covers and now - self._cached_at < SNAPSHOT_TTL:
            return cached
        # 多个并发请求合并到同一个在途拉取，不重复打 Google。
        # _fetch 是同步阻塞调用，必须 to_thread 包成 coroutine 才能 create_task。
        if self._inflight is not None and not self._inflight.done() and not refresh:
            return await self._inflight
        task = asyncio.create_task(asyncio.to_thread(self._fetch, ctx, need_start, need_end))
        self._inflight = task
        try:
            result = await task
            self._cache = result
            self._cached_at = time.monotonic()
            return result
        finally:
            self._inflight = None

    def _fetch(self, ctx: Context, need_start: date | None,
               need_end: date | None) -> dict[str, object]:
        tz = BEIJING
        token = _access_token(ctx)
        headers = {"Authorization": f"Bearer {token}"}

        cal_payload = _http_json(f"{CALENDAR_API}/users/me/calendarList", headers=headers)
        calendars: list[dict[str, object]] = []
        for idx, item in enumerate(cal_payload.get("items") or []):
            if not isinstance(item, Mapping) or item.get("deleted") or item.get("hidden"):
                continue
            cal_id = str(item.get("id") or "").strip()
            if not cal_id:
                continue
            primary = bool(item.get("primary"))
            name = str(item.get("summaryOverride") or item.get("summary") or cal_id).strip()
            calendars.append({
                "id": cal_id,
                "name": name,
                "primary": primary,
                "color": _color_key(cal_id, str(item.get("colorId") or "") or None, primary, idx),
            })

        today = datetime.now(tz).date()
        start = today - timedelta(days=WINDOW_PAST_DAYS)
        end = today + timedelta(days=WINDOW_FUTURE_DAYS)
        if need_start is not None and need_start < start:
            start = need_start - timedelta(days=WINDOW_PAD_DAYS)
        if need_end is not None and need_end > end:
            end = need_end + timedelta(days=WINDOW_PAD_DAYS)
        base_params = {
            "timeMin": datetime(start.year, start.month, start.day, tzinfo=tz).isoformat(),
            "timeMax": datetime(end.year, end.month, end.day, tzinfo=tz).isoformat(),
            "singleEvents": "true",
            "orderBy": "startTime",
            "maxResults": "2500",
        }
        events: list[dict[str, object]] = []
        for cal in calendars:
            cal_id = str(cal["id"])
            page_token: str | None = None
            for _page in range(MAX_PAGES_PER_CAL):
                params = dict(base_params)
                if page_token:
                    params["pageToken"] = page_token
                url = f"{CALENDAR_API}/calendars/{quote(cal_id, safe='')}/events?{urlencode(params)}"
                try:
                    payload = _http_json(url, headers=headers)
                except RuntimeError:
                    break  # 单个日历失败跳过，不影响其余
                for raw in payload.get("items") or []:
                    if isinstance(raw, Mapping):
                        ev = _normalize(raw, cal_id=cal_id, cal_name=str(cal["name"]),
                                        cal_color=str(cal["color"]), tz=tz)
                        if ev is not None:
                            events.append(ev)
                page_token = str(payload.get("nextPageToken") or "") or None
                if not page_token:
                    break
        # 注入内置中国节假日（虚拟日历，全量注入撑开时间轴；不动用户 Google 数据）
        events.extend(_builtin_holidays(tz))
        calendars.append({
            "id": CN_HOLIDAY_CAL_ID,
            "name": CN_HOLIDAY_CAL_NAME,
            "primary": False,
            "color": "orange",
        })
        events.sort(key=lambda e: (float(e["start_ts"]), str(e["summary"])))
        return {
            "ready": True,
            "fetched_at": time.strftime("%Y-%m-%d %H:%M:%S"),
            "window_start": start.isoformat(),
            "window_end": end.isoformat(),
            "calendars": calendars,
            "events": events,
        }


def _build_event_body(payload: Mapping[str, object]) -> dict[str, object]:
    """把表单 payload 转成 Google Calendar 事件 body（新建/编辑共用）。"""
    summary = str(payload.get("summary") or "").strip()
    if not summary:
        raise PluginUiRpcInvalidRequest("日程标题不能为空")
    all_day = bool(payload.get("all_day"))
    start_raw = str(payload.get("start") or "").strip()
    end_raw = str(payload.get("end") or "").strip()
    if not start_raw:
        raise PluginUiRpcInvalidRequest("请填写开始日期")
    tz = BEIJING
    body: dict[str, object] = {"summary": summary}
    if all_day:
        try:
            sd = date.fromisoformat(start_raw[:10])
            ed = date.fromisoformat((end_raw or start_raw)[:10])
        except ValueError:
            raise PluginUiRpcInvalidRequest("日期格式不正确") from None
        if ed < sd:
            raise PluginUiRpcInvalidRequest("结束日期不能早于开始日期")
        # Google 全天事件的 end 是 exclusive，用户填的结束日期是 inclusive，+1 天。
        body["start"] = {"date": sd.isoformat()}
        body["end"] = {"date": (ed + timedelta(days=1)).isoformat()}
    else:
        try:
            sdt = datetime.fromisoformat(start_raw)
            edt = datetime.fromisoformat(end_raw or start_raw)
        except ValueError:
            raise PluginUiRpcInvalidRequest("时间格式不正确") from None
        if sdt.tzinfo is None:
            sdt = sdt.replace(tzinfo=tz)
        if edt.tzinfo is None:
            edt = edt.replace(tzinfo=tz)
        if edt <= sdt:
            raise PluginUiRpcInvalidRequest("结束时间要晚于开始时间")
        # Google Calendar 要求 RFC3339 dateTime 带秒，缺秒会 400 Bad Request。
        body["start"] = {"dateTime": sdt.isoformat(timespec="seconds")}
        body["end"] = {"dateTime": edt.isoformat(timespec="seconds")}
    category = str(payload.get("category") or "").strip()
    if category and category != "none":
        body["extendedProperties"] = {"private": {"category": category}}
    else:
        # 编辑时选"无分类"要清掉旧的 category 标记。
        body["extendedProperties"] = {"private": {"category": ""}}
    location = str(payload.get("location") or "").strip()
    if location:
        body["location"] = location
    return body


def _create_event(ctx: Context, payload: Mapping[str, object]) -> dict[str, object]:
    """用 calendar 的令牌在指定日历新建日程；成功后让快照缓存失效。"""
    cal_id = str(payload.get("calendar_id") or "").strip()
    if not cal_id:
        raise PluginUiRpcInvalidRequest("请选择一个日历")
    known = {str(c["id"]) for c in (_source._cache or {}).get("calendars", [])}
    if known and cal_id not in known:
        raise PluginUiRpcInvalidRequest("所选日历不在列表中，请刷新后重试")
    body = _build_event_body(payload)
    token = _access_token(ctx)
    created = _http_json(
        f"{CALENDAR_API}/calendars/{quote(cal_id, safe='')}/events",
        method="POST",
        body=json.dumps(body).encode("utf-8"),
        headers={"Authorization": f"Bearer {token}"},
    )
    _source._cache = None
    return {"ok": True, "id": str(created.get("id") or ""), "summary": str(body.get("summary") or "")}


def _update_event(ctx: Context, payload: Mapping[str, object]) -> dict[str, object]:
    """编辑一条日程：PATCH 原事件，成功后让快照缓存失效。"""
    cal_id = str(payload.get("calendar_id") or "").strip()
    event_id = str(payload.get("event_id") or "").strip()
    if not cal_id or not event_id:
        raise PluginUiRpcInvalidRequest("编辑日程缺少日历或事件 ID")
    body = _build_event_body(payload)
    token = _access_token(ctx)
    url = f"{CALENDAR_API}/calendars/{quote(cal_id, safe='')}/events/{quote(event_id, safe='')}"
    updated = _http_json(
        url, method="PATCH",
        body=json.dumps(body).encode("utf-8"),
        headers={"Authorization": f"Bearer {token}"},
    )
    _source._cache = None
    return {"ok": True, "id": str(updated.get("id") or event_id), "summary": str(body.get("summary") or "")}


def _delete_event(ctx: Context, payload: Mapping[str, object]) -> dict[str, object]:
    """删除一条日程。DELETE 成功返回空 body，不能用 _http_json 解析。"""
    cal_id = str(payload.get("calendar_id") or "").strip()
    event_id = str(payload.get("event_id") or "").strip()
    if not cal_id or not event_id:
        raise PluginUiRpcInvalidRequest("删除日程缺少日历或事件 ID")
    token = _access_token(ctx)
    url = f"{CALENDAR_API}/calendars/{quote(cal_id, safe='')}/events/{quote(event_id, safe='')}"
    req = Request(url, method="DELETE", headers={"Authorization": f"Bearer {token}"})
    try:
        with urlopen(req, timeout=20) as response:
            response.read()  # 成功是 204/空 body，读完即确认
    except HTTPError as error:
        detail = error.read().decode("utf-8", "replace")[:300]
        if error.code == 404:
            raise RuntimeError("日程已不存在（可能已在别处删除）") from error
        raise RuntimeError(f"删除日程失败：Google 日历 API {error.code}: {detail}") from error
    except (URLError, TimeoutError) as error:
        raise RuntimeError(f"删除日程失败：{error}") from error
    _source._cache = None
    return {"ok": True, "id": event_id}


_source = GanttSource()


async def apply(ctx: Context) -> None:
    async def query(method: str, payload: dict[str, object], *, session_id, turn_id):
        if method in ("snapshot", "range"):
            return await _source.snapshot(
                ctx, start=payload.get("start"), end=payload.get("end"),
                refresh=bool(payload.get("refresh")),
            )
        if method == "refresh":
            return await _source.snapshot(
                ctx, start=payload.get("start"), end=payload.get("end"), refresh=True,
            )
        if method == "create":
            return await asyncio.to_thread(_create_event, ctx, payload)
        if method == "update":
            return await asyncio.to_thread(_update_event, ctx, payload)
        if method == "delete":
            return await asyncio.to_thread(_delete_event, ctx, payload)
        if method == "summary":
            try:
                data = await _source.snapshot(ctx)
                return {"ready": True, "badge": {"text": str(len(data["events"])), "alert": False}}
            except Exception:
                return {"ready": False}
        raise PluginUiRpcInvalidRequest(f"gantt 面板不支持的方法：{method}")

    async def mount_panel(ui_ctx: Context) -> None:
        _ = await ui_ctx.require(UI_SLOTS).register_plugin_ui(
            ui_ctx,
            PluginUiDefinition(module="plugin_ui.js", stylesheet="plugin_ui.css", slots=("sidebar.panels",)),
            query=query,
        )

    _ = await ctx.inject((UI_SLOTS,), mount_panel, name="gantt-panel-ui")
