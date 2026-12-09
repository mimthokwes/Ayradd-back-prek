const fs = require('fs');
const path = require('path');
const { pool } = require('../../config/db');

const UPLOADS_DIR = path.join(__dirname, '../../../uploads/products');
let productSortOrderEnsured = false;

/**
 * Pastikan kolom products.sort_order tersedia dan terisi pada data lama.
 */
async function ensureProductSortOrderColumn() {
  if (productSortOrderEnsured) return;
  try {
    const [cols] = await pool.query("SHOW COLUMNS FROM `products` LIKE 'sort_order'");
    if (cols.length === 0) {
      await pool.query(
        'ALTER TABLE products ADD COLUMN sort_order INT NOT NULL DEFAULT 0 AFTER image'
      );
    }

    const [uninitialized] = await pool.query(
      'SELECT id FROM products WHERE sort_order IS NULL OR sort_order <= 0 ORDER BY id ASC'
    );
    if (uninitialized.length > 0) {
      const [maxRows] = await pool.query(
        'SELECT COALESCE(MAX(sort_order), 0) AS maxOrder FROM products'
      );
      let nextOrder = Number(maxRows[0]?.maxOrder || 0);
      for (const row of uninitialized) {
        nextOrder += 1;
        await pool.query('UPDATE products SET sort_order = ? WHERE id = ?', [
          nextOrder,
          row.id,
        ]);
      }
    }

    productSortOrderEnsured = true;
  } catch (error) {
    console.warn('Gagal memastikan kolom products.sort_order:', error.message);
  }
}

/**
 * Menyimpan gambar base64 yang dikirim dari web ke folder uploads/products.
 * Jika string bukan base64 (misal path asset atau URL), kembalikan apa adanya.
 */
async function processMenuImage(imageString) {
  if (!imageString || typeof imageString !== 'string') {
    return '';
  }
  const trimmed = imageString.trim();
  if (!trimmed.startsWith('data:image/')) {
    return trimmed;
  }

  const matches = trimmed.match(/^data:image\/([a-zA-Z0-9+]+);base64,(.+)$/);
  if (!matches || matches.length !== 3) {
    return trimmed;
  }

  const rawExt = matches[1].toLowerCase();
  const ext = rawExt === 'jpeg' ? 'jpg' : rawExt === 'svg+xml' ? 'svg' : rawExt;
  const buffer = Buffer.from(matches[2], 'base64');

  if (!fs.existsSync(UPLOADS_DIR)) {
    fs.mkdirSync(UPLOADS_DIR, { recursive: true });
  }

  const filename = `menu-${Date.now()}-${Math.floor(Math.random() * 1000000)}.${ext}`;
  const filePath = path.join(UPLOADS_DIR, filename);
  await fs.promises.writeFile(filePath, buffer);

  return `/uploads/products/${filename}`;
}

/**
 * Hapus file gambar dari disk jika berada di /uploads/products/
 */
function removeUploadedImageFile(imagePath) {
  if (imagePath && typeof imagePath === 'string' && imagePath.startsWith('/uploads/products/')) {
    const filename = path.basename(imagePath);
    const fullPath = path.join(UPLOADS_DIR, filename);
    if (fs.existsSync(fullPath)) {
      try {
        fs.unlinkSync(fullPath);
      } catch (err) {
        console.warn('Gagal menghapus file gambar produk:', err.message);
      }
    }
  }
}

/**
 * Daftar kategori menu resmi PrekDuaDara (untuk referensi konsistensi Web & Mobile)
 */
const DEFAULT_PRODUCT_CATEGORIES = ['Paket Menu', 'Tambahan', 'Minuman'];

/**
 * Controller: Ambil daftar seluruh menu produk dari MariaDB (terurut sesuai sort_order)
 * Mendukung filter opsional query ?category=Minuman (atau ?kategori=Minuman)
 */
async function getAllProducts(req, res) {
  try {
    await ensureProductSortOrderColumn();
    const rawCategory = req.query.category ?? req.query.kategori;
    const categoryFilter = typeof rawCategory === 'string' ? rawCategory.trim() : '';
    const normalizedFilter = categoryFilter.toLowerCase();
    const shouldFilterByCategory =
      categoryFilter !== '' && normalizedFilter !== 'semua' && normalizedFilter !== 'all';

    const orderByClause =
      'ORDER BY CASE WHEN sort_order > 0 THEN 0 ELSE 1 END ASC, sort_order ASC, id ASC';

    const [rows] = shouldFilterByCategory
      ? await pool.query(
          `SELECT * FROM products WHERE LOWER(TRIM(category)) = LOWER(?) ${orderByClause}`,
          [categoryFilter]
        )
      : await pool.query(`SELECT * FROM products ${orderByClause}`);

    return res.status(200).json({
      success: true,
      message: 'Berhasil mengambil daftar produk menu dari database',
      data: rows,
    });
  } catch (error) {
    console.error('Error saat mengambil produk:', error);
    return res.status(500).json({
      success: false,
      message: 'Gagal mengambil data produk dari database',
    });
  }
}

/**
 * Controller: Tambah produk baru ke MariaDB
 */
async function createProduct(req, res) {
  try {
    await ensureProductSortOrderColumn();
    const { name, description, price, category, kategori, image } = req.body;
    const rawCategory = category !== undefined ? category : kategori;
    if (
      !name ||
      String(name).trim() === '' ||
      price === undefined ||
      price === null ||
      price === '' ||
      !rawCategory ||
      String(rawCategory).trim() === ''
    ) {
      return res.status(400).json({
        success: false,
        message: 'Nama, harga, dan kategori produk wajib diisi!',
      });
    }

    const numericPrice = Number(price);
    if (Number.isNaN(numericPrice) || numericPrice < 0) {
      return res.status(400).json({
        success: false,
        message: 'Harga produk harus berupa angka yang valid!',
      });
    }

    const cleanName = String(name).trim();
    const cleanDescription = description !== undefined && description !== null ? String(description).trim() : '';
    const cleanCategory = String(rawCategory).trim();

    // Cegah duplikasi nama produk (case-insensitive)
    const [duplicateRows] = await pool.query(
      'SELECT id FROM products WHERE LOWER(TRIM(name)) = LOWER(?) LIMIT 1',
      [cleanName]
    );
    if (duplicateRows.length > 0) {
      return res.status(400).json({
        success: false,
        message: `Nama menu "${cleanName}" sudah digunakan oleh produk lain!`,
      });
    }

    const cleanImage = await processMenuImage(image);

    if (!cleanImage) {
      return res.status(400).json({
        success: false,
        message: 'Foto menu makanan wajib diunggah!',
      });
    }

    const [maxOrderRows] = await pool.query(
      'SELECT COALESCE(MAX(sort_order), 0) AS maxOrder FROM products'
    );
    const nextSortOrder = Number(maxOrderRows[0]?.maxOrder || 0) + 1;

    const [result] = await pool.query(
      'INSERT INTO products (name, description, price, category, image, sort_order) VALUES (?, ?, ?, ?, ?, ?)',
      [cleanName, cleanDescription, numericPrice, cleanCategory, cleanImage, nextSortOrder]
    );

    return res.status(201).json({
      success: true,
      message: 'Produk berhasil ditambahkan ke database',
      data: {
        id: result.insertId,
        name: cleanName,
        description: cleanDescription,
        price: numericPrice,
        category: cleanCategory,
        image: cleanImage,
        sort_order: nextSortOrder,
      },
    });
  } catch (error) {
    console.error('Error saat menambah produk:', error);
    return res.status(500).json({
      success: false,
      message: 'Gagal menyimpan produk ke database',
    });
  }
}

/**
 * Controller: Perbarui produk di MariaDB
 */
async function updateProduct(req, res) {
  try {
    await ensureProductSortOrderColumn();
    const { id } = req.params;
    const { name, description, price, category, kategori, image, sort_order: sortOrderRaw } = req.body;
    const rawCategory = category !== undefined ? category : kategori;

    const [rows] = await pool.query('SELECT * FROM products WHERE id = ?', [id]);
    if (rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: 'Produk tidak ditemukan di database!',
      });
    }

    const current = rows[0];
    const updatedName = name !== undefined ? String(name).trim() : current.name;
    const updatedDescription =
      description !== undefined && description !== null
        ? String(description).trim()
        : (current.description || '');
    const updatedPrice =
      price !== undefined && price !== null && price !== ''
        ? Number(price)
        : Number(current.price);
    const updatedCategory = rawCategory !== undefined ? String(rawCategory).trim() : current.category;
    if (!updatedName || !updatedCategory) {
      return res.status(400).json({
        success: false,
        message: 'Nama dan kategori produk tidak boleh kosong!',
      });
    }

    if (Number.isNaN(updatedPrice) || updatedPrice < 0) {
      return res.status(400).json({
        success: false,
        message: 'Harga produk harus berupa angka yang valid!',
      });
    }

    // Cegah duplikasi nama dengan produk lain (case-insensitive)
    const [duplicateRows] = await pool.query(
      'SELECT id FROM products WHERE LOWER(TRIM(name)) = LOWER(?) AND id != ? LIMIT 1',
      [updatedName, current.id]
    );
    if (duplicateRows.length > 0) {
      return res.status(400).json({
        success: false,
        message: `Nama menu "${updatedName}" sudah digunakan oleh produk lain!`,
      });
    }

    let updatedImage = current.image || '';
    if (image !== undefined && image !== null) {
      const processed = await processMenuImage(image);
      // Jika upload foto baru dan foto lama tersimpan di server, hapus foto lama
      if (processed !== current.image && current.image && current.image.startsWith('/uploads/products/')) {
        removeUploadedImageFile(current.image);
      }
      updatedImage = processed;
    }

    const parsedSortOrder =
      sortOrderRaw !== undefined && sortOrderRaw !== null && !Number.isNaN(Number(sortOrderRaw))
        ? Math.max(1, Math.round(Number(sortOrderRaw)))
        : (Number(current.sort_order) > 0 ? Number(current.sort_order) : current.id);

    await pool.query(
      'UPDATE products SET name = ?, description = ?, price = ?, category = ?, image = ?, sort_order = ? WHERE id = ?',
      [updatedName, updatedDescription, updatedPrice, updatedCategory, updatedImage, parsedSortOrder, current.id]
    );

    return res.status(200).json({
      success: true,
      message: 'Produk berhasil diperbarui di database',
      data: {
        id: current.id,
        name: updatedName,
        description: updatedDescription,
        price: updatedPrice,
        category: updatedCategory,
        image: updatedImage,
        sort_order: parsedSortOrder,
      },
    });
  } catch (error) {
    console.error('Error saat memperbarui produk:', error);
    return res.status(500).json({
      success: false,
      message: 'Gagal memperbarui produk di database',
    });
  }
}

/**
 * Controller: Hapus produk dari MariaDB
 */
async function deleteProduct(req, res) {
  try {
    const { id } = req.params;
    const [rows] = await pool.query('SELECT image FROM products WHERE id = ?', [id]);
    const oldImage = rows.length > 0 ? rows[0].image : null;

    const [result] = await pool.query('DELETE FROM products WHERE id = ?', [id]);

    if (result.affectedRows === 0) {
      return res.status(404).json({
        success: false,
        message: 'Produk tidak ditemukan di database!',
      });
    }

    if (oldImage) {
      removeUploadedImageFile(oldImage);
    }

    return res.status(200).json({
      success: true,
      message: 'Produk berhasil dihapus dari database',
    });
  } catch (error) {
    console.error('Error saat menghapus produk:', error);
    return res.status(500).json({
      success: false,
      message: 'Gagal menghapus produk dari database',
    });
  }
}

/**
 * Controller: Simpan urutan menu baru (sort_order) secara atomik
 */
async function reorderProducts(req, res) {
  let connection;
  try {
    await ensureProductSortOrderColumn();
    const { orderedIds } = req.body || {};

    if (!Array.isArray(orderedIds) || orderedIds.length === 0) {
      return res.status(400).json({
        success: false,
        message: 'Field orderedIds (array ID menu) wajib diisi!',
      });
    }

    const requestedIds = [];
    const seen = new Set();
    for (const rawId of orderedIds) {
      const idNum = Number(rawId);
      if (!Number.isInteger(idNum) || idNum <= 0) {
        return res.status(400).json({
          success: false,
          message: 'Semua item di orderedIds harus berupa ID numerik yang valid!',
        });
      }
      if (!seen.has(idNum)) {
        seen.add(idNum);
        requestedIds.push(idNum);
      }
    }

    connection = await pool.getConnection();
    await connection.beginTransaction();

    const [existingRows] = await connection.query(
      'SELECT id FROM products ORDER BY CASE WHEN sort_order > 0 THEN 0 ELSE 1 END ASC, sort_order ASC, id ASC'
    );
    const existingSet = new Set(existingRows.map((r) => Number(r.id)));

    const finalOrder = [];
    for (const idNum of requestedIds) {
      if (existingSet.has(idNum)) {
        finalOrder.push(idNum);
      }
    }
    for (const row of existingRows) {
      const idNum = Number(row.id);
      if (!seen.has(idNum)) {
        finalOrder.push(idNum);
      }
    }

    for (let i = 0; i < finalOrder.length; i++) {
      await connection.query('UPDATE products SET sort_order = ? WHERE id = ?', [
        i + 1,
        finalOrder[i],
      ]);
    }

    await connection.commit();
    connection.release();
    connection = null;

    const [updatedRows] = await pool.query(
      'SELECT * FROM products ORDER BY CASE WHEN sort_order > 0 THEN 0 ELSE 1 END ASC, sort_order ASC, id ASC'
    );

    return res.status(200).json({
      success: true,
      message: 'Urutan menu berhasil diperbarui di database',
      data: updatedRows,
    });
  } catch (error) {
    if (connection) {
      try {
        await connection.rollback();
      } catch (_) {}
      connection.release();
    }
    console.error('Error saat mengubah urutan produk:', error);
    return res.status(500).json({
      success: false,
      message: 'Gagal memperbarui urutan menu di database',
    });
  }
}

module.exports = {
  DEFAULT_PRODUCT_CATEGORIES,
  getAllProducts,
  createProduct,
  updateProduct,
  reorderProducts,
  deleteProduct,
};
