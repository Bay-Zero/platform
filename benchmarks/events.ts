import { router } from "@bay-zero/core";
import { connect } from "@bay-zero/sdk";
import { events } from "@bay-zero/contracts";
const topic = {
  name: "bench.v1.tick",
  validate: (v: unknown): v is number => typeof v === "number",
};
for (const count of [1, 8, 32]) {
  const r = router();
  const publisher = connect(
    r.url,
    r.issue({
      name: "bench",
      provides: new Set(),
      grants: new Set([events.publish, "publish." + topic.name]),
    }),
  );
  const clients = Array.from({ length: count }, (_, i) =>
    connect(
      r.url,
      r.issue({
        name: "subscriber" + i,
        provides: new Set(),
        grants: new Set([events.subscribe, "subscribe." + topic.name]),
      }),
    ),
  );
  try {
    const end = performance.now() + 5000;
    while (!publisher.ready || !clients.every((c) => c.ready)) {
      if (performance.now() > end) throw Error("startup");
      await Bun.sleep(5);
    }
    let received = 0;
    await Promise.all(clients.map((c) => c.subscribe(topic, () => received++)));
    const start = performance.now();
    for (let n = 0; n < 200; n++) await publisher.publish(topic, n);
    const elapsed = performance.now() - start;
    await Bun.sleep(50);
    console.log({
      subscribers: count,
      received,
      publishesPerSecond: Math.round(200000 / elapsed),
      rssMiB: Math.round(process.memoryUsage.rss() / 1048576),
    });
  } finally {
    publisher.close();
    for (const client of clients) client.close();
    await r.stop();
  }
}
