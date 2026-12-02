// Read model dashboard của Order Service, chịu trách nhiệm duy nhất cho số liệu order theo shop.
// Service này không nhận owner tùy ý từ browser; chỉ được gọi qua internal token và shop scope đã xác định.

import { BadRequestException, Inject, Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Order } from '@/database/order/entities/order.entity';
import { OrderItem } from '@/database/order/entities/order-item.entity';
import { OrderReturnRequest } from '@/database/returns/entities/order-return-request.entity';
import {
    ACTIVE_ORDER_RETURN_STATUSES,
    OrderReturnStatus,
} from '@/database/returns/enums/order-return-status.enum';
import { OrderStatus } from '@/database/order/enums/order-status.enum';
import { OrderFulfillmentStatus } from '@/database/order/enums/order-fulfillment-status.enum';
import type {
    SellerDashboardDateRange,
    SellerDashboardOrderSnapshot,
    SellerDashboardOrderStatusCounts,
    SellerDashboardOrderSummary,
    SellerDashboardRevenuePoint,
    SellerDashboardTopProduct,
} from '@/modules/order/application/types/order/seller-dashboard-order.type';

import {
    SELLER_DASHBOARD_ORDER_READS,
    SELLER_VISIBLE_SANDBOX_PAYMENT_STATUSES,
    type SellerDashboardOrderReadsPort,
} from '@/modules/order/application/services/dashboard/seller-dashboard-order-reads.port';

// Chỉ loại item đã thực sự đi vào quy trình hoàn; request bị từ chối hoặc customer tự hủy vẫn là sale hợp lệ.
const RETURN_STATUSES_EXCLUDED_FROM_SALES = [
    OrderReturnStatus.AWAITING_SHIPMENT,
    OrderReturnStatus.IN_TRANSIT,
    OrderReturnStatus.SHIPMENT_FAILED,
    OrderReturnStatus.RECEIVED,
    OrderReturnStatus.INSPECTION_FAILED,
    OrderReturnStatus.REFUND_PENDING,
];

// Điều phối các nguồn đọc đơn; kế hoạch truy vấn danh sách nằm ở repository.
@Injectable()
export class SellerDashboardOrderService {
    constructor(
        @InjectRepository(Order)
        private readonly orderRepository: Repository<Order>,
        @InjectRepository(OrderItem)
        private readonly orderItemRepository: Repository<OrderItem>,
        @InjectRepository(OrderReturnRequest)
        private readonly returnRepository: Repository<OrderReturnRequest>,
        @Inject(SELLER_DASHBOARD_ORDER_READS)
        private readonly orderReads: SellerDashboardOrderReadsPort,
    ) {}

    // Tổng hợp số lượng bán theo từng biến thể để Agent đánh giá tốc độ bán trong đúng shop và kỳ yêu cầu.
    // Đơn Pay2S Sandbox đã xác minh được tính như sale bình thường; chỉ item trong quy trình hoàn mới bị loại khỏi tổng.
    // Kết quả chỉ trả các biến thể có giao dịch, nên caller chỉ được gán số 0 sau khi request aggregate thành công.
    async getVariantSales(input: {
        shopId: string;
        variantIds: string[];
        from: Date;
        to: Date;
    }): Promise<Array<{ variantId: string; quantitySold: number }>> {
        if (input.variantIds.length === 0) return [];
        if (input.from >= input.to) {
            throw new BadRequestException(
                'Khoảng thời gian thống kê không hợp lệ.',
            );
        }

        const rows = await this.orderItemRepository
            .createQueryBuilder('item')
            .innerJoin(Order, 'ord', 'ord.id = item.order_id')
            .select('item.variant_id', 'variantId')
            .addSelect('COALESCE(SUM(item.quantity), 0)', 'quantitySold')
            .where('item.seller_shop_id = :shopId', { shopId: input.shopId })
            .andWhere('item.variant_id IN (:...variantIds)', {
                variantIds: input.variantIds,
            })
            .andWhere('ord.status = :confirmedStatus', {
                confirmedStatus: OrderStatus.CONFIRMED,
            })
            .andWhere('ord.fulfillment_status = :completedStatus', {
                completedStatus: OrderFulfillmentStatus.COMPLETED,
            })
            .andWhere(
                `NOT EXISTS (
                    SELECT 1 FROM order_return_requests return_request
                    WHERE return_request.order_id = ord.id
                      AND return_request.status IN (:...returnStatusesExcludedFromSales)
                      AND return_request.item_ids @> jsonb_build_array(item.id::text)
                )`,
            )
            .andWhere('ord.completed_at >= :from', { from: input.from })
            .andWhere('ord.completed_at < :to', { to: input.to })
            .setParameter(
                'returnStatusesExcludedFromSales',
                ACTIVE_ORDER_RETURN_STATUSES,
            )
            .groupBy('item.variant_id')
            .getRawMany<{ variantId: string; quantitySold: string }>();

        return rows.map((row) => ({
            variantId: row.variantId,
            quantitySold: Number(row.quantitySold),
        }));
    }

    // Tổng hợp một snapshot để Seller Service không phải gọi nhiều endpoint nhỏ.
    // Doanh thu dùng line_total của item thuộc shop; Sandbox đã PAID theo cùng điều kiện xác nhận, hoàn tất và trả hàng.
    async getSnapshot(
        shopId: string,
        currentRange: SellerDashboardDateRange,
        previousRange: SellerDashboardDateRange,
        includeOrderPeriod = false,
    ): Promise<SellerDashboardOrderSnapshot> {
        // Danh sách đơn theo nghiệp vụ dùng truy vấn riêng có giới hạn; latestOrders chỉ là bản xem nhanh chung.
        // Queue và các nhóm trạng thái trả hasMore để không khiến model/UI xem trang bị cắt là toàn bộ kết quả.
        const [
            current,
            previous,
            revenueTrend,
            orderStatusCounts,
            pendingReturns,
            latestOrderPage,
            recentReturnOrderPage,
            actionableOrderPage,
            cancelledOrderPage,
            deliveredOrderPage,
            completedOrderPage,
            topProductsResult,
            periodOrderPage,
        ] = await Promise.all([
            this.getSummary(shopId, currentRange),
            this.getSummary(shopId, previousRange),
            this.getRevenueTrend(shopId, currentRange),
            this.getOrderStatusCounts(shopId),
            this.getPendingReturns(shopId),
            this.orderReads.getLatestOrders(shopId),
            this.orderReads.getLatestOrders(shopId, {
                fulfillmentStatus: OrderFulfillmentStatus.RETURN_REFUND,
                limit: 20,
            }),
            this.orderReads.getLatestOrders(shopId, {
                actionable: true,
                limit: 20,
            }),
            this.orderReads.getLatestOrders(shopId, {
                orderStatus: OrderStatus.CANCELLED,
                limit: 20,
            }),
            // Màn hình “đã giao” là khái niệm seller-facing, nên giữ đơn ở cả bước giao tới khách và bước hoàn tất sau xác nhận.
            this.orderReads.getLatestOrders(shopId, {
                fulfillmentStatuses: [
                    OrderFulfillmentStatus.DELIVERED,
                    OrderFulfillmentStatus.COMPLETED,
                ],
                limit: 20,
            }),
            this.orderReads.getLatestOrders(shopId, {
                fulfillmentStatus: OrderFulfillmentStatus.COMPLETED,
                limit: 20,
            }),
            this.getTopProducts(shopId, currentRange),
            // Chỉ BinGPT yêu cầu mới cần đếm và liệt kê trong kỳ; Dashboard tiếp tục lấy hàng đợi toàn shop.
            includeOrderPeriod
                ? this.orderReads.getLatestOrders(shopId, {
                      range: currentRange,
                  })
                : undefined,
        ]);

        const [rankedProducts, totalCount, hasMore] = topProductsResult;

        return {
            current,
            previous,
            revenueTrend,
            orderStatusCounts,
            pendingReturns,
            latestOrders: latestOrderPage.orders,
            ...(periodOrderPage
                ? {
                      orderPeriod: {
                          totalCount: periodOrderPage.totalCount,
                          latestOrders: periodOrderPage.orders,
                          hasMore: periodOrderPage.hasMore,
                      },
                  }
                : {}),
            recentReturnOrders: recentReturnOrderPage.orders,
            recentReturnOrdersHasMore: recentReturnOrderPage.hasMore,
            actionableOrders: actionableOrderPage.orders,
            actionableOrdersHasMore: actionableOrderPage.hasMore,
            cancelledOrders: cancelledOrderPage.orders,
            cancelledOrdersHasMore: cancelledOrderPage.hasMore,
            deliveredOrders: deliveredOrderPage.orders,
            deliveredOrdersHasMore: deliveredOrderPage.hasMore,
            completedOrders: completedOrderPage.orders,
            completedOrdersHasMore: completedOrderPage.hasMore,
            topProducts: rankedProducts,
            topProductsTotalCount: totalCount,
            topProductsHasMore: hasMore,
        };
    }

    // Chỉ đơn đã hoàn thành mới được ghi nhận doanh thu; đơn đang giao chưa phải kết quả bán cuối cùng.
    private async getSummary(
        shopId: string,
        range: SellerDashboardDateRange,
    ): Promise<SellerDashboardOrderSummary> {
        const row = await this.orderItemRepository
            .createQueryBuilder('item')
            .innerJoin(Order, 'ord', 'ord.id = item.order_id')
            .select('COALESCE(SUM(item.line_total), 0)', 'grossRevenue')
            .addSelect('COUNT(DISTINCT ord.id)', 'orderCount')
            .where('item.seller_shop_id = :shopId', { shopId })
            .andWhere('ord.status = :confirmedStatus', {
                confirmedStatus: OrderStatus.CONFIRMED,
            })
            // Đồng bộ KPI với báo cáo sản phẩm: trạng thái hoàn tất là điều kiện chốt doanh thu.
            .andWhere('ord.fulfillment_status = :completedStatus', {
                completedStatus: OrderFulfillmentStatus.COMPLETED,
            })
            .andWhere(
                `NOT EXISTS (
                    SELECT 1 FROM order_return_requests return_request
                    WHERE return_request.order_id = ord.id
                      AND return_request.status IN (:...returnStatusesExcludedFromSales)
                      AND return_request.item_ids @> jsonb_build_array(item.id::text)
                )`,
            )
            .andWhere('ord.created_at >= :from', { from: range.from })
            .andWhere('ord.created_at < :to', { to: range.to })
            .setParameter(
                'returnStatusesExcludedFromSales',
                RETURN_STATUSES_EXCLUDED_FROM_SALES,
            )
            .getRawOne<{ grossRevenue: string; orderCount: string }>();

        return {
            grossRevenue: Number(row?.grossRevenue ?? 0),
            orderCount: Number(row?.orderCount ?? 0),
        };
    }

    // Chỉ vẽ doanh thu đơn hoàn thành, gồm Sandbox đã PAID; group theo giờ Việt Nam để ngày không lệch do DB lưu UTC.
    private async getRevenueTrend(
        shopId: string,
        range: SellerDashboardDateRange,
    ): Promise<SellerDashboardRevenuePoint[]> {
        const rows = await this.orderItemRepository
            .createQueryBuilder('item')
            .innerJoin(Order, 'ord', 'ord.id = item.order_id')
            .select(
                "TO_CHAR(DATE_TRUNC('day', ord.created_at AT TIME ZONE 'Asia/Ho_Chi_Minh'), 'YYYY-MM-DD')",
                'date',
            )
            .addSelect('COALESCE(SUM(item.line_total), 0)', 'grossRevenue')
            .addSelect('COUNT(DISTINCT ord.id)', 'orderCount')
            .where('item.seller_shop_id = :shopId', { shopId })
            .andWhere('ord.status = :confirmedStatus', {
                confirmedStatus: OrderStatus.CONFIRMED,
            })
            // Dùng cùng điều kiện với KPI để điểm trên biểu đồ luôn cộng ra đúng tổng doanh thu.
            .andWhere('ord.fulfillment_status = :completedStatus', {
                completedStatus: OrderFulfillmentStatus.COMPLETED,
            })
            .andWhere(
                `NOT EXISTS (
                    SELECT 1 FROM order_return_requests return_request
                    WHERE return_request.order_id = ord.id
                      AND return_request.status IN (:...returnStatusesExcludedFromSales)
                      AND return_request.item_ids @> jsonb_build_array(item.id::text)
                )`,
            )
            .andWhere('ord.created_at >= :from', { from: range.from })
            .andWhere('ord.created_at < :to', { to: range.to })
            .setParameter(
                'returnStatusesExcludedFromSales',
                RETURN_STATUSES_EXCLUDED_FROM_SALES,
            )
            .groupBy('date')
            .orderBy('date', 'ASC')
            .getRawMany<{
                date: string;
                grossRevenue: string;
                orderCount: string;
            }>();

        return rows.map((row) => ({
            date: row.date,
            grossRevenue: Number(row.grossRevenue),
            orderCount: Number(row.orderCount),
        }));
    }

    // Đếm trạng thái toàn shop; chỉ đưa Sandbox đã xác nhận thanh toán vào tổng để checkout pending không thành việc seller.
    private async getOrderStatusCounts(
        shopId: string,
    ): Promise<SellerDashboardOrderStatusCounts> {
        const row = await this.orderRepository
            .createQueryBuilder('ord')
            .select('COUNT(DISTINCT ord.id)', 'all')
            .addSelect(
                'COUNT(DISTINCT ord.id) FILTER (WHERE ord.status = :pendingConfirmation)',
                'pendingConfirmation',
            )
            .addSelect(
                'COUNT(DISTINCT ord.id) FILTER (WHERE ord.fulfillment_status = :pendingShipment)',
                'pendingShipment',
            )
            .addSelect(
                'COUNT(DISTINCT ord.id) FILTER (WHERE ord.fulfillment_status = :shipping)',
                'shipping',
            )
            .addSelect(
                'COUNT(DISTINCT ord.id) FILTER (WHERE ord.fulfillment_status = :delivered)',
                'delivered',
            )
            .addSelect(
                'COUNT(DISTINCT ord.id) FILTER (WHERE ord.fulfillment_status = :completed)',
                'completed',
            )
            .addSelect(
                'COUNT(DISTINCT ord.id) FILTER (WHERE ord.fulfillment_status = :cancelled)',
                'cancelled',
            )
            .addSelect(
                'COUNT(DISTINCT ord.id) FILTER (WHERE ord.fulfillment_status = :returnRefund)',
                'returnRefund',
            )
            .where(
                `EXISTS (
                    SELECT 1 FROM order_items seller_item
                    WHERE seller_item.order_id = ord.id
                      AND seller_item.seller_shop_id = :shopId
                )`,
                { shopId },
            )
            // Đơn đã hủy giữ trong lịch sử dù callback còn chờ; sandbox khác cần có attempt đã thu hoặc đang/đã hoàn.
            .andWhere(
                `(
                ord.is_sandbox = false OR ord.status = 'CANCELLED' OR EXISTS (
                    SELECT 1 FROM payment_attempts paid_attempt
                    WHERE paid_attempt.order_id = ord.id
                      AND paid_attempt.status IN (:...sellerVisiblePaymentStatuses)
                )
            )`,
                {
                    sellerVisiblePaymentStatuses:
                        SELLER_VISIBLE_SANDBOX_PAYMENT_STATUSES,
                },
            )
            .setParameters({
                pendingConfirmation: OrderStatus.PENDING,
                pendingShipment: OrderFulfillmentStatus.TO_SHIP,
                shipping: OrderFulfillmentStatus.SHIPPING,
                delivered: OrderFulfillmentStatus.DELIVERED,
                completed: OrderFulfillmentStatus.COMPLETED,
                cancelled: OrderFulfillmentStatus.CANCELLED,
                returnRefund: OrderFulfillmentStatus.RETURN_REFUND,
            })
            .getRawOne<Record<string, string>>();

        return {
            all: Number(row?.all ?? 0),
            pendingConfirmation: Number(row?.pendingConfirmation ?? 0),
            pendingShipment: Number(row?.pendingShipment ?? 0),
            shipping: Number(row?.shipping ?? 0),
            delivered: Number(row?.delivered ?? 0),
            completed: Number(row?.completed ?? 0),
            cancelled: Number(row?.cancelled ?? 0),
            returnRefund: Number(row?.returnRefund ?? 0),
        };
    }

    // Return queue dùng cùng nhóm trạng thái actionable với Seller Order API; return Sandbox đã PAID cũng được xử lý.
    private async getPendingReturns(shopId: string): Promise<number> {
        return this.returnRepository
            .createQueryBuilder('return_request')
            .innerJoin(Order, 'ord', 'ord.id = return_request.order_id')
            .where('return_request.shop_id = :shopId', { shopId })
            .andWhere('return_request.status IN (:...statuses)', {
                statuses: [
                    OrderReturnStatus.REQUESTED,
                    OrderReturnStatus.RECEIVED,
                ],
            })
            .getCount();
    }

    // Lấy tối đa 50 sản phẩm có bán trong kỳ, kể cả Sandbox đã PAID; metric vẫn chỉ tính order hoàn tất trong kỳ.
    private async getTopProducts(
        shopId: string,
        range: SellerDashboardDateRange,
    ): Promise<[SellerDashboardTopProduct[], number, boolean]> {
        const rows = await this.orderItemRepository
            .createQueryBuilder('item')
            .innerJoin(Order, 'ord', 'ord.id = item.order_id')
            .select('item.product_id', 'productId')
            .addSelect('item.product_name', 'name')
            .addSelect('MAX(item.image_url)', 'thumbnailUrl')
            .addSelect('COALESCE(SUM(item.quantity), 0)', 'quantitySold')
            .addSelect('COALESCE(SUM(item.line_total), 0)', 'revenue')
            .addSelect('COUNT(*) OVER()', 'totalCount')
            .where('item.seller_shop_id = :shopId', { shopId })
            .andWhere('ord.status = :confirmedStatus', {
                confirmedStatus: OrderStatus.CONFIRMED,
            })
            // Danh sách sản phẩm có doanh thu chỉ tính đơn đã hoàn tất; đơn đang giao chưa phải kết quả bán cuối cùng.
            .andWhere('ord.fulfillment_status = :completedStatus', {
                completedStatus: OrderFulfillmentStatus.COMPLETED,
            })
            .andWhere(
                `NOT EXISTS (
                    SELECT 1 FROM order_return_requests return_request
                    WHERE return_request.order_id = ord.id
                      AND return_request.status IN (:...returnStatusesExcludedFromSales)
                      AND return_request.item_ids @> jsonb_build_array(item.id::text)
                )`,
            )
            .andWhere('ord.created_at >= :from', { from: range.from })
            .andWhere('ord.created_at < :to', { to: range.to })
            .setParameter(
                'returnStatusesExcludedFromSales',
                RETURN_STATUSES_EXCLUDED_FROM_SALES,
            )
            .groupBy('item.product_id')
            .addGroupBy('item.product_name')
            .orderBy('revenue', 'DESC')
            .limit(51)
            .getRawMany<{
                productId: string;
                name: string;
                thumbnailUrl: string | null;
                quantitySold: string;
                revenue: string;
                totalCount: string;
            }>();

        const items = rows.slice(0, 50).map((row) => ({
            productId: row.productId,
            name: row.name,
            thumbnailUrl: row.thumbnailUrl,
            quantitySold: Number(row.quantitySold),
            revenue: Number(row.revenue),
        }));

        return [items, Number(rows[0]?.totalCount ?? 0), rows.length > 50];
    }
}
