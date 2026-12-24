import { Body, Controller, Get, HttpCode, HttpStatus, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { Role } from '@prisma/client';
import { AuthUser, CurrentUser } from '../common/decorators/current-user.decorator';
import { Roles } from '../common/decorators/roles.decorator';
import { SurgeService } from '../surge/surge.service';
import { SupportAskDto } from './dto/support.dto';
import { SupportService } from './support.service';

@ApiTags('AI Support & Ops')
@ApiBearerAuth()
@Controller()
export class SupportController {
  constructor(
    private readonly supportService: SupportService,
    private readonly surgeService: SurgeService,
  ) {}

  @Throttle({ default: { limit: 30, ttl: 60000 } })
  @Post('support/ask')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'AI Support: grounded order Q&A via real-time tool calling + delay classification' })
  ask(@Body() dto: SupportAskDto, @CurrentUser() user: AuthUser) {
    return this.supportService.askSupport(dto, user);
  }

  @Roles(Role.admin, Role.restaurant)
  @Get('ops/delays')
  @ApiOperation({ summary: 'Ops analytics: aggregated order delay classifications' })
  getDelayReport() {
    return this.supportService.getOpsDelayReport();
  }

  @Get('ops/surge')
  @ApiOperation({ summary: 'Inspect real-time surge multiplier and demand/supply ratio for a coordinate' })
  @ApiQuery({ name: 'lat', example: 12.9716 })
  @ApiQuery({ name: 'lng', example: 77.5946 })
  getSurge(@Query('lat') lat: string, @Query('lng') lng: string) {
    return this.surgeService.getZoneSurge(parseFloat(lat || '12.9716'), parseFloat(lng || '77.5946'));
  }
}