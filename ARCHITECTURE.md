# Architecture

## One picture
```mermaid
flowchart LR
  C[Customer] --> API[Order API]
  R[Rider] -->|ping every 5s| API
  P[Payment provider] -->|signed webhook| API
  API --> PG[(PostgreSQL)]
  API -->|READY| Q[[BullMQ queue]] --> W[Dispatch worker]
  W --> PG
  W --> GEO[(Redis GEO)]
  API --> GEO
  API -->|Redis pub/sub| SSE[SSE stream] --> C
```
One deployable with separate modules.

## Modules (`src/`)
| Module | Job |
|---|---|
| `modules/orders.ts` | Idempotent order creation and state machine |
| `modules/dispatch.ts` | Offers, accept, expiry, batching, surge |
| `modules/locations.ts` | Rider positions and offline detection (Redis) |
| `modules/tracking.ts` | SSE events and ETA |
| `modules/payments.ts` | HMAC webhook verification |
| `modules/support.ts` | Delay rules and AI support with a grounding check |
| `queue.ts` | Background jobs |

## Data
- **PostgreSQL is the source of truth:** users, riders, orders, offers, order events, idempotency keys, webhook event ids.
- **Redis holds fast data:** rider positions, queue, rate limits, tracking cache, pub/sub.

## Flow of one order
`PLACED` → payment webhook → `ACCEPTED` → `READY` → queue job → 30 s offer to the nearest free rider → `PICKED_UP` → `DELIVERED`.

## Concurrency
- The order row is locked during dispatch and accept.
- Unique indexes allow one pending and one accepted offer per order.
- A rider slot is reserved with one conditional `UPDATE`, backed by a `CHECK` constraint.
- A sweeper runs every 2 s and recovers late offers and waiting orders.

## Scaling and next steps
- Location pings never write to PostgreSQL.
- Next: split Redis GEO by city, run the worker as a separate service, reassign orders when an assigned rider goes offline, and add a menu table.
