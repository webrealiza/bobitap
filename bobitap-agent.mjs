#!/usr/bin/env node
// Agente de Bobitap: se queda encendido en un servidor junto a la impresora,
// resta el filamento de tus bobinas y cuenta qué se está imprimiendo, para
// verlo desde el móvil o la web estés donde estés.
//
// Sin dependencias. Node 18 o posterior. De la impresora solo LEE.
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const VERSION = '1.4.4';

/** Cambiar de bobina antes de este avance de la impresión se toma como haberse equivocado. */
const SWAP_IS_A_MISTAKE = 0.1;
const DEFAULT_SERVER = 'https://bobitap.capotisapps.com';
const EVERY_MS = 5000;
export const KINDS = { octoprint: 'OctoPrint', moonraker: 'Klipper', prusalink: 'Prusa' };

// ---------------------------------------------------------------- filamento

const DENSITY = [['PETG', 1.27], ['PCTG', 1.23], ['PET', 1.38], ['PLA', 1.24], ['ABS', 1.04], ['ASA', 1.07],
  ['TPU', 1.21], ['TPE', 1.2], ['PA', 1.14], ['PC', 1.2], ['PPS', 1.35], ['PP', 0.9], ['HIPS', 1.04], ['PVA', 1.23]];

/** Lo que pesan `mm` milímetros de filamento de 1,75 mm. */
export function gramsFor(mm, material = 'PLA') {
  const density = DENSITY.find(([name]) => String(material).toUpperCase().startsWith(name))?.[1] ?? 1.24;
  return Math.PI * (0.175 / 2) ** 2 * (mm / 10) * density;
}

// ---------------------------------------------------------------- impresoras

async function request(url, { key, method = 'GET', body, timeout = 10000 } = {}) {
  try {
    return await fetch(url, {
      method,
      headers: { ...(key && { 'X-Api-Key': key }), ...(body && { 'Content-Type': 'application/json' }) },
      body: body && JSON.stringify(body),
      signal: AbortSignal.timeout(timeout),
    });
  } catch {
    throw new Error('No se pudo conectar con la impresora. Revisa la dirección.');
  }
}

async function json(response) {
  if (response.status === 401 || response.status === 403) throw new Error('La impresora no acepta la clave.');
  if (!response.ok) throw new Error(`La impresora respondió ${response.status}.`);
  return response.json();
}

const clamp = v => Math.min(1, Math.max(0, v));
const label = (printing, paused) => (paused ? 'En pausa' : printing ? 'Imprimiendo' : 'Lista');

function octoFilament(f) {
  const result = {};
  for (const [name, value] of Object.entries(f || {})) {
    const tool = /^tool(\d+)$/.exec(name);
    if (tool && value?.length > 0) result[tool[1]] = value.length;
  }
  return result;
}

/** Los milímetros por cabezal que el laminador deja escritos en el propio archivo. */
export function gcodeFilament(text) {
  // PrusaSlicer y Orca: «; filament used [mm] = 5728.77, 120.5». Bambu Studio:
  // «; total filament length [mm] : 7269.15». Cura: «;Filament used: 1.23m, 0.4m».
  const slicer = /^; (?:filament used \[mm\] *=|total filament length \[mm\] *:) *([\d., ]+?)\s*$/m.exec(text);
  const cura = !slicer && /^;Filament used: *([\d.]+m(?:, *[\d.]+m)*)/m.exec(text);
  // PrusaSlicer en binario (.bgcode) lo guarda sin comentario: «filament used [mm]=5728.77».
  const binary = !slicer && !cura && /filament used \[mm\]=([\d., ]+)/.exec(text);
  const values = slicer || binary ? (slicer || binary)[1].split(',').map(Number)
    : cura ? cura[1].split(',').map(v => parseFloat(v) * 1000) : [];
  return byTool(values);
}

const byTool = values => Object.fromEntries(Object.entries(values).filter(([, mm]) => mm > 0));

/** Sin nota del laminador, se suma lo que el archivo manda extruir. */
export function extrudedFilament(text) {
  const totals = [];
  let absolute = true, tool = 0, e = 0;
  for (const [line] of text.matchAll(/^(?:G[0-3]|G92|M8[23]|T\d)\b[^;\n]*/gm)) {
    const command = line.split(/\s/, 1)[0];
    if (command === 'M82' || command === 'M83') absolute = command === 'M82';
    // Bambu usa T255 y T1000 para órdenes internas, no son cabezales.
    else if (command[0] === 'T') { const n = Number(command.slice(1)); if (n < 16) tool = n; }
    else {
      const value = / E(-?\d*\.?\d+)/.exec(line);
      if (!value) continue;
      const v = Number(value[1]);
      if (command !== 'G92') totals[tool] = (totals[tool] ?? 0) + (absolute ? v - e : v);
      if (command === 'G92' || absolute) e = v;
    }
  }
  return byTool(totals.map(mm => Math.round(mm * 100) / 100));
}

// Cada archivo se descarga para leerlo una sola vez.
const fromFile = new Map();

/** Si la impresora no dice cuánto gasta (OctoPrint no analiza mientras imprime), se lee del archivo. */
async function fileFilament(url, apiKey, version) {
  const id = `${url}@${version}`;
  if (!fromFile.has(id)) {
    const r = await request(url, { key: apiKey, timeout: 120000 });
    if (!r.ok) throw new Error(`La impresora respondió ${r.status}.`);
    const text = await r.text();
    const noted = gcodeFilament(text);
    fromFile.clear();
    fromFile.set(id, Object.keys(noted).length ? noted : extrudedFilament(text));
  }
  return fromFile.get(id);
}

async function octoprint({ address, apiKey }) {
  const get = async p => json(await request(address + p, { key: apiKey }));
  const d = await get('/api/job');
  const file = d.job?.file ?? {};
  let filamentMm = octoFilament(d.job?.filament);
  if (!Object.keys(filamentMm).length && file.path) {
    const encoded = file.path.split('/').map(encodeURIComponent).join('/');
    const info = await get(`/api/files/${file.origin || 'local'}/${encoded}`).catch(() => null);
    filamentMm = octoFilament(info?.gcodeAnalysis?.filament);
    if (!Object.keys(filamentMm).length && (file.origin || 'local') === 'local') {
      filamentMm = await fileFilament(`${address}/downloads/files/local/${encoded}`, apiKey, `${file.date}-${file.size}`).catch(() => ({}));
    }
  }
  const state = d.state || '';
  const paused = state.startsWith('Paus');
  const printing = paused || /^(Printing|Resuming|Finishing)/.test(state);
  const completion = d.progress?.completion;
  return {
    state: printing ? label(printing, paused) : state === 'Operational' ? 'Lista' : state,
    printing, paused, file: file.name ?? null,
    progress: completion == null ? null : clamp(completion / 100),
    filamentMm, secondsLeft: d.progress?.printTimeLeft ?? null,
  };
}

async function moonraker({ address, apiKey }) {
  const get = async p => (await json(await request(address + p, { key: apiKey }))).result ?? {};
  const { status = {} } = await get('/printer/objects/query?print_stats&virtual_sdcard');
  const stats = status.print_stats ?? {};
  const file = stats.filename || null;
  const meta = file ? await get('/server/files/metadata?filename=' + encodeURIComponent(file)).catch(() => ({})) : {};
  const paused = stats.state === 'paused';
  const printing = paused || stats.state === 'printing';
  let filamentMm = meta.filament_total > 0 ? { 0: meta.filament_total } : {};
  if (!Object.keys(filamentMm).length && file) {
    const url = `${address}/server/files/gcodes/${file.split('/').map(encodeURIComponent).join('/')}`;
    filamentMm = await fileFilament(url, apiKey, `${meta.modified}-${meta.size}`).catch(() => ({}));
  }
  const total = Object.values(filamentMm).reduce((sum, mm) => sum + mm, 0);
  return {
    state: label(printing, paused), printing, paused, file,
    progress: stats.state === 'complete' ? 1
      : total > 0 ? clamp((stats.filament_used || 0) / total) : status.virtual_sdcard?.progress ?? null,
    filamentMm,
    secondsLeft: meta.estimated_time ? Math.max(0, Math.round(meta.estimated_time - (stats.print_duration || 0))) : null,
  };
}

async function prusalink({ address, apiKey }) {
  const status = await json(await request(address + '/api/v1/status', { key: apiKey }));
  const response = await request(address + '/api/v1/job', { key: apiKey });
  const job = response.status === 204 ? {} : await json(response);
  const state = status.printer?.state;
  const paused = state === 'PAUSED' || state === 'ATTENTION';
  const printing = paused || state === 'PRINTING';
  const meta = job.file?.meta ?? {};
  const first = v => Number(Array.isArray(v) ? v[0] : v) || 0;
  const mm = first(meta['filament used [mm]']) || first(meta['filament used [g]']) / gramsFor(1000) * 1000;
  let filamentMm = mm > 0 ? { 0: mm } : {};
  const download = job.file?.refs?.download;
  if (!mm && download?.startsWith('/')) {
    filamentMm = await fileFilament(address + encodeURI(download), apiKey, `${job.file.m_timestamp}-${job.file.size}`).catch(() => ({}));
  }
  return {
    state: label(printing, paused), printing, paused, file: job.file?.display_name ?? job.file?.name ?? null,
    progress: state === 'FINISHED' ? 1 : job.progress == null ? null : clamp(job.progress / 100),
    filamentMm, secondsLeft: job.time_remaining ?? null,
  };
}

const DRIVERS = { octoprint, moonraker, prusalink };

// ---------------------------------------------------------------- cámara

const MAX_PHOTO = 400_000;

/** Una foto de la cámara de la impresora, o null si no hay o no responde. Solo lee. */
export async function takePhoto(printer) {
  const base = printer.address;
  const same = url => { // las cámaras suelen anunciarse como «localhost»: se usa la dirección que sí alcanzamos
    try { const u = new URL(url, base); return base + u.pathname + u.search; } catch { return null; }
  };
  const candidates = ['/webcam/?action=snapshot'];
  try {
    if (printer.kind === 'moonraker') {
      const list = await json(await request(base + '/server/webcams/list', { key: printer.apiKey }));
      for (const cam of list.result?.webcams ?? []) if (cam.snapshot_url) candidates.unshift(same(cam.snapshot_url));
    } else if (printer.kind === 'octoprint') {
      const settings = await json(await request(base + '/api/settings', { key: printer.apiKey }));
      if (settings.webcam?.snapshotUrl) candidates.unshift(same(settings.webcam.snapshotUrl));
    }
  } catch { /* se prueba la ruta habitual */ }
  for (const candidate of candidates.filter(Boolean)) {
    try {
      const url = candidate.startsWith('http') ? candidate : base + candidate;
      const r = await request(url, { key: printer.apiKey });
      if (!r.ok || !/^image\/jpeg/i.test(r.headers.get('content-type') || '')) continue;
      const bytes = Buffer.from(await r.arrayBuffer());
      if (bytes.length > 1000 && bytes.length <= MAX_PHOTO) return bytes;
    } catch { /* siguiente */ }
  }
  return null;
}
export const readPrinter = printer => DRIVERS[printer.kind](printer);

export function normalizeAddress(text) {
  let value = String(text || '').trim().replace(/\/+$/, '');
  if (value && !value.includes('://')) value = 'http://' + value;
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('Dirección no válida.');
  return value;
}

/** Pide permiso a OctoPrint: hay que aceptarlo en su página web. */
export async function askOctoPrint(address, log = console.log) {
  const start = await request(address + '/plugin/appkeys/request', { method: 'POST', body: { app: 'Bobitap' } });
  if (start.status !== 201) throw new Error('Este OctoPrint no permite pedir permiso. Pasa la clave a mano.');
  const { app_token: token } = await start.json();
  log(`Abre ${address} en el navegador y acepta el aviso de Bobitap.`);
  for (let i = 0; i < 90; i++) {
    await new Promise(r => setTimeout(r, 2000));
    const poll = await request(`${address}/plugin/appkeys/request/${token}`);
    if (poll.status === 200) return (await poll.json()).api_key;
    if (poll.status !== 202) break;
  }
  throw new Error('No se ha dado permiso en OctoPrint.');
}

// ---------------------------------------------------------------- el agente

export function createAgent(config, save, log = console.log) {
  let last = { state: 'Arrancando', error: null, job: null };
  let unlinked = false;
  let photoAt = 0;
  let photoFor = '';

  async function bobitap(method, route, body) {
    const r = await fetch((config.server || DEFAULT_SERVER) + route, {
      method,
      headers: { Authorization: 'Bearer ' + config.token, ...(body && { 'Content-Type': 'application/json' }) },
      body: body && JSON.stringify(body),
      signal: AbortSignal.timeout(15000),
    });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) throw Object.assign(new Error(d.error || `Bobitap respondió ${r.status}.`), { status: r.status });
    return d;
  }

  const tools = job => Object.keys(job.filamentMm).sort((a, b) => a - b);

  /** Sube una foto cada minuto mientras imprime y otra al terminar. Sin cámara o con BOBITAP_FOTO=0, no hace nada. */
  async function photo(status) {
    if (config.photo === false || process.env.BOBITAP_FOTO === '0' || !status.jobId) return;
    const ending = !status.printing && photoFor !== status.jobId + ':fin';
    if (!ending && !(status.printing && Date.now() - photoAt > 60_000)) return;
    photoAt = Date.now();
    const bytes = await takePhoto(config.printer);
    if (!bytes) return;
    const r = await fetch((config.server || DEFAULT_SERVER) + '/v1/print-status/photo', {
      method: 'PUT',
      headers: { Authorization: 'Bearer ' + config.token, 'Content-Type': 'image/jpeg', 'X-Job': status.jobId },
      body: bytes,
      signal: AbortSignal.timeout(15000),
    }).catch(() => null);
    if (r?.ok && ending) photoFor = status.jobId + ':fin';
  }

  /** La cuenta ya no existe o quitó este servidor: se olvida de ella y espera a que lo vinculen de nuevo. */
  function unlink() {
    unlinked = true;
    delete config.token;
    delete config.job;
    last = { state: 'Sin vincular', error: null, job: null };
    log('Este servidor ya no está vinculado a ninguna cuenta (se borró la cuenta o se quitó el acceso). Vuélvelo a vincular desde la página.');
  }

  /** Si otro (la app del ordenador) ya seguía esta impresión, continúa la suya para no restar dos veces. */
  async function adopt(now) {
    const { status } = await bobitap('GET', '/v1/print-status');
    if (!status?.jobId || status.finished || status.file !== now.file) return null;
    if ((status.progress ?? 0) > (now.progress ?? 0) + 0.02) return null;
    const spoolByTool = {}, sent = {};
    for (const t of status.tools) {
      if (!t.spoolId) continue;
      spoolByTool[t.tool] = t.spoolId;
      sent[t.spoolId] = Math.round(t.grams);
    }
    return { id: status.jobId, spoolByTool, sent };
  }

  async function follow(now) {
    let job = config.job;
    if (now.printing && now.file) {
      const isNew = !job || job.finished || job.file !== now.file || (now.progress ?? 0) < job.progress - 0.05;
      if (isNew) {
        const old = await adopt(now);
        job = config.job = {
          id: old?.id ?? crypto.randomBytes(8).toString('hex'),
          file: now.file, filamentMm: now.filamentMm, progress: now.progress ?? 0, finished: false,
          spoolByTool: old?.spoolByTool ?? {}, sent: old?.sent ?? {}, announced: old ? ['started'] : [],
        };
        log(`Impresión: ${now.file}`);
      } else {
        job.progress = Math.max(job.progress, now.progress ?? 0);
        if (!Object.keys(job.filamentMm).length) job.filamentMm = now.filamentMm;
      }
    } else if (job && !job.finished) {
      if (job.file === now.file && (now.progress ?? 0) >= 0.999) job.progress = 1;
      job.finished = true;
      log(job.progress >= 1 ? 'Impresión terminada.' : 'Impresión detenida.');
    }
    return config.job;
  }

  /** Reparte las bobinas cargadas en el orden en que se cargaron; si no cuadra, no adivina. */
  function assign(job, spools) {
    // Una bobina borrada deja libre su cabezal: si no, la que se cargue después no restaría.
    for (const [tool, id] of Object.entries(job.spoolByTool)) {
      if (spools.some(s => s.id === id)) continue;
      delete job.spoolByTool[tool];
      delete job.sent[id];
    }
    // Se quitó la bobina de la impresora en plena impresión: ya no es la de este cabezal.
    if (!job.finished) {
      for (const [tool, id] of Object.entries(job.spoolByTool)) {
        if (spools.find(s => s.id === id)?.loaded !== false) continue;
        delete job.spoolByTool[tool];
        if (!(job.sent[id] > 0)) continue;
        if (job.progress < SWAP_IS_A_MISTAKE) {
          // Al principio es una equivocación: no gastó nada de esa bobina, se le devuelve.
          (job.refund ??= []).push(id);
        } else {
          // Más tarde es un cambio de bobina: lo gastado se queda en la anterior.
          ((job.released ??= {})[tool] ??= []).push(id);
        }
      }
    }
    const free = tools(job).filter(t => !job.spoolByTool[t]);
    const used = Object.values(job.spoolByTool);
    const loaded = spools.filter(s => s.loaded && !used.includes(s.id)).sort((a, b) => a.loadedAt - b.loadedAt);
    if (!free.length || free.length !== loaded.length) return;
    free.forEach((t, i) => { job.spoolByTool[t] = loaded[i].id; });
  }

  const material = (job, tool, spools) => spools.find(s => s.id === job.spoolByTool[tool])?.material ?? 'PLA';
  const usedGrams = (job, tool, spools) => gramsFor(job.filamentMm[tool] * job.progress, material(job, tool, spools));
  /** Lo gastado en este cabezal por las bobinas que ya no están, que no se le cobra a la de ahora. */
  const before = (job, tool) => (job.released?.[tool] ?? [])
    .filter(id => id !== job.spoolByTool[tool])
    .reduce((sum, id) => sum + (job.sent[id] ?? 0), 0);
  const spent = (job, tool, spools) => Math.max(0, usedGrams(job, tool, spools) - before(job, tool));

  async function deduct(job, spools) {
    const usage = [];
    for (const tool of tools(job)) {
      const spoolId = job.spoolByTool[tool];
      if (!spoolId || !spools.some(s => s.id === spoolId)) continue;
      const grams = Math.round(spent(job, tool, spools));
      if (grams !== (job.sent[spoolId] ?? 0)) usage.push({ spoolId, grams });
    }
    // Las bobinas que se quitaron por equivocación recuperan lo que se les había restado.
    const refund = (job.refund ?? []).filter(id => spools.some(s => s.id === id) && !usage.some(u => u.spoolId === id));
    for (const spoolId of refund) usage.push({ spoolId, grams: 0 });
    if (!usage.length) return;
    await bobitap('POST', '/v1/prints/usage', { jobId: job.id, usage });
    for (const u of usage) job.sent[u.spoolId] = u.grams;
    for (const id of refund) delete job.sent[id];
    delete job.refund;
  }

  async function announce(job, spools) {
    if (!tools(job).length) return;
    const type = !job.finished ? 'started' : job.progress >= 1 ? 'finished' : 'stopped';
    if (job.announced.includes(type)) return;
    const grams = tools(job).reduce((sum, t) =>
      sum + (job.finished ? usedGrams(job, t, spools) : gramsFor(job.filamentMm[t], material(job, t, spools))), 0);
    await bobitap('POST', '/v1/prints/event', {
      jobId: job.id, type, file: job.file, grams: Math.round(grams),
      missingSpool: tools(job).some(t => !job.spoolByTool[t]),
    });
    job.announced.push(type);
  }

  function statusOf(now, job, spools) {
    return {
      printer: KINDS[config.printer.kind], state: now.state, printing: now.printing, paused: now.paused,
      finished: job?.finished ?? false, file: job?.file ?? '', jobId: job?.id ?? '',
      progress: job?.progress ?? null, secondsLeft: now.printing ? now.secondsLeft : null,
      tools: job ? tools(job).map(t => ({
        tool: Number(t), spoolId: job.spoolByTool[t] ?? '',
        grams: Math.round(spent(job, t, spools)),
        totalGrams: Math.round(gramsFor(job.filamentMm[t], material(job, t, spools))),
      })) : [],
    };
  }

  async function tick() {
    try {
      const now = await readPrinter(config.printer);
      const { spools } = await bobitap('GET', '/v1/spools');
      const job = await follow(now);
      if (job) {
        assign(job, spools);
        await deduct(job, spools);
        await announce(job, spools);
      }
      const status = statusOf(now, job, spools);
      await bobitap('PUT', '/v1/print-status', status);
      await photo(status).catch(() => {});
      // Nombre y color de cada bobina, para enseñarlos en la página.
      const names = Object.fromEntries(spools.map(x => [x.id, { name: x.name || `${x.material} ${x.colorName}`, color: x.color }]));
      last = { state: now.state, error: null, job: status, spools: names };
    } catch (e) {
      // 401 de Bobitap: la cuenta ya no existe o este servidor dejó de estar vinculado.
      if (e.status === 401 && config.token) return unlink(), save();
      if (last.error !== e.message) log('Aviso: ' + e.message);
      last = { ...last, error: e.message };
    }
    save();
  }

  return { tick, get last() { return last; }, get unlinked() { return unlinked; } };
}

/** ¿Hay un agente más nuevo? Devuelve sus datos, o null si este está al día o no se sabe. */
export async function newerAgent(server = DEFAULT_SERVER) {
  try {
    const r = await fetch(server + '/version/?agent', { signal: AbortSignal.timeout(10000) });
    const d = await r.json();
    const parts = v => String(v).split('.').map(Number);
    const [a, b] = [parts(d.version), parts(VERSION)];
    const i = [0, 1, 2].find(n => (a[n] || 0) !== (b[n] || 0));
    return r.ok && i !== undefined && (a[i] || 0) > (b[i] || 0) ? { version: d.version, url: d.url, notes: d.notes || '' } : null;
  } catch {
    return null;
  }
}

/** Canjea el código que da la app por la llave de este agente. */
export async function pair(config, code) {
  const r = await fetch((config.server || DEFAULT_SERVER) + '/v1/agents/pair', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code, name: os.hostname() }),
    signal: AbortSignal.timeout(15000),
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(d.error || `Bobitap respondió ${r.status}.`);
  config.token = d.token;
}

// ---------------------------------------------------------------- página en un puerto propio

const LOGO = '<svg viewBox="0 0 100 100" aria-hidden="true"><rect width="100" height="100" rx="22" fill="#F2B705"/><circle cx="46" cy="49" r="30" fill="none" stroke="#171A1F" stroke-width="10"/><circle cx="46" cy="49" r="9" fill="#171A1F"/><circle cx="46" cy="33" r="4" fill="#171A1F"/><circle cx="32" cy="57" r="4" fill="#171A1F"/><circle cx="60" cy="57" r="4" fill="#171A1F"/><path d="M46 79H92" stroke="#171A1F" stroke-width="10"/></svg>';

const PAGE = `<!DOCTYPE html>
<html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Bobitap · agente</title><style>
:root{--amber:#F2B705;--steel:#1B1F26;--raised:#272D36;--line:#3A424E;--text:#EEF0F2;--muted:#A9B1BD;--ok:#35C98A;--bad:#FF7A6B}
*{box-sizing:border-box;margin:0;padding:0}
body{background:var(--steel);color:var(--text);font:17px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif}
main{max-width:36rem;margin:0 auto;padding:28px 18px 48px}
header{display:flex;align-items:center;gap:12px;margin-bottom:22px}
header svg{width:46px;height:46px}
h1{font-size:1.7rem;line-height:1.1}
header p{color:var(--muted);font-size:.9rem;display:flex;align-items:center;gap:7px}
.dot{width:9px;height:9px;border-radius:50%;background:var(--muted)}
.dot.on{background:var(--ok);animation:beat 2s infinite}
.dot.err{background:var(--bad)}
@keyframes beat{0%{box-shadow:0 0 0 0 #35c98a88}70%{box-shadow:0 0 0 8px #35c98a00}100%{box-shadow:0 0 0 0 #35c98a00}}
section{background:var(--raised);border-radius:10px;padding:20px;margin-bottom:14px;border:2px solid transparent;transition:border-color .4s;animation:in .35s ease both}
@keyframes in{from{opacity:0;transform:translateY(8px)}}
section.done{border-color:#35c98a55}
section.flash{animation:flash 1.4s ease}
@keyframes flash{0%,60%{border-color:var(--ok);box-shadow:0 0 0 5px #35c98a33}}
.title{display:flex;align-items:center;gap:12px;margin-bottom:8px}
h2{font-size:1.15rem;flex:1}
.badge{width:30px;height:30px;border-radius:50%;background:var(--line);display:grid;place-items:center;font-weight:700;font-size:.9rem;flex:none}
.done .badge{background:var(--ok);color:#0d2b1d;animation:pop .45s cubic-bezier(.2,1.8,.4,1)}
@keyframes pop{from{transform:scale(.3)}}
.muted{color:var(--muted);font-size:.95rem}
input,select,button{font:inherit;width:100%;padding:12px 14px;border-radius:6px;border:2px solid var(--line);background:var(--steel);color:var(--text);margin-top:10px}
input:focus,select:focus{outline:none;border-color:var(--amber)}
button{background:var(--amber);border-color:var(--amber);color:#171A1F;font-weight:700;cursor:pointer;display:flex;align-items:center;justify-content:center;gap:10px;transition:transform .08s,opacity .2s}
button:active{transform:scale(.98)}
button:disabled{opacity:.7;cursor:progress}
button.link{background:none;border:0;color:var(--amber);width:auto;padding:4px 0;margin-top:8px}
:focus-visible{outline:3px solid var(--text);outline-offset:2px}
.spin{width:18px;height:18px;border-radius:50%;border:3px solid currentColor;border-right-color:transparent;animation:spin .7s linear infinite;flex:none}
@keyframes spin{to{transform:rotate(360deg)}}
.note{margin-top:12px;padding:12px 14px;border-radius:6px;display:flex;gap:10px;align-items:flex-start;animation:in .25s ease both}
.note.working{background:#f2b7051f;color:var(--amber)}
.note.ok{background:#35c98a1f;color:var(--ok)}
.note.error{background:#ff7a6b1f;color:var(--bad)}
.note a{color:inherit;font-weight:700}
.note .spin{margin-top:4px}
#live h2{overflow-wrap:anywhere}
.percent{font-size:2.6rem;font-weight:800;color:var(--amber);font-variant-numeric:tabular-nums}
.bar{height:16px;background:var(--line);border-radius:3px;overflow:hidden;margin:6px 0 12px}
.bar i{display:block;height:100%;width:0;background:var(--amber);transition:width .8s cubic-bezier(.2,.8,.2,1)}
.bar.moving i{background-image:linear-gradient(115deg,#fff0 40%,#fff6 50%,#fff0 60%);background-size:90px 100%;animation:shine 1.6s linear infinite}
@keyframes shine{from{background-position:-90px 0}to{background-position:180px 0}}
.tool{display:flex;align-items:center;gap:10px;margin-top:6px}
.swatch{width:14px;height:14px;border-radius:3px;border:1px solid var(--muted);flex:none}
.tool span:nth-child(2){flex:1}
#update{border-color:var(--amber)}
pre{background:var(--steel);border-radius:6px;padding:10px 12px;margin-top:8px;overflow-x:auto;font-size:.85rem}
.skeleton{height:20px;border-radius:4px;margin-top:10px;background:linear-gradient(90deg,var(--line),#4a5362,var(--line));background-size:200% 100%;animation:load 1.2s linear infinite}
@keyframes load{to{background-position:-200% 0}}
[hidden]{display:none!important}
footer{color:var(--muted);font-size:.85rem;text-align:center;margin-top:26px}
footer a{color:inherit}
@media (prefers-reduced-motion:reduce){*{animation:none!important;transition:none!important}}
</style></head><body><main>
<header>${LOGO}<div><h1>Bobitap</h1><p><span class="dot" id="dot"></span><span id="summary" role="status">Cargando…</span></p></div></header>

<section id="update" hidden>
  <h2 id="update-title"></h2>
  <p class="muted" id="update-notes"></p>
  <p class="muted">Para actualizar, en la carpeta del agente:</p>
  <pre id="update-command"></pre>
</section>

<section id="loading" aria-hidden="true"><div class="skeleton" style="width:55%"></div><div class="skeleton"></div><div class="skeleton" style="width:80%"></div></section>

<section id="live" hidden>
  <div class="title"><h2 id="file"></h2><span class="percent" id="percent"></span></div>
  <div class="bar" id="bar"><i></i></div>
  <p class="muted" id="state"></p>
  <div id="tools"></div>
</section>

<section id="account" hidden>
  <div class="title"><span class="badge">1</span><h2>Tu cuenta</h2></div>
  <p class="muted" id="account-text"></p>
  <button class="link" id="account-change" type="button" hidden>Vincular otra cuenta</button>
  <form id="pair" data-task="pair">
    <input name="code" placeholder="ABCD-EFGH" autocomplete="off" autocapitalize="characters" required aria-label="Código de la app">
    <button><span class="label">Vincular</span></button>
  </form>
  <div class="note" id="pair-note" role="status" hidden></div>
</section>

<section id="printer" hidden>
  <div class="title"><span class="badge">2</span><h2>Tu impresora</h2></div>
  <p class="muted" id="printer-text"></p>
  <button class="link" id="printer-change" type="button" hidden>Cambiar impresora</button>
  <form id="connect" data-task="printer">
    <select name="kind" aria-label="Tipo de impresora"><option value="octoprint">OctoPrint</option><option value="moonraker">Klipper</option><option value="prusalink">Prusa</option></select>
    <input name="address" placeholder="127.0.0.1:5000" required aria-label="Dirección de la impresora">
    <input name="apiKey" type="password" placeholder="Clave (con OctoPrint puedes dejarla vacía)" aria-label="Clave de la impresora">
    <button><span class="label">Conectar</span></button>
  </form>
  <div class="note" id="printer-note" role="status" hidden></div>
</section>

<footer>Bobitap, de <a href="https://bobitap.capotis.com">Capotis</a>. Programado junto con Claude.<br><span id="version"></span></footer>
</main><script>
const $ = id => document.getElementById(id);
const editing = { account: false, printer: false };
const sending = {};
let last = null, seen = {};

function note(name, task) {
  const box = $(name + '-note');
  box.hidden = !task;
  if (!task) return;
  const signature = task.state + task.message;
  if (box.dataset.signature === signature) return;
  box.dataset.signature = signature;
  box.className = 'note ' + task.state;
  box.replaceChildren();
  const icon = document.createElement('span');
  if (task.state === 'working') icon.className = 'spin';
  else icon.textContent = task.state === 'ok' ? '✓' : '✕';
  const text = document.createElement('span');
  text.textContent = task.message;
  if (task.link) {
    const a = document.createElement('a');
    // La dirección 127.0.0.1 es la del servidor, no la de quien mira la página.
    a.href = task.link.replace(/\\/\\/(127\\.0\\.0\\.1|localhost)/, '//' + location.hostname);
    a.target = '_blank';
    a.rel = 'noopener';
    a.textContent = ' Abrir OctoPrint';
    text.append(a);
  }
  box.append(icon, text);
}

function busy(form, on, text) {
  const button = form.querySelector('button');
  button.disabled = on;
  button.replaceChildren();
  if (on) { const s = document.createElement('span'); s.className = 'spin'; button.append(s); }
  button.append(text);
}

function card(name, done, text) {
  const el = $(name);
  el.hidden = false;
  el.classList.toggle('done', done);
  el.querySelector('.badge').textContent = done ? '✓' : name === 'account' ? '1' : '2';
  $(name + '-text').textContent = text;
  $(name + '-change').hidden = !done || editing[name];
  el.querySelector('form').hidden = done && !editing[name];
  // Se ilumina justo cuando algo pasa a estar hecho.
  if (done && seen[name] === false) {
    el.classList.remove('flash');
    void el.offsetWidth;
    el.classList.add('flash');
  }
  seen[name] = done;
}

function render(s) {
  last = s;
  $('loading').hidden = true;
  $('version').textContent = 'Versión ' + s.version;
  $('update').hidden = !s.update;
  if (s.update) {
    $('update-title').textContent = 'Hay una versión nueva: ' + s.update.version;
    $('update-notes').textContent = s.update.notes;
    $('update-command').textContent = 'curl -fsSLO ' + s.update.url + '\\npm2 restart bobitap-agent';
  }
  card('account', s.paired, s.paired ? 'Vinculada. Este servidor ya puede restar filamento de tus bobinas.'
    : 'En la app o la web de Bobitap entra en «Imprimiendo», pulsa «Vincular un servidor» y escribe aquí el código.');
  card('printer', !!s.printer, s.printer ? s.printer.label + ' conectada en ' + s.printer.address
    : 'Elige con qué funciona y escribe su dirección.');

  for (const [name, form] of [['pair', $('pair')], ['printer', $('connect')]]) {
    const task = s.tasks[name];
    const working = sending[name] || task?.state === 'working';
    busy(form, working, working ? (name === 'pair' ? 'Vinculando…' : 'Conectando…') : (name === 'pair' ? 'Vincular' : 'Conectar'));
    if (!sending[name]) note(name, task);
    const section = name === 'pair' ? 'account' : 'printer';
    if (task?.state === 'ok' && editing[section] && form.dataset.waiting) {
      editing[section] = false;
      delete form.dataset.waiting;
      render(s);
      return;
    }
  }

  const live = s.live;
  $('live').hidden = !(s.paired && s.printer);
  const job = live?.job;
  const percent = job?.file && job.progress != null ? Math.floor(job.progress * 100) : null;
  $('file').textContent = !live ? 'Conectando con la impresora…' : job?.file || 'Sin impresiones ahora mismo';
  $('percent').textContent = percent == null ? '' : percent + '%';
  $('bar').hidden = percent == null;
  $('bar').classList.toggle('moving', !!job?.printing && !job?.paused);
  $('bar').firstElementChild.style.width = (percent ?? 0) + '%';
  const left = job?.printing && job.secondsLeft
    ? ', quedan ' + (job.secondsLeft >= 3600 ? Math.floor(job.secondsLeft / 3600) + ' h ' : '') + Math.ceil((job.secondsLeft % 3600) / 60) + ' min' : '';
  $('state').textContent = live?.error || (live ? live.state + left : '');
  $('tools').replaceChildren(...(job?.tools ?? []).map(t => {
    const row = document.createElement('div');
    row.className = 'tool';
    const swatch = document.createElement('span');
    swatch.className = 'swatch';
    swatch.style.background = t.color || 'transparent';
    const name = document.createElement('span');
    name.textContent = t.name || 'Carga una bobina desde el móvil para restar';
    const grams = document.createElement('span');
    grams.className = 'muted';
    grams.textContent = (t.name ? t.grams + ' de ' : '') + t.totalGrams + ' g';
    row.append(swatch, name, grams);
    return row;
  }));

  const ready = s.paired && s.printer;
  const failing = ready && live?.error;
  $('dot').className = 'dot' + (failing ? ' err' : ready && live ? ' on' : '');
  $('summary').textContent = !ready ? 'Falta configurarlo' : failing ? 'Hay un problema' : live ? 'Funcionando' : 'Arrancando…';
}

async function refresh() {
  try {
    const r = await fetch('/status', { cache: 'no-store' });
    if (!r.ok) throw new Error();
    render(await r.json());
  } catch {
    $('dot').className = 'dot err';
    $('summary').textContent = 'Sin conexión con el agente';
  }
}

for (const form of [$('pair'), $('connect')]) {
  form.addEventListener('submit', async event => {
    event.preventDefault();
    const name = form.dataset.task;
    const body = new URLSearchParams(new FormData(form));
    sending[name] = true;
    busy(form, true, name === 'pair' ? 'Vinculando…' : 'Conectando…');
    note(name, { state: 'working', message: name === 'pair' ? 'Comprobando el código…' : 'Hablando con la impresora…' });
    try {
      const r = await fetch('/' + name, { method: 'POST', body, headers: { 'X-Bobitap': '1' } });
      if (!r.ok) throw new Error();
      form.dataset.waiting = '1';
    } catch {
      note(name, { state: 'error', message: 'No se pudo enviar. ¿Sigue encendido el agente?' });
    }
    sending[name] = false;
    refresh();
  });
}
for (const name of ['account', 'printer']) {
  $(name + '-change').addEventListener('click', () => { editing[name] = true; if (last) render(last); });
}
(async function loop() { await refresh(); setTimeout(loop, last && Object.values(last.tasks).some(t => t?.state === 'working') ? 1000 : 3000); })();
</script></body></html>`;

/** Lo que la página necesita saber. Nunca incluye llaves ni claves. */
function pageStatus(state) {
  const { config, agent } = state;
  const live = agent?.last.job || agent?.last.error ? agent.last : null;
  return {
    version: VERSION,
    update: state.update ?? null,
    paired: !!config.token,
    printer: config.printer ? { label: KINDS[config.printer.kind], address: config.printer.address } : null,
    live: live && {
      state: live.state,
      error: live.error,
      job: live.job && {
        ...live.job,
        jobId: undefined,
        tools: live.job.tools.map(t => ({
          grams: t.grams,
          totalGrams: t.totalGrams,
          name: live.spools?.[t.spoolId]?.name ?? '',
          color: live.spools?.[t.spoolId]?.color ?? '',
        })),
      },
    },
    tasks: state.tasks,
  };
}

// Redes de casa: la propia máquina, la de la oficina o casa, y Tailscale. Desde internet no se abre.
const PRIVATE = /^(127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|::1$|f[cd][0-9a-f]{2}:|fe80:)/i;
export const isHomeNetwork = ip => PRIVATE.test(String(ip || '').replace(/^::ffff:/i, ''));
// Solo direcciones IP o nombres de red local: un nombre de internet apuntando a tu casa no vale.
const HOST_OK = /^(\d{1,3}(\.\d{1,3}){3}|\[[0-9a-f:]+\]|localhost|[a-z0-9-]+(\.local|\.lan|\.home|\.ts\.net)?)(:\d+)?$/i;
const hashOf = value => crypto.createHash('sha256').update(value).digest('hex');
const CLOSED = `<!DOCTYPE html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Bobitap</title><body style="font:17px/1.6 system-ui;max-width:30rem;margin:12vh auto;padding:0 20px">
<h1>Esta página ya está abierta en otro navegador</h1>
<p>Por seguridad, solo la maneja el primer navegador que la abrió. Si eres tú y quieres cambiar de navegador, en el servidor escribe:</p>
<pre style="background:#eee;padding:12px;border-radius:8px;overflow:auto">node bobitap-agent.mjs acceso</pre>
<p>y vuelve a abrir esta dirección.</p></body>`;

/**
 * La página de configuración. No hay clave que copiar: el primer navegador de tu red
 * que la abre se queda con ella (se le da una cookie propia) y los demás ven un aviso.
 * Para cambiar de navegador: `bobitap-agent acceso` en el servidor.
 */
export function servePage(port, host, state) {
  state.tasks = {};
  const accessFile = state.accessFile;
  const readHash = () => { try { return JSON.parse(fs.readFileSync(accessFile, 'utf8')).hash || null; } catch { return null; } };

  // Se hace en segundo plano para que la página pueda enseñar cómo va.
  function run(name, working, work, done) {
    if (state.tasks[name]?.state === 'working') return;
    state.tasks[name] = { state: 'working', message: working };
    const update = patch => { state.tasks[name] = { state: 'working', ...patch }; };
    work(update).then(
      () => {
        state.save();
        state.restart();
        state.tasks[name] = { state: 'ok', message: done };
      },
      e => { state.tasks[name] = { state: 'error', message: e.message }; },
    );
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    const send = (status, body, type = 'text/html; charset=utf-8', extra = {}) => {
      res.writeHead(status, {
        'Content-Type': type, 'Cache-Control': 'no-store',
        'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY', 'X-Content-Type-Options': 'nosniff', ...extra,
      });
      res.end(body);
    };
    if (!HOST_OK.test(req.headers.host || '')) return send(400, 'Dirección no válida.');
    const cookie = /(?:^|;\s*)bobitap_agente=([\w-]{20,64})/.exec(req.headers.cookie || '')?.[1];
    const stored = readHash();
    const mine = cookie && stored && crypto.timingSafeEqual(Buffer.from(hashOf(cookie)), Buffer.from(stored));
    if (!mine) {
      // Solo se estrena desde la red de casa y sin pasar por un proxy o túnel.
      const proxied = req.headers['x-forwarded-for'] || req.headers['cf-connecting-ip'];
      if (!stored && req.method === 'GET' && url.pathname === '/' && !proxied && isHomeNetwork(req.socket.remoteAddress)) {
        const claim = crypto.randomBytes(24).toString('base64url');
        fs.mkdirSync(path.dirname(accessFile), { recursive: true, mode: 0o700 });
        fs.writeFileSync(accessFile, JSON.stringify({ hash: hashOf(claim), at: Date.now() }), { mode: 0o600 });
        return send(302, '', 'text/plain', {
          Location: '/',
          'Set-Cookie': `bobitap_agente=${claim}; HttpOnly; SameSite=Strict; Path=/; Max-Age=31536000`,
        });
      }
      return send(403, CLOSED);
    }
    if (req.method === 'GET') {
      if (url.pathname === '/status') return send(200, JSON.stringify(pageStatus(state)), 'application/json');
      return send(200, PAGE);
    }
    // Con la cookie SameSite ya no la usa otra web; esta cabecera lo refuerza.
    if (req.headers['x-bobitap'] !== '1') return send(403, 'Solicitud no permitida.');
    let raw = '';
    for await (const chunk of req) {
      raw += chunk;
      if (raw.length > 4000) return send(413, 'Demasiado grande.');
    }
    const form = new URLSearchParams(raw);
    if (req.method === 'POST' && url.pathname === '/pair') {
      run('pair', 'Comprobando el código…', () => pair(state.config, form.get('code')), 'Cuenta vinculada.');
    } else if (req.method === 'POST' && url.pathname === '/printer') {
      run('printer', 'Hablando con la impresora…', update => state.setPrinter(
        form.get('kind'), form.get('address'), form.get('apiKey'),
        link => update({ message: 'Acepta el permiso de Bobitap en OctoPrint. Te espero.', link }),
      ), 'Impresora conectada.');
    } else {
      return send(404, 'No existe.');
    }
    send(202, '{}', 'application/json');
  });
  // Un puerto ocupado se explica; no se vuelca un montón de líneas de error.
  server.on('error', e => {
    console.error(e.code === 'EADDRINUSE'
      ? `El puerto ${port} ya está en uso. ¿Ya hay un agente en marcha? Cierra el otro o usa BOBITAP_PORT=otro-número.`
      : `No se pudo abrir la página: ${e.message}`);
    process.exit(1);
  });
  server.listen(port, host);
  return server;
}

/** Direcciones de este equipo en la red, para decirle al usuario qué abrir. */
export function lanAddresses() {
  // Sin las redes internas de Docker, de máquinas virtuales y de túneles: solo las que sirven para entrar desde fuera.
  const SKIP = /^(lo|docker|br-|veth|virbr|vmnet|vboxnet|utun|awdl|llw|bridge|cni|flannel|cali)/i;
  return Object.entries(os.networkInterfaces())
    .filter(([name]) => !SKIP.test(name))
    .flatMap(([, list]) => list || [])
    .filter(i => i.family === 'IPv4' && !i.internal && isHomeNetwork(i.address))
    .map(i => i.address);
}

// ---------------------------------------------------------------- terminal

const HELP = `Bobitap, agente para servidor

  bobitap-agent vincular CODIGO                    vincula con tu cuenta (el código sale en la app)
  bobitap-agent impresora octoprint 127.0.0.1:5000 conecta la impresora (octoprint, moonraker o prusalink)
  bobitap-agent arrancar                           se queda siguiendo las impresiones

  bobitap-agent acceso                             deja que otro navegador abra la página de configuración
  bobitap-agent version                            dice la versión y si hay una nueva

Página de estado y configuración: puerto 47615 (variable BOBITAP_PORT).
`;

function load(home) {
  const file = path.join(home, 'config.json');
  const config = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
  delete config.pageKey; // ya no hay una clave fija: la página se abre sin clave
  config.server ||= process.env.BOBITAP_SERVER || DEFAULT_SERVER;
  const save = () => {
    fs.mkdirSync(home, { recursive: true, mode: 0o700 });
    // Guarda llaves: solo lo puede leer su dueño.
    fs.writeFileSync(file + '.tmp', JSON.stringify(config, null, 2), { mode: 0o600 });
    fs.renameSync(file + '.tmp', file);
  };
  return { config, save };
}

async function main([command, ...args]) {
  if (Number(process.versions.node.split('.')[0]) < 18) {
    console.error(`Hace falta Node 18 o posterior (tienes ${process.versions.node}). Instálalo desde https://nodejs.org`);
    process.exit(1);
  }
  const home = process.env.BOBITAP_HOME || path.join(os.homedir(), '.bobitap-agent');
  const { config, save } = load(home);

  async function setPrinter(kind, address, apiKey, onPermission) {
    if (!DRIVERS[kind]) throw new Error('Tipo de impresora: octoprint, moonraker o prusalink.');
    const clean = normalizeAddress(address);
    let key = apiKey || '';
    if (!key && kind === 'octoprint') {
      key = await askOctoPrint(clean, text => {
        console.log(text);
        onPermission?.(clean);
      });
    }
    const printer = { kind, address: clean, apiKey: key };
    await readPrinter(printer);
    config.printer = printer;
  }

  const accessFile = path.join(home, 'acceso.json');

  if (command === 'acceso') {
    fs.rmSync(accessFile, { force: true });
    console.log('Listo. El próximo navegador que abra la página será el que la maneje.');
  } else if (command === 'version') {
    const update = await newerAgent(config.server);
    console.log(`Bobitap agente ${VERSION}` + (update ? `. Hay una nueva: ${update.version} (${update.url})` : ', al día.'));
  } else if (command === 'vincular') {
    await pair(config, args[0]);
    save();
    console.log('Vinculado con tu cuenta.');
  } else if (command === 'impresora') {
    await setPrinter(args[0], args[1], args[2]);
    save();
    console.log('Impresora conectada.');
  } else if (command === 'arrancar') {
    save();
    const state = { config, save, setPrinter, agent: null, accessFile };
    let timer;
    state.restart = () => {
      clearTimeout(timer);
      if (!config.token || !config.printer) return;
      const agent = state.agent = createAgent(config, save);
      const loop = async () => {
        await agent.tick();
        if (state.agent === agent && !agent.unlinked) timer = setTimeout(loop, EVERY_MS);
      };
      loop();
    };
    const port = Number(process.env.BOBITAP_PORT || 47615);
    const host = process.env.BOBITAP_HOST || '0.0.0.0';
    // Errores sueltos de red no deben tirar el agente ni llenar la terminal.
    process.on('unhandledRejection', e => console.error('Aviso: ' + (e?.message || e)));
    const page = servePage(port, host, state);
    page.once('listening', () => {
      const ips = lanAddresses();
      console.log('Abre esto en el navegador de tu móvil u ordenador (misma red):');
      for (const ip of ips.length ? ips : ['ESTE-SERVIDOR']) console.log(`  http://${ip}:${port}`);
      if (fs.existsSync(accessFile)) console.log('(Ya la abriste antes. Si cambias de navegador: node bobitap-agent.mjs acceso)');
    });
    // Mira cada pocas horas si ha salido una versión nueva. No se actualiza solo.
    const checkVersion = async () => {
      const update = await newerAgent(config.server);
      if (update && state.update?.version !== update.version) console.log(`Hay una versión nueva del agente: ${update.version}`);
      state.update = update;
    };
    checkVersion();
    setInterval(checkVersion, 6 * 60 * 60 * 1000);
    if (!config.token || !config.printer) console.log('Falta configurarlo: abre la página o usa «vincular» e «impresora».');
    state.restart();
  } else {
    console.log(HELP);
  }
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url) || process.env.pm_exec_path === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch(e => { console.error(e.message); process.exit(1); });
}
