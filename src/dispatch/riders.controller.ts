import {
  Body,
  Controller,
  ForbiddenException,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { SkipThrottle } from '@nestjs/throttler';
import { Role } from '@prisma/client';
import { AuthUser, CurrentUser } from '../common/decorators/current-user.decorator';
import { Roles } from '../common/decorators/roles.decorator';
import { LocationsService } from '../locations/locations.service';
import { TrackingService } from '../tracking/tracking.service';
import { DispatchService } from './dispatch.service';
import { RiderLocationDto } from './dto/rider.dto';

@ApiTags('Riders & Dispatch')
@ApiBearerAuth()
@Controller('riders')
export class RidersController {
  constructor(
    private readonly locations: LocationsService,
    private readonly dispatch: DispatchService,
    private readonly tracking: TrackingService,
  ) {}

  @SkipThrottle()
  @Roles(Role.rider, Role.admin)
  @Post(':id/location')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Ingest high-frequency rider GPS location ping (Redis GEO + 60s TTL)' })
  async updateLocation(
    @Param('id') riderId: string,
    @Body() dto: RiderLocationDto,
    @CurrentUser() user: AuthUser,
  ) {
    if (user.role !== Role.admin && user.actorId !== riderId) {
      throw new ForbiddenException({
        code: 'FORBIDDEN_RIDER_ACCESS',
        message: 'You can only update location for your own rider profile',
      });
    }

    const snap = await this.locations.updateRiderLocation(
      riderId,
      dto.lat,
      dto.lng,
      dto.speed,
      dto.heading,
    );

    // Non-blocking realtime ETA & location fan-out to subscribed customers
    await this.tracking.broadcastRiderLocation(riderId, dto.lat, dto.lng, dto.speed);

    return {
      rider_id: riderId,
      lat: snap.lat,
      lng: snap.lng,
      online: snap.online,
      updated_at: snap.updatedAt,
    };
  }

  @SkipThrottle()
  @Roles(Role.rider, Role.admin)
  @Get(':id/offers')
  @ApiOperation({ summary: 'Get active pending dispatch offers for a rider' })
  getOffers(@Param('id') riderId: string, @CurrentUser() user: AuthUser) {
    return this.dispatch.getPendingOffersForRider(riderId, user);
  }

  @SkipThrottle()
  @Roles(Role.rider, Role.admin)
  @Post(':id/offers/:offerId/accept')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Atomically accept a dispatch offer (race-safe & timeout-enforced)' })
  acceptOffer(
    @Param('id') riderId: string,
    @Param('offerId') offerId: string,
    @CurrentUser() user: AuthUser,
  ) {
    return this.dispatch.acceptOffer(riderId, offerId, user);
  }
}