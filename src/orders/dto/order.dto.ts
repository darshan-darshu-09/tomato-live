import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { OrderStatus } from '@prisma/client';
import { Type } from 'class-transformer';
import {
  IsArray,
  IsEnum,
  IsNumber,
  IsOptional,
  IsString,
  Max,
  Min,
  ValidateNested,
} from 'class-validator';

export class OrderItemDto {
  @ApiPropertyOptional({ example: 'Butter Chicken' })
  @IsOptional()
  @IsString()
  name?: string;

  @ApiPropertyOptional({ example: 'item_1' })
  @IsOptional()
  @IsString()
  item_id?: string;

  @ApiPropertyOptional({ example: 2 })
  @IsOptional()
  @IsNumber()
  @Min(1)
  quantity?: number;

  @ApiPropertyOptional({ example: 2 })
  @IsOptional()
  @IsNumber()
  @Min(1)
  qty?: number;

  @ApiPropertyOptional({ example: 250 })
  @IsOptional()
  @IsNumber()
  @Min(0)
  price?: number;

  @ApiPropertyOptional({ example: 250 })
  @IsOptional()
  @IsNumber()
  @Min(0)
  unit_price?: number;
}

export class CoordinatesDto {
  @ApiProperty({ example: 12.98 })
  @IsNumber()
  @Min(-90)
  @Max(90)
  lat: number;

  @ApiProperty({ example: 77.6 })
  @IsNumber()
  @Min(-180)
  @Max(180)
  lng: number;

  @ApiPropertyOptional({ example: 'Indiranagar, Bengaluru' })
  @IsOptional()
  @IsString()
  address?: string;
}

export class CreateOrderDto {
  @ApiPropertyOptional({ example: 'rest_123' })
  @IsOptional()
  @IsString()
  restaurant_id?: string;

  @ApiPropertyOptional({ example: 'rest_123' })
  @IsOptional()
  @IsString()
  restaurantId?: string;

  @ApiPropertyOptional({ type: [OrderItemDto] })
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => OrderItemDto)
  items?: OrderItemDto[];

  @ApiPropertyOptional({ example: 450 })
  @IsOptional()
  @IsNumber()
  @Min(0)
  total?: number;

  @ApiPropertyOptional({ type: CoordinatesDto })
  @IsOptional()
  @ValidateNested()
  @Type(() => CoordinatesDto)
  dropoff?: CoordinatesDto;

  @ApiPropertyOptional({ type: CoordinatesDto })
  @IsOptional()
  @ValidateNested()
  @Type(() => CoordinatesDto)
  delivery_location?: CoordinatesDto;

  @ApiPropertyOptional({ example: 12.98 })
  @IsOptional()
  @IsNumber()
  @Min(-90)
  @Max(90)
  delivery_lat?: number;

  @ApiPropertyOptional({ example: 77.6 })
  @IsOptional()
  @IsNumber()
  @Min(-180)
  @Max(180)
  delivery_lng?: number;

  @ApiPropertyOptional({ example: '12th Main, Indiranagar' })
  @IsOptional()
  @IsString()
  delivery_address?: string;
}

export class UpdateOrderStatusDto {
  @ApiProperty({ enum: OrderStatus, example: OrderStatus.ACCEPTED })
  @IsEnum(OrderStatus)
  status: OrderStatus;
}