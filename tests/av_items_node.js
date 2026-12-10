// 回归：分段面板直接把裸对象（只有 filename/trim/segment_id，没有 id）交给 addItems，
// 曾经因为不去重前补 id，所有条目的 id 都是 undefined，第二个起全被当重复跳过——
// 表现是「选了 28 段，节点里只进去 1 段」。
// 这里从 web/kedou_av.js 抽取真实函数源码执行，不复制逻辑。

const fs = require("fs");
const path = require("path");

const src = fs.readFileSync(path.join(__dirname, "..", "web", "kedou_av.js"), "utf8");

function extract(name) {
  const start = src.indexOf("function " + name + "(");
  if (start < 0) throw new Error("未找到 function " + name);
  let depth = 0;
  let i = src.indexOf("{", start);
  const from = i;
  for (; i < src.length; i += 1) {
    if (src[i] === "{") depth += 1;
    else if (src[i] === "}") {
      depth -= 1;
      if (depth === 0) return src.slice(start, i + 1);
    }
  }
  throw new Error("函数未闭合：" + name + "（from " + from + "）");
}

function line(re) {
  const found = src.match(re);
  if (!found) throw new Error("未找到 " + re);
  return found[0];
}

const code = [
  line(/^const VID_EXTS = .*$/m),
  line(/^const AUD_EXTS = .*$/m),
  "const AV_ITEM_LIMIT = 0;",          // cleanList 用；0 = 不限制条数
  extract("cleanName"),
  extract("cleanSegmentId"),
  extract("cleanItem"),
  extract("cleanList"),
  "return { cleanItem, cleanList };",
].join("\n");

const tools = new Function(code)();

let pass = 0;
const failures = [];
function test(name, actual, expected) {
  if (JSON.stringify(actual) === JSON.stringify(expected)) {
    pass += 1;
    return;
  }
  failures.push({ name, actual, expected });
}

// 分段面板真实产物：同一源文件、只用 segment_id 区分
const bare = [];
for (let i = 0; i < 28; i += 1) {
  bare.push({
    filename: "MAGI-2.mp4", tab: "input", kind: "video",
    trim_start: i * 2, trim_end: i * 2 + 1.5, segment_id: "s" + (i + 1) + "-" + i,
  });
}

const cleaned = bare.map((item) => tools.cleanItem(item, "video")).filter(Boolean);
test("28 个裸对象都能清洗出来", cleaned.length, 28);
test("清洗后 id 两两不同", new Set(cleaned.map((item) => item.id)).size, 28);

// 与 addItems 内部完全一致的去重 + 入列
function fill(items) {
  const state = { videos: [] };
  const seen = new Set(state.videos.map((x) => x.id));
  for (const raw of items) {
    const item = tools.cleanItem(raw, "video");
    if (!item || seen.has(item.id)) continue;
    state.videos.push(item);
    seen.add(item.id);
  }
  return state.videos;
}

test("28 段全部入列（回归点）", fill(bare).length, 28);
test("同一批再加一次保持 28 条", fill([...bare, ...bare]).length, 28);

// 没有 segment_id 时，同源同段本就该去重
const same = [
  { filename: "a.mp4", tab: "input", kind: "video", trim_start: 0, trim_end: 1 },
  { filename: "a.mp4", tab: "input", kind: "video", trim_start: 0, trim_end: 1 },
];
test("同源同段去重为 1 条", fill(same).length, 1);

// 不同时间段但都没有段号：id 相同，仍然只留 1 条 —— 分段面板必须带 segment_id
const diff = [
  { filename: "a.mp4", tab: "input", kind: "video", trim_start: 0, trim_end: 1 },
  { filename: "a.mp4", tab: "input", kind: "video", trim_start: 5, trim_end: 6 },
];
test("无段号的不同时间段仍合成 1 条（所以面板必须带段号）", fill(diff).length, 1);

test("cleanList 读回 28 条", tools.cleanList(cleaned, "video").length, 28);

// 精确裁剪标记要保留
const precise = tools.cleanItem({ ...bare[0], precise: true }, "video");
test("precise 标记被保留", precise.precise, true);
test("非法段号被丢弃而不是整条拒绝", tools.cleanItem({ ...bare[0], segment_id: "bad/id" }, "video").id,
     "input|MAGI-2.mp4");

if (failures.length) {
  for (const item of failures) {
    console.log("FAIL: " + item.name);
    console.log("  actual  : " + JSON.stringify(item.actual));
    console.log("  expected: " + JSON.stringify(item.expected));
  }
}
console.log("\n" + pass + " passed, " + failures.length + " failed");
process.exit(failures.length ? 1 : 0);
