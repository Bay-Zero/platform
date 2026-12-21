// The compiled platform dispatches each built-in Provider as its own process.
switch (process.argv[2]) {
  case "--sqlite":
    await import("../sqlite/index");
    break;
  case "--postgres":
    await import("../postgres/index");
    break;
  case "--password":
    await import("../password/index");
    break;
  case "--files":
    await import("../files/index");
    break;
  case "--restore":
    process.env.BAY_COMPILED = "1";
    process.argv.splice(2, 1);
    await import("./recovery/cli");
    break;
  default:
    process.env.BAY_COMPILED = "1";
    await import("./dev");
}
export {};
