/** 桌面与移动端共用的结果记录。路由和版本只取结果顶层，不从模板推测。 */
export type ImageGenHistory = {
  provider?: "comfyui";
  channelId?: string;
  model?: string;
  workflowHash?: string;
  executionHash?: string;
  profileRevision?: number;
  profileId?: string;
  profileLabel?: string;
  promptIds?: string[];
  artifactCount?: number;
};

const nonEmpty = (value: unknown): value is string =>
  typeof value === "string" && value.trim() !== "";

export const readImageGenHistory = (
  result: Record<string, unknown>,
): ImageGenHistory | undefined => {
  const history: ImageGenHistory = {};
  for (const key of ["workflowHash", "executionHash", "profileId", "profileLabel"] as const) {
    const value = result[key];
    if (nonEmpty(value)) history[key] = value;
  }
  const revision = result.profileRevision;
  if (
    typeof revision === "number" &&
    Number.isSafeInteger(revision) &&
    revision >= 0
  ) {
    history.profileRevision = revision;
  }
  if (Array.isArray(result.promptIds)) {
    const ids = result.promptIds.filter(nonEmpty);
    if (ids.length) history.promptIds = ids;
  }
  if (Array.isArray(result.artifacts))
    history.artifactCount = result.artifacts.length;
  // 旧记录可能只有工作流展示名。它可标识本地结果，但不能充当模型或渠道 ID。
  const effective = result.effectiveParams;
  const local =
    (nonEmpty(result.provider) &&
      result.provider.trim().toLowerCase() === "comfyui") ||
    (typeof effective === "object" &&
      effective !== null &&
      "workflow" in effective &&
      nonEmpty(effective.workflow));
  if (local) history.provider = "comfyui";
  if (
    local ||
    history.workflowHash ||
    history.executionHash ||
    history.profileId ||
    history.profileRevision !== undefined
  ) {
    if (nonEmpty(result.channelId)) history.channelId = result.channelId.trim();
    if (nonEmpty(result.model)) history.model = result.model.trim();
  }
  return Object.keys(history).length ? history : undefined;
};

export const hasImageGenVersion = (history?: ImageGenHistory): boolean =>
  !!history?.workflowHash;

const copy = {
  "zh-CN": {
    profile: "预设",
    id: "预设 ID",
    revision: "版本",
    hash: "工作流指纹",
    prompts: "任务 ID",
    artifacts: "产物数",
    checked: "核对原版本重跑",
    latest: "用最新版本重跑",
    hint: "重跑和变体会核对工作流指纹及已记录的预设版本，不一致则拒绝。核对不保证像素一致。",
    missing: "未记录完整版本，无法核对原工作流。",
    confirm: "移除旧版本和指纹，按原请求路由使用最新工作流重跑？结果可能不同。",
    failed: "重跑失败",
  },
  "zh-TW": {
    profile: "預設",
    id: "預設 ID",
    revision: "版本",
    hash: "工作流指紋",
    prompts: "任務 ID",
    artifacts: "產物數",
    checked: "核對原版本重跑",
    latest: "用最新版本重跑",
    hint: "重跑和變體會核對工作流指紋及已記錄的預設版本，不一致則拒絕。核對不保證像素一致。",
    missing: "未記錄完整版本，無法核對原工作流。",
    confirm: "移除舊版本與指紋，依原請求路由使用最新工作流重跑？結果可能不同。",
    failed: "重跑失敗",
  },
  en: {
    profile: "Preset",
    id: "Preset ID",
    revision: "Revision",
    hash: "Workflow hash",
    prompts: "Prompt IDs",
    artifacts: "Artifacts",
    checked: "Check original version and rerun",
    latest: "Rerun with latest version",
    hint: "Reruns and variants check the workflow hash and any recorded preset revision. A match does not guarantee identical pixels.",
    missing:
      "Incomplete version record. The original workflow cannot be verified.",
    confirm:
      "Remove the old revision and hash and rerun with the latest workflow on the original route? Results may differ.",
    failed: "Rerun failed",
  },
};

export const historyText = (locale: string) =>
  locale === "zh-CN" || locale === "zh-TW" ? copy[locale] : copy.en;

export const historyRows = (
  history: ImageGenHistory,
  locale: string,
): [string, string][] => {
  const text = historyText(locale);
  const rows: [string, string][] = [];
  if (history.profileLabel) rows.push([text.profile, history.profileLabel]);
  if (history.profileId) rows.push([text.id, history.profileId]);
  if (history.profileRevision !== undefined)
    rows.push([text.revision, String(history.profileRevision)]);
  if (history.workflowHash) rows.push([text.hash, history.workflowHash]);
  if (history.promptIds?.length)
    rows.push([text.prompts, history.promptIds.join(", ")]);
  if (history.artifactCount !== undefined)
    rows.push([text.artifacts, String(history.artifactCount)]);
  return rows;
};
