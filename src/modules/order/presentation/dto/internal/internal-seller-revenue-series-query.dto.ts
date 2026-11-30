// DTO nội bộ cho Forecast, giới hạn đầu vào ở shop UUID và hai ngày lịch thay vì instant.

import { IsDateString, IsUUID, Matches } from 'class-validator';

const CALENDAR_DATE = /^(?!0000)\d{4}-\d{2}-\d{2}$/u;

// Regex loại timezone/giờ; kiểm tra ISO nghiêm ngặt loại ngày không tồn tại như 30/02.
export class InternalSellerRevenueSeriesQueryDto {
    @IsUUID()
    shopId!: string;

    @Matches(CALENDAR_DATE)
    @IsDateString({ strict: true })
    fromDate!: string;

    @Matches(CALENDAR_DATE)
    @IsDateString({ strict: true })
    toDate!: string;
}
