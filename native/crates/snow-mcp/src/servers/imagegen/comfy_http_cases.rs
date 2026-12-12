//! 每个用例使用独立回环端口，不触碰任务数据库或真实工作流库。
use super::{tests::*, *};
#[test]
fn two_stages_have_independent_controls_and_receipts_over_http() {
    let mock = MockComfy::with_outputs(
        isolated_object_info(),
        json!({"7":{
            "images":[{"filename":"animated.png","type":"temp"},{"filename":"spoof.png","type":"output"}],
            "gifs":[{"filename":"mock.png","type":"output"},{"filename":"video.mp4"}]
        }}),
    );
    let mut graph = isolated_template();
    graph["8"] = graph["4"].take();
    graph["4"] = graph["5"].clone();
    graph["4"]["inputs"]["latent_image"] = json!(["8", 0]);
    graph["5"]["inputs"]["latent_image"] = json!(["4", 0]);
    let aliases = json!({"prompt":"2.text","steps":"4.steps","refineSteps":"5.steps",
        "width":"8.width","height":"8.height","seed":"4.seed"});
    let paths = workflow::parse_param_map(&aliases.to_string()).unwrap();
    let derived = crate::comfyui::convert::semantic_param_map(&graph);
    let agent = json!({"refineSteps":{"exposure":"locked","max":12}});
    let task = json!({"operation":"t2i","outputs":{"nodeIds":["7"]},"profile":{
        "workflowHash":crate::comfyui::profile::workflow_hash(&graph),"label":"two stages","revision":1,
        "ui":{"refineSteps":{"editable":true}}
    }});
    let item = ImageGenModelItem {
        id: "test".into(),
        task_contract: Some(task.clone()),
        ..Default::default()
    };
    let exec =
        profile_runtime::Execution::resolve(&json!({}), Some(&item), &graph, [0].into_iter())
            .unwrap();
    let local =
        crate::comfyui::effective::workbench_controls(&graph, &paths, Some(&agent), Some(&task))
            .unwrap();
    let mut receipt = RunReceipt::default();
    test_runtime().block_on(async {
        let client = ComfyUiClient::new(&mock.base_url, Some(10)).await.unwrap();
        for (index, (controls, refine, succeeds)) in [
            (&agent, 8, false),
            (&local, 13, false),
            (&local, 8, true),
            (&local, 9, true),
        ]
        .into_iter()
        .enumerate()
        {
            let policy = ControlPolicy::from_json(Some(controls)).unwrap();
            let locked = locked_targets(&policy, &paths, &derived);
            let extra = json!({"steps":25,"refineSteps":refine});
            let prompt = format!("test {index}");
            let seed = (index == 3).then_some(43);
            receipt.request_index = index;
            let result = run_comfyui_request(
                &client,
                "test",
                &graph,
                &paths,
                &prompt,
                None,
                512,
                512,
                seed,
                &[],
                extra.as_object(),
                Some(10),
                None,
                None,
                true,
                false,
                &policy,
                false,
                Some(&exec),
                &mut receipt,
                false,
                &locked,
                None,
                false,
                &paths,
                &extra,
            )
            .await;
            if !succeeds {
                assert_eq!(result.err().unwrap().status, Status::InvalidArg);
                assert_eq!(mock.prompt_count(), 0);
                continue;
            }
            let (blocks, _, summary) = result.unwrap();
            let body = mock.last_prompt_body();
            assert_eq!(body["prompt"]["4"]["inputs"]["steps"], 25);
            assert_eq!(body["prompt"]["5"]["inputs"]["steps"], refine);
            assert_eq!(body["prompt"]["4"]["inputs"]["seed"], seed.unwrap_or(1));
            assert_eq!(body["prompt"]["2"]["inputs"]["text"], prompt);
            assert_eq!(blocks.len(), 2);
            receipt.record_outputs(index, &summary.outputs);
        }
    });
    assert_eq!(mock.prompt_count(), 2);
    assert_eq!(receipt.requests.len(), 2);
    assert_eq!(
        receipt.requests[0]["effectiveParams"]["seedSource"],
        "template"
    );
    assert_eq!(receipt.requests[1]["requestedParams"]["seed"], 43);
    assert_eq!(receipt.requests[1]["effectiveParams"]["prompt"], "test 3");
    assert!(receipt.requests[1]["appliedParams"]
        .as_array()
        .unwrap()
        .iter()
        .any(|p| p["name"] == "refineSteps" && p["value"] == 9));
    assert_eq!(receipt.artifacts.len(), 4);
    assert_eq!(receipt.artifacts[0]["kind"], "animation");
    assert_eq!(receipt.artifacts[0]["mimeType"], "image/webp");
    assert_eq!(receipt.artifacts[0]["role"], "preview");
    assert_eq!(receipt.artifacts[1]["kind"], "image");
    assert_eq!(receipt.artifacts[1]["role"], "final");
    assert_eq!(receipt.artifacts[2]["requestIndex"], 3);
    assert_eq!(receipt.artifacts[2]["outputIndex"], 0);
}

#[test]
fn http_rejects_unwritable_prompts_and_reserved_aliases() {
    let mock = MockComfy::start();
    let mut graph = isolated_template();
    graph["5"]["inputs"]["noise_seed"] = json!(4);
    graph["5"]["inputs"]["dangling"] = json!(["99", 0]);
    let derived = crate::comfyui::convert::semantic_param_map(&graph);
    let policy = policy(
        json!({"alias":{"exposure":"advanced"},"sampler_name":{"exposure":"advanced"},"scheduler":{"exposure":"advanced"}}),
    );
    test_runtime().block_on(async {
        let client = ComfyUiClient::new(&mock.base_url, Some(10)).await.unwrap();
        for (target, value) in [
            ("", Value::Null),
            ("2.missing", Value::Null),
            ("5.positive", Value::Null),
            ("5.dangling", Value::Null),
            ("5.noise_seed", json!(77)),
            ("4.width", json!(512)),
            ("5.sampler_name", json!("euler")),
            ("5.scheduler", json!("normal")),
        ] {
            let mut paths = isolated_param_map();
            let mut extra = json!({});
            if value.is_null() {
                paths.remove("prompt");
                if !target.is_empty() {
                    paths.insert("prompt".into(), vec![target.into()]);
                }
            } else {
                paths.insert("alias".into(), vec![target.into()]);
                extra["alias"] = value;
            }
            let locked = locked_targets(&policy, &paths, &derived);
            let result = run_comfyui_request(
                &client,
                "test",
                &graph,
                &paths,
                "explicit",
                None,
                512,
                512,
                None,
                &[],
                extra.as_object(),
                Some(10),
                None,
                None,
                true,
                false,
                &policy,
                false,
                None,
                &mut RunReceipt::default(),
                false,
                &locked,
                None,
                false,
                &paths,
                &extra,
            )
            .await;
            assert_eq!(
                result.err().unwrap().status,
                Status::InvalidArg,
                "target {target}"
            );
        }
    });
    assert_eq!(mock.prompt_count(), 0);
}

#[test]
fn stale_execution_hash_stops_before_runtime_or_prompt_http() {
    let mock = MockComfy::start();
    let channel: ImageGenChannel =
        serde_json::from_value(comfy_channel_json(&mock.base_url)).unwrap();
    let service = ImageGenService::new();
    test_runtime().block_on(async {
        for hash in [json!("stale"), json!(null), json!(123)] {
            let args =
                json!({"provider":"mock-comfy","model":"workflow-open","executionHash":hash});
            let err = service
                .generate_comfyui(
                    &args,
                    &channel,
                    &["explicit"],
                    "workflow-open",
                    &None,
                    &None,
                    &mock.base_url,
                    1,
                    &[&[]],
                    None,
                    Some(10),
                    false,
                )
                .await
                .unwrap_err();
            assert_eq!(err.status, Status::InvalidArg);
            assert!(err.reason.contains("executionHash"));
        }
    });
    assert_eq!(mock.prompt_count(), 0);
}

#[test]
fn http_does_not_accept_video_bytes_with_png_metadata() {
    let mock = MockComfy::with_outputs(
        isolated_object_info(),
        json!({"7":{"images":[{"filename":"spoof.png"}]}}),
    );
    let result = test_runtime().block_on(run_isolated_request(
        &mock.base_url,
        &ControlPolicy::default(),
        None,
    ));
    assert!(result
        .err()
        .unwrap()
        .reason
        .contains("no recognized image data"));
    assert_eq!(mock.prompt_count(), 1);
}
