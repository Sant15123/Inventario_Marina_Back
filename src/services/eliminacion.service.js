/**
 * Servicio de Eliminación Permanente (SIGA-FMO)
 *
 * Utilidades compartidas para borrar registros del inventario de forma definitiva
 * (DELETE físico en PostgreSQL) dejando siempre constancia en historial_movimientos.
 *
 * El registro en el historial se hace dentro de la misma transacción del borrado,
 * protegido con un SAVEPOINT: si el historial falla, el borrado no se pierde.
 */
import { registrarMovimiento } from './historial.service.js';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Datos del administrador que ejecuta la eliminación (tomados del token verificado).
 */
export const datosResponsableEliminacion = (req) => ({
  responsable: req.user?.nombre_completo || req.user?.nombre || 'Administrador',
  usuario_id: UUID_REGEX.test(String(req.user?.id || '')) ? req.user.id : null,
  documento_responsable: req.user?.documento || null,
});

/**
 * Motivo opcional enviado por el cliente (body o query).
 */
export const motivoEliminacion = (req, porDefecto = 'Eliminación permanente del catálogo') => {
  const motivo = String(req.body?.motivo || req.query?.motivo || '').trim();
  return motivo || porDefecto;
};

/**
 * Registra el movimiento de eliminación dentro de la transacción en curso.
 * Si falla (por ejemplo, usuario_id inexistente en perfiles), reintenta sin usuario_id
 * y, si aun así falla, deja el error en consola sin revertir el borrado.
 */
export const registrarEliminacion = async (client, movimiento) => {
  await client.query('SAVEPOINT sp_log_eliminacion');
  try {
    await registrarMovimiento(client, { tipo: 'Baja', ...movimiento });
    return;
  } catch (err) {
    await client.query('ROLLBACK TO SAVEPOINT sp_log_eliminacion');
    console.warn('Aviso: no se pudo registrar la eliminación con usuario_id, reintentando sin él:', err.message);
  }
  try {
    await registrarMovimiento(client, { tipo: 'Baja', ...movimiento, usuario_id: null });
  } catch (err) {
    await client.query('ROLLBACK TO SAVEPOINT sp_log_eliminacion');
    console.error('Error al registrar la eliminación en historial_movimientos:', err.message);
  }
};

/**
 * Respuesta estandarizada ante errores durante una eliminación permanente.
 */
export const responderErrorEliminacion = (res, error, entidadLabel = 'registro') => {
  const texto = `${error?.message || ''} ${error?.detail || ''}`.toLowerCase();
  if (error?.code === '23503' || texto.includes('foreign key')) {
    return res.status(409).json({
      success: false,
      code: '23503',
      message: `No se puede eliminar este ${entidadLabel} porque otros registros de la base de datos dependen de él (restricción 23503).`,
    });
  }
  console.error(`Error al eliminar ${entidadLabel}:`, error);
  return res.status(500).json({
    success: false,
    message: `Error al eliminar el ${entidadLabel}`,
    error: error?.message,
  });
};
