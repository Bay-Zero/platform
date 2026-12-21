export type Telemetry =
  | { kind: "log"; name: string; level: "info" | "warn" | "error" }
  | { kind: "counter" | "gauge" | "histogram"; name: string; value: number }
  | { kind: "health"; name: string; healthy: boolean }
  | { kind: "trace"; name: string; durationMs: number; error: boolean };
export type Observation = Telemetry & {
  source: string;
  timestamp: number;
  reported: boolean;
  traceparent: string;
  parent?: string;
};
export type ObservabilityApi = {
  "bay.operations.v1.submit": { input: Telemetry; output: null };
};
export type AuditInput<
  A extends Record<string, boolean | number | string> = Record<
    string,
    boolean | number | string
  >,
> = {
  action: string;
  outcome: "success" | "failure" | "denial";
  target?: string;
  scope?: string;
  attributes?: A;
};
export type AuditFilter = {
  from?: number;
  to?: number;
  source?: string;
  actor?: string;
  action?: string;
  scope?: string;
  outcome?: string;
  target?: string;
  correlation?: string;
  after?: string;
  limit?: number;
};
export type AuditRecord = {
  id: string;
  timestamp: number;
  source: string;
  version: string | number;
  actor: string | null;
  action: string;
  outcome: string;
  target?: string | null;
  scope?: string;
  correlation: string;
  request: string;
  parent?: string;
  attributes?: Record<string, boolean | number | string>;
};
export type AuditApi = {
  "bay.audit.v1.record": { input: AuditInput; output: { id: string | null } };
  "bay.audit.v1.query": {
    input: AuditFilter;
    output: { records: AuditRecord[]; after?: string };
  };
};
