const { pool } = require('../../config/db');
const { getOperationalStatusFromDb } = require('../settings/settingsController');

let transactionColumnsEnsured = false;

/**
 * Pastikan kolom pembayaran & detail pesanan tersedia di tabel transactions tanpa menghapus data lama
 */
async function ensureTransactionColumns() {
  if (transactionColumnsEnsured) return;
  try {
    const columnsToEnsure = [
      {
        name: 'cash_received',
        sql: 'ALTER TABLE transactions ADD COLUMN cash_received INT NULL DEFAULT NULL AFTER total',
      },
      {
        name: 'change_amount',
        sql: 'ALTER TABLE transactions ADD COLUMN change_amount INT NULL DEFAULT NULL AFTER cash_received',
      },
      {
        name: 'order_type',
        sql: "ALTER TABLE transactions ADD COLUMN order_type VARCHAR(20) NOT NULL DEFAULT 'dine_in' AFTER cashier",
      },
      {
        name: 'subtotal',
        sql: 'ALTER TABLE transactions ADD COLUMN subtotal INT NOT NULL DEFAULT 0 AFTER order_type',
      },
      {
        name: 'packaging_fee',
        sql: 'ALTER TABLE transactions ADD COLUMN packaging_fee INT NOT NULL DEFAULT 0 AFTER subtotal',
      },
      {
        name: 'rounding_amount',
        sql: 'ALTER TABLE transactions ADD COLUMN rounding_amount INT NOT NULL DEFAULT 0 AFTER packaging_fee',
      },
      {
        name: 'notes',
        sql: 'ALTER TABLE transactions ADD COLUMN notes TEXT NULL DEFAULT NULL AFTER payment_method',
      },
    ];

    for (const col of columnsToEnsure) {
      const [existing] = await pool.query('SHOW COLUMNS FROM transactions LIKE ?', [col.name]);
      if (existing.length === 0) {
        await pool.query(col.sql);
      }
    }

    transactionColumnsEnsured = true;
  } catch (error) {
    console.error('Gagal memastikan kolom pada tabel transactions:', error.message);
  }
}

/**
 * Helper: Ambil waktu & prefix tanggal DDMMYY pada zona waktu WIB (Asia/Jakarta)
 */
function getWibTransactionDateTime(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Jakarta',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(now);

  const map = {};
  for (const part of parts) {
    if (part.type !== 'literal') map[part.type] = part.value;
  }

  const hh = String(Number(map.hour) % 24).padStart(2, '0');
  const min = map.minute;
  const dd = map.day;
  const mm = map.month;
  const yy = String(map.year).slice(-2);

  return {
    time: `${hh}:${min}`,
    datePrefix: `${dd}${mm}${yy}`,
  };
}

/**
 * Normalisasi tipe pesanan ('dine_in' atau 'takeaway')
 */
function normalizeOrderType(rawValue) {
  if (rawValue === undefined || rawValue === null || String(rawValue).trim() === '') {
    return { valid: true, value: 'dine_in' };
  }
  const normalized = String(rawValue).trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (normalized === 'dine_in' || normalized === 'dinein') {
    return { valid: true, value: 'dine_in' };
  }
  if (normalized === 'takeaway' || normalized === 'take_away' || normalized === 'bungkus') {
    return { valid: true, value: 'takeaway' };
  }
  return { valid: false, value: null };
}

/**
 * Query SELECT standar untuk daftar maupun detail transaksi
 */
const TRANSACTION_SELECT_SQL = `
  SELECT 
    t.id as dbId,
    t.trx_code as id,
    t.time,
    t.cashier,
    COALESCE(NULLIF(t.order_type, ''), 'dine_in') as order_type,
    COALESCE(NULLIF(t.order_type, ''), 'dine_in') as orderType,
    CASE
      WHEN t.subtotal > 0 THEN t.subtotal
      ELSE COALESCE(
        (SELECT SUM(ti.subtotal)
         FROM transaction_items ti
         WHERE ti.transaction_id = t.id),
        GREATEST(0, t.total - COALESCE(t.packaging_fee, 0) - COALESCE(t.rounding_amount, 0))
      )
    END as subtotal,
    COALESCE(t.packaging_fee, 0) as packaging_fee,
    COALESCE(t.packaging_fee, 0) as packagingFee,
    COALESCE(t.rounding_amount, 0) as rounding_amount,
    COALESCE(t.rounding_amount, 0) as roundingAmount,
    t.total,
    t.total as total_amount,
    t.total as totalAmount,
    COALESCE(t.cash_received, CASE WHEN UPPER(t.payment_method) LIKE '%TUNAI%' THEN t.total ELSE NULL END) as cash_received,
    COALESCE(t.change_amount, CASE WHEN UPPER(t.payment_method) LIKE '%TUNAI%' THEN 0 ELSE NULL END) as change_amount,
    COALESCE(t.cash_received, CASE WHEN UPPER(t.payment_method) LIKE '%TUNAI%' THEN t.total ELSE NULL END) as cashReceived,
    COALESCE(t.change_amount, CASE WHEN UPPER(t.payment_method) LIKE '%TUNAI%' THEN 0 ELSE NULL END) as changeAmount,
    t.payment_method as payment_method,
    t.payment_method as paymentMethod,
    t.notes,
    t.status,
    t.created_at,
    COALESCE(
      (SELECT GROUP_CONCAT(
         CONCAT(
           ti.quantity,
           'x ',
           COALESCE(p.name, ti.product_name),
           CASE
             WHEN ti.sambal IS NOT NULL AND ti.sambal != '' THEN CONCAT(' (', ti.sambal, ')')
             ELSE ''
           END
         ) SEPARATOR ', '
       )
       FROM transaction_items ti
       LEFT JOIN (
         SELECT MIN(id) as id, name, MAX(category) as category
         FROM products
         GROUP BY name
       ) p ON p.name = ti.product_name
       WHERE ti.transaction_id = t.id),
      ''
    ) as itemsSummary,
    COALESCE(
      (SELECT SUM(ti.quantity)
       FROM transaction_items ti
       WHERE ti.transaction_id = t.id),
      0
    ) as totalItems,
    COALESCE(
      (SELECT JSON_ARRAYAGG(
         JSON_OBJECT(
           'productId', p.id,
           'name', COALESCE(p.name, ti.product_name),
           'category', COALESCE(p.category, 'Paket Menu'),
           'sambal', ti.sambal,
           'price', ti.price,
           'quantity', ti.quantity,
           'subtotal', ti.subtotal
         )
       )
       FROM transaction_items ti
       LEFT JOIN (
         SELECT MIN(id) as id, name, MAX(category) as category
         FROM products
         GROUP BY name
       ) p ON p.name = ti.product_name
       WHERE ti.transaction_id = t.id),
      JSON_ARRAY()
    ) as items
  FROM transactions t
`;

/**
 * Controller: Ambil seluruh riwayat transaksi dari MariaDB beserta rincian menu
 */
async function getAllTransactions(req, res) {
  try {
    await ensureTransactionColumns();

    const [rows] = await pool.query(`${TRANSACTION_SELECT_SQL} ORDER BY t.id DESC`);

    return res.status(200).json({
      success: true,
      message: 'Berhasil mengambil riwayat transaksi dari database',
      data: rows,
    });
  } catch (error) {
    console.error('Error saat mengambil transaksi:', error);
    return res.status(500).json({
      success: false,
      message: 'Gagal mengambil riwayat transaksi dari database',
    });
  }
}

/**
 * Controller: Ambil detail 1 transaksi berdasarkan trx_code atau numeric id
 */
async function getTransactionById(req, res) {
  try {
    await ensureTransactionColumns();

    const { id } = req.params;
    const isNumericId = /^\d+$/.test(String(id));

    const [rows] = await pool.query(
      `${TRANSACTION_SELECT_SQL} WHERE ${isNumericId ? 't.id = ? OR t.trx_code = ?' : 't.trx_code = ?'} LIMIT 1`,
      isNumericId ? [Number(id), String(id)] : [String(id)]
    );

    if (rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: `Transaksi '${id}' tidak ditemukan di database!`,
      });
    }

    return res.status(200).json({
      success: true,
      message: 'Berhasil mengambil detail transaksi dari database',
      data: rows[0],
    });
  } catch (error) {
    console.error('Error saat mengambil detail transaksi:', error);
    return res.status(500).json({
      success: false,
      message: 'Gagal mengambil detail transaksi dari database',
    });
  }
}

/**
 * Controller: Simpan transaksi baru ke MariaDB
 */
async function createTransaction(req, res) {
  try {
    // Validasi status auto-close kasir real-time berdasarkan jam operasional WIB
    const operationalStatus = await getOperationalStatusFromDb();
    if (operationalStatus.is_cashier_locked) {
      return res.status(403).json({
        success: false,
        code: 'CASHIER_LOCKED',
        message: 'Kasir terkunci otomatis karena toko sudah tutup.',
        operational: operationalStatus,
      });
    }

    await ensureTransactionColumns();

    const body = req.body || {};
    const rawTotal = body.total_amount ?? body.totalAmount ?? body.total;
    const paymentMethod = body.paymentMethod ?? body.payment_method;
    const items = body.items;

    if (
      rawTotal === undefined ||
      rawTotal === null ||
      rawTotal === '' ||
      !Number.isFinite(Number(rawTotal)) ||
      Number(rawTotal) < 0 ||
      !paymentMethod ||
      String(paymentMethod).trim() === ''
    ) {
      return res.status(400).json({
        success: false,
        message: 'Total (total / total_amount) dan metode pembayaran wajib diisi!',
      });
    }

    const orderTypeResult = normalizeOrderType(body.order_type ?? body.orderType);
    if (!orderTypeResult.valid) {
      return res.status(400).json({
        success: false,
        message: 'Tipe pesanan (order_type) harus bernilai "dine_in" atau "takeaway"!',
      });
    }
    const orderType = orderTypeResult.value;

    const totalAmount = Math.round(Number(rawTotal));

    const rawPackagingFee = body.packaging_fee ?? body.packagingFee;
    const parsedPackagingFee =
      rawPackagingFee !== undefined && rawPackagingFee !== null && rawPackagingFee !== ''
        ? Number(rawPackagingFee)
        : 0;
    const packagingFee =
      Number.isFinite(parsedPackagingFee) && parsedPackagingFee >= 0
        ? Math.round(parsedPackagingFee)
        : 0;

    const rawRoundingAmount = body.rounding_amount ?? body.roundingAmount;
    const parsedRoundingAmount =
      rawRoundingAmount !== undefined && rawRoundingAmount !== null && rawRoundingAmount !== ''
        ? Number(rawRoundingAmount)
        : 0;
    const roundingAmount = Number.isFinite(parsedRoundingAmount)
      ? Math.round(parsedRoundingAmount)
      : 0;

    const rawNotes = body.notes ?? body.note ?? body.catatan;
    const notes =
      typeof rawNotes === 'string' && rawNotes.trim() !== ''
        ? rawNotes.trim()
        : null;

    const rawSubtotal = body.subtotal ?? body.sub_total;
    const parsedSubtotal =
      rawSubtotal !== undefined && rawSubtotal !== null && rawSubtotal !== ''
        ? Number(rawSubtotal)
        : NaN;

    const computedItemsSubtotal =
      Array.isArray(items) && items.length > 0
        ? items.reduce((sum, item) => {
            const qty = Number(item.quantity) || 1;
            const price = Number(item.price) || 0;
            const sub = Number(item.subtotal) || price * qty;
            return sum + sub;
          }, 0)
        : 0;

    const subtotal =
      Number.isFinite(parsedSubtotal) && parsedSubtotal >= 0
        ? Math.round(parsedSubtotal)
        : computedItemsSubtotal > 0
          ? Math.round(computedItemsSubtotal)
          : Math.max(0, totalAmount - packagingFee - roundingAmount);

    const cleanPaymentMethod = String(paymentMethod).trim();
    const isTunai = cleanPaymentMethod.toUpperCase().includes('TUNAI');

    // Hitung / siapkan uang tunai yang diterima dan kembalian (mendukung alias bayar/kembalian dari origin/main & cash_received/amount_paid)
    const rawCashReceived =
      body.cash_received ??
      body.amount_paid ??
      body.cashReceived ??
      body.amountPaid ??
      body.bayar;
    const rawChangeAmount =
      body.change_amount ??
      body.changeAmount ??
      body.change ??
      body.kembalian;

    let finalCashReceived = null;
    let finalChangeAmount = null;
    if (isTunai) {
      const parsedCash =
        rawCashReceived !== undefined && rawCashReceived !== null && rawCashReceived !== ''
          ? Number(rawCashReceived)
          : NaN;
      finalCashReceived =
        Number.isFinite(parsedCash) && parsedCash >= 0 ? Math.round(parsedCash) : totalAmount;

      const parsedChange =
        rawChangeAmount !== undefined && rawChangeAmount !== null && rawChangeAmount !== ''
          ? Number(rawChangeAmount)
          : NaN;
      finalChangeAmount =
        Number.isFinite(parsedChange) && parsedChange >= 0
          ? Math.round(parsedChange)
          : Math.max(0, finalCashReceived - totalAmount);
    }

    const { time, datePrefix } = getWibTransactionDateTime(new Date());
    const cashierName = body.cashier || (req.user ? req.user.name : 'Kasir Prek Dua Dara');

    // Simpan transaksi + item secara atomik dengan retry otomatis (maks. 3x) bila terjadi bentrok trx_code
    const MAX_TRX_RETRY = 3;
    let transactionId = null;
    let trxCode = null;
    let savedItems = [];

    for (let attempt = 1; attempt <= MAX_TRX_RETRY; attempt++) {
      let connection;
      try {
        connection = await pool.getConnection();
        await connection.beginTransaction();

        // Format kode transaksi harian WIB: TRX-DDMMYY-001 (reset otomatis saat ganti tanggal WIB)
        const [latestRows] = await connection.query(
          'SELECT trx_code FROM transactions WHERE trx_code LIKE ? ORDER BY id DESC LIMIT 1 FOR UPDATE',
          [`TRX-${datePrefix}-%`]
        );

        let nextDailySeq = 1;
        if (latestRows.length > 0) {
          const match = latestRows[0].trx_code.match(/-(\d+)$/);
          if (match) {
            nextDailySeq = parseInt(match[1], 10) + 1;
          }
        }

        trxCode = `TRX-${datePrefix}-${String(nextDailySeq).padStart(3, '0')}`;

        // Simpan ke tabel transactions
        const [result] = await connection.query(
          `INSERT INTO transactions (
            trx_code, time, cashier, order_type, subtotal, packaging_fee, rounding_amount,
            total, cash_received, change_amount, payment_method, notes, status
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            trxCode,
            time,
            cashierName,
            orderType,
            subtotal,
            packagingFee,
            roundingAmount,
            totalAmount,
            finalCashReceived,
            finalChangeAmount,
            cleanPaymentMethod,
            notes,
            'Selesai',
          ]
        );

        transactionId = result.insertId;

        // Jika ada rincian item, simpan ke tabel transaction_items dalam transaksi DB yang sama
        const attemptItems = [];
        if (Array.isArray(items) && items.length > 0) {
          for (const item of items) {
            let itemName = item.name || item.product_name || 'Menu';
            let itemPrice = Number(item.price) || 0;
            let itemCategory = item.category || 'Paket Menu';
            let resolvedProductId = item.productId || item.product_id || item.id || null;

            if (resolvedProductId) {
              const [prodRows] = await connection.query(
                'SELECT id, name, price, category FROM products WHERE id = ? LIMIT 1',
                [resolvedProductId]
              );
              if (prodRows.length > 0) {
                if (!item.name && !item.product_name) {
                  itemName = prodRows[0].name;
                }
                if (!itemPrice) {
                  itemPrice = Number(prodRows[0].price) || 0;
                }
                itemCategory = prodRows[0].category || itemCategory;
                resolvedProductId = prodRows[0].id;
              }
            }

            const rawSambal = item.sambal !== undefined ? item.sambal : body.sambal;
            const itemSambal =
              typeof rawSambal === 'string' && rawSambal.trim() !== ''
                ? rawSambal.trim().slice(0, 50)
                : null;
            const itemQuantity = Number(item.quantity) || 1;
            const itemSubtotal = Number(item.subtotal) || itemPrice * itemQuantity;

            await connection.query(
              'INSERT INTO transaction_items (transaction_id, product_name, sambal, price, quantity, subtotal) VALUES (?, ?, ?, ?, ?, ?)',
              [
                transactionId,
                itemName,
                itemSambal,
                itemPrice,
                itemQuantity,
                itemSubtotal,
              ]
            );

            attemptItems.push({
              productId: resolvedProductId,
              name: itemName,
              category: itemCategory,
              sambal: itemSambal,
              price: itemPrice,
              quantity: itemQuantity,
              subtotal: itemSubtotal,
            });
          }
        }

        await connection.commit();
        connection.release();
        connection = null;
        savedItems = attemptItems;
        break;
      } catch (txError) {
        if (connection) {
          try {
            await connection.rollback();
          } catch (_) {}
          connection.release();
          connection = null;
        }

        const isDuplicateTrxCode =
          (txError?.code === 'ER_DUP_ENTRY' || txError?.errno === 1062) &&
          String(txError?.message || '').includes('trx_code');

        if (isDuplicateTrxCode && attempt < MAX_TRX_RETRY) {
          continue;
        }

        throw txError;
      }
    }

    const itemsSummary = savedItems
      .map((item) =>
        item.sambal
          ? `${item.quantity}x ${item.name} (${item.sambal})`
          : `${item.quantity}x ${item.name}`
      )
      .join(', ');

    return res.status(201).json({
      success: true,
      message: 'Transaksi berhasil disimpan ke database',
      data: {
        dbId: transactionId,
        id: trxCode,
        time,
        cashier: cashierName,
        order_type: orderType,
        orderType,
        subtotal,
        packaging_fee: packagingFee,
        packagingFee,
        rounding_amount: roundingAmount,
        roundingAmount,
        total: totalAmount,
        total_amount: totalAmount,
        totalAmount,
        cash_received: finalCashReceived,
        change_amount: finalChangeAmount,
        cashReceived: finalCashReceived,
        changeAmount: finalChangeAmount,
        payment_method: cleanPaymentMethod,
        paymentMethod: cleanPaymentMethod,
        notes,
        status: 'Selesai',
        itemsSummary,
        items: savedItems,
      },
    });
  } catch (error) {
    console.error('Error saat membuat transaksi:', error);
    return res.status(500).json({
      success: false,
      message: 'Gagal menyimpan transaksi ke database',
    });
  }
}

module.exports = {
  getAllTransactions,
  getTransactionById,
  createTransaction,
};
