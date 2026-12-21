import type { Topic, Operation } from "@bay-zero/contracts";
export type Echo = Operation<{ text: string }, string>;
export type ProviderApi = { "example.provider.v1.echo": Echo };
export type ServiceApi = {
  "example.service.v1.echo": Echo;
  "example.service.v1.provider": Echo;
};
export const started: Topic<string> = {
  name: "example.service.v1.started",
  validate: (v): v is string => v === "started",
};
