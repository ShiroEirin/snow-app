/**
 * 生图结果展示回归：提示词正/负向分行、负向来源判定、工作流展示名、
 * 图集共同/差异参数、变体种子注入。
 *
 * 沿用 check-drawing-workbench 的做法：esbuild 把纯函数模块打成内存 bundle，
 * 在 Node 里直接断言；不新增依赖、不落盘临时文件。
 *
 * 这几组断言对应真实会踩的坑：
 * - 负向提示词一度藏在「工作流详情」折叠层里，用户必须展开才看得到；
 * - 工作流展示成一整条绝对路径，把参数行挤成一行省略号；
 * - 图集各格图注只显示截断到 24 字的提示词，看不出「这两张差在 seed / CFG」；
 * - 变体注入的 seed 范围必须与旧实现一致（2_147_483_647 上界）。
 */
import assert from "node:assert/strict";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const scriptsDir = dirname(fileURLToPath(import.meta.url));

const bundle = await build({
  stdin: {
    contents: `export * from "../src/renderer/components/mainContent/chatMessages/toolCalls/imagegenUtils.ts";`,
    resolveDir: scriptsDir,
    loader: "ts",
  },
  bundle: true,
  platform: "node",
  format: "esm",
  write: false,
  logLevel: "silent",
});

const moduleUrl = `data:text/javascript;base64,${Buffer.from(
  bundle.outputFiles[0].text,
).toString("base64")}`;
const {
  galleryCommonParams,
  gallerySlotParams,
  galleryVaryingParams,
  parseImageGenArgs,
  randomVariantSeed,
  resolveNegativePrompt,
  resolvePromptSource,
  VARIANT_SEED_MAX,
  withVariantSeed,
  workflowFileLabel,
} = await import(moduleUrl);

let checks = 0;
const check = (label, fn) => {
  fn();
  checks += 1;
  console.log(`  ok  ${label}`);
};

// ---------------------------------------------------------------------------
// 1. 请求参数解析：负向提示词与工作流参数
// ---------------------------------------------------------------------------

check("parseImageGenArgs 解析 negativePrompt", () => {
  const parsed = parseImageGenArgs(
    JSON.stringify({ prompt: "cat", negativePrompt: "blurry, low quality" }),
  );
  assert.equal(parsed.negativePrompt, "blurry, low quality");
});

check("parseImageGenArgs 空 negativePrompt 不写入字段", () => {
  const parsed = parseImageGenArgs(
    JSON.stringify({ prompt: "cat", negativePrompt: "   " }),
  );
  assert.equal("negativePrompt" in parsed, false);
});

check("parseImageGenArgs 解析 params 对象", () => {
  const parsed = parseImageGenArgs(
    JSON.stringify({ prompt: "cat", params: { cfg: 5.5, "19.cfg": 5.5 } }),
  );
  assert.equal(parsed.params.cfg, 5.5);
  assert.equal(parsed.params["19.cfg"], 5.5);
});

check("parseImageGenArgs 忽略非对象 params（不伪造）", () => {
  const parsed = parseImageGenArgs(
    JSON.stringify({ prompt: "cat", params: [1, 2, 3] }),
  );
  assert.equal("params" in parsed, false);
});

// ---------------------------------------------------------------------------
// 2. 负向提示词来源判定
// ---------------------------------------------------------------------------

check("负向：请求值与生效值一致 → 标记请求", () => {
  const resolved = resolveNegativePrompt(
    { negative: "blurry" },
    { prompt: "cat", negativePrompt: "blurry" },
  );
  assert.deepEqual(resolved, { text: "blurry", source: "request" });
});

check("负向：只有生效值（模板）→ 标记模板", () => {
  const resolved = resolveNegativePrompt(
    { negative: "worst quality" },
    { prompt: "cat" },
  );
  assert.deepEqual(resolved, { text: "worst quality", source: "template" });
});

check("负向：请求值与生效值不同 → 展示生效值并标记模板", () => {
  const resolved = resolveNegativePrompt(
    { negative: "worst quality" },
    { prompt: "cat", negativePrompt: "blurry" },
  );
  assert.deepEqual(resolved, { text: "worst quality", source: "template" });
});

check("负向：无生效值（非工作流 provider）→ 回退请求值", () => {
  const resolved = resolveNegativePrompt(undefined, {
    prompt: "cat",
    negativePrompt: "blurry",
  });
  assert.deepEqual(resolved, { text: "blurry", source: "request" });
});

check("负向：两者都没有 → null（不渲染空行）", () => {
  assert.equal(resolveNegativePrompt(undefined, { prompt: "cat" }), null);
  assert.equal(resolveNegativePrompt({ negative: "   " }, null), null);
});

check("正向来源：与请求一致 → 请求，否则模板", () => {
  assert.equal(
    resolvePromptSource({ prompt: "cat" }, { prompt: "cat" }),
    "request",
  );
  assert.equal(
    resolvePromptSource({ prompt: "a photo of a cat" }, { prompt: "cat" }),
    "template",
  );
  assert.equal(resolvePromptSource(undefined, { prompt: "cat" }), null);
});

// ---------------------------------------------------------------------------
// 3. 工作流展示名
// ---------------------------------------------------------------------------

check("workflowFileLabel 去掉目录与 .api.json 后缀", () => {
  assert.equal(
    workflowFileLabel(
      "C:\\Users\\ShiroEirin\\snowapp\\comfyui-workflows\\anima-t2i.api.json",
    ),
    "anima-t2i",
  );
});

check("workflowFileLabel 处理 POSIX 路径与普通 .json", () => {
  assert.equal(
    workflowFileLabel("/opt/comfy/workflows/moss-image.json"),
    "moss-image",
  );
});

check("workflowFileLabel 无后缀时原样保留文件名", () => {
  assert.equal(
    workflowFileLabel("D:/flows/qwen-t2i-base-bf16"),
    "qwen-t2i-base-bf16",
  );
});

// ---------------------------------------------------------------------------
// 4. 变体种子
// ---------------------------------------------------------------------------

check("randomVariantSeed 用注入随机源时结果可复现", () => {
  assert.equal(
    randomVariantSeed(() => 0.5),
    Math.floor(0.5 * VARIANT_SEED_MAX),
  );
  assert.equal(
    randomVariantSeed(() => 0),
    0,
  );
});

check("randomVariantSeed 始终落在 [0, VARIANT_SEED_MAX)", () => {
  for (const value of [0, 0.0001, 0.5, 0.999999]) {
    const seed = randomVariantSeed(() => value);
    assert.ok(seed >= 0 && seed < VARIANT_SEED_MAX);
    assert.ok(Number.isInteger(seed));
  }
});

check("withVariantSeed 只覆盖 seed，其余参数原样保留", () => {
  const argsJson = JSON.stringify({
    prompt: "cat",
    provider: "comfyui-local-native",
    model: "anima-t2i",
    size: "1024x1536",
  });
  const next = JSON.parse(withVariantSeed(argsJson, 20261129));
  assert.equal(next.seed, 20261129);
  assert.equal(next.prompt, "cat");
  assert.equal(next.provider, "comfyui-local-native");
  assert.equal(next.model, "anima-t2i");
  assert.equal(next.size, "1024x1536");
});

check("withVariantSeed 遇到非对象参数直接报错（不静默产出坏请求）", () => {
  assert.throws(() => withVariantSeed("[1,2,3]", 1));
  assert.throws(() => withVariantSeed("null", 1));
});

// ---------------------------------------------------------------------------
// 5. 图集图注：共同参数 vs 逐格差异参数
// ---------------------------------------------------------------------------

const slots = [
  { seed: 20261129, cfg: 5.5, steps: 30, size: "1024×1536" },
  { seed: 3005825288, steps: 30, size: "1024×1536" },
];

const differing = galleryVaryingParams(slots);

check("只有取值不同的项进入逐格差异", () => {
  // slot[1] 没有 cfg → cfg 与 seed 都是差异项，只是缺失格不展示自己
  assert.deepEqual(
    differing[0].map((item) => `${item.name}=${item.value}`),
    ["seed=20261129", "cfg=5.5"],
  );
  assert.deepEqual(
    differing[1].map((item) => `${item.name}=${item.value}`),
    ["seed=3005825288"],
  );
});

check("一项只在部分格子有值时也视为差异（缺失格不展示）", () => {
  const result = galleryVaryingParams([
    { seed: 1, cfg: 5.5 },
    { seed: 2, cfg: 5.5 },
  ]);
  assert.deepEqual(
    result[0].map((item) => item.name),
    ["seed"],
  );
  assert.deepEqual(
    result[1].map((item) => item.name),
    ["seed"],
  );
});

check("全部一致时差异为空", () => {
  const result = galleryVaryingParams([
    { seed: 7, cfg: 4.5 },
    { seed: 7, cfg: 4.5 },
  ]);
  assert.deepEqual(result[0], []);
  assert.deepEqual(result[1], []);
});

check("galleryCommonParams 只返回所有格都一致且已定义的项", () => {
  const common = galleryCommonParams(slots);
  assert.deepEqual(
    common.map((item) => `${item.name}=${item.value}`),
    ["steps=30", "size=1024×1536"],
  );
});

check("galleryCommonParams 有空格时视为不共同", () => {
  assert.deepEqual(galleryCommonParams([{ seed: 1 }, {}]), []);
});

// ---------------------------------------------------------------------------
// 6. 从请求/生效参数抽取图注字段
// ---------------------------------------------------------------------------

check("gallerySlotParams 生效值优先于请求值", () => {
  const slot = gallerySlotParams(
    { prompt: "cat", seed: 11, size: "1024x1536" },
    { seed: 22, cfg: 5.5, steps: 30, width: 1024, height: 1536 },
  );
  assert.equal(slot.seed, 22);
  assert.equal(slot.cfg, 5.5);
  assert.equal(slot.steps, 30);
  assert.equal(slot.size, "1024×1536");
});

check("gallerySlotParams 无生效值时回退请求参数与 params", () => {
  const slot = gallerySlotParams(
    {
      prompt: "cat",
      seed: 11,
      size: "1024x1536",
      params: { cfg: 6, steps: 28 },
    },
    undefined,
  );
  assert.equal(slot.seed, 11);
  assert.equal(slot.cfg, 6);
  assert.equal(slot.steps, 28);
  assert.equal(slot.size, "1024x1536");
});

check("gallerySlotParams 字符串 seed（超安全整数）原样保留", () => {
  const slot = gallerySlotParams(
    { prompt: "cat" },
    { seed: "9007199254740993" },
  );
  assert.equal(slot.seed, "9007199254740993");
});

// ---------------------------------------------------------------------------
// 7. 两边一致：差异 + 共同 覆盖同一个字段集合
// ---------------------------------------------------------------------------

check("差异项与共同项互斥且覆盖所有已定义字段", () => {
  const common = new Set(galleryCommonParams(slots).map((item) => item.name));
  const varying = new Set(
    galleryVaryingParams(slots)
      .flat()
      .map((item) => item.name),
  );
  for (const name of common) {
    assert.equal(varying.has(name), false);
  }
  assert.equal(common.size + varying.size, 4);
});

console.log(`\n${checks} checks passed`);
