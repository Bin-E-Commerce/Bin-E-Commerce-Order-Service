// File này cung cấp contract nội bộ của Order cho các service cần xác thực hoặc đọc dữ liệu.
// Route kiểm tra service token trước khi trả snapshot, không được expose qua browser/Gateway.

import {
    Body,
    Controller,
    Get,
    Headers,
    Param,
    ParseUUIDPipe,
    Post,
    Put,
    Query,
    UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { OrderCommandService } from '@/modules/order/application/services/order/order-command.service';
import { OrderReturnService } from '@/modules/order/application/services/returns/order-return.service';
import { UpdateReturnShippingCostDto } from '@/modules/order/presentation/dto/orders/order-return.dto';
import { ReturnShipmentFailedDto } from '@/modules/order/presentation/dto/orders/return-shipment-failed.dto';
import { CancelOrderDto } from '@/modules/order/presentation/dto/orders/cancel-order.dto';
import { InternalSellerDashboardQueryDto } from '@/modules/order/presentation/dto/internal/internal-seller-dashboard-query.dto';
import { InternalSellerRevenueSeriesQueryDto } from '@/modules/order/presentation/dto/internal/internal-seller-revenue-series-query.dto';
import { SellerDashboardOrderService } from '@/modules/order/application/services/dashboard/seller-dashboard-order.service';
import { InternalVariantSalesQueryDto } from '@/modules/order/presentation/dto/internal/internal-variant-sales-query.dto';
import { SyncRefundBankAccountDto } from '@/modules/order/presentation/dto/internal/sync-refund-bank-account.dto';

@Controller({ path: 'internal/orders', version: '1' })
export class InternalOrderController {
    constructor(
        private readonly orderCommandService: OrderCommandService,
        private readonly config: ConfigService,
        private readonly orderReturnService: OrderReturnService,
        private readonly sellerDashboardOrderService: SellerDashboardOrderService,
    ) {}

    // Trả snapshot item của shop sau khi Order Service tự kiểm tra order thuộc shop được truyền qua internal context.
    @Get(':orderId/shipping-context')
    getShippingContext(
        @Param('orderId', new ParseUUIDPipe()) orderId: string,
        @Headers('x-user-id') sellerUserId: string,
        @Headers('x-shop-id') shopId: string,
        @Headers('x-internal-service-token') token: string,
    ) {
        this.assertInternalToken(token);
        return this.orderCommandService.getShippingContext(
            orderId,
            sellerUserId,
            shopId,
        );
    }

    // Shipping Service gọi sau khi Seller hủy vận đơn; Order Service giữ quyền đổi trạng thái và hoàn tồn kho.
    @Post(':orderId/seller-cancel')
    async cancelBySeller(
        @Param('orderId', new ParseUUIDPipe()) orderId: string,
        @Headers('x-user-id') sellerUserId: string,
        @Headers('x-shop-id') shopId: string,
        @Headers('x-internal-service-token') token: string,
        @Body() dto: CancelOrderDto,
    ) {
        this.assertInternalToken(token);
        return this.orderCommandService.cancelBySeller(
            sellerUserId,
            shopId,
            orderId,
            dto,
        );
    }

    // Shipping Service callback mở bước kiểm tra khi kiện hoàn đã về shop.
    @Post(':returnId/return-received')
    markReturnReceived(
        @Param('returnId', new ParseUUIDPipe()) returnId: string,
        @Headers('x-internal-service-token') token: string,
    ) {
        this.assertInternalToken(token);
        return this.orderReturnService.markReceived(returnId);
    }

    // Shipping Service dùng callback này sau khi đã commit reverse shipment local.
    @Post(':returnId/return-in-transit')
    markReturnInTransit(
        @Param('returnId', new ParseUUIDPipe()) returnId: string,
        @Headers('x-internal-service-token') token: string,
    ) {
        this.assertInternalToken(token);
        return this.orderReturnService.markInTransit(returnId);
    }

    // Shipping Service báo callback FAILED/CANCELLED để return request hiện lỗi và seller có thể tạo lại nhãn.
    @Post('returns/:returnId/shipment-failed')
    markReturnShipmentFailed(
        @Param('returnId', new ParseUUIDPipe()) returnId: string,
        @Headers('x-internal-service-token') token: string,
        @Body() dto: ReturnShipmentFailedDto,
    ) {
        this.assertInternalToken(token);
        return this.orderReturnService.markShipmentFailed(returnId, dto.note);
    }

    // Shipping Service báo đã lưu vận đơn retry để state request trở lại chờ bàn giao cho carrier.
    @Post('returns/:returnId/shipment-retry-started')
    markReturnShipmentRetryStarted(
        @Param('returnId', new ParseUUIDPipe()) returnId: string,
        @Headers('x-internal-service-token') token: string,
    ) {
        this.assertInternalToken(token);
        return this.orderReturnService.markShipmentRetryStarted(returnId);
    }

    // Trả snapshot chiều customer -> shop cho Shipping Service tạo reverse shipment.
    @Get('returns/:returnId/shipping-context')
    getReturnShippingContext(
        @Param('returnId', new ParseUUIDPipe()) returnId: string,
        @Headers('x-internal-service-token') token: string,
    ) {
        this.assertInternalToken(token);
        return this.orderReturnService.getShippingContext(returnId);
    }

    // Shipping Service chỉ chốt chi phí thực tế sau khi carrier xác nhận đã nhận kiện.
    @Post('returns/:returnId/return-shipping-cost')
    updateReturnShippingCost(
        @Param('returnId', new ParseUUIDPipe()) returnId: string,
        @Headers('x-internal-service-token') token: string,
        @Body() dto: UpdateReturnShippingCostDto,
    ) {
        this.assertInternalToken(token);
        return this.orderReturnService.updateReturnShippingCost(
            returnId,
            dto.amount,
        );
    }

    // Shipping Service gọi sau khi hủy nhãn carrier có phí vượt giá trị món khách chọn hoàn.
    @Post('returns/:returnId/reject-shipping-limit')
    rejectReturnForShippingCostLimit(
        @Param('returnId', new ParseUUIDPipe()) returnId: string,
        @Headers('x-internal-service-token') token: string,
        @Body() dto: UpdateReturnShippingCostDto,
    ) {
        this.assertInternalToken(token);
        return this.orderReturnService.rejectForReturnShippingCostLimit(
            returnId,
            dto.amount,
        );
    }

    // Chỉ trả acknowledgement để Shipping Service xác nhận customer ownership mà không nhận dữ liệu order dư thừa.
    @Get(':orderId/owner-check')
    async checkOwner(
        @Param('orderId', new ParseUUIDPipe()) orderId: string,
        @Headers('x-user-id') ownerId: string,
        @Headers('x-internal-service-token') token: string,
    ): Promise<{ orderId: string }> {
        this.assertInternalToken(token);
        await this.orderCommandService.assertOwnedOrder(ownerId, orderId);
        return { orderId };
    }

    // Product Service dùng context này để xác minh người mua, item và thời hạn review mà không truy cập database Order.
    @Get('items/:orderItemId/review-context')
    getReviewContext(
        @Param('orderItemId', new ParseUUIDPipe()) orderItemId: string,
        @Headers('x-internal-service-token') token: string,
    ) {
        this.assertInternalToken(token);
        return this.orderCommandService.getReviewContext(orderItemId);
    }

    // Product Service dùng endpoint này để dựng review status cho toàn bộ item sau khi Order Service xác minh owner.
    @Get(':orderId/review-context')
    getOrderReviewContext(
        @Param('orderId', new ParseUUIDPipe()) orderId: string,
        @Headers('x-user-id') ownerId: string,
        @Headers('x-internal-service-token') token: string,
    ) {
        this.assertInternalToken(token);
        return this.orderCommandService.getOrderReviewContexts(
            ownerId,
            orderId,
        );
    }

    // Product Service dùng endpoint này để đồng bộ lượt bán lịch sử theo đúng seller owner và product IDs.
    @Get('sales')
    getSoldQuantities(
        @Query('sellerOwnerId') sellerOwnerId: string,
        @Query('productIds') productIdsParam: string,
        @Headers('x-internal-service-token') token: string,
    ) {
        this.assertInternalToken(token);
        const productIds = [
            ...new Set(
                (productIdsParam ?? '')
                    .split(',')
                    .map((id) => id.trim())
                    .filter(Boolean),
            ),
        ];
        return this.orderCommandService.getSoldQuantities(
            sellerOwnerId,
            productIds,
        );
    }

    // Seller Service gửi tối đa 100 biến thể; shop và kỳ được lọc trong Order Service trước khi trả aggregate.
    @Get('seller-variant-sales')
    getSellerVariantSales(
        @Query('shopId', new ParseUUIDPipe()) shopId: string,
        @Query() query: InternalVariantSalesQueryDto,
        @Headers('x-internal-service-token') token: string,
    ) {
        this.assertInternalToken(token);
        return this.sellerDashboardOrderService.getVariantSales({
            shopId,
            variantIds: query.variantIds,
            from: new Date(query.from),
            to: new Date(query.to),
        });
    }

    // Seller Service dùng snapshot này để ghép dashboard; token nội bộ là lớp bảo vệ duy nhất của route service-to-service.
    @Get('seller-dashboard')
    getSellerDashboard(
        @Query() query: InternalSellerDashboardQueryDto,
        @Headers('x-internal-service-token') token: string,
    ) {
        this.assertInternalToken(token);
        return this.sellerDashboardOrderService.getSnapshot(
            query.shopId,
            { from: new Date(query.from), to: new Date(query.to) },
            {
                from: new Date(query.previousFrom),
                to: new Date(query.previousTo),
            },
        );
    }

    // Xác thực service trước khi đọc riêng chuỗi doanh thu cho shop và ngày đã chốt.
    @Get('seller-revenue-series')
    getSellerRevenueSeries(
        @Query() query: InternalSellerRevenueSeriesQueryDto,
        @Headers('x-internal-service-token') token: string,
    ) {
        this.assertInternalToken(token);
        return this.sellerDashboardOrderService.getRevenueSeries(query.shopId, {
            fromDate: query.fromDate,
            toDate: query.toDate,
        });
    }

    // Auth gọi sau khi customer sửa hồ sơ; chỉ cập nhật refund đang chờ của user sở hữu tài khoản.
    @Put('refund-bank-accounts/:accountId/sync')
    syncRefundBankAccountProfile(
        @Param('accountId', new ParseUUIDPipe()) accountId: string,
        @Headers('x-user-id') ownerId: string,
        @Headers('x-internal-service-token') token: string,
        @Body() dto: SyncRefundBankAccountDto,
    ) {
        this.assertInternalToken(token);
        return this.orderCommandService.syncRefundBankAccountProfile(
            ownerId,
            accountId,
            dto.allowSingleAccountLegacySync,
            dto.previousAccount,
            dto.account,
        );
    }

    // Chặn truy cập trực tiếp từ bên ngoài bằng shared token của service mesh local.
    private assertInternalToken(token: string): void {
        const expected = this.config.get<string>('INTERNAL_SERVICE_TOKEN', '');
        if (!expected || token !== expected)
            throw new UnauthorizedException('Invalid internal service token.');
    }
}
