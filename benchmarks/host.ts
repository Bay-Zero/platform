import { launch, runtimeDefaults } from "@bay-zero/core";
for (const memory of [runtimeDefaults.memory, 2 * runtimeDefaults.memory]) {
  const elapsed: number[] = [],
    rss: number[] = [];
  for (let i = 0; i < 5; i++) {
    const start = performance.now();
    const child = launch(
      crypto.randomUUID(),
      process.cwd(),
      [process.execPath, "-e", "console.log(process.memoryUsage.rss())"],
      { ...runtimeDefaults, memory },
    );
    child.stdin.end();
    const value = Number(await new Response(child.stdout).text());
    if ((await child.exited) !== 0 || !value) throw Error("launch failed");
    elapsed.push(performance.now() - start);
    rss.push(value);
  }
  console.log({
    limitMiB: memory / 1048576,
    medianLaunchAndExitMs: Math.round(elapsed.sort((a, b) => a - b)[2]!),
    maximumRssMiB: Math.round(Math.max(...rss) / 1048576),
  });
}
