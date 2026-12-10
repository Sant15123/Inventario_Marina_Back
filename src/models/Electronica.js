import { pool } from '../db.js';
import { normalizarImagenUrl } from '../services/inventarioImagenes.service.js';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const ElectronicaModel = {
  /**
   * Obtiene todos los equipos de electrónica con filtros opcionales
   */
  async findAll({ sede, subcategoria, area_asignada, estado, search } = {}) {
    let query = `
      SELECT
        id,
        placa,
        nombre,
        subcategoria,
        marca,
        modelo,
        serial,
        cantidad,
        condicion,
        estado,
        area_asignada,
        sede,
        ubicacion,
        responsable,
        fecha_adquisicion,
        valor_estimado,
        observaciones,
        imagen_url,
        created_at,
        updated_at
      FROM equipos_electronica
      WHERE 1=1
    `;
    const params = [];

    if (sede && sede !== 'todas' && sede !== 'TODAS') {
      params.push(sede.trim());
      query += ` AND LOWER(COALESCE(sede, '')) = LOWER($${params.length})`;
    }

    if (subcategoria && subcategoria !== 'todas' && subcategoria !== 'TODAS') {
      params.push(subcategoria.trim());
      query += ` AND LOWER(COALESCE(subcategoria, '')) = LOWER($${params.length})`;
    }

    if (area_asignada && area_asignada !== 'todas' && area_asignada !== 'TODAS') {
      params.push(area_asignada.trim());
      query += ` AND LOWER(COALESCE(area_asignada, '')) = LOWER($${params.length})`;
    }

    if (estado && estado !== 'todos' && estado !== 'TODOS') {
      params.push(estado.trim());
      query += ` AND LOWER(COALESCE(estado, '')) = LOWER($${params.length})`;
    }

    if (search && search.trim()) {
      params.push(`%${search.trim().toLowerCase()}%`);
      const pIdx = params.length;
      query += ` AND (
        LOWER(placa) LIKE $${pIdx} OR
        LOWER(nombre) LIKE $${pIdx} OR
        LOWER(COALESCE(subcategoria, '')) LIKE $${pIdx} OR
        LOWER(COALESCE(marca, '')) LIKE $${pIdx} OR
        LOWER(COALESCE(modelo, '')) LIKE $${pIdx} OR
        LOWER(COALESCE(serial, '')) LIKE $${pIdx} OR
        LOWER(COALESCE(ubicacion, '')) LIKE $${pIdx} OR
        LOWER(COALESCE(responsable, '')) LIKE $${pIdx} OR
        LOWER(COALESCE(observaciones, '')) LIKE $${pIdx}
      )`;
    }

    query += ' ORDER BY created_at DESC, placa DESC';

    const result = await pool.query(query, params);
    return result.rows;
  },

  /**
   * Busca un equipo de electrónica por UUID o por placa (case-insensitive)
   */
  async findByIdOrPlaca(idOrPlaca) {
    const raw = String(idOrPlaca || '').trim();
    if (!raw) return null;

    if (UUID_REGEX.test(raw)) {
      const byId = await pool.query('SELECT * FROM equipos_electronica WHERE id = $1 LIMIT 1', [raw]);
      if (byId.rows[0]) return byId.rows[0];
    }

    const byPlaca = await pool.query(
      'SELECT * FROM equipos_electronica WHERE LOWER(placa) = LOWER($1) LIMIT 1',
      [raw]
    );
    return byPlaca.rows[0] || null;
  },

  /**
   * Busca un equipo de electrónica por su placa
   */
  async findByPlaca(placa) {
    const raw = String(placa || '').trim();
    if (!raw) return null;
    const result = await pool.query(
      'SELECT * FROM equipos_electronica WHERE LOWER(placa) = LOWER($1) LIMIT 1',
      [raw]
    );
    return result.rows[0] || null;
  },

  /**
   * Calcula la siguiente placa correlativa ELE-FMO-XXX
   */
  async getSiguientePlaca() {
    const result = await pool.query(
      "SELECT placa FROM equipos_electronica WHERE placa ILIKE 'ELE-FMO-%' ORDER BY placa DESC"
    );

    let maxNum = 0;
    for (const row of result.rows) {
      const match = String(row.placa || '').match(/ELE-FMO-(\d+)/i);
      if (match && match[1]) {
        const num = parseInt(match[1], 10);
        if (num > maxNum) maxNum = num;
      }
    }

    const nextNum = maxNum + 1;
    const formatted = String(nextNum).padStart(3, '0');
    return {
      placa: `ELE-FMO-${formatted}`,
      numero: nextNum,
    };
  },

  /**
   * Registra un nuevo equipo de electrónica
   */
  async create(data) {
    const {
      placa,
      nombre,
      subcategoria = 'Instrumentación',
      marca = '',
      modelo = '',
      serial = '',
      cantidad = 1,
      condicion = 'Bueno',
      estado = 'Disponible',
      area_asignada = 'Robótica',
      sede = 'Medellín',
      ubicacion = 'Laboratorio de Robótica',
      responsable = null,
      fecha_adquisicion = null,
      valor_estimado = 0,
      observaciones = '',
      imagen_url = null,
    } = data;

    const query = `
      INSERT INTO equipos_electronica (
        placa,
        nombre,
        subcategoria,
        marca,
        modelo,
        serial,
        cantidad,
        condicion,
        estado,
        area_asignada,
        sede,
        ubicacion,
        responsable,
        fecha_adquisicion,
        valor_estimado,
        observaciones,
        imagen_url,
        updated_at
      )
      VALUES (
        $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13,
        COALESCE($14::date, CURRENT_DATE),
        COALESCE($15::numeric, 0),
        $16,
        $17,
        NOW()
      )
      RETURNING *
    `;

    const values = [
      String(placa).trim(),
      String(nombre).trim(),
      subcategoria ? String(subcategoria).trim() : 'Instrumentación',
      marca ? String(marca).trim() : '',
      modelo ? String(modelo).trim() : '',
      serial ? String(serial).trim() : '',
      Math.max(1, parseInt(cantidad, 10) || 1),
      condicion ? String(condicion).trim() : 'Bueno',
      estado ? String(estado).trim() : 'Disponible',
      area_asignada ? String(area_asignada).trim() : 'Robótica',
      sede ? String(sede).trim() : 'Medellín',
      ubicacion ? String(ubicacion).trim() : 'Laboratorio de Robótica',
      responsable ? String(responsable).trim() : null,
      fecha_adquisicion || null,
      valor_estimado !== undefined && valor_estimado !== null && valor_estimado !== '' ? Number(valor_estimado) || 0 : 0,
      observaciones ? String(observaciones).trim() : '',
      normalizarImagenUrl(imagen_url) || null,
    ];

    const result = await pool.query(query, values);
    return result.rows[0];
  },

  /**
   * Actualiza un equipo de electrónica por UUID o placa
   */
  async update(idOrPlaca, data) {
    const existente = await this.findByIdOrPlaca(idOrPlaca);
    if (!existente) return null;

    const fields = [];
    const values = [];
    const allowed = [
      'placa',
      'nombre',
      'subcategoria',
      'marca',
      'modelo',
      'serial',
      'cantidad',
      'condicion',
      'estado',
      'area_asignada',
      'sede',
      'ubicacion',
      'responsable',
      'fecha_adquisicion',
      'valor_estimado',
      'observaciones',
      'imagen_url',
    ];

    allowed.forEach((key) => {
      if (data[key] !== undefined) {
        let val = data[key];
        if (key === 'imagen_url') {
          val = normalizarImagenUrl(val);
          if (val === undefined) return;
        }
        if (key === 'cantidad') {
          val = Math.max(1, parseInt(val, 10) || 1);
        } else if (key === 'fecha_adquisicion' && val === '') {
          val = null;
        } else if (key === 'valor_estimado') {
          val = val === '' || val === null ? 0 : Number(val) || 0;
        }
        values.push(val);
        fields.push(`${key} = $${values.length}`);
      }
    });

    if (fields.length === 0) {
      return existente;
    }

    fields.push('updated_at = NOW()');
    values.push(existente.id);

    const query = `
      UPDATE equipos_electronica
      SET ${fields.join(', ')}
      WHERE id = $${values.length}
      RETURNING *
    `;

    const result = await pool.query(query, values);
    return result.rows[0] || null;
  },

  /**
   * Marca un equipo de electrónica como dado de baja
   */
  async markBaja(idOrPlaca, motivo = 'Baja de equipo') {
    const existente = await this.findByIdOrPlaca(idOrPlaca);
    if (!existente) return null;

    const result = await pool.query(
      `UPDATE equipos_electronica
       SET estado = 'Baja',
           observaciones = CASE WHEN COALESCE($2, '') <> '' THEN $2 ELSE observaciones END,
           updated_at = NOW()
       WHERE id = $1
       RETURNING *`,
      [existente.id, String(motivo || '').trim()]
    );
    return result.rows[0] || null;
  },

  /**
   * Elimina PERMANENTEMENTE un equipo de electrónica (DELETE físico).
   * Si se pasa un cliente de transacción se usa ese; si no, el pool.
   */
  async deletePermanente(idOrPlaca, client = null) {
    const existente = await this.findByIdOrPlaca(idOrPlaca);
    if (!existente) return null;
    const executor = client || pool;
    const result = await executor.query(
      'DELETE FROM equipos_electronica WHERE id = $1 RETURNING *',
      [existente.id]
    );
    return result.rows[0] || null;
  },
};

export default ElectronicaModel;
