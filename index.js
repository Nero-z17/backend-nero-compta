// ============================================================================
// backend/index.js
// Rôle : Point d'entrée principal du serveur API Nero Compta V2.
// - Charge les variables d'environnement (.env) dès la ligne 1
// - Monte les middlewares de sécurité (trust proxy, CORS, JSON 1mb, rate-limit, JWT)
// - Branche tous les modules de routes V2
// ============================================================================

import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import { rateLimit } from 'express-rate-limit';

import { verifyToken, blockDemoWrites } from './middleware/auth.js';

// Importation de tous les modules de routes V2
import aiRoutes from './routes/ai.js';
import authRoutes from './routes/auth.js';
import servicesRoutes from './routes/services.js';
import accountsRoutes from './routes/accounts.js';
import clientsRoutes from './routes/clients.js';
import subscriptionsRoutes from './routes/subscriptions.js';
import expensesRoutes from './routes/expenses.js';
import dashboardRoutes from './routes/dashboard.js';
import settingsRoutes from './routes/settings.js';
import telegramAlertsRoutes from './routes/telegramAlerts.js';

const app = express();

// Indispensable derrière un reverse proxy (Render, Railway, Fly.io) pour lire la vraie IP client
app.set('trust proxy', 1);

// Configuration CORS : en prod, restreindre via CORS_ORIGIN (liste séparée par virgules)
const allowedOrigins = process.env.CORS_ORIGIN
  ? process.env.CORS_ORIGIN.split(',').map((o) => o.trim()).filter(Boolean)
  : null;

if (process.env.NODE_ENV === 'production' && !allowedOrigins) {
  console.warn('[SECURITE] CORS_ORIGIN non défini en production : origine ouverte par défaut.');
}

app.use(
  cors({
    origin: allowedOrigins || true,
    credentials: true,
  })
);

// Parsing JSON avec plafond de taille pour éviter les payloads abusifs
app.use(express.json({ limit: '1mb' }));

// Rate-limiting ciblé : protège l'authentification/OTP SMTP et le quota Gemini
const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 25,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Trop de tentatives. Veuillez réessayer dans quelques minutes.' },
});

const aiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Limite de requêtes Nira atteinte. Réessayez dans quelques minutes.' },
});

// ----------------------------------------------------------------------------
// 1. ROUTES PUBLIQUES
// ----------------------------------------------------------------------------
app.get('/', (req, res) => {
  res.send('Serveur Nero Compta V2 en ligne.');
});

app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', app: 'Nero Compta V2', timestamp: new Date().toISOString() });
});

app.use('/api/auth', authLimiter, authRoutes);

// Alertes Telegram (authentifiées par CRON_SECRET dans la route)
app.use('/api/alertes-telegram', telegramAlertsRoutes);

// ----------------------------------------------------------------------------
// 2. ROUTES PROTÉGÉES (JWT obligatoire + blocage des écritures en mode DEMO)
// ----------------------------------------------------------------------------
const protectedMiddlewares = [verifyToken, blockDemoWrites];

app.use('/api/ai', verifyToken, aiLimiter, aiRoutes);
app.use('/api/services', ...protectedMiddlewares, servicesRoutes);
app.use('/api/accounts', ...protectedMiddlewares, accountsRoutes);
app.use('/api/clients', ...protectedMiddlewares, clientsRoutes);
app.use('/api/subscriptions', ...protectedMiddlewares, subscriptionsRoutes);
app.use('/api/expenses', ...protectedMiddlewares, expensesRoutes);
app.use('/api/dashboard', ...protectedMiddlewares, dashboardRoutes);
app.use('/api/settings', ...protectedMiddlewares, settingsRoutes);

// ----------------------------------------------------------------------------
// 3. LANCEMENT DU SERVEUR
// ----------------------------------------------------------------------------
const PORT = process.env.PORT || 5001;
app.listen(PORT, '0.0.0.0', () => {
  console.log(`Nero Compta V2 API demarree sur http://localhost:${PORT}`);
});