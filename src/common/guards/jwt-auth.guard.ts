import {
  CanActivate,
  ExecutionContext,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { IS_PUBLIC_KEY } from '../decorators/public.decorator';

@Injectable()
export class JwtAuthGuard implements CanActivate {
  constructor(
    private readonly jwtService: JwtService,
    private readonly reflector: Reflector,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (isPublic) return true;

    const request = context.switchToHttp().getRequest();
    const token = this.extractToken(request);

    if (!token) {
      throw new UnauthorizedException({
        code: 'MISSING_AUTH_TOKEN',
        message: 'Authorization Bearer token is required',
      });
    }

    try {
      const payload = await this.jwtService.verifyAsync(token);
      request.user = {
        sub: payload.sub,
        role: payload.role,
        actorId: payload.actorId || payload.sub,
        email: payload.email,
      };
      return true;
    } catch {
      throw new UnauthorizedException({
        code: 'INVALID_AUTH_TOKEN',
        message: 'JWT token is invalid or expired',
      });
    }
  }

  private extractToken(request: any): string | null {
    const authHeader: string | undefined = request.headers?.authorization;
    if (authHeader && authHeader.startsWith('Bearer ')) {
      return authHeader.slice(7).trim();
    }
    // Support ?token=<jwt> for browser EventSource SSE connections
    if (typeof request.query?.token === 'string' && request.query.token.length > 0) {
      return request.query.token;
    }
    return null;
  }
}