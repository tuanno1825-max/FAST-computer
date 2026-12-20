const pool = require('../db');

/**
 * Ghi nhật ký thao tác người dùng (Audit Log) phục vụ kiểm soát nội bộ.
 * Chạy an toàn trong try/catch để không bao giờ làm gián đoạn nghiệp vụ chính.
 */
async function logAudit(reqOrUser, { module = 'Hệ thống', action = 'ACTION', target_ref = '', details = '' } = {}) {
  try {
    const user = reqOrUser?.session?.user || reqOrUser || {};
    await pool.query(
      `INSERT INTO audit_logs (user_id, username, full_name, role, module, action, target_ref, details)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [
        user.user_id || null,
        user.username || 'system',
        user.full_name || 'Hệ thống',
        user.role || 'System',
        String(module).slice(0, 50),
        String(action).slice(0, 50),
        String(target_ref || '').slice(0, 80),
        String(details || ''),
      ]
    );
  } catch (err) {
    console.error('Audit log warning:', err.message);
  }
}

module.exports = { logAudit };
