import { Module } from '@nestjs/common';
import { LocationsModule } from '../locations/locations.module';
import { SurgeModule } from '../surge/surge.module';
import { SupportController } from './support.controller';
import { SupportService } from './support.service';

@Module({
  imports: [LocationsModule, SurgeModule],
  controllers: [SupportController],
  providers: [SupportService],
})
export class SupportModule {}