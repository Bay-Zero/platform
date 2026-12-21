[Reference](README.md) / HTTP

# Trusted client HTTP API

These endpoints cover component development, installation and user integrations. Use **POST with a JSON object** unless a different verb is shown. Send `{}` when there are no fields. The tables use field names, with `?` for optional fields. The [local session tutorial](../guides/local-session.md) includes a working request helper.

A trusted nonbrowser client sends `Authorization: Bearer <session>` after login and omits cookies. Use HTTPS beyond local loopback. Browser requests require the configured exact origin and a trusted HTTPS proxy. Browser login sets a Secure HttpOnly cookie. The App frame receives neither credential. Do not mix authentication modes.

The development host currently limits HTTP request bodies to 16 KiB. Transfer bytes separately. Check [failure handling](errors.md) before interpreting a response.

## Accounts and sessions

| Path | Fields | Access and result |
| --- | --- | --- |
| GET `/bay-status` | None | Public initialization flag |
| `/setup` | token, name, password | One-time host setup, creates first Admin |
| `/begin` | client | Returns attempt |
| `/complete` | client, attempt, name, password | Password login, returns session to nonbrowser client |
| `/verification/begin` | client, authority | Returns attempt and current challenge |
| `/verification/complete` | client, attempt, proof | Verified login |
| `/session` | Empty | Current account. GET also supported |
| `/revoke` | Empty | Ends current session |
| `/users` | name, password | Admin creates a user |
| `/disable` | id | Admin disables an account |
| `/recovery/issue` | password | Signed-in user receives recovery code |
| `/recovery/complete` | name, code, password | Complete password recovery |

Names accept 1–64 lowercase letters, digits, dots, underscores or hyphens. The default password limits are a minimum length of 12 JavaScript code units and a maximum of 1,024 UTF-8 bytes. Keep the same random client value across one begin and complete pair.

## Identities and devices

These require a user session. See [Identity](../guides/identity.md) for proof binding and token rotation.

| Path | Fields | Result |
| --- | --- | --- |
| `/identities` | Empty | Linked identities |
| `/identities/begin` | change | Attempt, current challenge and optional target challenge |
| `/identities/complete` | change, attempt, proof, newProof? | Applies the exact change |
| `/devices` | Empty | Device IDs, names and issue times |
| `/devices/register` | name | ID and token for the current session |
| `/devices/renew` | id, token | Rotated token |
| `/devices/revoke` | id | Revokes the device and associated session |
| `/notifications/endpoint` | channel, token | Registers channel endpoint for the current device |

## Workspace and selection

| Path | Fields | Result |
| --- | --- | --- |
| `/workspace/list` | Empty | Approved active entries with id, name, digest and methods |
| `/workspace/call` | id, digest, method, input | Direct JSON action result |
| `/providers/override` | service, method, provider | Sets the user's permitted override |

## Files

The signed-in owner controls these requests. App handlers use [FilesApi](../guides/files.md) to upload.

| Path | Fields | Result |
| --- | --- | --- |
| `/files/list` | offset? | Ready files with id, size, origin and readers |
| `/files/metadata` | id | ID and size |
| `/files/download` | id | Transfer ticket |
| `/files/attachment/<id>` | No body | Authenticated binary response |
| `/files/grant`, `/files/revoke` | id, installation | Change another App's read access |
| `/files/delete` | id | Remove file |

## External registrations

Follow the [pairing sequence](../components/external-apps.md). The WSS upgrade at `/external` goes to the operator's configured WebSocket upstream.

| Path | Fields | Access |
| --- | --- | --- |
| `/external/policy` | grants, user? | Admin sets instance or per-account list |
| `/external/approve` | name, grants, actions? | User approves and receives code |
| `/external/exchange` | code | Single-use code returns id and token |
| `/external/revoke` | id | Owning user revokes registration |

## Component administration

All routes below require a trusted Admin session. The installation `id` comes from staging. Keep account IDs, manifest names and installation IDs separate.

| Path | Fields | Effect or result |
| --- | --- | --- |
| `/admin/stage` | directory **or** git and revision | Returns id, revision and manifest |
| `/admin/install` | id, revision, grants | Approves snapshot and installs stopped |
| `/admin/components` | Empty | Installation records, runtime state and ready methods |
| `/admin/schema` | id, schema | Registers settings schema and returns visible settings |
| `/admin/settings` | id, patch? | Reads settings or applies patch |
| `/admin/resources` | id, budget | Sets cpu, memory, tasks, descriptors, optional swap and ioWeight while stopped |
| `/admin/quotas` | id, total, perUser | Structured byte limits |
| `/admin/usage` | id | structuredBytes |
| `/admin/headroom` | Empty | Local availableBytes |
| `/admin/providers` | service, method, provider, allowOverride? | Sets instance binding |
| `/admin/verification` | id, authority | Selects verification Provider |
| `/admin/verification/migrate` | id, previous, authority | Requests attested issuer migration to id |
| `/admin/activate`, `/admin/restart`, `/admin/deactivate` | id | Runtime lifecycle |
| `/admin/frontend/review` | id | Returns digest, methods and approved flag |
| `/admin/frontend/approve` | id, digest | Approves the reviewed frontend |
| `/admin/frontend/revoke` | id | Withdraws frontend access |
| `/admin/uninstall` | id | Removes the installation |

For a complete sequence see [distribution](../guides/distribution.md) and the [integration test](../../../tests/examples.test.ts).
