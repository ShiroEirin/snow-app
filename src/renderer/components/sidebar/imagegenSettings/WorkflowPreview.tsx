import { useEffect, useState } from "react";
import { useI18n } from "../../../i18n";
import {
  deriveComfyWorkbenchControls,
  parseComfyContract,
} from "../../rightPanel/comfyContract";
import { DrawingWorkflowFields } from "../../rightPanel/DrawingWorkflowFields";
import { profileText } from "./profileMessages";
import {
  readProfileGraph,
  readParamMap,
  rejectedDefault,
} from "./workflowProfile";
import { bindings, missingPrompt } from "./profileBindings";
import { formatJsonObject } from "./utils";
import type { ImageGenModelItem } from "./types";

/** 与提交使用完全相同的只读 describe 参数。每次编辑立即卸载旧结果。 */
export function describeArgs(
  workflow: string,
  endpoint: string,
  paramMap: string,
  item: ImageGenModelItem,
) {
  return [
    workflow,
    endpoint,
    item.paramMap?.trim() || paramMap || undefined,
    formatJsonObject(item.agentControls),
    formatJsonObject(item.taskContract),
  ] as const;
}
export function WorkflowPreview({
  item,
  workflow,
  endpoint,
  paramMap,
}: {
  item?: ImageGenModelItem;
  workflow: string;
  endpoint: string;
  paramMap: string;
}) {
  const t = profileText(useI18n().locale);
  const args = item && describeArgs(workflow, endpoint, paramMap, item);
  return (
    <section className="workflow-profile-preview">
      <strong>{t("preview")}</strong>
      {args && item ? (
        <LiveFields key={JSON.stringify(args)} args={args} item={item} />
      ) : (
        <small>—</small>
      )}
    </section>
  );
}
function LiveFields({
  args,
  item,
}: {
  args: ReturnType<typeof describeArgs>;
  item: ImageGenModelItem;
}) {
  const t = profileText(useI18n().locale);
  const [result, setResult] = useState<{ raw?: string; error?: string }>({});
  const [values, setValues] = useState<Record<string, string>>({});
  const key = JSON.stringify(args);
  useEffect(() => {
    let current = true;
    const timer = window.setTimeout(() => {
      void window.snow
        .describeComfyuiWorkflow(...args)
        .then((raw) => {
          if (current) setResult({ raw });
        })
        .catch((e) => {
          if (current) setResult({ error: String(e) });
        });
    }, 240);
    return () => {
      current = false;
      window.clearTimeout(timer);
    };
    // 参数内容相等时不因父表单重绘而重复请求。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  if (result.error) return <small role="alert">{result.error}</small>;
  if (!result.raw) return <small>{t("loadingPreview")}</small>;
  const graph = readProfileGraph(result.raw);
  const raw = graph?.contractJson;
  const contract = raw && parseComfyContract(raw);
  const task = item.taskContract;
  if (!graph || !contract) return <small role="alert">{t("graphError")}</small>;
  if (graph.workflowHash !== task?.profile?.workflowHash)
    return <small role="alert">{t("version")}</small>;
  if (missingPrompt(item, graph, readParamMap(args[2]) ?? {}))
    return <small role="alert">{t("missingPrompt")}</small>;
  const denied = rejectedDefault(item, raw);
  if (denied)
    return (
      <small role="alert">
        {t("invalidDefault")} · {denied}
      </small>
    );
  const controls = deriveComfyWorkbenchControls(contract, task);
  return (
    <>
      <div className="workflow-profile-line">
        {bindings(raw).map((i) => (
          <code key={i.name}>
            {i.name} · {t("user")}:{" "}
            {t(
              i.workbenchEditable === true
                ? "yes"
                : i.workbenchEditable === false
                  ? "no"
                  : "inherit",
            )}{" "}
            · AI:{" "}
            {t(
              i.agentWritable === true
                ? "yes"
                : i.agentWritable === false
                  ? "no"
                  : "inherit",
            )}
          </code>
        ))}
      </div>
      {controls.visible.has("prompt") && (
        <label>
          prompt
          <textarea rows={2} />
        </label>
      )}
      {controls.negativeWritable && (
        <label>
          negative
          <textarea rows={2} placeholder={controls.negativeTemplate} />
        </label>
      )}
      <div className="workflow-profile-grid">
        {["seed", "width", "height"]
          .filter((name) =>
            name === "seed"
              ? controls.visible.has(name)
              : controls.sizeWritable,
          )
          .map((name) => (
            <label key={name}>
              {name}
              <input type="number" />
            </label>
          ))}
      </div>
      {controls.roles.map((role, i) => (
        <div key={i}>
          image{i ? i + 1 : ""} · {role}
        </div>
      ))}
      <DrawingWorkflowFields
        controls={controls.scalars}
        values={values}
        onChange={(name, value) =>
          setValues((prev) => ({ ...prev, [name]: value }))
        }
      />
    </>
  );
}
