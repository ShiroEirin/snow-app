import { useI18n } from "../../../../i18n";
import {
  hasImageGenVersion,
  historyRows,
  historyText,
} from "./imagegenHistory";
import type { ImageGenVersionMode } from "./imagegenRun";
import type { ParsedImageGenResult } from "./imagegenUtils";

type Props = {
  result: ParsedImageGenResult;
  workflowRequest: boolean;
  failed?: string;
  slotLabel?: string;
  disabled?: boolean;
  onRun: (version: ImageGenVersionMode) => void;
};

/** 按调用（不是图片序号）展示；未保存工作流时指纹只能核对，不能还原。 */
export const ImageGenHistoryPanel = ({
  result,
  workflowRequest,
  failed,
  slotLabel,
  disabled,
  onRun,
}: Props): React.JSX.Element | null => {
  const { t, locale } = useI18n();
  const { history } = result;
  const workflow =
    history ||
    workflowRequest ||
    (result.type === "success" && result.effectiveParams?.workflow);
  const retry = failed !== undefined || result.type === "error";
  if (!workflow && !retry) return null;
  const text = historyText(locale);
  const checked = hasImageGenVersion(history);
  const rows = history ? historyRows(history, locale) : [];
  const label = history?.profileLabel ?? history?.profileId;
  const summary = [
    slotLabel,
    label && `${text.profile}: ${label}`,
    history?.profileRevision !== undefined &&
      `${text.revision}: ${history.profileRevision}`,
    history?.workflowHash?.slice(0, 12),
  ]
    .filter(Boolean)
    .join(" · ");
  return (
    <div style={{ overflowWrap: "anywhere", fontSize: "0.9em" }}>
      {rows.length ? (
        <details className="tool-call-imagegen-workflow-details">
          <summary>{summary || t("toolCall.imagegen.workflowDetails")}</summary>
          {rows.map(([key, value]) => (
            <div key={key}>
              {key}: <code>{value}</code>
            </div>
          ))}
        </details>
      ) : slotLabel ? (
        <strong>{slotLabel}</strong>
      ) : null}
      {failed !== undefined ? (
        <div role="alert" className="tool-call-error">
          {text.failed}: {failed}
        </div>
      ) : null}
      {workflow ? <div>{checked ? text.hint : text.missing}</div> : null}
      <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
        {checked || retry ? (
          <button
            type="button"
            className="tool-call-imagegen-retry"
            disabled={disabled}
            onClick={() => onRun("checked")}
          >
            {checked ? text.checked : t("toolCall.imagegen.retry")}
          </button>
        ) : null}
        {workflow ? (
          <button
            type="button"
            className="tool-call-imagegen-download-all"
            disabled={disabled}
            onClick={() => {
              if (window.confirm(text.confirm)) onRun("latest");
            }}
          >
            {text.latest}
          </button>
        ) : null}
      </div>
    </div>
  );
};
