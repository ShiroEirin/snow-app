//! 工作流身份和设置页发现。候选只描述可映射的落点，不提供默认值，也不授予写权限。

use std::borrow::Cow;
use std::collections::HashSet;

use serde_json::Value;

/// 对完整 API 图计算指纹。递归排序对象键（包括数组中的对象），保留数组顺序和数值类型。
pub fn workflow_hash(graph: &Value) -> String {
    let mut canonical = graph.clone();
    canonical.sort_all_objects();
    blake3::hash(canonical.to_string().as_bytes())
        .to_hex()
        .to_string()
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OutputNode {
    pub id: String,
    pub node_type: String,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Candidate {
    pub path: String,
    pub node_type: String,
    #[serde(rename = "type")]
    pub value_type: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ambiguity: Option<&'static str>,
}

/// 连线按 ComfyUI API 形式识别。即便上游节点缺失也不能把坏连线当作数组控件。
pub(super) fn link_source(value: &Value) -> Option<&str> {
    let [source, slot] = value.as_array()?.as_slice() else {
        return None;
    };
    slot.as_i64()?;
    source.as_str()
}

fn is_output(class: &str, info: Option<&Value>) -> bool {
    if info
        .and_then(|info| info.get(class))
        .and_then(|entry| entry.get("output_node"))
        .and_then(Value::as_bool)
        == Some(true)
    {
        return true;
    }
    // 离线时只认明确的终止节点，不能把任意无下游的孤立节点当输出。
    let key = class
        .chars()
        .filter(char::is_ascii_alphanumeric)
        .collect::<String>()
        .to_ascii_lowercase();
    [
        "saveimage",
        "imagesave",
        "previewimage",
        "saveanimated",
        "savevideo",
        "videosave",
        "previewvideo",
        "savewebm",
        "videocombine",
        "saveaudio",
        "previewaudio",
        "savegif",
        "savewebp",
    ]
    .iter()
    .any(|kind| key.contains(kind))
}

/// `output_nodes` 保留可供改选的全部终点，`graph` 只用于分析，绝不替换提交模板。
pub struct WorkflowScope<'a> {
    pub graph: Cow<'a, Value>,
    pub output_nodes: Vec<OutputNode>,
}

impl<'a> WorkflowScope<'a> {
    pub fn new(graph: &'a Value, info: Option<&Value>, task: Option<&Value>) -> Self {
        let mut output_nodes = Vec::new();
        let Some(nodes) = graph.as_object() else {
            return Self {
                graph: Cow::Borrowed(graph),
                output_nodes,
            };
        };
        for (id, node) in nodes {
            let Some(class) = node.get("class_type").and_then(Value::as_str) else {
                continue;
            };
            if is_output(class, info) {
                output_nodes.push(OutputNode {
                    id: id.clone(),
                    node_type: class.to_owned(),
                });
            }
        }
        output_nodes.sort_by(|a, b| a.id.cmp(&b.id));
        let selected = task
            .and_then(|task| task.pointer("/outputs/nodeIds"))
            .map(|ids| {
                ids.as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(Value::as_str)
                    .map(str::trim)
                    .collect::<HashSet<_>>()
            });
        // 老版无输出的片段仍可推导语义；失效的显式选择则不能退回全图。
        if output_nodes.is_empty() && selected.is_none() {
            return Self {
                graph: Cow::Borrowed(graph),
                output_nodes,
            };
        }
        let preview = |node: &OutputNode| node.node_type.to_ascii_lowercase().contains("preview");
        let only_previews = output_nodes.iter().all(preview);
        let mut stack: Vec<&str> = output_nodes
            .iter()
            .filter(|node| match &selected {
                Some(ids) => ids.contains(node.id.as_str()),
                None => only_previews || !preview(node),
            })
            .map(|node| node.id.as_str())
            .collect();
        let mut active = HashSet::new();
        while let Some(id) = stack.pop() {
            if !nodes.contains_key(id) || !active.insert(id) {
                continue;
            }
            if let Some(inputs) = nodes[id].get("inputs").and_then(Value::as_object) {
                stack.extend(inputs.values().filter_map(link_source));
            }
        }
        let graph = if active.len() == nodes.len() {
            Cow::Borrowed(graph)
        } else {
            Cow::Owned(Value::Object(
                nodes
                    .iter()
                    .filter(|(id, _)| active.contains(id.as_str()))
                    .map(|(id, node)| (id.clone(), node.clone()))
                    .collect(),
            ))
        };
        Self {
            graph,
            output_nodes,
        }
    }

    pub fn candidates(&self, info: Option<&Value>) -> Vec<Candidate> {
        self.candidates_for(info, &super::policy::ControlPolicy::default())
    }

    /// 采样器不是普通候选；只认该工作流对真实字段的显式授权，不接受别名代授权。
    pub fn candidates_for(
        &self,
        info: Option<&Value>,
        policy: &super::policy::ControlPolicy,
    ) -> Vec<Candidate> {
        let mut candidates = Vec::new();
        if self.output_nodes.is_empty() {
            return candidates;
        }
        let Some(nodes) = self.graph.as_object() else {
            return candidates;
        };
        let stages = super::convert::sampler_nodes(nodes);
        for (id, node) in nodes {
            let ambiguity = (stages.len() > 1 && stages.iter().any(|(stage, _)| *stage == id))
                .then_some(super::convert::AMBIGUOUS_SAMPLERS);
            let Some(class) = node.get("class_type").and_then(Value::as_str) else {
                continue;
            };
            if id.contains('.') || !valid_segment(id) || is_output(class, info) {
                continue;
            }
            let Some(inputs) = node.get("inputs").and_then(Value::as_object) else {
                continue;
            };
            for (name, value) in inputs {
                if !name.split('.').all(valid_segment)
                    || value.is_null()
                    || link_source(value).is_some()
                {
                    continue;
                }
                // 保留 Autogrow 的整个扁平键；真实键以 inputs 开头时需额外一层路径前缀。
                let path = if name
                    .split('.')
                    .next()
                    .is_some_and(|s| s.eq_ignore_ascii_case("inputs"))
                {
                    format!("{id}.inputs.{name}")
                } else {
                    format!("{id}.{name}")
                };
                let image = class.contains("LoadImage") && name == "image" && value.is_string();
                // 文字内容（例如 MOSS 的 3/4 构图）不是字段身份。Agent 仍独立过滤示例值。
                let literal_prompt = matches!(
                    name.as_str(),
                    "prompt" | "text" | "text_l" | "text_g" | "negative_prompt"
                ) && value.as_str().is_some_and(|s| {
                    let s = s.trim();
                    !s.starts_with(['/', '\\', '{', '['])
                        && !s.contains("://")
                        && !s.contains(":\\")
                        && !s.contains(":/")
                        && !s.starts_with("Bearer ")
                        && !s.starts_with("sk-")
                        && s.contains(char::is_whitespace)
                });
                if !image
                    && ((unsafe_key(name) && !policy.allows_sampler_field(name))
                        || (!literal_prompt && unsafe_value(value)))
                {
                    continue;
                }
                let value_type = if image {
                    "image".to_owned()
                } else {
                    // 原始输入名不是 imageN 语义，只有上面的加载器才能接收上传。
                    let semantic = if name == "layout" { "layout" } else { "" };
                    super::contract::classify(&self.graph, info, &path, Some(value), semantic).0
                };
                candidates.push(Candidate {
                    path,
                    node_type: class.to_owned(),
                    value_type,
                    ambiguity,
                });
            }
        }
        candidates.sort_by(|a, b| a.path.cmp(&b.path));
        candidates
    }
}

fn valid_segment(s: &str) -> bool {
    !s.is_empty() && s.trim() == s && !s.contains(['/', '\\']) && !s.chars().any(char::is_control)
}

fn unsafe_key(name: &str) -> bool {
    let key = name
        .chars()
        .filter(char::is_ascii_alphanumeric)
        .collect::<String>()
        .to_ascii_lowercase();
    key.is_empty()
        || key.ends_with("key")
        || key.ends_with("dir")
        || key.ends_with("name")
        || matches!(
            key.as_str(),
            "image"
                | "video"
                | "audio"
                | "model"
                | "vae"
                | "clip"
                | "lora"
                | "unet"
                | "prefix"
                | "format"
                | "seedcontrol"
                | "host"
                | "server"
                | "user"
                | "login"
                | "pwd"
        )
        || [
            "file",
            "path",
            "directory",
            "folder",
            "url",
            "uri",
            "endpoint",
            "output",
            "preview",
            "save",
            "upload",
            "download",
            "ckpt",
            "checkpoint",
            "sampler",
            "scheduler",
            "apikey",
            "password",
            "passwd",
            "token",
            "secret",
            "credential",
            "auth",
            "cookie",
            "header",
            "privatekey",
            "accesskey",
            "bearer",
            "session",
            "webhook",
            "proxy",
            "command",
            "script",
        ]
        .iter()
        .any(|word| key.contains(word))
}

pub(super) fn unsafe_value(value: &Value) -> bool {
    match value {
        Value::Object(fields) => fields
            .iter()
            .any(|(key, v)| unsafe_key(key) || unsafe_value(v)),
        Value::Array(items) => items.iter().any(unsafe_value),
        Value::String(text) => {
            let text = text.trim();
            if text.starts_with(['{', '[']) {
                if let Ok(parsed) = serde_json::from_str::<Value>(text) {
                    return unsafe_value(&parsed);
                }
            }
            text.contains(['/', '\\'])
                || text.starts_with("Bearer ")
                || text.starts_with("sk-")
                || text.rsplit_once('.').is_some_and(|(_, ext)| {
                    matches!(
                        ext.to_ascii_lowercase().as_str(),
                        "safetensors"
                            | "ckpt"
                            | "pt"
                            | "pth"
                            | "onnx"
                            | "gguf"
                            | "bin"
                            | "png"
                            | "jpg"
                            | "jpeg"
                            | "webp"
                            | "mp4"
                            | "webm"
                    )
                })
        }
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn prose_with_slashes_is_still_a_prompt_but_not_an_agent_example() {
        let graph = json!({
            "20":{"class_type":"MOSSLayoutBoard","inputs":{"prompt":"portrait, 3/4 view", "path":"/tmp/picture.png"}},
            "21":{"class_type":"SaveImage","inputs":{"images":["20",0]}}
        });
        let map = std::collections::HashMap::from([(
            "prompt".to_string(),
            vec!["20.prompt".to_string()],
        )]);
        let live = crate::comfyui::effective::resolve(&graph, None, &map, None, None).unwrap();
        assert!(live.candidates.iter().any(|c| c.path == "20.prompt"));
        assert!(!live.candidates.iter().any(|c| c.path == "20.path"));
        let public = crate::comfyui::effective::agent_projection(&live.contract);
        let prompt = public.inputs.iter().find(|i| i.name == "prompt").unwrap();
        assert!(prompt.workbench_editable && prompt.agent_writable);
        assert!(prompt.example.is_none());
    }

    #[test]
    fn hash_recursively_orders_keys_but_not_arrays() {
        let graph = json!({"z":[{"b":2,"a":1},3],"a":0});
        assert_eq!(
            workflow_hash(&graph),
            blake3::hash(br#"{"a":0,"z":[{"a":1,"b":2},3]}"#)
                .to_hex()
                .to_string()
        );
        assert_ne!(
            workflow_hash(&graph),
            workflow_hash(&json!({"a":0,"z":[3,{"a":1,"b":2}]}))
        );
    }

    #[test]
    fn cyclic_branches_terminate_and_unconnected_loaders_are_not_candidates() {
        let graph = json!({
            "1":{"class_type":"LoadImage","inputs":{"image":"unused.png"}},
            "2":{"class_type":"Custom","inputs":{"in":["3",0], "inputs.strength":0.4}},
            "3":{"class_type":"Custom","inputs":{"in":["2",0]}},
            "4":{"class_type":"VHS_VideoCombine","inputs":{"images":["2",0],"frame_rate":25}}
        });
        let scope = WorkflowScope::new(&graph, None, None);
        let candidates = scope.candidates(None);
        assert_eq!(candidates.len(), 1);
        let path = &candidates[0].path;
        assert_eq!(path, "2.inputs.inputs.strength");
        assert_eq!(
            super::super::workflow::read_path(&graph, path),
            Some(&json!(0.4))
        );
    }

    #[test]
    fn candidates_are_value_free_and_selected_by_reachable_output() {
        let graph = json!({
            "1":{"class_type":"LoadImage","inputs":{"image":"private.jpg"}},
            "2":{"class_type":"LoadImage","inputs":{"image":"unused.png"}},
            "3":{"class_type":"Edit","inputs":{"images.image_1":["1",0],"x.scale":1,"enabled":false,"words":"hello","list":[1,2],"config":"{\"n\":1}","n":1,
                "api_key":"hidden","auth.token":"hidden","options":{"password":"hidden"},"bad":["missing",0],"scheduler":"normal","sampler_name":"euler","ckpt_name":"m","src":"C:/private","output_dir":"tmp","filename_prefix":"test"}},
            "4":{"class_type":"SaveImage","inputs":{"images":["3",0],"quality":90}},
            "5":{"class_type":"CustomSink","inputs":{"image":["2",0]}},
            "6":{"class_type":"LoadImage","inputs":{"image":"orphan.png"}}
        });
        let info = json!({"CustomSink":{"output_node":true},"Edit":{"input":{"optional":{"x.scale":["FLOAT",{"min":0}]}}}});
        let task = json!({"outputs":{"nodeIds":["4"]}});
        let scope = WorkflowScope::new(&graph, Some(&info), Some(&task));
        assert_eq!(scope.output_nodes.len(), 2);
        let candidates = scope.candidates(Some(&info));
        let types: Vec<_> = candidates
            .iter()
            .map(|c| (c.path.as_str(), c.value_type.as_str()))
            .collect();
        assert_eq!(
            types,
            [
                ("1.image", "image"),
                ("3.config", "object"),
                ("3.enabled", "boolean"),
                ("3.list", "array"),
                ("3.n", "integer"),
                ("3.words", "string"),
                ("3.x.scale", "number")
            ]
        );
        assert_eq!(
            json!(candidates[0]),
            json!({"path":"1.image","nodeType":"LoadImage","type":"image"})
        );
        let stale = json!({"outputs":{"nodeIds":["missing"]}});
        assert!(WorkflowScope::new(&graph, Some(&info), Some(&stale))
            .candidates(Some(&info))
            .is_empty());
    }
}
