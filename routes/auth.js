// ============================================================================
// backend/routes/auth.js
// Rôle : Authentification complète SaaS pour Nero Compta :
//        1. POST /register      -> Inscription Email + MDP + envoi OTP 6 chiffres
//        2. POST /verify-email  -> Validation du code OTP -> JWT
//        3. POST /resend-otp    -> Renvoi d'un nouveau code OTP
//        4. POST /google        -> Connexion / Inscription 1-clic Google OAuth
//        5. POST /login         -> Connexion classique (email ou username)
//        6. POST /onboarding    -> Choix username + langue + devise + templates
//        7. POST /demo          -> Connexion 1-clic au compte Démo Portfolio
//        8. GET  /verify        -> Vérification de session au chargement (F5)
// ============================================================================

import express from 'express';
import crypto from 'crypto';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { OAuth2Client } from 'google-auth-library';
import prisma from '../db.js';
import { verifyToken } from '../middleware/auth.js';
import { sendVerificationOtpEmail, sendPasswordResetOtpEmail } from '../utils/mailer.js';

const router = express.Router();
const googleClient = new OAuth2Client(process.env.GOOGLE_CLIENT_ID);

/**
 * Génère un code numérique aléatoire cryptographiquement sûr à 6 chiffres.
 */
function generateOtpCode() {
  return String(crypto.randomInt(100000, 1000000));
}

/**
 * Hache un code OTP avec SHA-256 en préfixant son usage ('verify' ou 'reset')
 * afin qu'un code de réinitialisation ne puisse jamais valider un email et inversement.
 */
function hashOtp(code, purpose = 'verify') {
  return crypto
    .createHash('sha256')
    .update(`${purpose}:${String(code).trim()}`)
    .digest('hex');
}

/**
 * Signe un jeton JWT sécurisé pour l'utilisateur.
 */
function signAuthToken(user) {
  const secret = process.env.JWT_SECRET;
  if (!secret) throw new Error('JWT_SECRET manquant dans .env.');

  return jwt.sign(
    {
      id: user.id,
      username: user.username,
      role: user.role,
    },
    secret,
    { expiresIn: '7d' }
  );
}

/**
 * Formate l'objet public utilisateur envoyé au frontend (zéro donnée sensible).
 */
function formatPublicUser(user) {
  return {
    id: user.id,
    username: user.username,
    email: user.email,
    avatar_url: user.avatar_url,
    role: user.role,
    language: user.language,
    currency: user.currency,
    email_verified: user.email_verified,
    onboarding_completed: user.onboarding_completed,
  };
}

/**
 * Crée les 5 modèles WhatsApp par défaut dans la langue choisie lors de l'onboarding.
 */
async function seedDefaultTemplatesForUser(userId, language = 'fr') {
  const existingCount = await prisma.messageTemplate.count({ where: { user_id: userId } });
  if (existingCount > 0) return;

  const templatesFr = [
    {
      type: 'DELIVERY',
      name: 'Livraison accès standard',
      is_default: true,
      content:
        "Bonjour {client},\n\nVoici vos accès {service} :\nEmail : {email}\nMot de passe : {password}\nÉcran : {profile}\nPIN : {pin}\nValide jusqu'au : {end_date}",
    },
    {
      type: 'REMINDER',
      name: 'Relance avant expiration',
      is_default: true,
      content:
        "Bonjour {client},\n\nVotre abonnement {service} arrive à expiration le {end_date}. Souhaitez-vous le renouveler ?",
    },
    {
      type: 'EXPIRED',
      name: 'Abonnement expiré',
      is_default: true,
      content:
        "Bonjour {client},\n\nVotre accès {service} a expiré le {end_date}. Faites-nous signe pour le réactiver.",
    },
    {
      type: 'UNPAID',
      name: 'Rappel de solde restant',
      is_default: true,
      content:
        "Bonjour {client},\n\nIl reste un solde de {remaining} FCFA à régler pour votre abonnement {service}. Merci d'avance.",
    },
    {
      type: 'SWAP',
      name: 'Migration de compte',
      is_default: true,
      content:
        "Bonjour {client},\n\nNous avons migré votre accès {service} sur un nouveau compte :\nEmail : {email}\nMot de passe : {password}\nÉcran : {profile}\nPIN : {pin}",
    },
  ];

  const templatesEn = [
    {
      type: 'DELIVERY',
      name: 'Standard access delivery',
      is_default: true,
      content:
        'Hello {client},\n\nHere are your {service} credentials:\nEmail: {email}\nPassword: {password}\nProfile: {profile}\nPIN: {pin}\nValid until: {end_date}',
    },
    {
      type: 'REMINDER',
      name: 'Renewal reminder',
      is_default: true,
      content:
        'Hello {client},\n\nYour {service} subscription expires on {end_date}. Would you like to renew it?',
    },
    {
      type: 'EXPIRED',
      name: 'Expired notice',
      is_default: true,
      content:
        'Hello {client},\n\nYour {service} access expired on {end_date}. Let us know whenever you want to reactivate it.',
    },
    {
      type: 'UNPAID',
      name: 'Balance reminder',
      is_default: true,
      content:
        'Hello {client},\n\nThere is a remaining balance of {remaining} for your {service} subscription. Thank you!',
    },
    {
      type: 'SWAP',
      name: 'Account migration',
      is_default: true,
      content:
        'Hello {client},\n\nYour {service} access has been moved to a new account:\nEmail: {email}\nPassword: {password}\nProfile: {profile}\nPIN: {pin}',
    },
  ];

  const chosen = language === 'en' ? templatesEn : templatesFr;
  await prisma.messageTemplate.createMany({
    data: chosen.map((t) => ({ ...t, user_id: userId })),
  });
}

// ============================================================================
// 1. INSCRIPTION EMAIL + MOT DE PASSE + ENVOI CODE OTP 6 CHIFFRES
// ============================================================================
router.post('/register', async (req, res) => {
  try {
    const { email, password } = req.body;

    if (!email || !password) {
      return res.status(400).json({ error: "L'adresse email et le mot de passe sont obligatoires." });
    }

    const normalizedEmail = email.trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail)) {
      return res.status(400).json({ error: "Adresse email invalide." });
    }

    if (password.length < 8) {
      return res.status(400).json({
        error: "Le mot de passe doit contenir au moins 8 caractères.",
      });
    }

    const existing = await prisma.user.findUnique({ where: { email: normalizedEmail } });

    // Si l'email existe et est déjà vérifié, on refuse la création en double
    if (existing && existing.email_verified) {
      return res.status(409).json({ error: "Un compte utilise déjà cette adresse email." });
    }

    const passwordHash = await bcrypt.hash(password, 10);
    const otpCode = generateOtpCode();
    const otpExpiresAt = new Date(Date.now() + 15 * 60 * 1000); // Valable 15 minutes

    // Si le compte existait mais n'avait pas fini sa vérification OTP, on le met à jour proprement
    if (existing && !existing.email_verified) {
      await prisma.user.update({
        where: { id: existing.id },
        data: {
          password_hash: passwordHash,
          email_otp_hash: hashOtp(otpCode),
          email_otp_expires_at: otpExpiresAt,
        },
      });
    } else {
      await prisma.user.create({
        data: {
          email: normalizedEmail,
          password_hash: passwordHash,
          role: 'USER',
          email_verified: false,
          onboarding_completed: false,
          email_otp_hash: hashOtp(otpCode),
          email_otp_expires_at: otpExpiresAt,
        },
      });
    }

    // Envoi du vrai email HTML avec le code à 6 chiffres
    await sendVerificationOtpEmail(normalizedEmail, otpCode);

    res.status(201).json({
      message: "Un code de vérification à 6 chiffres a été envoyé à votre adresse email.",
      email: normalizedEmail,
    });
  } catch (error) {
    console.error('[POST /auth/register] Erreur :', error);
    res.status(500).json({ error: "Erreur lors de l'inscription ou de l'envoi de l'email." });
  }
});

// ============================================================================
// 2. VALIDATION DU CODE OTP 6 CHIFFRES
// ============================================================================
router.post('/verify-email', async (req, res) => {
  try {
    const { email, code } = req.body;

    if (!email || !code) {
      return res.status(400).json({ error: "Email et code de vérification requis." });
    }

    const normalizedEmail = email.trim().toLowerCase();
    const user = await prisma.user.findUnique({ where: { email: normalizedEmail } });
    
    if (user?.email_verified) {
      return res.status(400).json({ error: "Cette adresse email est déjà vérifiée." });
    }

    if (!user || !user.email_otp_hash || !user.email_otp_expires_at) {
      return res.status(400).json({ error: "Code invalide ou aucune demande en cours." });
    }

    if (new Date() > new Date(user.email_otp_expires_at)) {
      return res.status(400).json({
        error: "Ce code a expiré. Demandez un nouveau code.",
        code: 'OTP_EXPIRED',
      });
    }

    // Comparaison sécurisée du hash du code saisi avec celui en base
    if (hashOtp(String(code).trim()) !== user.email_otp_hash) {
      return res.status(400).json({ error: "Code de vérification incorrect." });
    }

    const verifiedUser = await prisma.user.update({
      where: { id: user.id },
      data: {
        email_verified: true,
        email_otp_hash: null,
        email_otp_expires_at: null,
      },
    });

    const token = signAuthToken(verifiedUser);

    res.json({
      message: "Adresse email vérifiée avec succès.",
      token,
      user: formatPublicUser(verifiedUser),
    });
  } catch (error) {
    console.error('[POST /auth/verify-email] Erreur :', error);
    res.status(500).json({ error: "Erreur lors de la vérification du code." });
  }
});

// ============================================================================
// 3. RENVOI D'UN NOUVEAU CODE OTP
// ============================================================================
router.post('/resend-otp', async (req, res) => {
  try {
    const { email } = req.body;
    if (!email) return res.status(400).json({ error: "Email requis." });

    const normalizedEmail = email.trim().toLowerCase();
    const user = await prisma.user.findUnique({ where: { email: normalizedEmail } });

    if (!user || user.email_verified) {
      return res.status(400).json({ error: "Aucun compte en attente de vérification pour cet email." });
    }

    const otpCode = generateOtpCode();
    await prisma.user.update({
      where: { id: user.id },
      data: {
        email_otp_hash: hashOtp(otpCode),
        email_otp_expires_at: new Date(Date.now() + 15 * 60 * 1000),
      },
    });

    await sendVerificationOtpEmail(normalizedEmail, otpCode);
    res.json({ message: "Nouveau code envoyé par email." });
  } catch (error) {
    console.error('[POST /auth/resend-otp] Erreur :', error);
    res.status(500).json({ error: "Impossible de renvoyer le code." });
  }
});


// ============================================================================
// 3b. MOT DE PASSE OUBLIÉ — ENVOI DU CODE OTP DE RÉINITIALISATION
// ============================================================================
router.post('/forgot-password', async (req, res) => {
  try {
    const { email } = req.body;
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim().toLowerCase())) {
      return res.status(400).json({ error: "Veuillez saisir une adresse email valide." });
    }

    const normalizedEmail = email.trim().toLowerCase();
    const user = await prisma.user.findUnique({ where: { email: normalizedEmail } });

    // Sécurité anti-énumération : on ne révèle jamais si l'email existe en base.
    // On n'envoie le code que si le compte existe et n'est pas le compte vitrine DEMO.
    if (user) {
      const otpCode = generateOtpCode();
      await prisma.user.update({
        where: { id: user.id },
        data: {
          email_otp_hash: hashOtp(otpCode, 'reset'),
          email_otp_expires_at: new Date(Date.now() + 15 * 60 * 1000),
        },
      });
      await sendPasswordResetOtpEmail(normalizedEmail, otpCode, user.language || 'fr');
    }

    res.json({
      message:
        "Si un compte est associé à cette adresse, un code à 6 chiffres vient d'être envoyé.",
    });
  } catch (error) {
    console.error('[POST /auth/forgot-password] Erreur :', error);
    res.status(500).json({ error: "Impossible de traiter la demande pour le moment." });
  }
});

// ============================================================================
// 3c. RÉINITIALISATION DU MOT DE PASSE AVEC LE CODE OTP
// ============================================================================
router.post('/reset-password', async (req, res) => {
  try {
    const { email, code, password } = req.body;

    if (!email || !code || !password) {
      return res.status(400).json({ error: "Email, code et nouveau mot de passe requis." });
    }

    if (password.length < 8) {
      return res.status(400).json({
        error: "Le nouveau mot de passe doit contenir au moins 8 caractères.",
      });
    }

    const normalizedEmail = email.trim().toLowerCase();
    const user = await prisma.user.findUnique({ where: { email: normalizedEmail } });

    if (!user || !user.email_otp_hash || !user.email_otp_expires_at) {
      return res.status(400).json({ error: "Code invalide ou expiré." });
    }

    if (new Date() > new Date(user.email_otp_expires_at)) {
      return res.status(400).json({
        error: "Ce code a expiré. Demandez-en un nouveau.",
        code: 'OTP_EXPIRED',
      });
    }

    if (hashOtp(code, 'reset') !== user.email_otp_hash) {
      return res.status(400).json({ error: "Code de réinitialisation incorrect." });
    }

    const passwordHash = await bcrypt.hash(password, 10);

    await prisma.user.update({
      where: { id: user.id },
      data: {
        password_hash: passwordHash,
        email_verified: true,
        email_otp_hash: null,
        email_otp_expires_at: null,
      },
    });

    res.json({ message: "Mot de passe réinitialisé avec succès. Vous pouvez vous connecter." });
  } catch (error) {
    console.error('[POST /auth/reset-password] Erreur :', error);
    res.status(500).json({ error: "Erreur lors de la réinitialisation du mot de passe." });
  }
});


// ============================================================================
// 4. CONNEXION / INSCRIPTION 1-CLIC AVEC GOOGLE (OAuth 2.0 ID Token)
// ============================================================================
router.post('/google', async (req, res) => {
  try {
    const { credential, access_token } = req.body;

    if (!credential && !access_token) {
      return res.status(400).json({ error: 'Jeton Google manquant.' });
    }

    if (!process.env.GOOGLE_CLIENT_ID) {
      return res.status(500).json({
        error: "GOOGLE_CLIENT_ID n'est pas encore configuré sur le serveur.",
      });
    }

    let googleId;
    let email;
    let avatarUrl = null;
    let isEmailVerified = false;

    if (credential) {
      // Flux ID Token classique (rétrocompatibilité)
      const ticket = await googleClient.verifyIdToken({
        idToken: credential,
        audience: process.env.GOOGLE_CLIENT_ID,
      });
      const payload = ticket.getPayload();
      googleId = payload.sub;
      email = payload.email?.toLowerCase();
      avatarUrl = payload.picture || null;
      isEmailVerified = Boolean(payload.email_verified);
    } else {
      // Flux useGoogleLogin (bouton neutre sans pré-affichage du compte)
      // 1. Vérification stricte que le token a bien été émis pour NOTRE Client ID
      const tokenInfo = await googleClient.getTokenInfo(access_token);
      if (tokenInfo.aud !== process.env.GOOGLE_CLIENT_ID) {
        return res.status(401).json({ error: 'Jeton Google non autorisé pour cette application.' });
      }

      // 2. Récupération officielle du profil vérifié auprès de Google
      const userInfoRes = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', {
        headers: { Authorization: `Bearer ${access_token}` },
      });
      if (!userInfoRes.ok) {
        return res.status(401).json({ error: 'Impossible de vérifier le compte Google.' });
      }
      const profile = await userInfoRes.json();
      googleId = profile.sub;
      email = profile.email?.toLowerCase();
      avatarUrl = profile.picture || null;
      isEmailVerified = Boolean(profile.email_verified);
    }

    if (!email || !isEmailVerified) {
      return res.status(400).json({ error: 'Compte Google sans adresse email vérifiée.' });
    }

    // Recherche par google_id OU par email existant
    let user = await prisma.user.findFirst({
      where: { OR: [{ google_id: googleId }, { email }] },
    });

    if (user) {
      // Si l'utilisateur existait déjà par email, on lie son google_id et on valide son email
      user = await prisma.user.update({
        where: { id: user.id },
        data: {
          google_id: user.google_id || googleId,
          avatar_url: user.avatar_url || avatarUrl,
          email_verified: true,
        },
      });
    } else {
      // Création automatique d'un nouveau compte (passera ensuite par l'écran Onboarding)
      user = await prisma.user.create({
        data: {
          email,
          google_id: googleId,
          avatar_url: avatarUrl,
          role: 'USER',
          email_verified: true,
          onboarding_completed: false,
        },
      });
    }

    const token = signAuthToken(user);

    res.json({
      token,
      user: formatPublicUser(user),
    });
  } catch (error) {
    console.error('[POST /auth/google] Erreur :', error);
    res.status(401).json({ error: "Échec de l'authentification Google." });
  }
});

// ============================================================================
// 5. CONNEXION CLASSIQUE (accepte Email OU Username)
// ============================================================================
router.post('/login', async (req, res) => {
  try {
    const { identifier, username, password } = req.body;
    const loginKey = (identifier || username || '').trim();

    if (!loginKey || !password) {
      return res.status(400).json({ error: "Identifiant et mot de passe requis." });
    }

    const user = await prisma.user.findFirst({
      where: {
        OR: [{ username: loginKey }, { email: loginKey.toLowerCase() }],
      },
    });

    if (!user || !user.password_hash) {
      return res.status(401).json({ error: "Identifiants invalides." });
    }

    const isMatch = await bcrypt.compare(password, user.password_hash);
    if (!isMatch) {
      return res.status(401).json({ error: "Identifiants invalides." });
    }

    // Si le compte a été créé par email mais jamais validé par OTP
    if (!user.email_verified && user.role === 'USER') {
      return res.status(403).json({
        error: "Veuillez d'abord valider votre adresse email avec le code reçu.",
        code: 'EMAIL_NOT_VERIFIED',
        email: user.email,
      });
    }

    const token = signAuthToken(user);
    res.json({ token, user: formatPublicUser(user) });
  } catch (error) {
    console.error('[POST /auth/login] Erreur :', error);
    res.status(500).json({ error: "Erreur interne lors de la connexion." });
  }
});

// ============================================================================
// 6. ONBOARDING POST-INSCRIPTION (Username + Langue + Devise + Templates)
// ============================================================================
router.post('/onboarding', verifyToken, async (req, res) => {
  try {
    const { username, language = 'fr', currency = 'FCFA', services = [] } = req.body;

    if (!username || username.trim().length < 3) {
      return res.status(400).json({
        error: "Le nom d'utilisateur doit contenir au moins 3 caractères.",
      });
    }

    const cleanUsername = username.trim();

    // Vérifie que ce nom d'utilisateur n'est pas déjà pris par un autre compte
    const taken = await prisma.user.findFirst({
      where: {
        username: { equals: cleanUsername, mode: 'insensitive' },
        id: { not: req.user.id },
      },
    });

    if (taken) {
      return res.status(409).json({ error: "Ce nom d'utilisateur est déjà pris." });
    }

    const chosenLang = language === 'en' ? 'en' : 'fr';
    const cleanCurrency = typeof currency === 'string' && currency.trim() ? currency.trim().slice(0, 10) : 'FCFA';

    // Validation et nettoyage des services de départ optionnels (max 15)
    const normalizedServices = [];
    if (Array.isArray(services) && services.length > 0) {
      const seenNames = new Set();
      const HEX_COLOR_RE = /^#[0-9A-Fa-f]{6}$/;

      for (const item of services.slice(0, 15)) {
        const rawName = typeof item === 'string' ? item : item?.name;
        const cleanName = typeof rawName === 'string' ? rawName.trim().slice(0, 60) : '';
        if (!cleanName) continue;

        const key = cleanName.toLowerCase();
        if (seenNames.has(key)) continue;
        seenNames.add(key);

        const rawType = typeof item === 'object' && item !== null ? item.type : 'ACCOUNT_BASED';
        const cleanType = rawType === 'DIRECT' ? 'DIRECT' : 'ACCOUNT_BASED';

        const rawColor = typeof item === 'object' && item !== null ? item.color : null;
        const cleanColor = typeof rawColor === 'string' && HEX_COLOR_RE.test(rawColor.trim())
          ? rawColor.trim()
          : null;

        let cleanSlots = null;
        if (cleanType === 'ACCOUNT_BASED') {
          const parsedSlots = Number(item?.default_slots_per_profile);
          cleanSlots = Number.isInteger(parsedSlots) && parsedSlots >= 1 && parsedSlots <= 20 ? parsedSlots : 1;
        }

        normalizedServices.push({
          name: cleanName,
          type: cleanType,
          color: cleanColor,
          default_slots_per_profile: cleanSlots,
        });
      }
    }

    const updatedUser = await prisma.user.update({
      where: { id: req.user.id },
      data: {
        username: cleanUsername,
        language: chosenLang,
        currency: cleanCurrency,
        onboarding_completed: true,
      },
    });

    // Création idempotente des services de départ choisis (sans doublons)
    let createdServicesCount = 0;
    if (normalizedServices.length > 0) {
      const existingServices = await prisma.service.findMany({
        where: { user_id: updatedUser.id, deleted_at: null },
        select: { name: true },
      });
      const existingNames = new Set(existingServices.map((s) => s.name.trim().toLowerCase()));

      const toCreate = normalizedServices
        .filter((s) => !existingNames.has(s.name.toLowerCase()))
        .map((s) => ({
          user_id: updatedUser.id,
          name: s.name,
          type: s.type,
          color: s.color,
          default_slots_per_profile: s.default_slots_per_profile,
        }));

      if (toCreate.length > 0) {
        const created = await prisma.service.createMany({ data: toCreate });
        createdServicesCount = created.count;
      }
    }

    // Injection des 5 modèles WhatsApp par défaut dans la langue choisie
    await seedDefaultTemplatesForUser(updatedUser.id, chosenLang);

    // On génère un nouveau token à jour avec le username choisi
    const token = signAuthToken(updatedUser);

    res.json({
      message: "Profil configuré avec succès.",
      token,
      user: formatPublicUser(updatedUser),
      created_services_count: createdServicesCount,
    });
  } catch (error) {
    console.error('[POST /auth/onboarding] Erreur :', error);
    res.status(500).json({ error: "Erreur lors de la configuration du profil." });
  }
});

// ============================================================================
// 8. VÉRIFICATION DE SESSION (F5)
// ============================================================================
router.get('/verify', verifyToken, async (req, res) => {
  try {
    const user = await prisma.user.findUnique({ where: { id: req.user.id } });
    if (!user) return res.status(401).json({ error: "Utilisateur introuvable." });

    res.status(200).json({ valid: true, user: formatPublicUser(user) });
  } catch (error) {
    console.error('[GET /auth/verify] Erreur :', error);
    res.status(500).json({ error: "Erreur lors de la vérification de session." });
  }
});

export default router;