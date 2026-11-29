const pool = require('../db');

/**
 * Tính số dư lũy kế hiện tại của Tiền mặt (TK 111) và Tiền gửi không kỳ hạn (TK 112).
 * Nếu truyền `client` trong transaction và `lock = true`, sẽ khóa bảng `fund_accounts` để chống chi vượt số dư khi đồng thời.
 */
async function getFundBalances(queryable = pool, lock = false) {
  const lockSql = lock ? ' FOR UPDATE' : '';
  const fundsRes = await queryable.query(`SELECT fund_code, opening_balance FROM fund_accounts${lockSql}`);
  const payRes = await queryable.query(`
    SELECT
      COALESCE(SUM(CASE WHEN payment_type = 'Thu' AND payment_method = 'TienMat' THEN amount ELSE 0 END), 0) AS cash_in,
      COALESCE(SUM(CASE WHEN payment_type = 'Chi' AND payment_method = 'TienMat' THEN amount ELSE 0 END), 0) AS cash_out,
      COALESCE(SUM(CASE WHEN payment_type = 'Thu' AND payment_method IN ('ChuyenKhoan', 'QuetThe') THEN amount ELSE 0 END), 0) AS bank_in,
      COALESCE(SUM(CASE WHEN payment_type = 'Chi' AND payment_method IN ('ChuyenKhoan', 'QuetThe') THEN amount ELSE 0 END), 0) AS bank_out,
      COALESCE(SUM(CASE WHEN payment_type = 'Thu' AND voucher_category = 'GopVon' THEN amount ELSE 0 END), 0) AS capital_added,
      COALESCE(SUM(CASE WHEN payment_type = 'Chi' AND voucher_category = 'RutVon' THEN amount ELSE 0 END), 0) AS capital_withdrawn
    FROM payments
  `);

  let cashOpening = 0;
  let bankOpening = 0;
  for (const r of fundsRes.rows) {
    if (r.fund_code === 'TK111') cashOpening = Number(r.opening_balance || 0);
    if (r.fund_code === 'TK112') bankOpening = Number(r.opening_balance || 0);
  }
  const p = payRes.rows[0] || {};
  const cashBalance = cashOpening + Number(p.cash_in || 0) - Number(p.cash_out || 0);
  const bankBalance = bankOpening + Number(p.bank_in || 0) - Number(p.bank_out || 0);
  const initialCapital = cashOpening + bankOpening;
  const capitalAdded = Number(p.capital_added || 0);
  const capitalWithdrawn = Number(p.capital_withdrawn || 0);
  const currentCapital = initialCapital + capitalAdded - capitalWithdrawn;

  return {
    cash_opening: cashOpening,
    bank_opening: bankOpening,
    cash_balance: cashBalance,
    bank_balance: bankBalance,
    initial_capital: initialCapital,
    capital_added: capitalAdded,
    capital_withdrawn: capitalWithdrawn,
    current_capital: currentCapital,
  };
}

/**
 * Kiểm tra số dư quỹ trước khi thực hiện khoản Chi; ném lỗi 400 nếu vượt quá số dư hiện có.
 */
async function assertSufficientFundBalance(client, paymentMethod, amount) {
  const amt = Number(amount || 0);
  if (amt <= 0) return;

  const balances = await getFundBalances(client, true);
  const isCash = paymentMethod === 'TienMat';
  const available = isCash ? balances.cash_balance : balances.bank_balance;
  const fundLabel = isCash ? 'Tiền mặt tại quỹ (TK 111)' : 'Tiền gửi không kỳ hạn (TK 112)';

  if (amt > available) {
    const err = new Error(
      `Số dư ${fundLabel} không đủ để chi! Hiện còn: ${available.toLocaleString('vi-VN')} ₫, yêu cầu chi: ${amt.toLocaleString('vi-VN')} ₫.`
    );
    err.status = 400;
    throw err;
  }
}

module.exports = {
  getFundBalances,
  assertSufficientFundBalance,
};
