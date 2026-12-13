// ============================================================================
// backend/utils/mailer.js
// Rôle : Envoyer les emails HTML (OTP inscription & réinitialisation MDP).
// Stratégie de transport :
//   1. Brevo API HTTP (HTTPS port 443) si BREVO_API_KEY est défini
//      -> Indispensable sur Render Free (qui bloque les ports SMTP 25/465/587).
//   2. Nodemailer SMTP (local / serveur payant) si SMTP_USER & SMTP_PASS sont définis.
//   3. Fallback dev : affiche le code OTP dans la console si rien n'est configuré.
// ============================================================================

import nodemailer from 'nodemailer';

const BREVO_API_URL = 'https://api.brevo.com/v3/smtp/email';

/**
 * Extrait { name, email } depuis une chaîne de type "Nero Compta <mail@domaine.com>"
 * ou un simple "mail@domaine.com".
 */
function parseSender(rawFrom, fallbackName = 'Nero Compta') {
  const value = String(rawFrom || '').trim();
  const match = value.match(/^(?:"?([^"<]+)"?\s*)?<([^>]+)>$/);
  if (match) {
    return {
      name: (match[1] || fallbackName).trim(),
      email: match[2].trim(),
    };
  }
  return { name: fallbackName, email: value };
}

/**
 * Envoie un email via l'API HTTP Brevo (port 443, jamais bloqué par Render).
 */
async function sendViaBrevoHttp({ to, subject, text, html }) {
  const apiKey = process.env.BREVO_API_KEY;
  const senderRaw = process.env.BREVO_SENDER_EMAIL || process.env.SMTP_FROM || process.env.SMTP_USER;
  const sender = parseSender(senderRaw, process.env.BREVO_SENDER_NAME || 'Nero Compta');

  if (!sender.email) {
    throw new Error(
      'BREVO_SENDER_EMAIL (ou SMTP_FROM / SMTP_USER) manquant pour envoyer via Brevo.'
    );
  }

  const response = await fetch(BREVO_API_URL, {
    method: 'POST',
    headers: {
      'api-key': apiKey,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify({
      sender,
      to: [{ email: to }],
      subject,
      textContent: text,
      htmlContent: html,
    }),
    signal: AbortSignal.timeout(10000),
  });

  if (!response.ok) {
    const errorBody = await response.text().catch(() => '');
    throw new Error(`Brevo HTTP ${response.status} : ${errorBody || response.statusText}`);
  }

  return { sent: true, provider: 'brevo-http' };
}

/**
 * Crée le transporteur SMTP Nodemailer (utilisé en local ou si BREVO_API_KEY est absent).
 */
function createSmtpTransporter() {
  if (!process.env.SMTP_USER || !process.env.SMTP_PASS) {
    return null;
  }

  const port = Number(process.env.SMTP_PORT || 465);
  return nodemailer.createTransport({
    host: process.env.SMTP_HOST || 'smtp.gmail.com',
    port,
    secure: port === 465,
    connectionTimeout: 10000,
    greetingTimeout: 10000,
    socketTimeout: 15000,
    auth: {
      user: process.env.SMTP_USER,
      pass: process.env.SMTP_PASS,
    },
  });
}

/**
 * Point d'envoi unique : Brevo HTTP (prioritaire) -> SMTP -> Console dev.
 */
async function dispatchEmail({ to, subject, text, html, devLabel, devCode }) {
  if (process.env.BREVO_API_KEY) {
    return sendViaBrevoHttp({ to, subject, text, html });
  }

  const transporter = createSmtpTransporter();
  if (!transporter) {
    console.log('====================================================');
    console.log(`[MAILER DEV] ${devLabel} pour ${to} : ${devCode}`);
    console.log('====================================================');
    return { devFallback: true };
  }

  await transporter.sendMail({
    from: process.env.SMTP_FROM || process.env.SMTP_USER,
    to,
    subject,
    text,
    html,
  });

  return { sent: true, provider: 'smtp' };
}

/**
 * Envoie le code OTP à 6 chiffres dans un email HTML aux couleurs de Nero Compta.
 *
 * @param {string} toEmail - Adresse email réelle du nouvel utilisateur
 * @param {string} otpCode - Code à 6 chiffres en clair (valable 15 minutes)
 */
export async function sendVerificationOtpEmail(toEmail, otpCode) {
  const html = `
    <div style="background:#090B0A;padding:36px 16px;font-family:Inter,Arial,sans-serif;color:#F2F5F3;">
      <div style="max-width:480px;margin:0 auto;background:#101311;border:1px solid #232A25;border-radius:16px;padding:32px;">
        <div style="font-size:20px;font-weight:800;letter-spacing:-0.02em;margin-bottom:20px;">
          Nero <span style="color:#2FDD72;">Compta</span>
        </div>
        <h1 style="font-size:22px;margin:0 0 10px;color:#F2F5F3;">Confirmez votre adresse email</h1>
        <p style="font-size:14px;line-height:1.6;color:#B6C0B9;margin:0 0 24px;">
          Voici votre code de vérification personnel pour finaliser la création de votre espace Nero Compta :
        </p>
        <div style="background:#161A17;border:1px solid #2FDD72;border-radius:12px;padding:18px;text-align:center;letter-spacing:10px;font-size:30px;font-weight:800;font-family:'JetBrains Mono',monospace;color:#2FDD72;">
          ${otpCode}
        </div>
        <p style="font-size:12px;color:#8B968F;margin:20px 0 0;line-height:1.5;">
          Ce code expire dans <strong>15 minutes</strong>. Si vous n'êtes pas à l'origine de cette demande, ignorez simplement cet email.
        </p>
      </div>
    </div>
  `;

  return dispatchEmail({
    to: toEmail,
    subject: `${otpCode} — Votre code de vérification Nero Compta`,
    text: `Votre code de vérification Nero Compta est : ${otpCode} (valable 15 minutes).`,
    html,
    devLabel: 'Code OTP',
    devCode: otpCode,
  });
}

/**
 * Envoie le code OTP à 6 chiffres pour réinitialiser un mot de passe oublié.
 *
 * @param {string} toEmail - Adresse email du compte
 * @param {string} otpCode - Code à 6 chiffres en clair (valable 15 minutes)
 * @param {'fr'|'en'} language - Langue préférée de l'utilisateur
 */
export async function sendPasswordResetOtpEmail(toEmail, otpCode, language = 'fr') {
  const isEn = language === 'en';

  const title = isEn ? 'Reset your password' : 'Réinitialisez votre mot de passe';
  const intro = isEn
    ? 'Use the 6-digit code below to choose a new password for your Nero Compta account:'
    : 'Utilisez le code à 6 chiffres ci-dessous pour choisir un nouveau mot de passe Nero Compta :';
  const footer = isEn
    ? 'This code expires in <strong>15 minutes</strong>. If you did not request a password reset, you can safely ignore this email.'
    : "Ce code expire dans <strong>15 minutes</strong>. Si vous n'êtes pas à l'origine de cette demande, ignorez simplement cet email.";

  const html = `
    <div style="background:#090B0A;padding:36px 16px;font-family:Inter,Arial,sans-serif;color:#F2F5F3;">
      <div style="max-width:480px;margin:0 auto;background:#101311;border:1px solid #232A25;border-radius:16px;padding:32px;">
        <div style="font-size:20px;font-weight:800;letter-spacing:-0.02em;margin-bottom:20px;">
          Nero <span style="color:#2FDD72;">Compta</span>
        </div>
        <h1 style="font-size:22px;margin:0 0 10px;color:#F2F5F3;">${title}</h1>
        <p style="font-size:14px;line-height:1.6;color:#B6C0B9;margin:0 0 24px;">${intro}</p>
        <div style="background:#161A17;border:1px solid #2FDD72;border-radius:12px;padding:18px;text-align:center;letter-spacing:10px;font-size:30px;font-weight:800;font-family:'JetBrains Mono',monospace;color:#2FDD72;">
          ${otpCode}
        </div>
        <p style="font-size:12px;color:#8B968F;margin:20px 0 0;line-height:1.5;">${footer}</p>
      </div>
    </div>
  `;

  return dispatchEmail({
    to: toEmail,
    subject: isEn
      ? `${otpCode} — Reset your Nero Compta password`
      : `${otpCode} — Réinitialisation de votre mot de passe Nero Compta`,
    text: isEn
      ? `Your Nero Compta password reset code is: ${otpCode} (valid 15 minutes).`
      : `Votre code de réinitialisation Nero Compta est : ${otpCode} (valable 15 minutes).`,
    html,
    devLabel: 'Code RESET MDP',
    devCode: otpCode,
  });
}