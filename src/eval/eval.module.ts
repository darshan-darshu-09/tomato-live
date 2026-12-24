import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { LocationsModule } from '../locations/locations.module';
import { EvalController } from './eval.controller';
import { EvalService } from './eval.service';

@Module({
  imports: [AuthModule, LocationsModule],
  controllers: [EvalController],
  providers: [EvalService],
})
export class EvalModule {}