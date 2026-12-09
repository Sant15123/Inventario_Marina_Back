import bcrypt from 'bcrypt';
import { supabase, supabaseAdmin } from '../config/supabase.js';
import { pool } from '../db.js';
import { generateToken, generateSupabaseToken } from '../middleware/verifyToken.js';
import { esContrasenaGenerica, esDocumentoProtegido, exigeCambioPassword } from '../services/passwordPolicy.js';

/**
 * POST /api/auth/login
 * Autenticación mediante email o documento contra la tabla public.perfiles con contraseñas bcrypt
 */
export const login = async (req, res) => {
  try {
    const { identifier, email, documento, username, usuario, password } = req.body;
    const rawIdentifier = identifier || email || documento || username || usuario || '';
    const loginIdentifier = String(rawIdentifier).trim().toLowerCase();
    const passwordIngresada = String(password || '').trim();

    if (!loginIdentifier || !passwordIngresada) {
      return res.status(400).json({
        success: false,
        message: 'Por favor ingresa tu correo/documento y contraseña.',
        error: 'Por favor ingresa tu correo/documento y contraseña.'
      });
    }

    // 1. Buscar al usuario en public.perfiles por email o documento normalizado a minúsculas
    const query = `
      SELECT *
      FROM perfiles
      WHERE LOWER(TRIM(email)) = $1 OR LOWER(TRIM(documento)) = $1
      LIMIT 1;
    `;
    const result = await pool.query(query, [loginIdentifier]);

    if (result.rows.length === 0) {
      return res.status(401).json({
        success: false,
        message: 'No se encontró ningún usuario con ese correo o documento.',
        error: 'No se encontró ningún usuario con ese correo o documento.'
      });
    }

    const perfil = result.rows[0];

    if (perfil.activo === false) {
      return res.status(403).json({
        success: false,
        message: 'Este usuario se encuentra inactivo en el sistema.',
        error: 'Usuario inactivo.'
      });
    }

    // 2. Comparar la contraseña ingresada con el hash guardado usando bcrypt.compare
    let coincide = false;
    if (perfil.password) {
      try {
        coincide = await bcrypt.compare(passwordIngresada, perfil.password);
      } catch (err) {
        console.warn('Error al verificar hash bcrypt:', err.message);
      }
    }

    // Fallback con Supabase Auth si en la tabla perfiles aún no tenía hash
    if (!coincide && !perfil.password && perfil.email) {
      try {
        const { error: signInError } = await supabase.auth.signInWithPassword({
          email: perfil.email,
          password: passwordIngresada
        });
        if (!signInError) {
          coincide = true;
          // Si autenticó con Supabase Auth, guardar el hash bcrypt de una vez
          const hashBcrypt = await bcrypt.hash(passwordIngresada, 10);
          await pool.query('UPDATE perfiles SET password = $1 WHERE id = $2', [hashBcrypt, perfil.id]);
        }
      } catch {
        // Continuar
      }
    }

    if (!coincide) {
      return res.status(401).json({
        success: false,
        message: 'La contraseña ingresada es incorrecta. Por favor intenta de nuevo.',
        error: 'La contraseña ingresada es incorrecta.'
      });
    }

    // 2b. ¿Debe cambiar la contraseña? (marcada por un administrador o es una clave genérica/por defecto)
    // (Solo si está activado con EXIGIR_CAMBIO_PASSWORD=true en el servidor)
    let debeCambiarPassword = false;
    if (exigeCambioPassword() && !esDocumentoProtegido(perfil)) {
      debeCambiarPassword = perfil.debe_cambiar_password === true || esContrasenaGenerica(passwordIngresada, perfil);
      if (debeCambiarPassword && perfil.debe_cambiar_password !== true) {
        try {
          await pool.query('UPDATE perfiles SET debe_cambiar_password = true WHERE id = $1', [perfil.id]);
        } catch (flagErr) {
          console.warn('No se pudo marcar debe_cambiar_password:', flagErr.message);
        }
      }
    }

    // 3. Emitir el token de sesión con sus datos y su rol real guardado en la base de datos (excluyendo password)
    const tokenPayload = {
      id: perfil.id,
      documento: perfil.documento,
      nombre: perfil.nombre_completo,
      nombre_completo: perfil.nombre_completo,
      email: perfil.email,
      rol: perfil.rol,
      sede: perfil.sede || 'Medellín',
      cargo: perfil.cargo || 'Funcionario FMO',
      avatar_url: perfil.avatar_url || null,
      proyectos_asignados: perfil.proyectos_asignados || [],
      debe_cambiar_password: debeCambiarPassword
    };

    const token = generateToken(tokenPayload);
    // Mientras la contraseña no se cambie, no se entrega acceso directo a Supabase
    const supabase_token = debeCambiarPassword ? null : generateSupabaseToken(tokenPayload);

    const usuarioRespuesta = { ...tokenPayload };
    delete usuarioRespuesta.password;

    return res.status(200).json({
      success: true,
      message: 'Inicio de sesión exitoso',
      token,
      supabase_token,
      usuario: usuarioRespuesta
    });
  } catch (error) {
    console.error('Error en /api/auth/login:', error);
    return res.status(500).json({
      success: false,
      message: 'Error interno del servidor al procesar el inicio de sesión.',
      error: error.message
    });
  }
};

/**
 * PUT / POST /api/auth/cambiar-password
 * Actualización de contraseña con validación previa bcrypt y sincronización en perfiles y Supabase Auth
 */
export const cambiarPassword = async (req, res) => {
  try {
    const password_actual = String(req.body.password_actual || req.body.passwordActual || req.body.password_anterior || '').trim();
    const nueva_password = String(req.body.nueva_password || req.body.nuevaPassword || req.body.newPassword || '').trim();
    const usuario = req.user || req.usuario; // Obtenido del token JWT o middleware de auth
    const usuarioId = usuario?.id || usuario?.sub;

    if (!password_actual) {
      return res.status(400).json({
        success: false,
        message: 'Debes proporcionar la contraseña actual y la nueva contraseña.',
        error: 'La contraseña actual es obligatoria.'
      });
    }

    if (!nueva_password) {
      return res.status(400).json({
        success: false,
        message: 'Debes proporcionar la contraseña actual y la nueva contraseña.',
        error: 'La nueva contraseña es obligatoria.'
      });
    }

    // Revalidar estándares de seguridad
    const passwordRegex = /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[@$!%*?&#._-])[A-Za-z\d@$!%*?&#._-]{8,}$/;
    if (!passwordRegex.test(nueva_password)) {
      return res.status(400).json({
        success: false,
        message: 'La nueva contraseña no cumple con los requisitos de seguridad: debe tener mínimo 8 caracteres, una mayúscula, una minúscula, un número y un carácter especial (@$!%*?&#._-).',
        error: 'La nueva contraseña no cumple con los requisitos de seguridad: debe tener mínimo 8 caracteres, una mayúscula, una minúscula, un número y un carácter especial (@$!%*?&#._-).'
      });
    }

    // Comprobar que nueva_password no sea idéntica a password_actual
    if (nueva_password === password_actual) {
      return res.status(400).json({
        success: false,
        message: 'La nueva contraseña no puede ser idéntica a la contraseña actual.',
        error: 'La nueva contraseña no puede ser idéntica a la contraseña actual.'
      });
    }

    // 1. Obtener el perfil directamente de la base de datos (public.perfiles)
    const userRes = await pool.query(
      'SELECT id, documento, email, password, nombre_completo, sede FROM perfiles WHERE id = $1 OR ($2 != \'\' AND LOWER(documento) = LOWER($2)) LIMIT 1',
      [usuarioId, usuario?.documento || '']
    );

    if (userRes.rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: 'Usuario no encontrado en la base de datos.',
        error: 'Usuario no encontrado.'
      });
    }

    const perfil = userRes.rows[0];

    // NOTA: Proteger explícitamente a Santiago Suárez Duran (doc: 1038648135)
    if (String(perfil.documento).trim() === '1038648135') {
      return res.status(403).json({
        success: false,
        message: 'No está permitido modificar la clave institucional de Santiago Suárez Duran.',
        error: 'Operación restringida para este usuario.'
      });
    }

    // La nueva contraseña no puede ser genérica (fmo2026, admin123, su documento, etc.)
    if (esContrasenaGenerica(nueva_password, perfil)) {
      return res.status(400).json({
        success: false,
        message: 'La nueva contraseña es demasiado común o coincide con tu documento o correo. Elige una diferente.',
        error: 'La nueva contraseña es demasiado común o coincide con tu documento o correo.'
      });
    }

    // 2. Validar que await bcrypt.compare(password_actual, perfil.password) sea verdadero
    let passwordValida = false;
    if (perfil.password) {
      try {
        passwordValida = await bcrypt.compare(password_actual, perfil.password);
      } catch (err) {
        console.warn('Error al verificar password con bcrypt:', err.message);
      }
    }

    // Fallback: si no tenía hash en perfiles o falló, validar con Supabase Auth
    if (!passwordValida && perfil.email) {
      try {
        const { error: signInError } = await supabase.auth.signInWithPassword({
          email: perfil.email,
          password: password_actual
        });
        if (!signInError) {
          passwordValida = true;
        }
      } catch {
        // Continuar
      }
    }

    if (!passwordValida) {
      return res.status(400).json({
        success: false,
        message: 'La contraseña actual es incorrecta.',
        error: 'La contraseña actual ingresada es incorrecta.'
      });
    }

    // 3. Hashear nueva_password con bcrypt.hash(nueva_password, 10)
    const nuevoHash = await bcrypt.hash(nueva_password, 10);

    // 4. Sincronizar en Supabase Auth si el usuario existe en auth.users (evitar error 500 si no existe en Auth)
    try {
      if (supabaseAdmin?.auth?.admin) {
        const { error: updateError } = await supabaseAdmin.auth.admin.updateUserById(
          perfil.id,
          { password: nueva_password }
        );

        if (updateError) {
          const isUserNotFound = updateError.message?.toLowerCase().includes('not found') || updateError.message?.toLowerCase().includes('user not found');
          if (!isUserNotFound) {
            return res.status(500).json({
              success: false,
              message: 'Error al actualizar contraseña: ' + updateError.message,
              error: 'Error al actualizar la contraseña en Supabase: ' + updateError.message
            });
          } else {
            console.info('Aviso: usuario no registrado en auth.users de Supabase; contraseña persistida exitosamente en tabla perfiles.');
          }
        }
      }
    } catch (authErr) {
      if (!authErr.message?.toLowerCase().includes('not found')) {
        console.warn('Aviso no crítico al sincronizar con Supabase Auth:', authErr.message);
      }
    }

    // 5. Actualizar la columna password directamente en la tabla relacional public.perfiles
    await pool.query('UPDATE perfiles SET password = $1, debe_cambiar_password = false, updated_at = NOW() WHERE id = $2', [nuevoHash, perfil.id]);

    try {
      await supabase
        .from('perfiles')
        .update({ password: nuevoHash })
        .eq('id', perfil.id);
    } catch (e) {
      console.warn('Advertencia actualizando hash en supabase client:', e.message);
    }

    // 4. Registrar auditoría en historial_movimientos
    try {
      await pool.query(`
        INSERT INTO historial_movimientos (
          tipo, elemento_nombre, placa_o_id, cantidad, responsable, sede, fecha, detalles, usuario_id, documento_responsable
        )
        VALUES (
          'Actualización', 'Seguridad de Usuario', $1, 1, $2, $3, NOW(), 'Cambio de contraseña exitoso', $4, $5
        )
      `, [
        perfil.documento || perfil.id,
        perfil.nombre_completo || usuario?.nombre || perfil.email,
        perfil.sede || 'MEDELLÍN',
        perfil.id,
        perfil.documento || null
      ]);
    } catch (histError) {
      console.warn('No se pudo registrar en historial:', histError.message);
    }

    // Sesión nueva sin la marca de cambio pendiente (y con acceso a Supabase)
    let sesionNueva = {};
    try {
      const actual = (await pool.query('SELECT * FROM perfiles WHERE id = $1', [perfil.id])).rows[0] || perfil;
      const payloadNuevo = {
        id: actual.id,
        documento: actual.documento,
        nombre: actual.nombre_completo,
        nombre_completo: actual.nombre_completo,
        email: actual.email,
        rol: actual.rol,
        sede: actual.sede || 'Medellín',
        cargo: actual.cargo || 'Funcionario FMO',
        avatar_url: actual.avatar_url || null,
        proyectos_asignados: actual.proyectos_asignados || [],
        debe_cambiar_password: false
      };
      sesionNueva = {
        token: generateToken(payloadNuevo),
        supabase_token: generateSupabaseToken(payloadNuevo),
        usuario: payloadNuevo
      };
    } catch (sesErr) {
      console.warn('No se pudo emitir la sesión nueva tras cambiar la contraseña:', sesErr.message);
    }

    return res.status(200).json({
      success: true,
      message: '¡Contraseña actualizada exitosamente!',
      mensaje: 'Contraseña actualizada exitosamente',
      ...sesionNueva
    });
  } catch (error) {
    console.error('Error en /api/auth/cambiar-password:', error);
    return res.status(500).json({
      success: false,
      message: 'Error interno del servidor al procesar el cambio de contraseña.',
      error: error.message || 'Error interno del servidor al procesar el cambio de contraseña.'
    });
  }
};

export default {
  login,
  cambiarPassword
};

/**
 * POST /api/auth/refresh
 * Renueva la sesión de un usuario con token válido (firmado por este servidor y vigente).
 * Vuelve a leer el perfil en la base de datos para reflejar cambios de rol, datos o desactivación.
 */
export const refreshToken = async (req, res) => {
  try {
    const usuarioToken = req.user || {};
    const usuarioId = String(usuarioToken.id || '').trim();
    const documento = String(usuarioToken.documento || '').trim();

    const result = await pool.query(
      `SELECT * FROM perfiles
       WHERE ($1 <> '' AND id::text = $1) OR ($2 <> '' AND LOWER(documento) = LOWER($2))
       LIMIT 1`,
      [usuarioId, documento]
    );

    if (result.rows.length === 0) {
      return res.status(401).json({
        success: false,
        error: 'Sesión inválida: el usuario ya no existe. Inicia sesión nuevamente.'
      });
    }

    const perfil = result.rows[0];
    if (perfil.activo === false) {
      return res.status(403).json({
        success: false,
        error: 'Este usuario se encuentra inactivo en el sistema.'
      });
    }

    let proyectos = perfil.proyectos_asignados || [];
    if (typeof proyectos === 'string') {
      try {
        proyectos = proyectos.startsWith('[') ? JSON.parse(proyectos) : [proyectos];
      } catch {
        proyectos = [proyectos];
      }
    }

    const tokenPayload = {
      id: perfil.id,
      documento: perfil.documento,
      nombre: perfil.nombre_completo,
      nombre_completo: perfil.nombre_completo,
      email: perfil.email,
      telefono: perfil.telefono || null,
      rol: perfil.rol,
      sede: perfil.sede || 'Medellín',
      cargo: perfil.cargo || 'Funcionario FMO',
      avatar_url: perfil.avatar_url || null,
      proyectos_asignados: Array.isArray(proyectos) ? proyectos : [],
      debe_cambiar_password: exigeCambioPassword() && perfil.debe_cambiar_password === true && !esDocumentoProtegido(perfil)
    };

    const token = generateToken(tokenPayload);
    const supabase_token = tokenPayload.debe_cambiar_password ? null : generateSupabaseToken(tokenPayload);
    return res.status(200).json({
      success: true,
      message: 'Sesión renovada',
      token,
      supabase_token,
      usuario: tokenPayload
    });
  } catch (error) {
    console.error('Error en /api/auth/refresh:', error);
    return res.status(500).json({
      success: false,
      message: 'Error interno al renovar la sesión.',
      error: error.message
    });
  }
};
