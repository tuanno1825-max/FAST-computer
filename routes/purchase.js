const express = require('express');
const pool = require('../db');
const { assertSufficientFundBalance } = require('../utils/funds');
const {
  getSlotCapacity,
  isSlotMatchingCategory,
  getZoneRecommendationText,
} = require('../utils/shelfRules');
const { logAudit } = require('../utils/audit');

const router = express.Router();

function genDocNo(prefix) {
  return `${prefix}-${Date.now().toString().slice(-6)}${Math.floor(10 + Math.random() * 90)}`;
}

function parseUniqueSerials(rawSerials, maxQty) {
  const parts = Array.isArray(rawSerials)
    ? rawSerials
    : String(rawSerials || '').split(/[\n,;]+/);
  const nonEmpty = parts.map((s) => String(s || '').trim()).filter(Boolean);
  const cleanSerials = [...new Set(nonEmpty)];
  if (cleanSerials.length !== nonEmpty.length) {
    const e = new Error('Danh sách Serial bị trùng lặp.');
    e.status = 400;
    throw e;
  }
  if (cleanSerials.length > maxQty) {
    const e = new Error(`Số lượng Serial (${cleanSerials.length}) vượt quá số lượng nhập cho phép (${maxQty}).`);
    e.status = 400;
    throw e;
  }
  return cleanSerials;
}

async function insertReceiptSerials(client, receiptId, productId, snList) {
  for (const sn of snList) {
    await client.query(
      `INSERT INTO warranty_serials (product_id, receipt_id, serial_number, status)
       VALUES ($1, $2, $3, 'TrongKho')`,
      [productId, receiptId, sn]
    );
  }
}

async function applyStockAndWeightedCost(client, productId, qty, importPrice, shelfLocation = null) {
  const setShelf = shelfLocation ? ', shelf_location = $4' : '';
  const params = shelfLocation ? [qty, importPrice, productId, shelfLocation] : [qty, importPrice, productId];
  await client.query(
    `UPDATE products
     SET import_price = CASE
       WHEN stock_qty + $1 > 0 THEN ROUND((stock_qty * import_price + $1::numeric * $2::numeric) / (stock_qty + $1))
       ELSE $2::numeric
     END,
     stock_qty = stock_qty + $1${setShelf}
     WHERE product_id = $3`,
    params
  );
}

function requireRole(...roles) {
  return (req, res, next) => {
    if (!req.session.user) return res.status(401).json({ error: 'Chưa đăng nhập.' });
    if (!roles.includes(req.session.user.role)) {
      return res.status(403).json({ error: 'Bạn không có quyền truy cập phân hệ Mua hàng.' });
    }
    next();
  };
}

// Danh sách phiếu nhập (lọc theo từ khóa, khoảng ngày, phiếu chưa thanh toán đủ)
router.get('/', requireRole('Admin', 'KeToan', 'ThuKho'), async (req, res) => {
  try {
    const q = `%${(req.query.q || '').trim()}%`;
    const fromDate = req.query.from_date;
    const toDate = req.query.to_date;
    const unpaidOnly = req.query.unpaid_only === 'true';

    let sql = `
      SELECT pr.*, s.supplier_name, u.full_name AS staff_name
      FROM purchase_receipts pr
      JOIN suppliers s ON pr.supplier_id = s.supplier_id
      JOIN users u ON pr.user_id = u.user_id
      WHERE (pr.receipt_no ILIKE $1 OR s.supplier_name ILIKE $1 OR COALESCE(pr.supplier_invoice_no, '') ILIKE $1)
    `;
    const params = [q];
    if (fromDate) {
      params.push(fromDate);
      sql += ` AND DATE(pr.receipt_date) >= $${params.length}`;
    }
    if (toDate) {
      params.push(toDate);
      sql += ` AND DATE(pr.receipt_date) <= $${params.length}`;
    }
    if (unpaidOnly) {
      sql += ' AND pr.total_amount > pr.paid_amount';
    }
    const hasFilter = Boolean((req.query.q || '').trim() || fromDate || toDate || unpaidOnly);
    sql += ` ORDER BY pr.receipt_date DESC LIMIT ${hasFilter ? 200 : 50}`;

    const result = await pool.query(sql, params);
    res.json(result.rows);
  } catch (err) {
    res.status(500).json({ error: 'Lỗi tải danh sách phiếu nhập.' });
  }
});

// Chi tiết 1 phiếu nhập (kèm danh sách Serial bảo hành đã nhập)
router.get('/:id', requireRole('Admin', 'KeToan', 'ThuKho'), async (req, res) => {
  try {
    const header = await pool.query(
      `SELECT pr.*, s.supplier_name, s.phone AS supplier_phone, s.address AS supplier_address, u.full_name AS staff_name
       FROM purchase_receipts pr
       JOIN suppliers s ON pr.supplier_id = s.supplier_id
       JOIN users u ON pr.user_id = u.user_id
       WHERE pr.receipt_id = $1`,
      [req.params.id]
    );
    if (header.rows.length === 0) return res.status(404).json({ error: 'Không tìm thấy phiếu nhập.' });

    const [details, serials] = await Promise.all([
      pool.query(
        `SELECT pd.*, p.sku, p.product_name, p.unit, p.shelf_location, c.category_name
         FROM purchase_details pd
         JOIN products p ON pd.product_id = p.product_id
         JOIN categories c ON p.category_id = c.category_id
         WHERE pd.receipt_id = $1`,
        [req.params.id]
      ),
      pool.query(
        `SELECT ws.*, p.sku, p.product_name
         FROM warranty_serials ws
         JOIN products p ON ws.product_id = p.product_id
         WHERE ws.receipt_id = $1
         ORDER BY ws.serial_id ASC`,
        [req.params.id]
      ),
    ]);
    res.json({ ...header.rows[0], items: details.rows, serials: serials.rows });
  } catch (err) {
    res.status(500).json({ error: 'Lỗi tải chi tiết phiếu nhập.' });
  }
});

// Lập phiếu nhập mới (Transaction: lưu phiếu + nhiều dòng + Serial + cộng tồn kho nếu DaNhapKho)
router.post('/', requireRole('Admin', 'KeToan', 'ThuKho'), async (req, res) => {
  const client = await pool.connect();
  try {
    const { supplier_id, supplier_invoice_no, warehouse_status, paid_amount, payment_method, notes, items } = req.body;

    if (!supplier_id || !Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ error: 'Vui lòng chọn Nhà cung cấp và thêm ít nhất 1 sản phẩm.' });
    }

    const supCheck = await client.query('SELECT supplier_name, is_active FROM suppliers WHERE supplier_id = $1', [Number(supplier_id)]);
    if (supCheck.rows.length === 0) {
      return res.status(404).json({ error: 'Không tìm thấy nhà cung cấp.' });
    }
    if (supCheck.rows[0].is_active === false) {
      return res.status(400).json({ error: `Nhà cung cấp "${supCheck.rows[0].supplier_name}" đã ngừng hợp tác, không thể lập phiếu nhập mới.` });
    }

    let totalAmount = 0;
    for (const item of items) {
      const qty = Number(item.quantity);
      const price = Number(item.import_price);
      if (!item.product_id || !Number.isInteger(qty) || qty <= 0 || isNaN(price) || price < 0) {
        return res.status(400).json({ error: 'Số lượng phải > 0 và đơn giá nhập không được âm.' });
      }
      totalAmount += qty * price;
    }

    const isThuKho = req.session.user.role === 'ThuKho';
    // Quy trình chuẩn 3 bước: luôn tạo ở trạng thái Chờ duyệt (Thủ kho) hoặc Chờ nhập kho (Kế toán/Admin),
    // chưa thanh toán và chưa cộng TK 331 cho đến khi Thủ kho kiểm đếm số lượng thực nhận đạt chuẩn.
    const paid = 0;
    const whStatus = isThuKho ? 'ChoDuyet' : 'ChoNhapKho';

    const parsedItems = items.map((item) => {
      const qty = Number(item.quantity);
      const price = Number(item.import_price);
      const serials = parseUniqueSerials(item.serials, qty);
      return {
        product_id: Number(item.product_id),
        qty,
        price,
        lineTotal: qty * price,
        serials,
      };
    });

    await client.query('BEGIN');

    const receiptNo = genDocNo('PN');
    const receiptRes = await client.query(
      `INSERT INTO purchase_receipts (receipt_no, supplier_invoice_no, supplier_id, user_id, total_amount, paid_amount, warehouse_status, notes)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *`,
      [
        receiptNo,
        (supplier_invoice_no || '').trim() || null,
        Number(supplier_id),
        req.session.user.user_id,
        totalAmount,
        paid,
        whStatus,
        (notes || '').trim(),
      ]
    );
    const receipt = receiptRes.rows[0];

    for (const item of parsedItems) {
      await client.query(
        `INSERT INTO purchase_details (receipt_id, product_id, quantity, import_price, line_total)
         VALUES ($1, $2, $3, $4, $5)`,
        [receipt.receipt_id, item.product_id, item.qty, item.price, item.lineTotal]
      );

      // Lưu danh sách Serial nếu có nhập
      if (item.serials.length > 0) {
        await insertReceiptSerials(client, receipt.receipt_id, item.product_id, item.serials);
      }
    }

    await client.query('COMMIT');
    logAudit(req, {
      module: 'Mua hàng',
      action: 'CREATE_PURCHASE',
      target_ref: receipt.receipt_no,
      details: `Lập phiếu nhập (${receipt.warehouse_status}) tổng ${Number(receipt.total_amount).toLocaleString('vi-VN')} ₫`,
    });
    res.status(201).json(receipt);
  } catch (err) {
    await client.query('ROLLBACK');
    if (err.status === 400) {
      return res.status(400).json({ error: err.message });
    }
    if (err.code === '23505') {
      return res.status(400).json({ error: 'Mã Serial (S/N) bị trùng với một linh kiện đã có trong kho.' });
    }
    console.error('Purchase error:', err);
    res.status(500).json({ error: 'Lỗi lưu phiếu nhập kho: ' + err.message });
  } finally {
    client.release();
  }
});

// Kế toán / Admin duyệt Phiếu yêu cầu nhập hàng của Thủ kho (ChoDuyet -> ChoNhapKho, chưa chi tiền trước khi kiểm kho)
router.post('/:id/approve-request', requireRole('Admin', 'KeToan'), async (req, res) => {
  const client = await pool.connect();
  try {
    const notes = (req.body?.notes || '').trim();

    await client.query('BEGIN');
    const recRes = await client.query('SELECT * FROM purchase_receipts WHERE receipt_id = $1 FOR UPDATE', [req.params.id]);
    if (recRes.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Không tìm thấy phiếu yêu cầu nhập hàng.' });
    }
    const rec = recRes.rows[0];
    if (rec.warehouse_status !== 'ChoDuyet') {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Phiếu này không ở trạng thái Chờ duyệt.' });
    }

    const noteAppend = `[Kế toán/Quản lý đã duyệt đặt hàng${notes ? ': ' + notes : ''}]`;
    const newNotes = rec.notes ? `${rec.notes} | ${noteAppend}` : noteAppend;
    await client.query(
      `UPDATE purchase_receipts
       SET warehouse_status = 'ChoNhapKho', paid_amount = 0, notes = $1
       WHERE receipt_id = $2`,
      [newNotes, rec.receipt_id]
    );

    await client.query('COMMIT');
    logAudit(req, {
      module: 'Mua hàng',
      action: 'APPROVE_PURCHASE',
      target_ref: rec.receipt_no,
      details: `Duyệt yêu cầu nhập hàng (ChoDuyet → ChoNhapKho)`,
    });
    res.json({ message: `Đã duyệt đặt hàng phiếu ${rec.receipt_no}! Chuyển sang Chờ Thủ kho kiểm đếm nhập kho trước khi thanh toán.` });
  } catch (err) {
    await client.query('ROLLBACK');
    if (err.status === 400) return res.status(400).json({ error: err.message });
    res.status(500).json({ error: 'Lỗi duyệt yêu cầu nhập hàng.' });
  } finally {
    client.release();
  }
});

// Hủy / Từ chối phiếu yêu cầu nhập hàng khi vẫn đang ChoDuyet (chưa ảnh hưởng kho & công nợ)
router.post('/:id/reject-request', requireRole('Admin', 'KeToan', 'ThuKho'), async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const recRes = await client.query('SELECT * FROM purchase_receipts WHERE receipt_id = $1 FOR UPDATE', [req.params.id]);
    if (recRes.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Không tìm thấy phiếu yêu cầu.' });
    }
    const rec = recRes.rows[0];
    if (rec.warehouse_status !== 'ChoDuyet') {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Chỉ có thể hủy/từ chối phiếu đang ở trạng thái Chờ duyệt.' });
    }
    await client.query('DELETE FROM warranty_serials WHERE receipt_id = $1', [rec.receipt_id]);
    await client.query('DELETE FROM purchase_receipts WHERE receipt_id = $1', [rec.receipt_id]);
    await client.query('COMMIT');
    logAudit(req, {
      module: 'Mua hàng',
      action: 'REJECT_PURCHASE',
      target_ref: rec.receipt_no,
      details: `Hủy / từ chối phiếu yêu cầu nhập hàng`,
    });
    res.json({ message: `Đã hủy phiếu yêu cầu nhập hàng ${rec.receipt_no}.` });
  } catch (err) {
    await client.query('ROLLBACK');
    res.status(500).json({ error: 'Lỗi hủy phiếu yêu cầu nhập hàng.' });
  } finally {
    client.release();
  }
});

// Thủ kho / Admin duyệt xác nhận đã kiểm đếm nhập kho
router.post('/:id/confirm-warehouse', requireRole('Admin', 'ThuKho'), async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const recRes = await client.query('SELECT * FROM purchase_receipts WHERE receipt_id = $1 FOR UPDATE', [req.params.id]);
    if (recRes.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Không tìm thấy phiếu nhập.' });
    }
    const rec = recRes.rows[0];
    if (rec.warehouse_status === 'ChoDuyet') {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Phiếu yêu cầu này chưa được Kế toán / Admin duyệt đặt hàng.' });
    }
    if (rec.warehouse_status === 'DaNhapKho') {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Phiếu nhập này đã được xác nhận nhập kho trước đó.' });
    }

    const shelfMap = new Map();
    if (Array.isArray(req.body?.shelf_assignments)) {
      for (const a of req.body.shelf_assignments) {
        if (a && a.product_id && a.shelf_location) {
          shelfMap.set(Number(a.product_id), String(a.shelf_location).trim());
        }
      }
    }

    const details = await client.query(
      'SELECT pur_detail_id, product_id, quantity, import_price FROM purchase_details WHERE receipt_id = $1 ORDER BY pur_detail_id ASC',
      [rec.receipt_id]
    );

    const recvMap = new Map();
    if (Array.isArray(req.body?.received_items)) {
      for (const ri of req.body.received_items) {
        if (ri && ri.pur_detail_id !== undefined) {
          recvMap.set(Number(ri.pur_detail_id), Number(ri.received_qty));
        }
      }
    }

    let totalOrdered = 0;
    let totalReceived = 0;
    let actualTotal = 0;
    const processedDetails = [];

    for (const d of details.rows) {
      const orderedQty = Number(d.quantity);
      const price = Number(d.import_price);
      const recvQty = recvMap.has(Number(d.pur_detail_id)) ? recvMap.get(Number(d.pur_detail_id)) : orderedQty;
      if (!Number.isInteger(recvQty) || recvQty < 0 || recvQty > orderedQty) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: `Số lượng thực nhận không hợp lệ (phải từ 0 đến ${orderedQty}).` });
      }
      totalOrdered += orderedQty;
      totalReceived += recvQty;
      actualTotal += recvQty * price;
      processedDetails.push({ ...d, orderedQty, recvQty, price });
    }

    const defectCount = totalOrdered - totalReceived;
    const defectReason = (req.body?.defect_reason || '').trim();
    if (defectCount > 0 && !defectReason) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Vui lòng nhập lý do chênh lệch / hàng lỗi khi số lượng thực nhận ít hơn số lượng đặt.' });
    }

    // Kiểm tra sức chứa tối đa của từng ô kệ (CHỈ cộng thêm số lượng mới nhập recvQty vào ô đích!)
    const forceZone = Boolean(req.body?.force_zone);
    const allProdRes = await client.query(
      `SELECT p.product_id, p.sku, p.product_name, p.stock_qty, p.shelf_location, c.category_name
       FROM products p
       JOIN categories c ON p.category_id = c.category_id`
    );
    const prodInfoMap = new Map(allProdRes.rows.map((p) => [Number(p.product_id), p]));
    const slotRes = await client.query(
      'SELECT shelf_location, COALESCE(SUM(qty), 0)::INT AS used_qty FROM product_shelf_stocks GROUP BY shelf_location'
    );
    const slotTotals = new Map(slotRes.rows.map((r) => [String(r.shelf_location).trim(), Number(r.used_qty || 0)]));

    const zoneWarnings = [];
    for (const d of processedDetails) {
      if (d.recvQty <= 0) continue;
      const pid = Number(d.product_id);
      const pInfo = prodInfoMap.get(pid);
      if (!pInfo) continue;
      const targetShelf = shelfMap.get(pid) || String(pInfo.shelf_location || '').trim();
      if (!targetShelf) continue;

      const cap = getSlotCapacity(targetShelf);
      const usedAtTarget = slotTotals.get(targetShelf) || 0;
      const nextUsed = usedAtTarget + d.recvQty;
      if (nextUsed > cap) {
        const remain = Math.max(0, cap - usedAtTarget);
        await client.query('ROLLBACK');
        return res.status(400).json({
          error: `Ô "${targetShelf}" vượt quá sức chứa tối đa (${cap} SP)! Hiện còn trống ${remain} chỗ nhưng sắp xếp thêm "${pInfo.sku}" (${d.recvQty} SP). Vui lòng chọn ô kệ khác.`,
        });
      }
      slotTotals.set(targetShelf, nextUsed);

      if (!forceZone && !isSlotMatchingCategory(targetShelf, pInfo.category_name)) {
        const recZone = getZoneRecommendationText(pInfo.category_name);
        zoneWarnings.push(`"${pInfo.sku}" (${pInfo.category_name}) → nên xếp tại ${recZone}`);
      }
    }

    if (zoneWarnings.length > 0 && !forceZone) {
      await client.query('ROLLBACK');
      return res.status(409).json({
        requireConfirm: true,
        warning: `Có sản phẩm xếp khác khu vực kệ khuyến nghị:\n- ${zoneWarnings.join('\n- ')}\nBạn vẫn muốn xác nhận nhập kho vào các ô này?`,
      });
    }

    for (const d of processedDetails) {
      if (d.recvQty === 0) {
        await client.query('DELETE FROM warranty_serials WHERE receipt_id = $1 AND product_id = $2', [
          rec.receipt_id,
          d.product_id,
        ]);
        await client.query('DELETE FROM purchase_details WHERE pur_detail_id = $1', [d.pur_detail_id]);
      } else if (d.recvQty !== d.orderedQty) {
        await client.query(
          'UPDATE purchase_details SET quantity = $1, line_total = $2 WHERE pur_detail_id = $3',
          [d.recvQty, d.recvQty * d.price, d.pur_detail_id]
        );
      }
    }

    // Tính tổng SL thực nhận theo sản phẩm để đối chiếu với Serial bổ sung khi Thủ kho kiểm đếm
    const qtyByProd = new Map();
    for (const d of processedDetails) {
      const pid = Number(d.product_id);
      qtyByProd.set(pid, (qtyByProd.get(pid) || 0) + d.recvQty);
    }

    if (Array.isArray(req.body?.serial_assignments)) {
      const existingSnRes = await client.query(
        'SELECT product_id, COUNT(*)::int AS cnt FROM warranty_serials WHERE receipt_id = $1 GROUP BY product_id',
        [rec.receipt_id]
      );
      const existingByProd = new Map(existingSnRes.rows.map((r) => [Number(r.product_id), r.cnt]));
      const seenBatchSerials = new Set();

      for (const sa of req.body.serial_assignments) {
        if (!sa || !sa.product_id || !sa.serials) continue;
        const pid = Number(sa.product_id);
        const maxQty = (qtyByProd.get(pid) || 0) - (existingByProd.get(pid) || 0);
        if (!qtyByProd.has(pid)) {
          await client.query('ROLLBACK');
          return res.status(400).json({ error: 'Sản phẩm gán Serial không nằm trong phiếu nhập này.' });
        }
        const snList = parseUniqueSerials(sa.serials, Math.max(0, maxQty));
        for (const sn of snList) {
          if (seenBatchSerials.has(sn)) {
            await client.query('ROLLBACK');
            return res.status(400).json({ error: `Mã Serial "${sn}" bị lặp lại trong phiếu nhập.` });
          }
          seenBatchSerials.add(sn);
        }
        if (snList.length > 0) {
          await insertReceiptSerials(client, rec.receipt_id, pid, snList);
          existingByProd.set(pid, (existingByProd.get(pid) || 0) + snList.length);
        }
      }
    }

    for (const d of processedDetails) {
      if (d.recvQty > 0) {
        const pid = Number(d.product_id);
        const pInfo = prodInfoMap.get(pid);
        const targetShelf = shelfMap.get(pid) || (pInfo ? String(pInfo.shelf_location || '').trim() : null);
        // KHÔNG ghi đè shelf_location cũ của products nếu SKU đã có ô kệ chính khác
        await applyStockAndWeightedCost(client, pid, d.recvQty, d.price, null);
        if (targetShelf) {
          await client.query(
            `INSERT INTO product_shelf_stocks (product_id, shelf_location, qty, updated_at)
             VALUES ($1, $2, $3, CURRENT_TIMESTAMP)
             ON CONFLICT (product_id, shelf_location)
             DO UPDATE SET qty = product_shelf_stocks.qty + EXCLUDED.qty, updated_at = CURRENT_TIMESTAMP`,
            [pid, targetShelf, d.recvQty]
          );
          await client.query(
            `UPDATE warranty_serials SET shelf_location = $1
             WHERE receipt_id = $2 AND product_id = $3 AND COALESCE(TRIM(shelf_location), '') = ''`,
            [targetShelf, rec.receipt_id, pid]
          );
        }
      }
    }

    const oldPaid = Number(rec.paid_amount || 0);
    let finalPaid = oldPaid;
    let extraNote = '';
    if (totalReceived === 0) {
      extraNote = `[Từ chối nhập toàn bộ 0/${totalOrdered} SP lỗi — Lý do: ${defectReason}]`;
    } else if (defectCount > 0) {
      extraNote = `[Kiểm kho thực nhận ${totalReceived}/${totalOrdered} SP, trừ ${defectCount} SP lỗi/thiếu — Lý do: ${defectReason}]`;
    }

    if (actualTotal > oldPaid) {
      const debtToAdd = actualTotal - oldPaid;
      await client.query(
        'UPDATE suppliers SET payable_balance = payable_balance + $1 WHERE supplier_id = $2',
        [debtToAdd, rec.supplier_id]
      );
    } else if (oldPaid > actualTotal) {
      const refund = oldPaid - actualTotal;
      finalPaid = actualTotal;
      const payNo = genDocNo('PT');
      await client.query(
        `INSERT INTO payments (payment_no, payment_type, receipt_id, user_id, amount, payment_method, notes)
         VALUES ($1, 'Thu', $2, $3, $4, 'ChuyenKhoan', $5)`,
        [payNo, rec.receipt_id, req.session.user.user_id, refund, `NCC hoàn tiền ${defectCount} SP lỗi phiếu nhập ${rec.receipt_no}`]
      );
    }

    const finalNotes = extraNote ? (rec.notes ? `${rec.notes} | ${extraNote}` : extraNote) : rec.notes;
    await client.query(
      "UPDATE purchase_receipts SET warehouse_status = 'DaNhapKho', total_amount = $1, paid_amount = $2, notes = $3 WHERE receipt_id = $4",
      [actualTotal, finalPaid, finalNotes, rec.receipt_id]
    );
    await client.query('COMMIT');
    logAudit(req, {
      module: 'Mua hàng',
      action: 'CONFIRM_WAREHOUSE',
      target_ref: rec.receipt_no,
      details: `Xác nhận nhập kho ${totalReceived}/${totalOrdered} SP (giá trị ${actualTotal.toLocaleString('vi-VN')} ₫)${defectCount > 0 ? ' — lệch ' + defectCount + ' SP' : ''}`,
    });
    res.json({
      message:
        totalReceived === 0
          ? `Đã từ chối nhập toàn bộ 0/${totalOrdered} SP lỗi cho phiếu ${rec.receipt_no} (Tổng tiền = 0 ₫, không phát sinh công nợ NCC).`
          : defectCount > 0
            ? `Đã nhập kho ${totalReceived}/${totalOrdered} SP đạt chuẩn (trừ ${defectCount} SP lỗi) cho phiếu ${rec.receipt_no}. Kế toán đã có thể thanh toán đúng ${actualTotal.toLocaleString('vi-VN')} ₫!`
            : `Đã xác nhận nhập kho phiếu ${rec.receipt_no} (${totalReceived} SP) thành công! Kế toán đã có thể thanh toán cho NCC.`,
    });
  } catch (err) {
    await client.query('ROLLBACK');
    if (err.status === 400) {
      return res.status(400).json({ error: err.message });
    }
    if (err.code === '23505') {
      return res.status(400).json({ error: 'Mã Serial (S/N) bị trùng với một linh kiện đã có trong kho.' });
    }
    res.status(500).json({ error: 'Lỗi xác nhận nhập kho.' });
  } finally {
    client.release();
  }
});

// Kế toán / Admin thanh toán phần còn nợ cho 1 phiếu nhập cụ thể
router.post('/:id/pay', requireRole('Admin', 'KeToan'), async (req, res) => {
  const client = await pool.connect();
  try {
    const amount = Number(req.body.amount || 0);
    const paymentMethod = ['TienMat', 'ChuyenKhoan', 'QuetThe'].includes(req.body.payment_method)
      ? req.body.payment_method
      : 'ChuyenKhoan';
    const notes = (req.body.notes || '').trim();

    if (isNaN(amount) || amount <= 0) {
      return res.status(400).json({ error: 'Số tiền thanh toán phải lớn hơn 0.' });
    }

    await client.query('BEGIN');

    const recRes = await client.query('SELECT * FROM purchase_receipts WHERE receipt_id = $1 FOR UPDATE', [req.params.id]);
    if (recRes.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Không tìm thấy phiếu nhập.' });
    }
    const rec = recRes.rows[0];
    if (rec.warehouse_status !== 'DaNhapKho') {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Chỉ được thanh toán cho NCC sau khi Thủ kho đã kiểm đếm và xác nhận nhập kho!' });
    }
    const remainingDebt = Number(rec.total_amount) - Number(rec.paid_amount);
    if (remainingDebt <= 0) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Phiếu nhập này đã thanh toán đủ.' });
    }
    if (amount > remainingDebt) {
      await client.query('ROLLBACK');
      return res.status(400).json({
        error: `Số tiền trả (${amount.toLocaleString('vi-VN')} ₫) vượt quá số nợ còn lại (${remainingDebt.toLocaleString('vi-VN')} ₫).`,
      });
    }

    await assertSufficientFundBalance(client, paymentMethod, amount);

    await client.query('UPDATE purchase_receipts SET paid_amount = paid_amount + $1 WHERE receipt_id = $2', [amount, rec.receipt_id]);
    await client.query('UPDATE suppliers SET payable_balance = GREATEST(0, payable_balance - $1) WHERE supplier_id = $2', [
      amount,
      rec.supplier_id,
    ]);

    const payNo = genDocNo('PC');
    await client.query(
      `INSERT INTO payments (payment_no, payment_type, receipt_id, user_id, amount, payment_method, notes)
       VALUES ($1, 'Chi', $2, $3, $4, $5, $6)`,
      [payNo, rec.receipt_id, req.session.user.user_id, amount, paymentMethod, notes || `Thanh toán nợ phiếu nhập ${rec.receipt_no}`]
    );

    await client.query('COMMIT');
    logAudit(req, {
      module: 'Thu - Chi',
      action: 'PAY_PURCHASE',
      target_ref: `${payNo} / ${rec.receipt_no}`,
      details: `Trả nợ phiếu nhập ${rec.receipt_no}: ${amount.toLocaleString('vi-VN')} ₫ (${paymentMethod})`,
    });
    res.json({
      message: `Đã lập phiếu chi ${payNo} trả ${amount.toLocaleString('vi-VN')} ₫ cho phiếu nhập ${rec.receipt_no}.`,
      payment_no: payNo,
      remaining_debt: remainingDebt - amount,
    });
  } catch (err) {
    await client.query('ROLLBACK');
    if (err.status === 400) return res.status(400).json({ error: err.message });
    res.status(500).json({ error: 'Lỗi thanh toán phiếu nhập.' });
  } finally {
    client.release();
  }
});

module.exports = router;
