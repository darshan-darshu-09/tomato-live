import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { GoogleGenAI, Type } from '@google/genai';
import { OfferStatus, OrderStatus, PaymentStatus, Role } from '@prisma/client';
import { AuthUser } from '../common/decorators/current-user.decorator';
import { estimateEtaSeconds, haversineKm } from '../common/utils/geo.util';
import { LocationsService } from '../locations/locations.service';
import { PrismaService } from '../prisma/prisma.service';
import { SurgeService } from '../surge/surge.service';
import { SupportAskDto } from './dto/support.dto';

export interface DelayClassification {
  code:
    | 'ON_TIME'
    | 'PAYMENT_PENDING'
    | 'RESTAURANT_ACCEPTANCE_DELAY'
    | 'RESTAURANT_PREP_DELAY'
    | 'NO_RIDER_AVAILABLE'
    | 'RIDER_OFFER_TIMEOUTS'
    | 'RIDER_OFFLINE_OR_STALLED'
    | 'TRAFFIC_OR_SURGE_DELAY'
    | 'CANCELLED'
    | 'DELIVERED';
  is_delayed: boolean;
  delay_minutes: number;
  explanation: string;
}

@Injectable()
export class SupportService {
  private readonly logger = new Logger(SupportService.name);
  private readonly aiClient: GoogleGenAI | null;
  private readonly geminiModel: string;

  constructor(
    private readonly prisma: PrismaService,
    private readonly locations: LocationsService,
    private readonly surge: SurgeService,
    private readonly config: ConfigService,
  ) {
    const apiKey = this.config.get<string>('GEMINI_API_KEY');
    this.aiClient = apiKey ? new GoogleGenAI({ apiKey }) : null;
    this.geminiModel = this.config.get<string>('GEMINI_MODEL') || 'gemini-2.5-flash';
  }

  async askSupport(dto: SupportAskDto, user: AuthUser) {
    const orderId = dto.order_id || dto.orderId || this.extractOrderIdFromText(dto.question);
    if (!orderId) {
      throw new BadRequestException({
        code: 'MISSING_ORDER_ID',
        message: 'order_id is required to inspect live order state',
      });
    }

    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      include: { restaurant: true },
    });

    if (!order) {
      throw new NotFoundException({
        code: 'ORDER_NOT_FOUND',
        message: `Order ${orderId} not found`,
      });
    }

    if (
      user.role !== Role.admin &&
      !(user.role === Role.customer && order.customerId === user.sub) &&
      !(user.role === Role.restaurant && order.restaurantId === user.actorId) &&
      !(user.role === Role.rider && order.riderId === user.actorId)
    ) {
      throw new ForbiddenException({
        code: 'FORBIDDEN_ORDER_ACCESS',
        message: 'You do not have permission to ask about this order',
      });
    }

    // Real tool implementations queried directly from PostgreSQL + Redis
    const toolsUsed: string[] = [];

    const executeTool = async (name: string): Promise<any> => {
      if (!toolsUsed.includes(name)) toolsUsed.push(name);
      switch (name) {
        case 'get_order_details':
          return this.toolGetOrderDetails(orderId);
        case 'get_rider_telemetry':
          return this.toolGetRiderTelemetry(orderId);
        case 'get_dispatch_history':
          return this.toolGetDispatchHistory(orderId);
        case 'classify_delay_reason':
          return this.toolClassifyDelayReason(orderId);
        default:
          return { error: `Unknown tool ${name}` };
      }
    };

    // Always gather grounded baseline classification & telemetry
    const orderDetails = await executeTool('get_order_details');
    const riderTelemetry = await executeTool('get_rider_telemetry');
    const dispatchHistory = await executeTool('get_dispatch_history');
    const delayClassification: DelayClassification = await executeTool('classify_delay_reason');

    let answer = '';
    let source: 'llm_tool_call' | 'grounded_tool_engine' = 'grounded_tool_engine';

    if (this.aiClient) {
      try {
        answer = await this.runGeminiToolLoop(orderId, dto.question, executeTool);
        source = 'llm_tool_call';
      } catch (err: any) {
        this.logger.warn(`Gemini tool call fallback triggered: ${err?.message}`);
        answer = this.composeGroundedAnswer(
          dto.question,
          orderDetails,
          riderTelemetry,
          dispatchHistory,
          delayClassification,
        );
      }
    } else {
      answer = this.composeGroundedAnswer(
        dto.question,
        orderDetails,
        riderTelemetry,
        dispatchHistory,
        delayClassification,
      );
    }

    // Persist ops classification & support audit log
    await this.prisma.$transaction([
      this.prisma.order.update({
        where: { id: orderId },
        data: { delayReason: delayClassification.code },
      }),
      this.prisma.supportLog.create({
        data: {
          orderId,
          question: dto.question,
          answer,
          delayCode: delayClassification.code,
          isDelayed: delayClassification.is_delayed,
          toolsUsed,
        },
      }),
    ]);

    return {
      order_id: orderId,
      answer,
      grounded_status: orderDetails.status,
      payment_status: orderDetails.payment_status,
      eta_seconds: riderTelemetry.eta_seconds,
      rider_online: riderTelemetry.rider_online,
      delay_classification: delayClassification,
      tools_used: toolsUsed,
      source,
    };
  }

  async getOpsDelayReport() {
    const grouped = await this.prisma.supportLog.groupBy({
      by: ['delayCode'],
      _count: { id: true },
      orderBy: { _count: { id: 'desc' } },
    });

    const recentLogs = await this.prisma.supportLog.findMany({
      take: 25,
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        orderId: true,
        delayCode: true,
        isDelayed: true,
        question: true,
        createdAt: true,
      },
    });

    return {
      summary: grouped.map((g) => ({
        delay_code: g.delayCode,
        count: g._count.id,
      })),
      recent: recentLogs,
    };
  }

  private async runGeminiToolLoop(
    orderId: string,
    question: string,
    executeTool: (name: string) => Promise<any>,
  ): Promise<string> {
    const toolDeclarations = [
      {
        name: 'get_order_details',
        description: 'Fetches real order status, timestamps, payment status, and restaurant info from DB.',
        parameters: {
          type: Type.OBJECT,
          properties: { orderId: { type: Type.STRING } },
          required: ['orderId'],
        },
      },
      {
        name: 'get_rider_telemetry',
        description: 'Fetches live rider GPS location, online heartbeat status, distance, and ETA from Redis.',
        parameters: {
          type: Type.OBJECT,
          properties: { orderId: { type: Type.STRING } },
          required: ['orderId'],
        },
      },
      {
        name: 'get_dispatch_history',
        description: 'Fetches dispatch offer attempts, timeouts, and surge multiplier for an order.',
        parameters: {
          type: Type.OBJECT,
          properties: { orderId: { type: Type.STRING } },
          required: ['orderId'],
        },
      },
      {
        name: 'classify_delay_reason',
        description: 'Classifies the exact operational delay reason code and delay duration.',
        parameters: {
          type: Type.OBJECT,
          properties: { orderId: { type: Type.STRING } },
          required: ['orderId'],
        },
      },
    ];

    const systemInstruction =
      'You are Tomato Live Order Support AI. You MUST call the provided tools before answering. ' +
      'NEVER invent, guess, or alter an order status, rider location, or ETA. ' +
      'Always state the exact status returned by get_order_details and cite the real delay reason from classify_delay_reason concisely.';

    const contents: any[] = [
      { role: 'user', parts: [{ text: `Order ID: ${orderId}\nCustomer Question: ${question}` }] },
    ];

    for (let turn = 0; turn < 4; turn++) {
      const response = await this.aiClient!.models.generateContent({
        model: this.geminiModel,
        contents,
        config: {
          systemInstruction,
          tools: [{ functionDeclarations: toolDeclarations }],
        },
      });

      const functionCalls = response.functionCalls;
      if (functionCalls && functionCalls.length > 0) {
        contents.push(response.candidates?.[0]?.content);
        // AFTER
const toolResponses: any[] = [];
        for (const call of functionCalls) {
          const result = await executeTool(call.name!);
          toolResponses.push({
            functionResponse: {
              name: call.name!,
              response: result,
            },
          });
        }
        contents.push({ role: 'user', parts: toolResponses });
        continue;
      }

      if (response.text) {
        return response.text.trim();
      }
    }

    throw new Error('LLM did not produce a final response within tool loop limit');
  }

  private async toolGetOrderDetails(orderId: string) {
    const order = await this.prisma.order.findUniqueOrThrow({
      where: { id: orderId },
      include: { restaurant: true },
    });

    return {
      order_id: order.id,
      status: order.status,
      payment_status: order.paymentStatus,
      total: order.total,
      restaurant_name: order.restaurant.name,
      rider_id: order.riderId,
      surge_multiplier: order.surgeMultiplier,
      batch_group_id: order.batchGroupId,
      placed_at: order.placedAt.toISOString(),
      accepted_at: order.acceptedAt?.toISOString() ?? null,
      ready_at: order.readyAt?.toISOString() ?? null,
      assigned_at: order.assignedAt?.toISOString() ?? null,
      picked_up_at: order.pickedUpAt?.toISOString() ?? null,
      delivered_at: order.deliveredAt?.toISOString() ?? null,
    };
  }

  private async toolGetRiderTelemetry(orderId: string) {
    const order = await this.prisma.order.findUniqueOrThrow({
      where: { id: orderId },
      include: { restaurant: true, rider: true },
    });

    const loc = order.riderId ? await this.locations.getRiderLocation(order.riderId) : null;
    const etaSeconds = estimateEtaSeconds({
      status: order.status,
      restaurantLat: order.restaurant.lat,
      restaurantLng: order.restaurant.lng,
      deliveryLat: order.deliveryLat,
      deliveryLng: order.deliveryLng,
      riderLat: loc?.lat,
      riderLng: loc?.lng,
      riderSpeedKmh: loc?.speedKmh,
      surgeMultiplier: order.surgeMultiplier,
    });

    const distToDropoffKm =
      loc != null
        ? Number(haversineKm(loc.lat, loc.lng, order.deliveryLat, order.deliveryLng).toFixed(2))
        : null;

    return {
      rider_assigned: Boolean(order.riderId),
      rider_id: order.riderId,
      rider_name: order.rider?.name ?? null,
      rider_online: loc?.online ?? false,
      last_ping_age_seconds: loc ? Math.round((Date.now() - loc.updatedAt) / 1000) : null,
      distance_to_customer_km: distToDropoffKm,
      eta_seconds: etaSeconds,
      eta_minutes: etaSeconds != null ? Math.ceil(etaSeconds / 60) : null,
    };
  }

  private async toolGetDispatchHistory(orderId: string) {
    const order = await this.prisma.order.findUniqueOrThrow({
      where: { id: orderId },
      include: {
        restaurant: true,
        offers: { orderBy: { createdAt: 'asc' } },
      },
    });
    const surge = await this.surge.getZoneSurge(order.restaurant.lat, order.restaurant.lng);

    return {
      total_offers: order.offers.length,
      expired_offers: order.offers.filter((o) => o.status === OfferStatus.EXPIRED).length,
      pending_offers: order.offers.filter((o) => o.status === OfferStatus.PENDING).length,
      accepted_offer: order.offers.find((o) => o.status === OfferStatus.ACCEPTED)?.id ?? null,
      zone_surge_multiplier: surge.multiplier,
      nearby_online_riders: surge.onlineSupply,
    };
  }

  private async toolClassifyDelayReason(orderId: string): Promise<DelayClassification> {
    const order = await this.prisma.order.findUniqueOrThrow({
      where: { id: orderId },
      include: { offers: true },
    });

    const nowMs = Date.now();
    const minsSince = (d: Date | null) =>
      d ? Math.max(0, Math.round((nowMs - d.getTime()) / 60000)) : 0;

    if (order.status === OrderStatus.DELIVERED) {
      return {
        code: 'DELIVERED',
        is_delayed: false,
        delay_minutes: 0,
        explanation: 'Order has already been delivered.',
      };
    }

    if (order.status === OrderStatus.CANCELLED) {
      return {
        code: 'CANCELLED',
        is_delayed: false,
        delay_minutes: 0,
        explanation: 'Order was cancelled.',
      };
    }

    if (order.paymentStatus !== PaymentStatus.PAID) {
      const waitMins = minsSince(order.placedAt);
      return {
        code: 'PAYMENT_PENDING',
        is_delayed: waitMins >= 2,
        delay_minutes: waitMins,
        explanation: `Payment status is ${order.paymentStatus}; restaurant cannot accept the order until payment succeeds.`,
      };
    }

    if (order.status === OrderStatus.PLACED) {
      const waitMins = minsSince(order.paidAt || order.placedAt);
      return {
        code: waitMins >= 5 ? 'RESTAURANT_ACCEPTANCE_DELAY' : 'ON_TIME',
        is_delayed: waitMins >= 5,
        delay_minutes: waitMins,
        explanation:
          waitMins >= 5
            ? `Order has been waiting ${waitMins} min for restaurant confirmation.`
            : 'Order is paid and awaiting restaurant acceptance.',
      };
    }

    if (order.status === OrderStatus.ACCEPTED) {
      const prepMins = minsSince(order.acceptedAt);
      return {
        code: prepMins >= 15 ? 'RESTAURANT_PREP_DELAY' : 'ON_TIME',
        is_delayed: prepMins >= 15,
        delay_minutes: prepMins,
        explanation:
          prepMins >= 15
            ? `Restaurant preparation has taken ${prepMins} min so far.`
            : `Restaurant is preparing your order (${prepMins} min elapsed).`,
      };
    }

    if (order.status === OrderStatus.READY && !order.riderId) {
      const readyMins = minsSince(order.readyAt);
      const expiredCount = order.offers.filter((o) => o.status === OfferStatus.EXPIRED).length;
      if (expiredCount > 0) {
        return {
          code: 'RIDER_OFFER_TIMEOUTS',
          is_delayed: true,
          delay_minutes: readyMins,
          explanation: `Order is READY but ${expiredCount} rider offer(s) timed out; dispatch is actively matching the next nearest rider.`,
        };
      }
      return {
        code: readyMins >= 3 ? 'NO_RIDER_AVAILABLE' : 'ON_TIME',
        is_delayed: readyMins >= 3,
        delay_minutes: readyMins,
        explanation:
          readyMins >= 3
            ? `Order has been READY for ${readyMins} min while waiting for an available nearby rider.`
            : 'Order is READY and dispatch is matching the nearest available rider.',
      };
    }

    // Rider is assigned (READY or PICKED_UP)
    if (order.riderId) {
      const loc = await this.locations.getRiderLocation(order.riderId);
      if (loc && !loc.online) {
        const offlineMins = Math.max(1, Math.round((nowMs - loc.updatedAt) / 60000));
        return {
          code: 'RIDER_OFFLINE_OR_STALLED',
          is_delayed: true,
          delay_minutes: offlineMins,
          explanation: `Assigned rider's GPS signal went offline ${offlineMins} min ago.`,
        };
      }
    }

    const transitMins = minsSince(order.pickedUpAt || order.assignedAt);
    if (order.surgeMultiplier >= 1.3 || transitMins >= 20) {
      return {
        code: 'TRAFFIC_OR_SURGE_DELAY',
        is_delayed: true,
        delay_minutes: Math.max(1, transitMins),
        explanation: `High demand / traffic surge (${order.surgeMultiplier}x) is slowing transit.`,
      };
    }

    return {
      code: 'ON_TIME',
      is_delayed: false,
      delay_minutes: 0,
      explanation: `Order is progressing normally in status ${order.status}.`,
    };
  }

  private composeGroundedAnswer(
    _question: string,
    order: any,
    telemetry: any,
    dispatch: any,
    delay: DelayClassification,
  ): string {
    const parts: string[] = [
      `Your order ${order.order_id} from ${order.restaurant_name} is currently ${order.status} (payment: ${order.payment_status}).`,
    ];

    if (telemetry.rider_assigned) {
      const distStr =
        telemetry.distance_to_customer_km != null
          ? ` (${telemetry.distance_to_customer_km} km from your dropoff)`
          : '';
      parts.push(
        `Rider ${telemetry.rider_name || telemetry.rider_id} is assigned and currently ${telemetry.rider_online ? 'online' : 'offline'}${distStr}.`,
      );
    } else if (order.status === OrderStatus.READY) {
      parts.push(
        `No rider has accepted yet (${dispatch.total_offers} offer(s) sent, ${dispatch.expired_offers} timed out, ${dispatch.nearby_online_riders} online riders nearby).`,
      );
    }

    if (telemetry.eta_minutes != null && order.status !== OrderStatus.DELIVERED) {
      parts.push(`Current estimated delivery time is ~${telemetry.eta_minutes} minute(s) (${telemetry.eta_seconds}s).`);
    }

    parts.push(`Status assessment [${delay.code}]: ${delay.explanation}`);
    return parts.join(' ');
  }

  private extractOrderIdFromText(text: string): string | null {
    const match = text.match(/\b(c[a-z0-9]{20,}|ord_[a-zA-Z0-9_-]+)\b/);
    return match ? match[1] : null;
  }
}