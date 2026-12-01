const express = require('express');
const router = express.Router();
const authController = require('../modules/auth/authController');
const authMiddleware = require('../middlewares/authMiddleware');

// Endpoint Login (Public) -> Menghasilkan Access Token & Refresh Token
router.post('/login', authController.login);

// Endpoint Passwordless Email OTP (Continue with Email ala Vercel)
router.post('/email-otp-request', authController.emailOtpRequest);
router.post('/email-otp-verify', authController.emailOtpVerify);

// Endpoint Google OAuth (Konfigurasi Publik & Verifikasi Token/Code + OTP Persetujuan Owner)
router.get('/google/config', authController.getGoogleConfig);
router.post('/google', authController.googleLogin);
router.post('/google/verify-otp', authController.googleVerifyOtp);
router.post('/google/resend-otp', authController.googleResendOtp);

// Endpoint Sign Up Admin Baru dengan Verifikasi OTP Gmail
router.post('/signup-request', authController.signupRequest);
router.post('/signup-verify', authController.signupVerify);

// Endpoint Lupa Sandi Admin dengan Verifikasi OTP Gmail
router.post('/forgot-password-request', authController.forgotPasswordRequest);
router.post('/forgot-password-verify', authController.forgotPasswordVerify);
router.post('/reset-password', authController.resetPassword);

// Endpoint Refresh Token (Public) -> Memperbarui Access Token
router.post('/refresh', authController.refreshToken);

// Endpoint Cek Profile User Sesi Sekarang (Protected via JWT)
router.get('/me', authMiddleware, authController.getMe);

// Endpoint Logout (Public/Protected)
router.post('/logout', authController.logout);

module.exports = router;
