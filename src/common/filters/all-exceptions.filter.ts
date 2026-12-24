import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import { Request, Response } from 'express';

@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  private readonly logger = new Logger(AllExceptionsFilter.name);

  catch(exception: unknown, host: ArgumentsHost): void {
    const ctx = host.switchToHttp();
    const response = ctx.getResponse<Response>();
    const request = ctx.getRequest<Request>();

    let statusCode = HttpStatus.INTERNAL_SERVER_ERROR;
    let code = 'INTERNAL_SERVER_ERROR';
    let message = 'An unexpected error occurred';
    let details: unknown = null;

    if (exception instanceof HttpException) {
      statusCode = exception.getStatus();
      const res = exception.getResponse();

      if (typeof res === 'string') {
        message = res;
        code = this.statusToCode(statusCode);
      } else if (typeof res === 'object' && res !== null) {
        const obj = res as Record<string, any>;
        code = obj.code || this.statusToCode(statusCode);
        if (Array.isArray(obj.message)) {
          code = 'VALIDATION_ERROR';
          message = 'Input validation failed';
          details = obj.message;
        } else {
          message = obj.message || exception.message;
          details = obj.details ?? null;
        }
      }
    } else if (exception && typeof exception === 'object' && 'code' in exception) {
      const prismaErr = exception as { code: string; meta?: any; message?: string };
      if (prismaErr.code === 'P2002') {
        statusCode = HttpStatus.CONFLICT;
        code = 'UNIQUE_CONSTRAINT_VIOLATION';
        message = 'A conflicting record already exists';
        details = prismaErr.meta ?? null;
      } else if (prismaErr.code === 'P2025') {
        statusCode = HttpStatus.NOT_FOUND;
        code = 'RESOURCE_NOT_FOUND';
        message = 'Requested resource was not found';
      } else {
        this.logger.error(`Unhandled DB error ${prismaErr.code}: ${prismaErr.message}`);
      }
    } else {
      this.logger.error(
        `Unhandled exception on ${request?.method} ${request?.url}`,
        exception instanceof Error ? exception.stack : String(exception),
      );
    }

    response.status(statusCode).json({
      error: {
        code,
        message,
        statusCode,
        details,
        timestamp: new Date().toISOString(),
        path: request?.url ?? '',
      },
    });
  }

  private statusToCode(status: number): string {
    const map: Record<number, string> = {
      400: 'BAD_REQUEST',
      401: 'UNAUTHORIZED',
      403: 'FORBIDDEN',
      404: 'NOT_FOUND',
      409: 'CONFLICT',
      422: 'UNPROCESSABLE_ENTITY',
      429: 'RATE_LIMIT_EXCEEDED',
    };
    return map[status] || 'HTTP_ERROR';
  }
}