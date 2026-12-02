// Cổng đọc đơn cho dashboard nội bộ; tham số shop luôn đến từ luồng seller đã xác thực.
import type {
    SellerDashboardLatestOrder,
    SellerDashboardOrderQuery,
} from '@/modules/order/application/types/order/seller-dashboard-order.type';

export const SELLER_DASHBOARD_ORDER_READS = Symbol(
    'SELLER_DASHBOARD_ORDER_READS',
);

// Dùng chung điều kiện hiển thị đơn Sandbox cho đếm trạng thái và lịch sử đơn.
export const SELLER_VISIBLE_SANDBOX_PAYMENT_STATUSES = [
    'PAID',
    'REFUND_PENDING',
    'REFUND_FAILED',
    'REFUNDED',
] as const;

export interface SellerDashboardOrderReadsPort {
    getLatestOrders(
        shopId: string,
        options?: SellerDashboardOrderQuery,
    ): Promise<{
        orders: SellerDashboardLatestOrder[];
        hasMore: boolean;
        totalCount: number;
    }>;
}
