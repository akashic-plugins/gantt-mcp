// 对"添加分类"的纯逻辑做单元验证：创建/持久化/同名复用/categoryOf 识别。
// 插件只导出 default slots，内部函数用 vm 求值取出（去掉末尾 export 语句）。
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC = fs.readFileSync(path.resolve(__dirname, "..", "plugin_ui.js"), "utf8")
  .replace(/export default[\s\S]*$/, "");

function load() {
  const store = new Map();
  const sandbox = {
    localStorage: {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
    },
    document: { createElement: () => ({ style: {}, append() {}, addEventListener() {} }) },
    window: { innerWidth: 1200, addEventListener() {}, removeEventListener() {} },
    console,
  };
  vm.createContext(sandbox);
  vm.runInContext(SRC + "\n;globalThis.__api = { newCustomCat, categoryOf, readCustomCats, allCategories, saveCategory, readCatOverrides, removeCustomCat, isBuiltinCat };", sandbox);
  return { api: sandbox.__api, store };
}

const PALETTE = ["sky", "sage", "lavender", "sand", "rose", "slate", "teal", "orange"];

test("newCustomCat creates, persists, and is reused by name", () => {
  const { api } = load();
  const a = api.newCustomCat("论文");
  assert.ok(a && a.id.startsWith("custom-"));
  assert.equal(a.label, "论文");
  assert.ok(PALETTE.includes(a.color));

  const b = api.newCustomCat("论文");
  assert.equal(b.id, a.id);
  assert.equal(b.color, a.color);          // 同名复用，颜色不变

  const c = api.newCustomCat("展示");
  assert.notEqual(c.id, a.id);

  const list = api.readCustomCats();
  assert.equal(list.length, 2);
  assert.deepEqual(Array.from(list, (x) => x.id), [a.id, c.id]);

  const ev = { explicit_category: a.id, summary: "写论文", calendar_name: "主", color: "sky", calendar_id: "primary" };
  assert.equal(api.categoryOf(ev).id, a.id);
  assert.equal(api.categoryOf(ev).label, "论文");
});

test("empty label is rejected", () => {
  const { api } = load();
  assert.equal(api.newCustomCat("   "), null);
  assert.equal(api.newCustomCat(""), null);
});

test("custom cat color class maps to a defined CSS rule", () => {
  const css = fs.readFileSync(path.resolve(__dirname, "..", "plugin_ui.css"), "utf8");
  const { api } = load();
  const cat = api.newCustomCat("会议");
  assert.ok(css.includes(`.cat-c-${cat.color}`), `missing CSS for color ${cat.color}`);
});

const CAT_OVERRIDE_KEY = "akashic.gantt.cat-overrides.v1";
const CUSTOM_CAT_KEY = "akashic.gantt.custom-cats.v1";

test("saveCategory overrides a builtin label/color without mutating the constant", () => {
  const { api, store } = load();
  const before = api.allCategories().find((c) => c.id === "exam");
  assert.equal(before.label, "考试");
  assert.equal(before.color, "rose");
  assert.ok(api.isBuiltinCat("exam"));

  assert.equal(api.saveCategory("exam", "期终", "teal"), true);
  const after = api.allCategories().find((c) => c.id === "exam");
  assert.equal(after.label, "期终");
  assert.equal(after.color, "teal");

  // 覆盖落盘
  const ov = JSON.parse(store.get(CAT_OVERRIDE_KEY));
  assert.equal(ov.exam.label, "期终");
  assert.equal(ov.exam.color, "teal");

  // categoryOf 的显式分类也认覆盖后的颜色/名字
  const ev = { explicit_category: "exam", summary: "x", calendar_name: "y", color: "sky", calendar_id: "primary" };
  assert.equal(api.categoryOf(ev).label, "期终");
  assert.equal(api.categoryOf(ev).color, "teal");
});

test("saveCategory renames/recolor a custom cat; removeCustomCat deletes it", () => {
  const { api } = load();
  const cat = api.newCustomCat("论文", "sky");
  assert.equal(cat.color, "sky");
  assert.ok(!api.isBuiltinCat(cat.id));

  assert.equal(api.saveCategory(cat.id, "毕业论文", "orange"), true);
  let got = api.allCategories().find((c) => c.id === cat.id);
  assert.equal(got.label, "毕业论文");
  assert.equal(got.color, "orange");

  api.removeCustomCat(cat.id);
  got = api.allCategories().find((c) => c.id === cat.id);
  assert.equal(got, undefined);
});

test("newCustomCat honors an explicit color", () => {
  const { api } = load();
  const cat = api.newCustomCat("展示", "teal");
  assert.equal(cat.color, "teal");
});
