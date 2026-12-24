import * as crypto from 'crypto';

const BASE_URL = process.env.SIM_BASE_URL || 'http://localhost:3000';
const WEBHOOK_SECRET = process.env.PAYMENT_WEBHOOK_SECRET || 'whsec_aiopen_r2_test';
const NUM_RIDERS = parseInt(process.env.SIM_RIDERS || '100', 10);
const NUM_ORDERS = parseInt(process.env.SIM_ORDERS || '300', 10);
const NUM_RESTAURANTS = 10;
const NUM_CUSTOMERS = 50;
const RIDER_CAPACITY = 2;

const CENTER = { lat: 12.9716, lng: 77.5946 };

async function api<T = any>(
  path: string,
  options: { method?: string; token?: string; headers?: Record<string, string>; body?: any } = {},
): Promise<{ status: number; data: T }> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...(options.headers || {}),
  };
  if (options.token) headers['Authorization'] = `Bearer ${options.token}`;

  const rawBody = options.body !== undefined ? JSON.stringify(options.body) : undefined;
  const res = await fetch(`${BASE_URL}${path}`, {
    method: options.method || 'GET',
    headers,
    body: rawBody,
  });

  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

function signWebhookBody(payload: object): { raw: string; signature: string } {
  const raw = JSON.stringify(payload);
  const t = Math.floor(Date.now() / 1000);
  const v1 = crypto.createHmac('sha256', WEBHOOK_SECRET).update(`${t}.${raw}`).digest('hex');
  return { raw, signature: `t=${t},v1=${v1}` };
}

async function runSimulation() {
  const startMs = Date.now();
  console.log(`\n🍅 Starting Tomato Live Load Simulator`);
  console.log(`   Target: ${BASE_URL} | Riders: ${NUM_RIDERS} (cap=${RIDER_CAPACITY}) | Orders: ${NUM_ORDERS}\n`);

  // 1. Seed Actors via eval hook
  const seed = await api('/api/eval/actors', {
    method: 'POST',
    body: {
      riders: NUM_RIDERS,
      restaurants: NUM_RESTAURANTS,
      customers: NUM_CUSTOMERS,
      near: CENTER,
      rider_capacity: RIDER_CAPACITY,
    },
  });

  if (seed.status !== 201) {
    throw new Error(`Failed to seed actors: ${JSON.stringify(seed)}`);
  }

  const { riders, restaurants, customers } = seed.data;
  console.log(`✅ Seeded ${riders.length} riders, ${restaurants.length} restaurants, ${customers.length} customers`);

  // Track rider positions & accepted orders locally to verify invariants
  const riderState = riders.map((r: any, idx: number) => ({
    ...r,
    lat: CENTER.lat + ((idx % 10) - 5) * 0.002,
    lng: CENTER.lng + (Math.floor(idx / 10) - 5) * 0.002,
    activeOrders: new Set<string>(),
  }));

  const orderToRider = new Map<string, string>();
  let doubleAssignments = 0;
  let capacityViolations = 0;
  let deliveredCount = 0;
  let batchedCount = 0;
  let running = true;

  // 2. Rider movement + offer polling + delivery loop (every 1.2s for high-speed sim)
  const riderLoop = setInterval(async () => {
    if (!running) return;

    await Promise.all(
      riderState.map(async (r: any) => {
        // Move rider slightly
        r.lat += (Math.random() - 0.5) * 0.001;
        r.lng += (Math.random() - 0.5) * 0.001;

        await api(`/api/riders/${r.id}/location`, {
          method: 'POST',
          token: r.token,
          body: { lat: r.lat, lng: r.lng, speed: 24 + Math.random() * 6 },
        });

        // Poll offers
        const offersRes = await api(`/api/riders/${r.id}/offers`, { token: r.token });
        const offers = offersRes.data?.offers || [];

        for (const off of offers) {
          const acc = await api(`/api/riders/${r.id}/offers/${off.offer_id}/accept`, {
            method: 'POST',
            token: r.token,
          });
          if (acc.status === 200) {
            if (orderToRider.has(off.order_id) && orderToRider.get(off.order_id) !== r.id) {
              doubleAssignments++;
            }
            orderToRider.set(off.order_id, r.id);
            r.activeOrders.add(off.order_id);
            if (acc.data.active_orders_count > r.capacity) {
              capacityViolations++;
            }
            if (acc.data.is_batched) batchedCount++;

            // Progress order PICKED_UP -> DELIVERED after brief simulated transit
            setTimeout(async () => {
              await api(`/api/orders/${off.order_id}/status`, {
                method: 'POST',
                token: r.token,
                body: { status: 'PICKED_UP' },
              });
              setTimeout(async () => {
                const del = await api(`/api/orders/${off.order_id}/status`, {
                  method: 'POST',
                  token: r.token,
                  body: { status: 'DELIVERED' },
                });
                if (del.status === 200) {
                  deliveredCount++;
                  r.activeOrders.delete(off.order_id);
                }
              }, 1500);
            }, 1000);
          }
        }
      }),
    );
  }, 1200);

  // 3. Fire 300 orders in rapid waves (20 parallel orders per wave)
  const WAVE_SIZE = 20;
  let createdOrders = 0;

  for (let start = 0; start < NUM_ORDERS; start += WAVE_SIZE) {
    const wave = Array.from({ length: Math.min(WAVE_SIZE, NUM_ORDERS - start) }, async (_, j) => {
      const idx = start + j;
      const cust = customers[idx % customers.length];
      const rest = restaurants[idx % restaurants.length];

      const ordRes = await api('/api/orders', {
        method: 'POST',
        token: cust.token,
        headers: { 'Idempotency-Key': `sim_${startMs}_${idx}` },
        body: {
          restaurant_id: rest.id,
          items: [{ name: 'Combo Meal', quantity: 1, price: 320 }],
          dropoff: {
            lat: CENTER.lat + ((idx % 5) - 2) * 0.004,
            lng: CENTER.lng + ((idx % 5) - 2) * 0.004,
          },
        },
      });
      if (ordRes.status !== 201) return;
      createdOrders++;
      const orderId = ordRes.data.id;

      // Signed payment webhook
      const whPayload = {
        id: `sim_evt_${startMs}_${idx}`,
        type: 'payment.succeeded',
        data: { order_id: orderId, amount: 320 },
      };
      const { raw, signature } = signWebhookBody(whPayload);
      await fetch(`${BASE_URL}/api/payments/webhook`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Signature': signature },
        body: raw,
      });

      // ACCEPTED -> READY (triggers async BullMQ dispatch)
      await api(`/api/orders/${orderId}/status`, {
        method: 'POST',
        token: rest.token,
        body: { status: 'ACCEPTED' },
      });
      await api(`/api/orders/${orderId}/status`, {
        method: 'POST',
        token: rest.token,
        body: { status: 'READY' },
      });
    });

    await Promise.all(wave);
    process.stdout.write(`\r📦 Dispatched ${createdOrders}/${NUM_ORDERS} orders | Assigned: ${orderToRider.size} | Delivered: ${deliveredCount}`);
    await new Promise((r) => setTimeout(r, 800));
  }

  // Wait up to 45s for remaining deliveries to complete
  const waitDeadline = Date.now() + 45000;
  while (deliveredCount < createdOrders && Date.now() < waitDeadline) {
    process.stdout.write(`\r📦 Dispatched ${createdOrders}/${NUM_ORDERS} orders | Assigned: ${orderToRider.size} | Delivered: ${deliveredCount}`);
    await new Promise((r) => setTimeout(r, 1000));
  }

  running = false;
  clearInterval(riderLoop);

  const elapsedSec = ((Date.now() - startMs) / 1000).toFixed(1);
  console.log(`\n\n================ SIMULATION REPORT ================`);
  console.log(`Elapsed Time:        ${elapsedSec}s`);
  console.log(`Orders Created:      ${createdOrders}/${NUM_ORDERS}`);
  console.log(`Orders Assigned:     ${orderToRider.size}`);
  console.log(`Orders Delivered:    ${deliveredCount}`);
  console.log(`Batched Assignments: ${batchedCount}`);
  console.log(`Double Assignments:  ${doubleAssignments}  (MUST BE 0)`);
  console.log(`Capacity Violations: ${capacityViolations}  (MUST BE 0)`);
  console.log(`===================================================\n`);

  if (doubleAssignments > 0 || capacityViolations > 0) {
    process.exit(1);
  }
}

runSimulation().catch((err) => {
  console.error('Simulator failed:', err);
  process.exit(1);
});