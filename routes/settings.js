// ============================================================================
// backend/routes/settings.js
// Rôle : Regrouper les fonctionnalités transverses de Nero Compta V2 :
//        1. Profil & configuration Telegram (avec bouton "Tester l'alerte")
//        2. Modèles de messages WhatsApp (CRUD complet)
//        3. Corbeille globale (vue unifiée de tous les éléments Soft Deleted)
//        4. Journal d'audit (ActivityLog)
// ============================================================================

import express from 'express';
import crypto from 'crypto';
import prisma from '../db.js';
import { encrypt, decrypt } from '../utils/crypto.js';
import { logActivity } from '../utils/activityLogger.js';
import { sendVerificationOtpEmail } from '../utils/mailer.js';

const router = express.Router();

const VALID_TEMPLATE_TYPES = ['DELIVERY', 'REMINDER', 'EXPIRED', 'UNPAID', 'SWAP', 'CUSTOM'];

// ============================================================================
// 1. PRÉFÉRENCES UTILISATEUR & TELEGRAM
// ============================================================================

/**
 * GET /api/settings/profile
 * Renvoie les préférences de l'utilisateur (sans jamais exposer le token Telegram en clair).
 */
const MAX_AVATAR_DATA_URL_LENGTH = 150000; // ~110 Ko max (avatar 160x160 compressé)

function validateAvatarUrl(raw) {
  if (raw === null || raw === '') return { ok: true, value: null };
  const str = String(raw).trim();
  if (/^https:\/\//i.test(str) && str.length <= 500) {
    return { ok: true, value: str };
  }
  if (/^data:image\/(jpeg|jpg|png|webp);base64,[A-Za-z0-9+/=]+$/i.test(str)) {
    if (str.length > MAX_AVATAR_DATA_URL_LENGTH) {
      return { ok: false, error: "L'image est trop lourde. Choisissez une photo plus légère." };
    }
    return { ok: true, value: str };
  }
  return { ok: false, error: "Format d'image invalide (JPEG, PNG ou WebP uniquement)." };
}

router.get('/profile', async (req, res) => {
  try {
    const user = await prisma.user.findUnique({
      where: { id: req.user.id },
      select: {
        id: true,
        username: true,
        email: true,
        avatar_url: true,
        role: true,
        language: true,
        currency: true,
        telegram_chat_id: true,
        telegram_bot_token_encrypted: true,
        alert_days_before: true,
      },
    });

    if (!user) return res.status(404).json({ error: "Utilisateur introuvable." });

    res.json({
      id: user.id,
      username: user.username,
      email: user.email,
      avatar_url: user.avatar_url,
      role: user.role,
      language: user.language,
      currency: user.currency,
      telegram_chat_id: user.telegram_chat_id,
      // On indique seulement si un token est configuré, sans jamais le renvoyer au navigateur
      has_telegram_token: Boolean(user.telegram_bot_token_encrypted),
      alert_days_before: user.alert_days_before,
    });
  } catch (error) {
    console.error('[GET /settings/profile] Erreur :', error);
    res.status(500).json({ error: "Erreur lors du chargement des paramètres." });
  }
});

/**
 * PUT /api/settings/profile
 * Met à jour le profil (pseudo, photo de profil compressée, devise, langue,
 * délai d'alerte et config Telegram chiffrée AES-256).
 */
router.put('/profile', async (req, res) => {
  try {
    const {
      username,
      email,
      avatar_url,
      currency,
      language,
      telegram_bot_token,
      telegram_chat_id,
      alert_days_before,
    } = req.body;

    const existing = await prisma.user.findUnique({ where: { id: req.user.id } });
    if (!existing) return res.status(404).json({ error: "Utilisateur introuvable." });

    let nextUsername = existing.username;
    if (username !== undefined) {
      const cleaned = String(username || '').trim();
      if (cleaned.length < 2 || cleaned.length > 40) {
        return res.status(400).json({ error: "Le nom d'utilisateur doit contenir entre 2 et 40 caractères." });
      }
      if (cleaned.toLowerCase() !== String(existing.username || '').toLowerCase()) {
        const taken = await prisma.user.findFirst({
          where: {
            id: { not: req.user.id },
            username: { equals: cleaned, mode: 'insensitive' },
          },
          select: { id: true },
        });
        if (taken) {
          return res.status(409).json({ error: "Ce nom d'utilisateur est déjà utilisé." });
        }
      }
      nextUsername = cleaned;
    }

    let nextAvatarUrl = existing.avatar_url;
    if (avatar_url !== undefined) {
      const check = validateAvatarUrl(avatar_url);
      if (!check.ok) {
        return res.status(400).json({ error: check.error });
      }
      nextAvatarUrl = check.value;
    }

    // L'email ne se modifie jamais directement ici : il passe par /email/request-change + OTP
    const updated = await prisma.user.update({
      where: { id: req.user.id },
      data: {
        username: nextUsername,
        avatar_url: nextAvatarUrl,
        currency: currency ? currency.trim() : existing.currency,
        language: language === 'en' ? 'en' : language === 'fr' ? 'fr' : existing.language,
        telegram_chat_id:
          telegram_chat_id !== undefined
            ? telegram_chat_id
              ? telegram_chat_id.trim()
              : null
            : existing.telegram_chat_id,
        // Chiffrement AES-256-GCM du token Telegram uniquement s'il est modifié
        telegram_bot_token_encrypted:
          telegram_bot_token !== undefined && telegram_bot_token !== ''
            ? encrypt(telegram_bot_token.trim())
            : existing.telegram_bot_token_encrypted,
        alert_days_before:
          alert_days_before !== undefined
            ? Math.max(1, Math.min(30, parseInt(alert_days_before, 10) || 3))
            : existing.alert_days_before,
      },
    });

    await logActivity({
      userId: req.user.id,
      entityType: 'USER',
      entityId: req.user.id,
      action: 'SETTINGS_UPDATED',
      details: {
        username: updated.username,
        currency: updated.currency,
        language: updated.language,
        alert_days_before: updated.alert_days_before,
        avatar_updated: avatar_url !== undefined,
      },
    });

    res.json({
      message: "Paramètres mis à jour.",
      username: updated.username,
      email: updated.email,
      avatar_url: updated.avatar_url,
      language: updated.language,
      currency: updated.currency,
      alert_days_before: updated.alert_days_before,
      telegram_chat_id: updated.telegram_chat_id,
      has_telegram_token: Boolean(updated.telegram_bot_token_encrypted),
    });
  } catch (error) {
    console.error('[PUT /settings/profile] Erreur :', error);
    res.status(500).json({ error: "Erreur lors de la mise à jour des paramètres." });
  }
});


function hashEmailChangeOtp(newEmail, code) {
  return crypto
    .createHash('sha256')
    .update(`email-change:${String(newEmail).trim().toLowerCase()}:${String(code).trim()}`)
    .digest('hex');
}

/**
 * POST /api/settings/email/request-change
 * Étape 1 : envoie un code OTP à 6 chiffres sur la nouvelle adresse email
 * sans modifier l'email actuel tant que le code n'est pas validé.
 */
router.post('/email/request-change', async (req, res) => {
  try {
    const rawEmail = String(req.body?.new_email || '').trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(rawEmail)) {
      return res.status(400).json({ error: "Adresse email invalide." });
    }

    const currentUser = await prisma.user.findUnique({ where: { id: req.user.id } });
    if (!currentUser) return res.status(404).json({ error: "Utilisateur introuvable." });

    if (String(currentUser.email || '').trim().toLowerCase() === rawEmail) {
      return res.status(400).json({ error: "Cette adresse email est déjà celle de votre compte." });
    }

    const taken = await prisma.user.findFirst({
      where: {
        id: { not: req.user.id },
        email: { equals: rawEmail, mode: 'insensitive' },
      },
      select: { id: true },
    });
    if (taken) {
      return res.status(409).json({ error: "Cette adresse email est déjà utilisée par un autre compte." });
    }

    const otpCode = String(crypto.randomInt(100000, 1000000));
    const otpHash = hashEmailChangeOtp(rawEmail, otpCode);
    const expiresAt = new Date(Date.now() + 15 * 60 * 1000);

    await prisma.user.update({
      where: { id: req.user.id },
      data: {
        email_otp_hash: otpHash,
        email_otp_expires_at: expiresAt,
      },
    });

    await sendVerificationOtpEmail(rawEmail, otpCode);

    res.json({
      message: `Un code de vérification à 6 chiffres a été envoyé à ${rawEmail}.`,
      pending_email: rawEmail,
    });
  } catch (error) {
    console.error('[POST /settings/email/request-change] Erreur :', error);
    res.status(500).json({ error: "Impossible d'envoyer le code de vérification pour le moment." });
  }
});

/**
 * POST /api/settings/email/confirm-change
 * Étape 2 : vérifie le code OTP lié à new_email, puis applique le changement d'email.
 */
router.post('/email/confirm-change', async (req, res) => {
  try {
    const rawEmail = String(req.body?.new_email || '').trim().toLowerCase();
    const code = String(req.body?.code || '').trim();

    if (!rawEmail || !/^\d{6}$/.test(code)) {
      return res.status(400).json({ error: "Veuillez saisir le code à 6 chiffres reçu par email." });
    }

    const user = await prisma.user.findUnique({ where: { id: req.user.id } });
    if (!user) return res.status(404).json({ error: "Utilisateur introuvable." });

    if (!user.email_otp_hash || !user.email_otp_expires_at || user.email_otp_expires_at < new Date()) {
      return res.status(400).json({ error: "Code expiré ou inexistant. Demandez un nouveau code." });
    }

    const expectedHash = hashEmailChangeOtp(rawEmail, code);
    if (expectedHash !== user.email_otp_hash) {
      return res.status(400).json({ error: "Code de vérification incorrect." });
    }

    const taken = await prisma.user.findFirst({
      where: {
        id: { not: req.user.id },
        email: { equals: rawEmail, mode: 'insensitive' },
      },
      select: { id: true },
    });
    if (taken) {
      return res.status(409).json({ error: "Cette adresse email est déjà utilisée par un autre compte." });
    }

    const previousEmail = user.email;
    const updated = await prisma.user.update({
      where: { id: req.user.id },
      data: {
        email: rawEmail,
        email_verified: true,
        email_otp_hash: null,
        email_otp_expires_at: null,
      },
    });

    await logActivity({
      userId: req.user.id,
      entityType: 'USER',
      entityId: req.user.id,
      action: 'EMAIL_CHANGED',
      details: { from: previousEmail, to: rawEmail },
    });

    res.json({
      message: "Adresse email vérifiée et mise à jour avec succès.",
      email: updated.email,
    });
  } catch (error) {
    console.error('[POST /settings/email/confirm-change] Erreur :', error);
    res.status(500).json({ error: "Erreur lors de la confirmation du nouvel email." });
  }
});

/**
 * POST /api/settings/telegram/test
 * Envoie un message de test immédiat sur le bot Telegram configuré.
 */
router.post('/telegram/test', async (req, res) => {
  try {
    const user = await prisma.user.findUnique({ where: { id: req.user.id } });

    const botToken = user?.telegram_bot_token_encrypted
      ? decrypt(user.telegram_bot_token_encrypted)
      : process.env.TELEGRAM_BOT_TOKEN;
    const chatId = user?.telegram_chat_id || process.env.TELEGRAM_CHAT_ID;

    if (!botToken || !chatId) {
      return res.status(400).json({
        error: "Configurez d'abord votre Token Bot Telegram et votre Chat ID.",
      });
    }

    const response = await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: chatId,
        text: `Test réussi depuis *Nero Compta V2* !\nVos alertes automatiques sont bien connectées.`,
        parse_mode: 'Markdown',
      }),
    });

    const data = await response.json();
    if (!response.ok) {
      return res.status(400).json({
        error: `Telegram a refusé l'envoi : ${data.description || 'Erreur inconnue'}`,
      });
    }

    res.json({ success: true, message: "Message de test envoyé sur Telegram !" });
  } catch (error) {
    console.error('[POST /settings/telegram/test] Erreur :', error);
    res.status(500).json({ error: "Impossible de contacter l'API Telegram." });
  }
});


/**
 * POST /api/settings/telegram/send-now
 * Envoie immédiatement sur Telegram le vrai bilan opérationnel du jour
 * (abonnements à relancer, impayés en cours, comptes fournisseurs à renouveler).
 */
router.post('/telegram/send-now', async (req, res) => {
  try {
    const user = await prisma.user.findUnique({ where: { id: req.user.id } });
    const botToken = user?.telegram_bot_token_encrypted
      ? decrypt(user.telegram_bot_token_encrypted)
      : process.env.TELEGRAM_BOT_TOKEN;
    const chatId = user?.telegram_chat_id || process.env.TELEGRAM_CHAT_ID;

    if (!botToken || !chatId) {
      return res.status(400).json({
        error: "Configurez d'abord votre Token Bot Telegram et votre Chat ID.",
      });
    }

    const isEn = user?.language === 'en';
    const locale = isEn ? 'en-US' : 'fr-FR';
    const currency = user?.currency || 'FCFA';
    const daysWindow = user?.alert_days_before || 3;

    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const limitDate = new Date(today);
    limitDate.setDate(limitDate.getDate() + daysWindow);
    limitDate.setHours(23, 59, 59, 999);

    const in7Days = new Date(today);
    in7Days.setDate(in7Days.getDate() + 7);
    in7Days.setHours(23, 59, 59, 999);

    // Récupération des urgences exactes de l'utilisateur
    const [expiringSubs, unpaidSubs, accountsToRenew] = await Promise.all([
      prisma.subscription.findMany({
        where: {
          user_id: req.user.id,
          deleted_at: null,
          status: 'ACTIVE',
          end_date: { gte: today, lte: limitDate },
        },
        include: { client: true, service: true },
        orderBy: { end_date: 'asc' },
      }),
      prisma.subscription.findMany({
        where: {
          user_id: req.user.id,
          deleted_at: null,
          payment_status: { in: ['PENDING', 'PARTIAL'] },
        },
        include: { client: true, service: true },
      }),
      prisma.account.findMany({
        where: {
          user_id: req.user.id,
          deleted_at: null,
          status: 'ACTIVE',
          next_renewal_date: { lte: in7Days },
        },
        include: { service: true },
        orderBy: { next_renewal_date: 'asc' },
      }),
    ]);

    const unpaidTotal = unpaidSubs.reduce(
      (sum, s) => sum + Math.max(0, s.agreed_price - s.amount_paid),
      0
    );

    // Construction du message propre (sans surcharge)
    const lines = [
      isEn
        ? `Nero Compta — Daily Alert (${new Date().toLocaleDateString(locale)})`
        : `Nero Compta — Bilan du jour (${new Date().toLocaleDateString(locale)})`,
      '',
      isEn
        ? `Expiring soon (${daysWindow}d): ${expiringSubs.length}`
        : `Expirations proches (${daysWindow} j) : ${expiringSubs.length}`,
      ...expiringSubs.slice(0, 10).map(
        (s) =>
          `- ${s.client.name} (${s.service.name}) -> ${new Date(s.end_date).toLocaleDateString(locale)}`
      ),
      '',
      isEn
        ? `Unpaid balances: ${unpaidSubs.length} (${unpaidTotal.toLocaleString(locale)} ${currency})`
        : `Impayes a encaisser : ${unpaidSubs.length} (${unpaidTotal.toLocaleString(locale)} ${currency})`,
      ...unpaidSubs.slice(0, 10).map((s) => {
        const due = Math.max(0, s.agreed_price - s.amount_paid);
        return `- ${s.client.name} (${s.service.name}) : ${due.toLocaleString(locale)} ${currency}`;
      }),
      '',
      isEn
        ? `Provider accounts to renew (7d): ${accountsToRenew.length}`
        : `Comptes fournisseurs a renouveler (7 j) : ${accountsToRenew.length}`,
      ...accountsToRenew.slice(0, 10).map(
        (a) =>
          `- ${a.label || a.email} (${a.service?.name || ''}) -> ${new Date(a.next_renewal_date).toLocaleDateString(locale)}`
      ),
    ];

    const tgRes = await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: chatId,
        text: lines.join('\n'),
      }),
    });

    if (!tgRes.ok) {
      const errBody = await tgRes.text();
      return res.status(400).json({ error: `Erreur Telegram : ${errBody}` });
    }

    res.json({
      message: isEn ? 'Daily Telegram report sent!' : 'Bilan du jour envoyé sur Telegram !',
    });
  } catch (error) {
    console.error('[POST /settings/telegram/send-now] Erreur :', error);
    res.status(500).json({ error: "Impossible d'envoyer le bilan Telegram." });
  }
});

// ============================================================================
// 2. MODÈLES DE MESSAGES WHATSAPP (MessageTemplate)
// ============================================================================

router.get('/templates', async (req, res) => {
  try {
    const templates = await prisma.messageTemplate.findMany({
      where: { user_id: req.user.id },
      orderBy: [{ type: 'asc' }, { is_default: 'desc' }],
    });
    res.json(templates);
  } catch (error) {
    console.error('[GET /settings/templates] Erreur :', error);
    res.status(500).json({ error: "Erreur lors du chargement des modèles WhatsApp." });
  }
});

router.post('/templates', async (req, res) => {
  try {
    const { type, name, content, is_default = false } = req.body;

    if (!name || !content) {
      return res.status(400).json({ error: "Le nom et le contenu du modèle sont obligatoires." });
    }

    const finalType = VALID_TEMPLATE_TYPES.includes(type) ? type : 'CUSTOM';

    const created = await prisma.$transaction(async (tx) => {
      // Si ce modèle devient le modèle par défaut de son type, on désactive les autres
      if (is_default) {
        await tx.messageTemplate.updateMany({
          where: { user_id: req.user.id, type: finalType },
          data: { is_default: false },
        });
      }

      return tx.messageTemplate.create({
        data: {
          user_id: req.user.id,
          type: finalType,
          name: name.trim(),
          content,
          is_default: Boolean(is_default),
        },
      });
    });

    res.status(201).json(created);
  } catch (error) {
    console.error('[POST /settings/templates] Erreur :', error);
    res.status(500).json({ error: "Erreur lors de la création du modèle." });
  }
});

router.put('/templates/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const { name, content, is_default } = req.body;

    const existing = await prisma.messageTemplate.findFirst({
      where: { id, user_id: req.user.id },
    });

    if (!existing) return res.status(404).json({ error: "Modèle introuvable." });

    const updated = await prisma.$transaction(async (tx) => {
      if (is_default) {
        await tx.messageTemplate.updateMany({
          where: { user_id: req.user.id, type: existing.type, id: { not: id } },
          data: { is_default: false },
        });
      }

      return tx.messageTemplate.update({
        where: { id },
        data: {
          name: name !== undefined ? name.trim() : existing.name,
          content: content !== undefined ? content : existing.content,
          is_default: is_default !== undefined ? Boolean(is_default) : existing.is_default,
        },
      });
    });

    res.json(updated);
  } catch (error) {
    console.error('[PUT /settings/templates/:id] Erreur :', error);
    res.status(500).json({ error: "Erreur lors de la modification du modèle." });
  }
});

router.delete('/templates/:id', async (req, res) => {
  try {
    const { id } = req.params;

    const existing = await prisma.messageTemplate.findFirst({
      where: { id, user_id: req.user.id },
    });
    if (!existing) return res.status(404).json({ error: "Modèle introuvable." });

    await prisma.messageTemplate.delete({ where: { id } });
    res.json({ message: "Modèle supprimé." });
  } catch (error) {
    console.error('[DELETE /settings/templates/:id] Erreur :', error);
    res.status(500).json({ error: "Erreur lors de la suppression du modèle." });
  }
});

// ============================================================================
// 3. CORBEILLE GLOBALE & JOURNAL D'AUDIT (ActivityLog)
// ============================================================================

/**
 * GET /api/settings/trash
 * Regroupe en un seul appel tout ce qui est actuellement dans la corbeille
 * (services, comptes, clients, abonnements, dépenses) pour permettre la restauration.
 */
router.get('/trash', async (req, res) => {
  try {
    const userId = req.user.id;

    const [services, accounts, clients, subscriptions, expenses] = await Promise.all([
      prisma.service.findMany({
        where: { user_id: userId, deleted_at: { not: null } },
        orderBy: { deleted_at: 'desc' },
      }),
      prisma.account.findMany({
        where: { user_id: userId, deleted_at: { not: null } },
        select: {
          id: true,
          label: true,
          email: true,
          deleted_at: true,
          service: { select: { name: true } },
        },
        orderBy: { deleted_at: 'desc' },
      }),
      prisma.client.findMany({
        where: { user_id: userId, deleted_at: { not: null } },
        orderBy: { deleted_at: 'desc' },
      }),
      prisma.subscription.findMany({
        where: { user_id: userId, deleted_at: { not: null } },
        include: {
          client: { select: { name: true } },
          service: { select: { name: true } },
        },
        orderBy: { deleted_at: 'desc' },
      }),
      prisma.expense.findMany({
        where: { user_id: userId, deleted_at: { not: null } },
        orderBy: { deleted_at: 'desc' },
      }),
    ]);

    res.json({ services, accounts, clients, subscriptions, expenses });
  } catch (error) {
    console.error('[GET /settings/trash] Erreur :', error);
    res.status(500).json({ error: "Erreur lors du chargement de la corbeille." });
  }
});

/**
 * GET /api/settings/activity
 * Renvoie les 50 dernières actions tracées dans ActivityLog.
 */
router.get('/activity', async (req, res) => {
  try {
    const limit = Math.min(200, parseInt(req.query.limit || 80, 10));
    const entityTypeFilter = req.query.entityType ? String(req.query.entityType).toUpperCase() : null;

    const logs = await prisma.activityLog.findMany({
      where: {
        user_id: req.user.id,
        ...(entityTypeFilter && entityTypeFilter !== 'ALL' ? { entity_type: entityTypeFilter } : {}),
      },
      orderBy: { created_at: 'desc' },
      take: limit,
    });

    // Collecte des IDs par type pour résoudre les vrais noms en une seule passe SQL
    const idsByType = {
      CLIENT: new Set(),
      ACCOUNT: new Set(),
      SERVICE: new Set(),
      SUBSCRIPTION: new Set(),
      EXPENSE: new Set(),
      PROFILE: new Set(),
    };

    for (const log of logs) {
      if (idsByType[log.entity_type] && log.entity_id) {
        idsByType[log.entity_type].add(log.entity_id);
      }
      const d = log.details && typeof log.details === 'object' ? log.details : {};
      if (d.client_id) idsByType.CLIENT.add(d.client_id);
      if (d.account_id) idsByType.ACCOUNT.add(d.account_id);
      if (d.service_id) idsByType.SERVICE.add(d.service_id);
      if (d.subscription_id) idsByType.SUBSCRIPTION.add(d.subscription_id);
    }

    const [clients, accounts, services, subscriptions, expenses, profiles] = await Promise.all([
      idsByType.CLIENT.size
        ? prisma.client.findMany({
            where: { id: { in: [...idsByType.CLIENT] }, user_id: req.user.id },
            select: { id: true, name: true, whatsapp_number: true },
          })
        : [],
      idsByType.ACCOUNT.size
        ? prisma.account.findMany({
            where: { id: { in: [...idsByType.ACCOUNT] }, user_id: req.user.id },
            select: { id: true, label: true, email: true, service: { select: { name: true } } },
          })
        : [],
      idsByType.SERVICE.size
        ? prisma.service.findMany({
            where: { id: { in: [...idsByType.SERVICE] }, user_id: req.user.id },
            select: { id: true, name: true },
          })
        : [],
      idsByType.SUBSCRIPTION.size
        ? prisma.subscription.findMany({
            where: { id: { in: [...idsByType.SUBSCRIPTION] }, user_id: req.user.id },
            select: {
              id: true,
              agreed_price: true,
              client: { select: { name: true } },
              service: { select: { name: true } },
            },
          })
        : [],
      idsByType.EXPENSE.size
        ? prisma.expense.findMany({
            where: { id: { in: [...idsByType.EXPENSE] }, user_id: req.user.id },
            select: { id: true, category: true, amount: true, description: true },
          })
        : [],
      idsByType.PROFILE.size
        ? prisma.profile.findMany({
            where: { id: { in: [...idsByType.PROFILE] }, account: { user_id: req.user.id } },
            select: { id: true, name: true, account: { select: { label: true, email: true } } },
          })
        : [],
    ]);

    const clientMap = new Map(clients.map((c) => [c.id, c]));
    const accountMap = new Map(accounts.map((a) => [a.id, a]));
    const serviceMap = new Map(services.map((s) => [s.id, s]));
    const subMap = new Map(subscriptions.map((s) => [s.id, s]));
    const expMap = new Map(expenses.map((e) => [e.id, e]));
    const profMap = new Map(profiles.map((p) => [p.id, p]));

    const enriched = logs.map((log) => {
      const d = log.details && typeof log.details === 'object' ? log.details : {};
      let targetLabel = null;

      if (log.entity_type === 'CLIENT') {
        const c = clientMap.get(log.entity_id);
        targetLabel = c ? `${c.name} (${c.whatsapp_number})` : d.name || null;
      } else if (log.entity_type === 'ACCOUNT') {
        const a = accountMap.get(log.entity_id);
        targetLabel = a
          ? `${a.label || a.service?.name || 'Compte'} — ${a.email}`
          : d.email || d.label || null;
      } else if (log.entity_type === 'SERVICE') {
        const s = serviceMap.get(log.entity_id);
        targetLabel = s ? s.name : d.name || null;
      } else if (log.entity_type === 'SUBSCRIPTION') {
        const s = subMap.get(log.entity_id);
        targetLabel = s
          ? `${s.client?.name || 'Client'} • ${s.service?.name || 'Service'}`
          : null;
      } else if (log.entity_type === 'PAYMENT') {
        const s = d.subscription_id ? subMap.get(d.subscription_id) : null;
        targetLabel = s ? `${s.client?.name || 'Client'} • ${s.service?.name || 'Service'}` : null;
      } else if (log.entity_type === 'EXPENSE') {
        const e = expMap.get(log.entity_id);
        targetLabel = e
          ? `${e.category}${e.description ? ` (${e.description})` : ''}`
          : d.category || null;
      } else if (log.entity_type === 'PROFILE') {
        const p = profMap.get(log.entity_id);
        targetLabel = p
          ? `${p.name} (${p.account?.label || p.account?.email || ''})`
          : d.name || null;
      } else if (log.entity_type === 'IMPORT') {
        targetLabel = d.file || 'Sauvegarde V1';
      }

      return {
        ...log,
        target_label: targetLabel,
      };
    });

    res.json(enriched);
  } catch (error) {
    console.error('[GET /settings/activity] Erreur :', error);
    res.status(500).json({ error: "Erreur lors du chargement du journal d'activité." });
  }
});

export default router;