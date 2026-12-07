const { pool } = require('../../config/db');

const DEFAULT_STOCK_CATEGORY = 'Bumbu & Sambal';
const STOCK_CATEGORIES = [
  'Protein & Unggas',
  'Bumbu & Sambal',
  'Tepung & Minyak',
  'Minuman & Pelengkap',
  'Kemasan / Box',
];

let stockCategoryColumnEnsured = false;

/**
 * Pastikan kolom stocks.category tersedia di database (idempotent, aman untuk data lama)
 */
async function ensureStockCategoryColumn() {
  if (stockCategoryColumnEnsured) return;
  try {
    const [cols] = await pool.query("SHOW COLUMNS FROM `stocks` LIKE 'category'");
    if (cols.length === 0) {
      await pool.query(
        "ALTER TABLE stocks ADD COLUMN category VARCHAR(100) NOT NULL DEFAULT 'Bumbu & Sambal' AFTER name"
      );
      await pool.query(`
        UPDATE stocks SET category = CASE
          WHEN LOWER(name) REGEXP 'ayam|telur|tahu|tempe|jamur|daging|ikan|bebek' THEN 'Protein & Unggas'
          WHEN LOWER(name) REGEXP 'minyak|tepung|beras' THEN 'Tepung & Minyak'
          WHEN LOWER(name) REGEXP 'teh|gula|kopi|susu|sirup|keju|mozzarella|minum|pelengkap' THEN 'Minuman & Pelengkap'
          WHEN LOWER(name) REGEXP 'kemasan|box|cup|plastik|sedotan|kertas|sendok|bungkus' THEN 'Kemasan / Box'
          ELSE 'Bumbu & Sambal'
        END
      `);
    } else if (String(cols[0].Type || '').toLowerCase().startsWith('enum')) {
      await pool.query(
        "ALTER TABLE stocks MODIFY COLUMN category VARCHAR(100) NOT NULL DEFAULT 'Bumbu & Sambal'"
      );
    }
    stockCategoryColumnEnsured = true;
  } catch (error) {
    console.warn('Gagal memastikan kolom stocks.category:', error.message);
  }
}

/**
 * Ambil nilai kategori inventaris dari `category` atau alias `kategori`.
 * Hanya jatuh ke fallback jika keduanya benar-benar kosong.
 */
function resolveStockCategory(body = {}, fallback = DEFAULT_STOCK_CATEGORY) {
  const rawCategory = body.category !== undefined ? body.category : body.kategori;
  if (rawCategory !== undefined && rawCategory !== null) {
    const trimmed = String(rawCategory).trim();
    if (trimmed !== '') {
      const canonical = STOCK_CATEGORIES.find(
        (item) => item.toLowerCase() === trimmed.toLowerCase()
      );
      return canonical || trimmed;
    }
  }
  return fallback;
}

function computeStockStatus(stockValue, minStockValue) {
  if (stockValue <= minStockValue / 2) return 'Kritis';
  if (stockValue <= minStockValue) return 'Menipis';
  return 'Aman';
}

function formatStockRow(s) {
  const rawCat = s.category !== undefined && s.category !== null ? String(s.category).trim() : '';
  return {
    id: String(s.id),
    name: s.name,
    category: rawCat || DEFAULT_STOCK_CATEGORY,
    stock: Number(s.stock),
    unit: s.unit,
    minStock: Number(s.min_stock),
    status: s.status,
  };
}

/**
 * Controller: Ambil daftar stok bahan baku dari MariaDB
 * Mendukung filter opsional ?category=... atau ?kategori=...
 */
async function getAllStocks(req, res) {
  try {
    await ensureStockCategoryColumn();

    const rawFilter = req.query.category ?? req.query.kategori;
    const categoryFilter = typeof rawFilter === 'string' ? rawFilter.trim() : '';
    const normalizedFilter = categoryFilter.toLowerCase();
    const shouldFilterByCategory =
      categoryFilter !== '' && normalizedFilter !== 'semua' && normalizedFilter !== 'all';

    const [rows] = shouldFilterByCategory
      ? await pool.query(
          'SELECT * FROM stocks WHERE LOWER(TRIM(category)) = LOWER(?) ORDER BY id ASC',
          [categoryFilter]
        )
      : await pool.query('SELECT * FROM stocks ORDER BY id ASC');

    const formatted = rows.map(formatStockRow);

    return res.status(200).json({
      success: true,
      message: 'Berhasil mengambil daftar inventaris stok dari database',
      data: formatted,
    });
  } catch (error) {
    console.error('Error saat mengambil data stok:', error);
    return res.status(500).json({
      success: false,
      message: 'Gagal mengambil data stok dari database',
    });
  }
}

/**
 * Controller: Perbarui bahan baku (info/kategori/satuan/minStock maupun tambah/kurangi stok)
 */
async function updateStock(req, res) {
  try {
    await ensureStockCategoryColumn();

    const { id } = req.params;
    const body = req.body || {};
    const {
      name,
      unit,
      minStock: minStockCamel,
      min_stock: minStockSnake,
      amount,
      action,
      newStock: directStock,
      stock: bodyStock,
    } = body;

    // Ambil data stok saat ini
    const [rows] = await pool.query('SELECT * FROM stocks WHERE id = ?', [id]);
    if (rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: 'Bahan baku tidak ditemukan di database!',
      });
    }

    const currentItem = rows[0];
    const updatedName =
      name !== undefined && name !== null && String(name).trim() !== ''
        ? String(name).trim()
        : currentItem.name;
    const updatedUnit =
      unit !== undefined && unit !== null && String(unit).trim() !== ''
        ? String(unit).trim()
        : currentItem.unit;
    const updatedCategory = resolveStockCategory(
      body,
      (currentItem.category && String(currentItem.category).trim()) || DEFAULT_STOCK_CATEGORY
    );

    const rawMinStock = minStockCamel !== undefined ? minStockCamel : minStockSnake;
    const updatedMinStock =
      rawMinStock !== undefined && rawMinStock !== null && rawMinStock !== '' && !Number.isNaN(Number(rawMinStock))
        ? Math.max(0, Number(rawMinStock))
        : Number(currentItem.min_stock);

    let newStock = Number(currentItem.stock);
    if (directStock !== undefined && directStock !== null && directStock !== '') {
      newStock = Math.max(0, Number(directStock) || 0);
    } else if (bodyStock !== undefined && bodyStock !== null && bodyStock !== '') {
      newStock = Math.max(0, Number(bodyStock) || 0);
    } else {
      const qty = Number(amount) || 0;
      if (action === 'add') {
        newStock += qty;
      } else if (action === 'subtract') {
        newStock = Math.max(0, newStock - qty);
      }
    }

    // Hitung status baru
    const newStatus = computeStockStatus(newStock, updatedMinStock);

    // Update ke MariaDB
    await pool.query(
      'UPDATE stocks SET name = ?, category = ?, stock = ?, unit = ?, min_stock = ?, status = ? WHERE id = ?',
      [updatedName, updatedCategory, newStock, updatedUnit, updatedMinStock, newStatus, id]
    );

    return res.status(200).json({
      success: true,
      message: 'Stok berhasil diperbarui di database',
      data: {
        id: String(currentItem.id),
        name: updatedName,
        category: updatedCategory,
        stock: newStock,
        unit: updatedUnit,
        minStock: updatedMinStock,
        status: newStatus,
      },
    });
  } catch (error) {
    console.error('Error saat memperbarui stok:', error);
    return res.status(500).json({
      success: false,
      message: 'Gagal memperbarui stok di database',
    });
  }
}

/**
 * Controller: Tambah bahan baku baru ke MariaDB
 */
async function createStock(req, res) {
  try {
    await ensureStockCategoryColumn();

    const body = req.body || {};
    const { name, stock, unit, minStock: minStockCamel, min_stock: minStockSnake } = body;
    if (!name || String(name).trim() === '' || !unit || String(unit).trim() === '') {
      return res.status(400).json({
        success: false,
        message: 'Nama dan satuan bahan baku wajib diisi!',
      });
    }

    const cleanName = String(name).trim();
    const cleanUnit = String(unit).trim();
    const cleanCategory = resolveStockCategory(body, DEFAULT_STOCK_CATEGORY);
    const numStock = Number(stock) || 0;
    const rawMinStock = minStockCamel !== undefined ? minStockCamel : minStockSnake;
    const numMin =
      rawMinStock !== undefined && rawMinStock !== null && rawMinStock !== '' && !Number.isNaN(Number(rawMinStock))
        ? Math.max(0, Number(rawMinStock))
        : 10;
    const status = computeStockStatus(numStock, numMin);

    const [result] = await pool.query(
      'INSERT INTO stocks (name, category, stock, unit, min_stock, status) VALUES (?, ?, ?, ?, ?, ?)',
      [cleanName, cleanCategory, numStock, cleanUnit, numMin, status]
    );

    return res.status(201).json({
      success: true,
      message: 'Bahan baku berhasil ditambahkan ke database',
      data: {
        id: String(result.insertId),
        name: cleanName,
        category: cleanCategory,
        stock: numStock,
        unit: cleanUnit,
        minStock: numMin,
        status,
      },
    });
  } catch (error) {
    console.error('Error saat menambah stok:', error);
    return res.status(500).json({
      success: false,
      message: 'Gagal menambah data stok',
    });
  }
}

/**
 * Controller: Hapus bahan baku dari MariaDB
 */
async function deleteStock(req, res) {
  try {
    const { id } = req.params;
    await pool.query('DELETE FROM stocks WHERE id = ?', [id]);
    return res.status(200).json({
      success: true,
      message: 'Bahan baku berhasil dihapus dari database',
    });
  } catch (error) {
    console.error('Error saat menghapus stok:', error);
    return res.status(500).json({
      success: false,
      message: 'Gagal menghapus stok',
    });
  }
}

module.exports = {
  STOCK_CATEGORIES,
  DEFAULT_STOCK_CATEGORY,
  getAllStocks,
  updateStock,
  createStock,
  deleteStock,
};
