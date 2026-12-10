# znotes-server

The self-hosted sync server for Z-Notes: an axum WebSocket speaking the
`znotes-sync` postcard protocol, SQLite persistence, and anonymous share links.

## Endpoints

| Method | Path                   | Auth              | Purpose                                             |
| ------ | ---------------------- | ----------------- | --------------------------------------------------- |
| GET    | `/healthz`             | none              | Liveness + database probe (schema version included) |
| GET    | `/sync`                | share or admin    | WebSocket sync (Hello / Subscribe / Update / Ack)   |
| POST   | `/api/shares`          | admin             | Mint a share link (token returned once)             |
| GET    | `/api/shares`          | admin             | List share metadata (never tokens or hashes)        |
| GET    | `/api/shares/{id}`     | admin             | Read one share's metadata                           |
| DELETE | `/api/shares/{id}`     | admin             | Revoke a share                                      |
| GET    | `/api/shared/doc`      | share token       | Anonymous read of a shared document's merged state  |

## Configuration

Read from the environment:

| Variable                  | Default          | Meaning                                   |
| ------------------------- | ---------------- | ----------------------------------------- |
| `ZNOTES_BIND`             | `127.0.0.1:8787` | Listen address (`ip:port`)                |
| `ZNOTES_DB`               | `znotes.sqlite`  | SQLite path (`sqlite://<path>` also works)|
| `ZNOTES_ADMIN_TOKEN`      | unset            | Enables share management when set         |
| `ZNOTES_MAX_MESSAGE_BYTES`| `8388608`        | Per-frame WebSocket message cap           |

## Share liveness cache and multi-instance deployment

Read-path share checks are cached for at most one second (`LIVENESS_TTL_SECS`),
the same period as the expiry sweeper. This keeps a fan-out to many subscribers
from queuing a SQLite `SELECT` behind every writer. Expiry is re-judged against
the clock on every cache hit, revocation drops the entry, and the per-write
check (`share::check_live`) always reads the store, so the cache never widens
access.

**All of that state is process-local.** Both the liveness cache and the live
share-session registry (`Hub::share_sessions`) live in memory in a single server
process:

- The prompt close on `DELETE /api/shares/{id}` (`Hub::close_share_sessions`)
  and the cache invalidation (`Hub::invalidate_share_liveness`) only affect the
  instance that handled the request.
- If a database is shared by more than one server process, a revocation made
  through one instance reaches the others only through their own read-path
  re-check when their cached entry expires — **at most about one second**
  (`LIVENESS_TTL_SECS`). Until then another instance's live read sessions may
  still deliver already-authorized frames.
- Writes are not delayed: every `Update` re-reads the share row first, so a
  revoked share cannot write on any instance, immediately.

**Single-instance SQLite is the only supported deployment form.** The `postgres`
cargo feature is reserved but not implemented; multi-process deployments that
share one SQLite file work, but their cross-instance revocation latency is the
one-second cache window described above rather than an immediate push.

## Acceptance

```sh
cargo test -p znotes-server
cargo clippy -p znotes-server --all-targets --no-deps -- -D warnings
```
