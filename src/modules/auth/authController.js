const crypto = require('crypto');
const bcrypt = require('bcrypt');
const { OAuth2Client } = require('google-auth-library');
const { pool } = require('../../config/db');
const {
  generateAccessToken,
  generateRefreshToken,
  verifyRefreshToken,
} = require('../../config/jwt');
const emailService = require('../../services/emailService');

const BCRYPT_SALT_ROUNDS = 10;

function isBcryptHash(value) {
  return typeof value === 'string' && /^\$2[aby]\$\d{2}\$.{53}$/.test(value);
}

async function hashPassword(plainText) {
  return bcrypt.hash(String(plainText), BCRYPT_SALT_ROUNDS);
}

async function verifyUserPassword(user, plainPassword) {
  if (!user?.password || typeof plainPassword !== 'string') return false;

  if (isBcryptHash(user.password)) {
    return bcrypt.compare(plainPassword, user.password);
  }

  // Kompatibilitas akun lama yang masih plaintext: verifikasi lalu upgrade ke hash bcrypt
  if (user.password === plainPassword) {
    const upgradedHash = await hashPassword(plainPassword);
    await pool.query('UPDATE users SET password = ? WHERE id = ?', [upgradedHash, user.id]);
    user.password = upgradedHash;
    return true;
  }

  return false;
}

// Migrasi otomatis password lama yang belum di-hash bcrypt di tabel users
async function migratePlaintextPasswords() {
  try {
    const [rows] = await pool.query('SELECT id, password FROM users');
    for (const row of rows) {
      if (row.password && !isBcryptHash(row.password)) {
        const hashed = await hashPassword(row.password);
        await pool.query('UPDATE users SET password = ? WHERE id = ?', [hashed, row.id]);
      }
    }
  } catch (err) {
    // Abaikan jika DB belum connect saat startup
  }
}

// Pastikan tabel otp_verifications siap digunakan di MariaDB
async function initOtpTable() {
  try {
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
  } catch (err) {
    // Abaikan jika DB belum connect saat startup, query akan retry saat request masuk
  }
}
void initOtpTable();
void migratePlaintextPasswords();

/**
 * Controller: Login User & Generate JWT (Access + Refresh Token) dari MariaDB
 */
async function login(req, res) {
  try {
    const { email, password } = req.body;

    if (!email || !password) {
      return res.status(400).json({
        success: false,
        message: 'Email dan password wajib diisi!',
      });
    }

    const cleanEmail = email.trim().toLowerCase();

    // Ambil user dari database MariaDB
    const [rows] = await pool.query('SELECT * FROM users WHERE email = ?', [cleanEmail]);

    if (rows.length === 0) {
      return res.status(401).json({
        success: false,
        message: 'Email atau password yang Anda masukkan salah!',
      });
    }

    const user = rows[0];

    // Cek kesesuaian password menggunakan bcrypt
    const isPasswordValid = await verifyUserPassword(user, password);
    if (!isPasswordValid) {
      return res.status(401).json({
        success: false,
        message: 'Email atau password yang Anda masukkan salah!',
      });
    }

    // Payload yang disimpan di dalam token JWT
    const tokenPayload = {
      id: user.id,
      name: user.name,
      email: user.email,
      role: user.role,
    };

    // Buat Access Token & Refresh Token
    const accessToken = generateAccessToken(tokenPayload);
    const refreshToken = generateRefreshToken({ id: user.id });

    return res.status(200).json({
      success: true,
      message: 'Login berhasil!',
      data: {
        user: {
          id: user.id,
          name: user.name,
          email: user.email,
          role: user.role,
        },
        accessToken,
        refreshToken,
        tokenType: 'Bearer',
      },
    });
  } catch (error) {
    console.error('Error saat login:', error);
    return res.status(500).json({
      success: false,
      message: 'Terjadi kesalahan pada server saat login.',
    });
  }
}

/**
 * Controller: Refresh Access Token menggunakan Refresh Token
 */
async function refreshToken(req, res) {
  try {
    const { refreshToken: incomingRefreshToken } = req.body;

    if (!incomingRefreshToken) {
      return res.status(400).json({
        success: false,
        message: 'Refresh token wajib disertakan!',
      });
    }

    // Verifikasi Refresh Token
    let decoded;
    try {
      decoded = verifyRefreshToken(incomingRefreshToken);
    } catch (err) {
      return res.status(403).json({
        success: false,
        message: 'Refresh token tidak valid atau telah kedaluwarsa! Silakan login ulang.',
      });
    }

    // Ambil data user dari database MariaDB berdasarkan ID token
    const [rows] = await pool.query('SELECT id, name, email, role FROM users WHERE id = ?', [decoded.id]);

    if (rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: 'User pemilik token tidak ditemukan di database!',
      });
    }

    const user = rows[0];

    // Generate access token baru
    const newAccessToken = generateAccessToken({
      id: user.id,
      name: user.name,
      email: user.email,
      role: user.role,
    });

    return res.status(200).json({
      success: true,
      message: 'Access token berhasil diperbarui!',
      data: {
        accessToken: newAccessToken,
        tokenType: 'Bearer',
      },
    });
  } catch (error) {
    console.error('Error saat refresh token:', error);
    return res.status(500).json({
      success: false,
      message: 'Terjadi kesalahan pada server saat memperbarui token.',
    });
  }
}

/**
 * Controller: Ambil profil user yang sedang login (Protected by JWT)
 */
async function getMe(req, res) {
  return res.status(200).json({
    success: true,
    message: 'Data sesi login valid',
    data: {
      user: req.user,
    },
  });
}

/**
 * Controller: Logout
 */
async function logout(req, res) {
  return res.status(200).json({
    success: true,
    message: 'Logout berhasil. Sesi telah diakhiri.',
  });
}

/**
 * Helper: Tentukan alamat Email Utama Owner penerima OTP persetujuan akses admin baru
 */
async function resolveOwnerApprovalEmail() {
  const envOwner = (process.env.OWNER_APPROVAL_EMAIL || '').trim().toLowerCase();
  if (envOwner) return envOwner;

  const envEmailUser = (process.env.EMAIL_USER || '').trim().toLowerCase();
  if (envEmailUser) return envEmailUser;

  const [primaryOwners] = await pool.query(
    `SELECT email FROM users WHERE role = 'owner' AND email != 'admin@gmail.com' ORDER BY id ASC LIMIT 1`
  );
  if (primaryOwners.length > 0 && primaryOwners[0].email) {
    return primaryOwners[0].email.trim().toLowerCase();
  }

  const [fallbackOwners] = await pool.query(
    `SELECT email FROM users WHERE role = 'owner' ORDER BY id ASC LIMIT 1`
  );
  if (fallbackOwners.length > 0 && fallbackOwners[0].email) {
    return fallbackOwners[0].email.trim().toLowerCase();
  }

  return null;
}

/**
 * Helper: Susun payload user + JWT Access/Refresh Token
 */
function buildAuthSessionResponse(user, picture = null) {
  const tokenPayload = {
    id: user.id,
    name: user.name,
    email: user.email,
    role: user.role,
    ...(picture ? { picture } : {}),
  };
  const accessToken = generateAccessToken(tokenPayload);
  const refreshToken = generateRefreshToken({ id: user.id });

  return {
    user: tokenPayload,
    accessToken,
    refreshToken,
    tokenType: 'Bearer',
  };
}

/**
 * Helper: Generate OTP 6 digit kriptografis, simpan ke DB, dan kirim ke Email Utama Owner
 */
async function createAndSendApprovalOtp({
  applicantEmail,
  applicantName,
  otpType,
  emailType,
  targetPayload,
}) {
  const ownerEmail = await resolveOwnerApprovalEmail();
  if (!ownerEmail) {
    return {
      ok: false,
      status: 503,
      message: 'Email Utama Owner belum dikonfigurasi di backend (.env OWNER_APPROVAL_EMAIL).',
    };
  }

  const [recent] = await pool.query(
    `SELECT id FROM otp_verifications
     WHERE email = ? AND type = ? AND is_used = FALSE
     AND created_at > DATE_SUB(NOW(), INTERVAL 60 SECOND)
     ORDER BY id DESC LIMIT 1`,
    [applicantEmail, otpType]
  );

  if (recent.length > 0) {
    return {
      ok: false,
      status: 429,
      message: 'Kode OTP persetujuan baru saja dikirim ke Admin. Silakan tunggu 60 detik sebelum meminta kode baru.',
    };
  }

  await pool.query(
    `UPDATE otp_verifications SET is_used = TRUE
     WHERE email = ? AND type = ? AND is_used = FALSE`,
    [applicantEmail, otpType]
  );

  const otpCode = crypto.randomInt(100000, 1000000).toString();
  await pool.query(
    `INSERT INTO otp_verifications (email, otp_code, type, target_data, expires_at)
     VALUES (?, ?, ?, ?, DATE_ADD(NOW(), INTERVAL 5 MINUTE))`,
    [applicantEmail, otpCode, otpType, JSON.stringify({ ...targetPayload, approverEmail: ownerEmail })]
  );

  const mailResult = await emailService.sendOtpEmail(ownerEmail, otpCode, emailType, {
    applicantName,
    applicantEmail,
  });

  return {
    ok: true,
    mailResult,
  };
}

/**
 * Controller: Request OTP untuk Pendaftaran (Sign Up) Admin Baru
 * OTP dikirim ke Email Utama Owner sebagai persetujuan.
 */
async function signupRequest(req, res) {
  try {
    await initOtpTable();
    const { name, email, password } = req.body;

    if (!name || !email || !password) {
      return res.status(400).json({
        success: false,
        message: 'Nama lengkap, email, dan kata sandi wajib diisi!',
      });
    }

    const cleanEmail = email.trim().toLowerCase();
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(cleanEmail)) {
      return res.status(400).json({
        success: false,
        message: 'Format email tidak valid!',
      });
    }

    if (password.length < 6) {
      return res.status(400).json({
        success: false,
        message: 'Kata sandi minimal 6 karakter!',
      });
    }

    // Periksa apakah email sudah terdaftar di tabel users
    const [existing] = await pool.query('SELECT id FROM users WHERE email = ?', [cleanEmail]);
    if (existing.length > 0) {
      return res.status(400).json({
        success: false,
        message: 'Email sudah terdaftar sebagai Admin! Silakan gunakan email lain atau langsung login.',
      });
    }

    const cleanName = name.trim();
    const hashedPassword = await hashPassword(password);
    const otpResult = await createAndSendApprovalOtp({
      applicantEmail: cleanEmail,
      applicantName: cleanName,
      otpType: 'signup',
      emailType: 'approval_signup',
      targetPayload: {
        name: cleanName,
        password: hashedPassword,
        role: 'owner',
      },
    });

    if (!otpResult.ok) {
      return res.status(otpResult.status).json({
        success: false,
        message: otpResult.message,
      });
    }

    return res.status(200).json({
      success: true,
      message: 'Permintaan pendaftaran diproses. Masukkan 6 digit kode OTP persetujuan yang dikirimkan ke Admin.',
      data: {
        email: cleanEmail,
        simulated: otpResult.mailResult.simulated,
      },
    });
  } catch (error) {
    console.error('Error saat signup request:', error);
    return res.status(500).json({
      success: false,
      message: 'Gagal memproses pendaftaran. Silakan coba lagi nanti.',
    });
  }
}

/**
 * Helper: Cari & validasi OTP persetujuan aktif dari tabel otp_verifications
 */
async function consumeApprovalOtpRecord(cleanEmail, cleanOtp, otpType) {
  const [rows] = await pool.query(
    `SELECT * FROM otp_verifications
     WHERE email = ? AND type = ? AND is_used = FALSE AND expires_at > NOW()
     ORDER BY id DESC LIMIT 1`,
    [cleanEmail, otpType]
  );

  if (rows.length === 0) {
    return {
      ok: false,
      status: 400,
      message: 'Kode OTP tidak valid atau telah kedaluwarsa (lebih dari 5 menit). Silakan minta kode baru.',
    };
  }

  const record = rows[0];
  if (record.otp_code !== cleanOtp) {
    return {
      ok: false,
      status: 400,
      message: 'Kode OTP persetujuan yang Anda masukkan salah!',
    };
  }

  await pool.query('UPDATE otp_verifications SET is_used = TRUE WHERE id = ?', [record.id]);

  let targetData = {};
  try {
    targetData = JSON.parse(record.target_data || '{}');
  } catch (_) {}

  return { ok: true, targetData };
}

/**
 * Controller: Verifikasi OTP dan Simpan Akun Admin Baru
 */
async function signupVerify(req, res) {
  try {
    await initOtpTable();
    const { email, otpCode } = req.body;

    if (!email || !otpCode) {
      return res.status(400).json({
        success: false,
        message: 'Email dan 6 digit kode OTP wajib diisi!',
      });
    }

    const cleanEmail = email.trim().toLowerCase();
    const cleanOtp = otpCode.toString().trim();

    const otpCheck = await consumeApprovalOtpRecord(cleanEmail, cleanOtp, 'signup');
    if (!otpCheck.ok) {
      return res.status(otpCheck.status).json({
        success: false,
        message: otpCheck.message,
      });
    }

    const userData = otpCheck.targetData;
    const [existingUsers] = await pool.query('SELECT * FROM users WHERE email = ?', [cleanEmail]);
    let user;

    if (existingUsers.length > 0) {
      user = existingUsers[0];
    } else {
      const cleanName = (userData.name || 'Admin').trim();
      const finalPassword = isBcryptHash(userData.password)
        ? userData.password
        : await hashPassword(userData.password || crypto.randomBytes(24).toString('hex'));
      const [insertResult] = await pool.query(
        'INSERT INTO users (name, email, password, role) VALUES (?, ?, ?, ?)',
        [cleanName, cleanEmail, finalPassword, userData.role || 'owner']
      );
      user = {
        id: insertResult.insertId,
        name: cleanName,
        email: cleanEmail,
        role: userData.role || 'owner',
      };
    }

    return res.status(201).json({
      success: true,
      message: 'Akun Admin berhasil disetujui dan diverifikasi!',
      data: buildAuthSessionResponse(user),
    });
  } catch (error) {
    console.error('Error saat verifikasi signup:', error);
    return res.status(500).json({
      success: false,
      message: 'Gagal memverifikasi pendaftaran.',
    });
  }
}

/**
 * Controller: Request OTP Lupa Sandi Admin
 */
async function forgotPasswordRequest(req, res) {
  try {
    await initOtpTable();
    const { email } = req.body;

    if (!email) {
      return res.status(400).json({
        success: false,
        message: 'Email wajib diisi!',
      });
    }

    const cleanEmail = email.trim().toLowerCase();

    // Pastikan email terdaftar di tabel users
    const [users] = await pool.query('SELECT id, name FROM users WHERE email = ?', [cleanEmail]);
    if (users.length === 0) {
      return res.status(404).json({
        success: false,
        message: 'Email tidak ditemukan di sistem Admin! Pastikan email Anda sudah terdaftar.',
      });
    }

    // Cooldown 60 detik
    const [recent] = await pool.query(
      `SELECT id, created_at FROM otp_verifications 
       WHERE email = ? AND type = 'forgot_password' AND is_used = FALSE 
       AND created_at > DATE_SUB(NOW(), INTERVAL 60 SECOND)
       ORDER BY id DESC LIMIT 1`,
      [cleanEmail]
    );

    if (recent.length > 0) {
      return res.status(429).json({
        success: false,
        message: 'Kode OTP baru saja dikirim. Silakan tunggu 60 detik sebelum meminta kode baru.',
      });
    }

    // Generate kode OTP 6 digit kriptografis
    const otpCode = crypto.randomInt(100000, 999999).toString();

    // Simpan ke database dengan waktu berlaku 5 menit
    await pool.query(
      `INSERT INTO otp_verifications (email, otp_code, type, expires_at) 
       VALUES (?, ?, 'forgot_password', DATE_ADD(NOW(), INTERVAL 5 MINUTE))`,
      [cleanEmail, otpCode]
    );

    // Kirim email OTP
    const mailResult = await emailService.sendOtpEmail(cleanEmail, otpCode, 'forgot_password');

    return res.status(200).json({
      success: true,
      message: mailResult.message,
      data: {
        email: cleanEmail,
        simulated: mailResult.simulated,
        ...(process.env.NODE_ENV === 'development' ? { devOtp: mailResult.otpForDev } : {}),
      },
    });
  } catch (error) {
    console.error('Error saat forgot password request:', error);
    return res.status(500).json({
      success: false,
      message: 'Gagal memproses permintaan reset kata sandi.',
    });
  }
}

/**
 * Controller: Validasi Kode OTP Lupa Sandi
 */
async function forgotPasswordVerify(req, res) {
  try {
    await initOtpTable();
    const { email, otpCode } = req.body;

    if (!email || !otpCode) {
      return res.status(400).json({
        success: false,
        message: 'Email dan kode OTP wajib diisi!',
      });
    }

    const cleanEmail = email.trim().toLowerCase();
    const cleanOtp = otpCode.toString().trim();

    const [rows] = await pool.query(
      `SELECT * FROM otp_verifications 
       WHERE email = ? AND type = 'forgot_password' AND is_used = FALSE AND expires_at > NOW()
       ORDER BY id DESC LIMIT 1`,
      [cleanEmail]
    );

    if (rows.length === 0) {
      return res.status(400).json({
        success: false,
        message: 'Kode OTP tidak valid atau telah kedaluwarsa. Silakan minta kode baru.',
      });
    }

    if (rows[0].otp_code !== cleanOtp) {
      return res.status(400).json({
        success: false,
        message: 'Kode OTP yang Anda masukkan salah!',
      });
    }

    return res.status(200).json({
      success: true,
      message: 'Kode OTP valid. Silakan buat kata sandi baru Anda.',
    });
  } catch (error) {
    console.error('Error saat verifikasi OTP lupa sandi:', error);
    return res.status(500).json({
      success: false,
      message: 'Terjadi kesalahan saat memverifikasi kode OTP.',
    });
  }
}

/**
 * Controller: Reset Password Baru menggunakan OTP yang valid
 */
async function resetPassword(req, res) {
  try {
    await initOtpTable();
    const { email, otpCode, newPassword } = req.body;

    if (!email || !otpCode || !newPassword) {
      return res.status(400).json({
        success: false,
        message: 'Email, kode OTP, dan kata sandi baru wajib diisi!',
      });
    }

    const cleanEmail = email.trim().toLowerCase();
    const cleanOtp = otpCode.toString().trim();

    if (newPassword.length < 6) {
      return res.status(400).json({
        success: false,
        message: 'Kata sandi baru minimal 6 karakter!',
      });
    }

    // Cek OTP aktif
    const [rows] = await pool.query(
      `SELECT * FROM otp_verifications 
       WHERE email = ? AND type = 'forgot_password' AND is_used = FALSE AND expires_at > NOW()
       ORDER BY id DESC LIMIT 1`,
      [cleanEmail]
    );

    if (rows.length === 0) {
      return res.status(400).json({
        success: false,
        message: 'Kode OTP tidak valid atau telah kedaluwarsa. Silakan ulangi proses lupa sandi.',
      });
    }

    if (rows[0].otp_code !== cleanOtp) {
      return res.status(400).json({
        success: false,
        message: 'Kode OTP yang Anda masukkan salah!',
      });
    }

    // Tandai OTP telah digunakan
    await pool.query('UPDATE otp_verifications SET is_used = TRUE WHERE id = ?', [rows[0].id]);

    // Hash dan perbarui kata sandi baru di database users
    const hashedPassword = await hashPassword(newPassword);
    await pool.query('UPDATE users SET password = ? WHERE email = ?', [hashedPassword, cleanEmail]);

    return res.status(200).json({
      success: true,
      message: 'Kata sandi berhasil diperbarui! Silakan login dengan kata sandi baru Anda.',
    });
  } catch (error) {
    console.error('Error saat reset password:', error);
    return res.status(500).json({
      success: false,
      message: 'Gagal memperbarui kata sandi.',
    });
  }
}

/**
 * Controller: Request OTP Passwordless (Continue with Email ala Vercel)
 */
async function emailOtpRequest(req, res) {
  try {
    await initOtpTable();
    const { email } = req.body;

    if (!email) {
      return res.status(400).json({
        success: false,
        message: 'Email wajib diisi!',
      });
    }

    const cleanEmail = email.trim().toLowerCase();
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(cleanEmail)) {
      return res.status(400).json({
        success: false,
        message: 'Format email tidak valid!',
      });
    }

    // Hanya izinkan email yang sudah terdaftar di tabel users
    const [existingUsers] = await pool.query('SELECT id FROM users WHERE email = ?', [cleanEmail]);
    if (existingUsers.length === 0) {
      return res.status(403).json({
        success: false,
        message: 'Email belum terdaftar sebagai Admin. Silakan daftar melalui persetujuan Email Utama.',
      });
    }

    // Cooldown 45 detik
    const [recent] = await pool.query(
      `SELECT id, created_at FROM otp_verifications 
       WHERE email = ? AND type = 'passwordless' AND is_used = FALSE 
       AND created_at > DATE_SUB(NOW(), INTERVAL 45 SECOND)
       ORDER BY id DESC LIMIT 1`,
      [cleanEmail]
    );

    if (recent.length > 0) {
      return res.status(429).json({
        success: false,
        message: 'Kode OTP baru saja dikirim. Silakan tunggu sebentar sebelum meminta kode baru.',
      });
    }

    // Generate 6 digit angka kriptografis
    const otpCode = crypto.randomInt(100000, 999999).toString();

    // Simpan ke database
    await pool.query(
      `INSERT INTO otp_verifications (email, otp_code, type, expires_at) 
       VALUES (?, ?, 'passwordless', DATE_ADD(NOW(), INTERVAL 5 MINUTE))`,
      [cleanEmail, otpCode]
    );

    // Kirim email
    const mailResult = await emailService.sendOtpEmail(cleanEmail, otpCode, 'signup');

    return res.status(200).json({
      success: true,
      message: `Kode verifikasi telah dikirimkan ke ${cleanEmail}.`,
      data: {
        email: cleanEmail,
        simulated: mailResult.simulated,
        ...(process.env.NODE_ENV === 'development' ? { devOtp: mailResult.otpForDev } : {}),
      },
    });
  } catch (error) {
    console.error('Error saat email OTP request:', error);
    return res.status(500).json({
      success: false,
      message: 'Gagal mengirim kode verifikasi ke email.',
    });
  }
}

/**
 * Controller: Verifikasi OTP Passwordless & Login Otomatis (Continue with Email)
 */
async function emailOtpVerify(req, res) {
  try {
    await initOtpTable();
    const { email, otpCode } = req.body;

    if (!email || !otpCode) {
      return res.status(400).json({
        success: false,
        message: 'Email dan kode OTP wajib diisi!',
      });
    }

    const cleanEmail = email.trim().toLowerCase();
    const cleanOtp = otpCode.toString().trim();

    // Cari kode OTP aktif (khusus passwordless, tidak boleh mencampur tipe signup)
    const [rows] = await pool.query(
      `SELECT * FROM otp_verifications 
       WHERE email = ? AND type = 'passwordless' AND is_used = FALSE AND expires_at > NOW()
       ORDER BY id DESC LIMIT 1`,
      [cleanEmail]
    );

    if (rows.length === 0) {
      return res.status(400).json({
        success: false,
        message: 'Kode OTP tidak valid atau telah kedaluwarsa. Silakan minta kode baru.',
      });
    }

    if (rows[0].otp_code !== cleanOtp) {
      return res.status(400).json({
        success: false,
        message: 'Kode OTP yang Anda masukkan salah!',
      });
    }

    // Tandai OTP digunakan
    await pool.query('UPDATE otp_verifications SET is_used = TRUE WHERE id = ?', [rows[0].id]);

    // Hanya izinkan akun yang sudah terdaftar
    const [users] = await pool.query('SELECT * FROM users WHERE email = ?', [cleanEmail]);
    if (users.length === 0) {
      return res.status(403).json({
        success: false,
        message: 'Akun belum terdaftar sebagai Admin. Silakan daftar melalui persetujuan Email Utama.',
      });
    }
    const user = users[0];

    // Generate JWT Access & Refresh Token
    const tokenPayload = {
      id: user.id,
      name: user.name,
      email: user.email,
      role: user.role,
    };
    const accessToken = generateAccessToken(tokenPayload);
    const refreshToken = generateRefreshToken({ id: user.id });

    return res.status(200).json({
      success: true,
      message: 'Login berhasil!',
      data: {
        user: tokenPayload,
        accessToken,
        refreshToken,
        tokenType: 'Bearer',
      },
    });
  } catch (error) {
    console.error('Error saat verifikasi OTP passwordless:', error);
    return res.status(500).json({
      success: false,
      message: 'Terjadi kesalahan saat verifikasi kode OTP.',
    });
  }
}

/**
 * Helper: Ambil kredensial Google OAuth dari environment
 */
function getGoogleOAuthConfigValues() {
  const clientId = (process.env.GOOGLE_CLIENT_ID || '').trim();
  const clientSecret = (process.env.GOOGLE_CLIENT_SECRET || '').trim();
  return { clientId, clientSecret };
}

/**
 * Helper: Verifikasi Access Token Google via endpoint resmi tokeninfo & userinfo
 */
async function verifyGoogleAccessToken(clientId, accessToken) {
  const tokenInfoRes = await fetch(
    `https://www.googleapis.com/oauth2/v3/tokeninfo?access_token=${encodeURIComponent(accessToken)}`
  );
  if (!tokenInfoRes.ok) {
    throw new Error('Token akses Google tidak valid atau kedaluwarsa.');
  }

  const tokenInfo = await tokenInfoRes.json();
  const audience = tokenInfo.aud || tokenInfo.azp;
  if (audience !== clientId) {
    throw new Error('Token akses Google bukan untuk aplikasi PrekDuaDara.');
  }

  const userInfoRes = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!userInfoRes.ok) {
    throw new Error('Gagal mengambil profil pengguna dari Google.');
  }

  const profile = await userInfoRes.json();
  return {
    email: profile.email,
    emailVerified: profile.email_verified === true || profile.email_verified === 'true',
    name: profile.name,
    picture: profile.picture || null,
  };
}

/**
 * Helper: Verifikasi Google ID Token JWT menggunakan google-auth-library
 */
async function verifyGoogleIdToken(clientId, idToken) {
  const client = new OAuth2Client(clientId);
  const ticket = await client.verifyIdToken({
    idToken,
    audience: clientId,
  });
  const payload = ticket.getPayload();
  if (!payload) {
    throw new Error('Payload ID token Google kosong.');
  }

  return {
    email: payload.email,
    emailVerified: payload.email_verified === true || payload.email_verified === 'true',
    name: payload.name,
    picture: payload.picture || null,
  };
}

/**
 * Controller: Konfigurasi publik Google OAuth untuk frontend (tanpa membocorkan secret)
 */
async function getGoogleConfig(req, res) {
  const { clientId, clientSecret } = getGoogleOAuthConfigValues();
  return res.status(200).json({
    success: true,
    data: {
      configured: Boolean(clientId),
      clientId,
      mode: clientId && clientSecret ? 'code' : 'token',
    },
  });
}

/**
 * Controller: Verifikasi token/code OAuth Google resmi dan buat sesi JWT Admin
 */
async function googleLogin(req, res) {
  try {
    const { code, redirectUri, credential, accessToken: googleAccessToken } = req.body;
    const { clientId, clientSecret } = getGoogleOAuthConfigValues();

    if (!clientId) {
      return res.status(503).json({
        success: false,
        message: 'GOOGLE_CLIENT_ID belum dikonfigurasi di file .env backend.',
      });
    }

    let googleProfile = null;

    if (code) {
      if (!clientSecret) {
        return res.status(503).json({
          success: false,
          message: 'GOOGLE_CLIENT_SECRET belum dikonfigurasi di file .env backend untuk verifikasi authorization code.',
        });
      }

      const oauthClient = new OAuth2Client(
        clientId,
        clientSecret,
        redirectUri || 'postmessage'
      );
      const { tokens } = await oauthClient.getToken(code);

      if (tokens.id_token) {
        googleProfile = await verifyGoogleIdToken(clientId, tokens.id_token);
      } else if (tokens.access_token) {
        googleProfile = await verifyGoogleAccessToken(clientId, tokens.access_token);
      } else {
        return res.status(401).json({
          success: false,
          message: 'Google tidak mengembalikan token identitas yang valid.',
        });
      }
    } else if (credential) {
      googleProfile = await verifyGoogleIdToken(clientId, credential);
    } else if (googleAccessToken) {
      googleProfile = await verifyGoogleAccessToken(clientId, googleAccessToken);
    } else {
      return res.status(400).json({
        success: false,
        message: 'Token atau kode otorisasi Google wajib disertakan!',
      });
    }

    if (!googleProfile?.email || !googleProfile.emailVerified) {
      return res.status(401).json({
        success: false,
        message: 'Email Google tidak ditemukan atau belum terverifikasi.',
      });
    }

    const cleanEmail = googleProfile.email.trim().toLowerCase();
    const cleanName = (googleProfile.name || cleanEmail.split('@')[0] || 'User Google').trim();

    // Cek apakah user sudah terdaftar di database
    const [users] = await pool.query('SELECT * FROM users WHERE email = ?', [cleanEmail]);
    const ownerEmail = await resolveOwnerApprovalEmail();

    if (users.length > 0) {
      return res.status(200).json({
        success: true,
        message: 'Login dengan akun Google berhasil!',
        data: buildAuthSessionResponse(users[0], googleProfile.picture || null),
      });
    }

    // Jika akun Google tersebut adalah Email Utama Owner sendiri pada DB baru, langsung daftarkan & login
    if (ownerEmail && cleanEmail === ownerEmail) {
      const randomPassHash = await hashPassword(crypto.randomBytes(24).toString('hex'));
      const [insertResult] = await pool.query(
        'INSERT INTO users (name, email, password, role) VALUES (?, ?, ?, ?)',
        [cleanName, cleanEmail, randomPassHash, 'owner']
      );

      const newOwnerUser = {
        id: insertResult.insertId,
        name: cleanName,
        email: cleanEmail,
        role: 'owner',
      };

      return res.status(200).json({
        success: true,
        message: 'Login dengan akun Google Owner berhasil!',
        data: buildAuthSessionResponse(newOwnerUser, googleProfile.picture || null),
      });
    }

    // Akun Google baru (belum ada di tabel users) -> wajib OTP persetujuan ke Email Utama Owner
    await initOtpTable();
    const otpResult = await createAndSendApprovalOtp({
      applicantEmail: cleanEmail,
      applicantName: cleanName,
      otpType: 'google_approval',
      emailType: 'approval_google',
      targetPayload: {
        name: cleanName,
        picture: googleProfile.picture || null,
        role: 'owner',
      },
    });

    if (!otpResult.ok && otpResult.status === 429) {
      return res.status(200).json({
        success: true,
        requiresApprovalOtp: true,
        message: 'Akun Google belum terdaftar. Masukkan 6 digit kode OTP persetujuan dari Admin.',
        data: {
          pendingEmail: cleanEmail,
          pendingName: cleanName,
        },
      });
    }

    if (!otpResult.ok) {
      return res.status(otpResult.status).json({
        success: false,
        message: otpResult.message,
      });
    }

    return res.status(200).json({
      success: true,
      requiresApprovalOtp: true,
      message: 'Kode OTP persetujuan telah dikirimkan ke Admin. Silakan minta kode 6 digit kepada Admin untuk masuk.',
      data: {
        pendingEmail: cleanEmail,
        pendingName: cleanName,
        simulated: otpResult.mailResult.simulated,
      },
    });
  } catch (error) {
    console.error('Error saat Google login:', error);
    const oauthErr = error?.response?.data?.error || '';
    const rawMsg = error?.response?.data?.error_description || error?.message || '';
    const isOAuthReject =
      oauthErr === 'invalid_client' ||
      oauthErr === 'invalid_grant' ||
      oauthErr === 'redirect_uri_mismatch' ||
      rawMsg.includes('invalid_grant') ||
      rawMsg.includes('redirect_uri_mismatch') ||
      rawMsg.includes('Token') ||
      rawMsg.includes('audience') ||
      rawMsg.includes('Wrong number of segments');

    if (isOAuthReject) {
      let clientMsg = 'Autentikasi Google gagal atau sesi sudah kedaluwarsa. Silakan coba lagi.';
      if (oauthErr === 'redirect_uri_mismatch' || rawMsg.includes('redirect_uri_mismatch')) {
        clientMsg = 'Redirect URI tidak cocok dengan pengaturan Google Cloud Console.';
      } else if (oauthErr === 'invalid_client') {
        clientMsg = 'GOOGLE_CLIENT_ID atau GOOGLE_CLIENT_SECRET di backend .env tidak valid.';
      }
      return res.status(401).json({
        success: false,
        message: clientMsg,
      });
    }

    return res.status(500).json({
      success: false,
      message: 'Gagal memproses autentikasi Google.',
    });
  }
}

/**
 * Controller: Verifikasi OTP Persetujuan Owner untuk Akun Google Baru
 */
async function googleVerifyOtp(req, res) {
  try {
    await initOtpTable();
    const { email, otpCode } = req.body;

    if (!email || !otpCode) {
      return res.status(400).json({
        success: false,
        message: 'Email dan 6 digit kode OTP wajib diisi!',
      });
    }

    const cleanEmail = email.trim().toLowerCase();
    const cleanOtp = otpCode.toString().trim();

    const otpCheck = await consumeApprovalOtpRecord(cleanEmail, cleanOtp, 'google_approval');
    if (!otpCheck.ok) {
      return res.status(otpCheck.status).json({
        success: false,
        message: otpCheck.message,
      });
    }

    const targetData = otpCheck.targetData;
    const [existingUsers] = await pool.query('SELECT * FROM users WHERE email = ?', [cleanEmail]);
    let user;

    if (existingUsers.length > 0) {
      user = existingUsers[0];
    } else {
      const randomPassHash = await hashPassword(crypto.randomBytes(24).toString('hex'));
      const cleanName = (targetData.name || cleanEmail.split('@')[0] || 'User Google').trim();
      const [insertResult] = await pool.query(
        'INSERT INTO users (name, email, password, role) VALUES (?, ?, ?, ?)',
        [cleanName, cleanEmail, randomPassHash, 'owner']
      );
      user = {
        id: insertResult.insertId,
        name: cleanName,
        email: cleanEmail,
        role: 'owner',
      };
    }

    return res.status(200).json({
      success: true,
      message: 'Akses disetujui! Login dengan akun Google berhasil.',
      data: buildAuthSessionResponse(user, targetData.picture || null),
    });
  } catch (error) {
    console.error('Error saat verifikasi OTP Google approval:', error);
    return res.status(500).json({
      success: false,
      message: 'Gagal memverifikasi kode OTP persetujuan Google.',
    });
  }
}

/**
 * Controller: Kirim Ulang OTP Persetujuan Owner untuk Akun Google yang Sedang Tertunda
 */
async function googleResendOtp(req, res) {
  try {
    await initOtpTable();
    const { email } = req.body;

    if (!email) {
      return res.status(400).json({
        success: false,
        message: 'Email Google wajib disertakan!',
      });
    }

    const cleanEmail = email.trim().toLowerCase();

    const [existingUsers] = await pool.query('SELECT id FROM users WHERE email = ?', [cleanEmail]);
    if (existingUsers.length > 0) {
      return res.status(400).json({
        success: false,
        message: 'Akun Google ini sudah terdaftar. Silakan login ulang dengan Google.',
      });
    }

    const [pendingRows] = await pool.query(
      `SELECT target_data FROM otp_verifications
       WHERE email = ? AND type = 'google_approval'
       AND created_at > DATE_SUB(NOW(), INTERVAL 30 MINUTE)
       ORDER BY id DESC LIMIT 1`,
      [cleanEmail]
    );

    if (pendingRows.length === 0) {
      return res.status(400).json({
        success: false,
        message: 'Sesi login Google Anda sudah habis. Silakan tekan Continue with Google kembali.',
      });
    }

    let targetData = { name: cleanEmail.split('@')[0], picture: null, role: 'owner' };
    try {
      targetData = { ...targetData, ...JSON.parse(pendingRows[0].target_data || '{}') };
    } catch (_) {}

    const otpResult = await createAndSendApprovalOtp({
      applicantEmail: cleanEmail,
      applicantName: targetData.name,
      otpType: 'google_approval',
      emailType: 'approval_google',
      targetPayload: {
        name: targetData.name,
        picture: targetData.picture || null,
        role: 'owner',
      },
    });

    if (!otpResult.ok) {
      return res.status(otpResult.status).json({
        success: false,
        message: otpResult.message,
      });
    }

    return res.status(200).json({
      success: true,
      message: 'Kode OTP persetujuan baru telah dikirimkan ke Admin.',
      data: {
        pendingEmail: cleanEmail,
        simulated: otpResult.mailResult.simulated,
      },
    });
  } catch (error) {
    console.error('Error saat kirim ulang OTP Google approval:', error);
    return res.status(500).json({
      success: false,
      message: 'Gagal mengirim ulang kode OTP persetujuan.',
    });
  }
}

module.exports = {
  login,
  refreshToken,
  getMe,
  logout,
  signupRequest,
  signupVerify,
  forgotPasswordRequest,
  forgotPasswordVerify,
  resetPassword,
  emailOtpRequest,
  emailOtpVerify,
  getGoogleConfig,
  googleLogin,
  googleVerifyOtp,
  googleResendOtp,
};
