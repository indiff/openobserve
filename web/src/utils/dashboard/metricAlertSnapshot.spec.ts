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

import { describe, expect, it } from "vitest";
import { metricAlertSnapshot } from "./metricAlertSnapshot";

describe("metric alert snapshots", () => {
  const panel = {
    id: "panel",
    type: "metric",
    queryType: "promql",
    config: { aggregation: "last" },
    queries: [
      {
        query: 'cpu{host="$host"}',
        customQuery: true,
        fields: { stream: "cpu", stream_type: "metrics" },
        config: { query_type: "range", step_value: "30s" },
      },
    ],
  };
  const context = {
    id: "panel",
    stale: false,
    time: { valueType: "relative", relativeTimePeriod: "15m" },
    metadata: {
      queries: [
        {
          panelQueryIndex: 0,
          originalQuery: panel.queries[0].query,
          query: 'cpu{host="server1"}',
          queryType: "promql",
          startTime: 0,
          endTime: 900_000_000,
        },
      ],
    },
  };

  it("captures executed variables, window, and query step", () => {
    expect(metricAlertSnapshot(panel, context)).toEqual({
      ok: true,
      period: 15,
      queries: [
        {
          index: 0,
          source: panel.queries[0].query,
          promql: 'cpu{host="server1"}',
          stream: "cpu",
          step: "30s",
        },
      ],
    });
  });

  it("refuses stale results and unsupported query modes", () => {
    expect(metricAlertSnapshot(panel, { ...context, stale: true })).toEqual({
      ok: false,
      reason: "stale",
    });
    expect(
      metricAlertSnapshot(
        {
          ...panel,
          queries: [{ ...panel.queries[0], config: { query_type: "instant" } }],
        },
        context,
      ),
    ).toEqual({ ok: false, reason: "query" });
  });
});
