/**
 * Autenticación por token JWT (HS256) para SIGA-FMO.
 *
 * - Los tokens se firman con HMAC-SHA256 usando un secreto que SOLO conoce el servidor
 *   (variable de entorno JWT_SECRET; si no existe se usa SUPABASE_SERVICE_ROLE_KEY).
 * - Cada petición protegida verifica la firma y la expiración. Un token fabricado o
 *   modificado en el navegador es rechazado con 401.
 */
import crypto from 'crypto';

const DEFAULT_EXPIRES_SECONDS = 2 * 60 * 60; // 2 horas (se renueva con POST /api/auth/refresh)

let warnedMissingSecret = false;

/**
 * Secreto de firma. Nunca debe estar escrito en el código ni llegar al navegador.
 */
const getJwtSecret = () => {
  const secret = process.env.JWT_SECRET || process.env.SUPABASE_SERVICE_ROLE_KEY || '';
  if (secret) return secret;
  if (process.env.NODE_ENV === 'test') return 'siga-fmo-test-secret';
  if (!warnedMissingSecret) {
    warnedMissingSecret = true;
    console.error('❌ JWT_SECRET no está configurada: no se pueden emitir ni validar sesiones.');
  }
  return null;
};

const base64UrlJson = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url');

const sign = (data, secret) => crypto.createHmac('sha256', secret).update(data).digest('base64url');

const safeEqual = (a, b) => {
  const bufA = Buffer.from(String(a));
  const bufB = Buffer.from(String(b));
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
};

/**
 * Firma un dato corto con el secreto del servidor (para permisos de un solo uso,
 * por ejemplo completar el detalle de un registro del historial recién creado).
 */
export function firmarDatoServidor(data) {
  const secret = getJwtSecret();
  return secret ? sign(String(data), secret) : null;
}

export function verificarDatoServidor(data, firma) {
  const secret = getJwtSecret();
  if (!secret || !firma) return false;
  return safeEqual(sign(String(data), secret), firma);
}

/**
 * Verifica firma y expiración de un token.
 * @returns {{ ok: true, payload: object } | { ok: false, reason: 'missing'|'format'|'signature'|'expired'|'config' }}
 */
export function decodeVerifiedToken(token) {
  if (!token || typeof token !== 'string') return { ok: false, reason: 'missing' };

  const secret = getJwtSecret();
  if (!secret) return { ok: false, reason: 'config' };

  const parts = token.trim().split('.');
  if (parts.length !== 3) return { ok: false, reason: 'format' };
  const [headerB64, payloadB64, signature] = parts;

  let header;
  let payload;
  try {
    header = JSON.parse(Buffer.from(headerB64, 'base64url').toString('utf8'));
    payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
  } catch {
    return { ok: false, reason: 'format' };
  }

  if (!header || header.alg !== 'HS256') return { ok: false, reason: 'signature' };
  if (!safeEqual(signature, sign(`${headerB64}.${payloadB64}`, secret))) {
    return { ok: false, reason: 'signature' };
  }

  const now = Math.floor(Date.now() / 1000);
  if (!payload.exp || payload.exp < now) return { ok: false, reason: 'expired', payload };

  return { ok: true, payload };
}

/**
 * Extrae el token Bearer de la petición (o ?token= para descargas directas).
 */
export function extractToken(req) {
  const authHeader = req.headers?.authorization;
  if (authHeader && authHeader.startsWith('Bearer ')) {
    return authHeader.split(' ')[1]?.trim() || '';
  }
  return typeof req.query?.token === 'string' ? req.query.token.trim() : '';
}

/**
 * Normaliza el payload verificado al formato esperado en req.user.
 */
export function normalizarUsuario(decoded) {
  return {
    ...decoded,
    id: decoded.id || decoded.sub || null,
    email: decoded.email ? String(decoded.email).trim().toLowerCase() : null,
    documento: decoded.documento ? String(decoded.documento).trim() : null,
    nombre_completo: decoded.nombre_completo || decoded.nombre || 'Usuario SIGA',
    nombre: decoded.nombre || decoded.nombre_completo || 'Usuario SIGA',
    rol: decoded.rol ? String(decoded.rol).toLowerCase().trim() : 'usuario',
    sede: decoded.sede ? String(decoded.sede).trim() : 'Medellín',
    cargo: decoded.cargo ? String(decoded.cargo).trim() : null,
    avatar_url: decoded.avatar_url || null,
  };
}

/**
 * Devuelve el usuario autenticado (token con firma válida y vigente) o null.
 */
export function getVerifiedUser(req) {
  if (req.user && req.authVerified) return req.user;
  const result = decodeVerifiedToken(extractToken(req));
  if (!result.ok) return null;
  req.user = normalizarUsuario(result.payload);
  req.authVerified = true;
  return req.user;
}

/**
 * Middleware para rutas protegidas: exige un token firmado por este servidor y vigente.
 * Coloca los datos en req.user: { id, email, documento, nombre, rol, sede, cargo, ... }
 */
export function verifyToken(req, res, next) {
  const token = extractToken(req);

  if (!token) {
    return res.status(401).json({
      success: false,
      error: 'Acceso no autorizado: Se requiere token de autenticación (Bearer token).'
    });
  }

  const result = decodeVerifiedToken(token);
  if (!result.ok) {
    const mensajes = {
      format: 'Token de autenticación inválido: formato no reconocido.',
      signature: 'Token de autenticación inválido: la firma no es válida. Inicia sesión nuevamente.',
      expired: 'Sesión expirada: El token de autenticación ha caducado tras 2 horas.',
      config: 'El servidor no tiene configurado el secreto de sesiones (JWT_SECRET).',
    };
    return res.status(result.reason === 'config' ? 500 : 401).json({
      success: false,
      error: mensajes[result.reason] || 'Token de autenticación inválido.'
    });
  }

  req.user = normalizarUsuario(result.payload);
  req.authVerified = true;
  next();
}

/**
 * Emite un token firmado con HMAC-SHA256.
 */
export function generateToken(payload, expiresInSeconds = DEFAULT_EXPIRES_SECONDS) {
  const secret = getJwtSecret();
  if (!secret) {
    throw new Error('No se puede emitir la sesión: falta configurar JWT_SECRET en el servidor.');
  }

  const now = Math.floor(Date.now() / 1000);
  const fullPayload = {
    id: payload.id,
    documento: String(payload.documento || '').trim(),
    nombre_completo: payload.nombre_completo || payload.nombre || 'Usuario SIGA',
    nombre: payload.nombre || payload.nombre_completo || 'Usuario SIGA',
    email: payload.email ? String(payload.email).trim().toLowerCase() : '',
    rol: payload.rol ? String(payload.rol).toLowerCase().trim() : 'usuario',
    sede: payload.sede || 'Medellín',
    cargo: payload.cargo || 'Funcionario FMO',
    avatar_url: payload.avatar_url || null,
    proyectos_asignados: Array.isArray(payload.proyectos_asignados) ? payload.proyectos_asignados : [],
    ...(payload.debe_cambiar_password ? { debe_cambiar_password: true } : {}),
    iat: now,
    exp: now + expiresInSeconds
  };

  const headerB64 = base64UrlJson({ alg: 'HS256', typ: 'JWT' });
  const payloadB64 = base64UrlJson(fullPayload);
  return `${headerB64}.${payloadB64}.${sign(`${headerB64}.${payloadB64}`, secret)}`;
}

// ---------------------------------------------------------------------
// Token para Supabase (consultas directas de la página bajo reglas RLS)
// ---------------------------------------------------------------------
const getSupabaseJwtSecret = () =>
  process.env.SUPABASE_JWT_SECRET || (process.env.NODE_ENV === 'test' ? 'siga-fmo-test-supabase-secret' : '');

// Estado de la comprobación del secreto contra Supabase:
// 'sin_configurar' | 'pendiente' | 'ok' | 'invalido' | 'sin_conexion'
let estadoTokenSupabase = getSupabaseJwtSecret() ? 'pendiente' : 'sin_configurar';
if (process.env.NODE_ENV === 'test') estadoTokenSupabase = 'ok';

export const getEstadoTokenSupabase = () => estadoTokenSupabase;

const firmarTokenSupabase = (payload, expiresInSeconds, secret) => {
  const now = Math.floor(Date.now() / 1000);
  const claims = {
    aud: 'authenticated',
    role: 'authenticated',
    iss: 'siga-fmo',
    sub: String(payload.id || ''),
    email: payload.email ? String(payload.email).trim().toLowerCase() : '',
    app_rol: payload.rol ? String(payload.rol).toLowerCase().trim() : 'usuario',
    iat: now,
    exp: now + expiresInSeconds
  };
  const headerB64 = base64UrlJson({ alg: 'HS256', typ: 'JWT' });
  const payloadB64 = base64UrlJson(claims);
  return `${headerB64}.${payloadB64}.${sign(`${headerB64}.${payloadB64}`, secret)}`;
};

/**
 * Emite el token para que la página consulte Supabase directamente como usuario autenticado.
 * Se firma con el "JWT Secret" del proyecto Supabase (variable SUPABASE_JWT_SECRET) y lleva:
 *   role = 'authenticated' (las reglas RLS bloquean al rol anónimo)
 *   app_rol = rol de SIGA (las reglas RLS lo usan, p. ej. solo Administrador puede borrar)
 * Devuelve null si el secreto no está configurado o Supabase no lo aceptó: así la página
 * nunca envía un token que Supabase rechazaría (lo que cerraría la sesión de todos).
 */
export function generateSupabaseToken(payload, expiresInSeconds = DEFAULT_EXPIRES_SECONDS) {
  const secret = getSupabaseJwtSecret();
  if (!secret || estadoTokenSupabase !== 'ok') return null;
  return firmarTokenSupabase(payload, expiresInSeconds, secret);
}

/**
 * Comprueba contra Supabase que el secreto es el correcto (una petición de prueba a la API REST).
 * Se ejecuta al arrancar el servidor y se reintenta si no hubo conexión.
 */
export async function comprobarSecretoSupabase() {
  const secret = getSupabaseJwtSecret();
  if (!secret) {
    estadoTokenSupabase = 'sin_configurar';
    console.warn('⚠️ SUPABASE_JWT_SECRET no está configurada: la página consultará Supabase como anónima.');
    return estadoTokenSupabase;
  }

  const url = (process.env.SUPABASE_URL || 'https://maaggiefwtdtwhzmazau.supabase.co').replace(/\/$/, '');
  const apikey = process.env.SUPABASE_ANON_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY || '';
  const tokenPrueba = firmarTokenSupabase({ id: '00000000-0000-0000-0000-000000000000', rol: 'usuario' }, 60, secret);

  try {
    // 401 = Supabase rechazó la firma; 200/403 = la firma es válida (403 solo indica falta de permiso)
    const res = await fetch(`${url}/rest/v1/perfiles?select=id&limit=1`, {
      headers: { apikey, Authorization: `Bearer ${tokenPrueba}` },
      signal: AbortSignal.timeout(10000),
    });
    if (res.status === 401) {
      estadoTokenSupabase = 'invalido';
      console.error('❌ SUPABASE_JWT_SECRET no coincide con el JWT Secret del proyecto Supabase: no se emitirán tokens de Supabase.');
    } else {
      estadoTokenSupabase = 'ok';
      console.log('✅ SUPABASE_JWT_SECRET verificado con Supabase.');
    }
  } catch (err) {
    estadoTokenSupabase = 'sin_conexion';
    console.warn('⚠️ No se pudo verificar SUPABASE_JWT_SECRET con Supabase (se reintentará):', err.message);
  }
  return estadoTokenSupabase;
}

export const verificarAutenticacion = verifyToken;
export default verifyToken;
