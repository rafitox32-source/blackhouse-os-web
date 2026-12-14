const { createClient } = require('@supabase/supabase-js');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_KEY
);

const JWT_SECRET = process.env.JWT_SECRET || process.env.SUPABASE_KEY;
const EMPRESA_MATRIZ = 1;

const PLANES = {
  unico_300: {
    titulo: 'Licencia Completa BlackHouse OS (Pago Único)',
    monto: 300,
    dias: 365,
    tipo: 'nueva'
  },
  credito_100: {
    titulo: 'Plan a Crédito BlackHouse OS (Cuota Semanal)',
    monto: 100,
    dias: 7,
    diasFinal: 351,
    cuotasTotal: 3,
    tipo: 'credito'
  },
  mantenimiento_50: {
    titulo: 'Mantenimiento Anual BlackHouse OS',
    monto: 50,
    dias: 365,
    tipo: 'mantenimiento'
  }
};

function textoLimpio(v, max) {
  if (typeof v !== 'string') return null;
  const t = v.trim().slice(0, max);
  return t.length ? t : null;
}

function esMatriz(userContext) {
  return !!userContext && userContext.rol === 'dueno' && Number(userContext.empresa_id) === EMPRESA_MATRIZ;
}

function generarCodigoLicencia() {
  const seg = () => crypto.randomBytes(2).toString('hex').toUpperCase();
  return `BH-${seg()}-${seg()}-${seg()}`;
}

function sumarDiasIso(fechaBaseStr, dias) {
  const hoy = new Date();
  let base = hoy;
  if (fechaBaseStr) {
    const parsed = new Date(fechaBaseStr + 'T00:00:00Z');
    if (!isNaN(parsed.getTime()) && parsed > hoy) base = parsed;
  }
  const res = new Date(base.getTime() + dias * 86400000);
  return res.toISOString().split('T')[0];
}

async function resolverEmpresaPorUsuario(usuario) {
  const uClean = textoLimpio(usuario, 80);
  if (!uClean) return null;
  const { data } = await supabase
    .from('usuarios')
    .select('empresa_id')
    .ilike('usuario', uClean)
    .limit(1)
    .single();
  return data ? data.empresa_id : null;
}

async function aprobarSolicitudInterna(sol, notaAdmin) {
  const planInfo = PLANES[sol.plan] || PLANES.unico_300;
  let licenciaGenerada = sol.licencia_generada || null;
  let empresaId = sol.empresa_id || (sol.usuario ? await resolverEmpresaPorUsuario(sol.usuario) : null);

  if (sol.plan === 'mantenimiento_50') {
    if (empresaId) {
      const { data: emp } = await supabase
        .from('empresas')
        .select('fecha_de_vencimiento')
        .eq('id', empresaId)
        .single();
      const nuevaFecha = sumarDiasIso(emp && emp.fecha_de_vencimiento, 365);
      await supabase
        .from('empresas')
        .update({ fecha_de_vencimiento: nuevaFecha })
        .eq('id', empresaId);
    } else if (!licenciaGenerada) {
      licenciaGenerada = generarCodigoLicencia();
      await supabase.from('licencias').insert([{
        codigo: licenciaGenerada,
        usada: false,
        dias_duracion: 365,
        venta_monto: 50
      }]);
    }
  } else if (sol.plan === 'credito_100') {
    const cuota = Math.max(1, Math.min(3, Number(sol.cuota_numero) || 1));
    const diasAgregar = cuota >= 3 ? 351 : 7; // 7 + 7 + 351 = 365 días totales al completar las 3 cuotas
    if (empresaId) {
      const { data: emp } = await supabase
        .from('empresas')
        .select('fecha_de_vencimiento')
        .eq('id', empresaId)
        .single();
      const nuevaFecha = sumarDiasIso(emp && emp.fecha_de_vencimiento, diasAgregar);
      await supabase
        .from('empresas')
        .update({ fecha_de_vencimiento: nuevaFecha })
        .eq('id', empresaId);
    } else if (!licenciaGenerada) {
      licenciaGenerada = generarCodigoLicencia();
      await supabase.from('licencias').insert([{
        codigo: licenciaGenerada,
        usada: false,
        dias_duracion: diasAgregar,
        venta_monto: 100
      }]);
    }
  } else {
    // unico_300
    if (empresaId && !licenciaGenerada) {
      const { data: emp } = await supabase
        .from('empresas')
        .select('fecha_de_vencimiento')
        .eq('id', empresaId)
        .single();
      const nuevaFecha = sumarDiasIso(emp && emp.fecha_de_vencimiento, 365);
      await supabase
        .from('empresas')
        .update({ fecha_de_vencimiento: nuevaFecha })
        .eq('id', empresaId);
    } else if (!licenciaGenerada) {
      licenciaGenerada = generarCodigoLicencia();
      await supabase.from('licencias').insert([{
        codigo: licenciaGenerada,
        usada: false,
        dias_duracion: 365,
        venta_monto: 300
      }]);
    }
  }

  const { error: errUpd } = await supabase
    .from('solicitudes_pago')
    .update({
      estado: 'aprobado',
      empresa_id: empresaId || sol.empresa_id || null,
      licencia_generada: licenciaGenerada,
      nota_admin: notaAdmin || sol.nota_admin || null,
      aprobado_en: new Date().toISOString()
    })
    .eq('id', sol.id);

  if (errUpd) throw errUpd;
  return { licencia_generada: licenciaGenerada, empresa_id: empresaId };
}

module.exports = async (req, res) => {
  res.setHeader('Access-Control-Allow-Credentials', true);
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,OPTIONS,POST');
  res.setHeader(
    'Access-Control-Allow-Headers',
    'X-CSRF-Token, X-Requested-With, Accept, Accept-Version, Content-Length, Content-MD5, Content-Type, Date, X-Api-Version, Authorization'
  );

  if (req.method === 'OPTIONS') return res.status(200).end();

  // Webhook automático de Mercado Pago (?webhook=mercadopago)
  if (req.query && req.query.webhook === 'mercadopago') {
    try {
      const mpToken = process.env.MERCADOPAGO_ACCESS_TOKEN;
      if (!mpToken) return res.status(200).json({ ok: true, skipped: 'no_token' });
      const paymentId = (req.body && req.body.data && req.body.data.id) || (req.query && req.query['data.id']) || req.query.id;
      if (!paymentId) return res.status(200).json({ ok: true });

      const mpRes = await fetch(`https://api.mercadopago.com/v1/payments/${encodeURIComponent(paymentId)}`, {
        headers: { Authorization: `Bearer ${mpToken}` }
      });
      if (!mpRes.ok) return res.status(200).json({ ok: false });
      const pago = await mpRes.json();

      if (pago && pago.status === 'approved' && pago.external_reference) {
        const solId = Number(pago.external_reference);
        if (Number.isInteger(solId) && solId > 0) {
          const { data: sol } = await supabase
            .from('solicitudes_pago')
            .select('*')
            .eq('id', solId)
            .single();
          if (sol && sol.estado !== 'aprobado') {
            await supabase
              .from('solicitudes_pago')
              .update({ mp_payment_id: String(paymentId) })
              .eq('id', solId);
            await aprobarSolicitudInterna(sol, 'Aprobado automáticamente por Mercado Pago');
          }
        }
      }
      return res.status(200).json({ ok: true });
    } catch (e) {
      console.error('Error webhook Mercado Pago:', e);
      return res.status(200).json({ ok: false });
    }
  }

  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Método no permitido' });
  }

  try {
    const body = req.body || {};
    const action = body.action;

    // 1) Público: enviar pago con QR (Yape / Plin) + captura de pantalla
    if (action === 'enviar_comprobante') {
      const planInfo = PLANES[body.plan];
      if (!planInfo) return res.status(400).json({ error: 'Plan seleccionado no válido.' });

      const tallerNombre = textoLimpio(body.taller_nombre, 120);
      const telefono = textoLimpio(body.telefono, 30);
      const usuario = textoLimpio(body.usuario, 80);
      const numeroOperacion = textoLimpio(body.numero_operacion, 60);
      const captura = typeof body.captura_base64 === 'string' ? body.captura_base64.trim() : '';
      const cuota = body.plan === 'credito_100' ? Math.max(1, Math.min(3, Number(body.cuota_numero) || 1)) : 1;

      if (!tallerNombre || !telefono) {
        return res.status(400).json({ error: 'Ingresa el nombre de tu taller y tu número de WhatsApp.' });
      }
      if (!captura || !/^data:image\/(png|jpeg|jpg|webp);base64,/i.test(captura)) {
        return res.status(400).json({ error: 'Adjunta la captura de pantalla del pago (JPG/PNG).' });
      }
      if (captura.length > 1600000) {
        return res.status(400).json({ error: 'La imagen es demasiado pesada. Intenta con una captura más liviana.' });
      }

      const empresaId = usuario ? await resolverEmpresaPorUsuario(usuario) : null;

      const { data: creada, error } = await supabase
        .from('solicitudes_pago')
        .insert([{
          plan: body.plan,
          monto: planInfo.monto,
          metodo: 'qr',
          taller_nombre: tallerNombre,
          telefono,
          usuario,
          empresa_id: empresaId,
          numero_operacion: numeroOperacion,
          captura_url: captura,
          cuota_numero: cuota,
          estado: 'pendiente'
        }])
        .select('id, plan, monto, cuota_numero, creado_en')
        .single();

      if (error) return res.status(400).json({ error: error.message });

      return res.status(200).json({
        success: true,
        solicitud: creada,
        plan_titulo: planInfo.titulo
      });
    }

    // 2) Público: iniciar pago automático con Mercado Pago (Checkout Pro)
    if (action === 'crear_checkout_mp') {
      const mpToken = process.env.MERCADOPAGO_ACCESS_TOKEN;
      if (!mpToken) {
        return res.status(400).json({
          error: 'La pasarela de tarjetas aún está en activación. Por favor usa el pago con QR Yape / Plin y adjunta tu captura.'
        });
      }

      const planInfo = PLANES[body.plan];
      if (!planInfo) return res.status(400).json({ error: 'Plan seleccionado no válido.' });

      const tallerNombre = textoLimpio(body.taller_nombre, 120);
      const telefono = textoLimpio(body.telefono, 30);
      const usuario = textoLimpio(body.usuario, 80);
      const cuota = body.plan === 'credito_100' ? Math.max(1, Math.min(3, Number(body.cuota_numero) || 1)) : 1;

      if (!tallerNombre || !telefono) {
        return res.status(400).json({ error: 'Ingresa el nombre de tu taller y tu WhatsApp antes de pagar.' });
      }

      const empresaId = usuario ? await resolverEmpresaPorUsuario(usuario) : null;

      const { data: creada, error } = await supabase
        .from('solicitudes_pago')
        .insert([{
          plan: body.plan,
          monto: planInfo.monto,
          metodo: 'mercadopago',
          taller_nombre: tallerNombre,
          telefono,
          usuario,
          empresa_id: empresaId,
          cuota_numero: cuota,
          estado: 'pendiente'
        }])
        .select('id')
        .single();

      if (error) return res.status(400).json({ error: error.message });

      const proto = req.headers['x-forwarded-proto'] || 'https';
      const host = req.headers.host || 'blackhouse-os-web.vercel.app';
      const baseUrl = `${proto}://${host}`;

      const tituloItem = body.plan === 'credito_100'
        ? `${planInfo.titulo} (Cuota ${cuota}/3)`
        : planInfo.titulo;

      const mpResp = await fetch('https://api.mercadopago.com/checkout/preferences', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${mpToken}`
        },
        body: JSON.stringify({
          items: [{
            title: tituloItem,
            quantity: 1,
            currency_id: 'PEN',
            unit_price: planInfo.monto
          }],
          external_reference: String(creada.id),
          notification_url: `${baseUrl}/api/pagos?webhook=mercadopago`,
          back_urls: {
            success: `${baseUrl}/?pago=exito&ref=${creada.id}#precios`,
            pending: `${baseUrl}/?pago=pendiente&ref=${creada.id}#precios`,
            failure: `${baseUrl}/?pago=fallo&ref=${creada.id}#precios`
          },
          auto_return: 'approved'
        })
      });

      const mpData = await mpResp.json();
      if (!mpResp.ok || !mpData.init_point) {
        return res.status(400).json({ error: mpData.message || 'No se pudo iniciar la pasarela de pago.' });
      }

      await supabase
        .from('solicitudes_pago')
        .update({ mp_preference_id: mpData.id || null })
        .eq('id', creada.id);

      return res.status(200).json({
        success: true,
        init_point: mpData.init_point,
        solicitud_id: creada.id
      });
    }

    // 3) Acciones privadas de Casa Matriz (aprobar / rechazar / listar)
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      return res.status(401).json({ error: 'Token requerido' });
    }
    if (!JWT_SECRET) {
      return res.status(500).json({ error: 'Configuración incompleta del servidor' });
    }

    let userContext;
    try {
      userContext = jwt.verify(authHeader.split(' ')[1], JWT_SECRET, { algorithms: ['HS256'] });
    } catch (e) {
      return res.status(401).json({ error: 'Sesión expirada' });
    }

    if (!esMatriz(userContext)) {
      return res.status(403).json({ error: 'Solo el creador (Casa Matriz) puede gestionar pagos web.' });
    }

    if (action === 'listar_solicitudes') {
      let q = supabase
        .from('solicitudes_pago')
        .select('*')
        .order('creado_en', { ascending: false })
        .limit(150);
      if (body.estado && ['pendiente', 'aprobado', 'rechazado'].includes(body.estado)) {
        q = q.eq('estado', body.estado);
      }
      const { data, error } = await q;
      if (error) return res.status(400).json({ error: error.message });
      return res.status(200).json({ success: true, filas: data || [] });
    }

    if (action === 'resolver_solicitud') {
      const id = Number(body.id);
      const decision = body.decision;
      const notaAdmin = textoLimpio(body.nota_admin, 250);
      if (!Number.isInteger(id) || id <= 0) {
        return res.status(400).json({ error: 'ID inválido' });
      }

      const { data: sol, error: errSol } = await supabase
        .from('solicitudes_pago')
        .select('*')
        .eq('id', id)
        .single();
      if (errSol || !sol) return res.status(404).json({ error: 'Solicitud no encontrada' });

      if (decision === 'rechazar') {
        const { error: errRech } = await supabase
          .from('solicitudes_pago')
          .update({ estado: 'rechazado', nota_admin: notaAdmin })
          .eq('id', id);
        if (errRech) return res.status(400).json({ error: errRech.message });
        return res.status(200).json({ success: true });
      }

      if (decision === 'aprobar') {
        if (sol.estado === 'aprobado') {
          return res.status(200).json({ success: true, licencia_generada: sol.licencia_generada });
        }
        const resAprob = await aprobarSolicitudInterna(sol, notaAdmin);
        return res.status(200).json({ success: true, ...resAprob });
      }

      return res.status(400).json({ error: 'Decisión inválida' });
    }

    return res.status(400).json({ error: 'Acción no soportada' });
  } catch (err) {
    console.error('Error en /api/pagos:', err);
    return res.status(500).json({ error: 'Error interno del servidor' });
  }
};
