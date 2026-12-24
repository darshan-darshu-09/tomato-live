import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  MessageEvent,
  Param,
  Post,
  Sse,
} from '@nestjs/common';
import { ApiBearerAuth, ApiHeader, ApiOperation, ApiTags } from '@nestjs/swagger';
import { SkipThrottle } from '@nestjs/throttler';
import { Role } from '@prisma/client';
import { Observable } from 'rxjs';
import { AuthUser, CurrentUser } from '../common/decorators/current-user.decorator';
import { Roles } from '../common/decorators/roles.decorator';
import { TrackingService } from '../tracking/tracking.service';
import { CreateOrderDto, UpdateOrderStatusDto } from './dto/order.dto';
import { OrdersService } from './orders.service';

@ApiTags('Orders')
@ApiBearerAuth()
@Controller('orders')
export class OrdersController {
  constructor(
    private readonly ordersService: OrdersService,
    private readonly trackingService: TrackingService,
  ) {}

  @SkipThrottle()
  @Roles(Role.customer, Role.admin)
  @Post()
  @ApiOperation({ summary: 'Create a new order (idempotent via Idempotency-Key header)' })
  @ApiHeader({ name: 'Idempotency-Key', required: false })
  createOrder(
    @Body() dto: CreateOrderDto,
    @CurrentUser() user: AuthUser,
    @Headers('idempotency-key') idempotencyKey?: string,
  ) {
    return this.ordersService.createOrder(dto, user, idempotencyKey);
  }

  @SkipThrottle()
  @Get(':id')
  @ApiOperation({ summary: 'Retrieve order details, live rider location, and ETA' })
  getOrder(@Param('id') id: string, @CurrentUser() user: AuthUser) {
    return this.ordersService.getOrderById(id, user);
  }

  @SkipThrottle()
  @Post(':id/status')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Transition order state along legal state machine edges' })
  updateStatus(
    @Param('id') id: string,
    @Body() dto: UpdateOrderStatusDto,
    @CurrentUser() user: AuthUser,
  ) {
    return this.ordersService.transitionStatus(id, dto.status, user);
  }

  @SkipThrottle()
  @Sse(':id/track')
  @ApiOperation({ summary: 'Live Server-Sent Events (SSE) tracking stream with dynamic ETA' })
  async trackOrder(
    @Param('id') id: string,
    @CurrentUser() user: AuthUser,
  ): Promise<Observable<MessageEvent>> {
    await this.ordersService.assertTrackingAccess(id, user);
    return this.trackingService.streamOrderEvents(id);
  }
}