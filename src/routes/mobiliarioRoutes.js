import express from 'express';
import {
  getMobiliario,
  getMobiliarioById,
  getSiguientePlacaMobiliario,
  createMobiliario,
  updateMobiliario,
  deleteMobiliario
} from '../controllers/mobiliarioController.js';

import { verifyToken } from '../middleware/verifyToken.js';
import { requireAdminOnly } from '../middleware/roles.js';

const router = express.Router();

// GET /api/mobiliario/siguiente-placa (debe ir antes de /:id)
router.get('/siguiente-placa', getSiguientePlacaMobiliario);

// GET /api/mobiliario
router.get('/', getMobiliario);

// GET /api/mobiliario/:id (soporta UUID o placa)
router.get('/:id', getMobiliarioById);

// POST /api/mobiliario
router.post('/', createMobiliario);

// PUT /api/mobiliario/:id
router.put('/:id', updateMobiliario);

// DELETE /api/mobiliario/:id
// Eliminación permanente: solo Administrador con sesión válida
router.delete('/:id', verifyToken, requireAdminOnly, deleteMobiliario);

export default router;
