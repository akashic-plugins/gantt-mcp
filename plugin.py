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
        s_str, e_str = s_inst.isoformat(), e_inst.isoformat()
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


# ---- 快照（带短时缓存） --------------------------------------------------

class GanttSource:
    def __init__(self) -> None:
        self._cache: dict[str, object] | None = None
        self._cached_at = 0.0

    async def snapshot(self, ctx: Context) -> dict[str, object]:
        now = time.monotonic()
        if self._cache is not None and now - self._cached_at < 30:
            return self._cache
        result = await asyncio.to_thread(self._fetch, ctx)
        self._cache = result
        self._cached_at = now
        return result

    def _fetch(self, ctx: Context) -> dict[str, object]:
        tz = datetime.now(timezone.utc).astimezone().tzinfo or timezone.utc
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
        start = today - timedelta(days=30)
        end = today + timedelta(days=120)
        params = urlencode({
            "timeMin": datetime(start.year, start.month, start.day, tzinfo=tz).isoformat(),
            "timeMax": datetime(end.year, end.month, end.day, tzinfo=tz).isoformat(),
            "singleEvents": "true",
            "orderBy": "startTime",
            "maxResults": "500",
        })
        events: list[dict[str, object]] = []
        for cal in calendars:
            cal_id = str(cal["id"])
            url = f"{CALENDAR_API}/calendars/{quote(cal_id, safe='')}/events?{params}"
            try:
                payload = _http_json(url, headers=headers)
            except RuntimeError:
                continue
            for raw in payload.get("items") or []:
                if isinstance(raw, Mapping):
                    ev = _normalize(raw, cal_id=cal_id, cal_name=str(cal["name"]),
                                    cal_color=str(cal["color"]), tz=tz)
                    if ev is not None:
                        events.append(ev)
        events.sort(key=lambda e: (float(e["start_ts"]), str(e["summary"])))
        return {
            "ready": True,
            "fetched_at": time.strftime("%Y-%m-%d %H:%M:%S"),
            "window_start": start.isoformat(),
            "window_end": end.isoformat(),
            "calendars": calendars,
            "events": events,
        }


def _create_event(ctx: Context, payload: Mapping[str, object]) -> dict[str, object]:
    """用 calendar 的令牌在指定日历新建日程；成功后让快照缓存失效。"""
    summary = str(payload.get("summary") or "").strip()
    if not summary:
        raise PluginUiRpcInvalidRequest("日程标题不能为空")
    cal_id = str(payload.get("calendar_id") or "").strip()
    if not cal_id:
        raise PluginUiRpcInvalidRequest("请选择一个日历")
    known = {str(c["id"]) for c in (_source._cache or {}).get("calendars", [])}
    if known and cal_id not in known:
        raise PluginUiRpcInvalidRequest("所选日历不在列表中，请刷新后重试")

    all_day = bool(payload.get("all_day"))
    start_raw = str(payload.get("start") or "").strip()
    end_raw = str(payload.get("end") or "").strip()
    if not start_raw:
        raise PluginUiRpcInvalidRequest("请填写开始日期")
    tz = datetime.now(timezone.utc).astimezone().tzinfo or timezone.utc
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
    location = str(payload.get("location") or "").strip()
    if location:
        body["location"] = location

    token = _access_token(ctx)
    created = _http_json(
        f"{CALENDAR_API}/calendars/{quote(cal_id, safe='')}/events",
        method="POST",
        body=json.dumps(body).encode("utf-8"),
        headers={"Authorization": f"Bearer {token}"},
    )
    _source._cache = None
    return {"ok": True, "id": str(created.get("id") or ""), "summary": summary}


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
            return await _source.snapshot(ctx)
        if method == "refresh":
            _source._cache = None
            return await _source.snapshot(ctx)
        if method == "create":
            return await asyncio.to_thread(_create_event, ctx, payload)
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
