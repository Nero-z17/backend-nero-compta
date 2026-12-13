// ============================================================================
// backend/scripts/importV1Backup.js
// Rôle : Importer proprement une sauvegarde JSON Nero ERP V1 dans Nero Compta
// de manière idempotente, chiffrée (AES-256-GCM) et vérifiable en --dry-run.
//
// Usage (depuis backend/) :
// 1. Simulation sans aucune écriture en base :
//    node scripts/importV1Backup.js ../Backup_Nero_ERP_Admin_2026-12-03.json --dry-run
//
// 2. Import réel sur le compte existant (ryanowafeu5@gmail.com) :
//    node scripts/importV1Backup.js ../Backup_Nero_ERP_Admin_2026-12-03.json
//
// Options :
//   --dry-run                       Vérifie et affiche le plan sans rien écrire
//   --payment-method=ORANGE_MONEY   MTN_MOMO | ORANGE_MONEY | CASH | CARD | OTHER
//   --email=ryanowafeu5@gmail.com   Email exact du compte cible en base
// ============================================================================

import 'dotenv/config';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import prisma from '../db.js';
import { encrypt } from '../utils/crypto.js';

// ----------------------------------------------------------------------------
// CONFIGURATION & MAPPINGS V1 -> V2
// ----------------------------------------------------------------------------

const PLATFORM_MAP = {
  NETFLIX: { name: 'Netflix', color: '#E50914', default_slots_per_profile: 2 },
  PRIME: { name: 'Prime Video', color: '#00A8E1', default_slots_per_profile: 2 },
  CRUNCHYROLL: { name: 'Crunchyroll', color: '#F47521', default_slots_per_profile: 2 },
  SPOTIFY: { name: 'Spotify', color: '#1DB954', default_slots_per_profile: 1 },
};

const VALID_SUB_STATUSES = new Set(['ACTIVE', 'EXPIRED', 'SUSPENDED', 'CANCELLED']);
const VALID_PAYMENT_METHODS = new Set(['MTN_MOMO', 'ORANGE_MONEY', 'CASH', 'CARD', 'OTHER']);
const VALID_EXPENSE_CATEGORIES = new Set([
  'FACEBOOK_ADS',
  'MOBILE_MONEY_FEES',
  'INTERNET',
  'GRAPHIC_DESIGN',
  'OTHER',
]);

const DISPOSABLE_EMAIL_DOMAINS = ['@nimonu.com'];
const OPTION_B_GRACE_DAYS = 5;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

const DEFAULT_TEMPLATES = [
  {
    type: 'DELIVERY',
    name: 'Livraison accès standard',
    is_default: true,
    content:
      "Bonjour {client},\n\nVoici vos accès {service} :\nEmail : {email}\nMot de passe : {password}\nÉcran : {profile}\nCode PIN : {pin}\nValide jusqu'au : {end_date}\n\nMerci de respecter uniquement votre écran attribué.",
  },
  {
    type: 'REMINDER',
    name: 'Relance avant expiration',
    is_default: true,
    content:
      "Bonjour {client},\n\nVotre abonnement {service} arrive à expiration le {end_date}. Souhaitez-vous le renouveler afin d'éviter toute coupure ?",
  },
  {
    type: 'EXPIRED',
    name: 'Abonnement expiré',
    is_default: true,
    content:
      'Bonjour {client},\n\nVotre accès {service} a expiré le {end_date}. Faites-nous signe dès que vous souhaitez le réactiver.',
  },
  {
    type: 'UNPAID',
    name: 'Rappel de solde restant',
    is_default: true,
    content:
      "Bonjour {client},\n\nSauf erreur de notre part, il reste un solde de {remaining} FCFA à régler pour votre abonnement {service}. Merci d'avance.",
  },
  {
    type: 'SWAP',
    name: 'Changement de compte (Migration)',
    is_default: true,
    content:
      'Bonjour {client},\n\nSuite à une maintenance, nous avons migré votre accès {service} sur un nouveau compte :\nEmail : {email}\nMot de passe : {password}\nÉcran : {profile}\nPIN : {pin}\nVotre date de fin ({end_date}) reste inchangée.',
  },
];

// ----------------------------------------------------------------------------
// HELPERS CLI, DATES & NORMALISATION
// ----------------------------------------------------------------------------

function parseArgs(argv) {
  const args = argv.slice(2);
  let filePath = null;
  let dryRun = false;
  let paymentMethod = 'ORANGE_MONEY';
  let targetEmail = 'ryanowafeu5@gmail.com';

  for (const arg of args) {
    if (arg === '--dry-run') {
      dryRun = true;
    } else if (arg.startsWith('--payment-method=')) {
      paymentMethod = arg.split('=')[1].trim().toUpperCase();
    } else if (arg.startsWith('--email=')) {
      targetEmail = arg.split('=')[1].trim().toLowerCase();
    } else if (!arg.startsWith('--') && !filePath) {
      filePath = arg;
    }
  }

  if (!filePath) {
    throw new Error(
      'Chemin du fichier JSON manquant.\nUsage : node scripts/importV1Backup.js <chemin/backup.json> [--dry-run]'
    );
  }
  if (!VALID_PAYMENT_METHODS.has(paymentMethod)) {
    throw new Error(
      `--payment-method invalide : "${paymentMethod}". Valeurs autorisées : ${[...VALID_PAYMENT_METHODS].join(', ')}`
    );
  }

  return { filePath: path.resolve(filePath), dryRun, paymentMethod, targetEmail };
}

/**
 * Génère un UUID déterministe (RFC 4122) à partir d'une clé stable.
 * Garantit l'idempotence des Payment et AccountPayment dérivés de la V1.
 */
function deterministicUuid(seedKey) {
  const hash = crypto.createHash('sha256').update(seedKey).digest('hex');
  return [
    hash.slice(0, 8),
    hash.slice(8, 12),
    '4' + hash.slice(13, 16),
    '8' + hash.slice(17, 20),
    hash.slice(20, 32),
  ].join('-');
}

function addMonthsUTC(date, months) {
  const result = new Date(date.getTime());
  const day = result.getUTCDate();
  result.setUTCMonth(result.getUTCMonth() + months);
  if (result.getUTCDate() < day) {
    result.setUTCDate(0);
  }
  return result;
}

function computeNextRenewalDate(startDate, referenceDate) {
  let candidate = new Date(startDate.getTime());
  let guard = 0;
  while (candidate < referenceDate && guard < 120) {
    candidate = addMonthsUTC(candidate, 1);
    guard += 1;
  }
  return candidate;
}

function parseDateSafe(value, fieldName) {
  const parsed = new Date(value);
  if (!value || Number.isNaN(parsed.getTime())) {
    throw new Error(`Date invalide pour ${fieldName} : ${value}`);
  }
  return parsed;
}

async function runInChunks(items, chunkSize, handler) {
  for (let i = 0; i < items.length; i += chunkSize) {
    const chunk = items.slice(i, i + chunkSize);
    await Promise.all(chunk.map(handler));
  }
}

function cleanText(value, fallback = '') {
  const trimmed = String(value || '')
    .replace(/\s+/g, ' ')
    .trim();
  return trimmed || fallback;
}

function cleanProfileName(rawName) {
  const cleaned = cleanText(rawName, 'Profil');
  return cleaned.charAt(0).toUpperCase() + cleaned.slice(1);
}

/**
 * Normalise un numéro WhatsApp au format E.164 :
 * - Supprime espaces, tirets, parenthèses et points
 * - 9 chiffres camerounais commençant par 6 -> préfixe +237
 * - +237 suivi de 8 chiffres -> insère le 6 initial manquant (+2376...)
 * - Préserve les numéros internationaux déjà valides (+7..., +1..., etc.)
 */
function normalizeWhatsappNumber(rawPhone) {
  let cleaned = String(rawPhone || '').replace(/[\s\-().\u00A0]/g, '');
  if (cleaned.startsWith('00')) {
    cleaned = '+' + cleaned.slice(2);
  }

  if (/^6\d{8}$/.test(cleaned)) {
    return { phone: `+237${cleaned}`, fixType: 'ADDED_237_PREFIX' };
  }
  if (/^\+237\d{8}$/.test(cleaned)) {
    return { phone: `+2376${cleaned.slice(4)}`, fixType: 'ADDED_MISSING_SIX' };
  }
  return { phone: cleaned, fixType: null };
}

function resolvePlatformKey(acct) {
  const emailLower = String(acct.email_acct || '').trim().toLowerCase();
  const rawKey = String(acct.platform_acct || 'OTHER').trim().toUpperCase();

  // Correction métier validée : compte@spotify était rangé sous CRUNCHYROLL en V1
  if (emailLower === 'compte@spotify' || (rawKey === 'CRUNCHYROLL' && emailLower.includes('spotify'))) {
    return 'SPOTIFY';
  }
  return rawKey;
}

function getPlatformConfig(platformKey) {
  if (PLATFORM_MAP[platformKey]) return PLATFORM_MAP[platformKey];
  const fallbackName = platformKey.charAt(0) + platformKey.slice(1).toLowerCase();
  return { name: fallbackName, color: '#6366F1', default_slots_per_profile: 2 };
}

function isDisposableAccount(acct, platformKey) {
  const emailLower = String(acct.email_acct || '').trim().toLowerCase();
  if (platformKey === 'SPOTIFY' && emailLower === 'compte@spotify') return true;
  return DISPOSABLE_EMAIL_DOMAINS.some((domain) => emailLower.endsWith(domain));
}

/**
 * Option B propre : génère 1 cycle mensuel de start_date jusqu'au dernier mois
 * d'activité du compte, avec une tolérance de 5 jours sur les comptes inactifs
 * pour éviter les mois fantômes quand un abonnement finit 1 à 3 jours après le billing_day.
 */
function buildAccountPaymentCycles({ startDate, maxSubEndDate, hasActiveSubs, referenceDate }) {
  const cycles = [];
  for (let index = 0; index < 120; index += 1) {
    const periodStart = addMonthsUTC(startDate, index);
    if (periodStart > referenceDate) break;

    const graceBoundary = new Date(periodStart.getTime() + OPTION_B_GRACE_DAYS * MS_PER_DAY);
    const shouldInclude =
      index === 0 || hasActiveSubs || (maxSubEndDate && graceBoundary < maxSubEndDate);

    if (!shouldInclude) break;

    const periodEnd = addMonthsUTC(startDate, index + 1);
    cycles.push({ index, periodStart, periodEnd });
  }
  return cycles;
}

// ----------------------------------------------------------------------------
// VÉRIFICATION DES CONFLITS DE PROPRIÉTÉ (ANTI-ÉCRASEMENT MULTI-TENANT)
// ----------------------------------------------------------------------------

async function assertNoOwnershipConflicts(userId, backup) {
  const checks = [
    {
      label: 'Client',
      ids: backup.clients.map((c) => c.id_clt),
      query: (ids) =>
        prisma.client.findMany({
          where: { id: { in: ids }, user_id: { not: userId } },
          select: { id: true },
        }),
    },
    {
      label: 'Account',
      ids: backup.accounts.map((a) => a.id_acct),
      query: (ids) =>
        prisma.account.findMany({
          where: { id: { in: ids }, user_id: { not: userId } },
          select: { id: true },
        }),
    },
    {
      label: 'Subscription',
      ids: backup.subscriptions.map((s) => s.id_subs),
      query: (ids) =>
        prisma.subscription.findMany({
          where: { id: { in: ids }, user_id: { not: userId } },
          select: { id: true },
        }),
    },
    {
      label: 'Expense',
      ids: backup.expenses.map((e) => e.id_exp),
      query: (ids) =>
        prisma.expense.findMany({
          where: { id: { in: ids }, user_id: { not: userId } },
          select: { id: true },
        }),
    },
  ];

  for (const check of checks) {
    if (!check.ids.length) continue;
    const conflicts = await check.query(check.ids);
    if (conflicts.length > 0) {
      throw new Error(
        `Conflit détecté : ${conflicts.length} enregistrement(s) ${check.label} appartiennent déjà à un autre utilisateur. Import annulé.`
      );
    }
  }
}

// ----------------------------------------------------------------------------
// RÉSOLUTION STRICTE DU COMPTE UTILISATEUR CIBLE (PAR EMAIL UNIQUEMENT)
// ----------------------------------------------------------------------------

async function resolveTargetUser({ targetEmail, dryRun }) {
  let user = await prisma.user.findUnique({ where: { email: targetEmail } });

  if (!user) {
    const msg =
      `Aucun compte trouvé en base pour l'email "${targetEmail}".\n` +
      `Connecte-toi d'abord sur l'application avec ${targetEmail} (et vérifie que DATABASE_URL pointe bien vers Neon main), puis relance le script.`;
    if (dryRun) {
      console.log(`[DRY-RUN] ATTENTION : ${msg}`);
      return null;
    }
    throw new Error(msg);
  }

  console.log(`Compte cible vérifié : id=${user.id} (email=${user.email}, username=${user.username || 'N/A'})`);

  if (!dryRun) {
    const updates = {};
    if (!user.email_verified) updates.email_verified = true;
    if (!user.onboarding_completed) updates.onboarding_completed = true;
    if (Object.keys(updates).length > 0) {
      user = await prisma.user.update({ where: { id: user.id }, data: updates });
      console.log('Compte existant complété (email_verified / onboarding_completed) sans modifier l\'authentification.');
    }
  }

  return user;
}

// ----------------------------------------------------------------------------
// PRÉPARATION & VALIDATION COMPLÈTE EN MÉMOIRE AVANT TOUTE ÉCRITURE
// ----------------------------------------------------------------------------

function buildImportPlan(backup, { paymentMethod, startOfTodayUTC }) {
  const clientIds = new Set(backup.clients.map((c) => c.id_clt));
  const profileToAccountId = new Map();
  let totalProfiles = 0;

  for (const acct of backup.accounts) {
    if (!acct.password_acct) {
      throw new Error(`Compte ${acct.id_acct} sans password_acct (champ obligatoire).`);
    }
    const profiles = Array.isArray(acct.Profiles) ? acct.Profiles : [];
    totalProfiles += profiles.length;
    for (const prof of profiles) {
      profileToAccountId.set(prof.id_profil, acct.id_acct);
    }
  }

  // 1. Préparation des clients + compteurs de normalisation téléphone
  const phoneStats = { addedPrefix: 0, addedSix: 0, trimmedNames: 0 };
  const preparedClients = backup.clients.map((clt) => {
    const rawName = String(clt.name_clt || '');
    const cleanedName = cleanText(rawName, 'Client sans nom');
    if (cleanedName !== rawName) phoneStats.trimmedNames += 1;

    const { phone, fixType } = normalizeWhatsappNumber(clt.whatsapp_number_clt);
    if (fixType === 'ADDED_237_PREFIX') phoneStats.addedPrefix += 1;
    if (fixType === 'ADDED_MISSING_SIX') phoneStats.addedSix += 1;

    return {
      id: clt.id_clt,
      name: cleanedName,
      whatsapp_number: phone,
      note: clt.note_clt ? cleanText(clt.note_clt) : null,
      created_at: clt.created_date_clt
        ? parseDateSafe(clt.created_date_clt, `created_date_clt (${clt.id_clt})`)
        : new Date(),
    };
  });

  // 2. Validation et préparation des abonnements + suivi par compte
  const subsByAccountId = new Map();
  let activeSubsCount = 0;
  let expiredSubsCount = 0;
  let totalRevenue = 0;
  const overpaidFixes = [];

  const preparedSubscriptions = backup.subscriptions.map((sub) => {
    if (!clientIds.has(sub.id_clt)) {
      throw new Error(`Abonnement ${sub.id_subs} référence un client inconnu : ${sub.id_clt}`);
    }
    const accountId = profileToAccountId.get(sub.id_profil);
    if (!accountId) {
      throw new Error(`Abonnement ${sub.id_subs} référence un profil inconnu : ${sub.id_profil}`);
    }

    const startDate = parseDateSafe(sub.start_date_subs, `start_date_subs (${sub.id_subs})`);
    const endDate = parseDateSafe(sub.end_date_subs, `end_date_subs (${sub.id_subs})`);
    const durationValue = Math.max(1, parseInt(sub.duration_months_subs, 10) || 1);
    const agreedPrice = Math.round(Number(sub.agreed_price_subs) || 0);
    let amountPaid = Math.round(Number(sub.amount_paid_subs) || 0);

    // Correction validée des fautes de frappe (ex. Moh : 4508 -> 4500 FCFA)
    if (agreedPrice > 0 && amountPaid > agreedPrice) {
      overpaidFixes.push({ id: sub.id_subs, before: amountPaid, after: agreedPrice });
      amountPaid = agreedPrice;
    }

    let status = VALID_SUB_STATUSES.has(sub.status_subs) ? sub.status_subs : 'ACTIVE';
    if (status === 'ACTIVE' && endDate < startOfTodayUTC) {
      status = 'EXPIRED';
    }
    if (status === 'ACTIVE') activeSubsCount += 1;
    else expiredSubsCount += 1;

    let paymentStatus = 'PENDING';
    if (amountPaid >= agreedPrice && agreedPrice > 0) paymentStatus = 'PAID';
    else if (amountPaid > 0) paymentStatus = 'PARTIAL';

    totalRevenue += amountPaid;

    const prepared = {
      id: sub.id_subs,
      accountId,
      client_id: sub.id_clt,
      profile_id: sub.id_profil,
      duration_value: durationValue,
      duration_unit: 'MONTHS',
      agreed_price: agreedPrice,
      amount_paid: amountPaid,
      start_date: startDate,
      end_date: endDate,
      status,
      payment_status: paymentStatus,
      payment_method: paymentMethod,
    };

    if (!subsByAccountId.has(accountId)) subsByAccountId.set(accountId, []);
    subsByAccountId.get(accountId).push(prepared);

    return prepared;
  });

  // 3. Préparation des comptes, profils et cycles Option B
  const platformCounters = {};
  const tempPlatformCounters = {};
  const accountStatusCounts = { ACTIVE: 0, PAUSED: 0, EXPIRED: 0 };
  let totalAccountPaymentsCount = 0;
  let totalAccountPaymentsCost = 0;
  let cleanedProfilesCount = 0;

  const preparedAccounts = backup.accounts.map((acct) => {
    const platformKey = resolvePlatformKey(acct);
    const cfg = getPlatformConfig(platformKey);
    const disposable = isDisposableAccount(acct, platformKey);

    let label;
    if (disposable && platformKey === 'NETFLIX') {
      tempPlatformCounters[platformKey] = (tempPlatformCounters[platformKey] || 0) + 1;
      label = `${cfg.name} Temp #${tempPlatformCounters[platformKey]}`;
    } else {
      platformCounters[platformKey] = (platformCounters[platformKey] || 0) + 1;
      label = `${cfg.name} #${platformCounters[platformKey]}`;
    }

    const startDate = parseDateSafe(acct.start_date_acct, `start_date_acct (${acct.id_acct})`);
    const defaultCost = Math.round(Number(acct.purchase_price_acct) || 0);
    const cardLabel = acct.visa_acct ? `Visa **** ${String(acct.visa_acct).trim()}` : null;

    const accountSubs = subsByAccountId.get(acct.id_acct) || [];
    const hasActiveSubs = accountSubs.some((s) => s.status === 'ACTIVE');
    const maxSubEndDate = accountSubs.reduce(
      (max, s) => (!max || s.end_date > max ? s.end_date : max),
      null
    );

    let status;
    let pausedAt = null;
    let nextRenewalDate = null;

    if (hasActiveSubs) {
      status = 'ACTIVE';
      nextRenewalDate = computeNextRenewalDate(startDate, startOfTodayUTC);
    } else if (disposable) {
      status = 'EXPIRED';
    } else {
      status = 'PAUSED';
      pausedAt = maxSubEndDate || startDate;
    }
    accountStatusCounts[status] += 1;

    const cycles =
      defaultCost > 0
        ? buildAccountPaymentCycles({
            startDate,
            maxSubEndDate,
            hasActiveSubs,
            referenceDate: startOfTodayUTC,
          })
        : [];

    totalAccountPaymentsCount += cycles.length;
    totalAccountPaymentsCost += cycles.length * defaultCost;

    const profiles = (Array.isArray(acct.Profiles) ? acct.Profiles : []).map((prof) => {
      const rawProfName = String(prof.name_profil || '');
      const cleanName = cleanProfileName(rawProfName);
      if (cleanName !== rawProfName) cleanedProfilesCount += 1;
      return {
        id: prof.id_profil,
        name: cleanName,
        pin_code: prof.pin_code_profil ? String(prof.pin_code_profil).trim() : null,
        max_slots: cfg.default_slots_per_profile,
      };
    });

    return {
      id: acct.id_acct,
      platformKey,
      serviceConfig: cfg,
      label,
      email: String(acct.email_acct || '').trim(),
      password_raw: acct.password_acct,
      gmail_password_raw: acct.mdp_gmail_acct || null,
      cardLabel,
      default_cost: defaultCost,
      billing_day: startDate.getUTCDate(),
      next_renewal_date: nextRenewalDate,
      status,
      paused_at: pausedAt,
      created_at: startDate,
      payment_method_label: cardLabel || 'Orange Money',
      cycles,
      profiles,
    };
  });

  // 4. Préparation des dépenses annexes
  let totalExpenses = 0;
  const preparedExpenses = backup.expenses.map((exp) => {
    const amount = Math.round(Number(exp.amount_exp) || 0);
    totalExpenses += amount;
    return {
      id: exp.id_exp,
      category: VALID_EXPENSE_CATEGORIES.has(exp.category_exp) ? exp.category_exp : 'OTHER',
      amount,
      date: parseDateSafe(exp.date_exp, `date_exp (${exp.id_exp})`),
      description: exp.description_exp ? cleanText(exp.description_exp) : null,
    };
  });

  return {
    preparedClients,
    preparedAccounts,
    preparedSubscriptions,
    preparedExpenses,
    stats: {
      totalProfiles,
      cleanedProfilesCount,
      phoneStats,
      activeSubsCount,
      expiredSubsCount,
      overpaidFixes,
      accountStatusCounts,
      totalRevenue,
      totalAccountPaymentsCount,
      totalAccountPaymentsCost,
      totalExpenses,
      netProfit: totalRevenue - totalAccountPaymentsCost - totalExpenses,
    },
  };
}

// ----------------------------------------------------------------------------
// EXÉCUTION PRINCIPALE
// ----------------------------------------------------------------------------

async function main() {
  const { filePath, dryRun, paymentMethod, targetEmail } = parseArgs(process.argv);

  if (!fs.existsSync(filePath)) {
    throw new Error(`Fichier introuvable : ${filePath}`);
  }

  // Vérification immédiate de la clé AES-256-GCM avant toute opération
  encrypt('healthcheck');

  const backup = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
  for (const key of ['clients', 'accounts', 'expenses', 'subscriptions']) {
    if (!Array.isArray(backup[key])) {
      throw new Error(`Structure JSON invalide : tableau "${key}" manquant.`);
    }
  }

  const now = new Date();
  const startOfTodayUTC = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())
  );

  const plan = buildImportPlan(backup, { paymentMethod, startOfTodayUTC });
  const { stats } = plan;

  console.log('\n================ PLAN D\'IMPORT NERO COMPTA (V1 -> V2) ================');
  console.log(`Mode                  : ${dryRun ? 'DRY-RUN (aucune écriture)' : 'IMPORT RÉEL'}`);
  console.log(`Compte cible          : ${targetEmail}`);
  console.log(`Services détectés     : ${[...new Set(plan.preparedAccounts.map((a) => a.serviceConfig.name))].join(', ')}`);
  console.log(`Clients               : ${plan.preparedClients.length} (+237 ajouté: ${stats.phoneStats.addedPrefix}, 6 manquant corrigé: ${stats.phoneStats.addedSix}, noms nettoyés: ${stats.phoneStats.trimmedNames})`);
  console.log(`Comptes fournisseurs  : ${plan.preparedAccounts.length} (ACTIVE: ${stats.accountStatusCounts.ACTIVE}, PAUSED: ${stats.accountStatusCounts.PAUSED}, EXPIRED: ${stats.accountStatusCounts.EXPIRED})`);
  console.log(`Profils / Écrans      : ${stats.totalProfiles} (noms normalisés: ${stats.cleanedProfilesCount})`);
  console.log(`Abonnements           : ${plan.preparedSubscriptions.length} (${stats.activeSubsCount} ACTIVE, ${stats.expiredSubsCount} EXPIRED)`);
  console.log(`Paiements clients     : ${stats.totalRevenue.toLocaleString('fr-FR')} FCFA (méthode: ${paymentMethod})`);
  if (stats.overpaidFixes.length > 0) {
    console.log(`Corrections surpaiem. : ${stats.overpaidFixes.map((f) => `${f.before} -> ${f.after} FCFA`).join(', ')}`);
  }
  console.log(`Coûts comptes (Opt B) : ${stats.totalAccountPaymentsCount} cycles = ${stats.totalAccountPaymentsCost.toLocaleString('fr-FR')} FCFA`);
  console.log(`Dépenses annexes      : ${plan.preparedExpenses.length} = ${stats.totalExpenses.toLocaleString('fr-FR')} FCFA`);
  console.log(`Bénéfice net estimé   : ${stats.netProfit.toLocaleString('fr-FR')} FCFA`);
  console.log('----------------------------------------------------------------------');
  for (const a of plan.preparedAccounts) {
    console.log(
      `  • ${a.label.padEnd(16)} | ${a.status.padEnd(7)} | ${a.email.padEnd(28)} | ${String(a.cycles.length).padStart(2)} cycles (${(a.cycles.length * a.default_cost).toLocaleString('fr-FR').padStart(7)} FCFA) | ${a.payment_method_label}`
    );
  }
  console.log('======================================================================\n');

  const user = await resolveTargetUser({ targetEmail, dryRun });

  if (dryRun) {
    if (user) {
      await assertNoOwnershipConflicts(user.id, backup);
      console.log('[DRY-RUN] Compte trouvé et aucun conflit multi-tenant. Prêt pour l\'import réel.');
    }
    return;
  }

  await assertNoOwnershipConflicts(user.id, backup);

  // 1. Modèles WhatsApp par défaut (uniquement si le compte n'en a pas encore)
  const existingTemplatesCount = await prisma.messageTemplate.count({
    where: { user_id: user.id },
  });
  if (existingTemplatesCount === 0) {
    await prisma.messageTemplate.createMany({
      data: DEFAULT_TEMPLATES.map((tpl) => ({ ...tpl, user_id: user.id })),
    });
    console.log(`+ ${DEFAULT_TEMPLATES.length} modèles WhatsApp par défaut créés.`);
  }

  // 2. Services (Netflix, Prime Video, Crunchyroll, Spotify)
  const uniquePlatforms = [...new Set(plan.preparedAccounts.map((a) => a.platformKey))];
  const serviceByPlatform = new Map();

  for (const platformKey of uniquePlatforms) {
    const cfg = getPlatformConfig(platformKey);
    let service = await prisma.service.findFirst({
      where: {
        user_id: user.id,
        deleted_at: null,
        name: { equals: cfg.name, mode: 'insensitive' },
      },
    });
    if (!service) {
      service = await prisma.service.create({
        data: {
          user_id: user.id,
          name: cfg.name,
          type: 'ACCOUNT_BASED',
          color: cfg.color,
          default_slots_per_profile: cfg.default_slots_per_profile,
        },
      });
    }
    serviceByPlatform.set(platformKey, service);
  }
  console.log(`+ ${serviceByPlatform.size} service(s) prêts : ${[...serviceByPlatform.values()].map((s) => s.name).join(', ')}.`);

  // 3. Clients (par lots de 20)
  await runInChunks(plan.preparedClients, 20, (clt) => {
    const data = {
      user_id: user.id,
      name: clt.name,
      whatsapp_number: clt.whatsapp_number,
      note: clt.note,
      deleted_at: null,
    };
    return prisma.client.upsert({
      where: { id: clt.id },
      update: data,
      create: { id: clt.id, ...data, created_at: clt.created_at },
    });
  });
  console.log(`+ ${plan.preparedClients.length} clients importés.`);

  // 4. Comptes + Profils + Paiements fournisseurs (Option B)
  const profileToServiceId = new Map();

  for (const acct of plan.preparedAccounts) {
    const service = serviceByPlatform.get(acct.platformKey);

    const accountData = {
      user_id: user.id,
      service_id: service.id,
      label: acct.label,
      email: acct.email,
      password_encrypted: encrypt(acct.password_raw),
      gmail_password_encrypted: encrypt(acct.gmail_password_raw),
      card_info_encrypted: encrypt(acct.cardLabel),
      default_cost: acct.default_cost,
      billing_day: acct.billing_day,
      next_renewal_date: acct.next_renewal_date,
      status: acct.status,
      paused_at: acct.paused_at,
      deleted_at: null,
    };

    await prisma.account.upsert({
      where: { id: acct.id },
      update: accountData,
      create: { id: acct.id, ...accountData, created_at: acct.created_at },
    });

    await runInChunks(acct.cycles, 10, (cycle) => {
      const accountPaymentId = deterministicUuid(`v1_account_payment:${acct.id}:cycle_${cycle.index}`);
      const apData = {
        user_id: user.id,
        account_id: acct.id,
        amount: acct.default_cost,
        paid_at: cycle.periodStart,
        period_start: cycle.periodStart,
        period_end: cycle.periodEnd,
        payment_method: acct.payment_method_label,
        note:
          cycle.index === 0
            ? 'Achat initial importé depuis sauvegarde V1'
            : `Renouvellement mensuel #${cycle.index + 1} reconstitué (import V1)`,
        deleted_at: null,
      };
      return prisma.accountPayment.upsert({
        where: { id: accountPaymentId },
        update: apData,
        create: { id: accountPaymentId, ...apData, created_at: cycle.periodStart },
      });
    });

    await runInChunks(acct.profiles, 20, (prof) => {
      profileToServiceId.set(prof.id, service.id);
      const profData = {
        account_id: acct.id,
        name: prof.name,
        pin_code: prof.pin_code,
        max_slots: prof.max_slots,
        deleted_at: null,
      };
      return prisma.profile.upsert({
        where: { id: prof.id },
        update: profData,
        create: { id: prof.id, ...profData, created_at: acct.created_at },
      });
    });
  }
  console.log(
    `+ ${plan.preparedAccounts.length} comptes, ${stats.totalProfiles} profils et ${stats.totalAccountPaymentsCount} paiements fournisseurs importés.`
  );

  // 5. Abonnements + Paiements clients (par lots de 20)
  await runInChunks(plan.preparedSubscriptions, 20, async (sub) => {
    const serviceId = profileToServiceId.get(sub.profile_id);
    const subData = {
      user_id: user.id,
      client_id: sub.client_id,
      service_id: serviceId,
      profile_id: sub.profile_id,
      duration_value: sub.duration_value,
      duration_unit: sub.duration_unit,
      agreed_price: sub.agreed_price,
      amount_paid: sub.amount_paid,
      start_date: sub.start_date,
      end_date: sub.end_date,
      status: sub.status,
      payment_status: sub.payment_status,
      delivered_at: sub.start_date,
      deleted_at: null,
    };

    await prisma.subscription.upsert({
      where: { id: sub.id },
      update: subData,
      create: { id: sub.id, ...subData, created_at: sub.start_date },
    });

    if (sub.amount_paid > 0) {
      const paymentId = deterministicUuid(`v1_subscription_payment:${sub.id}`);
      const payData = {
        user_id: user.id,
        subscription_id: sub.id,
        amount: sub.amount_paid,
        method: sub.payment_method,
        paid_at: sub.start_date,
        note: 'Encaissement historique importé depuis sauvegarde V1',
        deleted_at: null,
      };
      await prisma.payment.upsert({
        where: { id: paymentId },
        update: payData,
        create: { id: paymentId, ...payData, created_at: sub.start_date },
      });
    }
  });
  console.log(`+ ${plan.preparedSubscriptions.length} abonnements et paiements clients importés.`);

  // 6. Dépenses annexes
  await runInChunks(plan.preparedExpenses, 20, (exp) => {
    const expData = {
      user_id: user.id,
      category: exp.category,
      amount: exp.amount,
      date: exp.date,
      description: exp.description,
      deleted_at: null,
    };
    return prisma.expense.upsert({
      where: { id: exp.id },
      update: expData,
      create: { id: exp.id, ...expData, created_at: exp.date },
    });
  });
  console.log(`+ ${plan.preparedExpenses.length} dépenses annexes importées.`);

  // 7. Trace dans le journal d'audit
  await prisma.activityLog.create({
    data: {
      user_id: user.id,
      entity_type: 'IMPORT',
      entity_id: deterministicUuid(`v1_import:${path.basename(filePath)}`),
      action: 'IMPORT_V1_BACKUP',
      details: {
        file: path.basename(filePath),
        clients: plan.preparedClients.length,
        accounts: plan.preparedAccounts.length,
        accountPayments: stats.totalAccountPaymentsCount,
        profiles: stats.totalProfiles,
        subscriptions: plan.preparedSubscriptions.length,
        expenses: plan.preparedExpenses.length,
        paymentMethod,
      },
    },
  });

  console.log('\nImport V1 -> V2 terminé avec succès !');
}

main()
  .catch((err) => {
    console.error('\nErreur lors de l\'import V1 :', err.message || err);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });