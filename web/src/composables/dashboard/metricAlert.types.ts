// Copyright 2026 OpenObserve Inc.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.

export interface MetricAlertQuery {
  index: number;
  promql: string;
  stream: string;
  source: string;
  step?: string;
}

export interface MetricAlertConfig {
  enabled: boolean;
  threshold: number;
  destinations: string[];
  queries?: MetricAlertQuery[];
  period?: number;
}

export interface MetricAlertContext {
  id: string;
  metadata: unknown;
  stale: boolean;
  time?: unknown;
  readCurrent?: () => MetricAlertContext;
}
