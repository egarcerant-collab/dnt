import 'server-only';
import { aplicarAjuste, leerAjustes } from './ajustes';
import { leerExcel, norm } from './excel-source';
import { semaforoCaso } from './filtros';
import { casosFuente } from './fuente';
import { actualizarJson, getStore } from './store';
import { hoyColombia } from '../fecha';
import { MAX_CONTROLES, type Caso, type Control, type Estado, type NuevoControlInput, type TipoAlerta } from './types';

const ARCHIVO_SEGUIMIENTOS = 'seguimientos-app.json';
const DIAS_SIN_CONTROL = 28;
const DIAS_CONTROL_VENCIDO = 14;
const ESTADOS_CERRADOS: Estado[] = ['RECUPERADO', 'FALLECIDO', 'DESCARTADO', 'DESERTADO'];

interface RegistroApp {
  controles: Control[];
  estado?: Estado;
  fechaRecuperacion?: string | null;
  ipsAtencionPrimaria?: string;
  actualizadoEn: string;
}
type SeguimientosApp = Record<string, RegistroApp>;

const dias = (desde: string | null, hasta: string) =>
  desde ? Math.round((new Date(hasta).getTime() - new Date(desde).getTime()) / 864e5) : null;


export function ultimoControl(c: Caso): Control | null {
  const conFecha = c.controles.filter(k => k.fecha);
  return conFecha.length ? conFecha.reduce((a, b) => (b.fecha! > a.fecha! ? b : a)) : null;
}

/** hayCruce: la base trae la hoja SIVIGILA (SEM xx); sin ella no se generan alertas de cruce. */
function calcularAlertas(c: Caso, corte: string, hayCruce: boolean): TipoAlerta[] {
  const a: TipoAlerta[] = [];
  // Cerrado: por estado o por semáforo (color del libro). Un recuperado puede seguir recibiendo controles, pero sin alertas de seguimiento
  const sem = semaforoCaso(c).clave;
  const cerradoSem = sem === 'RECUPERADO' || sem === 'FALLECIDO' || sem === 'DESCARTADO';
  const abierto = !ESTADOS_CERRADOS.includes(c.estado) && !cerradoSem;
  const ultimo = ultimoControl(c);
  const desdeNotif = dias(c.fechaNotificacion, corte);

  if (abierto && c.controles.length === 0 && desdeNotif != null && desdeNotif > DIAS_SIN_CONTROL) a.push('SIN_CONTROL_4_SEMANAS');
  else if (abierto && ultimo && (dias(ultimo.fecha, corte) ?? 0) > DIAS_CONTROL_VENCIDO) a.push('CONTROL_VENCIDO');
  if (hayCruce && c.estado === 'FALLECIDO' && c.condicionFinalSivigila !== '2') a.push('FALLECIDO_SIN_AJUSTE_SIVIGILA');
  if (c.estado === 'SIN DILIGENCIAR' && !cerradoSem) a.push('SIN_ESTADO');
  // Alerta POSIBLE_RECUPERADO desactivada a solicitud de la EPSI (no se muestra)
  if (hayCruce && !c.enSivigila) a.push('NO_CRUZA_SIVIGILA');
  return a;
}

export interface Base {
  casos: Caso[];
  fechaCorte: string;
  almacenamiento: 'drive' | 'local';
  baseDisponible: boolean;
  origenBase: 'archivo-local' | 'almacenamiento' | 'ninguno';
  sivigila: { hoja: string | null; total: number; sinSeguimiento: number };
  /** Registros eliminados por la EPSI (ocultos en toda la app, restaurables por el administrador). */
  eliminados: { id: string; nombre: string; documento: string; ips: string; motivo: string; por: string; fecha: string }[];
}

export async function obtenerBase(): Promise<Base> {
  const store = getStore();
  // Base y controles se leen en paralelo
  const [excel, fuente, appLeido, ajustes] = await Promise.all([leerExcel(), casosFuente(), store.leer<SeguimientosApp>(ARCHIVO_SEGUIMIENTOS), leerAjustes()]);
  const app = appLeido ?? {};

  const eliminados: Base['eliminados'] = [];
  const vigentes = fuente.filter(c => {
    const e = ajustes[c.id]?.eliminado;
    if (e) eliminados.push({ id: c.id, nombre: c.nombre, documento: `${c.tipoDocumento} ${c.documento}`, ips: c.ipsSeguimiento, ...e });
    return !e;
  });
  const casos: Caso[] = vigentes.map(original => {
    const base = aplicarAjuste(original, ajustes[original.id]);
    const reg = app[base.id];
    const siv = excel.sivigila.get(base.documento);
    const controles = [...base.controles, ...(reg?.controles ?? [])].map((k, i) => ({ ...k, numero: i + 1 }));
    return {
      ...base,
      controles,
      estado: reg?.estado ?? base.estado,
      fechaRecuperacion: reg?.fechaRecuperacion ?? base.fechaRecuperacion,
      ipsAtencionPrimaria: reg?.ipsAtencionPrimaria ?? base.ipsAtencionPrimaria,
      // El color del libro manda, salvo que el prestador haya registrado un estado nuevo en la app
      semaforoExcel: reg?.estado ? null : base.semaforoExcel ?? null,
      enSivigila: !!siv,
      condicionFinalSivigila: siv?.condicionFinal ?? null,
      upgdNotifica: siv?.upgd || null,
      alertas: [],
    };
  });

  const corte = hoyColombia();
  casos.forEach(c => (c.alertas = calcularAlertas(c, corte, !!excel.hojaSivigila)));

  const docs = new Set(casos.map(c => c.documento));
  return {
    casos,
    fechaCorte: corte,
    almacenamiento: store.tipo,
    baseDisponible: excel.disponible,
    origenBase: excel.origen,
    sivigila: {
      hoja: excel.hojaSivigila,
      total: excel.sivigila.size,
      sinSeguimiento: [...excel.sivigila.keys()].filter(d => !docs.has(d)).length,
    },
    eliminados,
  };
}

export async function obtenerCaso(id: string): Promise<{ caso: Caso; fechaCorte: string } | null> {
  const base = await obtenerBase();
  const caso = base.casos.find(c => c.id === id);
  return caso ? { caso, fechaCorte: base.fechaCorte } : null;
}

/** Guarda un control diligenciado por el prestador (siguiente bloque libre de AY..KF). */
export async function registrarControl(id: string, input: NuevoControlInput, usuario: string): Promise<number> {
  const base = (await casosFuente()).find(c => c.id === id);
  if (!base || (await leerAjustes())[id]?.eliminado) throw new Error('Caso no encontrado');
  const ahora = new Date().toISOString();
  let numero = 0;

  await actualizarJson<SeguimientosApp>(ARCHIVO_SEGUIMIENTOS, () => ({}), app => {
    const reg: RegistroApp = app[id] ?? { controles: [], actualizadoEn: '' };
    if (base.controles.length + reg.controles.length >= MAX_CONTROLES) {
      throw new Error(`El libro admite máximo ${MAX_CONTROLES} controles por niño`);
    }
    reg.controles.push({ numero: 0, ...input, origen: 'app', registradoPor: usuario, registradoEn: ahora });
    numero = base.controles.length + reg.controles.length;
    if (input.estado) {
      reg.estado = input.estado;
      if (input.estado === 'RECUPERADO') reg.fechaRecuperacion = input.fecha;
    }
    reg.actualizadoEn = ahora;
    app[id] = reg;
  });
  return numero;
}

/** Columna AX: IPS / ESE de atención primaria, diligenciada por el prestador. */
export async function registrarAtencionPrimaria(id: string, valor: string): Promise<void> {
  if (!(await casosFuente()).some(c => c.id === id)) throw new Error('Caso no encontrado');
  await actualizarJson<SeguimientosApp>(ARCHIVO_SEGUIMIENTOS, () => ({}), app => {
    const reg: RegistroApp = app[id] ?? { controles: [], actualizadoEn: '' };
    reg.ipsAtencionPrimaria = valor.trim().slice(0, 150);
    reg.actualizadoEn = new Date().toISOString();
    app[id] = reg;
  });
}
