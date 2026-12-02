import { pool } from '../db.js';

const ROLES_CONSULTA_Y_CREACION = ['administrador', 'supervisor', 'operador', 'coordinador', 'usuario'];
const ROLES_GESTION_COMPRAS = ['administrador', 'supervisor', 'coordinador', 'operador'];

const comprasSseClients = new Set();

export function emitComprasChange(action = 'updated', id = null) {
  if (comprasSseClients.size === 0) return;
  const payload = JSON.stringify({
    type: 'compras_change',
    action,
    id: id || null,
    timestamp: new Date().toISOString()
  });
  const chunk = `event: compras_change\ndata: ${payload}\n\n`;
  for (const clientRes of comprasSseClients) {
    try {
      clientRes.write(chunk);
    } catch {
      comprasSseClients.delete(clientRes);
    }
  }
}

/**
 * GET /api/solicitudes-compra/events
 * Stream Server-Sent Events (SSE) para sincronizar Gestión de Compras en tiempo real.
 */
export const streamSolicitudesCompraEvents = (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  if (typeof res.flushHeaders === 'function') {
    res.flushHeaders();
  }

  comprasSseClients.add(res);
  try {
    res.write(`: connected\n\nevent: connected\ndata: ${JSON.stringify({ ok: true, timestamp: new Date().toISOString() })}\n\n`);
  } catch {
    comprasSseClients.delete(res);
    return;
  }

  const heartbeat = setInterval(() => {
    try {
      res.write(`: heartbeat ${Date.now()}\n\n`);
    } catch {
      clearInterval(heartbeat);
      comprasSseClients.delete(res);
    }
  }, 25000);
  if (typeof heartbeat.unref === 'function') {
    heartbeat.unref();
  }

  const cleanup = () => {
    clearInterval(heartbeat);
    comprasSseClients.delete(res);
  };

  req.on('close', cleanup);
  res.on('close', cleanup);
};

let comprasSchemaReady = false;

/**
 * Garantiza de forma idempotente la existencia de la tabla solicitudes_compra y sus columnas.
 */
export async function ensureComprasSchema() {
  if (comprasSchemaReady || process.env.NODE_ENV === 'test') return;
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS solicitudes_compra (
        id BIGSERIAL PRIMARY KEY,
        usuario_id TEXT,
        usuario_nombre TEXT NOT NULL,
        sede TEXT DEFAULT 'Medellín',
        categoria_destino TEXT DEFAULT 'consumibles',
        nombre_producto TEXT NOT NULL,
        url_compra TEXT,
        cantidad INT DEFAULT 1,
        precio_estimado NUMERIC(14, 2) DEFAULT 0,
        fecha_requerida DATE,
        justificacion TEXT NOT NULL,
        prioridad TEXT DEFAULT 'Media',
        estado TEXT DEFAULT 'Pendiente',
        ingresado_inventario BOOLEAN DEFAULT FALSE,
        item_inventario_id TEXT,
        observaciones_admin TEXT,
        creado_en TIMESTAMPTZ DEFAULT NOW(),
        updated_at TIMESTAMPTZ DEFAULT NOW()
      );
      ALTER TABLE solicitudes_compra ADD COLUMN IF NOT EXISTS solicitante_nombre TEXT;
      ALTER TABLE solicitudes_compra ADD COLUMN IF NOT EXISTS solicitante_documento TEXT;
      ALTER TABLE solicitudes_compra ADD COLUMN IF NOT EXISTS solicitante_correo TEXT;
      ALTER TABLE solicitudes_compra ADD COLUMN IF NOT EXISTS solicitante_telefono TEXT;
      ALTER TABLE solicitudes_compra ADD COLUMN IF NOT EXISTS sede_destino TEXT;
      ALTER TABLE solicitudes_compra ADD COLUMN IF NOT EXISTS proyecto_steam TEXT;
      ALTER TABLE solicitudes_compra ADD COLUMN IF NOT EXISTS proyecto_steam_id TEXT;
      ALTER TABLE solicitudes_compra ADD COLUMN IF NOT EXISTS radicado TEXT;
      ALTER TABLE solicitudes_compra ADD COLUMN IF NOT EXISTS categoria TEXT;
      ALTER TABLE solicitudes_compra ADD COLUMN IF NOT EXISTS cantidad_solicitada INT DEFAULT 1;
      ALTER TABLE solicitudes_compra ADD COLUMN IF NOT EXISTS cantidad_aprobada INT;
      ALTER TABLE solicitudes_compra ADD COLUMN IF NOT EXISTS valor_estimado_compra NUMERIC(14, 2) DEFAULT 0;
      ALTER TABLE solicitudes_compra ADD COLUMN IF NOT EXISTS valor_final_compra NUMERIC(14, 2) DEFAULT 0;
      ALTER TABLE solicitudes_compra ADD COLUMN IF NOT EXISTS valor_total_compra NUMERIC(14, 2) DEFAULT 0;
      ALTER TABLE solicitudes_compra ADD COLUMN IF NOT EXISTS evaluado_por TEXT;
      ALTER TABLE solicitudes_compra ADD COLUMN IF NOT EXISTS evaluado_por_id TEXT;
      ALTER TABLE solicitudes_compra ADD COLUMN IF NOT EXISTS fecha_evaluacion TIMESTAMPTZ;
      ALTER TABLE solicitudes_compra ADD COLUMN IF NOT EXISTS observaciones_coordinador TEXT;
      ALTER TABLE solicitudes_compra ADD COLUMN IF NOT EXISTS proveedor TEXT;
      ALTER TABLE solicitudes_compra ADD COLUMN IF NOT EXISTS numero_factura_orden TEXT;
      ALTER TABLE solicitudes_compra ADD COLUMN IF NOT EXISTS fecha_compra DATE;
      ALTER TABLE solicitudes_compra ADD COLUMN IF NOT EXISTS observaciones_compra TEXT;
      ALTER TABLE solicitudes_compra ADD COLUMN IF NOT EXISTS items JSONB DEFAULT '[]'::jsonb;
      ALTER TABLE solicitudes_compra ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ DEFAULT NOW();
      ALTER TABLE solicitudes_compra ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT NOW();
    `);
    comprasSchemaReady = true;
  } catch (err) {
    console.warn('Aviso al verificar esquema de solicitudes_compra:', err.message);
  }
}

const normalizeRole = (raw) => String(raw || '').toLowerCase().trim();

const normalizeDate = (val) => (typeof val === 'string' && val.trim() === '' ? null : (val || null));

const normalizeCategoriaSlug = (raw) => {
  const catRaw = String(raw || 'consumibles').toLowerCase().trim();
  if (catRaw.includes('electron')) return { slug: 'electronica', nombre: 'Equipos de Electrónica' };
  if (catRaw.includes('pape')) return { slug: 'papeleria', nombre: 'Papelería' };
  return { slug: 'consumibles', nombre: 'Consumibles de Robótica' };
};

const extractTargetId = (rawId) => {
  const trimmed = String(rawId || '').trim();
  const uuidMatch = trimmed.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
  return uuidMatch ? uuidMatch[0] : trimmed;
};

/**
 * Resuelve el rol autoritativo del usuario autenticado consultando perfiles en producción.
 */
async function resolveCaller(req) {
  const user = req.user || {};
  let resolvedRole = normalizeRole(user.rol || user.role) || 'usuario';

  if (process.env.NODE_ENV !== 'test' && (user.id || user.email)) {
    try {
      const dbRes = await pool.query(
        'SELECT rol FROM perfiles WHERE id::text = $1 OR LOWER(email) = LOWER($2) LIMIT 1',
        [String(user.id || ''), String(user.email || '')]
      );
      if (dbRes.rows[0]?.rol) {
        resolvedRole = normalizeRole(dbRes.rows[0].rol);
      }
    } catch {
      // Conservar rol del token si perfiles no está disponible
    }
  }

  return {
    id: user.id || null,
    documento: user.documento || null,
    nombre: user.nombre || user.nombre_completo || '',
    email: user.email || '',
    rol: resolvedRole
  };
}

function matchesCallerSolicitud(sol, caller) {
  if (!sol || !caller) return false;
  const ids = [caller.id, caller.documento].filter(Boolean).map(String);
  if (sol.usuario_id && ids.includes(String(sol.usuario_id))) return true;
  if (sol.solicitante_documento && caller.documento && String(sol.solicitante_documento) === String(caller.documento)) {
    return true;
  }
  const solNom = String(sol.solicitante_nombre || sol.usuario_nombre || '').toLowerCase().trim();
  const calNom = String(caller.nombre || '').toLowerCase().trim();
  return Boolean(solNom && calNom && (solNom.includes(calNom) || calNom.includes(solNom)));
}

/**
 * Normaliza una fila de solicitudes_compra para el frontend SIGA-FMO.
 */
export function formatSolicitudCompraRow(sc) {
  if (!sc) return null;
  const { slug: catSlug, nombre: catNombre } = normalizeCategoriaSlug(sc.categoria_destino || sc.categoria);

  let itemsList = [];
  if (Array.isArray(sc.items) && sc.items.length > 0) {
    itemsList = sc.items;
  } else if (typeof sc.items === 'string') {
    try {
      const parsed = JSON.parse(sc.items);
      if (Array.isArray(parsed) && parsed.length > 0) itemsList = parsed;
    } catch {
      // Ignorar JSON inválido en items
    }
  }

  if (itemsList.length === 0) {
    itemsList = [{
      id: sc.id,
      solicitud_id: sc.id,
      tipo_item: 'compra',
      item_id: sc.item_inventario_id || null,
      nombre: sc.nombre_producto || sc.justificacion || 'Producto sugerido',
      nombre_item: sc.nombre_producto || sc.justificacion || 'Producto sugerido',
      nombre_sugerido: sc.nombre_producto || sc.justificacion || 'Producto sugerido',
      categoria_sugerida: catNombre,
      categoria_destino: catSlug,
      url_compra: sc.url_compra || '',
      precio_estimado_unitario: Number(sc.precio_estimado) || 0,
      precio_estimado: Number(sc.precio_estimado) || 0,
      cantidad_solicitada: Number(sc.cantidad_solicitada || sc.cantidad) || 1,
      cantidad_aprobada: sc.cantidad_aprobada !== null && sc.cantidad_aprobada !== undefined
        ? Number(sc.cantidad_aprobada)
        : (Number(sc.cantidad_solicitada || sc.cantidad) || 1),
      cantidad: Number(sc.cantidad_solicitada || sc.cantidad) || 1,
      ingresado_inventario: Boolean(sc.ingresado_inventario)
    }];
  } else {
    itemsList = itemsList.map((it, idx) => ({
      ...it,
      id: it.id || `${sc.id}-${idx}`,
      nombre: it.nombre || it.nombre_sugerido || it.nombre_producto || it.nombre_item || sc.nombre_producto || 'Producto sugerido',
      nombre_sugerido: it.nombre_sugerido || it.nombre || it.nombre_producto || sc.nombre_producto || 'Producto sugerido',
      cantidad_solicitada: Number(it.cantidad_solicitada || it.cantidad || sc.cantidad) || 1,
      cantidad_aprobada: it.cantidad_aprobada !== undefined
        ? Number(it.cantidad_aprobada)
        : (Number(it.cantidad_solicitada || it.cantidad || sc.cantidad) || 1),
      precio_estimado_unitario: Number(it.precio_estimado_unitario || it.precio_estimado || sc.precio_estimado) || 0,
      categoria_sugerida: it.categoria_sugerida || catNombre,
      categoria_destino: it.categoria_destino || catSlug,
      url_compra: it.url_compra || sc.url_compra || '',
      ingresado_inventario: Boolean(it.ingresado_inventario || sc.ingresado_inventario)
    }));
  }

  const creadoIso = sc.creado_en || sc.created_at || null;
  const fReq = sc.fecha_requerida || null;
  const proy = sc.proyecto_steam || sc.proyecto_steam_id || '';
  const nombreSol = sc.solicitante_nombre || sc.usuario_nombre || 'Docente FMO';
  const sedeSol = sc.sede_destino || sc.sede || 'Medellín';

  return {
    ...sc,
    radicado: sc.radicado || String(sc.id),
    usuario_nombre: nombreSol,
    solicitante_nombre: nombreSol,
    solicitante_documento: sc.solicitante_documento || '',
    solicitante_correo: sc.solicitante_correo || '',
    solicitante_telefono: sc.solicitante_telefono || '',
    sede: sedeSol,
    sede_destino: sedeSol,
    proyecto_steam: proy,
    proyecto_steam_id: sc.proyecto_steam_id || proy,
    tipo: 'SUGERENCIA_COMPRA',
    tipo_solicitud: 'SUGERENCIA_COMPRA',
    tipoSolicitud: 'SUGERENCIA_COMPRA',
    categoria_destino: catSlug,
    categoria_nombre: catNombre,
    fecha_requerida: fReq,
    fecha_devolucion_estimada: fReq,
    motivo: sc.justificacion || 'Sugerencia de compra',
    justificacion: sc.justificacion || 'Sugerencia de compra',
    estado: sc.estado || 'Pendiente',
    prioridad: sc.prioridad || 'Media',
    ingresado_inventario: Boolean(sc.ingresado_inventario),
    item_inventario_id: sc.item_inventario_id || null,
    observaciones_admin: sc.observaciones_admin || null,
    observaciones_coordinador: sc.observaciones_coordinador || null,
    evaluado_por: sc.evaluado_por || null,
    fecha_evaluacion: sc.fecha_evaluacion || null,
    proveedor: sc.proveedor || '',
    numero_factura_orden: sc.numero_factura_orden || '',
    fecha_compra: sc.fecha_compra || null,
    valor_final_compra: Number(sc.valor_final_compra || sc.valor_total_compra) || 0,
    valor_estimado_compra: Number(sc.valor_estimado_compra) || ((Number(sc.precio_estimado) || 0) * (Number(sc.cantidad) || 1)) || 0,
    observaciones_compra: sc.observaciones_compra || '',
    creado_en: creadoIso,
    created_at: creadoIso,
    fecha_radicado: creadoIso ? String(creadoIso).slice(0, 10) : '',
    is_solicitud_compra: true,
    items: itemsList,
    items_solicitud: itemsList
  };
}

/**
 * GET /api/solicitudes-compra
 */
export const listarSolicitudesCompra = async (req, res) => {
  try {
    const caller = await resolveCaller(req);
    if (!ROLES_CONSULTA_Y_CREACION.includes(caller.rol)) {
      return res.status(403).json({ success: false, error: 'Rol no autorizado para consultar compras' });
    }

    await ensureComprasSchema();
    const result = await pool.query(`
      SELECT *
      FROM solicitudes_compra
      ORDER BY COALESCE(creado_en, created_at, NOW()) DESC
    `);

    let rows = result.rows || [];
    if (caller.rol === 'usuario') {
      rows = rows.filter((s) => matchesCallerSolicitud(s, caller));
    }

    return res.status(200).json({
      success: true,
      data: rows.map(formatSolicitudCompraRow)
    });
  } catch (err) {
    console.error('Error al listar solicitudes_compra:', err.message);
    return res.status(500).json({
      success: false,
      error: err.message || 'Error al obtener solicitudes de compra'
    });
  }
};

/**
 * GET /api/solicitudes-compra/:id
 */
export const obtenerSolicitudCompraPorId = async (req, res) => {
  try {
    const caller = await resolveCaller(req);
    if (!ROLES_CONSULTA_Y_CREACION.includes(caller.rol)) {
      return res.status(403).json({ success: false, error: 'Rol no autorizado para consultar compras' });
    }

    await ensureComprasSchema();
    const targetId = extractTargetId(req.params.id);
    const result = await pool.query(
      'SELECT * FROM solicitudes_compra WHERE id::text = $1 LIMIT 1',
      [targetId]
    );

    if (!result.rows || result.rows.length === 0) {
      return res.status(404).json({
        success: false,
        error: `No se encontró la solicitud de compra con ID ${targetId}.`
      });
    }

    const row = result.rows[0];
    if (caller.rol === 'usuario' && !matchesCallerSolicitud(row, caller)) {
      return res.status(403).json({ success: false, error: 'No autorizado para ver esta solicitud de compra' });
    }

    return res.status(200).json({
      success: true,
      data: formatSolicitudCompraRow(row)
    });
  } catch (err) {
    console.error('Error al obtener solicitud de compra:', err.message);
    return res.status(500).json({
      success: false,
      error: err.message || 'Error al obtener solicitud de compra'
    });
  }
};

/**
 * POST /api/solicitudes-compra
 */
export const crearSolicitudesCompra = async (req, res) => {
  const caller = await resolveCaller(req);
  if (!ROLES_CONSULTA_Y_CREACION.includes(caller.rol)) {
    return res.status(403).json({ success: false, error: 'Rol no autorizado para crear sugerencias de compra' });
  }

  await ensureComprasSchema();
  const body = req.body || {};
  const listInput = Array.isArray(body)
    ? body
    : (Array.isArray(body.registros) ? body.registros : [body]);

  if (listInput.length === 0) {
    return res.status(400).json({ success: false, error: 'No se recibieron datos de sugerencia de compra.' });
  }

  const forcePending = caller.rol === 'usuario' || caller.rol === 'coordinador';
  const client = await pool.connect();

  try {
    await client.query('BEGIN');
    const inserted = [];

    for (const r of listInput) {
      const cant = parseInt(r.cantidad ?? r.cantidad_solicitada, 10) || 1;
      const precioEst = Number(r.precio_estimado) || 0;
      const valEst = Number(r.valor_estimado_compra) || precioEst * cant;
      const { slug: cat } = normalizeCategoriaSlug(r.categoria_destino || r.categoria || r.categoria_sugerida);

      const usuarioIdVal = forcePending
        ? String(caller.id || caller.documento || r.usuario_id || '').trim() || null
        : (r.usuario_id ? String(r.usuario_id).trim() : (caller.id ? String(caller.id) : null));
      const nombreSol = forcePending
        ? (caller.nombre || r.solicitante_nombre || r.usuario_nombre || 'Docente FMO')
        : (r.solicitante_nombre || r.usuario_nombre || caller.nombre || 'Docente FMO');
      const fechaReq = normalizeDate(r.fecha_requerida);
      const justif = String(r.justificacion || r.motivo || '').trim() || 'Sugerencia de compra institucional';
      const itemsArr = Array.isArray(r.items) ? r.items : (Array.isArray(r.items_solicitud) ? r.items_solicitud : []);

      const qRes = await client.query(
        `INSERT INTO solicitudes_compra (
          usuario_id, usuario_nombre, solicitante_nombre, solicitante_documento,
          solicitante_correo, solicitante_telefono, sede, sede_destino,
          proyecto_steam, proyecto_steam_id, categoria_destino, categoria,
          nombre_producto, url_compra, cantidad, cantidad_solicitada, cantidad_aprobada,
          precio_estimado, valor_estimado_compra, fecha_requerida, justificacion,
          prioridad, estado, ingresado_inventario, items, radicado
        )
        VALUES (
          $1, $2, $3, $4,
          $5, $6, $7, $8,
          $9, $10, $11, $12,
          $13, $14, $15, $16, $17,
          $18, $19, $20, $21,
          $22, $23, $24, $25::jsonb, $26
        )
        RETURNING *`,
        [
          usuarioIdVal,
          nombreSol,
          nombreSol,
          r.solicitante_documento ? String(r.solicitante_documento).trim() : (caller.documento || ''),
          r.solicitante_correo || r.email || caller.email || '',
          r.solicitante_telefono || r.telefono || '',
          r.sede || r.sede_destino || 'Medellín',
          r.sede_destino || r.sede || 'Medellín',
          r.proyecto_steam || r.proyecto_steam_id || 'Robótica',
          r.proyecto_steam_id || r.proyecto_steam || 'Robótica',
          cat,
          cat,
          r.nombre_producto || r.nombre || 'Producto sugerido',
          r.url_compra || '',
          cant,
          cant,
          r.cantidad_aprobada !== undefined ? (parseInt(r.cantidad_aprobada, 10) || cant) : cant,
          precioEst,
          valEst,
          fechaReq,
          justif,
          r.prioridad || 'Media',
          forcePending ? 'Pendiente' : (r.estado || 'Pendiente'),
          Boolean(r.ingresado_inventario),
          JSON.stringify(itemsArr),
          r.radicado || null
        ]
      );

      inserted.push(formatSolicitudCompraRow(qRes.rows[0]));
    }

    await client.query('COMMIT');
    emitComprasChange('created', inserted[0]?.id || null);
    return res.status(201).json({
      success: true,
      data: inserted,
      solicitud: inserted[0]
    });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('Error al crear solicitud de compra:', err.message);
    return res.status(500).json({
      success: false,
      error: err.message || 'Error al registrar sugerencia de compra'
    });
  } finally {
    client.release();
  }
};

/**
 * Helper compartido para actualización parcial, evaluación y registro de compra.
 */
async function aplicarActualizacionSolicitud(req, res, overrides = {}) {
  try {
    const caller = await resolveCaller(req);
    if (!ROLES_GESTION_COMPRAS.includes(caller.rol)) {
      return res.status(403).json({ success: false, error: 'Rol no autorizado para gestionar solicitudes de compra' });
    }

    await ensureComprasSchema();
    const targetId = extractTargetId(req.params.id);
    const body = { ...(req.body || {}), ...overrides };

    const updates = [];
    const values = [];
    let idx = 1;

    const pushField = (col, val, cast = '') => {
      updates.push(`${col} = $${idx++}${cast}`);
      values.push(val);
    };

    if (body.estado !== undefined) pushField('estado', body.estado);
    if (body.evaluado_por !== undefined) pushField('evaluado_por', body.evaluado_por);
    if (body.evaluado_por_id !== undefined) {
      pushField('evaluado_por_id', body.evaluado_por_id ? String(body.evaluado_por_id) : null);
    } else if (body.evaluado_por !== undefined && caller.id) {
      pushField('evaluado_por_id', String(caller.id));
    }
    if (body.fecha_evaluacion !== undefined) pushField('fecha_evaluacion', normalizeDate(body.fecha_evaluacion));
    if (body.observaciones_coordinador !== undefined) pushField('observaciones_coordinador', body.observaciones_coordinador);
    if (body.observaciones_admin !== undefined) pushField('observaciones_admin', body.observaciones_admin);
    if (body.valor_estimado_compra !== undefined) pushField('valor_estimado_compra', Number(body.valor_estimado_compra) || 0);
    if (body.cantidad_aprobada !== undefined) pushField('cantidad_aprobada', parseInt(body.cantidad_aprobada, 10) || 0);
    if (body.items !== undefined) pushField('items', JSON.stringify(Array.isArray(body.items) ? body.items : []), '::jsonb');
    if (body.proveedor !== undefined) pushField('proveedor', body.proveedor);
    if (body.valor_final_compra !== undefined) {
      const vf = Number(body.valor_final_compra) || 0;
      pushField('valor_final_compra', vf);
      if (body.valor_total_compra === undefined) pushField('valor_total_compra', vf);
    }
    if (body.valor_total_compra !== undefined) pushField('valor_total_compra', Number(body.valor_total_compra) || 0);
    if (body.numero_factura_orden !== undefined) pushField('numero_factura_orden', body.numero_factura_orden);
    if (body.fecha_compra !== undefined) pushField('fecha_compra', normalizeDate(body.fecha_compra));
    if (body.observaciones_compra !== undefined) pushField('observaciones_compra', body.observaciones_compra);
    if (body.ingresado_inventario !== undefined) pushField('ingresado_inventario', Boolean(body.ingresado_inventario));
    if (body.item_inventario_id !== undefined) pushField('item_inventario_id', body.item_inventario_id);
    if (body.radicado !== undefined) pushField('radicado', body.radicado);
    if (body.justificacion !== undefined) pushField('justificacion', body.justificacion);
    if (body.sede !== undefined) pushField('sede', body.sede);
    if (body.sede_destino !== undefined) pushField('sede_destino', body.sede_destino);
    if (body.fecha_requerida !== undefined) pushField('fecha_requerida', normalizeDate(body.fecha_requerida));

    if (updates.length === 0) {
      return res.status(400).json({ success: false, error: 'No se especificaron campos válidos para actualizar.' });
    }

    updates.push('updated_at = NOW()');
    values.push(targetId);

    const updRes = await pool.query(
      `UPDATE solicitudes_compra
       SET ${updates.join(', ')}
       WHERE id::text = $${idx}
       RETURNING *`,
      values
    );

    if (!updRes.rows || updRes.rows.length === 0) {
      return res.status(404).json({
        success: false,
        error: `No se encontró la solicitud de compra con ID ${targetId} en PostgreSQL.`
      });
    }

    const formattedRow = formatSolicitudCompraRow(updRes.rows[0]);
    emitComprasChange(overrides.estado ? String(overrides.estado).toLowerCase() : 'updated', formattedRow?.id || targetId);

    return res.status(200).json({
      success: true,
      data: formattedRow
    });
  } catch (err) {
    console.error('Error al actualizar solicitud de compra:', err.message);
    return res.status(500).json({
      success: false,
      error: err.message || 'Error al actualizar solicitud de compra'
    });
  }
}

/**
 * PATCH / PUT /api/solicitudes-compra/:id
 */
export const actualizarSolicitudCompra = (req, res) => aplicarActualizacionSolicitud(req, res);

/**
 * PATCH / PUT /api/solicitudes-compra/:id/evaluar
 */
export const evaluarSolicitudCompra = (req, res) => {
  const body = req.body || {};
  const overrides = {
    fecha_evaluacion: body.fecha_evaluacion !== undefined ? body.fecha_evaluacion : new Date().toISOString()
  };
  if (body.evaluado_por === undefined && req.user?.nombre) {
    overrides.evaluado_por = req.user.nombre;
  }
  return aplicarActualizacionSolicitud(req, res, overrides);
};

/**
 * PATCH / PUT /api/solicitudes-compra/:id/registrar-compra
 */
export const registrarCompraSolicitud = (req, res) => {
  const body = req.body || {};
  const overrides = {
    estado: body.estado !== undefined ? body.estado : 'Comprada'
  };
  return aplicarActualizacionSolicitud(req, res, overrides);
};

/**
 * POST /api/solicitudes-compra/:id/ingresar-inventario
 */
export const ingresarCompraInventario = async (req, res) => {
  const caller = await resolveCaller(req);
  if (!ROLES_GESTION_COMPRAS.includes(caller.rol)) {
    return res.status(403).json({ success: false, error: 'Rol no autorizado para ingresar compras a inventario' });
  }

  await ensureComprasSchema();
  const targetId = extractTargetId(req.params.id);
  const client = await pool.connect();

  try {
    await client.query('BEGIN');
    const {
      sku,
      nombre,
      tabla_destino = 'consumibles',
      cantidad = 1,
      sede = 'Medellín',
      stock_minimo = 5,
      ubicacion_estante = 'Recepción',
      item_inventario_id = null,
      categoria
    } = req.body || {};

    let itemInsertado = null;
    if (sku && nombre) {
      const cantNum = parseInt(cantidad, 10) || 1;
      const minNum = parseInt(stock_minimo, 10) || 5;

      if (tabla_destino === 'consumibles') {
        const insRes = await client.query(
          `INSERT INTO consumibles (
            id, material, categoria, disponible, minimo, ubicacion, ubicacion_estante,
            estado, condicion, observaciones, area, tipo_inventario
          )
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
          RETURNING *`,
          [
            sku,
            nombre,
            categoria || 'Robótica y Consumibles',
            cantNum,
            minNum,
            sede,
            ubicacion_estante || 'Recepción / Bodega',
            'Disponible',
            'Nuevo',
            `Ingreso desde Gestión de Compras (${targetId})`,
            'Tecnología y STEAM',
            'consumible'
          ]
        );
        itemInsertado = insRes.rows[0];
      } else if (tabla_destino === 'papeleria') {
        const insRes = await client.query(
          `INSERT INTO papeleria (
            id, material, descripcion, disponible, minimo, sede, ubicacion_estante,
            condicion, estado, observaciones, responsable
          )
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
          RETURNING *`,
          [
            sku,
            nombre,
            `Ingreso desde Gestión de Compras (${targetId})`,
            cantNum,
            minNum,
            sede,
            ubicacion_estante || 'Recepción / Bodega',
            'Nuevo',
            'Disponible',
            `Ingreso desde Gestión de Compras (${targetId})`,
            'Bodega Central'
          ]
        );
        itemInsertado = insRes.rows[0];
      }
    }

    const invIdFinal = sku || item_inventario_id || null;
    const updRes = await client.query(
      `UPDATE solicitudes_compra
       SET ingresado_inventario = true,
           item_inventario_id = COALESCE($1, item_inventario_id),
           updated_at = NOW()
       WHERE id::text = $2
       RETURNING *`,
      [invIdFinal, targetId]
    );

    if (!updRes.rows || updRes.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({
        success: false,
        error: `No se encontró la solicitud de compra con ID ${targetId}.`
      });
    }

    await client.query('COMMIT');
    const formattedRow = formatSolicitudCompraRow(updRes.rows[0]);
    emitComprasChange('ingresado_inventario', formattedRow?.id || targetId);
    return res.status(200).json({
      success: true,
      data: formattedRow,
      item: itemInsertado
    });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('Error al ingresar solicitud de compra a inventario:', err.message);
    return res.status(500).json({
      success: false,
      error: err.message || 'Error al ingresar compra al inventario'
    });
  } finally {
    client.release();
  }
};
