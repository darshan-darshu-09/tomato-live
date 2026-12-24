import { Body, Controller, HttpCode, HttpStatus, Post } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { SkipThrottle } from '@nestjs/throttler';
import { Public } from '../common/decorators/public.decorator';
import { CreateEvalActorsDto } from './dto/eval.dto';
import { EvalService } from './eval.service';

@ApiTags('Evaluation Hooks')
@Controller('eval')
export class EvalController {
  constructor(private readonly evalService: EvalService) {}

  @Public()
  @SkipThrottle()
  @Post('actors')
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ summary: 'Test Hook: seed riders, restaurants, and customers with JWT tokens' })
  createActors(@Body() dto: CreateEvalActorsDto) {
    return this.evalService.createActors(dto);
  }
}