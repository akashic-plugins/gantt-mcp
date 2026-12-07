from __future__ import annotations

import asyncio
import json
import sys
import tempfile
import threading
import types
import unittest
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

# 允许在未安装 akashic-agent 全部第三方依赖的环境下也能独立运行单元测试
if "agent.plugin_composition" not in sys.modules:
    agent_mod = types.ModuleType("agent")
    comp_mod = types.ModuleType("agent.plugin_composition")

    class Context:  # pragma: no cover - test stub
        pass

    comp_mod.Context = Context
    agent_mod.plugin_composition = comp_mod
    sys.modules["agent"] = agent_mod
    sys.modules["agent.plugin_composition"] = comp_mod

if "plugins.ui.contract" not in sys.modules:
    plugins_mod = types.ModuleType("plugins")
    ui_mod = types.ModuleType("plugins.ui")
    contract_mod = types.ModuleType("plugins.ui.contract")

    class PluginUiDefinition:
        def __init__(self, **kwargs):
            self.kwargs = kwargs

    class PluginUiRpcInvalidRequest(Exception):
        pass

    contract_mod.UI_SLOTS = object()
    contract_mod.PluginUiDefinition = PluginUiDefinition
    contract_mod.PluginUiRpcInvalidRequest = PluginUiRpcInvalidRequest
    ui_mod.contract = contract_mod
    plugins_mod.ui = ui_mod
    sys.modules["plugins"] = plugins_mod
    sys.modules["plugins.ui"] = ui_mod
    sys.modules["plugins.ui.contract"] = contract_mod

import plugin  # noqa: E402


class _FakeResponse:
    def __init__(self, payload: object) -> None:
        self._raw = json.dumps(payload).encode("utf-8")

    def read(self) -> bytes:
        return self._raw

    def __enter__(self):
        return self

    def __exit__(self, *args):
        return False


class _FakeCtx:
    def __init__(self, workspace: Path) -> None:
        self.data_root = str(workspace / "plugin-data" / "gantt-github")


def _write_token(workspace: Path, *, expiry: datetime | None = None, access: str = "tok-fresh") -> Path:
    path = workspace / plugin.TOKEN_REL
    path.parent.mkdir(parents=True, exist_ok=True)
    exp = expiry or (datetime.now(timezone.utc) + timedelta(hours=1))
    data = {
        "token": access,
        "refresh_token": "ref-123",
        "client_id": "cid",
        "client_secret": "csec",
        "token_uri": "https://oauth2.googleapis.com/token",
        "expiry": exp.isoformat().replace("+00:00", "Z"),
    }
    path.write_text(json.dumps(data), encoding="utf-8")
    return path


class GanttBackendTests(unittest.TestCase):
    def setUp(self) -> None:
        plugin._MEMORY_TOKENS.clear()
        self.tmp = tempfile.TemporaryDirectory()
        self.workspace = Path(self.tmp.name)
        self.ctx = _FakeCtx(self.workspace)
        _write_token(self.workspace)

    def tearDown(self) -> None:
        plugin._MEMORY_TOKENS.clear()
        self.tmp.cleanup()

    def test_viewport_window_does_not_monotonically_expand_to_2030(self) -> None:
        source = plugin.GanttSource()
        seen_ranges: list[tuple[str, str]] = []

        def fake_http(url: str, **kwargs):
            if "zh-cn.china" in url:
                return {"items": []}
            if url.endswith("/calendarList"):
                return {"items": [{"id": "primary@example.com", "summary": "主日历", "primary": True}]}
            if "/events?" in url:
                from urllib.parse import parse_qs, urlparse
                qs = parse_qs(urlparse(url).query)
                seen_ranges.append((qs["timeMin"][0][:10], qs["timeMax"][0][:10]))
                t_min = qs["timeMin"][0][:10]
                if t_min.startswith("2030"):
                    return {
                        "items": [{
                            "id": "ev-2030",
                            "summary": "2030 规划",
                            "start": {"date": "2030-05-01"},
                            "end": {"date": "2030-05-03"},
                        }]
                    }
                return {
                    "items": [{
                        "id": "ev-now",
                        "summary": "本周会议",
                        "start": {"date": datetime.now(plugin.BEIJING).date().isoformat()},
                        "end": {"date": (datetime.now(plugin.BEIJING).date() + timedelta(days=1)).isoformat()},
                    }]
                }
            return {}

        async def scenario():
            with patch.object(plugin, "_http_json", side_effect=fake_http):
                snap_today = await source.snapshot(self.ctx)
                snap_2030 = await source.snapshot(self.ctx, start="2030-04-01", end="2030-07-01")
                # 跳回今天（例如 summary）应直接命中今天窗口缓存，不会去拉 2026..2030
                snap_today_2 = await source.snapshot(self.ctx)
                # 再次查询 2030 子窗口也应命中 2030 缓存
                snap_2030_sub = await source.snapshot(self.ctx, start="2030-04-15", end="2030-06-15")
            return snap_today, snap_2030, snap_today_2, snap_2030_sub

        s_today, s_2030, s_today2, s_2030_sub = asyncio.run(scenario())

        self.assertEqual(len(seen_ranges), 2)
        # 第一次拉取今天窗口，第二次只拉 2030 窗口（前后各 pad 14 天）
        self.assertEqual(seen_ranges[1], ("2030-03-18", "2030-07-15"))
        self.assertTrue(any(e["id"] == "ev-2030" for e in s_2030["events"]))
        # 2030 窗口内不应混入 2027 中国节假日
        self.assertFalse(any(e["calendar_id"] == plugin.CN_HOLIDAY_CAL_ID for e in s_2030["events"]))
        self.assertIs(s_today, s_today2)
        self.assertIs(s_2030, s_2030_sub)

    def test_2027_holidays_only_injected_when_intersecting_window(self) -> None:
        source = plugin.GanttSource()

        def fake_http(url: str, **kwargs):
            if "zh-cn.china" in url:
                return {"items": []}
            if url.endswith("/calendarList"):
                return {"items": []}
            return {"items": []}

        async def run():
            with patch.object(plugin, "_http_json", side_effect=fake_http):
                oct_2027 = await source.snapshot(self.ctx, start="2027-09-20", end="2027-10-20")
                may_2030 = await source.snapshot(self.ctx, start="2030-05-01", end="2030-06-01")
            return oct_2027, may_2030

        oct_2027, may_2030 = asyncio.run(run())
        summaries_2027 = {e["summary"] for e in oct_2027["events"]}
        self.assertIn("国庆节·2027", summaries_2027)
        self.assertNotIn("春节·2027", summaries_2027)
        self.assertEqual(may_2030["events"], [])

    def test_concurrent_distinct_windows_do_not_cross_contaminate(self) -> None:
        source = plugin.GanttSource()
        barrier = threading.Barrier(2)

        def fake_http(url: str, **kwargs):
            if "zh-cn.china" in url:
                return {"items": []}
            if url.endswith("/calendarList"):
                return {"items": [{"id": "primary", "summary": "主", "primary": True}]}
            barrier.wait(timeout=3)
            if "2030" in url:
                return {"items": [{"id": "e2030", "summary": "2030", "start": {"date": "2030-05-01"}, "end": {"date": "2030-05-02"}}]}
            return {"items": [{"id": "e2026", "summary": "2026", "start": {"date": "2026-11-28"}, "end": {"date": "2026-11-29"}}]}

        async def run():
            with patch.object(plugin, "_http_json", side_effect=fake_http):
                r1, r2 = await asyncio.gather(
                    source.snapshot(self.ctx, start="2026-11-01", end="2026-12-01"),
                    source.snapshot(self.ctx, start="2030-05-01", end="2030-06-01"),
                )
            return r1, r2

        r1, r2 = asyncio.run(run())
        self.assertEqual([e["id"] for e in r1["events"]], ["e2026"])
        self.assertEqual([e["id"] for e in r2["events"]], ["e2030"])

    def test_reject_oversized_span_and_builtin_mutations(self) -> None:
        source = plugin.GanttSource()
        with self.assertRaises(plugin.PluginUiRpcInvalidRequest):
            asyncio.run(source.snapshot(self.ctx, start="2026-01-01", end="2030-01-01"))

        for fn in (plugin._create_event, plugin._update_event, plugin._delete_event):
            with self.assertRaises(plugin.PluginUiRpcInvalidRequest):
                fn(
                    self.ctx,
                    source,
                    {
                        "calendar_id": plugin.CN_HOLIDAY_CAL_ID,
                        "event_id": "x",
                        "summary": "假节",
                        "all_day": True,
                        "start": "2027-01-01",
                        "end": "2027-01-01",
                    },
                )

    def test_token_refresh_is_thread_safe_and_readonly_on_disk(self) -> None:
        path = _write_token(
            self.workspace,
            expiry=datetime.now(timezone.utc) - timedelta(minutes=10),
            access="expired-tok",
        )
        disk_before = path.read_text(encoding="utf-8")
        refresh_calls = 0
        count_lock = threading.Lock()

        def fake_urlopen(req, timeout=20):
            nonlocal refresh_calls
            with count_lock:
                refresh_calls += 1
            return _FakeResponse({"access_token": "new-mem-tok", "expires_in": 3600})

        results: list[str] = []
        start_gate = threading.Barrier(4)

        def worker():
            start_gate.wait(timeout=3)
            results.append(plugin._access_token(self.ctx))

        with patch.object(plugin, "urlopen", side_effect=fake_urlopen):
            threads = [threading.Thread(target=worker) for _ in range(4)]
            for t in threads:
                t.start()
            for t in threads:
                t.join(timeout=5)

        self.assertEqual(results, ["new-mem-tok"] * 4)
        self.assertEqual(refresh_calls, 1)
        self.assertEqual(path.read_text(encoding="utf-8"), disk_before)

    def test_normalize_drops_malformed_dates_and_respects_cleared_category(self) -> None:
        bad = plugin._normalize(
            {"id": "bad1", "summary": "坏日期", "start": {"dateTime": "not-a-date"}},
            cal_id="c1", cal_name="C1", cal_color="sky", tz=plugin.BEIJING,
        )
        self.assertIsNone(bad)

        cleared = plugin._normalize(
            {
                "id": "ev1",
                "summary": "普通事",
                "description": "[category:exam] 保留说明",
                "extendedProperties": {"private": {"category": ""}},
                "start": {"date": "2030-05-01"},
                "end": {"date": "2030-05-02"},
            },
            cal_id="c1", cal_name="C1", cal_color="sky", tz=plugin.BEIJING,
        )
        self.assertIsNotNone(cleared)
        assert cleared is not None
        self.assertEqual(cleared["explicit_category"], "")

    def test_lru_cache_eviction_limit(self) -> None:
        source = plugin.GanttSource()

        def fake_http(url: str, **kwargs):
            if "zh-cn.china" in url:
                return {"items": []}
            if url.endswith("/calendarList"):
                return {"items": []}
            return {"items": []}

        async def run():
            with patch.object(plugin, "_http_json", side_effect=fake_http):
                for yr in range(2025, 2036):
                    await source.snapshot(self.ctx, start=f"{yr}-05-01", end=f"{yr}-06-01")

        asyncio.run(run())
        self.assertEqual(len(source._windows), plugin.CACHE_MAX_WINDOWS)

    def test_create_update_invalidate_cache_and_apply_query_isolation(self) -> None:
        registered = []

        class FakeSlots:
            async def register_plugin_ui(self, ui_ctx, definition, *, query):
                registered.append((definition, query))
                return "undo"

        class FakeApplyCtx:
            def __init__(self, workspace: Path) -> None:
                self.data_root = str(workspace / "plugin-data" / "gantt-github")
                self._slots = FakeSlots()

            def require(self, key):
                return self._slots

            async def inject(self, deps, fn, *, name=""):
                await fn(self)
                return "handle"

        ctx = FakeApplyCtx(self.workspace)
        posted: list[tuple[str, dict[str, object]]] = []
        fetch_count = 0

        def fake_http(url: str, *, method: str = "GET", body=None, **kwargs):
            if "zh-cn.china" in url:
                return {"items": []}
            nonlocal fetch_count
            if method in ("POST", "PATCH"):
                posted.append((method, json.loads(body.decode("utf-8"))))
                return {"id": "ev-2030-new"}
            if url.endswith("/calendarList"):
                return {"items": [{"id": "primary", "summary": "主日历", "primary": True}]}
            if "/events?" in url:
                fetch_count += 1
                return {"items": []}
            return {}

        async def scenario():
            with patch.object(plugin, "_http_json", side_effect=fake_http):
                await plugin.apply(ctx)
                _defn, query = registered[0]
                await query("snapshot", {"start": "2030-05-01", "end": "2030-06-01"}, session_id=None, turn_id=None)
                self.assertEqual(fetch_count, 1)
                await query(
                    "create",
                    {
                        "calendar_id": "primary",
                        "summary": "2030 考试",
                        "all_day": True,
                        "start": "2030-05-10",
                        "end": "2030-05-11",
                        "category": "exam",
                        "location": "A101",
                    },
                    session_id=None,
                    turn_id=None,
                )
                # 创建成功后缓存应已失效，再次查同窗口会重拉
                await query("snapshot", {"start": "2030-05-01", "end": "2030-06-01"}, session_id=None, turn_id=None)
                self.assertEqual(fetch_count, 2)
                summary_res = await query("summary", {}, session_id=None, turn_id=None)
                self.assertTrue(summary_res["ready"])

        asyncio.run(scenario())
        self.assertEqual(posted[0][0], "POST")
        self.assertEqual(posted[0][1]["start"], {"date": "2030-05-10"})
        self.assertEqual(posted[0][1]["end"], {"date": "2030-05-12"})
        self.assertEqual(posted[0][1]["location"], "A101")


    def test_google_holidays_are_overridden_by_official_table(self) -> None:
        from datetime import date

        items = [
            {"summary": "除夕", "start": {"date": "2027-02-05"}},
            {"summary": "春节", "start": {"date": "2027-02-06"}},
            {"summary": "黄金周", "start": {"date": "2027-02-07"}},
            {"summary": "国庆节", "start": {"date": "2027-10-01"}},
        ]
        out = plugin._google_holidays(
            items, date(2027, 1, 1), date(2028, 1, 1), plugin.BEIJING,
            plugin._official_holiday_days(),
        )
        # 2027 已由内置官方安排覆盖，Google 这边不应再产出重复条
        self.assertEqual(out, [])

    def test_google_holidays_merge_days_and_drop_observances(self) -> None:
        from datetime import date

        items = [
            {"summary": "元旦", "start": {"date": "2028-01-01"}},
            {"summary": "除夕", "start": {"date": "2028-01-25"}},
            {"summary": "春节", "start": {"date": "2028-01-26"}},
            {"summary": "黄金周", "start": {"date": "2028-01-27"}},
            {"summary": "黄金周", "start": {"date": "2028-01-28"}},
            {"summary": "黄金周", "start": {"date": "2028-01-29"}},
            {"summary": "黄金周", "start": {"date": "2028-01-30"}},
            {"summary": "黄金周", "start": {"date": "2028-01-31"}},
            {"summary": "元宵节", "start": {"date": "2028-02-09"}},
            {"summary": "植树节", "start": {"date": "2028-03-12"}},
            {"summary": "圣诞节", "start": {"date": "2028-12-25"}},
            {"summary": "国庆节", "start": {"date": "2029-10-01"}},  # 窗口外
        ]
        out = plugin._google_holidays(
            items, date(2028, 1, 1), date(2029, 1, 1), plugin.BEIJING, set(),
        )
        spans = {e["summary"]: (e["start"], e["end"]) for e in out}
        self.assertEqual(spans.get("元旦·2028"), ("2028-01-01", "2028-01-02"))
        # 除夕 1/25 ~ 黄金周 1/31 连续，合并成一根条，end 为 exclusive
        self.assertEqual(spans.get("春节·2028"), ("2028-01-25", "2028-02-01"))
        self.assertEqual(len(out), 2)  # 纪念日与窗口外条目都被丢掉

    def test_build_event_body_includes_description(self) -> None:
        body = plugin._build_event_body({
            "summary": "写周报",
            "all_day": True,
            "start": "2026-12-05",
            "end": "2026-12-05",
            "category": "none",
            "location": "工位",
            "description": "第一段\n第二段",
        })
        self.assertEqual(body["description"], "第一段\n第二段")
        self.assertEqual(body["location"], "工位")
        # 超长描述按 1200 字截断
        long_body = plugin._build_event_body({
            "summary": "x", "all_day": True, "start": "2026-12-05", "end": "2026-12-05",
            "description": "字" * 2000,
        })
        self.assertEqual(len(long_body["description"]), 1200)

    def test_color_key_prefers_google_background_color(self) -> None:
        # 有 backgroundColor 时按真实选色映射到最近色板；无 backgroundColor 时查 _GOOGLE_COLOR_MAP，3 和 11 不再撞色
        self.assertEqual(plugin._color_key("c1", "11", "#fb7185"), "rose")
        self.assertEqual(plugin._color_key("c1", "3", "#38bdf8"), "sky")
        self.assertEqual(plugin._color_key("c1", None, "#3b82f6"), "sky")
        self.assertEqual(plugin._color_key("c1", "11"), "rose")
        self.assertEqual(plugin._color_key("c1", "3"), "lavender")
        self.assertNotEqual(plugin._color_key("c1", "3"), plugin._color_key("c1", "11"))
        self.assertEqual(plugin._color_key("c1", None), plugin._color_key("c1", None))
        self.assertIsNone(plugin._parse_hex_color("#12345"))
        self.assertIsNone(plugin._parse_hex_color(None))

    def test_token_path_prefers_runtime_workspace(self) -> None:
        class _Runtime:
            def __init__(self, ws: Path) -> None:
                self.workspace = ws

        class _CtxWithRuntime:
            def __init__(self, ws: Path) -> None:
                self.runtime = _Runtime(ws)
                self.data_root = "/wrong/layout/gantt"

        ws = self.workspace / "alt-ws"
        self.assertEqual(plugin._token_path(_CtxWithRuntime(ws)), ws / plugin.TOKEN_REL)

    def test_update_and_delete_reject_unknown_calendar(self) -> None:
        source = plugin.GanttSource()
        source._calendars = [{"id": "primary", "name": "主", "primary": True, "color": "sky"}]
        with self.assertRaises(plugin.PluginUiRpcInvalidRequest):
            plugin._update_event(self.ctx, source, {
                "calendar_id": "someone-else",
                "event_id": "ev1",
                "summary": "改期",
                "all_day": True,
                "start": "2026-12-05",
                "end": "2026-12-05",
            })
        with self.assertRaises(plugin.PluginUiRpcInvalidRequest):
            plugin._delete_event(self.ctx, source, {
                "calendar_id": "someone-else",
                "event_id": "ev1",
            })

    def test_authorized_json_retries_once_after_401(self) -> None:
        calls: list[str] = []

        def fake_token(ctx, *, force_refresh: bool = False) -> str:
            return "new" if force_refresh else "old"

        def fake_http(url, *, method: str = "GET", body=None, headers=None, **kwargs):
            calls.append(headers["Authorization"])
            if len(calls) == 1:
                raise plugin._ApiHttpError(401, "expired")
            return {"id": "ev-new"}

        with patch.object(plugin, "_access_token", side_effect=fake_token), \
             patch.object(plugin, "_http_json", side_effect=fake_http):
            out = plugin._authorized_json(self.ctx, "https://example.invalid/events",
                                          method="POST", body=b"{}")
        self.assertEqual(out, {"id": "ev-new"})
        self.assertEqual(calls, ["Bearer old", "Bearer new"])

    def test_summary_badge_excludes_builtin_holidays(self) -> None:
        registered = []

        class FakeSlots:
            async def register_plugin_ui(self, ui_ctx, definition, *, query):
                registered.append((definition, query))
                return "undo"

        class FakeApplyCtx:
            def __init__(self, workspace: Path) -> None:
                self.data_root = str(workspace / "plugin-data" / "gantt-github")
                self._slots = FakeSlots()

            def require(self, key):
                return self._slots

            async def inject(self, deps, fn, *, name=""):
                await fn(self)
                return "handle"

        today = datetime.now(plugin.BEIJING).date()

        def fake_http(url, *, method: str = "GET", body=None, **kwargs):
            if "zh-cn.china" in url:
                return {"items": []}
            if url.endswith("/calendarList"):
                return {"items": [{"id": "primary", "summary": "主日历", "primary": True}]}
            if "/events?" in url:
                return {"items": [{
                    "id": "ev1",
                    "summary": "周会",
                    "start": {"dateTime": f"{today.isoformat()}T02:00:00+08:00"},
                    "end": {"dateTime": f"{today.isoformat()}T03:00:00+08:00"},
                }]}
            return {}

        async def scenario():
            with patch.object(plugin, "_http_json", side_effect=fake_http):
                await plugin.apply(FakeApplyCtx(self.workspace))
                _defn, query = registered[0]
                return await query("summary", {}, session_id=None, turn_id=None)

        res = asyncio.run(scenario())
        self.assertTrue(res["ready"])
        # 默认窗口里通常还落着内置节假日，badge 只数真实日程
        self.assertEqual(res["badge"]["text"], "1")


if __name__ == "__main__":
    unittest.main()
