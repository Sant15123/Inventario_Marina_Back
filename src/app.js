import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import morgan from 'morgan';
import dotenv from 'dotenv';

import { errorHandler } from './middleware/errorHandler.js';
import { notFound } from './middleware/notFound.js';
import inventoryRoutes from './routes/inventory.routes.js';
import apiRoutes from './routes/api.routes.js';
import authRoutes from './routes/auth.js';
import sedesRoutes from './routes/sedes.routes.js';
import dashboardRoutes from './routes/dashboard.routes.js';
import mobiliarioRoutes from './routes/mobiliarioRoutes.js';
import electronicaRoutes from './routes/electronicaRoutes.js';
import solicitudesCompraRoutes from './routes/solicitudesCompra.routes.js';
import inventarioImagenesRoutes from './routes/inventarioImagenes.routes.js';
import contenedoresRoutes from './routes/contenedores.routes.js';
import { requireSession } from './middleware/requireSession.js';
import { contextoHistorial } from './services/contextoHistorial.js';
import { getEstadoTokenSupabase } from './middleware/verifyToken.js';
import { exigeCambioPassword } from './services/passwordPolicy.js';

dotenv.config();

const app = express();

app.use(helmet());
app.use(cors({ origin: true, credentials: true }));
if (process.env.NODE_ENV !== 'test') {
  app.use(morgan('dev'));
}
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
// Registra qué movimientos del historial escribe cada petición (evita duplicados en el frontend)
app.use(contextoHistorial);

// Healthcheck
app.get('/health', (req, res) => {
  res.json({ status: 'OK', timestamp: new Date().toISOString() });
});

app.get('/api/health', (req, res) => {
  res.json({
    status: 'OK',
    timestamp: new Date().toISOString(),
    // 'ok' = el servidor emite tokens de Supabase válidos (requisito para activar las reglas RLS)
    supabase_token: getEstadoTokenSupabase(),
    // true = se exige cambiar contraseñas iniciales o genéricas al iniciar sesión
    exigir_cambio_password: exigeCambioPassword(),
  });
});

// Rutas de autenticación (/api/auth)
app.use('/api/auth', authRoutes);

// A partir de aquí toda la API exige sesión válida (salvo la ficha pública del QR)
app.use('/api', requireSession);

// Rutas de dashboard y KPIs (/api/dashboard)
app.use('/api/dashboard', dashboardRoutes);

// Rutas de mobiliario (/api/mobiliario)
app.use('/api/mobiliario', mobiliarioRoutes);

// Rutas de equipos de electrónica (/api/equipos-electronica)
app.use('/api/equipos-electronica', electronicaRoutes);

// Fotos principales de los ítems (/api/inventario/imagen)
app.use('/api/inventario', inventarioImagenesRoutes);

// Catálogo de contenedores de estante (ubicaciones tipo D3-4.3)
app.use('/api/contenedores', contenedoresRoutes);

// Rutas de gestión de compras (/api/solicitudes-compra)
app.use('/api/solicitudes-compra', solicitudesCompraRoutes);

// Rutas directas para el frontend (/api/activos, /api/consumibles, /api/prestamos)
app.use('/api', apiRoutes);
app.use('/api/sedes', sedesRoutes);

// Rutas previas de inventario (/api/inventory)
app.use('/api/inventory', inventoryRoutes);

app.use(notFound);
app.use(errorHandler);

export default app;
