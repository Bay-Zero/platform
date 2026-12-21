import { frontends } from "./frontends";
import { updateManager } from "./recovery/updates";
import { reviewQueue } from "./recovery/hold";
import { backupManager } from "./recovery/backups";
import { auditService } from "./audit";
import { telemetry } from "./telemetry";
import { notifications } from "./notifications";
import { hostKeys } from "./administration";
import { jobService } from "./jobs";
import { objectProvider, fileStorage } from "./index";
import { externalApps } from "./external";
import { componentStorage } from "./component-storage";
import { join, resolve } from "node:path";
import {
  mkdirSync,
  existsSync,
  statSync,
  readFileSync,
  renameSync,
  writeFileSync,
  rmSync,
} from "node:fs";
import {
  router,
  bootstrap,
  passwordProvider,
  identity,
  localApi,
  credential,
  verifier,
  administration,
} from "./index";
const dir = resolve(process.env.BAY_DATA ?? ".bay");
const deploymentRoot = resolve(process.env.BAY_ROOT ?? dir);
mkdirSync(dir, { recursive: true, mode: 0o700 });
const tokenFile = join(dir, "setup-token");
const local = join(dir, "bay.sqlite"),
  pg = join(dir, "postgres.url");
if (existsSync(local) && existsSync(pg))
  throw Error("Database migration required");
const remote = existsSync(pg);
if (remote && process.platform !== "win32" && (statSync(pg).mode & 0o077) !== 0)
  throw Error("Insecure database settings");
const path = remote ? readFileSync(pg, "utf8").trim() : local;
if (remote && !/^postgres(ql)?:\/\//.test(path))
  throw Error("Invalid database settings");

const r = router();
const stops: Array<() => Promise<unknown>> = [() => r.stop()];
async function stop() {
  for (const fn of stops.reverse()) await fn();
}
try {
  if ((remote || !existsSync(path)) && !existsSync(tokenFile))
    writeFileSync(tokenFile, credential(), { mode: 0o600, flag: "wx" });
  const database = await bootstrap(r, path);
  stops.push(database.close);
  componentStorage(r, database.db);

  const audit = await auditService(r, database.db);
  stops.push(async () => audit.close());
  const operations = await telemetry(r, database.db);
  stops.push(async () => {
    try {
      await operations.close();
    } catch {
      console.warn("Telemetry flush unavailable");
    }
  });
  const password = await passwordProvider(r);
  stops.push(password.close);
  const admin = await administration(
    dir,
    r,
    database.db,
    undefined,
    remote ? "postgres" : "sqlite",
    deploymentRoot,
  );
  stops.push(admin.close);
  const auth = await identity(
    database.db,
    password.client,
    verifier(
      existsSync(tokenFile) ? readFileSync(tokenFile, "utf8") : credential(),
    ),
    {},
    Date.now,
    admin.methods,
  );
  const complete = await auth.initialized();
  if (complete) rmSync(tokenFile, { force: true });
  else if (!existsSync(tokenFile)) throw Error("Setup token missing");
  if (process.argv.includes("--recover-admin")) {
    const file = join(dir, "emergency-token");
    const temp = file + "." + crypto.randomUUID();
    writeFileSync(temp, await auth.issueEmergency(), {
      mode: 0o600,
      flag: "wx",
    });
    renameSync(temp, file);
    console.log("Read emergency credential from", file);
  }
  const objects = await objectProvider(
    r,
    await admin.objects.read(),
    process.env.BAY_OBJECT_ORIGIN
      ? {
          publicOrigin: process.env.BAY_OBJECT_ORIGIN,
          port: Number(process.env.BAY_OBJECT_PORT ?? 3775),
        }
      : {},
  );
  stops.push(objects.close);
  const backups = process.env.BAY_RECIPIENT
    ? await backupManager(dir, database.db, objects, audit, {
        directory: process.env.BAY_BACKUPS ?? join(dir, "backups"),
        recipient: process.env.BAY_RECIPIENT,
        release: process.env.BAY_RELEASE ?? "development",
        ...(process.env.BAY_SECONDARY && {
          secondary: process.env.BAY_SECONDARY,
        }),
      })
    : undefined;
  if (backups) stops.push(async () => backups.close());
  const files = await fileStorage(r, database.db, objects);
  stops.push(async () => files.close());
  const external = await externalApps(r, database.db, auth);
  stops.push(async () => external.close());
  const notices = await notifications(
    r,
    database.db,
    auth,
    hostKeys(dir),
    admin.resolve,
    admin.installations,
  );
  const forgetDevice = auth.onDeviceRevoked(
    (device) =>
      void notices
        .disableDevice(device)
        .catch(() => console.warn("Device cleanup deferred")),
  );
  stops.push(async () => {
    forgetDevice();
  });
  const jobs = await jobService(
    r,
    database.db,
    {
      active: auth.active,
      list: admin.installations,
      jobGrants: external.jobGrants,
    },
    {},
    notices.work,
  );
  const detach = notices.bind(jobs.queue);
  stops.push(async () => detach());
  stops.push(() => jobs.close());
  if (process.env.BAY_SAFE_MODE !== "1") await admin.reconcile();
  const hostSampleMs = Number(process.env.BAY_HOST_SAMPLE_MS ?? 30000);
  if (!Number.isSafeInteger(hostSampleMs) || hostSampleMs <= 0)
    throw Error("Invalid sample interval");
  let sampling = false;
  const metricsTimer = setInterval(async () => {
    if (sampling) return;
    sampling = true;
    try {
      await operations.sampleHost(
        (await admin.installations()).filter((i) => i.active).map((i) => i.id),
      );
    } catch {
      console.warn("Host metrics unavailable");
    } finally {
      sampling = false;
    }
  }, hostSampleMs);
  stops.push(async () => clearInterval(metricsTimer));
  const updates =
    backups && process.env.BAY_ROOT
      ? await updateManager(process.env.BAY_ROOT, backups, audit, () =>
          setTimeout(() => process.kill(process.pid, "SIGTERM"), 250),
        )
      : undefined;
  const workspace = await frontends(deploymentRoot, r, database.db, admin);
  const api = localApi(
    {
      ...auth,
      async emergency(...args) {
        const result = await auth.emergency(...args);
        rmSync(join(dir, "emergency-token"), { force: true });
        return result;
      },
      async setup(...args) {
        const account = await auth.setup(...args);
        rmSync(tokenFile, { force: true });
        return account;
      },
    },
    {
      port: Number(process.env.BAY_PORT ?? 3774),
      maxBody: 16384,
      ...(process.env.BAY_ORIGIN && { origin: process.env.BAY_ORIGIN }),
    },
    admin,
    external,
    files,
    notices,
    {
      audit,
      workspace,
      operations,
      review: reviewQueue(database.db),
      ...(updates && { updates }),
      ...(backups && { backups }),
    },
  );
  stops.push(api.close);
  if (process.env.BAY_READY)
    writeFileSync(process.env.BAY_READY, String(process.pid), {
      mode: 0o600,
      flag: "wx",
    });
  console.log("Bay Zero development API", api.url);
  if (process.env.BAY_ORIGIN)
    console.log("External App upstream (exact path only)", r.url + "/external");
  if (!complete)
    console.log("Read the one-time setup credential from", tokenFile);
  await new Promise<void>((resolve) => {
    process.once("SIGINT", () => resolve());
    process.once("SIGTERM", () => resolve());
  });
} finally {
  await stop();
}
