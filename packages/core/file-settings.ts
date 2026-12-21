import type { configuration, Settings } from "./configuration";
import type { Store } from "./objects";
import { join } from "node:path";
const id = "core.objects";
const schema: Settings = {
  version: 1,
  fields: {
    kind: { type: "string", choices: ["local", "s3"], default: "local" },
    ...Object.fromEntries(
      ["endpoint", "region", "bucket", "accessKeyId", "secretAccessKey"].map(
        (k) => [
          k,
          {
            type: "string",
            secret: k.endsWith("Key") || k === "accessKeyId",
            required: true,
            when: { field: "kind", equals: "s3" },
          },
        ],
      ),
    ),
  },
};
export async function fileSettings(
  settings: Awaited<ReturnType<typeof configuration>>,
  root: string,
) {
  await settings.register(id, schema);
  async function read(): Promise<Store> {
    const { values, missing } = await settings.read(
      id,
      undefined,
      new Set([id + ".accessKeyId", id + ".secretAccessKey"]),
    );
    if (missing.length) throw Error("incomplete object configuration");
    if (values.kind === "local") return { root: join(root, "objects") };
    const { endpoint, bucket, accessKeyId, secretAccessKey, region } = values;
    return {
      s3: {
        endpoint: String(endpoint),
        bucket: String(bucket),
        accessKeyId: String(accessKeyId),
        secretAccessKey: String(secretAccessKey),
        region: String(region),
      },
    };
  }
  return {
    read,
    async select(actor: string, body: Record<string, unknown>) {
      if (body.kind !== "s3" && body.kind !== "local")
        throw Error("invalid store");
      const patch: Record<string, string> = { kind: body.kind };
      if (body.kind === "s3") {
        for (const k of Object.keys(schema.fields)) {
          if (k === "kind") continue;
          const v = body[k];
          if (typeof v !== "string" || !v.trim())
            throw Error("missing file setting");
          patch[k] = v;
        }
        const url = new URL(patch.endpoint!);
        if (
          url.origin !== patch.endpoint ||
          url.protocol !== "https:" ||
          !/^https:\/\//.test(patch.endpoint!)
        )
          throw Error("HTTPS endpoint required");
      }
      await settings.write(id, { admin: true, actor }, patch);
    },
  };
}
