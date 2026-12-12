//! 执行条件、每次已提交的参数、每个已下载的产物分别记录。不得投影渠道原文或图片数据。
use super::{workflow, CleanupOutcome, ComfyRequestSummary, ImageGenChannel, ImageGenModelItem};
use crate::comfyui::profile::workflow_hash;
use serde_json::{json, Value};
use std::collections::HashMap;

pub(super) struct Conditions<'a> {
    pub channel: &'a ImageGenChannel,
    pub endpoint: &'a str,
    pub model: &'a str,
    pub item: Option<&'a ImageGenModelItem>,
    pub default_size: Option<&'a str>,
    pub workflow_hash: &'a str,
    pub controls: Option<&'a Value>,
    pub workbench: bool,
    pub param_map: &'a HashMap<String, Vec<String>>,
    pub overrides: &'a HashMap<String, Vec<String>>,
}

impl Conditions<'_> {
    pub(super) fn fingerprint(&self) -> napi::Result<String> {
        // 规范化对象键顺序，保留多目标及输出顺序。URL 不含用户信息、查询参数或片段。
        let endpoint = url::Url::parse(self.endpoint)
            .map_err(|_| super::profile_runtime::invalid("invalid ComfyUI endpoint"))?;
        let task = self.item.and_then(|m| m.task_contract.as_ref());
        let hash = workflow_hash(&json!({
            "version":1,
            "provider":"comfyui", "channelId":self.channel.id.trim(),
            "endpoint":[endpoint.origin().ascii_serialization(), endpoint.path().trim_end_matches('/')],
            "model":self.item.map_or(self.model, |m| m.model.trim()),
            "profileId":self.item.map(|m| m.id.trim()),
            "defaultSize":self.default_size,
            "supportedRatios":self.item.map(|m| m.supported_ratios.trim()),
            "supportedResolutions":self.item.map(|m| m.supported_resolutions.trim()),
            "workflowHash":self.workflow_hash,
            "workbench":self.workbench,
            "agentControls":self.item.and_then(|m| m.agent_controls.as_ref()),
            "effectiveControls":self.controls,
            "paramMap":self.param_map, "overrides":self.overrides,
            "operation":task.and_then(|t| t.get("operation")),
            "inputs":task.and_then(|t| t.get("inputs")),
            "outputs":task.and_then(|t| t.get("outputs")),
            "defaults":task.and_then(|t| t.pointer("/profile/defaults")),
            "revision":task.and_then(|t| t.pointer("/profile/revision")),
        }));
        Ok(hash)
    }

    pub(super) fn check(&self, args: &Value) -> napi::Result<String> {
        let hash = self.fingerprint()?;
        if args
            .get("executionHash")
            .is_some_and(|v| v.as_str() != Some(hash.as_str()))
        {
            return Err(super::profile_runtime::invalid(
                "stale or invalid executionHash; refresh the workflow contract",
            ));
        }
        Ok(hash)
    }
}

#[derive(Default)]
pub(super) struct RunReceipt {
    pub(super) prompt_ids: Vec<String>,
    pub(super) artifacts: Vec<Value>,
    pub(super) requests: Vec<Value>,
    pub(super) cleanup: CleanupOutcome,
    pub(super) request_index: usize,
}

impl RunReceipt {
    pub(super) fn submitted(&mut self, prompt_id: &str, summary: &ComfyRequestSummary) {
        self.prompt_ids.push(prompt_id.to_owned());
        self.requests.push(json!({
            "requestIndex":self.request_index, "promptId":prompt_id,
            "requestedParams":summary.requested, "effectiveParams":summary.effective,
            "appliedParams":summary.applied, "paramDiff":summary.diff,
            "referenceSlots":summary.reference_slots,
        }));
    }

    pub(super) fn record_outputs(
        &mut self,
        request_index: usize,
        outputs: &[workflow::OutputImage],
    ) {
        for (output_index, output) in outputs.iter().enumerate() {
            let node = &output.node;
            let node_id = (!node.is_empty()
                && node.len() <= 128
                && node
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | ':')))
            .then_some(node);
            self.artifacts.push(json!({
                "requestIndex":request_index, "outputIndex":output_index,
                "contentIndex":self.artifacts.len(), "promptId":self.prompt_ids.last(),
                "nodeId":node_id, "mimeType":output.mime,
                "kind":output.kind, "role":output.role,
            }));
        }
    }
}

pub(super) fn js_seed(value: u64) -> Value {
    if value > 9_007_199_254_740_991 {
        json!(value.to_string())
    } else {
        json!(value)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn conditions_are_canonical_and_exclude_channel_credentials() {
        let mut channel = ImageGenChannel {
            id: "local".into(),
            api_key: "unused".into(),
            ..Default::default()
        };
        let mut item = ImageGenModelItem {
            id: "entry".into(),
            model: "m".into(),
            ..Default::default()
        };
        let map = HashMap::from([("steps".to_owned(), vec!["4.steps".to_owned()])]);
        let hash = |channel: &ImageGenChannel,
                    item: &ImageGenModelItem,
                    graph: &str,
                    size: &str,
                    args: &Value| {
            Conditions {
                channel,
                item: Some(item),
                endpoint: "http://localhost:8188",
                model: "m",
                default_size: Some(size),
                workflow_hash: graph,
                workbench: false,
                controls: item.agent_controls.as_ref(),
                param_map: &map,
                overrides: &map,
            }
            .check(args)
        };
        let expected = hash(&channel, &item, "graph", "512x512", &json!({})).unwrap();
        assert_eq!(expected.len(), 64);
        let pin = json!({"executionHash":expected});
        channel.api_key = "different".into();
        assert_eq!(
            hash(&channel, &item, "graph", "512x512", &pin).unwrap(),
            expected
        );
        assert!(hash(&channel, &item, "graph", "768x512", &pin).is_err());
        assert!(hash(&channel, &item, "changed", "512x512", &pin).is_err());
        for field in ["channel", "model", "ratios", "pixels", "controls", "output"] {
            let mut c = channel.clone();
            let mut m = item.clone();
            match field {
                "channel" => c.id = "another".into(),
                "model" => m.model = "another".into(),
                "ratios" => m.supported_ratios = "1:1".into(),
                "pixels" => m.supported_resolutions = "512x512".into(),
                "controls" => m.agent_controls = Some(json!({"steps":{"max":12}})),
                _ => m.task_contract = Some(json!({"outputs":{"nodeIds":["6"]}})),
            }
            assert_eq!(
                hash(&c, &m, "graph", "512x512", &pin).unwrap_err().status,
                napi::Status::InvalidArg
            );
        }
        item.task_contract = Some(json!({"outputs":{"nodeIds":["7"],"adapter":"image"}}));
        let a = hash(&channel, &item, "graph", "512x512", &json!({})).unwrap();
        item.task_contract = Some(json!({"outputs":{"adapter":"image","nodeIds":["7"]}}));
        assert_eq!(
            hash(&channel, &item, "graph", "512x512", &json!({})).unwrap(),
            a
        );
    }
}
