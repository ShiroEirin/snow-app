import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import {
  AlertCircle,
  Ban,
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Clock3,
  Dices,
  Download,
  FileWarning,
  Gauge,
  Image as ImageIcon,
  ImageOff,
  Images,
  Info,
  KeyRound,
  Loader2,
  Maximize2,
  RefreshCw,
  RotateCcw,
  Ruler,
  ServerCrash,
  Settings,
  ShieldAlert,
  Sparkles,
  TextCursorInput,
  Trash2,
  Wand2,
  WifiOff,
  X,
  XCircle,
} from "lucide-react";
import { useI18n } from "../../i18n";
import {
  IMAGE_LIBRARY_CHANGED_EVENT,
  subscribeDrawingReference,
} from "../../utils/drawingReferenceBus";
import { CustomSelect } from "../common/CustomSelect";
import { ModelBrandIcon } from "../common/ModelBrandIcon";
import {
  collectChannelModelEntries,
  openaiFixedSizePresets,
  resolveChannelModelCapabilities,
  supportsSizeTier,
  QUALITY_LEVEL_LABEL_KEYS,
} from "./modelCapabilities";
import {
  buildWorkflowParams,
  classifyCancelCleanup,
  coerceScalarValue,
  coerceSeedValue,
  comfyContractCacheKey,
  deriveComfyWorkbenchControls,
  fetchComfyContract,
  layoutErrorI18nKey,
  resolveRequestSeed,
  scaleLayout,
  workflowRequestAllowedKeys,
  type ComfyContract,
  type ComfyLayout,
  type ComfyScalarControl,
} from "./comfyContract";
import { DrawingPromptExamples } from "./DrawingPromptExamples";
import { DrawingCanvasArea } from "./DrawingCanvasArea";
import { DrawingLayoutEditor } from "./DrawingLayoutEditor";
import { DrawingHistorySection } from "./DrawingHistorySection";
import { DrawingLightbox, type SavableImageItem } from "./DrawingLightbox";
import { DrawingSizeControl } from "./DrawingSizeControl";
import { DrawingRefStrip } from "./DrawingRefStrip";
import {
  LibraryImage,
  proxyForLibraryPath,
  resolveLibraryDataUrl,
  resolveUploadDataUrl,
  IMAGE_EXT_RE,
  inferMimeFromPath,
  libraryProxyCache,
  libraryDataCache,
  uploadDataCache,
} from "./LibraryImage";
import type {
  DrawingGalleryItem,
  DrawingLibraryRecord,
  StreamingImageItem,
} from "./drawingTypes";
import type { ModelCapabilities } from "./modelCapabilities";
import { IMAGE_GEN_SETTING_CODE } from "../sidebar/imagegenSettings/constants";
import {
  OPENAI_SIZE_PRESETS,
  OPENAI_SIZE_TIERS,
  buildGeminiSize,
  getGeminiResolution,
  getGeminiSizePresets,
  matchGeminiSizePreset,
  matchGrokSizePreset,
  matchOpenAISizePreset,
} from "../sidebar/imagegenSettings/constants";
import { readImageGenSettingsJson } from "../sidebar/imagegenSettings/utils";
import type { ImageGenChannelValue } from "../sidebar/imagegenSettings/types";
import { getErrorMessage } from "../mainContent/chatMessages/utils/conversationHelpers";
import {
  classifyImageGenError,
  imageGenErrorTitleKey,
  parseImageGenResult,
  type ClassifiedImageGenError,
  type GeneratedImage,
  type ImageGenErrorKind,
  type ParsedImageGenResult,
} from "../mainContent/chatMessages/toolCalls/imagegenUtils";
import {
  extensionForBlob,
  saveBlobToFile,
  srcToBlob,
} from "../../utils/imageDownload";
import { copyImageToClipboard } from "../../utils/imageClipboard";
import { imageProxyUrl, localImageProxyUrl } from "../../utils/imageProxyUrl";

type DrawingPanelContentProps = {
  /** 当前 tab 是否激活：灯箱键盘快捷键仅在激活 tab 生效。 */
  isActive: boolean;
  /** 打开「图像生成」设置面板（错误卡片中的引导按钮）。 */
  onOpenImageGenSettings?: () => void;
};

type GenerationState =
  | { status: "idle" }
  | { status: "running"; streaming: StreamingImageItem[] }
  | { status: "done"; result: ParsedImageGenResult }
  | { status: "error"; error: ClassifiedImageGenError };

type LightboxState = {
  items: DrawingGalleryItem[];
  index: number;
};

/** 生成 1 到 maxCount 的连续数量列表（默认 1 到 8，上游特殊模型支持 10）。 */
const buildCountOptions = (maxCount = 8): number[] => {
  const cap = Math.max(1, Math.min(10, Math.floor(maxCount)));
  return Array.from({ length: cap }, (_, i) => i + 1);
};

/**
 * 从 "WxH" 分辨率计算最简宽高比（如 1024x1024 → "1:1"、1792x1008 → "16:9"）。
 * 无法解析（非 WxH 格式，如 "auto"）返回空字符串。
 */
const ratioFromResolution = (size: string): string => {
  const match = /^(\d+)\s*[x×]\s*(\d+)$/i.exec(size.trim());
  if (!match) {
    return "";
  }
  const width = Number(match[1]);
  const height = Number(match[2]);
  if (!width || !height) {
    return "";
  }
  const gcd = (a: number, b: number): number => (b === 0 ? a : gcd(b, a % b));
  const divisor = gcd(width, height);
  if (divisor <= 1) {
    return `${width}:${height}`;
  }
  const w = width / divisor;
  const h = height / divisor;
  // 化简后数值过大（如 3840:1080）时保留原始分辨率，避免出现超长比例串。
  return w <= 100 && h <= 100 ? `${w}:${h}` : `${width}:${height}`;
};

/** OpenAI 输出格式选项（空 = 渠道默认）。 */
const OPENAI_FORMAT_OPTIONS = [
  { value: "", labelKey: "rightPanel.aiDrawing.formatDefault" },
  { value: "png", labelKey: "rightPanel.aiDrawing.formatPng" },
  { value: "jpeg", labelKey: "rightPanel.aiDrawing.formatJpeg" },
  { value: "webp", labelKey: "rightPanel.aiDrawing.formatWebp" },
];

/** OpenAI 输出压缩率选项（空 = 渠道默认）。 */
const COMPRESSION_OPTIONS = [
  { value: "", labelKey: "rightPanel.aiDrawing.compressionDefault" },
  { value: "10", labelKey: "rightPanel.aiDrawing.compression10" },
  { value: "50", labelKey: "rightPanel.aiDrawing.compression50" },
  { value: "90", labelKey: "rightPanel.aiDrawing.compression90" },
];

/** OpenAI 背景选项（透明背景仅 gpt-image-1 + png 生效）。 */
const BACKGROUND_OPTIONS = [
  { value: "", labelKey: "rightPanel.aiDrawing.backgroundDefault" },
  { value: "auto", labelKey: "rightPanel.aiDrawing.backgroundAuto" },
  { value: "opaque", labelKey: "rightPanel.aiDrawing.backgroundOpaque" },
  {
    value: "transparent",
    labelKey: "rightPanel.aiDrawing.backgroundTransparent",
  },
];

/** 保真度（图生图/编辑时生效）。 */
const FIDELITY_OPTIONS = [
  { value: "", labelKey: "rightPanel.aiDrawing.fidelityDefault" },
  { value: "auto", labelKey: "rightPanel.aiDrawing.fidelityAuto" },
  { value: "low", labelKey: "rightPanel.aiDrawing.fidelityLow" },
  { value: "high", labelKey: "rightPanel.aiDrawing.fidelityHigh" },
];

/** Gemini 人物生成策略。 */
const PERSON_OPTIONS = [
  { value: "", labelKey: "rightPanel.aiDrawing.personDefault" },
  { value: "dont_allow", labelKey: "rightPanel.aiDrawing.personDontAllow" },
  { value: "allow_all", labelKey: "rightPanel.aiDrawing.personAllowAll" },
  { value: "allow_adult", labelKey: "rightPanel.aiDrawing.personAllowAdult" },
];

const HISTORY_PAGE_SIZE = 20;

/**
 * 参考图数量兜底上限（未识别模型时使用；实际上限按模型能力
 * capabilities.maxReferenceImages 动态适配：gemini 3 系 14 / 2.5 系 3、
 * grok-imagine 3、openai gpt-image 14。与后端 imagegen 工具契约
 * MAX_IMAGES=14 保持一致）。
 */
const MAX_REF_IMAGES = 14;

/** 图片缓存（代理 URL / data URL）LRU 上限，避免长会话内存持续增长。 */
const IMAGE_CACHE_MAX = 300;

/** 工作台参数 + 草稿持久化键（localStorage，版本号便于未来迁移）。 */
const DRAWING_PERSIST_KEY = "snow:drawing-workbench:v1";

// 图像缓存与 LibraryImage 已收敛至 LibraryImage.tsx 集中管理。

/** 展示时间：MM-DD HH:mm。 */
const formatTime = (iso: string): string => {
  try {
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) {
      return iso;
    }
    const pad = (n: number): string => String(n).padStart(2, "0");
    return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(
      date.getHours(),
    )}:${pad(date.getMinutes())}`;
  } catch {
    return iso;
  }
};

/**
 * 错误分类 → 展示图标。同一图标按错误严重程度复用：
 * 红色 = 需要用户操作/服务端拒绝；橙色 = 可自行调整后重试。
 */
const ERROR_KIND_ICONS: Record<
  ImageGenErrorKind,
  React.ComponentType<{
    size?: number;
    strokeWidth?: number;
    className?: string;
  }>
> = {
  timeout: Clock3,
  auth: KeyRound,
  rateLimit: Gauge,
  contentFiltered: ShieldAlert,
  server: ServerCrash,
  network: WifiOff,
  noModel: ImageOff,
  modelNotFound: FileWarning,
  modelUnsupported: Ban,
  missingPrompt: TextCursorInput,
  sizeInvalid: Ruler,
  invalidParams: AlertCircle,
  inputTooLarge: Maximize2,
  fallback: XCircle,
};

/** 需要引导用户去「图像生成设置」的错误类别（配置类问题）。 */
const ERROR_KINDS_OPEN_SETTINGS: ReadonlySet<ImageGenErrorKind> = new Set([
  "auth",
  "noModel",
  "modelNotFound",
]);

/** 错误建议文案 i18n key（本地化提示 + 修复引导）。 */
const errorHintKey = (kind: ImageGenErrorKind): string =>
  `rightPanel.aiDrawing.errorHint.${kind}`;

/**
 * 右侧面板「绘图工作台」：AI 绘图（复用系统现有 imagegen 全链路）。
 *
 * - 生成：复用 imagegen-generate MCP 工具（callMcpTool），渠道/模型/默认参数
 *   来自 设置 → 图像生成（imagegen_settings），无需重复配置
 * - 流式预览：partial_image chunk 实时展示中间结果
 * - 存储：生成结果由 Rust 侧自动落盘图库（image_library 表 + ~/.snowapp/image），
 *   工作台提供完整图库历史（缩略图网格 / 放大 / 删除 / 以图为参考重生成）
 * - 图生图：选择历史图作为参考图，复用 images 参数走编辑/重绘链路
 * - 导出：单张/全部保存（原生保存对话框，回退浏览器下载）
 */
/** 工作台可持久化参数（localStorage 草稿 + 参数；不含渠道/参考图等易失效数据）。 */
type PersistedDrawingParams = {
  prompt: string;
  negativePrompt: string;
  model: string;
  ratio: string;
  tier: string;
  resolution: string;
  quality: string;
  count: number;
  stream: boolean;
  outputFormat: string;
  outputCompression: string;
  background: string;
  inputFidelity: string;
  thinkingLevel: string;
  webSearch: boolean;
  imageSearch: boolean;
  personGeneration: string;
  seed: string;
  showAdvanced: boolean;
};

/** 从 localStorage 读取并净化持久化参数（脏数据/解析失败静默回退空对象）。 */
const readPersistedParams = (): Partial<PersistedDrawingParams> => {
  try {
    const raw = localStorage.getItem(DRAWING_PERSIST_KEY);
    if (!raw) {
      return {};
    }
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (typeof parsed !== "object" || parsed === null) {
      return {};
    }
    const clean: Partial<PersistedDrawingParams> = {};
    const str = (value: unknown): value is string => typeof value === "string";
    if (str(parsed.prompt)) clean.prompt = parsed.prompt;
    if (str(parsed.negativePrompt))
      clean.negativePrompt = parsed.negativePrompt;
    if (str(parsed.model)) clean.model = parsed.model;
    if (str(parsed.ratio)) clean.ratio = parsed.ratio;
    if (str(parsed.tier)) clean.tier = parsed.tier;
    if (str(parsed.resolution)) clean.resolution = parsed.resolution;
    if (str(parsed.quality)) clean.quality = parsed.quality;
    if (
      typeof parsed.count === "number" &&
      Number.isInteger(parsed.count) &&
      parsed.count >= 1 &&
      parsed.count <= 10
    ) {
      clean.count = parsed.count;
    }
    if (typeof parsed.stream === "boolean") clean.stream = parsed.stream;
    if (str(parsed.outputFormat)) clean.outputFormat = parsed.outputFormat;
    if (str(parsed.outputCompression))
      clean.outputCompression = parsed.outputCompression;
    if (str(parsed.background)) clean.background = parsed.background;
    if (str(parsed.inputFidelity)) clean.inputFidelity = parsed.inputFidelity;
    if (str(parsed.thinkingLevel)) clean.thinkingLevel = parsed.thinkingLevel;
    if (typeof parsed.webSearch === "boolean")
      clean.webSearch = parsed.webSearch;
    if (typeof parsed.imageSearch === "boolean")
      clean.imageSearch = parsed.imageSearch;
    if (str(parsed.personGeneration))
      clean.personGeneration = parsed.personGeneration;
    if (str(parsed.seed)) clean.seed = parsed.seed;
    if (typeof parsed.showAdvanced === "boolean")
      clean.showAdvanced = parsed.showAdvanced;
    return clean;
  } catch {
    return {};
  }
};

/** 提示词中的参考图占位符：`{{Image N}}` / `{{image N}}`（大小写不敏感）。 */
const IMAGE_PLACEHOLDER_RE = /\{\{\s*[Ii]mage\s+(\d+)\s*\}\}/g;
const PROMPT_REF_SELECTOR = "[data-ref-token]";
const PROMPT_BLOCK_TAGS = new Set(["DIV", "P"]);

type PromptSelectionOffsets = { start: number; end: number };
type PromptDomBoundary = { node: Node; offset: number };

const readPromptEditor = (root: HTMLElement): string => {
  const serializeContainer = (parent: HTMLElement): string => {
    const units: string[] = [];
    let inline = "";
    let hasInlineNodes = false;
    const flushInline = (): void => {
      if (!hasInlineNodes) return;
      units.push(inline);
      inline = "";
      hasInlineNodes = false;
    };

    for (const node of parent.childNodes) {
      if (node.nodeType === Node.TEXT_NODE) {
        inline += node.textContent ?? "";
        hasInlineNodes = true;
        continue;
      }
      if (!(node instanceof HTMLElement)) continue;
      const token = node.dataset.refToken;
      if (token) {
        inline += token;
        hasInlineNodes = true;
        continue;
      }
      if (node.tagName === "BR") {
        inline += "\n";
        hasInlineNodes = true;
        continue;
      }
      if (!PROMPT_BLOCK_TAGS.has(node.tagName)) {
        inline += serializeContainer(node);
        hasInlineNodes = true;
        continue;
      }

      flushInline();
      const isPlaceholderBreak =
        node.childNodes.length === 1 &&
        node.firstChild instanceof HTMLElement &&
        node.firstChild.tagName === "BR";
      units.push(isPlaceholderBreak ? "" : serializeContainer(node));
    }
    flushInline();

    return units.reduce((result, unit, index) => {
      if (index === 0) return unit;
      const previous = units[index - 1];
      const separator =
        previous.endsWith("\n") || unit.startsWith("\n") ? "" : "\n";
      return result + separator + unit;
    }, "");
  };
  return serializeContainer(root);
};

const getPromptOffsetAt = (
  root: HTMLElement,
  container: Node,
  offset: number,
): number | null => {
  if (container !== root && !root.contains(container)) return null;
  const before = document.createRange();
  before.selectNodeContents(root);
  try {
    before.setEnd(container, offset);
  } catch {
    return null;
  }
  const fragment = document.createElement("div");
  fragment.append(before.cloneContents());
  return readPromptEditor(fragment).length;
};

const getPromptSelectionOffset = (root: HTMLElement): number | null => {
  const selection = window.getSelection();
  if (!selection || selection.rangeCount === 0) return null;
  return getPromptOffsetAt(
    root,
    selection.focusNode ?? root,
    selection.focusOffset,
  );
};

const getPromptSelectionOffsets = (
  root: HTMLElement,
): PromptSelectionOffsets | null => {
  const selection = window.getSelection();
  if (!selection || selection.rangeCount === 0) return null;
  const range = selection.getRangeAt(0);
  const start = getPromptOffsetAt(
    root,
    range.startContainer,
    range.startOffset,
  );
  const end = getPromptOffsetAt(root, range.endContainer, range.endOffset);
  return start === null || end === null ? null : { start, end };
};

const getPromptDomBoundary = (
  root: HTMLElement,
  offset: number,
): PromptDomBoundary => {
  let remaining = Math.max(0, offset);
  const children = Array.from(root.childNodes);
  for (let index = 0; index < children.length; index += 1) {
    const node = children[index];
    const token =
      node instanceof HTMLElement ? node.dataset.refToken : undefined;
    const length = token?.length ?? node.textContent?.length ?? 0;
    if (remaining === 0) return { node: root, offset: index };
    if (remaining <= length) {
      return token
        ? { node: root, offset: index + 1 }
        : { node, offset: remaining };
    }
    remaining -= length;
  }
  return { node: root, offset: children.length };
};

const setPromptSelectionOffsets = (
  root: HTMLElement,
  offsets: PromptSelectionOffsets,
): void => {
  const selection = window.getSelection();
  if (!selection) return;
  const start = getPromptDomBoundary(root, offsets.start);
  const end = getPromptDomBoundary(root, offsets.end);
  const range = document.createRange();
  range.setStart(start.node, start.offset);
  range.setEnd(end.node, end.offset);
  selection.removeAllRanges();
  selection.addRange(range);
};

const setPromptCaretAfter = (node: Node): void => {
  const selection = window.getSelection();
  if (!selection) return;
  const range = document.createRange();
  range.setStartAfter(node);
  range.collapse(true);
  selection.removeAllRanges();
  selection.addRange(range);
};

const setPromptSelectionOffset = (root: HTMLElement, offset: number): void => {
  setPromptSelectionOffsets(root, { start: offset, end: offset });
};

/**
 * 默认反向提示词（自动预填；剥离 SD 权重语法，仅 Gemini Imagen 生效）。
 * 面向写实人物/服装类生成场景的通用负面词。
 */
const DEFAULT_NEGATIVE_PROMPT =
  "五官变形, 五官错位, 网红脸, 过度磨皮, 皮肤失真, 瘦身变形, 身材走形, " +
  "服装款式篡改, 面料变形, 纹理拉伸, AI感, 卡通感, 3D建模感, 低画质";

/**
 * 解析提示词中的 `{{Image N}}` 占位符（变量引用注入参考图）。
 *
 * 语义：`{{Image N}}` 引用上传的第 N 张参考图（1 起，与参考图缩略图编号
 * 角标一致）。替换为 `[Image N]`——OpenAI / Gemini 生图模型通用的图片
 * 引用惯例（prompt 中 "image 1" / "image 2" 指代第 1/2 张输入图）。
 *
 * @param refCount 已上传参考图数量（0..上限，上限按模型能力动态适配）
 * @returns expanded 替换后的提示词；unresolved 越界引用编号列表（N <= 0
 *   或 N > refCount），调用方应拦截生成并提示
 */
const resolveImagePlaceholders = (
  prompt: string,
  refCount: number,
  /**
   * 引用写法：工作流驱动的模型（Qwen-Image 2.1 等）用 `<imageN>`，
   * 通用图片模型用 `[Image N]`。写错写法模型就当普通文字，参考图等于白传。
   */
  syntax: "bracket" | "angle" = "bracket",
): { expanded: string; unresolved: number[] } => {
  const unresolved: number[] = [];
  const expanded = prompt.replace(
    IMAGE_PLACEHOLDER_RE,
    (match, rawIndex: string) => {
      const n = Number(rawIndex);
      if (n >= 1 && n <= refCount) {
        return syntax === "angle" ? `<image${n}>` : `[Image ${n}]`;
      }
      unresolved.push(n);
      return match;
    },
  );
  return { expanded, unresolved };
};

// 流式预览与骨架占位已收敛至 DrawingCanvasArea 组件统一管理。

export function DrawingPanelContent({
  isActive,
  onOpenImageGenSettings,
}: DrawingPanelContentProps): React.JSX.Element {
  const { t } = useI18n();

  // ----------------------------------------------------------------
  // 参数区
  // ----------------------------------------------------------------
  /** 持久化参数（localStorage，首次渲染读取一次；后续经 effect 写入）。 */
  const [persisted] = useState(readPersistedParams);

  const [channels, setChannels] = useState<ImageGenChannelValue[]>([]);
  const [prompt, setPrompt] = useState(persisted.prompt ?? "");
  /** 反向提示词（仅 Gemini Imagen 生效；默认自动填充通用负面词，可编辑/清空）。 */
  const [negativePrompt, setNegativePrompt] = useState(
    persisted.negativePrompt ?? DEFAULT_NEGATIVE_PROMPT,
  );
  /**
   * 当前选中的模型条目键（渠道|模型）：选择即锁定渠道与模型。
   * 优先恢复持久化的旧模型 ID（键格式不匹配时在条目就绪后校验兜底）。
   */
  const [selectedEntryKey, setSelectedEntryKey] = useState(
    persisted.model ?? "",
  );
  /** 模型条目列表（启用渠道的配置模型项；纯本地推导，无网络请求）。 */
  const modelEntries = useMemo(
    () => collectChannelModelEntries(channels),
    [channels],
  );
  /** 当前选中的条目（生成时据此锁定 provider/model 与能力解析）。 */
  const selectedEntry = useMemo(
    () => modelEntries.find((entry) => entry.key === selectedEntryKey),
    [modelEntries, selectedEntryKey],
  );

  /** 模型条目 key → 模型 ID 映射（供品牌图标查询，避免逐项线性查找）。 */
  const modelIdByKey = useMemo(
    () => new Map(modelEntries.map((entry) => [entry.key, entry.id] as const)),
    [modelEntries],
  );
  /** 宽高比（空 = 渠道默认）。 */
  const [ratio, setRatio] = useState(persisted.ratio ?? "");
  /** 档位 1K/2K/4K（空 = 渠道默认）。 */
  const [tier, setTier] = useState(persisted.tier ?? "");
  /** 分辨率（ratio-resolution 体系，如 xAI Grok 的 1k/2k；空 = 渠道默认）。 */
  const [resolution, setResolution] = useState(persisted.resolution ?? "");
  const [quality, setQuality] = useState(persisted.quality ?? "auto");
  const [count, setCount] = useState(persisted.count ?? 1);
  const [stream, setStream] = useState(persisted.stream ?? true);
  // 高级参数（按渠道协议分别生效）
  const [showAdvanced, setShowAdvanced] = useState(
    persisted.showAdvanced ?? false,
  );
  const [outputFormat, setOutputFormat] = useState(
    persisted.outputFormat ?? "",
  );
  const [outputCompression, setOutputCompression] = useState(
    persisted.outputCompression ?? "",
  );
  const [background, setBackground] = useState(persisted.background ?? "");
  const [inputFidelity, setInputFidelity] = useState(
    persisted.inputFidelity ?? "",
  );
  const [thinkingLevel, setThinkingLevel] = useState(
    persisted.thinkingLevel ?? "",
  );
  const [webSearch, setWebSearch] = useState(persisted.webSearch ?? false);
  const [imageSearch, setImageSearch] = useState(
    persisted.imageSearch ?? false,
  );
  const [personGeneration, setPersonGeneration] = useState(
    persisted.personGeneration ?? "",
  );
  const [seed, setSeed] = useState(persisted.seed ?? "");
  /** 图生图参考图列表（上限按模型能力动态适配；图库相对路径 image/... 或本地绝对路径）。 */
  const [refImages, setRefImages] = useState<
    Array<{ path: string; mimeType: string }>
  >([]);
  /** 参考图 ref 镜像（事件/拖拽追加时同步读取，避免闭包过期）。 */
  const refImagesRef = useRef(refImages);
  refImagesRef.current = refImages;

  /** maxRefLimit 的 ref 镜像（appendRefImages 内部读取，避免闭包过期；
   *  实际上限在 capabilities 派生后同步，见下）。 */
  const maxRefLimitRef = useRef(MAX_REF_IMAGES);
  /** 提示词 contenteditable 编辑器 ref。 */
  const promptEditorRef = useRef<HTMLDivElement | null>(null);
  const promptComposingRef = useRef(false);
  const promptRendererRef = useRef<((value: string) => void) | null>(null);
  const promptPresentationRefreshPendingRef = useRef(false);

  // ----------------------------------------------------------------
  // 提示词优化（复用宿主 prompt 优化接口 window.snow.optimizePrompt）
  // ----------------------------------------------------------------
  /** 是否正在优化提示词。 */
  const [optimizing, setOptimizing] = useState(false);
  /** 本次优化的取消控制器（取消按钮 / 卸载时中止，绝不影响普通聊天）。 */
  const optimizeAbortRef = useRef<AbortController | null>(null);
  /** 优化前原文（供「还原」回退，仅在优化成功后设置）。 */
  const [optimizeUndoText, setOptimizeUndoText] = useState<string | null>(null);

  /**
   * 绘图场景专用优化指令：约束模型「只做视觉化改写」，不执行、不回答、
   * 不新增事实，并朝生图提示词应有的要素（主体/风格/构图/光影/镜头/画质）
   * 方向补全，同时保留用户原有的 `{{Image N}}` 参考图占位符。
   */
  const DRAWING_OPTIMIZATION_INSTRUCTIONS = useMemo(
    () =>
      [
        "This draft is an AI image-generation prompt (text-to-image / image-to-image).",
        "Rewrite it into a stronger, more vivid image prompt while keeping the original language, subject, intent and all factual details.",
        "Enrich only along visual dimensions that are missing: subject & action, art style / medium, composition & framing, camera & lens, lighting & mood, color palette, detail & quality keywords, and negative-space hints.",
        "Keep any existing `{{Image N}}` placeholder tokens byte-for-byte, in the same order and positions — they reference user-uploaded reference images.",
        "Do not invent specific people, brands, logos, text content or facts the user never mentioned. Do not answer questions inside the draft.",
        "Output only the rewritten image prompt as a single plain-text paragraph: no headings, no bullet lists, no commentary, no quotes, no code fences.",
      ].join(" "),
    [],
  );

  /**
   * 优化提示词：复用宿主 `window.snow.optimizePrompt`（与「优化提示词」插件
   * 同一底层接口），把结果安全回填到提示词编辑器。绝不自动发送/生成。
   */
  const handleOptimizePrompt = useCallback(async (): Promise<void> => {
    const source = prompt.trim();
    if (!source || optimizing) {
      return;
    }
    const backend = window.snow as typeof window.snow & {
      optimizePrompt?: (
        request: {
          streamId: string;
          draft: string;
          optimizationInstructions?: string;
          includeContext?: boolean;
        },
        onChunk: (delta: string) => void,
      ) => Promise<{ content: string }>;
      abortPromptOptimization?: (streamId: string) => Promise<boolean>;
    };
    if (
      typeof backend.optimizePrompt !== "function" ||
      typeof backend.abortPromptOptimization !== "function"
    ) {
      setImportNotice({
        kind: "error",
        text: t("rightPanel.aiDrawing.optimizeUnavailable"),
      });
      return;
    }
    const controller = new AbortController();
    optimizeAbortRef.current = controller;
    setOptimizing(true);
    const streamId = crypto.randomUUID();
    try {
      // 流式增量仅用于「实时预览」体验，这里静默累积，最终以完整结果回填。
      const result = await backend.optimizePrompt(
        {
          streamId,
          draft: source,
          optimizationInstructions: DRAWING_OPTIMIZATION_INSTRUCTIONS,
          includeContext: false,
        },
        () => undefined,
      );
      if (controller.signal.aborted) {
        return;
      }
      const next =
        typeof result?.content === "string" ? result.content.trim() : "";
      if (!next) {
        setImportNotice({
          kind: "error",
          text: t("rightPanel.aiDrawing.optimizeFailed"),
        });
        return;
      }
      // 安全回填：保留原文供还原；setPrompt 会经 effect 同步到 contenteditable。
      setOptimizeUndoText(source);
      setPrompt(next);
      setImportNotice({
        kind: "ok",
        text: t("rightPanel.aiDrawing.optimizeDone"),
      });
    } catch (error) {
      if (controller.signal.aborted) {
        return;
      }
      const message = getErrorMessage(error);
      setImportNotice({
        kind: "error",
        text:
          message && !message.includes("cancelled")
            ? t("rightPanel.aiDrawing.optimizeFailed")
            : t("rightPanel.aiDrawing.optimizeCancelled"),
      });
    } finally {
      if (optimizeAbortRef.current === controller) {
        optimizeAbortRef.current = null;
      }
      setOptimizing(false);
    }
  }, [prompt, optimizing, DRAWING_OPTIMIZATION_INSTRUCTIONS, t]);

  /** 取消正在进行的优化（仅中止本次优化流，不影响普通聊天）。 */
  const handleCancelOptimize = useCallback((): void => {
    optimizeAbortRef.current?.abort();
    optimizeAbortRef.current = null;
    setOptimizing(false);
  }, []);

  /** 还原优化前的原文。 */
  const handleUndoOptimize = useCallback((): void => {
    if (optimizeUndoText === null) return;
    setPrompt(optimizeUndoText);
    setOptimizeUndoText(null);
    setImportNotice({
      kind: "ok",
      text: t("rightPanel.aiDrawing.optimizeRestored"),
    });
  }, [optimizeUndoText, t]);

  // 组件卸载时中止未完成的优化，避免悬挂流。
  useEffect(() => {
    return () => {
      optimizeAbortRef.current?.abort();
      optimizeAbortRef.current = null;
    };
  }, []);

  /** 追加参考图（去重 + 上限）；返回追加张数与跳过原因。 */
  const appendRefImages = useCallback(
    (
      images: Array<{ path: string; mimeType: string }>,
    ): { added: number; duplicate: boolean; overLimit: boolean } => {
      const current = refImagesRef.current;
      const seen = new Set(current.map((item) => item.path));
      const next = [...current];
      let duplicate = false;
      let overLimit = false;
      for (const image of images) {
        if (seen.has(image.path)) {
          duplicate = true;
          continue;
        }
        if (next.length >= maxRefLimitRef.current) {
          overLimit = true;
          continue;
        }
        seen.add(image.path);
        next.push(image);
      }
      if (next.length !== current.length) {
        setRefImages(next);
      }
      return { added: next.length - current.length, duplicate, overLimit };
    },
    [],
  );

  // 图库面板 / 对话原生生图卡片「设为参考图」事件（含懒加载挂载前的队列兜底）。
  useEffect(
    () =>
      subscribeDrawingReference((ref) => {
        appendRefImages([ref]);
      }),
    [appendRefImages],
  );

  const [gen, setGen] = useState<GenerationState>({ status: "idle" });
  /** 用户已取消当前生成：IPC 完成后丢弃结果（后端无中断通道，仅前端放弃）。 */
  const cancelledRef = useRef(false);
  /**
   * 本次工具执行的 id（来自 `tool_execution` 流）。
   *
   * 后端按任务清理（`/api/jobs/{id}/cancel`）的入口：没有它，绘画台只能「放弃等待」，
   * GPU 会一直跑到结束。
   */
  const toolExecutionIdRef = useRef<string | null>(null);
  /** 已发出取消、等待后端确认（按钮禁用 + 「正在停止…」）。 */
  const [stopping, setStopping] = useState(false);
  /** 取消后的清理结果说明（如实显示四态，不谎称「已取消」）。 */
  const [cancelNote, setCancelNote] = useState<string | null>(null);
  /** 生成代际序号：取消/新生成后旧 IPC 的 chunk 与结果全部作废，防串台。 */
  const genSeqRef = useRef(0);
  /** 流式帧合并缓冲（rAF 每帧 flush 一次，降低高频 chunk 的重渲染开销）。 */
  const pendingFramesRef = useRef<StreamingImageItem[]>([]);
  const rafRef = useRef<number | null>(null);
  /** 本次生成开始时刻（耗时统计）。 */
  const genStartedAtRef = useRef(0);
  /** 最近一次生成耗时（毫秒，结果标题栏展示）。 */
  const [lastDurationMs, setLastDurationMs] = useState(0);

  // 图库历史（存储的生成图片索引）
  const [library, setLibrary] = useState<
    Array<{
      id: string;
      relativePath: string;
      mimeType: string;
      prompt: string;
      createdAt: string;
    }>
  >([]);
  const [visibleCount, setVisibleCount] = useState(HISTORY_PAGE_SIZE);
  /** 图库历史是否折叠（仅标题行；瞬态不持久化）。 */
  const [historyCollapsed, setHistoryCollapsed] = useState(false);
  /** 图库历史搜索词（按提示词过滤）。 */
  const [historyQuery, setHistoryQuery] = useState("");
  /** 待删除确认的图库图片：仅需 id（删除）与 relativePath（缩略图预览）。 */
  const [deleteTarget, setDeleteTarget] = useState<Pick<
    DrawingLibraryRecord,
    "id" | "relativePath"
  > | null>(null);

  const [lightbox, setLightbox] = useState<LightboxState | null>(null);

  // 读取现有生图渠道配置（复用设置面板同一解析逻辑）。
  const loadSettings = useCallback(async (): Promise<void> => {
    try {
      const raw = await window.snow.getSystemSettingValue(
        IMAGE_GEN_SETTING_CODE,
      );
      const settings = readImageGenSettingsJson(raw);
      const usable = settings.channels.filter(
        (channel) => channel.enabled && channel.model.trim() !== "",
      );
      setChannels(usable);
    } catch (error) {
      console.warn("[ai-drawing] load imagegen settings failed", error);
    }
  }, []);

  useEffect(() => {
    void loadSettings();
  }, [loadSettings]);

  /**
   * 模型条目就绪后的校验兜底：
   * - 持久化键失效（渠道/模型已删除）→ **清空选择并要求重新选择**，
   *   绝不回退到第一个条目：用户选的是本地工作流，静默换成别的渠道
   *   （很可能是云端）会让下一次点击跑到完全不同的执行目标上；
   * - 键为旧版纯模型 ID 格式 → 匹配首个同名条目迁移；
   * - 选中条目变化时同步其渠道默认尺寸（仅真正变化时执行）。
   */
  const lastSyncedEntryRef = useRef<string | null>(null);
  useEffect(() => {
    if (modelEntries.length === 0) {
      lastSyncedEntryRef.current = null;
      return;
    }
    const current = selectedEntry?.key;
    if (current && modelEntries.some((entry) => entry.key === current)) {
      if (lastSyncedEntryRef.current !== current) {
        lastSyncedEntryRef.current = current;
      }
      return;
    }
    // 旧版持久化值（纯模型 ID）：迁移到首个同名条目。
    const legacy = selectedEntryKey.trim();
    const migrated =
      legacy !== "" && !legacy.includes("|")
        ? modelEntries.find((entry) => entry.id === legacy)
        : undefined;
    if (migrated) {
      lastSyncedEntryRef.current = migrated.key;
      setSelectedEntryKey(migrated.key);
      return;
    }
    // 已选条目消失（渠道被禁用/删除）且无法迁移：清空选择，让工作台提示
    // 重新选择，而不是悄悄换到别的条目继续提交。
    if (legacy !== "") {
      lastSyncedEntryRef.current = null;
      setSelectedEntryKey("");
    }
  }, [modelEntries, selectedEntry, selectedEntryKey]);

  // ----------------------------------------------------------------
  // 派生参数：当前渠道、组装 size、Gemini 档位候选、模型能力
  // ----------------------------------------------------------------
  /** 选中条目派生：渠道与模型 ID（条目即路由，不再从渠道状态反推）。 */
  const effectiveChannel = selectedEntry
    ? (channels.find((channel) => channel.id === selectedEntry.channelId) ??
      channels[0])
    : channels[0];
  const isGemini: boolean = effectiveChannel?.provider === "gemini";

  /** 当前生效模型 ID（选中条目优先，回退渠道主模型）。 */
  const effectiveModel =
    selectedEntry?.id ?? effectiveChannel?.model.trim() ?? "";

  /** 选中条目的渠道 ID（生成参数 provider；无条目时回退首个可用渠道）。 */
  const activeChannelId = selectedEntry?.channelId ?? channels[0]?.id ?? "";

  /**
   * 当前生效能力：模型项声明 > 渠道级字段回退 > 协议推断兜底
   * （双层解析，与 native effective_capability 同构；决定条件渲染）。
   */
  const baseCapabilities: ModelCapabilities | null = effectiveChannel
    ? resolveChannelModelCapabilities(
        effectiveChannel.provider,
        effectiveModel,
        selectedEntry?.item,
        effectiveChannel,
      )
    : null;

  /**
   * ComfyUI 的入口不能按协议通用能力开放：以**实时契约**为准（与 Agent 调用
   * `comfyui-describe` 同一入口，paramMap / agentControls / taskContract 全部生效）。
   * 不再读设置页的 `paramsSchema` 快照——快照会过期，且模型项普遍没有快照。
   * 契约还没拿到 / 拿不到（ComfyUI 未启动）时为 null，退回保守基线。
   */
  const isComfyEntry = effectiveChannel?.provider === "comfyui";
  /**
   * 缓存键 = 条目 + 端点 + **实际生效**的 workflow / paramMap + 策略指纹。
   * 设置页改了任一项（包括 baseUrl）都要失效，否则继续展示旧契约：界面上的
   * 参数与真正提交的图对不上。键的构造见 `comfyContractCacheKey`。
   */
  const comfyContractKey = useMemo(() => {
    if (!isComfyEntry || !selectedEntry) {
      return "";
    }
    const item = selectedEntry.item;
    return comfyContractCacheKey({
      entryKey: selectedEntry.key,
      baseUrl: effectiveChannel?.baseUrl,
      itemWorkflow: item?.workflow,
      channelWorkflow: effectiveChannel?.workflow,
      itemParamMap: item?.paramMap,
      channelParamMap: effectiveChannel?.paramMap,
      agentControls: item?.agentControls,
      taskContract: item?.taskContract,
    });
  }, [isComfyEntry, selectedEntry, effectiveChannel]);
  const [comfyContractState, setComfyContractState] = useState<{
    key: string;
    contract: ComfyContract | null;
    loading: boolean;
  }>({ key: "", contract: null, loading: false });
  /** 每个 (渠道, 模型) 的契约在本次会话内缓存；改了设置可点「刷新」重读。 */
  const comfyContractCacheRef = useRef(new Map<string, ComfyContract | null>());
  const [comfyContractNonce, setComfyContractNonce] = useState(0);
  useEffect(() => {
    if (!comfyContractKey || !selectedEntry) {
      return;
    }
    const cached = comfyContractCacheRef.current.get(comfyContractKey);
    if (cached !== undefined) {
      setComfyContractState({
        key: comfyContractKey,
        contract: cached,
        loading: false,
      });
      return;
    }
    let disposed = false;
    setComfyContractState({
      key: comfyContractKey,
      contract: null,
      loading: true,
    });
    void fetchComfyContract(selectedEntry.channelId, selectedEntry.id).then(
      (contract) => {
        // 过期请求（已切到另一个条目/工作流）不能写缓存：否则下次切回来会
        // 命中一份属于旧键的结果。失败同样不缓存（ComfyUI 稍后启动可重读）。
        if (!disposed) {
          if (contract) {
            comfyContractCacheRef.current.set(comfyContractKey, contract);
          }
          setComfyContractState({
            key: comfyContractKey,
            contract,
            loading: false,
          });
        }
      },
    );
    return () => {
      disposed = true;
    };
  }, [comfyContractKey, selectedEntry, comfyContractNonce]);

  const refreshComfyContract = useCallback(() => {
    comfyContractCacheRef.current.delete(comfyContractKey);
    setComfyContractNonce((value) => value + 1);
  }, [comfyContractKey]);

  /** 当前条目的契约翻译结果（只认属于当前条目的契约，避免切换瞬间串台）。 */
  const comfyControls = useMemo(() => {
    if (
      !comfyContractKey ||
      comfyContractState.key !== comfyContractKey ||
      !comfyContractState.contract
    ) {
      return null;
    }
    return deriveComfyWorkbenchControls(comfyContractState.contract);
  }, [comfyContractKey, comfyContractState]);
  const comfyContractLoading =
    !!comfyContractKey &&
    (comfyContractState.key !== comfyContractKey || comfyContractState.loading);

  const capabilities: ModelCapabilities | null = baseCapabilities
    ? comfyControls
      ? { ...baseCapabilities, ...comfyControls.capabilities }
      : baseCapabilities
    : null;

  // ---- ComfyUI 工作流参数（按条目隔离：换工作流就清空，不把上一张图的值带过去） ----
  /** 尺寸（"" = 模型默认尺寸）。 */
  const [comfySize, setComfySize] = useState("");
  /** 负向词（"" = 沿用工作流模板）。 */
  const [comfyNegative, setComfyNegative] = useState("");
  /** 其余标量（steps / cfg …）：语义名 → 输入文本（"" = 沿用模板）。 */
  const [comfyScalarValues, setComfyScalarValues] = useState<
    Record<string, string>
  >({});
  useEffect(() => {
    setComfySize("");
    setComfyNegative("");
    setComfyScalarValues({});
  }, [comfyContractKey]);

  /**
   * 自定义布局（结构化布局控件）：`null` = 使用工作流模板布局，**不提交** layout。
   *
   * 这条与 API 语义一致：省略 layout 就是沿用模板；界面的默认值绝不冒充用户意图。
   */
  const [comfyLayout, setComfyLayout] = useState<ComfyLayout | null>(null);
  const [layoutEditorOpen, setLayoutEditorOpen] = useState(false);
  useEffect(() => {
    setComfyLayout(null);
    setLayoutEditorOpen(false);
  }, [comfyContractKey]);

  /**
   * 布局画布的逻辑尺寸：必须与**实际提交的 size** 一致，后端会按它同步布局板。
   * 顺序：用户选的尺寸 → 模型项默认 → 渠道默认 → 契约里的模板宽高。
   */
  const comfyLayoutCanvasSize = useMemo<{
    width: number;
    height: number;
  }>(() => {
    const parse = (value?: string | null) => {
      const match = /^(\d+)x(\d+)$/.exec((value ?? "").trim().toLowerCase());
      return match
        ? { width: Number(match[1]), height: Number(match[2]) }
        : null;
    };
    const contractInputs = comfyContractState.contract?.inputs ?? [];
    const templateWidth = contractInputs.find(
      (input) => input.name === "width",
    )?.example;
    const templateHeight = contractInputs.find(
      (input) => input.name === "height",
    )?.example;
    return (
      parse(comfySize) ??
      parse(selectedEntry?.item?.defaultSize) ??
      parse(effectiveChannel?.defaultSize) ??
      (typeof templateWidth === "number" && typeof templateHeight === "number"
        ? { width: templateWidth, height: templateHeight }
        : null) ?? { width: 1536, height: 1024 }
    );
  }, [comfySize, selectedEntry, effectiveChannel, comfyContractState.contract]);

  /**
   * 尺寸变了就**等比缩放**所有框。
   *
   * 后端 `sync_layout_size` 只改 `layout.width/height`，不缩放 box；不在这里
   * 缩放，改尺寸后越界检查会直接拒绝提交（用户完全不知道发生了什么）。
   */
  const layoutCanvasRef = useRef(comfyLayoutCanvasSize);
  useEffect(() => {
    const previous = layoutCanvasRef.current;
    if (
      previous.width === comfyLayoutCanvasSize.width &&
      previous.height === comfyLayoutCanvasSize.height
    ) {
      return;
    }
    layoutCanvasRef.current = comfyLayoutCanvasSize;
    setComfyLayout((current) =>
      current ? scaleLayout(current, previous, comfyLayoutCanvasSize) : current,
    );
  }, [comfyLayoutCanvasSize]);

  /** 尺寸候选：模型项声明的分辨率（与 Agent 工具摘要同一份配置）。 */
  const comfySizeOptions = useMemo(() => {
    const raw =
      selectedEntry?.item?.supportedResolutions?.trim() ||
      effectiveChannel?.supportedResolutions?.trim() ||
      "";
    return [
      ...new Set(
        raw
          .split(/[\s,;|]+/)
          .map((token) => token.trim().toLowerCase())
          .filter((token) => /^\d+x\d+$/.test(token)),
      ),
    ];
  }, [selectedEntry, effectiveChannel]);

  const comfyBasicScalars = useMemo(
    () =>
      (comfyControls?.scalars ?? []).filter(
        (control) => control.exposure === "basic",
      ),
    [comfyControls],
  );
  const comfyAdvancedScalars = useMemo(
    () =>
      (comfyControls?.scalars ?? []).filter(
        (control) => control.exposure === "advanced",
      ),
    [comfyControls],
  );

  /**
   * 显式种子的即时校验：非整数 / 超安全整数当场提示，但**保留输入原值**供
   * 查看和复制 —— 绝不悄悄改成另一个数再提交（那会让「固定此种子」变成谎言）。
   */
  const seedInputError = useMemo(() => {
    if (seed.trim() === "" || capabilities?.supportsSeed === false) {
      return null;
    }
    return coerceSeedValue(seed).error ?? null;
  }, [seed, capabilities?.supportsSeed]);

  /**
   * 渲染一个契约标量控件：占位符 = 模板当前值（留空即沿用），
   * 悬浮提示 = 契约描述 + 推荐值 + 允许范围（与执行侧同一组边界）。
   */
  const renderComfyScalar = (control: ComfyScalarControl) => {
    const value = comfyScalarValues[control.name] ?? "";
    const setValue = (next: string) =>
      setComfyScalarValues((prev) => ({ ...prev, [control.name]: next }));
    const range =
      control.min !== undefined || control.max !== undefined
        ? `${control.min ?? "…"} ~ ${control.max ?? "…"}`
        : "";
    const title = [
      control.description,
      control.recommended
        ? t("rightPanel.aiDrawing.workflowRecommended", {
            defaultValue: "推荐：{{value}}",
            values: { value: control.recommended },
          })
        : "",
      range
        ? t("rightPanel.aiDrawing.workflowRange", {
            defaultValue: "允许范围：{{range}}",
            values: { range },
          })
        : "",
    ]
      .filter(Boolean)
      .join("\n");
    const templateHint = control.templateValue
      ? t("rightPanel.aiDrawing.workflowTemplateValue", {
          defaultValue: "模板 {{value}}",
          values: { value: control.templateValue },
        })
      : t("rightPanel.aiDrawing.workflowTemplateDefault", {
          defaultValue: "沿用模板",
        });
    return (
      <label className="ai-drawing-param" key={control.name} title={title}>
        <span className="ai-drawing-param-label">{control.name}</span>
        {control.kind === "enum" ? (
          <CustomSelect
            value={value}
            options={[
              { value: "", label: templateHint },
              ...(control.options ?? []).map((option) => ({
                value: option,
                label: option,
              })),
            ]}
            onChange={setValue}
            portal
          />
        ) : (
          <input
            type="number"
            className="ai-drawing-seed-input"
            value={value}
            min={control.min}
            max={control.max}
            step={control.step}
            placeholder={templateHint}
            onChange={(event) => setValue(event.target.value)}
          />
        )}
      </label>
    );
  };

  /** 参考图数量上限（按当前模型能力；未识别模型兜底 MAX_REF_IMAGES）。 */
  const maxRefLimit = capabilities?.maxReferenceImages ?? MAX_REF_IMAGES;
  maxRefLimitRef.current = maxRefLimit;

  // 三位一体尺寸控件（比例 × 尺寸 × 质量）已收敛至 DrawingSizeControl 组件。

  /** 当前模型是否支持「档位」（1K/2K/4K；OpenAI 仅 gpt-image-2 系，Gemini 全系）。 */
  const showTier = effectiveChannel
    ? supportsSizeTier(effectiveChannel.provider, effectiveModel)
    : false;

  /** 无档位 OpenAI 模型的固定尺寸预设（dall-e-3 / gpt-image-1 等）。 */
  const fixedSizePresets = useMemo(() => {
    if (
      !effectiveChannel ||
      effectiveChannel.provider === "gemini" ||
      showTier
    ) {
      return [];
    }
    return openaiFixedSizePresets(effectiveModel);
  }, [effectiveChannel, showTier, effectiveModel]);

  /** 当前模型的质量选项（按能力裁剪；空数组 = 隐藏质量控件）。 */
  const qualityOptions = useMemo(
    () => capabilities?.qualityOptions ?? [],
    [capabilities],
  );

  /** 组装后的 size 参数（"" = 渠道默认；ratio-resolution 体系不组装，见 handleGenerate）。 */
  const effectiveSize = useMemo((): string => {
    if (!effectiveChannel) {
      return "";
    }
    if (effectiveChannel.provider === "gemini") {
      return buildGeminiSize(ratio, tier);
    }
    if (capabilities?.sizeSystem === "ratio-resolution") {
      return "";
    }
    if (showTier && ratio && tier) {
      const presets = OPENAI_SIZE_PRESETS[ratio];
      if (presets && (OPENAI_SIZE_TIERS as readonly string[]).includes(tier)) {
        return presets[tier as keyof typeof presets];
      }
      return "";
    }
    // 无档位模型：宽高比 → 固定分辨率
    if (!showTier && ratio) {
      const preset = openaiFixedSizePresets(effectiveModel).find(
        (item) => item.ratio === ratio,
      );
      if (preset) {
        return preset.size;
      }
    }
    return "";
  }, [effectiveChannel, ratio, tier, showTier, effectiveModel, capabilities]);

  /** 当前配置模型的默认尺寸（模型项配置优先，渠道级回退）。 */
  const channelDefaultSize =
    selectedEntry?.item?.defaultSize?.trim() ||
    effectiveChannel?.defaultSize?.trim() ||
    "";

  /** 当前配置模型的默认质量（模型项配置优先，渠道级回退）。 */
  const channelDefaultQuality =
    selectedEntry?.item?.defaultQuality?.trim() ||
    effectiveChannel?.defaultQuality?.trim() ||
    "";

  /** 宽高比下拉「默认」选项的展示文本：优先显示渠道默认解析出的比例，否则显示默认尺寸原文。 */
  const defaultRatioLabel = useMemo((): string => {
    if (!effectiveChannel || !channelDefaultSize) {
      return "";
    }
    if (effectiveChannel.provider === "gemini") {
      return matchGeminiSizePreset(channelDefaultSize).ratio;
    }
    if (capabilities?.sizeSystem === "ratio-resolution") {
      return matchGrokSizePreset(channelDefaultSize).ratio;
    }
    return (
      matchOpenAISizePreset(channelDefaultSize)?.ratio ??
      ratioFromResolution(channelDefaultSize)
    );
  }, [effectiveChannel, channelDefaultSize, capabilities]);

  /** 尺寸/分辨率下拉「默认」选项的展示文本：优先显示渠道默认解析出的具体值，否则显示默认尺寸原文。 */
  const defaultTierLabel = useMemo((): string => {
    if (!effectiveChannel || !channelDefaultSize) {
      return "";
    }
    if (effectiveChannel.provider === "gemini") {
      const preset = matchGeminiSizePreset(channelDefaultSize);
      return preset.imageSize || preset.ratio || "";
    }
    if (capabilities?.sizeSystem === "ratio-resolution") {
      const preset = matchGrokSizePreset(channelDefaultSize);
      return preset.resolution || preset.ratio || "";
    }
    const preset = matchOpenAISizePreset(channelDefaultSize);
    if (preset) {
      return OPENAI_SIZE_PRESETS[preset.ratio]?.[preset.tier] ?? preset.tier;
    }
    return channelDefaultSize;
  }, [effectiveChannel, channelDefaultSize, capabilities]);

  /** Gemini 档位候选（按模型能力过滤）。 */
  const geminiTierOptions = useMemo(() => {
    if (!effectiveChannel || effectiveChannel.provider !== "gemini") {
      return [];
    }
    return getGeminiSizePresets(effectiveModel || effectiveChannel.model);
  }, [effectiveChannel, effectiveModel]);

  /** 三位一体控件：比例候选（配置优先；空 = 不显示比例选择）。 */
  const sizeRatioOptions = useMemo((): string[] => {
    if (!capabilities) {
      return [];
    }
    // 配置驱动：若模型配置了有效比例集合，严格以配置为准
    if (capabilities.ratios && capabilities.ratios.length > 0) {
      return capabilities.ratios;
    }
    if (
      capabilities.sizeSystem === "ratio-resolution" ||
      capabilities.sizeSystem === "gemini-tier"
    ) {
      return capabilities.ratios;
    }
    // 未声明比例时按体系基线开放
    return showTier
      ? Object.keys(OPENAI_SIZE_PRESETS)
      : fixedSizePresets.map((preset) => preset.ratio);
  }, [capabilities, showTier, fixedSizePresets]);

  /** 三位一体控件：尺寸候选（配置优先；空 = 隐藏尺寸行，比例定尺寸）。 */
  const sizeTierOptions = useMemo((): string[] => {
    if (!capabilities) {
      return [];
    }
    // 配置驱动：若模型配置了有效分辨率/档位集合，严格以配置为准
    if (capabilities.resolutions && capabilities.resolutions.length > 0) {
      return [...capabilities.resolutions];
    }
    if (capabilities.sizeSystem === "gemini-tier") {
      return geminiTierOptions;
    }
    if (capabilities.sizeSystem === "ratio-resolution") {
      return [...capabilities.resolutions];
    }
    return showTier ? [...OPENAI_SIZE_TIERS] : [];
  }, [capabilities, geminiTierOptions, showTier]);

  /** 当前生效的尺寸值（gemini/openai 档位 → tier；ratio-resolution → resolution）。 */
  const activeSize =
    capabilities?.sizeSystem === "ratio-resolution" ? resolution : tier;

  /** 尺寸候选副文本（实际分辨率，仅展示；无对应值返回空）。 */
  const sizeTierHint = useCallback(
    (value: string): string => {
      if (!capabilities || value === "") {
        return "";
      }
      if (capabilities.sizeSystem === "gemini-tier") {
        return ratio ? getGeminiResolution(effectiveModel, ratio, value) : "";
      }
      if (capabilities.sizeSystem === "ratio-resolution") {
        return ""; // grok 的 1k/2k 即档位名，无分辨率副文本
      }
      if (ratio && OPENAI_SIZE_PRESETS[ratio]) {
        return OPENAI_SIZE_PRESETS[ratio][value as "1K" | "2K" | "4K"] ?? "";
      }
      return "";
    },
    [capabilities, ratio, effectiveModel],
  );

  /** 尺寸候选选中判定（含「默认」空值）。 */
  const isSizeActive = useCallback(
    (value: string): boolean =>
      value === "" ? activeSize === "" : activeSize === value,
    [activeSize],
  );

  /** 尺寸候选选择（按体系写入 tier 或 resolution）。 */
  const handleSizeSelect = useCallback(
    (value: string): void => {
      if (capabilities?.sizeSystem === "ratio-resolution") {
        setResolution(value);
      } else {
        setTier(value);
      }
    },
    [capabilities],
  );

  /** 三位一体控件按钮摘要：比例 · 尺寸 · 质量（各维度按能力裁剪）。 */
  const sizeSummary = useMemo((): string => {
    const parts: string[] = [];
    const ratioText = ratio || defaultRatioLabel || "";
    if (ratioText) {
      parts.push(ratioText);
    }
    let sizeText = "";
    if (capabilities?.sizeSystem === "ratio-resolution") {
      sizeText = resolution || defaultTierLabel || "";
    } else if (capabilities?.sizeSystem === "gemini-tier" || showTier) {
      sizeText = tier || defaultTierLabel || "";
    } else if (ratio) {
      // 无档位模型：比例已决定固定分辨率
      sizeText =
        fixedSizePresets.find((preset) => preset.ratio === ratio)?.size ?? "";
    }
    if (sizeText) {
      parts.push(sizeText);
    }
    if (qualityOptions.length > 0) {
      const option = qualityOptions.find((item) => item.value === quality);
      let qualityText = "";
      if (option) {
        qualityText = t(option.labelKey) || option.value;
      } else if (quality && quality !== "auto") {
        qualityText =
          t(QUALITY_LEVEL_LABEL_KEYS[quality.toLowerCase()] || "") || quality;
      } else {
        qualityText = t("rightPanel.aiDrawing.qualityDefault");
      }
      if (qualityText) {
        parts.push(qualityText);
      }
    }
    return parts.length > 0
      ? parts.join(" · ")
      : t("rightPanel.aiDrawing.sizeDefault");
  }, [
    ratio,
    defaultRatioLabel,
    resolution,
    tier,
    defaultTierLabel,
    capabilities,
    showTier,
    fixedSizePresets,
    qualityOptions,
    quality,
    t,
  ]);

  /** 数量选项动态连续生成（1 到 maxCount，不硬编码，默认 1..8 完整可选）。 */
  const countOptions = useMemo(
    () => buildCountOptions(capabilities?.maxCount ?? 8),
    [capabilities],
  );

  /** 随机抽取数量（在 1 到当前模型允许的最大数量之间随机，默认 1..8）。 */
  const randomizeCount = useCallback(() => {
    const max =
      capabilities?.supportsMultiCount === false
        ? 1
        : Math.min(capabilities?.maxCount ?? 8, 8);
    if (max <= 1) {
      setCount(1);
      return;
    }
    const picked = Math.floor(Math.random() * max) + 1;
    setCount(picked);
  }, [capabilities]);

  /** 模型能力联动：不支持的选项自动回退（数量/透明背景/档位/搜索）。 */
  useEffect(() => {
    if (!capabilities) {
      return;
    }
    if (count > capabilities.maxCount) {
      setCount(capabilities.maxCount);
    }
    if (!capabilities.supportsMultiCount && count > 1) {
      setCount(1);
    }
    if (!capabilities.supportsTransparent && background === "transparent") {
      setBackground("");
    }
    if (!capabilities.supportsWebSearch && webSearch) {
      setWebSearch(false);
    }
    if (!capabilities.supportsImageSearch && imageSearch) {
      setImageSearch(false);
    }
  }, [capabilities, count, background, webSearch, imageSearch]);

  /** 质量选项联动：切换配置模型时，优先激活该模型在配置中指定的 defaultQuality！ */
  useEffect(() => {
    const options = qualityOptions;
    if (options.length === 0) {
      return;
    }
    // 优先匹配当前模型在配置中声明的默认画质
    if (channelDefaultQuality) {
      const matched = options.find(
        (option) =>
          option.value.toLowerCase() === channelDefaultQuality.toLowerCase(),
      );
      if (matched) {
        setQuality(matched.value);
        return;
      }
    }
    if (options.some((option) => option.value === quality)) {
      return;
    }
    const fallback =
      options.find((option) => option.value === "auto")?.value ??
      options.find((option) => option.value === "")?.value ??
      options[0]?.value ??
      "auto";
    setQuality(fallback);
  }, [qualityOptions, selectedEntryKey, channelDefaultQuality]);

  /** 尺寸联动：切换配置模型时，自动解析并激活该模型配置的 defaultSize！ */
  useEffect(() => {
    if (!channelDefaultSize) {
      return;
    }
    if (effectiveChannel?.provider === "gemini") {
      const preset = matchGeminiSizePreset(channelDefaultSize);
      if (preset.ratio) setRatio(preset.ratio);
      if (preset.imageSize) setTier(preset.imageSize);
    } else if (capabilities?.sizeSystem === "ratio-resolution") {
      const preset = matchGrokSizePreset(channelDefaultSize);
      if (preset.ratio) setRatio(preset.ratio);
      if (preset.resolution) setResolution(preset.resolution);
    } else {
      const preset = matchOpenAISizePreset(channelDefaultSize);
      if (preset) {
        if (preset.ratio) setRatio(preset.ratio);
        if (preset.tier) setTier(preset.tier);
      }
    }
  }, [
    selectedEntryKey,
    channelDefaultSize,
    effectiveChannel?.provider,
    capabilities?.sizeSystem,
  ]);

  useEffect(() => {
    if (isGemini && tier && geminiTierOptions.length > 0) {
      if (!geminiTierOptions.includes(tier)) {
        setTier("");
      }
    }
  }, [isGemini, tier, geminiTierOptions]);

  /**
   * 模型条目选择：写入复合键（渠道|模型）。条目即路由——
   * 生成参数的 provider/model 与能力解析均由该条目派生，无需额外切换。
   */
  const handleModelChange = useCallback((value: string) => {
    setSelectedEntryKey(value);
  }, []);

  // ----------------------------------------------------------------
  // 生成（复用 imagegen-generate MCP 工具 + 流式 partial_image 预览）
  // ----------------------------------------------------------------
  const isGenerating = gen.status === "running";

  /** 流式预览是否实际可用：数量>1 或存在参考图（图生图）时后端不支持（镜像其约束）。 */
  const streamDisabled =
    count > 1 ||
    (refImages.length > 0 && capabilities?.supportsReference !== false);
  const effectiveStream = streamDisabled ? false : stream;

  /**
   * 取消后的清理文案（四态）。
   *
   * 后端只做「尽力清理」：排队中能删、运行中要引擎支持定向取消、老引擎只能
   * 如实说「仍在运行」。这三种都不是「已取消」，界面不能一概而论。
   *
   * 定义在 `handleGenerate` **之前**：deps 数组在渲染期求值，放在后面会命中
   * TDZ（const 尚未初始化）。
   */
  const describeCancelCleanup = useCallback(
    (message: string): string => {
      const outcome = classifyCancelCleanup(message);
      return outcome === "unknown"
        ? `${t("rightPanel.aiDrawing.cancelOutcome.unknown")} ${message}`.slice(
            0,
            300,
          )
        : t(`rightPanel.aiDrawing.cancelOutcome.${outcome}`);
    },
    [t],
  );

  const handleGenerate = useCallback(async (): Promise<void> => {
    const rawText = prompt.trim();
    if (!rawText || isGenerating) {
      return;
    }
    // 变量引用注入：提示词中 `{{Image N}}` → 工作流模式 `<imageN>`（Qwen 系列
    // 的参考图写法）/ 其它模型 `[Image N]`，对应第 N 张参考图；越界/无参考图
    // 引用则拦截并提示（不静默丢弃）。
    const { expanded, unresolved } = resolveImagePlaceholders(
      rawText,
      refImages.length,
      capabilities?.workflowDriven === true ? "angle" : "bracket",
    );
    if (unresolved.length > 0) {
      setImportNotice({
        kind: "error",
        text: t("rightPanel.aiDrawing.refPlaceholderOutOfRange", {
          values: {
            refs: unresolved.map((n) => `{{Image ${n}}}`).join("、"),
            count: refImages.length,
          },
        }),
      });
      return;
    }
    const text = expanded;
    const workflowDriven = capabilities?.workflowDriven === true;
    // 有条目但没选中：说明之前选的目标已失效（渠道被禁用/删除）。
    // 此时绝不能靠 effectiveChannel 的 channels[0] 兜底提交——那可能换成
    // 云端渠道；要求用户显式重新选择。
    if (modelEntries.length > 0 && !selectedEntry) {
      setImportNotice({
        kind: "error",
        text: t("rightPanel.aiDrawing.entryReselect", {
          defaultValue: "之前选择的模型已不可用，请重新选择后再生成",
        }),
      });
      return;
    }
    // 契约未就绪（读取中 / 读不到）：只允许纯提示词请求。参考图是否真有槽位、
    // 尺寸与参数覆盖能否落进图都未确认，靠基线能力猜着发等于偷偷改工作流。
    if (workflowDriven && !comfyControls && refImages.length > 0) {
      setImportNotice({
        kind: "error",
        text: t("rightPanel.aiDrawing.workflowContractRefBlocked", {
          defaultValue:
            "工作流参数还没读到，暂时只能提交纯提示词；请移除参考图后重试，或点参数区的刷新按钮重新读取",
        }),
      });
      return;
    }
    // 工作流模式的参考图上限由工作流决定（当前按 1 张保守处理）：超限时
    // 明确提示，不能静默丢掉多余的图让用户以为它们生效了。
    if (workflowDriven) {
      const limit = capabilities?.maxReferenceImages ?? MAX_REF_IMAGES;
      // limit=0 表示工作流根本没有参考图输入：交给下面「不支持参考图」的
      // 分支给出准确文案，而不是提示「最多支持 0 张」。
      if (limit > 0 && refImages.length > limit) {
        setImportNotice({
          kind: "error",
          text: t("rightPanel.aiDrawing.refLimitExceeded", {
            defaultValue: "该工作流最多支持 {{count}} 张参考图",
            values: { count: limit },
          }),
        });
        return;
      }
    }
    const args: Record<string, unknown> = {
      prompt: text,
      // 流式：模型不支持（如 xAI Grok）或场景不支持（多图/图生图）时强制关闭
      stream: capabilities?.supportsStream === false ? false : effectiveStream,
    };
    if (activeChannelId) {
      args.provider = activeChannelId;
    }
    if (effectiveModel.trim()) {
      args.model = effectiveModel.trim();
    }
    // ratio-resolution 体系（xAI Grok）：尺寸 = aspect_ratio + resolution，
    // 不走 OpenAI 的 size 参数。
    if (capabilities?.sizeSystem === "ratio-resolution") {
      if (ratio) {
        args.aspectRatio = ratio;
      }
      if (resolution) {
        args.resolution = resolution;
      }
    } else if (effectiveSize) {
      args.size = effectiveSize;
    }
    if (quality && quality !== "auto") {
      args.quality = quality;
    }
    if (count > 1) {
      args.n = count;
    }
    // 高级参数（OpenAI 系）：按模型能力逐项裁剪
    if (capabilities?.supportsOutputFormat !== false && outputFormat) {
      args.outputFormat = outputFormat;
    }
    if (capabilities?.supportsCompression !== false && outputCompression) {
      args.outputCompression = Number(outputCompression);
    }
    if (capabilities?.supportsBackground !== false && background) {
      args.background = background;
    }
    if (capabilities?.supportsFidelity !== false && inputFidelity) {
      args.inputFidelity = inputFidelity;
    }
    // 高级参数（Gemini 系）
    if (thinkingLevel) {
      args.thinkingLevel = thinkingLevel;
    }
    if (webSearch) {
      args.webSearch = true;
    }
    if (imageSearch) {
      args.imageSearch = true;
    }
    if (personGeneration) {
      args.personGeneration = personGeneration;
    }
    // 反向提示词：仅 Gemini Imagen（supportsNegativePrompt）生效，
    // 由后端写入 generationConfig.negativePrompt；其他模型忽略不发送。
    if (capabilities?.supportsNegativePrompt && negativePrompt.trim() !== "") {
      args.negativePrompt = negativePrompt.trim();
    }
    // 种子：显式填写 → 校验后原值提交（不取整、不降精度）；
    // 工作流模式留空 → 显式注入随机种子（工作台交互决定，见 randomWorkflowSeed）；
    // 契约未就绪 → 不注入任何推测性种子，只认用户填的值。
    const seedDecision = resolveRequestSeed(seed, {
      supportsSeed: capabilities?.supportsSeed,
      workflowDriven,
      contractReady: comfyControls !== null,
    });
    if (seedDecision.error) {
      setImportNotice({ kind: "error", text: seedDecision.error });
      return;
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
      if (comfyControls.sizeWritable && comfySize) {
        // 下拉候选来自配置；但持久化的旧值可能不在新工作流的候选里。提交前
        // 复查成员资格，否则会把一个界面无法表达、执行侧也可能不认的尺寸发出去。
        if (!comfySizeOptions.includes(comfySize)) {
          setImportNotice({
            kind: "error",
            text: t("rightPanel.aiDrawing.workflowSizeNotAllowed", {
              defaultValue:
                "尺寸 {{size}} 不在当前工作流的候选列表里，请重新选择",
              values: { size: comfySize },
            }),
          });
          return;
        }
        args.size = comfySize;
      }
      if (comfyControls.negativeWritable && comfyNegative.trim() !== "") {
        args.negativePrompt = comfyNegative.trim();
      }
      // 只遍历当前契约的控件：换工作流后残留在表单里的旧键（不在本次控件列表）
      // 不会被带过去；越界在提交前拦下，边界与执行侧同源（节点 ∩ agentControls）。
      // 布局只在用户明确启用自定义布局时提交（null = 沿用模板）。
      const built = buildWorkflowParams(comfyControls, comfyScalarValues, {
        layout: comfyLayout,
        layoutSize: comfyLayoutCanvasSize,
      });
      if (built.error) {
        setImportNotice({ kind: "error", text: built.error });
        return;
      }
      if (built.layoutError) {
        setImportNotice({
          kind: "error",
          text: t(layoutErrorI18nKey(built.layoutError), {
            defaultValue: "布局无效，请检查区块坐标与内容",
            values: {
              index:
                "index" in built.layoutError ? built.layoutError.index + 1 : 0,
            },
          }),
        });
        return;
      }
      if (Object.keys(built.params).length > 0) {
        // 语义键（steps / cfg / layout），不是节点号：由后端按 paramMap 落点。
        args.params = built.params;
      }
    }
    // ComfyUI 工作流模式：工作流没有参考图输入时，不能静默丢图 —— 明确拒绝。
    if (
      capabilities?.workflowDriven === true &&
      refImages.length > 0 &&
      capabilities.supportsReference === false
    ) {
      setImportNotice({
        kind: "error",
        text: t("rightPanel.aiDrawing.refUnsupportedWorkflow", {
          defaultValue:
            "当前工作流没有参考图输入，参考图不会被提交；请移除参考图或换一张支持图生图的工作流",
        }),
      });
      return;
    }
    // 图生图：模型明确不支持参考图时忽略（如 dall-e-3 / imagen 仅文生图）。
    if (refImages.length > 0 && capabilities?.supportsReference !== false) {
      const images: Array<{
        data?: string;
        mimeType: string;
        path?: string;
      }> = [];
      for (const ref of refImages) {
        // 图库图片（image/...）不在 imagegen 相对路径白名单（仅 upload/ 或绝对路径），
        // 先经 IPC 读为 data URL，再以内联 base64 传入。
        if (ref.path.startsWith("image/")) {
          const dataUrl = await resolveLibraryDataUrl(ref.path);
          const match = dataUrl
            ? /^data:([^;]+);base64,(.+)$/s.exec(dataUrl)
            : null;
          // 读不到就整单停止：跳过这张会让「第 2 张」变成第 1 张，参考图
          // 与提示词里的 {{Image N}} 对不上，用户还以为它生效了。
          if (!match) {
            setImportNotice({
              kind: "error",
              text: t("rightPanel.aiDrawing.refUnreadable", {
                defaultValue:
                  "有参考图读取失败，已取消本次提交；请重新选择该图片或移除后再试",
              }),
            });
            return;
          }
          images.push({ data: match[2], mimeType: match[1] });
        } else {
          images.push({ path: ref.path, mimeType: ref.mimeType });
        }
      }
      if (images.length > 0) {
        args.images = images;
      }
    }

    // The drawing panel has local result state, not a conversation task
    // coordinator. Keep direct requests synchronous instead of losing pending.
    args.mode = "sync";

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
    cancelledRef.current = false;
    toolExecutionIdRef.current = null;
    setStopping(false);
    setCancelNote(null);
    genStartedAtRef.current = Date.now();
    const mySeq = ++genSeqRef.current;
    setGen({ status: "running", streaming: [] });
    try {
      const result = await window.snow.callMcpTool(
        "imagegen-generate",
        JSON.stringify(args),
        undefined, // projectId：生图不依赖会话目录
        undefined, // checkpointIds
        undefined, // checkpointWorkDir
        undefined, // sensitiveAuthorizationToken
        (chunk) => {
          // 工具执行 id 由 `tool_execution` 流推送：取消时必须靠它让后端按任务清理，
          // 否则只能「放弃等待」，GPU 会一直跑到结束。
          if (
            chunk.stream === "tool_execution" &&
            typeof chunk.data === "string"
          ) {
            toolExecutionIdRef.current = chunk.data;
            return;
          }
          if (
            chunk.stream !== "imagegen" ||
            cancelledRef.current ||
            genSeqRef.current !== mySeq
          ) {
            return;
          }
          try {
            const parsed: unknown = JSON.parse(chunk.data);
            if (
              typeof parsed === "object" &&
              parsed !== null &&
              !Array.isArray(parsed) &&
              (parsed as Record<string, unknown>).type === "partial_image" &&
              typeof (parsed as Record<string, unknown>).data === "string" &&
              typeof (parsed as Record<string, unknown>).mimeType ===
                "string" &&
              typeof (parsed as Record<string, unknown>).index === "number"
            ) {
              const image = {
                index: (parsed as { index: number }).index,
                mimeType: (parsed as { mimeType: string }).mimeType,
                data: (parsed as { data: string }).data,
              };
              // 帧合并缓冲：同 index 覆盖，rAF 每帧 flush 一次，
              // 避免高频 partial_image 触发每 chunk 一次的全组件重渲染。
              const pending = pendingFramesRef.current;
              const existing = pending.findIndex(
                (item) => item.index === image.index,
              );
              if (existing >= 0) {
                pending[existing] = image;
              } else {
                pending.push(image);
              }
              if (rafRef.current === null) {
                rafRef.current = window.requestAnimationFrame(() => {
                  rafRef.current = null;
                  if (cancelledRef.current || genSeqRef.current !== mySeq) {
                    return;
                  }
                  const frames = pendingFramesRef.current;
                  pendingFramesRef.current = [];
                  if (frames.length === 0) {
                    return;
                  }
                  setGen((prev) => {
                    if (prev.status !== "running") {
                      return prev;
                    }
                    const merged = [...prev.streaming];
                    for (const frame of frames) {
                      const i = merged.findIndex(
                        (item) => item.index === frame.index,
                      );
                      if (i >= 0) {
                        merged[i] = frame;
                      } else {
                        merged.push(frame);
                      }
                    }
                    merged.sort((a, b) => a.index - b.index);
                    return { status: "running", streaming: merged };
                  });
                });
              }
            }
          } catch {
            // 忽略无法解析的 chunk
          }
        },
        undefined, // interactionId：工作台独立生成，不挂接会话
        undefined, // subAgentAllowedTools
      );
      if (cancelledRef.current) {
        // ComfyUI 取消返回的是 **成功结果**（status="cancelled"），不是异常：
        // 清理详情在 contentPreview 里（"... (cleanup: ...)"）。先看它，再退回
        // 「取消前已完成」（那种情况下结果已落盘进图库）。
        const parsed = (() => {
          try {
            return JSON.parse(result) as Record<string, unknown>;
          } catch {
            return null;
          }
        })();
        const cancelledResult =
          parsed !== null && parsed.status === "cancelled";
        setStopping(false);
        setGen({ status: "idle" });
        setCancelNote(
          cancelledResult
            ? describeCancelCleanup(String(parsed?.contentPreview ?? ""))
            : t("rightPanel.aiDrawing.cancelOutcome.alreadyFinished"),
        );
        void loadLibrary();
        return;
      }
      if (genSeqRef.current !== mySeq) {
        return; // 已被新生成取代：丢弃结果，不更新 UI
      }
      setGen({ status: "done", result: parseImageGenResult(result) });
      setLastDurationMs(Date.now() - genStartedAtRef.current);
      // 生成完成：Rust 侧已自动落盘图库，刷新历史列表。
      void loadLibrary();
    } catch (error) {
      if (cancelledRef.current) {
        // 非 ComfyUI 路径（或提交阶段失败）取消时走这里：清理结果在错误文案里。
        setStopping(false);
        setGen({ status: "idle" });
        setCancelNote(describeCancelCleanup(getErrorMessage(error)));
        // 取消前可能已经落盘（例如刚好跑完），刷新一次不会有副作用。
        void loadLibrary();
        return;
      }
      if (genSeqRef.current !== mySeq) {
        return; // 已被新生成取代：不弹错误
      }
      setGen({
        status: "error",
        error: classifyImageGenError(getErrorMessage(error)),
      });
    }
  }, [
    prompt,
    negativePrompt,
    isGenerating,
    activeChannelId,
    effectiveModel,
    effectiveSize,
    capabilities,
    effectiveStream,
    quality,
    count,
    outputFormat,
    outputCompression,
    background,
    inputFidelity,
    thinkingLevel,
    webSearch,
    imageSearch,
    personGeneration,
    seed,
    refImages,
    comfyControls,
    comfySize,
    comfyLayout,
    comfyLayoutCanvasSize,
    comfyNegative,
    comfyScalarValues,
    describeCancelCleanup,
    t,
  ]);

  /**
   * 取消生成：让后端**按任务**取消（排队中删除 / 运行中定向中断），
   * 并作废本代际的 chunk 与结果。
   *
   * 以前只复位界面、后端照跑：用户以为停了，GPU 还在烧。现在把
   * `tool_execution` 流里的执行 id 交给 `abortToolExecution`，真实的清理结果
   * 由结果（ComfyUI 取消返回 status="cancelled"）或 catch 分支按
   * `(cleanup: ...)` 文案如实显示。
   */
  const handleCancel = useCallback((): void => {
    if (stopping) {
      return;
    }
    cancelledRef.current = true;
    genSeqRef.current += 1; // 作废旧代际的 chunk/结果
    pendingFramesRef.current = [];
    if (rafRef.current !== null) {
      window.cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    const executionId = toolExecutionIdRef.current;
    if (!executionId) {
      // 还没拿到执行 id（提交前失败 / 已结束）：没有可取消的后端任务。
      setGen({ status: "idle" });
      setCancelNote(t("rightPanel.aiDrawing.cancelOutcome.alreadyFinished"));
      return;
    }
    setStopping(true);
    void window.snow
      .abortToolExecution(executionId, "cancelled from drawing panel")
      .catch(() => false)
      .then((accepted) => {
        // 后端没有这条执行（已自行结束）：不会再有结果回报，兜底复位界面。
        if (!accepted) {
          setStopping(false);
          setGen({ status: "idle" });
          setCancelNote(
            t("rightPanel.aiDrawing.cancelOutcome.alreadyFinished"),
          );
        }
      });
  }, [stopping, t]);

  // 组件卸载时清理未 flush 的 rAF（组件常驻渲染，兜底严谨性）。
  useEffect(() => {
    return () => {
      if (rafRef.current !== null) {
        window.cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
    };
  }, []);

  /** 将 prompt 字符串渲染成文本节点与不可编辑参考图卡片的单一排版流。 */
  const renderPromptEditor = useCallback(
    (value: string): void => {
      const editor = promptEditorRef.current;
      if (!editor) return;
      const fragment = document.createDocumentFragment();
      const pattern = new RegExp(IMAGE_PLACEHOLDER_RE.source, "gi");
      let last = 0;
      let match: RegExpExecArray | null;
      while ((match = pattern.exec(value)) !== null) {
        if (match.index > last)
          fragment.append(
            document.createTextNode(value.slice(last, match.index)),
          );
        const n = Number.parseInt(match[1], 10);
        const ref = refImages[n - 1];
        const card = document.createElement("button");
        card.type = "button";
        card.contentEditable = "false";
        card.dataset.refToken = match[0];
        card.dataset.refIndex = String(n);
        card.className = `ai-drawing-ref-card-inline${ref ? "" : " is-out-of-range"}`;
        card.disabled = !ref;
        card.title = ref
          ? t("rightPanel.aiDrawing.refOpenImage", {
              defaultValue: "Open reference image",
            })
          : t("rightPanel.aiDrawing.refPlaceholderOutOfRange", {
              values: { refs: match[0], count: refImages.length },
            });
        if (ref) {
          const image = document.createElement("img");
          image.className = "ai-drawing-ref-card-inline-thumb";
          image.alt = "";
          image.src = proxyForLibraryPath(ref.path);
          const fallback = ref.path.startsWith("image/")
            ? resolveLibraryDataUrl
            : resolveUploadDataUrl;
          void fallback(ref.path).then((dataUrl) => {
            if (dataUrl && image.isConnected) image.src = dataUrl;
          });
          card.append(image);
        } else {
          const missing = document.createElement("span");
          missing.className = "ai-drawing-ref-card-inline-missing";
          missing.textContent = "×";
          card.append(missing);
        }
        const label = document.createElement("span");
        label.className = "ai-drawing-ref-card-inline-label";
        label.textContent = t("rightPanel.aiDrawing.refChipLabel", {
          values: { n },
        });
        card.append(label);
        fragment.append(card);
        last = match.index + match[0].length;
      }
      if (last < value.length)
        fragment.append(document.createTextNode(value.slice(last)));
      editor.replaceChildren(fragment);
    },
    [refImages, t],
  );

  const refreshPromptPresentation = useCallback(
    (value: string): void => {
      const editor = promptEditorRef.current;
      if (!editor) return;
      const selectionOffsets = getPromptSelectionOffsets(editor);
      const scrollTop = editor.scrollTop;
      renderPromptEditor(value);
      promptRendererRef.current = renderPromptEditor;
      editor.scrollTop = scrollTop;
      if (selectionOffsets) {
        setPromptSelectionOffsets(editor, selectionOffsets);
      }
    },
    [renderPromptEditor],
  );

  useEffect(() => {
    const editor = promptEditorRef.current;
    if (!editor) return;
    const presentationChanged =
      promptRendererRef.current !== renderPromptEditor;
    const promptChanged = readPromptEditor(editor) !== prompt;
    if (!presentationChanged && !promptChanged) return;
    if (promptComposingRef.current) {
      promptPresentationRefreshPendingRef.current = true;
      return;
    }
    promptPresentationRefreshPendingRef.current = false;
    refreshPromptPresentation(prompt);
  }, [prompt, refreshPromptPresentation, renderPromptEditor]);

  const insertRefPlaceholder = useCallback(
    (n: number): void => {
      const editor = promptEditorRef.current;
      const token = `{{Image ${n}}}`;
      if (!editor) {
        setPrompt((prev) => (prev ? `${prev} ${token}` : token));
        return;
      }
      editor.focus();
      const selection = window.getSelection();
      const range = selection?.rangeCount ? selection.getRangeAt(0) : null;
      const insertionRange =
        range && editor.contains(range.commonAncestorContainer) ? range : null;
      const tokenNode = document.createTextNode(token);
      if (insertionRange) {
        insertionRange.deleteContents();
        insertionRange.insertNode(tokenNode);
      } else {
        editor.append(tokenNode);
      }
      setPromptCaretAfter(tokenNode);
      const next = readPromptEditor(editor);
      const caretOffset = getPromptSelectionOffset(editor) ?? next.length;
      setPrompt(next);
      window.requestAnimationFrame(() => {
        renderPromptEditor(next);
        const root = promptEditorRef.current;
        if (!root) return;
        root.focus();
        setPromptSelectionOffset(root, caretOffset);
      });
    },
    [renderPromptEditor],
  );

  /** 参考图 → 灯箱 DrawingGalleryItem（chip 点击打开图片，复用 openLightbox）。 */
  const refGalleryItems = useMemo<DrawingGalleryItem[]>(
    () =>
      refImages.map((ref, index) => ({
        key: `ref-${index}-${ref.path}`,
        src: ref.path,
        path: ref.path,
      })),
    [refImages],
  );

  const [refPickerOpen, setRefPickerOpen] = useState(false);

  const syncPromptFromEditor = useCallback((): void => {
    const editor = promptEditorRef.current;
    if (!editor) return;
    const value = readPromptEditor(editor);
    setPrompt(value);
    // 用户手动编辑后，放弃「还原到优化前」的入口：避免用旧文覆盖新输入。
    setOptimizeUndoText((prev) => (prev === null ? prev : null));
    const pos = getPromptSelectionOffset(editor) ?? value.length;
    setRefPickerOpen(/@\s*$/.test(value.slice(0, pos)));
  }, []);

  const handlePromptCompositionEnd = useCallback((): void => {
    promptComposingRef.current = false;
    const editor = promptEditorRef.current;
    if (!editor) return;
    const value = readPromptEditor(editor);
    setPrompt(value);
    const pos = getPromptSelectionOffset(editor) ?? value.length;
    setRefPickerOpen(/@\s*$/.test(value.slice(0, pos)));
    if (!promptPresentationRefreshPendingRef.current) return;
    promptPresentationRefreshPendingRef.current = false;
    window.requestAnimationFrame(() => refreshPromptPresentation(value));
  }, [refreshPromptPresentation]);

  const handlePickRefImage = (n: number): void => {
    setRefPickerOpen(false);
    const editor = promptEditorRef.current;
    if (!editor) return;
    editor.focus();
    const value = readPromptEditor(editor);
    const pos = getPromptSelectionOffset(editor) ?? value.length;
    let start = pos;
    while (start > 0 && /\s/.test(value[start - 1])) start -= 1;
    if (start > 0 && value[start - 1] === "@") start -= 1;
    const next = value.slice(0, start) + `{{Image ${n}}}` + value.slice(pos);
    setPrompt(next);
    renderPromptEditor(next);
    window.requestAnimationFrame(() => {
      const root = promptEditorRef.current;
      if (!root) return;
      root.focus();
      setPromptSelectionOffset(root, start + `{{Image ${n}}}`.length);
    });
  };

  const handlePromptPaste = (
    event: React.ClipboardEvent<HTMLDivElement>,
  ): void => {
    event.preventDefault();
    const text = event.clipboardData
      .getData("text/plain")
      .replace(/\r\n?/g, "\n");
    document.execCommand("insertText", false, text);
    syncPromptFromEditor();
  };

  const handlePromptCopy = (
    event: React.ClipboardEvent<HTMLDivElement>,
  ): void => {
    const selection = window.getSelection();
    if (!selection || selection.rangeCount === 0) return;
    const fragment = document.createElement("div");
    fragment.append(selection.getRangeAt(0).cloneContents());
    event.preventDefault();
    event.clipboardData.setData("text/plain", readPromptEditor(fragment));
  };

  const handleKeyDownOnPrompt = useCallback(
    (event: React.KeyboardEvent<HTMLDivElement>): void => {
      if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
        event.preventDefault();
        void handleGenerate();
        return;
      }
      if (event.key === "Escape" && refPickerOpen) {
        event.preventDefault();
        setRefPickerOpen(false);
      }
    },
    [handleGenerate, refPickerOpen],
  );

  // ----------------------------------------------------------------
  // 本次生成结果 → 画廊项
  // ----------------------------------------------------------------
  const resultItems = useMemo<DrawingGalleryItem[]>(() => {
    if (gen.status !== "done" || gen.result.type !== "success") {
      return [];
    }
    const items: DrawingGalleryItem[] = [];
    for (const [index, image] of gen.result.images.entries()) {
      items.push({
        // 无 path 的纯 base64 图：key 附加索引，避免两张等长 base64 撞 key。
        key: image.path ?? `img-${index}-${image.data.length}`,
        src: image.path
          ? proxyForLibraryPath(image.path)
          : `data:${image.mimeType};base64,${image.data}`,
        image,
        record: image.path
          ? {
              id: "",
              relativePath: image.path,
              mimeType: image.mimeType,
              prompt: gen.result.prompt,
              createdAt: "",
            }
          : undefined,
      });
    }
    for (const url of gen.result.remoteUrls) {
      items.push({
        key: `remote-${url}`,
        src: imageProxyUrl(url),
        remoteUrl: url,
      });
    }
    return items;
  }, [gen]);

  // ----------------------------------------------------------------
  // 图库历史（存储）
  // ----------------------------------------------------------------
  const loadLibrary = useCallback(async (): Promise<void> => {
    try {
      const records = await window.snow.listImageLibrary();
      setLibrary(
        records
          .filter((record) => (record.mediaKind ?? "image") === "image")
          .map((record) => ({
            id: record.id,
            relativePath: record.relativePath,
            mimeType: record.mimeType,
            prompt: record.prompt,
            createdAt: record.createdAt,
          })),
      );
    } catch (error) {
      console.warn("[ai-drawing] list image library failed", error);
    }
  }, []);

  useEffect(() => {
    void loadLibrary();
  }, [loadLibrary]);

  useEffect(() => {
    const handleLibraryChanged = (): void => {
      void loadLibrary();
    };
    window.addEventListener(IMAGE_LIBRARY_CHANGED_EVENT, handleLibraryChanged);
    return () =>
      window.removeEventListener(
        IMAGE_LIBRARY_CHANGED_EVENT,
        handleLibraryChanged,
      );
  }, [loadLibrary]);

  // tab 重新激活（false → true）时刷新配置/模型/图库，跟随设置页变更。
  // （组件在 RightPanel 中常驻渲染，配置不会因切换 tab 自动重载；
  // 模型列表由 channels 变化自动重新拉取。）
  const prevActiveRef = useRef(isActive);
  useEffect(() => {
    const wasActive = prevActiveRef.current;
    prevActiveRef.current = isActive;
    if (isActive && !wasActive) {
      void loadSettings();
      void loadLibrary();
    }
  }, [isActive, loadSettings, loadLibrary]);

  /** 搜索过滤后的图库列表（按提示词包含匹配，内存过滤已加载数据）。 */
  const filteredLibrary = useMemo(() => {
    const query = historyQuery.trim().toLowerCase();
    if (!query) {
      return library;
    }
    return library.filter((record) =>
      record.prompt.toLowerCase().includes(query),
    );
  }, [library, historyQuery]);

  const visibleLibrary = filteredLibrary.slice(0, visibleCount);
  const hasMoreLibrary = visibleCount < filteredLibrary.length;

  const handleLoadMore = useCallback((): void => {
    setVisibleCount((count) => count + HISTORY_PAGE_SIZE);
  }, []);

  /** 点击删除：弹出确认框（避免误删，交互明确）。 */
  const handleDelete = useCallback(
    (record: Pick<DrawingLibraryRecord, "id" | "relativePath">): void => {
      setDeleteTarget(record);
    },
    [],
  );

  /** 确认删除：物理文件 + 索引 + 会话消息重写（Rust 侧事务处理）。 */
  const confirmDelete = useCallback(
    async (
      record: Pick<DrawingLibraryRecord, "id" | "relativePath">,
    ): Promise<void> => {
      setDeleteTarget(null);
      try {
        await window.snow.deleteImageLibraryImage(record.id);
        // 缓存同步失效，避免同路径旧图残留。
        libraryProxyCache.delete(record.relativePath);
        libraryDataCache.delete(record.relativePath);
        uploadDataCache.delete(record.relativePath);
        // 被删图片若正作为参考图，一并清除。
        setRefImages((prev) =>
          prev.filter((item) => item.path !== record.relativePath),
        );
        void loadLibrary();
        setImportNotice({
          kind: "ok",
          text: t("rightPanel.aiDrawing.deleted"),
        });
      } catch (error) {
        console.warn("[ai-drawing] delete image failed", error);
        setImportNotice({
          kind: "error",
          text: t("rightPanel.aiDrawing.deleteFailed"),
        });
      }
    },
    [loadLibrary, t],
  );

  /** 以图库历史图为参考（图生图）：追加到参考图列表并回填提示词。 */
  const handleUseAsReference = useCallback(
    (
      record: Pick<
        DrawingLibraryRecord,
        "relativePath" | "mimeType" | "prompt"
      >,
    ) => {
      const { added, duplicate } = appendRefImages([
        { path: record.relativePath, mimeType: record.mimeType },
      ]);
      if (duplicate && added === 0) {
        setImportNotice({
          kind: "ok",
          text: t("rightPanel.aiDrawing.refSkippedDuplicate"),
        });
      }
      if (record.prompt) {
        setPrompt(record.prompt);
      }
    },
    [appendRefImages, t],
  );

  /** 复制图库历史图片到系统剪贴板（可直接粘贴到 QQ / 微信分享）。 */
  const handleCopyHistoryImage = useCallback(
    (record: Pick<DrawingLibraryRecord, "relativePath">): Promise<boolean> =>
      copyImageToClipboard({ libraryPath: record.relativePath }).catch(
        (error) => {
          console.warn("[ai-drawing] copy image failed", error);
          return false;
        },
      ),
    [],
  );

  // ----------------------------------------------------------------
  // 保存（单张 / 全部）
  // ----------------------------------------------------------------
  const [saving, setSaving] = useState(false);

  /** 上传导入提示（成功/失败，数秒后自动消失）。 */
  const [importNotice, setImportNotice] = useState<{
    kind: "ok" | "error";
    text: string;
  } | null>(null);
  const importNoticeTimerRef = useRef<number | null>(null);

  useEffect(() => {
    if (!importNotice) {
      return;
    }
    if (importNoticeTimerRef.current !== null) {
      window.clearTimeout(importNoticeTimerRef.current);
    }
    importNoticeTimerRef.current = window.setTimeout(() => {
      setImportNotice(null);
    }, 3200);
    return () => {
      if (importNoticeTimerRef.current !== null) {
        window.clearTimeout(importNoticeTimerRef.current);
      }
    };
  }, [importNotice]);

  /** 上传本地图片作为参考图：多选全部追加（绝对路径，不进入图库），去重 + 上限 5 张。 */
  const handleUploadImages = useCallback(async (): Promise<void> => {
    try {
      const selected = await window.snow.selectImageFiles(
        t("rightPanel.aiDrawing.uploadDialogTitle"),
      );
      if (!selected || selected.length === 0) {
        return;
      }
      const { added, duplicate, overLimit } = appendRefImages(
        selected.map((path) => ({ path, mimeType: inferMimeFromPath(path) })),
      );
      if (added > 0) {
        setImportNotice({
          kind: "ok",
          text: overLimit
            ? t("rightPanel.aiDrawing.refLimit", {
                values: { count: maxRefLimit },
              })
            : t("rightPanel.aiDrawing.refAdded"),
        });
      } else if (duplicate || overLimit) {
        setImportNotice({
          kind: "ok",
          text: overLimit
            ? t("rightPanel.aiDrawing.refLimit", {
                values: { count: maxRefLimit },
              })
            : t("rightPanel.aiDrawing.refSkippedDuplicate"),
        });
      }
    } catch (error) {
      console.warn("[ai-drawing] pick reference image failed", error);
      setImportNotice({
        kind: "error",
        text: t("rightPanel.aiDrawing.importFailed"),
      });
    }
  }, [appendRefImages, t]);

  // ----------------------------------------------------------------
  // 拖拽（图库 → 聊天框 / 工作台参考图；本地文件 → 参考图或导入图库）
  // ----------------------------------------------------------------
  /** 拖拽悬停区域（library = 图库区导入；canvas = 其他区域设为参考图）。 */
  const [dragOverZone, setDragOverZone] = useState<"library" | "canvas" | null>(
    null,
  );

  /** 拖拽进入工作台：允许 application/json（图库图）与 Files（本地文件）。 */
  const handleRootDragOver = useCallback(
    (event: React.DragEvent<HTMLDivElement>): void => {
      const types = event.dataTransfer.types;
      if (!types.includes("application/json") && !types.includes("Files")) {
        return;
      }
      event.preventDefault();
      event.dataTransfer.dropEffect = "copy";
      const inLibrary =
        (event.target as HTMLElement).closest(".ai-drawing-history") !== null;
      setDragOverZone(inLibrary ? "library" : "canvas");
    },
    [],
  );

  const handleRootDragLeave = useCallback(
    (event: React.DragEvent<HTMLDivElement>): void => {
      if (!event.currentTarget.contains(event.relatedTarget as Node)) {
        setDragOverZone(null);
      }
    },
    [],
  );

  const handleRootDrop = useCallback(
    async (event: React.DragEvent<HTMLDivElement>): Promise<void> => {
      event.preventDefault();
      setDragOverZone(null);
      const inLibrary =
        (event.target as HTMLElement).closest(".ai-drawing-history") !== null;

      // 1) 应用内拖拽：图库图片 → 参考图（拖到图库区时保持原行为，仅导入）。
      //    协议：{ type: "library-image", path, mimeType? } 单张，
      //    或 { type: "library-images", images: [{ path, mimeType? }] } 批量。
      const jsonData = event.dataTransfer.getData("application/json");
      if (jsonData) {
        try {
          const parsed = JSON.parse(jsonData) as Record<string, unknown>;
          const images: Array<{ path: string; mimeType: string }> = [];
          if (
            parsed.type === "library-image" &&
            typeof parsed.path === "string"
          ) {
            images.push({
              path: parsed.path,
              mimeType:
                typeof parsed.mimeType === "string"
                  ? parsed.mimeType
                  : "image/png",
            });
          } else if (
            parsed.type === "library-images" &&
            Array.isArray(parsed.images)
          ) {
            for (const raw of parsed.images as Array<{
              path?: unknown;
              mimeType?: unknown;
            }>) {
              if (typeof raw?.path === "string") {
                images.push({
                  path: raw.path,
                  mimeType:
                    typeof raw.mimeType === "string"
                      ? raw.mimeType
                      : "image/png",
                });
              }
            }
          }
          if (images.length > 0 && !inLibrary) {
            const { added, duplicate, overLimit } = appendRefImages(images);
            setImportNotice({
              kind: "ok",
              text: overLimit
                ? t("rightPanel.aiDrawing.refLimit", {
                    values: { count: maxRefLimit },
                  })
                : duplicate && added === 0
                  ? t("rightPanel.aiDrawing.refSkippedDuplicate")
                  : t("rightPanel.aiDrawing.refSetDone"),
            });
            return;
          }
        } catch {
          // 无效拖拽数据：忽略
        }
      }

      // 2) 外部文件拖入（resolveDroppedFiles 解析真实路径）。
      const files: File[] = [];
      for (let i = 0; i < event.dataTransfer.files.length; i++) {
        const file = event.dataTransfer.files.item(i);
        if (file) {
          files.push(file);
        }
      }
      if (files.length === 0) {
        return;
      }
      const entries = await window.snow.resolveDroppedFiles(files);
      const imagePaths = entries.filter(
        (entry) => !entry.isDirectory && IMAGE_EXT_RE.test(entry.path),
      );
      if (imagePaths.length === 0) {
        return;
      }
      if (inLibrary) {
        // 拖入图库区：导入图库（复制 + 写索引）；失败给出明确提示。
        try {
          const imported = await window.snow.importImageFiles(
            imagePaths.map((entry) => entry.path),
          );
          if (imported.length > 0) {
            setImportNotice({
              kind: "ok",
              text: t("rightPanel.aiDrawing.importDone", {
                defaultValue: "Imported {{count}} images",
                values: { count: imported.length },
              }),
            });
            void loadLibrary();
          }
        } catch (error) {
          console.warn("[ai-drawing] import image files failed", error);
          setImportNotice({
            kind: "error",
            text: t("rightPanel.aiDrawing.importFailed"),
          });
        }
      } else {
        // 拖入其他区域：全部追加为参考图（绝对路径，不进入图库），去重 + 上限。
        const { added, duplicate, overLimit } = appendRefImages(
          imagePaths.map((entry) => ({
            path: entry.path,
            mimeType: inferMimeFromPath(entry.path),
          })),
        );
        setImportNotice({
          kind: "ok",
          text: overLimit
            ? t("rightPanel.aiDrawing.refLimit", {
                values: { count: maxRefLimit },
              })
            : duplicate && added === 0
              ? t("rightPanel.aiDrawing.refSkippedDuplicate")
              : t("rightPanel.aiDrawing.refSetDone"),
        });
      }
    },
    [loadLibrary, appendRefImages, t],
  );

  const saveItem = useCallback(
    async (item: SavableImageItem): Promise<void> => {
      let src = item.src;
      // 本地图库图：优先 IPC data URL（与聊天保存链路一致，最可靠）。
      const localPath = item.image?.path ?? item.record?.relativePath;
      if (localPath) {
        const resolved = await resolveLibraryDataUrl(localPath);
        if (resolved) {
          src = resolved;
        }
      }
      if (!src && localPath) {
        src = proxyForLibraryPath(localPath);
      }
      if (!src) {
        return;
      }
      const blob = await srcToBlob(src);
      const filename = `ai-image-${Date.now()}.${extensionForBlob(blob)}`;
      await saveBlobToFile(blob, filename);
    },
    [],
  );

  const handleSaveOne = useCallback(
    async (item: SavableImageItem): Promise<void> => {
      if (saving) {
        return;
      }
      setSaving(true);
      try {
        await saveItem(item);
      } catch (error) {
        console.warn("[ai-drawing] save image failed", error);
      } finally {
        setSaving(false);
      }
    },
    [saving, saveItem],
  );

  const handleSaveAll = useCallback(async (): Promise<void> => {
    if (saving || resultItems.length === 0) {
      return;
    }
    setSaving(true);
    try {
      for (const item of resultItems) {
        try {
          await saveItem(item);
        } catch (error) {
          console.warn("[ai-drawing] save all: item failed", item.key, error);
        }
      }
    } finally {
      setSaving(false);
    }
  }, [saving, resultItems, saveItem]);

  // ----------------------------------------------------------------
  // 灯箱（放大查看 / 左右切换 / 保存 / 以图为参考）
  // ----------------------------------------------------------------
  const openLightbox = useCallback(
    (items: DrawingGalleryItem[], index: number) => {
      setLightbox({ items, index });
    },
    [],
  );

  const closeLightbox = useCallback(() => {
    setLightbox(null);
  }, []);

  const lightboxStep = useCallback((delta: number) => {
    setLightbox((prev) => {
      if (!prev || prev.items.length === 0) {
        return prev;
      }
      return {
        ...prev,
        index: (prev.index + delta + prev.items.length) % prev.items.length,
      };
    });
  }, []);

  useEffect(() => {
    if (!lightbox || !isActive) {
      return;
    }
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") {
        event.preventDefault();
        closeLightbox();
      } else if (event.key === "ArrowLeft") {
        event.preventDefault();
        lightboxStep(-1);
      } else if (event.key === "ArrowRight") {
        event.preventDefault();
        lightboxStep(1);
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [lightbox, isActive, closeLightbox, lightboxStep]);

  const lightboxItem = lightbox ? lightbox.items[lightbox.index] : null;

  // 工作台 tab 失去激活时自动关闭灯箱（组件常驻渲染，切走时全屏浮层应消失）。
  useEffect(() => {
    if (!isActive && lightbox) {
      closeLightbox();
    }
  }, [isActive, lightbox, closeLightbox]);

  // ----------------------------------------------------------------
  // 参数持久化（localStorage）
  // ----------------------------------------------------------------
  const persistPayload = useMemo(
    () =>
      JSON.stringify({
        prompt,
        negativePrompt,
        model: selectedEntryKey,
        ratio,
        tier,
        resolution,
        quality,
        count,
        stream,
        outputFormat,
        outputCompression,
        background,
        inputFidelity,
        thinkingLevel,
        webSearch,
        imageSearch,
        personGeneration,
        seed,
        showAdvanced,
      } satisfies PersistedDrawingParams),
    [
      prompt,
      negativePrompt,
      selectedEntryKey,
      ratio,
      tier,
      resolution,
      quality,
      count,
      stream,
      outputFormat,
      outputCompression,
      background,
      inputFidelity,
      thinkingLevel,
      webSearch,
      imageSearch,
      personGeneration,
      seed,
      showAdvanced,
    ],
  );

  useEffect(() => {
    try {
      localStorage.setItem(DRAWING_PERSIST_KEY, persistPayload);
    } catch {
      // 忽略（存储受限/隐私模式等）
    }
  }, [persistPayload]);

  // ----------------------------------------------------------------
  // 派生渲染数据
  // ----------------------------------------------------------------
  const streamingItems = gen.status === "running" ? gen.streaming : [];

  const hasError =
    gen.status === "error" ||
    (gen.status === "done" && gen.result.type === "error");
  const errorInfo: ClassifiedImageGenError | null =
    gen.status === "error"
      ? gen.error
      : gen.status === "done" && gen.result.type === "error"
        ? classifyImageGenError(gen.result.message)
        : null;

  const resultRawText =
    gen.status === "done" && gen.result.type === "raw" ? gen.result.text : null;

  /** 工作流结果里实际生效的 seed（大整数后端用字符串传，原样保留）。 */
  const lastResultSeed =
    gen.status === "done" && gen.result.type === "success"
      ? gen.result.effectiveParams?.seed
      : undefined;
  /**
   * 这个种子能否被工作台原值提交。模板种子可能超过 2^53（后端以字符串回传），
   * 而工作台只接受安全整数：此时不能给「固定此种子」按钮，否则一点就报错。
   */
  const lastResultSeedPinnable =
    lastResultSeed !== undefined &&
    coerceSeedValue(String(lastResultSeed)).value !== undefined;

  /** 错误卡片图标组件（按错误类别区分）。 */
  const errorIconComponent = errorInfo
    ? ERROR_KIND_ICONS[errorInfo.kind]
    : null;
  /** 配置类错误（密钥/无渠道/模型不存在）且提供回调时，显示「打开设置」引导。 */
  const showErrorSettingsButton =
    !!errorInfo &&
    !!onOpenImageGenSettings &&
    ERROR_KINDS_OPEN_SETTINGS.has(errorInfo.kind);

  const showEmptyHint =
    gen.status === "idle" ||
    (gen.status === "done" && gen.result.type === "empty");

  return (
    <div
      className={`ai-drawing-workbench${
        dragOverZone ? ` ai-drawing-drag-over-${dragOverZone}` : ""
      }`}
      onDragOver={handleRootDragOver}
      onDragLeave={handleRootDragLeave}
      onDrop={(event) => void handleRootDrop(event)}
    >
      {/* 内部布局包装层：container-type 放在这里，避免 layout containment
          把全屏 fixed 浮层（灯箱/删除弹窗）捕获为面板级定位 */}
      <div className="ai-drawing-body">
        {/* 提示词 + 生成 */}
        <div className="ai-drawing-composer">
          <div className="ai-drawing-prompt-wrap">
            <div
              ref={promptEditorRef}
              className="ai-drawing-prompt"
              contentEditable
              suppressContentEditableWarning
              role="textbox"
              aria-multiline="true"
              aria-label={t("rightPanel.aiDrawing.promptPlaceholder")}
              data-placeholder={t("rightPanel.aiDrawing.promptPlaceholder")}
              spellCheck
              onInput={syncPromptFromEditor}
              onPaste={handlePromptPaste}
              onCopy={handlePromptCopy}
              onCompositionStart={() => {
                promptComposingRef.current = true;
              }}
              onCompositionEnd={handlePromptCompositionEnd}
              onKeyDown={handleKeyDownOnPrompt}
              onMouseDown={(event) => {
                if (
                  (event.target as HTMLElement).closest(PROMPT_REF_SELECTOR)
                ) {
                  event.preventDefault();
                }
              }}
              onClick={(event) => {
                const card = (event.target as HTMLElement).closest<HTMLElement>(
                  PROMPT_REF_SELECTOR,
                );
                const n = Number(card?.dataset.refIndex);
                if (card && Number.isInteger(n) && refImages[n - 1]) {
                  openLightbox(refGalleryItems, n - 1);
                }
              }}
            />
            {/* `@` 唤起参考图选择弹窗：选择即插入 {{Image N}} 并关闭 */}
            {refPickerOpen && (
              <div className="ai-drawing-ref-picker">
                <div className="ai-drawing-ref-picker-header">
                  <Images size={12} strokeWidth={1.8} />
                  <span>
                    {t("rightPanel.aiDrawing.refPickerTitle", {
                      defaultValue: "Insert reference image",
                    })}
                  </span>
                </div>
                {refImages.length === 0 ? (
                  <div className="ai-drawing-ref-picker-empty">
                    {t("rightPanel.aiDrawing.refPickerEmpty", {
                      defaultValue: "Add reference images first",
                    })}
                  </div>
                ) : (
                  <div className="ai-drawing-ref-picker-grid">
                    {refImages.map((ref, index) => (
                      <button
                        type="button"
                        key={ref.path}
                        className="ai-drawing-ref-picker-item"
                        title={t("rightPanel.aiDrawing.refInsert", {
                          values: { n: index + 1 },
                        })}
                        onMouseDown={(event) => event.preventDefault()}
                        onClick={() => handlePickRefImage(index + 1)}
                      >
                        <LibraryImage
                          path={ref.path}
                          alt=""
                          className="ai-drawing-ref-picker-thumb"
                        />
                        <span className="ai-drawing-ref-picker-badge">
                          {index + 1}
                        </span>
                        <span className="ai-drawing-ref-picker-name">
                          {ref.path.split("/").pop()}
                        </span>
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>
          {/* 反向提示词（仅 Gemini Imagen 生效；默认自动填充通用负面词） */}
          {capabilities?.supportsNegativePrompt && (
            <div className="ai-drawing-negative">
              <textarea
                className="ai-drawing-negative-input"
                value={negativePrompt}
                placeholder={t(
                  "rightPanel.aiDrawing.negativePromptPlaceholder",
                )}
                rows={2}
                onChange={(event) => setNegativePrompt(event.target.value)}
              />
              <div className="ai-drawing-negative-footer">
                <span className="ai-drawing-negative-hint">
                  <Ban size={11} strokeWidth={1.8} />
                  {t("rightPanel.aiDrawing.negativePromptHint")}
                </span>
                {negativePrompt.trim() !== "" && (
                  <button
                    type="button"
                    className="ai-drawing-negative-clear"
                    title={t("rightPanel.aiDrawing.negativePromptClear")}
                    onClick={() => setNegativePrompt("")}
                  >
                    <X size={11} strokeWidth={1.8} />
                    <span>{t("rightPanel.aiDrawing.negativePromptClear")}</span>
                  </button>
                )}
              </div>
            </div>
          )}
          <div className="ai-drawing-composer-footer">
            <div className="ai-drawing-composer-actions">
              {/* 上传参考图的入口统一放在画布区顶部的参考图缩略条
                  （空态引导框 + 非空态上传按钮），这里不再重复一份：
                  两处同名按钮会让人以为各自对应不同的图。 */}
              {/* 优化提示词：复用宿主 prompt 优化接口，改写当前草稿（不自动生成） */}
              {optimizing ? (
                <button
                  type="button"
                  className="ai-drawing-optimize-btn is-busy"
                  title={t("rightPanel.aiDrawing.optimizeCancelHint")}
                  onClick={handleCancelOptimize}
                >
                  <Loader2
                    size={13}
                    strokeWidth={1.8}
                    className="tool-call-icon-spinning"
                  />
                  <span>{t("rightPanel.aiDrawing.optimizing")}</span>
                </button>
              ) : (
                <button
                  type="button"
                  className="ai-drawing-optimize-btn"
                  disabled={!prompt.trim()}
                  title={t("rightPanel.aiDrawing.optimizeHint")}
                  onClick={() => void handleOptimizePrompt()}
                >
                  <Wand2 size={13} strokeWidth={1.8} />
                  <span>{t("rightPanel.aiDrawing.optimizePrompt")}</span>
                </button>
              )}
              {/* 优化后提供一键还原（回退到优化前原文） */}
              {optimizeUndoText !== null && !optimizing ? (
                <button
                  type="button"
                  className="ai-drawing-optimize-undo"
                  title={t("rightPanel.aiDrawing.optimizeUndoHint")}
                  onClick={handleUndoOptimize}
                >
                  <RotateCcw size={12} strokeWidth={1.8} />
                  <span>{t("rightPanel.aiDrawing.optimizeUndo")}</span>
                </button>
              ) : null}
              <span className="ai-drawing-composer-hint">
                {t("rightPanel.aiDrawing.promptHint")}
              </span>
            </div>
            {isGenerating ? (
              <button
                type="button"
                className="ai-drawing-cancel-btn"
                title={
                  stopping
                    ? t("rightPanel.aiDrawing.stoppingHint")
                    : t("rightPanel.aiDrawing.cancelHint")
                }
                onClick={handleCancel}
                disabled={stopping}
              >
                <X size={14} strokeWidth={1.8} />
                <span>
                  {stopping
                    ? t("rightPanel.aiDrawing.stopping")
                    : t("rightPanel.aiDrawing.cancel")}
                </span>
              </button>
            ) : (
              <button
                type="button"
                className="ai-drawing-generate-btn"
                disabled={!prompt.trim()}
                onClick={() => void handleGenerate()}
              >
                <Sparkles size={14} strokeWidth={1.8} />
                <span>{t("rightPanel.aiDrawing.generate")}</span>
              </button>
            )}
          </div>
        </div>

        {/* 取消结果：如实区分「排队中已删除 / 运行中已中断 / 引擎不支持仍在跑」，
            不再一律显示「已取消」让人误以为 GPU 已经释放 */}
        {cancelNote ? (
          <div className="ai-drawing-cancel-note" role="status">
            <Info size={12} strokeWidth={1.8} />
            <span>{cancelNote}</span>
            <button
              type="button"
              className="ai-drawing-cancel-note-close"
              title={t("rightPanel.aiDrawing.cancelOutcome.dismiss")}
              onClick={() => setCancelNote(null)}
            >
              <X size={12} strokeWidth={1.8} />
            </button>
          </div>
        ) : null}

        {/* 参数栏（模型条目来自「API 设置 → 生图模型」的渠道配置；选择即锁定渠道） */}
        <div className="ai-drawing-params">
          <label className="ai-drawing-param ai-drawing-param-model">
            <span className="ai-drawing-param-label">
              {/* 工作流驱动时叫「工作流」：渠道名与所选工作流不同不代表跑错图，
                  但用户不该靠名字猜实际执行对象。 */}
              {capabilities?.workflowDriven
                ? t("rightPanel.aiDrawing.workflow", { defaultValue: "工作流" })
                : t("rightPanel.aiDrawing.model")}
            </span>
            {channels.length === 0 ? (
              <span className="ai-drawing-no-channel">
                {t("rightPanel.aiDrawing.noChannel")}
              </span>
            ) : (
              <>
                <CustomSelect
                  value={selectedEntry?.key ?? ""}
                  options={modelEntries.map((entry) => ({
                    value: entry.key,
                    label: entry.label,
                  }))}
                  title={t("rightPanel.aiDrawing.modelHint")}
                  onChange={handleModelChange}
                  portal
                  dropdownMinWidth={240}
                  /* 模型品牌图标：复用全局 ModelBrandIcon（按模型名模糊匹配 LobeHub
                     品牌 logo，未命中时回落中性占位），与 API 设置页保持同一视觉语言。 */
                  renderLabel={(option) => (
                    <span className="ai-drawing-model-option">
                      <ModelBrandIcon
                        model={modelIdByKey.get(option.value) ?? ""}
                        size={14}
                      />
                      <span className="ai-drawing-model-option-name">
                        {option.label}
                      </span>
                    </span>
                  )}
                  renderOption={(option) => (
                    <span className="ai-drawing-model-option">
                      <ModelBrandIcon
                        model={modelIdByKey.get(option.value) ?? ""}
                        size={15}
                      />
                      <span className="ai-drawing-model-option-name">
                        {option.label}
                      </span>
                    </span>
                  )}
                />
                {/* 之前选中的条目已失效（渠道被禁用/删除）：明确要求重新选择，
                    不让空下来的下拉框看起来只是「还没选」。 */}
                {!selectedEntry && (
                  <span className="ai-drawing-no-channel">
                    {t("rightPanel.aiDrawing.entryReselect", {
                      defaultValue:
                        "之前选择的模型已不可用，请重新选择后再生成",
                    })}
                  </span>
                )}
              </>
            )}
          </label>

          {/* 三位一体尺寸控件：比例 × 尺寸 × 质量（各维度按模型能力裁剪）。
              工作流驱动的模型（ComfyUI）没有 OpenAI 尺寸体系：契约声明
              width/height 可写时，用模型项声明的分辨率作候选，留空 = 模型默认尺寸。 */}
          {capabilities?.workflowDriven ? (
            comfyControls?.sizeWritable && comfySizeOptions.length > 0 ? (
              <label className="ai-drawing-param">
                <span className="ai-drawing-param-label">
                  {t("rightPanel.aiDrawing.workflowSize", {
                    defaultValue: "尺寸",
                  })}
                </span>
                <CustomSelect
                  value={comfySize}
                  options={[
                    {
                      value: "",
                      label: channelDefaultSize
                        ? t("rightPanel.aiDrawing.workflowSizeDefault", {
                            defaultValue: "默认 {{size}}",
                            values: { size: channelDefaultSize },
                          })
                        : t("rightPanel.aiDrawing.workflowTemplateDefault", {
                            defaultValue: "沿用模板",
                          }),
                    },
                    ...comfySizeOptions.map((size) => ({
                      value: size,
                      label: size.replace("x", " × "),
                    })),
                  ]}
                  onChange={setComfySize}
                  portal
                />
              </label>
            ) : null
          ) : (
            <DrawingSizeControl
              sizeRatioOptions={sizeRatioOptions}
              sizeTierOptions={sizeTierOptions}
              qualityOptions={qualityOptions}
              sizeSummary={sizeSummary}
              ratio={ratio}
              setRatio={setRatio}
              quality={quality}
              setQuality={setQuality}
              isSizeActive={isSizeActive}
              handleSizeSelect={handleSizeSelect}
              sizeTierHint={sizeTierHint}
            />
          )}

          {/* 契约里 basic 级的其余标量（策略把 steps 等提升为 basic 时出现在这里） */}
          {capabilities?.workflowDriven &&
            comfyBasicScalars.map(renderComfyScalar)}

          {/* 契约状态：读取中显示转圈；读不到时点击重试；**就绪后仍保留入口**。
              缓存键只含工作流文件名、不含文件内容，改过工作流后不会自动重读，
              若此时把按钮隐藏就再没有手动重读的地方（只能切模型再切回）。 */}
          {capabilities?.workflowDriven && (
            <button
              type="button"
              className="ai-drawing-random-count-btn"
              disabled={comfyContractLoading}
              onClick={refreshComfyContract}
              title={
                comfyContractLoading
                  ? t("rightPanel.aiDrawing.workflowContractLoading", {
                      defaultValue: "正在读取工作流参数…",
                    })
                  : comfyControls
                    ? t("rightPanel.aiDrawing.workflowContractReload", {
                        defaultValue:
                          "重新读取工作流参数（改过工作流文件后点这里）",
                      })
                    : t("rightPanel.aiDrawing.workflowContractUnavailable", {
                        defaultValue:
                          "读不到工作流参数（ComfyUI 未启动？），当前只提供提示词；点击重试",
                      })
              }
            >
              {comfyContractLoading ? (
                <Loader2 size={14} strokeWidth={1.8} className="animate-spin" />
              ) : (
                <RefreshCw size={14} strokeWidth={1.8} />
              )}
            </button>
          )}

          {/* 数量：工作流由模板决定出图张数，改不了就别显示（显示一个改不动的
              控件只会让用户以为它生效）。 */}
          {capabilities?.workflowDriven ? null : (
            <label className="ai-drawing-param">
              <span className="ai-drawing-param-label">
                {t("rightPanel.aiDrawing.count")}
              </span>
              <div className="ai-drawing-count-group">
                <CustomSelect
                  value={String(count)}
                  options={[
                    ...countOptions.map((value) => ({
                      value: String(value),
                      label: t("toolCall.imagegen.countParam", {
                        defaultValue: "{{count}} images",
                        values: { count: value },
                      }),
                    })),
                    ...(capabilities?.supportsMultiCount !== false
                      ? [
                          {
                            value: "random",
                            label: t("rightPanel.aiDrawing.countRandom", {
                              defaultValue: "随机 (1~8)",
                            }),
                          },
                        ]
                      : []),
                  ]}
                  disabled={
                    capabilities ? !capabilities.supportsMultiCount : false
                  }
                  title={
                    capabilities && !capabilities.supportsMultiCount
                      ? t("rightPanel.aiDrawing.modelSingleCount")
                      : undefined
                  }
                  onChange={(value) => {
                    if (value === "random") {
                      randomizeCount();
                    } else {
                      setCount(Number(value));
                    }
                  }}
                  portal
                />
                {capabilities?.supportsMultiCount !== false && (
                  <button
                    type="button"
                    className="ai-drawing-random-count-btn"
                    onClick={randomizeCount}
                    title={t("rightPanel.aiDrawing.randomCountHint", {
                      defaultValue: "随机抽取 1~8 张",
                    })}
                  >
                    <Dices size={14} strokeWidth={1.8} />
                  </button>
                )}
              </div>
            </label>
          )}

          {/* 流式预览（是否开启流）：模型不支持时隐藏（如 xAI Grok） */}
          {capabilities?.supportsStream !== false && (
            <label
              className={`ai-drawing-param ai-drawing-param-stream toggle-switch${
                effectiveStream ? " is-active" : ""
              }${streamDisabled ? " is-disabled" : ""}`}
              title={
                streamDisabled
                  ? count > 1
                    ? t("rightPanel.aiDrawing.streamOffCount")
                    : t("rightPanel.aiDrawing.streamOffRef")
                  : undefined
              }
            >
              <input
                type="checkbox"
                checked={effectiveStream}
                disabled={streamDisabled}
                onChange={(event) => setStream(event.target.checked)}
              />
              <span className="toggle-slider" aria-hidden="true" />
              <span className="ai-drawing-param-label">
                {t("rightPanel.aiDrawing.stream")}
              </span>
            </label>
          )}

          <button
            type="button"
            className={`ai-drawing-advanced-toggle${
              showAdvanced ? " open" : ""
            }`}
            onClick={() => setShowAdvanced((open) => !open)}
          >
            <span>{t("rightPanel.aiDrawing.advanced")}</span>
            <ChevronRight
              size={12}
              strokeWidth={1.8}
              className={showAdvanced ? "rotate-90" : ""}
            />
          </button>
        </div>

        {/* 高级参数（按渠道协议 + 模型能力分别显示） */}
        {showAdvanced && (
          <div className="ai-drawing-advanced">
            {isGemini ? (
              <>
                {capabilities?.supportsThinking ? (
                  <label className="ai-drawing-param">
                    <span className="ai-drawing-param-label">
                      {t("rightPanel.aiDrawing.thinkingLevel")}
                    </span>
                    <CustomSelect
                      value={thinkingLevel}
                      options={(capabilities?.thinkingOptions ?? []).map(
                        (option) => ({
                          value: option.value,
                          label: t(option.labelKey),
                        }),
                      )}
                      onChange={setThinkingLevel}
                      portal
                    />
                  </label>
                ) : null}
                <label className="ai-drawing-param">
                  <span className="ai-drawing-param-label">
                    {t("rightPanel.aiDrawing.personGeneration")}
                  </span>
                  <CustomSelect
                    value={personGeneration}
                    options={PERSON_OPTIONS.map((option) => ({
                      value: option.value,
                      label: t(option.labelKey),
                    }))}
                    onChange={setPersonGeneration}
                    portal
                  />
                </label>
                {/* Google 搜索 grounding：仅 3.1 Flash + 3 Pro 支持（Lite / 2.5 隐藏） */}
                {capabilities?.supportsWebSearch !== false ? (
                  <label
                    className={`ai-drawing-param ai-drawing-param-stream toggle-switch${
                      webSearch ? " is-active" : ""
                    }`}
                  >
                    <input
                      type="checkbox"
                      checked={webSearch}
                      onChange={(event) => setWebSearch(event.target.checked)}
                    />
                    <span className="toggle-slider" aria-hidden="true" />
                    <span className="ai-drawing-param-label">
                      {t("rightPanel.aiDrawing.webSearch")}
                    </span>
                  </label>
                ) : null}
                {/* Gemini 3 系列输出格式（response_format mime_type：png/jpeg） */}
                {capabilities?.supportsOutputFormat !== false ? (
                  <label className="ai-drawing-param">
                    <span className="ai-drawing-param-label">
                      {t("rightPanel.aiDrawing.outputFormat")}
                    </span>
                    <CustomSelect
                      value={outputFormat}
                      options={[
                        {
                          value: "",
                          label: t("rightPanel.aiDrawing.formatDefault"),
                        },
                        {
                          value: "png",
                          label: t("rightPanel.aiDrawing.formatPng"),
                        },
                        {
                          value: "jpeg",
                          label: t("rightPanel.aiDrawing.formatJpeg"),
                        },
                      ]}
                      onChange={setOutputFormat}
                      portal
                    />
                  </label>
                ) : null}
                {capabilities?.supportsImageSearch ? (
                  <label
                    className={`ai-drawing-param ai-drawing-param-stream toggle-switch${
                      imageSearch ? " is-active" : ""
                    }`}
                  >
                    <input
                      type="checkbox"
                      checked={imageSearch}
                      onChange={(event) => setImageSearch(event.target.checked)}
                    />
                    <span className="toggle-slider" aria-hidden="true" />
                    <span className="ai-drawing-param-label">
                      {t("rightPanel.aiDrawing.imageSearch")}
                    </span>
                  </label>
                ) : null}
              </>
            ) : (
              <>
                {/* OpenAI 系高级参数：按模型能力逐项裁剪（dall-e 家族 / grok 等不支持项自动隐藏） */}
                {capabilities?.supportsOutputFormat !== false ? (
                  <label className="ai-drawing-param">
                    <span className="ai-drawing-param-label">
                      {t("rightPanel.aiDrawing.outputFormat")}
                    </span>
                    <CustomSelect
                      value={outputFormat}
                      options={OPENAI_FORMAT_OPTIONS.map((option) => ({
                        value: option.value,
                        label: t(option.labelKey),
                      }))}
                      onChange={setOutputFormat}
                      portal
                    />
                  </label>
                ) : null}
                {capabilities?.supportsCompression !== false ? (
                  <label className="ai-drawing-param">
                    <span className="ai-drawing-param-label">
                      {t("rightPanel.aiDrawing.compression")}
                    </span>
                    <CustomSelect
                      value={outputCompression}
                      options={COMPRESSION_OPTIONS.map((option) => ({
                        value: option.value,
                        label: t(option.labelKey),
                      }))}
                      onChange={setOutputCompression}
                      portal
                    />
                  </label>
                ) : null}
                {capabilities?.supportsBackground !== false ? (
                  <label className="ai-drawing-param">
                    <span className="ai-drawing-param-label">
                      {t("rightPanel.aiDrawing.background")}
                    </span>
                    <CustomSelect
                      value={background}
                      options={BACKGROUND_OPTIONS.map((option) => ({
                        value: option.value,
                        label: t(option.labelKey),
                        disabled:
                          option.value === "transparent" &&
                          (capabilities
                            ? !capabilities.supportsTransparent
                            : false),
                      }))}
                      onChange={setBackground}
                      portal
                    />
                  </label>
                ) : null}
                {capabilities?.supportsFidelity !== false ? (
                  <label className="ai-drawing-param">
                    <span className="ai-drawing-param-label">
                      {t("rightPanel.aiDrawing.fidelity")}
                    </span>
                    <CustomSelect
                      value={inputFidelity}
                      options={FIDELITY_OPTIONS.map((option) => ({
                        value: option.value,
                        label: t(option.labelKey),
                      }))}
                      onChange={setInputFidelity}
                      portal
                    />
                  </label>
                ) : null}
              </>
            )}
            {/* ComfyUI 工作流：契约里 advanced 级的参数（steps / cfg …），
                与负向词一样「留空 = 沿用模板」，占位符显示模板当前值。 */}
            {capabilities?.workflowDriven &&
              comfyAdvancedScalars.map(renderComfyScalar)}
            {capabilities?.workflowDriven && comfyControls?.negativeWritable ? (
              <label className="ai-drawing-param ai-drawing-param-negative">
                <span className="ai-drawing-param-label">
                  {t("rightPanel.aiDrawing.workflowNegative", {
                    defaultValue: "负向词",
                  })}
                </span>
                <textarea
                  className="ai-drawing-negative-input"
                  value={comfyNegative}
                  rows={2}
                  placeholder={
                    comfyControls.negativeTemplate
                      ? t("rightPanel.aiDrawing.workflowNegativeTemplate", {
                          defaultValue: "留空沿用模板：{{value}}",
                          values: { value: comfyControls.negativeTemplate },
                        })
                      : t("rightPanel.aiDrawing.workflowTemplateDefault", {
                          defaultValue: "沿用模板",
                        })
                  }
                  onChange={(event) => setComfyNegative(event.target.value)}
                />
              </label>
            ) : null}
            {/* 结构化布局（MOSS 布局板）：参数栏只放缩略图与入口，
                真正的拖框编辑在大弹窗里 —— 400px 宽的面板没法精确分区。 */}
            {capabilities?.workflowDriven && comfyControls?.layout ? (
              <div className="ai-drawing-param">
                <span className="ai-drawing-param-label">
                  {t("rightPanel.aiDrawing.layout.field", {
                    defaultValue: "布局",
                  })}
                </span>
                <div className="ai-drawing-layout-entry">
                  <div
                    className="ai-drawing-layout-thumb"
                    style={{
                      aspectRatio: `${comfyLayoutCanvasSize.width} / ${comfyLayoutCanvasSize.height}`,
                    }}
                    aria-hidden="true"
                  >
                    {(comfyLayout?.items ?? []).map((item, index) => {
                      const [x1, y1, x2, y2] = item.box;
                      return (
                        <span
                          key={index}
                          style={{
                            left: `${(x1 / comfyLayoutCanvasSize.width) * 100}%`,
                            top: `${(y1 / comfyLayoutCanvasSize.height) * 100}%`,
                            width: `${((x2 - x1) / comfyLayoutCanvasSize.width) * 100}%`,
                            height: `${((y2 - y1) / comfyLayoutCanvasSize.height) * 100}%`,
                          }}
                        />
                      );
                    })}
                  </div>
                  <span className="ai-drawing-layout-entry-state">
                    {comfyLayout
                      ? t("rightPanel.aiDrawing.layout.stateCustom", {
                          defaultValue: "自定义布局 · {{count}} 个区块",
                          values: { count: comfyLayout.items.length },
                        })
                      : t("rightPanel.aiDrawing.layout.stateTemplate", {
                          defaultValue: "使用工作流模板布局",
                        })}
                  </span>
                  <button
                    type="button"
                    onClick={() => setLayoutEditorOpen(true)}
                  >
                    {t("rightPanel.aiDrawing.layout.edit", {
                      defaultValue: "编辑布局",
                    })}
                  </button>
                  {comfyLayout ? (
                    <button type="button" onClick={() => setComfyLayout(null)}>
                      {t("rightPanel.aiDrawing.layout.useTemplate", {
                        defaultValue: "改用模板",
                      })}
                    </button>
                  ) : null}
                </div>
              </div>
            ) : null}
            {/* 种子：按模型能力显示（dall-e 家族 / grok 不支持，隐藏）。
                工作流模式下工作台留空 = 每次显式注入随机种子（出新图），
                填写则固定；Agent 侧「省略 = 沿用模板」的 API 语义不变。 */}
            {capabilities?.supportsSeed !== false && (
              <label className="ai-drawing-param">
                <span className="ai-drawing-param-label">
                  {t("rightPanel.aiDrawing.seed")}
                </span>
                <input
                  type="number"
                  className="ai-drawing-seed-input"
                  value={seed}
                  placeholder={
                    capabilities?.workflowDriven
                      ? comfyControls
                        ? t(
                            "rightPanel.aiDrawing.seedPlaceholderWorkflowRandom",
                            {
                              defaultValue: "留空随机",
                            },
                          )
                        : // 契约未就绪时 resolveRequestSeed 不注入随机种子：
                          // 留空实际是沿用模板，文案必须跟着说实话。
                          t("rightPanel.aiDrawing.seedPlaceholderWorkflow", {
                            defaultValue: "留空沿用工作流",
                          })
                      : t("rightPanel.aiDrawing.seedPlaceholder")
                  }
                  title={
                    capabilities?.workflowDriven
                      ? t("rightPanel.aiDrawing.seedHintWorkflowRandom", {
                          defaultValue:
                            "留空时每次生成都用新的随机种子（实际值见结果参数）；填写则固定，便于复现",
                        })
                      : t("rightPanel.aiDrawing.seedHint")
                  }
                  onChange={(event) => setSeed(event.target.value)}
                  aria-invalid={seedInputError !== null}
                />
                {seedInputError ? (
                  <span className="ai-drawing-seed-error" role="alert">
                    {seedInputError}
                  </span>
                ) : null}
              </label>
            )}
          </div>
        )}

        {/* 上传导入提示（成功/失败，自动消失） */}
        {importNotice && (
          <div
            className={`ai-drawing-import-notice ai-drawing-import-notice-${importNotice.kind}`}
          >
            {importNotice.kind === "ok" ? (
              <CheckCircle2 size={13} strokeWidth={1.8} />
            ) : (
              <AlertCircle size={13} strokeWidth={1.8} />
            )}
            <span>{importNotice.text}</span>
          </div>
        )}

        {/* 工作流本次实际生效的种子（后端从注入后的图读回，不是回显请求）：
            工作台留空时会注入随机种子，必须让用户能一键固定它来复现。 */}
        {lastResultSeed !== undefined && (
          <div className="ai-drawing-import-notice ai-drawing-import-notice-ok">
            <Dices size={13} strokeWidth={1.8} />
            <span>
              {t("rightPanel.aiDrawing.workflowLastSeed", {
                defaultValue: "本次种子 {{seed}}",
                values: { seed: String(lastResultSeed) },
              })}
            </span>
            {!lastResultSeedPinnable ? null : seed.trim() !==
              String(lastResultSeed) ? (
              <button
                type="button"
                className="ai-drawing-negative-clear"
                title={t("rightPanel.aiDrawing.workflowPinSeedHint", {
                  defaultValue:
                    "填入种子框；之后每次生成都用这个种子，便于复现或只改其他参数",
                })}
                onClick={() => setSeed(String(lastResultSeed))}
              >
                {t("rightPanel.aiDrawing.workflowPinSeed", {
                  defaultValue: "固定此种子",
                })}
              </button>
            ) : (
              <button
                type="button"
                className="ai-drawing-negative-clear"
                title={t("rightPanel.aiDrawing.workflowUnpinSeedHint", {
                  defaultValue: "清空种子框，恢复每次随机",
                })}
                onClick={() => setSeed("")}
              >
                {t("rightPanel.aiDrawing.workflowUnpinSeed", {
                  defaultValue: "恢复随机",
                })}
              </button>
            )}
          </div>
        )}

        {/* 本次生成结果（画布区：占据剩余空间，支持先渲染卡片形状再动态模拟渲染） */}
        <div className="ai-drawing-section ai-drawing-canvas">
          {/* 参考图缩略图条：常驻画布区顶部（图生图入口 / 引用号 / 放大 / 移除） */}
          <DrawingRefStrip
            refImages={refImages}
            maxRefLimit={maxRefLimit}
            workflowDriven={capabilities?.workflowDriven === true}
            referenceUnsupported={
              !!capabilities && !capabilities.supportsReference
            }
            onUpload={() => void handleUploadImages()}
            onInsert={insertRefPlaceholder}
            onPreview={(index) => openLightbox(refGalleryItems, index)}
            onRemove={(path) =>
              setRefImages((prev) => prev.filter((item) => item.path !== path))
            }
            renderImage={({ path, alt, className }) => (
              <LibraryImage path={path} alt={alt} className={className} />
            )}
          />
          <DrawingCanvasArea
            isGenerating={isGenerating}
            streamingItems={streamingItems}
            count={count}
            ratio={ratio}
            hasError={hasError}
            errorInfo={errorInfo}
            errorIconComponent={errorIconComponent}
            showErrorSettingsButton={showErrorSettingsButton}
            onOpenImageGenSettings={onOpenImageGenSettings}
            resultRawText={resultRawText}
            resultItems={resultItems}
            lastDurationMs={lastDurationMs}
            saving={saving}
            handleSaveAll={handleSaveAll}
            handleSaveOne={handleSaveOne}
            openLightbox={openLightbox}
            showEmptyHint={showEmptyHint}
            onPickExamplePrompt={(example) => {
              setPrompt(example);
              promptEditorRef.current?.focus();
            }}
            handleGenerate={handleGenerate}
            errorHintKey={errorHintKey}
            renderLibraryImage={({ path, src, alt, onClick }) => (
              <LibraryImage
                path={path}
                src={src}
                alt={alt}
                loading="lazy"
                onClick={onClick}
              />
            )}
          />
        </div>

        {/* 图库历史与删除弹窗 */}
        <DrawingHistorySection
          historyCollapsed={historyCollapsed}
          setHistoryCollapsed={setHistoryCollapsed}
          library={library}
          filteredLibrary={filteredLibrary}
          visibleLibrary={visibleLibrary}
          historyQuery={historyQuery}
          setHistoryQuery={setHistoryQuery}
          loadLibrary={loadLibrary}
          hasMoreLibrary={hasMoreLibrary}
          handleLoadMore={handleLoadMore}
          handleUseAsReference={handleUseAsReference}
          onCopyImage={handleCopyHistoryImage}
          handleDelete={handleDelete}
          deleteTarget={deleteTarget}
          setDeleteTarget={setDeleteTarget}
          confirmDelete={confirmDelete}
          openLightbox={openLightbox}
          proxyForLibraryPath={proxyForLibraryPath}
          formatTime={formatTime}
          renderLibraryImage={({
            path,
            src,
            alt,
            title,
            className,
            loading,
            onClick,
          }) => (
            <LibraryImage
              path={path}
              src={src}
              alt={alt}
              title={title}
              className={className}
              loading={loading}
              onClick={onClick}
            />
          )}
        />
      </div>

      {/* 灯箱 */}
      <DrawingLightbox
        lightbox={lightbox}
        closeLightbox={closeLightbox}
        lightboxStep={lightboxStep}
        saving={saving}
        handleSaveOne={handleSaveOne}
        handleUseAsReference={handleUseAsReference}
        formatTime={formatTime}
        renderLibraryImage={({ path, src, alt }) => (
          <LibraryImage path={path} src={src} alt={alt} />
        )}
      />

      {/* 布局编辑器（大弹窗）：画布拖框与 JSON 共用同一份草稿 */}
      {comfyControls?.layout ? (
        <DrawingLayoutEditor
          open={layoutEditorOpen}
          layout={comfyLayout ?? { items: [] }}
          size={comfyLayoutCanvasSize}
          onApply={(next) => {
            setComfyLayout(next);
            setLayoutEditorOpen(false);
          }}
          onClose={() => setLayoutEditorOpen(false)}
        />
      ) : null}
    </div>
  );
}
