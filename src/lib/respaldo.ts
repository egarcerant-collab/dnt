import 'server-only';
import crypto from 'crypto';
import { gzipSync } from 'zlib';
import { enviarCorreo, plantilla } from './correo';
import { getStore } from './dnt/store';
import { horaColombia, hoyColombia } from './fecha';

/**
 * Respaldo diario de la información de la app (03_DATOS_APP):
 * - Se guarda comprimido en Drive (04_RESPALDOS) y se conservan los últimos DIAS_RETENCION.
 * - Se envía un correo de confirmación; si existe BACKUP_PASSWORD, adjunta el respaldo CIFRADO (AES-256-GCM).
 * Los PDF de historias clínicas y la base Excel no se incluyen (ya están en Drive y pesan >185 MB).
 */
const ARCHIVOS = [
  'seguimientos-app.json',
  'historias.json',
  'mensajes.json',
  'prestadores.json',
  'usuarios.json',
  'correos-enviados.json',
  'auditoria-exportaciones.json',
  'directorio-primaria.json',
  'avisos-primaria.json',
  'ajustes-casos.json',
  'preregistro.json',
  'casos-adicionales.json',
  'base-meta.json',
];
const DIAS_RETENCION = 30;
const MAX_ADJUNTO = 20 * 1024 * 1024;
export const DESTINO_RESPALDO = process.env.BACKUP_EMAIL || 'egarcerant@dusakawiepsi.com';

const MAGICO = Buffer.from('NUTRIA1');

/** Cifra con AES-256-GCM; clave derivada de BACKUP_PASSWORD con scrypt. Formato: NUTRIA1|sal|iv|tag|datos. */
export function cifrar(datos: Buffer, clave: string): Buffer {
  const sal = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const llave = crypto.scryptSync(clave, sal, 32);
  const c = crypto.createCipheriv('aes-256-gcm', llave, iv);
  const cuerpo = Buffer.concat([c.update(datos), c.final()]);
  return Buffer.concat([MAGICO, sal, iv, c.getAuthTag(), cuerpo]);
}

export interface ResultadoRespaldo {
  nombre: string;
  tamano: number;
  registros: Record<string, number>;
  correo: { ok: boolean; motivo?: string };
  eliminados: string[];
  nota: string;
  cambios: string[];
}

/** Índice de respaldos: nota y resumen de cambios de cada uno (para verlos sin descargar el archivo). */
const ARCHIVO_INDICE = 'respaldos-indice.json';
export interface EntradaIndice { creado: string; origen: 'automatico' | 'manual'; por: string; nota: string; cambios: string[]; registros: Record<string, number>; prestadores: string[]; usuarios: string[] }
export type IndiceRespaldos = Record<string, EntradaIndice>;

export async function leerIndiceRespaldos(): Promise<IndiceRespaldos> {
  return (await getStore().leer<IndiceRespaldos>(ARCHIVO_INDICE).catch(() => null)) ?? {};
}

const NOMBRES: Record<string, [string, string]> = {
  'seguimientos-app.json': ['niño con registros en la app', 'niños con registros en la app'],
  'historias.json': ['historia clínica', 'historias clínicas'],
  'mensajes.json': ['mensaje', 'mensajes'],
  'prestadores.json': ['prestador', 'prestadores'],
  'usuarios.json': ['usuario', 'usuarios'],
  'ajustes-casos.json': ['corrección de registro', 'correcciones de registros'],
  'preregistro.json': ['cargue de pre-registro', 'cargues de pre-registro'],
  'casos-adicionales.json': ['niño incorporado', 'niños incorporados'],
  'directorio-primaria.json': ['correo de IPS primaria', 'correos de IPS primaria'],
  'avisos-primaria.json': ['niño avisado a IPS primaria', 'niños avisados a IPS primaria'],
};

/** Resumen legible de lo que cambió frente al respaldo anterior. */
function resumirCambios(antes: EntradaIndice | undefined, registros: Record<string, number>, prestadores: string[], usuarios: string[]): string[] {
  if (!antes) return ['Primer respaldo con resumen de cambios'];
  const c: string[] = [];
  const nuevosP = prestadores.filter(p => !antes.prestadores.includes(p));
  const quitadosP = antes.prestadores.filter(p => !prestadores.includes(p));
  if (nuevosP.length) c.push(`Prestador nuevo: ${nuevosP.join(', ')}`);
  if (quitadosP.length) c.push(`Prestador retirado o desactivado: ${quitadosP.join(', ')}`);
  const nuevosU = usuarios.filter(u => !antes.usuarios.includes(u));
  if (nuevosU.length) c.push(`Usuario nuevo: ${nuevosU.join(', ')}`);
  for (const [archivo, [uno, varios]] of Object.entries(NOMBRES)) {
    if (archivo === 'prestadores.json' && (nuevosP.length || quitadosP.length)) continue;
    if (archivo === 'usuarios.json' && nuevosU.length) continue;
    const d = (registros[archivo] ?? 0) - (antes.registros[archivo] ?? 0);
    if (d) c.push(`${d > 0 ? '+' : '−'}${Math.abs(d)} ${Math.abs(d) === 1 ? uno : varios}`);
  }
  return c.length ? c : ['Sin cambios frente al respaldo anterior'];
}

export async function crearRespaldo(origen: 'automatico' | 'manual', por = 'sistema', notaTexto = ''): Promise<ResultadoRespaldo> {
  const nota = notaTexto.trim().slice(0, 300);
  const store = getStore();
  const contenido: Record<string, unknown> = {};
  const registros: Record<string, number> = {};
  for (const nombre of ARCHIVOS) {
    const datos = await store.leer<unknown>(nombre, { fresco: true });
    contenido[nombre] = datos;
    registros[nombre] = Array.isArray(datos) ? datos.length : datos && typeof datos === 'object' ? Object.keys(datos).length : 0;
  }

  const fecha = hoyColombia();
  const hora = horaColombia();
  const nombre = `respaldo-${fecha}-${hora}.json.gz`;
  // Resumen de cambios frente al último respaldo registrado en el índice
  const lista = <T,>(v: unknown, k: string) => (Array.isArray(v) ? (v as Record<string, T>[]).map(x => String(x[k] ?? '')).filter(Boolean).sort() : []);
  // Solo prestadores activos: así se ve cuándo uno entra o sale de la red
  const activos = Array.isArray(contenido['prestadores.json']) ? (contenido['prestadores.json'] as { activo?: boolean }[]).filter(p => p.activo !== false) : [];
  const prestadores = lista(activos, 'ips');
  const usuarios = lista(contenido['usuarios.json'], 'usuario');
  const indice = await leerIndiceRespaldos();
  const ultimo = Object.keys(indice).sort().at(-1);
  const cambios = resumirCambios(ultimo ? indice[ultimo] : undefined, registros, prestadores, usuarios);
  const paquete = gzipSync(Buffer.from(JSON.stringify({ app: 'Nutria', creado: new Date().toISOString(), origen, por, nota, cambios, archivos: contenido })));
  await store.guardarArchivo(nombre, paquete, 'application/gzip');

  // Retención: se eliminan los respaldos de más de DIAS_RETENCION días
  const limite = new Date(Date.now() - DIAS_RETENCION * 864e5).toISOString().slice(0, 10);
  const eliminados: string[] = [];
  for (const r of await store.listarRespaldos()) {
    if (r.nombre.slice(9, 19) < limite) {
      await store.eliminarRespaldo(r.nombre).catch(() => undefined);
      eliminados.push(r.nombre);
    }
  }

  // Índice: se agrega este respaldo y se quitan los ya eliminados por retención
  const vigentes = new Set((await store.listarRespaldos()).map(r => r.nombre));
  vigentes.add(nombre);
  const nuevoIndice: IndiceRespaldos = Object.fromEntries(Object.entries(indice).filter(([n]) => vigentes.has(n)));
  nuevoIndice[nombre] = { creado: new Date().toISOString(), origen, por, nota, cambios, registros, prestadores, usuarios };
  await store.escribir(ARCHIVO_INDICE, nuevoIndice);

  const clave = process.env.BACKUP_PASSWORD;
  const adjunto = clave && paquete.length <= MAX_ADJUNTO ? { nombre: `${nombre}.cifrado`, contenido: cifrar(paquete, clave) } : null;
  const filas: [string, string | number][] = [
    ['Archivo', nombre],
    ...(nota ? [['Nota', nota] as [string, string]] : []),
    ['Cambios frente al respaldo anterior', cambios.join(' · ')],
    ['Tamaño', `${(paquete.length / 1024).toFixed(1)} KB`],
    ['Controles (niños con registros en la app)', registros['seguimientos-app.json']],
    ['Historias clínicas registradas', registros['historias.json']],
    ['Mensajes', registros['mensajes.json']],
    ['Prestadores', registros['prestadores.json']],
    ['Usuarios', registros['usuarios.json']],
    ['Respaldos antiguos eliminados', eliminados.length],
  ];
  const { html, texto } = plantilla(
    `Respaldo ${origen === 'automatico' ? 'diario' : 'manual'} · ${fecha} ${hora.replace('h', ':')}`,
    [
      `Se creó el respaldo de la información de Nutria y quedó guardado en Google Drive (carpeta 04_RESPALDOS, se conservan ${DIAS_RETENCION} días).`,
      adjunto
        ? 'Se adjunta una copia CIFRADA (AES-256). Para abrirla use: npx tsx scripts/descifrar-respaldo.ts <archivo> con la clave de respaldo.'
        : 'No se adjunta copia porque no hay clave de respaldo configurada (BACKUP_PASSWORD). El archivo está disponible en Administración → Respaldos.',
    ],
    filas,
  );
  const correo = await enviarCorreo({
    para: [DESTINO_RESPALDO],
    asunto: `Respaldo Nutria ${fecha} ${hora.replace('h', ':')}${adjunto ? ' (adjunto cifrado)' : ''}`,
    html,
    texto,
    adjuntos: adjunto ? [adjunto] : undefined,
  });

  return { nombre, tamano: paquete.length, registros, correo, eliminados, nota, cambios };
}
