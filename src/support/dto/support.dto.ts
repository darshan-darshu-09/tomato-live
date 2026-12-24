import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsOptional, IsString, MinLength } from 'class-validator';

export class SupportAskDto {
  @ApiPropertyOptional({ example: 'ord_123' })
  @IsOptional()
  @IsString()
  order_id?: string;

  @ApiPropertyOptional({ example: 'ord_123' })
  @IsOptional()
  @IsString()
  orderId?: string;

  @ApiProperty({ example: 'Where is my order and why is it late?' })
  @IsString()
  @MinLength(2)
  question: string;
}