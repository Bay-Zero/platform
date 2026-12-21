import { connect } from "@bay-zero/sdk";
const { url, token } = JSON.parse(await Bun.stdin.text());
connect(url, token, {
  "test.v1.echo": async (input, ctx) => ({ input, caller: ctx.caller }),
});
