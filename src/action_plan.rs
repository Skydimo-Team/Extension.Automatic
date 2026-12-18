use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::BTreeSet;

/// Core validates and applies a trigger once per device. Keep sending the
/// selected plan so Core sees rule transitions, releases and new devices.
#[derive(Debug, Default, Deserialize)]
pub(super) struct ApplyResult {
    pub applied: Vec<Value>,
    pub skipped: Vec<Value>,
    pub errors: Vec<Value>,
}

pub(super) fn resolve_devices(actions: &[Value], devices: &Value) -> Vec<Value> {
    let ports: BTreeSet<_> = devices.as_array().into_iter().flatten()
        .filter_map(|device| device.get("port")?.as_str())
        .filter(|port| !port.is_empty())
        .collect();
    let mut resolved = Vec::new();
    for action in actions {
        if action["scope"]["all_devices"] != Value::Bool(true) {
            resolved.push(action.clone());
            continue;
        }
        for port in &ports {
            let mut concrete = action.clone();
            concrete["scope"] = json!({ "port": port });
            resolved.push(concrete);
        }
    }
    resolved
}

pub(super) fn reconcile_with(
    plan_key: Option<&str>,
    actions: &[Value],
    resume_manual: bool,
    mut call: impl FnMut(&str, &Value) -> Result<Value, String>,
) -> ApplyResult {
    let request = json!({
        "plan_key": plan_key,
        "actions": if plan_key.is_some() { actions } else { &[] },
        "resume_manual": resume_manual,
        "apply_once": true,
    });
    let result = call("reconcile_automation", &request).and_then(|response| {
        serde_json::from_value(response)
            .map_err(|_| "Host returned an invalid automation ownership result".to_string())
    });
    match result {
        Ok(result) => result,
        Err(message) => ApplyResult { errors: vec![json!({ "message": message })], ..ApplyResult::default() },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn success() -> Value { json!({ "applied": [], "skipped": [], "errors": [] }) }

    #[test]
    fn all_devices_is_resolved_against_current_device_ports_in_action_order() {
        let all = json!({ "scope": { "port": "", "all_devices": true },
            "effectId": "SingleColor", "params": { "color": "#FFA060" } });
        let override_action = json!({ "scope": { "port": "b", "output_id": "strip" }, "brightness": 30 });
        let config = super::super::normalize_config(json!({ "baseline": { "actions": [all] } }));
        assert_eq!(config["baseline"]["actions"][0]["scope"], all["scope"]);
        let actions = [all, override_action.clone()];
        let resolved = resolve_devices(&actions, &json!([
            { "port": "b" }, { "port": "a" }, { "port": "a" }, { "port": "" }, {}
        ]));
        assert_eq!(resolved.len(), 3);
        assert_eq!(resolved[0]["scope"], json!({ "port": "a" }));
        assert_eq!(resolved[1]["scope"], json!({ "port": "b" }));
        assert_eq!(resolved[0]["params"]["color"], "#FFA060");
        assert_eq!(resolved[2], override_action);
        assert_eq!(resolve_devices(&actions[..1], &json!([])), Vec::<Value>::new());
        let added = resolve_devices(&actions[..1], &json!([{ "port": "c" }]));
        assert_eq!(added[0]["scope"], json!({ "port": "c" }));
    }

    #[test]
    fn complete_plan_is_one_guarded_host_call_without_client_owned_identity() {
        let actions = vec![json!({ "scope": { "port": "device", "output_id": "strip" },
            "effectId": "rainbow", "params": { "speed": 2 }, "powerOff": false,
            "brightness": 30, "paused": false })];
        let mut calls = 0;
        let result = reconcile_with(Some("rule:1"), &actions, false, |method, request| {
            calls += 1;
            assert_eq!(method, "reconcile_automation");
            assert_eq!(request, &json!({ "plan_key": "rule:1", "actions": actions, "resume_manual": false, "apply_once": true }));
            Ok(success())
        });
        assert_eq!(calls, 1);
        assert!(result.errors.is_empty());
    }

    #[test]
    fn unchanged_plans_are_rechecked_by_host_not_skipped_by_plugin_cache() {
        let actions = vec![json!({ "scope": { "port": "device" }, "brightness": 30 })];
        for reason in ["manual_override", "calibration", "unchanged"] {
            let result = reconcile_with(Some("rule:1"), &actions, false, |method, request| {
                assert_eq!(method, "reconcile_automation");
                assert_eq!(request["resume_manual"], false);
                Ok(json!({ "applied": [], "skipped": [{ "scope": actions[0]["scope"], "reason": reason }], "errors": [] }))
            });
            assert!(result.applied.is_empty());
            assert_eq!(result.skipped[0]["reason"], reason);
        }
    }

    #[test]
    fn unavailable_host_never_falls_back_to_unguarded_setters() {
        let mut calls = 0;
        let result = reconcile_with(Some("rule:1"), &[json!({ "brightness": 30 })], false, |method, _| {
            calls += 1;
            assert_eq!(method, "reconcile_automation");
            Err("unknown Host method".to_string())
        });
        assert_eq!(calls, 1);
        assert!(result.applied.is_empty());
        assert_eq!(result.errors[0]["message"], "unknown Host method");
    }

    #[test]
    fn idle_disable_and_stop_explicitly_release_instead_of_forgetting_state() {
        let result = reconcile_with(None, &[json!({ "brightness": 30 })], false, |method, request| {
            assert_eq!(method, "reconcile_automation");
            assert_eq!(request, &json!({ "plan_key": null, "actions": [], "resume_manual": false, "apply_once": true }));
            Ok(success())
        });
        assert!(result.errors.is_empty());
    }

    #[test]
    fn only_explicit_resume_flag_requests_release_of_manual_holds() {
        for resume in [false, true] {
            reconcile_with(Some("rule:next"), &[], resume, |_, request| {
                assert_eq!(request["resume_manual"], resume);
                Ok(success())
            });
        }
    }

    #[test]
    fn malformed_responses_cannot_report_success() {
        for response in [Value::Null, json!({}), json!({ "applied": [], "errors": [] }),
            json!({ "applied": true, "skipped": [], "errors": [] })] {
            let result = reconcile_with(None, &[], false, |_, _| Ok(response.clone()));
            assert!(result.applied.is_empty());
            assert_eq!(result.errors.len(), 1);
        }
    }

    #[test]
    fn per_device_failures_and_later_recovery_are_host_authoritative() {
        let actions = vec![json!({ "scope": { "port": "ready" }, "brightness": 20 }),
            json!({ "scope": { "port": "missing" }, "brightness": 40 })];
        let first = reconcile_with(Some("rule:1"), &actions, false, |_, _| Ok(json!({
            "applied": [{ "scope": actions[0]["scope"] }], "skipped": [],
            "errors": [{ "scope": actions[1]["scope"], "message": "Device not found" }],
        })));
        assert_eq!(first.applied.len(), 1);
        assert_eq!(first.errors.len(), 1);
        let next = reconcile_with(Some("rule:1"), &actions, false, |_, request| {
            assert_eq!(request["actions"], json!(actions));
            Ok(json!({ "applied": [{ "scope": actions[1]["scope"] }],
                "skipped": [{ "scope": actions[0]["scope"], "reason": "unchanged" }], "errors": [] }))
        });
        assert_eq!(next.applied.len(), 1);
        assert_eq!(next.skipped.len(), 1);
        assert!(next.errors.is_empty());
    }
}
