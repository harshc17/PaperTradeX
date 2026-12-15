const nodemailer = require('nodemailer');
const SMTP_CONFIGURED = !!(process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS);
const FROM_EMAIL = process.env.EMAIL_FROM || 'support@papertradex.in';
const transporter = SMTP_CONFIGURED ? nodemailer.createTransport({
    host: process.env.SMTP_HOST, port: Number(process.env.SMTP_PORT || 587),
    secure: Number(process.env.SMTP_PORT || 587) === 465,
    auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
    connectionTimeout: 15000, socketTimeout: 15000,
}) : null;
const escapeHtml = value => String(value ?? '').replace(/[&<>"']/g, character => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[character]));

function otpEmail({ name, code, purpose }) {
    const greeting = String(name || '').trim() || 'there';
    const action = purpose === 'signup' ? 'finish creating your account' : 'reset your password';
    const title = purpose === 'signup' ? 'Verify your email address' : 'Reset your password';
    const safeName = escapeHtml(greeting);
    const safeCode = escapeHtml(code);
    return {
        subject: purpose === 'signup' ? 'Your PaperTradeX email verification code' : 'Your PaperTradeX password reset code',
        text: `Hello ${greeting},\n\nYour PaperTradeX one-time code to ${action} is ${code}.\n\nEnter this six-digit code to continue. It expires in 60 minutes. Never share this code with anyone. If you did not request it, you can ignore this email.`,
        html: `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"></head><body style="margin:0;padding:32px 16px;background:#f4f6f8;font-family:Arial,Helvetica,sans-serif;color:#18212b"><table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:600px;margin:0 auto;background:#ffffff;border:1px solid #e5e9ed;border-radius:16px"><tr><td style="padding:32px 28px"><div style="font-size:20px;font-weight:700;color:#05b889;margin:0 0 28px">PaperTradeX</div><h1 style="font-size:24px;line-height:1.3;margin:0 0 18px;color:#18212b">${title}</h1><p style="font-size:16px;line-height:1.6;margin:0 0 14px">Hello ${safeName},</p><p style="font-size:16px;line-height:1.6;margin:0 0 22px">Use this one-time code to ${action}:</p><div style="margin:0 0 22px;padding:22px 16px;text-align:center;background:#f3f6f8;border:1px solid #e5e9ed;border-radius:12px"><span aria-label="Six-digit verification code" style="font-family:Arial,Helvetica,sans-serif;font-size:34px;font-weight:700;letter-spacing:10px;color:#18212b;white-space:nowrap">${safeCode}</span></div><p style="font-size:15px;line-height:1.65;margin:0 0 14px">Enter this six-digit code to ${action}. It expires in <strong>60 minutes</strong>.</p><p style="font-size:14px;line-height:1.65;margin:0 0 20px;color:#596574">Keep this code private. PaperTradeX will never ask you to share it. If you did not request this code, you can ignore this email.</p><hr style="border:0;border-top:1px solid #e5e9ed;margin:24px 0 16px"><p style="font-size:12px;line-height:1.5;margin:0;color:#77818c">This is an automated account security email from PaperTradeX.</p></td></tr></table></body></html>`,
    };
}

async function send(toEmail, subject, text, html) {
    if (process.env.BREVO_API_KEY) {
        const response = await fetch('https://api.brevo.com/v3/smtp/email', {
            method: 'POST',
            headers: { 'api-key': process.env.BREVO_API_KEY, 'Content-Type': 'application/json', Accept: 'application/json' },
            signal: AbortSignal.timeout(15000),
            body: JSON.stringify({ sender: { name: 'PaperTradeX', email: FROM_EMAIL }, to: [{ email: toEmail }], subject, textContent: text, htmlContent: html }),
        });
        if (!response.ok) {
            const failure = await response.json().catch(() => ({}));
            const message = String(failure.message || '').toLowerCase();
            const reason = /ip|not verified/.test(message) ? 'IP authorization required'
                : /key/.test(message) ? 'API key rejected'
                : /sender/.test(message) ? 'Sender verification required' : 'Provider authorization or delivery failure';
            // Extract only the server's public IPv4 address from an IP rejection.
            // Never log the complete provider message, API key or OTP content.
            const addresses = reason === 'IP authorization required'
                ? (message.match(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g) || []).filter(ip => ip.split('.').every(part => Number(part) <= 255)) : [];
            const ipHint = addresses.length ? `; outbound IP ${[...new Set(addresses)].join(', ')}` : '';
            console.error(`[Mailer] Brevo rejected delivery (HTTP ${response.status}; ${reason}${ipHint})`);
            throw new Error('Email provider rejected delivery');
        }
        return;
    }
    if (!transporter) throw new Error('Email delivery is not configured');
    await transporter.sendMail({ from: { name: 'PaperTradeX', address: FROM_EMAIL }, to: toEmail, subject, text, html });
}
module.exports = {
    isConfigured: () => !!process.env.BREVO_API_KEY || SMTP_CONFIGURED,
    sendSignupOtp: (email, code, name) => {
        const message = otpEmail({ name, code, purpose: 'signup' });
        return send(email, message.subject, message.text, message.html);
    },
    sendResetOtp: (email, code, name) => {
        const message = otpEmail({ name, code, purpose: 'reset' });
        return send(email, message.subject, message.text, message.html);
    },
};

