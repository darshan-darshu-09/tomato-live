import {
  ConflictException,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Role } from '@prisma/client';
import * as bcrypt from 'bcryptjs';
import { PrismaService } from '../prisma/prisma.service';
import { LoginDto, RegisterDto } from './dto/auth.dto';

@Injectable()
export class AuthService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly jwtService: JwtService,
  ) {}

  async register(dto: RegisterDto) {
    const existing = await this.prisma.user.findUnique({ where: { email: dto.email } });
    if (existing) {
      throw new ConflictException({
        code: 'EMAIL_ALREADY_REGISTERED',
        message: 'A user with this email already exists',
      });
    }

    const passwordHash = await bcrypt.hash(dto.password, 10);

    const created = await this.prisma.$transaction(async (tx) => {
      const user = await tx.user.create({
        data: {
          email: dto.email,
          passwordHash,
          name: dto.name,
          role: dto.role,
        },
      });

      let actorId = user.id;

      if (dto.role === Role.restaurant) {
        const rest = await tx.restaurant.create({
          data: {
            userId: user.id,
            name: dto.name,
            lat: dto.lat ?? 12.9716,
            lng: dto.lng ?? 77.5946,
          },
        });
        actorId = rest.id;
      } else if (dto.role === Role.rider) {
        const rider = await tx.rider.create({
          data: {
            userId: user.id,
            name: dto.name,
            capacity: dto.capacity ?? 2,
          },
        });
        actorId = rider.id;
      }

      return { user, actorId };
    });

    const token = this.signToken({
      sub: created.user.id,
      role: created.user.role,
      actorId: created.actorId,
      email: created.user.email,
    });

    return {
      id: created.actorId,
      user_id: created.user.id,
      role: created.user.role,
      token,
    };
  }

  async login(dto: LoginDto) {
    const user = await this.prisma.user.findUnique({
      where: { email: dto.email },
      include: { restaurant: true, rider: true },
    });

    if (!user || !(await bcrypt.compare(dto.password, user.passwordHash))) {
      throw new UnauthorizedException({
        code: 'INVALID_CREDENTIALS',
        message: 'Invalid email or password',
      });
    }

    const actorId =
      user.role === Role.restaurant
        ? user.restaurant?.id ?? user.id
        : user.role === Role.rider
          ? user.rider?.id ?? user.id
          : user.id;

    const token = this.signToken({
      sub: user.id,
      role: user.role,
      actorId,
      email: user.email,
    });

    return {
      id: actorId,
      user_id: user.id,
      role: user.role,
      token,
    };
  }

  signToken(payload: { sub: string; role: Role; actorId: string; email?: string }): string {
    return this.jwtService.sign(payload);
  }
}