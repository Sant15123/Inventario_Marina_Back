import { Router } from 'express';
import { verifyToken } from '../middleware/verifyToken.js';
import {
  listarSolicitudesCompra,
  obtenerSolicitudCompraPorId,
  crearSolicitudesCompra,
  actualizarSolicitudCompra,
  evaluarSolicitudCompra,
  registrarCompraSolicitud,
  ingresarCompraInventario,
  streamSolicitudesCompraEvents
} from '../controllers/solicitudesCompraController.js';

const router = Router();

// Todas las rutas de /api/solicitudes-compra requieren JWT válido (Authorization: Bearer <token> o ?token=)
router.use(verifyToken);

// Canal SSE en tiempo real (debe ir antes de /:id)
router.get('/events', streamSolicitudesCompraEvents);

// Listado y creación
router.get('/', listarSolicitudesCompra);
router.post('/', crearSolicitudesCompra);

// Detalle y actualización general
router.get('/:id', obtenerSolicitudCompraPorId);
router.patch('/:id', actualizarSolicitudCompra);
router.put('/:id', actualizarSolicitudCompra);

// Subrutas explícitas del flujo de Gestión de Compras
router.patch('/:id/evaluar', evaluarSolicitudCompra);
router.put('/:id/evaluar', evaluarSolicitudCompra);

router.patch('/:id/registrar-compra', registrarCompraSolicitud);
router.put('/:id/registrar-compra', registrarCompraSolicitud);

router.post('/:id/ingresar-inventario', ingresarCompraInventario);

export default router;
