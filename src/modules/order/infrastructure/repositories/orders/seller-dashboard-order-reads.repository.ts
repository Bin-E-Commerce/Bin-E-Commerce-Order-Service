// Repository đọc danh sách đơn dashboard theo shop, giữ điều kiện trạng thái và dữ liệu đơn trong cùng truy vấn.
import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Order } from '@/database/order/entities/order.entity';
import { OrderReturnRequest } from '@/database/returns/entities/order-return-request.entity';
import { OrderReturnReason } from '@/database/returns/enums/order-return-reason.enum';
import { OrderStatus } from '@/database/order/enums/order-status.enum';
import { OrderFulfillmentStatus } from '@/database/order/enums/order-fulfillment-status.enum';
import {
    SELLER_VISIBLE_SANDBOX_PAYMENT_STATUSES,
    type SellerDashboardOrderReadsPort,
} from '@/modules/order/application/services/dashboard/seller-dashboard-order-reads.port';
import type {
    SellerDashboardLatestOrder,
    SellerDashboardOrderQuery,
} from '@/modules/order/application/types/order/seller-dashboard-order.type';

// Dùng bản ghi Order và item đã giới hạn seller để phục vụ bản xem nhanh và phép đếm theo kỳ.
@Injectable()
export class SellerDashboardOrderReadsRepository
    implements SellerDashboardOrderReadsPort
{
    constructor(
        @InjectRepository(Order)
        private readonly orderRepository: Repository<Order>,
    ) {}

    // Trả snapshot lịch sử; đơn Sandbox đã hủy vẫn hiện khi callback chờ, còn các đơn khác cần bằng chứng giao dịch đã thu.
    async getLatestOrders(
        shopId: string,
        options: SellerDashboardOrderQuery = {},
    ): Promise<{
        orders: SellerDashboardLatestOrder[];
        hasMore: boolean;
        totalCount: number;
    }> {
        const limit = options.limit ?? 5;
        const query = this.orderRepository
            .createQueryBuilder('ord')
            .innerJoin('ord.items', 'item', 'item.seller_shop_id = :shopId', {
                shopId,
            })
            // Trạng thái hủy giữ bản ghi trong lịch sử; các trạng thái attempt giữ Sandbox đã thu khi quy trình hoàn đổi trạng thái.
            .where(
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
            .select('ord.id', 'id')
            .addSelect('ord.order_number', 'orderNumber')
            .addSelect('ord.status', 'status')
            .addSelect('ord.fulfillment_status', 'fulfillmentStatus')
            .addSelect('COALESCE(SUM(item.line_total), 0)', 'grossAmount')
            .addSelect('COALESCE(SUM(item.quantity), 0)', 'itemCount')
            .addSelect('COUNT(item.id)', 'itemLineCount')
            // Lý do lấy từ yêu cầu hoàn mới nhất trong cùng shop/đơn; scope shop không dựa riêng vào orderId.
            .addSelect(
                (subQuery) =>
                    subQuery
                        .select('return_request.reason')
                        .from(OrderReturnRequest, 'return_request')
                        .where('return_request.order_id = ord.id')
                        .andWhere('return_request.shop_id = :shopId')
                        .orderBy('return_request.requested_at', 'DESC')
                        .limit(1),
                'returnReason',
            )
            // Mô tả có thể rỗng theo schema; giữ null để câu trả lời không tự diễn giải thêm chi tiết.
            .addSelect(
                (subQuery) =>
                    subQuery
                        .select('return_request.description')
                        .from(OrderReturnRequest, 'return_request')
                        .where('return_request.order_id = ord.id')
                        .andWhere('return_request.shop_id = :shopId')
                        .orderBy('return_request.requested_at', 'DESC')
                        .limit(1),
                'returnDescription',
            )
            .addSelect(
                `COALESCE(
                    JSON_AGG(
                        JSON_BUILD_OBJECT(
                            'productId', item.product_id,
                            'name', item.product_name,
                            'thumbnailUrl', item.image_url,
                            'quantity', item.quantity,
                            'lineTotal', item.line_total
                        ) ORDER BY item.id
                    ),
                    '[]'::json
                )`,
                'items',
            )
            .addSelect('ord.created_at', 'createdAt')
            .addSelect('ord.cancel_reason', 'cancelReason')
            .groupBy('ord.id')
            .addGroupBy('ord.order_number')
            .addGroupBy('ord.status')
            .addGroupBy('ord.fulfillment_status')
            .addGroupBy('ord.created_at')
            .orderBy('ord.created_at', 'DESC');

        // Lọc theo thời điểm tạo trước khi giới hạn danh sách; tổng đếm cả đơn chưa hoàn tất và đơn đã hủy.
        if (options.range) {
            query
                .andWhere('ord.created_at >= :from AND ord.created_at < :to', {
                    from: options.range.from,
                    to: options.range.to,
                })
                .addSelect('COUNT(*) OVER()', 'totalCount');
        }

        // Bản đọc chi tiết phải giữ item đang hoàn trả; bộ lọc loại hàng trả chỉ áp dụng phép tính doanh thu.
        if (options.fulfillmentStatus) {
            query.andWhere('ord.fulfillment_status = :fulfillmentStatus', {
                fulfillmentStatus: options.fulfillmentStatus,
            });
        }

        if (options.fulfillmentStatuses?.length) {
            // Người bán thường gọi cả DELIVERED và COMPLETED là “đã giao”; giữ hai trạng thái trong cùng tập đọc nhưng không đổi metric doanh thu.
            query.andWhere(
                'ord.fulfillment_status IN (:...fulfillmentStatuses)',
                { fulfillmentStatuses: options.fulfillmentStatuses },
            );
        }

        if (options.orderStatus) {
            query.andWhere('ord.status = :orderStatus', {
                orderStatus: options.orderStatus,
            });
        }

        if (options.actionable) {
            // Chỉ lấy việc còn cần shop thao tác; đơn đang giao/đã giao không được trộn vào hàng đợi.
            query.andWhere(
                `ord.status != :cancelledOrderStatus
                    AND ord.fulfillment_status != :cancelledFulfillmentStatus
                    AND (ord.status = :pendingStatus OR ord.fulfillment_status IN (:...actionableStatuses))`,
                {
                    pendingStatus: OrderStatus.PENDING,
                    cancelledOrderStatus: OrderStatus.CANCELLED,
                    cancelledFulfillmentStatus:
                        OrderFulfillmentStatus.CANCELLED,
                    actionableStatuses: [
                        OrderFulfillmentStatus.TO_SHIP,
                        OrderFulfillmentStatus.DELIVERY_FAILED,
                        OrderFulfillmentStatus.RETURN_REFUND,
                    ],
                },
            );
            // Ưu tiên sự cố giao/hoàn trước, rồi đến việc shop cần làm; trong từng nhóm xử lý đơn cũ trước.
            query
                .orderBy(
                    `CASE
                        WHEN ord.fulfillment_status IN (:...urgentStatuses) THEN 0
                        WHEN ord.status = :pendingStatus THEN 1
                        ELSE 2
                    END`,
                    'ASC',
                )
                .setParameter('urgentStatuses', [
                    OrderFulfillmentStatus.DELIVERY_FAILED,
                    OrderFulfillmentStatus.RETURN_REFUND,
                ])
                .addOrderBy('ord.created_at', 'ASC');
        }

        const rows = await query.limit(limit + 1).getRawMany<{
            id: string;
            orderNumber: string;
            status: OrderStatus;
            fulfillmentStatus: OrderFulfillmentStatus;
            grossAmount: string;
            itemCount: string;
            itemLineCount: string;
            returnReason: OrderReturnReason | null;
            returnDescription: string | null;
            cancelReason: string | null;
            items: Array<{
                productId: string;
                name: string;
                thumbnailUrl: string | null;
                quantity: number;
                lineTotal: string;
            }>;
            createdAt: Date;
            totalCount?: string;
        }>();

        const hasMore = rows.length > limit;
        const orders = rows.slice(0, limit).map((row) => ({
            id: row.id,
            orderNumber: row.orderNumber,
            status: row.status,
            fulfillmentStatus: row.fulfillmentStatus,
            grossAmount: Number(row.grossAmount),
            itemCount: Number(row.itemCount),
            itemLineCount: Number(row.itemLineCount),
            // Chỉ công khai reason/description trên đơn đang RETURN_REFUND; lịch sử return cũ không rò vào đơn trạng thái khác.
            returnReason:
                row.fulfillmentStatus === OrderFulfillmentStatus.RETURN_REFUND
                    ? row.returnReason
                    : null,
            returnDescription:
                row.fulfillmentStatus === OrderFulfillmentStatus.RETURN_REFUND
                    ? row.returnDescription
                    : null,
            cancelReason:
                row.status === OrderStatus.CANCELLED
                    ? row.cancelReason?.trim() || null
                    : null,
            // Giới hạn ảnh/tên gửi lên dashboard và LLM; tổng số dòng vẫn cho UI biết còn mặt hàng nào bị gọn lại.
            items: row.items.slice(0, 4).map((item) => ({
                ...item,
                lineTotal: Number(item.lineTotal),
            })),
            createdAt: new Date(row.createdAt).toISOString(),
        }));

        return {
            orders,
            hasMore,
            totalCount: Number(rows[0]?.totalCount ?? 0),
        };
    }
}
