// Cổng đọc Order theo shop cho dashboard và Forecast; không đưa kiểu persistence lên application.

import type { SellerDashboardOrderSnapshot } from '@/modules/order/application/types/order/seller-dashboard-order.type';

export const SELLER_DASHBOARD_ORDER_REPOSITORY = Symbol(
    'SELLER_DASHBOARD_ORDER_REPOSITORY',
);

// Dashboard cũ đọc theo instant và có thể tính đến thời điểm hiện tại trong ngày.
export interface SellerDashboardDateRange {
    from: Date;
    to: Date;
}

export interface SellerDashboardVariantSalesQuery extends SellerDashboardDateRange {
    shopId: string;
    variantIds: string[];
}

// Forecast dùng ngày lịch Việt Nam, với biên bắt đầu bao gồm và biên kết thúc loại trừ.
export interface SellerRevenueDateRange {
    fromDate: string;
    toDate: string;
}

// Chuỗi thưa chỉ có ngày truy vấn được doanh thu; giữ decimal text khi chuyển giữa các service.
export interface SellerRevenueSeries {
    points: Array<{ date: string; grossRevenueVnd: string }>;
}

// Mọi dữ liệu trả về đã được scope theo shop do caller có quyền xác định.
export interface SellerDashboardOrderRepositoryPort {
    getSnapshot(
        shopId: string,
        currentRange: SellerDashboardDateRange,
        previousRange: SellerDashboardDateRange,
    ): Promise<SellerDashboardOrderSnapshot>;
    getVariantSales(
        input: SellerDashboardVariantSalesQuery,
    ): Promise<Array<{ variantId: string; quantitySold: number }>>;
    getRevenueSeries(
        shopId: string,
        range: SellerRevenueDateRange,
    ): Promise<SellerRevenueSeries>;
}
