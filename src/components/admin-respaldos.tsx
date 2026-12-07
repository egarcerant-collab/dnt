'use client';

import { useEffect, useState } from 'react';

interface Respaldo { nombre: string; tamano: number; fecha: string; nota?: string; cambios?: string[]; origen?: 'automatico' | 'manual' | null; por?: string | null }

/** "respaldo-2026-10-05-15h35.json.gz" → "05/10/2026 · 3:35 p. m." (hora Colombia). */
function fechaHora(nombre: string): string {
  const m = nombre.match(/(\d{4})-(\d{2})-(\d{2})(?:-(\d{2})h(\d{2}))?/);
  if (!m) return nombre;
  const fecha = `${m[3]}/${m[2]}/${m[1]}`;
  if (!m[4]) return fecha;
  const h = Number(m[4]);
  return `${fecha} · ${h % 12 || 12}:${m[5]} ${h < 12 ? 'a. m.' : 'p. m.'}`;
}

export function AdminRespaldos({ destino, cifrado }: { destino: string; cifrado: boolean }) {
  const [lista, setLista] = useState<Respaldo[] | null>(null);
  const [estado, setEstado] = useState<{ ok: boolean; t: string } | null>(null);
  const [creando, setCreando] = useState(false);
  const [nota, setNota] = useState('');

  async function cargar() {
    const res = await fetch('/api/admin/respaldos', { cache: 'no-store' });
    setLista(res.ok ? await res.json() : []);
  }
  useEffect(() => { cargar(); }, []);

  async function crear() {
    setCreando(true);
    setEstado(null);
    try {
      const res = await fetch('/api/admin/respaldos', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ nota }) });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(d.error || 'No se pudo crear el respaldo');
      setEstado({
        ok: !!d.correo?.ok,
        t: `Respaldo ${d.nombre} creado (${(d.tamano / 1024).toFixed(1)} KB). ${d.correo?.ok ? `Enviado a ${destino}.` : `No se envió el correo: ${d.correo?.motivo}.`}`,
      });
      setNota('');
      cargar();
    } catch (e) {
      setEstado({ ok: false, t: (e as Error).message });
    } finally {
      setCreando(false);
    }
  }

  return (
    <section className="tarjeta flex flex-col gap-3 p-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="font-semibold">Respaldos de seguridad</h2>
          <p className="text-sm text-slate-600">
            Todos los días a las 6:00 a. m. se respalda la información de la app (controles, historias registradas, mensajes, prestadores y usuarios)
            en Drive (04_RESPALDOS, 30 días) y se envía el aviso a <b>{destino}</b>.
            {cifrado ? ' El correo incluye una copia cifrada.' : ' Para recibir la copia adjunta cifrada configure BACKUP_PASSWORD en Vercel.'}
          </p>
        </div>
      </div>
      <div className="flex flex-wrap items-end gap-2">
        <label className="flex min-w-72 flex-1 flex-col gap-1 text-sm">
          <span className="etiqueta">Nota del respaldo (opcional)</span>
          <input value={nota} onChange={e => setNota(e.target.value)} maxLength={300} placeholder="Ej.: ingreso de Mundo Medic IPS a la red · antes de cargar la base SE 47" className="input" />
        </label>
        <button className="boton h-[38px]" onClick={crear} disabled={creando}>{creando ? 'Creando…' : 'Crear respaldo ahora'}</button>
      </div>
      <p className="-mt-1 text-xs text-slate-500">Cada respaldo muestra además, de forma automática, qué cambió frente al anterior (prestadores, usuarios, controles, historias, mensajes…).</p>
      {estado && <p className={`text-sm ${estado.ok ? 'text-marca-700' : 'text-red-600'}`}>{estado.t}</p>}
      {lista === null ? (
        <p className="text-sm text-slate-500">Cargando respaldos…</p>
      ) : lista.length === 0 ? (
        <p className="text-sm text-slate-500">Aún no hay respaldos.</p>
      ) : (
        <ul className="divide-y divide-slate-100 text-sm">
          {lista.map(r => (
            <li key={r.nombre} className="flex flex-wrap items-start justify-between gap-x-3 gap-y-1 py-2">
              <span className="w-56 font-medium text-marca-900">
                {fechaHora(r.nombre)}
                {r.origen && <span className="block text-xs font-normal text-slate-500">{r.origen === 'manual' ? `Manual${r.por ? ` · ${r.por}` : ''}` : 'Automático'}</span>}
              </span>
              <span className="min-w-0 flex-1">
                <span className="block font-mono text-xs text-slate-600">{r.nombre}</span>
                {r.nota && <span className="mt-0.5 block text-sm font-semibold text-slate-800">📝 {r.nota}</span>}
                {!!r.cambios?.length && (
                  <span className="mt-1 flex flex-wrap gap-1">
                    {r.cambios.map(c => (
                      <span key={c} className={`rounded px-1.5 py-0.5 text-[11px] ${/^Prestador|^Usuario/.test(c) ? 'bg-amber-100 font-semibold text-amber-900' : /^Sin cambios/.test(c) ? 'bg-slate-100 text-slate-500' : 'bg-marca-50 text-marca-800'}`}>{c}</span>
                    ))}
                  </span>
                )}
              </span>
              <span className="text-xs text-slate-500">{(r.tamano / 1024).toFixed(1)} KB</span>
              <a className="text-marca-700 hover:underline" href={`/api/admin/respaldos?descargar=${encodeURIComponent(r.nombre)}`}>Descargar</a>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
