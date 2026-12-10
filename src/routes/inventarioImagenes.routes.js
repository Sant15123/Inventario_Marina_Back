import express from 'express';
import multer from 'multer';
import { requireOperadorOAdmin } from '../middleware/roles.js';
import {
  TAMANO_MAXIMO_IMAGEN,
  TIPOS_IMAGEN_PERMITIDOS,
  coincideFirmaImagen,
  eliminarImagenInventario,
  extraerRutaImagen,
  normalizarModulo,
  subirImagenInventario,
} from '../services/inventarioImagenes.service.js';

const router = express.Router();

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: TAMANO_MAXIMO_IMAGEN, files: 1 },
  fileFilter: (req, file, cb) => {
    if (!TIPOS_IMAGEN_PERMITIDOS[file.mimetype]) {
      const err = new Error('Formato no permitido. Usa una imagen JPG, PNG o WEBP.');
      err.code = 'TIPO_NO_PERMITIDO';
      return cb(err);
    }
    return cb(null, true);
  },
});

const recibirArchivo = (req, res, next) => {
  upload.single('file')(req, res, (err) => {
    if (!err) return next();
    if (err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE') {
      return res.status(413).json({ success: false, message: 'La imagen supera el límite de 5 MB.' });
    }
    if (err.code === 'TIPO_NO_PERMITIDO') {
      return res.status(415).json({ success: false, message: err.message });
    }
    return res.status(400).json({ success: false, message: `No se pudo leer la imagen: ${err.message}` });
  });
};

// POST /api/inventario/imagen (multipart/form-data: file, modulo, codigo)
router.post('/imagen', requireOperadorOAdmin, recibirArchivo, async (req, res) => {
  try {
    const file = req.file;
    if (!file || !file.buffer || file.size === 0) {
      return res.status(400).json({ success: false, message: 'No se recibió ninguna imagen (campo "file").' });
    }

    const modulo = normalizarModulo(req.body?.modulo);
    if (!modulo) {
      return res.status(400).json({
        success: false,
        message: 'Módulo no válido. Usa activos, equipos_electronica, consumibles, papeleria o mobiliario.',
      });
    }

    if (!coincideFirmaImagen(file.buffer, file.mimetype)) {
      return res.status(415).json({ success: false, message: 'El archivo no es una imagen JPG, PNG o WEBP válida.' });
    }

    const { url, path } = await subirImagenInventario({
      buffer: file.buffer,
      mimetype: file.mimetype,
      modulo,
      codigo: req.body?.codigo,
    });

    return res.status(201).json({ success: true, url, path });
  } catch (error) {
    console.error('Error al subir imagen de inventario:', error.message);
    return res.status(502).json({ success: false, message: error.message || 'No se pudo subir la imagen.' });
  }
});

// DELETE /api/inventario/imagen  body: { url } o { path }
router.delete('/imagen', requireOperadorOAdmin, async (req, res) => {
  const objetivo = req.body?.url ?? req.body?.path;
  const path = extraerRutaImagen(objetivo);
  if (!path) {
    return res.status(400).json({
      success: false,
      message: 'La URL o ruta indicada no pertenece al bucket de imágenes del inventario.',
    });
  }

  const resultado = await eliminarImagenInventario(path);
  return res.json({ success: true, eliminado: resultado.eliminado, path });
});

export default router;
