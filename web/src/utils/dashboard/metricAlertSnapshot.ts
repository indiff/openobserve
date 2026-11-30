// Copyright 2026 OpenObserve Inc.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.

import type {
  MetricAlertContext,
  MetricAlertQuery,
} from "@/composables/dashboard/metricAlert.types";
import { buildPrefillFromPanel, executedPanelQuery } from "@/utils/alerts/prefill/fromPanel";
import { selectorMetricNames } from "@/utils/dashboard/exemplars/exemplarPlacement";

type Query = {
  query?: string;
  customQuery?: boolean;
  vrlFunctionQuery?: string | null;
  fields?: { stream?: string; stream_type?: string };
  config?: {
    hide?: boolean;
    formula?: string | null;
    time_shift?: unknown[];
    query_type?: string;
    step_value?: string;
  };
};

type Panel = {
  id: string;
  type: string;
  queryType?: string;
  config?: { aggregation?: string; step_value?: string };
  queries?: Query[];
};

type MetadataQuery = {
  panelQueryIndex?: number;
  query?: string;
  originalQuery?: string;
  queryType?: string;
  startTime?: number;
  endTime?: number;
  notSent?: boolean;
  timeRangeGap?: { seconds?: number };
};

export type MetricAlertSnapshotResult =
  | { ok: true; queries: MetricAlertQuery[]; period: number }
  | { ok: false; reason: "stale" | "panel" | "time" | "query" | "stream" };

const periodMinutes = (time: unknown): number | null => {
  if (!time || typeof time !== "object") return null;
  const value = time as { valueType?: string; relativeTimePeriod?: string };
  if (value.valueType !== "relative") return null;
  const match = /^(\d+)([smhdw])$/.exec(value.relativeTimePeriod ?? "");
  if (!match) return null;
  const secondsPerUnit: Record<string, number> = { s: 1, m: 60, h: 3600, d: 86400, w: 604800 };
  const seconds = Number(match[1]) * secondsPerUnit[match[2]];
  return Number.isSafeInteger(seconds) && seconds > 0 && seconds % 60 === 0 ? seconds / 60 : null;
};

export const metricAlertSnapshot = (
  panel: Panel | null | undefined,
  context: MetricAlertContext | null,
): MetricAlertSnapshotResult => {
  const current = context?.readCurrent?.() ?? context;
  if (!current || !panel || current.id !== panel.id || current.stale)
    return { ok: false, reason: "stale" };
  if (
    panel.type !== "metric" ||
    panel.queryType !== "promql" ||
    (panel.config?.aggregation || "last") !== "last"
  )
    return { ok: false, reason: "panel" };
  const period = periodMinutes(current.time);
  if (period === null) return { ok: false, reason: "time" };
  const metadata = current.metadata as { queries?: MetadataQuery[] } | null;
  if (!Array.isArray(metadata?.queries)) return { ok: false, reason: "stale" };
  const queries = panel.queries ?? [];
  const visible = queries
    .map((query, index) => ({ query, index }))
    .filter(({ query }) => !query.config?.hide);
  if (!visible.length) return { ok: false, reason: "query" };
  const snapshots: MetricAlertQuery[] = [];
  for (const { query, index } of visible) {
    if (
      typeof query.query !== "string" ||
      !!query.config?.formula ||
      !!query.vrlFunctionQuery ||
      !!query.config?.time_shift?.length ||
      (query.config?.query_type !== undefined && query.config.query_type !== "range") ||
      query.fields?.stream_type !== "metrics"
    )
      return { ok: false, reason: "query" };
    const matches = metadata.queries.filter(
      (entry) => entry?.panelQueryIndex === index && !Number(entry.timeRangeGap?.seconds),
    );
    if (
      matches.length !== 1 ||
      matches[0].notSent ||
      matches[0].originalQuery !== query.query ||
      matches[0].queryType !== "promql" ||
      typeof matches[0].startTime !== "number" ||
      typeof matches[0].endTime !== "number" ||
      matches[0].endTime - matches[0].startTime !== period * 60_000_000
    )
      return { ok: false, reason: "stale" };
    const promql = executedPanelQuery(metadata.queries, index);
    if (!promql || /\$(?:\w|\{)/.test(promql)) return { ok: false, reason: "query" };
    const prefill = buildPrefillFromPanel({
      panelId: panel.id,
      queryType: "promql",
      queries,
      queryIndex: index,
      executedQuery: promql,
    });
    const names = selectorMetricNames(promql);
    if (
      /(?:^|[^A-Za-z0-9_:])\{/.test(promql) ||
      /__name__\s*(?:!?=~|!=)/.test(promql) ||
      names.length !== 1 ||
      names[0] !== prefill.streamName ||
      prefill.streamCandidates?.length
    )
      return { ok: false, reason: "stream" };
    const explicitStep = (value?: string) => {
      const step = value?.trim();
      return step && step !== "0" ? step : undefined;
    };
    const step = explicitStep(query.config?.step_value) ?? explicitStep(panel.config?.step_value);
    snapshots.push({
      index,
      promql,
      stream: prefill.streamName,
      source: query.query,
      ...(step && step !== "0" ? { step } : {}),
    });
  }
  return { ok: true, queries: snapshots, period };
};
