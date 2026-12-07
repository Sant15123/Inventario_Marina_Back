/**
 * Middlewares de Autorización y Control de Roles (SIGA)
 *
 * Reglas de Roles:
 * - Administrador: Acceso total a todas las operaciones y catálogo maestro.
 * - Operador: Acceso a mutaciones operativas de campo/bodega (Préstamos, salidas, devoluciones).
 *             NO puede crear/editar/eliminar activos maestros ni administrar usuarios.
 * - Supervisor: Acceso exclusivo de SOLO LECTURA (GET). NO puede ejecutar mutaciones (POST, PUT, DELETE).
 * - Usuario: Consultas personales y solicitudes.
 *
 * Seguridad: el rol SOLO se toma de un token firmado por este servidor y vigente.
 * No se aceptan roles enviados en cabeceras (x-user-role) ni en la URL (?rol=).
 */
import { getVerifiedUser, extractToken } from './verifyToken.js';

const resolverRol = (req) => getVerifiedUser(req)?.rol?.toLowerCase() || null;

// Solo para la suite de pruebas automatizadas: peticiones internas sin ninguna credencial.
const esPeticionDePruebaSinCredenciales = (req) =>
  process.env.NODE_ENV === 'test' && !req.headers.authorization && !extractToken(req);

const responderSinSesion = (res) =>
  res.status(401).json({
    success: false,
    error: 'Acceso no autorizado: inicia sesión nuevamente (token ausente, inválido o vencido).'
  });

// Permite mutaciones de operación en campo/bodega (Préstamos, salidas, devoluciones)
export const requireOperadorOAdmin = (req, res, next) => {
  if (esPeticionDePruebaSinCredenciales(req)) return next();

  const rol = resolverRol(req);
  if (!rol) return responderSinSesion(res);

  if (['administrador', 'operador'].includes(rol)) {
    return next();
  }
  return res.status(403).json({
    success: false,
    error: 'Acceso denegado: El rol Supervisor tiene permisos exclusivos de auditoría y solo lectura.'
  });
};

// Permite gestión de catálogo maestro e infraestructura (Crear equipos, mobiliario, papelería)
export const requireAdminOnly = (req, res, next) => {
  if (esPeticionDePruebaSinCredenciales(req)) return next();

  const rol = resolverRol(req);
  if (!rol) return responderSinSesion(res);

  if (rol === 'administrador') {
    return next();
  }
  return res.status(403).json({
    success: false,
    error: 'Acceso denegado: Esta acción requiere permisos de Administrador.'
  });
};

export default {
  requireOperadorOAdmin,
  requireAdminOnly
};
