import { memo, useEffect, useRef, useState, type ReactNode } from "react";
import {
  Check,
  ChevronDown,
  Copy,
  FileDown,
  Image as ImageIcon,
  Images,
  RefreshCw,
  Sparkles,
  Trash2,
} from "lucide-react";
import { drawingText } from "./drawingWorkbenchText";
import { useI18n } from "../../i18n";
import type { DrawingGalleryItem, DrawingLibraryRecord } from "./drawingTypes";

/** 历史区使用的图库记录（与工作台图库列表同构）。 */
export type DrawingHistoryRecord = DrawingLibraryRecord;

export type DrawingHistorySectionProps = {
  readRun: (
    imageId: string,
    action: "view" | "restore" | "export",
  ) => Promise<void>;
  historyCollapsed: boolean;
  setHistoryCollapsed: (fn: (prev: boolean) => boolean) => void;
  library: DrawingLibraryRecord[];
  filteredLibrary: DrawingLibraryRecord[];
  visibleLibrary: DrawingLibraryRecord[];
  historyQuery: string;
  setHistoryQuery: (query: string) => void;
  loadLibrary: () => Promise<void>;
  hasMoreLibrary: boolean;
  handleLoadMore: () => void;
  /** 以该图作为参考图重生成：只需路径 / MIME / 提示词。 */
  handleUseAsReference: (
    record: Pick<DrawingLibraryRecord, "relativePath" | "mimeType" | "prompt">,
  ) => void;
  /** 请求删除：调用方仅需要 id 与路径（弹窗据此渲染缩略图）。 */
  handleDelete: (
    record: Pick<DrawingLibraryRecord, "id" | "relativePath">,
  ) => void;
  /** 复制该图到系统剪贴板；返回是否成功（用于按钮「已复制」反馈）。 */
  onCopyImage: (
    record: Pick<DrawingLibraryRecord, "relativePath">,
  ) => Promise<boolean>;
  deleteTarget: Pick<DrawingLibraryRecord, "id" | "relativePath"> | null;
  setDeleteTarget: (
    target: Pick<DrawingLibraryRecord, "id" | "relativePath"> | null,
  ) => void;
  confirmDelete: (
    record: Pick<DrawingLibraryRecord, "id" | "relativePath">,
  ) => Promise<void>;
  openLightbox: (items: DrawingGalleryItem[], index: number) => void;
  proxyForLibraryPath: (relativePath: string) => string;
  formatTime: (iso: string) => string;
  renderLibraryImage: (props: {
    path?: string;
    src?: string;
    alt: string;
    title?: string;
    className?: string;
    loading?: "lazy" | "eager";
    onClick?: () => void;
  }) => ReactNode;
};

export const DrawingHistorySection = memo(function DrawingHistorySection({
  readRun,
  historyCollapsed,
  setHistoryCollapsed,
  library,
  filteredLibrary,
  visibleLibrary,
  historyQuery,
  setHistoryQuery,
  loadLibrary,
  hasMoreLibrary,
  handleLoadMore,
  handleUseAsReference,
  handleDelete,
  onCopyImage,
  deleteTarget,
  setDeleteTarget,
  confirmDelete,
  openLightbox,
  proxyForLibraryPath,
  formatTime,
  renderLibraryImage,
}: DrawingHistorySectionProps): React.JSX.Element {
  const { t, locale } = useI18n();

  /** 最近一次复制成功的图片 id（1.5s 后还原图标）。 */
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) {
        clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const handleCopyImage = (record: DrawingHistoryRecord): void => {
    void (async () => {
      const ok = await onCopyImage(record);
      if (!ok) {
        return;
      }
      setCopiedId(record.id);
      if (copyTimerRef.current) {
        clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = setTimeout(() => setCopiedId(null), 1500);
    })();
  };

  return (
    <>
      {/* 图库历史（存储） */}
      <div
        className={`ai-drawing-section ai-drawing-history${
          historyCollapsed ? " collapsed" : ""
        }`}
        title={t("rightPanel.aiDrawing.libraryDragHint")}
      >
        <div className="ai-drawing-result-header">
          <span className="ai-drawing-result-title">
            <button
              type="button"
              className="ai-drawing-history-collapse"
              title={
                historyCollapsed
                  ? t("rightPanel.aiDrawing.expand")
                  : t("rightPanel.aiDrawing.collapse")
              }
              aria-expanded={!historyCollapsed}
              onClick={() => setHistoryCollapsed((collapsed) => !collapsed)}
            >
              <ChevronDown size={13} strokeWidth={1.8} />
            </button>
            <Images size={13} strokeWidth={1.8} />
            <span>{t("rightPanel.aiDrawing.history")}</span>
            {library.length > 0 && (
              <span className="ai-drawing-history-count">
                {historyQuery.trim()
                  ? `${filteredLibrary.length} / ${library.length}`
                  : library.length}
              </span>
            )}
          </span>
          <div className="ai-drawing-history-tools">
            {!historyCollapsed && library.length > 0 && (
              <input
                type="text"
                className="ai-drawing-history-search"
                value={historyQuery}
                placeholder={t("rightPanel.aiDrawing.searchHistory")}
                onChange={(event) => setHistoryQuery(event.target.value)}
              />
            )}
            <button
              type="button"
              className="ai-drawing-refresh-btn"
              title={t("rightPanel.aiDrawing.refresh")}
              onClick={() => void loadLibrary()}
            >
              <RefreshCw size={13} strokeWidth={1.8} />
            </button>
          </div>
        </div>

        {historyCollapsed ? null : library.length === 0 ? (
          <div className="ai-drawing-status ai-drawing-status-empty">
            <Images size={18} strokeWidth={1.8} />
            <span>{t("rightPanel.aiDrawing.historyEmpty")}</span>
          </div>
        ) : filteredLibrary.length === 0 ? (
          <div className="ai-drawing-status ai-drawing-status-empty">
            <Images size={18} strokeWidth={1.8} />
            <span>{t("rightPanel.aiDrawing.historyNoMatch")}</span>
          </div>
        ) : (
          <>
            <div className="ai-drawing-library-grid">
              {visibleLibrary.map((record, index) => (
                <div
                  className="ai-drawing-library-item"
                  key={record.id}
                  draggable
                  onDragStart={(event) => {
                    event.dataTransfer.setData(
                      "application/json",
                      JSON.stringify({
                        type: "library-image",
                        path: record.relativePath,
                        mimeType: record.mimeType,
                        name:
                          record.relativePath.split("/").pop() ??
                          record.relativePath,
                      }),
                    );
                    event.dataTransfer.effectAllowed = "copy";
                  }}
                >
                  {renderLibraryImage({
                    path: record.relativePath,
                    alt: record.prompt || record.relativePath,
                    title: `${record.prompt || record.relativePath}\n${formatTime(
                      record.createdAt,
                    )}`,
                    loading: "lazy",
                    onClick: () =>
                      openLightbox(
                        visibleLibrary.map((item) => ({
                          key: item.id,
                          src: proxyForLibraryPath(item.relativePath),
                          record: item,
                        })),
                        index,
                      ),
                  })}
                  {record.profileLabel && record.profileRevision != null && (
                    <span
                      style={{
                        position: "absolute",
                        top: 4,
                        left: 4,
                        maxWidth: "calc(100% - 8px)",
                        boxSizing: "border-box",
                        display: "flex",
                        gap: 4,
                        padding: "2px 5px",
                        borderRadius: 4,
                        background: "rgba(0, 0, 0, 0.75)",
                        color: "white",
                        fontSize: 11,
                        whiteSpace: "nowrap",
                        pointerEvents: "none",
                      }}
                    >
                      <span
                        style={{ overflow: "hidden", textOverflow: "ellipsis" }}
                      >
                        {record.profileLabel}
                      </span>
                      <span>v{record.profileRevision}</span>
                    </span>
                  )}
                  <div
                    className="ai-drawing-library-actions"
                    title={
                      record.profileLabel && record.profileRevision != null
                        ? `${record.profileLabel} v${record.profileRevision}`
                        : undefined
                    }
                  >
                    {record.hasWorkflowSnapshot === false &&
                    record.provider?.toLowerCase() === "comfyui" ? (
                      <small title={drawingText(locale, "noSnapshot")}>
                        {drawingText(locale, "imageOnly")}
                      </small>
                    ) : record.hasWorkflowSnapshot ||
                      record.profileRevision != null ||
                      record.snapshotId ||
                      record.provider?.toLowerCase() === "comfyui" ? (
                      <div className="drawing-run-actions">
                        <button
                          type="button"
                          onClick={() => void readRun(record.id, "restore")}
                        >
                          {drawingText(locale, "restoreDraft")}
                        </button>
                        <div
                          style={{ display: "flex", gap: 2, maxWidth: "100%" }}
                        >
                          <button
                            type="button"
                            onClick={() => void readRun(record.id, "view")}
                          >
                            {drawingText(locale, "originalRun")}
                          </button>
                          <button
                            type="button"
                            title={drawingText(locale, "exportWorkflow")}
                            aria-label={drawingText(locale, "exportWorkflow")}
                            onClick={() => void readRun(record.id, "export")}
                          >
                            <FileDown size={14} aria-hidden="true" />
                          </button>
                        </div>
                      </div>
                    ) : null}
                    <button
                      type="button"
                      className="ai-drawing-img-action"
                      title={t("toolCall.imagegen.refEditTitle", {
                        defaultValue: "Regenerate using this image",
                      })}
                      onClick={() => handleUseAsReference(record)}
                    >
                      <Sparkles size={13} strokeWidth={1.8} />
                    </button>
                    <button
                      type="button"
                      className="ai-drawing-img-action"
                      title={t("toolCall.imagegen.zoom", {
                        defaultValue: "Zoom image",
                      })}
                      onClick={() =>
                        openLightbox(
                          visibleLibrary.map((item) => ({
                            key: item.id,
                            src: proxyForLibraryPath(item.relativePath),
                            record: item,
                          })),
                          index,
                        )
                      }
                    >
                      <ImageIcon size={13} strokeWidth={1.8} />
                    </button>
                    <button
                      type="button"
                      className="ai-drawing-img-action"
                      title={t("toolCall.imagegen.copyImageHint")}
                      aria-label={t("toolCall.imagegen.copyImage")}
                      onClick={() => handleCopyImage(record)}
                    >
                      {copiedId === record.id ? (
                        <Check size={13} strokeWidth={1.8} />
                      ) : (
                        <Copy size={13} strokeWidth={1.8} />
                      )}
                    </button>
                    <button
                      type="button"
                      className="ai-drawing-img-action ai-drawing-delete-btn"
                      title={t("rightPanel.aiDrawing.delete")}
                      onClick={() => handleDelete(record)}
                    >
                      <Trash2 size={13} strokeWidth={1.8} />
                    </button>
                  </div>
                </div>
              ))}
            </div>
            {hasMoreLibrary && (
              <button
                type="button"
                className="ai-drawing-load-more"
                onClick={handleLoadMore}
              >
                {t("rightPanel.aiDrawing.loadMore")}
              </button>
            )}
          </>
        )}
      </div>

      {/* 删除确认弹窗 */}
      {deleteTarget && (
        <div
          className="ai-drawing-delete-dialog"
          role="dialog"
          aria-modal="true"
          aria-label={t("rightPanel.aiDrawing.deleteDialogTitle")}
          onClick={() => setDeleteTarget(null)}
        >
          <div
            className="ai-drawing-delete-dialog-body"
            onClick={(event) => event.stopPropagation()}
          >
            {renderLibraryImage({
              path: deleteTarget.relativePath,
              alt: t("rightPanel.aiDrawing.deleteDialogTitle"),
              className: "ai-drawing-delete-thumb",
            })}
            <p className="ai-drawing-delete-text">
              {t("rightPanel.aiDrawing.deleteDialogBody")}
            </p>
            <div className="ai-drawing-delete-actions">
              <button
                type="button"
                className="ai-drawing-delete-cancel"
                onClick={() => setDeleteTarget(null)}
              >
                {t("rightPanel.aiDrawing.deleteDialogCancel")}
              </button>
              <button
                type="button"
                className="ai-drawing-delete-ok"
                onClick={() => void confirmDelete(deleteTarget)}
              >
                {t("rightPanel.aiDrawing.deleteDialogConfirm")}
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
});
