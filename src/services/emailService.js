const nodemailer = require('nodemailer');

/**
 * Service Pengiriman Email OTP via Gmail SMTP / Fallback Simulator
 */
class EmailService {
  constructor() {
    this.emailUser = process.env.EMAIL_USER || '';
    this.emailPass = process.env.EMAIL_PASS || '';
    this.smtpHost = process.env.SMTP_HOST || 'smtp.gmail.com';
    this.smtpPort = parseInt(process.env.SMTP_PORT || '465', 10);
    this.smtpSecure = process.env.SMTP_SECURE !== 'false'; // default SSL 465

    this.transporter = null;
    this._initTransporter();
  }

  _initTransporter() {
    if (this.emailUser && this.emailPass) {
      try {
        this.transporter = nodemailer.createTransport({
          host: this.smtpHost,
          port: this.smtpPort,
          secure: this.smtpSecure,
          auth: {
            user: this.emailUser,
            pass: this.emailPass,
          },
        });
        console.log(`📧 [EmailService] SMTP Gmail aktif untuk: ${this.emailUser}`);
      } catch (err) {
        console.warn(`⚠️ [EmailService] Gagal inisialisasi SMTP Gmail:`, err.message);
        this.transporter = null;
      }
    } else {
      console.log(`ℹ️ [EmailService] Kredensial EMAIL_USER / EMAIL_PASS belum diatur di .env. Menggunakan Simulator Console.`);
    }
  }

  /**
   * Kirim Kode OTP ke Gmail
   * @param {string} toEmail - Alamat Gmail penerima
   * @param {string} otpCode - 6 digit kode OTP
   * @param {'signup' | 'forgot_password'} type - Jenis OTP
   * @returns {Promise<{ sent: boolean, simulated: boolean, message: string }>}
   */
  async sendOtpEmail(toEmail, otpCode, type = 'signup') {
    const isSignup = type === 'signup';
    const title = isSignup ? 'Verifikasi Pendaftaran Admin' : 'Atur Ulang Kata Sandi Admin';
    const subTitle = isSignup
      ? 'Gunakan kode OTP berikut untuk menyelesaikan pendaftaran akun Admin PrekDuaDara:'
      : 'Kami menerima permintaan untuk mereset kata sandi akun Admin Anda. Gunakan kode OTP berikut:';

    const htmlContent = `
      <div style="font-family: 'Segoe UI', Tahoma, Geneva, Verdana, sans-serif; max-width: 520px; margin: 0 auto; background-color: #ffffff; border: 1px solid #f0f0f0; border-radius: 16px; overflow: hidden; box-shadow: 0 4px 12px rgba(0,0,0,0.05);">
        <div style="background: linear-gradient(135deg, #F7B733 0%, #FC4A1A 100%); padding: 28px 24px; text-align: center;">
          <h1 style="color: #ffffff; margin: 0; font-size: 24px; font-weight: 800; letter-spacing: -0.5px;">PrekDuaDara</h1>
          <p style="color: rgba(255,255,255,0.9); margin: 6px 0 0 0; font-size: 13px; font-weight: 500;">Sistem Manajemen & Kasir POS</p>
        </div>
        <div style="padding: 32px 28px;">
          <h2 style="color: #111111; font-size: 19px; margin: 0 0 12px 0; font-weight: 700;">${title}</h2>
          <p style="color: #4b5563; font-size: 14px; line-height: 1.6; margin: 0 0 24px 0;">${subTitle}</p>
          
          <div style="background-color: #fef7ed; border: 2px dashed #f97316; border-radius: 12px; padding: 20px; text-align: center; margin-bottom: 24px;">
            <span style="font-size: 34px; font-weight: 900; letter-spacing: 8px; color: #ea580c; display: block;">${otpCode}</span>
            <span style="font-size: 12px; color: #9a3412; font-weight: 600; display: block; margin-top: 6px;">⏱️ Berlaku selama 5 menit</span>
          </div>

          <p style="color: #6b7280; font-size: 13px; line-height: 1.5; margin: 0 0 16px 0;">
            Jangan bagikan kode ini kepada siapapun demi keamanan akun Anda. Jika Anda tidak merasa melakukan permintaan ini, abaikan email ini.
          </p>
          <hr style="border: none; border-top: 1px solid #f3f4f6; margin: 24px 0 16px 0;" />
          <p style="color: #9ca3af; font-size: 11px; margin: 0; text-align: center;">
            &copy; ${new Date().getFullYear()} PrekDuaDara. Hak cipta dilindungi.
          </p>
        </div>
      </div>
    `;

    // 1. Jika transporter aktif, coba kirim email sungguhan
    if (this.transporter) {
      try {
        const info = await this.transporter.sendMail({
          from: `"PrekDuaDara Admin" <${this.emailUser}>`,
          to: toEmail,
          subject: `[${otpCode}] ${title} - PrekDuaDara`,
          html: htmlContent,
        });

        console.log(`✅ [EmailService] OTP berhasil dikirim ke ${toEmail} (MessageId: ${info.messageId})`);
        return {
          sent: true,
          simulated: false,
          message: `Kode OTP telah dikirim ke email ${toEmail}. Silakan periksa kotak masuk atau spam.`,
        };
      } catch (error) {
        console.error(`❌ [EmailService] Gagal kirim email via SMTP:`, error.message);
        // Fallback ke simulator agar user tidak macet
      }
    }

    // 2. Simulator mode (ketika SMTP belum dikonfigurasi / gagal)
    console.log(`\n======================================================`);
    console.log(`📨 [SIMULATOR EMAIL OTP PREKDUADARA]`);
    console.log(`Kepada    : ${toEmail}`);
    console.log(`Tipe      : ${type.toUpperCase()}`);
    console.log(`KODE OTP  : ${otpCode}  (Berlaku 5 menit)`);
    console.log(`Waktu     : ${new Date().toLocaleTimeString('id-ID')}`);
    console.log(`======================================================\n`);

    return {
      sent: true,
      simulated: true,
      otpForDev: process.env.NODE_ENV !== 'production' ? otpCode : undefined,
      message: `Kode OTP berhasil dibuat. (Mode simulator: Kode tercatat di console backend)`,
    };
  }
}

module.exports = new EmailService();
