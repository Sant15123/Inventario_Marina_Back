import express from 'express';
import { pool } from '../db.js';

const router = express.Router();

// GET /api/sedes
router.get('/', async (req, res) => {
  try {
    const { activo, search } = req.query;
    let query = 'SELECT * FROM sedes WHERE 1=1';
    const params = [];

    if (activo !== undefined && activo !== 'todos') {
      const isActivo = activo === 'true' || activo === true;
      params.push(isActivo);
      query += ' AND activo = $' + params.length;
    } else if (activo === undefined) {
      params.push(true);
      query += ' AND activo = $' + params.length;
    }

    if (search) {
      params.push('%' + search.trim().toLowerCase() + '%');
      const pIdx = params.length;
      query += ' AND (LOWER(nombre) LIKE $' + pIdx + ' OR LOWER(COALESCE(municipio, \'\')) LIKE $' + pIdx + ' OR LOWER(COALESCE(direccion, \'\')) LIKE $' + pIdx + ')';
    }

    query += ' ORDER BY nombre ASC';

    const result = await pool.query(query, params);
    res.json({
      success: true,
      count: result.rows.length,
      data: result.rows || []
    });
  } catch (error) {
    console.error('Error al listar sedes:', error.message);
    res.status(500).json({ success: false, data: [], error: error.message });
  }
});

// POST /api/sedes
router.post('/', async (req, res) => {
  try {
    const { nombre, municipio, direccion, activo = true } = req.body;

    if (!nombre || !nombre.trim()) {
      return res.status(400).json({
        success: false,
        message: 'El nombre de la sede es obligatorio.'
      });
    }

    const query = 'INSERT INTO sedes (nombre, municipio, direccion, activo) VALUES ($1, $2, $3, $4) ON CONFLICT (nombre) DO UPDATE SET activo = true, municipio = COALESCE(EXCLUDED.municipio, sedes.municipio), direccion = COALESCE(EXCLUDED.direccion, sedes.direccion) RETURNING *;';
    const values = [nombre.trim(), municipio ? municipio.trim() : null, direccion ? direccion.trim() : null, activo];

    const result = await pool.query(query, values);
    const nuevaSede = result.rows[0];

    res.status(201).json({
      success: true,
      message: 'Sede registrada exitosamente.',
      data: nuevaSede
    });
  } catch (error) {
    console.error('Error al crear sede:', error.message);
    res.status(500).json({ success: false, error: error.message });
  }
});

// PUT /api/sedes/:id
router.put('/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const { nombre, municipio, direccion, activo } = req.body;

    const query = `
      UPDATE sedes
      SET
        nombre = COALESCE($1, nombre),
        municipio = COALESCE($2, municipio),
        direccion = COALESCE($3, direccion),
        activo = COALESCE($4, activo)
      WHERE id::text = $5 OR nombre = $5
      RETURNING *;
    `;

    const values = [
      nombre !== undefined ? nombre.trim() : null,
      municipio !== undefined ? (municipio ? municipio.trim() : null) : null,
      direccion !== undefined ? (direccion ? direccion.trim() : null) : null,
      activo !== undefined ? (activo === true || activo === 'true') : null,
      id
    ];

    const result = await pool.query(query, values);

    if (result.rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: `Sede con ID/Nombre "${id}" no encontrada.`
      });
    }

    res.json({
      success: true,
      message: 'Sede actualizada exitosamente.',
      data: result.rows[0]
    });
  } catch (error) {
    console.error('Error al actualizar sede:', error.message);
    res.status(500).json({ success: false, error: error.message });
  }
});

export default router;
