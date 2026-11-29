/**
 * 生图重跑通道（重试 / 变体 / 图集逐格重跑共用）。
 *
 * 走 `window.snow.callMcpTool`，强制 `mode: "sync"`：这张卡片只持有本地重跑
 * 状态、不是可续跑的会话批次，异步模式会让流式预览回调挂在一个无人收尾的
 * 后台任务上。带流式 partial_image 回调，让「生成变体」有实时预览。
 *
 * 沿用原调用的 interactionId，chunk 才能路由回同一张卡片/格子。
 */
import type { ToolCallInfo } from "../utils/conversationTypes";

export type ImageGenStreamingImage = NonNullable<
  ToolCallInfo["streamingImages"]
>[number];

/**
 * 执行一次生图调用并返回结果 JSON 文本。
 *
 * `onStreaming` 每次收到新的 partial_image 都会拿到**累计后的完整列表**
 * （按 index 升序、同 index 覆盖），调用方直接替换状态即可，不需要自己合并。
 */
export const runImageGenCall = async (
  target: { name: string; interactionId?: string },
  argsJson: string,
  onStreaming?: (images: ImageGenStreamingImage[]) => void,
): Promise<string> => {
  const args: unknown = JSON.parse(argsJson);
  if (typeof args !== "object" || args === null || Array.isArray(args)) {
    throw new Error("imagegen arguments must be a JSON object");
  }

  // 局部累加器：chunk 回调是高频事件，避免每帧都从状态里重新推导
  let accumulated: ImageGenStreamingImage[] = [];

  return window.snow.callMcpTool(
    target.name,
    JSON.stringify({ ...(args as Record<string, unknown>), mode: "sync" }),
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
};
