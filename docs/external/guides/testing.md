[Guides](README.md) / Testing

# Test before handing off a bundle

Start with [the disposable fixture](../../../tests/examples.test.ts). For your own component, adapt its build path, permissions and assertions. Add a non-Admin user so the test exercises the same authority as a real caller. Run against temporary state only.

| Test | What to verify |
| --- | --- |
| Clean installation | Bundle contains its assets. A cold start registers every expected route |
| Invalid input | Missing, unexpected and oversized fields fail before side effects |
| Least privilege | An unlisted Workspace method fails. Removing a downstream grant blocks the delegated call |
| Two users | A row or file ID from one account gives the other no access |
| Restart | Schema registration is repeatable. Configuration refreshes. Missed events do not corrupt state |
| Provider outage | The selected implementation fails closed. No substitute receives the request |
| Interrupted write | A lost result can be reconciled without blindly repeating the mutation |
| Resource pressure | Large inputs, slow dependencies and concurrent requests stay bounded |
| Shutdown | Watches, streams and clients close even after partial startup |

## Diagnose “Access denied”

First identify which request failed. Record the path or method, HTTP status or RPC code, installation ID and safe correlation ID. Leave request bodies and credentials out of bug reports.

1. **Login** — Check the Bay URL, account name, active status, fresh attempt and matching client value. A stale session needs a new login. Browser requests require the configured HTTPS origin. A local bearer client should send no cookies.
2. **Admin operation** — Verify the trusted session using `/session`. Admin authority does not travel through App calls.
3. **Workspace** — Compare the current installation ID and digest with `/workspace/list`. Check the method allowlist, validator and runtime readiness. Use an object input.
4. **Nested RPC** — Trace every hop and check each grant. Verify the selected Provider installation is active and offers the exact method.
5. **Storage or files** — Check migration on this start, scope, user context, originating installation, file grant and ticket expiry.
6. **External client** — Check both policies, registration expiry, the exact WSS path and the target's external validator.

A generic failure can also hide a startup or handler error. Check [error semantics](../reference/errors.md) and ask the operator for sanitized diagnostics before retrying a write.
