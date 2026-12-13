// ============================================================================
// backend/routes/ai.js
// Rôle : Cerveau de l'Agent IA Copilote de Nero Compta V2.
//        1. buildExactBusinessSnapshot() : calcule 100 % des chiffres exacts
//           en SQL/Prisma SANS JAMAIS charger aucun secret chiffré.
//        2. GET  /api/ai/briefing : génère (ou lit depuis le cache AiBriefing)
//           le rapport intelligent du jour.
//        3. POST /api/ai/chat     : copilote conversationnel connecté à tes
//           vraies données et à la carte exacte de l'application.
// ============================================================================

import express from 'express';
import prisma from '../db.js';

const router = express.Router();

// Modèle rapide et économique de Google (tier gratuit généreux)
// Modèle configurable via .env (sinon gemini-3.5-flash-lite par défaut)
const GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite';

/**
 * Calcule un instantané complet et 100 % exact du business de l'utilisateur
 * depuis PostgreSQL.
 * SÉCURITÉ : aucune colonne *_encrypted n'est sélectionnée ni transmise.
 */
async function buildExactBusinessSnapshot(userId) {
  const now = new Date();
  const startOfToday = new Date(now);
  startOfToday.setHours(0, 0, 0, 0);

  const in7Days = new Date(startOfToday);
  in7Days.setDate(in7Days.getDate() + 7);
  in7Days.setHours(23, 59, 59, 999);

  const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1);

  const [user, services, accounts, subscriptions, payments, accountPayments, expenses] =
    await Promise.all([
      prisma.user.findUnique({
        where: { id: userId },
        select: { username: true, currency: true, language: true, alert_days_before: true },
      }),
      prisma.service.findMany({
        where: { user_id: userId, deleted_at: null },
        select: { id: true, name: true, type: true },
      }),
      prisma.account.findMany({
        where: { user_id: userId, deleted_at: null },
        // Sécurité : on exclut strictement password_encrypted, gmail_password_encrypted et card_info_encrypted
        select: {
          id: true,
          label: true,
          email: true,
          status: true,
          default_cost: true,
          next_renewal_date: true,
          service: { select: { name: true } },
          profiles: {
            where: { deleted_at: null },
            select: {
              id: true,
              name: true,
              max_slots: true,
              _count: {
                select: {
                  subscriptions: {
                    where: { deleted_at: null, status: 'ACTIVE', end_date: { gte: startOfToday } },
                  },
                },
              },
            },
          },
        },
      }),
      prisma.subscription.findMany({
        where: { user_id: userId, deleted_at: null },
        select: {
          id: true,
          status: true,
          payment_status: true,
          agreed_price: true,
          amount_paid: true,
          unit_cost: true,
          start_date: true,
          end_date: true,
          client: { select: { name: true, whatsapp_number: true } },
          service: { select: { name: true, type: true } },
          profile: { select: { name: true, account_id: true } },
        },
      }),
      prisma.payment.findMany({
        where: { user_id: userId, deleted_at: null, paid_at: { gte: startOfMonth } },
        select: {
          amount: true,
          method: true,
          subscription: { select: { profile: { select: { account_id: true } } } },
        },
      }),
      prisma.accountPayment.findMany({
        where: { user_id: userId, deleted_at: null, paid_at: { gte: startOfMonth } },
        select: { amount: true, account_id: true },
      }),
      prisma.expense.findMany({
        where: { user_id: userId, deleted_at: null, date: { gte: startOfMonth } },
        select: { amount: true, category: true },
      }),
    ]);

  // Agrégations mensuelles exactes
  const monthCash = payments.reduce((sum, p) => sum + p.amount, 0);
  const monthProviderCosts = accountPayments.reduce((sum, ap) => sum + ap.amount, 0);
  const monthDirectCosts = subscriptions
    .filter((s) => new Date(s.start_date) >= startOfMonth)
    .reduce((sum, s) => sum + (s.unit_cost || 0), 0);
  const monthOperatingExpenses = expenses.reduce((sum, e) => sum + e.amount, 0);
  const monthTotalExpenses = monthProviderCosts + monthDirectCosts + monthOperatingExpenses;
  const monthNetProfit = monthCash - monthTotalExpenses;

  // Expirations clients sous 7 jours
  const expiringClients = subscriptions
    .filter(
      (s) =>
        s.status === 'ACTIVE' &&
        new Date(s.end_date) >= startOfToday &&
        new Date(s.end_date) <= in7Days
    )
    .map((s) => ({
      client: s.client.name,
      service: s.service.name,
      end_date: new Date(s.end_date).toLocaleDateString('fr-FR'),
    }));

  // Impayés à recouvrer
  const unpaidClients = subscriptions
    .filter((s) => s.payment_status === 'PENDING' || s.payment_status === 'PARTIAL')
    .map((s) => ({
      client: s.client.name,
      service: s.service.name,
      remaining: Math.max(0, s.agreed_price - s.amount_paid),
    }));

  // Comptes fournisseurs à renouveler sous 7 jours
  const accountsToRenew = accounts
    .filter((a) => a.status === 'ACTIVE' && a.next_renewal_date && new Date(a.next_renewal_date) <= in7Days)
    .map((a) => ({
      label: a.label || a.email,
      service: a.service?.name,
      cost: a.default_cost,
      renewal_date: new Date(a.next_renewal_date).toLocaleDateString('fr-FR'),
    }));

  // Détection des écrans surchargés (actifs > max_slots)
  const overloadedProfiles = [];
  accounts.forEach((a) => {
    a.profiles.forEach((p) => {
      const used = p._count.subscriptions;
      if (p.max_slots && used > p.max_slots) {
        overloadedProfiles.push({
          account: a.label || a.email,
          profile: p.name,
          used,
          max_slots: p.max_slots,
        });
      }
    });
  });

  // Détection des comptes déficitaires ce mois-ci
  const unprofitableAccounts = accounts
    .filter((a) => a.status === 'ACTIVE')
    .map((a) => {
      const rev = payments
        .filter((p) => p.subscription?.profile?.account_id === a.id)
        .reduce((sum, p) => sum + p.amount, 0);
      const cost = accountPayments
        .filter((ap) => ap.account_id === a.id)
        .reduce((sum, ap) => sum + ap.amount, 0);
      return { label: a.label || a.email, service: a.service?.name, revenue: rev, cost, profit: rev - cost };
    })
    .filter((a) => a.profit < 0);

  return {
    generated_at: now.toISOString(),
    user: { username: user?.username || 'Admin', currency: user?.currency || 'FCFA', language: user?.language || 'fr' },
    month_summary: {
      cash_collected: monthCash,
      provider_costs: monthProviderCosts,
      direct_costs: monthDirectCosts,
      operating_expenses: monthOperatingExpenses,
      total_expenses: monthTotalExpenses,
      net_profit: monthNetProfit,
    },
    services_count: services.length,
    expiring_clients_7d: expiringClients,
    unpaid_clients: unpaidClients,
    unpaid_total: unpaidClients.reduce((sum, u) => sum + u.remaining, 0),
    accounts_to_renew_7d: accountsToRenew,
    overloaded_profiles: overloadedProfiles,
    unprofitable_accounts: unprofitableAccounts,
  };
}

/**
 * Appelle l'API Gemini 2.5 Flash en REST natif (aucune dépendance externe requise).
 */
async function callGemini({ systemInstruction, contents }) {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) return null;

  const url = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent?key=${apiKey}`;

  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      system_instruction: { parts: [{ text: systemInstruction }] },
      contents,
      generationConfig: { temperature: 0.35, maxOutputTokens: 900 },
    }),
  });

  if (!response.ok) {
    const errText = await response.text();
    throw new Error(`Erreur Gemini (${response.status}): ${errText}`);
  }

  const data = await response.json();
  return data?.candidates?.[0]?.content?.parts?.[0]?.text || null;
}

/**
 * Génère un briefing propre sans clé API (fallback déterministe exact).
 */
function buildFallbackBriefing(snapshot) {
  const cur = snapshot.user.currency;
  return [
    `### Plan d'action du jour`,
    `- **Trésorerie du mois** : ${snapshot.month_summary.cash_collected.toLocaleString('fr-FR')} ${cur} encaissés pour un bénéfice net de **${snapshot.month_summary.net_profit.toLocaleString('fr-FR')} ${cur}**.`,
    `- **Relances clients (< 7 j)** : ${snapshot.expiring_clients_7d.length} abonnement(s) arrivent à échéance.`,
    `- **Recouvrement** : ${snapshot.unpaid_total.toLocaleString('fr-FR')} ${cur} d'impayés sur ${snapshot.unpaid_clients.length} dossier(s) (voir */app/ventes?tab=unpaid*).`,
    `- **Fournisseurs** : ${snapshot.accounts_to_renew_7d.length} compte(s) actif(s) à renouveler cette semaine.`,
    snapshot.unprofitable_accounts.length > 0
      ? `- **Alerte rentabilité** : ${snapshot.unprofitable_accounts.length} compte(s) sont actuellement déficitaires ce mois-ci.`
      : `- **Rentabilité** : aucun compte actif déficitaire détecté ce mois-ci.`,
  ].join('\n');
}

// Carte exacte de l'application connue par le copilote pour guider l'utilisateur
const APP_NAVIGATION_MAP = `
Carte des écrans de Nero Compta V2 :
- /app : Tableau de bord (KPIs financiers, évolution mensuelle, urgences 7j, rentabilité par service et compte)
- /app/ventes : Ventes & Clients (Vente Express, abonnements streaming & services directs, livraison WhatsApp 1-clic, renouvellement 1-clic, fiches clients LTV)
- /app/ventes?tab=unpaid : Vue dédiée "À encaisser" (impayés PARTIAL/PENDING)
- /app/inventaire : Services dynamiques (ACCOUNT_BASED ou DIRECT), grilles tarifaires, coffre-fort AES-256, Pause/Reprise, profils et Swap rapide de clients
- /app/finances : Dépenses annexes et Journal de caisse unifié (MTN MoMo / Orange Money / Cash)
- /app/parametres : Config Telegram + test, Modèles WhatsApp, Exports Excel/JSON, Corbeille globale (restauration 1-clic) et Journal d'audit
`;

/**
 * GET /api/ai/briefing
 * Renvoie le briefing intelligent du jour (mis en cache dans AiBriefing).
 * Passer ?refresh=true pour forcer une nouvelle analyse.
 */
router.get('/briefing', async (req, res) => {
  try {
    const userId = req.user.id;
    const forceRefresh = req.query.refresh === 'true';

    // Date du jour normalisée à minuit UTC pour la clé unique @@unique([user_id, date])
    const todayDate = new Date();
    todayDate.setUTCHours(0, 0, 0, 0);

    // 1. Lecture du cache quotidien si disponible et pas de refresh forcé
    if (!forceRefresh) {
      const cached = await prisma.aiBriefing.findUnique({
        where: { user_id_date: { user_id: userId, date: todayDate } },
      });
      if (cached) {
        return res.json({ cached: true, briefing: cached });
      }
    }

    // 2. Calcul exact des données métier depuis PostgreSQL
    const snapshot = await buildExactBusinessSnapshot(userId);

    const systemInstruction = `Tu es Nira, l'assistante IA financière et opérationnelle intégrée dans Nero Compta.
Règles strictes :
- Utilise UNIQUEMENT les chiffres exacts fournis dans le JSON. Ne recalcule rien au hasard et n'invente aucune donnée.
- Sois direct, concret, orienté action (style associé business senior).
- N'utilise JAMAIS de formatage Markdown (pas d'astérisques **, pas de #, pas de backticks \`). Écris en texte naturel fluide avec de simples tirets (-) ou retours à la ligne si besoin.
- Réponds en ${(req.query.lang || snapshot.user.language) === 'en' ? 'anglais' : 'français'} en 3 petits blocs courts : Priorités du jour, Cash & Rentabilité, Recommandation concrète.
${APP_NAVIGATION_MAP}`;

    let summaryMarkdown = null;
    try {
      summaryMarkdown = await callGemini({
        systemInstruction,
        contents: [
          {
            role: 'user',
            parts: [{ text: `Génère mon briefing du jour à partir de cet instantané exact :\n${JSON.stringify(snapshot)}` }],
          },
        ],
      });
    } catch (aiErr) {
      console.error('[AI Briefing] Fallback suite à erreur Gemini :', aiErr.message);
    }

    if (!summaryMarkdown) {
      summaryMarkdown = buildFallbackBriefing(snapshot);
    }

    // 3. Sauvegarde en cache (sauf en Mode Démo lecture seule)
    if (req.user.role === 'DEMO') {
      return res.json({
        cached: false,
        briefing: {
          date: todayDate,
          summary_markdown: summaryMarkdown,
          metrics_snapshot: snapshot,
        },
      });
    }

    const saved = await prisma.aiBriefing.upsert({
      where: { user_id_date: { user_id: userId, date: todayDate } },
      create: {
        user_id: userId,
        date: todayDate,
        summary_markdown: summaryMarkdown,
        metrics_snapshot: snapshot,
      },
      update: {
        summary_markdown: summaryMarkdown,
        metrics_snapshot: snapshot,
      },
    });

    res.json({ cached: false, briefing: saved });
  } catch (error) {
    console.error('[GET /ai/briefing] Erreur :', error);
    res.status(500).json({ error: "Impossible de générer le briefing IA." });
  }
});

/**
 * POST /api/ai/chat
 * Copilote conversationnel connecté aux vrais chiffres du compte + carte de l'app.
 * Body : { message: "...", history: [{ role: 'user'|'model', text: '...' }] }
 */
router.post('/chat', async (req, res) => {
  try {
    const { message, history = [], language } = req.body;

    if (!message || !message.trim()) {
      return res.status(400).json({ error: "Message vide." });
    }

    const snapshot = await buildExactBusinessSnapshot(req.user.id);

    const systemInstruction = `Tu es Nira, l'assistante IA financière et opérationnelle intégrée dans Nero Compta.
Tu connais toute l'application et tu as accès à l'instantané exact (temps réel) du business de l'utilisateur ci-dessous.
Règles strictes :
- Ne cite QUE des chiffres présents dans l'instantané JSON (ne devine jamais).
- Si l'utilisateur demande où trouver une fonctionnalité, indique-lui le chemin exact (/app/ventes, /app/inventaire, /app/finances, /app/parametres).
- N'utilise JAMAIS de formatage Markdown (pas d'astérisques **, pas de #, pas de backticks \`). Écris en texte naturel fluide avec de simples tirets (-) ou retours à la ligne si besoin.
- Réponds de manière concise, claire et actionnable en ${(language || snapshot.user.language) === 'en' ? 'anglais' : 'français'}.
${APP_NAVIGATION_MAP}

Instantané exact du business en temps réel :
${JSON.stringify(snapshot)}`;

    // Construction de l'historique récent (max 8 derniers échanges pour rester rapide)
    const contents = [
      ...history.slice(-8).map((h) => ({
        role: h.role === 'model' ? 'model' : 'user',
        parts: [{ text: String(h.text || '') }],
      })),
      { role: 'user', parts: [{ text: message.trim() }] },
    ];

    let reply = null;
    try {
      reply = await callGemini({ systemInstruction, contents });
    } catch (aiErr) {
      console.error('[AI Chat] Erreur Gemini :', aiErr.message);
    }

    if (!reply) {
      reply =
        "Ajoutez votre clé `GEMINI_API_KEY` dans `backend/.env` pour activer les réponses conversationnelles du Copilote IA. En attendant, voici votre résumé exact :\n\n" +
        buildFallbackBriefing(snapshot);
    }

    res.json({ reply });
  } catch (error) {
    console.error('[POST /ai/chat] Erreur :', error);
    res.status(500).json({ error: "Erreur du Copilote IA." });
  }
});

export default router;