import { Module } from '@nestjs/common';
import { BullModule } from '@nestjs/bullmq';
import { LocationsModule } from '../locations/locations.module';
import { SurgeModule } from '../surge/surge.module';
import { TrackingModule } from '../tracking/tracking.module';
import { DispatchProcessor } from './dispatch.processor';
import { DISPATCH_QUEUE, DispatchService } from './dispatch.service';
import { RidersController } from './riders.controller';

const runWorkerInProcess =
  process.env.RUN_WORKER === 'true' ||
  (process.env.VERCEL !== '1' && process.env.RUN_WORKER !== 'false');

@Module({
  imports: [
    BullModule.registerQueue({ name: DISPATCH_QUEUE }),
    LocationsModule,
    SurgeModule,
    TrackingModule,
  ],
  controllers: [RidersController],
  providers: runWorkerInProcess
    ? [DispatchService, DispatchProcessor]
    : [DispatchService],
  exports: [DispatchService, BullModule],
})
export class DispatchModule {}