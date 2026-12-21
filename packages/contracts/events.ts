export type Topic<T> = {
  name: string;
  validate: (value: unknown) => value is T;
};
export const events = {
  subscribe: "bay.events.v1.subscribe",
  unsubscribe: "bay.events.v1.unsubscribe",
  publish: "bay.events.v1.publish",
  deliver: "bay.events.v1.deliver",
} as const;
