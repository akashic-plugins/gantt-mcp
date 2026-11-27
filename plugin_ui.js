// gantt-mcp 侧栏甘特面板：时间横轴 + 任务横条，日/周/月三种排版，分类着色过滤，前端直接新建日程。

const ICON_SVG = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M2 3.5h9M2 8h12M2 12.5h7"/><path d="M4 2v3M9 6.5v3M6 11v3"/></svg>';
const DOW = ["日", "一", "二", "三", "四", "五", "六"];
const PALETTE = ["sky", "sage", "lavender", "sand", "rose", "slate", "teal", "orange"];
const HIDDEN_KEY = "akashic.gantt.hidden-cats.v1";
const VIEW_KEY = "akashic.gantt.view.v1";
const SCALE_KEY = "akashic.gantt.scale.v1";
const SORT_KEY = "akashic.gantt.sort-mode.v1";
const ORDER_KEY = "akashic.gantt.order.v1";

// 每天基础像素：日视图精细、周视图按周聚合、月视图按月聚合。
const VIEW_PX = { day: 36, week: 13, month: 4.6 };
const VIEW_LABEL = { day: "日", week: "周", month: "月" };

let mem = null;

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
const BJ_MS = 8 * 3600 * 1000;  // 北京时间固定偏移，不依赖浏览器本地时区
// epoch 秒 → 北京时间的年月日时分（用 UTC getter 读偏移后的时刻）
function bjFields(ts) {
  const d = new Date(Number(ts) * 1000 + BJ_MS);
  if (!Number.isFinite(d.getTime())) return null;
  return { y: d.getUTCFullYear(), mo: d.getUTCMonth(), d: d.getUTCDate(),
           wd: d.getUTCDay(), h: d.getUTCHours(), mi: d.getUTCMinutes() };
}
// 北京时间的"今天"，返回日历日 Date（本地午夜），与 dateOf/diffDays 的口径一致
function bjToday() {
  const d = new Date(Date.now() + BJ_MS);
  return new Date(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
}
function pad2(n) { return String(n).padStart(2, "0"); }
function dayKey(iso) { return String(iso).slice(0, 10); }
function dateOf(iso) { const [y, m, d] = dayKey(iso).split("-").map(Number); return new Date(y, m - 1, d); }
function dayNum(d) { return Math.floor(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / 86400000); }
function addDays(d, n) { const x = new Date(d.getFullYear(), d.getMonth(), d.getDate()); x.setDate(x.getDate() + n); return x; }
function isoDay(d) { return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`; }
function diffDays(a, b) { return dayNum(b) - dayNum(a); }
function humanDate(d) { return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日 周${DOW[d.getDay()]}`; }
// 把时间拆成日期/时间两段，便于详情里让时间成为视觉主角。
// 全天读日期（end 是 exclusive，减一天），定时用 epoch 换本地时区。
function humanParts(ev) {
  const raw = `${ev.start}${ev.all_day ? "" : " → " + ev.end}`;
  if (ev.all_day) {
    const s = dateOf(ev.start);
    const last = addDays(dateOf(ev.end), -1);
    const date = isoDay(s) === isoDay(last) ? humanDate(s) : `${humanDate(s)} → ${humanDate(last)}`;
    return { date, time: "全天", raw };
  }
  const s = bjFields(ev.start_ts), e = bjFields(ev.end_ts);
  if (!s || !e) {
    return { date: String(ev.start || ""), time: "", raw };
  }
  const sd = new Date(s.y, s.mo, s.d), ed = new Date(e.y, e.mo, e.d);
  const date = isoDay(sd) === isoDay(ed) ? humanDate(sd) : `${humanDate(sd)} → ${humanDate(ed)}`;
  const clock = (f) => `${pad2(f.h)}:${pad2(f.mi)}`;
  return { date, time: `${clock(s)} – ${clock(e)}`, raw };
}
function humanTime(ev) {
  const p = humanParts(ev);
  return `${p.date} ${p.time}`.trim();
}
function mondayOf(d) { const x = new Date(d.getFullYear(), d.getMonth(), d.getDate()); const w = (x.getDay() + 6) % 7; x.setDate(x.getDate() - w); return x; }
function firstOfMonth(d) { return new Date(d.getFullYear(), d.getMonth(), 1); }
function addMonths(d, n) { return new Date(d.getFullYear(), d.getMonth() + n, 1); }
function daysInMonth(d) { return new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate(); }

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
function evKey(ev) { return `${ev.calendar_id}\u0000${ev.id}`; }  // 日历 id + 事件 id，避免跨日历撞 id
// 单击=看详情（延迟一点，等双击判定），双击=进入编辑。
function bindOpen(el, ev, state) {
  let timer = null;
  el.addEventListener("click", () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => { timer = null; state.actions.select(ev); }, 220);
  });
  el.addEventListener("dblclick", (e) => {
    if (timer) { clearTimeout(timer); timer = null; }
    e.preventDefault();
    state.actions.edit(ev);
  });
}

// 分类推断：优先显式标记，再按日历名/标题关键词，与 calendar 的 categories 风格一致。
const CAT_RULES = [
  { id: "exam", label: "考试", color: "rose", match: ["期末考", "考试", "exam", "quiz", "final"] },
  { id: "ddl", label: "DDL", color: "sand", match: ["ddl", "due", "assignment", "homework", "report", "ppt", "截止", "closes"] },
  { id: "prep", label: "复习", color: "sage", match: ["复习", "备考", "准备", "冲刺"] },
  { id: "tentative", label: "待核", color: "lavender", match: ["待核", "暂定", "tentative"] },
];
function categoryOf(ev) {
  if (ev.explicit_category) {
    const hit = CAT_RULES.find((r) => r.id === ev.explicit_category.toLowerCase());
    if (hit) return hit;
  }
  const text = `${ev.summary} ${ev.calendar_name}`.toLowerCase();
  const hit = CAT_RULES.find((r) => r.match.some((k) => text.includes(k)));
  if (hit) return hit;
  const idx = PALETTE.indexOf(ev.color);
  const color = idx >= 0 ? ev.color : "sky";
  return { id: color, label: ev.calendar_name || "日程", color };
}
// 重要程度：借分类映射（DDL/考试=高，复习=中，其余=低），供横条底色用。
function priorityOf(cat) {
  if (cat.id === "ddl" || cat.id === "exam") return "high";
  if (cat.id === "prep") return "mid";
  return "low";
}
const PRIORITY_LABEL = { high: "高", mid: "中", low: "低" };

// 时间范围：覆盖所有事件 + 今天，按视图留白；返回每天的像素宽度。
function spanOf(state) {
  const evs = state.data?.events ?? [];
  const today = bjToday();
  let min = null, max = null;
  for (const ev of evs) {
    const s = dateOf(ev.start), e = dateOf(ev.end);
    if (!min || s < min) min = s;
    if (!max || e > max) max = e;
  }
  let start, end;
  if (state.view === "day") {
    const lo = min && min < today ? min : today;
    const hi = max && max > today ? max : today;
    start = addDays(lo, -4);
    end = addDays(hi, 7);
  } else if (state.view === "week") {
    const lo = min && min < today ? min : today;
    const hi = max && max > today ? max : today;
    start = mondayOf(addDays(lo, -7));
    end = addDays(mondayOf(addDays(hi, 14)), 7);
  } else {
    const lo = min && min < today ? min : today;
    const hi = max && max > today ? max : today;
    start = firstOfMonth(addMonths(lo, -1));
    end = addMonths(hi, 2);
  }
  return { start, end, pxPerDay: VIEW_PX[state.view] * state.scale };
}

// 一个事件一行：标题放左侧固定列，横条只表示时间跨度，标题不会互相重叠。
function rowsOf(state) {
  const evs = (state.data?.events ?? []).filter((ev) => !state.hidden.has(categoryOf(ev).id));
  if (state.sortMode === "manual") {
    const rank = new Map(state.order.map((key, i) => [key, i]));
    return evs.slice().sort((a, b) => {
      const ra = rank.get(evKey(a)), rb = rank.get(evKey(b));
      if (ra != null && rb != null) return ra - rb;
      if (ra != null) return -1;   // 已排序的在前
      if (rb != null) return 1;
      return Number(a.start_ts) - Number(b.start_ts);  // 新事件按时间追加在后面
    });
  }
  return evs.slice().sort((a, b) => Number(a.start_ts) - Number(b.start_ts) || String(a.summary).localeCompare(String(b.summary)));
}

// lazyFetching：事件贴到窗口边缘说明可能还有更多，按需向外扩窗口。
const EDGE_DAYS = 3;
const EXPAND_PAD = 30;
function needMore(data) {
  if (!data?.ready || !data.events?.length) return null;
  const ws = data.window_start, we = data.window_end;
  if (!ws || !we) return null;
  let min = null, max = null;
  for (const ev of data.events) {
    const s = dayKey(ev.start), e = dayKey(ev.end);
    if (!min || s < min) min = s;
    if (!max || e > max) max = e;
  }
  let start = null, end = null;
  if (min && min <= isoDay(addDays(dateOf(ws), EDGE_DAYS))) {
    start = isoDay(addDays(dateOf(min), -EXPAND_PAD));
  }
  if (max && max >= isoDay(addDays(dateOf(we), -EDGE_DAYS))) {
    end = isoDay(addDays(dateOf(max), EXPAND_PAD));
  }
  return (start || end) ? { start, end } : null;
}

function makeScale(range, view, trackW) {
  const scale = h("div", "gantt-scale");
  scale.style.width = `${trackW}px`;
  if (view === "day") {
    let c = new Date(range.start);
    while (c < range.end) {
      const tick = h("div", "gantt-tick", c.getDate() === 1 ? `${c.getMonth() + 1}月` : String(c.getDate()));
      tick.style.width = `${range.pxPerDay}px`;
      if (c.getDay() === 0 || c.getDay() === 6) tick.classList.add("is-weekend");
      scale.append(tick);
      c = addDays(c, 1);
    }
  } else if (view === "week") {
    let c = new Date(range.start);
    while (c < range.end) {
      const tick = h("div", "gantt-tick", `${c.getMonth() + 1}/${c.getDate()}`);
      tick.style.width = `${7 * range.pxPerDay}px`;
      scale.append(tick);
      c = addDays(c, 7);
    }
  } else {
    let c = new Date(range.start);
    while (c < range.end) {
      const tick = h("div", "gantt-tick", `${c.getFullYear()}-${pad2(c.getMonth() + 1)}`);
      tick.style.width = `${daysInMonth(c) * range.pxPerDay}px`;
      scale.append(tick);
      c = addMonths(c, 1);
    }
  }
  return scale;
}

function renderGantt(state, expanded) {
  const root = h("div", "gantt-root");
  const range = spanOf(state);
  const totalDays = Math.max(1, diffDays(range.start, range.end));
  const trackW = Math.ceil(totalDays * range.pxPerDay);
  // 标题放左侧固定列；手机上收窄，给时间轴多留空间。
  const labelW = state.narrow ? 104 : (expanded ? 168 : 128);
  const rows = rowsOf(state);

  // 工具条：视图切换 + 缩放 + 新建 + 刷新 + 计数
  const bar = h("div", "gantt-toolbar");
  const views = h("div", "gantt-seg");
  for (const v of ["day", "week", "month"]) {
    const b = btn(`gantt-seg-btn${state.view === v ? " is-on" : ""}`, VIEW_LABEL[v], () => {
      state.view = v; writeView(v); state.draw();
    });
    views.append(b);
  }
  // 缩放前记下左边缘对应的天数，重绘后按新比例还原，避免跳回今天。
  const zoom = (delta) => {
    const sc = state.scrollEl;
    state.anchorDay = sc ? sc.scrollLeft / state.curPxPerDay : null;
    state.scale = Math.min(2.4, Math.max(0.6, state.scale + delta));
    writeScale(state.scale);
    state.draw();
  };
  bar.append(
    views,
    btn("gantt-btn", "−", () => zoom(-0.2), { "data-tip": "缩小" }),
    btn("gantt-btn", "+", () => zoom(0.2), { "data-tip": "放大" }),
    btn("gantt-btn gantt-new", "＋ 新建日程", () => { state.editing = null; state.showForm = !state.showForm; state.draw(); }),
    btn("gantt-btn gantt-sort", state.sortMode === "manual" ? "排序·手动" : "排序·时间", () => {
      state.sortMode = state.sortMode === "manual" ? "time" : "manual";
      writeSort(state.sortMode);
      if (state.sortMode === "manual" && !state.order.length) {
        // 首次切到手动：用当前时间顺序作为初始顺序，避免一上来就乱跳。
        state.order = (state.data?.events ?? []).map(evKey);
        writeOrder(state.order);
      }
      state.draw();
    }, { "data-tip": "切换时间/手动排序；手动时拖动左侧标题调整顺序" }),
    btn("gantt-btn", "刷新", () => state.actions.refresh()),
    h("span", "gantt-count", `${state.data?.events?.length ?? 0} 项`),
  );
  root.append(bar);

  // 新建日程表单 / 编辑表单（双击事件触发）
  if (state.showForm) root.append(renderForm(state, state.editing));
  if (state.notice) root.append(h("div", `gantt-notice${state.notice.bad ? " is-bad" : ""}`, state.notice.text));

  // 图例（可点击过滤）
  const legend = h("div", "gantt-legend");
  const counts = new Map();
  for (const ev of state.data?.events ?? []) {
    const c = categoryOf(ev);
    counts.set(c.id, (counts.get(c.id) || 0) + 1);
    if (!state.cats.has(c.id)) state.cats.set(c.id, c);
  }
  for (const [id, c] of state.cats) {
    const on = !state.hidden.has(id);
    legend.append(btn(`gantt-chip cal-c-${c.color}${on ? "" : " is-off"}`,
      `${c.label} ${counts.get(id) || 0} ·${PRIORITY_LABEL[priorityOf(c)]}`, () => {
      if (state.hidden.has(id)) state.hidden.delete(id); else state.hidden.add(id);
      writeHidden(state.hidden);
      state.draw();
    }));
  }
  root.append(legend);
  root.append(h("div", "gantt-imp-key", "条底色：高=红 · 中=黄 · 低=蓝灰；圆点=分类"));

  // 横向滚动容器：刻度与所有行一起滚动，左侧日历名 sticky 固定。
  const scroll = h("div", "gantt-scroll");
  state.scrollEl = scroll;
  state.curPxPerDay = range.pxPerDay;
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
  for (const ev of rows) {
    const cat = categoryOf(ev);
    const line = h("div", "gantt-row");
    const label = h("div", "gantt-row-label");
    label.style.flexBasis = `${labelW}px`;
    label.style.width = `${labelW}px`;
    const dot = h("span", `gantt-dot cal-c-${cat.color}`);
    const name = h("span", "gantt-row-name", ev.summary);
    label.append(dot, name);
    label.title = `${ev.summary}\n${ev.calendar_name}`;
    // 点文字在下方展示详情（和时间条点击一致）
    name.classList.add("is-clickable");
    bindOpen(name, ev, state);
    if (state.sortMode === "manual") {
      // 只有圆点是拖拽手柄，点文字不会触发拖拽。
      dot.classList.add("is-handle");
      dot.draggable = true;
      dot.addEventListener("dragstart", (e) => {
        state.dragKey = evKey(ev);
        dot.classList.add("is-dragging");
        if (e.dataTransfer) { e.dataTransfer.effectAllowed = "move"; e.dataTransfer.setData("text/plain", evKey(ev)); }
      });
      dot.addEventListener("dragend", () => {
        dot.classList.remove("is-dragging");
        state.dragKey = null;
      });
      // 整行作为放置目标，拖到哪行就插到哪行前面。
      label.addEventListener("dragover", (e) => {
        if (!state.dragKey || state.dragKey === evKey(ev)) return;
        e.preventDefault();
        label.classList.add("is-drop-target");
      });
      label.addEventListener("dragleave", () => label.classList.remove("is-drop-target"));
      label.addEventListener("drop", (e) => {
        e.preventDefault();
        label.classList.remove("is-drop-target");
        const from = state.dragKey || (e.dataTransfer ? e.dataTransfer.getData("text/plain") : "");
        const to = evKey(ev);
        if (from && from !== to) state.actions.move(from, to);
        state.dragKey = null;
      });
    }
    line.append(label);
    const lane = h("div", "gantt-lane");
    lane.style.width = `${trackW}px`;
    const offset = diffDays(range.start, dateOf(ev.start));
    const days = Math.max(1, diffDays(dateOf(ev.start), dateOf(ev.end)));
    // 条宽兼顾真实时长和可读性：至少放得下标题（按字数估），最多 240px。
    const title = String(ev.summary ?? "");
    const minW = Math.min(240, Math.max(58, title.length * 10 + 18));
    const barW = Math.max(days * range.pxPerDay - 2, minW);
    const barEl = h("div", `gantt-bar imp-${priorityOf(cat)}${ev.all_day ? " is-allday" : ""}`);
    barEl.style.left = `${offset * range.pxPerDay}px`;
    barEl.style.width = `${barW}px`;
    barEl.title = `${ev.summary}\n${humanTime(ev)}${ev.location ? "\n" + ev.location : ""}`;
    barEl.textContent = title;  // 条内直接显示标题
    bindOpen(barEl, ev, state);
    lane.append(barEl);
    if (todayX >= 0 && todayX <= trackW) {
      const marker = h("div", "gantt-today");
      marker.style.left = `${todayX}px`;
      lane.append(marker);
    }
    line.append(lane);
    body.append(line);
  }
  if (!rows.length) body.append(h("div", "gantt-empty", "当前筛选下没有日程"));
  inner.append(body);
  scroll.append(inner);
  root.append(scroll);

  // 自绘横向滚动条：原生滚动条被宿主全局样式盖住，自己画一个保证常驻。
  const hbar = h("div", "gantt-hscroll");
  const hthumb = h("div", "gantt-hthumb");
  hbar.append(hthumb);
  root.append(hbar);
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
  scroll.addEventListener("scroll", syncHbar, { passive: true });
  // overflow-x:hidden 后触控板横滑不再自动滚，这里接管 deltaX。
  scroll.addEventListener("wheel", (e) => {
    if (Math.abs(e.deltaX) <= Math.abs(e.deltaY)) return;  // 纯竖向滚动放行
    const max = scroll.scrollWidth - scroll.clientWidth;
    if (max <= 0) return;
    const next = Math.max(0, Math.min(max, scroll.scrollLeft + e.deltaX));
    if (next !== scroll.scrollLeft) { scroll.scrollLeft = next; e.preventDefault(); }
  }, { passive: false });
  let dragX = null, dragLeft = 0;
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
  const endDrag = () => { dragX = null; hthumb.classList.remove("is-dragging"); };
  hthumb.addEventListener("pointerup", endDrag);
  hthumb.addEventListener("pointercancel", endDrag);
  requestAnimationFrame(syncHbar);

  // 画完定位：缩放/重绘用记下的天数锚点还原位置；首次或切换才滚到今天。
  requestAnimationFrame(() => {
    if (!scroll.isConnected) return;
    if (state.anchorDay != null) {
      scroll.scrollLeft = Math.max(0, state.anchorDay * range.pxPerDay);
      state.anchorDay = null;  // 一次性，别影响后续加载
    } else {
      scroll.scrollLeft = Math.max(0, todayX - scroll.clientWidth / 3);
    }
    syncHbar();
  });
  return root;
}

function renderForm(state, editEv) {
  const editing = !!editEv;
  const form = h("form", "gantt-form");
  const title = document.createElement("input");
  title.type = "text"; title.className = "gantt-input"; title.placeholder = "日程标题";
  title.required = true; title.maxLength = 200;
  if (editing) title.value = String(editEv.summary || "");

  const calSel = document.createElement("select");
  calSel.className = "gantt-input";
  for (const c of state.data?.calendars ?? []) {
    const o = document.createElement("option");
    o.value = c.id; o.textContent = c.name;
    if (editing ? c.id === editEv.calendar_id : c.primary) o.selected = true;
    calSel.append(o);
  }
  // 日程不能跨日历搬，编辑时锁定日历选择
  if (editing) calSel.disabled = true;

  // 从事件派生表单初值：全天读日期（end 是 exclusive 减一天），定时用北京时间字段。
  let initStart = isoDay(bjToday()), initEnd = initStart, initTS = "09:00", initTE = "10:00";
  if (editing) {
    if (editEv.all_day) {
      initStart = dayKey(editEv.start);
      initEnd = isoDay(addDays(dateOf(editEv.end), -1));
    } else {
      const s = bjFields(editEv.start_ts), e = bjFields(editEv.end_ts);
      if (s) { initStart = `${s.y}-${pad2(s.mo + 1)}-${pad2(s.d)}`; initTS = `${pad2(s.h)}:${pad2(s.mi)}`; }
      if (e) { initEnd = `${e.y}-${pad2(e.mo + 1)}-${pad2(e.d)}`; initTE = `${pad2(e.h)}:${pad2(e.mi)}`; }
    }
  }
  const startDate = document.createElement("input");
  startDate.type = "date"; startDate.className = "gantt-input"; startDate.value = initStart;
  const allDay = document.createElement("input");
  allDay.type = "checkbox";
  if (editing) allDay.checked = !!editEv.all_day;
  const timeStart = document.createElement("input");
  timeStart.type = "time"; timeStart.className = "gantt-input"; timeStart.value = initTS;
  const timeEnd = document.createElement("input");
  timeEnd.type = "time"; timeEnd.className = "gantt-input"; timeEnd.value = initTE;
  const endDate = document.createElement("input");
  endDate.type = "date"; endDate.className = "gantt-input"; endDate.value = initEnd;

  const catSel = document.createElement("select");
  catSel.className = "gantt-input";
  const noneOpt = document.createElement("option"); noneOpt.value = "none"; noneOpt.textContent = "无分类";
  catSel.append(noneOpt);
  for (const r of CAT_RULES) { const o = document.createElement("option"); o.value = r.id; o.textContent = r.label; catSel.append(o); }
  if (editing) {
    const cur = categoryOf(editEv);
    catSel.value = CAT_RULES.some((r) => r.id === cur.id) ? cur.id : "none";
  }

  const startRow = h("div", "gantt-form-row", null, [h("label", "gantt-fl", "开始日"), startDate]);
  const timeRow = h("div", "gantt-form-row", null, [h("label", "gantt-fl", "开始"), timeStart, h("label", "gantt-fl", "结束"), timeEnd]);
  const endRow = h("div", "gantt-form-row", null, [h("label", "gantt-fl", "结束日"), endDate]);
  // 结束日两种模式都显示：全天用日期，定时用 结束日+结束时间，支持跨天。
  // 改开始日时，结束日若早于它则跟着走，避免出现 end < start。
  startDate.addEventListener("change", () => {
    if (!endDate.value || endDate.value < startDate.value) endDate.value = startDate.value;
  });
  function syncAllDay() {
    timeRow.style.display = allDay.checked ? "none" : "flex";
  }
  allDay.addEventListener("change", syncAllDay);
  syncAllDay();

  form.append(
    h("div", "gantt-form-row", null, [h("label", "gantt-fl", "标题"), title]),
    h("div", "gantt-form-row", null, [h("label", "gantt-fl", "日历"), calSel]),
    h("div", "gantt-form-row", null, [h("label", "gantt-fl", "全天"), allDay]),
    startRow,
    timeRow,
    endRow,
    h("div", "gantt-form-row", null, [h("label", "gantt-fl", "分类"), catSel]),
    h("div", "gantt-form-actions", null, [
      btn("gantt-btn", "取消", () => { state.showForm = false; state.editing = null; state.notice = null; state.draw(); }),
      btn("gantt-btn gantt-submit", editing ? "保存修改" : "添加", () => submit()),
    ]),
  );

  async function submit() {
    const summary = title.value.trim();
    if (!summary) { title.focus(); return; }
    const payload = {
      summary,
      calendar_id: calSel.value,
      all_day: allDay.checked,
      category: catSel.value,
      start: allDay.checked ? startDate.value : `${startDate.value}T${timeStart.value}`,
      end: (endDate.value || startDate.value) + (allDay.checked ? "" : `T${timeEnd.value}`),
    };
    const submitBtn = form.querySelector(".gantt-submit");
    if (submitBtn) { submitBtn.disabled = true; submitBtn.textContent = editing ? "保存中…" : "添加中…"; }
    try {
      if (editing) {
        await state.actions.update({ ...payload, event_id: editEv.id });
      } else {
        await state.actions.create(payload);
      }
      const targetStart = editing ? editEv.start : startDate.value;
      const targetEnd = editing ? editEv.end : (endDate.value || startDate.value);
      state.showForm = false;
      state.editing = null;
      state.notice = { text: editing ? `已修改「${summary}」` : `已添加「${summary}」`, bad: false };
      // 日程可能在窗口外，带着它的日期刷新以触发扩窗。
      state.actions.refresh({ start: String(targetStart).slice(0, 10), end: String(targetEnd).slice(0, 10) });
    } catch (err) {
      state.notice = { text: `${editing ? "修改" : "添加"}失败：${String(err?.message || err)}`, bad: true };
      if (submitBtn) { submitBtn.disabled = false; submitBtn.textContent = editing ? "保存修改" : "添加"; }
      state.draw();
    }
  }
  form.addEventListener("submit", (e) => { e.preventDefault(); submit(); });
  return form;
}

function renderPopover(ev, state, close) {
  const box = h("div", "gantt-popover");
  const confirm = { on: false, timer: null };
  box.append(btn("gantt-pop-close", "×", close));
  box.append(h("strong", "gantt-pop-title", ev.summary));
  const parts = humanParts(ev);
  const when = h("div", "gantt-pop-when");
  when.append(h("div", "gantt-pop-date", parts.date));
  const timeEl = h("div", `gantt-pop-time${ev.all_day ? " is-allday" : ""}`, parts.time);
  timeEl.title = parts.raw;  // 悬停仍可看原始 ISO
  when.append(timeEl);
  box.append(when);
  if (ev.location) box.append(h("div", "gantt-pop-meta", ev.location));
  if (ev.description) box.append(h("p", "gantt-pop-desc", ev.description));
  if (ev.html_link) {
    const a = h("a", "gantt-pop-link", "在 Google 日历打开");
    a.href = ev.html_link; a.target = "_blank"; a.rel = "noopener";
    box.append(a);
  }
  const delBtn = btn("gantt-pop-del", "删除日程", async () => {
    if (!confirm.on) {
      confirm.on = true;
      delBtn.textContent = "再点一次确认删除";
      confirm.timer = setTimeout(() => {
        confirm.on = false;
        delBtn.textContent = "删除日程";
      }, 4000);
      return;
    }
    clearTimeout(confirm.timer);
    delBtn.disabled = true;
    delBtn.textContent = "删除中…";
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
  box.append(btn("gantt-pop-edit", "编辑日程", () => state.actions.edit(ev)));
  box.append(delBtn);
  return box;
}

function mount(host, context) {
  const compact = context.panel.size === "compact";
  const isNarrow = () => compact || (typeof window !== "undefined" && window.innerWidth < 600);
  const state = {
    narrow: isNarrow(),
    data: mem,
    cats: new Map(),
    hidden: readHidden(),
    view: readView(),
    scale: readScale(),
    sortMode: readSort(),
    order: readOrder(),
    dragKey: null,
    anchorDay: null,  // 缩放时记住的视口天数锚点
    showForm: false,
    editing: null,
    notice: null,
    selected: null,
    seenWindows: new Set(),  // lazyFetching 防循环：已请求过的窗口不再请求
    draw: () => {},
    actions: {
      refresh: (need) => { state.seenWindows.clear(); load(true, need); },
      move: (from, to) => {
        // 把 from 插到 to 前面；order 里缺的事件按当前可见顺序补齐，保证拖拽稳定。
        const visible = rowsOf(state).map(evKey);
        for (const key of visible) if (!state.order.includes(key)) state.order.push(key);
        const without = state.order.filter((k) => k !== from);
        const at = without.indexOf(to);
        without.splice(at < 0 ? without.length : at, 0, from);
        state.order = without;
        writeOrder(state.order);
        state.draw();
      },
      select: (ev) => { state.selected = ev; state.draw(); },
      edit: (ev) => { state.editing = ev; state.selected = null; state.showForm = true; state.notice = null; state.draw(); },
      create: (payload) => context.query("create", payload, { cache: "none" }),
      update: (payload) => context.query("update", payload, { cache: "none" }),
      delete: (payload) => context.query("delete", payload, { cache: "none" }),
    },
  };

  function load(force, need) {
    const payload = need ? { ...need } : {};
    context.query(force ? "refresh" : "snapshot", payload, { cache: force ? "none" : "default" })
      .then((data) => {
        state.data = data;
        mem = data;
        state.draw();
        // 按需扩窗：事件贴边且这个窗口没要过，才再拉一次；防循环。
        const more = needMore(data);
        if (more) {
          const key = `${more.start || ""}|${more.end || ""}`;
          if (!state.seenWindows.has(key)) {
            state.seenWindows.add(key);
            load(false, more);
          }
        }
      })
      .catch((err) => {
        state.data = { ready: false, reason: String(err?.message || err) };
        state.draw();
      });
  }

  function draw() {
    state.narrow = isNarrow();
    const root = h("div", `gantt-panel${state.narrow ? " is-narrow" : ""}`);
    if (!state.data) {
      root.append(h("div", "gantt-empty", "正在读取日程…"));
      host.replaceChildren(root);
      return;
    }
    if (!state.data.ready) {
      root.append(h("div", "gantt-empty", state.data.reason || "Google 日历尚未就绪"));
      root.append(btn("gantt-btn", "刷新", () => load(true)));
      host.replaceChildren(root);
      return;
    }
    root.append(renderGantt(state, !compact));
    if (state.selected) root.append(renderPopover(state.selected, state, () => { state.selected = null; state.draw(); }));
    host.replaceChildren(root);
  }
  state.draw = draw;

  const onResize = () => { if (isNarrow() !== state.narrow) state.draw(); };
  if (typeof window !== "undefined") window.addEventListener("resize", onResize);
  const stops = [context.onInvalidate(draw), context.onShown(() => load(false))];
  draw();
  load(false);
  return () => { for (const s of stops) s(); if (typeof window !== "undefined") window.removeEventListener("resize", onResize); host.replaceChildren(); };
}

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
