// ============================================================================
// backend/routes/clients.js
// Rôle : Gérer les clients avec anti-doublon sur numéro WhatsApp, calcul de la
//        valeur vie (LTV) et du reste à payer total, plus corbeille/restauration.
// ============================================================================

import express from 'express';
import prisma from '../db.js';
import { logActivity } from '../utils/activityLogger.js';

const router = express.Router();

/**
 * Nettoie et valide un numéro WhatsApp au format international (E.164).
 * Exemple valide : "+237 690 11 22 33" -> "+237690112233"
 * Refuse tout numéro sans indicatif pays (+) ou contenant des lettres / trop court.
 */
function normalizePhone(phone) {
  return String(phone || '').replace(/[\s\-().]/g, '').trim();
}

function isValidInternationalPhone(normalizedPhone) {
  return /^\+[1-9]\d{7,14}$/.test(normalizedPhone);
}

/**
 * GET /api/clients
 * Liste les clients actifs (ou en corbeille si ?onlyDeleted=true) avec leurs
 * indicateurs financiers agrégés (abonnements actifs, total payé / LTV, impayés).
 */
router.get('/', async (req, res) => {
  try {
    const { search, onlyDeleted } = req.query;

    const clients = await prisma.client.findMany({
      where: {
        user_id: req.user.id,
        deleted_at: onlyDeleted === 'true' ? { not: null } : null,
      },
      include: {
        subscriptions: {
          where: { deleted_at: null },
          select: {
            id: true,
            status: true,
            end_date: true,
            agreed_price: true,
            amount_paid: true,
            payment_status: true,
            service: { select: { id: true, name: true, color: true, type: true } },
            profile: {
              select: {
                id: true,
                name: true,
                account: { select: { id: true, email: true, label: true } },
              },
            },
          },
          orderBy: { end_date: 'desc' },
        },
      },
      orderBy: { created_at: 'desc' },
    });

    const today = new Date();
    today.setHours(0, 0, 0, 0);

    // Enrichissement avec les statistiques réelles de chaque client
    let enriched = clients.map((client) => {
      const activeSubsCount = client.subscriptions.filter(
        (s) => s.status === 'ACTIVE' && new Date(s.end_date) >= today
      ).length;

      const totalPaid = client.subscriptions.reduce((sum, s) => sum + s.amount_paid, 0);
      const totalRemaining = client.subscriptions.reduce(
        (sum, s) => sum + Math.max(0, s.agreed_price - s.amount_paid),
        0
      );

      return {
        ...client,
        stats: {
          active_subscriptions: activeSubsCount,
          total_subscriptions: client.subscriptions.length,
          lifetime_value: totalPaid,
          total_remaining: totalRemaining,
        },
      };
    });

    // Filtre de recherche universel côté serveur :
    // - Nom, note
    // - Numéro WhatsApp (début, milieu ou fin, chiffres seuls ou avec indicatif)
    // - Service, compte fournisseur (email / label) ou profil lié aux abonnements
    if (search && search.trim()) {
      const q = search.trim().toLowerCase();
      const qDigits = search.replace(/\D/g, '');
      enriched = enriched.filter((c) => {
        if ((c.name || '').toLowerCase().includes(q)) return true;
        if ((c.note || '').toLowerCase().includes(q)) return true;

        const phoneRaw = (c.whatsapp_number || '').toLowerCase();
        const phoneDigits = phoneRaw.replace(/\D/g, '');
        if (phoneRaw.includes(q)) return true;
        if (qDigits.length > 0 && phoneDigits.includes(qDigits)) return true;

        return (c.subscriptions || []).some((s) => {
          const serviceName = (s.service?.name || '').toLowerCase();
          const profileName = (s.profile?.name || '').toLowerCase();
          const accEmail = (s.profile?.account?.email || '').toLowerCase();
          const accLabel = (s.profile?.account?.label || '').toLowerCase();
          return (
            serviceName.includes(q) ||
            profileName.includes(q) ||
            accEmail.includes(q) ||
            accLabel.includes(q)
          );
        });
      });
    }

    res.json(enriched);
  } catch (error) {
    console.error('[GET /clients] Erreur :', error);
    res.status(500).json({ error: "Erreur lors de la récupération des clients." });
  }
});

/**
 * GET /api/clients/:id
 * Fiche détaillée complète d'un client (tous ses abonnements + paiements).
 */
router.get('/:id', async (req, res) => {
  try {
    const client = await prisma.client.findFirst({
      where: { id: req.params.id, user_id: req.user.id },
      include: {
        subscriptions: {
          where: { deleted_at: null },
          include: {
            service: true,
            plan: true,
            profile: {
              include: {
                account: {
                  select: { id: true, label: true, email: true, status: true },
                },
              },
            },
            payments: {
              where: { deleted_at: null },
              orderBy: { paid_at: 'desc' },
            },
          },
          orderBy: { start_date: 'desc' },
        },
      },
    });

    if (!client) {
      return res.status(404).json({ error: "Client introuvable." });
    }

    res.json(client);
  } catch (error) {
    console.error('[GET /clients/:id] Erreur :', error);
    res.status(500).json({ error: "Erreur lors de la récupération du client." });
  }
});

/**
 * POST /api/clients
 * Crée un nouveau client après vérification anti-doublon sur le numéro WhatsApp.
 */
router.post('/', async (req, res) => {
  try {
    const { name, whatsapp_number, note, metadata } = req.body;

    if (!name || !name.trim() || !whatsapp_number || !whatsapp_number.trim()) {
      return res.status(400).json({
        error: "Le nom et le numéro WhatsApp sont obligatoires.",
      });
    }

    const normalizedPhone = normalizePhone(whatsapp_number);

    if (!isValidInternationalPhone(normalizedPhone)) {
      return res.status(400).json({
        error: "Numéro WhatsApp invalide. Indiquez l'indicatif pays + le numéro (ex: +237 690 11 22 33).",
      });
    }

    // Anti-doublon parmi les clients actifs (ceux en corbeille ne bloquent pas)
    const existing = await prisma.client.findFirst({
      where: {
        user_id: req.user.id,
        deleted_at: null,
        whatsapp_number: normalizedPhone,
      },
    });

    if (existing) {
      return res.status(409).json({
        error: `Un client actif (${existing.name}) utilise déjà le numéro ${normalizedPhone}.`,
      });
    }

    const newClient = await prisma.client.create({
      data: {
        user_id: req.user.id,
        name: name.trim(),
        whatsapp_number: normalizedPhone,
        note: note || null,
        metadata: metadata || undefined,
      },
    });

    await logActivity({
      userId: req.user.id,
      entityType: 'CLIENT',
      entityId: newClient.id,
      action: 'CREATED',
      details: { name: newClient.name, whatsapp_number: newClient.whatsapp_number },
    });

    res.status(201).json(newClient);
  } catch (error) {
    console.error('[POST /clients] Erreur :', error);
    res.status(500).json({ error: "Erreur lors de la création du client." });
  }
});

/**
 * PUT /api/clients/:id
 * Met à jour les informations d'un client (vérification anti-IDOR + anti-doublon).
 */
router.put('/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const { name, whatsapp_number, note, metadata } = req.body;

    const existing = await prisma.client.findFirst({
      where: { id, user_id: req.user.id, deleted_at: null },
    });

    if (!existing) {
      return res.status(404).json({ error: "Client introuvable." });
    }

    const normalizedPhone = whatsapp_number
      ? normalizePhone(whatsapp_number)
      : existing.whatsapp_number;

    if (!isValidInternationalPhone(normalizedPhone)) {
      return res.status(400).json({
        error: "Numéro WhatsApp invalide. Indiquez l'indicatif pays + le numéro (ex: +237 690 11 22 33).",
      });
    }

    // Si le numéro change, on vérifie qu'il n'appartient pas déjà à un autre client actif
    if (normalizedPhone !== existing.whatsapp_number) {
      const conflict = await prisma.client.findFirst({
        where: {
          user_id: req.user.id,
          deleted_at: null,
          whatsapp_number: normalizedPhone,
          id: { not: id },
        },
      });
      if (conflict) {
        return res.status(409).json({
          error: `Ce numéro est déjà attribué à "${conflict.name}".`,
        });
      }
    }

    const updated = await prisma.client.update({
      where: { id },
      data: {
        name: name !== undefined ? name.trim() : existing.name,
        whatsapp_number: normalizedPhone,
        note: note !== undefined ? note : existing.note,
        metadata: metadata !== undefined ? metadata : existing.metadata,
      },
    });

    await logActivity({
      userId: req.user.id,
      entityType: 'CLIENT',
      entityId: updated.id,
      action: 'UPDATED',
      details: { name: updated.name },
    });

    res.json(updated);
  } catch (error) {
    console.error('[PUT /clients/:id] Erreur :', error);
    res.status(500).json({ error: "Erreur lors de la mise à jour du client." });
  }
});

/**
 * DELETE /api/clients/:id
 * Soft Delete : place le client dans la corbeille sans détruire son historique financier.
 */
router.delete('/:id', async (req, res) => {
  try {
    const { id } = req.params;

    const existing = await prisma.client.findFirst({
      where: { id, user_id: req.user.id, deleted_at: null },
    });

    if (!existing) {
      return res.status(404).json({ error: "Client introuvable." });
    }

    await prisma.client.update({
      where: { id },
      data: { deleted_at: new Date() },
    });

    await logActivity({
      userId: req.user.id,
      entityType: 'CLIENT',
      entityId: id,
      action: 'SOFT_DELETED',
      details: { name: existing.name },
    });

    res.json({ message: `Client "${existing.name}" déplacé dans la corbeille.` });
  } catch (error) {
    console.error('[DELETE /clients/:id] Erreur :', error);
    res.status(500).json({ error: "Erreur lors de la mise en corbeille du client." });
  }
});

/**
 * POST /api/clients/:id/restore
 * Restaure un client depuis la corbeille.
 */
router.post('/:id/restore', async (req, res) => {
  try {
    const { id } = req.params;

    const existing = await prisma.client.findFirst({
      where: { id, user_id: req.user.id, deleted_at: { not: null } },
    });

    if (!existing) {
      return res.status(404).json({ error: "Client introuvable dans la corbeille." });
    }

    const restored = await prisma.client.update({
      where: { id },
      data: { deleted_at: null },
    });

    await logActivity({
      userId: req.user.id,
      entityType: 'CLIENT',
      entityId: id,
      action: 'RESTORED',
      details: { name: restored.name },
    });

    res.json(restored);
  } catch (error) {
    console.error('[POST /clients/:id/restore] Erreur :', error);
    res.status(500).json({ error: "Erreur lors de la restauration du client." });
  }
});

export default router;