import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { ScheduleModule } from '@nestjs/schedule';
import { BullModule } from '@nestjs/bullmq';
import { PrismaModule } from './prisma/prisma.module';
import { RedisModule } from './redis/redis.module';
import { LocationsModule } from './locations/locations.module';
import { SurgeModule } from './surge/surge.module';
import { TrackingModule } from './tracking/tracking.module';
import { DispatchModule } from './dispatch/dispatch.module';
import { parseRedisUrl } from './redis/redis.util';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true }),
    ScheduleModule.forRoot(),
    BullModule.forRootAsync({
      inject: [ConfigService],
      useFactory: (config: ConfigService) => {
        const redisUrl = config.get<string>('REDIS_URL') || 'redis://localhost:6379';
        return {
          connection: {
            ...parseRedisUrl(redisUrl),
            maxRetriesPerRequest: null,
          },
        };
      },
    }),
    PrismaModule,
    RedisModule,
    LocationsModule,
    SurgeModule,
    TrackingModule,
    DispatchModule,
  ],
})
export class WorkerModule {}