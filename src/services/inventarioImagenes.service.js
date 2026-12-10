/**
 * Fotos principales de los ítems de inventario (SIGA-FMO)
 *
 * Las imágenes viven en el bucket público "inventario-imagenes" de Supabase Storage.
 * Solo este servidor sube y borra archivos (con SUPABASE_SERVICE_ROLE_KEY); en la base
 * de datos se guarda únicamente la URL pública en la columna imagen_url.
 */
import { supabaseAdmin } from '../config/supabase.js';

export const BUCKET_IMAGENES = 'inventario-imagenes';
export const TAMANO_MAXIMO_IMAGEN = 5 * 1024 * 1024; // 5 MB

export const TIPOS_IMAGEN_PERMITIDOS = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
};

// Carpetas válidas dentro del bucket (una por módulo de inventario)
export const MODULOS_IMAGEN = ['activos', 'equipos_electronica', 'consumibles', 'papeleria', 'mobiliario'];

const ALIAS_MODULOS = {
  activos: 'activos',
  activo: 'activos',
  equipos: 'activos',
  equipo: 'activos',
  tecnologia: 'activos',
  equipos_electronica: 'equipos_electronica',
  'equipos-electronica': 'equipos_electronica',
  electronica: 'equipos_electronica',
  consumibles: 'consumibles',
  consumible: 'consumibles',
  robotica: 'consumibles',
  papeleria: 'papeleria',
  mobiliario: 'mobiliario',
};

const RUTA_VALIDA = /^(activos|equipos_electronica|consumibles|papeleria|mobiliario)\/[A-Za-z0-9][A-Za-z0-9._-]{0,150}$/;

export const normalizarModulo = (modulo) => {
  const clave = String(modulo || '')
    .trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '');
  return ALIAS_MODULOS[clave] || null;
};

export const sanearCodigo = (codigo) => {
  const limpio = String(codigo || '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^A-Za-z0-9_-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[-_]+|[-_]+$/g, '')
    .slice(0, 60);
  return limpio || 'item';
};

/**
 * Comprueba la firma real del archivo (no basta con el mimetype que envía el navegador).
 */
export const coincideFirmaImagen = (buffer, mimetype) => {
  if (!buffer || buffer.length < 12) return false;
  if (mimetype === 'image/jpeg') {
    return buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  }
  if (mimetype === 'image/png') {
    return buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  }
  if (mimetype === 'image/webp') {
    return buffer.subarray(0, 4).toString('ascii') === 'RIFF' && buffer.subarray(8, 12).toString('ascii') === 'WEBP';
  }
  return false;
};

const hostSupabase = () => {
  try {
    return new URL(process.env.SUPABASE_URL || 'https://maaggiefwtdtwhzmazau.supabase.co').host.toLowerCase();
  } catch {
    return null;
  }
};

/**
 * Devuelve la ruta interna del objeto ("modulo/archivo.webp") si la URL o ruta
 * pertenece al bucket inventario-imagenes de este proyecto. En cualquier otro caso, null.
 */
export const extraerRutaImagen = (urlOPath) => {
  if (typeof urlOPath !== 'string') return null;
  const valor = urlOPath.trim();
  if (!valor || valor.length > 2048) return null;

  let ruta = null;
  if (/^https?:\/\//i.test(valor)) {
    let url;
    try {
      url = new URL(valor);
    } catch {
      return null;
    }
    if (url.host.toLowerCase() !== hostSupabase()) return null;
    const prefijo = `/storage/v1/object/public/${BUCKET_IMAGENES}/`;
    if (!url.pathname.startsWith(prefijo)) return null;
    try {
      ruta = decodeURIComponent(url.pathname.slice(prefijo.length));
    } catch {
      return null;
    }
  } else {
    ruta = valor.replace(/^\/+/, '');
    if (ruta.startsWith(`${BUCKET_IMAGENES}/`)) {
      ruta = ruta.slice(BUCKET_IMAGENES.length + 1);
    }
  }

  if (!ruta || ruta.includes('..') || ruta.includes('\\') || !RUTA_VALIDA.test(ruta)) return null;
  return ruta;
};

/**
 * Normaliza el valor de imagen_url recibido en un POST/PUT.
 * - undefined → no se toca la columna
 * - null o '' → se quita la foto
 * - URL del bucket → se guarda
 * - cualquier otra cosa (Base64, URLs externas) → se ignora (undefined)
 */
export const normalizarImagenUrl = (valor) => {
  if (valor === undefined) return undefined;
  if (valor === null) return null;
  const texto = String(valor).trim();
  if (!texto) return null;
  if (!extraerRutaImagen(texto) || !/^https?:\/\//i.test(texto)) {
    console.warn('Aviso: imagen_url ignorada porque no pertenece al bucket de inventario.');
    return undefined;
  }
  return texto;
};

export const subirImagenInventario = async ({ buffer, mimetype, modulo, codigo }) => {
  const carpeta = normalizarModulo(modulo);
  const ext = TIPOS_IMAGEN_PERMITIDOS[mimetype];
  if (!carpeta || !ext) {
    throw new Error('Módulo o tipo de imagen no válido.');
  }

  const path = `${carpeta}/${sanearCodigo(codigo)}-${Date.now()}.${ext}`;
  const { error } = await supabaseAdmin.storage.from(BUCKET_IMAGENES).upload(path, buffer, {
    contentType: mimetype,
    cacheControl: '31536000',
    upsert: false,
  });
  if (error) {
    throw new Error(`No se pudo subir la imagen a Storage: ${error.message}`);
  }

  const { data } = supabaseAdmin.storage.from(BUCKET_IMAGENES).getPublicUrl(path);
  return { url: data?.publicUrl, path };
};

/**
 * Borra un archivo del bucket. Nunca lanza error: si el archivo ya no existe
 * o Storage no responde, solo deja un aviso en consola.
 */
export const eliminarImagenInventario = async (urlOPath) => {
  const path = extraerRutaImagen(urlOPath);
  if (!path) return { eliminado: false, path: null };
  try {
    const { data, error } = await supabaseAdmin.storage.from(BUCKET_IMAGENES).remove([path]);
    if (error) {
      console.warn(`Aviso: no se pudo borrar la imagen ${path}:`, error.message);
      return { eliminado: false, path };
    }
    return { eliminado: Array.isArray(data) && data.length > 0, path };
  } catch (err) {
    console.warn(`Aviso: no se pudo borrar la imagen ${path}:`, err.message);
    return { eliminado: false, path };
  }
};

/**
 * Tras actualizar un ítem: si la foto cambió o se quitó, borra la anterior del bucket.
 * Se ejecuta en segundo plano para no retrasar ni hacer fallar la respuesta.
 */
export const limpiarImagenReemplazada = (anterior, nueva) => {
  if (!anterior || anterior === nueva) return;
  eliminarImagenInventario(anterior).catch(() => {});
};

/**
 * Tras eliminar un ítem: borra su foto del bucket en segundo plano.
 */
export const limpiarImagenDeItem = (item) => {
  if (item?.imagen_url) {
    eliminarImagenInventario(item.imagen_url).catch(() => {});
  }
};
