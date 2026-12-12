import {
  buildWorkflowParams,
  matchesComfySchema,
  layoutErrorI18nKey,
  resolveRequestSeed,
  workflowRequestAllowedKeys,
} from "./comfyContract.ts";
import type { useI18n } from "../../i18n";
import { drawingText } from "./drawingWorkbenchText.ts";
import type { DrawingWorkflow } from "./useDrawingWorkflow";

/** 从通用生成参数中剥离云端配置。失败时调用方必须丢弃整个请求。 */
export function prepareDrawingRequest(
  args: Record<string, unknown>,
  workflow: DrawingWorkflow,
  seed: string,
  supportsSeed: boolean | undefined,
  { t, locale }: ReturnType<typeof useI18n>,
): string | null {
  const {
    isComfyEntry: workflowDriven,
    selectedEntry,
    comfyControls,
    profile,
    comfySize,
    comfySizeOptions,
    binding,
    executionHash,
    comfyNegative,
    comfyScalarValues,
    comfyLayout,
    comfyLayoutCanvasSize,
  } = workflow;
  // 只认当前草稿的历史约束。契约未就绪时不能降级成无指纹请求。
  delete args.executionHash;
  if (executionHash !== undefined) {
    if (
      !workflowDriven ||
      !workflow.local ||
      !selectedEntry ||
      !profile ||
      !comfyControls ||
      binding.blocked ||
      !executionHash.trim()
    )
      return drawingText(locale, "unavailable");
    args.executionHash = executionHash;
  }
  // 种子：显式填写 → 校验后原值提交（不取整、不降精度）；
  // 旧工作流保留随机种子；预设的默认值只由后端应用。
  const seedDecision = resolveRequestSeed(seed, {
    supportsSeed:
      workflowDriven &&
      !comfyControls &&
      selectedEntry?.item?.agentControls?.seed?.exposure === "locked"
        ? false
        : supportsSeed,
    workflowDriven,
    contractReady: !!comfyControls,
    usePresetDefault: !!profile,
  });
  if (seedDecision.error) {
    return drawingText(locale, "invalidSeed");
  }
  if (seedDecision.seed !== undefined) {
    args.seed = seedDecision.seed;
  }
  // ComfyUI 工作流参数：只提交契约里可写的语义，留空 = 沿用模板（不传）。
  // 先清掉通用分支按 OpenAI 尺寸体系组出来的残留值（持久化的 ratio 等），
  // 否则它们会穿过下面的白名单覆盖模板尺寸。
  if (workflowDriven) {
    delete args.size;
    delete args.negativePrompt;
    delete args.params;
  }
  if (workflowDriven && comfyControls) {
    Object.assign(args, binding.args);
    if (workflow.local && selectedEntry && profile) {
      args.workflowChannelId = selectedEntry.channelId;
      args.workflowProfileId = selectedEntry.item?.id;
    }
    if (comfyControls.sizeWritable && comfySize) {
      // 下拉候选来自配置；但持久化的旧值可能不在新工作流的候选里。提交前
      // 复查成员资格，否则会把一个界面无法表达、执行侧也可能不认的尺寸发出去。
      if (
        comfySizeOptions.length
          ? !comfySizeOptions.includes(comfySize)
          : !profile || !/^[1-9]\d*x[1-9]\d*$/.test(comfySize)
      ) {
        return t("rightPanel.aiDrawing.workflowSizeNotAllowed", {
          defaultValue: "尺寸 {{size}} 不在当前工作流的候选列表里，请重新选择",
          values: { size: comfySize },
        });
      }
      args.size = comfySize;
    }
    if (comfyControls.negativeWritable && comfyNegative.trim() !== "") {
      args.negativePrompt = comfyNegative.trim();
    }
    const dedicated: Record<string, unknown> = {
      prompt: args.prompt,
      seed: args.seed,
      negative: args.negativePrompt,
    };
    if (typeof args.size === "string")
      [dedicated.width, dedicated.height] = args.size.split("x").map(Number);
    for (const [key, value] of Object.entries(dedicated)) {
      if (value === undefined) continue;
      const input = comfyControls.visible.get(key);
      if (!input || !matchesComfySchema(value, input.schema ?? {})) {
        return `${drawingText(locale, "invalid")}: ${key}`;
      }
    }
    // 只遍历当前契约的控件：换工作流后残留在表单里的旧键（不在本次控件列表）
    // 不会被带过去；越界在提交前拦下，边界与执行侧同源（节点 ∩ agentControls）。
    // 布局只在用户明确启用自定义布局时提交（null = 沿用模板）。
    const built = buildWorkflowParams(comfyControls, comfyScalarValues, {
      layout: comfyLayout,
      layoutSize: comfyLayoutCanvasSize,
    });
    if (built.error) {
      return `${drawingText(locale, "invalid")}: ${built.error}`;
    }
    if (built.layoutError) {
      return t(layoutErrorI18nKey(built.layoutError), {
        defaultValue: "布局无效，请检查区块坐标与内容",
        values: {
          index: "index" in built.layoutError ? built.layoutError.index + 1 : 0,
        },
      });
    }
    if (Object.keys(built.params).length > 0) {
      // 语义键（steps / cfg / layout），不是节点号：由后端按 paramMap 落点。
      args.params = built.params;
    }
  }
  // ComfyUI 工作流模式：参数集合由工作流决定，这里用**白名单**收口。
  // 只隐藏控件不够——上一次选中模型残留的 size / quality / thinkingLevel
  // 仍会被组进 args，覆盖模板值或让没有对应输入的工作流直接报错。
  // 白名单本身也是契约未就绪时的硬保险：只剩纯提示词 + 显式 seed + 路由。
  if (workflowDriven) {
    const allowed = new Set(
      workflowRequestAllowedKeys({ contractReady: comfyControls !== null }),
    );
    for (const key of Object.keys(args)) {
      if (!allowed.has(key)) {
        delete args[key];
      }
    }
  }
  return null;
}
