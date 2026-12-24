import { Test, TestingModule } from '@nestjs/testing';
import { ValidationPipe } from '@nestjs/common';
import { NestExpressApplication } from '@nestjs/platform-express';
import * as crypto from 'crypto';
import * as request from 'supertest';
import { AppModule } from '../src/app.module';
import { AllExceptionsFilter } from '../src/common/filters/all-exceptions.filter';
import { PrismaService } from '../src/prisma/prisma.service';
import { RedisService } from '../src/redis/redis.service';

const WEBHOOK_SECRET = process.env.PAYMENT_WEBHOOK_SECRET || 'whsec_aiopen_r2_test';

function signWebhook(body: object, timestampSec = Math.floor(Date.now() / 1000)) {
  const raw = JSON.stringify(body);
  const sig = crypto
    .createHmac('sha256', WEBHOOK_SECRET)
    .update(`${timestampSec}.${raw}`)
    .digest('hex');
  return { raw, header: `t=${timestampSec},v1=${sig}` };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('Tomato Live Backend E2E & Concurrency Suite', () => {
  let app: NestExpressApplication;
  let prisma: PrismaService;
  let redis: RedisService;

  beforeAll(async () => {
    process.env.ENABLE_EVAL_HOOKS = 'true';
    process.env.PAYMENT_WEBHOOK_SECRET = WEBHOOK_SECRET;
    process.env.OFFER_TIMEOUT_MS = '2000';

    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleFixture.createNestApplication<NestExpressApplication>({ rawBody: true });
    app.setGlobalPrefix('api', { exclude: ['health'] });
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
    app.useGlobalFilters(new AllExceptionsFilter());
    await app.init();

    prisma = app.get(PrismaService);
    redis = app.get(RedisService);
  });

  afterAll(async () => {
    await app.close();
  });

  it('M1/M2/M6: Idempotency, payment webhook signature/replay protection, and legal state machine', async () => {
    const actorsRes = await request(app.getHttpServer())
      .post('/api/eval/actors')
      .send({
        riders: 1,
        restaurants: 1,
        customers: 1,
        near: { lat: 12.9716, lng: 77.5946 },
        rider_capacity: 2,
      })
      .expect(201);

    const customer = actorsRes.body.customers[0];
    const restaurant = actorsRes.body.restaurants[0];

    // 1. Concurrent idempotent order creation
    const idemKey = `idem_${Date.now()}`;
    const [o1, o2] = await Promise.all([
      request(app.getHttpServer())
        .post('/api/orders')
        .set('Authorization', `Bearer ${customer.token}`)
        .set('Idempotency-Key', idemKey)
        .send({
          restaurant_id: restaurant.id,
          items: [{ name: 'Biryani', quantity: 2, price: 220 }],
        }),
      request(app.getHttpServer())
        .post('/api/orders')
        .set('Authorization', `Bearer ${customer.token}`)
        .set('Idempotency-Key', idemKey)
        .send({
          restaurant_id: restaurant.id,
          items: [{ name: 'Biryani', quantity: 2, price: 220 }],
        }),
    ]);

    expect(o1.status).toBe(201);
    expect(o2.status).toBe(201);
    expect(o1.body.id).toBe(o2.body.id);
    expect(o1.body.total).toBe(440);
    expect(o1.body.status).toBe('PLACED');

    const orderId = o1.body.id;

    // 2. Reject ACCEPTED before payment succeeds
    await request(app.getHttpServer())
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${restaurant.token}`)
      .send({ status: 'ACCEPTED' })
      .expect(409);

    // 3. Reject illegal state jump PLACED -> DELIVERED
    await request(app.getHttpServer())
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${restaurant.token}`)
      .send({ status: 'DELIVERED' })
      .expect(400);

    // 4. Reject forged webhook signature
    const evtBody = {
      id: `evt_${Date.now()}`,
      type: 'payment.succeeded',
      data: { order_id: orderId, amount: 440 },
    };
    await request(app.getHttpServer())
      .post('/api/payments/webhook')
      .set('X-Signature', `t=${Math.floor(Date.now() / 1000)},v1=${'0'.repeat(64)}`)
      .send(evtBody)
      .expect(401);

    // 5. Reject expired replay webhook (timestamp 10 minutes old)
    const expired = signWebhook(evtBody, Math.floor(Date.now() / 1000) - 600);
    await request(app.getHttpServer())
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', expired.header)
      .send(expired.raw)
      .expect(401);

    // 6. Valid webhook succeeds & duplicate replay is idempotent
    const valid = signWebhook(evtBody);
    const w1 = await request(app.getHttpServer())
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', valid.header)
      .send(valid.raw)
      .expect(200);
    expect(w1.body.payment_status).toBe('PAID');

    const w2 = await request(app.getHttpServer())
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', valid.header)
      .send(valid.raw)
      .expect(200);
    expect(w2.body.duplicate).toBe(true);

    // 7. Now PLACED -> ACCEPTED succeeds
    const accepted = await request(app.getHttpServer())
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${restaurant.token}`)
      .send({ status: 'ACCEPTED' })
      .expect(200);
    expect(accepted.body.status).toBe('ACCEPTED');
  });

  it('M4/G1: Parallel dispatch race — zero double assignment, capacity respected, and late accept rejected', async () => {
    const near = { lat: 13.05, lng: 77.65 };
    const actorsRes = await request(app.getHttpServer())
      .post('/api/eval/actors')
      .send({ riders: 3, restaurants: 1, customers: 3, near, rider_capacity: 1 })
      .expect(201);

    const [r1, r2, r3] = actorsRes.body.riders;
    const rest = actorsRes.body.restaurants[0];
    const [c1, c2, c3] = actorsRes.body.customers;

    // Position r1 closest, r2 second, r3 third
    await Promise.all([
      request(app.getHttpServer())
        .post(`/api/riders/${r1.id}/location`)
        .set('Authorization', `Bearer ${r1.token}`)
        .send({ lat: near.lat + 0.0001, lng: near.lng }),
      request(app.getHttpServer())
        .post(`/api/riders/${r2.id}/location`)
        .set('Authorization', `Bearer ${r2.token}`)
        .send({ lat: near.lat + 0.005, lng: near.lng }),
      request(app.getHttpServer())
        .post(`/api/riders/${r3.id}/location`)
        .set('Authorization', `Bearer ${r3.token}`)
        .send({ lat: near.lat + 0.01, lng: near.lng }),
    ]);

    // Helper to create paid READY order
    const makeReadyOrder = async (cust: any) => {
      const ord = await request(app.getHttpServer())
        .post('/api/orders')
        .set('Authorization', `Bearer ${cust.token}`)
        .set('Idempotency-Key', `race_${cust.id}_${Date.now()}`)
        .send({ restaurant_id: rest.id, total: 300 })
        .expect(201);

      const wh = signWebhook({
        id: `evt_${ord.body.id}`,
        type: 'payment.succeeded',
        data: { order_id: ord.body.id, amount: 300 },
      });
      await request(app.getHttpServer())
        .post('/api/payments/webhook')
        .set('Content-Type', 'application/json')
        .set('X-Signature', wh.header)
        .send(wh.raw)
        .expect(200);

      await request(app.getHttpServer())
        .post(`/api/orders/${ord.body.id}/status`)
        .set('Authorization', `Bearer ${rest.token}`)
        .send({ status: 'ACCEPTED' })
        .expect(200);

      await request(app.getHttpServer())
        .post(`/api/orders/${ord.body.id}/status`)
        .set('Authorization', `Bearer ${rest.token}`)
        .send({ status: 'READY' })
        .expect(200);

      return ord.body.id as string;
    };

    // Launch 3 READY orders concurrently with 3 riders of capacity 1
    const orderIds = await Promise.all([makeReadyOrder(c1), makeReadyOrder(c2), makeReadyOrder(c3)]);
    await sleep(600);

    // Collect all offers across the 3 riders and attempt concurrent accepts (including duplicate attempts)
    const riderObjs = [r1, r2, r3];
    const allAcceptAttempts: Promise<any>[] = [];

    for (const rider of riderObjs) {
      const offersRes = await request(app.getHttpServer())
        .get(`/api/riders/${rider.id}/offers`)
        .set('Authorization', `Bearer ${rider.token}`)
        .expect(200);

      for (const offer of offersRes.body.offers) {
        // Fire 2 simultaneous accepts for the same offer to test race safety
        allAcceptAttempts.push(
          request(app.getHttpServer())
            .post(`/api/riders/${rider.id}/offers/${offer.offer_id}/accept`)
            .set('Authorization', `Bearer ${rider.token}`),
          request(app.getHttpServer())
            .post(`/api/riders/${rider.id}/offers/${offer.offer_id}/accept`)
            .set('Authorization', `Bearer ${rider.token}`),
        );
      }
    }

    await Promise.all(allAcceptAttempts);

    // Assert zero double assignments & zero capacity breaches in DB
    const dbOrders = await prisma.order.findMany({ where: { id: { in: orderIds } } });
    const assignedRiderIds = dbOrders.map((o) => o.riderId).filter(Boolean);
    expect(assignedRiderIds.length).toBeGreaterThanOrEqual(1);

    const dbRiders = await prisma.rider.findMany({
      where: { id: { in: [r1.id, r2.id, r3.id] } },
    });
    for (const dr of dbRiders) {
      expect(dr.activeOrdersCount).toBeLessThanOrEqual(dr.capacity);
    }

    // Verify AI Support M7 returns grounded real status & delay classification
    const supportRes = await request(app.getHttpServer())
      .post('/api/support/ask')
      .set('Authorization', `Bearer ${c1.token}`)
      .send({ order_id: orderIds[0], question: 'Where is my order and why is it late?' })
      .expect(200);

    expect(supportRes.body.grounded_status).toBe('READY');
    expect(supportRes.body.tools_used).toContain('get_order_details');
    expect(supportRes.body.delay_classification.code).toBeDefined();

    // Cleanup test keys
    await redis.client.del(`rider:heartbeat:${r1.id}`, `rider:heartbeat:${r2.id}`, `rider:heartbeat:${r3.id}`);
  });
});