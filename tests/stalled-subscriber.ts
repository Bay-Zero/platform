import { connect } from "@bay-zero/sdk";
const { url, token, topic } = JSON.parse(await Bun.stdin.text());
const client = connect(url, token);
while (!client.ready) await Bun.sleep(5);
await client.subscribe(
  { name: topic, validate: (v): v is string => typeof v === "string" },
  () => {},
);
console.log("ready");
Bun.sleepSync(10000);
