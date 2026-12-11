/**
 * UTILIDADES DE NOMENCLATURA, GENERACIÓN EN LOTE Y NORMALIZACIÓN DE CONTENEDORES DE ESTANTE (SIGA-FMO)
 * Formato estandarizado: [Estante][Fila] o [Estante][Fila]-[Columna].[Caja] (ej. D3-4.3)
 * Módulo ESM puro sin dependencias de navegador (importable en Frontend y Backend Express).
 */

export const ESTANTES_VALIDOS = ['A', 'B', 'C', 'D', 'E', 'F', 'G'];
export const FILAS_VALIDAS = [1, 2, 3, 4, 5, 6];
export const COLUMNAS_SUGERIDAS = [1, 2, 3, 4, 5, 6, 7, 8];
export const CAJAS_SUGERIDAS = [1, 2, 3, 4, 5];
export const MAX_LOTE_CONTENEDORES = 150;

const UBICACION_EXACT_REGEX =
  /^\s*([A-Ga-g])\s*([1-6])(?:\s*-\s*([1-9]\d*)(?:\s*\.\s*([1-9]\d*))?)?\s*$/;

const UBICACION_PREFIX_REGEX =
  /^\s*([A-Ga-g])\s*([1-6])(?:\s*-\s*([1-9]\d*)(?:\s*\.\s*([1-9]\d*))?)?(?=\s+|$)/;

/**
 * Parsea una ubicación si cumple la nomenclatura oficial [Estante][Fila](-[Columna](.[Caja]))?.
 * Tolerante a espacios y minúsculas (ej. "D3 - 4.3", "d 3 - 4 . 3").
 * Retorna null para ubicaciones especiales o heredadas (ej. "D6 - Caja Transparente...").
 */
export function parseUbicacionEstante(valor) {
  if (valor === undefined || valor === null) return null;
  const raw = String(valor);
  const match = raw.match(UBICACION_EXACT_REGEX);
  if (!match) return null;

  const estante = match[1].toUpperCase();
  const fila = parseInt(match[2], 10);
  const columna = match[3] ? parseInt(match[3], 10) : null;
  const caja = columna && match[4] ? parseInt(match[4], 10) : null;

  return { estante, fila, columna, caja };
}

/**
 * Formatea un objeto { estante, fila, columna, caja } al código compacto sin espacios y en mayúscula.
 * Ej: D3, D3-4, D3-4.3. Ignora caja si no existe columna.
 */
export function formatUbicacionEstante({ estante, fila, columna = null, caja = null } = {}) {
  const est = String(estante || '').trim().toUpperCase();
  const f = parseInt(fila, 10);
  if (!ESTANTES_VALIDOS.includes(est) || !Number.isInteger(f) || f < 1 || f > 6) {
    return '';
  }

  let code = `${est}${f}`;
  const col = columna !== undefined && columna !== null && columna !== '' ? parseInt(columna, 10) : null;
  if (Number.isInteger(col) && col >= 1) {
    code += `-${col}`;
    const caj = caja !== undefined && caja !== null && caja !== '' ? parseInt(caja, 10) : null;
    if (Number.isInteger(caj) && caj >= 1) {
      code += `.${caj}`;
    }
  }
  return code;
}

/**
 * Normaliza cualquier cadena de ubicación de estante/contenedor:
 * - Si cumple el patrón oficial: devuelve el código compacto (D3 - 4.3 -> D3-4.3).
 * - Si no lo cumple: recorta extremos, colapsa espacios múltiples y corrige prefijos con espacios
 *   (ej. "D3 - 4.3 Caja azul" -> "D3-4.3 Caja azul", "D 3 Caja" -> "D3 Caja").
 */
export function normalizeUbicacionEstante(valor) {
  if (valor === undefined || valor === null) return '';
  const raw = String(valor);
  if (!raw.trim()) return '';

  const parsed = parseUbicacionEstante(raw);
  if (parsed) {
    return formatUbicacionEstante(parsed);
  }

  let cleaned = raw.trim().replace(/\s+/g, ' ');
  const prefixMatch = cleaned.match(UBICACION_PREFIX_REGEX);
  if (prefixMatch && prefixMatch[0]) {
    const rest = cleaned.slice(prefixMatch[0].length).trim();
    // Evitar unir si lo que sigue empieza por "-" seguido de texto (ej. "D6 - Caja Transparente")
    if (!rest.startsWith('-')) {
      const formattedPrefix = formatUbicacionEstante({
        estante: prefixMatch[1],
        fila: prefixMatch[2],
        columna: prefixMatch[3] || null,
        caja: prefixMatch[4] || null,
      });
      if (formattedPrefix) {
        cleaned = rest ? `${formattedPrefix} ${rest}` : formattedPrefix;
      }
    } else {
      const formattedBase = formatUbicacionEstante({
        estante: prefixMatch[1],
        fila: prefixMatch[2],
        columna: prefixMatch[3] || null,
        caja: prefixMatch[4] || null,
      });
      const tail = rest.replace(/^-\s*/, '').trim();
      cleaned = tail ? `${formattedBase} - ${tail}` : formattedBase;
    }
  }

  return cleaned;
}

/**
 * Indica si un valor de ubicación no vacío requiere normalización de espacios/mayúsculas.
 */
export function needsUbicacionNormalization(valor) {
  const raw = String(valor ?? '');
  if (!raw.trim()) return false;
  return raw !== normalizeUbicacionEstante(raw);
}

/**
 * Calcula la cantidad total de contenedores que generará una configuración en lote.
 */
export function calculateLoteCount({ filaInicio = 1, filaFin = 1, columnas = null, cajas = null } = {}) {
  const fStart = Math.max(1, Math.min(6, parseInt(filaInicio, 10) || 1));
  const fEnd = Math.max(fStart, Math.min(6, parseInt(filaFin ?? filaInicio, 10) || fStart));
  const totalFilas = fEnd - fStart + 1;

  const colCount = columnas !== undefined && columnas !== null && columnas !== '' && Number(columnas) > 0
    ? parseInt(columnas, 10)
    : 0;
  const cajaCount = colCount > 0 && cajas !== undefined && cajas !== null && cajas !== '' && Number(cajas) > 0
    ? parseInt(cajas, 10)
    : 0;

  if (colCount === 0) return totalFilas;
  if (cajaCount === 0) return totalFilas * colCount;
  return totalFilas * colCount * cajaCount;
}

/**
 * Genera el arreglo ordenado de objetos de contenedores para creación en lote.
 * Lanza un error si supera MAX_LOTE_CONTENEDORES (150).
 */
export function generateContenedoresLote({
  estante = 'D',
  filaInicio = 1,
  filaFin = 1,
  columnas = null,
  cajas = null,
  sede = 'Medellín',
  etiqueta = '',
} = {}) {
  const est = String(estante || '').trim().toUpperCase();
  if (!ESTANTES_VALIDOS.includes(est)) {
    throw new Error('Estante inválido. Debe estar entre A y G.');
  }

  const fStart = parseInt(filaInicio, 10);
  const fEnd = parseInt(filaFin ?? filaInicio, 10);
  if (!Number.isInteger(fStart) || fStart < 1 || fStart > 6 || !Number.isInteger(fEnd) || fEnd < fStart || fEnd > 6) {
    throw new Error('El rango de filas debe estar entre 1 y 6 (Desde ≤ Hasta).');
  }

  const colCount = columnas !== undefined && columnas !== null && columnas !== '' && Number(columnas) > 0
    ? parseInt(columnas, 10)
    : 0;
  const cajaCount = colCount > 0 && cajas !== undefined && cajas !== null && cajas !== '' && Number(cajas) > 0
    ? parseInt(cajas, 10)
    : 0;

  if (colCount < 0 || cajaCount < 0) {
    throw new Error('La cantidad de columnas y cajas debe ser positiva.');
  }

  const total = calculateLoteCount({ filaInicio: fStart, filaFin: fEnd, columnas: colCount, cajas: cajaCount });
  if (total > MAX_LOTE_CONTENEDORES) {
    throw new Error(`El lote genera ${total} contenedores y supera el máximo permitido de ${MAX_LOTE_CONTENEDORES} por operación.`);
  }

  const cleanSede = String(sede || 'Medellín').trim() || 'Medellín';
  const cleanEtiqueta = String(etiqueta || '').trim() || null;
  const list = [];

  for (let fila = fStart; fila <= fEnd; fila++) {
    if (colCount === 0) {
      list.push({
        codigo: formatUbicacionEstante({ estante: est, fila }),
        estante: est,
        fila,
        columna: null,
        caja: null,
        etiqueta: cleanEtiqueta,
        sede: cleanSede,
      });
      continue;
    }

    for (let columna = 1; columna <= colCount; columna++) {
      if (cajaCount === 0) {
        list.push({
          codigo: formatUbicacionEstante({ estante: est, fila, columna }),
          estante: est,
          fila,
          columna,
          caja: null,
          etiqueta: cleanEtiqueta,
          sede: cleanSede,
        });
        continue;
      }

      for (let caja = 1; caja <= cajaCount; caja++) {
        list.push({
          codigo: formatUbicacionEstante({ estante: est, fila, columna, caja }),
          estante: est,
          fila,
          columna,
          caja,
          etiqueta: cleanEtiqueta,
          sede: cleanSede,
        });
      }
    }
  }

  return list;
}

/**
 * Devuelve una descripción legible para tooltips y badges.
 * Ej: "Estante D · Fila 3 · Columna 4 · Caja 3 (arriba → abajo)"
 */
export function describeUbicacionEstante(valor) {
  if (valor === undefined || valor === null) return '';
  const parsed = parseUbicacionEstante(valor);
  if (!parsed) {
    return normalizeUbicacionEstante(valor);
  }

  const parts = [`Estante ${parsed.estante}`, `Fila ${parsed.fila}`];
  if (parsed.columna !== null) {
    parts.push(`Columna ${parsed.columna}`);
  }
  if (parsed.caja !== null) {
    parts.push(`Caja ${parsed.caja} (arriba → abajo)`);
  }
  return parts.join(' · ');
}

/**
 * Comparador alfanumérico natural por código de contenedor (acepta string u objeto { codigo }).
 */
export function sortContenedoresNatural(a, b) {
  const codeA = normalizeUbicacionEstante(typeof a === 'object' && a !== null ? (a.codigo ?? a.ubicacion_estante ?? '') : a);
  const codeB = normalizeUbicacionEstante(typeof b === 'object' && b !== null ? (b.codigo ?? b.ubicacion_estante ?? '') : b);

  const pA = parseUbicacionEstante(codeA);
  const pB = parseUbicacionEstante(codeB);

  if (pA && pB) {
    if (pA.estante !== pB.estante) return pA.estante.localeCompare(pB.estante);
    if (pA.fila !== pB.fila) return pA.fila - pB.fila;
    const colA = pA.columna ?? 0;
    const colB = pB.columna ?? 0;
    if (colA !== colB) return colA - colB;
    const cajA = pA.caja ?? 0;
    const cajB = pB.caja ?? 0;
    if (cajA !== cajB) return cajA - cajB;
  }

  if (pA && !pB) return -1;
  if (!pA && pB) return 1;

  return codeA.localeCompare(codeB, 'es', { numeric: true, sensitivity: 'base' });
}
