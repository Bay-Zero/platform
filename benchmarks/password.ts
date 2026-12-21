import { router, passwordProvider, credential } from "@bay-zero/core";
import { createVerifier, verifyPassword } from "@bay-zero/contracts";
const r = router();
try {
  const p = await passwordProvider(r);
  try {
    const password = credential();
    const hash = await p.client.call(createVerifier, { password });
    for (const parallel of [1, 2]) {
      const start = performance.now();
      const samples: number[] = [];
      await Promise.all(
        Array.from({ length: parallel }, async () => {
          for (let i = 0; i < 8; i++) {
            const before = performance.now();
            if (
              !(await p.client.call(verifyPassword, {
                password,
                verifier: hash,
              }))
            )
              throw Error();
            samples.push(performance.now() - before);
          }
        }),
      );
      console.log({
        parallel,
        perSecond: (
          (samples.length * 1000) /
          (performance.now() - start)
        ).toFixed(2),
        maximumMs: Math.round(Math.max(...samples)),
      });
    }
  } finally {
    await p.close();
  }
} finally {
  await r.stop();
}
