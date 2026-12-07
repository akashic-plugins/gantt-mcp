"""gantt-mcp —— 把 Google 日历的日程画成侧栏甘特图。

复用 calendar-mcp 已保存的 OAuth 令牌（只读），用标准库直接调 Google Calendar
REST API；日历数据的解析与分类着色沿用作者 calendar 插件的形状，保持视觉一致。
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import logging
import re
import threading
import time
from collections.abc import Mapping
from dataclasses import dataclass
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
logger = logging.getLogger(__name__)
TOKEN_REL = Path("plugin-data") / "calendar-github" / ".gcp-saved-tokens.json"
PALETTE = ("sky", "sage", "lavender", "sand", "rose", "slate", "teal", "orange")
# 与 plugin_ui.css 里 cal-c-*/cat-c-* 的基色一致，用来把 Google 的 backgroundColor 映射到最近色板。
PALETTE_HEX = {
    "sky": (0x38, 0xBD, 0xF8),
    "sage": (0x34, 0xD3, 0x99),
    "lavender": (0xA7, 0x8B, 0xFA),
    "sand": (0xFB, 0xBF, 0x24),
    "rose": (0xFB, 0x71, 0x85),
    "slate": (0x94, 0xA3, 0xB8),
    "teal": (0x2D, 0xD4, 0xBF),
    "orange": (0xFB, 0x92, 0x3C),
}
# Google Calendar calendarList colorId (1..24) 映射，与 calendar 插件保持一致
_GOOGLE_COLOR_MAP: dict[str, str] = {
    "1": "lavender", "2": "sage", "3": "lavender", "4": "rose",
    "5": "sand", "6": "orange", "7": "teal", "8": "slate",
    "9": "sky", "10": "sage", "11": "rose", "12": "sage",
    "13": "teal", "14": "sky", "15": "sky", "16": "lavender",
    "17": "lavender", "18": "rose", "19": "sand", "20": "orange",
    "21": "slate", "22": "rose", "23": "lavender", "24": "slate",
}
BEIJING = timezone(timedelta(hours=8))  # 全插件统一用北京时间：派生字段、排序、创建都按 UTC+8

# 视口驱动的时间窗口：按需拉取请求视口 [start, end] 及其两侧缓冲，支持任意年份跳转。
WINDOW_PAST_DAYS = 30
WINDOW_FUTURE_DAYS = 120
WINDOW_PAD_DAYS = 14
MAX_FETCH_SPAN_DAYS = 540
SNAPSHOT_TTL = 30.0        # 秒，覆盖同视口请求时的缓存有效期
CACHE_MAX_WINDOWS = 8      # 最多保留最近访问的 8 个时间窗快照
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

# Google 官方「中国节假日」日历：算法生成、覆盖任意年份，可按 ID 直接读，无需订阅。
CN_HOLIDAY_CAL_SOURCE = "zh-cn.china#holiday@group.v.calendar.google.com"

# 只保留真正放假的节日（滤掉植树节/七夕/教师节/圣诞这类纪念日）。
# 按顺序匹配，更具体的放前面；值 = 横条上显示的名称（与内置官方数据同一套叫法）。
CN_HOLIDAY_LABEL_RULES = (
    ("黄金周 (国庆节)", "国庆节"),
    ("国庆", "国庆节"),
    ("黄金周", "春节"),          # 裸「黄金周」只出现在春节
    ("Spring Festival", "春节"),  # 春节最后一天有时是英文名
    ("除夕", "春节"),
    ("春节", "春节"),
    ("元旦", "元旦"),
    ("清明", "清明节"),
    ("劳动节", "劳动节"),
    ("端午", "端午节"),
    ("中秋", "中秋节"),
)

_EXPLICIT_CAT = re.compile(r"\[category:([^\]]+)\]")
_TOKEN_LOCK = threading.Lock()
_MEMORY_TOKENS: dict[Path, tuple[str, datetime]] = {}


class _ApiHttpError(RuntimeError):
    def __init__(self, code: int, message: str) -> None:
        super().__init__(message)
        self.code = code


# ---- token 与 Google API -------------------------------------------------

def _token_path(ctx: Context) -> Path:
    """定位 calendar 插件的令牌文件。

    优先用 Core 给的 runtime.workspace；只有在拿不到 runtime 时才从 data_root
    反推（data_root = <workspace>/plugin-data/gantt-github，上两级是 workspace）。
    """
    runtime = getattr(ctx, "runtime", None)
    workspace = getattr(runtime, "workspace", None)
    if workspace is None:
        workspace = Path(ctx.data_root).parent.parent
    return Path(workspace) / TOKEN_REL


def _load_token(path: Path) -> dict[str, object]:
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
        raise _ApiHttpError(error.code, f"Google 日历 API {error.code}: {detail}") from error
    except (URLError, TimeoutError, ValueError) as error:
        raise RuntimeError(f"Google 日历 API 请求失败：{error}") from error
    return payload if isinstance(payload, dict) else {}


def _parse_token_expiry(value: object) -> datetime | None:
    if not isinstance(value, str) or not value:
        return None
    try:
        dt = datetime.fromisoformat(value.replace("Z", "+00:00"))
        return dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)
    except ValueError:
        return None


def _access_token(ctx: Context, *, force_refresh: bool = False) -> str:
    """只读 calendar 的令牌文件；过期则在进程内存内加锁刷新，不回写跨插件文件。"""
    path = _token_path(ctx)
    with _TOKEN_LOCK:
        now = datetime.now(timezone.utc)
        margin = timedelta(minutes=2)

        if not force_refresh:
            cached = _MEMORY_TOKENS.get(path)
            if cached and cached[1] > now + margin:
                return cached[0]

        token = _load_token(path)
        access = str(token.get("token") or "")
        disk_exp = _parse_token_expiry(token.get("expiry"))
        if not force_refresh and access and disk_exp and disk_exp > now + margin:
            _MEMORY_TOKENS[path] = (access, disk_exp)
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
            _MEMORY_TOKENS.pop(path, None)
            raise RuntimeError(f"刷新日历令牌失败，请在「Google 日历」插件里重新授权：{error}") from error
        new_access = str(grant.get("access_token") or "")
        if not new_access:
            _MEMORY_TOKENS.pop(path, None)
            raise RuntimeError("刷新日历令牌失败：没有拿到 access_token")
        expires_in = int(grant.get("expires_in") or 3600)
        exp = datetime.now(timezone.utc) + timedelta(seconds=max(60, expires_in))
        _MEMORY_TOKENS[path] = (new_access, exp)
        return new_access


# ---- 事件规范化（沿用 calendar 插件字段） --------------------------------

def _parse_iso(value: str, tz) -> datetime | None:
    try:
        dt = datetime.fromisoformat(value.replace("Z", "+00:00"))
        return dt if dt.tzinfo else dt.replace(tzinfo=tz)
    except ValueError:
        return None


def _parse_date_prefix(value: object) -> date | None:
    if not isinstance(value, str) or len(value) < 10:
        return None
    try:
        return date.fromisoformat(value[:10])
    except ValueError:
        return None


def _parse_hex_color(value: object) -> tuple[int, int, int] | None:
    if not isinstance(value, str):
        return None
    text = value.strip().lstrip("#")
    if len(text) != 6:
        return None
    try:
        return int(text[0:2], 16), int(text[2:4], 16), int(text[4:6], 16)
    except ValueError:
        return None


def _color_distance(a: tuple[int, int, int], b: tuple[int, int, int]) -> int:
    return sum((x - y) ** 2 for x, y in zip(a, b))


def _color_key(cal_id: str, color_id: str | None, background: str | None = None) -> str:
    """把一个日历映射到 8 色色板。

    优先用 Google 返回的 backgroundColor（用户在日历设置里真实选的颜色）取最近色板色；
    其次查 Google colorId 表（1..24，避免 3 与 11 取模撞色）；都没有就按日历 ID 稳定哈希。
    """
    rgb = _parse_hex_color(background)
    if rgb is not None:
        return min(PALETTE, key=lambda name: _color_distance(rgb, PALETTE_HEX[name]))
    if color_id and color_id in _GOOGLE_COLOR_MAP:
        return _GOOGLE_COLOR_MAP[color_id]
    if color_id and color_id.isdigit():
        return PALETTE[int(color_id) % len(PALETTE)]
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
        sd = _parse_date_prefix(s_date)
        if sd is None:
            return None
        ed = _parse_date_prefix(e_date) or (sd + timedelta(days=1))
        if ed <= sd:
            ed = sd + timedelta(days=1)
        s_str, e_str = sd.isoformat(), ed.isoformat()
        s_inst = datetime(sd.year, sd.month, sd.day, tzinfo=tz)
        e_inst = datetime(ed.year, ed.month, ed.day, tzinfo=tz)
    elif isinstance(s_dt, str):
        s_inst = _parse_iso(s_dt, tz)
        if s_inst is None:
            return None
        e_inst = _parse_iso(e_dt, tz) if isinstance(e_dt, str) else None
        if e_inst is None:
            e_inst = s_inst + timedelta(minutes=30)
        if e_inst <= s_inst:
            e_inst = s_inst + timedelta(minutes=15)
        s_str, e_str = s_inst.astimezone(tz).isoformat(), e_inst.astimezone(tz).isoformat()
    else:
        return None

    description = str(raw.get("description") or "").strip()
    explicit = ""
    has_private_cat = False
    ext = raw.get("extendedProperties")
    if isinstance(ext, Mapping):
        priv = ext.get("private")
        if isinstance(priv, Mapping) and isinstance(priv.get("category"), str):
            has_private_cat = True
            explicit = priv["category"].strip()
    if not has_private_cat and not explicit:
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


def _builtin_holidays(start: date, end: date, tz) -> list[dict[str, object]]:
    """把落在 [start, end) 窗口内的内置中国节假日转成与 _normalize 同形状的事件。"""
    out: list[dict[str, object]] = []
    for holiday_name, s_raw, e_raw in CN_HOLIDAYS_2027:
        sd = date.fromisoformat(s_raw)
        ed_exclusive = date.fromisoformat(e_raw) + timedelta(days=1)  # Google 全天 end 是 exclusive
        if ed_exclusive <= start or sd >= end:
            continue
        s_inst = datetime(sd.year, sd.month, sd.day, tzinfo=tz)
        e_inst = datetime(ed_exclusive.year, ed_exclusive.month, ed_exclusive.day, tzinfo=tz)
        out.append({
            "id": f"{CN_HOLIDAY_CAL_ID}:{holiday_name}",
            "calendar_id": CN_HOLIDAY_CAL_ID,
            "calendar_name": CN_HOLIDAY_CAL_NAME,
            "color": "orange",
            "summary": holiday_name,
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


def _official_holiday_days() -> set[date]:
    """内置官方放假安排覆盖的日期，用于覆盖 Google 的粗粒度数据。"""
    days: set[date] = set()
    for _, s_raw, e_raw in CN_HOLIDAYS_2027:
        day = date.fromisoformat(s_raw)
        last = date.fromisoformat(e_raw)
        while day <= last:
            days.add(day)
            day += timedelta(days=1)
    return days


def _holiday_label(summary: str) -> str | None:
    for token, label in CN_HOLIDAY_LABEL_RULES:
        if token in summary:
            return label
    return None


def _fetch_holiday_items(headers: dict[str, str], start: date, end: date) -> list[object]:
    """读 Google 官方中国节假日日历在该窗口内的事件。"""
    params = {
        "timeMin": datetime(start.year, start.month, start.day, tzinfo=BEIJING).isoformat(),
        "timeMax": datetime(end.year, end.month, end.day, tzinfo=BEIJING).isoformat(),
        "singleEvents": "true",
        "orderBy": "startTime",
        "maxResults": "2500",
    }
    url = f"{CALENDAR_API}/calendars/{quote(CN_HOLIDAY_CAL_SOURCE, safe='')}/events?{urlencode(params)}"
    payload = _http_json(url, headers=headers)
    return list(payload.get("items") or [])


def _google_holidays(items: list[object], start: date, end: date, tz,
                     skip: set[date]) -> list[dict[str, object]]:
    """把 Google 节假日按名称归类、合并连续天，生成与 _normalize 同形状的事件。

    - 只留 CN_HOLIDAY_LABEL_RULES 能识别的节日，纪念日（植树节/七夕等）直接丢。
    - 连续的天合并成一段（如春节 2/5~2/13 画一根条；中秋落在国庆里就并成一根条并列标注）。
    - skip 里的日期（官方已公布、范围更准）跳过，避免和内置数据重复。
    """
    days: dict[date, str] = {}
    for raw in items:
        if not isinstance(raw, Mapping):
            continue
        label = _holiday_label(str(raw.get("summary") or ""))
        if label is None:
            continue
        raw_start = raw.get("start") or {}
        raw_day = str(raw_start.get("date") or str(raw_start.get("dateTime") or "")[:10])
        try:
            day = date.fromisoformat(raw_day[:10])
        except ValueError:
            continue
        if day in skip or day < start or day >= end:
            continue
        days.setdefault(day, label)

    # 按日期连续性分段：相邻天并成一段，若段内混了不同节日（如中秋落在国庆假期里）就并列标注。
    segs: list[list[object]] = []  # [start, end_exclusive, [labels]]
    for day in sorted(days):
        label = days[day]
        if segs and segs[-1][1] == day:
            segs[-1][1] = day + timedelta(days=1)
            if label not in segs[-1][2]:
                segs[-1][2].append(label)
        else:
            segs.append([day, day + timedelta(days=1), [label]])

    out: list[dict[str, object]] = []
    for seg_start, seg_end, seg_labels in segs:
        name = f"{'、'.join(seg_labels)}·{seg_start.year}"
        out.append({
            "id": f"{CN_HOLIDAY_CAL_ID}:{name}:{seg_start.isoformat()}",
            "calendar_id": CN_HOLIDAY_CAL_ID,
            "calendar_name": CN_HOLIDAY_CAL_NAME,
            "color": "orange",
            "summary": name,
            "location": "",
            "description": "来自 Google 中国节假日日历（算法生成，可能不含调休拼假）",
            "html_link": "",
            "all_day": True,
            "start": seg_start.isoformat(),
            "end": seg_end.isoformat(),
            "start_ts": datetime(seg_start.year, seg_start.month, seg_start.day, tzinfo=tz).timestamp(),
            "end_ts": datetime(seg_end.year, seg_end.month, seg_end.day, tzinfo=tz).timestamp(),
            "explicit_category": "",
        })
    return out


# ---- 视口窗口快照（多窗口有限缓存） ----------------------------------------

@dataclass
class _CachedWindow:
    start: date
    end: date
    fetched_at: float
    payload: dict[str, object]


class GanttSource:
    def __init__(self) -> None:
        self._windows: list[_CachedWindow] = []
        self._calendars: list[dict[str, object]] = []
        self._inflight: list[tuple[date, date, asyncio.Task[dict[str, object]]]] = []

    @staticmethod
    def _parse_day(value: object) -> date | None:
        return _parse_date_prefix(value)

    def invalidate(self) -> None:
        self._windows.clear()

    def known_calendars(self) -> set[str]:
        return {str(c["id"]) for c in self._calendars}

    @staticmethod
    def _resolve_bounds(start: object, end: object) -> tuple[date, date]:
        today = datetime.now(BEIJING).date()
        need_start = GanttSource._parse_day(start)
        need_end = GanttSource._parse_day(end)
        if need_start is None and need_end is None:
            need_start = today - timedelta(days=WINDOW_PAST_DAYS)
            need_end = today + timedelta(days=WINDOW_FUTURE_DAYS)
        elif need_start is None:
            assert need_end is not None
            need_start = need_end - timedelta(days=WINDOW_PAST_DAYS + WINDOW_FUTURE_DAYS)
        elif need_end is None:
            need_end = need_start + timedelta(days=WINDOW_PAST_DAYS + WINDOW_FUTURE_DAYS)
        if need_end <= need_start:
            need_end = need_start + timedelta(days=1)
        if (need_end - need_start).days > MAX_FETCH_SPAN_DAYS:
            raise PluginUiRpcInvalidRequest(f"单次时间跨度不能超过 {MAX_FETCH_SPAN_DAYS} 天")
        return need_start, need_end

    def _find_cached(self, need_start: date, need_end: date, now: float) -> dict[str, object] | None:
        # 丢弃已过期的缓存，从最近使用往旧找覆盖 [need_start, need_end] 的条目
        fresh: list[_CachedWindow] = [
            entry for entry in self._windows
            if now - entry.fetched_at < SNAPSHOT_TTL
        ]
        self._windows = fresh
        for idx in range(len(fresh) - 1, -1, -1):
            entry = fresh[idx]
            if entry.start <= need_start and entry.end >= need_end:
                fresh.append(fresh.pop(idx))
                return entry.payload
        return None

    async def snapshot(self, ctx: Context, *, start: object = None, end: object = None,
                       refresh: bool = False) -> dict[str, object]:
        need_start, need_end = self._resolve_bounds(start, end)
        now = time.monotonic()

        if refresh:
            self._windows.clear()
        else:
            hit = self._find_cached(need_start, need_end, now)
            if hit is not None:
                return hit
            for inf_start, inf_end, task in self._inflight:
                if not task.done() and inf_start <= need_start and inf_end >= need_end:
                    return await task

        fetch_start = need_start - timedelta(days=WINDOW_PAD_DAYS)
        fetch_end = need_end + timedelta(days=WINDOW_PAD_DAYS)
        task = asyncio.create_task(asyncio.to_thread(self._fetch, ctx, fetch_start, fetch_end))
        entry = (fetch_start, fetch_end, task)
        self._inflight.append(entry)
        try:
            result = await task
            self._calendars = list(result.get("calendars", []))
            self._windows.append(_CachedWindow(
                start=fetch_start,
                end=fetch_end,
                fetched_at=time.monotonic(),
                payload=result,
            ))
            if len(self._windows) > CACHE_MAX_WINDOWS:
                self._windows = self._windows[-CACHE_MAX_WINDOWS:]
            return result
        finally:
            self._inflight = [item for item in self._inflight if item[2] is not task]

    def _fetch(self, ctx: Context, start: date, end: date) -> dict[str, object]:
        tz = BEIJING
        token = _access_token(ctx)
        headers = {"Authorization": f"Bearer {token}"}

        try:
            cal_payload = _http_json(f"{CALENDAR_API}/users/me/calendarList", headers=headers)
        except _ApiHttpError as error:
            if error.code == 401:
                token = _access_token(ctx, force_refresh=True)
                headers = {"Authorization": f"Bearer {token}"}
                cal_payload = _http_json(f"{CALENDAR_API}/users/me/calendarList", headers=headers)
            else:
                raise

        calendars: list[dict[str, object]] = []
        for item in cal_payload.get("items") or []:
            if not isinstance(item, Mapping) or item.get("deleted") or item.get("hidden"):
                continue
            cal_id = str(item.get("id") or "").strip()
            if not cal_id:
                continue
            primary = bool(item.get("primary"))
            cal_name = str(item.get("summaryOverride") or item.get("summary") or cal_id).strip()
            raw_color_id = item.get("colorId")
            color_id = str(raw_color_id) if raw_color_id else None
            background = str(item.get("backgroundColor") or "").strip() or None
            calendars.append({
                "id": cal_id,
                "name": cal_name,
                "primary": primary,
                "color": _color_key(cal_id, color_id, background),
            })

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
                except _ApiHttpError as error:
                    if error.code == 401:
                        raise RuntimeError("日历授权已失效，请在「Google 日历」插件里重新授权") from error
                    break  # 单个只读/故障日历跳过，不影响其余
                except RuntimeError:
                    break
                for raw in payload.get("items") or []:
                    if isinstance(raw, Mapping):
                        ev = _normalize(raw, cal_id=cal_id, cal_name=str(cal["name"]),
                                        cal_color=str(cal["color"]), tz=tz)
                        if ev is not None:
                            events.append(ev)
                page_token = str(payload.get("nextPageToken") or "") or None
                if not page_token:
                    break

        # 中国节假日：先取 Google 官方日历（覆盖任意年份），再用已公布年份的官方安排覆盖
        holiday_events = _builtin_holidays(start, end, tz)
        try:
            items = _fetch_holiday_items(headers, start, end)
            holiday_events.extend(
                _google_holidays(items, start, end, tz, _official_holiday_days())
            )
        except Exception:
            # 读不到外部日历就只用内置数据，不影响面板；留一条日志方便排查
            logger.warning("读取 Google 中国节假日日历失败，退回内置数据", exc_info=True)
        events.extend(holiday_events)
        calendars.append({
            "id": CN_HOLIDAY_CAL_ID,
            "name": CN_HOLIDAY_CAL_NAME,
            "primary": False,
            "color": "orange",
        })
        events.sort(key=lambda e: (float(e["start_ts"]), str(e["summary"])))
        return {
            "ready": True,
            "fetched_at": datetime.now(tz).strftime("%Y-%m-%d %H:%M:%S"),
            "window_start": start.isoformat(),
            "window_end": end.isoformat(),
            "calendars": calendars,
            "events": events,
        }


def _reject_builtin_calendar(cal_id: str) -> None:
    if cal_id == CN_HOLIDAY_CAL_ID or cal_id.endswith("@builtin"):
        raise PluginUiRpcInvalidRequest("内置节假日日历为只读，无法新增、修改或删除")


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
        sd = _parse_date_prefix(start_raw)
        ed = _parse_date_prefix(end_raw or start_raw)
        if sd is None or ed is None:
            raise PluginUiRpcInvalidRequest("日期格式不正确")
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
    if "location" in payload:
        body["location"] = str(payload.get("location") or "").strip()
    if "description" in payload:
        # Google 侧上限较大，但面板只展示前 1200 字，这里也按此截断避免无谓写入
        body["description"] = str(payload.get("description") or "").strip()[:1200]
    return body


def _authorized_json(ctx: Context, url: str, *, method: str = "GET",
                     body: bytes | None = None) -> dict[str, object]:
    """带令牌请求 Google；遇到 401 先强制刷新一次令牌再试。"""
    token = _access_token(ctx)
    try:
        return _http_json(url, method=method, body=body,
                          headers={"Authorization": f"Bearer {token}"})
    except _ApiHttpError as error:
        if error.code != 401:
            raise
    token = _access_token(ctx, force_refresh=True)
    return _http_json(url, method=method, body=body,
                      headers={"Authorization": f"Bearer {token}"})


def _authorized_delete(ctx: Context, url: str) -> None:
    """DELETE 成功返回空 body，不能用 _http_json 解析；401 同样刷新一次再试。"""
    for force in (False, True):
        token = _access_token(ctx, force_refresh=force)
        req = Request(url, method="DELETE", headers={"Authorization": f"Bearer {token}"})
        try:
            with urlopen(req, timeout=20) as response:
                response.read()  # 成功是 204/空 body，读完即确认
            return
        except HTTPError as error:
            detail = error.read().decode("utf-8", "replace")[:300]
            if error.code == 401 and not force:
                continue
            if error.code == 404:
                raise RuntimeError("日程已不存在（可能已在别处删除）") from error
            raise RuntimeError(f"删除日程失败：Google 日历 API {error.code}: {detail}") from error
        except (URLError, TimeoutError) as error:
            raise RuntimeError(f"删除日程失败：{error}") from error


def _require_writable_calendar(source: GanttSource, cal_id: str) -> None:
    _reject_builtin_calendar(cal_id)
    known = source.known_calendars()
    if known and cal_id not in known:
        raise PluginUiRpcInvalidRequest("所选日历不在列表中，请刷新后重试")


def _create_event(ctx: Context, source: GanttSource, payload: Mapping[str, object]) -> dict[str, object]:
    """用 calendar 的令牌在指定日历新建日程；成功后让快照缓存失效。"""
    cal_id = str(payload.get("calendar_id") or "").strip()
    if not cal_id:
        raise PluginUiRpcInvalidRequest("请选择一个日历")
    _require_writable_calendar(source, cal_id)
    body = _build_event_body(payload)
    created = _authorized_json(
        ctx,
        f"{CALENDAR_API}/calendars/{quote(cal_id, safe='')}/events",
        method="POST",
        body=json.dumps(body).encode("utf-8"),
    )
    source.invalidate()
    return {"ok": True, "id": str(created.get("id") or ""), "summary": str(body.get("summary") or "")}


def _update_event(ctx: Context, source: GanttSource, payload: Mapping[str, object]) -> dict[str, object]:
    """编辑一条日程：PATCH 原事件，成功后让快照缓存失效。"""
    cal_id = str(payload.get("calendar_id") or "").strip()
    event_id = str(payload.get("event_id") or "").strip()
    if not cal_id or not event_id:
        raise PluginUiRpcInvalidRequest("编辑日程缺少日历或事件 ID")
    _require_writable_calendar(source, cal_id)
    body = _build_event_body(payload)
    url = f"{CALENDAR_API}/calendars/{quote(cal_id, safe='')}/events/{quote(event_id, safe='')}"
    updated = _authorized_json(ctx, url, method="PATCH", body=json.dumps(body).encode("utf-8"))
    source.invalidate()
    return {"ok": True, "id": str(updated.get("id") or event_id), "summary": str(body.get("summary") or "")}


def _delete_event(ctx: Context, source: GanttSource, payload: Mapping[str, object]) -> dict[str, object]:
    """删除一条日程。DELETE 成功返回空 body，不能用 _http_json 解析。"""
    cal_id = str(payload.get("calendar_id") or "").strip()
    event_id = str(payload.get("event_id") or "").strip()
    if not cal_id or not event_id:
        raise PluginUiRpcInvalidRequest("删除日程缺少日历或事件 ID")
    _require_writable_calendar(source, cal_id)
    url = f"{CALENDAR_API}/calendars/{quote(cal_id, safe='')}/events/{quote(event_id, safe='')}"
    _authorized_delete(ctx, url)
    source.invalidate()
    return {"ok": True, "id": event_id}


async def apply(ctx: Context) -> None:
    source = GanttSource()

    async def query(method: str, payload: dict[str, object], *, session_id, turn_id):
        if method in ("snapshot", "range"):
            return await source.snapshot(
                ctx, start=payload.get("start"), end=payload.get("end"),
                refresh=bool(payload.get("refresh")),
            )
        if method == "refresh":
            return await source.snapshot(
                ctx, start=payload.get("start"), end=payload.get("end"), refresh=True,
            )
        if method == "create":
            return await asyncio.to_thread(_create_event, ctx, source, payload)
        if method == "update":
            return await asyncio.to_thread(_update_event, ctx, source, payload)
        if method == "delete":
            return await asyncio.to_thread(_delete_event, ctx, source, payload)
        if method == "summary":
            try:
                data = await source.snapshot(ctx)
                # badge 只数真实日程，不含内置节假日，和面板"当前视口 N 项"的口径保持一致
                events = data.get("events") or []
                count = sum(1 for e in events if e.get("calendar_id") != CN_HOLIDAY_CAL_ID)
                return {"ready": True, "badge": {"text": str(count), "alert": False}}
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
