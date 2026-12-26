# Tomato Live: the simple guide

## 1. What is this?
The "brain" behind a food delivery app. It has no mobile app. It has an **API**: web addresses that apps can call.

It does six jobs:
1. Takes orders.
2. Checks payment.
3. Finds a rider.
4. Shows the rider moving.
5. Answers "where is my food?"
6. Makes sure nothing goes wrong when many things happen at once.

## 2. Words you must know
| Word | Simple meaning |
|---|---|
| API | A list of doors into the server. |
| JWT | A signed ID card. It says who you are and your role. |
| State machine | Fixed steps. You cannot skip one. |
| Idempotent | Doing it twice has the same effect as doing it once. |
| Transaction | A group of database changes. All happen, or none happen. |
| Row lock | "I am editing this row. Wait for me." |
| Queue | A to-do list for background work. |
| Worker | The code that does the to-do list. |
| Webhook | Another system calls us to tell us something. |
| HMAC signature | A secret stamp that proves who sent a message. |
| SSE | The server keeps one connection open and keeps sending updates. |
| PostgreSQL | The main database. The truth. |
| Redis | A very fast memory store. |

## 3. Where is the code?
| File | Job |
|---|---|
| `src/server.ts`, `src/runtime.ts` | Start and stop everything |
| `src/app.ts` | Web server and error format |
| `src/routes.ts` | All the doors (endpoints) |
| `src/auth.ts` | Register, login, roles |
| `src/db.ts` | Database tables and transactions |
| `src/queue.ts` | Queue and worker |
| `src/modules/orders.ts` | Create order, change status |
| `src/modules/dispatch.ts` | **Most important.** Find and assign riders |
| `src/modules/locations.ts` | Rider positions |
| `src/modules/tracking.ts` | Live updates and ETA |
| `src/modules/payments.ts` | Payment webhook |
| `src/modules/support.ts` | AI support and delay reasons |
| `tests/race.test.ts` | Proof that it works |
| `scripts/simulate.ts` | 100 fake riders, 200 fake orders |

Read in this order: `db.ts`, `orders.ts`, `dispatch.ts`, then the rest.

## 4. The life of one order
1. Customer places an order. Status: **PLACED**.
2. The payment company sends a signed message. Payment: **PAID**.
3. Restaurant accepts. **ACCEPTED**.
4. Food is cooked. **READY**. A job goes into the queue.
5. The worker finds the nearest free rider and sends an **offer**. It lasts 30 seconds.
6. No answer? The next rider gets the offer.
7. Rider accepts, picks up (**PICKED_UP**), delivers (**DELIVERED**).

The customer sees each step live.

## 5. The three questions they will ask

### Q1. How do you stop double assignment?
Say this: "I use three layers."
1. **Lock the order row.** Two workers cannot work on the same order at the same time. The second one waits, then sees there is already an offer.
2. **Reserve a slot in one statement.** `UPDATE ... WHERE active_orders + reserved < capacity`. If the rider is full, it changes nothing.
3. **The database has its own rules.** Only one pending offer and one accepted offer per order. A rider can never pass capacity. Even a bug in my code cannot break this.

Why not a Redis lock? A Redis lock can expire while the work is still running. The database lock lives exactly as long as the transaction.

Why is there no deadlock? Main paths lock in the same order: order, then offer, then rider.

### Q2. A rider accepts after the timeout. What happens?
- The server checks the **database clock**, not the phone clock.
- If the offer is late, the answer is `409 OFFER_EXPIRED`.
- The reserved slot is freed and the order goes to the next rider.
- It does not matter if the expiry job has already run or not. Accept checks the time itself.

### Q3. How do location writes scale?
- 100 riders pinging every 5 seconds = 20 writes per second. 10,000 riders = 2,000 per second.
- A ping writes **only to Redis**, never to PostgreSQL.
- We keep only the latest position, so data does not grow forever.
- To grow more: split Redis by city, run more copies of the API, move the worker to its own machine.

## 6. More likely questions
**Why a queue?** The restaurant should not wait while we search for a rider. A failed job is retried.

**What if a job is lost or the server restarts?** Every 2 seconds a "sweeper" looks in the database for late offers and waiting orders.

**What if Redis is wiped?** Orders are safe in PostgreSQL. Riders send a new position within 5 seconds. The tracking cache is rebuilt at startup.

**How is the ETA made?** Distance in a straight line x 1.3 (roads are longer) divided by the rider's recent speed. Before pickup, cooking time is also counted. Cooking time is assumed to be 15 minutes. It is an estimate, not a maps service.

**How do you stop fake payments?** We compute the stamp ourselves with the secret and compare. Old messages (over 5 minutes) are refused. The same event id works only once. The amount must match.

**Why does the same webhook twice return success?** So the payment company stops retrying. Nothing changes the second time.

**How does the AI not lie?** Code finds the facts and the delay reason. The AI only writes the sentence. Then code checks the sentence. If it looks wrong, we send a plain rule-based answer. This check is a safety net for common mistakes, not a perfect lie detector. The facts are always sent along.

**Can a user trick the AI into showing another order?** No. The server picks the order and checks the owner. The AI cannot choose.

**What is batching?** A rider who is already taking food from the same restaurant to a nearby place gets a small advantage for the next order. Capacity is still respected.

**What is surge?** Many waiting orders, few riders. Then we search farther and prefer batching.

## 7. Choices I made
| Choice | Reason |
|---|---|
| One app, many modules | Easy to deploy, easy to split later |
| SSE, not WebSocket | Updates go one way only. SSE is simpler and reconnects by itself |
| PostgreSQL for truth | Strong locks and rules |
| Redis GEO | Fast "who is near?" |
| Rules for delay reasons | Easy to explain and test |

## 8. What is not perfect (say it before they find it)
- No real menu or prices table.
- A rider who disappears after accepting is flagged, not replaced automatically.
- The ETA does not use real roads or traffic.
- One Redis for one city.

## 9. A 60 second introduction
"I built the dispatch backend for a food delivery app. The hard part is that many things happen at the same time. I keep the truth in PostgreSQL and use row locks and database rules, so one order can never get two riders. Rider positions go only to Redis, so pings are cheap. A queue does the dispatching, and a sweeper recovers lost work. I tested it with 100 riders and 300 orders with zero double assignments, and you can check that live at `/api/ops/invariants`."

## 10. Practice before the interview
1. Run `npm test`. Open the test file and explain each test aloud.
2. In `dispatch.ts`, remove `FOR UPDATE` from `dispatchOrder`. Think: which other layer still protects you? (The unique index.) Put it back.
3. Change the offer timeout to 5 seconds and watch the demo.
4. Open `/docs` and call each door once.
