import { createRequire } from "node:module";
import { join } from "node:path";
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  mkdirSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { spawn, execFileSync } from "node:child_process";
import { createServer } from "node:https";
import { request } from "node:http";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
const { chromium } = createRequire(import.meta.url)(
  process.env.BAY_PLAYWRIGHT ?? "playwright-core",
);
const dir = mkdtempSync(join(tmpdir(), "bay-web-"));
let browser, server, child;
try {
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "ec",
      "-pkeyopt",
      "ec_paramgen_curve:prime256v1",
      "-noenc",
      "-days",
      "1",
      "-keyout",
      "key",
      "-out",
      "cert",
      "-subj",
      "/CN=localhost",
    ],
    { cwd: dir, stdio: "ignore" },
  );
  let upstream;
  server = createServer(
    {
      key: readFileSync(join(dir, "key")),
      cert: readFileSync(join(dir, "cert")),
    },
    (req, res) => {
      const stream = request(
        upstream + req.url,
        {
          method: req.method,
          headers: { ...req.headers, "x-forwarded-proto": "https" },
        },
        (response) => {
          res.writeHead(response.statusCode, response.headers);
          response.pipe(res);
        },
      );
      stream.on("error", () => res.destroy());
      req.pipe(stream);
    },
  );
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = "https://127.0.0.1:" + server.address().port;
  child = spawn("bun", ["packages/core/dev.ts"], {
    env: {
      ...process.env,
      BAY_DATA: join(dir, "data"),
      BAY_ROOT: dir,
      BAY_PORT: "0",
      BAY_ORIGIN: origin,
    },
    stdio: ["ignore", "pipe", "inherit"],
  });
  const [data] = await once(child.stdout, "data");
  upstream = data.toString().match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
  if (!upstream) throw Error("no upstream");
  browser = await chromium.launch({
    executablePath: process.env.BAY_CHROMIUM ?? "/usr/bin/chromium",
    headless: true,
  });
  const page = await browser.newPage({ ignoreHTTPSErrors: true });
  page.setDefaultTimeout(5000);
  page.on("pageerror", (error) => console.error(error.message));
  await page.goto(origin);
  await page
    .getByLabel("Setup token")
    .fill(readFileSync(join(dir, "data", "setup-token"), "utf8"));
  await page.getByLabel("Username").fill("admin");
  await page.getByLabel("Password").fill(randomUUID());
  await page.getByText("Create Admin account").click();
  await page.getByText("No Apps yet").waitFor();
  await page.getByText("Manage Apps").click();
  await page.getByText("Storage headroom").first().click();
  await page.getByRole("button", { name: "Storage headroom" }).click();
  await page.getByText(/availableBytes/).waitFor();
  if (process.env.BAY_SYSTEMD === "1") {
    const directory = join(dir, "demo-source");
    mkdirSync(directory);
    const grants = ["bay.files.v1.upload", "bay.files.v1.confirm"];
    const method = "demo.v1.echo";
    writeFileSync(
      join(directory, "bay.json"),
      JSON.stringify({
        id: "demo",
        version: "1.0.0",
        schema: 1,
        kind: "app",
        capabilities: [method],
        permissions: grants,
        dependencies: {},
        frontend: "index.html",
        frontendMethods: [method],
        start: ["bun", "main.ts"],
      }),
    );
    writeFileSync(
      join(directory, "main.ts"),
      `import {connect,transfer} from ${JSON.stringify(join(process.cwd(), "packages/sdk/index.ts"))}
    const {url,token}=JSON.parse(await Bun.stdin.text())
    const client=connect(url,token,{"demo.v1.echo":async()=>{
    const ticket=await client.call("bay.files.v1.upload",{size:6})
    await transfer(ticket,"sample")
    await client.call("bay.files.v1.confirm",{id:ticket.id})
    return "verified"
    }},{},{"demo.v1.echo":v=>v.n===1})`,
    );
    writeFileSync(
      join(directory, "index.html"),
      `<!doctype html><body>waiting<script>
    onmessage=e=>{
      if(e.source!==parent||e.data!=="bay.workspace.v1")return
      try{document.cookie;document.body.textContent="cookie available";return}catch{}
      try{localStorage.getItem("test");document.body.textContent="storage available";return}catch{}
      const port=e.ports[0]
      port.onmessage=({data})=>document.body.textContent=data.result||data.error
      window.send=()=>port.postMessage({id:1,method:"demo.v1.echo",input:{n:1}})
      window.send()
    }</script>`,
    );
    const api = (path, body = {}) =>
      page.evaluate(
        async ({ path, body }) => {
          const response = await fetch(path, {
            method: "POST",
            body: JSON.stringify(body),
          });
          if (!response.ok) throw Error(path + " failed " + response.status);
          return response.json();
        },
        { path, body },
      );
    const { id, revision } = await api("/admin/stage", { directory });
    await api("/admin/install", { id, revision, grants });
    await api("/admin/activate", { id });
    readFileSync(join(dir, "deployments", "apps", id, "index.html"));
    if ((await api("/workspace/list")).length)
      throw Error("premature frontend approval");
    const { digest } = await api("/admin/frontend/review", { id });
    await api("/admin/frontend/approve", { id, digest });
    await page.getByRole("button", { name: "Workspace" }).click();
    await page.getByRole("button", { name: "demo" }).click();
    const frame = page.frameLocator("iframe");
    await frame.getByText("verified").waitFor();
    await api("/admin/frontend/revoke", { id });
    await frame.locator("body").evaluate(() => window.send());
    await frame.getByText("unavailable").waitFor();
    await api("/admin/uninstall", { id });
    await page.getByRole("button", { name: "Files" }).click();
    const download = page.waitForEvent("download");
    await page.getByRole("button", { name: "Download" }).click();
    if (readFileSync(await (await download).path(), "utf8") !== "sample")
      throw Error("wrong download");
    console.log(
      "Sandbox, bridge, live revocation and owner download after uninstall passed",
    );
  }
  await page.setViewportSize({ width: 375, height: 760 });
  if (
    await page.evaluate(() => document.documentElement.scrollWidth > innerWidth)
  )
    throw Error("mobile overflow");
  await page.getByText("Sign out").click();
  await page.getByText("Welcome back").waitFor();
  console.log(
    "Browser setup, sign-in, empty workspace, Admin request, mobile width and logout passed",
  );
} finally {
  await browser?.close();
  server?.closeAllConnections();
  server?.close();
  if (child && child.exitCode === null) {
    child.kill();
    await once(child, "exit");
  }
  rmSync(dir, { recursive: true, force: true });
}
