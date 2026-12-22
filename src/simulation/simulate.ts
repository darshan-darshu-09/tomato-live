
interface Rider {
  id: number;
  available: boolean;
}

interface Order {
  id: number;
  assignedRider: number | null;
}

const riders: Rider[] = Array.from({ length: 10 }, (_, i) => ({
  id: i + 1,
  available: true
}));

const orders: Order[] = Array.from({ length: 20 }, (_, i) => ({
  id: i + 1,
  assignedRider: null
}));

function simulateDispatch() {
  for (const order of orders) {
    const rider = riders.find(r => r.available);

    if (!rider) {
      console.log(`Order ${order.id}: No rider available`);
      continue;
    }

    rider.available = false;
    order.assignedRider = rider.id;

    console.log(
      `Order ${order.id} assigned to Rider ${rider.id}`
    );
  }

  console.log("\nSimulation Summary");
  console.log(`Total orders: ${orders.length}`);
  console.log(
    `Assigned orders: ${orders.filter(o => o.assignedRider !== null).length}`
  );
  console.log(
    `Unassigned orders: ${orders.filter(o => o.assignedRider === null).length}`
  );
}

simulateDispatch();
