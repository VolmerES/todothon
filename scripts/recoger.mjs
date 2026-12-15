// Recoge los eventos de todas las fuentes y escribe src/data/eventos.json.
//
// - Junta las fuentes automáticas con los eventos añadidos a mano (data/manuales.json).
// - Descarta los que ya han terminado y junta los duplicados.
// - Geolocaliza los presenciales con Nominatim (OpenStreetMap), con caché en data/geocache.json.
// - Si una fuente que antes daba eventos da 0 o falla, termina con error: GitHub Actions
//   manda un correo y ese es el único aviso que hace falta mirar.
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { UA, esperar, slug, plazoDe } from './lib.mjs';
import * as devpost from './fuentes/devpost.mjs';
import * as mlh from './fuentes/mlh.mjs';
import * as ctftime from './fuentes/ctftime.mjs';
import * as itch from './fuentes/itch.mjs';
import * as eventbrite from './fuentes/eventbrite.mjs';
import * as devevents from './fuentes/devevents.mjs';
import * as cuarentaydos from './fuentes/42.mjs';
import * as gdg from './fuentes/gdg.mjs';
import * as luma from './fuentes/luma.mjs';
import * as meetup from './fuentes/meetup.mjs';
// comunidad-madrid.mjs funciona en local, pero la web bloquea a GitHub y al hosting: no va en la Action.
import * as saraoia from './fuentes/saraoia.mjs';
import * as hackathonhub from './fuentes/hackathonhub.mjs';

const FUENTES = [devpost, mlh, ctftime, itch, eventbrite, devevents, cuarentaydos, gdg, luma, meetup, saraoia, hackathonhub];
const RAIZ = new URL('..', import.meta.url);
const ruta = (p) => new URL(p, RAIZ);

async function leerJson(p, porDefecto) {
  try { return JSON.parse(await readFile(ruta(p), 'utf8')); } catch { return porDefecto; }
}

async function geolocalizar(eventos) {
  const cache = await leerJson('data/geocache.json', {});
  for (const e of eventos) {
    if (e.modalidad === 'online' || e.lat != null) continue;
    const consulta = e.direccion || e.ciudad;
    if (!consulta) continue;
    if (!(consulta in cache)) {
      const url = `https://nominatim.openstreetmap.org/search?format=jsonv2&limit=1&countrycodes=es&q=${encodeURIComponent(consulta)}`;
      try {
        const r = await fetch(url, { headers: { 'User-Agent': UA } });
        const [hit] = await r.json();
        cache[consulta] = hit ? { lat: Number(hit.lat), lon: Number(hit.lon), nombre: hit.display_name } : null;
      } catch { cache[consulta] = null; }
      await esperar(1100); // Nominatim pide como mucho una petición por segundo.
    }
    const g = cache[consulta];
    if (g) { e.lat = g.lat; e.lon = g.lon; }
  }
  await writeFile(ruta('data/geocache.json'), JSON.stringify(cache, null, 1));
}

// Dos eventos son el mismo si empiezan el mismo día y un nombre contiene al otro
// («Hackathon Quantum Madrid» y «Hackathon Quantum Madrid en 42 Madrid»), o si tienen la misma web.
function mismoEvento(a, b) {
  if (a.url && b.url && a.url.replace(/\/$/, '') === b.url.replace(/\/$/, '')) return true;
  if (a.inicio !== b.inicio) return false;
  const x = slug(a.nombre);
  const y = slug(b.nombre);
  const [corto, largo] = x.length <= y.length ? [x, y] : [y, x];
  if (corto.length >= 12 && largo.includes(corto)) return true;
  // Mismo día, misma ciudad y alguna palabra poco común en común: «[ HACKATHON ] Quantum Madrid - Qiskit
  // Fall Fest» y «Hackathon Quantum Madrid | Computación cuántica en 42» son el mismo.
  const ciudad = (e) => slug(String(e.ciudad || '').split(',')[0]);
  if (a.modalidad === 'online' || b.modalidad === 'online' || !ciudad(a) || ciudad(a) !== ciudad(b)) return false;
  const raras = (e) => new Set(slug(e.nombre).split('-').filter((p) => p.length >= 5 && !COMUNES.has(p) && !ciudad(e).includes(p)));
  const ra = raras(a);
  return [...raras(b)].some((p) => ra.has(p));
}
const COMUNES = new Set(['hackathon', 'hackaton', 'hackathons', 'datathon', 'ideathon', 'gamejam', 'challenge', 'edicion',
  'edicio', 'community', 'comunidad', 'meetup', 'innovacion', 'innovation', 'digital', 'tecnologia', 'tecnologias',
  'universidad', 'universidades', 'datos', 'dades', 'sostenible', 'social', 'future', 'futuro', 'build', 'builders',
  'online', 'presencial', 'espana', 'spain', '2026', '2027']);

function juntarDuplicados(eventos) {
  const juntos = [];
  for (const e of eventos) {
    const previo = juntos.find((p) => mismoEvento(p, e));
    if (!previo) { juntos.push(e); continue; }
    // Se queda el primero; los huecos se rellenan con el otro.
    for (const [k, v] of Object.entries(e)) if (previo[k] == null || (Array.isArray(previo[k]) && !previo[k].length)) previo[k] = v;
    previo.fuente = [...new Set(`${previo.fuente}, ${e.fuente}`.split(', '))].join(', ');
  }
  return juntos;
}

// `reservados`: los slugs del archivo, para que un evento nuevo no pise la ficha de uno pasado.
function ponerSlugs(eventos, reservados = new Set()) {
  const usados = new Set(reservados);
  for (const e of eventos) {
    const anio = (e.inicio || '').slice(0, 4);
    let s = slug(e.nombre.includes(anio) ? e.nombre : `${e.nombre}-${anio}`) || e.id;
    while (usados.has(s)) s += '-2';
    usados.add(s);
    e.slug = s;
  }
}

// Por debajo de esto, quedarse a cero no se considera avería.
const MIN_PARA_AVISAR = 3;

async function main() {
  await mkdir(ruta('data/'), { recursive: true });
  await mkdir(ruta('src/data/'), { recursive: true });
  const informePrevio = await leerJson('data/informe.json', { fuentes: {} });
  const previos = await leerJson('src/data/eventos.json', []);
  const informe = { fecha: new Date().toISOString(), fuentes: {}, avisos: [] };
  let todos = [];

  for (const f of FUENTES) {
    try {
      const lista = await f.recoger();
      informe.fuentes[f.nombre] = lista.length;
      todos.push(...lista);
      console.log(`${f.nombre}: ${lista.length}`);
    } catch (err) {
      informe.fuentes[f.nombre] = 0;
      informe.avisos.push(`${f.nombre} ha fallado: ${err.message}`);
      console.error(`${f.nombre} FALLA: ${err.message}`);
    }
    const antes = informePrevio.fuentes[f.nombre] || 0;
    if (informe.fuentes[f.nombre] === 0 && antes > 0) {
      // Una fuente pequeña que pasa de 1 o 2 a 0 suele ser que su único evento ya ha pasado: no se avisa
      // (antes dejaba la ejecución en rojo cada pocos días). Si ha fallado, el aviso de arriba salta igual.
      if (antes >= MIN_PARA_AVISAR) informe.avisos.push(`${f.nombre} ha pasado de ${antes} eventos a 0`);
      // Para no perder sus eventos mientras se arregla, se reutilizan los de la última vez
      // (los ids de cada fuente empiezan por su nombre). El aviso salta igual.
      const deAntes = previos.filter((e) => String(e.id).startsWith(`${f.nombre}-`));
      todos.push(...deAntes);
      if (deAntes.length) console.error(`${f.nombre}: se reutilizan ${deAntes.length} eventos de la última vez`);
    }
  }

  const manuales = await leerJson('data/manuales.json', []);
  informe.fuentes.manuales = manuales.length;
  todos.push(...manuales.map((e) => ({ fuente: 'Todothon', ...e })));

  // Los que encuentra la búsqueda con IA (scripts/ia-buscar.mjs, una vez por semana), ya comprobados.
  const deIa = await leerJson('data/ia.json', []);
  informe.fuentes['Búsqueda IA'] = deIa.length;
  todos.push(...deIa);

  const hoy = new Date().toISOString().slice(0, 10);

  // Archivo: los de España que ya han pasado no se borran. Su ficha sigue en la web (marcada como pasada),
  // sirve para ver cuándo fue la última edición y no rompe los enlaces que haya por ahí.
  const archivo = await leerJson('data/archivo.json', []);
  const archivados = new Set(archivo.map((e) => e.slug));
  for (const e of previos) {
    if (e.pais === 'ES' && e.slug && (e.fin || e.inicio || '9') < hoy && !archivados.has(e.slug)) {
      archivo.push(e);
      archivados.add(e.slug);
    }
  }
  archivo.sort((a, b) => (b.inicio || '').localeCompare(a.inicio || ''));

  todos = todos.filter((e) => e.nombre && (e.fin || e.inicio || hoy) >= hoy);
  todos = juntarDuplicados(todos);
  for (const e of todos) if (!e.plazo) e.plazo = plazoDe(`${e.nombre}. ${e.descripcion || ''}`, e.inicio);
  await geolocalizar(todos);
  todos.sort((a, b) => (a.inicio || '9999').localeCompare(b.inicio || '9999'));
  ponerSlugs(todos, archivados);

  // Primera vez que se vio cada evento (por id y por slug: al juntar duplicados el id puede cambiar).
  // La web marca «Nuevo» los de la última tanda (ver src/lib/formato.ts). No se borra nada de aquí,
  // para que un evento que desaparece un día y vuelve no salga como nuevo otra vez.
  const vistos = await leerJson('data/vistos.json', {});
  for (const e of todos) {
    const fecha = vistos[e.id] || vistos[`slug:${e.slug}`] || hoy;
    e.visto = fecha;
    vistos[e.id] ??= fecha;
    vistos[`slug:${e.slug}`] ??= fecha;
  }
  await writeFile(ruta('data/vistos.json'), JSON.stringify(Object.fromEntries(Object.entries(vistos).sort()), null, 1));

  informe.total = todos.length;
  informe.espana = todos.filter((e) => e.pais === 'ES').length;
  await writeFile(ruta('src/data/eventos.json'), JSON.stringify(todos, null, 1));
  await writeFile(ruta('data/informe.json'), JSON.stringify(informe, null, 1));
  await writeFile(ruta('data/archivo.json'), JSON.stringify(archivo, null, 1));
  console.log(`Total: ${informe.total} (en España: ${informe.espana})`);

  if (informe.avisos.length) {
    console.error('\nAVISOS:\n- ' + informe.avisos.join('\n- '));
    process.exitCode = 1;
  }
}

main();
