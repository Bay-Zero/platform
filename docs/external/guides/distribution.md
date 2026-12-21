[Guides](README.md) / Distribution

# From source to an active installation

## Prepare a self-contained directory

Develop against the workspace versions of `@bay-zero/contracts` and `@bay-zero/sdk`. Resolve imports at build time. Keep public contract modules independent of server code. See [the build script](../../../example/build.ts).

```sh
mkdir -p scratch/bundle
bun build scratch/main.ts --target=bun --outfile=scratch/bundle/main.js
```

Add [bay.json](../reference/manifest.md) at the bundle root. Include every runtime asset, the optional frontend document and any settings schema you want the operator to register. Leave out credentials, test data, symlinks and local dependency directories. Directory staging skips `.git` and `node_modules`. A build declared in the manifest executes on the host after approval, so document what it runs and needs.

## Hand off to the operator

Send the source revision, supported host requirements, bundle, methods, explanation for each grant, required settings, data retention expectations and tested resource budget. Make it clear which actions have side effects and how callers reconcile a timeout.

On a test Bay use [a trusted client](local-session.md) for these [Admin requests](../reference/http.md).

1. Stage an absolute directory on the Bay host, or a Git source pinned to a full lowercase 40-hex commit. The repository root must contain the manifest. The returned `revision` identifies the staged snapshot. Keep it with the returned `id`.
2. Review code, build commands and permissions. Install using the returned revision and exact reviewed permission set. A changed snapshot requires fresh staging. Installation leaves the component stopped.
3. Register settings, set required values and configure resource limits. CPU is expressed in cores, memory and swap in bytes. Budget for runtime overhead as well as payloads.
4. Activate dependencies first. Bind Providers before starting dependent Services. Check `ready` in `/admin/components` for the expected method. Review App frontend approval separately.
5. Exercise a real call, a rejected call and a restart. Stop dependents first when removing components.

## Ship a revision

Change the manifest version and describe contract and schema compatibility. Test on a fresh installation and retained data where supported. Staging a second bundle creates a new installation ID with a separate namespace. It does not carry over settings, file grants, Provider bindings or frontend approval. Avoid promising an in-place component upgrade or automatic data migration. Coordinate changes with the operator before removing the old installation.
