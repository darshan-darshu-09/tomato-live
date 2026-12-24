import { Logger, OnModuleInit } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import {
  ConnectedSocket,
  MessageBody,
  OnGatewayConnection,
  SubscribeMessage,
  WebSocketGateway,
  WebSocketServer,
} from '@nestjs/websockets';
import { Server, Socket } from 'socket.io';
import { TrackingService } from './tracking.service';

@WebSocketGateway({
  namespace: '/tracking',
  cors: { origin: '*' },
})
export class TrackingGateway implements OnGatewayConnection, OnModuleInit {
  @WebSocketServer()
  server: Server;

  private readonly logger = new Logger(TrackingGateway.name);

  constructor(
    private readonly trackingService: TrackingService,
    private readonly jwtService: JwtService,
  ) {}

  onModuleInit() {
    this.trackingService.getEventStream().subscribe((event) => {
      if (this.server) {
        this.server.to(`order:${event.order_id}`).emit(event.type, event);
        this.server.to(`order:${event.order_id}`).emit('tracking_event', event);
      }
    });
  }

  async handleConnection(client: Socket) {
    try {
      const token =
        (client.handshake.auth?.token as string) ||
        (client.handshake.query?.token as string) ||
        (client.handshake.headers?.authorization?.replace('Bearer ', '') as string);

      if (!token) {
        client.disconnect(true);
        return;
      }

      const payload = await this.jwtService.verifyAsync(token);
      client.data.user = payload;
    } catch {
      this.logger.warn(`Rejected unauthenticated Socket.IO connection ${client.id}`);
      client.disconnect(true);
    }
  }

  @SubscribeMessage('subscribe_order')
  async handleSubscribeOrder(
    @ConnectedSocket() client: Socket,
    @MessageBody() body: { orderId?: string; order_id?: string },
  ) {
    const orderId = body?.orderId || body?.order_id;
    if (!orderId) return { ok: false, error: 'order_id is required' };

    await client.join(`order:${orderId}`);
    const snapshot = await this.trackingService.buildOrderSnapshot(orderId);
    if (snapshot) {
      client.emit('order_snapshot', snapshot);
      client.emit('tracking_event', snapshot);
    }
    return { ok: true, subscribed: orderId };
  }
}