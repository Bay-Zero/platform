[Reference](README.md) / Errors

# Failure handling

Catch `RpcError` from the SDK and compare its numeric `code` with `codes` from the contracts package. These are protocol codes. A handler exception can become a generic failure, and the HTTP boundary can hide further details.

| Code | Name | Next action |
| --- | --- | --- |
| -32600 | invalid | Check the request envelope and method syntax |
| -32602 | arguments | Check payload shape and external validator |
| -32603 | failed | Inspect sanitized diagnostics for the handler |
| -32001 | denied | Check effective grants, session, scope and approval |
| -32002 | unavailable | Recheck connection, selected implementation and readiness |
| -32003 | timeout | Stop waiting and determine whether an effect occurred |
| -32004 | busy | Reduce concurrency and queue depth |
| -32005 | cancelled | Release resources and check for partial work |
| -32006 | uncertain | Reconcile against authoritative state |
| -32007 | conflict | Read current state before deciding on a new transaction |
| -32008 | expired | Discard the expired handle or credential |
| -32009 | quota | Inspect usage and reduce data growth |

## Decide whether to retry

For a read, a bounded retry after recovery may be appropriate. For a write, a timeout, disconnect or best-effort cancellation can occur after the mutation succeeded. Look up the result by a stable identifier before another attempt. Use the [job retry contract](../guides/background-work.md#jobs) for explicitly idempotent scheduled work.

## HTTP failures

Check the status before parsing a success payload. A 400 can mean malformed JSON or a bad request. A 403 indicates an access check failed. A 404 can indicate a missing route or wrong HTTP verb. The development API also maps many failures to 503 with an empty JSON object. A 503 alone does not establish that a write failed before execution.

See [diagnosing access failures](../guides/testing.md) and [the error constants](../../../packages/contracts/rpc.ts).
