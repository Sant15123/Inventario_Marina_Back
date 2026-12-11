import { Router } from 'express';
import { pool } from '../db.js';
import { registrarMovimiento, obtenerHistorial } from '../services/historial.service.js';
import {
  datosResponsableEliminacion,
  motivoEliminacion,
  registrarEliminacion,
  responderErrorEliminacion,
} from '../services/eliminacion.service.js';
import { autorMovimiento, claveUsuario, datoFirmaHistorial } from '../services/contextoHistorial.js';
import { verificarDatoServidor } from '../middleware/verifyToken.js';
import {
  limpiarImagenDeItem,
  limpiarImagenReemplazada,
  normalizarImagenUrl,
} from '../services/inventarioImagenes.service.js';
import bcrypt from 'bcrypt';
import { supabase, supabaseAdmin } from '../config/supabase.js';
import { verifyToken, getVerifiedUser } from '../middleware/verifyToken.js';
import { requireAdminOnly, requireOperadorOAdmin } from '../middleware/roles.js';
import { loginLimiter } from '../middleware/rateLimiter.js';
import * as authController from '../controllers/authController.js';
import { getDashboardKPIs } from '../controllers/dashboardController.js';
import { actualizarPrestamo } from '../controllers/prestamosController.js';

const router = Router();

// ==========================================
// -1. DASHBOARD KPIS
// ==========================================
router.get('/dashboard/kpis', getDashboardKPIs);
router.get('/dashboard', getDashboardKPIs);

// ==========================================
// 0. HISTORIAL DE MOVIMIENTOS Y AUDITORÍA
// ==========================================

// Helper para extraer datos del usuario autenticado.
// Seguridad: identidad y rol salen SOLO de un token firmado por este servidor (getVerifiedUser).
// Los filtros ?usuario_id= / ?documento= / ?responsable= solo los puede usar un Administrador o Supervisor
// para consultar a otra persona; un usuario normal siempre queda limitado a sus propios datos.
export function parseAuthUser(req) {
  const user = getVerifiedUser(req);
  const rol = (user?.rol || '').toLowerCase().trim();
  const puedeConsultarOtros = rol === 'administrador' || rol === 'supervisor';

  const desdeQuery = (...valores) =>
    puedeConsultarOtros ? (valores.find((v) => v !== undefined && v !== null && String(v).trim() !== '') || '') : '';

  const usuario_id = String(desdeQuery(req.query.usuario_id) || user?.id || '').trim();
  const documento = String(desdeQuery(req.query.documento) || user?.documento || '').trim();
  const responsable = String(
    desdeQuery(req.query.responsable, req.query.nombre) || user?.nombre || user?.nombre_completo || ''
  ).trim();

  return {
    id: usuario_id || null,
    documento: documento || null,
    responsable: responsable || null,
    rol: rol || null,
    rawUser: user
  };
}

// GET /api/historial - Lista historial universal de movimientos (con soporte de auditoría global o personal por rol)
router.get('/historial', async (req, res) => {
  try {
    const { tipo, search, placa_o_id, sede, limit = 200, offset = 0, personal } = req.query;
    const authUser = parseAuthUser(req);

    // El historial (global o personal) solo se entrega a usuarios con sesión válida
    if (!authUser.rawUser) {
      return res.status(401).json({
        success: false,
        data: [],
        error: 'Acceso no autorizado: inicia sesión para consultar el historial.'
      });
    }

    // Verificación de rol:
    // - Si el rol es administrador o supervisor (sin forzar personal=true y sin filtros específicos individuales), devolver listado completo (auditoría global).
    // - Si el rol es usuario o operador consultando su perfil (o se envía ?usuario_id=... / ?documento=... / ?personal=true), restringir al histórico individual.
    const esAdminOSupervisor = authUser.rol === 'administrador' || authUser.rol === 'supervisor';
    const tieneIdentificadorIndividual = !!(authUser.id || authUser.documento);
    const forzarPersonal = personal === 'true' || personal === true;
    const esPersonal = forzarPersonal || (authUser.rol === 'usuario') || (!esAdminOSupervisor && tieneIdentificadorIndividual);

    let responsableFinal = authUser.responsable;
    let documentoFinal = authUser.documento;
    let usuarioIdFinal = authUser.id;

    // Si es personal y tenemos documento o id pero falta nombre, buscar en perfiles para mayor precisión
    if (esPersonal && (documentoFinal || usuarioIdFinal) && !responsableFinal) {
      try {
        const queryUser = documentoFinal
          ? 'SELECT nombre_completo, documento, id FROM perfiles WHERE LOWER(documento) = LOWER($1)'
          : 'SELECT nombre_completo, documento, id FROM perfiles WHERE id = $1';
        const uRes = await pool.query(queryUser, [documentoFinal || usuarioIdFinal]);
        if (uRes.rows.length > 0) {
          responsableFinal = uRes.rows[0].nombre_completo;
          documentoFinal = uRes.rows[0].documento;
          usuarioIdFinal = uRes.rows[0].id;
        }
      } catch {
        // Continuar con los datos disponibles
      }
    }

    const movimientos = await obtenerHistorial({
      tipo,
      search,
      placa_o_id,
      sede,
      limit,
      offset,
      usuario_id: usuarioIdFinal,
      documento: documentoFinal,
      responsable: responsableFinal,
      esPersonal,
      rol: authUser.rol
    });

    res.json({
      success: true,
      count: movimientos.length,
      data: movimientos,
      modo: esPersonal ? 'personal' : 'global'
    });
  } catch (error) {
    console.error('Error al consultar historial de movimientos:', error.message);
    res.status(500).json({
      success: false,
      data: [],
      error: 'Error interno al consultar historial: ' + error.message
    });
  }
});

// GET /api/historial/personal - Endpoint dedicado exclusivamente al historial personal del usuario
// PATCH /api/historial/:id - Completar el detalle legible de un movimiento recién registrado
// por el backend (lo usa el frontend en lugar de escribir un segundo registro duplicado).
// Requiere el permiso firmado que el servidor entregó en `historial_registrado`.
router.patch('/historial/:id', async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    const exp = parseInt(req.body?.exp, 10);
    const firma = String(req.body?.firma || '');
    const ahora = Math.floor(Date.now() / 1000);

    if (!Number.isInteger(id) || !Number.isInteger(exp) || !firma) {
      return res.status(400).json({ success: false, message: 'Solicitud incompleta para actualizar el movimiento.' });
    }
    if (exp < ahora || !claveUsuario(req.user) || !verificarDatoServidor(datoFirmaHistorial(id, req.user, exp), firma)) {
      return res.status(403).json({ success: false, message: 'No tienes permiso para modificar este movimiento del historial.' });
    }

    const detalles = typeof req.body?.detalles === 'string' ? req.body.detalles.trim().slice(0, 1000) : '';
    const tipo = typeof req.body?.tipo === 'string' ? req.body.tipo.trim().slice(0, 50) : '';
    const cantidadNum = parseInt(req.body?.cantidad, 10);
    const cantidad = Number.isInteger(cantidadNum) && cantidadNum > 0 ? cantidadNum : null;

    const result = await pool.query(
      `UPDATE historial_movimientos
          SET detalles = COALESCE(NULLIF($1, ''), detalles),
              tipo = COALESCE(NULLIF($2, ''), tipo),
              cantidad = COALESCE($3, cantidad)
        WHERE id = $4
        RETURNING *`,
      [detalles, tipo, cantidad, id]
    );

    if (result.rowCount === 0) {
      return res.status(404).json({ success: false, message: 'Movimiento no encontrado.' });
    }
    return res.json({ success: true, data: result.rows[0] });
  } catch (error) {
    console.error('Error al completar movimiento del historial:', error.message);
    return res.status(500).json({ success: false, error: error.message });
  }
});

router.get('/historial/personal', async (req, res) => {
  try {
    const { tipo, search, placa_o_id, sede, limit = 200, offset = 0 } = req.query;
    const authUser = parseAuthUser(req);

    if (!authUser.id && !authUser.documento && !authUser.responsable) {
      return res.status(400).json({
        success: false,
        message: 'Se requiere identificación de usuario (token JWT, usuario_id o documento) para consultar el historial personal.'
      });
    }

    let responsableFinal = authUser.responsable;
    let documentoFinal = authUser.documento;
    let usuarioIdFinal = authUser.id;

    if ((documentoFinal || usuarioIdFinal) && !responsableFinal) {
      try {
        const queryUser = documentoFinal
          ? 'SELECT nombre_completo, documento, id FROM perfiles WHERE LOWER(documento) = LOWER($1)'
          : 'SELECT nombre_completo, documento, id FROM perfiles WHERE id = $1';
        const uRes = await pool.query(queryUser, [documentoFinal || usuarioIdFinal]);
        if (uRes.rows.length > 0) {
          responsableFinal = uRes.rows[0].nombre_completo;
          documentoFinal = uRes.rows[0].documento;
          usuarioIdFinal = uRes.rows[0].id;
        }
      } catch {
        // Continuar
      }
    }

    const movimientos = await obtenerHistorial({
      tipo,
      search,
      placa_o_id,
      sede,
      limit,
      offset,
      usuario_id: usuarioIdFinal,
      documento: documentoFinal,
      responsable: responsableFinal,
      esPersonal: true,
      rol: authUser.rol || 'usuario'
    });

    res.json({
      success: true,
      count: movimientos.length,
      data: movimientos,
      modo: 'personal'
    });
  } catch (error) {
    console.error('Error al consultar historial personal:', error.message);
    res.status(500).json({
      success: false,
      data: [],
      error: 'Error interno al consultar historial personal: ' + error.message
    });
  }
});

// ==========================================
// 0.1 PROYECTOS STEAM
// ==========================================

// GET /api/proyectos - Listar proyectos STEAM (activos por defecto o filtrados)
router.get('/proyectos', async (req, res) => {
  try {
    const { activo, sede_municipio, sede, search } = req.query;
    let query = 'SELECT * FROM proyectos_steam WHERE 1=1';
    const params = [];

    // Por defecto lista activos, a menos que se especifique 'todos' o 'false'
    if (activo !== undefined && activo !== 'todos') {
      const isActivo = activo === 'true' || activo === true;
      params.push(isActivo);
      query += ` AND activo = $${params.length}`;
    } else if (activo === undefined) {
      params.push(true);
      query += ` AND activo = $${params.length}`;
    }

    const sedeParam = sede_municipio || sede;
    if (sedeParam) {
      params.push(`%${sedeParam.trim().toLowerCase()}%`);
      query += ` AND LOWER(sede_municipio) LIKE $${params.length}`;
    }

    if (search) {
      params.push(`%${search.trim().toLowerCase()}%`);
      const pIdx = params.length;
      query += ` AND (LOWER(nombre) LIKE $${pIdx} OR LOWER(COALESCE(descripcion, '')) LIKE $${pIdx} OR LOWER(COALESCE(sede_municipio, '')) LIKE $${pIdx})`;
    }

    query += ' ORDER BY nombre ASC';

    const result = await pool.query(query, params);
    res.json({
      success: true,
      count: result.rows.length,
      data: result.rows || []
    });
  } catch (error) {
    console.error('Error al listar proyectos STEAM:', error.message);
    res.status(500).json({ success: false, data: [], error: error.message });
  }
});

// POST /api/proyectos - Crear nuevo proyecto STEAM
router.post('/proyectos', async (req, res) => {
  try {
    const { nombre, sede_municipio, descripcion, activo = true, programa = 'Robótica' } = req.body;

    if (!nombre || !nombre.trim()) {
      return res.status(400).json({
        success: false,
        message: 'El nombre del proyecto STEAM es obligatorio.'
      });
    }

    const query = `
      INSERT INTO proyectos_steam (nombre, sede_municipio, descripcion, activo, programa)
      VALUES ($1, $2, $3, $4, $5)
      RETURNING *;
    `;

    const result = await pool.query(query, [
      nombre.trim(),
      sede_municipio ? sede_municipio.trim() : null,
      descripcion ? descripcion.trim() : null,
      activo !== undefined ? (activo === true || activo === 'true') : true,
      programa ? String(programa).trim() : 'Robótica'
    ]);

    const nuevoProyecto = result.rows[0];

    try {
      await registrarMovimiento(pool, {
        tipo: 'Ingreso',
        elemento_nombre: `Proyecto: ${nuevoProyecto.nombre}`,
        placa_o_id: nuevoProyecto.id,
        cantidad: 1,
        ...autorMovimiento(req, 'Coordinación STEAM'),
        sede: nuevoProyecto.sede_municipio || 'Medellín',
        detalles: `Creación de proyecto STEAM: ${nuevoProyecto.nombre}`
      });
    } catch (errHist) {
      console.warn('Aviso no crítico al registrar auditoría de proyecto:', errHist.message);
    }

    res.status(201).json({
      success: true,
      message: 'Proyecto STEAM creado exitosamente.',
      data: nuevoProyecto
    });
  } catch (error) {
    console.error('Error al crear proyecto STEAM:', error.message);
    res.status(500).json({ success: false, error: error.message });
  }
});

// PUT /api/proyectos/:id - Editar proyecto STEAM o cambiar estado (activo/inactivo)
router.put('/proyectos/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const { nombre, sede_municipio, descripcion, activo, programa } = req.body;

    const query = `
      UPDATE proyectos_steam
      SET
        nombre = COALESCE($1, nombre),
        sede_municipio = COALESCE($2, sede_municipio),
        descripcion = COALESCE($3, descripcion),
        activo = COALESCE($4, activo),
        programa = COALESCE($5, programa)
      WHERE id = $6
      RETURNING *;
    `;

    const values = [
      nombre !== undefined ? nombre.trim() : null,
      sede_municipio !== undefined ? sede_municipio.trim() : null,
      descripcion !== undefined ? descripcion.trim() : null,
      activo !== undefined ? (activo === true || activo === 'true') : null,
      programa !== undefined ? String(programa).trim() : null,
      id
    ];

    const result = await pool.query(query, values);

    if (result.rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: `Proyecto STEAM con ID "${id}" no encontrado.`
      });
    }

    const proyectoActualizado = result.rows[0];

    try {
      await registrarMovimiento(pool, {
        tipo: 'Actualización',
        elemento_nombre: `Proyecto: ${proyectoActualizado.nombre}`,
        placa_o_id: proyectoActualizado.id,
        cantidad: 1,
        ...autorMovimiento(req, 'Coordinación STEAM'),
        sede: proyectoActualizado.sede_municipio || 'Medellín',
        detalles: `Actualización de proyecto STEAM (Estado activo: ${proyectoActualizado.activo})`
      });
    } catch (errHist) {
      console.warn('Aviso no crítico al registrar auditoría de proyecto:', errHist.message);
    }

    res.json({
      success: true,
      message: 'Proyecto STEAM actualizado exitosamente.',
      data: proyectoActualizado
    });
  } catch (error) {
    console.error('Error al actualizar proyecto STEAM:', error.message);
    res.status(500).json({ success: false, error: error.message });
  }
});

// ==========================================
// 1. ACTIVOS
// ==========================================

// GET /api/activos - Lista todos los activos
router.get('/activos', async (req, res, next) => {
  try {
    const result = await pool.query('SELECT * FROM activos ORDER BY placa ASC');
    res.json({ success: true, data: result.rows || [] });
  } catch (error) {
    console.error('Error al obtener activos de DB:', error.message);
    res.status(500).json({ success: false, data: [], error: error.message });
  }
});

// Helper de Búsqueda Multimódulo en Cascada para Códigos QR
const buscarElementoMultimodulo = async (paramId) => {
  const cleanId = String(paramId || '').trim();
  if (!cleanId) return null;

  const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(cleanId);
  const isNumeric = /^\d+$/.test(cleanId);

  // Paso 1: Activos tecnológicos (TECNOLOGIA)
  let actQuery;
  let actParams;
  if (isNumeric) {
    actQuery = 'SELECT * FROM activos WHERE id = $1 OR LOWER(placa) = LOWER($2) LIMIT 1';
    actParams = [parseInt(cleanId, 10), cleanId];
  } else {
    actQuery = 'SELECT * FROM activos WHERE LOWER(placa) = LOWER($1) LIMIT 1';
    actParams = [cleanId];
  }
  const actRes = await pool.query(actQuery, actParams);
  if (actRes.rows && actRes.rows.length > 0) {
    return { tipo: 'TECNOLOGIA', item: actRes.rows[0] };
  }

  // Paso 2: Mobiliario y Enseres (MOBILIARIO)
  let mobQuery;
  let mobParams;
  if (isUuid) {
    mobQuery = 'SELECT * FROM mobiliario WHERE id = $1::uuid OR LOWER(placa) = LOWER($2) LIMIT 1';
    mobParams = [cleanId, cleanId];
  } else {
    mobQuery = 'SELECT * FROM mobiliario WHERE LOWER(placa) = LOWER($1) LIMIT 1';
    mobParams = [cleanId];
  }
  const mobRes = await pool.query(mobQuery, mobParams);
  if (mobRes.rows && mobRes.rows.length > 0) {
    return { tipo: 'MOBILIARIO', item: mobRes.rows[0] };
  }

  // Paso 3: Papelería y Guías STEAM (PAPELERIA)
  const papRes = await pool.query(
    'SELECT * FROM papeleria WHERE LOWER(id) = LOWER($1) OR id ILIKE $2 LIMIT 1',
    [cleanId, `%${cleanId}%`]
  );
  if (papRes.rows && papRes.rows.length > 0) {
    return { tipo: 'PAPELERIA', item: papRes.rows[0] };
  }

  // Paso 4: Consumibles y Robótica STEAM (ROBOTICA)
  const conRes = await pool.query(
    'SELECT * FROM consumibles WHERE LOWER(id) = LOWER($1) LIMIT 1',
    [cleanId]
  );
  if (conRes.rows && conRes.rows.length > 0) {
    return { tipo: 'ROBOTICA', item: conRes.rows[0] };
  }

  // Paso 5: Equipos de Electrónica (ELECTRONICA)
  try {
    const eleRes = await pool.query(
      isUuid
        ? 'SELECT * FROM equipos_electronica WHERE id = $1::uuid OR LOWER(placa) = LOWER($2) LIMIT 1'
        : 'SELECT * FROM equipos_electronica WHERE LOWER(placa) = LOWER($1) LIMIT 1',
      isUuid ? [cleanId, cleanId] : [cleanId]
    );
    if (eleRes.rows && eleRes.rows.length > 0) {
      return { tipo: 'ELECTRONICA', item: eleRes.rows[0] };
    }
  } catch (eleErr) {
    console.warn('Aviso: búsqueda en equipos_electronica no disponible:', eleErr.message);
  }

  return null;
};

// Campos que se pueden mostrar a cualquier persona que escanee el código QR.
// Se excluyen observaciones, claves, documentos, correos, teléfonos, valores y datos internos.
const CAMPOS_PUBLICOS_QR = [
  'id', 'placa', 'codigo', 'nombre', 'material', 'categoria', 'subcategoria', 'tipo', 'tipo_equipo',
  'marca', 'modelo', 'serial', 'estado', 'condicion', 'sede', 'ubicacion', 'ubicacion_fisica',
  'cantidad', 'disponible', 'unidad', 'unidad_medida', 'descripcion', 'caracteristicas',
  'programa', 'programa_fmo', 'proyecto', 'area_asignada', 'imagen', 'imagen_url', 'foto', 'foto_url',
  'custodio', 'responsable', 'fecha_adquisicion', 'created_at', 'updated_at'
];

const sanitizarItemPublico = (item = {}) => {
  const limpio = {};
  for (const campo of CAMPOS_PUBLICOS_QR) {
    if (item[campo] !== undefined) limpio[campo] = item[campo];
  }
  return limpio;
};

// GET /api/activos/publico/:id - Consulta Pública Multimódulo para Códigos QR
router.get('/activos/publico/:id', async (req, res, next) => {
  try {
    const { id } = req.params;
    const resultado = await buscarElementoMultimodulo(id);

    if (!resultado) {
      return res.status(404).json({
        success: false,
        message: 'Elemento no encontrado en el inventario institucional'
      });
    }

    const item = sanitizarItemPublico(resultado.item);

    // Préstamo vigente (solo datos básicos: a cargo de quién está y hasta cuándo)
    const placaRef = resultado.item.placa || resultado.item.id;
    if (placaRef) {
      try {
        const prestRes = await pool.query(
          `SELECT solicitante, sede, fecha_salida, fecha_devolucion_esperada, estado
           FROM prestamos
           WHERE LOWER(placa_activo) = LOWER($1)
             AND fecha_devolucion_real IS NULL
             AND LOWER(COALESCE(estado, 'activo')) NOT IN ('devuelto', 'finalizado', 'cancelado', 'rechazado')
           ORDER BY fecha_salida DESC NULLS LAST
           LIMIT 1`,
          [String(placaRef)]
        );
        if (prestRes.rows.length > 0) {
          const p = prestRes.rows[0];
          item.prestamo_activo = {
            responsable: p.solicitante,
            sede: p.sede,
            fecha_salida: p.fecha_salida,
            fecha_devolucion_esperada: p.fecha_devolucion_esperada,
            estado: p.estado,
          };
        }
      } catch (prestErr) {
        console.warn('Aviso: no se pudo consultar el préstamo vigente para la ficha pública:', prestErr.message);
      }
    }

    return res.status(200).json({
      success: true,
      tipo: resultado.tipo,
      item
    });
  } catch (error) {
    console.error('Error en consulta pública multimódulo:', error.message);
    return res.status(500).json({
      success: false,
      error: error.message
    });
  }
});

// GET /api/activos/:placa - Detalle de un activo (con fallback multimódulo para compatibilidad QR)
router.get('/activos/:placa', async (req, res, next) => {
  try {
    const { placa } = req.params;
    const resultado = await buscarElementoMultimodulo(placa);

    if (!resultado) {
      return res.status(404).json({
        success: false,
        message: 'Elemento no encontrado en el inventario institucional'
      });
    }

    // Respuesta estandarizada con tipo e item, compatible también con data para clientes anteriores
    return res.status(200).json({
      success: true,
      tipo: resultado.tipo,
      item: resultado.item,
      data: {
        ...resultado.item,
        tipo: resultado.tipo,
        __tipo: resultado.tipo.toLowerCase()
      }
    });
  } catch (error) {
    console.error('Error al obtener activo por placa/id:', error.message);
    return res.status(500).json({ success: false, error: error.message });
  }
});

// POST /api/activos - Crear un nuevo activo (Catálogo maestro: requiere Administrador)
router.post('/activos', requireAdminOnly, async (req, res, next) => {
  try {
    const {
      placa,
      nombre,
      marca,
      modelo,
      serial,
      sede = 'Medellín',
      estado = 'Disponible',
      custodio = null,
      fecha_devolucion = null,
      ubicacion_estante = null,
      tipo_inventario = 'tecnologia',
      categoria = 'Portátiles',
      condicion = 'Nuevo',
      area = 'Tecnología',
      ubicacion = 'Oficina Medellín',
      cantidad = 1,
      descripcion = null,
      caracteristica_1 = null,
      caracteristica_2 = null,
      caracteristica_3 = null,
      responsable = null,
      proveedor = null,
      valor_compra = null,
      valor_total = null,
      fecha_compra = null,
      fecha_vencimiento_garantia = null,
      claves_otros = null,
      observaciones = null,
      custodio_documento = null,
      usuario_id = null,
      imagen_url = null
    } = req.body;

    if (!placa || !nombre) {
      return res.status(400).json({ success: false, message: 'La placa y el nombre son obligatorios.' });
    }

    // Normalizar tipo_inventario según categoría si no se especifica explícitamente
    let finalTipoInventario = (tipo_inventario || 'tecnologia').toLowerCase();
    const catLower = (categoria || '').toLowerCase();
    if (catLower.includes('papeler') || catLower.includes('oficina')) {
      finalTipoInventario = 'papeleria';
    } else if (catLower.includes('mobil') || catLower.includes('mueble') || catLower.includes('silla') || catLower.includes('mesa') || catLower.includes('estante')) {
      finalTipoInventario = 'mobiliario';
    } else if (catLower.includes('robotic') || catLower.includes('sensor')) {
      finalTipoInventario = 'robotica';
    }

    const result = await pool.query(
      `INSERT INTO activos (
        placa, nombre, marca, modelo, serial, sede, estado, custodio, fecha_devolucion,
        ubicacion_estante, tipo_inventario, categoria, condicion, area, ubicacion, cantidad,
        descripcion, caracteristica_1, caracteristica_2, caracteristica_3, responsable,
        proveedor, valor_compra, valor_total, fecha_compra, fecha_vencimiento_garantia,
        claves_otros, observaciones, custodio_documento, usuario_id, imagen_url
       )
       VALUES (
        $1, $2, $3, $4, $5, $6, $7, $8, $9,
        $10, $11, $12, $13, $14, $15, $16,
        $17, $18, $19, $20, $21,
        $22, $23, $24, $25, $26,
        $27, $28, $29, $30, $31
       )
       RETURNING *`,
      [
        placa.trim(),
        nombre.trim(),
        marca || null,
        modelo || null,
        serial ? serial.trim() : null,
        sede,
        estado,
        custodio || responsable || null,
        fecha_devolucion,
        ubicacion_estante || null,
        finalTipoInventario,
        categoria || 'Portátiles',
        condicion || 'Nuevo',
        area || 'Tecnología',
        ubicacion || 'Oficina Medellín',
        parseInt(cantidad, 10) || 1,
        descripcion || null,
        caracteristica_1 || null,
        caracteristica_2 || null,
        caracteristica_3 || null,
        responsable || custodio || null,
        proveedor || null,
        valor_compra || null,
        valor_total || null,
        fecha_compra || null,
        fecha_vencimiento_garantia || null,
        claves_otros || null,
        observaciones || null,
        custodio_documento || null,
        usuario_id || null,
        normalizarImagenUrl(imagen_url) || null
      ]
    );

    const nuevoActivo = result.rows[0];

    try {
      await registrarMovimiento(pool, {
        tipo: 'Ingreso',
        elemento_nombre: nuevoActivo.nombre,
        placa_o_id: nuevoActivo.placa,
        cantidad: nuevoActivo.cantidad || 1,
        ...autorMovimiento(req),
        sede: nuevoActivo.sede || 'Medellín',
        detalles: nuevoActivo.observaciones || 'Alta de nuevo activo tecnológico en inventario'
      });
    } catch (errHist) {
      console.warn('Aviso: no se pudo registrar auditoría de ingreso:', errHist.message);
    }

    res.status(201).json({ success: true, message: 'Activo creado exitosamente', data: nuevoActivo });
  } catch (error) {
    console.error('Error al crear activo:', error.message);
    if (error.code === '23505') {
      const constraint = (error.constraint || '').toLowerCase();
      const detail = (error.detail || '').toLowerCase();
      if (constraint.includes('placa') || detail.includes('placa')) {
        return res.status(409).json({ success: false, message: 'Ya existe un activo registrado con esta placa/código.' });
      }
      if (constraint.includes('serial') || detail.includes('serial')) {
        return res.status(409).json({ success: false, message: 'Ya existe un equipo registrado con este número de serial.' });
      }
      return res.status(409).json({ success: false, message: 'Ya existe un registro con estos datos únicos (placa o serial).' });
    }
    res.status(500).json({ success: false, error: error.message });
  }
});

// PUT/PATCH /api/activos/:id - Actualizar datos completos del activo / equipo
const handleUpdateActivo = async (req, res, next) => {
  try {
    const paramId = (req.params.id || req.params.placa || '').trim();

    // 1. Desestructuración completa del cuerpo de la petición (req.body)
    const {
      nombre,
      equipo,
      categoria,
      condicion,
      area,
      ubicacion,
      sede,
      cantidad,
      descripcion,
      marca,
      modelo,
      serial,
      caracteristica_1,
      caracteristica_2,
      caracteristica_3,
      responsable,
      custodio,
      estado,
      fecha_devolucion,
      proveedor,
      valor_compra,
      valor_total,
      fecha_compra,
      fecha_vencimiento_garantia,
      claves_otros,
      observaciones,
      ubicacion_estante,
      tipo_inventario,
      custodio_documento,
      usuario_id,
      imagen_url
    } = req.body;

    const nombreFinal = nombre !== undefined ? nombre : (equipo !== undefined ? equipo : undefined);
    const ubicacionFinal = ubicacion !== undefined ? ubicacion : (sede !== undefined ? sede : undefined);
    const responsableFinal = responsable !== undefined ? responsable : (custodio !== undefined ? custodio : undefined);

    const isNumericId = /^\d+$/.test(paramId);

    const updates = [];
    const values = [];
    let pIdx = 1;

    const addField = (col, val) => {
      updates.push(`${col} = $${pIdx++}`);
      values.push(val);
    };

    if (nombreFinal !== undefined) addField('nombre', nombreFinal ? nombreFinal.trim() : null);
    if (categoria !== undefined) addField('categoria', categoria ? categoria.trim() : null);
    if (condicion !== undefined) addField('condicion', condicion ? condicion.trim() : null);
    if (area !== undefined) addField('area', area ? area.trim() : null);
    if (ubicacionFinal !== undefined) addField('ubicacion', ubicacionFinal ? ubicacionFinal.trim() : null);
    if (cantidad !== undefined && cantidad !== '') addField('cantidad', parseInt(cantidad, 10) || 1);
    if (descripcion !== undefined) addField('descripcion', descripcion ? descripcion.trim() : null);
    if (marca !== undefined) addField('marca', marca ? marca.trim() : null);
    if (modelo !== undefined) addField('modelo', modelo ? modelo.trim() : null);
    if (serial !== undefined) addField('serial', serial ? serial.trim() : null);
    if (caracteristica_1 !== undefined) addField('caracteristica_1', caracteristica_1 ? caracteristica_1.trim() : null);
    if (caracteristica_2 !== undefined) addField('caracteristica_2', caracteristica_2 ? caracteristica_2.trim() : null);
    if (caracteristica_3 !== undefined) addField('caracteristica_3', caracteristica_3 ? caracteristica_3.trim() : null);
    if (responsableFinal !== undefined) addField('responsable', responsableFinal ? responsableFinal.trim() : null);
    if (proveedor !== undefined) addField('proveedor', proveedor ? proveedor.trim() : null);
    if (valor_compra !== undefined) addField('valor_compra', valor_compra !== '' && valor_compra !== null ? valor_compra : null);
    if (valor_total !== undefined) addField('valor_total', valor_total !== '' && valor_total !== null ? valor_total : null);
    if (fecha_compra !== undefined) addField('fecha_compra', fecha_compra || null);
    if (fecha_vencimiento_garantia !== undefined) addField('fecha_vencimiento_garantia', fecha_vencimiento_garantia || null);
    if (claves_otros !== undefined) addField('claves_otros', claves_otros ? claves_otros.trim() : null);
    if (observaciones !== undefined) addField('observaciones', observaciones ? observaciones.trim() : null);
    if (estado !== undefined) addField('estado', estado ? estado.trim() : null);
    if (custodio !== undefined) addField('custodio', custodio ? custodio.trim() : null);
    if (fecha_devolucion !== undefined) addField('fecha_devolucion', fecha_devolucion || null);
    if (sede !== undefined) addField('sede', sede ? sede.trim() : null);
    if (ubicacion_estante !== undefined) addField('ubicacion_estante', ubicacion_estante ? ubicacion_estante.trim() : null);
    if (tipo_inventario !== undefined) addField('tipo_inventario', tipo_inventario ? tipo_inventario.trim() : null);
    if (custodio_documento !== undefined) addField('custodio_documento', custodio_documento ? custodio_documento.trim() : null);
    if (usuario_id !== undefined) addField('usuario_id', usuario_id || null);

    const imagenNueva = normalizarImagenUrl(imagen_url);
    let imagenAnterior = null;
    if (imagenNueva !== undefined) {
      const prevImg = await pool.query(
        isNumericId
          ? 'SELECT imagen_url FROM activos WHERE id = $1 OR LOWER(placa) = LOWER($2) LIMIT 1'
          : 'SELECT imagen_url FROM activos WHERE LOWER(placa) = LOWER($1) LIMIT 1',
        isNumericId ? [parseInt(paramId, 10), paramId] : [paramId]
      );
      imagenAnterior = prevImg.rows[0]?.imagen_url || null;
      addField('imagen_url', imagenNueva);
    }

    if (updates.length === 0) {
      const currentRes = await pool.query(
        isNumericId 
          ? 'SELECT * FROM activos WHERE id = $1 OR LOWER(placa) = LOWER($2)' 
          : 'SELECT * FROM activos WHERE LOWER(placa) = LOWER($1)',
        isNumericId ? [parseInt(paramId, 10), paramId] : [paramId]
      );
      if (currentRes.rows.length === 0) {
        return res.status(404).json({ success: false, message: `Activo con identificador "${paramId}" no encontrado.` });
      }
      return res.json({ success: true, data: currentRes.rows[0], message: 'Sin cambios requeridos' });
    }

    let whereClause;
    if (isNumericId) {
      whereClause = `(id = $${pIdx} OR LOWER(placa) = LOWER($${pIdx + 1}))`;
      values.push(parseInt(paramId, 10), paramId);
    } else {
      whereClause = `LOWER(placa) = LOWER($${pIdx})`;
      values.push(paramId);
    }

    const updateQuery = `
      UPDATE activos SET
        ${updates.join(', ')}
      WHERE ${whereClause}
      RETURNING *;
    `;

    const result = await pool.query(updateQuery, values);

    if (!result.rows || result.rows.length === 0) {
      return res.status(404).json({ success: false, message: `Activo con identificador "${paramId}" no encontrado.` });
    }

    const activoActualizado = result.rows[0];

    if (imagenNueva !== undefined) {
      limpiarImagenReemplazada(imagenAnterior, activoActualizado.imagen_url);
    }

    try {
      const esBaja = (activoActualizado.estado || '').toLowerCase().includes('baja');
      await registrarMovimiento(pool, {
        tipo: esBaja ? 'Baja' : 'Actualización',
        elemento_nombre: activoActualizado.nombre,
        placa_o_id: activoActualizado.placa,
        cantidad: activoActualizado.cantidad || 1,
        ...autorMovimiento(req),
        sede: activoActualizado.sede || 'Medellín',
        detalles: req.body?.motivo || (esBaja ? 'Activo dado de baja' : 'Actualización técnica de ficha/ubicación')
      });
    } catch (errHist) {
      console.warn('Aviso: no se pudo registrar auditoría de activo:', errHist.message);
    }

    // 3. Respuesta JSON del endpoint
    res.json({
      success: true,
      data: activoActualizado,
      message: 'Equipo actualizado con éxito'
    });
  } catch (error) {
    console.error('Error al actualizar activo:', error.message);
    if (error.code === '23505') {
      const constraint = (error.constraint || '').toLowerCase();
      const detail = (error.detail || '').toLowerCase();
      if (constraint.includes('placa') || detail.includes('placa')) {
        return res.status(409).json({ success: false, message: 'Ya existe un activo registrado con esta placa/código.' });
      }
      if (constraint.includes('serial') || detail.includes('serial')) {
        return res.status(409).json({ success: false, message: 'Ya existe un equipo registrado con este número de serial.' });
      }
      return res.status(409).json({ success: false, message: 'Ya existe un registro con estos datos únicos (placa o serial).' });
    }
    res.status(500).json({ success: false, error: error.message });
  }
};

router.put('/activos/:id', requireAdminOnly, handleUpdateActivo);
router.patch('/activos/:id', requireAdminOnly, handleUpdateActivo);
router.put('/activos/:placa', requireAdminOnly, handleUpdateActivo);
router.patch('/activos/:placa', requireAdminOnly, handleUpdateActivo);

// DELETE /api/activos/:id & /api/activos/:placa - Eliminación PERMANENTE de activo tecnológico
// Borra la fila de la tabla activos y deja constancia en historial_movimientos.
// Se bloquea si el equipo está en campo o tiene un préstamo sin devolver.
const handleDeleteActivo = async (req, res) => {
  const paramId = String(req.params.id || req.params.placa || '').trim();
  if (!paramId) {
    return res.status(400).json({ success: false, message: 'Identificador del activo requerido.' });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const findRes = await client.query(
      'SELECT * FROM activos WHERE id::text = $1 OR LOWER(placa) = LOWER($1) LIMIT 1 FOR UPDATE',
      [paramId]
    );
    if (findRes.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ success: false, message: `Activo con identificador "${paramId}" no encontrado.` });
    }
    const activo = findRes.rows[0];

    // Salvaguarda: no borrar equipos que están en manos de alguien
    const prestamoActivo = await client.query(
      `SELECT id, solicitante FROM prestamos
       WHERE LOWER(placa_activo) = LOWER($1)
         AND fecha_devolucion_real IS NULL
         AND LOWER(COALESCE(estado, 'activo')) NOT IN ('devuelto', 'finalizado', 'cancelado', 'rechazado')
       LIMIT 1`,
      [activo.placa]
    );
    const enCampo = String(activo.estado || '').trim().toLowerCase() === 'en campo';
    if (prestamoActivo.rows.length > 0 || enCampo) {
      await client.query('ROLLBACK');
      const quien = prestamoActivo.rows[0]?.solicitante || activo.custodio;
      return res.status(409).json({
        success: false,
        code: 'PRESTAMO_ACTIVO',
        message: `No se puede eliminar el activo ${activo.placa} porque está en campo${quien ? ` (custodio: ${quien})` : ''}. Registra primero la devolución y luego elimínalo.`,
      });
    }

    const deleted = await client.query('DELETE FROM activos WHERE id = $1 RETURNING *', [activo.id]);

    await registrarEliminacion(client, {
      elemento_nombre: activo.nombre,
      placa_o_id: activo.placa,
      cantidad: activo.cantidad || 1,
      sede: activo.sede || 'Medellín',
      detalles: `Eliminación permanente de activo tecnológico (${activo.placa}). ${motivoEliminacion(req)}`,
      ...datosResponsableEliminacion(req),
    });

    await client.query('COMMIT');
    limpiarImagenDeItem(activo);
    return res.json({
      success: true,
      deletedCount: deleted.rows.length,
      message: `Activo ${activo.placa} eliminado permanentemente`,
      data: deleted.rows[0],
    });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    return responderErrorEliminacion(res, error, 'activo');
  } finally {
    client.release();
  }
};

router.delete('/activos/:id', verifyToken, requireAdminOnly, handleDeleteActivo);

// ==========================================
// 2. CONSUMIBLES
// ==========================================

// GET /api/consumibles - Lista de consumibles / materiales
router.get('/consumibles', async (req, res, next) => {
  try {
    const { tipo, tipo_inventario, categoria, search } = req.query;
    const requestedTipo = (tipo || tipo_inventario || '').toString().trim().toUpperCase();

    let query = 'SELECT * FROM consumibles WHERE 1=1';
    const params = [];

    if (requestedTipo === 'ROBOTICA') {
      // Excluir explícitamente cualquier ítem cuyo tipo_inventario o categoría sea de papelería / oficina
      query += ` AND LOWER(COALESCE(tipo_inventario, 'robotica')) = 'robotica'
                 AND LOWER(COALESCE(categoria, '')) NOT LIKE '%papeler%'
                 AND LOWER(COALESCE(categoria, '')) NOT LIKE '%oficina%'`;
    } else if (requestedTipo === 'PAPELERIA') {
      // Retornar únicamente los insumos destinados a papelería y formación STEAM
      query += ` AND (LOWER(COALESCE(tipo_inventario, '')) = 'papeleria'
                 OR LOWER(COALESCE(categoria, '')) LIKE '%papeler%'
                 OR LOWER(COALESCE(categoria, '')) LIKE '%oficina%')`;
    } else if (requestedTipo) {
      params.push(requestedTipo.toLowerCase());
      query += ` AND LOWER(COALESCE(tipo_inventario, '')) = $${params.length}`;
    }

    if (categoria && categoria !== 'todas' && categoria !== 'TODAS') {
      params.push(`%${categoria.trim().toLowerCase()}%`);
      query += ` AND LOWER(COALESCE(categoria, '')) LIKE $${params.length}`;
    }

    if (search && search.trim()) {
      params.push(`%${search.trim().toLowerCase()}%`);
      const pIdx = params.length;
      query += ` AND (LOWER(id) LIKE $${pIdx} OR LOWER(material) LIKE $${pIdx} OR LOWER(COALESCE(descripcion, '')) LIKE $${pIdx})`;
    }

    query += ' ORDER BY material ASC';

    const result = await pool.query(query, params);
    res.json({ success: true, count: result.rows.length, data: result.rows || [] });
  } catch (error) {
    console.error('Error al obtener consumibles de DB:', error.message);
    res.status(500).json({ success: false, data: [], error: error.message });
  }
});

// POST /api/consumibles - Registrar nuevo consumible / material (Catálogo maestro: requiere Administrador)
router.post('/consumibles', requireAdminOnly, async (req, res, next) => {
  try {
    const {
      id,
      material,
      categoria,
      disponible,
      minimo,
      ubicacion,
      descripcion,
      caracteristicas,
      estado,
      condicion,
      observaciones,
      valor_compra,
      fecha_compra,
      fecha_vencimiento_garantia,
      ubicacion_estante,
      tipo_inventario,
      tipo,
      modulo,
      imagen_url
    } = req.body;

    // Validación básica de requeridos
    if (!id || !material) {
      return res.status(400).json({
        success: false,
        message: 'El código (id) y el nombre del material son obligatorios'
      });
    }

    // Normalizar tipo_inventario según campo explícito (tipo_inventario, tipo, modulo) o según categoría
    const rawTipo = (tipo_inventario || tipo || modulo || '').toString().trim().toLowerCase();
    const catLower = (categoria || '').toString().trim().toLowerCase();
    let finalTipoInventario = rawTipo || 'robotica';

    if (catLower.includes('papeler') || catLower.includes('oficina') || rawTipo === 'papeleria') {
      finalTipoInventario = 'papeleria';
    } else if (catLower.includes('mobil') || catLower.includes('mueble') || catLower.includes('silla') || catLower.includes('mesa') || catLower.includes('estante') || rawTipo === 'mobiliario') {
      finalTipoInventario = 'mobiliario';
    } else if (catLower.includes('tecnolog') || catLower.includes('laptop') || catLower.includes('pc') || catLower.includes('tablet') || rawTipo === 'tecnologia') {
      finalTipoInventario = 'tecnologia';
    } else if (!rawTipo) {
      finalTipoInventario = 'robotica';
    }

    const query = `
      INSERT INTO consumibles (
        id, material, categoria, disponible, minimo, ubicacion,
        descripcion, caracteristicas, estado, condicion, observaciones,
        valor_compra, fecha_compra, fecha_vencimiento_garantia, ubicacion_estante, tipo_inventario, imagen_url
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)
      RETURNING *;
    `;

    const values = [
      id,
      material,
      categoria || 'Robótica',
      parseInt(disponible) || 0,
      parseInt(minimo) || 5,
      ubicacion || 'Oficina FMO',
      descripcion || null,
      caracteristicas || null,
      estado || 'Bueno',
      condicion || 'Nuevo',
      observaciones || null,
      valor_compra || null,
      fecha_compra || null,
      fecha_vencimiento_garantia || null,
      ubicacion_estante || null,
      finalTipoInventario,
      normalizarImagenUrl(imagen_url) || null
    ];

    const result = await pool.query(query, values);
    const nuevoConsumible = result.rows[0];

    try {
      await registrarMovimiento(pool, {
        tipo: 'Ingreso',
        elemento_nombre: nuevoConsumible.material,
        placa_o_id: nuevoConsumible.id,
        cantidad: nuevoConsumible.disponible || 0,
        ...autorMovimiento(req),
        sede: nuevoConsumible.ubicacion || 'Medellín',
        detalles: nuevoConsumible.observaciones || 'Ingreso inicial de consumible en bodega'
      });
    } catch (errHist) {
      console.warn('Aviso: no se pudo registrar auditoría de ingreso consumible:', errHist.message);
    }

    res.status(201).json({
      success: true,
      data: nuevoConsumible,
      message: 'Consumible registrado con éxito'
    });
  } catch (error) {
    console.error('Error al registrar consumible:', error.message);
    res.status(500).json({ success: false, error: error.message });
  }
});

// PUT /api/consumibles/:id - Actualizar datos del consumible (Catálogo maestro: requiere Administrador)
router.put('/consumibles/:id', requireAdminOnly, async (req, res) => {
  try {
    const { id } = req.params;
    const {
      nuevo_id,
      id: bodyId,
      placa,
      codigo,
      material,
      categoria,
      disponible,
      minimo,
      ubicacion,
      descripcion,
      caracteristicas,
      estado,
      condicion,
      observaciones,
      valor_compra,
      fecha_compra,
      fecha_vencimiento_garantia,
      ubicacion_estante,
      tipo_inventario,
      tipo,
      modulo,
      imagen_url
    } = req.body;

    const targetId = (nuevo_id || bodyId || placa || codigo || '').trim();
    const finalId = targetId || id;
    const imagenNueva = normalizarImagenUrl(imagen_url);

    // Normalizar tipo_inventario si viene categoria o tipo/modulo
    let finalTipoInventario = tipo_inventario || tipo || modulo;
    if (!finalTipoInventario && categoria) {
      const catLower = categoria.toString().trim().toLowerCase();
      if (catLower.includes('papeler') || catLower.includes('oficina')) {
        finalTipoInventario = 'papeleria';
      } else if (catLower.includes('mobil') || catLower.includes('mueble') || catLower.includes('silla') || catLower.includes('mesa') || catLower.includes('estante')) {
        finalTipoInventario = 'mobiliario';
      } else if (catLower.includes('tecnolog') || catLower.includes('laptop') || catLower.includes('pc') || catLower.includes('tablet')) {
        finalTipoInventario = 'tecnologia';
      } else {
        finalTipoInventario = 'robotica';
      }
    }

    // Si cambió la placa / código / id, verificar que no colisione con otro consumible existente
    if (targetId && targetId.toLowerCase() !== id.toLowerCase()) {
      const checkDup = await pool.query('SELECT id FROM consumibles WHERE LOWER(id) = LOWER($1)', [targetId]);
      if (checkDup.rows.length > 0) {
        return res.status(400).json({ success: false, message: `La placa o código "${targetId}" ya existe en consumibles.` });
      }
    }

    const query = `
      UPDATE consumibles
      SET 
        id = COALESCE($1, id),
        material = COALESCE($2, material),
        categoria = COALESCE($3, categoria),
        disponible = COALESCE($4, disponible),
        minimo = COALESCE($5, minimo),
        ubicacion = COALESCE($6, ubicacion),
        descripcion = $7,
        caracteristicas = $8,
        estado = COALESCE($9, estado),
        condicion = COALESCE($10, condicion),
        observaciones = $11,
        valor_compra = $12,
        fecha_compra = $13,
        fecha_vencimiento_garantia = $14,
        ubicacion_estante = COALESCE($15, ubicacion_estante),
        tipo_inventario = COALESCE($16, tipo_inventario),
        imagen_url = CASE WHEN $18::boolean THEN $19 ELSE imagen_url END
      WHERE LOWER(id) = LOWER($17)
      RETURNING *;
    `;

    const values = [
      finalId,
      material,
      categoria,
      disponible !== undefined ? parseInt(disponible) : undefined,
      minimo !== undefined ? parseInt(minimo) : undefined,
      ubicacion,
      descripcion || null,
      caracteristicas || null,
      estado || 'Bueno',
      condicion || 'Nuevo',
      observaciones || null,
      valor_compra || null,
      fecha_compra || null,
      fecha_vencimiento_garantia || null,
      ubicacion_estante !== undefined ? ubicacion_estante : null,
      finalTipoInventario !== undefined ? finalTipoInventario : null,
      id,
      imagenNueva !== undefined,
      imagenNueva ?? null
    ];

    let imagenAnterior = null;
    if (imagenNueva !== undefined) {
      const prevImg = await pool.query('SELECT imagen_url FROM consumibles WHERE LOWER(id) = LOWER($1) LIMIT 1', [id]);
      imagenAnterior = prevImg.rows[0]?.imagen_url || null;
    }

    const result = await pool.query(query, values);

    if (result.rowCount === 0) {
      return res.status(404).json({ success: false, message: 'Consumible no encontrado' });
    }

    if (imagenNueva !== undefined) {
      limpiarImagenReemplazada(imagenAnterior, result.rows[0].imagen_url);
    }

    // Si se modificó la placa / id, sincronizar tablas auxiliares (entregas y préstamos)
    if (targetId && targetId.toLowerCase() !== id.toLowerCase()) {
      try {
        await pool.query('UPDATE entregas_consumibles SET material_id = $1 WHERE LOWER(material_id) = LOWER($2)', [targetId, id]);
        await pool.query('UPDATE prestamos SET placa_activo = $1 WHERE LOWER(placa_activo) = LOWER($2)', [targetId, id]);
      } catch (errSync) {
        console.warn('Advertencia no crítica al sincronizar tablas auxiliares:', errSync.message);
      }
    }

    const consumibleActualizado = result.rows[0];

    try {
      const esBaja = (consumibleActualizado.estado || '').toLowerCase().includes('baja');
      await registrarMovimiento(pool, {
        tipo: esBaja ? 'Baja' : 'Actualización',
        elemento_nombre: consumibleActualizado.material,
        placa_o_id: consumibleActualizado.id,
        cantidad: consumibleActualizado.disponible || 1,
        ...autorMovimiento(req),
        sede: consumibleActualizado.ubicacion || 'Medellín',
        detalles: req.body?.motivo || (esBaja ? 'Consumible dado de baja' : 'Actualización de especificaciones de consumible')
      });
    } catch (errHist) {
      console.warn('Aviso: no se pudo registrar auditoría de actualización consumible:', errHist.message);
    }

    res.json({
      success: true,
      data: consumibleActualizado,
      message: 'Consumible actualizado con éxito'
    });
  } catch (error) {
    console.error('Error al actualizar consumible:', error.message);
    res.status(500).json({ success: false, error: error.message });
  }
});

// DELETE /api/consumibles/:id - Eliminación PERMANENTE de consumible (Catálogo maestro: requiere Administrador)
router.delete('/consumibles/:id', verifyToken, requireAdminOnly, async (req, res) => {
  const id = String(req.params.id || '').trim();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const deleted = await client.query('DELETE FROM consumibles WHERE LOWER(id) = LOWER($1) RETURNING *', [id]);
    if (deleted.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ success: false, message: `Consumible con ID "${id}" no encontrado.` });
    }
    const cons = deleted.rows[0];

    await registrarEliminacion(client, {
      elemento_nombre: cons.material || cons.id,
      placa_o_id: cons.id,
      cantidad: Math.max(1, Number(cons.disponible) || 1),
      sede: cons.ubicacion || 'Medellín',
      detalles: `Eliminación permanente de consumible (${cons.id}) — Unidades registradas: ${Number(cons.disponible) || 0}. ${motivoEliminacion(req)}`,
      ...datosResponsableEliminacion(req),
    });

    await client.query('COMMIT');
    limpiarImagenDeItem(cons);
    return res.json({
      success: true,
      deletedCount: deleted.rows.length,
      message: `Consumible ${cons.id} eliminado permanentemente`,
      data: cons,
    });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    return responderErrorEliminacion(res, error, 'consumible');
  } finally {
    client.release();
  }
});

// ==========================================
// 2.1 ENTREGAS / SALIDAS DE CONSUMIBLES Y REMISIONES
// ==========================================

// Función auxiliar para validar y resolver custodio/usuario con integridad relacional
const resolverUsuarioCustodio = async (clientOrPool, { usuario_id, custodio_documento, solicitante_documento, documento, solicitante, responsable }) => {
  const targetId = (usuario_id || '').toString().trim();
  const targetDoc = (custodio_documento || solicitante_documento || documento || '').toString().trim();
  const targetNombre = (solicitante || responsable || '').toString().trim();

  // 1. Si se proporciona usuario_id
  if (targetId) {
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(targetId);
    if (isUuid) {
      const resUser = await clientOrPool.query(
        'SELECT id, documento, nombre_completo, email, rol, sede, activo FROM perfiles WHERE id = $1',
        [targetId]
      );
      if (resUser.rows.length > 0) {
        return resUser.rows[0];
      }
    } else {
      const resUser = await clientOrPool.query(
        'SELECT id, documento, nombre_completo, email, rol, sede, activo FROM perfiles WHERE LOWER(documento) = LOWER($1)',
        [targetId]
      );
      if (resUser.rows.length > 0) {
        return resUser.rows[0];
      }
    }
  }

  // 2. Si se proporciona documento
  if (targetDoc) {
    const resUser = await clientOrPool.query(
      'SELECT id, documento, nombre_completo, email, rol, sede, activo FROM perfiles WHERE LOWER(documento) = LOWER($1)',
      [targetDoc]
    );
    if (resUser.rows.length > 0) {
      return resUser.rows[0];
    }
  }

  // 3. Si se proporciona nombre, intentar asociar por nombre exacto o parcial
  if (targetNombre) {
    const resUser = await clientOrPool.query(
      "SELECT id, documento, nombre_completo, email, rol, sede, activo FROM perfiles WHERE LOWER(nombre_completo) = LOWER($1) OR LOWER(nombre_completo) ILIKE '%' || LOWER($1) || '%' LIMIT 1",
      [targetNombre]
    );
    if (resUser.rows.length > 0) {
      return resUser.rows[0];
    }
  }

  return null;
};

// GET /api/consumibles/remisiones - Listar actas/remisiones de entregas con datos del usuario custodio
router.get('/consumibles/remisiones', async (req, res) => {
  try {
    const query = `
      SELECT 
        r.*,
        u.documento as usuario_documento,
        u.nombre_completo as usuario_nombre,
        u.email as usuario_email,
        u.rol as usuario_rol
      FROM remisiones_consumibles r
      LEFT JOIN perfiles u ON r.usuario_id = u.id OR (r.usuario_id IS NULL AND LOWER(r.custodio_documento) = LOWER(u.documento))
      ORDER BY r.created_at DESC
    `;
    const result = await pool.query(query);
    res.json({ success: true, data: result.rows || [] });
  } catch (error) {
    console.error('Error al listar remisiones de consumibles:', error.message);
    res.status(500).json({ success: false, data: [], error: error.message });
  }
});

// POST /api/consumibles/remisiones - Registrar remisión agrupada con validación estricta de custodio (Operativo: Operador o Admin)
router.post('/consumibles/remisiones', requireOperadorOAdmin, async (req, res) => {
  const client = await pool.connect();
  try {
    const {
      remision_id,
      codigo_acta,
      responsable_recibe,
      responsable,
      person,
      custodio_documento,
      documento,
      usuario_id,
      sede = 'Medellín',
      proyecto = '',
      motivo = '',
      items = [],
      total_items,
      total_unidades,
      fecha_entrega
    } = req.body;

    const finalResponsable = (responsable_recibe || responsable || person || '').trim();

    if (!finalResponsable && !usuario_id && !custodio_documento && !documento) {
      return res.status(400).json({
        success: false,
        message: 'Se requiere especificar el custodio/responsable (nombre, documento o usuario_id).'
      });
    }

    await client.query('BEGIN');

    // Validar usuario custodio en tabla perfiles
    const usuarioValido = await resolverUsuarioCustodio(client, {
      usuario_id,
      custodio_documento: custodio_documento || documento,
      responsable: finalResponsable
    });

    const finalUsuarioId = usuarioValido ? usuarioValido.id : null;
    const finalCustodioDoc = usuarioValido ? usuarioValido.documento : (custodio_documento || documento || null);
    const finalNombreCustodio = usuarioValido ? usuarioValido.nombre_completo : finalResponsable;
    const finalSede = sede || (usuarioValido ? usuarioValido.sede : 'Medellín');

    const finalRemisionId = (remision_id || codigo_acta || `REM-${Date.now()}`).trim();
    const finalCodigoActa = (codigo_acta || finalRemisionId).trim();
    const rawItems = Array.isArray(items) ? items : [];

    // Validar y descontar stock para cada ítem en la remisión
    for (const item of rawItems) {
      const matId = (item.material_id || item.id || '').trim();
      const cant = Math.max(1, parseInt(item.cantidad, 10) || 1);

      if (matId) {
        const consRes = await client.query(
          'SELECT * FROM consumibles WHERE LOWER(id) = LOWER($1) FOR UPDATE',
          [matId]
        );
        if (consRes.rows.length > 0) {
          const cons = consRes.rows[0];
          if (parseInt(cons.disponible, 10) < cant) {
            await client.query('ROLLBACK');
            return res.status(400).json({
              success: false,
              message: `Stock insuficiente para ${cons.material}. Solicitado: ${cant}, disponible: ${cons.disponible}`
            });
          }
          await client.query(
            'UPDATE consumibles SET disponible = disponible - $1 WHERE id = $2',
            [cant, cons.id]
          );

          // Registrar en entregas_consumibles
          await client.query(`
            INSERT INTO entregas_consumibles (
              material_id, material_nombre, cantidad, responsable, sede,
              proyecto_motivo, tipo, remision_id, custodio_documento, responsable_documento, usuario_id, created_at
            ) VALUES ($1, $2, $3, $4, $5, $6, 'Consumido', $7, $8, $8, $9, NOW())
          `, [
            cons.id,
            item.nombre || cons.material,
            cant,
            finalNombreCustodio,
            finalSede,
            motivo || proyecto || 'Salida por remisión agrupada',
            finalRemisionId,
            finalCustodioDoc,
            finalUsuarioId
          ]);
        }
      }
    }

    const calcTotalItems = total_items || rawItems.length;
    const calcTotalUnidades = total_unidades || rawItems.reduce((acc, it) => acc + (parseInt(it.cantidad, 10) || 1), 0);

    const remisionRes = await client.query(`
      INSERT INTO remisiones_consumibles (
        remision_id, codigo_acta, fecha_entrega, responsable_recibe,
        sede, proyecto, motivo, items, total_items, total_unidades,
        usuario_id, custodio_documento, created_at
      ) VALUES ($1, $2, COALESCE($3::timestamptz, NOW()), $4, $5, $6, $7, $8, $9, $10, $11, $12, NOW())
      RETURNING *;
    `, [
      finalRemisionId,
      finalCodigoActa,
      fecha_entrega || null,
      finalNombreCustodio,
      finalSede,
      proyecto || '',
      motivo || proyecto || 'Remisión agrupada de materiales STEAM',
      JSON.stringify(rawItems),
      calcTotalItems,
      calcTotalUnidades,
      finalUsuarioId,
      finalCustodioDoc
    ]);

    // Registrar auditoría en historial_movimientos
    await registrarMovimiento(client, {
      tipo: 'Entrega',
      elemento_nombre: rawItems.length > 0 ? rawItems.map(it => it.nombre || it.material_id).join(', ') : 'Remisión de Materiales',
      placa_o_id: finalRemisionId,
      cantidad: calcTotalUnidades,
      responsable: finalNombreCustodio,
      sede: finalSede,
      fecha: new Date().toISOString(),
      detalles: `Remisión ${finalCodigoActa} generada para proyecto STEAM: ${proyecto || 'General'}`,
      usuario_id: finalUsuarioId
    });

    await client.query('COMMIT');

    res.status(201).json({
      success: true,
      message: 'Remisión de consumibles registrada exitosamente con custodio verificado.',
      data: remisionRes.rows[0]
    });
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('Error al crear remisión:', error.message);
    const status = error.statusCode || 500;
    res.status(status).json({ success: false, error: error.message });
  } finally {
    client.release();
  }
});

// GET /api/consumibles/entregas - Listar entregas de consumibles realizadas
router.get('/consumibles/entregas', async (req, res) => {
  try {
    const result = await pool.query(
      'SELECT * FROM entregas_consumibles ORDER BY created_at DESC'
    );
    res.json({ success: true, data: result.rows || [] });
  } catch (error) {
    console.error('Error al listar entregas de consumibles:', error.message);
    res.status(500).json({ success: false, data: [], error: error.message });
  }
});

// POST /api/consumibles/entregas - Registrar salida definitiva de consumibles con descuento de stock (Operativo: Operador o Admin)
router.post('/consumibles/entregas', requireOperadorOAdmin, async (req, res) => {
  const client = await pool.connect();
  try {
    const {
      material_id,
      item_id,
      material_nombre,
      cantidad = 1,
      responsable,
      person,
      sede = 'Medellín',
      proyecto_motivo,
      motivo,
      tipo = 'Consumido'
    } = req.body;

    const finalMaterialId = (material_id || item_id || '').trim();
    const finalResponsable = (responsable || person || '').trim();
    const finalCantidad = Math.max(1, parseInt(cantidad, 10) || 1);
    const finalMotivo = (proyecto_motivo || motivo || 'Salida de material para taller').trim();

    if (!finalMaterialId || !finalResponsable) {
      return res.status(400).json({
        success: false,
        message: 'El material_id (o item_id) y responsable son obligatorios para registrar la entrega.'
      });
    }

    await client.query('BEGIN');

    // 1. Verificar consumible en bodega
    const consRes = await client.query(
      'SELECT * FROM consumibles WHERE LOWER(id) = LOWER($1) FOR UPDATE',
      [finalMaterialId]
    );

    if (consRes.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({
        success: false,
        message: 'Material o consumible no encontrado con id ' + finalMaterialId
      });
    }

    const consumibleActual = consRes.rows[0];
    const stockDisponible = parseInt(consumibleActual.disponible, 10) || 0;

    if (stockDisponible < finalCantidad) {
      await client.query('ROLLBACK');
      return res.status(400).json({
        success: false,
        message: 'Stock insuficiente para ' + consumibleActual.material + '. Solicitado: ' + finalCantidad + ', disponible: ' + stockDisponible
      });
    }

    // 2. Descontar stock disponible en la tabla consumibles
    await client.query(
      'UPDATE consumibles SET disponible = disponible - $1 WHERE id = $2 AND disponible >= $1',
      [finalCantidad, consumibleActual.id]
    );

    // 3. Insertar en tabla entregas_consumibles
    const insertRes = await client.query(
      'INSERT INTO entregas_consumibles (material_id, material_nombre, cantidad, responsable, sede, proyecto_motivo, tipo, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, NOW()) RETURNING *',
      [
        consumibleActual.id,
        material_nombre || consumibleActual.material,
        finalCantidad,
        finalResponsable,
        sede,
        finalMotivo,
        tipo
      ]
    );

    // 4. Registrar en historial_movimientos dentro de la transacción atómica
    await registrarMovimiento(client, {
      tipo: 'Entrega',
      elemento_nombre: material_nombre || consumibleActual.material,
      placa_o_id: consumibleActual.id,
      cantidad: finalCantidad,
      responsable: finalResponsable,
      sede: sede || 'Medellín',
      fecha: new Date().toISOString(),
      detalles: finalMotivo
    });

    await client.query('COMMIT');

    console.log('Entrega de consumible persistida exitosamente:', insertRes.rows[0].id);
    res.status(201).json({
      success: true,
      message: 'Entrega de consumible registrada exitosamente y stock descontado',
      data: insertRes.rows[0]
    });
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('Error al registrar entrega de consumible:', error.message);
    res.status(500).json({
      success: false,
      message: 'Error en base de datos al registrar entrega: ' + error.message
    });
  } finally {
    client.release();
  }
});

// GET /api/consumibles/:id - Obtener consumible puntual por ID (después de /remisiones y /entregas)
router.get('/consumibles/:id', async (req, res) => {
  try {
    const rawId = String(req.params.id || '').trim();
    const result = await pool.query(
      'SELECT * FROM consumibles WHERE LOWER(id) = LOWER($1) LIMIT 1',
      [rawId]
    );
    if (result.rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: `Material o consumible con código "${rawId}" no encontrado`
      });
    }
    res.json({ success: true, data: result.rows[0] });
  } catch (error) {
    console.error('Error al consultar consumible por ID:', error.message);
    res.status(500).json({ success: false, error: error.message });
  }
});

// 3. PRÉSTAMOS
// ==========================================

// GET /api/prestamos - Lista historial de préstamos (activos y consumibles con datos relacionales de usuario)
router.get('/prestamos', async (req, res, next) => {
  try {
    const query = `
      SELECT 
        p.*,
        COALESCE(a.nombre, ee.nombre, c.material, p.placa_activo) as nombre_activo,
        COALESCE(a.marca, ee.marca) AS marca,
        COALESCE(a.modelo, ee.modelo) AS modelo,
        c.categoria as categoria_consumible,
        u.documento as usuario_documento,
        u.nombre_completo as usuario_nombre,
        u.email as usuario_email,
        u.rol as usuario_rol,
        u.telefono as usuario_telefono
      FROM prestamos p
      LEFT JOIN activos a ON LOWER(p.placa_activo) = LOWER(a.placa)
      LEFT JOIN equipos_electronica ee ON a.placa IS NULL AND LOWER(p.placa_activo) = LOWER(ee.placa)
      LEFT JOIN consumibles c ON LOWER(p.placa_activo) = LOWER(c.id)
      LEFT JOIN perfiles u ON p.usuario_id = u.id OR (p.usuario_id IS NULL AND LOWER(p.custodio_documento) = LOWER(u.documento))
      ORDER BY p.id DESC
    `;
    const result = await pool.query(query);
    res.json({ success: true, data: result.rows || [] });
  } catch (error) {
    console.error('Error al obtener préstamos de DB:', error.message);
    res.status(500).json({ success: false, data: [], error: error.message });
  }
});

// POST /api/prestamos - Registra préstamo con validación estricta de custodio/usuario (Operativo: Operador o Admin)
router.post('/prestamos', requireOperadorOAdmin, async (req, res, next) => {
  const client = await pool.connect();
  try {
    const {
      placa_activo,
      item_id,
      itemId,
      activo_id,
      placa,
      tipo_item,
      cantidad = 1,
      solicitante,
      responsable,
      person,
      custodio_documento,
      solicitante_documento,
      documento,
      usuario_id,
      sede = 'Medellín',
      motivo = '',
      motive = '',
      fecha_salida,
      fecha_prestamo,
      fecha_devolucion_esperada,
      fecha_devolucion_estimada,
      fecha_devolucion_pactada,
      fecha_devolucion,
      expectedReturn,
      solicitud_id,
      solicitudId,
      proyecto_id,
      proyecto_steam_id,
      proyecto_steam,
      proyecto
    } = req.body || {};

    const rawItemId = (activo_id || placa || item_id || itemId || placa_activo || '').toString().trim();
    const rawSolicitante = (solicitante || responsable || person || '').toString().trim();
    const rawFechaDevolucion = fecha_devolucion_pactada || fecha_devolucion_esperada || fecha_devolucion_estimada || fecha_devolucion || expectedReturn || null;
    const finalCantidad = Math.max(1, parseInt(cantidad, 10) || 1);
    const finalMotivo = (motivo || motive || 'Préstamo operativo asignado').toString().trim();

    // Fecha de devolución por defecto a 15 días si no viene especificada
    let finalFechaDevolucion = rawFechaDevolucion ? String(rawFechaDevolucion).trim().split('T')[0] : null;
    if (!finalFechaDevolucion) {
      const defaultReturn = new Date();
      defaultReturn.setDate(defaultReturn.getDate() + 15);
      finalFechaDevolucion = defaultReturn.toISOString().split('T')[0];
    }

    if (!rawItemId && (!req.body?.unitCodes || req.body.unitCodes.length === 0) && (!req.body?.placas || req.body.placas.length === 0)) {
      return res.status(400).json({
        success: false,
        message: 'El identificador del ítem o placa física es requerido.'
      });
    }

    // Resolver placas a despachar (soporte individual o lista unitCodes/placas)
    const placasTarget = [];
    if (req.body?.unitCodes && Array.isArray(req.body.unitCodes) && req.body.unitCodes.length > 0) {
      req.body.unitCodes.forEach(p => p && placasTarget.push(String(p).trim()));
    } else if (req.body?.placas && Array.isArray(req.body.placas) && req.body.placas.length > 0) {
      req.body.placas.forEach(p => p && placasTarget.push(String(p).trim()));
    } else if (rawItemId) {
      placasTarget.push(rawItemId);
    }
    // Una placa repetida se presta una sola vez: en Electrónica las repeticiones suman cantidad
    const repeticionesPlaca = new Map();
    placasTarget.forEach((p) => {
      const clave = p.toUpperCase();
      repeticionesPlaca.set(clave, (repeticionesPlaca.get(clave) || 0) + 1);
    });
    const placasUnicas = [...repeticionesPlaca.keys()]
      .map((clave) => placasTarget.find((p) => p.toUpperCase() === clave));
    placasTarget.length = 0;
    placasTarget.push(...placasUnicas);

    await client.query('BEGIN');

    // Validar usuario custodio en tabla perfiles de forma flexible
    const isExplicitUuid = usuario_id && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(usuario_id).trim());
    const explicitDoc = custodio_documento || solicitante_documento;

    const usuarioValido = await resolverUsuarioCustodio(client, {
      usuario_id,
      custodio_documento: explicitDoc || documento,
      solicitante: rawSolicitante
    });

    if (isExplicitUuid && !usuarioValido) {
      await client.query('ROLLBACK');
      return res.status(400).json({
        success: false,
        error: `El usuario_id "${usuario_id}" no existe en el catálogo de perfiles.`
      });
    }

    if (explicitDoc && !usuarioValido) {
      await client.query('ROLLBACK');
      return res.status(400).json({
        success: false,
        error: `No se encontró ningún perfil con el documento "${explicitDoc}".`
      });
    }

    const finalUsuarioId = usuarioValido ? usuarioValido.id : null;
    const finalCustodioDoc = usuarioValido ? usuarioValido.documento : (custodio_documento || solicitante_documento || documento || null);
    const finalNombreCustodio = usuarioValido ? usuarioValido.nombre_completo : (rawSolicitante || 'Custodio Asignado');
    const finalSede = sede || (usuarioValido ? usuarioValido.sede : 'Medellín');

    const prestamosInsertados = [];

    for (const curPlaca of placasTarget) {
      // Determinar si es consumible o activo
      let detectedTipo = tipo_item ? tipo_item.toLowerCase() : null;
      if (!detectedTipo) {
        if (curPlaca.toUpperCase().startsWith('ROB') || curPlaca.toUpperCase().startsWith('MAT')) {
          detectedTipo = 'consumible';
        } else {
          const checkCons = await client.query('SELECT id FROM consumibles WHERE LOWER(id) = LOWER($1)', [curPlaca]);
          detectedTipo = checkCons.rows.length > 0 ? 'consumible' : 'activo';
        }
      }

      let prestamoInsertado;
      // Electrónica prestada por unidades: cada unidad queda como un préstamo individual
      const unidadesAdicionales = [];

      if (detectedTipo === 'consumible') {
        const consRes = await client.query(
          'SELECT * FROM consumibles WHERE LOWER(id) = LOWER($1) FOR UPDATE',
          [curPlaca]
        );

        if (consRes.rows.length === 0) {
          await client.query('ROLLBACK');
          return res.status(404).json({
            success: false,
            message: `Consumible con código ${curPlaca} no encontrado.`
          });
        }

        const consumibleActual = consRes.rows[0];
        const stockDisponible = parseInt(consumibleActual.disponible, 10) || 0;

        if (stockDisponible < finalCantidad) {
          await client.query('ROLLBACK');
          return res.status(400).json({
            success: false,
            message: `Stock insuficiente para ${consumibleActual.material} (Solicitado: ${finalCantidad}, Disponible: ${stockDisponible})`
          });
        }

        await client.query(
          'UPDATE consumibles SET disponible = disponible - $1 WHERE id = $2 AND disponible >= $1',
          [finalCantidad, consumibleActual.id]
        );

        const prestamoRes = await client.query(
          `INSERT INTO prestamos (
              placa_activo,
              tipo_item,
              cantidad,
              solicitante,
              sede,
              motivo,
              fecha_salida,
              fecha_devolucion_esperada,
              estado,
              usuario_id,
              custodio_documento,
              solicitante_documento
            )
            VALUES ($1, 'consumible', $2, $3, $4, $5, COALESCE($6::date, CURRENT_DATE), $7, 'Activo', $8, $9, $9)
            RETURNING *`,
          [
            consumibleActual.id,
            finalCantidad,
            finalNombreCustodio,
            finalSede,
            finalMotivo,
            fecha_salida || fecha_prestamo || null,
            finalFechaDevolucion,
            finalUsuarioId,
            finalCustodioDoc
          ]
        );

        prestamoInsertado = prestamoRes.rows[0];
        prestamoInsertado.nombre_activo = consumibleActual.material;
      } else {
        // Flujo de Activo Tecnológico / Físico
        const activoRes = detectedTipo === 'electronica'
          ? { rows: [] }
          : await client.query(
            'SELECT * FROM activos WHERE LOWER(placa) = LOWER($1) OR id::text = $1 FOR UPDATE',
            [curPlaca]
          );

        // Equipos de Electrónica (multímetros, cautines...): se prestan por cantidad
        const electronicaRes = activoRes.rows.length === 0
          ? await client.query(
            'SELECT * FROM equipos_electronica WHERE LOWER(placa) = LOWER($1) OR id::text = $1 FOR UPDATE',
            [curPlaca]
          )
          : { rows: [] };

        if (activoRes.rows.length === 0 && electronicaRes.rows.length === 0) {
          await client.query('ROLLBACK');
          return res.status(404).json({
            success: false,
            message: `Equipo con placa o identificador ${curPlaca} no encontrado en Equipos Tecnológicos ni en Equipos de Electrónica.`
          });
        }

        if (electronicaRes.rows.length > 0) {
          const equipo = electronicaRes.rows[0];
          const repeticiones = repeticionesPlaca.get(curPlaca.toUpperCase()) || 1;
          const cantidadPedida = repeticiones > 1 ? repeticiones : finalCantidad;

          if (String(equipo.estado || '').toLowerCase().includes('baja')) {
            await client.query('ROLLBACK');
            return res.status(400).json({ success: false, message: `${equipo.nombre} está dado de baja y no se puede prestar.` });
          }

          const prestadosRes = await client.query(
            `SELECT COALESCE(SUM(GREATEST(COALESCE(cantidad, 1), 1)), 0)::int AS prestados
               FROM prestamos
              WHERE LOWER(placa_activo) = LOWER($1)
                AND COALESCE(estado, 'Activo') NOT IN ('Devuelto', 'Cancelado', 'Anulado')`,
            [equipo.placa]
          );
          const total = Math.max(1, parseInt(equipo.cantidad, 10) || 1);
          const disponibles = Math.max(0, total - (prestadosRes.rows[0]?.prestados || 0));

          if (cantidadPedida > disponibles) {
            await client.query('ROLLBACK');
            return res.status(400).json({
              success: false,
              message: `Stock insuficiente para ${equipo.nombre} (Solicitado: ${cantidadPedida}, Disponible: ${disponibles})`
            });
          }

          // Una fila por unidad para que cada una se vea y se devuelva por separado
          const filasElectronica = [];
          for (let u = 0; u < cantidadPedida; u += 1) {
            const filaRes = await client.query(
              `INSERT INTO prestamos (
                  placa_activo, tipo_item, cantidad, solicitante, sede, motivo, fecha_salida,
                  fecha_devolucion_esperada, estado, usuario_id, custodio_documento, solicitante_documento
                )
                VALUES ($1, 'electronica', 1, $2, $3, $4, COALESCE($5::date, CURRENT_DATE), $6, 'Activo', $7, $8, $8)
                RETURNING *`,
              [
                equipo.placa,
                finalNombreCustodio,
                finalSede,
                finalMotivo,
                fecha_salida || fecha_prestamo || null,
                finalFechaDevolucion,
                finalUsuarioId,
                finalCustodioDoc
              ]
            );
            filasElectronica.push({ ...filaRes.rows[0], nombre_activo: equipo.nombre });
          }
          const prestamoRes = { rows: filasElectronica };
          unidadesAdicionales.push(...filasElectronica.slice(1));

          // Si ya no quedan unidades libres pasa a 'En campo'; si quedan, sigue 'Disponible'
          await client.query(
            `UPDATE equipos_electronica
                SET estado = $1, updated_at = NOW()
              WHERE id = $2`,
            [disponibles - cantidadPedida <= 0 ? 'En campo' : 'Disponible', equipo.id]
          );

          prestamoInsertado = prestamoRes.rows[0];
          prestamoInsertado.nombre_activo = equipo.nombre;
          if (solicitud_id || solicitudId) {
            prestamoInsertado.solicitud_id = solicitud_id || solicitudId;
          }
        } else {

          const activoActual = activoRes.rows[0];
        const estadoActivo = String(activoActual.estado || '').toLowerCase();
        if (/campo|prest|baja/.test(estadoActivo)) {
          await client.query('ROLLBACK');
          return res.status(409).json({
            success: false,
            message: `${activoActual.nombre || 'El equipo'} (${activoActual.placa}) no está disponible: estado actual "${activoActual.estado}".`
          });
        }

          const prestamoRes = await client.query(
            `INSERT INTO prestamos (
                placa_activo,
                tipo_item,
                cantidad,
                solicitante,
                sede,
                motivo,
                fecha_salida,
                fecha_devolucion_esperada,
                estado,
                usuario_id,
                custodio_documento,
                solicitante_documento
              )
              VALUES ($1, 'activo', 1, $2, $3, $4, COALESCE($5::date, CURRENT_DATE), $6, 'Activo', $7, $8, $8)
              RETURNING *`,
            [
              activoActual.placa,
              finalNombreCustodio,
              finalSede,
              finalMotivo,
              fecha_salida || fecha_prestamo || null,
              finalFechaDevolucion,
              finalUsuarioId,
              finalCustodioDoc
            ]
          );

          // Actualizar el estado del activo físico a 'En campo' / 'EN_PRESTAMO'
          await client.query(
            `UPDATE activos
              SET estado = 'En campo',
                  custodio = $1,
                  fecha_devolucion = $2,
                  custodio_documento = $3,
                  usuario_id = $4
              WHERE placa = $5`,
            [finalNombreCustodio, finalFechaDevolucion, finalCustodioDoc, finalUsuarioId, activoActual.placa]
          );

          prestamoInsertado = prestamoRes.rows[0];
          prestamoInsertado.nombre_activo = activoActual.nombre;
          if (solicitud_id || solicitudId) {
            prestamoInsertado.solicitud_id = solicitud_id || solicitudId;
          }
        }
      }

      for (const prestamoFila of [prestamoInsertado, ...unidadesAdicionales]) {
        if (solicitud_id || solicitudId) prestamoFila.solicitud_id = solicitud_id || solicitudId;
        // Registrar auditoría en historial_movimientos
        await registrarMovimiento(client, {
          tipo: 'Préstamo',
          elemento_nombre: prestamoFila.nombre_activo || curPlaca,
          placa_o_id: prestamoFila.placa_activo || curPlaca,
          cantidad: prestamoFila.cantidad || finalCantidad,
          responsable: finalNombreCustodio,
          sede: finalSede,
          fecha: new Date().toISOString(),
          detalles: finalMotivo,
          usuario_id: finalUsuarioId
        });

        prestamosInsertados.push(prestamoFila);
      }
    }

    // Si viene asociado a una solicitud_id, actualizar estado de la solicitud a 'APROBADA'
    const targetSolId = solicitud_id || solicitudId;
    if (targetSolId) {
      try {
        await client.query(
          `UPDATE solicitudes_inventario 
            SET estado = 'APROBADA'
            WHERE id::text = $1`,
          [String(targetSolId)]
        );
      } catch (solErr) {
        console.warn('Aviso actualizando solicitud asociada a préstamo:', solErr.message);
      }
    }

    await client.query('COMMIT');

    return res.status(201).json({
      success: true,
      message: 'Préstamo registrado exitosamente y stock/activo actualizado con custodio verificado',
      data: prestamosInsertados.length === 1 ? prestamosInsertados[0] : prestamosInsertados
    });
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('Error al crear préstamo en DB:', error);
    const status = error.statusCode || 500;
    return res.status(status).json({ success: false, error: error.message });
  } finally {
    client.release();
  }
});

// Devolución de un préstamo dentro de una transacción abierta (la usan la devolución individual y la de varios equipos)
const errorDevolucion = (status, message) => Object.assign(new Error(message), { statusCode: status });

const procesarDevolucionPrestamo = async (client, id, { responsable: bodyResponsable, sede: bodySede, detalles: bodyDetalles } = {}) => {
  const prestamoRes = await client.query(
    `SELECT 
       p.*,
       COALESCE(a.nombre, ee.nombre, c.material, p.placa_activo) AS nombre_activo,
       COALESCE(a.sede, ee.sede) AS activo_sede,
       ee.id AS electronica_id,
       ee.cantidad AS electronica_cantidad
     FROM prestamos p
     LEFT JOIN activos a ON LOWER(p.placa_activo) = LOWER(a.placa)
     LEFT JOIN equipos_electronica ee ON a.placa IS NULL AND LOWER(p.placa_activo) = LOWER(ee.placa)
     LEFT JOIN consumibles c ON LOWER(p.placa_activo) = LOWER(c.id)
     WHERE p.id = $1 FOR UPDATE OF p`,
    [id]
  );

  if (prestamoRes.rows.length === 0) {
    throw errorDevolucion(404, `Préstamo ${id} no encontrado.`);
  }

  const prestamo = prestamoRes.rows[0];

  if (prestamo.estado === 'Devuelto') {
    throw errorDevolucion(400, `El préstamo de ${prestamo.nombre_activo || prestamo.placa_activo} ya fue marcado como devuelto previamente.`);
  }

  const updatedPrestamoRes = await client.query(
    `UPDATE prestamos
       SET estado = 'Devuelto',
           fecha_devolucion_real = CURRENT_DATE
       WHERE id = $1
       RETURNING *`,
    [id]
  );

  const esConsumible = prestamo.tipo_item === 'consumible' ||
    (prestamo.placa_activo && (prestamo.placa_activo.toUpperCase().startsWith('ROB') || prestamo.placa_activo.toUpperCase().startsWith('MAT')));

  const esElectronica = !esConsumible && Boolean(prestamo.electronica_id);

  if (esConsumible) {
    const cantRestaurar = Math.max(1, prestamo.cantidad || 1);
    await client.query(
      'UPDATE consumibles SET disponible = disponible + $1 WHERE LOWER(id) = LOWER($2)',
      [cantRestaurar, prestamo.placa_activo]
    );
  } else if (esElectronica) {
    // Electrónica: el préstamo ya quedó 'Devuelto'; se recalculan las unidades libres
    const prestadosRes = await client.query(
      `SELECT COALESCE(SUM(GREATEST(COALESCE(cantidad, 1), 1)), 0)::int AS prestados
         FROM prestamos
        WHERE LOWER(placa_activo) = LOWER($1)
          AND COALESCE(estado, 'Activo') NOT IN ('Devuelto', 'Cancelado', 'Anulado')`,
      [prestamo.placa_activo]
    );
    const total = Math.max(1, parseInt(prestamo.electronica_cantidad, 10) || 1);
    const libres = total - (prestadosRes.rows[0]?.prestados || 0);
    await client.query(
      `UPDATE equipos_electronica
          SET estado = CASE WHEN LOWER(COALESCE(estado, '')) LIKE '%baja%' THEN estado
                            WHEN $1::int > 0 THEN 'Disponible' ELSE 'En campo' END,
              updated_at = NOW()
        WHERE id = $2`,
      [libres, prestamo.electronica_id]
    );
  } else {
    await client.query(
      `UPDATE activos
         SET estado = 'Disponible',
             custodio = NULL,
             fecha_devolucion = NULL
         WHERE LOWER(placa) = LOWER($1)`,
      [prestamo.placa_activo]
    );
  }

  // REGISTRO OBLIGATORIO Y ATÓMICO EN HISTORIAL DE MOVIMIENTOS (Única inserción)
  let nombreEquipo = prestamo.nombre_activo || `Activo ${prestamo.placa_activo}`;
  try {
    if (esElectronica) {
      nombreEquipo = prestamo.nombre_activo || nombreEquipo;
    } else if (!esConsumible) {
      const actRes = await client.query('SELECT nombre FROM activos WHERE LOWER(placa) = LOWER($1)', [prestamo.placa_activo]);
      if (actRes.rows.length > 0 && actRes.rows[0].nombre) {
        nombreEquipo = actRes.rows[0].nombre;
      }
    } else {
      const conRes = await client.query('SELECT material FROM consumibles WHERE LOWER(id) = LOWER($1)', [prestamo.placa_activo]);
      if (conRes.rows.length > 0 && conRes.rows[0].material) {
        nombreEquipo = conRes.rows[0].material;
      }
    }
  } catch (errNom) {
    console.warn('Aviso obteniendo nombre del equipo para historial:', errNom.message);
  }

  const devolucionHistorial = await registrarMovimiento(client, {
    tipo: 'Devolución',
    elemento_nombre: nombreEquipo,
    placa_o_id: prestamo.placa_activo,
    cantidad: Math.max(1, prestamo.cantidad || 1),
    responsable: bodyResponsable || prestamo.solicitante || 'Custodio',
    sede: bodySede || prestamo.sede || prestamo.activo_sede || 'Medellín',
    fecha: new Date().toISOString(),
    detalles: bodyDetalles || 'Retorno a bodega confirmado. Activo disponible.',
    usuario_id: prestamo.usuario_id || null
  });

  return {
  prestamo: updatedPrestamoRes.rows[0],
  movimiento_historial: devolucionHistorial
  };
};

// PUT /api/prestamos/:id/devolver & /api/prestamos/:id/retorno - Marca préstamo como devuelto y registra Devolución en Historial
const handleDevolverPrestamo = async (req, res, next) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const data = await procesarDevolucionPrestamo(client, req.params.id, req.body || {});
    await client.query('COMMIT');

    res.json({
      success: true,
      message: 'Préstamo marcado como devuelto, existencias/activo restablecido y registrado en historial de movimientos',
      data
    });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    if (error.statusCode) {
      return res.status(error.statusCode).json({ success: false, message: error.message });
    }
    console.error('Error al devolver préstamo:', error);
    res.status(500).json({ success: false, error: error.message });
  } finally {
    client.release();
  }
};

// POST /api/prestamos/devolver-lote { ids: [..] } - Devuelve varios préstamos a la vez (todo o nada)
const MAX_DEVOLUCIONES_LOTE = 100;
const handleDevolverPrestamosLote = async (req, res) => {
  const idsCrudos = Array.isArray(req.body?.ids) ? req.body.ids : [];
  const ids = [...new Set(idsCrudos.map((v) => parseInt(v, 10)).filter((n) => Number.isInteger(n) && n > 0))];
  if (ids.length === 0) {
    return res.status(400).json({ success: false, message: 'Selecciona al menos un préstamo para devolver.' });
  }
  if (ids.length > MAX_DEVOLUCIONES_LOTE) {
    return res.status(400).json({ success: false, message: `Máximo ${MAX_DEVOLUCIONES_LOTE} préstamos por devolución.` });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const devueltos = [];
    for (const id of ids) {
      devueltos.push(await procesarDevolucionPrestamo(client, id, req.body || {}));
    }
    await client.query('COMMIT');

    res.json({
      success: true,
      message: `${devueltos.length} préstamo(s) devuelto(s) a bodega y registrados en el historial.`,
      devueltosCount: devueltos.length,
      data: devueltos
    });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    if (error.statusCode) {
      return res.status(error.statusCode).json({
        success: false,
        message: `${error.message} No se devolvió ningún equipo; revisa la selección e inténtalo de nuevo.`
      });
    }
    console.error('Error al devolver préstamos en lote:', error);
    res.status(500).json({ success: false, error: error.message });
  } finally {
    client.release();
  }
};

// PUT/PATCH /api/prestamos/:id - Actualizar datos de préstamo activo/registrado
const handleUpdatePrestamo = async (req, res) => {
  const client = await pool.connect();
  try {
    const { id } = req.params;
    if (!id || isNaN(parseInt(id, 10))) {
      return res.status(400).json({ success: false, message: 'ID de préstamo inválido o no numérico.' });
    }
    const prestamoId = parseInt(id, 10);

    const checkRes = await client.query('SELECT * FROM prestamos WHERE id = $1', [prestamoId]);
    if (checkRes.rows.length === 0) {
      return res.status(404).json({ success: false, message: `Préstamo con ID ${prestamoId} no encontrado.` });
    }
    const prestamoActual = checkRes.rows[0];

    const {
      solicitante,
      responsable,
      sede,
      motivo,
      fecha_salida,
      fecha_devolucion_esperada,
      fecha_devolucion_real,
      estado,
      tipo_item,
      cantidad,
      solicitante_documento,
      custodio_documento,
      usuario_id
    } = req.body;

    let finalUsuarioId = prestamoActual.usuario_id;
    let finalCustodioDoc = prestamoActual.custodio_documento;
    let finalSolicitante = solicitante !== undefined ? (solicitante || '').trim() : (responsable !== undefined ? (responsable || '').trim() : prestamoActual.solicitante);

    if (usuario_id !== undefined || custodio_documento !== undefined || solicitante_documento !== undefined || (solicitante !== undefined && solicitante !== prestamoActual.solicitante)) {
      const uRes = await resolverUsuarioCustodio(client, {
        usuario_id: usuario_id !== undefined ? usuario_id : prestamoActual.usuario_id,
        custodio_documento: custodio_documento || solicitante_documento || prestamoActual.custodio_documento || prestamoActual.solicitante_documento,
        solicitante: finalSolicitante
      });
      if (uRes) {
        finalUsuarioId = uRes.id;
        finalCustodioDoc = uRes.documento;
        if (!finalSolicitante) finalSolicitante = uRes.nombre_completo;
      } else {
        if (usuario_id !== undefined) finalUsuarioId = usuario_id || null;
        if (custodio_documento !== undefined || solicitante_documento !== undefined) {
          finalCustodioDoc = custodio_documento || solicitante_documento || null;
        }
      }
    }

    const updates = [];
    const values = [];
    let pIdx = 1;

    const addField = (col, val) => {
      updates.push(`${col} = $${pIdx++}`);
      values.push(val);
    };

    if (finalSolicitante !== undefined) addField('solicitante', finalSolicitante);
    if (sede !== undefined) addField('sede', sede ? sede.trim() : null);
    if (motivo !== undefined) addField('motivo', motivo ? motivo.trim() : null);
    if (fecha_salida !== undefined) addField('fecha_salida', fecha_salida || null);
    if (fecha_devolucion_esperada !== undefined) addField('fecha_devolucion_esperada', fecha_devolucion_esperada || null);
    if (fecha_devolucion_real !== undefined) addField('fecha_devolucion_real', fecha_devolucion_real || null);
    if (estado !== undefined) addField('estado', estado ? estado.trim() : prestamoActual.estado);
    if (tipo_item !== undefined) addField('tipo_item', tipo_item ? tipo_item.trim() : prestamoActual.tipo_item);
    if (cantidad !== undefined && cantidad !== '') addField('cantidad', Math.max(1, parseInt(cantidad, 10) || 1));
    if (solicitante_documento !== undefined || custodio_documento !== undefined) {
      addField('solicitante_documento', finalCustodioDoc);
      addField('custodio_documento', finalCustodioDoc);
    }
    if (usuario_id !== undefined || finalUsuarioId !== prestamoActual.usuario_id) {
      addField('usuario_id', finalUsuarioId);
    }

    if (updates.length === 0) {
      return res.json({ success: true, message: 'Sin cambios requeridos', data: prestamoActual });
    }

    values.push(prestamoId);
    const updateQuery = `
      UPDATE prestamos 
      SET ${updates.join(', ')}
      WHERE id = $${pIdx}
      RETURNING *;
    `;

    const result = await client.query(updateQuery, values);
    const prestamoModificado = result.rows[0];

    const enrichedQuery = `
      SELECT 
        p.*,
        COALESCE(a.nombre, ee.nombre, c.material, p.placa_activo) as nombre_activo,
        COALESCE(a.marca, ee.marca) AS marca,
        COALESCE(a.modelo, ee.modelo) AS modelo,
        c.categoria as categoria_consumible,
        u.documento as usuario_documento,
        u.nombre_completo as usuario_nombre,
        u.email as usuario_email,
        u.rol as usuario_rol,
        u.telefono as usuario_telefono
      FROM prestamos p
      LEFT JOIN activos a ON LOWER(p.placa_activo) = LOWER(a.placa)
      LEFT JOIN equipos_electronica ee ON a.placa IS NULL AND LOWER(p.placa_activo) = LOWER(ee.placa)
      LEFT JOIN consumibles c ON LOWER(p.placa_activo) = LOWER(c.id)
      LEFT JOIN perfiles u ON p.usuario_id = u.id OR (p.usuario_id IS NULL AND LOWER(p.custodio_documento) = LOWER(u.documento))
      WHERE p.id = $1
    `;
    const enrichedRes = await client.query(enrichedQuery, [prestamoId]);

    try {
      await registrarMovimiento(client, {
        tipo: 'Actualización',
        elemento_nombre: enrichedRes.rows[0]?.nombre_activo || `Préstamo #${prestamoId}`,
        placa_o_id: prestamoModificado.placa_activo,
        cantidad: prestamoModificado.cantidad || 1,
        responsable: prestamoModificado.solicitante || 'Operador',
        sede: prestamoModificado.sede || 'Medellín',
        detalles: `Modificación de datos de préstamo #${prestamoId}: ${req.body?.motivo || 'Actualización de registro'}`
      });
    } catch (eAud) {
      console.warn('Aviso: no se pudo registrar movimiento de auditoría para préstamo:', eAud.message);
    }

    res.json({
      success: true,
      message: 'Préstamo actualizado con éxito.',
      data: enrichedRes.rows[0] || prestamoModificado
    });
  } catch (error) {
    console.error('Error al actualizar préstamo:', error.message);
    res.status(500).json({ success: false, error: error.message });
  } finally {
    client.release();
  }
};

router.get('/prestamos/:id', async (req, res) => {
  try {
    const { id } = req.params;
    if (!id || isNaN(parseInt(id, 10))) {
      return res.status(400).json({ success: false, message: 'ID de préstamo inválido.' });
    }
    const query = `
      SELECT 
        p.*,
        COALESCE(a.nombre, ee.nombre, c.material, p.placa_activo) as nombre_activo,
        COALESCE(a.marca, ee.marca) AS marca,
        COALESCE(a.modelo, ee.modelo) AS modelo,
        c.categoria as categoria_consumible,
        u.documento as usuario_documento,
        u.nombre_completo as usuario_nombre,
        u.email as usuario_email,
        u.rol as usuario_rol,
        u.telefono as usuario_telefono
      FROM prestamos p
      LEFT JOIN activos a ON LOWER(p.placa_activo) = LOWER(a.placa)
      LEFT JOIN equipos_electronica ee ON a.placa IS NULL AND LOWER(p.placa_activo) = LOWER(ee.placa)
      LEFT JOIN consumibles c ON LOWER(p.placa_activo) = LOWER(c.id)
      LEFT JOIN perfiles u ON p.usuario_id = u.id OR (p.usuario_id IS NULL AND LOWER(p.custodio_documento) = LOWER(u.documento))
      WHERE p.id = $1
    `;
    const result = await pool.query(query, [parseInt(id, 10)]);
    if (result.rows.length === 0) {
      return res.status(404).json({ success: false, message: 'Préstamo no encontrado.' });
    }
    res.json({ success: true, data: result.rows[0] });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

router.post('/prestamos/devolver-lote', requireOperadorOAdmin, handleDevolverPrestamosLote);
router.put('/prestamos/:id/devolver', requireOperadorOAdmin, handleDevolverPrestamo);
router.put('/prestamos/:id/retorno', requireOperadorOAdmin, handleDevolverPrestamo);
router.put('/prestamos/:id', requireOperadorOAdmin, actualizarPrestamo);
router.patch('/prestamos/:id', requireOperadorOAdmin, actualizarPrestamo);

// ==========================================
// 4. GESTIÓN DE SOLICITUDES DE INVENTARIO
// ==========================================

// GET /api/solicitudes - Listar todas las solicitudes con ítems relacionales
router.get('/solicitudes', async (req, res) => {
  try {
    const { usuario_id, estado, sede } = req.query;
    let query = `
      SELECT 
        s.*,
        s.observaciones_admin as motivo_rechazo,
        s.observaciones_admin as nota_rechazo,
        s.observaciones_admin as justificacion_rechazo,
        u.nombre_completo as usuario_nombre_perfil,
        u.documento as usuario_documento,
        u.email as usuario_email,
        ps.nombre as proyecto_steam_nombre,
        COALESCE(
          json_agg(
            json_build_object(
              'id', i.id,
              'tipo_item', i.tipo_item,
              'item_id', i.item_id,
              'nombre_item', i.nombre_item,
              'cantidad', i.cantidad
            )
          ) FILTER (WHERE i.id IS NOT NULL), '[]'::json
        ) as items
      FROM solicitudes_inventario s
      LEFT JOIN perfiles u ON s.usuario_id = u.id
      LEFT JOIN proyectos_steam ps ON s.proyecto_steam_id = ps.id
      LEFT JOIN items_solicitud i ON s.id = i.solicitud_id
    `;
    const conditions = [];
    const values = [];
    let idx = 1;

    if (usuario_id) {
      conditions.push(`s.usuario_id = $${idx++}`);
      values.push(usuario_id);
    }
    if (estado) {
      conditions.push(`LOWER(s.estado) = LOWER($${idx++})`);
      values.push(estado);
    }
    if (sede) {
      conditions.push(`LOWER(s.sede) = LOWER($${idx++})`);
      values.push(sede);
    }

    if (conditions.length > 0) {
      query += ` WHERE ${conditions.join(' AND ')}`;
    }

    query += ` GROUP BY s.id, u.id, ps.id ORDER BY s.creado_en DESC`;

    const result = await pool.query(query, values);
    res.json({ success: true, data: result.rows || [] });
  } catch (error) {
    console.error('Error al consultar solicitudes:', error.message);
    res.status(500).json({ success: false, data: [], error: error.message });
  }
});

// POST /api/solicitudes - Crear solicitud con persistencia atómica en Supabase/PostgreSQL
router.post('/solicitudes', async (req, res) => {
  let client = null;
  try {
    const authUser = parseAuthUser(req);
    const {
      usuario_id: reqUsuarioId,
      perfil_id,
      usuario_nombre: reqUsuarioNombre,
      responsable,
      sede = 'Medellín',
      tipo_solicitud,
      tipoSolicitud,
      tipo,
      proyecto_steam_id,
      proyectoId,
      motivo = '',
      justificacion,
      fecha_devolucion_estimada,
      fechaEstimada,
      items = []
    } = req.body || {};

    client = await pool.connect();

    // 1. Extraer y validar usuario auténtico de la base de datos para garantizar integridad referencial (FK en perfiles)
    let finalUsuarioId = null;
    let finalUsuarioNombre = (reqUsuarioNombre || responsable || authUser.responsable || 'Usuario Solicitante').trim();

    const candidateUserId = (authUser.id || reqUsuarioId || perfil_id || '').toString().trim();
    const candidateDoc = (authUser.documento || '').toString().trim();
    const isCandidateUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(candidateUserId);

    if (isCandidateUuid || candidateDoc || candidateUserId) {
      try {
        const uQuery = `
          SELECT id, nombre_completo, sede 
          FROM perfiles 
          WHERE (CASE WHEN $1::boolean THEN id = $2::uuid ELSE false END)
             OR (documento IS NOT NULL AND LOWER(TRIM(documento)) = LOWER(TRIM($3)))
             OR (documento IS NOT NULL AND LOWER(TRIM(documento)) = LOWER(TRIM($4)))
          LIMIT 1
        `;
        const uRes = await client.query(uQuery, [isCandidateUuid, isCandidateUuid ? candidateUserId : null, candidateDoc || '', candidateUserId || '']);
        if (uRes.rows.length > 0) {
          finalUsuarioId = uRes.rows[0].id;
          if (!reqUsuarioNombre && uRes.rows[0].nombre_completo) {
            finalUsuarioNombre = uRes.rows[0].nombre_completo;
          }
        }
      } catch (errPerfil) {
        console.warn('Aviso resolviendo perfil para solicitud:', errPerfil.message);
      }
    }

    // 2. Normalizar tipo de solicitud según constraints (PRESTAMO_EQUIPO, CONSUMIBLES, PROYECTO_STEAM)
    const rawTipo = (tipo_solicitud || tipoSolicitud || tipo || 'PRESTAMO_EQUIPO').toString().trim().toUpperCase();
    let finalTipoSolicitud = 'PRESTAMO_EQUIPO';
    if (rawTipo.includes('CONSUMIB')) {
      finalTipoSolicitud = 'CONSUMIBLES';
    } else if (rawTipo.includes('STEAM') || rawTipo.includes('PROYECTO')) {
      finalTipoSolicitud = 'PROYECTO_STEAM';
    } else {
      finalTipoSolicitud = 'PRESTAMO_EQUIPO';
    }

    // 3. Normalizar motivo o justificación
    const finalMotivo = (motivo || justificacion || '').toString().trim() || 'Solicitud de inventario';

    // 4. Normalizar sede
    const finalSede = (sede || 'Medellín').toString().trim();

    // 5. Validar proyecto_steam_id si es un UUID válido existente
    let finalProyectoId = null;
    const candidateProyecto = (proyecto_steam_id || proyectoId || '').toString().trim();
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(candidateProyecto)) {
      try {
        const pCheck = await client.query('SELECT id FROM proyectos_steam WHERE id = $1', [candidateProyecto]);
        if (pCheck.rows.length > 0) {
          finalProyectoId = pCheck.rows[0].id;
        }
      } catch {
        finalProyectoId = null;
      }
    }

    // 6. Normalizar fecha estimada de devolución (permitir null)
    let finalFechaDevolucion = (fecha_devolucion_estimada || fechaEstimada || null);
    if (finalFechaDevolucion) {
      finalFechaDevolucion = String(finalFechaDevolucion).trim().split('T')[0];
    }

    await client.query('BEGIN');

    // 7. Insertar en tabla principal solicitudes_inventario
    const solInsert = `
      INSERT INTO solicitudes_inventario (
        id, usuario_id, usuario_nombre, sede, tipo_solicitud, proyecto_steam_id, motivo, fecha_devolucion_estimada, estado, creado_en
      ) VALUES (
        gen_random_uuid(), $1, $2, $3, $4, $5, $6, $7, 'PENDIENTE', NOW()
      ) RETURNING *;
    `;

    const solRes = await client.query(solInsert, [
      finalUsuarioId,
      finalUsuarioNombre,
      finalSede,
      finalTipoSolicitud,
      finalProyectoId,
      finalMotivo,
      finalFechaDevolucion
    ]);

    const nuevaSol = solRes.rows[0];
    const itemsGuardados = [];

    // 8. Insertar ítems asociados en items_solicitud
    if (Array.isArray(items) && items.length > 0) {
      for (const it of items) {
        // Normalizar tipo_item: constraint sólo admite 'ACTIVO' o 'CONSUMIBLE'
        const rawTipoItem = (it.tipo_item || it.tipo || it.itemType || 'ACTIVO').toString().trim().toUpperCase();
        const finalTipoItem = rawTipoItem.includes('CONSUMIB') ? 'CONSUMIBLE' : 'ACTIVO';
        const finalNombreItem = (it.nombre_item || it.nombre || it.name || it.material || 'Artículo solicitado').toString().trim();
        const finalCantidad = Math.max(1, parseInt(it.cantidad || it.quantity, 10) || 1);
        const finalItemId = it.item_id !== undefined && it.item_id !== null ? String(it.item_id).trim() : null;

        const itemRes = await client.query(`
          INSERT INTO items_solicitud (
            id, solicitud_id, tipo_item, item_id, nombre_item, cantidad
          ) VALUES (
            gen_random_uuid(), $1, $2, $3, $4, $5
          ) RETURNING *;
        `, [
          nuevaSol.id,
          finalTipoItem,
          finalItemId,
          finalNombreItem,
          finalCantidad
        ]);
        itemsGuardados.push(itemRes.rows[0]);
      }
    }

    await client.query('COMMIT');

    return res.status(201).json({
      success: true,
      message: 'Solicitud creada con éxito en base de datos',
      data: {
        ...nuevaSol,
        items: itemsGuardados
      }
    });
  } catch (error) {
    if (client) {
      try {
        await client.query('ROLLBACK');
      } catch {
        // Ignorar error al hacer rollback
      }
    }
    console.error('Error detallado en POST /api/solicitudes:', error);
    return res.status(500).json({
      success: false,
      message: 'Error al registrar la solicitud',
      error: error.message
    });
  } finally {
    if (client) {
      client.release();
    }
  }
});

// PUT/PATCH /api/solicitudes/:id - Modificar estado y observaciones de solicitud
const handleUpdateSolicitud = async (req, res) => {
  const client = await pool.connect();
  try {
    const { id } = req.params;
    const {
      estado,
      observaciones_admin,
      motivo,
      fecha_devolucion_estimada,
      sede
    } = req.body;

    const updates = [];
    const values = [];
    let idx = 1;

    if (estado !== undefined) {
      updates.push(`estado = $${idx++}`);
      values.push(estado);
    }
    if (observaciones_admin !== undefined) {
      updates.push(`observaciones_admin = $${idx++}`);
      values.push(observaciones_admin ? observaciones_admin.trim() : null);
    }
    if (motivo !== undefined) {
      updates.push(`motivo = $${idx++}`);
      values.push(motivo ? motivo.trim() : null);
    }
    if (fecha_devolucion_estimada !== undefined) {
      updates.push(`fecha_devolucion_estimada = $${idx++}`);
      values.push(fecha_devolucion_estimada || null);
    }
    if (sede !== undefined) {
      updates.push(`sede = $${idx++}`);
      values.push(sede ? sede.trim() : null);
    }

    if (updates.length === 0) {
      const current = await client.query('SELECT * FROM solicitudes_inventario WHERE id = $1', [id]);
      return res.json({ success: true, data: current.rows[0] });
    }

    values.push(id);
    const query = `
      UPDATE solicitudes_inventario
      SET ${updates.join(', ')}
      WHERE id = $${idx}
      RETURNING *;
    `;

    const result = await client.query(query, values);
    if (result.rows.length === 0) {
      return res.status(404).json({ success: false, message: 'Solicitud no encontrada.' });
    }

    res.json({
      success: true,
      message: 'Solicitud actualizada con éxito',
      data: result.rows[0]
    });
  } catch (error) {
    console.error('Error al actualizar solicitud:', error.message);
    res.status(500).json({ success: false, error: error.message });
  } finally {
    client.release();
  }
};

router.put('/solicitudes/:id', requireOperadorOAdmin, handleUpdateSolicitud);
router.patch('/solicitudes/:id', requireOperadorOAdmin, handleUpdateSolicitud);

// PATCH /api/solicitudes/:id/rechazar - Endpoint específico para rechazar una solicitud
router.patch('/solicitudes/:id/rechazar', requireOperadorOAdmin, async (req, res) => {
  const client = await pool.connect();
  try {
    const { id } = req.params;
    const { motivo_rechazo, motivoRechazo, observaciones_admin, justificacion } = req.body || {};
    const motivoFinal = (motivo_rechazo || motivoRechazo || observaciones_admin || justificacion || 'Solicitud rechazada por administración').toString().trim();

    const query = `
      UPDATE solicitudes_inventario
      SET estado = 'RECHAZADA',
          observaciones_admin = $1
      WHERE id::text = $2
      RETURNING *;
    `;

    const result = await client.query(query, [motivoFinal, String(id)]);
    if (result.rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: 'Solicitud no encontrada.'
      });
    }

    return res.status(200).json({
      success: true,
      message: 'Solicitud rechazada exitosamente',
      data: result.rows[0]
    });
  } catch (error) {
    console.error('Error al rechazar solicitud:', error.message);
    return res.status(500).json({
      success: false,
      message: 'Error al rechazar solicitud',
      error: error.message
    });
  } finally {
    client.release();
  }
});

// PATCH /api/solicitudes/:id/estado - Endpoint específico para cambiar estado
router.patch('/solicitudes/:id/estado', requireOperadorOAdmin, handleUpdateSolicitud);

// ==========================================
// 5. GESTIÓN DE USUARIOS Y PERFILES
// ==========================================

// GET /api/usuarios/mis-solicitudes - Solicitudes y préstamos del usuario autenticado
router.get('/usuarios/mis-solicitudes', async (req, res) => {
  try {
    const documento = (req.query.documento || req.headers['x-user-documento'] || '').trim();
    const usuarioId = (req.query.usuario_id || req.headers['x-user-id'] || '').trim();
    const email = (req.query.email || req.headers['x-user-email'] || '').trim().toLowerCase();

    if (!documento && !usuarioId && !email) {
      return res.status(400).json({
        success: false,
        message: 'Se requiere documento, usuario_id o email para consultar las solicitudes asociadas.'
      });
    }

    // 1. Equipos en préstamo asignados al usuario
    const prestamosQuery = `
      SELECT p.*, a.nombre AS nombre_activo, a.marca, a.modelo, a.serial, a.categoria, a.tipo_inventario, a.ubicacion_estante
      FROM prestamos p
      LEFT JOIN activos a ON LOWER(a.placa) = LOWER(p.placa_activo)
      WHERE p.estado = 'Activo'
        AND (
          ($1 <> '' AND (LOWER(p.solicitante_documento) = LOWER($1) OR LOWER(a.custodio_documento) = LOWER($1)))
          OR ($2 <> '' AND (p.usuario_id::text = $2 OR a.usuario_id::text = $2))
          OR ($3 <> '' AND LOWER(p.solicitante) LIKE '%' || $3 || '%')
        )
      ORDER BY p.fecha_salida DESC
    `;

    // 2. Consumibles entregados al usuario
    const entregasQuery = `
      SELECT e.*, c.categoria, c.tipo_inventario, c.ubicacion_estante
      FROM entregas_consumibles e
      LEFT JOIN consumibles c ON LOWER(c.id) = LOWER(e.material_id)
      WHERE (
        ($1 <> '' AND LOWER(e.responsable_documento) = LOWER($1))
        OR ($2 <> '' AND e.usuario_id::text = $2)
        OR ($3 <> '' AND LOWER(e.responsable) LIKE '%' || $3 || '%')
      )
      ORDER BY e.created_at DESC
    `;

    // Buscar si existe el nombre del usuario si tenemos documento
    let searchName = '';
    if (documento) {
      const perfilRes = await pool.query('SELECT nombre_completo FROM perfiles WHERE documento = $1', [documento]);
      if (perfilRes.rows.length > 0) {
        searchName = perfilRes.rows[0].nombre_completo.toLowerCase();
      }
    }

    const [prestamosRes, entregasRes] = await Promise.all([
      pool.query(prestamosQuery, [documento, usuarioId, searchName]),
      pool.query(entregasQuery, [documento, usuarioId, searchName])
    ]);

    res.json({
      success: true,
      data: {
        prestamos_activos: prestamosRes.rows || [],
        entregas_consumibles: entregasRes.rows || []
      }
    });
  } catch (error) {
    console.error('Error al consultar mis solicitudes:', error.message);
    res.status(500).json({ success: false, error: error.message });
  }
});

// GET /api/usuarios - Listar usuarios con filtros por rol y búsqueda (excluyendo password)
router.get('/usuarios', async (req, res) => {
  try {
    const { rol, search, sede, activo } = req.query;

    let query = 'SELECT id, documento, nombre_completo, telefono, email, rol, activo, sede, cargo, avatar_url, proyectos_asignados, created_at, updated_at FROM perfiles WHERE 1=1';
    const params = [];

    if (rol) {
      params.push(rol.toLowerCase());
      query += ` AND LOWER(rol) = $${params.length}`;
    }

    if (sede) {
      params.push(sede);
      query += ` AND LOWER(sede) = LOWER($${params.length})`;
    }

    if (activo !== undefined) {
      params.push(activo === 'true' || activo === true);
      query += ` AND activo = $${params.length}`;
    }

    if (search) {
      params.push(`%${search.trim().toLowerCase()}%`);
      query += ` AND (LOWER(documento) LIKE $${params.length} OR LOWER(nombre_completo) LIKE $${params.length} OR LOWER(email) LIKE $${params.length})`;
    }

    query += ' ORDER BY nombre_completo ASC';

    const result = await pool.query(query, params);
    const usuariosSinPassword = (result.rows || []).map(row => {
      const u = { ...row };
      delete u.password;
      return u;
    });

    res.json({ success: true, data: usuariosSinPassword });
  } catch (error) {
    console.error('Error al listar usuarios:', error.message);
    res.status(500).json({ success: false, data: [], error: error.message });
  }
});

// GET /api/usuarios/:id & /api/perfiles/:id - Obtener detalle de usuario por UUID o documento (excluyendo password)
const handleGetUsuarioPorId = async (req, res) => {
  try {
    const { id } = req.params;
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);

    const query = isUuid
      ? 'SELECT id, documento, nombre_completo, telefono, email, rol, activo, sede, cargo, avatar_url, proyectos_asignados, created_at, updated_at FROM perfiles WHERE id = $1'
      : 'SELECT id, documento, nombre_completo, telefono, email, rol, activo, sede, cargo, avatar_url, proyectos_asignados, created_at, updated_at FROM perfiles WHERE LOWER(documento) = LOWER($1) OR LOWER(email) = LOWER($1)';

    const result = await pool.query(query, [id]);

    if (result.rows.length === 0) {
      return res.status(404).json({ success: false, message: 'Usuario no encontrado' });
    }

    const usuario = { ...result.rows[0] };
    delete usuario.password;

    res.json({ success: true, data: usuario });
  } catch (error) {
    console.error('Error al obtener usuario:', error.message);
    res.status(500).json({ success: false, error: error.message });
  }
};

router.get('/usuarios/:id', handleGetUsuarioPorId);
router.get('/perfiles/:id', handleGetUsuarioPorId);

// GET /api/perfiles - Alias de /api/usuarios
router.get('/perfiles', async (req, res) => {
  try {
    const { rol, search, sede, activo } = req.query;

    let query = 'SELECT id, documento, nombre_completo, telefono, email, rol, activo, sede, cargo, avatar_url, proyectos_asignados, created_at, updated_at FROM perfiles WHERE 1=1';
    const params = [];

    if (rol) {
      params.push(rol.toLowerCase());
      query += ` AND LOWER(rol) = $${params.length}`;
    }

    if (sede) {
      params.push(sede);
      query += ` AND LOWER(sede) = LOWER($${params.length})`;
    }

    if (activo !== undefined) {
      params.push(activo === 'true' || activo === true);
      query += ` AND activo = $${params.length}`;
    }

    if (search) {
      params.push(`%${search.trim().toLowerCase()}%`);
      query += ` AND (LOWER(documento) LIKE $${params.length} OR LOWER(nombre_completo) LIKE $${params.length} OR LOWER(email) LIKE $${params.length})`;
    }

    query += ' ORDER BY nombre_completo ASC';

    const result = await pool.query(query, params);
    const perfilesSinPassword = (result.rows || []).map(row => {
      const u = { ...row };
      delete u.password;
      return u;
    });

    res.json({ success: true, data: perfilesSinPassword });
  } catch (error) {
    console.error('Error al listar perfiles:', error.message);
    res.status(500).json({ success: false, data: [], error: error.message });
  }
});

// POST /api/usuarios - Registro de nuevo usuario (Requiere Administrador)
router.post('/usuarios', requireAdminOnly, async (req, res) => {
  try {
    const {
      documento,
      nombre_completo,
      telefono,
      email,
      rol,
      sede,
      cargo,
      avatar_url,
      password,
      proyectos_asignados
    } = req.body;

    // 1. Validaciones previas en servidor:
    // Comprobar que ningún campo obligatorio esté vacío
    if (!documento || String(documento).trim() === '') {
      return res.status(400).json({ error: 'El documento es obligatorio.' });
    }
    if (!nombre_completo || String(nombre_completo).trim() === '') {
      return res.status(400).json({ error: 'El nombre completo es obligatorio.' });
    }
    if (!email || String(email).trim() === '') {
      return res.status(400).json({ error: 'El correo electrónico es obligatorio.' });
    }
    // Validar rol si se proporciona (incluye rol 'coordinador')
    const rolesValidos = ['administrador', 'coordinador', 'operador', 'supervisor', 'usuario'];
    const finalRol = rol ? String(rol).trim().toLowerCase() : 'usuario';
    if (!rolesValidos.includes(finalRol)) {
      return res.status(400).json({
        error: `Rol inválido. Roles permitidos: ${rolesValidos.join(', ')}`
      });
    }

    // 1. Asignación de Contraseña por Defecto al Registrar Nuevo Usuario:
    // Si no se proporciona una contraseña personalizada, asignar por defecto según el rol:
    // administrador -> 'admin123', coordinador -> 'coord123', supervisor -> 'sup123', operador -> 'oper123', usuario -> 'usu123'
    let effectivePassword = password && String(password).trim() !== '' ? String(password).trim() : null;
    if (!effectivePassword) {
      if (finalRol === 'administrador') effectivePassword = 'admin123';
      else if (finalRol === 'coordinador') effectivePassword = 'coord123';
      else if (finalRol === 'supervisor') effectivePassword = 'sup123';
      else if (finalRol === 'operador') effectivePassword = 'oper123';
      else effectivePassword = 'usu123';
    }

    // Normalizar proyectos_asignados (arreglo de strings)
    let cleanProyectosAsignados = [];
    if (Array.isArray(proyectos_asignados)) {
      cleanProyectosAsignados = proyectos_asignados.filter(Boolean).map(String);
    } else if (typeof proyectos_asignados === 'string') {
      try {
        const parsed = JSON.parse(proyectos_asignados);
        if (Array.isArray(parsed)) cleanProyectosAsignados = parsed.filter(Boolean).map(String);
      } catch (_) {
        if (proyectos_asignados.startsWith('{') && proyectos_asignados.endsWith('}')) {
          cleanProyectosAsignados = proyectos_asignados.slice(1, -1).split(',').map((s) => s.trim().replace(/^"|"$/g, '')).filter(Boolean);
        } else if (proyectos_asignados.trim()) {
          cleanProyectosAsignados = [proyectos_asignados.trim()];
        }
      }
    }

    // Validar formato de correo y que la contraseña cumpla con mínimo 6 o 8 caracteres si se especifica
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(String(email).trim())) {
      return res.status(400).json({ error: 'El formato del correo electrónico es inválido.' });
    }

    if (password && String(password).trim().length < 8) {
      return res.status(400).json({ error: 'La contraseña debe contener al menos 8 caracteres.' });
    }

    if (effectivePassword.length < 6) {
      return res.status(400).json({ error: 'La contraseña debe contener al menos 6 caracteres.' });
    }

    // Hashear la contraseña con bcrypt.hash(password, 10)
    const passwordHash = await bcrypt.hash(effectivePassword, 10);

    // Verificar que no exista un perfil previo con el mismo documento o correo en perfiles
    const existingCheck = await pool.query(
      'SELECT documento, email FROM perfiles WHERE LOWER(documento) = LOWER($1) OR LOWER(email) = LOWER($2)',
      [String(documento).trim(), String(email).trim().toLowerCase()]
    );

    if (existingCheck.rows.length > 0) {
      const existing = existingCheck.rows[0];
      if (existing.documento.toLowerCase() === String(documento).trim().toLowerCase()) {
        return res.status(400).json({ error: 'Ya existe un usuario con este documento de identidad.' });
      }
      return res.status(400).json({ error: 'Ya existe un usuario con este correo electrónico.' });
    }

    // Paso 1 (Crear credenciales en Supabase Auth)
    const { data: authData, error: authError } = await supabaseAdmin.auth.admin.createUser({
      email: email.trim().toLowerCase(),
      password: effectivePassword,
      email_confirm: true, // Deja el correo validado para permitir login inmediato
      user_metadata: {
        nombre_completo: nombre_completo.trim(),
        documento: documento.trim(),
        rol: finalRol,
        sede: sede ? String(sede).trim() : 'Medellín',
        cargo: cargo ? String(cargo).trim() : null,
        avatar_url: avatar_url || null,
        proyectos_asignados: cleanProyectosAsignados
      }
    });

    if (authError) {
      return res.status(400).json({ error: authError.message });
    }

    // Paso 2 (Registrar datos en la tabla pública perfiles incluyendo password hasheado y proyectos_asignados)
    const { data: perfilData, error: perfilError } = await supabaseAdmin
      .from('perfiles')
      .insert({
        id: authData.user.id, // Mismo UUID de auth.users
        documento: documento.trim(),
        nombre_completo: nombre_completo.trim(),
        telefono: telefono ? String(telefono).trim() : null,
        email: email.trim().toLowerCase(),
        rol: finalRol,
        sede: sede ? String(sede).trim() : 'Medellín',
        cargo: cargo ? String(cargo).trim() : null,
        avatar_url: avatar_url || null,
        password: passwordHash,
        proyectos_asignados: cleanProyectosAsignados
      })
      .select()
      .single();

    if (perfilError) {
      // Rollback opcional: si falla la tabla de perfiles, limpiar el usuario de Auth
      await supabaseAdmin.auth.admin.deleteUser(authData.user.id);
      return res.status(500).json({ error: 'Error al registrar el perfil en la base de datos' });
    }

    // Asegurar que el hash y proyectos_asignados queden también en postgres pool
    try {
      // La contraseña la puso el Administrador: la persona deberá cambiarla en su primer ingreso
      await pool.query('UPDATE perfiles SET password = $1, proyectos_asignados = $2, debe_cambiar_password = true WHERE id = $3', [passwordHash, cleanProyectosAsignados, perfilData.id]);
    } catch {
      // Continuar
    }

    // Paso 3 (Registro en Auditoría / Historial)
    try {
      await registrarMovimiento(pool, {
        tipo: 'Ingreso',
        elemento_nombre: nombre_completo.trim(),
        placa_o_id: documento.trim(),
        cantidad: 1,
        responsable: nombre_completo.trim(),
        sede: sede ? String(sede).trim() : 'Medellín',
        detalles: `Registro de nuevo usuario ${nombre_completo.trim()} con rol ${finalRol}`,
        usuario_id: perfilData.id
      });
    } catch (auditError) {
      console.warn('Advertencia: no se pudo registrar en historial_movimientos:', auditError.message);
    }

    // Respuesta exitosa (excluyendo password)
    const usuarioRespuesta = { ...perfilData };
    delete usuarioRespuesta.password;

    return res.status(201).json({
      mensaje: 'Usuario registrado exitosamente',
      usuario: usuarioRespuesta
    });
  } catch (error) {
    console.error('Error al registrar usuario:', error.message);
    res.status(500).json({ error: error.message || 'Error interno del servidor al crear usuario' });
  }
});

// ==========================================
// 4.1 AUTENTICACIÓN: CAMBIO DE CONTRASEÑA
// ==========================================

// POST /api/auth/login (con rate limiting)
router.post('/auth/login', loginLimiter, authController.login);

// PUT /api/auth/cambiar-password - Cambio de contraseña del usuario autenticado
router.put('/auth/cambiar-password', verifyToken, authController.cambiarPassword);

// POST /api/auth/cambiar-password (compatibilidad con frontend)
router.post('/auth/cambiar-password', verifyToken, authController.cambiarPassword);

// PUT /api/usuarios/:id - Actualización de datos personales y reasignación de rol (Requiere Administrador)
router.put('/usuarios/:id', requireAdminOnly, async (req, res) => {
  try {
    const { id } = req.params;
    const {
      documento,
      nombre_completo,
      nombre,
      telefono,
      email,
      rol,
      sede,
      cargo,
      activo,
      avatar_url,
      password,
      proyectos_asignados
    } = req.body;

    const nombreFinal = nombre_completo !== undefined ? nombre_completo : nombre;
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);

    if (rol) {
      const rolesValidos = ['administrador', 'coordinador', 'operador', 'supervisor', 'usuario'];
      if (!rolesValidos.includes(rol.toLowerCase())) {
        return res.status(400).json({
          success: false,
          message: `Rol inválido. Roles permitidos: ${rolesValidos.join(', ')}`
        });
      }
    }

    // Normalizar email siempre a minúsculas y sin espacios
    const emailFinal = email !== undefined && email !== null ? String(email).trim().toLowerCase() : undefined;

    // Protección de credenciales: evaluar si password viene con contenido válido
    const hasValidPassword = typeof password === 'string' && password.trim().length > 0;
    let passwordHash = null;
    if (hasValidPassword) {
      passwordHash = await bcrypt.hash(password.trim(), 10);
    }

    const updates = [];
    const values = [];
    let pIdx = 1;

    const addField = (col, val) => {
      updates.push(`${col} = $${pIdx++}`);
      values.push(val);
    };

    if (documento !== undefined && documento !== null) addField('documento', documento.trim());
    if (nombreFinal !== undefined && nombreFinal !== null) addField('nombre_completo', String(nombreFinal).trim());
    if (telefono !== undefined) addField('telefono', telefono ? telefono.trim() : null);
    if (emailFinal !== undefined) addField('email', emailFinal);
    if (rol !== undefined && rol !== null) addField('rol', rol.toLowerCase());
    if (sede !== undefined) addField('sede', sede ? sede.trim() : null);
    if (cargo !== undefined) addField('cargo', cargo ? cargo.trim() : null);
    if (activo !== undefined && activo !== null) addField('activo', activo);
    if (avatar_url !== undefined) addField('avatar_url', avatar_url || null);
    if (proyectos_asignados !== undefined) {
      let cleanProyectos = [];
      if (Array.isArray(proyectos_asignados)) {
        cleanProyectos = proyectos_asignados.filter(Boolean).map(String);
      } else if (typeof proyectos_asignados === 'string') {
        try {
          const parsed = JSON.parse(proyectos_asignados);
          if (Array.isArray(parsed)) cleanProyectos = parsed.filter(Boolean).map(String);
        } catch (_) {
          if (proyectos_asignados.startsWith('{') && proyectos_asignados.endsWith('}')) {
            cleanProyectos = proyectos_asignados.slice(1, -1).split(',').map((s) => s.trim().replace(/^"|"$/g, '')).filter(Boolean);
          } else if (proyectos_asignados.trim()) {
            cleanProyectos = [proyectos_asignados.trim()];
          }
        }
      }
      addField('proyectos_asignados', cleanProyectos);
    }

    // CRÍTICO: Bajo ninguna circunstancia actualizar la columna password si viene vacía o no fue enviada
    if (hasValidPassword && passwordHash) {
      addField('password', passwordHash);
      // Contraseña asignada por un Administrador a otra persona: deberá cambiarla al entrar
      const editaSuPropioPerfil = req.user && (String(req.user.id) === String(id) || String(req.user.documento || '') === String(id));
      if (!editaSuPropioPerfil) {
        addField('debe_cambiar_password', true);
      }
    }

    updates.push(`updated_at = NOW()`);

    values.push(id);
    const whereClause = isUuid ? `id = $${pIdx}` : `(LOWER(documento) = LOWER($${pIdx}) OR id::text = $${pIdx})`;

    const query = `
      UPDATE perfiles
      SET ${updates.join(', ')}
      WHERE ${whereClause}
      RETURNING *;
    `;

    let result = await pool.query(query, values);

    // Si no encontró por ID (ej: id legado tipo 'usr-006' o mock), intentar UPSERT por documento o email
    if (result.rows.length === 0) {
      const docTarget = documento ? documento.trim() : (!isUuid ? id : null);
      if (docTarget || emailFinal) {
        const defaultRole = rol ? rol.toLowerCase() : 'usuario';
        const effectivePassword = hasValidPassword ? password.trim() : (defaultRole === 'administrador' ? 'admin123' : defaultRole === 'supervisor' ? 'sup123' : defaultRole === 'operador' ? 'oper123' : 'usu123');
        const defaultHash = passwordHash || (await bcrypt.hash(effectivePassword, 10));

        const upsertQuery = `
          INSERT INTO perfiles (
            id,
            documento,
            nombre_completo,
            telefono,
            email,
            rol,
            sede,
            cargo,
            activo,
            avatar_url,
            password,
            created_at,
            updated_at
          )
          VALUES (
            ${isUuid ? '$1' : 'gen_random_uuid()'},
            $2,
            $3,
            $4,
            $5,
            $6,
            $7,
            $8,
            COALESCE($9, true),
            $10,
            $11,
            NOW(),
            NOW()
          )
          ON CONFLICT (documento) DO UPDATE
          SET
            nombre_completo = COALESCE(EXCLUDED.nombre_completo, perfiles.nombre_completo),
            telefono = COALESCE(EXCLUDED.telefono, perfiles.telefono),
            email = COALESCE(EXCLUDED.email, perfiles.email),
            rol = COALESCE(EXCLUDED.rol, perfiles.rol),
            sede = COALESCE(EXCLUDED.sede, perfiles.sede),
            cargo = COALESCE(EXCLUDED.cargo, perfiles.cargo),
            activo = COALESCE(EXCLUDED.activo, perfiles.activo),
            avatar_url = COALESCE(EXCLUDED.avatar_url, perfiles.avatar_url),
            password = ${hasValidPassword ? 'EXCLUDED.password' : 'perfiles.password'},
            updated_at = NOW()
          RETURNING *;
        `;

        const upsertValues = isUuid ? [
          id,
          docTarget || 'DOC-' + Date.now(),
          nombreFinal ? String(nombreFinal).trim() : 'Usuario SIGA',
          telefono ? telefono.trim() : '3000000000',
          emailFinal || `usuario_${Date.now()}@fmo.org`,
          defaultRole,
          sede || 'Medellín',
          cargo || 'Funcionario FMO',
          activo !== undefined ? activo : true,
          avatar_url || null,
          defaultHash
        ] : [
          docTarget || 'DOC-' + Date.now(),
          nombreFinal ? String(nombreFinal).trim() : 'Usuario SIGA',
          telefono ? telefono.trim() : '3000000000',
          emailFinal || `usuario_${Date.now()}@fmo.org`,
          defaultRole,
          sede || 'Medellín',
          cargo || 'Funcionario FMO',
          activo !== undefined ? activo : true,
          avatar_url || null,
          defaultHash
        ];

        const finalUpsertQuery = isUuid ? upsertQuery : `
          INSERT INTO perfiles (
            id,
            documento,
            nombre_completo,
            telefono,
            email,
            rol,
            sede,
            cargo,
            activo,
            avatar_url,
            password,
            created_at,
            updated_at
          )
          VALUES (
            gen_random_uuid(),
            $1,
            $2,
            $3,
            $4,
            $5,
            $6,
            $7,
            COALESCE($8, true),
            $9,
            $10,
            NOW(),
            NOW()
          )
          ON CONFLICT (documento) DO UPDATE
          SET
            nombre_completo = COALESCE(EXCLUDED.nombre_completo, perfiles.nombre_completo),
            telefono = COALESCE(EXCLUDED.telefono, perfiles.telefono),
            email = COALESCE(EXCLUDED.email, perfiles.email),
            rol = COALESCE(EXCLUDED.rol, perfiles.rol),
            sede = COALESCE(EXCLUDED.sede, perfiles.sede),
            cargo = COALESCE(EXCLUDED.cargo, perfiles.cargo),
            activo = COALESCE(EXCLUDED.activo, perfiles.activo),
            avatar_url = COALESCE(EXCLUDED.avatar_url, perfiles.avatar_url),
            password = ${hasValidPassword ? 'EXCLUDED.password' : 'perfiles.password'},
            updated_at = NOW()
          RETURNING *;
        `;

        result = await pool.query(finalUpsertQuery, upsertValues);
      }
    }

    if (result.rows.length === 0) {
      return res.status(404).json({ success: false, message: 'Usuario no encontrado para actualizar y no se pudo registrar.' });
    }

    const perfilActualizado = result.rows[0];

    // Sincronizar con Supabase Auth si corresponde
    if (isUuid && perfilActualizado.id) {
      try {
        const authUpdates = {};
        if (emailFinal) authUpdates.email = emailFinal;
        if (hasValidPassword) authUpdates.password = password.trim();
        if (avatar_url !== undefined || proyectos_asignados !== undefined) {
          authUpdates.user_metadata = {
            ...(avatar_url !== undefined ? { avatar_url: avatar_url || null } : {}),
            ...(proyectos_asignados !== undefined ? { proyectos_asignados: Array.isArray(proyectos_asignados) ? proyectos_asignados : [] } : {})
          };
        }
        if (Object.keys(authUpdates).length > 0) {
          await supabaseAdmin.auth.admin.updateUserById(perfilActualizado.id, authUpdates);
        }
      } catch (authSyncErr) {
        console.warn('Aviso no crítico al sincronizar Supabase Auth:', authSyncErr.message);
      }
    }

    const usuarioActualizado = { ...result.rows[0] };
    delete usuarioActualizado.password;

    res.json({
      success: true,
      message: 'Usuario actualizado exitosamente',
      data: usuarioActualizado
    });
  } catch (error) {
    console.error('Error al actualizar usuario:', error.message);
    if (error.code === '23505') {
      return res.status(409).json({ success: false, message: 'Documento o email duplicado con otro usuario existente.' });
    }
    res.status(500).json({ success: false, error: error.message });
  }
});

// ==========================================
// 5. CÁLCULO DE AUTOCONSECUTIVOS
// ==========================================

// GET /api/consecutivos/:tipo - Generar siguiente código correlativo institucional
router.get('/consecutivos/:tipo', async (req, res) => {
  try {
    const tipo = (req.params.tipo || 'tecnologia').toLowerCase();

    if (tipo === 'tecnologia' || tipo === 'activos' || tipo === 'equipo') {
      // Formato P{n+1}
      const pResult = await pool.query(`
        SELECT COALESCE(MAX(NULLIF(regexp_replace(placa, '^[^0-9]*', '', 'g'), '')::int), 0) AS max_num
        FROM activos
        WHERE placa ~ '^P[0-9]+$'
      `);
      const nextNum = (parseInt(pResult.rows[0]?.max_num, 10) || 0) + 1;
      return res.json({
        success: true,
        tipo: 'tecnologia',
        siguiente_codigo: `P${nextNum}`,
        numero: nextNum
      });
    }

    if (tipo === 'robotica' || tipo === 'consumible' || tipo === 'consumibles') {
      // Formato Rob{n+1} con 4 dígitos
      const rResult = await pool.query(`
        SELECT COALESCE(MAX(NULLIF(regexp_replace(id, '^[^0-9]*', '', 'g'), '')::int), 0) AS max_num
        FROM consumibles
        WHERE id ~* '^Rob[0-9]+$'
      `);
      const nextNum = (parseInt(rResult.rows[0]?.max_num, 10) || 0) + 1;
      const padded = String(nextNum).padStart(4, '0');
      return res.json({
        success: true,
        tipo: 'robotica',
        siguiente_codigo: `Rob${padded}`,
        numero: nextNum
      });
    }

    if (tipo === 'papeleria') {
      const caja = (req.query.caja || req.query.ubicacion_estante || '').trim();
      let cajaNum = null;
      const matchCaja = caja.match(/(\d+)/);
      if (matchCaja) {
        cajaNum = parseInt(matchCaja[1], 10);
      }

      if (cajaNum !== null && !isNaN(cajaNum) && cajaNum > 0) {
        // Formato Pape{caja}XXX (ej. Pape1001, Pape2001, Pape3001)
        const prefix = `Pape${cajaNum}`;
        const papCajaResult = await pool.query(`
          SELECT id FROM papeleria WHERE id ~* '^${prefix}[0-9]+$'
        `);
        
        let maxSuffix = 0;
        for (const row of papCajaResult.rows) {
          const numPart = parseInt(row.id.replace(new RegExp(`^${prefix}`, 'i'), ''), 10);
          if (!isNaN(numPart) && numPart > maxSuffix) {
            maxSuffix = numPart;
          }
        }
        const nextNum = maxSuffix + 1;
        const paddedSuffix = String(nextNum).padStart(3, '0');
        const siguienteCodigo = `${prefix}${paddedSuffix}`;

        return res.json({
          success: true,
          tipo: 'papeleria',
          caja: `CAJA #${cajaNum}`,
          siguiente_codigo: siguienteCodigo,
          numero: nextNum
        });
      }

      // Si no se especifica caja, calcular el máximo consecutivo de 4 dígitos (ej. Pape1231 -> Pape1232 o mayor)
      const allPapeResult = await pool.query(`
        SELECT id FROM papeleria WHERE id ~* '^Pape[0-9]+$'
      `);

      let maxTotal = 0;
      for (const row of allPapeResult.rows) {
        const numPart = parseInt(row.id.replace(/^Pape/i, ''), 10);
        if (!isNaN(numPart) && numPart > maxTotal) {
          maxTotal = numPart;
        }
      }

      const nextNum = maxTotal > 0 ? maxTotal + 1 : 1001;
      const siguienteCodigo = `Pape${String(nextNum).padStart(4, '0')}`;

      return res.json({
        success: true,
        tipo: 'papeleria',
        siguiente_codigo: siguienteCodigo,
        numero: nextNum
      });
    }

    if (tipo === 'mobiliario') {
      // Formato MOB{n+1} con 4 dígitos
      const mobResult = await pool.query(`
        SELECT COALESCE(MAX(NULLIF(regexp_replace(placa, '^[^0-9]*', '', 'g'), '')::int), 0) AS max_num
        FROM activos
        WHERE placa ~* '^MOB[0-9]+$'
      `);
      const nextNum = (parseInt(mobResult.rows[0]?.max_num, 10) || 0) + 1;
      const padded = String(nextNum).padStart(4, '0');
      return res.json({
        success: true,
        tipo: 'mobiliario',
        siguiente_codigo: `MOB${padded}`,
        numero: nextNum
      });
    }

    res.status(400).json({
      success: false,
      message: `Tipo de consecutivo no reconocido: "${tipo}". Tipos válidos: tecnologia, robotica, papeleria, mobiliario.`
    });
  } catch (error) {
    console.error('Error calculando consecutivo:', error.message);
    res.status(500).json({ success: false, error: error.message });
  }
});

// ==========================================
// 6. ENDPOINTS DE PAPELERÍA INSTITUCIONAL
// ==========================================

// GET /api/papeleria - Listar insumos con filtros y búsqueda
router.get('/papeleria', async (req, res) => {
  try {
    const { ubicacion_estante, caja, search, estado, condicion, sede } = req.query;

    let query = 'SELECT * FROM papeleria WHERE 1=1';
    const params = [];

    const targetCaja = ubicacion_estante || caja;
    if (targetCaja) {
      params.push(`%${targetCaja.trim().toLowerCase()}%`);
      query += ` AND LOWER(ubicacion_estante) LIKE $${params.length}`;
    }

    if (sede) {
      params.push(`%${sede.trim().toLowerCase()}%`);
      query += ` AND LOWER(sede) LIKE $${params.length}`;
    }

    if (estado) {
      params.push(estado.trim().toLowerCase());
      query += ` AND LOWER(estado) = $${params.length}`;
    }

    if (condicion) {
      params.push(condicion.trim().toLowerCase());
      query += ` AND LOWER(condicion) = $${params.length}`;
    }

    if (search) {
      params.push(`%${search.trim().toLowerCase()}%`);
      query += ` AND (LOWER(id) LIKE $${params.length} OR LOWER(material) LIKE $${params.length} OR LOWER(descripcion) LIKE $${params.length} OR LOWER(ubicacion_estante) LIKE $${params.length})`;
    }

    query += ' ORDER BY id ASC';

    const result = await pool.query(query, params);
    res.json({ success: true, count: result.rows.length, data: result.rows || [] });
  } catch (error) {
    console.error('Error al listar papelería:', error.message);
    res.status(500).json({ success: false, data: [], error: error.message });
  }
});

// GET /api/papeleria/:id - Detalle de un insumo de papelería
router.get('/papeleria/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const result = await pool.query('SELECT * FROM papeleria WHERE LOWER(id) = LOWER($1)', [id.trim()]);

    if (result.rows.length === 0) {
      return res.status(404).json({ success: false, message: `Insumo de papelería con código "${id}" no encontrado.` });
    }

    res.json({ success: true, data: result.rows[0] });
  } catch (error) {
    console.error('Error al consultar insumo de papelería:', error.message);
    res.status(500).json({ success: false, error: error.message });
  }
});

// POST /api/papeleria - Creación de nuevo insumo de papelería (Catálogo maestro: requiere Administrador)
router.post('/papeleria', requireAdminOnly, async (req, res) => {
  try {
    const {
      id,
      material,
      descripcion,
      disponible = 0,
      minimo = 5,
      sede = 'Oficina FMO',
      ubicacion_estante,
      caja,
      condicion = 'Nuevos',
      estado = 'Bueno',
      observaciones,
      responsable,
      imagen_url
    } = req.body;

    if (!material || !material.trim()) {
      return res.status(400).json({ success: false, message: 'El nombre del material es obligatorio.' });
    }

    const finalUbicacion = ubicacion_estante || caja || 'Fuera de cajas';

    // Si no viene id, calcular autoconsecutivo
    let finalId = (id || '').trim();
    if (!finalId) {
      let cajaNum = null;
      const matchCaja = finalUbicacion.match(/(\d+)/);
      if (matchCaja) cajaNum = parseInt(matchCaja[1], 10);

      if (cajaNum !== null && !isNaN(cajaNum) && cajaNum > 0) {
        const prefix = `Pape${cajaNum}`;
        const checkRes = await pool.query(`SELECT id FROM papeleria WHERE id ~* '^${prefix}[0-9]+$'`);
        let maxSuffix = 0;
        for (const row of checkRes.rows) {
          const numPart = parseInt(row.id.replace(new RegExp(`^${prefix}`, 'i'), ''), 10);
          if (!isNaN(numPart) && numPart > maxSuffix) maxSuffix = numPart;
        }
        finalId = `${prefix}${String(maxSuffix + 1).padStart(3, '0')}`;
      } else {
        const allRes = await pool.query(`SELECT id FROM papeleria WHERE id ~* '^Pape[0-9]+$'`);
        let maxTotal = 0;
        for (const row of allRes.rows) {
          const numPart = parseInt(row.id.replace(/^Pape/i, ''), 10);
          if (!isNaN(numPart) && numPart > maxTotal) maxTotal = numPart;
        }
        finalId = `Pape${String((maxTotal > 0 ? maxTotal : 1000) + 1).padStart(4, '0')}`;
      }
    }

    const query = `
      INSERT INTO papeleria (
        id, material, descripcion, disponible, minimo, sede,
        ubicacion_estante, condicion, estado, observaciones, responsable, imagen_url
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
      RETURNING *;
    `;

    const values = [
      finalId,
      material.trim(),
      descripcion ? descripcion.trim() : null,
      Math.max(0, parseInt(disponible, 10) || 0),
      Math.max(0, parseInt(minimo, 10) || 5),
      sede || 'Oficina FMO',
      finalUbicacion,
      condicion || 'Nuevos',
      estado || 'Bueno',
      observaciones ? observaciones.trim() : null,
      responsable ? responsable.trim() : null,
      normalizarImagenUrl(imagen_url) || null
    ];

    const result = await pool.query(query, values);
    const nuevoInsumo = result.rows[0];

    try {
      await registrarMovimiento(pool, {
        tipo: 'Ingreso',
        elemento_nombre: nuevoInsumo.material,
        placa_o_id: nuevoInsumo.id,
        cantidad: nuevoInsumo.disponible || 0,
        ...autorMovimiento(req),
        sede: nuevoInsumo.sede || 'Oficina FMO',
        detalles: nuevoInsumo.observaciones || 'Alta de insumo en papelería'
      });
    } catch (errHist) {
      console.warn('Aviso: no se pudo registrar auditoría de ingreso papelería:', errHist.message);
    }

    res.status(201).json({
      success: true,
      message: 'Insumo de papelería registrado exitosamente.',
      data: nuevoInsumo
    });
  } catch (error) {
    console.error('Error al registrar papelería:', error.message);
    if (error.code === '23505') {
      return res.status(409).json({ success: false, message: 'Ya existe un insumo de papelería con este código (id).' });
    }
    res.status(500).json({ success: false, error: error.message });
  }
});

// PUT /api/papeleria/:id - Actualización de ficha técnica, cantidades y ubicación física (Catálogo maestro: requiere Administrador)
router.put('/api/papeleria/:id', requireAdminOnly, async (req, res) => {
  // Manejador delegando al handler principal
  return handleUpdatePapeleria(req, res);
});

router.put('/papeleria/:id', requireAdminOnly, async (req, res) => {
  return handleUpdatePapeleria(req, res);
});

const handleUpdatePapeleria = async (req, res) => {
  try {
    const { id } = req.params;
    const {
      nuevo_id,
      id: bodyId,
      placa,
      codigo,
      material,
      descripcion,
      disponible,
      minimo,
      sede,
      ubicacion,
      ubicacion_estante,
      caja,
      condicion,
      estado,
      observaciones,
      responsable,
      imagen_url
    } = req.body;

    const targetId = (nuevo_id || bodyId || placa || codigo || '').trim();
    const finalId = targetId || id;
    const imagenNueva = normalizarImagenUrl(imagen_url);

    // Si cambió la placa / código / id, verificar que no colisione con otro
    if (targetId && targetId.toLowerCase() !== id.toLowerCase()) {
      const checkDup = await pool.query('SELECT id FROM papeleria WHERE LOWER(id) = LOWER($1)', [targetId]);
      if (checkDup.rows.length > 0) {
        return res.status(400).json({ success: false, message: `La placa o código "${targetId}" ya existe en papelería.` });
      }
    }

    const finalUbi = ubicacion_estante !== undefined ? ubicacion_estante : (caja !== undefined ? caja : null);
    const finalSede = sede !== undefined ? sede : (ubicacion !== undefined ? ubicacion : null);

    const query = `
      UPDATE papeleria
      SET
        id = COALESCE($1, id),
        material = COALESCE($2, material),
        descripcion = COALESCE($3, descripcion),
        disponible = COALESCE($4, disponible),
        minimo = COALESCE($5, minimo),
        sede = COALESCE($6, sede),
        ubicacion_estante = COALESCE($7, ubicacion_estante),
        condicion = COALESCE($8, condicion),
        estado = COALESCE($9, estado),
        observaciones = COALESCE($10, observaciones),
        responsable = COALESCE($11, responsable),
        imagen_url = CASE WHEN $13::boolean THEN $14 ELSE imagen_url END,
        updated_at = NOW()
      WHERE LOWER(id) = LOWER($12)
      RETURNING *;
    `;

    const values = [
      finalId,
      material !== undefined ? material.trim() : null,
      descripcion !== undefined ? descripcion : null,
      disponible !== undefined && disponible !== '' ? parseInt(disponible, 10) : null,
      minimo !== undefined && minimo !== '' ? parseInt(minimo, 10) : null,
      finalSede,
      finalUbi,
      condicion !== undefined ? condicion : null,
      estado !== undefined ? estado : null,
      observaciones !== undefined ? observaciones : null,
      responsable !== undefined ? responsable : null,
      id.trim(),
      imagenNueva !== undefined,
      imagenNueva ?? null
    ];

    let imagenAnterior = null;
    if (imagenNueva !== undefined) {
      const prevImg = await pool.query('SELECT imagen_url FROM papeleria WHERE LOWER(id) = LOWER($1) LIMIT 1', [id.trim()]);
      imagenAnterior = prevImg.rows[0]?.imagen_url || null;
    }

    const result = await pool.query(query, values);

    if (result.rows.length === 0) {
      return res.status(404).json({ success: false, message: `Insumo con código "${id}" no encontrado para actualizar.` });
    }

    if (imagenNueva !== undefined) {
      limpiarImagenReemplazada(imagenAnterior, result.rows[0].imagen_url);
    }

    if (targetId && targetId.toLowerCase() !== id.toLowerCase()) {
      try {
        await pool.query('UPDATE entregas_consumibles SET material_id = $1 WHERE LOWER(material_id) = LOWER($2)', [targetId, id]);
      } catch (errSync) {
        console.warn('Advertencia al sincronizar entregas_consumibles:', errSync.message);
      }
    }

    const insumoActualizado = result.rows[0];

    try {
      const esBaja = (insumoActualizado.estado || '').toLowerCase().includes('baja');
      await registrarMovimiento(pool, {
        tipo: esBaja ? 'Baja' : 'Actualización',
        elemento_nombre: insumoActualizado.material,
        placa_o_id: insumoActualizado.id,
        cantidad: insumoActualizado.disponible || 1,
        ...autorMovimiento(req),
        sede: insumoActualizado.sede || 'Oficina FMO',
        detalles: req.body?.motivo || (esBaja ? 'Insumo de papelería dado de baja' : 'Actualización de ficha/stock de papelería')
      });
    } catch (errHist) {
      console.warn('Aviso: no se pudo registrar auditoría de papelería:', errHist.message);
    }

    res.json({
      success: true,
      message: 'Insumo de papelería actualizado exitosamente.',
      data: insumoActualizado
    });
  } catch (error) {
    console.error('Error al actualizar papelería:', error.message);
    res.status(500).json({ success: false, error: error.message });
  }
};

// DELETE /api/papeleria/:id - Eliminación PERMANENTE de insumo de papelería (Catálogo maestro: requiere Administrador)
router.delete('/papeleria/:id', verifyToken, requireAdminOnly, async (req, res) => {
  const id = String(req.params.id || '').trim();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const deleted = await client.query('DELETE FROM papeleria WHERE LOWER(id) = LOWER($1) RETURNING *', [id]);
    if (deleted.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ success: false, message: `Insumo con código "${id}" no encontrado en papelería.` });
    }
    const insumo = deleted.rows[0];

    await registrarEliminacion(client, {
      elemento_nombre: insumo.material || insumo.id,
      placa_o_id: insumo.id,
      cantidad: Math.max(1, Number(insumo.disponible) || 1),
      sede: insumo.sede || 'Oficina FMO',
      detalles: `Eliminación permanente de insumo de papelería (${insumo.id}) — Unidades registradas: ${Number(insumo.disponible) || 0}. ${motivoEliminacion(req)}`,
      ...datosResponsableEliminacion(req),
    });

    await client.query('COMMIT');
    limpiarImagenDeItem(insumo);
    return res.json({
      success: true,
      deletedCount: deleted.rows.length,
      message: `Insumo ${insumo.id} eliminado permanentemente`,
      data: insumo,
    });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    return responderErrorEliminacion(res, error, 'insumo de papelería');
  } finally {
    client.release();
  }
});

// POST /api/papeleria/salida - Descontar stock e integrar con actas/remisiones de entrega (Operativo: Operador o Admin)
router.post('/papeleria/salida', requireOperadorOAdmin, async (req, res) => {
  const client = await pool.connect();
  try {
    const {
      material_id,
      item_id,
      cantidad = 1,
      responsable,
      person,
      responsable_documento,
      sede = 'Oficina FMO',
      proyecto_motivo,
      motivo = 'Salida de papelería para capacitación / aula',
      remision_id
    } = req.body;

    const finalId = (material_id || item_id || '').trim();
    const finalResponsable = (responsable || person || '').trim();
    const finalCantidad = Math.max(1, parseInt(cantidad, 10) || 1);
    const finalMotivo = (proyecto_motivo || motivo).trim();

    if (!finalId || !finalResponsable) {
      return res.status(400).json({
        success: false,
        message: 'El identificador del insumo (material_id) y el responsable son requeridos.'
      });
    }

    await client.query('BEGIN');

    // 1. Verificar insumo y bloquear fila
    const papeRes = await client.query('SELECT * FROM papeleria WHERE LOWER(id) = LOWER($1) FOR UPDATE', [finalId]);

    if (papeRes.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ success: false, message: `Insumo con código ${finalId} no encontrado en papelería.` });
    }

    const insumo = papeRes.rows[0];
    const stockActual = parseInt(insumo.disponible, 10) || 0;

    if (stockActual < finalCantidad) {
      await client.query('ROLLBACK');
      return res.status(400).json({
        success: false,
        message: `Stock insuficiente para ${insumo.material}. Solicitado: ${finalCantidad}, Disponible: ${stockActual}`
      });
    }

    // 2. Descontar stock de papelería
    const updatedPapeRes = await client.query(
      'UPDATE papeleria SET disponible = disponible - $1, updated_at = NOW() WHERE id = $2 RETURNING *',
      [finalCantidad, insumo.id]
    );

    // 3. Registrar en tabla histórica de entregas (entregas_consumibles)
    const entregaRes = await client.query(`
      INSERT INTO entregas_consumibles (
        material_id, material_nombre, cantidad, responsable,
        responsable_documento, sede, proyecto_motivo, tipo, remision_id, created_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'Consumido Papelería', $8, NOW())
      RETURNING *
    `, [
      insumo.id,
      insumo.material,
      finalCantidad,
      finalResponsable,
      responsable_documento || null,
      sede,
      finalMotivo,
      remision_id || null
    ]);

    // 4. Registrar en historial_movimientos dentro de la transacción atómica
    await registrarMovimiento(client, {
      tipo: 'Entrega',
      elemento_nombre: insumo.material,
      placa_o_id: insumo.id,
      cantidad: finalCantidad,
      responsable: finalResponsable,
      sede: sede || 'Oficina FMO',
      fecha: new Date().toISOString(),
      detalles: finalMotivo
    });

    await client.query('COMMIT');

    res.status(201).json({
      success: true,
      message: `Salida de papelería registrada: se descontaron ${finalCantidad} unidad(es) de ${insumo.material}.`,
      data: {
        insumo_actualizado: updatedPapeRes.rows[0],
        entrega_registrada: entregaRes.rows[0]
      }
    });
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('Error al registrar salida de papelería:', error.message);
    res.status(500).json({ success: false, error: error.message });
  } finally {
    client.release();
  }
});

export default router;
