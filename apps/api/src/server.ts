import express, { type NextFunction, type Request, type Response } from 'express';
import { crearResumen } from './dashboard.js';
import type { Operacion } from './domain.js';
import { crearFlujoOperativo, resumenDeFlujo } from './operational-flow.js';
import { movimientosDemo, operacionesDemo } from './demo-source.js';
import { crearReporteOperativo, reporteACsv, type ModalidadReporte, type PeriodoReporte } from './reports.js';
import { reporteAExcel, seguimientoAExcel, type FilaSeguimientoExcel } from './excel-report.js';
import { auditarAnulacionesFalcon, auditarCierreFalcon, auditarCierreFalconRango, buscarCandidatosAnulacionFalcon, buscarEventosOperativosFalcon, catalogarEnlaceAereoFalcon, consultarCitasPorHora, consultarDisponibilidadFalcon, contarCitasPorHora, detalleCitaFalcon, diagnosticarFalcon, historialCitasPorVolanteFalcon, listarCitasConControlSalida, listarCitasConEventosLogisticos, trazarModuloEnlaceAereoFalcon, trazarOperacionAereaFalcon, trazarRetiroAereoFalcon, vistaPreviaFalcon } from './falcon.js';
import { leerAnulacionesMaritimas, leerOperacionesAereas, leerOperacionesMaritimas } from './falcon.js';
import { buscarReferenciasGaritaGits, catalogoEnlacesGits, catalogoGaritaGits, catalogoPesajeLibreGits, catalogoTecnicoFlujoGits, consultarFlujoDiarioGits, correlacionSeguraGits, diagnosticarGits, listarCandidatosOperativosGits, listarObjetosFlujoGits, obtenerMuestrasFlujoGits, trazarAtencionTicketGits, trazarDocumentosMovimientoGits, trazarGaritaGits, trazarVolanteGits, type GitsDailyFlowItem } from './gits.js';
import { asegurarEsquemaOperaciones, fechaReporteActual, guardarOperaciones, listarOperaciones, listarOperacionesParaReporte, listarPendientesLlegada, retirarMaritimasNoVigentes } from './report-store.js';
import { asegurarEsquemaDisponibilidad, guardarDisponibilidadHistorica, listarDisponibilidadHistorica, listarDisponibilidadHistoricaRango } from './availability-store.js';
import { autenticarUsuario, autenticacionHabilitada, asegurarEsquemaAutenticacion, cambiarContrasena, crearSesion, crearUsuario, leerSesion, listarUsuarios, registrarAuditoria, revocarSesion, type RolUsuario, type UsuarioSesion } from './auth-store.js';

const app = express();
const port = Number(process.env.PORT ?? 5100);
const loginAttempts = new Map<string, { count: number; firstAt: number }>();

type RequestAutenticado = Request & { usuario?: UsuarioSesion };

function cookieValue(request: Request, name: string) {
  const prefix = `${name}=`;
  return request.headers.cookie?.split(';').map((value) => value.trim()).find((value) => value.startsWith(prefix))?.slice(prefix.length);
}

function cookieSegura() {
  return process.env.AUTH_COOKIE_SECURE === 'true';
}

function sessionCookie(response: Response, token: string, expiresAt: Date) {
  const secure = cookieSegura() ? '; Secure' : '';
  response.append('Set-Cookie', `alfosac_dashboard_session=${token}; Path=/; HttpOnly; SameSite=Strict; Expires=${expiresAt.toUTCString()}${secure}`);
}

function clearSessionCookie(response: Response) {
  const secure = cookieSegura() ? '; Secure' : '';
  response.append('Set-Cookie', `alfosac_dashboard_session=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${secure}`);
}

function clientIp(request: Request) {
  return request.ip || request.socket.remoteAddress || 'unknown';
}

function loginPermitido(request: Request) {
  const ip = clientIp(request);
  const now = Date.now();
  const previous = loginAttempts.get(ip);
  if (!previous || now - previous.firstAt > 15 * 60_000) return true;
  return previous.count < 5;
}

function registrarFalloLogin(request: Request) {
  const ip = clientIp(request);
  const now = Date.now();
  const previous = loginAttempts.get(ip);
  loginAttempts.set(ip, !previous || now - previous.firstAt > 15 * 60_000 ? { count: 1, firstAt: now } : { ...previous, count: previous.count + 1 });
}

function limpiarFallosLogin(request: Request) {
  loginAttempts.delete(clientIp(request));
}

async function exigirAutenticacion(request: RequestAutenticado, response: Response, next: NextFunction) {
  if (!autenticacionHabilitada()) return next();
  const usuario = await leerSesion(cookieValue(request, 'alfosac_dashboard_session'));
  if (!usuario) {
    response.status(401).json({ message: 'Inicia sesión para acceder al dashboard.' });
    return;
  }
  if (request.path.startsWith('/integrations/') && usuario.rol !== 'ADMIN') {
    response.status(403).json({ message: 'Esta acción requiere perfil administrador.' });
    return;
  }
  request.usuario = usuario;
  next();
}

function exigirAdministrador(request: RequestAutenticado, response: Response, next: NextFunction) {
  if (!request.usuario || request.usuario.rol !== 'ADMIN') {
    response.status(403).json({ message: 'Esta acción requiere perfil administrador.' });
    return;
  }
  next();
}

/** Modo local y reversible para presentaciones sin usar fuentes externas. */
function modoDemostracion() {
  return process.env.DASHBOARD_DEMO_MODE === 'true';
}

function fechaReporteConfigurada() {
  return fechaReporteActual();
}

type ModalidadIncidente = 'FCL' | 'LCL' | 'BB' | 'AEREO';

/**
 * Permite declarar una incidencia conocida sin convertir cada cita afectada
 * en una alerta individual. Solo se aplica a la fecha indicada explícitamente.
 */
function incidenciasOperativas() {
  if (process.env.DASHBOARD_INCIDENT_DATE !== fechaReporteActual()) return [];
  const modalidades = (process.env.DASHBOARD_INCIDENT_MODALITIES ?? '')
    .split(',')
    .map((item) => item.trim().toUpperCase())
    .filter((item): item is ModalidadIncidente => ['FCL', 'LCL', 'BB', 'AEREO'].includes(item));
  if (!modalidades.length) return [];
  return [{
    modalidades,
    message: process.env.DASHBOARD_INCIDENT_MESSAGE?.trim() || 'Incidencia operativa en seguimiento manual.'
  }];
}

let lastFalconSyncAt: string | null = null;
let lastFalconSyncError: string | null = null;
let syncRunning = false;
type FlujoDashboardCache = { date: string; expiresAt: number; groups: ReturnType<typeof crearFlujoOperativo>; summary: ReturnType<typeof resumenDeFlujo> };
let flowCache: FlujoDashboardCache | null = null;
// Una sola consulta GITS se comparte entre las pantallas que actualizan a la vez.
let flowLoadInProgress: { date: string; promise: Promise<FlujoDashboardCache> } | null = null;
// GITS puede responder con demora puntual. Conservamos la última lectura
// correcta del mismo día para no reemplazar pesajes reales por ceros en TV.
let lastGitsFlow: { date: string; movements: Awaited<ReturnType<typeof consultarFlujoDiarioGits>> } | null = null;
let lastAvailabilityCaptureKey: string | null = null;

function fechaHoraPeru() {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Lima', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts();
  const value = (type: Intl.DateTimeFormatPartTypes) => parts.find((item) => item.type === type)?.value ?? '';
  return { fecha: `${value('year')}-${value('month')}-${value('day')}`, hora: `${value('hour')}:${value('minute')}` };
}

async function capturarDisponibilidadNocturna() {
  if (process.env.AVAILABILITY_CAPTURE_ENABLED === 'false') return;
  const peru = fechaHoraPeru();
  if (peru.hora !== '23:59' || lastAvailabilityCaptureKey === peru.fecha) return;
  const days = await consultarDisponibilidadFalcon(peru.fecha, 7);
  await guardarDisponibilidadHistorica(days.map((day) => ({ ...day, capturadaEn: new Date().toISOString(), fuente: 'FALCON_2359' })));
  lastAvailabilityCaptureKey = peru.fecha;
}

async function cargarFlujoDashboard() {
  const date = fechaReporteActual();
  if (modoDemostracion()) {
    const groups = crearFlujoOperativo(operacionesDemo, movimientosDemo);
    return { date, expiresAt: Date.now() + 80_000, groups, summary: resumenDeFlujo(operacionesDemo, groups, date) };
  }
  if (flowCache && flowCache.date === date && flowCache.expiresAt > Date.now()) return flowCache;
  if (flowLoadInProgress?.date === date) return flowLoadInProgress.promise;
  const promise = (async () => {
    const citas = await listarOperaciones();
    let movements: Awaited<ReturnType<typeof consultarFlujoDiarioGits>> = [];
    if (process.env.GITS_SYNC_ENABLED === 'true') {
      try {
        movements = await consultarFlujoDiarioGits(date, 1_000);
        lastGitsFlow = { date, movements };
      } catch {
        // Conserva la última foto válida de GITS del mismo día. Si el servicio
        // cae momentáneamente, TV sigue mostrando la operación conocida.
        movements = lastGitsFlow?.date === date ? lastGitsFlow.movements : [];
      }
    }
    const groups = crearFlujoOperativo(citas, movements);
    flowCache = { date, expiresAt: Date.now() + 80_000, groups, summary: resumenDeFlujo(citas, groups, date) };
    return flowCache;
  })();
  flowLoadInProgress = { date, promise };
  try {
    return await promise;
  } finally {
    if (flowLoadInProgress?.promise === promise) flowLoadInProgress = null;
  }
}

async function enriquecerMaritimasConGits(maritimas: Awaited<ReturnType<typeof leerOperacionesMaritimas>>) {
  if (process.env.GITS_ENRICH_FALCON_ENABLED !== 'true') return maritimas;
  const events = await consultarFlujoDiarioGits(fechaReporteActual(), 1_000);
  return maritimas.map((cita) => {
    const correlation = correlacionSeguraGits({
      volante: cita.volante,
      placa: cita.unidad,
      contenedor: cita.contenedor
    }, events);
    if (!correlation) return cita;
    return {
      ...cita,
      // GITS completa la placa cuando existe una correlación segura, pero su
      // primer pesaje es un hito distinto y nunca debe sustituir la garita
      // registrada por Falcon.
      unidad: correlation.event.placa ?? cita.unidad
    };
  });
}

async function importarFalcon() {
  // El límite alto evita dejar fuera citas vigentes al reconstruir la foto del día.
  const [maritimasSource, aereas, anuladas] = await Promise.all([
    leerOperacionesMaritimas(10_000), leerOperacionesAereas(10_000), leerAnulacionesMaritimas(10_000)
  ]);
  const maritimas = await enriquecerMaritimasConGits(maritimasSource);
  const toOperation = (item: Awaited<ReturnType<typeof leerOperacionesMaritimas>>[number]) => ({
    id: item.id, modalidad: item.modalidad, estado: item.fechaCompletado ? 'COMPLETADA' as const : item.fechaIngresoDespacho ? 'EN_DESPACHO' as const : item.fechaGarita ? 'EN_GARITA' as const : 'AGENDADA' as const,
    volante: item.volante, unidad: item.unidad, contenedor: item.contenedor, fechaCita: item.fechaCita, fechaGarita: item.fechaGarita,
    fechaIngresoDespacho: item.fechaIngresoDespacho, fechaCompletado: item.fechaCompletado ?? null,
    pesoDeclarado: item.pesoDeclarado ?? null, telefonoContacto: item.telefonoContacto ?? null, autorizacionRetiro: item.autorizacionRetiro ?? null, fuente: 'FALCON' as const
  });
  const anuladasOperacion = anuladas.map((item) => ({
    id: item.id, modalidad: item.modalidad, estado: 'ANULADA' as const,
    volante: item.volante, unidad: item.unidad, fechaCita: item.fechaCita,
    fechaGarita: null, fechaIngresoDespacho: null, fechaCompletado: null,
    pesoDeclarado: null, fuente: 'FALCON' as const
  }));
  await guardarOperaciones([...maritimas.map(toOperation), ...aereas.map(toOperation), ...anuladasOperacion]);
  await retirarMaritimasNoVigentes(fechaReporteActual(), [...maritimas.map((item) => item.id), ...anuladas.map((item) => item.id)]);
  // La próxima consulta debe reflejar de inmediato la foto recién importada.
  flowCache = null;
  return { maritime: maritimas.length, anuladas: anuladas.length, aereo: aereas.length, gitsEnrichment: process.env.GITS_ENRICH_FALCON_ENABLED === 'true' };
}

function volanteNormalizado(value: string | null | undefined) {
  return value?.trim().replace(/\s+/g, '').replace(/^0+(?=\d)/, '') ?? '';
}

function limiteReporte(periodo: PeriodoReporte, fecha: string, hasta: string | null) {
  const desde = fecha;
  let fin = hasta ?? fecha;
  if (periodo === 'MENSUAL') {
    const [year, month] = fecha.slice(0, 7).split('-').map(Number);
    fin = `${year}-${String(month).padStart(2, '0')}-${String(new Date(Date.UTC(year, month, 0)).getUTCDate()).padStart(2, '0')}`;
  }
  const dias = Math.floor((Date.parse(`${fin}T12:00:00Z`) - Date.parse(`${desde}T12:00:00Z`)) / 86_400_000) + 1;
  if (!Number.isFinite(dias) || dias < 1 || dias > 62) throw new Error('El rango máximo para consultar directamente es de 62 días.');
  return { desde, hasta: fin };
}

/** Consulta fuentes operativas en modo solo lectura y refresca la copia local. */
async function consultarReporteDirecto(periodo: PeriodoReporte, fecha: string, hasta: string | null, modalidad: ModalidadReporte) {
  const rango = limiteReporte(periodo, fecha, hasta);
  const [maritimas, movimientos] = await Promise.all([
    leerOperacionesMaritimas(10_000, rango.desde, rango.hasta),
    process.env.GITS_SYNC_ENABLED === 'true' ? consultarFlujoDiarioGits(rango.desde, 10_000, rango.hasta) : Promise.resolve(null)
  ]);
  const movimientosPorVolante = new Map<string, NonNullable<typeof movimientos>>();
  for (const movimiento of movimientos ?? []) {
    const volante = volanteNormalizado(movimiento.volante);
    if (volante) movimientosPorVolante.set(volante, [...(movimientosPorVolante.get(volante) ?? []), movimiento]);
  }
  const operations = maritimas.map((item) => {
    const asociados = movimientosPorVolante.get(volanteNormalizado(item.volante)) ?? [];
    const primerPesaje = asociados.find((movimiento) => movimiento.fechaGarita)?.fechaGarita ?? null;
    const salida = asociados.find((movimiento) => movimiento.fechaSalidaBalanza)?.fechaSalidaBalanza ?? null;
    const fechaIngresoDespacho = item.fechaIngresoDespacho ?? primerPesaje;
    const fechaCompletado = item.fechaCompletado ?? salida;
    return {
      id: item.id,
      modalidad: item.modalidad,
      estado: fechaCompletado ? 'COMPLETADA' as const : fechaIngresoDespacho ? 'EN_DESPACHO' as const : item.fechaGarita ? 'EN_GARITA' as const : 'AGENDADA' as const,
      volante: item.volante,
      unidad: item.unidad,
      contenedor: item.contenedor,
      fechaCita: item.fechaCita,
      fechaGarita: item.fechaGarita,
      fechaIngresoDespacho,
      fechaCompletado,
      pesoDeclarado: item.pesoDeclarado ?? null,
      telefonoContacto: item.telefonoContacto ?? null,
      autorizacionRetiro: item.autorizacionRetiro ?? null,
      fuente: 'FALCON' as const
    };
  });
  await guardarOperaciones(operations);
  const modalidades = modalidad === 'TODAS' ? ['FCL', 'LCL'] as const : [modalidad];
  let cierre: { anuladas: number; sinAtencion: number } | null = null;
  try { cierre = await auditarCierreFalconRango(rango.desde, rango.hasta, modalidades); } catch { /* El reporte conserva los hitos aunque no esté disponible el cierre. */ }
  return { operations, movimientos, cierre, hasta: rango.hasta };
}

function fechaLimaReporte(value: string | null) {
  if (!value) return null;
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Lima', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date(value));
  const part = (type: string) => parts.find((item) => item.type === type)?.value ?? '';
  return `${part('year')}-${part('month')}-${part('day')}`;
}

function fechaCortaReporte(value: string | null) {
  if (!value) return '—';
  return new Intl.DateTimeFormat('es-PE', { timeZone: 'America/Lima', day: '2-digit', month: '2-digit', year: 'numeric' }).format(new Date(value));
}

function horaReporte(value: string | null) {
  if (!value) return '—';
  return new Intl.DateTimeFormat('es-PE', { timeZone: 'America/Lima', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }).format(new Date(value));
}

function duracionReporte(inicio: string | null, fin: string | null) {
  if (!inicio || !fin) return null;
  const segundos = Math.floor((new Date(fin).getTime() - new Date(inicio).getTime()) / 1_000);
  if (!Number.isFinite(segundos) || segundos < 0) return null;
  return `${String(Math.floor(segundos / 3_600)).padStart(2, '0')}:${String(Math.floor((segundos % 3_600) / 60)).padStart(2, '0')}:${String(segundos % 60).padStart(2, '0')}`;
}

function tonoReporte(duracion: string | null, tipo: 'ESPERA' | 'OPERATIVO'): FilaSeguimientoExcel['tonoEspera'] {
  if (!duracion) return 'neutral';
  const [horas, minutos, segundos] = duracion.split(':').map(Number);
  const total = horas * 60 + minutos + segundos / 60;
  const amarillo = tipo === 'ESPERA' ? 15 : 30;
  const rojo = tipo === 'ESPERA' ? 30 : 45;
  return total > rojo ? 'alert' : total > amarillo ? 'warning' : 'ok';
}

function segundoPesajeValido(movimiento: { fechaGarita: string | null; fechaSalidaBalanza: string | null; pesoFinal: number | null }) {
  return Boolean(movimiento.fechaGarita && movimiento.fechaSalidaBalanza && movimiento.pesoFinal != null && movimiento.pesoFinal > 0
    && new Date(movimiento.fechaSalidaBalanza).getTime() > new Date(movimiento.fechaGarita).getTime());
}

/** Filas detalladas reutilizables para seguimiento diario, mensual o por rango. */
function crearFilasSeguimientoReporte(operaciones: Operacion[], movimientos: GitsDailyFlowItem[] | null, periodo: PeriodoReporte, fecha: string, hasta: string | null, modalidad: ModalidadReporte): FilaSeguimientoExcel[] {
  const groups = crearFlujoOperativo(operaciones, movimientos ?? []);
  const dentro = (value: string | null) => {
    const dia = fechaLimaReporte(value);
    if (!dia) return false;
    if (periodo === 'DIARIO') return dia === fecha;
    if (periodo === 'MENSUAL') return dia.slice(0, 7) === fecha.slice(0, 7);
    return Boolean(hasta && dia >= fecha && dia <= hasta);
  };
  return groups.flatMap((group) => group.citas
    .filter((cita) => dentro(cita.fechaCita) && (modalidad === 'TODAS' || cita.modalidad === modalidad))
    .map((cita) => {
      const movimientosCita = group.citas.length === 1 ? group.movimientos : group.movimientos.filter((movimiento) => {
        const evento = movimiento.fechaGarita ?? movimiento.fechaSalidaBalanza;
        return Boolean(evento && cita.fechaCita && new Date(evento).getTime() >= new Date(cita.fechaCita).getTime());
      });
      const retiroVacio = movimientosCita.find((movimiento) => movimiento.retiroVacio);
      const valido = movimientosCita.filter(segundoPesajeValido);
      const movimiento = movimientosCita.at(-1);
      const anulada = cita.estado === 'ANULADA';
      const espera = movimiento ? duracionReporte(cita.fechaGarita, movimiento.fechaGarita) : null;
      const esperaAlmacen = movimiento ? duracionReporte(movimiento.fechaGarita, movimiento.fechaInicioAtencion ?? null) : null;
      const operativo = movimiento && segundoPesajeValido(movimiento) ? duracionReporte(movimiento.fechaInicioAtencion ?? null, movimiento.fechaSalidaBalanza) : null;
      // En FCL cada cita corresponde a un contenedor: aunque comparta volante,
      // se reporta como una operación independiente y no como atención múltiple.
      const multiple = cita.modalidad !== 'FCL' && movimientosCita.length > 1;
      const estado = anulada ? 'Anulada'
        : retiroVacio ? 'Retiro vacío / no atendida'
        : multiple ? `Atención múltiple · ${movimientosCita.length} unidades`
          : movimiento && segundoPesajeValido(movimiento) ? 'Completado'
            : movimiento?.fechaGarita ? 'Primer pesaje GITS sin salida por balanza'
              : cita.fechaGarita ? 'En garita' : 'Programada';
      return {
        fechaCita: fechaCortaReporte(cita.fechaCita), horaCita: horaReporte(cita.fechaCita), volante: cita.volante,
        contenedor: cita.modalidad === 'FCL' ? cita.contenedor ?? movimiento?.contenedor ?? '—' : '—',
        placa: multiple ? `${movimientosCita.length} unidades` : movimiento?.placa ?? cita.unidad ?? '—',
        registro: anulada ? '' : cita.fechaGarita ? horaReporte(cita.fechaGarita) : '—',
        espera: anulada || retiroVacio ? '' : multiple ? 'Ver detalle' : espera ?? '—',
        ingreso: anulada || retiroVacio ? '' : multiple ? `${movimientosCita.length} ingresos` : movimiento?.fechaGarita ? horaReporte(movimiento.fechaGarita) : '—',
        esperaAlmacen: anulada || retiroVacio ? '' : multiple ? 'Por unidad' : esperaAlmacen ?? '—',
        salida: anulada || retiroVacio ? '' : multiple ? `${valido.length} salidas` : movimiento && segundoPesajeValido(movimiento) ? horaReporte(movimiento.fechaSalidaBalanza) : '—',
        atencion: anulada || retiroVacio ? '' : multiple ? 'Por unidad' : operativo ?? '—', estado,
        observacion: anulada ? 'Cita anulada' : retiroVacio ? 'Pesaje libre: retiro vacío / cancelado' : '', anulada,
        tonoEspera: tonoReporte(espera, 'ESPERA'), tonoAtencion: tonoReporte(operativo, 'OPERATIVO')
      };
    }))
    .sort((a, b) => `${a.fechaCita}${a.horaCita}${a.volante}`.localeCompare(`${b.fechaCita}${b.horaCita}${b.volante}`));
}

async function syncFalconIfEnabled() {
  if (process.env.FALCON_AUTO_SYNC_ENABLED !== 'true' || syncRunning) return;
  syncRunning = true;
  try {
    await importarFalcon();
    lastFalconSyncAt = new Date().toISOString();
    lastFalconSyncError = null;
  } catch (error) {
    lastFalconSyncError = error instanceof Error ? error.message : 'No se pudo sincronizar Falcon.';
  } finally {
    syncRunning = false;
  }
}

app.disable('x-powered-by');
app.set('trust proxy', 1);
app.use((_request, response, next) => {
  response.setHeader('X-Content-Type-Options', 'nosniff');
  response.setHeader('X-Frame-Options', 'DENY');
  response.setHeader('Referrer-Policy', 'no-referrer');
  response.setHeader('Cache-Control', 'no-store');
  next();
});
// La exportación individual envía las filas ya filtradas para reproducir la
// vista del usuario en Excel. Un turno completo puede superar 20 KB.
app.use(express.json({ limit: '2mb' }));

app.get('/api/auth/me', async (request, response) => {
  if (!autenticacionHabilitada()) {
    response.json({ enabled: false, user: null });
    return;
  }
  const user = await leerSesion(cookieValue(request, 'alfosac_dashboard_session'));
  response.json({ enabled: true, user });
});

app.post('/api/auth/login', async (request, response) => {
  if (!autenticacionHabilitada()) {
    response.status(409).json({ message: 'El inicio de sesión aún no está habilitado.' });
    return;
  }
  if (!loginPermitido(request)) {
    response.status(429).json({ message: 'Demasiados intentos. Espera 15 minutos antes de volver a intentarlo.' });
    return;
  }
  const email = typeof request.body?.email === 'string' ? request.body.email : '';
  const password = typeof request.body?.password === 'string' ? request.body.password : '';
  const user = await autenticarUsuario(email, password);
  if (!user) {
    registrarFalloLogin(request);
    await registrarAuditoria('LOGIN_FALLIDO', { email, ip: clientIp(request) });
    response.status(401).json({ message: 'Correo o contraseña incorrectos.' });
    return;
  }
  limpiarFallosLogin(request);
  const session = await crearSesion(user);
  sessionCookie(response, session.token, session.expiresAt);
  await registrarAuditoria('LOGIN_EXITOSO', { email: user.email, usuarioId: user.id, ip: clientIp(request) });
  response.json({ user, expiresAt: session.expiresAt.toISOString() });
});

app.post('/api/auth/logout', async (request, response) => {
  const token = cookieValue(request, 'alfosac_dashboard_session');
  const user = await leerSesion(token);
  await revocarSesion(token);
  clearSessionCookie(response);
  if (user) await registrarAuditoria('LOGOUT', { email: user.email, usuarioId: user.id, ip: clientIp(request) });
  response.status(204).end();
});

/** Todas las rutas operativas requieren sesión; las integraciones además son solo para administradores. */
app.use('/api', exigirAutenticacion);

app.post('/api/auth/users', exigirAdministrador, async (request: RequestAutenticado, response) => {
  const email = typeof request.body?.email === 'string' ? request.body.email : '';
  const nombre = typeof request.body?.nombre === 'string' ? request.body.nombre : '';
  const password = typeof request.body?.password === 'string' ? request.body.password : '';
  const rol = request.body?.rol as RolUsuario;
  if (!['ADMIN', 'OPERADOR', 'LECTURA'].includes(rol)) {
    response.status(400).json({ message: 'Indica un rol válido: ADMIN, OPERADOR o LECTURA.' });
    return;
  }
  try {
    const user = await crearUsuario({ email, nombre, password, rol });
    await registrarAuditoria('USUARIO_CREADO', { email: user.email, usuarioId: request.usuario?.id, ip: clientIp(request), detalle: rol });
    response.status(201).json({ user });
  } catch (error) {
    response.status(400).json({ message: error instanceof Error ? error.message : 'No se pudo crear el usuario.' });
  }
});

app.get('/api/auth/users', exigirAdministrador, async (_request: RequestAutenticado, response) => {
  try {
    response.json({ users: await listarUsuarios() });
  } catch {
    response.status(503).json({ message: 'No se pudo listar los usuarios.' });
  }
});

app.post('/api/auth/password', async (request: RequestAutenticado, response) => {
  const contrasenaActual = typeof request.body?.contrasenaActual === 'string' ? request.body.contrasenaActual : '';
  const contrasenaNueva = typeof request.body?.contrasenaNueva === 'string' ? request.body.contrasenaNueva : '';
  if (!request.usuario) {
    response.status(401).json({ message: 'Inicia sesión para cambiar la contraseña.' });
    return;
  }
  try {
    await cambiarContrasena({
      usuarioId: request.usuario.id,
      contrasenaActual,
      contrasenaNueva,
      tokenActual: cookieValue(request, 'alfosac_dashboard_session')
    });
    await registrarAuditoria('CONTRASENA_ACTUALIZADA', { email: request.usuario.email, usuarioId: request.usuario.id, ip: clientIp(request) });
    response.status(204).end();
  } catch (error) {
    response.status(400).json({ message: error instanceof Error ? error.message : 'No se pudo actualizar la contraseña.' });
  }
});

app.get('/api/health', async (_request, response) => {
  response.json({
    status: 'ok', timestamp: new Date().toISOString(), reportDate: fechaReporteActual(),
    falcon: { autoSync: process.env.FALCON_AUTO_SYNC_ENABLED === 'true', lastSyncAt: lastFalconSyncAt, lastError: lastFalconSyncError },
    gits: await diagnosticarGits()
  });
});

app.get('/api/integrations/falcon', async (_request, response) => {
  response.json({ ...(await diagnosticarFalcon()), autoSync: process.env.FALCON_AUTO_SYNC_ENABLED === 'true', lastSyncAt: lastFalconSyncAt, lastError: lastFalconSyncError });
});

app.get('/api/integrations/gits', async (_request, response) => {
  response.json(await diagnosticarGits());
});

app.get('/api/integrations/gits/schema-candidates', async (_request, response) => {
  try {
    response.json({
      message: 'Catálogo limitado de tablas y campos candidatos para citas, garita y despacho. Consulta de metadatos: no lee operaciones ni modifica GITS.',
      candidates: await listarCandidatosOperativosGits()
    });
  } catch (error) {
    response.status(503).json({ message: error instanceof Error ? error.message : 'No se pudo inspeccionar el catálogo de GITS.' });
  }
});

app.get('/api/integrations/gits/gate-catalog', async (_request, response) => {
  try {
    response.json({
      message: 'Catálogo técnico de vigilancia, tarja y balanza para identificar el registro previo de garita. Consulta de metadatos; no lee operaciones ni modifica GITS.',
      catalog: await catalogoGaritaGits()
    });
  } catch (error) {
    response.status(503).json({ message: error instanceof Error ? error.message : 'No se pudo consultar el catálogo de garita en GITS.' });
  }
});

app.get('/api/integrations/gits/gate-search', async (_request, response) => {
  try {
    response.json({
      message: 'Búsqueda amplia de metadatos para localizar una posible fuente de garita o atención. No consulta operaciones ni modifica GITS.',
      search: await buscarReferenciasGaritaGits()
    });
  } catch (error) {
    response.status(503).json({ message: error instanceof Error ? error.message : 'No se pudo buscar referencias de garita en GITS.' });
  }
});

app.get('/api/integrations/gits/ticket-attention-trace', async (request, response) => {
  const volante = String(request.query.volante ?? '').trim();
  if (!/^\d{1,30}$/.test(volante)) {
    response.status(400).json({ message: 'Indica un volante numérico: ?volante=147797.' });
    return;
  }
  try {
    response.json({
      message: 'Marcas del módulo de tickets/atención por volante para validar una posible hora de garita. Consulta de solo lectura.',
      trace: await trazarAtencionTicketGits(volante)
    });
  } catch (error) {
    response.status(503).json({ message: error instanceof Error ? error.message : 'No se pudo trazar la atención del ticket en GITS.' });
  }
});

app.get('/api/integrations/gits/gate-trace', async (request, response) => {
  const movimiento = String(request.query.movimiento ?? '').trim();
  if (!/^\d{1,30}$/.test(movimiento)) {
    response.status(400).json({ message: 'Indica el número de movimiento GITS: ?movimiento=000000000341741.' });
    return;
  }
  try {
    response.json({
      message: 'Marcas de vigilancia y tarja asociadas a un movimiento de balanza. Consulta de solo lectura para validar el registro de garita.',
      trace: await trazarGaritaGits(movimiento)
    });
  } catch (error) {
    response.status(503).json({ message: error instanceof Error ? error.message : 'No se pudo trazar vigilancia y tarja en GITS.' });
  }
});

app.get('/api/integrations/gits/movement-documents', async (request, response) => {
  const movimiento = String(request.query.movimiento ?? '').trim();
  if (!/^\d{1,30}$/.test(movimiento)) {
    response.status(400).json({ message: 'Indica el número de movimiento GITS: ?movimiento=000000000341741.' });
    return;
  }
  try {
    response.json({
      message: 'Documentos y tickets que GITS ya relaciona con el mismo movimiento de balanza. Consulta de solo lectura; no asocia operaciones por placa.',
      trace: await trazarDocumentosMovimientoGits(movimiento)
    });
  } catch (error) {
    response.status(503).json({ message: error instanceof Error ? error.message : 'No se pudieron trazar los documentos del movimiento en GITS.' });
  }
});

app.get('/api/integrations/gits/flow-samples', async (_request, response) => {
  try {
    response.json({
      message: 'Muestra técnica de hasta 12 filas por origen para validar llaves entre volante, movimiento de balanza y salida. Consulta de solo lectura.',
      samples: await obtenerMuestrasFlujoGits()
    });
  } catch (error) {
    response.status(503).json({ message: error instanceof Error ? error.message : 'No se pudieron consultar las muestras de GITS.' });
  }
});

app.get('/api/integrations/gits/flow-catalog', async (_request, response) => {
  try {
    response.json({
      message: 'Estructura técnica de las tablas candidatas: columnas, índices y relaciones declaradas. Consulta de metadatos; no lee ni modifica operaciones.',
      catalog: await catalogoTecnicoFlujoGits()
    });
  } catch (error) {
    response.status(503).json({ message: error instanceof Error ? error.message : 'No se pudo consultar el catálogo técnico de GITS.' });
  }
});

app.get('/api/integrations/gits/trace', async (request, response) => {
  const volante = String(request.query.volante ?? '').trim();
  if (!/^\d{1,30}$/.test(volante)) {
    response.status(400).json({ message: 'Indica un volante numérico: ?volante=123456.' });
    return;
  }
  try {
    response.json({
      message: 'Historial físico por volante: balanza, ingreso a almacén y salida. Consulta de solo lectura; un volante puede tener varios movimientos.',
      trace: await trazarVolanteGits(volante)
    });
  } catch (error) {
    response.status(503).json({ message: error instanceof Error ? error.message : 'No se pudo trazar el volante en GITS.' });
  }
});

/**
 * Expediente acotado para validar un caso que Operaciones ya conoce.
 * No acepta SQL ni realiza escrituras: reúne la cita Falcon con las marcas
 * físicas GITS y las trazas de vigilancia/tarja de sus movimientos.
 */
app.get('/api/investigations/case', async (request, response) => {
  const citaId = String(request.query.citaId ?? '').trim();
  const volante = String(request.query.volante ?? '').trim();
  if (!/^\d{1,30}$/.test(citaId) || !/^\d{1,30}$/.test(volante)) {
    response.status(400).json({ message: 'Indica citaId y volante numéricos, por ejemplo ?citaId=331984&volante=162866.' });
    return;
  }
  try {
    const [falcon, fisico, tickets] = await Promise.all([
      detalleCitaFalcon(citaId),
      trazarVolanteGits(volante),
      trazarAtencionTicketGits(volante)
    ]);
    const movimientos = fisico.events
      .map((item) => item.movimiento)
      .filter((item): item is string => Boolean(item))
      .slice(0, 8);
    const garita = await Promise.all(movimientos.map((movimiento) => trazarGaritaGits(movimiento)));
    response.json({
      message: 'Expediente de validación de solo lectura. No clasifica los eventos: la confirmación corresponde a Operaciones.',
      citaId,
      volante,
      falcon,
      gits: { fisico, tickets, garita }
    });
  } catch (error) {
    response.status(503).json({ message: error instanceof Error ? error.message : 'No se pudo reunir el expediente de investigación.' });
  }
});

app.get('/api/integrations/gits/flow-objects', async (_request, response) => {
  try {
    response.json({
      message: 'Vistas y tablas candidatas del flujo GITS. Consulta de metadatos; no lee ni modifica operaciones.',
      objects: await listarObjetosFlujoGits()
    });
  } catch (error) {
    response.status(503).json({ message: error instanceof Error ? error.message : 'No se pudieron consultar los objetos de GITS.' });
  }
});

app.get('/api/integrations/gits/free-weighing-catalog', async (_request, response) => {
  try {
    response.json({
      message: 'Catálogo técnico para ubicar Balanza Libre y sus campos. Consulta de solo lectura; no lee ni modifica operaciones.',
      candidates: await catalogoPesajeLibreGits()
    });
  } catch (error) {
    response.status(503).json({ message: error instanceof Error ? error.message : 'No se pudo consultar el catálogo de Balanza Libre.' });
  }
});

app.get('/api/integrations/gits/bridge-catalog', async (_request, response) => {
  try {
    response.json({
      message: 'Catálogo de las tablas puente entre volante, autorización de retiro, balanza y documento. Consulta de metadatos; no lee ni modifica operaciones.',
      catalog: await catalogoEnlacesGits()
    });
  } catch (error) {
    response.status(503).json({ message: error instanceof Error ? error.message : 'No se pudo consultar el catálogo de enlaces de GITS.' });
  }
});

app.get('/api/integrations/gits/daily-flow', async (request, response) => {
  const date = String(request.query.date ?? '');
  const requestedLimit = Number(request.query.limit ?? 50);
  const limit = Number.isFinite(requestedLimit) ? Math.max(1, Math.min(1_000, Math.floor(requestedLimit))) : 50;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    response.status(400).json({ message: 'Indica la fecha con ?date=AAAA-MM-DD.' });
    return;
  }
  try {
    const items = await consultarFlujoDiarioGits(date, limit);
    response.json({
      date,
      count: items.length,
      message: `Flujo diario de hasta ${limit} movimientos desde balanza y sus enlaces a documento, almacén y salida. Consulta de solo lectura; no sincroniza datos.`,
      items
    });
  } catch (error) {
    response.status(503).json({ message: error instanceof Error ? error.message : 'No se pudo consultar el flujo diario de GITS.' });
  }
});

app.get('/api/integrations/falcon/preview', async (request, response) => {
  const requestedLimit = Number(request.query.limit ?? 15);
  const limit = Number.isFinite(requestedLimit) ? Math.min(Math.max(Math.floor(requestedLimit), 1), 30) : 15;
  response.json(await vistaPreviaFalcon(limit));
});

app.get('/api/integrations/falcon/aerial-trace', async (request, response) => {
  const volante = String(request.query.volante ?? '').trim();
  if (!/^\d{1,30}$/.test(volante)) {
    response.status(400).json({ message: 'Indica un volante aéreo numérico: ?volante=83233.' });
    return;
  }
  try {
    response.json({
      message: 'Traza de solo lectura del retiro aéreo en Falcon. Sirve para validar placa y hora de registro; no modifica información.',
      trace: await trazarRetiroAereoFalcon(volante)
    });
  } catch (error) {
    response.status(503).json({ message: error instanceof Error ? error.message : 'No se pudo trazar el retiro aéreo en Falcon.' });
  }
});

app.get('/api/integrations/falcon/aerial-link-catalog', async (_request, response) => {
  try {
    response.json({
      message: 'Catálogo técnico de solo lectura para hallar la fuente de placa y peso del retiro aéreo. No lee ni modifica operaciones.',
      catalog: await catalogarEnlaceAereoFalcon()
    });
  } catch (error) {
    response.status(503).json({ message: error instanceof Error ? error.message : 'No se pudo consultar el catálogo de enlace aéreo.' });
  }
});

app.get('/api/integrations/falcon/aerial-link-module', async (_request, response) => {
  try {
    response.json({
      message: 'Fragmentos técnicos de solo lectura del procedimiento que alimenta la consulta de citas. No ejecuta el procedimiento ni modifica Falcon.',
      trace: await trazarModuloEnlaceAereoFalcon()
    });
  } catch (error) {
    response.status(503).json({ message: error instanceof Error ? error.message : 'No se pudo inspeccionar el procedimiento de citas.' });
  }
});

app.get('/api/integrations/falcon/aerial-operational-trace', async (request, response) => {
  const volante = String(request.query.volante ?? '').trim();
  if (!/^\d{1,30}$/.test(volante)) {
    response.status(400).json({ message: 'Indica un volante aéreo numérico: ?volante=83233.' });
    return;
  }
  try {
    response.json({
      message: 'Hitos aéreos obtenidos por la misma relación de Falcon usada en Extranet. Consulta de solo lectura; no modifica información.',
      items: await trazarOperacionAereaFalcon(volante)
    });
  } catch (error) {
    response.status(503).json({ message: error instanceof Error ? error.message : 'No se pudo trazar la operación aérea.' });
  }
});

app.get('/api/integrations/falcon/counts', async (request, response) => {
  const date = String(request.query.date ?? '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    response.status(400).json({ message: 'Indica la fecha con ?date=AAAA-MM-DD.' });
    return;
  }
  try { response.json({ date, items: await contarCitasPorHora(date) }); }
  catch (error) { response.status(503).json({ message: error instanceof Error ? error.message : 'No se pudo consultar Falcon.' }); }
});

app.get('/api/availability/current', async (request, response) => {
  const desde = String(request.query.desde ?? '');
  const dias = Number(request.query.dias ?? 7);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(desde) || !Number.isInteger(dias) || dias < 1 || dias > 14) {
    response.status(400).json({ message: 'Indica desde=AAAA-MM-DD y dias entre 1 y 14.' });
    return;
  }
  try { response.json({ desde, dias, fuente: 'FALCON_ACTUAL', snapshots: await consultarDisponibilidadFalcon(desde, dias) }); }
  catch (error) { response.status(503).json({ message: error instanceof Error ? error.message : 'No se pudo consultar la disponibilidad actual.' }); }
});

app.get('/api/availability/history', async (request, response) => {
  const date = String(request.query.date ?? '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    response.status(400).json({ message: 'Indica la fecha con ?date=AAAA-MM-DD.' });
    return;
  }
  try {
    response.json({ date, snapshot: await listarDisponibilidadHistorica(date) });
  } catch (error) {
    response.status(503).json({ message: error instanceof Error ? error.message : 'No se pudo consultar el historial de disponibilidad.' });
  }
});

app.get('/api/availability/history-range', async (request, response) => {
  const desde = String(request.query.desde ?? '');
  const hasta = String(request.query.hasta ?? '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(desde) || !/^\d{4}-\d{2}-\d{2}$/.test(hasta) || desde > hasta) {
    response.status(400).json({ message: 'Indica desde y hasta con el formato AAAA-MM-DD.' });
    return;
  }
  try { response.json({ desde, hasta, snapshots: await listarDisponibilidadHistoricaRango(desde, hasta) }); }
  catch (error) { response.status(503).json({ message: error instanceof Error ? error.message : 'No se pudo consultar el historial.' }); }
});

app.get('/api/investigations/falcon-closeout', async (request, response) => {
  const date = String(request.query.date ?? '');
  const modalidad = String(request.query.modalidad ?? '').toUpperCase();
  const allowed = ['FCL', 'LCL', 'BB'] as const;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !allowed.includes(modalidad as typeof allowed[number])) {
    response.status(400).json({ message: 'Indica date=AAAA-MM-DD y modalidad=FCL, LCL o BB.' });
    return;
  }
  try {
    response.json({
      message: 'Auditoría de cierre Falcon en solo lectura. Los grupos se comparan contra el cierre conocido antes de asignar una semántica.',
      audit: await auditarCierreFalcon(date, modalidad as typeof allowed[number])
    });
  } catch (error) {
    response.status(503).json({ message: error instanceof Error ? error.message : 'No se pudo auditar el cierre Falcon.' });
  }
});

app.get('/api/investigations/falcon-annulment-catalog', async (_request, response) => {
  try {
    response.json({
      message: 'Catálogo de tablas y vistas candidatas para anulaciones/cancelaciones. Solo metadatos; no lee citas ni modifica Falcon.',
      candidates: await buscarCandidatosAnulacionFalcon()
    });
  } catch (error) {
    response.status(503).json({ message: error instanceof Error ? error.message : 'No se pudo buscar el catálogo de anulaciones.' });
  }
});

app.get('/api/investigations/falcon-annulment-audit', async (request, response) => {
  const date = String(request.query.date ?? '');
  const modalidad = String(request.query.modalidad ?? '').toUpperCase();
  const allowed = ['FCL', 'LCL', 'BB'] as const;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !allowed.includes(modalidad as typeof allowed[number])) {
    response.status(400).json({ message: 'Indica date=AAAA-MM-DD y modalidad=FCL, LCL o BB.' });
    return;
  }
  try {
    response.json({
      message: 'Comparación de anuladas persistidas y citas sin atención que no figuran anuladas. Consulta de solo lectura.',
      audit: await auditarAnulacionesFalcon(date, modalidad as typeof allowed[number])
    });
  } catch (error) {
    response.status(503).json({ message: error instanceof Error ? error.message : 'No se pudo auditar las anulaciones Falcon.' });
  }
});

/**
 * Busca evidencias físicas del mismo día para citas posteriormente anuladas.
 * La coincidencia exige el mismo volante y el mismo día de primer pesaje; no
 * usa movimientos de una reprogramación posterior. Es una ayuda diagnóstica,
 * no una clasificación automática de "retiro vacío".
 */
app.get('/api/investigations/empty-withdrawal-candidates', async (request, response) => {
  const date = String(request.query.date ?? '');
  const modalidad = String(request.query.modalidad ?? '').toUpperCase();
  const allowed = ['FCL', 'LCL', 'BB'] as const;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !allowed.includes(modalidad as typeof allowed[number])) {
    response.status(400).json({ message: 'Indica date=AAAA-MM-DD y modalidad=FCL, LCL o BB.' });
    return;
  }
  try {
    const [audit, movimientos] = await Promise.all([
      auditarAnulacionesFalcon(date, modalidad as typeof allowed[number]),
      consultarFlujoDiarioGits(date, 1_000)
    ]);
    const normalizarVolante = (value: string | null) => (value ?? '').trim().replace(/^0+(?=\d)/, '');
    const porVolante = new Map<string, typeof movimientos>();
    for (const movimiento of movimientos) {
      const volante = normalizarVolante(movimiento.volante);
      if (!volante) continue;
      const lista = porVolante.get(volante) ?? [];
      lista.push(movimiento);
      porVolante.set(volante, lista);
    }
    const anuladas = audit.anuladas.map((cita) => {
      const fisicos = porVolante.get(normalizarVolante(cita.volante)) ?? [];
      return {
        cita,
        movimientosMismoDia: fisicos.map((movimiento) => {
          const mayorPeso = Math.max(Math.abs(movimiento.pesoInicial ?? 0), Math.abs(movimiento.pesoFinal ?? 0));
          const diferenciaPesajes = movimiento.pesoInicial == null || movimiento.pesoFinal == null
            ? null
            : Math.abs(movimiento.pesoFinal - movimiento.pesoInicial);
          return {
            ...movimiento,
            diferenciaPesajes,
            porcentajeDiferenciaPesajes: diferenciaPesajes == null || mayorPeso === 0
              ? null
              : Number(((diferenciaPesajes / mayorPeso) * 100).toFixed(2)),
            indicador: diferenciaPesajes == null
              ? 'SIN_SEGUNDO_PESAJE'
              : mayorPeso > 0 && diferenciaPesajes / mayorPeso <= 0.03
                ? 'PESOS_MUY_SIMILARES'
                : movimiento.cantidadTarjas === 0
                  ? 'SIN_TARJAS'
                  : 'MOVIMIENTO_CON_CARGA_O_TARJAS'
          };
        })
      };
    });
    response.json({
      date,
      modalidad,
      message: 'Cruce de solo lectura: anulaciones Falcon y primer pesaje GITS del mismo día. Un candidato requiere validación operativa; no se mezclan pesajes de reprogramaciones posteriores.',
      totalAnuladas: audit.anuladas.length,
      conMovimientoMismoDia: anuladas.filter((item) => item.movimientosMismoDia.length > 0),
      sinMovimientoMismoDia: anuladas.filter((item) => item.movimientosMismoDia.length === 0).map((item) => item.cita)
    });
  } catch (error) {
    response.status(503).json({ message: error instanceof Error ? error.message : 'No se pudieron cruzar anulaciones Falcon con movimientos GITS.' });
  }
});

app.get('/api/investigations/falcon-appointment-history', async (request, response) => {
  const volante = String(request.query.volante ?? '').trim();
  if (!/^\d{1,30}$/.test(volante)) {
    response.status(400).json({ message: 'Indica un volante numérico, por ejemplo ?volante=165421.' });
    return;
  }
  try {
    response.json({
      message: 'Historial Falcon de citas activas y anuladas por volante. Consulta de solo lectura.',
      volante,
      items: await historialCitasPorVolanteFalcon(volante)
    });
  } catch (error) {
    response.status(503).json({ message: error instanceof Error ? error.message : 'No se pudo leer el historial de citas.' });
  }
});

app.get('/api/integrations/falcon/event-candidates', async (_request, response) => {
  try {
    response.json({
      message: 'Catálogo de tablas y campos candidatos. Consulta de solo lectura; no incluye registros.',
      candidates: await buscarEventosOperativosFalcon()
    });
  } catch (error) {
    response.status(503).json({ message: error instanceof Error ? error.message : 'No se pudo inspeccionar Falcon.' });
  }
});

app.get('/api/integrations/falcon/with-exit-control', async (request, response) => {
  const requestedLimit = Number(request.query.limit ?? 10);
  const limit = Number.isInteger(requestedLimit) ? Math.min(Math.max(requestedLimit, 1), 20) : 10;
  try {
    response.json({
      message: 'Citas vinculadas a control de salida. Consulta de solo lectura para análisis.',
      items: await listarCitasConControlSalida(limit)
    });
  } catch (error) {
    response.status(503).json({ message: error instanceof Error ? error.message : 'No se pudo consultar Falcon.' });
  }
});

app.get('/api/integrations/falcon/with-logistic-events', async (request, response) => {
  const requestedLimit = Number(request.query.limit ?? 5);
  const limit = Number.isInteger(requestedLimit) ? Math.min(Math.max(requestedLimit, 1), 10) : 5;
  try {
    response.json({
      message: 'Muestra limitada de citas históricas con tarja o salida. Consulta de solo lectura para validar el flujo.',
      items: await listarCitasConEventosLogisticos(limit)
    });
  } catch (error) {
    response.status(503).json({ message: error instanceof Error ? error.message : 'No se pudo consultar Falcon.' });
  }
});

app.get('/api/integrations/falcon/citas', async (request, response) => {
  const date = String(request.query.date ?? '');
  const modalidad = String(request.query.modalidad ?? '').toUpperCase();
  const hour = Number(request.query.hour ?? Number.NaN);
  const modalidades = ['FCL', 'LCL', 'BB'] as const;

  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    response.status(400).json({ message: 'Indica la fecha con ?date=AAAA-MM-DD.' });
    return;
  }
  if (!modalidades.includes(modalidad as typeof modalidades[number])) {
    response.status(400).json({ message: 'Indica ?modalidad=FCL, LCL o BB.' });
    return;
  }
  if (!Number.isInteger(hour) || hour < 0 || hour > 23) {
    response.status(400).json({ message: 'Indica ?hour=0 hasta 23.' });
    return;
  }

  try {
    const items = await consultarCitasPorHora(date, modalidad as typeof modalidades[number], hour);
    response.json({ date, modalidad, hour: String(hour).padStart(2, '0'), count: items.length, items });
  } catch (error) {
    response.status(503).json({ message: error instanceof Error ? error.message : 'No se pudo consultar Falcon.' });
  }
});

app.get('/api/integrations/falcon/citas/:citaId', async (request, response) => {
  response.json(await detalleCitaFalcon(request.params.citaId));
});

app.get('/api/dashboard/summary', (_request, response) => {
  cargarFlujoDashboard().then((flow) => response.json({
    mode: modoDemostracion() ? 'demo' : 'reportes',
    updatedAt: new Date().toISOString(),
    reportDate: fechaReporteConfigurada(),
    sources: modoDemostracion() ? { demo: 'ACTIVA' } : {
      falcon: process.env.FALCON_SYNC_ENABLED === 'true' ? 'PENDIENTE_DE_CONEXION' : 'DESACTIVADA',
      gits: process.env.GITS_SYNC_ENABLED === 'true' ? 'PENDIENTE_DE_CONEXION' : 'DESACTIVADA'
    },
    summary: flow.summary
  })).catch(() => response.json({ mode: 'demo', updatedAt: new Date().toISOString(), reportDate: fechaReporteConfigurada(), sources: {}, summary: crearResumen(operacionesDemo, fechaReporteActual()) }));
});

app.get('/api/dashboard/flow', (_request, response) => {
  cargarFlujoDashboard().then((flow) => response.json({ reportDate: flow.date, groups: flow.groups, incidents: incidenciasOperativas() }))
    .catch((error) => response.status(503).json({ message: error instanceof Error ? error.message : 'No se pudo cargar el flujo operativo.' }));
});

app.get('/api/dashboard/operations', (_request, response) => {
  if (modoDemostracion()) {
    response.json({ mode: 'demo', reportDate: fechaReporteConfigurada(), operations: operacionesDemo });
    return;
  }
  listarOperaciones().then((stored) => response.json({ mode: stored.length > 0 ? 'reportes' : 'demo', reportDate: fechaReporteConfigurada(), operations: stored.length > 0 ? stored : operacionesDemo }))
    .catch(() => response.json({ mode: 'demo', reportDate: fechaReporteConfigurada(), operations: operacionesDemo }));
});

app.get('/api/reports/operations', async (request, response) => {
  const periodo = String(request.query.periodo ?? 'DIARIO').toUpperCase() as PeriodoReporte;
  const fechaRecibida = String(request.query.fecha ?? fechaReporteActual());
  const fecha = periodo === 'MENSUAL' && /^\d{4}-\d{2}$/.test(fechaRecibida) ? `${fechaRecibida}-01` : fechaRecibida;
  const hasta = typeof request.query.hasta === 'string' ? request.query.hasta : null;
  const modalidad = String(request.query.modalidad ?? 'TODAS').toUpperCase() as ModalidadReporte;
  if (!['DIARIO', 'MENSUAL', 'RANGO'].includes(periodo)) {
    response.status(400).json({ message: 'Indica periodo=DIARIO, MENSUAL o RANGO.' });
    return;
  }
  if (!(periodo === 'DIARIO' || periodo === 'RANGO' ? /^\d{4}-\d{2}-\d{2}$/.test(fecha) : /^\d{4}-\d{2}(-\d{2})?$/.test(fecha))) {
    response.status(400).json({ message: periodo === 'DIARIO' ? 'Indica fecha=AAAA-MM-DD.' : 'Indica fecha=AAAA-MM o AAAA-MM-DD.' });
    return;
  }
  if (periodo === 'RANGO' && (!hasta || !/^\d{4}-\d{2}-\d{2}$/.test(hasta) || hasta < fecha)) {
    response.status(400).json({ message: 'Para un rango indica desde y hasta como AAAA-MM-DD.' });
    return;
  }
  if (!['TODAS', 'FCL', 'LCL'].includes(modalidad)) {
    response.status(400).json({ message: 'Indica modalidad=TODAS, FCL o LCL.' });
    return;
  }
  try {
    if (modoDemostracion()) {
      response.json(crearReporteOperativo(operacionesDemo, periodo, fecha, modalidad, movimientosDemo, null, hasta));
      return;
    }
    try {
      const directo = await consultarReporteDirecto(periodo, fecha, hasta, modalidad);
      response.json(crearReporteOperativo(directo.operations, periodo, fecha, modalidad, directo.movimientos, directo.cierre, hasta));
    } catch {
      // Si una fuente corporativa está temporalmente caída, el historial propio
      // sigue disponible para no interrumpir al usuario.
      const operations = await listarOperacionesParaReporte(periodo, fecha, hasta ?? undefined);
      response.json(crearReporteOperativo(operations, periodo, fecha, modalidad, null, null, hasta));
    }
  } catch (error) {
    response.status(503).json({ message: error instanceof Error ? error.message : 'No se pudo generar el reporte.' });
  }
});

app.get('/api/reports/operations.xlsx', async (request, response) => {
  const periodo = String(request.query.periodo ?? 'DIARIO').toUpperCase() as PeriodoReporte;
  const fechaRecibida = String(request.query.fecha ?? fechaReporteActual());
  const fecha = periodo === 'MENSUAL' && /^\d{4}-\d{2}$/.test(fechaRecibida) ? `${fechaRecibida}-01` : fechaRecibida;
  const hasta = typeof request.query.hasta === 'string' ? request.query.hasta : null;
  const modalidad = String(request.query.modalidad ?? 'TODAS').toUpperCase() as ModalidadReporte;
  if (!['DIARIO', 'MENSUAL', 'RANGO'].includes(periodo) || !['TODAS', 'FCL', 'LCL'].includes(modalidad)
    || (periodo === 'RANGO' && (!hasta || !/^\d{4}-\d{2}-\d{2}$/.test(hasta) || hasta < fecha))) {
    response.status(400).json({ message: 'Parámetros de reporte no válidos.' });
    return;
  }
  try {
    let report;
    if (modoDemostracion()) {
      report = crearReporteOperativo(operacionesDemo, periodo, fecha, modalidad, movimientosDemo, null, hasta);
    } else {
      try {
        const directo = await consultarReporteDirecto(periodo, fecha, hasta, modalidad);
        report = crearReporteOperativo(directo.operations, periodo, fecha, modalidad, directo.movimientos, directo.cierre, hasta);
      } catch {
        const operations = await listarOperacionesParaReporte(periodo, fecha, hasta ?? undefined);
        report = crearReporteOperativo(operations, periodo, fecha, modalidad, null, null, hasta);
      }
    }
    const excel = await reporteAExcel(report);
    response.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    response.setHeader('Content-Disposition', `attachment; filename="reporte-${periodo.toLowerCase()}-${fecha}-${modalidad.toLowerCase()}.xlsx"`);
    response.send(excel);
  } catch (error) {
    response.status(503).json({ message: error instanceof Error ? error.message : 'No se pudo descargar el reporte.' });
  }
});

/** Descarga el mismo detalle de seguimiento, con períodos históricos. */
app.get('/api/reports/tracking.xlsx', async (request, response) => {
  const periodo = String(request.query.periodo ?? 'DIARIO').toUpperCase() as PeriodoReporte;
  const fechaRecibida = String(request.query.fecha ?? fechaReporteActual());
  const fecha = periodo === 'MENSUAL' && /^\d{4}-\d{2}$/.test(fechaRecibida) ? `${fechaRecibida}-01` : fechaRecibida;
  const hasta = typeof request.query.hasta === 'string' ? request.query.hasta : null;
  const modalidad = String(request.query.modalidad ?? 'TODAS').toUpperCase() as ModalidadReporte;
  if (!['DIARIO', 'MENSUAL', 'RANGO'].includes(periodo) || !['TODAS', 'FCL', 'LCL'].includes(modalidad)
    || (periodo === 'RANGO' && (!hasta || !/^\d{4}-\d{2}-\d{2}$/.test(hasta) || hasta < fecha))) {
    response.status(400).json({ message: 'Parámetros de seguimiento no válidos.' });
    return;
  }
  try {
    let operaciones: Operacion[];
    let movimientos: GitsDailyFlowItem[] | null;
    if (modoDemostracion()) {
      operaciones = operacionesDemo;
      movimientos = movimientosDemo;
    } else {
      try {
        const directo = await consultarReporteDirecto(periodo, fecha, hasta, modalidad);
        operaciones = directo.operations;
        movimientos = directo.movimientos;
      } catch {
        operaciones = await listarOperacionesParaReporte(periodo, fecha, hasta ?? undefined);
        movimientos = null;
      }
    }
    const filas = crearFilasSeguimientoReporte(operaciones, movimientos, periodo, fecha, hasta, modalidad);
    const titulo = `Seguimiento operativo · ${periodo === 'RANGO' ? `${fecha} al ${hasta}` : periodo === 'MENSUAL' ? fecha.slice(0, 7) : fecha} · ${modalidad === 'TODAS' ? 'FCL y LCL' : modalidad}`;
    const excel = await seguimientoAExcel(titulo, filas);
    response.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    response.setHeader('Content-Disposition', `attachment; filename="seguimiento-${periodo.toLowerCase()}-${fecha}-${modalidad.toLowerCase()}.xlsx"`);
    response.send(excel);
  } catch (error) {
    response.status(503).json({ message: error instanceof Error ? error.message : 'No se pudo descargar el seguimiento.' });
  }
});

app.post('/api/dashboard/flow.xlsx', async (request, response) => {
  const titulo = typeof request.body?.titulo === 'string' ? request.body.titulo.slice(0, 180) : 'Vista individual';
  type FilaSeguimientoEntrada = Partial<FilaSeguimientoExcel>;
  const fuente: FilaSeguimientoEntrada[] = Array.isArray(request.body?.filas) ? request.body.filas.slice(0, 10_000) as FilaSeguimientoEntrada[] : [];
  const texto = (value: unknown, max = 120) => typeof value === 'string' ? value.slice(0, max) : '—';
  const tono = (value: unknown): FilaSeguimientoExcel['tonoEspera'] =>
    value === 'ok' || value === 'warning' || value === 'alert' ? value : 'neutral';
  const filas: FilaSeguimientoExcel[] = fuente.map((fila: FilaSeguimientoEntrada) => ({
    fechaCita: texto(fila?.fechaCita, 24), horaCita: texto(fila?.horaCita, 20), volante: texto(fila?.volante, 30), contenedor: texto(fila?.contenedor, 40),
    placa: texto(fila?.placa, 40), registro: texto(fila?.registro, 20), espera: texto(fila?.espera, 30),
    ingreso: texto(fila?.ingreso, 30), esperaAlmacen: texto(fila?.esperaAlmacen, 30), salida: texto(fila?.salida, 30), atencion: texto(fila?.atencion, 30),
    estado: texto(fila?.estado, 180), observacion: texto(fila?.observacion, 220), anulada: fila?.anulada === true,
    tonoEspera: tono(fila?.tonoEspera), tonoAtencion: tono(fila?.tonoAtencion)
  }));
  try {
    const excel = await seguimientoAExcel(titulo, filas);
    response.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    response.setHeader('Content-Disposition', `attachment; filename="seguimiento-${fechaReporteActual()}.xlsx"`);
    response.send(excel);
  } catch (error) {
    response.status(503).json({ message: error instanceof Error ? error.message : 'No se pudo descargar el seguimiento.' });
  }
});

app.get('/api/reports/operations.csv', async (request, response) => {
  const periodo = String(request.query.periodo ?? 'DIARIO').toUpperCase() as PeriodoReporte;
  const fechaRecibida = String(request.query.fecha ?? fechaReporteActual());
  const fecha = periodo === 'MENSUAL' && /^\d{4}-\d{2}$/.test(fechaRecibida) ? `${fechaRecibida}-01` : fechaRecibida;
  const hasta = typeof request.query.hasta === 'string' ? request.query.hasta : null;
  const modalidad = String(request.query.modalidad ?? 'TODAS').toUpperCase() as ModalidadReporte;
  if (!['DIARIO', 'MENSUAL', 'RANGO'].includes(periodo) || !['TODAS', 'FCL', 'LCL'].includes(modalidad)
    || (periodo === 'RANGO' && (!hasta || !/^\d{4}-\d{2}-\d{2}$/.test(hasta) || hasta < fecha))) {
    response.status(400).json({ message: 'Parámetros de reporte no válidos.' });
    return;
  }
  try {
    const operations = modoDemostracion() ? operacionesDemo : await listarOperacionesParaReporte(periodo, fecha, hasta ?? undefined);
    const report = crearReporteOperativo(operations, periodo, fecha, modalidad, null, null, hasta);
    response.setHeader('Content-Type', 'text/csv; charset=utf-8');
    response.setHeader('Content-Disposition', `attachment; filename="reporte-${periodo.toLowerCase()}-${fecha}-${modalidad.toLowerCase()}.csv"`);
    response.send(`\uFEFF${reporteACsv(report)}`);
  } catch (error) {
    response.status(503).json({ message: error instanceof Error ? error.message : 'No se pudo descargar el reporte.' });
  }
});

app.get('/api/dashboard/pending-arrivals', (_request, response) => {
  listarPendientesLlegada().then((operations) => response.json({ operations }))
    .catch(() => response.json({ operations: [] }));
});

app.post('/api/integrations/falcon/import/maritime', async (_request, response) => {
  if (process.env.FALCON_IMPORT_ENABLED !== 'true') {
    response.status(409).json({ imported: false, message: 'La importación está desactivada. Define FALCON_IMPORT_ENABLED=true para habilitarla explícitamente.' });
    return;
  }
  try {
    const [source, anuladas] = await Promise.all([leerOperacionesMaritimas(10_000), leerAnulacionesMaritimas(10_000)]);
    const operations = source.map((item) => ({
      id: item.id, modalidad: item.modalidad, estado: item.fechaCompletado ? 'COMPLETADA' as const : item.fechaIngresoDespacho ? 'EN_DESPACHO' as const : item.fechaGarita ? 'EN_GARITA' as const : 'AGENDADA' as const,
      volante: item.volante, unidad: item.unidad, contenedor: item.contenedor, fechaCita: item.fechaCita, fechaGarita: item.fechaGarita,
      fechaIngresoDespacho: item.fechaIngresoDespacho, fechaCompletado: item.fechaCompletado ?? null,
      pesoDeclarado: item.pesoDeclarado ?? null, telefonoContacto: item.telefonoContacto ?? null, autorizacionRetiro: item.autorizacionRetiro ?? null, fuente: 'FALCON' as const
    }));
    const anuladasOperacion = anuladas.map((item) => ({
      id: item.id, modalidad: item.modalidad, estado: 'ANULADA' as const,
      volante: item.volante, unidad: item.unidad, fechaCita: item.fechaCita,
      fechaGarita: null, fechaIngresoDespacho: null, fechaCompletado: null,
      pesoDeclarado: null, fuente: 'FALCON' as const
    }));
    await guardarOperaciones([...operations, ...anuladasOperacion]);
    await retirarMaritimasNoVigentes(fechaReporteActual(), [...source.map((item) => item.id), ...anuladas.map((item) => item.id)]);
    flowCache = null;
    response.json({ imported: true, count: operations.length, anuladas: anuladasOperacion.length, message: 'Importación marítima completada en la base propia del dashboard.' });
  } catch (error) {
    response.status(503).json({ imported: false, message: error instanceof Error ? error.message : 'No se pudo importar Falcon.' });
  }
});

app.post('/api/integrations/falcon/import', async (_request, response) => {
  if (process.env.FALCON_IMPORT_ENABLED !== 'true') {
    response.status(409).json({ imported: false, message: 'La importación está desactivada. Define FALCON_IMPORT_ENABLED=true para habilitarla explícitamente.' });
    return;
  }
  try {
    const result = await importarFalcon();
    lastFalconSyncAt = new Date().toISOString();
    lastFalconSyncError = null;
    response.json({ imported: true, ...result, message: 'Datos de Falcon actualizados en la base propia del dashboard.' });
  } catch (error) {
    response.status(503).json({ imported: false, message: error instanceof Error ? error.message : 'No se pudo importar Falcon.' });
  }
});

async function iniciarServidor() {
  await Promise.all([asegurarEsquemaDisponibilidad(), asegurarEsquemaAutenticacion(), asegurarEsquemaOperaciones()]);
  app.listen(port, () => {
    console.log(`Dashboard API disponible en el puerto ${port}`);
    const configuredInterval = Number(process.env.FALCON_SYNC_INTERVAL_SECONDS ?? 300);
    const intervalSeconds = Number.isFinite(configuredInterval) ? Math.max(60, Math.floor(configuredInterval)) : 300;
    void syncFalconIfEnabled();
    setInterval(() => void syncFalconIfEnabled(), intervalSeconds * 1_000);
    setInterval(() => void capturarDisponibilidadNocturna().catch((error) => console.error('No se pudo capturar la disponibilidad:', error)), 30_000);
  });
}

void iniciarServidor().catch((error) => {
  console.error('No se pudo iniciar el dashboard de forma segura:', error);
  process.exitCode = 1;
});

