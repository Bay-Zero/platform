"use strict";
const view = document.querySelector("#view"),
  nav = document.querySelector("nav"),
  notice = document.querySelector("#notice");
let user;
function node(tag, text, parent = view, style) {
  const el = document.createElement(tag);
  if (text !== undefined) el.textContent = text;
  if (style) el.className = style;
  parent.append(el);
  return el;
}
async function run(fn, button) {
  notice.textContent = "";
  if (button) button.disabled = true;
  try {
    await fn();
  } catch (err) {
    notice.textContent = err.message;
    notice.scrollIntoView({ block: "nearest" });
  } finally {
    if (button) button.disabled = false;
  }
}
function button(label, fn, parent = view, style) {
  const el = node("button", label, parent, style);
  el.type = "button";
  el.onclick = () => run(fn, el);
  return el;
}
async function call(path, body = {}) {
  const res = await fetch(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    redirect: "error",
  });
  if (!res.ok)
    throw Error(
      res.status === 403
        ? "Access denied. Check your credentials and permissions."
        : res.status === 400
          ? "Check the values and try again."
          : "The operation could not be completed. Check service availability before trying again.",
    );
  return res.json();
}
let bridge;
function openApp(app) {
  heading(app.name);
  const frame = document.createElement("iframe");
  frame.title = app.name;
  frame.sandbox = "allow-scripts";
  frame.referrerPolicy = "no-referrer";
  frame.src = "/app-frame/" + app.id + "/" + app.digest;
  const { port1, port2 } = new MessageChannel();
  bridge = port1;
  let pending = 0;
  port1.onmessage = async ({ data }) => {
    if (
      bridge !== port1 ||
      !frame.isConnected ||
      !Number.isSafeInteger(data?.id)
    )
      return;
    const { id, method, input } = data;
    if (!app.methods.includes(method) || pending >= 8)
      return port1.postMessage({ id, error: "denied" });
    pending++;
    try {
      const result = await call("/workspace/call", {
        id: app.id,
        digest: app.digest,
        method,
        input,
      });
      port1.postMessage({ id, result });
    } catch {
      port1.postMessage({ id, error: "unavailable" });
    } finally {
      pending--;
    }
  };
  frame.addEventListener(
    "load",
    () => frame.contentWindow.postMessage("bay.workspace.v1", "*", [port2]),
    { once: true },
  );
  view.append(frame);
}
function heading(title) {
  bridge?.close();
  bridge = undefined;
  view.replaceChildren();
  nav.replaceChildren();
  const pages = [
    ["Workspace", workspace],
    ["Files", files],
    ["Account", account],
  ];
  if (user.role === "Admin") pages.push(["Admin", admin]);
  for (const [name, fn] of pages) {
    const link = button(name, fn, nav);
    if (name === title) link.setAttribute("aria-current", "page");
  }
  button(
    "Sign out",
    async () => {
      await call("/revoke");
      location.reload();
    },
    nav,
  );
  node("small", user.name + " / " + user.role);
  node("h1", title);
}
async function signIn(first) {
  view.replaceChildren(
    document.querySelector("#login").content.cloneNode(true),
  );
  const form = view.querySelector("form");
  view.querySelector("h1").textContent = first
    ? "Set up your Bay"
    : "Welcome back";
  view.querySelector("p").textContent = first
    ? "Create the first Admin account with the one-time token from your host. Use a lowercase username and at least 12 characters for the password."
    : "Sign in to open your workspace and manage your files.";
  if (!first) view.querySelector("#setup").remove();
  else {
    form.elements.password.minLength = 12;
    form.elements.password.autocomplete = "new-password";
  }
  const submit = form.querySelector("button");
  submit.textContent = first ? "Create Admin account" : "Sign in";
  form.onsubmit = (e) => {
    e.preventDefault();
    run(async () => {
      const values = Object.fromEntries(new FormData(form));
      if (first) {
        await call("/setup", values);
        await signIn(false);
      }
      const client = crypto.randomUUID(),
        { attempt } = await call("/begin", { client });
      await call("/complete", {
        client,
        attempt,
        name: values.name,
        password: values.password,
      });
      user = await call("/session");
      await workspace();
    }, submit);
  };
}
async function workspace() {
  heading("Workspace");
  const apps = await call("/workspace/list");
  if (apps.length) {
    for (const app of apps) button(app.name, () => openApp(app));
    return;
  }
  const box = node("div", undefined, view, "empty");
  node("h2", "No Apps yet", box);
  node(
    "p",
    user.role === "Admin"
      ? "Install an App from a local directory or a Git revision to get started."
      : "Your Admin can install Apps for this Bay. Your files and account are available now.",
    box,
  );
  if (user.role === "Admin") button("Manage Apps", admin, box);
}
function row(name, detail) {
  const line = node("div", undefined, view, "row"),
    label = node("div", undefined, line);
  node("p", name, label);
  node("code", detail, label);
  return node("div", undefined, line, "actions");
}
async function files() {
  heading("Files");
  const list = await call("/files/list");
  if (!list.length)
    node("p", "Files you upload through Apps will appear here.", view, "empty");
  for (const { id, size, origin } of list) {
    const actions = row(id, size.toLocaleString() + " bytes · " + origin);
    const form = node("form", undefined, actions);
    form.method = "post";
    form.action = "/files/attachment/" + id;
    node("button", "Download", form);
    for (const op of ["grant", "revoke"])
      button(
        op === "grant" ? "Share" : "Revoke",
        async () => {
          const installation = prompt("App installation ID");
          if (installation) {
            await call("/files/" + op, { id, installation });
            await files();
          }
        },
        actions,
        "secondary",
      );
    button(
      "Delete",
      async () => {
        if (confirm("Delete this file permanently?")) {
          await call("/files/delete", { id });
          await files();
        }
      },
      actions,
      "danger",
    );
  }
}
async function account() {
  heading("Account");
  node("h2", "Login methods");
  for (const method of await call("/identities"))
    row(method.authority, method.subject);
  node("h2", "Devices");
  const devices = await call("/devices");
  if (!devices.length) node("p", "No devices registered.");
  for (const d of devices)
    button(
      "Revoke",
      async () => {
        await call("/devices/revoke", { id: d.id });
        await account();
      },
      row(d.name, d.id),
      "danger",
    );
}
function formFor(title, fields, save) {
  const block = node("details");
  node("summary", title, block);
  const form = node("form", undefined, block);
  for (const [key, label, type = "text"] of fields) {
    const control = node(
      type === "json" ? "textarea" : "input",
      undefined,
      node("label", label, form),
    );
    control.name = key;
    control.required = true;
    if (type !== "json") control.type = type;
  }
  const submit = node("button", title, form);
  form.onsubmit = (e) => {
    e.preventDefault();
    run(async () => {
      const data = Object.fromEntries(new FormData(form));
      for (const [key, , type] of fields)
        if (type === "json") data[key] = JSON.parse(data[key]);
      const result = await save(data);
      if (result !== undefined) {
        form.querySelector("pre")?.remove();
        node("pre", JSON.stringify(result, null, 2), form);
      }
    }, submit);
  };
}
async function admin() {
  heading("Admin");
  const components = await call("/admin/components");
  node("h2", "Components · " + components.length);
  if (!components.length)
    node(
      "p",
      "Nothing installed. Review the source and requested permissions before installation.",
      view,
      "empty",
    );
  for (const item of components) {
    const actions = row(
      item.manifest.id + " · " + item.state,
      item.id + " · " + item.manifest.version,
    );
    if (item.manifest.frontend)
      button(
        "Review frontend",
        async () => {
          const id = item.id;
          const { digest, methods, approved } = await call(
            "/admin/frontend/review",
            { id },
          );
          const op = approved ? "revoke" : "approve";
          if (
            confirm(
              op +
                " frontend for " +
                item.manifest.id +
                "?\n" +
                digest +
                "\n" +
                methods.join("\n"),
            )
          )
            await call("/admin/frontend/" + op, { id, digest });
        },
        actions,
      );
    for (const op of item.active
      ? ["restart", "deactivate"]
      : ["activate", "uninstall"]) {
      button(
        op[0].toUpperCase() + op.slice(1),
        async () => {
          if (
            op === "uninstall" &&
            !confirm("Uninstall this component and keep its data?")
          )
            return;
          await call("/admin/" + op, { id: item.id });
          await admin();
        },
        actions,
        op === "uninstall" ? "danger" : "secondary",
      );
    }
  }
  async function stage(source) {
    const item = await call("/admin/stage", source);
    const grants = item.manifest.permissions;
    if (
      confirm(
        "Install " +
          item.manifest.id +
          " at " +
          item.revision +
          "?\nRequested permissions\n" +
          (grants.join("\n") || "None"),
      )
    ) {
      await call("/admin/install", {
        id: item.id,
        revision: item.revision,
        grants,
      });
      await admin();
    }
  }
  node("h2", "Install");
  formFor(
    "Review local source",
    [["directory", "Directory on the host"]],
    stage,
  );
  formFor(
    "Review Git source",
    [
      ["git", "Repository"],
      ["revision", "Pinned revision"],
    ],
    stage,
  );
  node("h2", "Manage");
  formFor(
    "Create user",
    [
      ["name", "Username"],
      ["password", "Initial password", "password"],
    ],
    async (data) => {
      await call("/users", data);
      await admin();
    },
  );
  for (const [label, path] of [
    ["Storage headroom", "headroom"],
    ["Diagnostics", "operations/stats"],
    ["Audit history", "audit/query"],
    ["Review restored work", "restore/list"],
    ["Backups", "backups/list"],
  ])
    formFor(label, [], () => call("/admin/" + path));
  formFor("Create protected backup", [], () => call("/admin/backups/create"));
  formFor(
    "Component settings",
    [
      ["id", "Installation ID"],
      ["patch", "Settings patch (JSON)", "json"],
    ],
    (data) => call("/admin/settings", data),
  );
  formFor(
    "Resource limits for an inactive component",
    [
      ["id", "Installation ID"],
      ["budget", "CPU, memory, tasks and descriptors (JSON)", "json"],
    ],
    (data) => call("/admin/resources", data),
  );
  formFor(
    "Storage quota",
    [
      ["id", "Installation ID"],
      ["total", "Total bytes", "number"],
      ["perUser", "Bytes per user", "number"],
    ],
    (data) =>
      call("/admin/quotas", {
        ...data,
        total: Number(data.total),
        perUser: Number(data.perUser),
      }),
  );
  formFor(
    "Select Provider",
    [
      ["service", "Service installation"],
      ["method", "Method"],
      ["provider", "Provider installation"],
    ],
    (data) => call("/admin/providers", data),
  );
  formFor("Resume reviewed job", [["id", "Job ID"]], (data) =>
    call("/admin/restore/resume", data),
  );
  node("h2", "Updates");
  for (const target of ["platform", "supervisor"]) {
    formFor("Review " + target + " releases", [], () =>
      call("/admin/updates/list", { target }),
    );
    formFor(
      "Stage " + target,
      [
        ["revision", "Revision"],
        ["sha256", "SHA-256"],
        ["permissions", "Approved permissions (JSON array)", "json"],
      ],
      (data) => call("/admin/updates/stage", { target, ...data }),
    );
    for (const op of ["activate", "confirm", "rollback"])
      formFor(
        op[0].toUpperCase() + op.slice(1) + " " + target,
        op === "activate" ? [["revision", "Staged revision"]] : [],
        async (data) => {
          if (confirm("Proceed with " + target + " " + op + "?"))
            return call("/admin/updates/" + op, { target, ...data });
        },
      );
  }
}
run(async () => {
  const status = await fetch("/bay-status").then((r) => r.json());
  if (!status.initialized) return signIn(true);
  try {
    user = await call("/session");
  } catch {
    return signIn(false);
  }
  await workspace();
});
