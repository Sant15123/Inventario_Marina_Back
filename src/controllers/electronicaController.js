import ElectronicaModel from '../models/Electronica.js';
import { pool } from '../db.js';
import {
  datosResponsableEliminacion,
  motivoEliminacion,
  registrarEliminacion,
  responderErrorEliminacion,
} from '../services/eliminacion.service.js';
import { limpiarImagenDeItem, limpiarImagenReemplazada } from '../services/inventarioImagenes.service.js';

/**
 * GET /api/equipos-electronica
 * Lista todos los equipos de electrónica e instrumentación reutilizables.
 */
export const getElectronica = async (req, res) => {
  try {
    const { sede, subcategoria, area_asignada, estado, search, q } = req.query;
    const searchTerm = search || q || '';

    const items = await ElectronicaModel.findAll({
      sede,
      subcategoria,
      area_asignada,
      estado,
      search: searchTerm,
    });

    return res.status(200).json({
      success: true,
      count: items.length,
      data: items,
    });
  } catch (error) {
    console.error('Error al obtener equipos de electrónica:', error);
    return res.status(500).json({
      success: false,
      message: 'Error al obtener equipos de electrónica',
      error: error.message,
    });
  }
};

/**
 * GET /api/equipos-electronica/siguiente-placa
 * Devuelve el siguiente consecutivo sugerido ELE-FMO-XXX.
 */
export const getSiguientePlacaElectronica = async (req, res) => {
  try {
    const next = await ElectronicaModel.getSiguientePlaca();
    return res.status(200).json({
      success: true,
      data: next,
    });
  } catch (error) {
    console.error('Error al calcular siguiente placa de electrónica:', error);
    return res.status(500).json({
      success: false,
      message: 'Error al calcular siguiente placa de electrónica',
      error: error.message,
    });
  }
};

/**
 * GET /api/equipos-electronica/:id
 * Obtiene un equipo de electrónica por UUID o por placa.
 */
export const getElectronicaById = async (req, res) => {
  try {
    const { id } = req.params;
    const item = await ElectronicaModel.findByIdOrPlaca(id);

    if (!item) {
      return res.status(404).json({
        success: false,
        message: `No se encontró el equipo de electrónica con identificador "${id}"`,
      });
    }

    return res.status(200).json({
      success: true,
      data: item,
    });
  } catch (error) {
    console.error('Error al obtener detalle de equipo de electrónica:', error);
    return res.status(500).json({
      success: false,
      message: 'Error al obtener detalle de equipo de electrónica',
      error: error.message,
    });
  }
};

/**
 * POST /api/equipos-electronica
 * Registra un nuevo equipo de electrónica en PostgreSQL.
 */
export const createElectronica = async (req, res) => {
  try {
    const body = req.body || {};
    const placa = String(body.placa || '').trim();
    const nombre = String(body.nombre || '').trim();

    if (!placa || !nombre) {
      const missing = [];
      if (!placa) missing.push('placa');
      if (!nombre) missing.push('nombre');
      return res.status(400).json({
        success: false,
        message: `Los siguientes campos son obligatorios: ${missing.join(', ')}`,
        missingFields: missing,
      });
    }

    const existePlaca = await ElectronicaModel.findByPlaca(placa);
    if (existePlaca) {
      return res.status(400).json({
        success: false,
        message: `Ya existe un equipo de electrónica registrado con la placa "${placa}".`,
      });
    }

    const created = await ElectronicaModel.create({
      ...body,
      placa,
      nombre,
    });

    return res.status(201).json({
      success: true,
      message: 'Equipo de electrónica registrado exitosamente',
      data: created,
    });
  } catch (error) {
    console.error('Error al crear equipo de electrónica:', error);
    return res.status(500).json({
      success: false,
      message: 'Error al crear equipo de electrónica',
      error: error.message,
    });
  }
};

/**
 * PUT /api/equipos-electronica/:id
 * Actualiza un equipo de electrónica por UUID o placa.
 */
export const updateElectronica = async (req, res) => {
  try {
    const { id } = req.params;
    const existente = await ElectronicaModel.findByIdOrPlaca(id);

    if (!existente) {
      return res.status(404).json({
        success: false,
        message: `No se encontró ningún equipo de electrónica con identificador "${id}"`,
      });
    }

    if (
      req.body?.placa &&
      String(req.body.placa).trim().toLowerCase() !== String(existente.placa).toLowerCase()
    ) {
      const repetida = await ElectronicaModel.findByPlaca(req.body.placa);
      if (repetida && repetida.id !== existente.id) {
        return res.status(400).json({
          success: false,
          message: `La placa "${String(req.body.placa).trim()}" ya está en uso por otro equipo.`,
        });
      }
    }

    const updated = await ElectronicaModel.update(existente.id, req.body || {});
    if (updated && req.body?.imagen_url !== undefined) {
      limpiarImagenReemplazada(existente.imagen_url, updated.imagen_url);
    }
    return res.status(200).json({
      success: true,
      message: 'Equipo de electrónica actualizado exitosamente',
      data: updated,
    });
  } catch (error) {
    console.error('Error al actualizar equipo de electrónica:', error);
    return res.status(500).json({
      success: false,
      message: 'Error al actualizar equipo de electrónica',
      error: error.message,
    });
  }
};

/**
 * DELETE /api/equipos-electronica/:id
 * Elimina PERMANENTEMENTE un equipo de electrónica por UUID o placa
 * y deja constancia en historial_movimientos.
 */
export const deleteElectronica = async (req, res) => {
  const { id } = req.params;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const eliminado = await ElectronicaModel.deletePermanente(id, client);

    if (!eliminado) {
      await client.query('ROLLBACK');
      return res.status(404).json({
        success: false,
        message: `No se encontró ningún equipo de electrónica con identificador "${id}"`,
      });
    }

    await registrarEliminacion(client, {
      elemento_nombre: eliminado.nombre,
      placa_o_id: eliminado.placa,
      cantidad: eliminado.cantidad || 1,
      sede: eliminado.sede || 'Medellín',
      detalles: `Eliminación permanente de equipo de electrónica (${eliminado.placa}). ${motivoEliminacion(req)}`,
      ...datosResponsableEliminacion(req),
    });

    await client.query('COMMIT');
    limpiarImagenDeItem(eliminado);
    return res.status(200).json({
      success: true,
      deletedCount: 1,
      message: 'Equipo de electrónica eliminado permanentemente',
      data: eliminado,
    });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    return responderErrorEliminacion(res, error, 'equipo de electrónica');
  } finally {
    client.release();
  }
};
