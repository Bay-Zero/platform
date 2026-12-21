export type ConfigSnapshot = {
  values: Record<string, string | number | boolean>;
  missing: string[];
};
export const configRead = "bay.configuration.v1.read",
  configChanged = "bay.configuration.v1.changed";
