# Portable Storage

Core accepts a typed query tree. Only database Providers compile it into SQL. Bind every value and validate identifiers in both layers. The first implementation accepts lowercase namespaced tables and lowercase columns up to 48 characters.

Every row has a text ID unique within its scope. The Core supplies scope independently on each side of an equijoin. Foreign keys reference a same-namespace, same-scope ID. Unique indexes include scope. Shared inserts require one selected resource. An empty set of grants denies access.

Booleans are JSON booleans. Integers and UTC epoch milliseconds are safe JavaScript integers. Doubles must be finite. Bytes use canonical base64. Opaque JSON is a validated serialized string. Nulls require nullable fields. Use equality or inequality for null checks. Filters on base columns precede joins. Joined columns have the prefix `joined.`. Default ordering is by scope and ID of the base and joined rows. Use a transaction for stable pagination across modifications.

A transaction holds one database connection. Requests on the same handle must be sequential. Core checks live permissions before statements and commit. Idle and absolute timeouts bound the lease. SQLite uses WAL and has one writer. PostgreSQL uses serializable isolation. Conflicts can abort a transaction. Lost commit replies are uncertain. Inspect authoritative state before deciding how to recover.

Version one creates tables, indexes and constraints. A subsequent version may add nullable columns. Unsupported changes fail without applying a partial schema. Destructive migrations require a future explicit authorization and backup workflow.

Run `BAY_PG_BIN=/path/to/postgresql/bin bun test` with PostgreSQL server binaries available. The fixture initializes and removes a separate temporary cluster. With the variable unset, the PostgreSQL case is skipped.

## Structured quotas

Core binds managed schemas to the authenticated installation. Each non-null field contributes its logical payload size. Boolean values cost one byte, integers, doubles and timestamps eight bytes. Text, serialized JSON and base64 strings cost four length bytes plus their UTF-8 bytes. Nulls cost zero so nullable additions preserve existing usage. Count the declared ID, exclude internal scope metadata and indexes. All owned rows count toward the installation. User-scoped rows also count toward the owning user's limit. Counters and mutations share one transaction. Lowering a quota blocks growth until usage fits again. A missing limit leaves accounting enabled without a cap.

The local administration API accepts POST /admin/quotas with id, total and perUser in bytes. POST /admin/usage returns installation usage for id. POST /admin/headroom reports available bytes on the local data filesystem. Remote database disk space is independent. File-byte reservations belong to M8.

For logical snapshots, the requested limit is the maximum row count. The Provider can shorten a page to respect the byte limit including the RPC envelope. Advance by the actual row count until an empty response. A single oversized row is an error. This rule applies to the private snapshot operation.
