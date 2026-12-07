const express = require('express');
const router = express.Router();
const settingsController = require('../modules/settings/settingsController');

// GET /api/settings/operational - Ambil jadwal operasional & status auto-close real-time WIB (Kasir & Admin)
router.get('/operational', settingsController.getOperationalSettings);

// PUT / PATCH /api/settings/operational - Simpan perubahan jadwal operasional & auto-close
router.put('/operational', settingsController.updateSettings);
router.patch('/operational', settingsController.updateSettings);

// GET /api/settings - Ambil konfigurasi pengaturan toko lengkap (Kasir & Admin)
router.get('/', settingsController.getSettings);

// PUT / POST / PATCH /api/settings - Simpan perubahan konfigurasi pengaturan toko
router.put('/', settingsController.updateSettings);
router.post('/', settingsController.updateSettings);
router.patch('/', settingsController.updateSettings);

module.exports = router;
