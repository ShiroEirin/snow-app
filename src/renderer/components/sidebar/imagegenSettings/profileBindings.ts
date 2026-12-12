import type { ImageGenModelItem, ImageGenTaskOperation } from "./types";
import type {
  Candidate,
  ParamMap,
  ProfileDraft,
  ProfileGraph,
  ProfileRow,
} from "./workflowProfile";

export const roles = [
  "prompt",
  "negative",
  "seed",
  "width",
  "height",
  "steps",
  "cfg",
] as const;
export type Role = (typeof roles)[number];
export const stage = (name: string) => name === "steps" || name === "cfg";
export const needsPrompt = (op?: ImageGenTaskOperation) =>
  op !== "upscale" && op !== "process";
export const leaf = (path: string) => path.slice(path.lastIndexOf(".") + 1);
export const canonical = (path: string) =>
  path
    .trim()
    .replace(/^([^.]+)\.inputs\./i, "$1.")
    .toLowerCase();
export const targets = (value?: string | string[]) =>
  (Array.isArray(value) ? value : [value ?? ""])
    .map((v) => v.trim())
    .filter(Boolean);
export const advancedOnly = (path: string) =>
  /^(sampler|sampler_name|scheduler)$/i.test(leaf(path));
export const specialRole = (path: string) =>
  /^(prompt|negative|negativeprompt|negative_prompt|seed|noise_seed|width|height|image\d*)$/i.test(
    leaf(path),
  );
export function acceptsRole(role: string, c: Candidate) {
  if (
    advancedOnly(c.path) ||
    (role !== "seed" && /^(noise_)?seed$/i.test(leaf(c.path)))
  )
    return false;
  if (role === "prompt" || role === "negative") return c.type === "string";
  return c.type === "integer" || (role === "cfg" && c.type === "number");
}

type Binding = {
  name: string;
  mapsTo: string[];
  workbenchEditable?: boolean;
  agentWritable?: boolean;
  exposed?: boolean;
  exposure?: string;
  role?: string;
};
/** 只从原生契约中读语义；候选仅决定可选路径。 */
export function bindings(raw?: string): Binding[] {
  try {
    const data = JSON.parse(raw || "{}");
    return Array.isArray(data?.inputs)
      ? data.inputs.filter(
          (i: Binding) =>
            typeof i?.name === "string" &&
            Array.isArray(i.mapsTo) &&
            i.mapsTo.every((path) => typeof path === "string"),
        )
      : [];
  } catch {
    return [];
  }
}
export function automaticMap(graph: ProfileGraph): ParamMap {
  return Object.fromEntries(
    bindings(graph.contractJson).map((i) => [i.name, targets(i.mapsTo)]),
  );
}
export function standardRows(
  item: ImageGenModelItem,
  map: ParamMap,
): ProfileRow[] {
  return roles.map((name) => {
    const v = map[name];
    const p = item.taskContract?.profile;
    const value = p?.defaults?.[name];
    return {
      name,
      path: typeof v === "string" ? v : "",
      multiple: Array.isArray(v) ? v : v === "" ? [] : undefined,
      exposure: item.agentControls?.[name]?.exposure ?? "",
      ui: { ...p?.ui[name] },
      value: value === undefined ? "" : String(value),
    };
  });
}
export function rolePaths(row: ProfileRow, automatic: ParamMap) {
  return targets(row.multiple ?? (row.path || automatic[row.name]));
}
export function protectedPaths(...maps: ParamMap[]) {
  const paths = new Set<string>();
  for (const map of maps)
    for (const [name, v] of Object.entries(map)) {
      if (specialRole(name) || advancedOnly(name))
        for (const path of targets(v)) paths.add(canonical(path));
    }
  return paths;
}
export const recommendsAngle = (graph: ProfileGraph) =>
  graph.candidates.some((c) => /^TextEncodeQwen/i.test(c.nodeType));

/** 每次按输出重新计算；手动确认的角色按物理路径复用，不跨分支挪用。 */
export function scopeProfile(
  form: ProfileDraft,
  graph: ProfileGraph,
  map: ParamMap,
): ProfileDraft {
  const images = graph.candidates.filter((c) => c.type === "image");
  const paths = new Set(images.map((c) => c.path));
  const auto = { ...automaticMap(graph), ...map };
  const slots = Object.keys(auto)
    .filter((k) => /^image(?:[2-9]|[1-9]\d+)?$/.test(k))
    .sort((a, b) => Number(a.slice(5) || 1) - Number(b.slice(5) || 1));
  const suggested = slots
    .flatMap((name) => targets(auto[name]))
    .filter((path) => paths.has(path));
  const references = form.references.flatMap((ref, index) => {
    const nodePath = ref.nodePath || suggested[index];
    return nodePath && paths.has(nodePath) ? [{ ...ref, nodePath }] : [];
  });
  for (const nodePath of suggested) {
    if (!references.some((r) => r.nodePath === nodePath))
      references.push({
        nodePath,
        role: references.length ? "reference" : "base",
      });
  }
  const operation = form.autoOperation
    ? images.length
      ? graph.recommendedOperation === "process"
        ? "process"
        : "edit"
      : "t2i"
    : form.operation;
  return { ...form, operation, references };
}

/** 最终复核不能仅凭候选、旧快照或原始控件声明判定主提示词已绑定。 */
export function missingPrompt(
  item: ImageGenModelItem,
  graph: ProfileGraph,
  map: ParamMap,
) {
  if (!needsPrompt(item.taskContract?.operation)) return false;
  const prompt = bindings(graph.contractJson).filter(
    (i) => i.name === "prompt",
  );
  const paths = targets(prompt[0]?.mapsTo);
  return (
    prompt.length !== 1 ||
    (prompt[0].workbenchEditable === false &&
      prompt[0].agentWritable === false) ||
    !paths.length ||
    paths.some(
      (p) =>
        !graph.candidates.some(
          (c) => canonical(c.path) === canonical(p) && acceptsRole("prompt", c),
        ),
    ) ||
    targets(map.prompt).some(
      (p) => !paths.some((target) => canonical(target) === canonical(p)),
    )
  );
}
