// ============================================================================
// backend/routes/subscriptions.js
// Rôle : Cœur métier de Nero Compta V2.
//        - Gère les abonnements streaming (avec profil) et services DIRECT (sans profil)
//        - Synchronise automatiquement le statut EXPIRED dès que end_date est dépassée
//        - Enregistre chaque versement dans la table Payment et recalcule amount_paid
//          + payment_status de manière atomique (prisma.$transaction)
//        - Gère le renouvellement 1-clic (chaînage renewed_from_id pour la LTV)
//        - Génère le message + lien WhatsApp de livraison d'accès en 1 clic
// ============================================================================

import express from 'express';
import prisma from '../db.js';
import { calculateEndDate } from '../utils/dateUtils.js';
import { decrypt } from '../utils/crypto.js';
import { logActivity } from '../utils/activityLogger.js';

const router = express.Router();

// Liste des modes de paiement autorisés par l'enum Prisma PaymentMethod
const VALID_PAYMENT_METHODS = ['MTN_MOMO', 'ORANGE_MONEY', 'CASH', 'CARD', 'OTHER'];

/**
 * Calcule le statut de paiement d'un abonnement à partir de son prix négocié
 * et du montant réellement encaissé.
 */
function computePaymentStatus(agreedPrice, amountPaid) {
  if (amountPaid >= agreedPrice) return 'PAID';
  if (amountPaid > 0) return 'PARTIAL';
  return 'PENDING';
}

/**
 * Passe automatiquement en statut 'EXPIRED' tous les abonnements encore marqués
 * 'ACTIVE' dont la date de fin est strictement antérieure à aujourd'hui (00:00).
 * Résout définitivement le bug de la V1 où status_subs restait 'ACTIVE' à vie.
 */
async function syncExpiredSubscriptions(userId) {
  const startOfToday = new Date();
  startOfToday.setHours(0, 0, 0, 0);

  await prisma.subscription.updateMany({
    where: {
      user_id: userId,
      deleted_at: null,
      status: 'ACTIVE',
      end_date: { lt: startOfToday },
    },
    data: { status: 'EXPIRED' },
  });
}

// ============================================================================
// 1. SUPPRESSION D'UN PAIEMENT ERRONÉ (placée avant /:id pour éviter tout conflit)
// ============================================================================

/**
 * DELETE /api/subscriptions/payments/:paymentId
 * Soft Delete d'un paiement saisi par erreur, puis recalcul atomique du
 * montant payé et du statut de paiement de l'abonnement parent.
 */
router.delete('/payments/:paymentId', async (req, res) => {
  try {
    const { paymentId } = req.params;

    // Vérification anti-IDOR sur le paiement
    const payment = await prisma.payment.findFirst({
      where: { id: paymentId, user_id: req.user.id, deleted_at: null },
      include: { subscription: true },
    });

    if (!payment) {
      return res.status(404).json({ error: "Paiement introuvable." });
    }

    // Transaction atomique : Soft Delete du paiement + recalcul exact du total payé
    const updatedSub = await prisma.$transaction(async (tx) => {
      await tx.payment.update({
        where: { id: paymentId },
        data: { deleted_at: new Date() },
      });

      // Agrégation SQL de tous les paiements encore actifs pour cet abonnement
      const agg = await tx.payment.aggregate({
        where: { subscription_id: payment.subscription_id, deleted_at: null },
        _sum: { amount: true },
      });

      const newAmountPaid = agg._sum.amount || 0;
      const newStatus = computePaymentStatus(payment.subscription.agreed_price, newAmountPaid);

      return tx.subscription.update({
        where: { id: payment.subscription_id },
        data: {
          amount_paid: newAmountPaid,
          payment_status: newStatus,
        },
      });
    });

    await logActivity({
      userId: req.user.id,
      entityType: 'PAYMENT',
      entityId: paymentId,
      action: 'SOFT_DELETED',
      details: { subscription_id: payment.subscription_id, amount: payment.amount },
    });

    res.json({
      message: "Paiement annulé et solde de l'abonnement recalculé.",
      subscription: updatedSub,
    });
  } catch (error) {
    console.error('[DELETE /subscriptions/payments/:paymentId] Erreur :', error);
    res.status(500).json({ error: "Erreur lors de l'annulation du paiement." });
  }
});

// ============================================================================
// 2. LISTE & CRÉATION D'ABONNEMENTS / COMMANDES DIRECTES
// ============================================================================

/**
 * GET /api/subscriptions
 * Liste les abonnements de l'utilisateur avec filtres optionnels :
 *   - ?clientId=...
 *   - ?serviceId=...
 *   - ?status=ACTIVE|EXPIRED|SUSPENDED|CANCELLED
 *   - ?paymentStatus=PAID|PARTIAL|PENDING
 *   - ?unpaidOnly=true   (alimente directement la vue "À encaisser / Impayés")
 *   - ?onlyDeleted=true  (corbeille)
 */
router.get('/', async (req, res) => {
  try {
    // On met d'abord à jour les abonnements expirés dans la base
    await syncExpiredSubscriptions(req.user.id);

    const { clientId, serviceId, status, paymentStatus, unpaidOnly, onlyDeleted } = req.query;

    const where = {
      user_id: req.user.id,
      deleted_at: onlyDeleted === 'true' ? { not: null } : null,
      ...(clientId ? { client_id: clientId } : {}),
      ...(serviceId ? { service_id: serviceId } : {}),
      ...(status ? { status } : {}),
      ...(paymentStatus ? { payment_status: paymentStatus } : {}),
      ...(unpaidOnly === 'true' ? { payment_status: { in: ['PENDING', 'PARTIAL'] } } : {}),
    };

    const subscriptions = await prisma.subscription.findMany({
      where,
      include: {
        client: { select: { id: true, name: true, whatsapp_number: true, note: true } },
        service: { select: { id: true, name: true, type: true, color: true } },
        plan: { select: { id: true, name: true } },
        profile: {
          select: {
            id: true,
            name: true,
            pin_code: true,
            account: {
              // On n'expose jamais les colonnes *_encrypted dans une simple liste
              select: { id: true, label: true, email: true, status: true },
            },
          },
        },
        payments: {
          where: { deleted_at: null },
          orderBy: { paid_at: 'desc' },
        },
      },
      orderBy: [{ status: 'asc' }, { end_date: 'asc' }],
    });

    res.json(subscriptions);
  } catch (error) {
    console.error('[GET /subscriptions] Erreur :', error);
    res.status(500).json({ error: "Erreur lors de la récupération des abonnements." });
  }
});

/**
 * POST /api/subscriptions
 * Crée un nouvel abonnement (ACCOUNT_BASED) ou une commande directe (DIRECT).
 * Enregistre aussi le 1er paiement client dans Payment si initial_payment > 0.
 */
router.post('/', async (req, res) => {
  try {
    const {
      client_id,
      service_id,
      plan_id,
      profile_id,
      duration_value,
      duration_unit,
      agreed_price,
      unit_cost,
      start_date,
      initial_payment = 0,
      payment_method = 'ORANGE_MONEY',
      payment_reference,
      notes,
      metadata,
    } = req.body;

    if (!client_id || !service_id) {
      return res.status(400).json({ error: "Le client et le service sont obligatoires." });
    }

    // Vérification anti-IDOR sur le client et le service
    const [client, service] = await Promise.all([
      prisma.client.findFirst({
        where: { id: client_id, user_id: req.user.id, deleted_at: null },
      }),
      prisma.service.findFirst({
        where: { id: service_id, user_id: req.user.id, deleted_at: null },
      }),
    ]);

    if (!client) return res.status(404).json({ error: "Client introuvable." });
    if (!service) return res.status(404).json({ error: "Service introuvable." });

    // Si un plan tarifaire est choisi, on le charge pour pré-remplir les champs manquants
    let plan = null;
    if (plan_id) {
      plan = await prisma.servicePlan.findFirst({
        where: { id: plan_id, service_id: service.id, deleted_at: null },
      });
    }

    // Règle métier : profile_id est obligatoire pour ACCOUNT_BASED, null pour DIRECT
    let resolvedProfileId = null;
    if (service.type === 'ACCOUNT_BASED') {
      if (!profile_id) {
        return res.status(400).json({
          error: `Le service "${service.name}" nécessite de choisir un écran (profil).`,
        });
      }
      // Vérifie que le profil appartient bien à l'utilisateur et au même service
      const profile = await prisma.profile.findFirst({
        where: {
          id: profile_id,
          deleted_at: null,
          account: { user_id: req.user.id, service_id: service.id, deleted_at: null },
        },
        include: {
          account: {
            select: {
              status: true,
              created_at: true,
              account_payments: {
                where: { deleted_at: null },
                orderBy: { period_start: 'asc' },
                take: 1,
                select: { period_start: true },
              },
            },
          },
        },
      });
      if (!profile) {
        return res.status(404).json({ error: "Profil introuvable pour ce service." });
      }
      if (profile.account.status !== 'ACTIVE') {
        return res.status(400).json({
          error: "Impossible d'affecter un client sur un compte non payé, en pause ou expiré.",
        });
      }

      // Vérifie que la date de début de l'abonnement n'est pas antérieure à la date de début/création du compte
      const subStartDay = new Date(start_date || new Date());
      subStartDay.setHours(0, 0, 0, 0);

      const rawAccountOrigin =
        profile.account.account_payments?.[0]?.period_start || profile.account.created_at;
      const accountOriginDay = new Date(rawAccountOrigin);
      accountOriginDay.setHours(0, 0, 0, 0);

      if (subStartDay < accountOriginDay) {
        return res.status(400).json({
          error: `La date de début de l'abonnement ne peut pas être antérieure au début du compte (${accountOriginDay.toLocaleDateString('fr-FR')}).`,
        });
      }

      resolvedProfileId = profile.id;
    }

    // Résolution des durées, prix et coûts (priorité aux valeurs saisies, sinon le plan)
    const finalDurationValue = parseInt(duration_value ?? plan?.duration_value ?? 1, 10);
    const finalDurationUnit =
      (duration_unit || plan?.duration_unit) === 'DAYS' ? 'DAYS' : 'MONTHS';
    const finalAgreedPrice = parseInt(agreed_price ?? plan?.default_price ?? 0, 10);
    const finalUnitCost =
      unit_cost !== undefined && unit_cost !== '' && unit_cost !== null
        ? parseInt(unit_cost, 10)
        : plan?.default_cost ?? null;

    const finalInitialPayment = Math.max(0, parseInt(initial_payment || 0, 10));
    const finalMethod = VALID_PAYMENT_METHODS.includes(payment_method)
      ? payment_method
      : 'MTN_MOMO';

    const startDateObj = start_date ? new Date(start_date) : new Date();
    const endDateObj = calculateEndDate(startDateObj, finalDurationValue, finalDurationUnit);
    const paymentStatus = computePaymentStatus(finalAgreedPrice, finalInitialPayment);

    // Détermine si l'abonnement créé est déjà expiré (ex: saisie rétroactive d'un ancien mois)
    const startOfToday = new Date();
    startOfToday.setHours(0, 0, 0, 0);
    const initialStatus = endDateObj < startOfToday ? 'EXPIRED' : 'ACTIVE';

    // Transaction atomique : création de l'abonnement + 1er paiement si > 0
    const createdSub = await prisma.$transaction(async (tx) => {
      const sub = await tx.subscription.create({
        data: {
          user_id: req.user.id,
          client_id: client.id,
          service_id: service.id,
          plan_id: plan?.id || null,
          profile_id: resolvedProfileId,
          duration_value: finalDurationValue,
          duration_unit: finalDurationUnit,
          agreed_price: finalAgreedPrice,
          amount_paid: finalInitialPayment,
          unit_cost: finalUnitCost,
          start_date: startDateObj,
          end_date: endDateObj,
          status: initialStatus,
          payment_status: paymentStatus,
          notes: notes || null,
          metadata: metadata || undefined,
        },
        include: {
          client: true,
          service: true,
          profile: { include: { account: { select: { id: true, email: true, label: true } } } },
        },
      });

      if (finalInitialPayment > 0) {
        await tx.payment.create({
          data: {
            user_id: req.user.id,
            subscription_id: sub.id,
            amount: finalInitialPayment,
            method: finalMethod,
            reference: payment_reference || null,
            paid_at: startDateObj,
            note: 'Paiement initial',
          },
        });
      }

      return sub;
    });

    await logActivity({
      userId: req.user.id,
      entityType: 'SUBSCRIPTION',
      entityId: createdSub.id,
      action: 'CREATED',
      details: {
        client: client.name,
        service: service.name,
        agreed_price: finalAgreedPrice,
        initial_payment: finalInitialPayment,
      },
    });

    res.status(201).json(createdSub);
  } catch (error) {
    console.error('[POST /subscriptions] Erreur :', error);
    res.status(500).json({ error: "Erreur lors de la création de l'abonnement." });
  }
});

// ============================================================================
// 3. ENCAISSEMENT, RENOUVELLEMENT 1-CLIC & LIVRAISON WHATSAPP 1-CLIC
// ============================================================================

/**
 * POST /api/subscriptions/:id/payments
 * Enregistre un versement client (partiel ou solde) dans Payment et met à jour
 * amount_paid + payment_status en transaction atomique.
 */
router.post('/:id/payments', async (req, res) => {
  try {
    const { id } = req.params;
    const { amount, method = 'MTN_MOMO', reference, paid_at, note } = req.body;

    const parsedAmount = parseInt(amount, 10);
    if (!parsedAmount || parsedAmount <= 0) {
      return res.status(400).json({ error: "Le montant encaissé doit être supérieur à 0." });
    }

    const existingSub = await prisma.subscription.findFirst({
      where: { id, user_id: req.user.id, deleted_at: null },
      include: { client: true },
    });

    if (!existingSub) {
      return res.status(404).json({ error: "Abonnement introuvable." });
    }

    const finalMethod = VALID_PAYMENT_METHODS.includes(method) ? method : 'MTN_MOMO';

    const result = await prisma.$transaction(async (tx) => {
      const payment = await tx.payment.create({
        data: {
          user_id: req.user.id,
          subscription_id: id,
          amount: parsedAmount,
          method: finalMethod,
          reference: reference || null,
          paid_at: paid_at ? new Date(paid_at) : new Date(),
          note: note || null,
        },
      });

      // Recalcul exact à partir de la somme réelle de tous les paiements actifs
      const agg = await tx.payment.aggregate({
        where: { subscription_id: id, deleted_at: null },
        _sum: { amount: true },
      });

      const totalPaid = agg._sum.amount || 0;
      const newStatus = computePaymentStatus(existingSub.agreed_price, totalPaid);

      const updatedSub = await tx.subscription.update({
        where: { id },
        data: {
          amount_paid: totalPaid,
          payment_status: newStatus,
        },
      });

      return { payment, subscription: updatedSub };
    });

    await logActivity({
      userId: req.user.id,
      entityType: 'PAYMENT',
      entityId: result.payment.id,
      action: 'RECEIVED',
      details: {
        client: existingSub.client.name,
        amount: parsedAmount,
        method: finalMethod,
        new_status: result.subscription.payment_status,
      },
    });

    res.status(201).json(result);
  } catch (error) {
    console.error('[POST /subscriptions/:id/payments] Erreur :', error);
    res.status(500).json({ error: "Erreur lors de l'enregistrement du paiement." });
  }
});

/**
 * POST /api/subscriptions/:id/renew
 * Renouvellement en 1 clic : crée une nouvelle période chaînée à l'ancienne
 * (renewed_from_id) pour conserver l'historique complet et la LTV du client.
 */
router.post('/:id/renew', async (req, res) => {
  try {
    const { id } = req.params;
    const {
      duration_value,
      duration_unit,
      agreed_price,
      unit_cost,
      profile_id,
      initial_payment,
      payment_method = 'ORANGE_MONEY',
      payment_reference,
    } = req.body;

    const oldSub = await prisma.subscription.findFirst({
      where: { id, user_id: req.user.id, deleted_at: null },
      include: { client: true, service: true },
    });

    if (!oldSub) {
      return res.status(404).json({ error: "Abonnement d'origine introuvable." });
    }

    const finalDurationValue = parseInt(duration_value ?? oldSub.duration_value, 10);
    const finalDurationUnit =
      (duration_unit || oldSub.duration_unit) === 'DAYS' ? 'DAYS' : 'MONTHS';
    const finalPrice = parseInt(agreed_price ?? oldSub.agreed_price, 10);
    const finalUnitCost =
      unit_cost !== undefined ? (unit_cost === null ? null : parseInt(unit_cost, 10)) : oldSub.unit_cost;

    // Si l'ancien abonnement n'est pas encore fini, la nouvelle période démarre à sa date de fin
    // Sinon elle démarre aujourd'hui
    const now = new Date();
    const startDate = new Date(oldSub.end_date) > now ? new Date(oldSub.end_date) : now;
    const endDate = calculateEndDate(startDate, finalDurationValue, finalDurationUnit);

    // Par défaut en renouvellement 1-clic, si initial_payment n'est pas envoyé, on le met à 0 (PENDING)
    const paidNow = Math.max(0, parseInt(initial_payment ?? 0, 10));
    const paymentStatus = computePaymentStatus(finalPrice, paidNow);
    const finalMethod = VALID_PAYMENT_METHODS.includes(payment_method) ? payment_method : 'MTN_MOMO';

    const renewedSub = await prisma.$transaction(async (tx) => {
      const created = await tx.subscription.create({
        data: {
          user_id: req.user.id,
          client_id: oldSub.client_id,
          service_id: oldSub.service_id,
          plan_id: oldSub.plan_id,
          profile_id:
            oldSub.service.type === 'ACCOUNT_BASED'
              ? profile_id || oldSub.profile_id
              : null,
          renewed_from_id: oldSub.id, // Chaînage officiel de l'historique
          duration_value: finalDurationValue,
          duration_unit: finalDurationUnit,
          agreed_price: finalPrice,
          amount_paid: paidNow,
          unit_cost: finalUnitCost,
          start_date: startDate,
          end_date: endDate,
          status: 'ACTIVE',
          payment_status: paymentStatus,
        },
        include: { client: true, service: true, profile: true },
      });

      if (paidNow > 0) {
        await tx.payment.create({
          data: {
            user_id: req.user.id,
            subscription_id: created.id,
            amount: paidNow,
            method: finalMethod,
            reference: payment_reference || null,
            paid_at: now,
            note: 'Paiement au renouvellement',
          },
        });
      }

      return created;
    });

    await logActivity({
      userId: req.user.id,
      entityType: 'SUBSCRIPTION',
      entityId: renewedSub.id,
      action: 'RENEWED',
      details: {
        client: oldSub.client.name,
        service: oldSub.service.name,
        renewed_from_id: oldSub.id,
        end_date: endDate,
      },
    });

    res.status(201).json(renewedSub);
  } catch (error) {
    console.error('[POST /subscriptions/:id/renew] Erreur :', error);
    res.status(500).json({ error: "Erreur lors du renouvellement de l'abonnement." });
  }
});

/**
 * POST /api/subscriptions/:id/deliver
 * Prépare le message WhatsApp d'envoi d'accès.
 * Distingue strictement les services ACCOUNT_BASED (avec email/mdp/profil/PIN)
 * des services DIRECT (ex: forfaits Orange Data, sans identifiants ni écran).
 */
router.post('/:id/deliver', async (req, res) => {
  try {
    const { id } = req.params;
    const { template_id, language } = req.body || {};

    const [sub, owner] = await Promise.all([
      prisma.subscription.findFirst({
        where: { id, user_id: req.user.id, deleted_at: null },
        include: {
          client: true,
          service: true,
          profile: { include: { account: true } },
        },
      }),
      prisma.user.findUnique({
        where: { id: req.user.id },
        select: { language: true, currency: true },
      }),
    ]);

    if (!sub) {
      return res.status(404).json({ error: 'Abonnement introuvable.' });
    }

    const lang = (language || owner?.language || 'fr') === 'en' ? 'en' : 'fr';
    const isEn = lang === 'en';
    const locale = isEn ? 'en-US' : 'fr-FR';
    const currency = owner?.currency || 'FCFA';
    const isDirect = sub.service.type === 'DIRECT';

    // 1. Récupération du modèle WhatsApp si pertinent
    let template = null;
    if (template_id) {
      template = await prisma.messageTemplate.findFirst({
        where: { id: template_id, user_id: req.user.id },
      });
    } else if (!isDirect) {
      // Uniquement pour les services ACCOUNT_BASED : on prend le modèle DELIVERY par défaut
      template = await prisma.messageTemplate.findFirst({
        where: { user_id: req.user.id, type: 'DELIVERY' },
        orderBy: { is_default: 'desc' },
      });
    } else {
      // Pour un service DIRECT : on ne prend un modèle DELIVERY personnalisé QUE s'il
      // ne contient pas de variables d'accès compte ({email}, {password}, {profile}, {pin})
      const candidates = await prisma.messageTemplate.findMany({
        where: { user_id: req.user.id, type: 'DELIVERY' },
        orderBy: { is_default: 'desc' },
      });
      template =
        candidates.find(
          (tpl) =>
            !tpl.content.includes('{email}') &&
            !tpl.content.includes('{password}') &&
            !tpl.content.includes('{profile}')
        ) || null;
    }

    const account = sub.profile?.account;
    const decryptedPassword = account ? decrypt(account.password_encrypted) : '';
    const remaining = Math.max(0, sub.agreed_price - sub.amount_paid);
    const formattedEndDate = new Date(sub.end_date).toLocaleDateString(locale);

    // 2. Construction du message adapté au type de service (DIRECT vs ACCOUNT_BASED) et à la langue
    let message = template?.content;

    if (!message) {
      if (isDirect) {
        // Message propre pour un service DIRECT (zéro email / mot de passe / PIN)
        const balanceLine =
          remaining > 0
            ? isEn
              ? `\nRemaining balance: ${remaining.toLocaleString(locale)} ${currency}`
              : `\nReste à régler : ${remaining.toLocaleString(locale)} ${currency}`
            : '';

        message = isEn
          ? `Hello {client},\n\nYour {service} service has been activated.\nValid until: {end_date}${balanceLine}\n\nThank you for your trust!`
          : `Bonjour {client},\n\nVotre service {service} a bien été activé.\nValide jusqu'au : {end_date}${balanceLine}\n\nMerci pour votre confiance !`;
      } else {
        // Message complet pour un service ACCOUNT_BASED (streaming avec écran & PIN)
        message = isEn
          ? `Hello {client},\n\nHere are your {service} credentials:\nEmail: {email}\nPassword: {password}\nProfile: {profile}\nPIN: {pin}\nValid until: {end_date}`
          : `Bonjour {client},\n\nVoici vos accès {service} :\nEmail : {email}\nMot de passe : {password}\nÉcran : {profile}\nPIN : {pin}\nValide jusqu'au : {end_date}`;
      }
    }

    // 3. Remplacement des variables dynamiques
    const replacements = {
      '{client}': sub.client.name,
      '{service}': sub.service.name,
      '{email}': account?.email || '-',
      '{password}': decryptedPassword || '-',
      '{profile}': sub.profile?.name || '-',
      '{pin}': sub.profile?.pin_code || (isEn ? 'None' : 'Aucun'),
      '{end_date}': formattedEndDate,
      '{remaining}': remaining.toLocaleString(locale),
    };

    for (const [token, value] of Object.entries(replacements)) {
      message = message.replaceAll(token, value);
    }

    // 4. Horodatage de l'envoi d'accès en base
    const deliveredAt = new Date();
    await prisma.subscription.update({
      where: { id },
      data: { delivered_at: deliveredAt },
    });

    await logActivity({
      userId: req.user.id,
      entityType: 'SUBSCRIPTION',
      entityId: id,
      action: 'DELIVERED',
      details: { client: sub.client.name, service: sub.service.name, type: sub.service.type },
    });

    const cleanPhone = sub.client.whatsapp_number.replace(/\D/g, '');
    const whatsappUrl = `https://wa.me/${cleanPhone}?text=${encodeURIComponent(message)}`;

    res.json({
      delivered_at: deliveredAt,
      message,
      whatsapp_url: whatsappUrl,
    });
  } catch (error) {
    console.error('[POST /subscriptions/:id/deliver] Erreur :', error);
    res.status(500).json({ error: "Erreur lors de la préparation de l'envoi d'accès." });
  }
});


/**
 * POST /api/subscriptions/:id/migrate
 * Migre UN SEUL abonnement/client vers un autre écran (du même compte ou d'un
 * autre compte du même service). Renvoie les nouveaux identifiants + lien WhatsApp.
 * Body : { target_profile_id: "..." }
 */
router.post('/:id/migrate', async (req, res) => {
  try {
    const { id } = req.params;
    const { target_profile_id } = req.body;

    if (!target_profile_id) {
      return res.status(400).json({ error: "Veuillez choisir un écran de destination." });
    }

    const sub = await prisma.subscription.findFirst({
      where: { id, user_id: req.user.id, deleted_at: null },
      include: {
        client: true,
        service: true,
        profile: { include: { account: true } },
      },
    });

    if (!sub) return res.status(404).json({ error: "Abonnement introuvable." });

    if (sub.service.type !== 'ACCOUNT_BASED') {
      return res.status(400).json({ error: "La migration ne concerne que les services à comptes/écrans." });
    }

    if (sub.profile_id === target_profile_id) {
      return res.status(400).json({ error: "Le client est déjà sur cet écran." });
    }

    // Vérifie que l'écran cible appartient à l'utilisateur et au même service
    const targetProfile = await prisma.profile.findFirst({
      where: {
        id: target_profile_id,
        deleted_at: null,
        account: { user_id: req.user.id, service_id: sub.service_id, deleted_at: null },
      },
      include: { account: true },
    });

    if (!targetProfile) {
      return res.status(404).json({ error: "Écran de destination introuvable pour ce service." });
    }

    if (targetProfile.account.status !== 'ACTIVE') {
      return res.status(400).json({
        error: "Impossible de migrer vers un compte non payé, en pause ou expiré.",
      });
    }

    const updated = await prisma.subscription.update({
      where: { id },
      data: { profile_id: target_profile_id },
    });

    await logActivity({
      userId: req.user.id,
      entityType: 'SUBSCRIPTION',
      entityId: id,
      action: 'MIGRATED',
      details: {
        client: sub.client.name,
        from: `${sub.profile?.account?.email || '-'} / ${sub.profile?.name || '-'}`,
        to: `${targetProfile.account.email} / ${targetProfile.name}`,
      },
    });

    const newPassword = decrypt(targetProfile.account.password_encrypted);
    const endDateStr = new Date(sub.end_date).toLocaleDateString('fr-FR');
    const cleanPhone = sub.client.whatsapp_number.replace(/\D/g, '');

    // Lit le modèle SWAP configuré dans Paramètres > Modèles WhatsApp s'il existe
    const swapTemplate = await prisma.messageTemplate.findFirst({
      where: { user_id: req.user.id, type: 'SWAP' },
      orderBy: { is_default: 'desc' },
    });

    let waMessage =
      swapTemplate?.content ||
      `Bonjour {client},\n\nVotre accès {service} a été migré vers un nouvel écran :\nEmail : {email}\nMot de passe : {password}\nÉcran : {profile}\nPIN : {pin}\nDate de fin inchangée : {end_date}`;

    const replacements = {
      '{client}': sub.client.name,
      '{service}': sub.service.name,
      '{email}': targetProfile.account.email,
      '{password}': newPassword || '-',
      '{profile}': targetProfile.name,
      '{pin}': targetProfile.pin_code || 'Aucun',
      '{end_date}': endDateStr,
      '{remaining}': Math.max(0, sub.agreed_price - sub.amount_paid).toLocaleString('fr-FR'),
    };

    for (const [token, value] of Object.entries(replacements)) {
      waMessage = waMessage.replaceAll(token, value);
    }
    
    res.json({
      message: `${sub.client.name} migré vers ${targetProfile.account.label || targetProfile.account.email} (${targetProfile.name}).`,
      subscription: updated,
      whatsapp_url: `https://wa.me/${cleanPhone}?text=${encodeURIComponent(waMessage)}`,
      whatsapp_message: waMessage,
    });
  } catch (error) {
    console.error('[POST /subscriptions/:id/migrate] Erreur :', error);
    res.status(500).json({ error: "Erreur lors de la migration du client." });
  }
});

// ============================================================================
// 4. MODIFICATION, CORBEILLE & RESTAURATION
// ============================================================================

/**
 * PUT /api/subscriptions/:id
 * Met à jour les paramètres d'un abonnement (durée, dates, prix, profil, statut).
 * Note : amount_paid n'est pas modifié ici directement, il passe par /payments.
 */
router.put('/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const {
      profile_id,
      duration_value,
      duration_unit,
      agreed_price,
      unit_cost,
      start_date,
      status,
      notes,
    } = req.body;

    const existing = await prisma.subscription.findFirst({
      where: { id, user_id: req.user.id, deleted_at: null },
      include: { service: true },
    });

    if (!existing) {
      return res.status(404).json({ error: "Abonnement introuvable." });
    }

    const newDurationValue =
      duration_value !== undefined ? parseInt(duration_value, 10) : existing.duration_value;
    const newDurationUnit = duration_unit
      ? duration_unit === 'DAYS'
        ? 'DAYS'
        : 'MONTHS'
      : existing.duration_unit;
    const newStartDate = start_date ? new Date(start_date) : existing.start_date;
    const newEndDate = calculateEndDate(newStartDate, newDurationValue, newDurationUnit);
    const newPrice = agreed_price !== undefined ? parseInt(agreed_price, 10) : existing.agreed_price;

    // Recalcul automatique du statut de paiement si le prix négocié a changé
    const newPaymentStatus = computePaymentStatus(newPrice, existing.amount_paid);

    // Le statut ACTIVE / EXPIRED est toujours dicté par la date de fin.
    // Seuls les statuts exceptionnels SUSPENDED et CANCELLED sont posés manuellement.
    const startOfToday = new Date();
    startOfToday.setHours(0, 0, 0, 0);
    const autoDateStatus = newEndDate < startOfToday ? 'EXPIRED' : 'ACTIVE';
    let resolvedStatus = autoDateStatus;
    if (status === 'SUSPENDED' || status === 'CANCELLED') {
      resolvedStatus = status;
    } else if (status === undefined && (existing.status === 'SUSPENDED' || existing.status === 'CANCELLED')) {
      resolvedStatus = existing.status;
    }

    const updated = await prisma.subscription.update({
      where: { id },
      data: {
        profile_id:
          existing.service.type === 'ACCOUNT_BASED' && profile_id !== undefined
            ? profile_id
            : existing.profile_id,
        duration_value: newDurationValue,
        duration_unit: newDurationUnit,
        agreed_price: newPrice,
        unit_cost:
          unit_cost !== undefined
            ? unit_cost === null || unit_cost === ''
              ? null
              : parseInt(unit_cost, 10)
            : existing.unit_cost,
        start_date: newStartDate,
        end_date: newEndDate,
        status: resolvedStatus,
        payment_status: newPaymentStatus,
        notes: notes !== undefined ? notes : existing.notes,
      },
    });

    await logActivity({
      userId: req.user.id,
      entityType: 'SUBSCRIPTION',
      entityId: id,
      action: 'UPDATED',
      details: { agreed_price: newPrice, status: updated.status },
    });

    res.json(updated);
  } catch (error) {
    console.error('[PUT /subscriptions/:id] Erreur :', error);
    res.status(500).json({ error: "Erreur lors de la modification de l'abonnement." });
  }
});

/**
 * DELETE /api/subscriptions/:id
 * Soft Delete (corbeille).
 */
router.delete('/:id', async (req, res) => {
  try {
    const { id } = req.params;

    const existing = await prisma.subscription.findFirst({
      where: { id, user_id: req.user.id, deleted_at: null },
    });

    if (!existing) {
      return res.status(404).json({ error: "Abonnement introuvable." });
    }

    await prisma.subscription.update({
      where: { id },
      data: { deleted_at: new Date(), status: 'CANCELLED' },
    });

    await logActivity({
      userId: req.user.id,
      entityType: 'SUBSCRIPTION',
      entityId: id,
      action: 'SOFT_DELETED',
    });

    res.json({ message: "Abonnement déplacé dans la corbeille." });
  } catch (error) {
    console.error('[DELETE /subscriptions/:id] Erreur :', error);
    res.status(500).json({ error: "Erreur lors de la suppression de l'abonnement." });
  }
});

/**
 * POST /api/subscriptions/:id/restore
 * Restaure un abonnement depuis la corbeille.
 */
router.post('/:id/restore', async (req, res) => {
  try {
    const { id } = req.params;

    const existing = await prisma.subscription.findFirst({
      where: { id, user_id: req.user.id, deleted_at: { not: null } },
    });

    if (!existing) {
      return res.status(404).json({ error: "Abonnement introuvable dans la corbeille." });
    }

    const startOfToday = new Date();
    startOfToday.setHours(0, 0, 0, 0);
    const restoredStatus = new Date(existing.end_date) >= startOfToday ? 'ACTIVE' : 'EXPIRED';

    const restored = await prisma.subscription.update({
      where: { id },
      data: { deleted_at: null, status: restoredStatus },
    });

    await logActivity({
      userId: req.user.id,
      entityType: 'SUBSCRIPTION',
      entityId: id,
      action: 'RESTORED',
    });

    res.json(restored);
  } catch (error) {
    console.error('[POST /subscriptions/:id/restore] Erreur :', error);
    res.status(500).json({ error: "Erreur lors de la restauration de l'abonnement." });
  }
});

export default router;