// Copyright 2026 OpenObserve Inc.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// This program is distributed in the hope that it will be useful
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program.  If not, see <http://www.gnu.org/licenses/>.

use config::{
    meta::{
        alerts::{FrequencyType, Operator, QueryType, alert::Alert},
        stream::StreamType,
    },
    utils::json::{Value, to_value},
};

pub(super) async fn validate(alert: &Alert) -> anyhow::Result<()> {
    if !alert.query_condition.dashboard_metric_last {
        return Ok(());
    }
    let Some(attributes) = alert.context_attributes.as_ref() else {
        return Ok(());
    };
    let (Some(dashboard), Some(panel), Some(index)) = (
        attributes.get("dashboard_metric_dashboard"),
        attributes.get("dashboard_metric_panel"),
        attributes.get("dashboard_metric_query"),
    ) else {
        return Ok(());
    };
    let index: usize = index
        .parse()
        .map_err(|_| anyhow::anyhow!("dashboard metric alert: invalid query index"))?;
    let (_, dashboard) = infra::table::dashboards::get_by_id_primary(&alert.org_id, dashboard)
        .await
        .map_err(|error| anyhow::anyhow!("dashboard metric alert: dashboard read failed: {error}"))?
        .ok_or_else(|| anyhow::anyhow!("dashboard metric alert: dashboard not found"))?;
    let dashboard = dashboard
        .v8
        .ok_or_else(|| anyhow::anyhow!("dashboard metric alert: dashboard is not v8"))?;
    validate_snapshot(alert, &to_value(dashboard)?, panel, index)
}

fn validate_snapshot(
    alert: &Alert,
    dashboard: &Value,
    panel_id: &str,
    index: usize,
) -> anyhow::Result<()> {
    let mismatch = |reason: &str| anyhow::anyhow!("dashboard metric alert: {reason}");
    let mut panels = dashboard["tabs"]
        .as_array()
        .ok_or_else(|| mismatch("dashboard has no tabs"))?
        .iter()
        .flat_map(|tab| tab["panels"].as_array().into_iter().flatten())
        .filter(|panel| panel["id"].as_str() == Some(panel_id));
    let panel = panels.next().ok_or_else(|| mismatch("panel not found"))?;
    if panels.next().is_some() {
        return Err(mismatch("panel ID is ambiguous"));
    }
    if panel["type"].as_str() != Some("metric")
        || panel["queryType"].as_str() != Some("promql")
        || !matches!(panel["config"]["aggregation"].as_str(), None | Some("last"))
    {
        return Err(mismatch("panel is not a last-value PromQL metric"));
    }
    let config = &panel["config"]["metric_alert"];
    if config["enabled"].as_bool() != Some(true) {
        return Err(mismatch("panel metric alert is disabled or missing"));
    }
    let mut snapshots = config["queries"]
        .as_array()
        .ok_or_else(|| mismatch("query snapshots are missing"))?
        .iter()
        .filter(|query| query["index"].as_u64() == u64::try_from(index).ok());
    let snapshot = snapshots
        .next()
        .ok_or_else(|| mismatch("query snapshot not found"))?;
    if snapshots.next().is_some() {
        return Err(mismatch("query snapshot index is ambiguous"));
    }
    let query = panel["queries"]
        .as_array()
        .and_then(|queries| queries.get(index))
        .ok_or_else(|| mismatch("panel query not found"))?;
    let query_config = &query["config"];
    if query_config["hide"].as_bool() == Some(true)
        || query_config["formula"]
            .as_str()
            .is_some_and(|formula| !formula.trim().is_empty())
        || query_config["time_shift"]
            .as_array()
            .is_some_and(|shifts| !shifts.is_empty())
        || !matches!(query_config["query_type"].as_str(), None | Some("range"))
        || query["vrlFunctionQuery"]
            .as_str()
            .is_some_and(|vrl| !vrl.is_empty())
        || query["fields"]["stream_type"].as_str() != Some("metrics")
    {
        return Err(mismatch("panel query is not an untransformed range query"));
    }
    let source = query["query"]
        .as_str()
        .filter(|source| !source.trim().is_empty())
        .ok_or_else(|| mismatch("panel query source is missing"))?;
    if snapshot["source"].as_str() != Some(source) {
        return Err(mismatch("panel query source changed"));
    }
    let promql = snapshot["promql"]
        .as_str()
        .ok_or_else(|| mismatch("snapshot PromQL is missing"))?;
    if promql.as_bytes().windows(2).any(|pair| {
        pair[0] == b'$' && (pair[1].is_ascii_alphanumeric() || matches!(pair[1], b'_' | b'{'))
    }) {
        return Err(mismatch("snapshot PromQL contains an unresolved variable"));
    }
    if alert.query_condition.promql.as_deref() != Some(promql) {
        return Err(mismatch("snapshot PromQL does not match the alert"));
    }
    let stream = snapshot["stream"]
        .as_str()
        .ok_or_else(|| mismatch("snapshot stream is missing"))?;
    let streams = super::prom_rule::referenced_streams(promql)
        .map_err(|error| mismatch(&format!("invalid snapshot PromQL: {error}")))?;
    if streams.len() != 1
        || streams[0] != stream
        || alert.stream_name != stream
        || (query["customQuery"].as_bool() == Some(false)
            && query["fields"]["stream"].as_str() != Some(stream))
    {
        return Err(mismatch(
            "snapshot stream does not match the query and alert",
        ));
    }
    let panel_step = step(query_config["step_value"].as_str())
        .or_else(|| step(panel["config"]["step_value"].as_str()));
    if step(snapshot["step"].as_str()) != panel_step
        || step(alert.query_condition.dashboard_metric_step.as_deref()) != panel_step
    {
        return Err(mismatch("panel query step changed"));
    }
    validate_alert_config(alert, config)
}

fn validate_alert_config(alert: &Alert, config: &Value) -> anyhow::Result<()> {
    let mismatch = || anyhow::anyhow!("dashboard metric alert: alert configuration changed");
    if alert.trigger_condition.frequency != 60
        || alert.trigger_condition.frequency_type != FrequencyType::Minutes
        || alert.trigger_condition.align_time
        || alert.trigger_condition.silence != 0
        || alert.pending_period_sec != 0
    {
        return Err(anyhow::anyhow!(
            "dashboard metric alert: schedule must run every minute without alignment, silence, or pending period"
        ));
    }
    let condition = alert
        .query_condition
        .promql_condition
        .as_ref()
        .ok_or_else(mismatch)?;
    let threshold = config["threshold"].as_f64().filter(|v| v.is_finite());
    let condition_value = condition
        .value
        .as_f64()
        .or_else(|| condition.value.as_str().and_then(|s| s.parse().ok()));
    let destinations = config["destinations"]
        .as_array()
        .ok_or_else(mismatch)?
        .iter()
        .map(Value::as_str)
        .collect::<Option<Vec<_>>>()
        .ok_or_else(mismatch)?;
    if threshold.is_none()
        || threshold != condition_value
        || condition.column != "value"
        || condition.operator != Operator::GreaterThanEquals
        || config["period"].as_i64() != Some(alert.trigger_condition.period)
        || alert.trigger_condition.period <= 0
        || destinations
            != alert
                .destinations
                .iter()
                .map(String::as_str)
                .collect::<Vec<_>>()
        || alert.stream_type != StreamType::Metrics
        || alert.is_real_time
        || alert.query_condition.query_type != QueryType::PromQL
        || alert.query_condition.promql_rule_mode
        || alert.query_condition.promql_multi_alert
        || alert.query_condition.promql_warning_value.is_some()
        || alert.query_condition.aggregation.is_some()
        || alert.query_condition.vrl_function.is_some()
        || alert
            .query_condition
            .multi_time_range
            .as_ref()
            .is_some_and(|v| !v.is_empty())
        || alert.trigger_condition.operator != Operator::GreaterThanEquals
        || alert.trigger_condition.threshold != 1
        || alert.trigger_condition.warning_threshold.is_some()
    {
        return Err(mismatch());
    }
    Ok(())
}

fn step(value: Option<&str>) -> Option<&str> {
    value.map(str::trim).filter(|s| !s.is_empty() && *s != "0")
}

#[cfg(test)]
mod tests {
    use config::meta::alerts::{Condition, QueryCondition, TriggerCondition};
    use serde_json::json;

    use super::*;

    fn fixture() -> (Alert, Value) {
        let alert = Alert {
            stream_type: StreamType::Metrics,
            stream_name: "cpu".into(),
            query_condition: QueryCondition {
                query_type: QueryType::PromQL,
                promql: Some("cpu".into()),
                promql_condition: Some(Condition {
                    column: "value".into(),
                    operator: Operator::GreaterThanEquals,
                    value: json!(80),
                    ignore_case: false,
                    case_insensitive: None,
                }),
                dashboard_metric_last: true,
                dashboard_metric_step: Some("30s".into()),
                ..Default::default()
            },
            trigger_condition: TriggerCondition {
                period: 5,
                operator: Operator::GreaterThanEquals,
                threshold: 1,
                frequency: 60,
                frequency_type: FrequencyType::Minutes,
                align_time: false,
                silence: 0,
                ..Default::default()
            },
            destinations: vec!["ops".into()],
            ..Default::default()
        };
        let dashboard = json!({"tabs": [{"panels": [{
            "id": "p", "type": "metric", "queryType": "promql",
            "config": {"aggregation": "last", "metric_alert": {
                "enabled": true, "threshold": 80, "period": 5, "destinations": ["ops"],
                "queries": [{"index": 0, "source": "cpu", "promql": "cpu",
                             "stream": "cpu", "step": "30s"}]
            }},
            "queries": [{"query": "cpu", "fields": {"stream_type": "metrics"},
                         "config": {"step_value": "30s", "query_type": "range"}}]
        }]}]});
        (alert, dashboard)
    }

    #[test]
    fn matching_snapshot_is_accepted_and_missing_or_changed_sources_fail() {
        let (alert, dashboard) = fixture();
        assert!(validate_snapshot(&alert, &dashboard, "p", 0).is_ok());
        let mut no_query_type = dashboard.clone();
        no_query_type["tabs"][0]["panels"][0]["queries"][0]["config"]
            .as_object_mut()
            .unwrap()
            .remove("query_type");
        assert!(validate_snapshot(&alert, &no_query_type, "p", 0).is_ok());
        assert!(validate_snapshot(&alert, &dashboard, "missing", 0).is_err());
        assert!(validate_snapshot(&alert, &dashboard, "p", 1).is_err());
        let mut changed = dashboard.clone();
        changed["tabs"][0]["panels"][0]["queries"][0]["query"] = json!("memory");
        assert!(validate_snapshot(&alert, &changed, "p", 0).is_err());
        let mut duplicate = dashboard.clone();
        let panel = duplicate["tabs"][0]["panels"][0].clone();
        duplicate["tabs"][0]["panels"]
            .as_array_mut()
            .unwrap()
            .push(panel);
        assert!(validate_snapshot(&alert, &duplicate, "p", 0).is_err());
        let mut duplicate = dashboard.clone();
        let snapshot =
            duplicate["tabs"][0]["panels"][0]["config"]["metric_alert"]["queries"][0].clone();
        duplicate["tabs"][0]["panels"][0]["config"]["metric_alert"]["queries"]
            .as_array_mut()
            .unwrap()
            .push(snapshot);
        assert!(validate_snapshot(&alert, &duplicate, "p", 0).is_err());
        let mut changed = dashboard;
        changed["tabs"][0]["panels"][0]["config"]["metric_alert"]["enabled"] = json!(false);
        assert!(validate_snapshot(&alert, &changed, "p", 0).is_err());
    }

    #[test]
    fn persisted_v8_dashboard_serialization_keeps_guard_fields() {
        let (alert, mut dashboard) = fixture();
        dashboard["version"] = json!(8);
        dashboard["title"] = json!("Dashboard");
        dashboard["description"] = json!("");
        dashboard["tabs"][0]["tabId"] = json!("tab");
        dashboard["tabs"][0]["name"] = json!("Tab");
        let panel = &mut dashboard["tabs"][0]["panels"][0];
        panel["title"] = json!("Panel");
        panel["description"] = json!("");
        panel["config"]["show_legends"] = json!(false);
        panel["queries"][0]["customQuery"] = json!(true);
        panel["queries"][0]["config"]["promql_legend"] = json!("");
        panel["queries"][0]["fields"]["stream"] = json!("cpu");
        panel["queries"][0]["fields"]["x"] = json!([]);
        panel["queries"][0]["fields"]["y"] = json!([]);
        panel["queries"][0]["fields"]["filter"] =
            json!({"filterType": "group", "logicalOperator": "AND", "conditions": []});
        let persisted: config::meta::dashboards::v8::Dashboard =
            serde_json::from_value(dashboard).unwrap();
        assert!(validate_snapshot(&alert, &to_value(persisted).unwrap(), "p", 0).is_ok());
    }

    #[test]
    fn resolved_promql_snapshot_may_differ_from_source_but_must_match_alert() {
        let (mut alert, mut dashboard) = fixture();
        let source = r#"cpu{host="$host"}"#;
        let resolved = r#"cpu{host="prod"}"#;
        dashboard["tabs"][0]["panels"][0]["queries"][0]["query"] = json!(source);
        dashboard["tabs"][0]["panels"][0]["config"]["metric_alert"]["queries"][0]["source"] =
            json!(source);
        dashboard["tabs"][0]["panels"][0]["config"]["metric_alert"]["queries"][0]["promql"] =
            json!(resolved);
        alert.query_condition.promql = Some(resolved.into());
        assert!(validate_snapshot(&alert, &dashboard, "p", 0).is_ok());
        dashboard["tabs"][0]["panels"][0]["queries"][0]["customQuery"] = json!(false);
        dashboard["tabs"][0]["panels"][0]["queries"][0]["fields"]["stream"] = json!("cpu");
        assert!(validate_snapshot(&alert, &dashboard, "p", 0).is_ok());

        alert.query_condition.promql = Some(r#"cpu{host="other"}"#.into());
        assert!(validate_snapshot(&alert, &dashboard, "p", 0).is_err());
        alert.query_condition.promql = Some(resolved.into());
        dashboard["tabs"][0]["panels"][0]["queries"][0]["query"] = json!(r#"cpu{host="$other"}"#);
        assert!(validate_snapshot(&alert, &dashboard, "p", 0).is_err());
    }

    #[test]
    fn unresolved_variables_in_snapshot_are_rejected() {
        let (mut alert, mut dashboard) = fixture();
        for promql in [r#"cpu{host="$host"}"#, r#"cpu{host="${host}"}"#] {
            dashboard["tabs"][0]["panels"][0]["config"]["metric_alert"]["queries"][0]["promql"] =
                json!(promql);
            alert.query_condition.promql = Some(promql.into());
            let error = validate_snapshot(&alert, &dashboard, "p", 0).unwrap_err();
            assert!(error.to_string().contains("unresolved variable"));
        }
        let literal = r#"cpu{host=~"prod$"}"#;
        dashboard["tabs"][0]["panels"][0]["config"]["metric_alert"]["queries"][0]["promql"] =
            json!(literal);
        alert.query_condition.promql = Some(literal.into());
        assert!(validate_snapshot(&alert, &dashboard, "p", 0).is_ok());
    }

    #[test]
    fn changed_panel_query_semantics_are_rejected() {
        let (alert, dashboard) = fixture();
        for (field, value) in [
            ("query_type", json!("instant")),
            ("query_type", json!("other")),
            ("formula", json!("A+B")),
            ("time_shift", json!([{"offSet": "1h"}])),
            ("step_value", json!("1m")),
            ("hide", json!(true)),
        ] {
            let mut changed = dashboard.clone();
            changed["tabs"][0]["panels"][0]["queries"][0]["config"][field] = value;
            assert!(
                validate_snapshot(&alert, &changed, "p", 0).is_err(),
                "{field}"
            );
        }
        let mut vrl = dashboard.clone();
        vrl["tabs"][0]["panels"][0]["queries"][0]["vrlFunctionQuery"] = json!(".x = 1");
        assert!(validate_snapshot(&alert, &vrl, "p", 0).is_err());
        let mut aggregation = dashboard;
        aggregation["tabs"][0]["panels"][0]["config"]["aggregation"] = json!("avg");
        assert!(validate_snapshot(&alert, &aggregation, "p", 0).is_err());
    }

    #[test]
    fn empty_formulas_are_allowed() {
        let (alert, dashboard) = fixture();
        for formula in ["", " \t\n"] {
            let mut changed = dashboard.clone();
            changed["tabs"][0]["panels"][0]["queries"][0]["config"]["formula"] = json!(formula);
            assert!(validate_snapshot(&alert, &changed, "p", 0).is_ok());
        }
    }

    #[test]
    fn changed_schedule_is_rejected() {
        let (alert, dashboard) = fixture();
        assert!(validate_snapshot(&alert, &dashboard, "p", 0).is_ok());
        let mut changed = alert.clone();
        changed.trigger_condition.frequency = 120;
        assert!(validate_snapshot(&changed, &dashboard, "p", 0).is_err());
        changed = alert.clone();
        changed.trigger_condition.frequency_type = FrequencyType::Cron;
        assert!(validate_snapshot(&changed, &dashboard, "p", 0).is_err());
        changed = alert.clone();
        changed.trigger_condition.align_time = true;
        assert!(validate_snapshot(&changed, &dashboard, "p", 0).is_err());
        changed = alert.clone();
        changed.trigger_condition.silence = 1;
        assert!(validate_snapshot(&changed, &dashboard, "p", 0).is_err());
        changed = alert;
        changed.pending_period_sec = 1;
        assert!(validate_snapshot(&changed, &dashboard, "p", 0).is_err());
    }

    #[test]
    fn changed_alert_and_snapshot_configuration_are_rejected() {
        let (mut alert, dashboard) = fixture();
        alert.trigger_condition.threshold = 2;
        assert!(validate_snapshot(&alert, &dashboard, "p", 0).is_err());
        alert.trigger_condition.threshold = 1;
        alert.destinations = vec!["other".into()];
        assert!(validate_snapshot(&alert, &dashboard, "p", 0).is_err());
        alert.destinations = vec!["ops".into()];
        let mut changed = dashboard.clone();
        changed["tabs"][0]["panels"][0]["config"]["metric_alert"]["threshold"] = json!(90);
        assert!(validate_snapshot(&alert, &changed, "p", 0).is_err());
        changed = dashboard.clone();
        changed["tabs"][0]["panels"][0]["config"]["metric_alert"]["period"] = json!(10);
        assert!(validate_snapshot(&alert, &changed, "p", 0).is_err());
        changed = dashboard.clone();
        changed["tabs"][0]["panels"][0]["config"]["metric_alert"]["queries"][0]["stream"] =
            json!("memory");
        assert!(validate_snapshot(&alert, &changed, "p", 0).is_err());
        changed = dashboard.clone();
        changed["tabs"][0]["panels"][0]["config"]["metric_alert"]["queries"][0]["step"] =
            json!("1m");
        assert!(validate_snapshot(&alert, &changed, "p", 0).is_err());
        changed = dashboard;
        changed["tabs"][0]["panels"][0]["config"]["metric_alert"]["queries"][0]["promql"] =
            json!("memory");
        assert!(validate_snapshot(&alert, &changed, "p", 0).is_err());
    }

    #[tokio::test]
    async fn legacy_alerts_do_not_read_a_dashboard() {
        let (mut alert, _) = fixture();
        assert!(validate(&alert).await.is_ok());
        alert.context_attributes = Some(
            [(
                "dashboard_metric_dashboard".to_string(),
                "missing".to_string(),
            )]
            .into_iter()
            .collect(),
        );
        assert!(validate(&alert).await.is_ok());
    }
}
