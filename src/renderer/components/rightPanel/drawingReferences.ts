import type { ImageGenTaskContract } from "../sidebar/imagegenSettings/types";

export const IMAGE_PLACEHOLDER_RE = /\{\{\s*[Ii]mage\s+(\d+)\s*\}\}/g;
type Syntax = "angle" | "none" | "bracket";

export function drawingImageSyntax(
  local: boolean,
  model: string,
  task?: ImageGenTaskContract,
): Syntax {
  if (!local) return "bracket";
  if (task?.profile) return task.profile.imageSyntax ?? "none";
  return /qwen/i.test(model) ? "angle" : "none";
}

/** none 仅传图，不向模型注入伪指令；引用越界仍拒绝。 */
export function resolveImagePlaceholders(
  prompt: string,
  refCount: number,
  syntax: Syntax,
) {
  const unresolved: number[] = [];
  const expanded = prompt.replace(
    IMAGE_PLACEHOLDER_RE,
    (match, rawIndex: string) => {
      const n = Number(rawIndex);
      if (n >= 1 && n <= refCount) {
        if (syntax === "none") return "";
        return syntax === "angle" ? `<image${n}>` : `[Image ${n}]`;
      }
      unresolved.push(n);
      return match;
    },
  );
  return { expanded, unresolved };
}
