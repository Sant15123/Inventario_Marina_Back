/**
 * Contexto de historial por petición (SIGA-FMO)
 *
 * Cada vez que el backend escribe en historial_movimientos durante una petición,
 * la respuesta JSON incluye `historial_registrado` con los registros creados.
 * El frontend lo usa para NO volver a escribir el mismo movimiento (evita duplicados)
 * y, si quiere, completar el detalle legible del registro con PATCH /api/historial/:id.
 *
 * El permiso para completar el detalle va firmado por el servidor, es de un solo usuario
 * (el que hizo la acción) y caduca a los pocos minutos.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { firmarDatoServidor } from '../middleware/verifyToken.js';

const almacenamiento = new AsyncLocalStorage();
export const MINUTOS_PERMISO_DETALLE = 10;

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const claveUsuario = (user) => String(user?.id || user?.documento || '').trim();

export const datoFirmaHistorial = (id, user, exp) => `historial.${id}.${claveUsuario(user)}.${exp}`;

const marcador = (row, req) => {
  const exp = Math.floor(Date.now() / 1000) + MINUTOS_PERMISO_DETALLE * 60;
  const user = req?.user;
  return {
    id: row.id,
    tipo: row.tipo,
    placa_o_id: row.placa_o_id,
    elemento_nombre: row.elemento_nombre,
    responsable: row.responsable,
    documento_responsable: row.documento_responsable || null,
    sede: row.sede,
    fecha: row.fecha,
    exp,
    firma: claveUsuario(user) ? firmarDatoServidor(datoFirmaHistorial(row.id, user, exp)) : null,
  };
};

/**
 * Middleware: abre el contexto de la petición e inyecta `historial_registrado`
 * en las respuestas JSON (objetos) cuando hubo escrituras en el historial.
 * Debe montarse después de express.json().
 */
export function contextoHistorial(req, res, next) {
  const store = { req, registros: [] };
  const jsonOriginal = res.json.bind(res);
  res.json = (body) => {
    // En respuestas de error la transacción se deshizo: esos registros ya no existen
    if (
      res.statusCode < 400 &&
      store.registros.length > 0 &&
      body &&
      typeof body === 'object' &&
      !Array.isArray(body) &&
      body.historial_registrado === undefined
    ) {
      try {
        body = { ...body, historial_registrado: store.registros.map((r) => marcador(r, req)) };
      } catch (err) {
        console.warn('Aviso: no se pudo adjuntar historial_registrado a la respuesta:', err.message);
      }
    }
    return jsonOriginal(body);
  };
  almacenamiento.run(store, () => next());
}

/** Lo llama registrarMovimiento después de cada INSERT exitoso. */
export const anotarRegistroHistorial = (row) => {
  const store = almacenamiento.getStore();
  if (store && row && row.id !== undefined && row.id !== null) store.registros.push(row);
};

/**
 * Datos del usuario real que ejecuta la acción (tomados del token verificado).
 * Se usa como "responsable" en Ingreso / Actualización / Baja, en lugar de valores
 * genéricos como "Bodega Central" o "Administrador".
 */
export const autorMovimiento = (req, porDefecto = 'Usuario SIGA') => {
  const user = req?.user || almacenamiento.getStore()?.req?.user || null;
  return {
    responsable: user?.nombre_completo || user?.nombre || porDefecto,
    usuario_id: UUID_REGEX.test(String(user?.id || '')) ? user.id : null,
    documento_responsable: user?.documento || null,
  };
};
