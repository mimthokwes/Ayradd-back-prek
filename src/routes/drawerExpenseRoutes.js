const express = require('express');
const router = express.Router();
const drawerExpenseController = require('../modules/expenses/drawerExpenseController');

// GET /api/drawer-expenses - Ambil daftar pengeluaran laci & total_amount (Admin & Kasir)
router.get('/', drawerExpenseController.getDrawerExpenses);

// POST /api/drawer-expenses - Catat pengeluaran laci baru (Admin & Kasir)
router.post('/', drawerExpenseController.createDrawerExpense);

// DELETE /api/drawer-expenses/:id - Hapus catatan pengeluaran laci (Admin & Kasir)
router.delete('/:id', drawerExpenseController.deleteDrawerExpense);

module.exports = router;
