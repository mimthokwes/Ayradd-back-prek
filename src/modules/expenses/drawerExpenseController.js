const { pool } = require('../../config/db');
const { verifyAccessToken } = require('../../config/jwt');

let drawerExpensesTableEnsured = false;

/**
 * Pastikan tabel drawer_expenses tersedia (idempotent)
 */
async function ensureDrawerExpensesTable() {
  if (drawerExpensesTableEnsured) return;
  await pool.query(`
    CREATE TABLE IF NOT EXISTS drawer_expenses (
      id INT AUTO_INCREMENT PRIMARY KEY,
      description VARCHAR(255) NOT NULL,
      amount DECIMAL(12, 2) NOT NULL,
      cashier_name VARCHAR(100) NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_drawer_expenses_created_at (created_at)
    )
  `);
  drawerExpensesTableEnsured = true;
}

/**
 * Ekstrak tanggal hari ini dalam zona waktu WIB (Asia/Jakarta) -> "YYYY-MM-DD"
 */
function getWibTodayDateString(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Jakarta',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(now);

  const map = {};
  for (const part of parts) {
    if (part.type !== 'literal') map[part.type] = part.value;
  }
  return `${map.year}-${map.month}-${map.day}`;
}

/**
 * Format timestamp Date ke string waktu WIB (Asia/Jakarta) "YYYY-MM-DD HH:mm:ss WIB"
 */
function formatDateWib(dateValue) {
  if (!dateValue) return null;
  const date = dateValue instanceof Date ? dateValue : new Date(dateValue);
  if (Number.isNaN(date.getTime())) return null;

  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Jakarta',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).formatToParts(date);

  const map = {};
  for (const part of parts) {
    if (part.type !== 'literal') map[part.type] = part.value;
  }
  const hour = String(Number(map.hour) % 24).padStart(2, '0');
  return `${map.year}-${map.month}-${map.day} ${hour}:${map.minute}:${map.second} WIB`;
}

/**
 * Validasi format YYYY-MM-DD
 */
function isValidDateString(str) {
  if (typeof str !== 'string') return false;
  const match = str.trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return false;
  const y = Number(match[1]);
  const m = Number(match[2]);
  const d = Number(match[3]);
  const test = new Date(Date.UTC(y, m - 1, d));
  return (
    test.getUTCFullYear() === y &&
    test.getUTCMonth() === m - 1 &&
    test.getUTCDate() === d
  );
}

/**
 * Tambah/kurangi hari pada string YYYY-MM-DD secara aman (UTC calendar math)
 */
function shiftDateString(dateStr, deltaDays) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + deltaDays));
  const yy = dt.getUTCFullYear();
  const mm = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(dt.getUTCDate()).padStart(2, '0');
  return `${yy}-${mm}-${dd}`;
}

/**
 * Konversi awal hari WIB ("YYYY-MM-DD 00:00:00+07:00") menjadi epoch detik UTC
 */
function wibDateStartEpochSeconds(dateStr) {
  return Math.floor(Date.parse(`${dateStr}T00:00:00+07:00`) / 1000);
}

/**
 * Bangun filter rentang waktu WIB dari query (?period=... atau ?start_date=...&end_date=...)
 */
function resolveWibDateFilter(query = {}, now = new Date()) {
  const todayWib = getWibTodayDateString(now);

  const rawDate = query.date;
  const rawStart = query.start_date ?? query.startDate;
  const rawEnd = query.end_date ?? query.endDate;
  const rawPeriod = query.period ?? query.range;

  // 1. Jika ada ?date=YYYY-MM-DD
  if (rawDate !== undefined && String(rawDate).trim() !== '') {
    const cleanDate = String(rawDate).trim();
    if (!isValidDateString(cleanDate)) {
      return { error: 'Format parameter date harus YYYY-MM-DD (contoh: 2026-12-07).' };
    }
    return {
      period: 'custom',
      startDate: cleanDate,
      endDate: cleanDate,
      startEpoch: wibDateStartEpochSeconds(cleanDate),
      endEpochExclusive: wibDateStartEpochSeconds(shiftDateString(cleanDate, 1)),
    };
  }

  // 2. Jika ada ?start_date atau ?end_date
  const hasStart = rawStart !== undefined && String(rawStart).trim() !== '';
  const hasEnd = rawEnd !== undefined && String(rawEnd).trim() !== '';
  if (hasStart || hasEnd) {
    const cleanStart = hasStart ? String(rawStart).trim() : null;
    const cleanEnd = hasEnd ? String(rawEnd).trim() : null;

    if (cleanStart && !isValidDateString(cleanStart)) {
      return { error: 'Format parameter start_date harus YYYY-MM-DD (contoh: 2026-12-01).' };
    }
    if (cleanEnd && !isValidDateString(cleanEnd)) {
      return { error: 'Format parameter end_date harus YYYY-MM-DD (contoh: 2026-12-07).' };
    }
    if (cleanStart && cleanEnd && cleanStart > cleanEnd) {
      return { error: 'start_date tidak boleh lebih besar dari end_date.' };
    }

    return {
      period: 'custom',
      startDate: cleanStart,
      endDate: cleanEnd,
      startEpoch: cleanStart ? wibDateStartEpochSeconds(cleanStart) : null,
      endEpochExclusive: cleanEnd
        ? wibDateStartEpochSeconds(shiftDateString(cleanEnd, 1))
        : null,
    };
  }

  // 3. Jika ada ?period=today | yesterday | 7days | 30days | month | all
  const period =
    typeof rawPeriod === 'string' && rawPeriod.trim() !== ''
      ? rawPeriod.trim().toLowerCase()
      : 'all';

  if (period === 'all' || period === 'semua') {
    return {
      period: 'all',
      startDate: null,
      endDate: null,
      startEpoch: null,
      endEpochExclusive: null,
    };
  }

  if (period === 'today' || period === 'hari_ini' || period === '1d') {
    return {
      period: 'today',
      startDate: todayWib,
      endDate: todayWib,
      startEpoch: wibDateStartEpochSeconds(todayWib),
      endEpochExclusive: wibDateStartEpochSeconds(shiftDateString(todayWib, 1)),
    };
  }

  if (period === 'yesterday' || period === 'kemarin') {
    const yesterdayWib = shiftDateString(todayWib, -1);
    return {
      period: 'yesterday',
      startDate: yesterdayWib,
      endDate: yesterdayWib,
      startEpoch: wibDateStartEpochSeconds(yesterdayWib),
      endEpochExclusive: wibDateStartEpochSeconds(todayWib),
    };
  }

  if (period === '7days' || period === '7d' || period === 'week' || period === 'minggu') {
    const startDate = shiftDateString(todayWib, -6);
    return {
      period: '7days',
      startDate,
      endDate: todayWib,
      startEpoch: wibDateStartEpochSeconds(startDate),
      endEpochExclusive: wibDateStartEpochSeconds(shiftDateString(todayWib, 1)),
    };
  }

  if (period === '30days' || period === '30d') {
    const startDate = shiftDateString(todayWib, -29);
    return {
      period: '30days',
      startDate,
      endDate: todayWib,
      startEpoch: wibDateStartEpochSeconds(startDate),
      endEpochExclusive: wibDateStartEpochSeconds(shiftDateString(todayWib, 1)),
    };
  }

  if (period === 'month' || period === 'this_month' || period === 'bulan_ini') {
    const [y, m] = todayWib.split('-').map(Number);
    const startDate = `${y}-${String(m).padStart(2, '0')}-01`;
    const nextMonthDt = new Date(Date.UTC(y, m, 1));
    const nextMonthStart = `${nextMonthDt.getUTCFullYear()}-${String(
      nextMonthDt.getUTCMonth() + 1
    ).padStart(2, '0')}-01`;

    return {
      period: 'month',
      startDate,
      endDate: todayWib,
      startEpoch: wibDateStartEpochSeconds(startDate),
      endEpochExclusive: wibDateStartEpochSeconds(nextMonthStart),
    };
  }

  return {
    error:
      'Parameter period tidak valid. Gunakan: today, yesterday, 7days, 30days, month, all, atau start_date & end_date.',
  };
}

/**
 * Format 1 baris drawer_expenses untuk respons JSON yang konsisten
 */
function formatExpenseRow(row) {
  const numericAmount = Number(row.amount) || 0;
  return {
    id: Number(row.id),
    description: row.description,
    amount: numericAmount,
    cashier_name: row.cashier_name || null,
    cashierName: row.cashier_name || null,
    created_at: row.created_at,
    created_at_wib: formatDateWib(row.created_at),
  };
}

/**
 * Ambil identitas user dari header Authorization secara opsional (tidak memblokir kasir tanpa JWT)
 */
function tryGetUserFromAuthHeader(req) {
  if (req.user) return req.user;
  const authHeader = req.headers['authorization'] || req.headers['Authorization'];
  if (!authHeader || typeof authHeader !== 'string') return null;
  const parts = authHeader.split(' ');
  if (parts.length !== 2 || parts[0] !== 'Bearer') return null;
  try {
    return verifyAccessToken(parts[1]);
  } catch (_) {
    return null;
  }
}

/**
 * Controller: GET /api/drawer-expenses
 * Ambil daftar pengeluaran laci terbaru dengan filter periode/tanggal WIB & total_amount
 */
async function getDrawerExpenses(req, res) {
  try {
    await ensureDrawerExpensesTable();

    const dateFilter = resolveWibDateFilter(req.query);
    if (dateFilter.error) {
      return res.status(400).json({
        success: false,
        message: dateFilter.error,
      });
    }

    const conditions = [];
    const params = [];

    if (dateFilter.startEpoch !== null) {
      conditions.push('created_at >= FROM_UNIXTIME(?)');
      params.push(dateFilter.startEpoch);
    }
    if (dateFilter.endEpochExclusive !== null) {
      conditions.push('created_at < FROM_UNIXTIME(?)');
      params.push(dateFilter.endEpochExclusive);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const [rows] = await pool.query(
      `SELECT id, description, amount, cashier_name, created_at
       FROM drawer_expenses
       ${whereClause}
       ORDER BY created_at DESC, id DESC`,
      params
    );

    const formatted = rows.map(formatExpenseRow);
    const totalAmount = Number(
      formatted.reduce((sum, item) => sum + item.amount, 0).toFixed(2)
    );

    return res.status(200).json({
      success: true,
      message: 'Berhasil mengambil daftar pengeluaran laci',
      timezone: 'Asia/Jakarta',
      period: dateFilter.period,
      start_date: dateFilter.startDate,
      end_date: dateFilter.endDate,
      count: formatted.length,
      total_amount: totalAmount,
      totalAmount,
      data: formatted,
    });
  } catch (error) {
    console.error('Error saat mengambil pengeluaran laci:', error);
    return res.status(500).json({
      success: false,
      message: 'Gagal mengambil daftar pengeluaran laci dari database',
    });
  }
}

/**
 * Controller: POST /api/drawer-expenses
 * Catat pengeluaran laci baru
 */
async function createDrawerExpense(req, res) {
  try {
    await ensureDrawerExpensesTable();

    const body = req.body || {};
    const rawDescription =
      body.description ?? body.keterangan ?? body.note ?? body.notes;
    const rawAmount = body.amount ?? body.nominal;
    const rawCashierName =
      body.cashier_name ?? body.cashierName ?? body.cashier;

    const cleanDescription =
      typeof rawDescription === 'string' ? rawDescription.trim() : '';
    if (!cleanDescription) {
      return res.status(400).json({
        success: false,
        message: 'Keterangan pengeluaran (description) wajib diisi!',
      });
    }

    if (cleanDescription.length > 255) {
      return res.status(400).json({
        success: false,
        message: 'Keterangan pengeluaran maksimal 255 karakter!',
      });
    }

    const parsedAmount =
      rawAmount !== undefined && rawAmount !== null && String(rawAmount).trim() !== ''
        ? Number(rawAmount)
        : NaN;

    if (!Number.isFinite(parsedAmount) || parsedAmount <= 0) {
      return res.status(400).json({
        success: false,
        message: 'Nominal pengeluaran (amount) harus berupa angka lebih dari 0!',
      });
    }

    const cleanAmount = Number(parsedAmount.toFixed(2));
    const authUser = tryGetUserFromAuthHeader(req);
    let cleanCashierName = null;
    if (typeof rawCashierName === 'string' && rawCashierName.trim() !== '') {
      cleanCashierName = rawCashierName.trim().slice(0, 100);
    } else if (authUser && typeof authUser.name === 'string' && authUser.name.trim() !== '') {
      cleanCashierName = authUser.name.trim().slice(0, 100);
    }

    const [result] = await pool.query(
      'INSERT INTO drawer_expenses (description, amount, cashier_name) VALUES (?, ?, ?)',
      [cleanDescription, cleanAmount, cleanCashierName]
    );

    const [insertedRows] = await pool.query(
      'SELECT id, description, amount, cashier_name, created_at FROM drawer_expenses WHERE id = ? LIMIT 1',
      [result.insertId]
    );

    const createdItem =
      insertedRows.length > 0
        ? formatExpenseRow(insertedRows[0])
        : {
            id: Number(result.insertId),
            description: cleanDescription,
            amount: cleanAmount,
            cashier_name: cleanCashierName,
            cashierName: cleanCashierName,
            created_at: new Date(),
            created_at_wib: formatDateWib(new Date()),
          };

    return res.status(201).json({
      success: true,
      message: 'Pengeluaran laci berhasil dicatat',
      data: createdItem,
    });
  } catch (error) {
    console.error('Error saat mencatat pengeluaran laci:', error);
    return res.status(500).json({
      success: false,
      message: 'Gagal menyimpan pengeluaran laci ke database',
    });
  }
}

/**
 * Controller: DELETE /api/drawer-expenses/:id
 * Hapus catatan pengeluaran laci berdasarkan ID
 */
async function deleteDrawerExpense(req, res) {
  try {
    await ensureDrawerExpensesTable();

    const expenseId = Number(req.params.id);
    if (!Number.isInteger(expenseId) || expenseId <= 0) {
      return res.status(400).json({
        success: false,
        message: 'ID pengeluaran laci tidak valid!',
      });
    }

    const [result] = await pool.query('DELETE FROM drawer_expenses WHERE id = ?', [
      expenseId,
    ]);

    if (result.affectedRows === 0) {
      return res.status(404).json({
        success: false,
        message: 'Catatan pengeluaran laci tidak ditemukan!',
      });
    }

    return res.status(200).json({
      success: true,
      message: 'Catatan pengeluaran laci berhasil dihapus',
      deletedId: expenseId,
    });
  } catch (error) {
    console.error('Error saat menghapus pengeluaran laci:', error);
    return res.status(500).json({
      success: false,
      message: 'Gagal menghapus catatan pengeluaran laci dari database',
    });
  }
}

module.exports = {
  getDrawerExpenses,
  createDrawerExpense,
  deleteDrawerExpense,
  resolveWibDateFilter,
};
