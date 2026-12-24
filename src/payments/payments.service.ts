import {
  BadRequestException,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PaymentStatus } from '@prisma/client';
import * as crypto from 'crypto';
import { PrismaService } from '../prisma/prisma.service';
import { TrackingService } from '../tracking/tracking.service';

export interface PaymentWebhookPayload {
  id: string;
  type: string;
  data: {
    order_id: string;
    amount: number;
  };
}

@Injectable()
export class PaymentsService {
  private readonly webhookSecret: string;
  private readonly toleranceSec: number;

  constructor(
    private readonly prisma: PrismaService,
    private readonly tracking: TrackingService,
    private readonly config: ConfigService,
  ) {
    this.webhookSecret =
      this.config.get<string>('PAYMENT_WEBHOOK_SECRET') || 'whsec_aiopen_r2_test';
    this.toleranceSec = parseInt(
      this.config.get<string>('WEBHOOK_TOLERANCE_SECONDS') || '300',
      10,
    );
  }

  async handleWebhook(
    signatureHeader: string | undefined,
    rawBody: Buffer | undefined,
    payload: PaymentWebhookPayload,
  ) {
    // 1. Verify X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>
    this.verifySignature(signatureHeader, rawBody);

    if (!payload?.id || !payload?.type || !payload?.data?.order_id) {
      throw new BadRequestException({
        code: 'INVALID_WEBHOOK_PAYLOAD',
        message: 'Webhook payload must include id, type, and data.order_id',
      });
    }

    // 2. Idempotent processing inside a single ACID transaction
    try {
      const result = await this.prisma.$transaction(async (tx) => {
        await tx.webhookEvent.create({
          data: {
            id: payload.id,
            type: payload.type,
            orderId: payload.data.order_id,
            payload: payload as any,
          },
        });

        const order = await tx.order.findUnique({
          where: { id: payload.data.order_id },
        });
        if (!order) {
          throw new NotFoundException({
            code: 'ORDER_NOT_FOUND',
            message: `Order ${payload.data.order_id} not found`,
          });
        }

        if (payload.type === 'payment.succeeded') {
          const updated = await tx.order.update({
            where: { id: order.id },
            data: {
              paymentStatus: PaymentStatus.PAID,
              paidAt: new Date(),
            },
          });
          return { order: updated, duplicate: false };
        }

        if (payload.type === 'payment.failed') {
          const updated = await tx.order.update({
            where: { id: order.id },
            data: { paymentStatus: PaymentStatus.FAILED },
          });
          return { order: updated, duplicate: false };
        }

        return { order, duplicate: false };
      });

      if (payload.type === 'payment.succeeded') {
        await this.tracking.publishOrderEvent({
          type: 'payment_succeeded',
          order_id: result.order.id,
          status: result.order.status,
          payment_status: result.order.paymentStatus,
          timestamp: new Date().toISOString(),
        });
      }

      return {
        received: true,
        event_id: payload.id,
        order_id: result.order.id,
        payment_status: result.order.paymentStatus,
        duplicate: false,
      };
    } catch (err: any) {
      // Exact duplicate event ID -> idempotent no-op
      if (err?.code === 'P2002') {
        return {
          received: true,
          event_id: payload.id,
          order_id: payload.data.order_id,
          duplicate: true,
        };
      }
      throw err;
    }
  }

  private verifySignature(
    signatureHeader: string | undefined,
    rawBody: Buffer | undefined,
  ): void {
    if (!signatureHeader || !rawBody) {
      throw new UnauthorizedException({
        code: 'MISSING_WEBHOOK_SIGNATURE',
        message: 'X-Signature header and raw request body are required',
      });
    }

    const parts = signatureHeader.split(',').reduce<Record<string, string>>((acc, part) => {
      const [k, ...rest] = part.trim().split('=');
      if (k && rest.length > 0) acc[k.trim()] = rest.join('=').trim();
      return acc;
    }, {});

    const timestamp = parts['t'];
    const receivedSig = parts['v1'];

    if (!timestamp || !receivedSig) {
      throw new UnauthorizedException({
        code: 'MALFORMED_WEBHOOK_SIGNATURE',
        message: 'X-Signature must follow t=<unix>,v1=<hex> format',
      });
    }

    const tNum = Number(timestamp);
    const nowSec = Math.floor(Date.now() / 1000);
    if (!Number.isFinite(tNum) || Math.abs(nowSec - tNum) > this.toleranceSec) {
      throw new UnauthorizedException({
        code: 'WEBHOOK_REPLAY_EXPIRED',
        message: 'Webhook timestamp is outside the allowed replay tolerance window',
      });
    }

    const signedPayload = `${timestamp}.${rawBody.toString('utf8')}`;
    const expectedSig = crypto
      .createHmac('sha256', this.webhookSecret)
      .update(signedPayload)
      .digest('hex');

    const expectedBuf = Buffer.from(expectedSig, 'hex');
    const receivedBuf = Buffer.from(receivedSig, 'hex');

    if (
      expectedBuf.length !== receivedBuf.length ||
      !crypto.timingSafeEqual(expectedBuf, receivedBuf)
    ) {
      throw new UnauthorizedException({
        code: 'INVALID_WEBHOOK_SIGNATURE',
        message: 'Webhook HMAC signature verification failed',
      });
    }
  }
}