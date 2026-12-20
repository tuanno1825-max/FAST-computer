const express = require('express');
const pool = require('../db');
const {
  getSlotCapacity,
  isSlotMatchingCategory,
  getZoneRecommendationText,
} = require('../utils/shelfRules');
const { logAudit } = require('../utils/audit');

const router = express.Router();

function requireAuth(req, res, next) {
  if (!req.session.user) return res.status(401).json({ error: 'Chưa đăng nhập.' });
  next();
}

// Xem tồn kho hiện tại + lọc theo trạng thái
router.get('/', requireAuth, async (req, res) => {
  try {
    const q = `%${(req.query.q || '').trim()}%`;
    const status = req.query.status || 'all';

    let sql = `
      SELECT p.product_id, p.sku, p.product_name, p.unit, p.stock_qty, p.min_stock,
             p.import_price, p.sale_price, p.shelf_location, c.category_name
      FROM products p
      JOIN categories c ON p.category_id = c.category_id
      WHERE (p.sku ILIKE $1 OR p.product_name ILIKE $1 OR COALESCE(p.shelf_location, '') ILIKE $1)
    `;

    if (status === 'low') {
      sql += ' AND p.stock_qty > 0 AND p.stock_qty <= p.min_stock';
    } else if (status === 'out') {
      sql += ' AND p.stock_qty = 0';
    }

    sql += ' ORDER BY p.stock_qty ASC, p.product_name ASC';
    const result = await pool.query(sql, [q]);
    res.json(result.rows);
  } catch (err) {
    res.status(500).json({ error: 'Lỗi tải dữ liệu tồn kho.' });
  }
});

function requireRole(...roles) {
  return (req, res, next) => {
    if (!req.session.user) return res.status(401).json({ error: 'Chưa đăng nhập.' });
    if (!roles.includes(req.session.user.role)) {
      return res.status(403).json({ error: 'Bạn không có quyền thực hiện thao tác kho này.' });
    }
    next();
  };
}

// Lịch sử biến động Nhập - Xuất - Kiểm kho (Thẻ kho kèm Tồn sau GD)
router.get('/movements', requireAuth, async (req, res) => {
  try {
    const rawQ = (req.query.q || '').trim();
    const params = [];
    let whereSql = '';
    if (rawQ) {
      params.push(`%${rawQ}%`);
      whereSql = 'WHERE sku ILIKE $1 OR product_name ILIKE $1 OR doc_no ILIKE $1';
    }

    const result = await pool.query(`
      SELECT * FROM (
        SELECT 'NHAP' AS move_type, pr.receipt_no AS doc_no, pr.receipt_date AS move_date,
               p.product_id, p.sku, p.product_name, p.stock_qty AS current_stock,
               pd.quantity AS qty_change, u.full_name AS staff_name, pr.notes AS note
        FROM purchase_details pd
        JOIN purchase_receipts pr ON pd.receipt_id = pr.receipt_id
        JOIN products p ON pd.product_id = p.product_id
        JOIN users u ON pr.user_id = u.user_id
        WHERE pr.warehouse_status = 'DaNhapKho'
        UNION ALL
        SELECT 'XUAT' AS move_type, i.invoice_no AS doc_no, i.invoice_date AS move_date,
               p.product_id, p.sku, p.product_name, p.stock_qty AS current_stock,
               -id.quantity AS qty_change, u.full_name AS staff_name, i.notes AS note
        FROM invoice_details id
        JOIN invoices i ON id.invoice_id = i.invoice_id
        JOIN products p ON id.product_id = p.product_id
        JOIN users u ON i.user_id = u.user_id
        WHERE i.payment_status <> 'DaHuy'
          AND NOT (i.payment_status = 'DaDoiTra' AND COALESCE(i.notes, '') NOT LIKE '%Kho xác nhận hàng LỖI%')
        UNION ALL
        SELECT 'KIEMKHO' AS move_type, sa.adjustment_no AS doc_no, sa.adjusted_at AS move_date,
               p.product_id, p.sku, p.product_name, p.stock_qty AS current_stock,
               sa.diff_qty AS qty_change, u.full_name AS staff_name, sa.reason AS note
        FROM stock_adjustments sa
        JOIN products p ON sa.product_id = p.product_id
        JOIN users u ON sa.user_id = u.user_id
      ) AS movements
      ${whereSql}
      ORDER BY move_date DESC
      LIMIT 50
    `, params);

    // Tính "Tồn sau GD" (running balance) ngược từ tồn hiện tại của từng sản phẩm
    const runningByProd = new Map();
    const enriched = result.rows.map((m) => {
      const pid = m.product_id;
      if (!runningByProd.has(pid)) {
        runningByProd.set(pid, Number(m.current_stock));
      }
      const balanceAfter = runningByProd.get(pid);
      runningByProd.set(pid, balanceAfter - Number(m.qty_change));
      return { ...m, balance_after: balanceAfter };
    });

    res.json(enriched);
  } catch (err) {
    res.status(500).json({ error: 'Lỗi tải lịch sử biến động kho.' });
  }
});

// Danh sách phiếu kiểm kho (Stocktake)
router.get('/adjustments', requireRole('Admin', 'ThuKho', 'KeToan'), async (req, res) => {
  try {
    const q = `%${(req.query.q || '').trim()}%`;
    const result = await pool.query(
      `SELECT sa.*, p.sku, p.product_name, p.unit, u.full_name AS staff_name
       FROM stock_adjustments sa
       JOIN products p ON sa.product_id = p.product_id
       JOIN users u ON sa.user_id = u.user_id
       WHERE sa.adjustment_no ILIKE $1 OR p.sku ILIKE $1 OR p.product_name ILIKE $1 OR COALESCE(sa.reason, '') ILIKE $1
       ORDER BY sa.adjusted_at DESC`,
      [q]
    );
    res.json(result.rows);
  } catch (err) {
    res.status(500).json({ error: 'Lỗi tải danh sách phiếu kiểm kho.' });
  }
});

// Lập phiếu kiểm kho / Cân bằng tồn kho (Stocktake - hỗ trợ 1 hoặc nhiều dòng linh kiện)
router.post('/adjust', requireRole('Admin', 'ThuKho', 'KeToan'), async (req, res) => {
  const client = await pool.connect();
  try {
    const rawItems = Array.isArray(req.body?.items)
      ? req.body.items
      : [{ product_id: req.body?.product_id, actual_qty: req.body?.actual_qty }];
    const reasonText = (req.body?.reason || 'Kiểm kê định kỳ').trim() || 'Kiểm kê định kỳ';

    if (rawItems.length === 0) {
      return res.status(400).json({ error: 'Vui lòng thêm ít nhất 1 linh kiện để kiểm kê.' });
    }

    const seenProdIds = new Set();
    const items = [];
    for (const item of rawItems) {
      const pid = Number(item?.product_id);
      const actual = Number(item?.actual_qty);
      if (!pid || !Number.isInteger(actual) || actual < 0) {
        return res.status(400).json({ error: 'Số lượng kiểm đếm thực tế phải là số nguyên >= 0.' });
      }
      if (seenProdIds.has(pid)) {
        return res.status(400).json({ error: 'Có linh kiện bị chọn trùng dòng trong cùng phiếu kiểm kho.' });
      }
      seenProdIds.add(pid);
      items.push({ product_id: pid, actual_qty: actual });
    }

    await client.query('BEGIN');
    const ts = Date.now().toString().slice(-8);
    const created = [];

    for (let idx = 0; idx < items.length; idx++) {
      const { product_id, actual_qty: actual } = items[idx];
      const prodRes = await client.query(
        'SELECT product_id, product_name, stock_qty FROM products WHERE product_id = $1 FOR UPDATE',
        [product_id]
      );
      if (prodRes.rows.length === 0) {
        await client.query('ROLLBACK');
        return res.status(404).json({ error: 'Không tìm thấy sản phẩm trong phiếu kiểm kho.' });
      }

      const prod = prodRes.rows[0];
      const systemQty = Number(prod.stock_qty);
      const diffQty = actual - systemQty;
      const adjNo = items.length === 1 ? `KK-${ts}` : `KK-${ts}-${idx + 1}`;

      const adjRes = await client.query(
        `INSERT INTO stock_adjustments (adjustment_no, product_id, user_id, system_qty, actual_qty, diff_qty, reason)
         VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
        [adjNo, prod.product_id, req.session.user.user_id, systemQty, actual, diffQty, reasonText]
      );
      await client.query('UPDATE products SET stock_qty = $1 WHERE product_id = $2', [actual, prod.product_id]);
      created.push(adjRes.rows[0]);
    }

    await client.query('COMMIT');
    for (const a of created) {
      logAudit(req, {
        module: 'Kho',
        action: 'STOCKTAKE',
        target_ref: a.adjustment_no,
        details: `Kiểm kê product_id=${a.product_id}: sổ ${a.system_qty} → thực tế ${a.actual_qty} (lệch ${a.diff_qty >= 0 ? '+' : ''}${a.diff_qty})`,
      });
    }
    res.status(201).json({
      message: `Đã lập ${created.length} phiếu kiểm kho và cập nhật Thẻ kho thành công!`,
      adjustments: created,
    });
  } catch (err) {
    await client.query('ROLLBACK');
    res.status(500).json({ error: 'Lỗi lập phiếu kiểm kho.' });
  } finally {
    client.release();
  }
});

// Danh sách tồn kho phân bổ theo từng ô kệ (product_shelf_stocks)
router.get('/shelf-stocks', requireAuth, async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT pss.stock_id, pss.product_id, pss.shelf_location, pss.qty,
             p.sku, p.product_name, p.unit, p.stock_qty AS total_stock_qty,
             p.min_stock, p.import_price, p.sale_price, c.category_name,
             (
               SELECT COUNT(*)::INT FROM warranty_serials ws
               WHERE ws.product_id = pss.product_id
                 AND ws.status = 'TrongKho'
                 AND COALESCE(NULLIF(TRIM(ws.shelf_location), ''), TRIM(p.shelf_location)) = TRIM(pss.shelf_location)
             ) AS serial_count
      FROM product_shelf_stocks pss
      JOIN products p ON pss.product_id = p.product_id
      JOIN categories c ON p.category_id = c.category_id
      WHERE pss.qty > 0
      ORDER BY pss.shelf_location ASC, p.sku ASC
    `);
    res.json(result.rows);
  } catch (err) {
    res.status(500).json({ error: 'Lỗi tải phân bổ tồn kho theo ô kệ.' });
  }
});

// Danh sách mã Serial (TrongKho) đang nằm ở 1 ô kệ cụ thể của 1 sản phẩm
router.get('/serials-on-shelf', requireAuth, async (req, res) => {
  try {
    const productId = Number(req.query.product_id);
    const shelfLocation = String(req.query.shelf_location || '').trim();
    if (!productId) {
      return res.status(400).json({ error: 'Thiếu product_id.' });
    }
    const result = await pool.query(
      `SELECT ws.serial_id, ws.serial_number,
              COALESCE(NULLIF(TRIM(ws.shelf_location), ''), TRIM(p.shelf_location)) AS shelf_location
       FROM warranty_serials ws
       JOIN products p ON ws.product_id = p.product_id
       WHERE ws.product_id = $1
         AND ws.status = 'TrongKho'
         AND ($2 = '' OR COALESCE(NULLIF(TRIM(ws.shelf_location), ''), TRIM(p.shelf_location)) = $2)
       ORDER BY ws.serial_number ASC`,
      [productId, shelfLocation]
    );
    res.json(result.rows);
  } catch (err) {
    res.status(500).json({ error: 'Lỗi tải danh sách Serial trên ô kệ.' });
  }
});

// Chuyển vị trí kệ kho theo số lượng lẻ + bắt buộc chọn mã Serial nếu có (Move Shelf)
router.put('/move-shelf', requireRole('Admin', 'ThuKho'), async (req, res) => {
  const client = await pool.connect();
  try {
    const productId = Number(req.body.product_id);
    const cleanTo = String(req.body.to_shelf || req.body.shelf_location || '').trim();
    const forceZone = Boolean(req.body.force_zone);
    const rawSerialIds = Array.isArray(req.body.serial_ids)
      ? req.body.serial_ids.map((x) => Number(x)).filter((x) => Number.isInteger(x) && x > 0)
      : [];

    if (!productId || !cleanTo) {
      return res.status(400).json({ error: 'Vui lòng chọn sản phẩm và vị trí kệ đích.' });
    }

    await client.query('BEGIN');

    const prodRes = await client.query(
      `SELECT p.product_id, p.sku, p.product_name, p.stock_qty, p.shelf_location, c.category_name
       FROM products p
       JOIN categories c ON p.category_id = c.category_id
       WHERE p.product_id = $1 FOR UPDATE`,
      [productId]
    );
    if (prodRes.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Không tìm thấy sản phẩm.' });
    }
    const prod = prodRes.rows[0];

    // Xác định ô nguồn
    let cleanFrom = String(req.body.from_shelf || '').trim();
    if (!cleanFrom) {
      const firstRow = await client.query(
        'SELECT shelf_location FROM product_shelf_stocks WHERE product_id = $1 AND qty > 0 ORDER BY qty DESC LIMIT 1',
        [productId]
      );
      cleanFrom = firstRow.rows[0]?.shelf_location || String(prod.shelf_location || '').trim();
    }
    if (!cleanFrom) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Sản phẩm chưa có ô kệ nguồn hợp lệ.' });
    }
    if (cleanFrom === cleanTo) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Ô kệ đích phải khác ô kệ nguồn.' });
    }

    const fromRes = await client.query(
      'SELECT stock_id, qty FROM product_shelf_stocks WHERE product_id = $1 AND shelf_location = $2 FOR UPDATE',
      [productId, cleanFrom]
    );
    const fromQty = Number(fromRes.rows[0]?.qty || 0);
    if (fromQty <= 0) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: `Ô nguồn "${cleanFrom}" hiện không có tồn kho của "${prod.sku}".` });
    }

    const moveQty = req.body.qty !== undefined && req.body.qty !== '' ? Number(req.body.qty) : fromQty;
    if (!Number.isInteger(moveQty) || moveQty <= 0 || moveQty > fromQty) {
      await client.query('ROLLBACK');
      return res.status(400).json({
        error: `Số lượng chuyển không hợp lệ (phải là số nguyên từ 1 đến ${fromQty}).`,
      });
    }

    // Kiểm tra sức chứa ô đích (dựa trên tổng thực tế trong product_shelf_stocks)
    const cap = getSlotCapacity(cleanTo);
    const occRes = await client.query(
      'SELECT COALESCE(SUM(qty), 0)::INT AS used_qty FROM product_shelf_stocks WHERE shelf_location = $1',
      [cleanTo]
    );
    const usedQty = Number(occRes.rows[0].used_qty || 0);
    const nextTotal = usedQty + moveQty;
    if (nextTotal > cap) {
      const remain = Math.max(0, cap - usedQty);
      await client.query('ROLLBACK');
      return res.status(400).json({
        error: `Ô "${cleanTo}" không đủ chỗ chứa! Tối đa ${cap} SP, đang chứa ${usedQty} SP (chỉ còn trống ${remain} chỗ), không thể chuyển thêm ${moveQty} SP "${prod.sku}".`,
      });
    }

    // Kiểm tra cảnh báo mềm phân khu
    if (!forceZone && !isSlotMatchingCategory(cleanTo, prod.category_name)) {
      const recZone = getZoneRecommendationText(prod.category_name);
      await client.query('ROLLBACK');
      return res.status(409).json({
        requireConfirm: true,
        warning: `Lưu ý phân khu: "${prod.product_name}" thuộc nhóm "${prod.category_name}" nên khuyến nghị xếp tại "${recZone}". Bạn vẫn muốn chuyển ${moveQty} SP vào "${cleanTo}"?`,
      });
    }

    // Kiểm tra bắt buộc chọn đúng mã Serial nếu sản phẩm đang có S/N ở ô nguồn
    const availSnRes = await client.query(
      `SELECT ws.serial_id, ws.serial_number
       FROM warranty_serials ws
       WHERE ws.product_id = $1
         AND ws.status = 'TrongKho'
         AND COALESCE(NULLIF(TRIM(ws.shelf_location), ''), $2) = $3`,
      [productId, String(prod.shelf_location || '').trim(), cleanFrom]
    );
    let movedSerialLabels = [];
    if (availSnRes.rows.length > 0) {
      const requiredSnCount = Math.min(moveQty, availSnRes.rows.length);
      const uniqueSelected = [...new Set(rawSerialIds)];
      if (uniqueSelected.length !== requiredSnCount) {
        await client.query('ROLLBACK');
        return res.status(400).json({
          error: `Sản phẩm "${prod.sku}" có quản lý Serial tại "${cleanFrom}". Vui lòng chọn đúng ${requiredSnCount} mã Serial cần chuyển!`,
        });
      }
      const availMap = new Map(availSnRes.rows.map((r) => [Number(r.serial_id), r.serial_number]));
      for (const sid of uniqueSelected) {
        if (!availMap.has(sid)) {
          await client.query('ROLLBACK');
          return res.status(400).json({ error: 'Có mã Serial không hợp lệ hoặc không nằm ở ô nguồn.' });
        }
        movedSerialLabels.push(availMap.get(sid));
      }
      await client.query(
        'UPDATE warranty_serials SET shelf_location = $1 WHERE serial_id = ANY($2::int[])',
        [cleanTo, uniqueSelected]
      );
    }

    // Cập nhật trừ ô nguồn, cộng ô đích
    if (fromQty === moveQty) {
      await client.query('DELETE FROM product_shelf_stocks WHERE stock_id = $1', [fromRes.rows[0].stock_id]);
    } else {
      await client.query('UPDATE product_shelf_stocks SET qty = qty - $1, updated_at = CURRENT_TIMESTAMP WHERE stock_id = $2', [
        moveQty,
        fromRes.rows[0].stock_id,
      ]);
    }
    await client.query(
      `INSERT INTO product_shelf_stocks (product_id, shelf_location, qty, updated_at)
       VALUES ($1, $2, $3, CURRENT_TIMESTAMP)
       ON CONFLICT (product_id, shelf_location)
       DO UPDATE SET qty = product_shelf_stocks.qty + EXCLUDED.qty, updated_at = CURRENT_TIMESTAMP`,
      [productId, cleanTo, moveQty]
    );

    // Đồng bộ shelf_location chính trên bảng products theo ô có SL lớn nhất
    const primaryRes = await client.query(
      'SELECT shelf_location FROM product_shelf_stocks WHERE product_id = $1 AND qty > 0 ORDER BY qty DESC, updated_at DESC LIMIT 1',
      [productId]
    );
    const primaryShelf = primaryRes.rows[0]?.shelf_location || cleanTo;
    await client.query('UPDATE products SET shelf_location = $1 WHERE product_id = $2', [primaryShelf, productId]);

    await client.query('COMMIT');

    const snNote = movedSerialLabels.length ? ` | S/N: ${movedSerialLabels.join(', ')}` : '';
    logAudit(req, {
      module: 'Kho',
      action: 'MOVE_SHELF',
      target_ref: prod.sku,
      details: `Chuyển ${moveQty} SP từ "${cleanFrom}" → "${cleanTo}" (ô đích ${nextTotal}/${cap})${snNote}`,
    });
    res.json({
      product_id: prod.product_id,
      sku: prod.sku,
      product_name: prod.product_name,
      from_shelf: cleanFrom,
      to_shelf: cleanTo,
      moved_qty: moveQty,
      moved_serials: movedSerialLabels,
      capacity_used: nextTotal,
      capacity_max: cap,
    });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('Move shelf error:', err);
    res.status(500).json({ error: 'Lỗi chuyển vị trí kệ.' });
  } finally {
    client.release();
  }
});

module.exports = router;
