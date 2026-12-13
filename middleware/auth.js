// ============================================================================
// backend/middleware/auth.js
// Rôle :
//   1. verifyToken : vérifie le jeton JWT envoyé par le frontend et injecte
//      les infos de l'utilisateur connecté dans req.user.
//   2. blockDemoWrites : empêche le compte DEMO (vitrine portfolio) de créer,
//      modifier ou supprimer quoi que ce soit en base de données.
// ============================================================================

import jwt from 'jsonwebtoken';

/**
 * Récupère la clé secrète JWT depuis .env (plus jamais codée en dur).
 */
function getJwtSecret() {
  const secret = process.env.JWT_SECRET;
  if (!secret) {
    throw new Error("JWT_SECRET manquant dans les variables d'environnement (.env).");
  }
  return secret;
}

/**
 * Middleware principal d'authentification.
 * Attend un header HTTP : Authorization: Bearer <token>
 */
export const verifyToken = (req, res, next) => {
  const authHeader = req.headers['authorization'];

  // Vérification de la présence et du format "Bearer <token>"
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return res.status(401).json({ error: "Accès refusé : jeton manquant." });
  }

  const token = authHeader.split(' ')[1];

  try {
    // Décodage et vérification de la signature + date d'expiration du token
    const decoded = jwt.verify(token, getJwtSecret());

    // On attache les informations propres de l'utilisateur à la requête
    // Toutes les routes protégées utiliseront req.user.id pour isoler les données
    req.user = {
      id: decoded.id,
      username: decoded.username,
      role: decoded.role,
    };

    next();
  } catch (error) {
    return res.status(401).json({ error: "Session expirée ou jeton invalide." });
  }
};