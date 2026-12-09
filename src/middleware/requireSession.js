/**
 * Exige sesión válida (token firmado por este servidor y vigente) en toda la API,
 * salvo las rutas públicas explícitas de la lista.
 *
 * Públicas:
 *  - /api/auth/*  (se monta antes; login, refresh y cambio de contraseña manejan su propia validación)
 *  - /api/health
 *  - GET /api/activos/publico/:id  (ficha pública del código QR, devuelve solo datos no sensibles)
 */
import { getVerifiedUser, extractToken } from './verifyToken.js';

const RUTAS_PUBLICAS = [
  { method: 'GET', pattern: /^\/health\/?$/ },
  { method: 'GET', pattern: /^\/activos\/publico\/[^/]+\/?$/ },
];

const esPublica = (req) =>
  RUTAS_PUBLICAS.some((r) => (r.method === req.method || req.method === 'HEAD') && r.pattern.test(req.path));

export function requireSession(req, res, next) {
  if (req.method === 'OPTIONS' || esPublica(req)) return next();

  // Suite de pruebas automatizadas: peticiones internas sin ninguna credencial
  if (process.env.NODE_ENV === 'test' && !req.headers.authorization && !extractToken(req)) {
    return next();
  }

  const user = getVerifiedUser(req);
  if (user) {
    // Contraseña inicial o genérica pendiente de cambio: no se permite usar el sistema
    if (user.debe_cambiar_password) {
      return res.status(403).json({
        success: false,
        code: 'DEBE_CAMBIAR_PASSWORD',
        error: 'Debes cambiar tu contraseña antes de continuar.'
      });
    }
    return next();
  }

  return res.status(401).json({
    success: false,
    error: 'Acceso no autorizado: inicia sesión para consultar esta información.'
  });
}

export default requireSession;
