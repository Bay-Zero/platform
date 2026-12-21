import { test, expect } from "bun:test";
import { parseManifest, parseFrame } from "@bay-zero/contracts";
import { runLifecycle } from "@bay-zero/sdk";
test("versioned manifest", () => {
  const m: import("@bay-zero/contracts").Manifest = {
    schema: 1,
    id: "bay.db",
    version: "1.2.3",
    kind: "provider",
    start: ["bun", "run.ts"],
    permissions: [],
    capabilities: ["db"],
    dependencies: { storage: "^1.0.0" },
  };
  expect(parseManifest(JSON.stringify(m))).toEqual(m);
  for (const patch of [
    { schema: 2 },
    { dependencies: { foo: "??" } },
    { start: "sh" },
    { permissions: ["a", "a"] },
    { kind: "app", frontend: "../a" },
    { id: "../x" },
    { foo: true },
  ])
    expect(() => parseManifest(JSON.stringify({ ...m, ...patch }))).toThrow();
});
test("request, notification and response validation", () => {
  for (const x of [
    { method: "a.v1.b" },
    { method: "a.v1.b", id: 0, params: {} },
    { id: "x", result: null },
    { id: 1, error: { code: -1, message: "bad" } },
  ])
    expect(parseFrame(JSON.stringify({ jsonrpc: "2.0", ...x }))).toMatchObject(
      x,
    );
  for (const x of [
    { method: "x" },
    { method: "x.v1.y", params: null },
    { id: 1, error: {} },
    { id: 1, result: true, error: null },
    { result: 1 },
    { id: null, method: "a.v1.b" },
  ])
    expect(() =>
      parseFrame(JSON.stringify({ jsonrpc: "2.0", ...x })),
    ).toThrow();
});
for (const failure of ["initialize", "start", "none"])
  test("lifecycle failure at " + failure, async () => {
    const c = new AbortController(),
      calls: string[] = [];
    const step = async (s: string) => {
      calls.push(s);
      if (s === failure) throw Error(s);
    };
    const run = runLifecycle(
      {
        initialize: () => step("initialize"),
        start: () => step("start"),
        shutdown: () => step("shutdown"),
      },
      c,
      (v) => {
        calls.push(String(v));
        if (v) c.abort();
      },
    );
    if (failure === "none") await run;
    else await expect(run).rejects.toThrow(failure);
    expect(calls).toEqual([
      "initialize",
      ...(failure === "initialize" ? [] : ["start"]),
      ...(failure === "none" ? ["true"] : []),
      "false",
      "shutdown",
    ]);
  });
