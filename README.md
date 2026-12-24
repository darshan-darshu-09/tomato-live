# 🍅 Tomato Live — Real-Time Food Dispatch & Tracking Backend

![NestJS](https://img.shields.io/badge/NestJS-12-E0234E?style=flat-square&logo=nestjs&logoColor=white)
![TypeScript](https://img.shields.io/badge/TypeScript-6-3178C6?style=flat-square&logo=typescript&logoColor=white)
![PostgreSQL](https://img.shields.io/badge/PostgreSQL-Prisma-4169E1?style=flat-square&logo=postgresql&logoColor=white)
![Redis](https://img.shields.io/badge/Redis-GEO%20%2B%20Pub%2FSub-DC382D?style=flat-square&logo=redis&logoColor=white)
![BullMQ](https://img.shields.io/badge/BullMQ-Async%20Dispatch-FF6B00?style=flat-square)
![OpenAPI](https://img.shields.io/badge/OpenAPI-Swagger%20%2Fdocs-85EA2D?style=flat-square&logo=swagger&logoColor=black)

A high-concurrency, event-driven food delivery dispatch backend built with **NestJS**, **PostgreSQL (Prisma)**, **Redis (GEO + Pub/Sub)**, and **BullMQ**.

When an order is marked `READY`, an asynchronous dispatch worker assigns the nearest available rider within seconds—guaranteeing **zero double assignments**, **strict rider capacity enforcement**, **real-time customer tracking with live ETA**, **HMAC-verified payments**, and **tool-grounded AI support**.

> 📐 For system diagrams, database schema, locking proofs, and architectural trade-offs, see **[ARCHITECTURE.md](./ARCHITECTURE.md)**.

---

## 🌐 Live Deployment

All production endpoints are publicly accessible without authentication gates (verified in incognito mode):

| Surface | URL |
| :--- | :--- |
| **Base API (redirects `/` → `/docs`)** | `https://tomato-live-oz84.vercel.app` |
| **Health Check (Postgres + Redis)** | `https://tomato-live-oz84.vercel.app/health` |
| **OpenAPI / Swagger Docs** | `https://tomato-live-oz84.vercel.app/docs` |
| **Live Tracking & Ops Console** | `https://tomato-live-oz84.vercel.app/demo` |

---

## 📊 Verified Load Benchmark (100 Riders / 300 Orders)

Executed via `npm run simulate` with **100 moving riders (capacity = 2)**, **10 restaurants**, **50 customers**, and **300 concurrent orders** running the full `create → pay → ready → dispatch → accept → track → deliver` lifecycle:

| Metric | Result | Target / Invariant |
| :--- | :--- | :--- |
| **Total Elapsed Time** | **22.1s** (`~13.6 orders/sec`) | `< 120s` |
| **Orders Created / Assigned / Delivered** | **300 / 300 / 300** (`100%`) | `100%` completion |
| **Batched Multi-Order Assignments** | **162 / 300** (`54.0%`) | Route-corridor batching active |
| **Double Assignments** | **0** | **MUST BE 0** |
| **Rider Capacity Violations** | **0** | **MUST BE 0** |

---

## ✅ Feature Status & Requirement Coverage

### Mandatory Requirements (M1–M7)
| ID | Requirement | Status | Implementation Highlights |
| :--- | :--- | :---: | :--- |
| **M1** | **Auth, Roles, Validation & Error Contract** | ✅ Complete | JWT auth (`customer`, `restaurant`, `rider`, `admin`), global `JwtAuthGuard` + `RolesGuard`, global `ValidationPipe` (`whitelist`, `transform`), unified `AllExceptionsFilter` JSON envelope, Swagger UI at `/docs`. |
| **M2** | **Order State Machine & Idempotency** | ✅ Complete | Strict transitions (`PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED` + legal cancellation rules). `Idempotency-Key` header deduplicates order creation; order JSON includes `id`, `status`, and `total`. |
| **M3** | **High-Frequency Rider Locations** | ✅ Complete | Redis `GEOADD` / `GEOSEARCH` ingests 5s rider pings in memory; per-rider heartbeat keys auto-expire riders offline after **60s** of silence (`RIDER_OFFLINE_TTL_SECONDS=60`). |
| **M4** | **Concurrent Async Dispatch** | ✅ Complete | Decoupled BullMQ daemon (`dispatch-worker`, never inside the HTTP request) offers to nearest online rider, expires & cascades after **30s** (`OFFER_TIMEOUT_MS=30000`), and enforces zero double assignments & strict capacity via atomic DB locking. |
| **M5** | **Realtime Tracking & Live ETA** | ✅ Complete | **SSE (`GET /api/orders/:id/track`)** and **WebSocket (`subscribe_order`)** backed by Redis Pub/Sub stream live status, rider coordinates, and recalculated ETA on every move. |
| **M6** | **Signed & Idempotent Payment Webhooks** | ✅ Complete | Raw-body HMAC-SHA256 verification (`X-Signature: t=<unix>,v1=<hex>`) using `whsec_aiopen_r2_test`, replay protection, idempotent event ledger, and payment-gated `PLACED → ACCEPTED` transition. |
| **M7** | **Grounded AI Support & Ops Delays** | ✅ Complete | `POST /api/support/ask` answers `"where is my order?"` and `"why is it late?"` strictly via live order/dispatch/rider tool calls (never invents statuses) and classifies operational delay reasons (`GET /api/ops/delays`). |

### Good-to-Have (G1–G2) & Bonus Features
| ID | Requirement | Status | Implementation Highlights |
| :--- | :--- | :---: | :--- |
| **G1** | **Dispatch Race Integration Tests** | ✅ Complete | `test/app.e2e-spec.ts` validates idempotency, forged/replayed webhooks, illegal transitions, parallel accept races, capacity ceilings, and late/expired accepts. |
| **G2** | **High-Concurrency Load Simulator** | ✅ Complete | `scripts/simulate.ts` simulates 100 moving riders and 300 concurrent orders with automated invariant assertions. |
| **B1** | **Route-Corridor Order Batching** | ✅ Live | Stacks up to 2 compatible orders along aligned pickup/drop routes onto a single rider (`162/300` orders batched in simulation). |
| **B2** | **Surge-Aware Assignment** | ✅ Live | Real-time zone supply-demand tracking exposed at `GET /api/ops/surge` and integrated into dispatch scoring. |
| **B3** | **Rate Limiting** | ✅ Live | NestJS `ThrottlerGuard` with env-tunable burst windows (`RATE_LIMIT_TTL_MS=60000`, `RATE_LIMIT_LIMIT=10000`). |

---

## 🏗️ System Overview

```mermaid
flowchart LR
    Client[Customer / Rider / Restaurant / Eval] -->|HTTPS REST + SSE| API[NestJS API on Vercel]
    API -->|Prisma Pooled| PG[(PostgreSQL / Neon)]
    API -->|GEO + TTL + Surge| Redis[(Redis Cloud)]
    API -->|Enqueue READY job| Queue[(BullMQ Queue)]
    Queue --> Worker[Async dispatch-worker Daemon]
    Worker -->|GEOSEARCH + Batching| Redis
    Worker -->|Atomic Tx + Capacity Lock| PG
    Worker -->|Status & Offer Events| PubSub[(Redis Pub/Sub)]
    API -->|Location Ping + ETA| PubSub
    PubSub -->|Live Event Stream| SSE[SSE / WebSocket Gateway]
    SSE --> Client
```

---

## 📡 API, Test Hooks & Realtime Contract

Interactive OpenAPI documentation is live at **`https://tomato-live-oz84.vercel.app/docs`** (root `/` redirects to `/docs`).

### Required Endpoints & Test Hooks (Exact Contract)

| Method | Endpoint | Role / Auth | Contract Details |
| :--- | :--- | :--- | :--- |
| `POST` | `/api/orders` | `customer` | Requires `Idempotency-Key` header. Returns order JSON including `id`, `status`, `total`. |
| `GET` | `/api/orders/:id` | Authorized | Returns order JSON (`id`, `status`, `total`, assigned rider, timeline). |
| `POST` | `/api/orders/:id/status` | `restaurant` / `rider` / `customer` | Enforces legal transitions; transitioning to `READY` enqueues async BullMQ dispatch. |
| `GET` | `/api/orders/:id/track` | `customer` / `admin` | **SSE stream** emitting live order status, rider coordinates, distance, and ETA. |
| `POST` | `/api/riders/:id/location` | `rider` | Ingests `{ lat, lng }` ping, updates Redis GEO index, refreshes 60s online TTL, and publishes live ETA. |
| `GET` | `/api/riders/:id/offers` | `rider` | Returns `{"offers": [{"offer_id", "order_id"}]}` for active pending offers. |
| `POST` | `/api/riders/:id/offers/:offerId/accept` | `rider` | Atomically assigns order to rider with single-assignment and capacity guarantees. |
| `POST` | `/api/payments/webhook` | HMAC Signed | Body `{"id", "type": "payment.succeeded", "data": {"order_id", "amount"}}`; header `X-Signature: t=<unix>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`. |
| `POST` | `/api/support/ask` | `customer` | Grounded AI Q&A over real order/rider tool data + delay reason classification. |
| `POST` | `/api/eval/actors` | Env-Gated | Enabled via `ENABLE_EVAL_HOOKS=true`. Seeds riders, restaurants, and customers near `{ lat, lng }` with `rider_capacity`. |

### Supporting & Operational Endpoints

| Method | Endpoint | Role / Auth | Description |
| :--- | :--- | :--- | :--- |
| `GET` | `/health` | Public | Live PostgreSQL & Redis readiness probe |
| `GET` | `/demo` | Public | Browser console for live `/health` and SSE tracking |
| `POST` | `/api/auth/register` | Public | Register `customer`, `restaurant`, `rider`, or `admin` |
| `POST` | `/api/auth/login` | Public | Authenticate and receive JWT Bearer token |
| `GET` | `/api/auth/me` | Authenticated | Return current authenticated user profile |
| `GET` | `/api/ops/delays` | `admin` | Operational delay reason breakdown |
| `GET` | `/api/ops/surge` | `admin` | Active zone surge multipliers & supply-demand telemetry |

### Realtime Tracking Channels

#### 1. Server-Sent Events (Primary — Production & Serverless Compatible)
```bash
curl -N -H "Authorization: Bearer <CUSTOMER_JWT>" \
  [https://tomato-live-oz84.vercel.app/api/orders/](https://tomato-live-oz84.vercel.app/api/orders/)<ORDER_ID>/track
```
Sample SSE payload emitted on status transitions and 5-second rider pings:
```json
{
  "orderId": "ord_123",
  "status": "PICKED_UP",
  "riderId": "rid_456",
  "riderLocation": { "lat": 12.9745, "lng": 77.5975 },
  "etaMinutes": 7,
  "distanceKm": 2.4,
  "timestamp": "2026-12-24T10:15:30.000Z"
}
```

#### 2. WebSocket Channel (Socket.IO — Persistent Server / Local)
- **Subscribe Event:** `subscribe_order`
- **Payload:** `{ "orderId": "<ORDER_ID>", "token": "<CUSTOMER_JWT>" }`
- **Server Broadcast Events:** `order_update`, `rider_location`

### Payment Webhook Signing Formula
`POST /api/payments/webhook` verifies the exact raw request buffer (`rawBody: true`) against `PAYMENT_WEBHOOK_SECRET` (`whsec_aiopen_r2_test` on production):
```text
X-Signature: t=<unix_seconds>,v1=<hex(HMAC-SHA256(PAYMENT_WEBHOOK_SECRET, "<t>.<raw_body>"))>
```
Forged signatures and expired timestamps are rejected (`401`/`400`), and duplicate event `id` replays are deduplicated idempotently.

---

## 🔑 Test Logins & Quick Evaluation Access

### Option A: Instant Multi-Role Seed Hook (Recommended)
Create fresh JWT-authenticated `riders`, `restaurants`, and `customers` near any coordinate in one request:

```bash
curl -X POST [https://tomato-live-oz84.vercel.app/api/eval/actors](https://tomato-live-oz84.vercel.app/api/eval/actors) \
  -H "Content-Type: application/json" \
  -d '{"riders": 2, "restaurants": 1, "customers": 1, "near": {"lat": 12.9716, "lng": 77.5946}, "rider_capacity": 2}'
```
Response shape:
```json
{
  "riders": [{ "id": "...", "token": "<JWT>", "capacity": 2 }],
  "restaurants": [{ "id": "...", "token": "<JWT>" }],
  "customers": [{ "id": "...", "token": "<JWT>" }]
}
```
Copy any `token` into the **Authorize** dialog at `https://tomato-live-oz84.vercel.app/docs` or pass it in `Authorization: Bearer <JWT>`.

### Option B: Standard Role Registration & Login
Register any role once via `POST /api/auth/register` and log in via `POST /api/auth/login`:

| Role | Example Email | Password | Primary Endpoints |
| :--- | :--- | :--- | :--- |
| `customer` | `customer@tomatolive.dev` | `Tomato@123` | `POST /api/orders`, `GET /api/orders/:id/track`, `POST /api/support/ask` |
| `restaurant` | `restaurant@tomatolive.dev` | `Tomato@123` | `POST /api/orders/:id/status` (`READY`) |
| `rider` | `rider@tomatolive.dev` | `Tomato@123` | `POST /api/riders/:id/location`, `GET /api/riders/:id/offers`, `POST .../accept` |
| `admin` | `admin@tomatolive.dev` | `Tomato@123` | `GET /api/ops/delays`, `GET /api/ops/surge` |

---

## 🚀 Local Setup & `.env.example`

### Prerequisites
- **Node.js 24+** (recommended for NestJS 12 + Jest ESM compatibility)
- **Docker & Docker Compose** (for local PostgreSQL 16 + Redis 7)

### 1. Clone & Install
```bash
git clone https://github.com/darshan-darshu-09/tomato-live.git
cd tomato-live
npm install
```

### 2. Start Local PostgreSQL & Redis
```bash
docker compose up -d
```

### 3. Configure Environment Variables (`.env.example`)
Copy `.env.example` to `.env` and adjust values as needed:
```bash
cp .env.example .env
```

Reference `.env.example` variables:
```env
PORT=3000
NODE_ENV=development

# PostgreSQL (pooled URL for runtime, direct URL for Prisma migrations)
DATABASE_URL="postgresql://postgres:postgres@localhost:5432/tomato_live?schema=public"
DIRECT_URL="postgresql://postgres:postgres@localhost:5432/tomato_live?schema=public"

# Redis (GEO tracking, 60s TTL heartbeats, Pub/Sub SSE, BullMQ queues)
REDIS_URL="redis://localhost:6379"

# Security & Webhooks
JWT_SECRET="replace-with-64-char-random-hex"
PAYMENT_WEBHOOK_SECRET="whsec_aiopen_r2_test"

# Dispatch, Tracking, Eval & Rate Limiting
ENABLE_EVAL_HOOKS="true"
OFFER_TIMEOUT_MS=30000
RIDER_OFFLINE_TTL_SECONDS=60
RATE_LIMIT_TTL_MS=60000
RATE_LIMIT_LIMIT=10000

# Optional — deterministic grounded tool engine runs even without an API key
# GEMINI_API_KEY=""
```

### 4. Migrate Database & Run Locally
```bash
npx prisma generate
npx prisma migrate deploy
npm run start:dev
```
Verify:
- `http://localhost:3000/health`
- `http://localhost:3000/docs`
- `http://localhost:3000/demo`

---

## 🧪 Tests & Load Simulator

### E2E & Dispatch Race Integration Suite (G1)
```bash
npm run test:e2e
```
Validates:
- Order creation idempotency and illegal state transition rejections
- Forged signature and replayed payment webhook rejection
- Parallel rider offer-acceptance race conditions (`0` double assignments, capacity ceiling enforced, expired/late accepts rejected)

### 100-Rider / 300-Order Load Simulator (G2)
Run locally:
```bash
npm run simulate
```
Run against live production:
```bash
# PowerShell
$env:SIM_BASE_URL="[https://tomato-live-oz84.vercel.app](https://tomato-live-oz84.vercel.app)"; npm run simulate

# Bash / macOS / Linux
SIM_BASE_URL="[https://tomato-live-oz84.vercel.app](https://tomato-live-oz84.vercel.app)" npm run simulate
```

---

## ☁️ Production Deployment (Vercel + Neon + Redis Cloud)

1. **Colocate Infrastructure:** Neon PostgreSQL (`us-east-1`), Redis Cloud (`us-east-1`), and Vercel Functions (`iad1`) run in the same US-East region for single-digit millisecond round-trips.
2. **Vercel Production Environment Variables:**
   - `DATABASE_URL` (Neon pooled URL with `?sslmode=require&pgbouncer=true`)
   - `DIRECT_URL` (Neon direct URL with `?sslmode=require`)
   - `REDIS_URL` (Redis Cloud URI)
   - `NODE_OPTIONS=--experimental-require-module` (enables CJS-to-ESM loading for NestJS 12 on Vercel serverless)
   - `JWT_SECRET`, `PAYMENT_WEBHOOK_SECRET=whsec_aiopen_r2_test`, `ENABLE_EVAL_HOOKS=true`
   - `OFFER_TIMEOUT_MS=30000`, `RIDER_OFFLINE_TTL_SECONDS=60`
   - `RATE_LIMIT_TTL_MS=60000`, `RATE_LIMIT_LIMIT=10000`
3. **Deploy API + Persistent BullMQ Worker Daemon (`Dockerfile.worker`):**
   ```bash
   vercel deploy --prod
   vercel daemons ls
   ```

---

## 🤖 AI Usage Log

| Phase | How AI Was Used | Human Verification & Ownership |
| :--- | :--- | :--- |
| **Architecture & Schema Design** | Explored Redis GEO + BullMQ worker decoupling, transactional row-locking invariants, and Prisma indexing strategies. | Finalized all schema constraints, state-machine rules, locking proofs, and trade-offs documented in `ARCHITECTURE.md`. |
| **Core Backend Implementation (M1–M7 & Bonus)** | Accelerated NestJS boilerplate across Auth/RBAC guards, DTO validation, raw-body HMAC webhook verification, Redis Pub/Sub SSE streaming, tool-grounded AI support, route-corridor batching, and surge scoring. | Audited every required endpoint path, payload field (`id`, `status`, `total`, `offer_id`, `order_id`, `rider_capacity`), and error contract against the problem specification. |
| **Concurrency Testing & Simulation (G1–G2)** | Assisted in drafting parallel race-condition E2E tests (`test/app.e2e-spec.ts`) and the 100-rider / 300-order simulator (`scripts/simulate.ts`). | Executed `npm run test:e2e` and `npm run simulate` directly, verifying 300/300 delivered orders in 22.1s with 0 double assignments and 0 capacity violations. |
| **Deployment & Production Debugging** | Helped diagnose Vercel `ERR_REQUIRE_ESM` (`NODE_OPTIONS`), `Dockerfile.worker` compiled entrypoint path, TypeScript 6 `tsconfig.json` flags, `setGlobalPrefix` exclusions for `/` and `/demo`, and simulator rate-limit tuning. | Verified builds (`npm run build`), pushed to GitHub Actions CI, deployed to Vercel Production, and validated live endpoints and daemon status. |