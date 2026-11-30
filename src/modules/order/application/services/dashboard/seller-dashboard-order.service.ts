// Điều phối các phép đọc dashboard và kiểm tra kỳ doanh thu dùng cho Forecast.
// Phép tính chỉ số và ánh xạ dữ liệu database nằm sau cổng repository.

import { BadRequestException, Inject, Injectable } from '@nestjs/common';
import {
    SELLER_DASHBOARD_ORDER_REPOSITORY,
    type SellerDashboardDateRange,
    type SellerDashboardOrderRepositoryPort,
    type SellerDashboardVariantSalesQuery,
    type SellerRevenueDateRange,
    type SellerRevenueSeries,
} from '@/modules/order/application/contracts/dashboard/seller-dashboard-order.repository';
import type { SellerDashboardOrderSnapshot } from '@/modules/order/application/types/order/seller-dashboard-order.type';

const MAX_REVENUE_HISTORY_DAYS = 180;
const DAY_IN_MS = 86_400_000;
const VIETNAM_DAY_FORMAT = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Ho_Chi_Minh',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
});

// Chỉ nhận shop đã được xác định tại biên gọi và giữ contract đang dùng của dashboard.
@Injectable()
export class SellerDashboardOrderService {
    // Dùng cổng đọc để service không biết chi tiết truy vấn hoặc cách lưu dữ liệu.
    constructor(
        @Inject(SELLER_DASHBOARD_ORDER_REPOSITORY)
        private readonly dashboard: SellerDashboardOrderRepositoryPort,
    ) {}

    // Trả snapshot theo đúng khoảng hiện tại và kỳ trước do Seller Service xác định.
    getSnapshot(
        shopId: string,
        currentRange: SellerDashboardDateRange,
        previousRange: SellerDashboardDateRange,
    ): Promise<SellerDashboardOrderSnapshot> {
        return this.dashboard.getSnapshot(shopId, currentRange, previousRange);
    }

    // Thống kê biến thể giữ quy tắc ngày hoàn tất và tập trạng thái trả hàng riêng.
    getVariantSales(input: SellerDashboardVariantSalesQuery) {
        return this.dashboard.getVariantSales(input);
    }

    // Giới hạn độ dài trước khi gọi database để mọi lần đọc cho Forecast đều có cận tải.
    // Chỉ dùng mốc UTC giả định để đếm số ngày lịch, không truyền các instant này vào truy vấn.
    // Repository tự đổi biên theo giờ Việt Nam để không đưa ngày đang mở vào dữ liệu huấn luyện.
    async getRevenueSeries(
        shopId: string,
        range: SellerRevenueDateRange,
    ): Promise<SellerRevenueSeries> {
        const fromDay = parseCalendarDay(range.fromDate);
        const toDay = parseCalendarDay(range.toDate);
        const days = (toDay - fromDay) / DAY_IN_MS;

        // Khoảng rỗng, đảo chiều hoặc không đọc được không phải là lịch sử không có giao dịch.
        if (
            !Number.isInteger(days) ||
            days < 1 ||
            days > MAX_REVENUE_HISTORY_DAYS
        ) {
            throw new BadRequestException(
                `Khoảng doanh thu phải có từ 1 đến ${MAX_REVENUE_HISTORY_DAYS} ngày.`,
            );
        }

        // Biên kết thúc loại trừ nên được phép là hôm nay, nhưng không được sang ngày mai.
        const vietnamToday = VIETNAM_DAY_FORMAT.format(new Date());
        if (range.toDate > vietnamToday) {
            throw new BadRequestException(
                'Chỉ được đọc doanh thu của các ngày đã kết thúc tại Việt Nam.',
            );
        }

        return this.dashboard.getRevenueSeries(shopId, range);
    }
}

// Đối chiếu ngược để caller nội bộ không thể dùng ngày được JavaScript tự cuộn như 30/02.
function parseCalendarDay(date: string): number {
    const ordinal = Date.parse(`${date}T00:00:00Z`);
    if (
        !Number.isFinite(ordinal) ||
        new Date(ordinal).toISOString().slice(0, 10) !== date
    ) {
        throw new BadRequestException(
            'Ngày doanh thu phải là ngày lịch hợp lệ.',
        );
    }
    return ordinal;
}
