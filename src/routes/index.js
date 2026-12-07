const express = require('express');
const router = express.Router();

const authRoutes = require('./authRoutes');
const productRoutes = require('./productRoutes');
const transactionRoutes = require('./transactionRoutes');
const stockRoutes = require('./stockRoutes');
const cashierRoutes = require('./cashierRoutes');
const settingsRoutes = require('./settingsRoutes');
const analyticsRoutes = require('./analyticsRoutes');
const drawerExpenseRoutes = require('./drawerExpenseRoutes');

// Mount routes
router.use('/auth', authRoutes);
router.use('/products', productRoutes);
router.use('/transactions', transactionRoutes);
router.use('/stocks', stockRoutes);
router.use('/cashiers', cashierRoutes);
router.use('/settings', settingsRoutes);
router.use('/analytics', analyticsRoutes);
router.use('/drawer-expenses', drawerExpenseRoutes);

// Alias untuk kompatibilitas /api/... langsung dari frontend
const authController = require('../modules/auth/authController');
router.post('/login', authController.login);
router.post('/email-otp-request', authController.emailOtpRequest);
router.post('/email-otp-verify', authController.emailOtpVerify);
router.get('/google/config', authController.getGoogleConfig);
router.post('/google', authController.googleLogin);
router.post('/google/verify-otp', authController.googleVerifyOtp);
router.post('/google/resend-otp', authController.googleResendOtp);
router.post('/signup-request', authController.signupRequest);
router.post('/signup-verify', authController.signupVerify);
router.post('/forgot-password-request', authController.forgotPasswordRequest);
router.post('/forgot-password-verify', authController.forgotPasswordVerify);
router.post('/reset-password', authController.resetPassword);

module.exports = router;
