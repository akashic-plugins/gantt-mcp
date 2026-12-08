import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_UI_PATH = path.resolve(__dirname, "..", "plugin_ui.js");

class FakeClassList {
  constructor(node) { this.node = node; }
  _parts() { return new Set((this.node.className || "").split(/\s+/).filter(Boolean)); }
  _save(s) { this.node.className = [...s].join(" "); }
  add(...tokens) { const s = this._parts(); for (const t of tokens) if (t) s.add(t); this._save(s); }
  remove(...tokens) { const s = this._parts(); for (const t of tokens) s.delete(t); this._save(s); }
  contains(t) { return this._parts().has(t); }
  toggle(t, force) {
    const s = this._parts();
    const want = force === undefined ? !s.has(t) : !!force;
    if (want) s.add(t); else s.delete(t);
    this._save(s);
    return want;
  }
}

class FakeElement {
  constructor(tag) {
    this.tagName = tag.toUpperCase();
    this.className = "";
    this.classList = new FakeClassList(this);
    this.style = {};
    this.attrs = new Map();
    this.children = [];
    this.parentNode = null;
    this.listeners = new Map();
    this._text = "";
    this.value = "";
    this.checked = false;
    this.disabled = false;
    this.type = "";
    this.title = "";
    this.clientWidth = 600;
    this.scrollWidth = 1800;
    this.scrollLeft = 0;
    this.scrollTop = 0;
    this.offsetWidth = 100;
  }
  get textContent() {
    if (this.children.length === 0) return this._text;
    return this._text + this.children.map((c) => c.textContent ?? "").join("");
  }
  set textContent(v) { this._text = v == null ? "" : String(v); this.children = []; }
  get childElementCount() { return this.children.length; }
  get isConnected() {
    let p = this;
    while (p.parentNode) p = p.parentNode;
    return !!p._isRootHost;
  }
  append(...nodes) {
    for (const n of nodes) {
      if (!n) continue;
      if (typeof n === "string") this._text += n;
      else { n.parentNode = this; this.children.push(n); }
    }
  }
  replaceChildren(...nodes) {
    this.children = [];
    this._text = "";
    this.append(...nodes);
  }
  setAttribute(k, v) { this.attrs.set(k, String(v)); }
  getBoundingClientRect() {
    return { left: 0, top: 0, right: 800, bottom: 600, width: 800, height: 600, x: 0, y: 0 };
  }
  getAttribute(k) { return this.attrs.get(k) ?? null; }
  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(fn);
  }
  removeEventListener(type, fn) {
    const arr = this.listeners.get(type);
    if (arr) this.listeners.set(type, arr.filter((f) => f !== fn));
  }
  dispatchEvent(ev) {
    for (const fn of this.listeners.get(ev.type) ?? []) fn(ev);
  }
  closest(sel) {
    const want = sel.startsWith(".") ? sel.slice(1) : null;
    for (let n = this; n; n = n.parentNode) {
      const cls = String(n.className || "");
      if (want && cls.split(/\s+/).includes(want)) return n;
    }
    return null;
  }
  contains(node) {
    for (let n = node; n; n = n.parentNode) if (n === this) return true;
    return false;
  }
  click() { this.dispatchEvent({ type: "click", preventDefault() {}, stopPropagation() {} }); }
  focus() {}
  setPointerCapture() {}
  querySelector(sel) { return this.querySelectorAll(sel)[0] ?? null; }
  querySelectorAll(sel) {
    const out = [];
    const wantClass = sel.startsWith(".") ? sel.slice(1) : null;
    const wantTag = !wantClass ? sel.toUpperCase() : null;
    const walk = (n) => {
      for (const c of n.children) {
        if (wantClass && c.classList?.contains(wantClass)) out.push(c);
        else if (wantTag && c.tagName === wantTag) out.push(c);
        walk(c);
      }
    };
    walk(this);
    return out;
  }
}

function installFakeDom() {
  const storage = new Map();
  globalThis.document = {
    createElement: (tag) => new FakeElement(tag),
    // SVG 图标走 createElementNS，用同一套 FakeElement 即可
    createElementNS: (_ns, tag) => new FakeElement(tag),
    activeElement: null,
    addEventListener() {},
    removeEventListener() {},
    querySelectorAll: () => [],
    querySelector: () => null,
  };
  globalThis.window = {
    innerWidth: 1200,
    addEventListener() {},
    removeEventListener() {},
  };
  globalThis.localStorage = {
    getItem: (k) => (storage.has(k) ? storage.get(k) : null),
    setItem: (k, v) => storage.set(k, String(v)),
  };
  globalThis.requestAnimationFrame = (cb) => { cb(); return 0; };
}

function flushMicrotasks() {
  return new Promise((r) => setTimeout(r, 15));
}

async function loadFreshUi() {
  installFakeDom();
  const url = `${pathToFileURL(PLUGIN_UI_PATH).href}?t=${Date.now()}-${Math.random()}`;
  return (await import(url)).default;
}

function makeHarness(queryImpl, { size = "expanded" } = {}) {
  let curSize = size;
  const invalidators = new Set();
  const host = new FakeElement("div");
  host._isRootHost = true;
  const context = {
    panel: { size: () => curSize },
    onInvalidate(cb) { invalidators.add(cb); return () => invalidators.delete(cb); },
    onShown() { return () => {}; },
    query: queryImpl,
  };
  return {
    host,
    context,
    setSize(next) {
      curSize = next;
      for (const cb of invalidators) cb();
    },
  };
}

test("panel.size() dynamically toggles compact/expanded without blowing up", async () => {
  const ui = await loadFreshUi();
  const panelDef = ui.slots["sidebar.panels"];
  const calls = [];
  const h = makeHarness(async (method, payload) => {
    calls.push({ method, payload });
    return {
      ready: true,
      window_start: "2026-01-01",
      window_end: "2027-06-01",
      calendars: [{ id: "primary", name: "主日历", primary: true, color: "sky" }],
      events: [],
    };
  }, { size: "compact" });

  const cleanup = panelDef.mount(h.host, h.context);
  await flushMicrotasks();

  assert.ok(h.host.querySelector(".gantt-panel").classList.contains("is-narrow"));
  h.setSize("expanded");
  assert.ok(!h.host.querySelector(".gantt-panel").classList.contains("is-narrow"));
  cleanup();
});

test("jumping to 2030 fetches only 2030 window, keeps scroll in 2030 when selecting event, and ignores stale slow responses", async () => {
  const ui = await loadFreshUi();
  const panelDef = ui.slots["sidebar.panels"];
  const queries = [];
  let resolveSlow2028 = null;

  const h = makeHarness((method, payload) => {
    queries.push({ method, payload });
    if (payload.start?.startsWith("2028")) {
      return new Promise((resolve) => { resolveSlow2028 = resolve; });
    }
    if (payload.start?.startsWith("2030")) {
      return Promise.resolve({
        ready: true,
        window_start: "2030-03-11",
        window_end: "2030-09-30",
        calendars: [{ id: "primary", name: "主日历", primary: true, color: "sky" }],
        events: [{
          id: "ev-2030",
          calendar_id: "primary",
          calendar_name: "主日历",
          color: "sky",
          summary: "2030 毕业答辩",
          location: "主楼",
          description: "",
          html_link: "",
          all_day: true,
          start: "2030-05-15",
          end: "2030-05-16",
          start_ts: Date.UTC(2030, 4, 15) / 1000 - 8 * 3600,
          end_ts: Date.UTC(2030, 4, 16) / 1000 - 8 * 3600,
          explicit_category: "",
        }],
      });
    }
    return Promise.resolve({
      ready: true,
      window_start: "2026-10-01",
      window_end: "2027-04-30",
      calendars: [{ id: "primary", name: "主日历", primary: true, color: "sky" }],
      events: [{
        id: "ev-2026",
        calendar_id: "primary",
        calendar_name: "主日历",
        color: "sky",
        summary: "2026 周会",
        location: "",
        description: "",
        html_link: "",
        all_day: true,
        start: "2026-11-28",
        end: "2026-11-29",
        start_ts: Date.UTC(2026, 10, 28) / 1000 - 8 * 3600,
        end_ts: Date.UTC(2026, 10, 29) / 1000 - 8 * 3600,
        explicit_category: "",
      }],
    });
  });

  const cleanup = panelDef.mount(h.host, h.context);
  await flushMicrotasks();

  // 先跳到 2028（慢请求），立刻再跳到 2030（快请求）
  const dateInput = h.host.querySelector(".gantt-date-jump");
  dateInput.value = "2028-05-01";
  dateInput.dispatchEvent({ type: "change" });
  const dateInput2 = h.host.querySelector(".gantt-date-jump");
  dateInput2.value = "2030-05-15";
  dateInput2.dispatchEvent({ type: "change" });
  await flushMicrotasks();

  // 慢请求 2028 迟到返回，不应覆盖 2030 视图
  assert.ok(resolveSlow2028);
  resolveSlow2028({
    ready: true,
    window_start: "2028-03-01",
    window_end: "2028-09-01",
    calendars: [],
    events: [{
      id: "ev-2028",
      calendar_id: "primary",
      calendar_name: "主日历",
      color: "sky",
      summary: "2028 旧数据",
      all_day: true,
      start: "2028-05-01",
      end: "2028-05-02",
      start_ts: Date.UTC(2028, 4, 1) / 1000,
      end_ts: Date.UTC(2028, 4, 2) / 1000,
    }],
  });
  await flushMicrotasks();

  const rowNames = h.host.querySelectorAll(".gantt-row-name").map((n) => n.textContent);
  assert.deepEqual(rowNames, ["2030 毕业答辩"]);

  // 验证 2030 事件点击弹窗后仍停留在 2030（不跳回今天），且点击 刷新 仍拉 2030 窗口
  const bar = h.host.querySelector(".gantt-bar");
  const scrollBefore = h.host.querySelector(".gantt-scroll").scrollLeft;
  bar.click();
  await new Promise((r) => setTimeout(r, 220));
  assert.ok(h.host.querySelector(".gantt-detail"));
  assert.equal(h.host.querySelector(".gantt-date-jump").value, "2030-05-15");
  // 锚点换算会引入亚像素误差，允许 1px 内偏移
  assert.ok(Math.abs(h.host.querySelector(".gantt-scroll").scrollLeft - scrollBefore) < 1);

  const refreshBtn = h.host.querySelectorAll(".gantt-btn").find((b) => b.textContent === "刷新");
  refreshBtn.click();
  await flushMicrotasks();
  const lastQuery = queries.at(-1);
  assert.equal(lastQuery.method, "refresh");
  assert.ok(lastQuery.payload.start.startsWith("2030-"));
  cleanup();
});

test("cross-year spanning event is clamped to viewport and timed multi-day event uses accurate width", async () => {
  const ui = await loadFreshUi();
  const panelDef = ui.slots["sidebar.panels"];
  const h = makeHarness(async () => ({
    ready: true,
    window_start: "2026-09-01",
    window_end: "2027-06-01",
    calendars: [
      { id: "primary", name: "主日历", primary: true, color: "sky" },
      { id: "cn-holiday@builtin", name: "中国节假日", primary: false, color: "orange" },
    ],
    events: [
      {
        id: "span-2030",
        calendar_id: "primary",
        calendar_name: "主日历",
        color: "sky",
        summary: "跨年长期项目",
        all_day: true,
        start: "2026-09-01",
        end: "2030-05-02",
        start_ts: Date.UTC(2026, 8, 1) / 1000,
        end_ts: Date.UTC(2030, 4, 2) / 1000,
      },
      {
        id: "timed-2day",
        calendar_id: "primary",
        calendar_name: "主日历",
        color: "sky",
        summary: "两日研讨会",
        all_day: false,
        start: "2026-11-28T09:00:00+08:00",
        end: "2026-11-29T17:00:00+08:00",
        start_ts: (Date.UTC(2026, 10, 28, 9, 0) - 8 * 3600 * 1000) / 1000,
        end_ts: (Date.UTC(2026, 10, 29, 17, 0) - 8 * 3600 * 1000) / 1000,
      },
      {
        id: "cn-holiday@builtin:元旦·2027",
        calendar_id: "cn-holiday@builtin",
        calendar_name: "中国节假日",
        color: "orange",
        summary: "元旦·2027",
        all_day: true,
        start: "2027-01-01",
        end: "2027-01-04",
        start_ts: (Date.UTC(2027, 0, 1) - 8 * 3600 * 1000) / 1000,
        end_ts: (Date.UTC(2027, 0, 4) - 8 * 3600 * 1000) / 1000,
      },
    ],
  }));

  const cleanup = panelDef.mount(h.host, h.context);
  await flushMicrotasks();

  // 默认就是 2026-11 附近，跳转确定锚点到 2026-11-28
  const dateInput = h.host.querySelector(".gantt-date-jump");
  dateInput.value = "2026-11-28";
  dateInput.dispatchEvent({ type: "change" });
  await flushMicrotasks();

  const bars = h.host.querySelectorAll(".gantt-bar");
  const trackW = parseFloat(h.host.querySelector(".gantt-lane").style.width);
  const spanBar = bars.find((b) => b.title.includes("跨年长期项目"));
  assert.ok(spanBar.classList.contains("is-clipped-left"));
  assert.ok(spanBar.classList.contains("is-clipped-right"));
  assert.equal(parseFloat(spanBar.style.left), 0);
  assert.ok(parseFloat(spanBar.style.width) <= trackW);

  const twoDayBar = bars.find((b) => b.title.includes("两日研讨会"));
  // 周视图每天 13px，两天 = 2 * 13 - 2 = 24px
  assert.equal(parseFloat(twoDayBar.style.width), 24);

  // 内置节假日弹窗不允许编辑/删除
  const holBar = bars.find((b) => b.title.includes("元旦·2027"));
  holBar.click();
  await new Promise((r) => setTimeout(r, 220));
  assert.ok(h.host.querySelector(".gantt-detail"));
  // 只读（@builtin）事件不应出现编辑/删除按钮
  assert.equal(h.host.querySelector(".gantt-detail-action.gantt-detail-danger"), null);
  assert.equal(h.host.querySelectorAll(".gantt-detail-action").filter((b) => b.tagName === "BUTTON").length, 0);
  cleanup();
});

test("editing event to move it to 2030 refreshes and jumps viewport to 2030", async () => {
  const ui = await loadFreshUi();
  const panelDef = ui.slots["sidebar.panels"];
  const calls = [];
  const h = makeHarness(async (method, payload) => {
    calls.push({ method, payload });
    if (method === "update") return { ok: true, id: payload.event_id, summary: payload.summary };
    if (payload.start?.startsWith("2030")) {
      return {
        ready: true,
        window_start: payload.start,
        window_end: payload.end,
        calendars: [{ id: "primary", name: "主日历", primary: true, color: "sky" }],
        events: [{
          id: "ev-1",
          calendar_id: "primary",
          calendar_name: "主日历",
          color: "sky",
          summary: "延期至 2030",
          location: "会议室",
          all_day: true,
          start: "2030-09-10",
          end: "2030-09-11",
          start_ts: Date.UTC(2030, 8, 10) / 1000,
          end_ts: Date.UTC(2030, 8, 11) / 1000,
        }],
      };
    }
    return {
      ready: true,
      window_start: payload.start,
      window_end: payload.end,
      calendars: [{ id: "primary", name: "主日历", primary: true, color: "sky" }],
      events: [{
        id: "ev-1",
        calendar_id: "primary",
        calendar_name: "主日历",
        color: "sky",
        summary: "近期任务",
        location: "会议室",
        all_day: true,
        start: "2026-12-01",
        end: "2026-12-02",
        start_ts: Date.UTC(2026, 11, 1) / 1000,
        end_ts: Date.UTC(2026, 11, 2) / 1000,
      }],
    };
  });

  const cleanup = panelDef.mount(h.host, h.context);
  await flushMicrotasks();

  // 打开详情 → 点击编辑 → 改到 2030-09-10 → 保存
  h.host.querySelector(".gantt-bar").click();
  await new Promise((r) => setTimeout(r, 220));
  h.host.querySelectorAll(".gantt-detail-action").find((b) => b.tagName === "BUTTON").click();

  const form = h.host.querySelector(".gantt-form");
  assert.ok(form);
  const dateInputs = form.querySelectorAll("input").filter((i) => i.type === "date");
  dateInputs[0].value = "2030-09-10";
  dateInputs[1].value = "2030-09-10";
  form.querySelector(".gantt-submit").click();
  await flushMicrotasks();

  const updateCall = calls.find((c) => c.method === "update");
  assert.equal(updateCall.payload.start, "2030-09-10");
  assert.equal(updateCall.payload.location, "会议室");
  const refreshCall = calls.at(-1);
  assert.equal(refreshCall.method, "refresh");
  assert.ok(refreshCall.payload.start.startsWith("2030-"));
  assert.equal(h.host.querySelector(".gantt-date-jump").value, "2030-09-10");
  assert.deepEqual(h.host.querySelectorAll(".gantt-row-name").map((n) => n.textContent), ["延期至 2030"]);

  // 点“今天”应回到当前日期范围
  h.host.querySelector(".gantt-nav-today").click();
  await flushMicrotasks();
  assert.notEqual(h.host.querySelector(".gantt-date-jump").value, "2030-09-10");
  cleanup();
});

test("edge horizontal scroll slides viewport and triggers load for new dates", async () => {
  const ui = await loadFreshUi();
  const panelDef = ui.slots["sidebar.panels"];
  const queries = [];
  const h = makeHarness(async (method, payload) => {
    queries.push({ method, payload });
    return {
      ready: true,
      window_start: "2026-10-01",
      window_end: "2027-04-30",
      calendars: [],
      events: [],
    };
  });

  const cleanup = panelDef.mount(h.host, h.context);
  await flushMicrotasks();

  const dateInput = h.host.querySelector(".gantt-date-jump");
  dateInput.value = "2026-12-01";
  dateInput.dispatchEvent({ type: "change" });
  await flushMicrotasks();

  const scroll = h.host.querySelector(".gantt-scroll");
  scroll.clientWidth = 400;
  scroll.scrollWidth = 2000;
  // 滚到最右侧边缘
  scroll.scrollLeft = 1600;
  scroll.dispatchEvent({ type: "scroll" });
  await new Promise((r) => setTimeout(r, 230));

  // focusDate 向后滑动 56 天（周视图）
  assert.ok(h.host.querySelector(".gantt-date-jump").value > "2027-01-01");
  // 再次滑到超过已覆盖范围，应触发新的 snapshot 查询
  const scroll2 = h.host.querySelector(".gantt-scroll");
  scroll2.clientWidth = 400;
  scroll2.scrollWidth = 2000;
  scroll2.scrollLeft = 1600;
  scroll2.dispatchEvent({ type: "scroll" });
  await new Promise((r) => setTimeout(r, 230));
  assert.ok(queries.some((q) => q.payload.end > "2027-04-30"));
  cleanup();
});

test("viewport span adapts to panel width and step scales with it", async () => {
  const days = (a, b) => Math.round((new Date(b) - new Date(a)) / 86400000);
  const spanFor = async (width) => {
    const ui = await loadFreshUi();
    const panelDef = ui.slots["sidebar.panels"];
    const queries = [];
    const h = makeHarness(async (method, payload) => {
      queries.push({ method, payload });
      return { ready: true, window_start: payload.start, window_end: payload.end, calendars: [], events: [] };
    });
    h.host.clientWidth = width;
    const cleanup = panelDef.mount(h.host, h.context);
    await flushMicrotasks();
    const first = queries[0];
    const span = days(first.payload.start, first.payload.end);
    const ticks = h.host.querySelectorAll(".gantt-tick");
    const trackW = ticks.reduce((sum, t) => sum + (parseFloat(t.style.width) || 0), 0);
    cleanup();
    return { span, trackW };
  };

  const narrow = await spanFor(600);
  const wide = await spanFor(1200);

  // 宽面板拉取跨度应明显大于窄面板（约 2 倍，允许对齐误差）
  assert.ok(wide.span > narrow.span * 1.7, `wide span ${wide.span} vs narrow ${narrow.span}`);
  // 轨道宽度随视口增长，不是写死
  assert.ok(wide.trackW > narrow.trackW * 1.7, `wide track ${wide.trackW} vs narrow ${narrow.trackW}`);
  // 跨度不超过后端上限 540 天
  assert.ok(wide.span <= 540, `span ${wide.span} exceeds 540`);
});

test("legend uses cat-c-* colors and deleting hidden custom category cleans hidden state", async () => {
  const ui = await loadFreshUi();
  const panelDef = ui.slots["sidebar.panels"];
  const h = makeHarness(async (_m, payload) => ({
    ready: true,
    window_start: payload.start || "2026-10-01",
    window_end: payload.end || "2027-04-01",
    calendars: [{ id: "primary", name: "主日历", primary: true, color: "sky" }],
    events: [{
      id: "ev-exam",
      calendar_id: "primary",
      calendar_name: "主日历",
      color: "sky",
      summary: "期末考试",
      all_day: true,
      start: "2026-11-28",
      end: "2026-11-29",
      start_ts: Date.UTC(2026, 10, 28) / 1000,
      end_ts: Date.UTC(2026, 10, 29) / 1000,
    }],
  }));

  const cleanup = panelDef.mount(h.host, h.context);
  await flushMicrotasks();

  const examChip = h.host.querySelectorAll(".gantt-chip").find((c) => c.textContent.startsWith("考试"));
  assert.ok(examChip.classList.contains("cat-c-rose"));
  assert.ok(!examChip.classList.contains("cal-c-rose"));

  // 打开分类管理新建自定义分类，并隐藏它后删除，确认不残留僵尸 chip 和 localStorage 记录
  h.host.querySelector(".gantt-cat-add").click();
  const mgr = h.host.querySelector(".gantt-catmgr");
  mgr.querySelector(".gantt-cat-name").value = "论文";
  mgr.querySelector(".gantt-catmgr-add").click();

  const pickerRow = h.host.querySelector(".gantt-catrow");
  assert.ok(pickerRow);
  // 切到图例隐藏"论文"需要它当前有计数或通过 hidden 模拟；直接隐藏自定义分类 id 再删除
  const customChipBefore = h.host.querySelectorAll(".gantt-chip").find((c) => c.textContent.startsWith("论文"));
  assert.equal(customChipBefore, undefined); // 计数 0 未隐藏时不占图例
  globalThis.localStorage.setItem("akashic.gantt.hidden-cats.v1", JSON.stringify(["custom-论文"]));

  // 重新挂载使 state.hidden 读取到 custom-论文（模拟已隐藏状态下打开管理弹窗删除）
  cleanup();
  const h2 = makeHarness(async (_m, payload) => ({
    ready: true,
    window_start: payload.start || "2026-10-01",
    window_end: payload.end || "2027-04-01",
    calendars: [{ id: "primary", name: "主日历", primary: true, color: "sky" }],
    events: [],
  }));
  const cleanup2 = panelDef.mount(h2.host, h2.context);
  await flushMicrotasks();
  assert.ok(h2.host.querySelectorAll(".gantt-chip").some((c) => c.textContent.startsWith("论文")));

  h2.host.querySelector(".gantt-cat-add").click();
  const delBtn = h2.host.querySelector(".gantt-catrow-del");
  delBtn.click();
  assert.equal(h2.host.querySelectorAll(".gantt-chip").some((c) => c.textContent.startsWith("论文")), false);
  assert.deepEqual(JSON.parse(globalThis.localStorage.getItem("akashic.gantt.hidden-cats.v1")), []);
  cleanup2();
});

test("form and category manager preserve drafts on redraw and guard against duplicate in-flight submit", async () => {
  const ui = await loadFreshUi();
  const panelDef = ui.slots["sidebar.panels"];
  let createCalls = 0;
  let resolveCreate = null;
  const h = makeHarness(async (method, payload) => {
    if (method === "create") {
      createCalls++;
      return new Promise((resolve) => { resolveCreate = resolve; });
    }
    return {
      ready: true,
      window_start: payload.start || "2026-10-01",
      window_end: payload.end || "2027-04-01",
      calendars: [{ id: "primary", name: "主日历", primary: true, color: "sky" }],
      events: [{
        id: "ev-1",
        calendar_id: "primary",
        calendar_name: "主日历",
        color: "sky",
        summary: "现有日程",
        all_day: true,
        start: "2026-11-28",
        end: "2026-11-29",
        start_ts: Date.UTC(2026, 10, 28) / 1000,
        end_ts: Date.UTC(2026, 10, 29) / 1000,
      }],
    };
  });

  const cleanup = panelDef.mount(h.host, h.context);
  await flushMicrotasks();

  // 打开新建表单并填写草稿
  h.host.querySelector(".gantt-new").click();
  const form = h.host.querySelector(".gantt-form");
  form.querySelector(".gantt-f-title").value = "未保存的草稿";
  form.querySelector(".gantt-f-loc").value = "图书馆";

  // 触发宿主重绘（invalidate / 点事件条）
  h.setSize("compact");
  h.setSize("expanded");
  assert.equal(h.host.querySelector(".gantt-f-title").value, "未保存的草稿");
  assert.equal(h.host.querySelector(".gantt-f-loc").value, "图书馆");

  // 打开分类管理弹窗输入新分类名，重绘后仍保留
  h.host.querySelector(".gantt-cat-add").click();
  h.host.querySelector(".gantt-cat-name").value = "待保存分类";
  h.setSize("compact");
  assert.equal(h.host.querySelector(".gantt-cat-name").value, "待保存分类");

  // 连续两次提交（模拟按钮 + 输入框 Enter 走 form submit）只应发出 1 次 create 请求
  const liveForm = h.host.querySelector(".gantt-form");
  liveForm.dispatchEvent({ type: "submit", preventDefault() {} });
  liveForm.dispatchEvent({ type: "submit", preventDefault() {} });
  assert.equal(createCalls, 1);

  // 提交在途期间重绘，按钮仍保持禁用
  h.setSize("expanded");
  assert.equal(h.host.querySelector(".gantt-submit").disabled, true);

  resolveCreate({ ok: true, id: "new-1", summary: "未保存的草稿" });
  await flushMicrotasks();
  assert.equal(h.host.querySelector(".gantt-form"), null);
  cleanup();
});

test("keyboard open on bar/label and manual sort works downwards, via touch pointer, and via arrow keys", async () => {
  const ui = await loadFreshUi();
  const panelDef = ui.slots["sidebar.panels"];
  const h = makeHarness(async (_m, payload) => ({
    ready: true,
    window_start: payload.start || "2026-10-01",
    window_end: payload.end || "2027-04-01",
    calendars: [{ id: "primary", name: "主日历", primary: true, color: "sky" }],
    events: ["A", "B", "C"].map((name, idx) => ({
      id: `ev-${name}`,
      calendar_id: "primary",
      calendar_name: "主日历",
      color: "sky",
      summary: name,
      all_day: true,
      start: `2026-11-${25 + idx}`,
      end: `2026-11-${26 + idx}`,
      start_ts: Date.UTC(2026, 10, 25 + idx) / 1000,
      end_ts: Date.UTC(2026, 10, 26 + idx) / 1000,
    })),
  }));

  const cleanup = panelDef.mount(h.host, h.context);
  await flushMicrotasks();

  const firstBar = h.host.querySelector(".gantt-bar");
  assert.equal(firstBar.getAttribute("role"), "button");
  assert.equal(firstBar.tabIndex, 0);
  firstBar.dispatchEvent({ type: "keydown", key: "Enter", preventDefault() {} });
  assert.ok(h.host.querySelector(".gantt-detail"));
  h.host.querySelector(".gantt-detail-close").click();

  // 切到手动排序：键盘 ArrowDown 把 A 往下移到 B 后面（过去 move 向下是空操作）
  h.host.querySelector(".gantt-sort").click();
  const handles = h.host.querySelectorAll(".gantt-dot");
  handles[0].dispatchEvent({ type: "keydown", key: "ArrowDown", preventDefault() {} });
  assert.deepEqual(h.host.querySelectorAll(".gantt-row-name").map((n) => n.textContent), ["B", "A", "C"]);

  // 触屏 Pointer Events 拖拽手柄：把最上面的 B 拖到最下面的 C 上（移到末尾）
  const rows = h.host.querySelectorAll(".gantt-row");
  rows.forEach((r, i) => {
    r.getBoundingClientRect = () => ({ top: i * 44, bottom: (i + 1) * 44 });
  });
  const topHandle = h.host.querySelectorAll(".gantt-dot")[0];
  topHandle.dispatchEvent({ type: "pointerdown", pointerType: "touch", pointerId: 7, clientY: 10, preventDefault() {} });
  topHandle.dispatchEvent({ type: "pointermove", pointerType: "touch", pointerId: 7, clientY: 100 });
  topHandle.dispatchEvent({ type: "pointerup", pointerType: "touch", pointerId: 7, clientY: 100 });
  assert.deepEqual(h.host.querySelectorAll(".gantt-row-name").map((n) => n.textContent), ["A", "C", "B"]);
  cleanup();
});
