import express from 'express';
import {
  getElectronica,
  getSiguientePlacaElectronica,
  getElectronicaById,
  createElectronica,
  updateElectronica,
  deleteElectronica,
} from '../controllers/electronicaController.js';

import { verifyToken } from '../middleware/verifyToken.js';
import { requireAdminOnly } from '../middleware/roles.js';

const router = express.Router();

// GET /api/equipos-electronica/siguiente-placa (debe ir antes de /:id)
router.get('/siguiente-placa', getSiguientePlacaElectronica);

// GET /api/equipos-electronica
router.get('/', getElectronica);

// GET /api/equipos-electronica/:id
router.get('/:id', getElectronicaById);

// POST /api/equipos-electronica
router.post('/', createElectronica);

// PUT /api/equipos-electronica/:id
router.put('/:id', updateElectronica);

// DELETE /api/equipos-electronica/:id
// Eliminación permanente: solo Administrador con sesión válida
router.delete('/:id', verifyToken, requireAdminOnly, deleteElectronica);

export default router;
