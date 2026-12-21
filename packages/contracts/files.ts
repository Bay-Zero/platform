export type Transfer = {
  url: string;
  token: string;
  expires: number;
  id: string;
  size: number;
};
export const objectMethod = "bay.objects.v1.execute";
export type ObjectCommand =
  | {
      op: "prepare";
      internal?: boolean;
      id: string;
      size: number;
      expires: number;
      token: string;
      method: "PUT" | "GET";
    }
  | { op: "stat" | "delete" | "invalidate"; id: string };
export type ObjectApi = {
  [objectMethod]: {
    input: { command: ObjectCommand };
    output: { url?: string; size?: number; missing?: boolean };
  };
};
export type FilesApi = {
  "bay.files.v1.upload": { input: { size: number }; output: Transfer };
  "bay.files.v1.confirm": {
    input: { id: string };
    output: { id: string; size: number };
  };
  "bay.files.v1.download": { input: { id: string }; output: Transfer };
  "bay.files.v1.metadata": {
    input: { id: string };
    output: { id: string; size: number };
  };
  "bay.files.v1.delete": { input: { id: string }; output: null };
};
