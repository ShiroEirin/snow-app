/**
 * 生图重跑通道（重试 / 变体 / 图集逐格重跑共用）。
 *
 * 走 `window.snow.callMcpTool`，强制 `mode: "sync"`：这张卡片只持有本地重跑
 * 状态、不是可续跑的会话批次，异步模式会让流式预览回调挂在一个无人收尾的
 * 后台任务上。带流式 partial_image 回调，让「生成变体」有实时预览。
 *
 * 沿用原调用的 interactionId，chunk 才能路由回同一张卡片/格子。
 */
import { drawingJson } from "../../../../../shared/drawingJson";
import type { ToolCallInfo } from "../utils/conversationTypes";
import type { ImageGenHistory } from "./imagegenHistory";
import {
  isWorkflowRequest,
  parseImageGenRequest,
  parseImageGenResult,
  type ParsedImageGenResult,
} from "./imagegenUtils";

export type ImageGenVersionMode = "checked" | "latest";

const routeText = (value: unknown): string =>
  typeof value === "string" ? value.trim() : "";

/** 最新版只解除版本约束，不能解除渠道、模型和预设身份约束。 */
export const imageGenRunArgs = (
  argsJson: string,
  history: ImageGenHistory | undefined,
  version: ImageGenVersionMode,
): string => {
  const args = parseImageGenRequest(argsJson);

  const provider = routeText(args.provider);
  if (
    history?.provider === "comfyui" ||
    history?.workflowHash ||
    history?.executionHash ||
    history?.channelId ||
    history?.profileId ||
    history?.profileRevision !== undefined ||
    isWorkflowRequest(args)
  ) {
    // 旧请求只能用显式渠道 ID；协议名和 auto 会随设置变化。名称误命中由后端拒绝。
    const legacyId = /^(auto|comfyui|openai|gemini|novelai)$/i.test(provider)
      ? ""
      : provider;
    const channelId =
      routeText(history?.channelId) ||
      ("workflowChannelId" in args
        ? routeText(args.workflowChannelId)
        : legacyId);
    const model = routeText(history?.model) || routeText(args.model);
    if (!channelId || !model) {
      throw new Error(
        "Cannot verify the original ComfyUI channel and model. Start a new request with an explicit channel ID and model.",
      );
    }
    args.provider = channelId;
    args.workflowChannelId = channelId;
    args.model = model;
    const profileId = routeText(history?.profileId);
    if (profileId) args.workflowProfileId = profileId;
  }
  if (version === "latest") {
    delete args.workflowHash;
    delete args.executionHash;
    delete args.profileRevision;
  } else {
    if (history?.workflowHash) args.workflowHash = history.workflowHash;
    if (history?.executionHash) args.executionHash = history.executionHash;
    if (history?.profileRevision !== undefined)
      args.profileRevision = history.profileRevision;
  }
  return drawingJson({ ...args, mode: "sync" });
};

/** 保存当前图片及其实际请求。重跑失败不能覆盖图片或丢失下次核对依据。 */
export type ImageGenOutput = {
  argsJson: string;
  parsed: Extract<ParsedImageGenResult, { type: "success" }>;
};

export type ImageGenStreamingImage = NonNullable<
  ToolCallInfo["streamingImages"]
>[number];

/**
 * 同步重跑；拒绝时不自动降级到最新版本。
 *
 * `onStreaming` 每次收到新的 partial_image 都会拿到**累计后的完整列表**
 * （按 index 升序、同 index 覆盖），调用方直接替换状态即可，不需要自己合并。
 */
export const runImageGenCall = async (
  target: { name: string; interactionId?: string },
  argsJson: string,
  history: ImageGenHistory | undefined,
  version: ImageGenVersionMode,
  onStreaming?: (images: ImageGenStreamingImage[]) => void,
): Promise<ImageGenOutput> => {
  const request = imageGenRunArgs(argsJson, history, version);

  // 局部累加器：chunk 回调是高频事件，避免每帧都从状态里重新推导
  let accumulated: ImageGenStreamingImage[] = [];

  const result = await window.snow.callMcpTool(
    target.name,
    request,
    undefined, // projectId：生图不依赖会话目录
    undefined, // checkpointIds
    undefined, // checkpointWorkDir
    undefined, // sensitiveAuthorizationToken
    (chunk) => {
      if (chunk.stream !== "imagegen") {
        return;
      }
      try {
        const parsed: unknown = JSON.parse(chunk.data);
        if (
          typeof parsed !== "object" ||
          parsed === null ||
          Array.isArray(parsed)
        ) {
          return;
        }
        const record = parsed as Record<string, unknown>;
        if (
          record.type !== "partial_image" ||
          typeof record.data !== "string" ||
          typeof record.mimeType !== "string" ||
          typeof record.index !== "number"
        ) {
          return;
        }
        const image: ImageGenStreamingImage = {
          index: record.index,
          mimeType: record.mimeType,
          data: record.data,
        };
        const existing = accumulated.findIndex(
          (item) => item.index === image.index,
        );
        accumulated =
          existing >= 0
            ? accumulated.map((item, i) => (i === existing ? image : item))
            : [...accumulated, image].sort((a, b) => a.index - b.index);
        onStreaming?.(accumulated);
      } catch {
        // 忽略无法解析的 chunk：流式预览是增强，不是结果来源
      }
    },
    target.interactionId,
    undefined, // subAgentAllowedTools
  );
  const parsed = parseImageGenResult(result);
  if (parsed.type === "error") throw new Error(parsed.message);
  if (parsed.type !== "success") {
    throw new Error(
      parsed.type === "raw" ? parsed.text.slice(0, 500) : parsed.type,
    );
  }
  return { argsJson: request, parsed };
};
