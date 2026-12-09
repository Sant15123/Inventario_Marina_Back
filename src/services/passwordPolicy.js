/**
 * Política de contraseñas de SIGA-FMO
 *
 * - Contraseñas genéricas o por defecto: quien entre con una de ellas debe cambiarla
 *   antes de usar el sistema.
 * - Documentos protegidos: cuentas cuya clave no se puede cambiar desde el sistema
 *   (no se les exige el cambio para no bloquearlas).
 */

/**
 * Interruptor: el cambio obligatorio de contraseña solo se aplica si en el servidor
 * existe la variable EXIGIR_CAMBIO_PASSWORD=true (en Render → Environment).
 * Sin ella, iniciar sesión funciona como siempre.
 */
export const exigeCambioPassword = () =>
  String(process.env.EXIGIR_CAMBIO_PASSWORD || '').trim().toLowerCase() === 'true';

// Contraseñas iniciales/por defecto conocidas (asignadas por rol o usadas como clave inicial)
export const CONTRASENAS_GENERICAS = [
  'fmo2026', 'fmo2025', '123456', '12345678', '123456789', 'password', 'contraseña', 'contrasena',
  'admin123', 'coord123', 'sup123', 'super123', 'oper123', 'usu123', 'user123',
];

// Cuentas cuya clave institucional no se puede modificar desde el sistema
export const DOCUMENTOS_PROTEGIDOS = ['1038648135'];

export const esDocumentoProtegido = (perfil = {}) =>
  DOCUMENTOS_PROTEGIDOS.includes(String(perfil?.documento || '').trim());

/**
 * ¿Es una contraseña genérica? Incluye la lista anterior y usar el propio documento o correo como clave.
 */
export function esContrasenaGenerica(password, perfil = {}) {
  const p = String(password || '').trim().toLowerCase();
  if (!p) return true;
  if (CONTRASENAS_GENERICAS.includes(p)) return true;
  const documento = String(perfil?.documento || '').trim().toLowerCase();
  if (documento && p === documento) return true;
  const email = String(perfil?.email || '').trim().toLowerCase();
  if (email && (p === email || p === email.split('@')[0])) return true;
  return false;
}
