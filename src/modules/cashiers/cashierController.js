const { pool } = require('../../config/db');
const { verifyAccessToken } = require('../../config/jwt');

let kasirPasskeyEnsured = false;

/**
 * Pastikan kolom kasir.passkey & kasir.passkey_version tersedia untuk skema database lama.
 */
async function ensureKasirPasskeyColumn() {
  if (kasirPasskeyEnsured) return;
  try {
    const [cols] = await pool.query("SHOW COLUMNS FROM `kasir` LIKE 'passkey'");
    if (cols.length === 0) {
      await pool.query(
        "ALTER TABLE kasir ADD COLUMN passkey VARCHAR(6) NOT NULL DEFAULT '123456' AFTER shift"
      );
    }
    await pool.query(
      "UPDATE kasir SET passkey = '123456' WHERE passkey IS NULL OR passkey = '' OR CHAR_LENGTH(passkey) != 6"
    );
    const [versionCols] = await pool.query(
      "SHOW COLUMNS FROM `kasir` LIKE 'passkey_version'"
    );
    if (versionCols.length === 0) {
      await pool.query(
        'ALTER TABLE kasir ADD COLUMN passkey_version INT NOT NULL DEFAULT 1 AFTER passkey'
      );
    }
    await pool.query(
      'UPDATE kasir SET passkey_version = 1 WHERE passkey_version IS NULL OR passkey_version < 1'
    );
    kasirPasskeyEnsured = true;
  } catch (error) {
    console.warn('Gagal memastikan kolom passkey kasir:', error.message);
  }
}

/**
 * Cek apakah request menyertakan JWT Admin yang valid (untuk menampilkan passkey di Web Admin
 * dan mengizinkan toggle status live langsung dari dashboard admin).
 */
function hasValidAdminAuth(req) {
  const authHeader = req.headers['authorization'] || req.headers['Authorization'];
  if (!authHeader || typeof authHeader !== 'string') return false;
  const parts = authHeader.split(' ');
  if (parts.length !== 2 || parts[0] !== 'Bearer') return false;
  try {
    verifyAccessToken(parts[1]);
    return true;
  } catch {
    return false;
  }
}

function isValidSixDigitPasskey(value) {
  return typeof value === 'string' && /^\d{6}$/.test(value.trim());
}

/**
 * Helper: Cek apakah waktu saat ini masuk dalam rentang jam shift
 */
function isCurrentTimeWithinShift(shiftStr) {
  if (!shiftStr) return false;
  const s = shiftStr.toLowerCase();
  if (s.includes('off') || s.includes('libur')) return false;

  const match = s.match(/(\d{1,2})[:.](\d{2})\s*-\s*(\d{1,2})[:.](\d{2})/);
  const now = new Date();
  const nowTotal = now.getHours() * 60 + now.getMinutes();

  if (!match) {
    const nowH = now.getHours();
    if (s.includes('pagi')) return nowH >= 8 && nowH < 12;
    if (s.includes('siang')) return nowH >= 12 && nowH < 17;
    if (s.includes('malam')) return nowH >= 17 && nowH < 22;
    return false;
  }

  const startTotal = parseInt(match[1], 10) * 60 + parseInt(match[2], 10);
  const endTotal = parseInt(match[3], 10) * 60 + parseInt(match[4], 10);

  if (startTotal <= endTotal) {
    return nowTotal >= startTotal && nowTotal < endTotal;
  } else {
    return nowTotal >= startTotal || nowTotal < endTotal;
  }
}

/**
 * Controller: Ambil daftar staf kasir dari tabel MariaDB `kasir`
 */
async function getAllCashiers(req, res) {
  try {
    await ensureKasirPasskeyColumn();
    const includePasskey = hasValidAdminAuth(req);
    const [rows] = await pool.query('SELECT * FROM kasir ORDER BY id ASC');
    
    const formatted = rows.map((c) => {
      const isActive = Boolean(c.is_active);
      let statusLive = c.status_live || 'Standby / Rehat';

      if (!isActive) {
        statusLive = 'Selesai Shift / Off';
      } else if (statusLive === 'Selesai Shift / Off') {
        statusLive = 'Standby / Rehat';
      }

      return {
        id: c.cashier_code,
        dbId: c.id,
        name: c.name,
        roleTitle: c.role_title || 'Kasir',
        shift: c.shift,
        ...(includePasskey ? { passkey: c.passkey || '123456' } : {}),
        passkeyVersion: Number(c.passkey_version) || 1,
        statusLive,
        isActive,
        createdAt: c.created_at,
      };
    });

    return res.status(200).json({
      success: true,
      message: 'Berhasil mengambil daftar staf kasir dari tabel kasir',
      data: formatted,
    });
  } catch (error) {
    console.error('Error saat mengambil staf kasir:', error);
    return res.status(500).json({
      success: false,
      message: 'Gagal mengambil data staf kasir dari database',
    });
  }
}

/**
 * Controller: Tambah staf kasir baru (hanya nama kasir dan shift)
 */
async function createCashier(req, res) {
  try {
    await ensureKasirPasskeyColumn();
    const {
      cashier_code: requestedCode,
      name,
      role_title: roleTitle,
      shift,
      passkey,
      status_live: statusLive,
      is_active: isActive,
    } = req.body;

    if (!name || String(name).trim() === '') {
      return res.status(400).json({
        success: false,
        message: 'Nama kasir wajib diisi!',
      });
    }

    const cleanPasskey = passkey !== undefined && passkey !== null ? String(passkey).trim() : '';
    if (!isValidSixDigitPasskey(cleanPasskey)) {
      return res.status(400).json({
        success: false,
        message: 'Passkey kasir wajib berupa 6 digit angka!',
      });
    }

    // Hitung nomor kode kasir berikutnya (misal: #KSR-004) jika tidak dikirim dari form
    let cashierCode = requestedCode ? String(requestedCode).trim().toUpperCase() : '';
    if (cashierCode && !cashierCode.startsWith('#')) {
      cashierCode = `#${cashierCode}`;
    }
    if (!cashierCode) {
      const [[countResult]] = await pool.query('SELECT COUNT(*) as count FROM kasir');
      cashierCode = `#KSR-${String(countResult.count + 1).padStart(3, '0')}`;
    }

    const cleanRole = roleTitle && String(roleTitle).trim() ? String(roleTitle).trim() : 'Kasir';
    const cleanShift = shift || 'Shift Pagi (08:00 - 12:00)';
    const activeFlag = isActive !== undefined ? Boolean(isActive) : true;
    const initialStatus = !activeFlag
      ? 'Selesai Shift / Off'
      : statusLive && statusLive !== 'Selesai Shift / Off'
        ? statusLive
        : 'Standby / Rehat';

    const [result] = await pool.query(
      'INSERT INTO kasir (cashier_code, name, role_title, shift, passkey, passkey_version, status_live, is_active) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      [
        cashierCode,
        String(name).trim(),
        cleanRole,
        cleanShift,
        cleanPasskey,
        1,
        initialStatus,
        activeFlag,
      ]
    );

    return res.status(201).json({
      success: true,
      message: `Kasir '${name}' berhasil didaftarkan ke sistem!`,
      data: {
        id: cashierCode,
        dbId: result.insertId,
        name: String(name).trim(),
        roleTitle: cleanRole,
        shift: cleanShift,
        ...(hasValidAdminAuth(req) ? { passkey: cleanPasskey } : {}),
        passkeyVersion: 1,
        statusLive: initialStatus,
        isActive: activeFlag,
      },
    });
  } catch (error) {
    console.error('Error saat menambah staf kasir:', error);
    return res.status(500).json({
      success: false,
      message: 'Gagal menambahkan staf kasir ke database',
    });
  }
}

/**
 * Controller: Saklar aktifkan / nonaktifkan akses kasir
 */
async function toggleCashierStatus(req, res) {
  try {
    const { id } = req.params;

    const [rows] = await pool.query(
      'SELECT * FROM kasir WHERE cashier_code = ? OR id = ?',
      [id, id]
    );

    if (rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: 'Staf kasir tidak ditemukan!',
      });
    }

    const current = rows[0];
    const newStatus = !current.is_active;

    let newStatusLive = req.body?.status_live;
    if (!newStatus) {
      newStatusLive = 'Selesai Shift / Off';
    } else if (!newStatusLive || newStatusLive === 'Selesai Shift / Off') {
      newStatusLive =
        current.status_live === 'Aktif Melayani'
          ? 'Aktif Melayani'
          : 'Standby / Rehat';
    }

    await pool.query('UPDATE kasir SET is_active = ?, status_live = ? WHERE id = ?', [
      newStatus,
      newStatusLive,
      current.id,
    ]);

    return res.status(200).json({
      success: true,
      message: `Status akses untuk ${current.name} berhasil diubah`,
      data: {
        id: current.cashier_code,
        isActive: newStatus,
        statusLive: newStatusLive,
      },
    });
  } catch (error) {
    console.error('Error saat toggle status kasir:', error);
    return res.status(500).json({
      success: false,
      message: 'Gagal mengubah status kasir',
    });
  }
}

/**
 * Controller: Hapus staf kasir
 */
async function deleteCashier(req, res) {
  try {
    const { id } = req.params;

    const [result] = await pool.query(
      'DELETE FROM kasir WHERE cashier_code = ? OR id = ?',
      [id, id]
    );

    if (result.affectedRows === 0) {
      return res.status(404).json({
        success: false,
        message: 'Staf kasir tidak ditemukan!',
      });
    }

    return res.status(200).json({
      success: true,
      message: 'Staf kasir berhasil dihapus dari database',
    });
  } catch (error) {
    console.error('Error saat menghapus staf kasir:', error);
    return res.status(500).json({
      success: false,
      message: 'Gagal menghapus staf kasir',
    });
  }
}

/**
 * Controller: Update data staf kasir
 */
async function updateCashier(req, res) {
  try {
    await ensureKasirPasskeyColumn();
    const { id } = req.params;
    const { name, role_title, shift, passkey, status_live, is_active } = req.body;

    const [rows] = await pool.query('SELECT * FROM kasir WHERE cashier_code = ? OR id = ?', [id, id]);
    if (rows.length === 0) {
      return res.status(404).json({ success: false, message: 'Staf kasir tidak ditemukan!' });
    }

    const current = rows[0];
    const updatedName = name !== undefined ? String(name).trim() : current.name;
    const updatedRole = role_title !== undefined ? String(role_title).trim() : current.role_title;
    const updatedShift = shift !== undefined ? String(shift).trim() : current.shift;
    const updatedActive = is_active !== undefined ? Boolean(is_active) : Boolean(current.is_active);
    let updatedStatus = status_live !== undefined ? String(status_live).trim() : current.status_live;

    const currentPasskey = String(current.passkey || '123456').trim();
    let updatedPasskey = currentPasskey;
    if (passkey !== undefined && passkey !== null && String(passkey).trim() !== '') {
      const cleanPasskey = String(passkey).trim();
      if (!isValidSixDigitPasskey(cleanPasskey)) {
        return res.status(400).json({
          success: false,
          message: 'Passkey kasir wajib berupa 6 digit angka!',
        });
      }
      updatedPasskey = cleanPasskey;
    }

    const passkeyChanged = updatedPasskey !== currentPasskey;
    const currentPasskeyVersion = Number(current.passkey_version) || 1;
    const updatedPasskeyVersion = passkeyChanged
      ? currentPasskeyVersion + 1
      : currentPasskeyVersion;

    // Saat admin mengganti passkey, sesi aktif kasir di aplikasi POS harus berakhir;
    // jika akun aktif, status tidak boleh bernilai 'Selesai Shift / Off'
    if (!updatedActive) {
      updatedStatus = 'Selesai Shift / Off';
    } else if (passkeyChanged || updatedStatus === 'Selesai Shift / Off') {
      updatedStatus = 'Standby / Rehat';
    }

    await pool.query(
      'UPDATE kasir SET name = ?, role_title = ?, shift = ?, passkey = ?, passkey_version = ?, status_live = ?, is_active = ? WHERE id = ?',
      [
        updatedName,
        updatedRole,
        updatedShift,
        updatedPasskey,
        updatedPasskeyVersion,
        updatedStatus,
        updatedActive,
        current.id,
      ]
    );

    return res.status(200).json({
      success: true,
      message: passkeyChanged
        ? `Passkey kasir ${updatedName} diperbarui dan sesi aktif kasir dikeluarkan!`
        : `Data kasir ${updatedName} berhasil diperbarui!`,
      data: {
        id: current.cashier_code,
        dbId: current.id,
        name: updatedName,
        roleTitle: updatedRole,
        shift: updatedShift,
        ...(hasValidAdminAuth(req) ? { passkey: updatedPasskey } : {}),
        passkeyVersion: updatedPasskeyVersion,
        passkeyChanged,
        forceLogout: passkeyChanged,
        statusLive: updatedStatus,
        isActive: updatedActive,
      },
    });
  } catch (error) {
    console.error('Error saat mengupdate kasir:', error);
    return res.status(500).json({ success: false, message: 'Gagal mengupdate staf kasir' });
  }
}

/**
 * Controller: Kasir login dari aplikasi (Flutter POS)
 * Mengubah status_live kasir yang login menjadi 'Aktif Melayani',
 * dan kasir lain yang aktif menjadi 'Standby / Rehat'.
 */
async function loginCashier(req, res) {
  try {
    await ensureKasirPasskeyColumn();
    const { cashier, id, passkey } = req.body;
    const identifier = cashier || id;

    if (!identifier) {
      return res.status(400).json({
        success: false,
        message: 'Nama atau kode kasir wajib diberikan!',
      });
    }

    const clean = String(identifier).trim().toLowerCase();

    // Cari kasir yang sesuai
    const [rows] = await pool.query('SELECT * FROM kasir WHERE is_active = 1');
    const matched = rows.find((c) => {
      const cName = c.name.toLowerCase();
      const cCode = c.cashier_code.toLowerCase();
      return (
        cName === clean ||
        cCode === clean ||
        cName.includes(clean) ||
        clean.includes(cName)
      );
    });

    if (!matched) {
      return res.status(404).json({
        success: false,
        message: `Staf kasir '${identifier}' tidak ditemukan atau sedang dinonaktifkan!`,
      });
    }

    const isAdminOverride = hasValidAdminAuth(req) && passkey === undefined;
    if (!isAdminOverride) {
      const cleanPasskey =
        passkey !== undefined && passkey !== null ? String(passkey).trim() : '';
      if (!isValidSixDigitPasskey(cleanPasskey)) {
        return res.status(400).json({
          success: false,
          message: 'Passkey wajib berupa 6 digit angka!',
        });
      }

      const expectedPasskey = String(matched.passkey || '123456').trim();
      if (cleanPasskey !== expectedPasskey) {
        return res.status(401).json({
          success: false,
          message: 'Passkey salah! Periksa kembali 6 digit passkey kasir Anda.',
        });
      }
    }

    // Set kasir yang login menjadi 'Aktif Melayani'
    await pool.query(
      "UPDATE kasir SET status_live = 'Aktif Melayani' WHERE id = ?",
      [matched.id]
    );

    return res.status(200).json({
      success: true,
      message: `Kasir ${matched.name} berhasil login dan berstatus Aktif Melayani`,
      data: {
        id: matched.cashier_code,
        name: matched.name,
        shift: matched.shift,
        passkeyVersion: Number(matched.passkey_version) || 1,
        statusLive: 'Aktif Melayani',
      },
    });
  } catch (error) {
    console.error('Error saat login kasir:', error);
    return res.status(500).json({
      success: false,
      message: 'Gagal memproses login kasir',
    });
  }
}

/**
 * Controller: Kasir logout / tutup shift dari aplikasi
 */
async function logoutCashier(req, res) {
  try {
    const { cashier, id } = req.body;
    const identifier = cashier || id;

    if (identifier) {
      const clean = String(identifier).trim().toLowerCase();
      const [rows] = await pool.query('SELECT * FROM kasir WHERE is_active = 1');
      const matched = rows.find((c) => {
        const cName = c.name.toLowerCase();
        const cCode = c.cashier_code.toLowerCase();
        return (
          cName === clean ||
          cCode === clean ||
          cName.includes(clean) ||
          clean.includes(cName)
        );
      });

      if (matched) {
        // HANYA ubah status kasir yang logout ini menjadi 'Standby / Rehat'
        await pool.query(
          "UPDATE kasir SET status_live = 'Standby / Rehat' WHERE id = ?",
          [matched.id]
        );

        return res.status(200).json({
          success: true,
          message: `Kasir ${matched.name} berhasil logout dan berstatus Standby / Rehat`,
          data: {
            id: matched.cashier_code,
            name: matched.name,
            statusLive: 'Standby / Rehat',
          },
        });
      }
    }

    // Jika tidak ada kasir spesifik yang dikirim (misal Tutup Shift Paksa dari Web Dashboard):
    await pool.query(
      "UPDATE kasir SET status_live = 'Standby / Rehat' WHERE is_active = 1"
    );

    return res.status(200).json({
      success: true,
      message: 'Sesi kasir berhasil ditutup, seluruh kasir berstatus Standby / Rehat',
    });
  } catch (error) {
    console.error('Error saat logout kasir:', error);
    return res.status(500).json({
      success: false,
      message: 'Gagal memproses logout kasir',
    });
  }
}

module.exports = {
  getAllCashiers,
  createCashier,
  updateCashier,
  toggleCashierStatus,
  deleteCashier,
  loginCashier,
  logoutCashier,
};
