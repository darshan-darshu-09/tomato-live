import { Module } from '@nestjs/common';
import { DispatchModule } from '../dispatch/dispatch.module';
import { LocationsModule } from '../locations/locations.module';
import { SurgeModule } from '../surge/surge.module';
import { TrackingModule } from '../tracking/tracking.module';
import { OrdersController } from './orders.controller';
import { OrdersService } from './orders.service';

@Module({
  imports: [DispatchModule, LocationsModule, SurgeModule, TrackingModule],
  controllers: [OrdersController],
  providers: [OrdersService],
  exports: [OrdersService],
})
export class OrdersModule {}