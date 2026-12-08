// gantt-mcp 侧栏甘特面板。
//
// 文件结构（单文件是宿主限制：宿主只读取并下发一个 module）：
//   1a. DOM 与日期工具      1b. 本地存储
//   2.  分类与事件工具       3.  刻度与视口
//   4.  甘特图渲染           5.  表单（新建 / 编辑）
//   6.  日程详情弹窗         7.  分类管理弹窗
//   8.  挂载与生命周期       9.  面板定义
//

const ICON_SVG = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M2 3.5h9M2 8h12M2 12.5h7"/><path d="M4 2v3M9 6.5v3M6 11v3"/></svg>';
const DOW = ["日", "一", "二", "三", "四", "五", "六"];
const PALETTE = ["sky", "sage", "lavender", "sand", "rose", "slate", "teal", "orange"];
const HIDDEN_KEY = "akashic.gantt.hidden-cats.v1";
const VIEW_KEY = "akashic.gantt.view.v1";
const SCALE_KEY = "akashic.gantt.scale.v1";
const SORT_KEY = "akashic.gantt.sort-mode.v1";
const ORDER_KEY = "akashic.gantt.order.v1";
const CUSTOM_CAT_KEY = "akashic.gantt.custom-cats.v1";
const CAT_OVERRIDE_KEY = "akashic.gantt.cat-overrides.v1";

// 每天基础像素（缩放基准）
const VIEW_PX = { day: 36, week: 13, month: 4.6 };
const VIEW_LABEL = { day: "日", week: "周", month: "月" };
const DAY_MS = 86400000;
const BJ_MS = 8 * 3600 * 1000;

// 视口按容器宽度展开：轨道约 VIEWPORT_SCREENS 屏内容，焦点落在左侧 1/3；
// 翻页/滑屏统一移动 STEP_SCREENS 屏。这样窄屏不浪费刻度、宽屏不露白，步长也跟视口一致。
const VIEWPORT_SCREENS = 3;
const STEP_SCREENS = 0.8;
const VIEWPORT_MIN_DAYS = 7;
const VIEWPORT_MAX_DAYS = 500; // 后端 MAX_FETCH_SPAN_DAYS=540，这里留余量

let mem = null;

// ═══════════════════════════════════════════════════════════════════════
// 1a. DOM 与日期工具
// ═══════════════════════════════════════════════════════════════════════

function h(tag, cls, text, children) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  for (const c of children ?? []) if (c) n.append(c);
  return n;
}
function btn(cls, text, onClick, attrs = {}) {
  const n = h("button", cls, text);
  n.type = "button";
  for (const [k, v] of Object.entries(attrs)) if (v != null) n.setAttribute(k, String(v));
  n.addEventListener("click", onClick);
  return n;
}
// 内联 SVG 图标（不用 emoji）：返回 <svg> 节点。
function svgIcon(paths, size = 16) {
  const NS = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(NS, "svg");
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.4");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  for (const d of paths) {
    const p = document.createElementNS(NS, "path");
    p.setAttribute("d", d);
    svg.append(p);
  }
  return svg;
}

// 图标路径
const ICON_CAL = ["M2.5 4.5h11v9h-11z", "M2.5 7.5h11", "M5.5 2.5v3", "M10.5 2.5v3"];
const ICON_CAL_DOT = ["M2.5 4.5h11v9h-11z", "M2.5 7.5h11", "M5.5 2.5v3", "M10.5 2.5v3", "M5 10h1.5"];
const ICON_PIN = ["M8 14s4.5-4.2 4.5-7a4.5 4.5 0 1 0-9 0C3.5 9.8 8 14 8 14z", "M8 7.2a1.3 1.3 0 1 0 0-2.6 1.3 1.3 0 0 0 0 2.6"];
const ICON_OPEN = ["M6.5 3H4a1.5 1.5 0 0 0-1.5 1.5v7A1.5 1.5 0 0 0 4 13h7a1.5 1.5 0 0 0 1.5-1.5V9", "M9.5 2.5H13.5V6.5", "M13.5 2.5 7.5 8.5"];
const ICON_EDIT = ["M11.2 2.8a1.7 1.7 0 0 1 2.4 2.4L5.4 13.4 2 14.5l1.1-3.4z"];
const ICON_TRASH = ["M2.5 4.5h11", "M6 4.5v-2h4v2", "M4 4.5l.7 9h6.6l.7-9"];

function pad2(n) { return String(n).padStart(2, "0"); }

// ---- 纯 UTC 日历日运算（彻底隔离浏览器本地时区与夏令时差异） ----------------

function bjFields(ts) {
  const d = new Date(Number(ts) * 1000 + BJ_MS);
  if (!Number.isFinite(d.getTime())) return null;
  return {
    y: d.getUTCFullYear(), mo: d.getUTCMonth(), d: d.getUTCDate(),
    wd: d.getUTCDay(), h: d.getUTCHours(), mi: d.getUTCMinutes(),
  };
}
function bjToday() {
  const d = new Date(Date.now() + BJ_MS);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
}
function dayKey(iso) { return String(iso ?? "").slice(0, 10); }
function dateOf(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(dayKey(iso));
  if (!m) return null;
  const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
  const dt = new Date(Date.UTC(y, mo - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) return null;
  return dt;
}
function dayNum(d) { return Math.floor(d.getTime() / DAY_MS); }
function addDays(d, n) { return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + n)); }
function isoDay(d) { return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`; }
function diffDays(a, b) { return dayNum(b) - dayNum(a); }
function mondayOf(d) {
  const w = (d.getUTCDay() + 6) % 7;
  return addDays(d, -w);
}
function firstOfMonth(d) { return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1)); }
function addMonths(d, n) { return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + n, 1)); }
function daysInMonth(d) { return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate(); }
function humanDate(d) { return `${d.getUTCFullYear()}年${d.getUTCMonth() + 1}月${d.getUTCDate()}日 周${DOW[d.getUTCDay()]}`; }

function humanParts(ev) {
  const raw = `${ev.start}${ev.all_day ? "" : " → " + ev.end}`;
  if (ev.all_day) {
    const s = dateOf(ev.start);
    const e = dateOf(ev.end);
    if (!s || !e) return { date: String(ev.start || ""), time: "全天", raw };
    const last = addDays(e, -1);
    const date = isoDay(s) === isoDay(last) ? humanDate(s) : `${humanDate(s)} → ${humanDate(last)}`;
    return { date, time: "全天", raw };
  }
  const s = bjFields(ev.start_ts), e = bjFields(ev.end_ts);
  if (!s || !e) {
    return { date: String(ev.start || ""), time: "", raw };
  }
  const sd = new Date(Date.UTC(s.y, s.mo, s.d)), ed = new Date(Date.UTC(e.y, e.mo, e.d));
  const date = isoDay(sd) === isoDay(ed) ? humanDate(sd) : `${humanDate(sd)} → ${humanDate(ed)}`;
  const clock = (f) => `${pad2(f.h)}:${pad2(f.mi)}`;
  return { date, time: `${clock(s)} – ${clock(e)}`, raw };
}
function humanTime(ev) {
  const p = humanParts(ev);
  return `${p.date} ${p.time}`.trim();
}

// 统一计算事件在日历格上的 [startDay, exclusiveEndDay) 边界
function eventDayBounds(ev) {
  if (ev.all_day) {
    const s = dateOf(ev.start);
    const e = dateOf(ev.end);
    if (!s) return null;
    const end = e && e > s ? e : addDays(s, 1);
    return { start: s, end };
  }
  const s = bjFields(ev.start_ts), e = bjFields(ev.end_ts);
  if (s && e) {
    const sd = new Date(Date.UTC(s.y, s.mo, s.d));
    const ed = new Date(Date.UTC(e.y, e.mo, e.d));
    const endsAtMidnightAfterStart = ed > sd && e.h === 0 && e.mi === 0;
    const end = endsAtMidnightAfterStart ? ed : addDays(ed, 1);
    return { start: sd, end: end > sd ? end : addDays(sd, 1) };
  }
  const sd = dateOf(ev.start);
  const ed = dateOf(ev.end);
  if (!sd) return null;
  return { start: sd, end: ed && ed > sd ? addDays(ed, 1) : addDays(sd, 1) };
}

// ═══════════════════════════════════════════════════════════════════════
// 1b. 本地存储
// ═══════════════════════════════════════════════════════════════════════

function readHidden() {
  try { const v = JSON.parse(localStorage.getItem(HIDDEN_KEY) || "[]"); return Array.isArray(v) ? new Set(v) : new Set(); }
  catch { return new Set(); }
}
function writeHidden(set) { try { localStorage.setItem(HIDDEN_KEY, JSON.stringify([...set])); } catch {} }
function readView() { try { const v = localStorage.getItem(VIEW_KEY); return VIEW_PX[v] ? v : "week"; } catch { return "week"; } }
function writeView(v) { try { localStorage.setItem(VIEW_KEY, v); } catch {} }
function readScale() { try { const n = Number(localStorage.getItem(SCALE_KEY)); return Number.isFinite(n) && n > 0 ? Math.min(2.4, Math.max(0.6, n)) : 1; } catch { return 1; } }
function writeScale(v) { try { localStorage.setItem(SCALE_KEY, String(v)); } catch {} }
function readSort() { try { return localStorage.getItem(SORT_KEY) === "manual" ? "manual" : "time"; } catch { return "time"; } }
function writeSort(v) { try { localStorage.setItem(SORT_KEY, v); } catch {} }
function readOrder() {
  try { const v = JSON.parse(localStorage.getItem(ORDER_KEY) || "[]"); return Array.isArray(v) ? v.filter((x) => typeof x === "string") : []; }
  catch { return []; }
}
function writeOrder(v) { try { localStorage.setItem(ORDER_KEY, JSON.stringify(v)); } catch {} }

// 自定义分类：{id, label, color}。id 用 "custom-<slug>"，与内置 id 不冲突。
function readCustomCats() {
  try {
    const v = JSON.parse(localStorage.getItem(CUSTOM_CAT_KEY) || "[]");
    if (!Array.isArray(v)) return [];
    return v.filter((c) => c && typeof c.id === "string" && typeof c.label === "string"
      && typeof c.color === "string" && PALETTE.includes(c.color));
  } catch { return []; }
}
function writeCustomCats(v) { try { localStorage.setItem(CUSTOM_CAT_KEY, JSON.stringify(v)); } catch {} }
// 内置分类的改名/换色覆盖：{ [id]: { label, color } }。不动 CAT_RULES 常量本身。
function readCatOverrides() {
  try {
    const v = JSON.parse(localStorage.getItem(CAT_OVERRIDE_KEY) || "{}");
    if (!v || typeof v !== "object" || Array.isArray(v)) return {};
    const out = {};
    for (const [id, o] of Object.entries(v)) {
      if (o && typeof o === "object") {
        out[id] = {
          label: typeof o.label === "string" && o.label.trim() ? o.label.trim() : undefined,
          color: typeof o.color === "string" && PALETTE.includes(o.color) ? o.color : undefined,
        };
      }
    }
    return out;
  } catch { return {}; }
}
function writeCatOverrides(v) { try { localStorage.setItem(CAT_OVERRIDE_KEY, JSON.stringify(v)); } catch {} }
function applyOverride(rule) {
  const o = readCatOverrides()[rule.id];
  if (!o) return rule;
  return { ...rule, label: o.label || rule.label, color: o.color || rule.color };
}
function newCustomCat(label, color) {
  const clean = String(label || "").trim();
  if (!clean) return null;
  invalidateCats();
  const slug = clean.toLowerCase().replace(/[^a-z0-9\u4e00-\u9fa5]+/g, "-").replace(/^-|-$/g, "") || "cat";
  const id = `custom-${slug}`;
  const list = readCustomCats();
  const hit = list.find((c) => c.id === id);
  if (hit) return hit;  // 同名复用
  const cat = { id, label: clean, color: color && PALETTE.includes(color) ? color : PALETTE[(list.length + 2) % PALETTE.length] };
  list.push(cat);
  writeCustomCats(list);
  return cat;
}
// 分类列表在一次 draw 内缓存：categoryOf 会对每条带显式分类的事件调用它，
// 每次都读两遍 localStorage 太浪费。写分类的地方和 draw 开头都会 invalidateCats()。
let catsCache = null;
function allCategories() {
  if (!catsCache) catsCache = [...CAT_RULES.map(applyOverride), ...readCustomCats()];
  return catsCache;
}
function invalidateCats() { catsCache = null; }
function saveCategory(id, label, color) {
  const clean = String(label || "").trim();
  if (!clean) return false;
  invalidateCats();
  const builtin = CAT_RULES.some((r) => r.id === id);
  if (builtin) {
    const ov = readCatOverrides();
    ov[id] = { label: clean, color: PALETTE.includes(color) ? color : undefined };
    writeCatOverrides(ov);
  } else {
    const list = readCustomCats();
    const c = list.find((x) => x.id === id);
    if (!c) return false;
    c.label = clean;
    if (PALETTE.includes(color)) c.color = color;
    writeCustomCats(list);
  }
  return true;
}
function removeCustomCat(id) {
  invalidateCats();
  if (id.startsWith("custom-")) writeCustomCats(readCustomCats().filter((c) => c.id !== id));
}
function isBuiltinCat(id) { return CAT_RULES.some((r) => r.id === id); }
function evKey(ev) { return `${ev.calendar_id}\u0000${ev.id}`; }
function isBuiltinEvent(ev) { return String(ev?.calendar_id || "").endsWith("@builtin"); }

// ═══════════════════════════════════════════════════════════════════════
// 2. 分类与事件工具
// ═══════════════════════════════════════════════════════════════════════

function bindOpen(el, ev, state, ariaLabel) {
  let timer = null;
  // 键盘可达：条和行名都能 Tab 到，Enter/空格等同单击
  el.setAttribute("role", "button");
  el.tabIndex = 0;
  if (ariaLabel) el.setAttribute("aria-label", ariaLabel);
  el.addEventListener("keydown", (e) => {
    if (e.key !== "Enter" && e.key !== " ") return;
    e.preventDefault();
    if (timer) { clearTimeout(timer); timer = null; }
    state.actions.select(ev);
  });
  // 不用原生 dblclick：单击会延迟打开详情，慢一点的双击（间隔 >180ms）会先触发详情、
  // 整个面板重绘，第二次点击落在新节点上，dblclick 就丢了。改成自己按间隔判定。
  const DBL_MS = 320;
  let lastClick = 0;
  el.addEventListener("click", () => {
    const now = Date.now();
    if (now - lastClick < DBL_MS) {
      lastClick = 0;
      if (timer) { clearTimeout(timer); timer = null; }
      if (isBuiltinEvent(ev)) state.actions.select(ev);
      else state.actions.edit(ev);
      return;
    }
    lastClick = now;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => { timer = null; state.actions.select(ev); }, DBL_MS);
  });
}

// 分类推断：优先显式标记，再按日历名/标题关键词
const CAT_RULES = [
  { id: "exam", label: "考试", color: "rose", match: ["期末考", "考试", "exam", "quiz", "final"] },
  { id: "ddl", label: "DDL", color: "sand", match: ["ddl", "due", "assignment", "homework", "report", "ppt", "截止", "closes"] },
  { id: "prep", label: "复习", color: "sage", match: ["复习", "备考", "准备", "冲刺"] },
  { id: "tentative", label: "待核", color: "lavender", match: ["待核", "暂定", "tentative"] },
];
const NO_CAT = { id: "none", label: "无分类", color: "slate" };
function categoryOf(ev) {
  if (ev.explicit_category) {
    const want = ev.explicit_category.toLowerCase();
    const hit = allCategories().find((r) => r.id === want);
    if (hit) return hit;
  }
  const text = `${ev.summary} ${ev.calendar_name}`.toLowerCase();
  const hit = CAT_RULES.find((r) => r.match.some((k) => text.includes(k)));
  return hit || NO_CAT;
}
function calColor(ev) { return PALETTE.indexOf(ev.color) >= 0 ? ev.color : "sky"; }

// 容器宽度换算成“一屏”的天数（至少 1 天）；viewportW 由 draw 用面板宽度更新。
function screenDaysOf(state, pxPerDay) {
  // 固定用面板宽度：右侧详情分栏只改变可视宽度，不能让视口跨度（= 缩放档位）跟着变
  const w = state.viewportW || 900;
  return Math.max(1, w / Math.max(0.5, pxPerDay));
}

// 翻页/滑屏的统一步长：约 STEP_SCREENS 屏（按当前视图与缩放换算成天数）。
function stepDaysOf(state) {
  const pxPerDay = VIEW_PX[state.view] * state.scale;
  return Math.max(1, Math.round(screenDaysOf(state, pxPerDay) * STEP_SCREENS));
}

// 视口驱动的时间轴范围：按容器宽度展开约 VIEWPORT_SCREENS 屏，焦点落在左侧 1/3，
// 事件不会被远年数据拉爆，窄屏也不浪费刻度。周/月视图对齐到周一/月初，保证刻度不歪。
function spanOf(state) {
  const focus = dateOf(state.focusDate) || bjToday();
  const pxPerDay = VIEW_PX[state.view] * state.scale;
  const screenDays = screenDaysOf(state, pxPerDay);
  const totalDays = Math.max(
    VIEWPORT_MIN_DAYS,
    Math.min(VIEWPORT_MAX_DAYS, Math.round(screenDays * VIEWPORT_SCREENS)),
  );
  const backDays = Math.max(1, Math.round(screenDays / 3));
  let start, end;
  if (state.view === "day") {
    start = addDays(focus, -backDays);
    end = addDays(start, totalDays);
  } else if (state.view === "week") {
    start = mondayOf(addDays(focus, -backDays));
    end = addDays(start, Math.max(7, Math.ceil(totalDays / 7) * 7));
  } else {
    start = firstOfMonth(addMonths(focus, -Math.max(1, Math.round(backDays / 30))));
    end = addMonths(start, Math.max(1, Math.ceil(totalDays / 30)));
  }
  return { start, end, pxPerDay };
}

function viewportEventsOf(events, range) {
  const out = [];
  for (const ev of events ?? []) {
    const b = eventDayBounds(ev);
    if (!b) continue;
    if (b.end <= range.start || b.start >= range.end) continue;
    out.push({ ev, bounds: b });
  }
  return out;
}

function sortRows(items, state) {
  if (state.sortMode === "manual") {
    const rank = new Map(state.order.map((key, i) => [key, i]));
    return items.slice().sort((a, b) => {
      const ra = rank.get(evKey(a.ev)), rb = rank.get(evKey(b.ev));
      if (ra != null && rb != null) return ra - rb;
      if (ra != null) return -1;
      if (rb != null) return 1;
      return Number(a.ev.start_ts) - Number(b.ev.start_ts);
    });
  }
  return items.slice().sort((a, b) => Number(a.ev.start_ts) - Number(b.ev.start_ts) || String(a.ev.summary).localeCompare(String(b.ev.summary)));
}

// ═══════════════════════════════════════════════════════════════════════
// 3. 刻度与视口
// ═══════════════════════════════════════════════════════════════════════

function makeScale(range, view, trackW) {
  const scale = h("div", "gantt-scale");
  scale.style.width = `${trackW}px`;
  if (view === "day") {
    let c = new Date(range.start.getTime());
    while (c < range.end) {
      const d = c.getUTCDate();
      const mo = c.getUTCMonth() + 1;
      const label = d === 1 ? (mo === 1 ? `${c.getUTCFullYear()}·1月` : `${mo}月`) : String(d);
      const tick = h("div", "gantt-tick", label);
      tick.style.width = `${range.pxPerDay}px`;
      if (c.getUTCDay() === 0 || c.getUTCDay() === 6) tick.classList.add("is-weekend");
      scale.append(tick);
      c = addDays(c, 1);
    }
  } else if (view === "week") {
    let c = new Date(range.start.getTime());
    while (c < range.end) {
      const mo = c.getUTCMonth() + 1;
      const d = c.getUTCDate();
      const label = (mo === 1 && d <= 7) ? `${String(c.getUTCFullYear()).slice(2)}/1/${d}` : `${mo}/${d}`;
      const tick = h("div", "gantt-tick", label);
      tick.style.width = `${7 * range.pxPerDay}px`;
      scale.append(tick);
      c = addDays(c, 7);
    }
  } else {
    let c = new Date(range.start.getTime());
    while (c < range.end) {
      const tick = h("div", "gantt-tick", `${c.getUTCFullYear()}-${pad2(c.getUTCMonth() + 1)}`);
      tick.style.width = `${daysInMonth(c) * range.pxPerDay}px`;
      scale.append(tick);
      c = addMonths(c, 1);
    }
  }
  return scale;
}

// ── 渲染分区 ──────────────────────────────────────────────────────────
// renderGantt 只负责组装；下面每个函数管一块，改一块不用读整段。

// 工具条：视图切换 + 日期导航 + 缩放 + 新建 + 排序 + 刷新。
// 返回 { bar, dateInput }，dateInput 供滚动续载时回写焦点日期。
function buildToolbar(state, range, rows) {
  const bar = h("div", "gantt-toolbar");
  const views = h("div", "gantt-seg");
  for (const v of ["day", "week", "month"]) {
    const b = btn(`gantt-seg-btn${state.view === v ? " is-on" : ""}`, VIEW_LABEL[v], () => {
      state.actions.setView(v);
    });
    views.append(b);
  }

  const nav = h("div", "gantt-nav");
  const dateInput = document.createElement("input");
  dateInput.type = "date";
  dateInput.className = "gantt-date-jump";
  dateInput.value = state.focusDate;
  dateInput.title = "跳转到指定日期（支持任意年份）";
  dateInput.setAttribute("aria-label", "跳转到指定日期");
  dateInput.addEventListener("change", () => {
    if (dateInput.value) state.actions.jumpTo(dateInput.value);
  });
  nav.append(
    btn("gantt-btn gantt-nav-btn", "‹", () => state.actions.step(-1), { "aria-label": "上一周期", title: "上一周期" }),
    btn("gantt-btn gantt-nav-today", "今天", () => state.actions.goToday(), { title: "回到今天" }),
    btn("gantt-btn gantt-nav-btn", "›", () => state.actions.step(1), { "aria-label": "下一周期", title: "下一周期" }),
    dateInput,
  );

  const zoom = (delta) => {
    const sc = state.scrollEl;
    if (sc && state.curPxPerDay > 0 && state.curRangeStartMs != null) {
      const leftDays = sc.scrollLeft / state.curPxPerDay;
      state.scrollAnchor = { type: "left", dateMs: state.curRangeStartMs + leftDays * DAY_MS };
    }
    state.scale = Math.min(2.4, Math.max(0.6, Math.round((state.scale + delta) * 10) / 10));
    writeScale(state.scale);
    state.draw();
  };

  const rangeLabel = `${isoDay(range.start).slice(0, 7)} ~ ${isoDay(addDays(range.end, -1)).slice(0, 7)}`;
  const countText = state.loading ? `${rangeLabel} · 加载中…` : `${rangeLabel} · ${rows.length} 项`;

  // 十个控件按用途分三组：导航 / 缩放 / 操作，组间用细竖线隔开，窄面板折行时也不会糊成一片
  const zoomGroup = h("div", "gantt-tb-group", null, [
    btn("gantt-btn", "−", () => zoom(-0.2), { "data-tip": "缩小", title: "缩小" }),
    btn("gantt-btn", "+", () => zoom(0.2), { "data-tip": "放大", title: "放大" }),
  ]);
  const actionGroup = h("div", "gantt-tb-group", null, [
    btn("gantt-btn gantt-new", "＋ 新建", () => {
      if (state.showForm) { closeSideForm(state); return; }
      if (!state.narrow) pinScrollLeft(state);
      state.selected = null;
      state.editing = null;
      state.showForm = true;
      state.formDraft = null;
      state.skipDraft = true;
      state.draw();
    }),
    btn("gantt-btn gantt-sort", state.sortMode === "manual" ? "排序·手动" : "排序·时间", () => {
      state.sortMode = state.sortMode === "manual" ? "time" : "manual";
      writeSort(state.sortMode);
      if (state.sortMode === "manual" && !state.order.length) {
        state.order = rows.map((r) => evKey(r.ev));
        writeOrder(state.order);
      }
      state.draw();
    }, { title: "切换时间/手动排序；手动时拖动左侧标题调整顺序" }),
    btn("gantt-btn", "刷新", () => state.actions.refresh(), { disabled: state.loading ? "disabled" : null }),
  ]);
  bar.append(
    h("div", "gantt-tb-group", null, [views, nav]),
    zoomGroup,
    actionGroup,
    h("span", `gantt-count${state.loading ? " is-loading" : ""}`, countText),
  );
  return { bar, dateInput };
}

// 一条可点击关闭的提示条。
function buildNotice(state) {
    const noticeEl = h("div", `gantt-notice${state.notice.bad ? " is-bad" : ""}`, state.notice.text);
    noticeEl.title = "点击关闭提示";
    noticeEl.style.cursor = "pointer";
    noticeEl.addEventListener("click", () => { state.notice = null; state.draw(); });
  return noticeEl;
}

// 图例：只统计当前视口内事件，保留已隐藏分类以便恢复；末尾带「＋」管理入口。
function buildLegend(state, inView) {
  const legend = h("div", "gantt-legend");
  const counts = new Map();
  // 每次 draw 重建：删掉的自定义分类不会作为"僵尸 chip"留在图例里
  const cats = new Map();
  for (const { ev } of inView) {
    const c = categoryOf(ev);
    counts.set(c.id, (counts.get(c.id) || 0) + 1);
    cats.set(c.id, c);
  }
  // 用当前规则同步（分类改名/换色后要跟着变），并补齐未出现的分类
  for (const r of allCategories()) cats.set(r.id, r);
  cats.set(NO_CAT.id, NO_CAT);
  state.cats = cats;

  for (const [id, c] of cats) {
    const cnt = counts.get(id) || 0;
    if (cnt === 0 && !state.hidden.has(id)) continue;
    const on = !state.hidden.has(id);
    legend.append(btn(`gantt-chip cat-c-${c.color}${on ? "" : " is-off"}`,
      `${c.label} ${cnt}`, () => {
      if (state.hidden.has(id)) state.hidden.delete(id); else state.hidden.add(id);
      writeHidden(state.hidden);
      state.draw();
    }));
  }
  const catAddBtn = btn("gantt-chip gantt-cat-add", "＋", () => {
    if (!state.narrow) pinScrollLeft(state);
    state.catMgrAnchor = catAddBtn;
    state.showCatMgr = true; state.catMgrDraft = null; state.skipDraft = true; state.draw();
  }, { "aria-label": "管理分类", title: "新建 / 编辑分类" });
  legend.append(catAddBtn);
  // 说明文字并进图例同一行（靠右），省掉一整行高度
  legend.append(h("span", "gantt-legend-key", "圆点=日历归属 · 条底色=分类"));
  return legend;
}

// 时间轴主体：刻度头 + 每事件一行（标题列 sticky，条按视口裁剪）。返回滚动容器。
function buildTimeline(state, rows, range, trackW, labelW) {
  const scroll = h("div", "gantt-scroll");
  state.scrollEl = scroll;
  state.curPxPerDay = range.pxPerDay;
  state.curRangeStartMs = range.start.getTime();
  const inner = h("div", "gantt-inner");
  inner.style.width = `${labelW + trackW}px`;

  const head = h("div", "gantt-head");
  const headLabel = h("div", "gantt-head-label", VIEW_LABEL[state.view]);
  headLabel.style.flexBasis = `${labelW}px`;
  headLabel.style.width = `${labelW}px`;
  head.append(headLabel, makeScale(range, state.view, trackW));
  inner.append(head);

  const body = h("div", "gantt-body");
  const todayX = diffDays(range.start, bjToday()) * range.pxPerDay;
  const clearDropMarks = () => {
    for (const el of body.querySelectorAll(".gantt-row-label")) {
      el.classList.remove("is-drop-target", "is-drop-after");
    }
  };
  const markDropTarget = (fromKey, targetLabel, targetKey) => {
    clearDropMarks();
    const fromIdx = rows.findIndex((r) => evKey(r.ev) === fromKey);
    const toIdx = rows.findIndex((r) => evKey(r.ev) === targetKey);
    const cls = fromIdx >= 0 && toIdx > fromIdx ? "is-drop-after" : "is-drop-target";
    targetLabel.classList.add(cls);
  };

  for (let rowIdx = 0; rowIdx < rows.length; rowIdx++) {
    const { ev, bounds } = rows[rowIdx];
    const key = evKey(ev);
    const cat = categoryOf(ev);
    const line = h("div", "gantt-row");
    line._evKey = key;
    const label = h("div", "gantt-row-label");
    label.style.flexBasis = `${labelW}px`;
    label.style.width = `${labelW}px`;
    const dot = h("span", `gantt-dot cal-c-${calColor(ev)}`);
    dot._evKey = key;
    const name = h("span", "gantt-row-name", ev.summary);
    label.append(dot, name);
    label.title = `${ev.summary}\n${ev.calendar_name}`;
    name.classList.add("is-clickable");
    const a11yLabel = `${ev.summary}，${humanTime(ev)}`;
    bindOpen(name, ev, state, a11yLabel);
    if (state.sortMode === "manual") {
      label.classList.add("is-manual");
      dot.classList.add("is-handle");
      dot.setAttribute("role", "button");
      dot.tabIndex = 0;
      dot.setAttribute("aria-label", `调整「${ev.summary}」排序，按上下方向键移动`);
      dot.title = "拖动或按 ↑↓ 调整顺序";

      // 键盘 ↑↓ 移动排序
      dot.addEventListener("keydown", (e) => {
        if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return;
        e.preventDefault();
        const nextIdx = e.key === "ArrowUp" ? rowIdx - 1 : rowIdx + 1;
        if (nextIdx < 0 || nextIdx >= rows.length) return;
        state.focusSortKey = key;
        state.actions.move(key, evKey(rows[nextIdx].ev));
      });

      // 触屏 / 触控笔经 Pointer Events 拖手柄排序（避免与标题文字纵向滚动冲突）
      let ptrId = null;
      let ptrTarget = null;
      dot.addEventListener("pointerdown", (e) => {
        if (e.pointerType === "mouse") return;
        ptrId = e.pointerId;
        ptrTarget = null;
        state.dragKey = key;
        dot.classList.add("is-dragging");
        dot.setPointerCapture?.(e.pointerId);
        e.preventDefault();
      });
      dot.addEventListener("pointermove", (e) => {
        if (ptrId == null || e.pointerId !== ptrId) return;
        let hit = null;
        for (const rEl of body.querySelectorAll(".gantt-row")) {
          const rect = rEl.getBoundingClientRect?.();
          if (rect && e.clientY >= rect.top && e.clientY <= rect.bottom) { hit = rEl; break; }
        }
        if (hit && hit._evKey && hit._evKey !== key) {
          ptrTarget = hit._evKey;
          const lbl = hit.querySelector(".gantt-row-label");
          if (lbl) markDropTarget(key, lbl, ptrTarget);
        } else {
          ptrTarget = null;
          clearDropMarks();
        }
      });
      const finishPtr = (e) => {
        if (ptrId == null || e.pointerId !== ptrId) return;
        ptrId = null;
        dot.classList.remove("is-dragging");
        clearDropMarks();
        const to = ptrTarget;
        ptrTarget = null;
        state.dragKey = null;
        if (to && to !== key) state.actions.move(key, to);
      };
      dot.addEventListener("pointerup", finishPtr);
      dot.addEventListener("pointercancel", finishPtr);

      // 桌面鼠标 HTML5 拖拽：整行标签都可拖，目标面积大
      label.draggable = true;
      label.addEventListener("dragstart", (e) => {
        state.dragKey = key;
        dot.classList.add("is-dragging");
        if (e.dataTransfer) { e.dataTransfer.effectAllowed = "move"; e.dataTransfer.setData("text/plain", key); }
      });
      label.addEventListener("dragend", () => {
        dot.classList.remove("is-dragging");
        clearDropMarks();
        state.dragKey = null;
      });
      label.addEventListener("dragover", (e) => {
        if (!state.dragKey || state.dragKey === key) return;
        e.preventDefault();
        markDropTarget(state.dragKey, label, key);
      });
      label.addEventListener("dragleave", () => label.classList.remove("is-drop-target", "is-drop-after"));
      label.addEventListener("drop", (e) => {
        e.preventDefault();
        clearDropMarks();
        const from = state.dragKey || (e.dataTransfer ? e.dataTransfer.getData("text/plain") : "");
        if (from && from !== key) state.actions.move(from, key);
        state.dragKey = null;
      });
    }
    line.append(label);

    const lane = h("div", "gantt-lane");
    lane.style.width = `${trackW}px`;

    // 将事件条裁剪在当前视口 [range.start, range.end) 内，避免跨年事件撑爆画布或标题被切掉
    const clippedLeft = bounds.start < range.start;
    const clippedRight = bounds.end > range.end;
    const visStart = clippedLeft ? range.start : bounds.start;
    const visEnd = clippedRight ? range.end : bounds.end;
    const offsetDays = diffDays(range.start, visStart);
    const visDays = Math.max(1, diffDays(visStart, visEnd));
    const leftPx = offsetDays * range.pxPerDay;
    const barW = Math.min(trackW - leftPx, Math.max(8, visDays * range.pxPerDay - 2));

    const barCls = [
      "gantt-bar",
      `cat-c-${cat.color}`,
      ev.all_day ? "is-allday" : "",
      clippedLeft ? "is-clipped-left" : "",
      clippedRight ? "is-clipped-right" : "",
    ].filter(Boolean).join(" ");

    const barEl = h("div", barCls);
    barEl.style.left = `${leftPx}px`;
    barEl.style.width = `${barW}px`;
    barEl.title = `${ev.summary}\n${humanTime(ev)}${ev.location ? "\n" + ev.location : ""}`;
    if (barW >= 22) barEl.textContent = String(ev.summary ?? "");
    bindOpen(barEl, ev, state, a11yLabel);
    lane.append(barEl);

    if (todayX >= 0 && todayX <= trackW) {
      const marker = h("div", "gantt-today");
      marker.style.left = `${todayX}px`;
      lane.append(marker);
    }
    line.append(lane);
    body.append(line);
  }
  if (!rows.length) {
    const emptyMsg = state.loading ? "正在加载该时段日程…" : "当前时段/筛选下没有日程";
    body.append(h("div", "gantt-empty", emptyMsg));
  }
  inner.append(body);
  scroll.append(inner);
  return scroll;
}

// 横向滚动：自绘常驻滚动条 + 边缘续载 + 滚动位置锚定。
function attachScrollController(state, root, scroll, range, dateInput) {
  // 滚动锚点由 state.scrollAnchor 统一维护，多次重绘（加载中 → 加载完成）不丢位置
  const applyScroll = (scrollEl) => {
    if (!scrollEl || !scrollEl.isConnected) return;
    const anchor = state.scrollAnchor;
    if (typeof window !== "undefined" && window.__ganttPinLog) {
      console.log("[apply]", anchor ? anchor.type : null, "anchorMs", anchor ? anchor.dateMs : null,
        "startMs", range.start.getTime(), "px", range.pxPerDay, "clientW", scrollEl.clientWidth);
    }
    if (anchor) {
      const targetDays = (anchor.dateMs - range.start.getTime()) / DAY_MS;
      const rawX = targetDays * range.pxPerDay;
      const targetX = anchor.type === "center"
        ? Math.max(0, rawX - scrollEl.clientWidth / 3)
        : Math.max(0, rawX);
      const maxX = Math.max(0, scrollEl.scrollWidth - scrollEl.clientWidth);
      scrollEl.scrollLeft = Math.min(maxX, targetX);
      if (typeof window !== "undefined" && window.__ganttPinLog) {
        console.log("[apply-out]", "targetDays", Math.round(targetDays * 100) / 100,
          "rawX", Math.round(rawX), "targetX", Math.round(targetX), "maxX", Math.round(maxX),
          "left", Math.round(scrollEl.scrollLeft));
      }
    }
    scrollEl.scrollTop = state.scrollTop || 0;
  };

  const hbar = h("div", "gantt-hscroll");
  const hthumb = h("div", "gantt-hthumb");
  hbar.append(hthumb);
  root.append(hbar);

  let dragX = null, dragLeft = 0;
  let scrollTimer = null;
  let programmaticScroll = false;

  const syncHbar = () => {
    const view = scroll.clientWidth, total = scroll.scrollWidth;
    if (!view || total <= view + 1) { hbar.style.display = "none"; return; }
    hbar.style.display = "block";
    const ratio = view / total;
    const thumbW = Math.max(24, Math.floor(view * ratio));
    hthumb.style.width = `${thumbW}px`;
    const maxLeft = view - thumbW;
    const left = total > view ? (scroll.scrollLeft / (total - view)) * maxLeft : 0;
    hthumb.style.left = `${Math.max(0, Math.min(maxLeft, left))}px`;
  };

  const checkEdgeAndFocus = () => {
    if (!scroll.isConnected || dragX != null || programmaticScroll) return;
    const viewW = scroll.clientWidth;
    const totalW = scroll.scrollWidth;
    if (!viewW || totalW <= viewW + 40) return;

    // 同步当前滚动位置与中心焦点日期
    const leftDays = scroll.scrollLeft / range.pxPerDay;
    state.scrollAnchor = { type: "left", dateMs: range.start.getTime() + leftDays * DAY_MS };
    state.scrollTop = scroll.scrollTop;

    const centerDays = Math.round((scroll.scrollLeft + viewW / 2) / range.pxPerDay);
    state.focusDate = isoDay(addDays(range.start, centerDays));
    if (mem) mem.focusDate = state.focusDate;
    if (dateInput.isConnected && document.activeElement !== dateInput) {
      dateInput.value = state.focusDate;
    }

    const nearLeft = scroll.scrollLeft <= 12;
    const nearRight = scroll.scrollLeft >= totalW - viewW - 12;
    if (nearLeft) {
      state.actions.slideViewport(-1);
    } else if (nearRight) {
      state.actions.slideViewport(1);
    }
  };

  scroll.addEventListener("scroll", () => {
    syncHbar();
    if (programmaticScroll) return;
    state.scrollTop = scroll.scrollTop;
    if (range.pxPerDay > 0) {
      state.scrollAnchor = { type: "left", dateMs: range.start.getTime() + (scroll.scrollLeft / range.pxPerDay) * DAY_MS };
    }
    if (scrollTimer) clearTimeout(scrollTimer);
    scrollTimer = setTimeout(checkEdgeAndFocus, 180);
  }, { passive: true });

  scroll.addEventListener("wheel", (e) => {
    if (Math.abs(e.deltaX) <= Math.abs(e.deltaY)) return;
    const max = scroll.scrollWidth - scroll.clientWidth;
    if (max <= 0) return;
    const next = Math.max(0, Math.min(max, scroll.scrollLeft + e.deltaX));
    if (next !== scroll.scrollLeft) { scroll.scrollLeft = next; e.preventDefault(); }
  }, { passive: false });

  hthumb.addEventListener("pointerdown", (e) => {
    dragX = e.clientX;
    dragLeft = parseFloat(hthumb.style.left) || 0;
    hthumb.setPointerCapture(e.pointerId);
    hthumb.classList.add("is-dragging");
    e.preventDefault();
  });
  hthumb.addEventListener("pointermove", (e) => {
    if (dragX == null) return;
    const view = scroll.clientWidth, total = scroll.scrollWidth;
    const thumbW = hthumb.offsetWidth, maxLeft = Math.max(0, view - thumbW);
    const next = Math.max(0, Math.min(maxLeft, dragLeft + (e.clientX - dragX)));
    hthumb.style.left = `${next}px`;
    scroll.scrollLeft = maxLeft > 0 ? (next / maxLeft) * (total - view) : 0;
  });
  const endDrag = () => {
    if (dragX == null) return;
    dragX = null;
    hthumb.classList.remove("is-dragging");
    if (scrollTimer) clearTimeout(scrollTimer);
    scrollTimer = setTimeout(checkEdgeAndFocus, 60);
  };
  hthumb.addEventListener("pointerup", endDrag);
  hthumb.addEventListener("pointercancel", endDrag);

  root._applyScroll = () => {
    if (!scroll.isConnected) return;
    programmaticScroll = true;
    applyScroll(scroll);
    syncHbar();
    requestAnimationFrame(() => {
      if (scroll.isConnected) {
        applyScroll(scroll);
        syncHbar();
      }
      requestAnimationFrame(() => { programmaticScroll = false; });
    });
  };
}

// ═══════════════════════════════════════════════════════════════════════
// 4. 甘特图渲染
// ═══════════════════════════════════════════════════════════════════════

function renderGantt(state, expanded) {
  const root = h("div", "gantt-root");
  // 记下本次渲染实际用的 focusDate：滚动后 checkEdgeAndFocus 会提前改 focusDate，
  // 而 pin 出来的锚点是按上一次渲染的 range 算的，两边不一致会把位置 clamp 成 0。
  state.rangeFocus = state.focusDate;
  const range = spanOf(state);
  const totalDays = Math.max(1, diffDays(range.start, range.end));
  const trackW = Math.ceil(totalDays * range.pxPerDay);
  const labelW = state.narrow ? 104 : (expanded ? 168 : 128);

  const inView = viewportEventsOf(state.data?.events ?? [], range);
  const visibleItems = inView.filter(({ ev }) => !state.hidden.has(categoryOf(ev).id));
  const rows = sortRows(visibleItems, state);

  // 左侧栏：工具条 + 图例 + 时间轴（右侧详情打开时只挤压这一栏的宽度，不覆盖）
  const main = h("div", "gantt-main");
  const { bar, dateInput } = buildToolbar(state, range, rows);
  main.append(bar);
  if (state.notice) main.append(buildNotice(state));
  main.append(buildLegend(state, inView));
  const scroll = buildTimeline(state, rows, range, trackW, labelW);
  main.append(scroll);
  attachScrollController(state, main, scroll, range, dateInput);
  root.append(main);
  // 滚动位置还原挂在最外层 root 上（draw 里调用 root._applyScroll）
  root._applyScroll = main._applyScroll;
  return root;
}

// 表单初始值：编辑时按事件回填，新建时落在当前视口内的今天（否则用焦点日）。
// ═══════════════════════════════════════════════════════════════════════
// 5. 表单（新建 / 编辑）
// ═══════════════════════════════════════════════════════════════════════

function formInitialValues(state, editEv, range) {
  const today = bjToday();
  const defaultDay = (today >= range.start && today < range.end) ? isoDay(today) : state.focusDate;
  let initStart = defaultDay, initEnd = defaultDay, initTS = "09:00", initTE = "10:00";
  if (editEv) {
    if (editEv.all_day) {
      initStart = dayKey(editEv.start);
      const e = dateOf(editEv.end);
      initEnd = e ? isoDay(addDays(e, -1)) : initStart;
    } else {
      const s = bjFields(editEv.start_ts), e = bjFields(editEv.end_ts);
      if (s) { initStart = `${s.y}-${pad2(s.mo + 1)}-${pad2(s.d)}`; initTS = `${pad2(s.h)}:${pad2(s.mi)}`; }
      if (e) { initEnd = `${e.y}-${pad2(e.mo + 1)}-${pad2(e.d)}`; initTE = `${pad2(e.h)}:${pad2(e.mi)}`; }
    }
  }
  return { initStart, initEnd, initTS, initTE };
}

// 分类下拉：只列出已有分类。新建/改名/换色统一走图例栏的「＋」管理弹窗。
function buildCategoryPicker(state, editEv) {
  const catSel = document.createElement("select");
  catSel.className = "gantt-input"; catSel.classList.add("gantt-f-cat");
  const noneOpt = document.createElement("option"); noneOpt.value = "none"; noneOpt.textContent = "无分类";
  catSel.append(noneOpt);
  function fillCatOptions(keep) {
    catSel.replaceChildren(noneOpt);
    for (const r of allCategories()) {
      const o = document.createElement("option"); o.value = r.id; o.textContent = r.label; catSel.append(o);
    }
    if (keep) catSel.value = keep;
  }
  fillCatOptions();
  if (editEv) {
    const cur = categoryOf(editEv);
    fillCatOptions(allCategories().some((r) => r.id === cur.id) ? cur.id : "none");
  }
  return { catSel };
}

// 提交表单：组 payload → create/update → 跳到目标日期。
async function submitEventForm(state, editEv, f) {
  // 提交按钮是 type=button，在输入框按 Enter 走 form submit 仍会进来，这里统一挡一次
  if (state.submitting) return;
  const summary = f.title.value.trim();
  if (!summary) { f.title.focus(); return; }
  state.submitting = true;
  const category = f.catSel.value;
  const payload = {
    summary,
    calendar_id: f.calSel.value,
    all_day: f.allDay.checked,
    category,
    location: f.locInput.value.trim(),
    description: f.descInput.value.trim(),
    start: f.allDay.checked ? f.startDate.value : `${f.startDate.value}T${f.timeStart.value}`,
    end: (f.endDate.value || f.startDate.value) + (f.allDay.checked ? "" : `T${f.timeEnd.value}`),
  };
  const submitBtn = f.form.querySelector(".gantt-submit");
  if (submitBtn) { submitBtn.disabled = true; submitBtn.textContent = editEv ? "保存中…" : "添加中…"; }
  try {
    if (editEv) {
      await state.actions.update({ ...payload, event_id: editEv.id });
    } else {
      await state.actions.create(payload);
    }
    const targetDay = f.startDate.value;
    state.showForm = false;
    state.editing = null;
    state.formDraft = null;
    state.skipDraft = true;
    state.notice = { text: editEv ? `已修改「${summary}」` : `已添加「${summary}」`, bad: false };
    // 新建或改期到其他年份（如 2030）时直接切到目标日期并强制刷新该视口
    state.actions.jumpTo(targetDay, { force: true });
  } catch (err) {
    state.notice = { text: `${editEv ? "修改" : "添加"}失败：${String(err?.message || err)}`, bad: true };
    if (submitBtn) { submitBtn.disabled = false; submitBtn.textContent = editEv ? "保存修改" : "添加"; }
    state.draw();
  } finally {
    state.submitting = false;
  }
}

// 表单与分类管理弹窗草稿：draw 会整体重建 DOM，重建前把已输入值与光标存进 state，重建后回填。
const FORM_FIELDS = ["title", "cal", "allDay", "start", "end", "ts", "te", "loc", "desc", "cat"];
function formKeyOf(editEv) { return editEv ? evKey(editEv) : "new"; }
function isInside(node, ancestor) {
  for (let p = node; p; p = p.parentNode) if (p === ancestor) return true;
  return false;
}
function captureSelection(el) {
  try {
    if (el && typeof el.selectionStart === "number") {
      return { start: el.selectionStart, end: el.selectionEnd ?? el.selectionStart };
    }
  } catch {}
  return null;
}
function restoreSelection(el, sel) {
  try {
    if (el && sel && typeof el.setSelectionRange === "function") {
      el.setSelectionRange(sel.start, sel.end);
    }
  } catch {}
}
function captureDrafts(host, state) {
  const form = host.querySelector(".gantt-form");
  if (form && state.showForm) {
    const f = (name) => form.querySelector(".gantt-f-" + name);
    const active = document.activeElement;
    const focusField = active && isInside(active, form)
      ? FORM_FIELDS.find((n) => active.classList?.contains("gantt-f-" + n)) || ""
      : "";
    state.formDraft = {
      key: formKeyOf(state.editing),
      title: f("title")?.value ?? "",
      cal: f("cal")?.value ?? "",
      allDay: !!f("allDay")?.checked,
      start: f("start")?.value ?? "",
      end: f("end")?.value ?? "",
      ts: f("ts")?.value ?? "",
      te: f("te")?.value ?? "",
      loc: f("loc")?.value ?? "",
      desc: f("desc")?.value ?? "",
      cat: f("cat")?.value ?? "",
      focus: focusField,
      sel: focusField ? captureSelection(active) : null,
    };
  } else if (!state.showForm) {
    state.formDraft = null;
  }

  const mgr = host.querySelector(".gantt-catmgr");
  if (mgr && state.showCatMgr) {
    const active = document.activeElement;
    const nameInp = mgr.querySelector(".gantt-cat-name");
    const newColorDot = mgr.querySelector(".gantt-catmgr-new .gantt-color-dot.is-on");
    const items = {};
    let focusItem = null;
    for (const row of mgr.querySelectorAll(".gantt-catmgr-item")) {
      const id = row._catId || row.getAttribute?.("data-cat-id");
      if (!id) continue;
      const inp = row.querySelector(".gantt-input");
      const dot = row.querySelector(".gantt-color-dot.is-on");
      items[id] = { label: inp?.value ?? "", color: dot?._color || "" };
      if (active && inp && active === inp) focusItem = id;
    }
    state.catMgrDraft = {
      newName: nameInp ? nameInp.value : "",
      newColor: newColorDot?._color || "",
      items,
      focus: active && nameInp && active === nameInp
        ? { kind: "new", sel: captureSelection(nameInp) }
        : focusItem ? { kind: "item", id: focusItem, sel: captureSelection(active) } : null,
    };
  } else if (!state.showCatMgr) {
    state.catMgrDraft = null;
  }
}

function closeSideForm(state) {
  if (!state.narrow) pinScrollLeft(state);
  state.showForm = false;
  state.editing = null;
  state.formDraft = null;
  state.notice = null;
  state.skipDraft = true;
  state.draw();
}

// 带色点的下拉：原生 select 没法给 option 上色，这里自己画一个。
function buildDotSelect(options, current, onChange) {
  const wrap = h("div", "gantt-select");
  const hidden = document.createElement("input");
  hidden.type = "hidden";
  hidden.value = current;
  const trigger = document.createElement("button");
  trigger.type = "button";
  trigger.className = "gantt-select-trigger";
  const list = h("div", "gantt-select-list");
  list.style.display = "none";

  const find = (id) => options.find((o) => o.id === id) || options[0];
  const paint = () => {
    const cur = find(hidden.value);
    trigger.replaceChildren(
      h("span", "gantt-dot-mini cat-c-" + cur.color),
      h("span", "gantt-select-text", cur.label),
      h("span", "gantt-select-caret", "\u25be"),
    );
  };
  for (const o of options) {
    const item = document.createElement("button");
    item.type = "button";
    item.className = "gantt-select-opt" + (o.id === current ? " is-on" : "");
    item.append(h("span", "gantt-dot-mini cat-c-" + o.color), h("span", "", o.label));
    item.addEventListener("click", () => {
      hidden.value = o.id;
      paint();
      list.style.display = "none";
      if (onChange) onChange(o.id);
    });
    list.append(item);
  }
  // 列表挂进 .gantt-panel 内部、absolute 定位：body 上 fixed 会被宿主抽屉层盖住，
  // 点选项的 pointer 事件会落到下面的输入框上。
  if (typeof document !== "undefined") {
    document.querySelectorAll(".gantt-select-list").forEach((n) => n.remove());
  }
  const panel = trigger.closest ? trigger.closest(".gantt-panel") : null;
  const placeList = () => {
    const r = trigger.getBoundingClientRect();
    if (panel) {
      const pr = panel.getBoundingClientRect();
      list.style.left = `${Math.round(r.left - pr.left)}px`;
      list.style.top = `${Math.round(r.bottom - pr.top + 4)}px`;
    } else {
      list.style.left = `${Math.round(r.left)}px`;
      list.style.top = `${Math.round(r.bottom + 4)}px`;
    }
    list.style.width = `${Math.round(Math.max(160, r.width))}px`;
  };
  trigger.addEventListener("click", (e) => {
    e.stopPropagation();
    const opening = list.style.display === "none";
    if (typeof document !== "undefined") {
      document.querySelectorAll(".gantt-select-list").forEach((n) => { n.style.display = "none"; });
    }
    if (!opening) return;
    placeList();
    list.style.display = "block";
  });
  const onDoc = (e) => {
    if (wrap.contains(e.target) || list.contains(e.target)) return;
    list.style.display = "none";
  };
  document.addEventListener("pointerdown", onDoc, true);
  wrap.append(hidden, trigger);
  const listHost = panel || wrap;
  listHost.append(list);
  paint();
  return { el: wrap, hidden, refresh: paint };
}

// 右侧「新建 / 编辑日程」表单：与事件详情共用同一套侧栏容器。
function renderSideForm(state, editEv) {
  const range = spanOf(state);
  const editing = !!editEv;
  const drawer = h("aside", "gantt-detail gantt-sideform");
  const form = h("form", "gantt-form gantt-sideform-form");

  const head = h("div", "gantt-detail-head");
  head.append(h("span", "gantt-detail-kicker", editing ? "编辑日程" : "新建日程"));
  head.append(btn("gantt-detail-close", "\u00d7", () => closeSideForm(state),
    { "aria-label": "关闭", title: "关闭" }));
  drawer.append(head);

  const body = h("div", "gantt-detail-body gantt-sideform-body");

  const title = document.createElement("input");
  title.type = "text"; title.className = "gantt-input gantt-f-title";
  title.placeholder = "日程标题"; title.required = true; title.maxLength = 200;
  if (editing) title.value = String(editEv.summary || "");

  // 日历：带色点的自定义下拉
  const calOpts = [];
  for (const c of state.data?.calendars ?? []) {
    if (String(c.id).endsWith("@builtin")) continue;
    calOpts.push({ id: c.id, label: c.name, color: c.color || "slate" });
  }
  if (!calOpts.length) calOpts.push({ id: "primary", label: "主日历", color: "slate" });
  const curCal = editing
    ? (calOpts.find((c) => c.id === editEv.calendar_id) || calOpts[0]).id
    : (calOpts.find((c) => c.id === state.data?.calendars?.find((x) => x.primary)?.id) || calOpts[0]).id;
  const calPicker = buildDotSelect(calOpts, curCal, null);
  const calSel = calPicker.hidden;
  calSel.className = "gantt-f-cal";
  if (editing) calPicker.el.classList.add("is-disabled");

  const { initStart, initEnd, initTS, initTE } = formInitialValues(state, editEv, range);
  const startDate = document.createElement("input");
  startDate.type = "date"; startDate.className = "gantt-input gantt-f-start"; startDate.value = initStart;
  const endDate = document.createElement("input");
  endDate.type = "date"; endDate.className = "gantt-input gantt-f-end"; endDate.value = initEnd;
  const timeStart = document.createElement("input");
  timeStart.type = "time"; timeStart.className = "gantt-input gantt-f-ts"; timeStart.value = initTS;
  const timeEnd = document.createElement("input");
  timeEnd.type = "time"; timeEnd.className = "gantt-input gantt-f-te"; timeEnd.value = initTE;
  const allDay = document.createElement("input");
  allDay.type = "checkbox"; allDay.className = "gantt-f-allDay";
  if (editing) allDay.checked = !!editEv.all_day;

  const locInput = document.createElement("input");
  locInput.type = "text"; locInput.className = "gantt-input gantt-f-loc";
  locInput.placeholder = "地点（可选）"; locInput.maxLength = 200;
  if (editing && editEv.location) locInput.value = String(editEv.location);

  const descInput = document.createElement("textarea");
  descInput.className = "gantt-input gantt-textarea gantt-f-desc";
  descInput.placeholder = "备注 / 内容（可选）";
  descInput.rows = 2; descInput.maxLength = 1200;
  if (editing && editEv.description) descInput.value = String(editEv.description);

  // 分类：带色点的自定义下拉
  const catOpts = [{ id: "none", label: "无分类", color: "slate" }]
    .concat(allCategories().map((r) => ({ id: r.id, label: r.label, color: r.color })));
  const curCat = editing
    ? (catOpts.some((o) => o.id === categoryOf(editEv).id) ? categoryOf(editEv).id : "none")
    : "none";
  const catPicker = buildDotSelect(catOpts, curCat, null);
  const catSel = catPicker.hidden;
  catSel.className = "gantt-f-cat";

  // 字段排版
  const field = (label, control) => {
    const row = h("div", "gantt-sf-field");
    row.append(h("label", "gantt-sf-label", label), control);
    return row;
  };
  const startInline = h("div", "gantt-sf-inline");
  startInline.append(startDate, timeStart);
  const endInline = h("div", "gantt-sf-inline");
  endInline.append(endDate, timeEnd);
  const allDayRow = h("label", "gantt-sf-check");
  allDayRow.append(allDay, h("span", "", "全天"));

  startDate.addEventListener("change", () => {
    if (!endDate.value || endDate.value < startDate.value) endDate.value = startDate.value;
  });
  const syncAllDay = () => {
    timeStart.style.display = allDay.checked ? "none" : "";
    timeEnd.style.display = allDay.checked ? "none" : "";
  };
  allDay.addEventListener("change", syncAllDay);
  syncAllDay();

  // 备注随内容增高，但有上限
  const growDesc = () => {
    descInput.style.height = "auto";
    descInput.style.height = `${Math.min(descInput.scrollHeight, 150)}px`;
  };
  descInput.addEventListener("input", growDesc);

  body.append(field("标题", title));
  body.append(field("日历", calPicker.el));
  body.append(allDayRow);
  body.append(field("开始", startInline));
  body.append(field("结束", endInline));
  body.append(field("分类", catPicker.el));
  body.append(field("地点", locInput));
  body.append(field("备注", descInput));
  drawer.append(body);

  const fields = { form, title, calSel, allDay, startDate, timeStart, timeEnd, endDate, locInput, descInput, catSel };

  // 重绘不丢已输入内容
  const draft = state.formDraft && state.formDraft.key === formKeyOf(editEv) ? state.formDraft : null;
  if (draft) {
    title.value = draft.title;
    if (!editing && draft.cal) { calSel.value = draft.cal; calPicker.refresh(); }
    allDay.checked = draft.allDay;
    if (draft.start) startDate.value = draft.start;
    if (draft.end) endDate.value = draft.end;
    if (draft.ts) timeStart.value = draft.ts;
    if (draft.te) timeEnd.value = draft.te;
    locInput.value = draft.loc;
    descInput.value = draft.desc;
    if (draft.cat) { catSel.value = draft.cat; catPicker.refresh(); }
    syncAllDay();
  }

  // 底部固定操作栏
  const actions = h("div", "gantt-detail-actions gantt-sideform-actions");
  const cancelBtn = btn("gantt-btn gantt-sf-cancel", "取消", () => closeSideForm(state));
  const submitBtn = btn("gantt-btn gantt-submit", state.submitting
    ? (editing ? "保存中…" : "添加中…")
    : (editing ? "保存" : "添加"), () => submitEventForm(state, editEv, fields));
  const syncSubmit = () => {
    submitBtn.disabled = !!state.submitting || !title.value.trim();
  };
  title.addEventListener("input", syncSubmit);
  syncSubmit();
  actions.append(cancelBtn, submitBtn);
  drawer.append(actions);

  form.append(body, actions);
  drawer.append(form);
  // 用 form 包住内容区与操作区，抽屉本身只做容器
  drawer.replaceChildren(head, form);

  form.addEventListener("submit", (e) => { e.preventDefault(); submitEventForm(state, editEv, fields); });
  form.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      e.stopPropagation();
      e.preventDefault();
      closeSideForm(state);
    } else if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
      e.preventDefault();
      submitEventForm(state, editEv, fields);
    }
  });

  setTimeout(() => {
    if (form.isConnected && !form.contains(document.activeElement)) {
      title.focus();
      try { title.setSelectionRange(title.value.length, title.value.length); } catch {}
    }
    growDesc();
  }, 0);

  return drawer;
}

// ═══════════════════════════════════════════════════════════════════════
// 6. 日程详情弹窗
// ═══════════════════════════════════════════════════════════════════════

// 事件详情卡片：右侧抽屉（窄屏为底部弹出）。
// 视觉层级只有三级——标题 / 时间日期 / 灰色辅助信息；全卡只在标题下和操作区上各一条分隔线。
function renderPopover(ev, state, close) {
  const readonly = isBuiltinEvent(ev);
  const parts = humanParts(ev);
  const drawer = h("aside", "gantt-detail");

  // 头部：kicker + 全天徽章 + 关闭
  const head = h("div", "gantt-detail-head");
  head.append(h("span", "gantt-detail-kicker", "事件详情"));
  if (ev.all_day) head.append(h("span", "gantt-detail-badge", "全天"));
  head.append(btn("gantt-detail-close", "×", close, { "aria-label": "关闭", title: "关闭" }));
  drawer.append(head);

  // 一级：标题
  drawer.append(h("h2", "gantt-detail-title", ev.summary));

  // 二级/三级：日期、日历、地点、描述
  const body = h("div", "gantt-detail-body");

  const dateRow = h("div", "gantt-detail-row");
  dateRow.append(
    h("span", "gantt-detail-icon", null, [svgIcon(ICON_CAL)]),
    h("div", "gantt-detail-text", null, [
      h("div", "gantt-detail-primary", parts.date),
      h("div", "gantt-detail-secondary", ev.all_day ? "全天" : parts.time),
    ]),
  );
  body.append(dateRow);

  if (ev.calendar_name) {
    const text = h("div", "gantt-detail-text", null, [
      h("div", "gantt-detail-primary", ev.calendar_name + (readonly ? " · 只读" : "")),
    ]);
    const mail = String(ev.calendar_id || "");
    if (mail.includes("@")) text.append(h("div", "gantt-detail-secondary", mail));
    const calRow = h("div", "gantt-detail-row");
    calRow.append(h("span", "gantt-detail-icon", null, [svgIcon(ICON_CAL_DOT)]), text);
    body.append(calRow);
  }

  if (ev.location) {
    body.append(h("div", "gantt-detail-row", null, [
      h("span", "gantt-detail-icon", null, [svgIcon(ICON_PIN)]),
      h("div", "gantt-detail-text", null, [h("div", "gantt-detail-primary", ev.location)]),
    ]));
  }

  if (ev.description) body.append(h("p", "gantt-detail-desc", ev.description));
  drawer.append(body);

  // 底部操作区（固定）
  const actions = h("div", "gantt-detail-actions");
  if (ev.html_link) {
    const a = document.createElement("a");
    a.className = "gantt-detail-action";
    a.href = ev.html_link;
    a.target = "_blank";
    a.rel = "noopener noreferrer";
    a.append(svgIcon(ICON_OPEN, 14), readonly ? "查看官方公告" : "在 Google 日历打开");
    actions.append(a);
  }

  if (!readonly) {
    const editBtn = document.createElement("button");
    editBtn.type = "button";
    editBtn.className = "gantt-detail-action";
    editBtn.append(svgIcon(ICON_EDIT, 14), "编辑");
    editBtn.addEventListener("click", () => state.actions.edit(ev));
    actions.append(editBtn);

    const confirm = { on: false, timer: null };
    const delBtn = document.createElement("button");
    delBtn.type = "button";
    delBtn.className = "gantt-detail-action gantt-detail-danger";
    delBtn.title = "删除日程";
    delBtn.append(svgIcon(ICON_TRASH, 14));
    delBtn.addEventListener("click", async () => {
      if (!confirm.on) {
        confirm.on = true;
        delBtn.classList.add("is-confirming");
        delBtn.append("确认删除");
        confirm.timer = setTimeout(() => {
          confirm.on = false;
          delBtn.classList.remove("is-confirming");
          delBtn.textContent = "";
          delBtn.append(svgIcon(ICON_TRASH, 14));
        }, 4000);
        return;
      }
      clearTimeout(confirm.timer);
      delBtn.disabled = true;
      try {
        await state.actions.delete({ calendar_id: ev.calendar_id, event_id: ev.id });
        state.selected = null;
        state.notice = { text: `已删除「${ev.summary}」`, bad: false };
        state.actions.refresh();
      } catch (err) {
        state.notice = { text: `删除失败：${String(err?.message || err)}`, bad: true };
        state.draw();
      }
    });
    actions.append(delBtn);
  }

  drawer.append(actions);
  return drawer;
}
function colorPicker(current, onChange) {
  const wrap = h("div", "gantt-color-picker");
  let picked = current;
  const dots = [];
  for (const c of PALETTE) {
    const d = btn("gantt-color-dot cat-c-" + c, "", () => {
      picked = c;
      for (const x of dots) x.classList.toggle("is-on", x._color === c);
      if (onChange) onChange(c);
    }, { "aria-label": "颜色 " + c, title: c });
    d._color = c;
    d.classList.toggle("is-on", c === picked);
    dots.push(d);
    wrap.append(d);
  }
  return { el: wrap, value: () => picked };
}

// 分类管理弹窗：新建（名字+颜色）+ 逐条重命名/换色/删除。
function closeCatManager(state) {
  if (!state.narrow) pinScrollLeft(state);
  state.showCatMgr = false;
  state.catMgrDraft = null;
  state.skipDraft = true;
  state.catMgrAnchor = null;
  state.draw();
}

// 分类管理浮层：锚定在分类栏「＋」按钮正下方，覆盖在表体上，不改变布局。
function placeCatManager(box, anchorEl, panel) {
  if (!box || !panel) return;
  const place = () => {
    if (!box.isConnected || !panel.isConnected) return;
    const p = panel.getBoundingClientRect();
    if (p.width < 40) return;
    const a = anchorEl && anchorEl.isConnected
      ? anchorEl.getBoundingClientRect()
      : { left: p.left + 12, top: p.top + 110, bottom: p.top + 140 };
    const width = Math.min(320, Math.max(280, p.width - 24));
    box.style.width = `${Math.round(width)}px`;
    const minLeft = p.left + 8;
    const maxLeft = Math.min(p.right, window.innerWidth) - width - 8;
    const left = Math.max(minLeft, Math.min(a.left, maxLeft));
    box.style.left = `${Math.round(left)}px`;

    const boxH = box.offsetHeight || 320;
    const spaceBelow = window.innerHeight - a.bottom - 12;
    const spaceAbove = a.top - 12;
    // 优先向下展开；下方放不下且上方更宽裕时向上翻。
    if (spaceBelow >= Math.min(boxH, 200) || spaceBelow >= spaceAbove) {
      box.style.top = `${Math.round(a.bottom + 6)}px`;
      box.style.maxHeight = `${Math.round(Math.max(160, Math.min(spaceBelow, 460)))}px`;
    } else {
      box.style.top = `${Math.round(Math.max(8, a.top - Math.min(boxH, spaceAbove) - 6))}px`;
      box.style.maxHeight = `${Math.round(Math.max(160, Math.min(spaceAbove, 460)))}px`;
    }
  };
  place();
  if (typeof requestAnimationFrame === "function") requestAnimationFrame(place);
  setTimeout(place, 60);
}

// 迷你色板：点行首色点时弹出，选完立即保存。
function openMiniPalette(anchorEl, current, onPick) {
  const pop = h("div", "gantt-mini-palette");
  const onDoc = (e) => {
    if (!pop.contains(e.target) && e.target !== anchorEl) close();
  };
  const close = () => {
    pop.remove();
    document.removeEventListener("pointerdown", onDoc, true);
  };
  for (const c of PALETTE) {
    pop.append(btn("gantt-color-dot cat-c-" + c + (c === current ? " is-on" : ""), "", () => {
      close();
      onPick(c);
    }, { "aria-label": "颜色 " + c, title: c }));
  }
  document.body.append(pop);
  const r = anchorEl.getBoundingClientRect();
  const w = pop.offsetWidth || 200;
  pop.style.left = `${Math.round(Math.max(8, Math.min(r.left, window.innerWidth - w - 8)))}px`;
  pop.style.top = `${Math.round(Math.min(r.bottom + 6, window.innerHeight - 60))}px`;
  setTimeout(() => document.addEventListener("pointerdown", onDoc, true), 0);
  return pop;
}

// 某个分类下的日程数（全量，不受视口裁剪影响）。
function catCountOf(state, catId) {
  let n = 0;
  for (const ev of state.data?.events ?? []) {
    if (categoryOf(ev).id === catId) n += 1;
  }
  return n;
}

function renderCatManager(state) {
  const box = h("div", "gantt-popover gantt-catmgr gantt-catmgr-anchored");
  const mgrDraft = state.catMgrDraft;

  const head = h("div", "gantt-catmgr-head");
  head.append(h("strong", "gantt-pop-title", "管理分类"));
  head.append(btn("gantt-pop-close", "\u00d7", () => closeCatManager(state)));
  box.append(head);

  // 新建区：固定，不参与列表滚动
  const newRow = h("div", "gantt-catmgr-new");
  const nameInp = document.createElement("input");
  nameInp.type = "text"; nameInp.className = "gantt-input gantt-cat-name";
  nameInp.placeholder = "分类名称，如 论文"; nameInp.maxLength = 40;
  nameInp.value = mgrDraft?.newName || "";
  const createPicker = colorPicker(mgrDraft?.newColor || PALETTE[4], null);
  const submitNew = () => {
    const name = (nameInp.value || "").trim();
    if (!name) return;
    newCustomCat(name, createPicker.value());
    state.catMgrDraft = null; state.skipDraft = true;
    state.draw();
  };
  nameInp.addEventListener("keydown", (e) => {
    if (e.key === "Enter") { e.preventDefault(); submitNew(); }
  });
  const addBtn = btn("gantt-btn gantt-catmgr-add", "添加", submitNew);
  newRow.append(nameInp, createPicker.el, addBtn);
  box.append(h("div", "gantt-catmgr-label", "新建分类"));
  box.append(newRow);

  // 列表区：只在内部滚动
  const list = h("div", "gantt-catmgr-list");
  for (const cat of allCategories()) {
    if (cat.id === "none") continue;
    const cnt = catCountOf(state, cat.id);
    const row = h("div", "gantt-catrow");
    row.setAttribute("data-cat-id", cat.id);

    // 行首色点：点开迷你色板，选完立即保存
    const dot = btn("gantt-color-dot gantt-catrow-dot cat-c-" + cat.color, "", () => {
      openMiniPalette(dot, cat.color, (c) => {
        if (saveCategory(cat.id, cat.label, c)) {
          state.notice = { text: "分类颜色已更新", bad: false };
          state.draw();
        }
      });
    }, { "aria-label": "修改颜色", title: "修改颜色" });
    row.append(dot);

    // 内联改名：点击名称转输入框，Enter/失焦保存，Esc 取消
    const nameEl = h("span", "gantt-catrow-name", cat.label);
    nameEl.setAttribute("title", "点击改名");
    nameEl.addEventListener("click", () => {
      if (row.querySelector(".gantt-catrow-input")) return;
      const inp = document.createElement("input");
      inp.type = "text"; inp.className = "gantt-input gantt-catrow-input";
      inp.value = cat.label; inp.maxLength = 40;
      let done = false;
      const commit = () => {
        if (done) return;
        done = true;
        const v = (inp.value || "").trim();
        if (v && v !== cat.label && saveCategory(cat.id, v, cat.color)) {
          state.notice = { text: "分类已更新", bad: false };
        }
        state.draw();
      };
      inp.addEventListener("keydown", (e) => {
        if (e.key === "Enter") { e.preventDefault(); commit(); }
        else if (e.key === "Escape") { e.preventDefault(); done = true; state.draw(); }
      });
      inp.addEventListener("blur", commit);
      nameEl.replaceWith(inp);
      inp.focus(); inp.select();
    });
    row.append(nameEl);

    row.append(h("span", "gantt-catrow-count", String(cnt)));

    // 删除：只对自定义分类开放；有日程时先确认，说明会归入「无分类」
    if (isBuiltinCat(cat.id)) {
      list.append(row);
      continue;
    }
    const del = btn("gantt-catrow-del", "\u00d7", () => {
      if (cnt > 0 && !row.querySelector(".gantt-catrow-confirm")) {
        const confirm = h("div", "gantt-catrow-confirm");
        confirm.append(h("span", "gantt-catrow-confirm-text",
          `该分类下有 ${cnt} 条日程，删除后归入「无分类」`));
        confirm.append(btn("gantt-btn gantt-catrow-del-ok", "删除", () => {
          removeCustomCat(cat.id);
          if (state.hidden.delete(cat.id)) writeHidden(state.hidden);
          state.draw();
        }));
        confirm.append(btn("gantt-catrow-cancel", "取消", () => confirm.remove()));
        row.append(confirm);
        return;
      }
      removeCustomCat(cat.id);
      if (state.hidden.delete(cat.id)) writeHidden(state.hidden);
      state.draw();
    }, { "aria-label": "删除分类", title: "删除分类" });
    row.append(del);

    list.append(row);
  }
  box.append(list);
  return box;
}

// 手机端宿主抽屉默认 compact 半屏；甘特图需要高度，挂载时自动拉高一次（走宿主状态机）。
// 只点当前面板所在抽屉的「拉高」按钮，不碰别的面板。
// ═══════════════════════════════════════════════════════════════════════
// 8. 挂载与生命周期
// ═══════════════════════════════════════════════════════════════════════

function expandMobileDrawer(host) {
  if (typeof window === "undefined" || window.innerWidth >= 600) return;
  try {
    const drawer = host && host.closest ? host.closest(".sidebar-panels") : null;
    const grab = drawer && drawer.querySelector('.sidebar-panels__grab[aria-label="拉高"]');
    if (drawer && drawer.getAttribute("data-size") === "compact" && grab) grab.click();
  } catch {}
}

// 面板的初始状态（从 localStorage 恢复视图/缩放/排序等偏好）。
function createInitialState(host, isNarrow) {
  const initialFocus = mem?.focusDate ?? isoDay(bjToday());
  const initialFocusDt = dateOf(initialFocus) || bjToday();
  return {
    narrow: isNarrow(),
    viewportW: (host && host.clientWidth) || 0, // 面板可视宽度，决定视口跨度与翻页步长
    data: mem?.data ?? null,
    focusDate: initialFocus,
    cats: new Map(),
    hidden: readHidden(),
    view: readView(),
    scale: readScale(),
    sortMode: readSort(),
    order: readOrder(),
    dragKey: null,
    scrollAnchor: { type: "center", dateMs: initialFocusDt.getTime() },
    scrollTop: 0,
    scrollEl: null,
    curPxPerDay: 0,
    curRangeStartMs: null,
    loading: false,
    inflightCovers: null,
    showForm: false,
    editing: null,
    notice: null,
    selected: null,
    showCatMgr: false,
    catMgrCleanup: null,
    draw: () => {},
    actions: {},
  };
}

// 面板尺寸变化：window resize + ResizeObserver（宿主展开侧栏时不触发 resize）。
// 返回取消监听的函数。
function watchPanelSize(host, state, isNarrow) {
  let resizeTimer = null;
  const onResize = () => {
    if (resizeTimer) clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      const w = (host && host.clientWidth) || 0;
      const prev = state.viewportW || 0;
      const widthChanged = w > 0 && Math.abs(w - prev) > Math.max(24, prev * 0.12);
      if (isNarrow() !== state.narrow || widthChanged) state.draw();
    }, 120);
  };
  if (typeof window !== "undefined") window.addEventListener("resize", onResize);

  let widthObserver = null;
  if (typeof ResizeObserver !== "undefined") {
    widthObserver = new ResizeObserver(() => {
      const w = (host && host.clientWidth) || 0;
      const prev = state.viewportW || 0;
      if (w > 0 && Math.abs(w - prev) > Math.max(24, prev * 0.12)) state.draw();
    });
    widthObserver.observe(host);
  }

  return () => {
    if (resizeTimer) clearTimeout(resizeTimer);
    if (typeof window !== "undefined") window.removeEventListener("resize", onResize);
    if (widthObserver) widthObserver.disconnect();
  };
}

// 面板动作集合：导航、排序、增删改都走这里，便于渲染层只关心调用。
// 把当前横向位置固化为「左边缘日期」锚点：分栏开关改变可视宽度时位置不漂移。
function pinScrollLeft(state) {
  // 还原到上次渲染用的焦点日期，保证 draw 时 spanOf 生成同一个 range，
  // 锚点日期才能落在区间内（否则滚动后 checkEdgeAndFocus 提前右移 range，位置被 clamp 成 0）。
  if (state.rangeFocus) state.focusDate = state.rangeFocus;
  const sc = state.scrollEl;
  if (!sc || !(state.curPxPerDay > 0) || state.curRangeStartMs == null) return;
  state.scrollAnchor = { type: "left", dateMs: state.curRangeStartMs + (sc.scrollLeft / state.curPxPerDay) * DAY_MS };
}

// 侧栏表单里是否有用户输入（直接读 DOM，比 state 草稿更准）。
function sideFormHasInput() {
  const form = typeof document !== "undefined" ? document.querySelector(".gantt-sideform-form") : null;
  if (!form) return false;
  const t = form.querySelector(".gantt-f-title");
  const d = form.querySelector(".gantt-f-desc");
  return !!((t && t.value.trim()) || (d && d.value.trim()));
}

function buildActions(state, { ensureWindowCovers, query }) {
  return {
    refresh: () => ensureWindowCovers(true),
    setView: (v) => {
      state.view = v;
      writeView(v);
      const dt = dateOf(state.focusDate) || bjToday();
      state.scrollAnchor = { type: "center", dateMs: dt.getTime() };
      ensureWindowCovers(false, { silentDraw: true });
      state.draw();
    },
    jumpTo: (targetIso, { force = false } = {}) => {
      const parsed = dateOf(targetIso);
      if (!parsed) return;
      const dayStr = isoDay(parsed);
      state.focusDate = dayStr;
      state.scrollAnchor = { type: "center", dateMs: parsed.getTime() };
      state.scrollTop = 0;
      if (mem) mem.focusDate = dayStr;
      ensureWindowCovers(force, { silentDraw: true });
      state.draw();
    },
    goToday: () => {
      state.actions.jumpTo(isoDay(bjToday()));
    },
    step: (dir) => {
      const cur = dateOf(state.focusDate) || bjToday();
      state.actions.jumpTo(isoDay(addDays(cur, dir * stepDaysOf(state))));
    },
    slideViewport: (dir) => {
      // 与 step 同一套步长，避免滚到边缘和点箭头手感不一致
      const cur = dateOf(state.focusDate) || bjToday();
      state.focusDate = isoDay(addDays(cur, dir * stepDaysOf(state)));
      if (mem) mem.focusDate = state.focusDate;
      ensureWindowCovers(false, { silentDraw: true });
      state.draw();
    },
    move: (from, to) => {
      if (!from || !to || from === to) return;
      const range = spanOf(state);
      const visible = sortRows(
        viewportEventsOf(state.data?.events ?? [], range).filter(({ ev }) => !state.hidden.has(categoryOf(ev).id)),
        state,
      ).map((r) => evKey(r.ev));
      for (const key of visible) if (!state.order.includes(key)) state.order.push(key);
      const oldFrom = state.order.indexOf(from);
      const oldTo = state.order.indexOf(to);
      const moveDown = oldFrom >= 0 && oldTo >= 0 && oldFrom < oldTo;
      const without = state.order.filter((k) => k !== from);
      const at = without.indexOf(to);
      const insertAt = at < 0 ? without.length : (moveDown ? at + 1 : at);
      without.splice(insertAt, 0, from);
      state.order = without;
      writeOrder(state.order);
      state.draw();
    },
    select: (ev) => {
      if (state.showForm && sideFormHasInput() && typeof window !== "undefined" && window.confirm) {
        if (!window.confirm("新建表单还有未保存的内容，确定放弃并查看这条日程吗？")) return;
      }
      pinScrollLeft(state);
      state.showForm = false;
      state.editing = null;
      state.formDraft = null;
      state.skipDraft = true;
      state.selected = ev; state.draw();
    },
    edit: (ev) => {
      if (isBuiltinEvent(ev)) { state.selected = ev; state.draw(); return; }
      state.editing = ev; state.selected = null; state.showForm = true; state.notice = null;
      state.formDraft = null; state.skipDraft = true; state.draw();
    },
    create: (payload) => query("create", payload, { cache: "none" }),
    update: (payload) => query("update", payload, { cache: "none" }),
    delete: (payload) => query("delete", payload, { cache: "none" }),
  };
}

function mount(host, context) {
  const isCompact = () => typeof context.panel?.size === "function"
    ? context.panel.size() === "compact"
    : context.panel?.size === "compact";
  const isNarrow = () => isCompact() || (typeof window !== "undefined" && window.innerWidth < 600);

  let alive = true;
  let reqSeq = 0;

  expandMobileDrawer(host);

  const state = createInitialState(host, isNarrow);

  function windowCovered(startIso, endIso) {
    return !!(
      state.data?.ready
      && state.data.window_start
      && state.data.window_end
      && state.data.window_start <= startIso
      && state.data.window_end >= endIso
    );
  }

  function load(force, needRange, { silentDraw = false } = {}) {
    const r = needRange || spanOf(state);
    const startIso = typeof r.start === "string" ? r.start : isoDay(r.start);
    const endIso = typeof r.end === "string" ? r.end : isoDay(r.end);

    if (!force && state.inflightCovers && state.inflightCovers.start <= startIso && state.inflightCovers.end >= endIso) {
      return false;
    }

    const seq = ++reqSeq;
    state.loading = true;
    state.inflightCovers = { start: startIso, end: endIso };
    if (!silentDraw) state.draw();

    context.query(force ? "refresh" : "snapshot", { start: startIso, end: endIso }, { cache: "none" })
      .then((data) => {
        if (!alive || seq !== reqSeq) return;
        state.loading = false;
        state.inflightCovers = null;
        if (state.notice?.bad) state.notice = null;
        state.data = data;
        mem = { data, focusDate: state.focusDate };
        state.draw();
      })
      .catch((err) => {
        if (!alive || seq !== reqSeq) return;
        state.loading = false;
        state.inflightCovers = null;
        const msg = String(err?.message || err);
        if (state.data?.ready) {
          state.notice = { text: `加载日程失败：${msg}`, bad: true };
        } else {
          state.data = { ready: false, reason: msg };
        }
        state.draw();
      });
    return true;
  }

  function ensureWindowCovers(force = false, { silentDraw = false } = {}) {
    const r = spanOf(state);
    const startIso = isoDay(r.start);
    const endIso = isoDay(r.end);
    if (force || !windowCovered(startIso, endIso)) {
      return load(force, { start: startIso, end: endIso }, { silentDraw });
    }
    return false;
  }

  state.actions = buildActions(state, { ensureWindowCovers, query: context.query });

  let ensureTimer = null;

  function draw() {
    if (!alive) return;
    if (state.catMgrCleanup) state.catMgrCleanup();
    invalidateCats();
    // 主动重置表单/弹窗的那次 draw 不做草稿捕获，否则会把旧输入又抓回来
    if (state.skipDraft) state.skipDraft = false;
    else captureDrafts(host, state);
    state.narrow = isNarrow();
    // 记录面板宽度：视口跨度、翻页步长都按它换算。
    const measuredW = (host && host.clientWidth) || state.viewportW || 900;
    state.viewportW = measuredW;
    const expanded = !isCompact();
    const root = h("div", `gantt-panel${state.narrow ? " is-narrow" : ""}`);
    if (!state.data) {
      root.append(h("div", "gantt-empty", "正在读取日程…"));
      host.replaceChildren(root);
      return;
    }
    if (!state.data.ready) {
      root.append(h("div", "gantt-empty", state.data.reason || "Google 日历尚未就绪"));
      root.append(btn("gantt-btn", "刷新", () => ensureWindowCovers(true)));
      host.replaceChildren(root);
      return;
    }
    const ganttRoot = renderGantt(state, expanded);
    root.append(ganttRoot);
    // 详情挂在 .gantt-root 上（不是 panel），这样 absolute 定位相对时间轴区域，高度跟随内容区
    // 右侧栏同一时间只放一个：新建/编辑表单 或 事件详情
    ganttRoot.classList.toggle("has-detail", !!state.selected || !!state.showForm);
    if (state.showForm) {
      ganttRoot.append(renderSideForm(state, state.editing));
    } else if (state.selected) {
      ganttRoot.append(renderPopover(state.selected, state, () => {
        // 窄屏详情是整页视图，此时 .gantt-main 隐藏、scrollLeft 读出来是 0，
        // 重新 pin 会把打开前的锚点冲掉，所以只在分栏态重算。
        if (!state.narrow) pinScrollLeft(state);
        state.selected = null;
        state.draw();
      }));
    }
    if (state.showCatMgr) {
      const mgr = renderCatManager(state);
      root.append(mgr);
      placeCatManager(mgr, root.querySelector(".gantt-cat-add"), root);
      // 外部点击 / Esc 关闭。延迟一帧注册，避免打开它的那次 pointerdown 立刻把浮层关掉。
      const onDown = (e) => {
        if (!mgr.isConnected) return;
        if (mgr.contains(e.target)) return;
        if (e.target.closest && e.target.closest(".gantt-cat-add")) return;
        // 编辑态防误关：输入框聚焦中、或新建框里有未提交文本时，忽略外部点击
        const active = document.activeElement;
        if (active && mgr.contains(active)
          && (active.tagName === "INPUT" || active.tagName === "TEXTAREA")) return;
        const draftInput = mgr.querySelector(".gantt-cat-name");
        if (draftInput && draftInput.value.trim()) return;
        closeCatManager(state);
      };
      // Esc 走捕获阶段并截断，否则宿主的全局 Esc（关抽屉）会先把整个面板收掉。
      const onKey = (e) => {
        if (e.key !== "Escape") return;
        e.stopPropagation();
        e.preventDefault();
        closeCatManager(state);
      };
      const timer = setTimeout(() => {
        document.addEventListener("pointerdown", onDown, true);
        document.addEventListener("keydown", onKey, true);
      }, 0);
      state.catMgrCleanup = () => {
        clearTimeout(timer);
        document.removeEventListener("pointerdown", onDown, true);
        document.removeEventListener("keydown", onKey, true);
        state.catMgrCleanup = null;
      };
    }
    if (!state.narrow) root.style.height = "";
    host.replaceChildren(root);

    // 窄屏：宿主高度由内容撑出，height:100% 会退化成 auto，详情或长列表会把面板顶出抽屉被裁。
    // 挂载后再量宿主父级可用高度：仅在抽屉模式（data-sheet）或内容溢出时锁定高度。
    const fitNarrowHeight = () => {
      if (!alive || !state.narrow || !root.isConnected) return;
      root.style.height = "";
      const avail = host.parentElement ? host.parentElement.clientHeight : 0;
      if (avail <= 120) return;
      const inSheet = !!(host.closest && host.closest(".sidebar-panels[data-sheet]"));
      if (inSheet || root.scrollHeight > avail) root.style.height = `${avail}px`;
    };
    if (state.narrow) {
      fitNarrowHeight();
      if (typeof requestAnimationFrame === "function") requestAnimationFrame(fitNarrowHeight);
      setTimeout(fitNarrowHeight, 120);
    }

    // 恢复焦点与选区：表单草稿 / 分类管理 / 键盘排序手柄
    const focusName = state.showForm && state.formDraft?.focus;
    if (focusName) {
      const el = root.querySelector(".gantt-f-" + focusName);
      if (el) { el.focus(); restoreSelection(el, state.formDraft.sel); }
    } else if (state.showCatMgr && state.catMgrDraft?.focus) {
      const f = state.catMgrDraft.focus;
      const el = f.kind === "new"
        ? root.querySelector(".gantt-cat-name")
        : [...root.querySelectorAll(".gantt-catmgr-item")].find((r) => r._catId === f.id)?.querySelector(".gantt-input");
      if (el) { el.focus(); restoreSelection(el, f.sel); }
    } else if (state.focusSortKey) {
      const sortKey = state.focusSortKey;
      state.focusSortKey = null;
      const handle = [...root.querySelectorAll(".gantt-dot.is-handle")].find((d) => d._evKey === sortKey);
      if (handle) handle.focus();
    }
    ganttRoot._applyScroll?.();
    // 视口范围随宽度/缩放/焦点变化，缓存没覆盖就补拉；按 key 去重 + 去抖，避免连发多次请求。
    if (state.data?.ready) {
      const r = spanOf(state);
      const key = `${isoDay(r.start)}|${isoDay(r.end)}`;
      if (state.lastEnsure !== key) {
        state.lastEnsure = key;
        if (ensureTimer) clearTimeout(ensureTimer);
        ensureTimer = setTimeout(() => {
          ensureTimer = null;
          if (alive) ensureWindowCovers(false, { silentDraw: true });
        }, 200);
      }
    }
  }
  state.draw = draw;

  const stopWatchingSize = watchPanelSize(host, state, isNarrow);
  const stops = [
    context.onInvalidate(draw),
    context.onShown(() => load(false)),
  ];
  load(false, undefined, { silentDraw: true });
  draw();
  return () => {
    alive = false;
    if (ensureTimer) clearTimeout(ensureTimer);
    for (const s of stops) s();
    stopWatchingSize();
    host.replaceChildren();
  };
}

// ═══════════════════════════════════════════════════════════════════════
// 9. 面板定义
// ═══════════════════════════════════════════════════════════════════════

const panel = {
  label: "甘特图",
  iconSvg: ICON_SVG,
  async status({ query }) {
    try {
      const d = await query("summary", {}, { cache: "none" });
      if (!d?.ready || !d.badge?.text) return null;
      return { text: String(d.badge.text), alert: false };
    } catch { return null; }
  },
  mount,
};

export default { slots: { "sidebar.panels": panel } };
