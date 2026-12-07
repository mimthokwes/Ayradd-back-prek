const mysql = require('mysql2/promise');

// Buat connection pool ke MariaDB / MySQL
const pool = mysql.createPool({
  host: process.env.DB_HOST || '127.0.0.1',
  port: Number(process.env.DB_PORT) || 3306,
  user: process.env.DB_USER || 'root',
  password: process.env.DB_PASSWORD || '',
  database: process.env.DB_NAME || 'prekduadara_db',
  waitForConnections: true,
  connectionLimit: 10,
  queueLimit: 0,
});

/**
 * Fungsi untuk menguji koneksi database MariaDB
 */
async function testDbConnection() {
  try {
    const connection = await pool.getConnection();
    console.log('✅ Berhasil terhubung ke database MariaDB (Laragon)!');
    connection.release();
    return true;
  } catch (error) {
    console.warn('⚠️  Peringatan: Belum dapat terhubung ke MariaDB (Laragon).');
    console.warn('   Pastikan Laragon sudah diklik "Start All".');
    console.warn(`   Detail error: ${error.message}`);
    return false;
  }
}

/**
 * Helper: Tambahkan kolom ke tabel jika belum ada (idempotent, aman untuk data lama)
 */
async function ensureColumn(tableName, columnName, alterSql) {
  const [cols] = await pool.query(`SHOW COLUMNS FROM \`${tableName}\` LIKE ?`, [columnName]);
  if (cols.length === 0) {
    await pool.query(alterSql);
    console.log(`   ➕ Kolom '${tableName}.${columnName}' ditambahkan.`);
  }
}

/**
 * Auto-migration ringan saat startup: pastikan semua tabel & kolom terbaru tersedia
 */
async function runAutoMigrations() {
  try {
    // 1. Pastikan seluruh tabel dari database/schema.sql tersedia
    await pool.query(`
      CREATE TABLE IF NOT EXISTS users (
        id INT AUTO_INCREMENT PRIMARY KEY,
        name VARCHAR(100) NOT NULL,
        email VARCHAR(100) NOT NULL UNIQUE,
        password VARCHAR(255) NOT NULL,
        role ENUM('owner', 'manager') DEFAULT 'owner',
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);

    await pool.query(`
      CREATE TABLE IF NOT EXISTS kasir (
        id INT AUTO_INCREMENT PRIMARY KEY,
        cashier_code VARCHAR(20) NOT NULL UNIQUE,
        name VARCHAR(100) NOT NULL,
        role_title VARCHAR(50) DEFAULT 'Kasir',
        shift VARCHAR(50) DEFAULT 'Shift Pagi (08:00 - 12:00)',
        passkey VARCHAR(6) NOT NULL DEFAULT '123456',
        passkey_version INT NOT NULL DEFAULT 1,
        status_live ENUM('Aktif Melayani', 'Standby / Rehat', 'Selesai Shift / Off') DEFAULT 'Aktif Melayani',
        is_active BOOLEAN DEFAULT TRUE,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);

    await pool.query(`
      CREATE TABLE IF NOT EXISTS products (
        id INT AUTO_INCREMENT PRIMARY KEY,
        name VARCHAR(150) NOT NULL,
        description VARCHAR(255) DEFAULT '',
        price INT NOT NULL,
        category VARCHAR(50) DEFAULT 'Paket Menu',
        image VARCHAR(255) DEFAULT '',
        sort_order INT NOT NULL DEFAULT 0,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);

    await pool.query(`
      CREATE TABLE IF NOT EXISTS stocks (
        id INT AUTO_INCREMENT PRIMARY KEY,
        name VARCHAR(150) NOT NULL,
        category VARCHAR(100) NOT NULL DEFAULT 'Bumbu & Sambal',
        stock DECIMAL(10,2) NOT NULL DEFAULT 0,
        unit VARCHAR(20) NOT NULL,
        min_stock DECIMAL(10,2) NOT NULL DEFAULT 0,
        status ENUM('Aman', 'Menipis', 'Kritis') DEFAULT 'Aman',
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
      )
    `);

    await pool.query(`
      CREATE TABLE IF NOT EXISTS transactions (
        id INT AUTO_INCREMENT PRIMARY KEY,
        trx_code VARCHAR(50) NOT NULL UNIQUE,
        time VARCHAR(10) NOT NULL,
        cashier VARCHAR(100) NOT NULL,
        order_type VARCHAR(20) NOT NULL DEFAULT 'dine_in',
        subtotal INT NOT NULL DEFAULT 0,
        packaging_fee INT NOT NULL DEFAULT 0,
        rounding_amount INT NOT NULL DEFAULT 0,
        total INT NOT NULL,
        cash_received INT DEFAULT NULL,
        change_amount INT DEFAULT NULL,
        payment_method VARCHAR(50) NOT NULL,
        notes TEXT DEFAULT NULL,
        status VARCHAR(50) DEFAULT 'Selesai',
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);

    await pool.query(`
      CREATE TABLE IF NOT EXISTS transaction_items (
        id INT AUTO_INCREMENT PRIMARY KEY,
        transaction_id INT NOT NULL,
        product_name VARCHAR(150) NOT NULL,
        sambal VARCHAR(50) DEFAULT NULL,
        price INT NOT NULL,
        quantity INT NOT NULL,
        subtotal INT NOT NULL,
        FOREIGN KEY (transaction_id) REFERENCES transactions(id) ON DELETE CASCADE
      )
    `);

    await pool.query(`
      CREATE TABLE IF NOT EXISTS store_settings (
        id INT PRIMARY KEY DEFAULT 1,
        nama_warung VARCHAR(255) DEFAULT 'Ayam Geprek PrekDuaDara - Cabang',
        slogan VARCHAR(255) DEFAULT 'Spesial Ayam Geprek Cobek & Sambal Uleg Asli',
        alamat TEXT,
        whatsapp VARCHAR(50) DEFAULT '0812*********',
        email_resto VARCHAR(100) DEFAULT 'halo.cabang@prekduadara.id',
        nib VARCHAR(50) DEFAULT '9120003491824',
        jam_buka_weekday VARCHAR(20) DEFAULT '09:30 WIB',
        jam_tutup_weekday VARCHAR(20) DEFAULT '22:00 WIB',
        jam_buka_weekend VARCHAR(20) DEFAULT '09:00 WIB',
        jam_tutup_weekend VARCHAR(20) DEFAULT '23:00 WIB',
        active_days VARCHAR(100) NOT NULL DEFAULT '1,2,3,4,5,6,7',
        auto_close_kasir BOOLEAN DEFAULT FALSE,
        istirahat_sore BOOLEAN DEFAULT FALSE,
        pajak_persen VARCHAR(10) DEFAULT '0',
        pajak_tipe VARCHAR(20) DEFAULT 'termasuk',
        biaya_kemasan VARCHAR(20) DEFAULT '2.000',
        aturan_pembulatan VARCHAR(100) DEFAULT 'Kelipatan Rp 500 terdekat',
        cetak_logo BOOLEAN DEFAULT TRUE,
        cetak_alamat BOOLEAN DEFAULT TRUE,
        nomor_antrian_besar BOOLEAN DEFAULT TRUE,
        kode_qris_dinamis BOOLEAN DEFAULT TRUE,
        pesan_footer TEXT,
        auto_print_lunas BOOLEAN DEFAULT TRUE,
        channel_tunai BOOLEAN DEFAULT TRUE,
        channel_qris BOOLEAN DEFAULT TRUE,
        channel_edc BOOLEAN DEFAULT TRUE,
        channel_ojol BOOLEAN DEFAULT TRUE,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
      )
    `);

    await pool.query(`
      CREATE TABLE IF NOT EXISTS market_trend_settings (
        id INT PRIMARY KEY DEFAULT 1,
        active_trend VARCHAR(50) DEFAULT 'auto',
        auto_detect_cycle BOOLEAN DEFAULT TRUE,
        target_safe_days INT DEFAULT 4,
        notes VARCHAR(255) DEFAULT '',
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
      )
    `);

    await pool.query(`
      CREATE TABLE IF NOT EXISTS otp_verifications (
        id INT AUTO_INCREMENT PRIMARY KEY,
        email VARCHAR(100) NOT NULL,
        otp_code VARCHAR(6) NOT NULL,
        type VARCHAR(50) NOT NULL,
        target_data TEXT NULL,
        expires_at DATETIME NOT NULL,
        is_used BOOLEAN DEFAULT FALSE,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        INDEX idx_email_type (email, type),
        INDEX idx_expires (expires_at)
      )
    `);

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

    // 2. Pastikan kolom tambahan pada tabel lama tersedia tanpa menghapus data eksisting
    await ensureColumn(
      'transactions',
      'order_type',
      "ALTER TABLE transactions ADD COLUMN order_type VARCHAR(20) NOT NULL DEFAULT 'dine_in' AFTER cashier"
    );
    await ensureColumn(
      'transactions',
      'subtotal',
      'ALTER TABLE transactions ADD COLUMN subtotal INT NOT NULL DEFAULT 0 AFTER order_type'
    );
    await ensureColumn(
      'transactions',
      'packaging_fee',
      'ALTER TABLE transactions ADD COLUMN packaging_fee INT NOT NULL DEFAULT 0 AFTER subtotal'
    );
    await ensureColumn(
      'transactions',
      'rounding_amount',
      'ALTER TABLE transactions ADD COLUMN rounding_amount INT NOT NULL DEFAULT 0 AFTER packaging_fee'
    );
    await ensureColumn(
      'transactions',
      'cash_received',
      'ALTER TABLE transactions ADD COLUMN cash_received INT NULL DEFAULT NULL AFTER total'
    );
    await ensureColumn(
      'transactions',
      'change_amount',
      'ALTER TABLE transactions ADD COLUMN change_amount INT NULL DEFAULT NULL AFTER cash_received'
    );
    await ensureColumn(
      'transactions',
      'notes',
      'ALTER TABLE transactions ADD COLUMN notes TEXT NULL DEFAULT NULL AFTER payment_method'
    );
    await ensureColumn(
      'kasir',
      'passkey',
      "ALTER TABLE kasir ADD COLUMN passkey VARCHAR(6) NOT NULL DEFAULT '123456' AFTER shift"
    );
    await pool.query(
      "UPDATE kasir SET passkey = '123456' WHERE passkey IS NULL OR passkey = '' OR CHAR_LENGTH(passkey) != 6"
    );
    await ensureColumn(
      'kasir',
      'passkey_version',
      'ALTER TABLE kasir ADD COLUMN passkey_version INT NOT NULL DEFAULT 1 AFTER passkey'
    );
    await pool.query(
      'UPDATE kasir SET passkey_version = 1 WHERE passkey_version IS NULL OR passkey_version < 1'
    );
    await ensureColumn(
      'products',
      'sort_order',
      'ALTER TABLE products ADD COLUMN sort_order INT NOT NULL DEFAULT 0 AFTER image'
    );
    await pool.query(
      'UPDATE products SET sort_order = id WHERE sort_order = 0 OR sort_order IS NULL'
    );
    await ensureColumn(
      'transaction_items',
      'sambal',
      'ALTER TABLE transaction_items ADD COLUMN sambal VARCHAR(50) NULL DEFAULT NULL AFTER product_name'
    );

    const [stockCategoryCols] = await pool.query("SHOW COLUMNS FROM `stocks` LIKE 'category'");
    if (stockCategoryCols.length === 0) {
      await pool.query(
        "ALTER TABLE stocks ADD COLUMN category VARCHAR(100) NOT NULL DEFAULT 'Bumbu & Sambal' AFTER name"
      );
      console.log("   ➕ Kolom 'stocks.category' ditambahkan.");
      await pool.query(`
        UPDATE stocks SET category = CASE
          WHEN LOWER(name) REGEXP 'ayam|telur|tahu|tempe|jamur|daging|ikan|bebek' THEN 'Protein & Unggas'
          WHEN LOWER(name) REGEXP 'minyak|tepung|beras' THEN 'Tepung & Minyak'
          WHEN LOWER(name) REGEXP 'teh|gula|kopi|susu|sirup|keju|mozzarella|minum|pelengkap' THEN 'Minuman & Pelengkap'
          WHEN LOWER(name) REGEXP 'kemasan|box|cup|plastik|sedotan|kertas|sendok|bungkus' THEN 'Kemasan / Box'
          ELSE 'Bumbu & Sambal'
        END
      `);
    } else if (String(stockCategoryCols[0].Type || '').toLowerCase().startsWith('enum')) {
      await pool.query(
        "ALTER TABLE stocks MODIFY COLUMN category VARCHAR(100) NOT NULL DEFAULT 'Bumbu & Sambal'"
      );
      console.log("   🔄 Kolom 'stocks.category' diperbarui ke VARCHAR(100).");
    }

    await ensureColumn(
      'store_settings',
      'active_days',
      "ALTER TABLE store_settings ADD COLUMN active_days VARCHAR(100) NOT NULL DEFAULT '1,2,3,4,5,6,7' AFTER jam_tutup_weekend"
    );
    await ensureColumn(
      'store_settings',
      'auto_close_kasir',
      'ALTER TABLE store_settings ADD COLUMN auto_close_kasir BOOLEAN DEFAULT FALSE AFTER active_days'
    );
    await ensureColumn(
      'store_settings',
      'istirahat_sore',
      'ALTER TABLE store_settings ADD COLUMN istirahat_sore BOOLEAN DEFAULT FALSE AFTER auto_close_kasir'
    );
    await pool.query(
      "UPDATE store_settings SET active_days = '1,2,3,4,5,6,7' WHERE active_days IS NULL"
    );

    console.log('✅ Auto-migration database selesai (seluruh tabel & kolom sinkron).');
    return true;
  } catch (error) {
    console.warn('⚠️  Peringatan auto-migration database:', error.message);
    return false;
  }
}

module.exports = {
  pool,
  testDbConnection,
  runAutoMigrations,
};
