const express = require('express');
const pool = require('../db');
const { getFundBalances, assertSufficientFundBalance } = require('../utils/funds');
const { logAudit } = require('../utils/audit');

const router = express.Router();

function genDocNo(prefix) {
  return `${prefix}-${Date.now().toString().slice(-6)}${Math.floor(10 + Math.random() * 90)}`;
}

function requireRole(...roles) {
  return (req, res, next) => {
    if (!req.session.user) return res.status(401).json({ error: 'Chưa đăng nhập.' });
    if (!roles.includes(req.session.user.role)) {
      return res.status(403).json({ error: 'Bạn không có quyền truy cập chức năng này.' });
    }
    next();
  };
}

// ============================================================================
// 1. SỔ QUỸ THU - CHI & CÔNG NỢ (PAYMENTS)
// ============================================================================
router.get('/payments', requireRole('Admin', 'KeToan'), async (req, res) => {
  try {
    const q = `%${(req.query.q || '').trim()}%`;
    const type = (req.query.type || '').trim();
    const method = (req.query.method || '').trim();
    const from = (req.query.from || '').trim();
    const to = (req.query.to || '').trim();

    const params = [q];
    const where = ['(pm.payment_no ILIKE $1 OR COALESCE(pm.notes, \'\') ILIKE $1 OR u.full_name ILIKE $1)'];

    if (type) {
      params.push(type);
      where.push(`pm.payment_type = $${params.length}`);
    }
    if (method) {
      params.push(method);
      where.push(`pm.payment_method = $${params.length}`);
    }
    if (from) {
      params.push(from);
      where.push(`DATE(pm.payment_date) >= $${params.length}`);
    }
    if (to) {
      params.push(to);
      where.push(`DATE(pm.payment_date) <= $${params.length}`);
    }

    const hasFilter = Boolean((req.query.q || '').trim() || type || method || from || to);
    const rowLimit = hasFilter ? 200 : 50;

    const [rowsRes, periodRes, debtRes, fundBalances] = await Promise.all([
      pool.query(
        `SELECT pm.*, u.full_name AS staff_name, i.invoice_no, pr.receipt_no
         FROM payments pm
         JOIN users u ON pm.user_id = u.user_id
         LEFT JOIN invoices i ON pm.invoice_id = i.invoice_id
         LEFT JOIN purchase_receipts pr ON pm.receipt_id = pr.receipt_id
         WHERE ${where.join(' AND ')}
         ORDER BY pm.payment_date DESC
         LIMIT ${rowLimit}`,
        params
      ),
      pool.query(
        `SELECT
           COALESCE(SUM(CASE WHEN pm.payment_type = 'Thu' THEN pm.amount ELSE 0 END), 0) AS total_thu,
           COALESCE(SUM(CASE WHEN pm.payment_type = 'Chi' THEN pm.amount ELSE 0 END), 0) AS total_chi
         FROM payments pm
         JOIN users u ON pm.user_id = u.user_id
         WHERE ${where.join(' AND ')}
           AND pm.voucher_category <> 'ChuyenQuy'
           AND COALESCE(pm.notes, '') !~* '^(nhận )?chuyển quỹ nội bộ'`,
        params
      ),
      pool.query(`
        SELECT
          (SELECT COALESCE(SUM(debt_amount), 0) FROM customers) AS total_receivable,
          (SELECT COALESCE(SUM(payable_balance), 0) FROM suppliers) AS total_payable
      `),
      getFundBalances(),
    ]);

    res.json({
      payments: rowsRes.rows,
      debtSummary: { ...debtRes.rows[0], ...fundBalances },
      periodSummary: periodRes.rows[0],
    });
  } catch (err) {
    res.status(500).json({ error: 'Lỗi tải sổ quỹ Thu - Chi.' });
  }
});

// Chuyển quỹ nội bộ giữa Tiền mặt (TK 111) và Tiền gửi không kỳ hạn (TK 112)
router.post('/funds/transfer', requireRole('Admin', 'KeToan'), async (req, res) => {
  const client = await pool.connect();
  try {
    const { direction, amount, notes } = req.body;
    const amt = Number(amount);
    if (!['CASH_TO_BANK', 'BANK_TO_CASH'].includes(direction) || isNaN(amt) || amt <= 0) {
      return res.status(400).json({ error: 'Vui lòng chọn chiều chuyển quỹ hợp lệ và số tiền > 0.' });
    }

    const isCashToBank = direction === 'CASH_TO_BANK';
    const srcMethod = isCashToBank ? 'TienMat' : 'ChuyenKhoan';
    const dstMethod = isCashToBank ? 'ChuyenKhoan' : 'TienMat';
    const routeLabel = isCashToBank
      ? 'Tiền mặt (TK 111) → Tiền gửi không kỳ hạn (TK 112)'
      : 'Tiền gửi không kỳ hạn (TK 112) → Tiền mặt (TK 111)';
    const userNote = (notes || '').trim();
    const noteSuffix = userNote ? ` (${userNote})` : '';

    await client.query('BEGIN');
    await assertSufficientFundBalance(client, srcMethod, amt);

    const outNo = genDocNo('PC');
    const inNo = genDocNo('PT');

    await client.query(
      `INSERT INTO payments (payment_no, payment_type, voucher_category, user_id, amount, payment_method, notes)
       VALUES ($1, 'Chi', 'ChuyenQuy', $2, $3, $4, $5)`,
      [outNo, req.session.user.user_id, amt, srcMethod, `Chuyển quỹ nội bộ: ${routeLabel}${noteSuffix}`]
    );
    await client.query(
      `INSERT INTO payments (payment_no, payment_type, voucher_category, user_id, amount, payment_method, notes)
       VALUES ($1, 'Thu', 'ChuyenQuy', $2, $3, $4, $5)`,
      [inNo, req.session.user.user_id, amt, dstMethod, `Nhận chuyển quỹ nội bộ: ${routeLabel}${noteSuffix}`]
    );

    await client.query('COMMIT');
    logAudit(req, {
      module: 'Thu - Chi',
      action: 'TRANSFER_FUND',
      target_ref: `${outNo} / ${inNo}`,
      details: `Chuyển quỹ nội bộ ${amt.toLocaleString('vi-VN')} ₫ (${routeLabel})`,
    });
    res.status(201).json({
      message: `Đã chuyển quỹ ${amt.toLocaleString('vi-VN')} ₫ (${routeLabel}) thành công!`,
      out_no: outNo,
      in_no: inNo,
    });
  } catch (err) {
    await client.query('ROLLBACK');
    if (err.status === 400) return res.status(400).json({ error: err.message });
    res.status(500).json({ error: 'Lỗi thực hiện chuyển quỹ nội bộ.' });
  } finally {
    client.release();
  }
});

router.post('/payments', requireRole('Admin', 'KeToan'), async (req, res) => {
  const client = await pool.connect();
  try {
    const { payment_type, payment_method, notes, voucher_category } = req.body;
    const amt = Number(req.body.amount);
    if (!['Thu', 'Chi'].includes(payment_type) || isNaN(amt) || amt <= 0) {
      return res.status(400).json({ error: 'Loại phiếu phải là Thu/Chi và số tiền > 0.' });
    }
    const method = ['TienMat', 'ChuyenKhoan', 'QuetThe'].includes(payment_method) ? payment_method : 'TienMat';

    const allowedCats = payment_type === 'Thu' ? ['ThuChiKhac', 'GopVon'] : ['ThuChiKhac', 'RutVon'];
    const category = allowedCats.includes(voucher_category) ? voucher_category : 'ThuChiKhac';
    if (category !== 'ThuChiKhac' && req.session.user.role !== 'Admin') {
      return res.status(403).json({ error: 'Chỉ Quản lý (Admin) mới có quyền lập chứng từ Góp vốn / Rút vốn.' });
    }

    await client.query('BEGIN');
    if (payment_type === 'Chi') {
      await assertSufficientFundBalance(client, method, amt);
    }
    if (category === 'RutVon') {
      const bal = await getFundBalances(client, true);
      if (amt > bal.current_capital) {
        await client.query('ROLLBACK');
        return res.status(400).json({
          error: `Số tiền rút vốn (${amt.toLocaleString('vi-VN')} ₫) vượt quá Vốn chủ sở hữu hiện tại (${bal.current_capital.toLocaleString('vi-VN')} ₫).`,
        });
      }
    }

    const prefix = payment_type === 'Thu' ? 'PT-' : 'PC-';
    const payNo = prefix + Date.now().toString().slice(-8);
    const result = await client.query(
      `INSERT INTO payments (payment_no, payment_type, voucher_category, user_id, amount, payment_method, notes)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
      [payNo, payment_type, category, req.session.user.user_id, amt, method, (notes || '').trim()]
    );
    await client.query('COMMIT');
    logAudit(req, {
      module: 'Thu - Chi',
      action: payment_type === 'Thu' ? 'CREATE_RECEIPT' : 'CREATE_PAYMENT',
      target_ref: payNo,
      details: `Lập phiếu ${payment_type} (${category}) số tiền ${amt.toLocaleString('vi-VN')} ₫${notes ? ' — ' + notes.trim() : ''}`,
    });
    res.status(201).json(result.rows[0]);
  } catch (err) {
    await client.query('ROLLBACK');
    if (err.status === 400) return res.status(400).json({ error: err.message });
    res.status(500).json({ error: 'Lỗi lập phiếu Thu / Chi.' });
  } finally {
    client.release();
  }
});

// ============================================================================
// 2. BẢO HÀNH LINH KIỆN THEO SERIAL (WARRANTY & RMA)
// ============================================================================
router.get('/warranty', requireRole('Admin', 'BanHang', 'ThuKho'), async (req, res) => {
  try {
    const q = `%${(req.query.q || '').trim()}%`;
    const status = (req.query.status || '').trim();

    const params = [q];
    const where = [
      `(ws.serial_number ILIKE $1 OR p.sku ILIKE $1 OR p.product_name ILIKE $1 OR COALESCE(i.invoice_no, '') ILIKE $1 OR COALESCE(c.customer_name, '') ILIKE $1 OR COALESCE(c.phone, '') ILIKE $1)`,
    ];
    if (status) {
      params.push(status);
      where.push(`ws.status = $${params.length}`);
    }

    const hasFilter = Boolean((req.query.q || '').trim() || status);
    const rowLimit = hasFilter ? 200 : 50;

    const result = await pool.query(
      `SELECT ws.serial_id, ws.serial_number, ws.status, ws.created_at,
              p.product_id, p.sku, p.product_name, p.warranty_months,
              pr.receipt_no,
              i.invoice_no, i.invoice_date,
              (i.invoice_date + (p.warranty_months || ' months')::INTERVAL) AS warranty_end,
              c.customer_name, c.phone AS customer_phone
       FROM warranty_serials ws
       JOIN products p ON ws.product_id = p.product_id
       LEFT JOIN purchase_receipts pr ON ws.receipt_id = pr.receipt_id
       LEFT JOIN invoices i ON ws.invoice_id = i.invoice_id
       LEFT JOIN customers c ON i.customer_id = c.customer_id
       WHERE ${where.join(' AND ')}
       ORDER BY ws.serial_id DESC
       LIMIT ${rowLimit}`,
      params
    );
    res.json(result.rows);
  } catch (err) {
    res.status(500).json({ error: 'Lỗi tải danh sách bảo hành Serial.' });
  }
});

router.put('/warranty/:id/status', requireRole('Admin', 'BanHang', 'ThuKho'), async (req, res) => {
  const client = await pool.connect();
  try {
    const { status } = req.body;
    if (!['TrongKho', 'DaBan', 'BaoHanh'].includes(status)) {
      return res.status(400).json({ error: 'Trạng thái bảo hành không hợp lệ.' });
    }

    await client.query('BEGIN');
    const wsRes = await client.query('SELECT * FROM warranty_serials WHERE serial_id = $1 FOR UPDATE', [req.params.id]);
    if (wsRes.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Không tìm thấy Serial.' });
    }
    const ws = wsRes.rows[0];

    const isRmaRestock = ws.status === 'BaoHanh' && status === 'TrongKho' && ws.invoice_id === null;
    const isReturnToCustomer = ws.status === 'BaoHanh' && status === 'DaBan' && ws.invoice_id !== null;
    const isReceiveWarranty = ws.status === 'DaBan' && status === 'BaoHanh' && ws.invoice_id !== null;

    if (!isRmaRestock && !isReturnToCustomer && !isReceiveWarranty) {
      await client.query('ROLLBACK');
      return res.status(400).json({
        error: `Không thể chuyển trạng thái Serial từ "${ws.status}" sang "${status}" (${ws.invoice_id === null ? 'hàng kho/trả lỗi' : 'hàng đã bán cho khách'}).`,
      });
    }

    const updated = await client.query(
      'UPDATE warranty_serials SET status = $1 WHERE serial_id = $2 RETURNING *',
      [status, ws.serial_id]
    );

    if (isRmaRestock) {
      const prodRes = await client.query(
        'UPDATE products SET stock_qty = stock_qty + 1 WHERE product_id = $1 RETURNING stock_qty',
        [ws.product_id]
      );
      const newStock = Number(prodRes.rows[0].stock_qty);
      const adjNo = genDocNo('BH');
      await client.query(
        `INSERT INTO stock_adjustments (adjustment_no, product_id, user_id, system_qty, actual_qty, diff_qty, reason)
         VALUES ($1, $2, $3, $4, $5, 1, $6)`,
        [adjNo, ws.product_id, req.session.user.user_id, newStock - 1, newStock, `Nhập lại kho sau bảo hành hãng (S/N: ${ws.serial_number})`]
      );
    }

    await client.query('COMMIT');
    res.json(updated.rows[0]);
  } catch (err) {
    await client.query('ROLLBACK');
    res.status(500).json({ error: 'Lỗi cập nhật trạng thái bảo hành.' });
  } finally {
    client.release();
  }
});

// ============================================================================
// 3. BÁO CÁO THỐNG KÊ KẾ TOÁN (REPORTS)
// ============================================================================
router.get('/reports', requireRole('Admin', 'KeToan'), async (req, res) => {
  try {
    const from = (req.query.from || '').trim();
    const to = (req.query.to || '').trim();

    const invParams = [];
    const recParams = [];
    const invConds = ["i.payment_status NOT IN ('DaHuy', 'DaDoiTra', 'ChoTraHang', 'ChoThanhToan', 'ChoGiaoHang', 'DangGiao')"];
    const recConds = ['1=1'];

    if (from) {
      invParams.push(from);
      invConds.push(`DATE(i.invoice_date) >= $${invParams.length}`);
      recParams.push(from);
      recConds.push(`DATE(pr.receipt_date) >= $${recParams.length}`);
    }
    if (to) {
      invParams.push(to);
      invConds.push(`DATE(i.invoice_date) <= $${invParams.length}`);
      recParams.push(to);
      recConds.push(`DATE(pr.receipt_date) <= $${recParams.length}`);
    }

    const invWhere = invConds.join(' AND ');
    const recWhere = recConds.join(' AND ');

    const [revRes, cogsRes, purRes, stockRes, topRes, debtCustRes, debtSupRes, dailyTrendRes, catRevRes, fundBalances] = await Promise.all([
      pool.query(
        `SELECT COALESCE(SUM(i.subtotal), 0) AS subtotal,
                COALESCE(SUM(i.vat_amount), 0) AS vat_total,
                COALESCE(SUM(i.total_amount), 0) AS revenue,
                COALESCE(SUM(i.paid_amount), 0) AS collected,
                COUNT(*) AS invoice_count
         FROM invoices i WHERE ${invWhere}`,
        invParams
      ),
      pool.query(
        `SELECT COALESCE(SUM(id.quantity * p.import_price), 0) AS cogs
         FROM invoice_details id
         JOIN invoices i ON id.invoice_id = i.invoice_id
         JOIN products p ON id.product_id = p.product_id
         WHERE ${invWhere}`,
        invParams
      ),
      pool.query(
        `SELECT COALESCE(SUM(pr.total_amount), 0) AS purchase_total,
                COALESCE(SUM(pr.paid_amount), 0) AS purchase_paid,
                COUNT(*) AS receipt_count
         FROM purchase_receipts pr WHERE ${recWhere} AND pr.warehouse_status <> 'ChoDuyet'`,
        recParams
      ),
      pool.query(`
        SELECT COALESCE(SUM(stock_qty * import_price), 0) AS inventory_value,
               COALESCE(SUM(stock_qty), 0) AS total_units,
               COUNT(*) AS total_sku,
               COUNT(*) FILTER (WHERE stock_qty > min_stock) AS safe_sku,
               (SELECT COALESCE(SUM(debt_amount), 0) FROM customers) AS total_receivable,
               (SELECT COALESCE(SUM(payable_balance), 0) FROM suppliers) AS total_payable
        FROM products
      `),
      pool.query(
        `SELECT p.sku, p.product_name,
                SUM(id.quantity)::INT AS qty_sold,
                SUM(id.line_total) AS revenue,
                SUM(id.line_total - id.quantity * p.import_price) AS profit
         FROM invoice_details id
         JOIN invoices i ON id.invoice_id = i.invoice_id
         JOIN products p ON id.product_id = p.product_id
         WHERE ${invWhere}
         GROUP BY p.product_id, p.sku, p.product_name
         ORDER BY qty_sold DESC, revenue DESC
         LIMIT 10`,
        invParams
      ),
      pool.query(`
        SELECT customer_id, customer_name, phone, customer_group, credit_limit, debt_amount
        FROM customers WHERE debt_amount > 0 ORDER BY debt_amount DESC
      `),
      pool.query(`
        SELECT supplier_id, supplier_name, phone, tax_code, payable_balance
        FROM suppliers WHERE payable_balance > 0 ORDER BY payable_balance DESC
      `),
      pool.query(
        `SELECT TO_CHAR(DATE(i.invoice_date), 'DD/MM') AS day_label,
                DATE(i.invoice_date) AS day_date,
                COALESCE(SUM(i.total_amount), 0) AS revenue,
                COALESCE(SUM(i.paid_amount), 0) AS collected
         FROM invoices i
         WHERE ${invWhere}
         GROUP BY DATE(i.invoice_date)
         ORDER BY DATE(i.invoice_date) ASC`,
        invParams
      ),
      pool.query(
        `SELECT c.category_name,
                COALESCE(SUM(id.line_total), 0) AS revenue,
                COALESCE(SUM(id.quantity), 0)::INT AS qty
         FROM invoice_details id
         JOIN invoices i ON id.invoice_id = i.invoice_id
         JOIN products p ON id.product_id = p.product_id
         JOIN categories c ON p.category_id = c.category_id
         WHERE ${invWhere}
         GROUP BY c.category_id, c.category_name
         ORDER BY revenue DESC`,
        invParams
      ),
      getFundBalances(),
    ]);

    const rev = revRes.rows[0];
    const cogs = Number(cogsRes.rows[0].cogs || 0);
    const grossProfit = Number(rev.subtotal || 0) - cogs;

    res.json({
      summary: {
        ...rev,
        cogs,
        gross_profit: grossProfit,
        ...purRes.rows[0],
        ...stockRes.rows[0],
        ...fundBalances,
      },
      topProducts: topRes.rows,
      debtCustomers: debtCustRes.rows,
      debtSuppliers: debtSupRes.rows,
      dailyTrend: dailyTrendRes.rows,
      categoryRevenue: catRevRes.rows,
    });
  } catch (err) {
    console.error('Reports error:', err);
    res.status(500).json({ error: 'Lỗi tổng hợp báo cáo thống kê.' });
  }
});

// ============================================================================
// 4. NHẬT KÝ THAO TÁC NGƯỜI DÙNG (AUDIT LOGS - CHỈ ADMIN)
// ============================================================================
router.get('/audit-logs', requireRole('Admin'), async (req, res) => {
  try {
    const q = `%${(req.query.q || '').trim()}%`;
    const mod = (req.query.module || '').trim();
    const limit = Math.min(300, Math.max(20, Number(req.query.limit) || 100));

    const params = [q];
    let sql = `
      SELECT log_id, user_id, username, full_name, role, module, action, target_ref, details, created_at
      FROM audit_logs
      WHERE (username ILIKE $1 OR full_name ILIKE $1 OR COALESCE(target_ref, '') ILIKE $1 OR COALESCE(details, '') ILIKE $1 OR action ILIKE $1)
    `;
    if (mod && mod !== 'all') {
      params.push(mod);
      sql += ` AND module = $${params.length}`;
    }
    params.push(limit);
    sql += ` ORDER BY created_at DESC, log_id DESC LIMIT $${params.length}`;

    const result = await pool.query(sql, params);
    res.json(result.rows);
  } catch (err) {
    console.error('Audit logs error:', err);
    res.status(500).json({ error: 'Lỗi tải nhật ký thao tác.' });
  }
});

module.exports = router;
