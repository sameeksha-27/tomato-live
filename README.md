# Tomato Live

Order dispatch and live tracking backend: ready food gets the nearest free rider in seconds, and the customer watches the rider move.

**Live demo:** `https://tomato-live-fq97.onrender.com/` (press "Start live demo") · **API docs:** `/docs` · **Plain-English guide:** [GUIDE.md](GUIDE.md)

## Measured result
Local load test (`npm run simulate`, 100 riders, 300 orders placed over 120 s): 300 delivered, **0 double assignments**, max 2 orders per rider, 0 failed requests.

## Architecture
```mermaid
flowchart LR
  C[Clients] -->|HTTP| API[Order API]
  R[Riders] -->|ping every 5s| API
  PAY[Payment provider] -->|signed webhook| API
  API --> PG[(PostgreSQL<br/>source of truth)]
  API -->|order READY| Q[[BullMQ queue]]
  Q --> W[Dispatch worker]
  W --> PG
  W -->|nearest rider| GEO[(Redis GEO)]
  R -. location .-> GEO
  API -->|pub/sub| SSE[SSE gateway] --> C
```

## The guarantees, and what enforces them
| Guarantee | Enforced by |
|---|---|
| One order, one rider | Row lock on the order + partial unique indexes on offers |
| Rider never over capacity | Conditional `UPDATE` to reserve a slot + `CHECK` constraint |
| No duplicate orders | Primary key on `(user, Idempotency-Key)` |
| Webhook processed once | HMAC check, 5 minute window, unique event id |
| Lost jobs are recovered | A sweeper re-reads PostgreSQL every 2 s |

Anyone can verify them on the live server: `GET /api/ops/invariants`.

## Run locally
```bash
docker compose up --build          # everything, on http://localhost:3000
# or, with your own PostgreSQL and Redis:
cp .env.example .env && npm ci && set -a && . ./.env && set +a && npm run dev
npm test                            # integration tests (uses database tomato_test, which it wipes)
npm run simulate                    # 100 riders, 200 orders
```

## API
| Method | Path | Who |
|---|---|---|
| POST | `/api/auth/register`, `/api/auth/login` | anyone |
| POST | `/api/orders` (needs `Idempotency-Key`) | customer |
| GET | `/api/orders/:id` | owner, assigned rider, admin |
| POST | `/api/orders/:id/status` | restaurant, rider, customer (cancel), admin |
| GET | `/api/orders/:id/track` | SSE stream: `snapshot`, `status`, `location` |
| POST | `/api/riders/:id/location` | rider |
| GET | `/api/riders/:id/offers`, `/api/riders/:id/route` | rider |
| POST | `/api/riders/:id/offers/:offerId/accept` or `/reject` | rider |
| POST | `/api/payments/webhook` | payment provider |
| POST | `/api/support/ask` | customer, restaurant, admin |
| GET | `/api/ops/delays`, `/api/ops/surge` | admin |
| POST | `/api/eval/actors` | only if `ENABLE_EVAL=true` |

SSE needs a JWT, as a `Bearer` header or `?token=` (browsers' `EventSource` cannot set headers).

Order body: `{"restaurant_id": "...", "items": [{"name","qty","price"}], "total": 249, "drop": {"lat","lng"}}`. Only `restaurant_id` is required.

Errors always look like `{"error": {"code", "message", "details", "request_id"}}`.

## Rules worth knowing
- `PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED`. A customer can cancel while `PLACED`; a restaurant while `PLACED` or `ACCEPTED`; only an admin once `READY`; nobody after `PICKED_UP`.
- A restaurant cannot accept an unpaid order.
- Offers last 30 s. Riders silent for 60 s are offline. Search radius is 3 km, widening to 6 km in surge or after 60 s of waiting.
- An order that finds no rider for 10 minutes stops being dispatched and shows up in `/api/ops/delays`.

## Bonus features
Order batching (same restaurant, nearby drops), surge-aware assignment, Redis rate limiting, live demo board, public invariant check.

## Known limits and next steps
- Prices come from the request; a real system would read a menu table.
- A rider who goes offline after accepting is flagged, not replaced automatically.
- One Redis holds all locations; for many cities, shard the GEO key by city.
- Ping history is not stored, only the latest position.
