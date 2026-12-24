import { ForbiddenException, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Role } from '@prisma/client';
import { randomUUID } from 'crypto';
import { AuthService } from '../auth/auth.service';
import { LocationsService } from '../locations/locations.service';
import { PrismaService } from '../prisma/prisma.service';
import { CreateEvalActorsDto } from './dto/eval.dto';

@Injectable()
export class EvalService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly authService: AuthService,
    private readonly locations: LocationsService,
    private readonly config: ConfigService,
  ) {}

  async createActors(dto: CreateEvalActorsDto) {
    const enabled = this.config.get<string>('ENABLE_EVAL_HOOKS') === 'true';
    if (!enabled) {
      throw new ForbiddenException({
        code: 'EVAL_HOOKS_DISABLED',
        message: 'Evaluation hooks are disabled on this deployment',
      });
    }

    const baseLat = dto.near?.lat ?? 12.9716;
    const baseLng = dto.near?.lng ?? 77.5946;
    const riderCapacity = dto.rider_capacity ?? 2;
    const batchTag = randomUUID().slice(0, 8);
    // Static precomputed hash for eval accounts (fast bulk seeding under 100+ actors)
    const dummyHash = '$2a$04$evalseeddummyhash000000000000000000000000000000000000';

    const ridersOut: Array<{ id: string; token: string; capacity: number }> = [];
    const restaurantsOut: Array<{ id: string; token: string }> = [];
    const customersOut: Array<{ id: string; token: string }> = [];

    const numRiders = dto.riders ?? 0;
    const numRestaurants = dto.restaurants ?? 0;
    const numCustomers = dto.customers ?? 0;

    // Seed Restaurants
    for (let i = 0; i < numRestaurants; i++) {
      const email = `rest_${batchTag}_${i}@eval.tomato.live`;
      const user = await this.prisma.user.create({
        data: {
          email,
          passwordHash: dummyHash,
          name: `Eval Restaurant ${i + 1}`,
          role: Role.restaurant,
          restaurant: {
            create: {
              name: `Eval Restaurant ${i + 1}`,
              lat: baseLat + (i % 5) * 0.0004,
              lng: baseLng + (i % 5) * 0.0004,
            },
          },
        },
        include: { restaurant: true },
      });

      const restId = user.restaurant!.id;
      const token = this.authService.signToken({
        sub: user.id,
        role: Role.restaurant,
        actorId: restId,
        email,
      });
      restaurantsOut.push({ id: restId, token });
    }

    // Seed Customers
    for (let i = 0; i < numCustomers; i++) {
      const email = `cust_${batchTag}_${i}@eval.tomato.live`;
      const user = await this.prisma.user.create({
        data: {
          email,
          passwordHash: dummyHash,
          name: `Eval Customer ${i + 1}`,
          role: Role.customer,
        },
      });

      const token = this.authService.signToken({
        sub: user.id,
        role: Role.customer,
        actorId: user.id,
        email,
      });
      customersOut.push({ id: user.id, token });
    }

    // Seed Riders + initialize them online near `near` in Redis GEO
    for (let i = 0; i < numRiders; i++) {
      const email = `rider_${batchTag}_${i}@eval.tomato.live`;
      const user = await this.prisma.user.create({
        data: {
          email,
          passwordHash: dummyHash,
          name: `Eval Rider ${i + 1}`,
          role: Role.rider,
          rider: {
            create: {
              name: `Eval Rider ${i + 1}`,
              capacity: riderCapacity,
            },
          },
        },
        include: { rider: true },
      });

      const riderId = user.rider!.id;
      const jitterLat = baseLat + ((i % 7) - 3) * 0.0005;
      const jitterLng = baseLng + ((Math.floor(i / 7) % 7) - 3) * 0.0005;
      await this.locations.updateRiderLocation(riderId, jitterLat, jitterLng, 22);

      const token = this.authService.signToken({
        sub: user.id,
        role: Role.rider,
        actorId: riderId,
        email,
      });
      ridersOut.push({ id: riderId, token, capacity: riderCapacity });
    }

    return {
      riders: ridersOut,
      restaurants: restaurantsOut,
      customers: customersOut,
    };
  }
}