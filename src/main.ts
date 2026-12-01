import { SceneManager } from './core/SceneManager';
import { PdbParser, type Atom } from './parser/PdbParser';
import { MoleculeRenderer, type ColorMode } from './renderer/MoleculeRenderer';
import { t, applyStatic, initLang, setLang, getLang, type Lang } from './i18n';
import './style.css';

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
/** Estado de una casilla; si el elemento no existe devuelve el valor por defecto (no rompe la app). */
const isOn = (id: string, fallback: boolean): boolean =>
  (document.getElementById(id) as HTMLInputElement | null)?.checked ?? fallback;

interface AfMeta { uniprotDescription?: string; gene?: string; organismScientificName?: string; latestVersion?: number; modelCreatedDate?: string }
interface Source { text: string; name: string; predicted: boolean; kind: 'pdb' | 'alphafold' | 'file'; id: string; meta?: AfMeta; provider?: string; license?: string; version?: string; date?: string }
interface Site { kind: 'binding' | 'active' | 'variant'; start: number; end: number; label: string; disease?: boolean }
interface RawInfo { name?: string; gene?: string; org?: string; method?: string; fn?: string; diseases?: { name: string; text?: string }[]; sites?: Site[] }
type Item = [label: string, text: string];

let stepTotal = 1;
let onStep: (n: number, total: number, key: string) => void = () => undefined;

const today = (): string => new Date().toLocaleDateString('en-CA'); // fecha local: ISO usa UTC y marcaba un día después

/** Clasificación aproximada: ¿la descripción de la variante sugiere una enfermedad? */
const isDisease = (d: string): boolean =>
  /\bin [A-Z][A-Z0-9-]*[A-Z0-9](?![A-Za-z0-9])/.test(d) ||
  /thalass|an(a)?emia|disease|syndrome|cardiomyopathy|deficien|dystroph|carcinoma|cancer|neuropath|retinitis|sickle/i.test(d);

/** Códigos verificados para variantes que UniProt trae sin letras de aminoácido.
 *  P68871:24 = Hb Freiburg, deleción de la valina beta23 (UniProt 24), Val→0
 *  (Huisman et al. 1996; PubMed 3391614). No inventar códigos para otros casos. */
const KNOWN_VARIANT_CODES: Record<string, string> = { 'P68871:24': 'V24del' };

/** Traducción de las enfermedades más comunes en hemoglobina (HBB/HBA1).
 *  Solo las de esta lista se traducen; cualquier otra se muestra en inglés tal cual. */
const DISEASE_ES: Record<string, string> = {
  'Heinz body anemias': 'Anemias por cuerpos de Heinz',
  'Beta-thalassemia': 'Beta-talasemia',
  'Beta-thalassemia, dominant, inclusion body type': 'Beta-talasemia dominante, tipo con cuerpos de inclusión',
  'Sickle cell disease': 'Anemia falciforme',
  'Alpha-thalassemia': 'Alfa-talasemia',
  'Hemoglobin H disease': 'Enfermedad de la hemoglobina H',
};

/** Traducción local (sin servicio externo) de las frases más frecuentes en las
 *  descripciones de variantes de UniProt. Es determinista e instantánea: la
 *  traducción en vivo de 60 textos saturaba el límite diario de MyMemory y
 *  solo se traducían las 12 primeras. Lo que no está en esta lista queda en
 *  inglés tal cual (nombres propios, lugares y códigos no se tocan). */
const VARIANT_ES: [RegExp, string][] = [
  [/^in /i, 'en '],
  [/confers resistance to severe malaria/gi, 'confiere resistencia a la malaria grave'],
  [/confers resistance to malaria/gi, 'confiere resistencia a la malaria'],
  [/at heterozygosity/gi, 'en heterocigosis'],
  [/O\(2\) affinity (?:up|increased)/gi, 'afinidad por el O₂ aumentada'],
  [/O\(2\) affinity (?:down|decreased)/gi, 'afinidad por el O₂ reducida'],
  [/O\(2\)/g, 'O₂'],
  [/non-spherocytic haemolytic anemia/gi, 'anemia hemolítica no esferocítica'],
  [/haemolytic anemia/gi, 'anemia hemolítica'],
  [/beta-thalassemia/gi, 'beta-talasemia'],
  [/B-TAL/g, 'B-THAL'],
  [/mildly unstable/gi, 'levemente inestable'],
  [/slightly unstable/gi, 'levemente inestable'],
  [/\bslightly\b/gi, 'levemente'],
  [/unstable/gi, 'inestable'],
  [/severe/gi, 'grave'],
  [/haemoglobin/gi, 'hemoglobina'],
  [/sickle cell/gi, 'falciforme'],
];
const localizeVariantDesc = (desc: string): string => {
  let out = desc;
  for (const [re, rep] of VARIANT_ES) out = out.replace(re, rep);
  return out;
};
/** Quita un rótulo que a veces trae la traducción automática («Nombre: …»). */
const cleanTranslatedName = (s: string): string => s.replace(/^(nombre|name)\s*:\s*/i, '').trim();

async function getText(url: string): Promise<string> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status} en ${url}`);
  return res.text();
}

/** 4 caracteres (1UBQ) -> RCSB PDB; otro formato (P69905) -> AlphaFold DB por UniProt. */
async function fetchById(raw: string): Promise<Source> {
  const id = raw.trim().split(/\s+/)[0].toUpperCase();
  if (/^[0-9][A-Z0-9]{3}$/.test(id)) {
    stepTotal = 2;
    onStep(1, 2, 'stepDl');
    const text = await getText(`https://files.rcsb.org/download/${id}.pdb`);
    return { text, name: id, predicted: false, kind: 'pdb', id, provider: 'RCSB PDB', license: 'CC0 1.0', date: today() };
  }
  stepTotal = 3;
  onStep(1, 3, 'stepMeta');
  const meta = JSON.parse(await getText(`https://alphafold.ebi.ac.uk/api/prediction/${id}`));
  const entry = Array.isArray(meta) ? meta[0] : meta;
  if (!entry?.pdbUrl) throw new Error(t('noAf'));
  onStep(2, 3, 'stepDl');
  const text = await getText(entry.pdbUrl);
  const m = entry as AfMeta;
  return {
    text, name: `AlphaFold ${id}`, predicted: true, kind: 'alphafold', id, meta: m,
    provider: 'AlphaFold Protein Structure Database', license: 'CC BY 4.0',
    version: m.latestVersion ? String(m.latestVersion) : '', date: today(),
  };
}

/** Datos oficiales de RCSB, AlphaFold DB y UniProt (en inglés). */
async function fetchInfo(src: Source): Promise<RawInfo> {
  const info: RawInfo = {};
  if (src.kind === 'pdb') {
    const d = JSON.parse(await getText(`https://data.rcsb.org/rest/v1/core/entry/${src.id}`));
    info.name = d.struct?.title;
    const method = d.exptl?.[0]?.method;
    const res = d.rcsb_entry_info?.resolution_combined?.[0];
    if (method) info.method = res ? `${method} (${res} Å)` : method;
  } else if (src.kind === 'alphafold') {
    info.name = src.meta?.uniprotDescription;
    info.gene = src.meta?.gene;
    info.org = src.meta?.organismScientificName;
    try {
      const u = JSON.parse(await getText(`https://rest.uniprot.org/uniprotkb/${src.id}.json`));
      const fn = u.comments?.find((c: { commentType: string }) => c.commentType === 'FUNCTION');
      const text: string | undefined = fn?.texts?.[0]?.value;
      if (text) info.fn = text.length > 380 ? text.slice(0, 380) + '…' : text;
      info.diseases = (u.comments ?? [])
        .filter((c: { commentType: string }) => c.commentType === 'DISEASE')
        .map((c: { disease?: { diseaseId?: string; description?: string } }) => ({ name: c.disease?.diseaseId ?? '', text: c.disease?.description }))
        .filter((d: { name: string }) => d.name)
        .slice(0, 6);
      const kinds: Record<string, Site['kind']> = { 'Binding site': 'binding', 'Active site': 'active', 'Natural variant': 'variant' };
      type Feat = { type: string; location?: { start?: { value?: number }; end?: { value?: number } }; description?: string; ligand?: { name?: string }; alternativeSequence?: { originalSequence?: string; alternativeSequences?: string[] } };
      const sites: Site[] = [];
      let ns = 0;
      for (const f of (u.features ?? []) as Feat[]) {
        const kind = kinds[f.type];
        const s = f.location?.start?.value;
        const e = f.location?.end?.value;
        if (!kind || s === undefined || e === undefined) continue;
        let desc = f.description ?? '';
        if (kind === 'variant') {
          // quita solo la referencia a dbSNP; conserva el resto (p. ej. la enfermedad)
          desc = desc.replace(/;?\s*dbSNP:rs\d+/gi, '').replace(/^[;\s]+|[;\s]+$/g, '');
          if (!desc) continue;
        } else {
          if (ns >= 12) continue;
          ns++;
        }
        const alt = f.alternativeSequence;
        const o = alt?.originalSequence;
        const na = alt?.alternativeSequences?.[0];
        let code = `${s}${e !== s ? '–' + e : ''}`;
        if (o && na && o.length === 1 && na.length === 1) code = `${o}${s}${na}`;
        else if (o && !na) code = `${o}${s}${e !== s ? '–' + e : ''}del`;
        else if (o && na) code = `${o}${s}→${na}`;
        // Sin letras en los datos (p. ej. "24: in Freiburg"): usar el código
        // verificado si existe; si no, se deja el número tal cual, no se inventa.
        if (/^\d+(–\d+)?$/.test(code)) code = KNOWN_VARIANT_CODES[`${src.id}:${s}`] ?? code;
        const label = kind === 'variant'
          ? `${code}: ${desc}`
          : `${f.ligand?.name ?? f.description ?? f.type} (${s}${e !== s ? '–' + e : ''})`;
        sites.push({ kind, start: s, end: e, label, disease: kind === 'variant' && isDisease(desc) });
      }
      const vs = sites.filter((x) => x.kind === 'variant').sort((a, b) => Number(!!b.disease) - Number(!!a.disease)).slice(0, 60);
      info.sites = [...sites.filter((x) => x.kind !== 'variant'), ...vs];
    } catch { /* la función es opcional */ }
  }
  return info;
}
/** Traducción automática gratuita (MyMemory). Devuelve null si falla; entonces se muestra el inglés. */
const trCache = new Map<string, string>();
async function translate(text: string, lang: Lang): Promise<string | null> {
  if (lang === 'en') return text;
  const key = `${lang}|${text}`;
  const hit = trCache.get(key);
  if (hit) return hit;
  try {
    const d = JSON.parse(await getText(
      `https://api.mymemory.translated.net/get?q=${encodeURIComponent(text)}&langpair=en|${lang}`));
    const out: string | undefined = d.responseData?.translatedText;
    if (!out || Number(d.responseStatus) !== 200) return null;
    trCache.set(key, out);
    return out;
  } catch { return null; }
}

/** Resumen calculado con los datos reales del archivo. */
function summarize(atoms: Atom[], src: Source): Item[] {
  const cas = atoms.filter((a) => a.name === 'CA' && !a.isHet);
  const ch = new Set(atoms.map((a) => a.chain)).size;
  const counts = t('counts', { aa: cas.length, ch, at: atoms.length });
  if (!src.predicted || cas.length === 0) {
    return [[t('l_sum'), (src.kind === 'pdb' ? `${t('exp')} ` : '') + counts]];
  }
  const mean = cas.reduce((s, a) => s + a.bFactor, 0) / cas.length;
  const g = Math.round((100 * cas.filter((a) => a.bFactor > 70).length) / cas.length);
  const lv = t(mean > 90 ? 'lv1' : mean > 70 ? 'lv2' : mean > 50 ? 'lv3' : 'lv4');
  return [
    [t('l_sum'), `${t('pred')} ${counts}`],
    [t('l_conf'), t('confTxt', { m: mean.toFixed(0), lv, g })],
  ];
}

function renderCard(items: Item[], card: HTMLElement = $('info-card')): void {
  card.replaceChildren();
  for (const [label, text] of items) {
    const p = document.createElement('p');
    const b = document.createElement('b');
    b.textContent = `${label}: `;
    p.append(b, text);
    card.appendChild(p);
  }
}

function init(): void {
  const status = $('status');
  const modeSelect = $<HTMLSelectElement>('color-mode');
  const langSelect = $<HTMLSelectElement>('lang-select');
  const manager = new SceneManager('canvas-container');
  const renderer = new MoleculeRenderer(manager.scene);
  let predicted = false;
  let loaded = false;
  let renderId = 0;
  let cur: { src: Source; atoms: Atom[]; info: RawInfo } | null = null;
  let statusFn: () => string = () => t('loading');

  const setStatus = (fn: () => string) => { statusFn = fn; status.textContent = fn(); };
  const refreshLabels = () => {
    applyStatic();
    $('conf-option').textContent = t(predicted ? 'conf_pl' : 'conf_b');
    status.textContent = statusFn();
  };

  const renderInfo = async () => {
    if (!cur) return;
    const myId = ++renderId;
    const { src, atoms, info } = cur;
    renderEdu(info, src);
    const head: Item[] = [];
    if (info.name) head.push([t('l_name'), info.name]);
    if (info.gene) head.push([t('l_gene'), info.gene]);
    if (info.org) head.push([t('l_org'), info.org]);
    if (info.method) head.push([t('l_method'), info.method]);
    const tail = summarize(atoms, src);
    tail.push([t('l_prov'), src.kind === 'file' ? t('provLocal') : [src.provider, src.id, src.version ? `v${src.version}` : '', src.date, src.license].filter(Boolean).join(' · ')]);
    renderCard([...head, ...tail]);
    if (!info.fn) return;
    const lang = getLang();
    const tr = isOn('use-tr', false) ? await translate(info.fn, lang) : null;
    if (myId !== renderId) return;
    const origin = t(lang === 'en' ? 'fnSrc' : tr ? 'fnTr' : 'fnEn');
    // Nombre de la proteína en el idioma actual (una sola llamada; si falla, queda en inglés).
    const trNameRaw = info.name && lang !== 'en' ? await translate(info.name, lang) : null;
    const trName = trNameRaw ? cleanTranslatedName(trNameRaw) : null;
    if (myId !== renderId) return;
    const headShown: Item[] = trName
      ? head.map(([l, v]) => (l === t('l_name') ? [l, trName] as Item : [l, v]))
      : head;
    renderCard([...headShown, [`${t('l_fn')} (${origin})`, tr ?? info.fn], ...tail]);
    if (lang !== 'en' && !tr) {
      const tb = document.createElement('button');
      tb.className = 'chip-btn';
      tb.textContent = t('trNow');
      tb.addEventListener('click', () => {
        const c = document.getElementById('use-tr') as HTMLInputElement | null;
        if (c) c.checked = true;
        void renderInfo();
      });
      $('info-card').appendChild(tb);
    }
  };

  const show = (src: Source) => {
    onStep(stepTotal, stepTotal, 'stepDraw');
    predicted = src.predicted;
    const atoms = PdbParser.parse(src.text);
    if (atoms.length === 0) throw new Error(t('noAtoms'));
    renderer.load(atoms, modeSelect.value as ColorMode, predicted, PdbParser.parseSecondary(src.text));
    renderer.setRibbonVisible(isOn('show-ribbon', true));
    renderer.setAtomsVisible(isOn('show-atoms', false));
    renderer.setBackboneVisible(isOn('show-backbone', false));
    manager.fitToRadius(renderer.radius);
    $('stat-atoms').textContent = atoms.length.toLocaleString();
    $('stat-chains').textContent = String(new Set(atoms.map((a) => a.chain)).size);
    loaded = true;
    curName = src.name.replace(/[^A-Za-z0-9_-]+/g, '_');
    if (src.kind !== 'file') history.replaceState(null, '', `?id=${encodeURIComponent(src.id)}`);
    document.getElementById('atom-tooltip')?.classList.add('hidden');
    setStatus(() => t('showing', { n: src.name }));
    updateLegend();
    refreshLabels();

    const mine = { src, atoms, info: {} as RawInfo };
    cur = mine;
    void renderInfo();
    fetchInfo(src)
      .then((info) => { if (cur === mine) { mine.info = info; void renderInfo(); } })
      .catch(() => { /* sin red: se queda el resumen local */ });
  };

  const run = async (task: () => Promise<Source>) => {
    const ov = document.getElementById('loading');
    ov?.classList.remove('hidden');
    stepTotal = 1;
    onStep(0, 1, 'stepStart');
    setStatus(() => t('loading'));
    try { show(await task()); }
    catch (e) { const m = (e as Error).message; setStatus(() => t('error', { m })); console.error(e); }
    finally { ov?.classList.add('hidden'); }
  };
    langSelect.addEventListener('change', () => {
    setLang(langSelect.value as Lang);
    refreshLabels();
    updateLegend();
    void renderInfo();
  });
  $('load-btn').addEventListener('click', () => {
    const id = $<HTMLInputElement>('id-input').value;
    if (id.trim()) void run(() => fetchById(id));
  });
  $('id-input').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('load-btn').click(); });
  $<HTMLInputElement>('pdb-file-input').addEventListener('change', (e) => {
    const file = (e.target as HTMLInputElement).files?.[0];
    if (file) {
      void run(async () => ({
        text: await file.text(), name: file.name, kind: 'file' as const, id: file.name,
        predicted: /^AF-/i.test(file.name),
      }));
    }
  });
  modeSelect.addEventListener('change', () => { if (loaded) renderer.recolor(modeSelect.value as ColorMode, predicted); updateLegend(); });
  document.getElementById('show-atoms')?.addEventListener('change', (e) => renderer.setAtomsVisible((e.target as HTMLInputElement).checked));
  document.getElementById('show-backbone')?.addEventListener('change', (e) => renderer.setBackboneVisible((e.target as HTMLInputElement).checked));
  document.getElementById('show-ribbon')?.addEventListener('change', (e) => renderer.setRibbonVisible((e.target as HTMLInputElement).checked));

  // --- Leyenda, inspección por clic, ejemplos y exportación ---
  let curName = 'bioviewer';
  const chip = (bg: string, text: string, fg = '#000') => {
    const s = document.createElement('span');
    s.className = 'chip'; s.style.background = bg; s.style.color = fg; s.textContent = text;
    return s;
  };
  const help = (k: string) => {
    const d = document.createElement('div');
    d.className = 'edu-title';
    d.textContent = t(k);
    return d;
  };
  const updateLegend = () => {
    const box = document.getElementById('legend');
    if (!box) return;
    box.replaceChildren();
    const mode = modeSelect.value;
    const title = document.createElement('div');
    if (mode === 'confidence' && predicted) {
      title.textContent = t('legPl');
      box.append(title, chip('#0053d6', '>90', '#fff'), chip('#65cbf3', '70–90'), chip('#ffdb13', '50–70'), chip('#ff7d45', '<50'), help('plddtHelp'));
    } else if (mode === 'confidence') {
      title.textContent = t('legB');
      const bar = document.createElement('div');
      bar.className = 'gradbar';
      box.append(title, bar, help('bHelp'));
    } else if (mode === 'ss' || mode === 'element') {
      title.textContent = t('legSS') + (renderer.ssEstimated ? ` ${t('est')}` : '');
      box.append(title, chip('#e5484d', t('ssH'), '#fff'), chip('#f5c542', t('ssE')), chip('#9ca3af', t('ssC')));
    }
  };

  const tip = document.getElementById('atom-tooltip');
  document.getElementById('tt-close')?.addEventListener('click', () => tip?.classList.add('hidden'));
  const dom = manager.renderer.domElement;
  const hint = document.getElementById('hint');
  dom.addEventListener('pointerdown', () => hint?.classList.add('hidden'), { once: true });
  setTimeout(() => hint?.classList.add('hidden'), 20000);
  let down: [number, number] | null = null;
  dom.addEventListener('pointerdown', (e) => { down = [e.clientX, e.clientY]; });
  dom.addEventListener('pointerup', (e) => {
    if (!down || Math.hypot(e.clientX - down[0], e.clientY - down[1]) > 5) return; // fue un arrastre
    const hit = renderer.pick(e, dom, manager.camera);
    if (!tip) return;
    if (!hit) { tip.classList.add('hidden'); return; }
    const a = hit.atom;
    $('tt-title').textContent = `${a.resName} ${a.resSeq}`;
    renderCard([
      [t('tAtom'), `${a.name} (${a.element})`],
      [t('tChain'), a.chain],
      [t(predicted ? 'tConf' : 'tB'), a.bFactor.toFixed(1)],
      [t('tSS'), t(hit.ss === 'H' ? 'ssH' : hit.ss === 'E' ? 'ssE' : 'ssC')],
    ], $('tt-body'));
    tip.classList.remove('hidden');
  });

  document.querySelectorAll<HTMLButtonElement>('.preset').forEach((b) => b.addEventListener('click', () => {
    const id = b.dataset.id ?? '';
    const input = document.getElementById('id-input') as HTMLInputElement | null;
    if (input) input.value = id;
    void run(() => fetchById(id));
  }));
  document.getElementById('export-btn')?.addEventListener('click', () => manager.exportPNG(`${curName}_BioViewer3D.png`, 2));

  const renderEdu = (info: RawInfo, src: Source) => {
    const box = document.getElementById('edu');
    if (!box) return;
    box.replaceChildren();
    renderer.highlight([]);
    const dis = info.diseases ?? [];
    const sites = info.sites ?? [];
    // Guía breve para quien llega por primera vez. En entradas experimentales
    // (sin enfermedades ni variantes) no se prometen variantes.
    const intro = document.createElement('p');
    intro.textContent = src.predicted || dis.length > 0 || sites.length > 0
      ? 'Explora la proteína: arrastra para girar, toca la cinta para ver un aminoácido y baja a las variantes para ver sus efectos.'
      : 'Esta entrada es experimental y no incluye enfermedades ni variantes: explora la estructura en 3D y toca la cinta para ver un aminoácido.';
    box.appendChild(intro);
    document.getElementById('goto-edu')?.classList.toggle('hidden', !(dis.length || sites.length));
    if (dis.length) {
      const p = document.createElement('p');
      const b = document.createElement('b');
      b.textContent = `${t('eduDis')}: `;
      p.append(b, dis.map((d) => DISEASE_ES[d.name] ?? d.name).join('; '));
      box.appendChild(p);
    }
    if (sites.length) {
      const h = document.createElement('div');
      h.className = 'edu-title';
      h.textContent = t('eduSites');
      box.appendChild(h);
      const colors = { binding: 0x22d3ee, active: 0xf43f5e, variant: 0xfacc15 } as const;
      const mk = (s: Site): HTMLButtonElement => {
        const b = document.createElement('button');
        b.className = `chip-btn ${s.kind}${s.disease ? ' dis' : ''}`;
        // Variantes: descripción localizada con el diccionario (sin servicio externo).
        const shown = s.kind === 'variant' && getLang() !== 'en'
          ? `${s.label.split(': ')[0]}: ${localizeVariantDesc(s.label.split(': ').slice(1).join(': '))}`
          : s.label;
        b.textContent = shown;
        if (s.kind === 'variant') {
          // Texto completo, sin recortar con "…": el botón crece a dos líneas si hace falta.
          Object.assign(b.style, { display: 'block', width: '100%', boxSizing: 'border-box', textAlign: 'left', whiteSpace: 'normal' });
        }
        b.title = shown;
        b.addEventListener('click', () => renderer.highlight([{ start: s.start, end: s.end, color: colors[s.kind] }]));
        return b;
      };
      for (const s of sites.filter((x) => x.kind !== 'variant')) box.appendChild(mk(s));
      const vars = sites.filter((x) => x.kind === 'variant');
      const clear = document.createElement('button');
      clear.className = 'chip-btn';
      clear.textContent = t('eduClear');
      clear.addEventListener('click', () => renderer.highlight([]));
      if (vars.length) {
        const vh = document.createElement('div');
                vh.className = 'edu-title';
        vh.textContent = t('eduVars', { n: vars.length });
        // La lista ya no tiene scroll propio: quitar el "desplaza la lista".
        vh.textContent = vh.textContent.split('·')[0].trim();
        box.appendChild(vh);
        let ex: RegExpExecArray | null = null;
        for (const v of vars) { ex = /^([A-Z])(\d+)([A-Z]):/.exec(v.label); if (ex) break; }
        if (ex) {
          const eh = document.createElement('div');
          eh.className = 'edu-title';
          eh.textContent = t('varHelp', { c: `${ex[1]}${ex[2]}${ex[3]}`, p: ex[2], o: ex[1], n: ex[3] });
          box.appendChild(eh);
        }
        // Abreviaturas frecuentes en las descripciones de variantes de hemoglobina
        // (los textos de UniProt vienen en inglés y no se reescriben).
        const gl = document.createElement('div');
        gl.className = 'edu-title';
        gl.textContent = 'Abreviaturas: Hb = hemoglobina · B-THAL = beta-talasemia · SKCA = anemia falciforme · O₂ = oxígeno';
        box.appendChild(gl);
        const row = document.createElement('div');
        Object.assign(row.style, { display: 'flex', gap: '6px', marginTop: '6px' });
        const inp = document.createElement('input');
        inp.id = 'var-filter';
        inp.type = 'text';
        // Marcador corto para que no se recorte junto a "Quitar resaltado".
        inp.placeholder = getLang() === 'es' ? 'Buscar variante (p. ej. E7V)' : t('varFilter');
        Object.assign(inp.style, { flex: '1', minWidth: '0' });
        row.append(inp, clear);
        box.appendChild(row);
        const vbox = document.createElement('div');
        // Se ven las primeras 12; el resto se despliega con el botón de abajo,
        // para que la lista no alargue todo el panel (antes 6-7 en P68871).
        Object.assign(vbox.style, { marginTop: '6px', padding: '4px' });
        const vbtns = vars.map((s) => mk(s));
        vbtns.forEach((b) => vbox.appendChild(b));
        const SHOWN = 12;
        let expanded = false;
        const moreBtn = document.createElement('button');
        moreBtn.className = 'chip-btn';
        const applyLimit = () => {
          vbtns.forEach((b, i) => { b.style.display = i < SHOWN || expanded ? 'block' : 'none'; });
          moreBtn.textContent = expanded ? 'Ver menos' : `Ver todas (${vars.length})`;
          moreBtn.style.display = vars.length > SHOWN ? '' : 'none';
        };
        moreBtn.addEventListener('click', () => { expanded = !expanded; applyLimit(); });
        applyLimit();
        inp.addEventListener('input', () => {
          const q = inp.value.trim().toLowerCase();
          if (q) {
            // Al buscar se muestran solo las que coinciden, sin el límite de 12.
            vbtns.forEach((b) => { b.style.display = b.title.toLowerCase().includes(q) ? 'block' : 'none'; });
            moreBtn.style.display = 'none';
          } else {
            applyLimit();
          }
        });
        box.appendChild(vbox);
        box.appendChild(moreBtn);
      } else {
        box.appendChild(clear);
      }
      if (vars.some((v) => v.disease)) {
        const l = document.createElement('div');
        l.className = 'edu-title';
        l.textContent = t('eduLeg');
        box.appendChild(l);
      }
    }
    if (dis.length || sites.length) {
      const n = document.createElement('div');
      n.className = 'edu-title';
      n.append(`${t('eduSrc')}: `);
      const a = document.createElement('a');
      a.href = `https://www.uniprot.org/uniprotkb/${src.id}/entry`;
      a.target = '_blank';
      a.rel = 'noopener';
      a.style.color = '#38bdf8';
      a.textContent = `UniProtKB ${src.id}`;
      n.appendChild(a);
      box.appendChild(n);
    }
  };
    const srcModal = document.getElementById('sources-modal');
  document.getElementById('src-btn')?.addEventListener('click', () => {
    const body = document.getElementById('src-body');
    if (body) {
      renderCard([
        ['AlphaFold Protein Structure Database (EMBL-EBI)', 'CC BY 4.0. Jumper et al., Nature (2021); Fleming et al., J Mol Biol (2025).'],
        ['RCSB PDB / wwPDB', 'CC0 1.0.'],
        ['UniProt', 'CC BY 4.0.'],
        [t('srcIndep'), t('srcIndepTxt')],
        [t('srcData'), t('srcDataTxt')],
        [t('srcPred'), t('srcPredTxt')],
        [t('srcUpd'), t('srcUpdTxt')],
      ], body);
    }
    srcModal?.classList.remove('hidden');
  });
  document.getElementById('src-close')?.addEventListener('click', () => srcModal?.classList.add('hidden'));
  srcModal?.addEventListener('click', (e) => { if (e.target === srcModal) srcModal.classList.add('hidden'); });
  document.getElementById('use-tr')?.addEventListener('change', () => { void renderInfo(); });

  document.getElementById('copy-btn')?.addEventListener('click', () => {
    const prev = statusFn;
    void navigator.clipboard?.writeText(location.href).then(() => {
      setStatus(() => t('copied'));
      setTimeout(() => setStatus(prev), 1800);
    }).catch(() => undefined);
  });

  // Estado inicial fijo de las casillas (evita que el navegador restaure valores anteriores)
  const startLang = initLang();
  for (const [id, on] of [['show-ribbon', true], ['show-atoms', false], ['show-backbone', false], ['use-tr', startLang !== 'en']] as const) {
    const el = document.getElementById(id) as HTMLInputElement | null;
    if (el) el.checked = on;
  }
  onStep = (n, total, key) => {
    const f = document.getElementById('load-fill');
    if (f) f.style.width = `${Math.round((n / total) * 100)}%`;
    const l = document.getElementById('load-step');
    const pct = Math.round((n / total) * 100);
    if (l) l.textContent = `${t(key)} (${n}/${total}) · ${pct}%`;
  };
  document.getElementById('reset-btn')?.addEventListener('click', () => manager.fitToRadius(renderer.radius));
  document.getElementById('goto-edu')?.addEventListener('click', () => document.getElementById('edu')?.scrollIntoView({ behavior: 'smooth', block: 'start' }));
  langSelect.value = startLang;
  refreshLabels();
  manager.start((fps) => { $('stat-fps').textContent = String(fps); });
  const q = new URLSearchParams(location.search).get('id') ?? '';
  void run(() => fetchById(/^[A-Za-z0-9]{4,10}$/.test(q) ? q : '1UBQ'));
}

init();
