[Guides](README.md) / Local session

# Start an isolated development Bay

For local testing only. Use a Linux systemd user session. These commands create a fresh SQLite Bay with a random password and an ephemeral loopback port. The client deliberately forgets the password on exit. Use a new directory for every run.

## Start the server

From the checkout root, in a shell with no production Bay environment variables, run the following. Leave this terminal open.

```sh
lab=$(mktemp -d)
printf '%s\n' "$lab"
BAY_ROOT="$lab" BAY_DATA="$lab" BAY_PORT=0 bun packages/core/dev.ts
```

Note the temporary directory and the printed loopback URL. Do not copy or print the contents of the setup file.

## Prepare a trusted client

In a second terminal at the same checkout, save this as `scratch/client.ts`. Create `scratch` first if needed. This helper is for trusted host-side tests. It uses the setup credential exactly once and keeps the resulting Admin session in memory. Never bundle it with a component.

```ts
const [directory, base] = Bun.argv.slice(2);
if (!directory || !base || !/^http:\/\/127\.0\.0\.1:\d+\/?$/.test(base))
  throw Error("Expected temporary directory and loopback URL");

let session = "";
async function post<T = unknown>(path: string, body: object = {}) {
  const response = await fetch(new URL(path, base), {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(20000),
    headers: {
      "Content-Type": "application/json",
      ...(session && { Authorization: "Bearer " + session }),
    },
    body: JSON.stringify(body),
  });
  if (!response.ok) throw Error(path + " returned " + response.status);
  return response.json() as Promise<T>;
}

const login = { name: "admin", password: crypto.randomUUID() };
const token = await Bun.file(directory + "/setup-token").text();
await post("/setup", { ...login, token });
const client = crypto.randomUUID();
const { attempt } = await post<{ attempt: string }>("/begin", { client });
session = (await post<{ session: string }>("/complete", { ...login, client, attempt })).session;
```

Append the [first App calls](../getting-started/first-app.md#make-the-first-call) or your own test to the same file. Then run it once, substituting the directory and URL printed by **your test server**.

```sh
bun scratch/client.ts /tmp/REPLACE_ME http://127.0.0.1:PORT
```

## Stop and clean up

Stop the server with Ctrl+C in the first terminal. Once it exits, verify the path printed by `printf '%s\n' "$lab"` and remove only that temporary directory. Keep your source in `scratch` for the next build. If the test failed after setup, start afresh. Setup closes after the first successful request.
