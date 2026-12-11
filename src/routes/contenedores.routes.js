/**
 * Catálogo de Contenedores de Estante (SIGA-FMO)
 * Rutas usadas por el gestor "Contenedores y Estantes" del frontend:
 *   GET    /api/contenedores
 *   POST   /api/contenedores
 *   POST   /api/contenedores/lote
 *   POST   /api/contenedores/normalizar-inventario
 *   PUT    /api/contenedores/:id
 *   DELETE /api/contenedores/:id
 * La sesión ya se exige de forma global; las escrituras requieren rol Administrador u Operador.
 */
import express from 'express';
import { pool } from '../db.js';
import { requireOperadorOAdmin } from '../middleware/roles.js';
import {
  MAX_LOTE_CONTENEDORES,
  needsUbicacionNormalization,
  normalizeUbicacionEstante,
  parseUbicacionEstante,
  sortContenedoresNatural,
} from '../utils/ubicacionEstante.js';

const router = express.Router();

const textoOpcional = (valor, max = 200) => {
  if (valor === undefined || valor === null) return null;
  const limpio = String(valor).trim();
  return limpio ? limpio.slice(0, max) : null;
};

const enteroOpcional = (valor) => {
  if (valor === undefined || valor === null || valor === '') return null;
  const n = parseInt(valor, 10);
  return Number.isInteger(n) && n > 0 ? n : null;
};

// Mismo armado que el frontend (contenedoresService.buildContenedorPayload)
const construirContenedor = (raw = {}) => {
  const codigo = normalizeUbicacionEstante(raw.codigo || raw.ubicacion_estante || '').slice(0, 120);
  const parsed = parseUbicacionEstante(codigo);
  return {
    codigo,
    estante: parsed?.estante || (raw.estante ? String(raw.estante).trim().toUpperCase().slice(0, 10) : null),
    fila: parsed?.fila ?? enteroOpcional(raw.fila),
    columna: parsed?.columna ?? enteroOpcional(raw.columna),
    caja: parsed?.caja ?? enteroOpcional(raw.caja),
    etiqueta: textoOpcional(raw.etiqueta),
    sede: textoOpcional(raw.sede, 100) || 'Medellín',
  };
};

const respuestaDuplicado = (res, codigo) =>
  res.status(409).json({
    success: false,
    code: 'DUPLICATE_CONTAINER',
    message: codigo
      ? `El contenedor "${codigo}" ya existe en el catálogo.`
      : 'Ya existe otro contenedor con ese código.',
  });

// GET /api/contenedores
router.get('/', async (req, res, next) => {
  try {
    const result = await pool.query('SELECT * FROM contenedores_estante');
    res.json({ success: true, data: [...result.rows].sort(sortContenedoresNatural) });
  } catch (err) {
    next(err);
  }
});

// POST /api/contenedores
router.post('/', requireOperadorOAdmin, async (req, res, next) => {
  try {
    const rec = construirContenedor(req.body || {});
    if (!rec.codigo) {
      return res.status(400).json({ success: false, message: 'El código del contenedor es obligatorio.' });
    }

    const existe = await pool.query(
      'SELECT id FROM contenedores_estante WHERE LOWER(codigo) = LOWER($1) LIMIT 1',
      [rec.codigo]
    );
    if (existe.rows.length > 0) return respuestaDuplicado(res, rec.codigo);

    const result = await pool.query(
      `INSERT INTO contenedores_estante (codigo, estante, fila, columna, caja, etiqueta, sede)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING *`,
      [rec.codigo, rec.estante, rec.fila, rec.columna, rec.caja, rec.etiqueta, rec.sede]
    );
    res.status(201).json({ success: true, data: result.rows[0] });
  } catch (err) {
    if (err.code === '23505') return respuestaDuplicado(res, req.body?.codigo);
    next(err);
  }
});

// POST /api/contenedores/lote  { contenedores: [...] }
router.post('/lote', requireOperadorOAdmin, async (req, res, next) => {
  const lista = Array.isArray(req.body?.contenedores) ? req.body.contenedores : [];
  if (lista.length === 0) {
    return res.status(400).json({ success: false, message: 'No hay contenedores para generar en lote.' });
  }
  if (lista.length > MAX_LOTE_CONTENEDORES) {
    return res.status(400).json({
      success: false,
      message: `Máximo ${MAX_LOTE_CONTENEDORES} contenedores por operación en lote.`,
    });
  }

  const unicos = new Map();
  for (const item of lista) {
    const rec = construirContenedor(item);
    if (rec.codigo && !unicos.has(rec.codigo.toLowerCase())) unicos.set(rec.codigo.toLowerCase(), rec);
  }
  const registros = [...unicos.values()];
  if (registros.length === 0) {
    return res.status(400).json({ success: false, message: 'Ningún contenedor del lote tiene un código válido.' });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const existentes = await client.query(
      'SELECT LOWER(codigo) AS clave FROM contenedores_estante WHERE LOWER(codigo) = ANY($1::text[])',
      [registros.map((r) => r.codigo.toLowerCase())]
    );
    const yaExisten = new Set(existentes.rows.map((r) => r.clave));

    const created = [];
    for (const rec of registros) {
      if (yaExisten.has(rec.codigo.toLowerCase())) continue;
      const ins = await client.query(
        `INSERT INTO contenedores_estante (codigo, estante, fila, columna, caja, etiqueta, sede)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (codigo) DO NOTHING
         RETURNING *`,
        [rec.codigo, rec.estante, rec.fila, rec.columna, rec.caja, rec.etiqueta, rec.sede]
      );
      if (ins.rows[0]) created.push(ins.rows[0]);
    }
    await client.query('COMMIT');

    created.sort(sortContenedoresNatural);
    res.status(201).json({
      success: true,
      createdCount: created.length,
      skippedCount: registros.length - created.length,
      created,
    });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    next(err);
  } finally {
    client.release();
  }
});

// POST /api/contenedores/normalizar-inventario
// Corrige espacios/mayúsculas en las ubicaciones del inventario (ej. "D3 - 4.3" → "D3-4.3")
const CAMPOS_UBICACION = [
  { tabla: 'consumibles', campo: 'ubicacion_estante' },
  { tabla: 'papeleria', campo: 'ubicacion_estante' },
  { tabla: 'activos', campo: 'ubicacion_estante' },
  { tabla: 'equipos_electronica', campo: 'ubicacion' },
  { tabla: 'mobiliario', campo: 'ubicacion_especifica' },
];

router.post('/normalizar-inventario', requireOperadorOAdmin, async (req, res, next) => {
  const client = await pool.connect();
  let updatedCount = 0;
  let failedCount = 0;
  try {
    await client.query('BEGIN');
    for (const { tabla, campo } of CAMPOS_UBICACION) {
      await client.query('SAVEPOINT normalizar_tabla');
      try {
        // tabla y campo vienen de la lista fija de arriba, nunca del cliente
        const filas = await client.query(
          `SELECT ctid::text AS fila_ref, ${campo} AS valor FROM ${tabla}
            WHERE ${campo} IS NOT NULL AND BTRIM(${campo}) <> ''`
        );
        for (const fila of filas.rows) {
          if (!needsUbicacionNormalization(fila.valor)) continue;
          const nuevo = normalizeUbicacionEstante(fila.valor);
          if (!nuevo || nuevo === fila.valor) continue;
          await client.query(`UPDATE ${tabla} SET ${campo} = $1 WHERE ctid = $2::tid`, [nuevo, fila.fila_ref]);
          updatedCount += 1;
        }
        await client.query('RELEASE SAVEPOINT normalizar_tabla');
      } catch (errTabla) {
        await client.query('ROLLBACK TO SAVEPOINT normalizar_tabla');
        console.warn(`Aviso normalizando ubicaciones en ${tabla}.${campo}:`, errTabla.message);
        failedCount += 1;
      }
    }
    await client.query('COMMIT');
    res.json({ success: true, updatedCount, failedCount });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    next(err);
  } finally {
    client.release();
  }
});

// PUT /api/contenedores/:id
router.put('/:id', requireOperadorOAdmin, async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({ success: false, message: 'Identificador del contenedor inválido.' });
    }

    const body = req.body || {};
    const sets = [];
    const valores = [];
    const agregar = (columna, valor) => {
      valores.push(valor);
      sets.push(`${columna} = $${valores.length}`);
    };

    if (body.codigo !== undefined) {
      const codigo = normalizeUbicacionEstante(body.codigo).slice(0, 120);
      if (!codigo) {
        return res.status(400).json({ success: false, message: 'El código del contenedor no puede estar vacío.' });
      }
      const otro = await pool.query(
        'SELECT id FROM contenedores_estante WHERE LOWER(codigo) = LOWER($1) AND id <> $2 LIMIT 1',
        [codigo, id]
      );
      if (otro.rows.length > 0) return respuestaDuplicado(res, null);

      const parsed = parseUbicacionEstante(codigo);
      agregar('codigo', codigo);
      agregar('estante', parsed?.estante ?? null);
      agregar('fila', parsed?.fila ?? null);
      agregar('columna', parsed?.columna ?? null);
      agregar('caja', parsed?.caja ?? null);
    }
    if (body.etiqueta !== undefined) agregar('etiqueta', textoOpcional(body.etiqueta));
    if (body.sede !== undefined) agregar('sede', textoOpcional(body.sede, 100) || 'Medellín');

    if (sets.length === 0) {
      return res.status(400).json({ success: false, message: 'No hay cambios para guardar.' });
    }

    valores.push(id);
    const result = await pool.query(
      `UPDATE contenedores_estante SET ${sets.join(', ')}, updated_at = NOW()
        WHERE id = $${valores.length}
        RETURNING *`,
      valores
    );
    if (result.rows.length === 0) {
      return res.status(404).json({ success: false, message: 'Contenedor no encontrado.' });
    }
    res.json({ success: true, data: result.rows[0] });
  } catch (err) {
    if (err.code === '23505') return respuestaDuplicado(res, null);
    next(err);
  }
});

// DELETE /api/contenedores/:id
router.delete('/:id', requireOperadorOAdmin, async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({ success: false, message: 'Identificador del contenedor inválido.' });
    }
    const result = await pool.query('DELETE FROM contenedores_estante WHERE id = $1 RETURNING id', [id]);
    if (result.rows.length === 0) {
      return res.status(404).json({ success: false, message: 'Contenedor no encontrado.', deletedCount: 0 });
    }
    res.json({ success: true, deletedCount: result.rows.length, id });
  } catch (err) {
    next(err);
  }
});

export default router;
