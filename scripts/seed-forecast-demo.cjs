// Sinh 180 ngày doanh thu giả lập và có thể nạp đơn hàng vào PostgreSQL demo local.
// Mặc định chỉ in fixture. Ghi vào DB yêu cầu cờ riêng, shop rõ ràng và đúng tên DB demo.

const { createHash } = require('node:crypto');
const { parseArgs } = require('node:util');

const DEMO_DATABASE = 'bin_ecommerce_order_forecast_demo';
const DEMO_SHOP_ID = '8f7bda8a-a953-40b5-8b8f-170001000001';
const DEMO_SEED = 42026;
const DAYS = 180;
const DAY_IN_MS = 86_400_000;
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/iu;
const DATE_KEY = /^(?!0000)\d{4}-\d{2}-\d{2}$/u;
const VIETNAM_DAY = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Ho_Chi_Minh',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
});

// Khóa ngày demo bám theo lịch Việt Nam, không theo timezone của máy chạy script.
function todayInVietnam() {
    return VIETNAM_DAY.format(new Date());
}

// Dùng đầu ngày UTC để đếm ngày lịch và từ chối ngày bị JavaScript tự cuộn.
function dayOrdinal(date) {
    const ordinal = Date.parse(`${date}T00:00:00Z`);
    if (
        !DATE_KEY.test(date) ||
        !Number.isFinite(ordinal) ||
        new Date(ordinal).toISOString().slice(0, 10) !== date
    ) {
        throw new Error('Ngày cắt phải là ngày hợp lệ theo YYYY-MM-DD.');
    }
    return ordinal;
}

// Tạo UUID tất định cho snapshot cố định; chạy lại cùng shop và cutoff sẽ gặp cùng khóa chính.
function fixtureId(key) {
    const hex = createHash('sha256').update(key).digest('hex');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

// Tổng từng ngày giữ nguyên chuỗi giả lập của slide nếu dùng cutoff 2026-11-29.
// LCG và ngày cao điểm cố định giúp tái lập; nhân từ đơn vị 0,01 triệu sang VND nguyên.
// Mỗi ngày có nhiều đơn với tổng khớp tuyệt đối, nguyên đồng để không phụ thuộc số thực khi cộng tiền.
function createFixture(cutoffDate, shopId) {
    const start = dayOrdinal(cutoffDate) - DAYS * DAY_IN_MS;
    const weekdayFactors = [1.42, 0.79, 0.83, 0.94, 0.96, 1.16, 1.55];
    const spikes = new Set([77, 148, 162]);
    const history = [];
    const orders = [];
    const ownerId = `forecast-demo:${shopId}`;
    const fingerprint = `forecast-demo-v1:${shopId}:${cutoffDate}:${DEMO_SEED}`;
    let state = DEMO_SEED;

    for (let day = 0; day < DAYS; day += 1) {
        const calendarDay = new Date(start + day * DAY_IN_MS);
        const date = calendarDay.toISOString().slice(0, 10);
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
        const noise = (state / 4294967296 - 0.5) * 2.4;
        const trend = 3.2 + day * 0.018 + 0.26 * Math.sin((day * Math.PI) / 16);
        const millions =
            trend * weekdayFactors[calendarDay.getUTCDay()] +
            noise +
            (spikes.has(day) ? 1.7 : 0);
        const gross = Math.round(millions * 100) * 10_000;
        const count = 4 + (state % 5);
        const minimum = Math.floor(gross / count);
        const remainder = gross % count;
        history.push({
            date,
            grossRevenueVnd: `${gross}.00`,
            orderCount: count,
        });

        // Chia phần dư cho các đơn đầu để phép cộng lại đúng tổng ngày, kể cả khi chia không hết.
        for (let index = 0; index < count; index += 1) {
            const key = `${fingerprint}:${date}:${index}`;
            const id = fixtureId(`${key}:order`);
            const hour = String(8 + index).padStart(2, '0');
            orders.push({
                id,
                order_number: `FCDEMO-${id.slice(0, 20).replaceAll('-', '')}`,
                item_id: fixtureId(`${key}:item`),
                amount: minimum + Number(index < remainder),
                created_at: `${date}T${hour}:00:00+07:00`,
                completed_at: `${date}T20:00:00+07:00`,
            });
        }
    }

    return { cutoffDate, shopId, ownerId, fingerprint, history, orders };
}

// Chỉ chấp nhận URL loopback với đúng DB dành riêng cho fixture; không đọc .env của ứng dụng.
function requireLocalDemoUrl(value) {
    let url;
    try {
        url = new URL(value);
    } catch {
        throw new Error(
            'Cần FORECAST_DEMO_DATABASE_URL trỏ tới PostgreSQL demo local.',
        );
    }
    if (
        !['postgres:', 'postgresql:'].includes(url.protocol) ||
        !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ||
        url.pathname !== `/${DEMO_DATABASE}` ||
        url.search ||
        url.hash
    ) {
        throw new Error(
            `Chỉ được nạp vào PostgreSQL loopback và database ${DEMO_DATABASE}.`,
        );
    }
    return url.toString();
}

// Nạp hai bảng trong transaction để rollback luôn khi schema hoặc tổng tiền không khớp.
// Giữ advisory lock theo shop, từ chối mọi dữ liệu shop không thuộc chính fixture đang nạp.
// INSERT không cập nhật hàng cũ. Rerun chỉ thành công khi tổng và số đơn cuối cùng vẫn khớp.
async function applyFixture(fixture) {
    const connectionString = requireLocalDemoUrl(
        process.env.FORECAST_DEMO_DATABASE_URL,
    );
    const { Client } = require('pg');
    const client = new Client({
        connectionString,
        connectionTimeoutMillis: 2_000,
    });
    try {
        await client.connect();
        const {
            rows: [identity],
        } = await client.query('SELECT current_database() AS name');
        if (identity?.name !== DEMO_DATABASE)
            throw new Error('Database trả về không đúng tên demo.');
        await client.query('BEGIN');
        try {
            await client.query("SET LOCAL statement_timeout = '10s'");
            await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
                fixture.shopId,
            ]);
            await confirmFixtureShop(client, fixture);
            await insertFixtureOrders(client, fixture);
            await verifyFixtureTotals(client, fixture);
            await client.query('COMMIT');
        } catch (error) {
            await client.query('ROLLBACK').catch(() => undefined);
            throw error;
        }
    } finally {
        await client.end();
    }
}

// Không trộn đơn thật, dữ liệu khác kỳ hoặc dữ liệu phiên bản khác vào shop đang làm demo.
async function confirmFixtureShop(client, fixture) {
    const {
        rows: [row],
    } = await client.query(
        `SELECT EXISTS (
            SELECT 1 FROM order_items item
            JOIN orders ord ON ord.id = item.order_id
            WHERE item.seller_shop_id = $1
              AND (
                  ord.owner_id <> $2 OR ord.request_fingerprint <> $3
                  OR EXISTS (SELECT 1 FROM order_return_requests r WHERE r.order_id = ord.id)
              )
        ) AS occupied`,
        [fixture.shopId, fixture.ownerId, fixture.fingerprint],
    );
    if (row?.occupied)
        throw new Error('Shop có đơn ngoài fixture này. Dùng shop demo trống.');
}

// Ghi snapshot lịch sử với khóa tất định và khoản phí bằng 0; workflow thanh toán không tham gia.
// Ghi các cột bắt buộc của bảng đã migrate; ID sản phẩm và địa chỉ chỉ là dữ liệu giả lập.
// Truyền mảng JSON dưới dạng tham số để dữ liệu CLI không ghép vào câu SQL.
async function insertFixtureOrders(client, fixture) {
    const payload = JSON.stringify(fixture.orders);
    await client.query(
        `INSERT INTO orders (
            id, order_number, owner_id, status, fulfillment_status,
            delivery_confirmation_status, delivery_confirmation_method,
            delivered_at, delivery_confirmed_at, payment_status, payment_method,
            shipping_address_id, shipping_address, subtotal, total_amount,
            idempotency_key, request_fingerprint, created_at, completed_at, updated_at
        )
        SELECT seed.id, seed.order_number, $2, 'CONFIRMED', 'COMPLETED',
            'CONFIRMED', 'CUSTOMER', seed.completed_at, seed.completed_at, 'PAID', 'COD',
            $3::uuid, '{"recipientName":"Forecast Demo"}'::jsonb, seed.amount, seed.amount,
            seed.id::text, $4, seed.created_at, seed.completed_at, seed.completed_at
        FROM jsonb_to_recordset($1::jsonb) AS seed(
            id uuid, order_number text, amount numeric, created_at timestamptz, completed_at timestamptz
        ) ON CONFLICT (id) DO NOTHING`,
        [
            payload,
            fixture.ownerId,
            fixtureId(`${fixture.shopId}:address`),
            fixture.fingerprint,
        ],
    );
    await client.query(
        `INSERT INTO order_items (
            id, order_id, product_id, variant_id, seller_shop_id, sku,
            product_name, variant_name, unit_price, quantity, line_total
        )
        SELECT seed.item_id, seed.id, $3::uuid, $4::uuid, $2::uuid, 'FORECAST-DEMO',
            'Sản phẩm giả lập Forecast', 'Mặc định', seed.amount, 1, seed.amount
        FROM jsonb_to_recordset($1::jsonb) AS seed(item_id uuid, id uuid, amount numeric)
        ON CONFLICT (id) DO NOTHING`,
        [
            payload,
            fixture.shopId,
            fixtureId(`${fixture.shopId}:product`),
            fixtureId(`${fixture.shopId}:variant`),
        ],
    );
}

// Kiểm tra tổng và số đơn theo đúng ngày Việt Nam ngay trong transaction trước khi công bố fixture.
// Dữ liệu fixture sạch không có yêu cầu trả hàng. Hủy transaction nếu phát hiện return hoặc sai tổng.
async function verifyFixtureTotals(client, fixture) {
    const { rows } = await client.query(
        `SELECT TO_CHAR(ord.created_at AT TIME ZONE 'Asia/Ho_Chi_Minh', 'YYYY-MM-DD') AS date,
            CAST(SUM(item.line_total) AS text) AS "grossRevenueVnd",
            COUNT(DISTINCT ord.id)::int AS "orderCount"
        FROM order_items item JOIN orders ord ON ord.id = item.order_id
        WHERE item.seller_shop_id = $1 AND ord.status = 'CONFIRMED' AND ord.fulfillment_status = 'COMPLETED'
            AND ord.owner_id = $2 AND ord.request_fingerprint = $3
        GROUP BY date ORDER BY date`,
        [fixture.shopId, fixture.ownerId, fixture.fingerprint],
    );
    if (rows.length !== fixture.history.length)
        throw new Error('Số ngày trong DB không khớp fixture.');
    for (const [index, expected] of fixture.history.entries()) {
        const row = rows[index];
        if (
            row.date !== expected.date ||
            row.grossRevenueVnd !== expected.grossRevenueVnd ||
            row.orderCount !== expected.orderCount
        ) {
            throw new Error(
                `Đơn hoặc doanh thu ngày ${expected.date} không khớp fixture.`,
            );
        }
    }
}

// In báo cáo hoặc ghi DB khi có yêu cầu rõ ràng; đầu ra JSON có checksum để lưu vào evidence.
async function main() {
    const { values } = parseArgs({
        options: {
            apply: { type: 'boolean' },
            cutoff: { type: 'string' },
            'shop-id': { type: 'string' },
        },
    });
    const cutoffDate = values.cutoff ?? todayInVietnam();
    const shopId = (values['shop-id'] ?? DEMO_SHOP_ID).toLowerCase();
    if (!UUID.test(shopId)) throw new Error('Shop ID phải là UUID.');
    const fixture = createFixture(cutoffDate, shopId);
    if (values.apply) {
        if (!values['shop-id'] || cutoffDate > todayInVietnam()) {
            throw new Error(
                'Ghi fixture cần --shop-id và ngày cắt không muộn hơn hôm nay tại Việt Nam.',
            );
        }
        await applyFixture(fixture);
    }
    const checksum = createHash('sha256')
        .update(JSON.stringify(fixture.history))
        .digest('hex');
    process.stdout.write(
        `${JSON.stringify(
            {
                source: 'synthetic',
                applied: Boolean(values.apply),
                seed: DEMO_SEED,
                shopId,
                cutoffDate,
                fromDate: fixture.history[0].date,
                historyDays: fixture.history.length,
                orderCount: fixture.orders.length,
                checksum,
                history: fixture.history,
            },
            null,
            4,
        )}\n`,
    );
}

// Trả exit code lỗi để shell biết lần sinh/nạp chưa thành công.
main().catch((error) => {
    process.stderr.write(`Seed Forecast: ${error.message}\n`);
    process.exitCode = 1;
});
