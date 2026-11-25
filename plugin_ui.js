// gantt-mcp 侧栏甘特面板：时间横轴 + 任务横条，分类着色、图例过滤、周/月缩放。
// 视觉沿用作者 calendar 插件的透亮色板与主题 token。

const ICON_SVG = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M2 3.5h9M2 8h12M2 12.5h7"/><path d="M4 2v3M9 6.5v3M6 11v3"/></svg>';
const DOW = ["日", "一", "二", "三", "四", "五", "六"];
const PALETTE = ["sky", "sage", "lavender", "sand", "rose", "slate", "teal", "orange"];
const HIDDEN_KEY = "akashic.gantt.hidden-cats.v1";
const ZOOM_KEY = "akashic.gantt.zoom.v1";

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
function pad2(n) { return String(n).padStart(2, "0"); }
function dayKey(iso) { return String(iso).slice(0, 10); }
function parseDay(iso) { const [y, m, d] = dayKey(iso).split("-").map(Number); return new Date(y, m - 1, d); }
function addDays(d, n) { const x = new Date(d); x.setDate(x.getDate() + n); return x; }
function isoDay(d) { return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`; }
function diffDays(a, b) { return Math.round((parseDay(b) - parseDay(a)) / 86400000); }

function readHidden() {
  try { const v = JSON.parse(localStorage.getItem(HIDDEN_KEY) || "[]"); return Array.isArray(v) ? new Set(v) : new Set(); }
  catch { return new Set(); }
}
function writeHidden(set) { try { localStorage.setItem(HIDDEN_KEY, JSON.stringify([...set])); } catch {} }
function readZoom() { try { return Number(localStorage.getItem(ZOOM_KEY)) || 26; } catch { return 26; } }
function writeZoom(v) { try { localStorage.setItem(ZOOM_KEY, String(v)); } catch {} }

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

function spanOf(state) {
  const evs = state.data?.events ?? [];
  let min = null, max = null;
  for (const ev of evs) {
    const s = dayKey(ev.start), e = dayKey(ev.end);
    if (!min || s < min) min = s;
    if (!max || e > max) max = e;
  }
  const today = isoDay(new Date());
  if (!min || min > today) min = today;
  if (!max || max < today) max = today;
  return { start: addDays(parseDay(min), -1), end: addDays(parseDay(max), 2) };
}

function rowsOf(state) {
  // 同日历一行，按日历分组；甘特条是日历里的各事件。
  const map = new Map();
  for (const ev of state.data?.events ?? []) {
    if (state.hidden.has(categoryOf(ev).id)) continue;
    const key = ev.calendar_id;
    if (!map.has(key)) map.set(key, { calendar: ev.calendar_name, color: ev.color, events: [] });
    map.get(key).events.push(ev);
  }
  return [...map.values()];
}

function renderGantt(state, expanded) {
  const root = h("div", "gantt-root");
  const { start, end } = spanOf(state);
  const totalDays = Math.max(1, Math.round((end - start) / 86400000));
  const cell = state.zoom;
  const labelW = expanded ? 120 : 84;
  const rows = rowsOf(state);

  // 工具条
  const bar = h("div", "gantt-toolbar");
  bar.append(
    btn("gantt-btn", "−", () => { state.zoom = Math.max(10, state.zoom - 6); writeZoom(state.zoom); state.draw(); }, { "data-tip": "缩小" }),
    btn("gantt-btn", "+", () => { state.zoom = Math.min(80, state.zoom + 6); writeZoom(state.zoom); state.draw(); }, { "data-tip": "放大" }),
    btn("gantt-btn", "刷新", () => state.actions.refresh()),
    h("span", "gantt-count", `${state.data?.events?.length ?? 0} 项`),
  );
  root.append(bar);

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
    const chip = btn(`gantt-chip cal-c-${c.color}${on ? "" : " is-off"}`, `${c.label} ${counts.get(id) || 0}`, () => {
      if (state.hidden.has(id)) state.hidden.delete(id); else state.hidden.add(id);
      writeHidden(state.hidden);
      state.draw();
    });
    legend.append(chip);
  }
  root.append(legend);

  // 时间刻度
  const trackW = totalDays * cell;
  const head = h("div", "gantt-head");
  head.append(h("div", "gantt-head-label", ""));
  const scale = h("div", "gantt-scale");
  scale.style.width = `${trackW}px`;
  let cursor = new Date(start);
  while (cursor < end) {
    const step = state.zoom <= 16 ? 7 : state.zoom <= 32 ? 2 : 1;
    const tick = h("div", "gantt-tick", state.zoom <= 16 ? `${cursor.getMonth() + 1}/${cursor.getDate()}` : `${cursor.getDate()}`);
    tick.style.width = `${step * cell}px`;
    scale.append(tick);
    cursor = addDays(cursor, step);
  }
  head.append(scale);
  root.append(head);

  // 今天竖线位置
  const todayX = diffDays(isoDay(start), isoDay(new Date())) * cell;

  const body = h("div", "gantt-body");
  for (const row of rows) {
    const line = h("div", "gantt-row");
    line.append(h("div", "gantt-row-label", row.calendar));
    const lane = h("div", "gantt-lane");
    lane.style.width = `${trackW}px`;
    for (const ev of row.events) {
      const offset = diffDays(isoDay(start), dayKey(ev.start));
      const days = Math.max(1, diffDays(dayKey(ev.start), dayKey(ev.end)));
      const cat = categoryOf(ev);
      const barEl = h("div", `gantt-bar cal-c-${cat.color}${ev.all_day ? " is-allday" : ""}`, ev.summary);
      barEl.style.left = `${offset * cell}px`;
      barEl.style.width = `${Math.max(days * cell - 2, 10)}px`;
      barEl.title = `${ev.summary}\n${ev.start}${ev.all_day ? "" : " → " + ev.end}${ev.location ? "\n" + ev.location : ""}`;
      barEl.addEventListener("click", () => state.actions.select(ev));
      lane.append(barEl);
    }
    if (todayX >= 0 && todayX <= trackW) {
      const marker = h("div", "gantt-today");
      marker.style.left = `${todayX}px`;
      lane.append(marker);
    }
    line.append(lane);
    body.append(line);
  }
  if (!rows.length) {
    body.append(h("div", "gantt-empty", "当前筛选下没有日程"));
  }
  root.append(body);
  return root;
}

function renderPopover(ev, close) {
  const box = h("div", "gantt-popover");
  box.append(btn("gantt-pop-close", "×", close));
  box.append(h("strong", "gantt-pop-title", ev.summary));
  box.append(h("div", "gantt-pop-meta", `${ev.start}${ev.all_day ? "" : " → " + ev.end}`));
  if (ev.location) box.append(h("div", "gantt-pop-meta", ev.location));
  if (ev.description) box.append(h("p", "gantt-pop-desc", ev.description));
  if (ev.html_link) {
    const a = h("a", "gantt-pop-link", "在 Google 日历打开");
    a.href = ev.html_link; a.target = "_blank"; a.rel = "noopener";
    box.append(a);
  }
  return box;
}

function mount(host, context) {
  const compact = context.panel.size === "compact";
  const state = {
    data: mem,
    cats: new Map(),
    hidden: readHidden(),
    zoom: readZoom(),
    selected: null,
    draw: () => {},
    actions: {
      refresh: () => load(true),
      select: (ev) => { state.selected = ev; state.draw(); },
    },
  };

  function load(force) {
    context.query(force ? "refresh" : "snapshot", {}, { cache: force ? "none" : "default" })
      .then((data) => {
        state.data = data;
        mem = data;
        state.draw();
      })
      .catch((err) => {
        state.data = { ready: false, reason: String(err?.message || err) };
        state.draw();
      });
  }

  function draw() {
    const root = h("div", "gantt-panel");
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
    if (state.selected) root.append(renderPopover(state.selected, () => { state.selected = null; state.draw(); }));
    host.replaceChildren(root);
  }
  state.draw = draw;

  const stops = [context.onInvalidate(draw), context.onShown(() => load(false))];
  draw();
  load(false);
  return () => { for (const s of stops) s(); host.replaceChildren(); };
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
