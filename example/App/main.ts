import {
  record,
  type JobsApi,
  type StorageApi,
  type FilesApi,
  type NotificationsApi,
  type AuditApi,
  type ObservabilityApi,
  type Schedule,
  type Telemetry,
} from "@bay-zero/contracts";
import { serve, action, text, noArgs, byId } from "../runtime";
import { started, type ServiceApi } from "../contracts";
import { storage } from "./storage";
import { files } from "./files";
type Api = ServiceApi &
  JobsApi &
  StorageApi &
  FilesApi &
  NotificationsApi &
  AuditApi &
  ObservabilityApi;
function job(v: unknown): v is Schedule & { text: string } {
  if (!record(v) || !text({ text: v.text })) return false;
  return Object.entries(v).every(([key, value]) => {
    if (key === "text") return true;
    if (["at", "everyMs", "priority", "timeoutMs"].includes(key))
      return Number.isSafeInteger(value);
    return (
      ["opportunistic", "retry"].includes(key) && typeof value === "boolean"
    );
  });
}
await serve<Api>((sdk, namespace) => {
  const rows = storage(sdk, namespace);
  let count = 0,
    unsubscribe: (() => Promise<void>) | undefined;
  return {
    initialize: rows.initialize,
    async start() {
      unsubscribe = await sdk.subscribe(started, () => count++);
    },
    async shutdown() {
      await unsubscribe?.();
    },
    actions: {
      ...rows.actions,
      ...files(sdk).actions,
      "example.app.v1.echo": action(text, async (input) => input.text),
      "example.app.v1.private": noArgs(async () => null),
      "example.app.v1.service": action(text, (input, signal) =>
        sdk.call("example.service.v1.echo", input, { signal }),
      ),
      "example.app.v1.provider": action(text, (input, signal) =>
        sdk.call("example.service.v1.provider", input, { signal }),
      ),
      "example.app.v1.events": noArgs(async () => count),
      "example.app.v1.enqueue": action(job, ({ text, ...schedule }) =>
        sdk.call("bay.jobs.v1.enqueue", {
          ...schedule,
          method: "example.service.v1.job",
          args: { text },
        }),
      ),
      "example.app.v1.status": action(byId, (input) =>
        sdk.call("bay.jobs.v1.status", input),
      ),
      "example.app.v1.cancel": action(byId, (input) =>
        sdk.call("bay.jobs.v1.cancel", input),
      ),
      "example.app.v1.notify": action(text, ({ text }) =>
        sdk.call("bay.notifications.v1.create", { message: text }),
      ),
      "example.app.v1.notifications": noArgs(() =>
        sdk.call("bay.notifications.v1.list", {}),
      ),
      "example.app.v1.markRead": action(byId, (input) =>
        sdk.call("bay.notifications.v1.read", input),
      ),
      "example.app.v1.audit": noArgs(() =>
        sdk.call("bay.audit.v1.record", {
          action: "example.app.action",
          outcome: "success",
        }),
      ),
      "example.app.v1.history": noArgs(() =>
        sdk.call("bay.audit.v1.query", { limit: 10 }),
      ),
      "example.app.v1.telemetry": noArgs(async () => {
        const samples: Telemetry[] = [
          { kind: "log", name: "example.app.sample", level: "info" },
          { kind: "counter", name: "example.app.calls", value: 1 },
          { kind: "gauge", name: "example.app.pending", value: 0 },
          { kind: "histogram", name: "example.app.size", value: 10 },
          { kind: "health", name: "example.app.ready", healthy: true },
          {
            kind: "trace",
            name: "example.app.operation",
            durationMs: 1,
            error: false,
          },
        ];
        for (const sample of samples)
          await sdk.call("bay.operations.v1.submit", sample);
        return null;
      }),
    },
  };
});
