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

import alerts from "@/services/alerts";
import dashboardService from "@/services/dashboards";
import { gt } from "@/types/i18n";
import type { MetricAlertConfig } from "@/composables/dashboard/metricAlert.types";
import { convertDashboardSchemaVersion } from "./convertDashboardSchemaVersion";

interface MetricPanel {
  id: string;
  type: string;
  queryType?: string;
  queries?: {
    query?: string;
    customQuery?: boolean;
    vrlFunctionQuery?: string;
    fields?: { stream?: string; stream_type?: string };
    config?: {
      hide?: boolean;
      formula?: string;
      time_shift?: unknown[];
      query_type?: string;
      step_value?: string;
    };
  }[];
  config?: { metric_alert?: MetricAlertConfig; aggregation?: string; step_value?: string };
}

interface MetricDashboard {
  tabs?: { panels?: MetricPanel[] }[];
}

interface AlertRow {
  alert_id: string;
  folder_id: string;
  name: string;
  enabled: boolean;
}

const encodeId = (id: string): string =>
  Array.from(new TextEncoder().encode(id), (byte) => byte.toString(16).padStart(2, "0")).join("");

const dashboardTag = (dashboardId: string): string => `metric_dashboard_${encodeId(dashboardId)}`;

const alertName = (dashboardId: string, panelId: string, index: number, stream: string): string =>
  `metric_${encodeId(dashboardId)}_${encodeId(panelId)}_${index}_${encodeId(stream)}`;

const effectiveStep = (queryStep?: string, panelStep?: string): string =>
  [queryStep, panelStep].map((step) => step?.trim()).find((step) => step && step !== "0") ?? "0";

const pendingSyncs = new Map<string, Promise<void>>();

const pendingStorageKey = (org: string, dashboardId: string): string =>
  `o2.metric-alert-sync:${encodeURIComponent(org)}:${encodeURIComponent(dashboardId)}`;

export const metricAlertSyncPending = (org: string, dashboardId: string): boolean => {
  if (typeof localStorage === "undefined") return false;
  try {
    return localStorage.getItem(pendingStorageKey(org, dashboardId)) === "1";
  } catch (error) {
    console.warn("Could not read metric alert synchronization state", error);
    return false;
  }
};

export const setMetricAlertSyncPending = (
  org: string,
  dashboardId: string,
  pending: boolean,
): void => {
  if (typeof localStorage === "undefined") return;
  try {
    const key = pendingStorageKey(org, dashboardId);
    if (pending) localStorage.setItem(key, "1");
    else localStorage.removeItem(key);
  } catch (error) {
    console.warn("Could not persist metric alert synchronization state", error);
  }
};

export const hasMetricAlertConfig = (dashboard: MetricDashboard | null | undefined): boolean =>
  (dashboard?.tabs ?? []).some((tab) =>
    (tab.panels ?? []).some((panel) => !!panel.config?.metric_alert),
  );

export const validateDashboardMetricAlerts = (dashboard: MetricDashboard): void => {
  for (const tab of dashboard.tabs ?? []) {
    for (const panel of tab.panels ?? []) {
      const config = panel.config?.metric_alert;
      if (!config?.enabled) continue;
      if (
        panel.type !== "metric" ||
        panel.queryType !== "promql" ||
        (panel.config?.aggregation && panel.config.aggregation !== "last") ||
        !Number.isFinite(config.threshold) ||
        typeof config.period !== "number" ||
        !Number.isInteger(config.period) ||
        config.period < 1 ||
        !config.destinations?.length ||
        !config.queries?.length
      ) {
        throw new Error(gt("dashboard.metricAlertIncomplete"));
      }
      const visible = (panel.queries ?? [])
        .map((query, index) => ({ query, index }))
        .filter(({ query }) => !query.config?.hide && query.query?.trim());
      if (
        (panel.queries ?? []).some((query) => !query.config?.hide && !!query.config?.formula) ||
        visible.length !== config.queries.length ||
        config.queries.some(
          (snapshot, position) =>
            snapshot.index !== visible[position]?.index ||
            !snapshot.promql?.trim() ||
            !snapshot.stream?.trim() ||
            /\$(\w|\{)/.test(snapshot.promql) ||
            panel.queries?.[snapshot.index]?.query !== snapshot.source ||
            panel.queries?.[snapshot.index]?.fields?.stream_type !== "metrics" ||
            (panel.queries?.[snapshot.index]?.customQuery === false &&
              panel.queries?.[snapshot.index]?.fields?.stream !== snapshot.stream) ||
            panel.queries?.[snapshot.index]?.config?.hide ||
            !!panel.queries?.[snapshot.index]?.config?.formula ||
            !!panel.queries?.[snapshot.index]?.config?.time_shift?.length ||
            !!panel.queries?.[snapshot.index]?.vrlFunctionQuery ||
            (panel.queries?.[snapshot.index]?.config?.query_type !== undefined &&
              panel.queries?.[snapshot.index]?.config?.query_type !== "range") ||
            effectiveStep(
              panel.queries?.[snapshot.index]?.config?.step_value,
              panel.config?.step_value,
            ) !== (snapshot.step || "0"),
        ) ||
        new Set(config.queries.map((snapshot) => snapshot.index)).size !== visible.length
      ) {
        throw new Error(gt("dashboard.metricAlertQueryChanged"));
      }
    }
  }
};

const reconcileDashboardMetricAlerts = async (
  org: string,
  dashboardId: string,
  dashboard: MetricDashboard,
): Promise<void> => {
  validateDashboardMetricAlerts(dashboard);
  const tag = dashboardTag(dashboardId);
  if (tag.length > 200) throw new Error(gt("dashboard.metricAlertIdTooLong"));

  const desired = (dashboard.tabs ?? []).flatMap((tab) =>
    (tab.panels ?? []).flatMap((panel) => {
      const config = panel.config?.metric_alert;
      if (!config?.enabled) return [];
      if (!config.queries || config.period === undefined) {
        throw new Error(gt("dashboard.metricAlertIncomplete"));
      }
      const period = config.period;
      return config.queries.map((query) => ({ panel, config, query, period }));
    }),
  );
  const response = await alerts.listByTags(org, [tag]);
  const rows: AlertRow[] = response.data.list;
  const byName = new Map<string, AlertRow>();
  const prefix = `metric_${encodeId(dashboardId)}_`;
  for (const row of rows) {
    if (!row.name.startsWith(prefix)) continue;
    if (byName.has(row.name))
      throw new Error(gt("dashboard.metricAlertDuplicate", { name: row.name }));
    byName.set(row.name, row);
  }

  const desiredNames = new Set<string>();
  for (const { panel, config, query, period } of desired) {
    const name = alertName(dashboardId, panel.id, query.index, query.stream);
    if (name.length > 200) throw new Error(gt("dashboard.metricAlertIdTooLong"));
    if (desiredNames.has(name)) throw new Error(gt("dashboard.metricAlertDuplicate", { name }));
    desiredNames.add(name);
    const existing = byName.get(name);
    const body = {
      name,
      stream_type: "metrics",
      stream_name: query.stream,
      is_real_time: false,
      query_condition: {
        type: "promql",
        promql: query.promql,
        promql_condition: { column: "value", operator: ">=", value: config.threshold },
        dashboard_metric_last: true,
        dashboard_metric_step: query.step || null,
        promql_warning_value: null,
        promql_multi_alert: false,
        promql_rule_mode: false,
        aggregation: null,
        vrl_function: null,
        multi_time_range: [],
      },
      trigger_condition: {
        period,
        operator: ">=",
        threshold: 1,
        frequency: 1,
        frequency_type: "minutes",
        silence: 0,
        align_time: false,
        warning_threshold: null,
      },
      destinations: config.destinations,
      enabled: true,
      tags: [tag],
      pending_period_sec: 0,
      context_attributes: {
        dashboard_metric_dashboard: dashboardId,
        dashboard_metric_panel: panel.id,
        dashboard_metric_query: String(query.index),
      },
    };
    if (!existing) {
      await alerts.create_by_alert_id(org, body, "default");
      continue;
    }
    const current = (await alerts.get_by_alert_id(org, existing.alert_id, existing.folder_id)).data;
    if (
      current.stream_name === body.stream_name &&
      current.stream_type === "metrics" &&
      current.is_real_time === false &&
      current.query_condition?.type === "promql" &&
      current.query_condition?.promql === body.query_condition.promql &&
      current.query_condition?.dashboard_metric_last === true &&
      (current.query_condition?.dashboard_metric_step || null) === (query.step || null) &&
      !current.query_condition?.promql_multi_alert &&
      !current.query_condition?.promql_rule_mode &&
      (current.query_condition?.promql_warning_value ?? null) === null &&
      (current.query_condition?.aggregation ?? null) === null &&
      !current.query_condition?.vrl_function &&
      !current.query_condition?.multi_time_range?.length &&
      current.query_condition?.promql_condition?.operator === ">=" &&
      current.query_condition?.promql_condition?.value === config.threshold &&
      current.trigger_condition?.period === period &&
      current.trigger_condition?.frequency === 1 &&
      current.trigger_condition?.frequency_type === "minutes" &&
      current.trigger_condition?.operator === ">=" &&
      current.trigger_condition?.threshold === 1 &&
      current.trigger_condition?.silence === 0 &&
      !current.trigger_condition?.align_time &&
      (current.trigger_condition?.warning_threshold ?? null) === null &&
      !current.pending_period_sec &&
      current.enabled === true &&
      current.context_attributes?.dashboard_metric_dashboard === dashboardId &&
      current.context_attributes?.dashboard_metric_panel === panel.id &&
      current.context_attributes?.dashboard_metric_query === String(query.index) &&
      JSON.stringify(current.destinations) === JSON.stringify(config.destinations)
    ) {
      continue;
    }
    await alerts.update_by_alert_id(
      org,
      {
        ...current,
        ...body,
        id: existing.alert_id,
        query_condition: { ...current.query_condition, ...body.query_condition },
        trigger_condition: { ...current.trigger_condition, ...body.trigger_condition },
        context_attributes: { ...current.context_attributes, ...body.context_attributes },
        tags: [...new Set([...(current.tags ?? []), tag])],
      },
      existing.folder_id,
    );
  }
  for (const row of rows) {
    if (row.name.startsWith(prefix) && row.enabled && !desiredNames.has(row.name)) {
      await alerts.toggle_state_by_alert_id(org, row.alert_id, false, row.folder_id);
    }
  }
};

export const syncDashboardMetricAlerts = async (
  org: string,
  dashboardId: string,
  dashboard: MetricDashboard,
  folderId?: string,
): Promise<void> => {
  const key = `dashboard-metric-alert:${org}:${dashboardId}`;
  const reconcile = async () => {
    setMetricAlertSyncPending(org, dashboardId, true);
    let current = dashboard;
    if (folderId) {
      const response = await dashboardService.get_Dashboard(org, dashboardId, folderId);
      current = convertDashboardSchemaVersion(response.data[`v${response.data.version}`]);
    }
    await reconcileDashboardMetricAlerts(org, dashboardId, current);
  };
  const run = () =>
    typeof navigator !== "undefined" && navigator.locks
      ? navigator.locks.request(key, reconcile)
      : reconcile();
  setMetricAlertSyncPending(org, dashboardId, true);
  const previous = pendingSyncs.get(key);
  const pending = previous ? previous.then(run, run) : run();
  pendingSyncs.set(key, pending);
  try {
    await pending;
    if (pendingSyncs.get(key) === pending) setMetricAlertSyncPending(org, dashboardId, false);
  } finally {
    if (pendingSyncs.get(key) === pending) pendingSyncs.delete(key);
  }
};
