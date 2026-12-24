import { Module } from '@nestjs/common';
import { LocationsModule } from '../locations/locations.module';
import { SurgeService } from './surge.service';

@Module({
  imports: [LocationsModule],
  providers: [SurgeService],
  exports: [SurgeService],
})
export class SurgeModule {}