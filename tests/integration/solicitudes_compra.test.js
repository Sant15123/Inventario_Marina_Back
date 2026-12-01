import { jest, describe, it, expect, afterEach } from '@jest/globals';
import request from 'supertest';
import app from '../../src/app.js';
import { pool } from '../../src/db.js';
import { generateToken } from '../../src/middleware/verifyToken.js';

describe('Suite de Pruebas: /api/solicitudes-compra (Gestión de Compras)', () => {
  const adminToken = generateToken({
    id: '834a1bc6-60e3-4401-bb6e-fe3e280575e3',
    documento: '1064123987',
    nombre: 'Admin SIGA',
    email: 'admin@fmo.org',
    rol: 'administrador',
    sede: 'Medellín'
  });

  const coordToken = generateToken({
    id: 'a2222222-2222-4222-8222-222222222222',
    documento: '20202020',
    nombre: 'Coordinador STEAM',
    email: 'coord@fmo.org',
    rol: 'coordinador',
    sede: 'Medellín'
  });

  const userToken = generateToken({
    id: 'u3333333-3333-4333-8333-333333333333',
    documento: '30303030',
    nombre: 'Docente FMO',
    email: 'docente@fmo.org',
    rol: 'usuario',
    sede: 'Medellín'
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('GET /api/solicitudes-compra - debe responder 401 si falta el token Authorization', async () => {
    const res = await request(app).get('/api/solicitudes-compra');
    expect(res.status).toBe(401);
    expect(res.body.success).toBe(false);
  });

  it('GET /api/solicitudes-compra - debe responder 200 OK con [] cuando no hay filas (sin 404)', async () => {
    jest.spyOn(pool, 'query').mockResolvedValueOnce({ rows: [] });

    const res = await request(app)
      .get('/api/solicitudes-compra')
      .set('Authorization', `Bearer ${adminToken}`);

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(Array.isArray(res.body.data)).toBe(true);
    expect(res.body.data).toEqual([]);
  });

  it('GET /api/solicitudes-compra - debe devolver filas formateadas y filtrar por usuario para rol usuario', async () => {
    jest.spyOn(pool, 'query').mockResolvedValueOnce({
      rows: [
        {
          id: 10,
          usuario_id: 'u3333333-3333-4333-8333-333333333333',
          usuario_nombre: 'Docente FMO',
          sede: 'Medellín',
          categoria_destino: 'electronica',
          nombre_producto: 'Kit Arduino Uno',
          cantidad: 4,
          precio_estimado: 85000,
          justificacion: 'Taller robótica',
          estado: 'Pendiente',
          ingresado_inventario: false,
          creado_en: '2026-12-01T10:00:00.000Z'
        },
        {
          id: 11,
          usuario_id: 'otro-usuario-id',
          usuario_nombre: 'Otro Docente',
          sede: 'San Jerónimo',
          categoria_destino: 'papeleria',
          nombre_producto: 'Marcadores',
          cantidad: 10,
          precio_estimado: 15000,
          justificacion: 'Taller arte',
          estado: 'Pendiente',
          ingresado_inventario: false,
          creado_en: '2026-12-01T09:00:00.000Z'
        }
      ]
    });

    const res = await request(app)
      .get('/api/solicitudes-compra')
      .set('Authorization', `Bearer ${userToken}`);

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data).toHaveLength(1);
    expect(res.body.data[0].id).toBe(10);
    expect(res.body.data[0].categoria_destino).toBe('electronica');
    expect(res.body.data[0].is_solicitud_compra).toBe(true);
  });

  it('POST /api/solicitudes-compra - debe crear registros y forzar estado Pendiente para coordinador/usuario', async () => {
    const mockClient = {
      query: jest.fn()
        .mockResolvedValueOnce({}) // BEGIN
        .mockResolvedValueOnce({
          rows: [{
            id: 25,
            usuario_id: 'a2222222-2222-4222-8222-222222222222',
            usuario_nombre: 'Coordinador STEAM',
            solicitante_nombre: 'Coordinador STEAM',
            sede: 'Medellín',
            categoria_destino: 'consumibles',
            nombre_producto: 'Filamento PLA',
            cantidad: 3,
            cantidad_solicitada: 3,
            cantidad_aprobada: 3,
            precio_estimado: 75000,
            valor_estimado_compra: 225000,
            justificacion: 'Impresión 3D',
            estado: 'Pendiente',
            ingresado_inventario: false,
            items: []
          }]
        })
        .mockResolvedValueOnce({}), // COMMIT
      release: jest.fn()
    };
    jest.spyOn(pool, 'connect').mockResolvedValueOnce(mockClient);

    const res = await request(app)
      .post('/api/solicitudes-compra')
      .set('Authorization', `Bearer ${coordToken}`)
      .send({
        registros: [{
          nombre_producto: 'Filamento PLA',
          cantidad: 3,
          precio_estimado: 75000,
          categoria_destino: 'consumibles',
          justificacion: 'Impresión 3D',
          estado: 'Aprobada' // Debe ser ignorado y forzado a 'Pendiente'
        }]
      });

    expect(res.status).toBe(201);
    expect(res.body.success).toBe(true);
    expect(res.body.data).toHaveLength(1);
    expect(res.body.data[0].estado).toBe('Pendiente');
    expect(mockClient.release).toHaveBeenCalled();
  });

  it('PATCH /api/solicitudes-compra/:id/evaluar y /:id/registrar-compra - deben actualizar y responder 200', async () => {
    jest.spyOn(pool, 'query').mockResolvedValueOnce({
      rows: [{
        id: 25,
        usuario_nombre: 'Docente FMO',
        sede: 'Medellín',
        categoria_destino: 'consumibles',
        nombre_producto: 'Filamento PLA',
        cantidad: 3,
        cantidad_aprobada: 2,
        estado: 'Aprobada',
        evaluado_por: 'Coordinador STEAM',
        observaciones_coordinador: 'Aprobado parcialmente'
      }]
    });

    const evalRes = await request(app)
      .patch('/api/solicitudes-compra/25/evaluar')
      .set('Authorization', `Bearer ${coordToken}`)
      .send({
        estado: 'Aprobada',
        cantidad_aprobada: 2,
        observaciones_coordinador: 'Aprobado parcialmente'
      });

    expect(evalRes.status).toBe(200);
    expect(evalRes.body.success).toBe(true);
    expect(evalRes.body.data.estado).toBe('Aprobada');

    jest.spyOn(pool, 'query').mockResolvedValueOnce({
      rows: [{
        id: 25,
        usuario_nombre: 'Docente FMO',
        sede: 'Medellín',
        categoria_destino: 'consumibles',
        nombre_producto: 'Filamento PLA',
        estado: 'Comprada',
        proveedor: 'Tienda STEAM SAS',
        numero_factura_orden: 'FAC-1001',
        valor_final_compra: 150000
      }]
    });

    const regRes = await request(app)
      .patch('/api/solicitudes-compra/25/registrar-compra')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        proveedor: 'Tienda STEAM SAS',
        numero_factura_orden: 'FAC-1001',
        valor_final_compra: 150000
      });

    expect(regRes.status).toBe(200);
    expect(regRes.body.success).toBe(true);
    expect(regRes.body.data.estado).toBe('Comprada');
    expect(regRes.body.data.proveedor).toBe('Tienda STEAM SAS');
  });

  it('PATCH /api/solicitudes-compra/:id - debe rechazar con 403 si el rol es usuario', async () => {
    const res = await request(app)
      .patch('/api/solicitudes-compra/25')
      .set('Authorization', `Bearer ${userToken}`)
      .send({ estado: 'Aprobada' });

    expect(res.status).toBe(403);
    expect(res.body.success).toBe(false);
  });

  it('POST /api/solicitudes-compra/:id/ingresar-inventario - debe marcar ingresado_inventario en true', async () => {
    const mockClient = {
      query: jest.fn()
        .mockResolvedValueOnce({}) // BEGIN
        .mockResolvedValueOnce({
          rows: [{
            id: 25,
            usuario_nombre: 'Docente FMO',
            sede: 'Medellín',
            categoria_destino: 'consumibles',
            nombre_producto: 'Filamento PLA',
            estado: 'Comprada',
            ingresado_inventario: true
          }]
        })
        .mockResolvedValueOnce({}), // COMMIT
      release: jest.fn()
    };
    jest.spyOn(pool, 'connect').mockResolvedValueOnce(mockClient);

    const res = await request(app)
      .post('/api/solicitudes-compra/25/ingresar-inventario')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ ingresado_inventario: true });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.ingresado_inventario).toBe(true);
    expect(mockClient.release).toHaveBeenCalled();
  });
});
