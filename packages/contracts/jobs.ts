export type Schedule = {
  at?: number;
  everyMs?: number;
  priority?: number;
  opportunistic?: boolean;
  timeoutMs?: number;
  retry?: boolean;
};
export type JobRequest = Schedule & {
  method: string;
  args: Record<string, unknown>;
};
export type JobState =
  | "pending"
  | "running"
  | "cancelled"
  | "revoked"
  | "unknown"
  | "complete"
  | "failed"
  | "held"
  | "paused";
export type JobStatus = {
  id: string;
  state: JobState;
  attempts: number;
  due: number;
  attempt?: string;
  lastUnknown?: string;
};
export type JobsApi = {
  "bay.jobs.v1.enqueue": { input: JobRequest; output: { id: string } };
  "bay.jobs.v1.status": { input: { id: string }; output: JobStatus };
  "bay.jobs.v1.cancel": { input: { id: string }; output: JobStatus };
};
export type JobInput<T> = {
  jobId: string;
  attempt: string;
  key: string;
  args: T;
};
