const { pool } = require('../../config/db');

const DEFAULT_ACTIVE_DAYS = [1, 2, 3, 4, 5, 6, 7]; // 1=Senin .. 7=Minggu
const AFTERNOON_BREAK_START = '14:30';
const AFTERNOON_BREAK_END = '17:00';
const DAY_NAME_TO_ISO = {
  '1': 1, sen: 1, senin: 1, mon: 1, monday: 1,
  '2': 2, sel: 2, selasa: 2, tue: 2, tuesday: 2,
  '3': 3, rab: 3, rabu: 3, wed: 3, wednesday: 3,
  '4': 4, kam: 4, kamis: 4, thu: 4, thursday: 4,
  '5': 5, jum: 5, jumat: 5, "jum'at": 5, fri: 5, friday: 5,
  '6': 6, sab: 6, sabtu: 6, sat: 6, saturday: 6,
  '7': 7, '0': 7, min: 7, mgg: 7, minggu: 7, ahad: 7, sun: 7, sunday: 7,
};

const ISO_TO_DAY_NAME = {
  1: 'Senin',
  2: 'Selasa',
  3: 'Rabu',
  4: 'Kamis',
  5: 'Jumat',
  6: 'Sabtu',
  7: 'Minggu',
};

/**
 * Ekstrak komponen waktu saat ini pada zona waktu WIB (Asia/Jakarta)
 */
function getWibNowInfo(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Jakarta',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).formatToParts(date);

  const map = {};
  for (const part of parts) {
    if (part.type !== 'literal') {
      map[part.type] = part.value;
    }
  }

  const weekdayToIso = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 };
  const isoWeekday = weekdayToIso[map.weekday] || 1;
  const hour = Number(map.hour) % 24;
  const minute = Number(map.minute);
  const second = Number(map.second);
  const time = `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;

  return {
    isoDate: `${map.year}-${map.month}-${map.day}`,
    time,
    timeWithSeconds: `${time}:${String(second).padStart(2, '0')}`,
    hour,
    minute,
    totalMinutes: hour * 60 + minute,
    isoWeekday,
    dayName: ISO_TO_DAY_NAME[isoWeekday] || 'Senin',
    isWeekend: isoWeekday === 6 || isoWeekday === 7,
    timezone: 'Asia/Jakarta',
  };
}

/**
 * Normalisasi string waktu seperti "09:30 WIB", "09.30", atau "9:30" menjadi "HH:mm"
 */
function normalizeTimeHHMM(rawValue, fallback = '09:30') {
  if (rawValue === undefined || rawValue === null) return fallback;
  const match = String(rawValue).trim().match(/(\d{1,2})[:.](\d{2})/);
  if (!match) return fallback;
  const h = Number(match[1]);
  const m = Number(match[2]);
  if (!Number.isInteger(h) || !Number.isInteger(m) || h < 0 || h > 23 || m < 0 || m > 59) {
    return fallback;
  }
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

function timeHHMMToMinutes(hhmm) {
  const [h, m] = String(hhmm).split(':').map(Number);
  return h * 60 + m;
}

/**
 * Parse daftar hari operasional aktif (1=Senin .. 7=Minggu) dari DB string, array, atau object
 */
function parseActiveDays(raw, fallback = DEFAULT_ACTIVE_DAYS) {
  if (raw === undefined || raw === null) return [...fallback];

  let tokens = [];
  if (Array.isArray(raw)) {
    tokens = raw;
  } else if (typeof raw === 'object') {
    for (const [key, val] of Object.entries(raw)) {
      if (val === true || val === 1 || val === '1' || val === 'true') {
        tokens.push(key);
      }
    }
  } else if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed === '') return [];
    if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
      try {
        return parseActiveDays(JSON.parse(trimmed), fallback);
      } catch (_) {}
    }
    tokens = trimmed.split(/[\s,;]+/).filter(Boolean);
  } else {
    return [...fallback];
  }

  const set = new Set();
  for (const token of tokens) {
    const normalized = String(token).trim().toLowerCase();
    const iso = DAY_NAME_TO_ISO[normalized];
    if (iso) set.add(iso);
  }
  return Array.from(set).sort((a, b) => a - b);
}

function parseOptionalBoolean(val) {
  if (val === undefined || val === null) return null;
  if (typeof val === 'boolean') return val;
  if (typeof val === 'number') return val !== 0;
  const str = String(val).trim().toLowerCase();
  if (str === 'true' || str === '1' || str === 'yes') return true;
  if (str === 'false' || str === '0' || str === 'no') return false;
  return null;
}

/**
 * Hitung status operasional & kunci kasir real-time berdasarkan WIB (Asia/Jakarta)
 */
function evaluateOperationalStatus(row = {}, now = new Date()) {
  const wib = getWibNowInfo(now);
  const activeDays =
    row.active_days !== undefined && row.active_days !== null
      ? parseActiveDays(row.active_days, DEFAULT_ACTIVE_DAYS)
      : [...DEFAULT_ACTIVE_DAYS];

  const isTodayActive = activeDays.includes(wib.isoWeekday);

  const weekdayOpen = normalizeTimeHHMM(row.jam_buka_weekday, '09:30');
  const weekdayClose = normalizeTimeHHMM(row.jam_tutup_weekday, '22:00');
  const weekendOpen = normalizeTimeHHMM(row.jam_buka_weekend, '09:00');
  const weekendClose = normalizeTimeHHMM(row.jam_tutup_weekend, '23:00');

  const openTime = wib.isWeekend ? weekendOpen : weekdayOpen;
  const closeTime = wib.isWeekend ? weekendClose : weekdayClose;

  const openMinutes = timeHHMMToMinutes(openTime);
  const closeMinutes = timeHHMMToMinutes(closeTime);

  let isWithinTimeRange = false;
  if (closeMinutes > openMinutes) {
    isWithinTimeRange = wib.totalMinutes >= openMinutes && wib.totalMinutes < closeMinutes;
  } else if (closeMinutes < openMinutes) {
    // Mendukung jadwal lewat tengah malam (contoh 18:00 - 02:00)
    isWithinTimeRange = wib.totalMinutes >= openMinutes || wib.totalMinutes < closeMinutes;
  }

  const istirahatSore = Boolean(row.istirahat_sore);
  const breakStartMinutes = timeHHMMToMinutes(AFTERNOON_BREAK_START);
  const breakEndMinutes = timeHHMMToMinutes(AFTERNOON_BREAK_END);
  const isInAfternoonBreakWindow =
    wib.totalMinutes >= breakStartMinutes && wib.totalMinutes < breakEndMinutes;
  const isAfternoonBreak = Boolean(
    istirahatSore && isTodayActive && isWithinTimeRange && isInAfternoonBreakWindow
  );

  const isWithinHours = Boolean(isTodayActive && isWithinTimeRange && !isAfternoonBreak);
  const autoCloseCashier = Boolean(row.auto_close_kasir);
  const isCashierLocked = Boolean(autoCloseCashier && !isWithinHours);
  const operationalStatus = !isTodayActive
    ? 'closed_day_off'
    : isAfternoonBreak
      ? 'afternoon_break'
      : isWithinTimeRange
        ? 'open'
        : 'closed';

  return {
    timezone: wib.timezone,
    server_time: wib.time,
    server_time_wib: `${wib.time} WIB`,
    server_date: wib.isoDate,
    day_of_week: wib.isoWeekday,
    day_name: wib.dayName,
    is_weekend: wib.isWeekend,
    is_today_active: isTodayActive,
    active_days: activeDays,
    open_time: openTime,
    close_time: closeTime,
    weekday_open_time: weekdayOpen,
    weekday_close_time: weekdayClose,
    weekend_open_time: weekendOpen,
    weekend_close_time: weekendClose,
    jam_buka_weekday: row.jam_buka_weekday || `${weekdayOpen} WIB`,
    jam_tutup_weekday: row.jam_tutup_weekday || `${weekdayClose} WIB`,
    jam_buka_weekend: row.jam_buka_weekend || `${weekendOpen} WIB`,
    jam_tutup_weekend: row.jam_tutup_weekend || `${weekendClose} WIB`,
    auto_close_cashier: autoCloseCashier,
    auto_close_kasir: autoCloseCashier,
    istirahat_sore: istirahatSore,
    is_afternoon_break: isAfternoonBreak,
    afternoon_break_start: AFTERNOON_BREAK_START,
    afternoon_break_end: AFTERNOON_BREAK_END,
    operational_status: operationalStatus,
    is_within_hours: isWithinHours,
    is_cashier_locked: isCashierLocked,
    lock_message: isCashierLocked
      ? isAfternoonBreak
        ? `Kasir terkunci otomatis karena toko sedang istirahat sore (${AFTERNOON_BREAK_START} - ${AFTERNOON_BREAK_END} WIB).`
        : 'Kasir terkunci otomatis karena toko sudah tutup.'
      : null,
  };
}

/**
 * Pastikan tabel store_settings beserta kolom operasional terbaru ada & memiliki baris default
 */
async function ensureSettingsTable() {
  const createTableQuery = `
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
    );
  `;
  await pool.query(createTableQuery);

  const [activeDaysCols] = await pool.query("SHOW COLUMNS FROM `store_settings` LIKE 'active_days'");
  if (activeDaysCols.length === 0) {
    await pool.query(
      "ALTER TABLE store_settings ADD COLUMN active_days VARCHAR(100) NOT NULL DEFAULT '1,2,3,4,5,6,7' AFTER jam_tutup_weekend"
    );
  }

  const [rows] = await pool.query('SELECT id FROM store_settings WHERE id = 1');
  if (rows.length === 0) {
    const insertDefaultQuery = `
      INSERT INTO store_settings (
        id, nama_warung, slogan, alamat, whatsapp, email_resto, nib,
        jam_buka_weekday, jam_tutup_weekday, jam_buka_weekend, jam_tutup_weekend, active_days,
        auto_close_kasir, istirahat_sore, pajak_persen, pajak_tipe, biaya_kemasan, aturan_pembulatan,
        cetak_logo, cetak_alamat, nomor_antrian_besar, kode_qris_dinamis, pesan_footer, auto_print_lunas,
        channel_tunai, channel_qris, channel_edc, channel_ojol
      ) VALUES (
        1, 'Ayam Geprek PrekDuaDara - Cabang', 'Spesial Ayam Geprek Cobek & Sambal Uleg Asli',
        'samping gerbang um/matos', '0812*********', 'halo.cabang@prekduadara.id', '9120003491824',
        '09:30 WIB', '22:00 WIB', '09:00 WIB', '23:00 WIB', '1,2,3,4,5,6,7',
        FALSE, FALSE, '0', 'termasuk', '2.000', 'Kelipatan Rp 500 terdekat',
        TRUE, TRUE, TRUE, TRUE, 'Matur nuwun sampun mampir! Pedasnya bikin nagih. Follow IG @prekduadara.id', TRUE,
        TRUE, TRUE, TRUE, TRUE
      )
    `;
    await pool.query(insertDefaultQuery);
  }
}

/**
 * Helper internal: baca pengaturan operasional terbaru dari DB & hitung status WIB real-time
 */
async function getOperationalStatusFromDb(now = new Date()) {
  await ensureSettingsTable();
  const [rows] = await pool.query('SELECT * FROM store_settings WHERE id = 1 LIMIT 1');
  const row = rows[0] || {};
  return evaluateOperationalStatus(row, now);
}

/**
 * Format data dari database ke camelCase (Web) + field operasional real-time (Mobile)
 */
function formatSettings(row, now = new Date()) {
  const operational = evaluateOperationalStatus(row, now);
  return {
    namaWarung: row.nama_warung || '',
    slogan: row.slogan || '',
    alamat: row.alamat || '',
    whatsapp: row.whatsapp || '',
    emailResto: row.email_resto || '',
    nib: row.nib || '',
    jamBukaWeekday: row.jam_buka_weekday || '09:30 WIB',
    jamTutupWeekday: row.jam_tutup_weekday || '22:00 WIB',
    jamBukaWeekend: row.jam_buka_weekend || '09:00 WIB',
    jamTutupWeekend: row.jam_tutup_weekend || '23:00 WIB',
    activeDays: operational.active_days,
    autoCloseKasir: Boolean(row.auto_close_kasir),
    istirahatSore: Boolean(row.istirahat_sore),
    // Field sinkronisasi operasional & auto-close (kompatibel langsung dengan Mobile Flutter)
    open_time: operational.open_time,
    close_time: operational.close_time,
    active_days: operational.active_days,
    auto_close_cashier: operational.auto_close_cashier,
    is_afternoon_break: operational.is_afternoon_break,
    operational_status: operational.operational_status,
    is_within_hours: operational.is_within_hours,
    is_cashier_locked: operational.is_cashier_locked,
    operational,
    pajakPersen:
      row.pajak_persen !== undefined &&
      row.pajak_persen !== null &&
      String(row.pajak_persen).trim() !== ''
        ? String(row.pajak_persen)
        : '0',
    pajakTipe: row.pajak_tipe === 'akhir' ? 'akhir' : 'termasuk',
    biayaKemasan: String(row.biaya_kemasan || '2.000'),
    aturanPembulatan: row.aturan_pembulatan || 'Kelipatan Rp 500 terdekat',
    cetakLogo: Boolean(row.cetak_logo),
    cetakAlamat: Boolean(row.cetak_alamat),
    nomorAntrianBesar: Boolean(row.nomor_antrian_besar),
    kodeQrisDinamis: Boolean(row.kode_qris_dinamis),
    pesanFooter: row.pesan_footer || '',
    autoPrintLunas: Boolean(row.auto_print_lunas),
    channelTunai: Boolean(row.channel_tunai),
    channelQris: Boolean(row.channel_qris),
    channelEdc: Boolean(row.channel_edc),
    channelOjol: Boolean(row.channel_ojol),
    updatedAt: row.updated_at,
  };
}

/**
 * Controller: GET /api/settings - Ambil konfigurasi pengaturan toko (dapat diakses Admin & Kasir)
 */
async function getSettings(req, res) {
  try {
    await ensureSettingsTable();
    const [rows] = await pool.query('SELECT * FROM store_settings WHERE id = 1 LIMIT 1');
    if (rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: 'Pengaturan toko tidak ditemukan',
      });
    }

    return res.status(200).json({
      success: true,
      message: 'Berhasil mengambil pengaturan toko',
      data: formatSettings(rows[0]),
    });
  } catch (error) {
    console.error('Error saat mengambil pengaturan toko:', error);
    return res.status(500).json({
      success: false,
      message: 'Gagal mengambil pengaturan toko dari database: ' + error.message,
    });
  }
}

/**
 * Controller: GET /api/settings/operational - Ambil jadwal operasional & status auto-close real-time WIB
 * Dapat diakses langsung oleh Kasir (Flutter Mobile) maupun Admin
 */
async function getOperationalSettings(req, res) {
  try {
    const operational = await getOperationalStatusFromDb();
    return res.status(200).json({
      success: true,
      message: 'Berhasil mengambil status operasional toko',
      data: operational,
    });
  } catch (error) {
    console.error('Error saat mengambil status operasional toko:', error);
    return res.status(500).json({
      success: false,
      message: 'Gagal mengambil status operasional toko: ' + error.message,
    });
  }
}

/**
 * Controller: PUT / POST / PATCH /api/settings - Update konfigurasi pengaturan toko
 */
async function updateSettings(req, res) {
  try {
    await ensureSettingsTable();
    const body = req.body || {};

    const hasExplicitWeekdayOpen =
      body.jamBukaWeekday !== undefined ||
      body.jam_buka_weekday !== undefined ||
      body.weekdayOpenTime !== undefined ||
      body.weekday_open_time !== undefined;
    const hasExplicitWeekdayClose =
      body.jamTutupWeekday !== undefined ||
      body.jam_tutup_weekday !== undefined ||
      body.weekdayCloseTime !== undefined ||
      body.weekday_close_time !== undefined;
    const hasExplicitWeekendOpen =
      body.jamBukaWeekend !== undefined ||
      body.jam_buka_weekend !== undefined ||
      body.weekendOpenTime !== undefined ||
      body.weekend_open_time !== undefined;
    const hasExplicitWeekendClose =
      body.jamTutupWeekend !== undefined ||
      body.jam_tutup_weekend !== undefined ||
      body.weekendCloseTime !== undefined ||
      body.weekend_close_time !== undefined;

    const genericOpenTime = body.openTime ?? body.open_time;
    const genericCloseTime = body.closeTime ?? body.close_time;

    const rawJamBukaWeekday = hasExplicitWeekdayOpen
      ? (body.jamBukaWeekday ?? body.jam_buka_weekday ?? body.weekdayOpenTime ?? body.weekday_open_time)
      : genericOpenTime;
    const rawJamTutupWeekday = hasExplicitWeekdayClose
      ? (body.jamTutupWeekday ?? body.jam_tutup_weekday ?? body.weekdayCloseTime ?? body.weekday_close_time)
      : genericCloseTime;
    const rawJamBukaWeekend = hasExplicitWeekendOpen
      ? (body.jamBukaWeekend ?? body.jam_buka_weekend ?? body.weekendOpenTime ?? body.weekend_open_time)
      : (!hasExplicitWeekdayOpen ? genericOpenTime : undefined);
    const rawJamTutupWeekend = hasExplicitWeekendClose
      ? (body.jamTutupWeekend ?? body.jam_tutup_weekend ?? body.weekendCloseTime ?? body.weekend_close_time)
      : (!hasExplicitWeekdayClose ? genericCloseTime : undefined);
    const rawAutoClose =
      body.autoCloseKasir ??
      body.auto_close_kasir ??
      body.autoCloseCashier ??
      body.auto_close_cashier;
    const rawIstirahatSore = body.istirahatSore ?? body.istirahat_sore;
    const rawActiveDays =
      body.activeDays ??
      body.active_days ??
      body.hariOperasional ??
      body.hari_operasional;

    const normalizedActiveDays =
      rawActiveDays !== undefined
        ? parseActiveDays(rawActiveDays, []).join(',')
        : null;

    // Validasi pajak_persen harus berupa angka valid (0 - 100) jika dikirim
    let normalizedPajakPersen = null;
    const rawPajak = body.pajakPersen !== undefined ? body.pajakPersen : body.pajak_persen;
    if (rawPajak !== undefined) {
      if (rawPajak === null || String(rawPajak).trim() === '') {
        normalizedPajakPersen = '0';
      } else {
        const numericPajak = Number(String(rawPajak).trim().replace(',', '.'));
        if (!Number.isFinite(numericPajak) || numericPajak < 0 || numericPajak > 100) {
          return res.status(400).json({
            success: false,
            message: 'Persentase pajak (pajak_persen) harus berupa angka valid antara 0 hingga 100!',
          });
        }
        normalizedPajakPersen = String(numericPajak);
      }
    }

    const updateQuery = `
      UPDATE store_settings SET
        nama_warung = COALESCE(?, nama_warung),
        slogan = COALESCE(?, slogan),
        alamat = COALESCE(?, alamat),
        whatsapp = COALESCE(?, whatsapp),
        email_resto = COALESCE(?, email_resto),
        nib = COALESCE(?, nib),
        jam_buka_weekday = COALESCE(?, jam_buka_weekday),
        jam_tutup_weekday = COALESCE(?, jam_tutup_weekday),
        jam_buka_weekend = COALESCE(?, jam_buka_weekend),
        jam_tutup_weekend = COALESCE(?, jam_tutup_weekend),
        active_days = COALESCE(?, active_days),
        auto_close_kasir = COALESCE(?, auto_close_kasir),
        istirahat_sore = COALESCE(?, istirahat_sore),
        pajak_persen = COALESCE(?, pajak_persen),
        pajak_tipe = COALESCE(?, pajak_tipe),
        biaya_kemasan = COALESCE(?, biaya_kemasan),
        aturan_pembulatan = COALESCE(?, aturan_pembulatan),
        cetak_logo = COALESCE(?, cetak_logo),
        cetak_alamat = COALESCE(?, cetak_alamat),
        nomor_antrian_besar = COALESCE(?, nomor_antrian_besar),
        kode_qris_dinamis = COALESCE(?, kode_qris_dinamis),
        pesan_footer = COALESCE(?, pesan_footer),
        auto_print_lunas = COALESCE(?, auto_print_lunas),
        channel_tunai = COALESCE(?, channel_tunai),
        channel_qris = COALESCE(?, channel_qris),
        channel_edc = COALESCE(?, channel_edc),
        channel_ojol = COALESCE(?, channel_ojol)
      WHERE id = 1
    `;

    const values = [
      body.namaWarung !== undefined ? body.namaWarung : null,
      body.slogan !== undefined ? body.slogan : null,
      body.alamat !== undefined ? body.alamat : null,
      body.whatsapp !== undefined ? body.whatsapp : null,
      body.emailResto !== undefined ? body.emailResto : null,
      body.nib !== undefined ? body.nib : null,
      rawJamBukaWeekday !== undefined && rawJamBukaWeekday !== null ? String(rawJamBukaWeekday).trim() : null,
      rawJamTutupWeekday !== undefined && rawJamTutupWeekday !== null ? String(rawJamTutupWeekday).trim() : null,
      rawJamBukaWeekend !== undefined && rawJamBukaWeekend !== null ? String(rawJamBukaWeekend).trim() : null,
      rawJamTutupWeekend !== undefined && rawJamTutupWeekend !== null ? String(rawJamTutupWeekend).trim() : null,
      normalizedActiveDays,
      parseOptionalBoolean(rawAutoClose),
      parseOptionalBoolean(rawIstirahatSore),
      normalizedPajakPersen,
      (() => {
        const rawTipe = body.pajakTipe !== undefined ? body.pajakTipe : body.pajak_tipe;
        if (rawTipe === undefined) return null;
        if (rawTipe === null || String(rawTipe).trim() === '') return 'termasuk';
        return String(rawTipe).trim();
      })(),
      body.biayaKemasan !== undefined ? body.biayaKemasan : null,
      body.aturanPembulatan !== undefined ? body.aturanPembulatan : null,
      parseOptionalBoolean(body.cetakLogo),
      parseOptionalBoolean(body.cetakAlamat),
      parseOptionalBoolean(body.nomorAntrianBesar),
      parseOptionalBoolean(body.kodeQrisDinamis),
      body.pesanFooter !== undefined ? body.pesanFooter : null,
      parseOptionalBoolean(body.autoPrintLunas),
      parseOptionalBoolean(body.channelTunai),
      parseOptionalBoolean(body.channelQris),
      parseOptionalBoolean(body.channelEdc),
      parseOptionalBoolean(body.channelOjol),
    ];

    await pool.query(updateQuery, values);

    const [rows] = await pool.query('SELECT * FROM store_settings WHERE id = 1 LIMIT 1');
    return res.status(200).json({
      success: true,
      message: 'Perubahan pengaturan toko berhasil disimpan!',
      data: formatSettings(rows[0]),
    });
  } catch (error) {
    console.error('Error saat menyimpan pengaturan toko:', error);
    return res.status(500).json({
      success: false,
      message: 'Gagal menyimpan pengaturan toko: ' + error.message,
    });
  }
}

module.exports = {
  getSettings,
  getOperationalSettings,
  updateSettings,
  getOperationalStatusFromDb,
  evaluateOperationalStatus,
  getWibNowInfo,
};
