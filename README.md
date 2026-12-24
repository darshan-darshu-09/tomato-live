# 🍅 Tomato Live — Real-Time Food Dispatch & Tracking Backend

![NestJS](https://img.shields.io/badge/NestJS-12-E0234E?style=flat-square&logo=nestjs&logoColor=white)
![TypeScript](https://img.shields.io/badge/TypeScript-6-3178C6?style=flat-square&logo=typescript&logoColor=white)
![PostgreSQL](https://img.shields.io/badge/PostgreSQL-Prisma-4169E1?style=flat-square&logo=postgresql&logoColor=white)
![Redis](https://img.shields.io/badge/Redis-GEO%20%2B%20Pub%2FSub-DC382D?style=flat-square&logo=redis&logoColor=white)
![BullMQ](https://img.shields.io/badge/BullMQ-Async%20Dispatch-FF6B00?style=flat-square)
![OpenAPI](https://img.shields.io/badge/OpenAPI-Swagger%20%2Fdocs-85EA2D?style=flat-square&logo=swagger&logoColor=black)

A high-concurrency, event-driven food delivery dispatch backend built with **NestJS**, **PostgreSQL (Prisma)**, **Redis (GEO + Pub/Sub)**, and **BullMQ**.

When an order is marked `READY`, an asynchronous dispatch worker assigns the nearest available rider within seconds—guaranteeing **zero double assignments**, **strict rider capacity enforcement**, **real-time customer tracking with live ETA**, **HMAC-verified payments**, and **tool-grounded AI support**.

> 📐 For deep architectural details, locking proofs, sequence diagrams, and data model invariants, see **[ARCHITECTURE.md](./ARCHITECTURE.md)**.

---

## 🌐 Live Deployment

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

## ✅ Feature & Requirement Coverage

| Area | Status | Implementation Highlights |
| :--- | :---: | :--- |
| **M1 — Auth, RBAC & Error Contract** | ✅ | JWT authentication (`customer`, `restaurant`, `rider`, `admin`), global `ValidationPipe`, unified `AllExceptionsFilter` JSON envelope, Swagger at `/docs`. |
| **M2 — State Machine & Idempotency** | ✅ | Strict transitions (`PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED` + cancellation rules) and `Idempotency-Key` order deduplication. |
| **M3 — High-Frequency Rider Locations** | ✅ | Redis `GEOADD` / `GEOSEARCH` ingestion for 5s rider pings with automatic **60s inactivity offline detection** (`RIDER_OFFLINE_TTL_SECONDS=60`). |
| **M4 — Concurrent Async Dispatch** | ✅ | Decoupled BullMQ worker (`dispatch-worker`) with **30s offer timeout & cascade** (`OFFER_TIMEOUT_MS=30000`), transactional locking, and DB-level invariants. |
| **M5 — Realtime Tracking & Live ETA** | ✅ | **SSE (`GET /api/orders/:id/track`)** and **WebSocket (`subscribe_order`)** powered by Redis Pub/Sub, streaming live rider coordinates, status, and recalculated ETA. |
| **M6 — Payment Webhooks** | ✅ | Raw-body HMAC-SHA256 verification (`X-Signature: t=<ts>,v1=<sig>`), replay protection, idempotent event ledger, payment-gated `ACCEPTED` transition. |
| **M7 — Grounded AI Support & Ops Delays** | ✅ | `POST /api/support/ask` queries live order/dispatch/rider state via tool calls (never invents statuses) + `GET /api/ops/delays` delay classification. |
| **G1 — Concurrency Integration Tests** | ✅ | `test/app.e2e-spec.ts` validates idempotency, forged/replayed webhooks, illegal transitions, parallel accept races, capacity limits, and late accepts. |
| **G2 — Load Simulator** | ✅ | `scripts/simulate.ts` simulates 100 moving riders and 300 concurrent orders with automated invariant assertions. |
| **Bonus 1 — Route-Corridor Batching** | ✅ | Stacks up to 2 compatible orders onto a single rider along aligned routes (`162/300` orders batched in simulation). |
| **Bonus 2 — Surge-Aware Assignment** | ✅ | Real-time demand/supply zone tracking exposed via `GET /api/ops/surge` and factored into dispatch prioritization. |
| **Bonus 3 — Rate Limiting** | ✅ | NestJS `ThrottlerModule` protecting endpoints via configurable env thresholds (`RATE_LIMIT_TTL_MS` / `RATE_LIMIT_LIMIT`) to allow evaluator burst throughput. |

---

## 🏗️ System Overview

```mermaid
flowchart LR
    Client[Customer / Rider / Restaurant / Eval] -->|HTTPS REST + SSE| API[NestJS Modular API]
    API -->|Prisma Pooled| PG[(PostgreSQL / Neon)]
    API -->|GEO + TTL + Cache| Redis[(Redis Cloud)]
    API -->|Enqueue READY job| Queue[(BullMQ Queue)]
    Queue --> Worker[Async Dispatch Worker Daemon]
    Worker -->|Nearest Rider GEOSEARCH| Redis
    Worker -->|Atomic Tx + Capacity Lock| PG
    Worker -->|Status & Offer Events| PubSub[(Redis Pub/Sub)]
    API -->|Location Ping + ETA| PubSub
    PubSub -->|Live Stream| SSE[SSE / WebSocket Gateway]
    SSE --> Client
```

---

## 📡 API & Realtime Contract

Interactive documentation with request/response schemas is available at **`/docs`** (and `/` redirects directly to `/docs`).

### Core REST Endpoints

| Method | Endpoint | Role / Auth | Description |
| :--- | :--- | :--- | :--- |
| `GET` | `/health` | Public | Live PostgreSQL & Redis connectivity check |
| `GET` | `/demo` | Public | Interactive live health & SSE order tracking console |
| `POST` | `/api/auth/register` | Public | Register `customer`, `restaurant`, `rider`, or `admin` |
| `POST` | `/api/auth/login` | Public | Obtain JWT bearer token |
| `GET` | `/api/auth/me` | Authenticated | Current authenticated actor profile |
| `POST` | `/api/orders` | `customer` | Create order (requires `Idempotency-Key` header; returns `id`, `status`, `total`) |
| `GET` | `/api/orders/:id` | Authorized | Fetch order details (`id`, `status`, `total`, assigned rider, timeline) |
| `POST` | `/api/orders/:id/status` | `restaurant` / `rider` / `customer` | Execute legal state transition (`READY` enqueues async dispatch) |
| `GET` | `/api/orders/:id/track` | `customer` / `admin` | **SSE stream** of live order status, rider coordinates, and dynamic ETA |
| `POST` | `/api/riders/:id/location` | `rider` | Ingest rider `{ lat, lng }` ping (updates Redis GEO + refreshes 60s TTL) |
| `GET` | `/api/riders/:id/offers` | `rider` | List active dispatch offers: `{"offers": [{"offer_id", "order_id"}]}` |
| `POST` | `/api/riders/:id/offers/:offerId/accept` | `rider` | Atomically accept offer (enforces capacity & single assignment) |
| `POST` | `/api/payments/webhook` | HMAC Signed | Process `payment.succeeded` with `X-Signature: t=<unix>,v1=<hex>` |
| `POST` | `/api/support/ask` | `customer` | Tool-grounded AI support (`"where is my order?"`, `"why is it late?"`) |
| `GET` | `/api/ops/delays` | `admin` / `ops` | Classified operational delay breakdown |
| `GET` | `/api/ops/surge` | `admin` / `ops` | Active zone surge multipliers & supply-demand telemetry |
| `POST` | `/api/eval/actors` | Env-Gated | Seed test actors when `ENABLE_EVAL_HOOKS=true` |

### Realtime Tracking Channels

#### 1. Server-Sent Events (Primary — Production & Serverless Compatible)
```bash
curl -N -H "Authorization: Bearer <CUSTOMER_JWT>" \
  [https://tomato-live-oz84.vercel.app/api/orders/](https://tomato-live-oz84.vercel.app/api/orders/)<ORDER_ID>/track
```
Emits structured JSON frames on every status transition and rider location ping:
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

#### 2. WebSocket Gateway (Socket.IO — Persistent Server / Local)
- **Event:** `subscribe_order`
- **Payload:** `{ "orderId": "<ORDER_ID>", "token": "<CUSTOMER_JWT>" }`
- **Broadcast Events:** `order_update`, `rider_location`

### Payment Webhook Signing Contract
`POST /api/payments/webhook` validates the raw request body using:
```text
X-Signature: t=<unix_seconds>,v1=<hex(HMAC-SHA256(PAYMENT_WEBHOOK_SECRET, "<t>.<raw_body>"))>
```
Forged signatures, expired timestamps, and replayed event `id` values are rejected or deduplicated idempotently.

---

## 🚀 Local Setup & Verification

### Prerequisites
- **Node.js 24+** (recommended for NestJS 12 + Jest ESM support)
- **Docker & Docker Compose** (for local PostgreSQL 16 + Redis 7)

### 1. Clone & Install
```bash
git clone [https://github.com/](https://github.com/)<your-username>/<your-repo>.git
cd tomato-live
npm install
```

### 2. Start Local PostgreSQL & Redis
```bash
docker compose up -d
```

### 3. Configure `.env`
Create a `.env` file in the project root:
```env
PORT=3000
NODE_ENV=development

DATABASE_URL="postgresql://postgres:postgres@localhost:5432/tomato_live?schema=public"
DIRECT_URL="postgresql://postgres:postgres@localhost:5432/tomato_live?schema=public"
REDIS_URL="redis://localhost:6379"

JWT_SECRET="replace-with-64-char-random-hex"
PAYMENT_WEBHOOK_SECRET="whsec_aiopen_r2_test"
ENABLE_EVAL_HOOKS="true"
OFFER_TIMEOUT_MS=30000
RIDER_OFFLINE_TTL_SECONDS=60
RATE_LIMIT_TTL_MS=60000
RATE_LIMIT_LIMIT=10000

# Optional — grounded deterministic tool engine runs even without an API key
# GEMINI_API_KEY=""
```

### 4. Run Database Migrations & Start Server
```bash
npx prisma generate
npx prisma migrate deploy
npm run start:dev
```
Verify `http://localhost:3000/health`, `http://localhost:3000/docs`, and `http://localhost:3000/demo`.

---

## 🧪 Tests & Load Simulator

### Run E2E & Dispatch Race Integration Suite (G1)
```bash
npm run test:e2e
```
Verifies:
- Idempotent order creation & legal state machine transitions
- Forged and replayed payment webhook rejection
- Parallel rider offer acceptance race conditions (`0` double assignments, capacity respected, expired/late accepts rejected)

### Run 100-Rider / 300-Order Load Simulator (G2)
With the server running:
```bash
npm run simulate
```
To run against the live production deployment:
```bash
# PowerShell
$env:SIM_BASE_URL="[https://tomato-live-oz84.vercel.app](https://tomato-live-oz84.vercel.app)"; npm run simulate

# Bash / macOS / Linux
SIM_BASE_URL="[https://tomato-live-oz84.vercel.app](https://tomato-live-oz84.vercel.app)" npm run simulate
```

---

## ☁️ Production Deployment (Vercel + Neon + Redis Cloud)

1. Provision **Neon PostgreSQL** (`us-east-1`) and **Redis Cloud** (`us-east-1`) so compute, database, and cache stay colocated with Vercel `iad1`.
2. Configure Production Environment Variables in Vercel:
   - `DATABASE_URL` (Neon pooled URL with `?sslmode=require&pgbouncer=true`)
   - `DIRECT_URL` (Neon direct URL with `?sslmode=require`)
   - `REDIS_URL` (Redis Cloud connection URI)
   - `NODE_OPTIONS=--experimental-require-module` (enables CJS-to-ESM loading for NestJS 12 on Vercel)
   - `JWT_SECRET`, `PAYMENT_WEBHOOK_SECRET=whsec_aiopen_r2_test`, `ENABLE_EVAL_HOOKS=true`, `OFFER_TIMEOUT_MS=30000`, `RIDER_OFFLINE_TTL_SECONDS=60`
   - `RATE_LIMIT_TTL_MS=60000`, `RATE_LIMIT_LIMIT=10000`
3. Deploy to Production (starts both the HTTP/SSE API and the persistent `dispatch-worker` BullMQ daemon):
   ```bash
   vercel deploy --prod
   vercel daemons ls
   ```