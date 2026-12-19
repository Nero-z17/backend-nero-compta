// ============================================================================
// backend/routes/accounts.js
// Rôle : Gérer les comptes fournisseurs (services ACCOUNT_BASED uniquement),
//        le chiffrement/déchiffrement AES-256-GCM des secrets, les paiements
//        fournisseurs (AccountPayment), la mise en pause/reprise, les profils
//        (écrans), la corbeille (Soft Delete) et la migration rapide (Swap).
// ============================================================================

import express from 'express';
import prisma from '../db.js';
import { encrypt, decrypt } from '../utils/crypto.js';
import { addMonthsSafe, computeNextRenewalDate } from '../utils/dateUtils.js';
import { logActivity } from '../utils/activityLogger.js';

const router = express.Router();

/**
 * Formate un compte provenant de Prisma pour la réponse API :
 * - Déchiffre les 3 colonnes sensibles (password, gmail_password, card_info)
 * - Supprime les colonnes *_encrypted brutes de l'objet JSON renvoyé au front
 */
function formatAccountWithSecrets(account) {
  const {
    password_encrypted,
    gmail_password_encrypted,
    card_info_encrypted,
    ...rest
  } = account;

  return {
    ...rest,
    password: decrypt(password_encrypted),
    gmail_password: decrypt(gmail_password_encrypted),
    card_info: decrypt(card_info_encrypted),
  };
}

/**
 * Passe automatiquement en statut 'EXPIRED' tous les comptes encore marqués
 * 'ACTIVE' dont la date de renouvellement (next_renewal_date) est strictement
 * antérieure à aujourd'hui (00:00). Les comptes 'PAUSED' restent intouchés.
 */
async function syncExpiredAccounts(userId) {
  const startOfToday = new Date();
  startOfToday.setHours(0, 0, 0, 0);

  await prisma.account.updateMany({
    where: {
      user_id: userId,
      deleted_at: null,
      status: 'ACTIVE',
      next_renewal_date: { lt: startOfToday },
    },
    data: { status: 'EXPIRED' },
  });
}

// ============================================================================
// 1. ROUTES PROFILS & SWAP (placées avant /:id pour éviter tout conflit Express)
// ============================================================================

/**
 * PUT /api/accounts/profiles/:profileId
 * Modifie le nom, le PIN ou la capacité cible (max_slots) d'un profil.
 * Vérifie strictement que le compte parent appartient à req.user.id (anti-IDOR).
 */
router.put('/profiles/:profileId', async (req, res) => {
  try {
    const { profileId } = req.params;
    const { name, pin_code, max_slots } = req.body;

    // Vérification de propriété en passant par le compte parent
    const existing = await prisma.profile.findFirst({
      where: {
        id: profileId,
        deleted_at: null,
        account: { user_id: req.user.id },
      },
    });

    if (!existing) {
      return res.status(404).json({ error: "Profil introuvable." });
    }

    const updated = await prisma.profile.update({
      where: { id: profileId },
      data: {
        name: name !== undefined ? name.trim() : existing.name,
        pin_code: pin_code !== undefined ? (pin_code || null) : existing.pin_code,
        max_slots:
          max_slots !== undefined
            ? max_slots === '' || max_slots === null
              ? null
              : parseInt(max_slots, 10)
            : existing.max_slots,
      },
    });

    await logActivity({
      userId: req.user.id,
      entityType: 'PROFILE',
      entityId: updated.id,
      action: 'UPDATED',
      details: { name: updated.name, max_slots: updated.max_slots },
    });

    res.json(updated);
  } catch (error) {
    console.error('[PUT /accounts/profiles/:profileId] Erreur :', error);
    res.status(500).json({ error: "Erreur lors de la modification du profil." });
  }
});

/**
 * DELETE /api/accounts/profiles/:profileId
 * Soft Delete d'un profil (corbeille, sans détruire l'historique des abonnements).
 */
router.delete('/profiles/:profileId', async (req, res) => {
  try {
    const { profileId } = req.params;

    const existing = await prisma.profile.findFirst({
      where: {
        id: profileId,
        deleted_at: null,
        account: { user_id: req.user.id },
      },
    });

    if (!existing) {
      return res.status(404).json({ error: "Profil introuvable." });
    }

    await prisma.profile.update({
      where: { id: profileId },
      data: { deleted_at: new Date() },
    });

    await logActivity({
      userId: req.user.id,
      entityType: 'PROFILE',
      entityId: profileId,
      action: 'SOFT_DELETED',
      details: { name: existing.name },
    });

    res.json({ message: `Profil "${existing.name}" déplacé dans la corbeille.` });
  } catch (error) {
    console.error('[DELETE /accounts/profiles/:profileId] Erreur :', error);
    res.status(500).json({ error: "Erreur lors de la suppression du profil." });
  }
});

/**
 * POST /api/accounts/profiles/:sourceProfileId/swap
 * Migration rapide (Swap) : transfère tous les abonnements ACTIFS d'un écran
 * source (ex: compte bloqué/banni) vers un écran cible en une seule transaction.
 * Body attendu : { target_profile_id: "..." }
 */
router.post('/profiles/:sourceProfileId/swap', async (req, res) => {
  try {
    const { sourceProfileId } = req.params;
    const { target_profile_id } = req.body;

    if (!target_profile_id) {
      return res.status(400).json({ error: "Le profil de destination est obligatoire." });
    }

    if (sourceProfileId === target_profile_id) {
      return res.status(400).json({ error: "Les profils source et cible doivent être différents." });
    }

    // Vérification que les deux profils existent, sont actifs et appartiennent à l'utilisateur
    const [sourceProfile, targetProfile] = await Promise.all([
      prisma.profile.findFirst({
        where: { id: sourceProfileId, account: { user_id: req.user.id } },
        include: { account: true },
      }),
      prisma.profile.findFirst({
        where: { id: target_profile_id, deleted_at: null, account: { user_id: req.user.id, deleted_at: null } },
        include: { account: true },
      }),
    ]);

    if (!sourceProfile || !targetProfile) {
      return res.status(404).json({ error: "Profil source ou destination introuvable." });
    }

    // Sécurité métier : on vérifie que les deux comptes sont sur le même service (ex: Netflix -> Netflix)
    if (sourceProfile.account.service_id !== targetProfile.account.service_id) {
      return res.status(400).json({
        error: "Impossible de migrer vers un compte d'un autre service.",
      });
    }

    const today = new Date();
    today.setHours(0, 0, 0, 0);

    // Récupération des abonnements réellement actifs sur l'écran source
    const activeSubs = await prisma.subscription.findMany({
      where: {
        user_id: req.user.id,
        profile_id: sourceProfileId,
        deleted_at: null,
        status: 'ACTIVE',
        end_date: { gte: today },
      },
      include: { client: true },
    });

    if (activeSubs.length === 0) {
      return res.status(400).json({ error: "Aucun abonnement actif à migrer sur ce profil." });
    }

    // Mise à jour atomique de tous les abonnements concernés
    await prisma.subscription.updateMany({
      where: { id: { in: activeSubs.map((s) => s.id) } },
      data: { profile_id: target_profile_id },
    });

    await logActivity({
      userId: req.user.id,
      entityType: 'PROFILE',
      entityId: sourceProfileId,
      action: 'SWAPPED',
      details: {
        from_account: sourceProfile.account.email,
        from_profile: sourceProfile.name,
        to_account: targetProfile.account.email,
        to_profile: targetProfile.name,
        migrated_count: activeSubs.length,
      },
    });

    // On renvoie la liste des clients migrés + les nouveaux accès déchiffrés
    // pour que le frontend puisse proposer l'envoi WhatsApp du modèle SWAP en 1 clic
    res.json({
      message: `${activeSubs.length} client(s) migré(s) avec succès.`,
      migrated_count: activeSubs.length,
      clients: activeSubs.map((s) => ({
        subscription_id: s.id,
        client_id: s.client.id,
        name: s.client.name,
        whatsapp_number: s.client.whatsapp_number,
        end_date: s.end_date,
      })),
      new_access: {
        email: targetProfile.account.email,
        password: decrypt(targetProfile.account.password_encrypted),
        profile_name: targetProfile.name,
        pin_code: targetProfile.pin_code,
      },
    });
  } catch (error) {
    console.error('[POST /accounts/profiles/:id/swap] Erreur :', error);
    res.status(500).json({ error: "Erreur lors de la migration des clients." });
  }
});


/**
 * POST /api/accounts/renew-batch
 * Renouvelle en 1 clic tous les comptes sélectionnés (ou tous les comptes ACTIFS
 * arrivant à échéance dans <= 7 jours si account_ids n'est pas fourni).
 */
router.post('/renew-batch', async (req, res) => {
  try {
    const { account_ids } = req.body || {};
    const now = new Date();
    const in7Days = new Date(now);
    in7Days.setDate(in7Days.getDate() + 7);
    in7Days.setHours(23, 59, 59, 999);

    // Récupère les comptes ciblés appartenant à l'utilisateur connecté
    const accountsToRenew = await prisma.account.findMany({
      where: {
        user_id: req.user.id,
        deleted_at: null,
        status: 'ACTIVE',
        ...(Array.isArray(account_ids) && account_ids.length > 0
          ? { id: { in: account_ids } }
          : { next_renewal_date: { lte: in7Days } }),
      },
    });

    if (accountsToRenew.length === 0) {
      return res.status(400).json({ error: "Aucun compte actif à renouveler pour le moment." });
    }

    // Transaction atomique : crée chaque AccountPayment et avance chaque échéance d'1 mois
    await prisma.$transaction(async (tx) => {
      for (const acc of accountsToRenew) {
        const baseStart =
          acc.next_renewal_date && new Date(acc.next_renewal_date) > now
            ? new Date(acc.next_renewal_date)
            : now;
        const nextDate = addMonthsSafe(baseStart, 1);

        await tx.accountPayment.create({
          data: {
            user_id: req.user.id,
            account_id: acc.id,
            amount: acc.default_cost,
            paid_at: now,
            period_start: baseStart,
            period_end: nextDate,
            note: 'Renouvellement groupé',
          },
        });

        await tx.account.update({
          where: { id: acc.id },
          data: { next_renewal_date: nextDate, status: 'ACTIVE', paused_at: null },
        });
      }
    });

    await logActivity({
      userId: req.user.id,
      entityType: 'ACCOUNT',
      entityId: 'BATCH',
      action: 'RENEWED_BATCH',
      details: { count: accountsToRenew.length },
    });

    res.json({
      message: `${accountsToRenew.length} compte(s) renouvelé(s) avec succès.`,
      count: accountsToRenew.length,
    });
  } catch (error) {
    console.error('[POST /accounts/renew-batch] Erreur :', error);
    res.status(500).json({ error: "Erreur lors du renouvellement groupé." });
  }
});

// ============================================================================
// 2. ROUTES PRINCIPALES : COMPTES FOURNISSEURS (Account)
// ============================================================================

/**
 * GET /api/accounts
 * Liste les comptes fournisseurs de l'utilisateur avec :
 * - secrets déchiffrés
 * - service parent
 * - profils actifs + VRAI compteur d'abonnements actifs à date (corrige le bug V1)
 * - 5 derniers paiements fournisseurs
 */
router.get('/', async (req, res) => {
  try {
    await syncExpiredAccounts(req.user.id);

    const { serviceId, status, onlyDeleted } = req.query;

    const today = new Date();
    today.setHours(0, 0, 0, 0);

    const accounts = await prisma.account.findMany({
      where: {
        user_id: req.user.id,
        deleted_at: onlyDeleted === 'true' ? { not: null } : null,
        ...(serviceId ? { service_id: serviceId } : {}),
        ...(status ? { status } : {}),
      },
      include: {
        service: {
          select: { id: true, name: true, color: true, type: true },
        },
        profiles: {
          where: { deleted_at: null },
          include: {
            // Compteur exact : UNIQUEMENT les abonnements actifs et non expirés aujourd'hui
            _count: {
              select: {
                subscriptions: {
                  where: {
                    deleted_at: null,
                    status: 'ACTIVE',
                    end_date: { gte: today },
                  },
                },
              },
            },
          },
          orderBy: { name: 'asc' },
        },
        account_payments: {
          where: { deleted_at: null },
          orderBy: { paid_at: 'desc' },
          take: 5,
        },
      },
      orderBy: [{ status: 'asc' }, { next_renewal_date: 'asc' }],
    });

    // Déchiffrement propre des secrets avant renvoi au frontend
    const formatted = accounts.map(formatAccountWithSecrets);
    res.json(formatted);
  } catch (error) {
    console.error('[GET /accounts] Erreur :', error);
    res.status(500).json({ error: "Erreur lors de la récupération des comptes." });
  }
});

/**
 * POST /api/accounts
 * Crée un nouveau compte fournisseur avec chiffrement AES-256-GCM des secrets.
 * Crée automatiquement le 1er paiement fournisseur (AccountPayment) dans une
 * transaction Prisma (sauf si create_initial_payment === false).
 */
router.post('/', async (req, res) => {
  try {
    const {
      service_id,
      label,
      email,
      password,
      gmail_password,
      card_info,
      default_cost,
      start_date,
      billing_day,
      notes,
      metadata,
      create_initial_payment = true,
    } = req.body;

    if (!service_id || !email || !password || default_cost === undefined) {
      return res.status(400).json({
        error: "Service, email, mot de passe et coût d'achat sont obligatoires.",
      });
    }

    // Vérification que le service existe, appartient à l'utilisateur et accepte des comptes
    const service = await prisma.service.findFirst({
      where: { id: service_id, user_id: req.user.id, deleted_at: null },
    });

    if (!service) {
      return res.status(404).json({ error: "Service introuvable." });
    }

    if (service.type !== 'ACCOUNT_BASED') {
      return res.status(400).json({
        error: `Le service "${service.name}" est de type DIRECT et ne possède pas de comptes fournisseurs.`,
      });
    }

    // Anti-doublon strict : interdit deux comptes ACTIFS avec le même email sur le même service
    const duplicateEmail = await prisma.account.findFirst({
      where: {
        user_id: req.user.id,
        service_id,
        deleted_at: null,
        email: { equals: email.trim(), mode: 'insensitive' },
      },
    });

    if (duplicateEmail) {
      return res.status(409).json({
        error: `Un compte actif sur ${service.name} utilise déjà l'adresse "${email.trim()}".`,
      });
    }

    const startDateObj = start_date ? new Date(start_date) : new Date();
    const resolvedBillingDay = billing_day
      ? Math.min(31, Math.max(1, parseInt(billing_day, 10)))
      : startDateObj.getDate();

    // Prochain renouvellement exact = startDate + 1 mois sécurisé
    const parsedCost = parseInt(default_cost, 10);
    const shouldPayNow = Boolean(create_initial_payment) && parsedCost > 0;

    // Si payé maintenant -> ACTIF avec prochaine échéance à +1 mois.
    // Si NON payé -> PAUSED (en attente de paiement), next_renewal_date = null, aucun client affectable.
    const nextRenewal = shouldPayNow ? addMonthsSafe(startDateObj, 1) : null;

    const createdAccount = await prisma.$transaction(async (tx) => {
      const account = await tx.account.create({
        data: {
          user_id: req.user.id,
          service_id,
          label: label ? label.trim() : null,
          email: email.trim(),
          password_encrypted: encrypt(password),
          gmail_password_encrypted: encrypt(gmail_password),
          card_info_encrypted: encrypt(card_info),
          default_cost: parsedCost,
          billing_day: resolvedBillingDay,
          next_renewal_date: nextRenewal,
          status: shouldPayNow ? 'ACTIVE' : 'PAUSED',
          paused_at: shouldPayNow ? null : new Date(),
          notes: notes || null,
          metadata: metadata || undefined,
        },
        include: {
          service: { select: { id: true, name: true, color: true, type: true } },
        },
      });

      if (shouldPayNow) {
        await tx.accountPayment.create({
          data: {
            user_id: req.user.id,
            account_id: account.id,
            amount: parsedCost,
            paid_at: startDateObj,
            period_start: startDateObj,
            period_end: nextRenewal,
            note: 'Paiement initial à la création du compte',
          },
        });
      }

      return account;
    });

    await logActivity({
      userId: req.user.id,
      entityType: 'ACCOUNT',
      entityId: createdAccount.id,
      action: 'CREATED',
      details: { service: service.name, email: createdAccount.email, cost: parsedCost },
    });

    res.status(201).json(formatAccountWithSecrets(createdAccount));
  } catch (error) {
    console.error('[POST /accounts] Erreur :', error);
    res.status(500).json({ error: "Erreur lors de la création du compte fournisseur." });
  }
});

/**
 * PUT /api/accounts/:id
 * Met à jour les informations et secrets d'un compte fournisseur.
 */
router.put('/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const {
      label,
      email,
      password,
      gmail_password,
      card_info,
      default_cost,
      billing_day,
      next_renewal_date,
      notes,
      metadata,
    } = req.body;

    const existing = await prisma.account.findFirst({
      where: { id, user_id: req.user.id, deleted_at: null },
    });

    if (!existing) {
      return res.status(404).json({ error: "Compte fournisseur introuvable." });
    }

    // Si l'email est modifié, vérifie qu'aucun autre compte actif du même service ne l'utilise
    if (email && email.trim().toLowerCase() !== existing.email.toLowerCase()) {
      const duplicate = await prisma.account.findFirst({
        where: {
          user_id: req.user.id,
          service_id: existing.service_id,
          deleted_at: null,
          id: { not: id },
          email: { equals: email.trim(), mode: 'insensitive' },
        },
      });
      if (duplicate) {
        return res.status(409).json({
          error: `Un autre compte actif utilise déjà l'adresse "${email.trim()}".`,
        });
      }
    }

    const resolvedNextRenewal =
      next_renewal_date !== undefined
        ? next_renewal_date
          ? new Date(next_renewal_date)
          : null
        : existing.next_renewal_date;

    // Statut calculé automatiquement par la date de renouvellement (hors PAUSED volontaire)
    let resolvedStatus = existing.status;
    if (existing.status !== 'PAUSED' && resolvedNextRenewal) {
      const startOfToday = new Date();
      startOfToday.setHours(0, 0, 0, 0);
      resolvedStatus = resolvedNextRenewal < startOfToday ? 'EXPIRED' : 'ACTIVE';
    }

    const updated = await prisma.account.update({
      where: { id },
      data: {
        label: label !== undefined ? (label ? label.trim() : null) : existing.label,
        email: email !== undefined ? email.trim() : existing.email,
        // On ne re-chiffre que si une nouvelle valeur est explicitement envoyée
        password_encrypted: password ? encrypt(password) : existing.password_encrypted,
        gmail_password_encrypted:
          gmail_password !== undefined
            ? encrypt(gmail_password)
            : existing.gmail_password_encrypted,
        card_info_encrypted:
          card_info !== undefined ? encrypt(card_info) : existing.card_info_encrypted,
        default_cost:
          default_cost !== undefined ? parseInt(default_cost, 10) : existing.default_cost,
        billing_day:
          billing_day !== undefined
            ? billing_day
              ? Math.min(31, Math.max(1, parseInt(billing_day, 10)))
              : null
            : existing.billing_day,
        next_renewal_date: resolvedNextRenewal,
        status: resolvedStatus,
        notes: notes !== undefined ? notes : existing.notes,
        metadata: metadata !== undefined ? metadata : existing.metadata,
      },
      include: {
        service: { select: { id: true, name: true, color: true, type: true } },
      },
    });

    await logActivity({
      userId: req.user.id,
      entityType: 'ACCOUNT',
      entityId: updated.id,
      action: 'UPDATED',
      details: { email: updated.email, password_changed: Boolean(password) },
    });

    res.json(formatAccountWithSecrets(updated));
  } catch (error) {
    console.error('[PUT /accounts/:id] Erreur :', error);
    res.status(500).json({ error: "Erreur lors de la modification du compte." });
  }
});

/**
 * PATCH /api/accounts/:id/status
 * Permet de mettre un compte en PAUSE (arrête les alertes/charges), le réactiver
 * ou le marquer EXPIRED.
 */
router.patch('/:id/status', async (req, res) => {
  try {
    const { id } = req.params;
    const { status, next_renewal_date } = req.body;

    if (!['ACTIVE', 'PAUSED'].includes(status)) {
      return res.status(400).json({
        error: "Seule la mise en pause (PAUSED) ou la reprise (ACTIVE) est manuelle. Le statut Expiré est calculé automatiquement selon l'échéance.",
      });
    }

    const existing = await prisma.account.findFirst({
      where: { id, user_id: req.user.id, deleted_at: null },
      include: { _count: { select: { account_payments: { where: { deleted_at: null } } } } },
    });

    if (!existing) {
      return res.status(404).json({ error: "Compte fournisseur introuvable." });
    }

    // Interdit de passer en ACTIVE un compte qui n'a encore jamais été payé
    if (status === 'ACTIVE' && existing._count.account_payments === 0 && !existing.next_renewal_date) {
      return res.status(400).json({
        error: "Ce compte n'a pas encore été payé. Utilisez « Payer & Activer » pour enregistrer le 1er mois.",
      });
    }

    // Gestion propre de paused_at et de la date de renouvellement lors d'une reprise
    const updateData = { status };
    if (status === 'PAUSED') {
      updateData.paused_at = new Date();
    } else if (status === 'ACTIVE') {
      updateData.paused_at = null;
      if (next_renewal_date) {
        updateData.next_renewal_date = new Date(next_renewal_date);
      } else if (existing.billing_day) {
        updateData.next_renewal_date = computeNextRenewalDate(existing.billing_day);
      }
    }

    const updated = await prisma.account.update({
      where: { id },
      data: updateData,
    });

    await logActivity({
      userId: req.user.id,
      entityType: 'ACCOUNT',
      entityId: id,
      action: status === 'PAUSED' ? 'PAUSED' : status === 'ACTIVE' ? 'RESUMED' : 'EXPIRED',
      details: { email: existing.email, previous_status: existing.status, new_status: status },
    });

    res.json(formatAccountWithSecrets(updated));
  } catch (error) {
    console.error('[PATCH /accounts/:id/status] Erreur :', error);
    res.status(500).json({ error: "Erreur lors du changement de statut du compte." });
  }
});

/**
 * POST /api/accounts/:id/renew
 * Enregistre un vrai paiement fournisseur (AccountPayment) et décale la date
 * de prochain renouvellement d'un mois (ou du nombre de mois choisi).
 */
router.post('/:id/renew', async (req, res) => {
  try {
    const { id } = req.params;
    const { amount, months = 1, paid_at, payment_method, note } = req.body;

    const existing = await prisma.account.findFirst({
      where: { id, user_id: req.user.id, deleted_at: null },
    });

    if (!existing) {
      return res.status(404).json({ error: "Compte fournisseur introuvable." });
    }

    const paymentDate = paid_at ? new Date(paid_at) : new Date();
    const paidAmount = amount !== undefined ? parseInt(amount, 10) : existing.default_cost;

    // La nouvelle période part de l'ancienne échéance si elle est encore future, sinon d'aujourd'hui
    const baseStart =
      existing.next_renewal_date && new Date(existing.next_renewal_date) > paymentDate
        ? new Date(existing.next_renewal_date)
        : paymentDate;

    const newRenewalDate = addMonthsSafe(baseStart, parseInt(months, 10));

    // Transaction atomique : paiement fournisseur + mise à jour du compte
    const [payment, updatedAccount] = await prisma.$transaction([
      prisma.accountPayment.create({
        data: {
          user_id: req.user.id,
          account_id: id,
          amount: paidAmount,
          paid_at: paymentDate,
          period_start: baseStart,
          period_end: newRenewalDate,
          payment_method: payment_method || null,
          note: note || null,
        },
      }),
      prisma.account.update({
        where: { id },
        data: {
          status: 'ACTIVE',
          paused_at: null,
          next_renewal_date: newRenewalDate,
        },
      }),
    ]);

    await logActivity({
      userId: req.user.id,
      entityType: 'ACCOUNT',
      entityId: id,
      action: 'RENEWED',
      details: { email: existing.email, amount: paidAmount, next_renewal_date: newRenewalDate },
    });

    res.status(201).json({
      payment,
      account: formatAccountWithSecrets(updatedAccount),
    });
  } catch (error) {
    console.error('[POST /accounts/:id/renew] Erreur :', error);
    res.status(500).json({ error: "Erreur lors du renouvellement fournisseur." });
  }
});

/**
 * DELETE /api/accounts/:id
 * Soft Delete : place le compte dans la corbeille sans toucher à la compta passée.
 */
router.delete('/:id', async (req, res) => {
  try {
    const { id } = req.params;

    const existing = await prisma.account.findFirst({
      where: { id, user_id: req.user.id, deleted_at: null },
    });

    if (!existing) {
      return res.status(404).json({ error: "Compte introuvable." });
    }

    await prisma.account.update({
      where: { id },
      data: { deleted_at: new Date(), status: 'PAUSED' },
    });

    await logActivity({
      userId: req.user.id,
      entityType: 'ACCOUNT',
      entityId: id,
      action: 'SOFT_DELETED',
      details: { email: existing.email, label: existing.label },
    });

    res.json({ message: `Compte "${existing.email}" déplacé dans la corbeille.` });
  } catch (error) {
    console.error('[DELETE /accounts/:id] Erreur :', error);
    res.status(500).json({ error: "Erreur lors de la mise en corbeille du compte." });
  }
});

/**
 * POST /api/accounts/:id/restore
 * Restaure un compte depuis la corbeille.
 */
router.post('/:id/restore', async (req, res) => {
  try {
    const { id } = req.params;

    const existing = await prisma.account.findFirst({
      where: { id, user_id: req.user.id, deleted_at: { not: null } },
    });

    if (!existing) {
      return res.status(404).json({ error: "Compte introuvable dans la corbeille." });
    }

    const restored = await prisma.account.update({
      where: { id },
      data: { deleted_at: null },
    });

    await logActivity({
      userId: req.user.id,
      entityType: 'ACCOUNT',
      entityId: id,
      action: 'RESTORED',
      details: { email: restored.email },
    });

    res.json(formatAccountWithSecrets(restored));
  } catch (error) {
    console.error('[POST /accounts/:id/restore] Erreur :', error);
    res.status(500).json({ error: "Erreur lors de la restauration du compte." });
  }
});

// ============================================================================
// 3. LISTE ET CRÉATION DE PROFILS POUR UN COMPTE PRÉCIS
// ============================================================================

/**
 * GET /api/accounts/:id/profiles
 * Liste les profils actifs d'un compte avec leur vrai nombre de clients actifs.
 */
router.get('/:id/profiles', async (req, res) => {
  try {
    const { id } = req.params;

    // Vérification anti-IDOR sur le compte parent
    const account = await prisma.account.findFirst({
      where: { id, user_id: req.user.id },
    });

    if (!account) {
      return res.status(404).json({ error: "Compte introuvable." });
    }

    const today = new Date();
    today.setHours(0, 0, 0, 0);

    const profiles = await prisma.profile.findMany({
      where: { account_id: id, deleted_at: null },
      include: {
        _count: {
          select: {
            subscriptions: {
              where: {
                deleted_at: null,
                status: 'ACTIVE',
                end_date: { gte: today },
              },
            },
          },
        },
      },
      orderBy: { name: 'asc' },
    });

    res.json(profiles);
  } catch (error) {
    console.error('[GET /accounts/:id/profiles] Erreur :', error);
    res.status(500).json({ error: "Erreur lors de la récupération des profils." });
  }
});

/**
 * POST /api/accounts/:id/profiles
 * Ajoute un écran/profil à un compte fournisseur.
 */
router.post('/:id/profiles', async (req, res) => {
  try {
    const { id: accountId } = req.params;
    const { name, pin_code, max_slots } = req.body;

    if (!name || !name.trim()) {
      return res.status(400).json({ error: "Le nom du profil est obligatoire." });
    }

    const account = await prisma.account.findFirst({
      where: { id: accountId, user_id: req.user.id, deleted_at: null },
      include: { service: true },
    });

    if (!account) {
      return res.status(404).json({ error: "Compte parent introuvable." });
    }

    // Si max_slots n'est pas précisé, on hérite de la capacité par défaut du service
    const resolvedMaxSlots =
      max_slots !== undefined && max_slots !== '' && max_slots !== null
        ? parseInt(max_slots, 10)
        : account.service.default_slots_per_profile;

    const newProfile = await prisma.profile.create({
      data: {
        account_id: accountId,
        name: name.trim(),
        pin_code: pin_code || null,
        max_slots: resolvedMaxSlots,
      },
    });

    await logActivity({
      userId: req.user.id,
      entityType: 'PROFILE',
      entityId: newProfile.id,
      action: 'CREATED',
      details: { account_email: account.email, name: newProfile.name },
    });

    res.status(201).json(newProfile);
  } catch (error) {
    console.error('[POST /accounts/:id/profiles] Erreur :', error);
    res.status(500).json({ error: "Erreur lors de la création du profil." });
  }
});

export default router;