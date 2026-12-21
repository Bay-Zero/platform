import { connect } from "@bay-zero/sdk";
import { execute, type Command } from "@bay-zero/contracts";
import { engine } from "./engine";
const { url, token, path, capacity } = JSON.parse(await Bun.stdin.text());
const { run } = engine(path, capacity);
connect(url, token, {
  [execute]: async (p) => run((p as { command: Command }).command),
});
