'use strict';

/* ============================================================
   Utility
   ============================================================ */

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function num(value, fallback = 0) {
  if (value === '' || value == null) return fallback;
  const n = parseFloat(String(value).replace(',', '.'));
  return Number.isFinite(n) ? n : fallback;
}

function fmtNum(n) {
  const r = Math.round(Number(n) * 1000) / 1000;
  return String(r);
}

function fmtDb(n) {
  const v = num(n);
  return (v > 0 ? '+' : '') + fmtNum(v);
}

function humanSize(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
}

function fmtDate(ts) {
  return new Date(ts * 1000).toLocaleString('it-IT', {
    day: '2-digit', month: '2-digit', year: 'numeric',
    hour: '2-digit', minute: '2-digit',
  });
}

async function api(path, { method = 'GET', body } = {}) {
  const res = await fetch(path, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const raw = await res.text();
  let data = null;
  try { data = raw ? JSON.parse(raw) : null; } catch { data = { error: raw }; }
  if (!res.ok) {
    const err = new Error((data && data.error) || `Errore HTTP ${res.status}`);
    err.status = res.status;
    throw err;
  }
  return data;
}

function toast(kind, title, message = '') {
  const box = el('div', `toast ${kind}`);
  box.appendChild(el('b', null, title));
  if (message) box.appendChild(el('span', null, message));
  $('#toasts').appendChild(box);
  setTimeout(() => {
    box.style.transition = 'opacity .25s, transform .25s';
    box.style.opacity = '0';
    box.style.transform = 'translateY(6px)';
    setTimeout(() => box.remove(), 300);
  }, kind === 'err' ? 6500 : 3800);
}

function copyText(text) {
  navigator.clipboard.writeText(text).then(
    () => toast('ok', 'Copiato', text.length > 60 ? text.slice(0, 60) + '…' : text),
    () => toast('err', 'Copia non riuscita', 'Seleziona il testo e copia a mano.'),
  );
}

/* ============================================================
   Stato
   ============================================================ */

const state = {
  api: null,
  catalog: null,
  current: { name: null, encoding: 'utf-8', newline: 'crlf', mtime: 0, size: 0 },
  lines: [],
  dirty: false,
  selected: null,
  open: null,
  add: { base: 'Preamp', values: {} },
  cmdCat: 'all',
  files: {},
  graph: null,
};

/* ============================================================
   Parsing delle righe
   ============================================================ */

const KNOWN = {
  preamp: 'Preamp', filter: 'Filter', graphiceq: 'GraphicEQ', convolution: 'Convolution',
  delay: 'Delay', copy: 'Copy', channel: 'Channel', device: 'Device', stage: 'Stage',
  include: 'Include', eval: 'Eval', if: 'If', elseif: 'ElseIf', else: 'Else',
  endif: 'EndIf', vstplugin: 'VSTPlugin', loudnesscorrection: 'LoudnessCorrection',
};

function canonCommand(name) {
  const key = String(name).trim().toLowerCase().replace(/\s+/g, ' ');
  return KNOWN[key] || String(name).trim();
}

function parseLine(raw) {
  const line = {
    raw, kind: 'blank', indent: '', cmdRaw: '', base: '', num: null,
    params: '', comment: '', known: true,
  };
  if (/^\s*$/.test(raw)) return line;

  const c = raw.match(/^(\s*)#\s?(.*)$/);
  if (c) {
    line.kind = 'comment';
    line.indent = c[1];
    line.comment = c[2];
    return line;
  }

  const m = raw.match(/^(\s*)([A-Za-z][A-Za-z0-9 _]*?)\s*:\s*(.*)$/);
  if (!m) {
    line.kind = 'other';
    return line;
  }

  line.kind = 'command';
  line.indent = m[1];
  line.cmdRaw = m[2].trim();
  line.params = m[3];

  const fm = line.cmdRaw.match(/^Filter\s+(\d+)$/i);
  if (fm) {
    line.base = 'Filter';
    line.num = fm[1];
  } else {
    line.base = canonCommand(line.cmdRaw);
  }
  line.known = Object.values(KNOWN).includes(line.base);
  return line;
}

function parseLines(text) {
  return text.split('\n').map(parseLine);
}

function paramsToRaw(line) {
  const tail = line.params ? ` ${line.params}` : '';
  return `${line.indent}${line.cmdRaw}:${tail}`;
}

/* ============================================================
   Tipi di filtro
   ============================================================ */

const FILTER_TYPES = [
  'PK', 'PEQ', 'Modal', 'LP', 'LPQ', 'HP', 'HPQ', 'BP',
  'LS', 'LSC', 'HS', 'HSC', 'LS 6dB', 'LS 12dB', 'HS 6dB', 'HS 12dB',
  'NO', 'AP', 'IIR', 'None',
];

const GAIN_TYPES = new Set(['PK', 'PEQ', 'Modal', 'LS', 'LSC', 'HS', 'HSC', 'LS 6dB', 'LS 12dB', 'HS 6dB', 'HS 12dB']);
const Q_TYPES = new Set(['PK', 'PEQ', 'Modal', 'LPQ', 'HPQ', 'BP', 'LS', 'LSC', 'HS', 'HSC', 'NO', 'AP']);

const hasGain = (type) => GAIN_TYPES.has(type);
const hasQ = (type) => Q_TYPES.has(type);

function parseFilter(params) {
  const v = { on: 'ON', type: 'PK', fc: 1000, gain: 0, q: '', extra: '' };
  let s = String(params || '').trim();

  const om = s.match(/^(ON|OFF)\b/i);
  if (om) { v.on = om[1].toUpperCase(); s = s.slice(om[0].length).trim(); }

  const types = [...FILTER_TYPES].sort((a, b) => b.length - a.length);
  for (const t of types) {
    const re = new RegExp('^' + t.replace(/ /g, '\\s+') + '(?=\\s|$)', 'i');
    if (re.test(s)) {
      v.type = FILTER_TYPES.find((x) => x.toLowerCase() === t.toLowerCase()) || t;
      s = s.replace(re, '').trim();
      break;
    }
  }

  const fc = s.match(/Fc\s*([\d.,]+)\s*Hz/i);
  if (fc) v.fc = num(fc[1]);
  const g = s.match(/Gain\s*([+-]?[\d.,]+)\s*dB/i);
  if (g) v.gain = num(g[1]);
  const q = s.match(/\bQ\s*([\d.,]+)/i);
  if (q) v.q = num(q[1]);

  v.extra = s
    .replace(/Fc\s*[\d.,]+\s*Hz/i, '')
    .replace(/Gain\s*[+-]?[\d.,]+\s*dB/i, '')
    .replace(/\bQ\s*[\d.,]+/i, '')
    .replace(/\s+/g, ' ')
    .trim();

  return v;
}

function buildFilter(v) {
  if (v.type === 'None') return `${v.on} None`;
  if (v.type === 'IIR') return `${v.on} IIR ${v.extra || 'Order 2 Coefficients 1 0 0 1 0 0'}`.trim();
  let s = `${v.on} ${v.type} Fc ${fmtNum(v.fc)} Hz`;
  if (hasGain(v.type)) s += ` Gain ${fmtDb(v.gain)} dB`;
  if (hasQ(v.type) && v.q !== '' && v.q != null) s += ` Q ${fmtNum(v.q)}`;
  if (v.extra) s += ` ${v.extra}`;
  return s;
}

function parseDelay(params) {
  const m = String(params || '').match(/([+-]?[\d.,]+)\s*(ms|samples)?/i);
  return {
    value: m ? num(m[1]) : 0,
    unit: (m && m[2] ? m[2] : 'ms').toLowerCase(),
  };
}

function parseGraphicEQ(params) {
  return String(params || '')
    .split(';')
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => {
      const bits = part.split(/\s+/);
      return { f: num(bits[0]), g: num(bits[1]) };
    });
}

function buildGraphicEQ(bands) {
  return bands.map((b) => `${fmtNum(b.f)} ${fmtNum(b.g)}`).join('; ');
}

function parseVst(params) {
  let s = String(params || '').trim();
  const out = { library: '', chunk: '' };
  const lm = s.match(/^Library\s+(.+?)(?:\s+ChunkData\s+([\s\S]+))?$/i);
  if (/^Library$/i.test(s)) {
    return out;
  }
  if (lm) {
    out.library = lm[1].trim();
    out.chunk = (lm[2] || '').trim();
  } else {
    out.library = s;
  }
  return out;
}

/* ============================================================
   Definizione dei comandi: parse / build / campi
   ============================================================ */

const CHANNEL_IDS = ['L', 'R', 'C', 'LFE', 'SL', 'SR', 'RL', 'RR', 'RC', 'all'];

const DEFAULT_PARAMS = {
  Preamp: '-6 dB',
  Channel: 'L',
  Delay: '0 ms',
  Filter: 'ON PK Fc 1000 Hz Gain -3 dB Q 1.4',
  GraphicEQ: '100 0; 1000 0; 10000 0',
  Copy: 'L=L',
  Include: '',
  Convolution: '',
  Device: 'all',
  Stage: 'post-mix',
  If: 'sampleRate == 48000',
  ElseIf: 'inputChannelCount == 2',
  Eval: 'a = 1',
  VSTPlugin: '',
  LoudnessCorrection: 'State 1 ReferenceLevel 0 ReferenceOffset 0 Attenuation 1.0',
  Comment: '',
};

const COMMANDS = {
  Preamp: {
    parse: (p) => ({ gain: num(p) }),
    build: (v) => `${fmtDb(v.gain)} dB`,
    fields: () => [
      { key: 'gain', label: 'Guadagno', type: 'number', unit: 'dB', step: 0.5, min: -60, max: 20,
        slider: { min: -24, max: 12, step: 0.5 }, hint: 'Negativo = abbassa. Serve margine per i filtri con guadagno positivo.' },
    ],
  },

  Channel: {
    parse: (p) => ({ channels: String(p).trim() ? String(p).trim().split(/\s+/) : [] }),
    build: (v) => (v.channels && v.channels.length ? v.channels.join(' ') : 'all'),
    fields: () => [
      { key: 'channels', label: 'Canali', type: 'channels' },
    ],
    note: 'Resta attivo fino al prossimo <code>Channel</code>. Vale per Preamp, Filter, Delay, Copy, GraphicEQ, Convolution, VSTPlugin.',
  },

  Delay: {
    parse: parseDelay,
    build: (v) => `${fmtNum(v.value)} ${v.unit}`,
    fields: () => [
      { key: 'value', label: 'Ritardo', type: 'number', step: 0.1, min: 0, max: 2000,
        slider: { min: 0, max: 50, step: 0.1 } },
      { key: 'unit', label: 'Unità', type: 'select', options: [
        { value: 'ms', label: 'millisecondi' },
        { value: 'samples', label: 'campioni' },
      ] },
    ],
    note: '1 ms ≈ 34,3 cm. Ritarda i diffusori più vicini, non quello più lontano.',
  },

  Filter: {
    parse: parseFilter,
    build: buildFilter,
    fields: (v) => {
      const out = [
        { key: 'on', label: 'Stato', type: 'toggle' },
        { key: 'type', label: 'Tipo', type: 'select', rebuild: true,
          options: FILTER_TYPES.map((t) => ({ value: t, label: t })) },
      ];
      if (v.type === 'IIR') {
        out.push({ key: 'extra', label: 'Coefficienti / parametri', type: 'textarea',
          hint: 'Es. Order 2 Coefficients b0 b1 b2 a0 a1 a2' });
        return out;
      }
      if (v.type === 'None') return out;
      out.push({ key: 'fc', label: 'Frequenza (Fc)', type: 'number', unit: 'Hz', step: 1, min: 1, max: 96000 });
      if (hasGain(v.type)) {
        out.push({ key: 'gain', label: 'Guadagno', type: 'number', unit: 'dB', step: 0.5, min: -40, max: 20,
          slider: { min: -20, max: 12, step: 0.5 } });
      }
      if (hasQ(v.type)) {
        out.push({ key: 'q', label: 'Q', type: 'number', step: 0.1, min: 0.1, max: 40,
          hint: 'Alto = intervento stretto, basso = largo.' });
      }
      out.push({ key: 'extra', label: 'Extra (opzionale)', type: 'text',
        hint: 'Es. BW Oct 0.167 oppure T60 target 100 ms' });
      return out;
    },
  },

  GraphicEQ: {
    parse: (p) => ({ bands: parseGraphicEQ(p) }),
    build: (v) => buildGraphicEQ(v.bands || []),
    fields: () => [
      { key: 'bands', label: 'Bande (frequenza / guadagno)', type: 'bands' },
    ],
    note: 'I punti sono interpolati linearmente sull’asse logaritmico. Fuori dai punti la risposta è piatta.',
  },

  Copy: {
    parse: (p) => ({ text: String(p) }),
    build: (v) => v.text.trim(),
    fields: () => [
      { key: 'text', label: 'Assegnazione', type: 'textarea',
        hint: 'Es. L=L+0.5*R · L=R+-6dB*C · L2=L R2=R' },
    ],
    note: 'Copy <b>sostituisce</b> il canale di destinazione. Per sommare, includi il target tra le sorgenti.',
  },

  Include: {
    parse: (p) => ({ path: String(p).trim() }),
    build: (v) => v.path.trim(),
    fields: () => [
      { key: 'path', label: 'File', type: 'path', kind: 'txt' },
    ],
    note: 'Percorso relativo al file che contiene la riga. La configurazione si ricarica quando il file incluso cambia.',
  },

  Convolution: {
    parse: (p) => ({ path: String(p).trim() }),
    build: (v) => v.path.trim(),
    fields: () => [
      { key: 'path', label: 'Risposta all’impulso', type: 'path', kind: 'audio' },
    ],
    note: 'Il sample rate del file deve coincidere con quello del dispositivo.',
  },

  Device: {
    parse: (p) => ({ text: String(p) }),
    build: (v) => v.text.trim(),
    fields: () => [
      { key: 'text', label: 'Pattern', type: 'text',
        hint: 'Parole separate da spazio, tutte presenti in nome dispositivo + connessione + GUID. Più pattern con ;' },
    ],
    note: 'Se il pattern non corrisponde, tutti i comandi successivi vengono ignorati fino al prossimo Device.',
  },

  Stage: {
    parse: (p) => ({ stages: String(p).trim().split(/\s+/).filter(Boolean) }),
    build: (v) => (v.stages && v.stages.length ? v.stages.join(' ') : 'post-mix'),
    fields: () => [
      { key: 'stages', label: 'Fase', type: 'stage' },
    ],
    note: 'pre-mix serve per l’upmix (conosci i canali in ingresso). post-mix è il default per le uscite. capture per gli ingressi.',
  },

  If: {
    parse: (p) => ({ text: String(p) }),
    build: (v) => v.text.trim(),
    fields: () => [{ key: 'text', label: 'Condizione', type: 'textarea', hint: 'Es. sampleRate == 48000 · inputChannelCount == 2' }],
    note: 'Chiudi sempre con <code>EndIf:</code>.',
  },

  ElseIf: {
    parse: (p) => ({ text: String(p) }),
    build: (v) => v.text.trim(),
    fields: () => [{ key: 'text', label: 'Condizione', type: 'textarea' }],
  },

  Else: {
    parse: () => ({}),
    build: () => '',
    fields: () => [],
    note: 'Nessun parametro: si scrive <code>Else:</code>.',
  },

  EndIf: {
    parse: () => ({}),
    build: () => '',
    fields: () => [],
    note: 'Nessun parametro: si scrive <code>EndIf:</code>.',
  },

  Eval: {
    parse: (p) => ({ text: String(p) }),
    build: (v) => v.text.trim(),
    fields: () => [{ key: 'text', label: 'Espressione', type: 'textarea', hint: 'Es. freq = 3000 · Q = 1/sqrt(2)' }],
  },

  VSTPlugin: {
    parse: parseVst,
    build: (v) => {
      const lib = (v.library || '').trim();
      return v.chunk ? `Library ${lib} ChunkData ${v.chunk}` : `Library ${lib}`.trim();
    },
    fields: (v) => [
      { key: 'library', label: 'Plugin (.dll)', type: 'path', kind: 'vst' },
      ...(v.chunk ? [{ key: 'chunk', label: 'Stato del plugin', type: 'note',
        text: 'ChunkData presente: lo stato è stato salvato dall’Editor di EqualizerAPO. Non modificarlo a mano.' }] : []),
    ],
    note: 'Meglio aggiungere i plugin dall’Editor di EqualizerAPO, che salva i parametri. Un plugin instabile può far cadere l’audio.',
  },

  LoudnessCorrection: {
    parse: (p) => {
      const get = (name, fallback) => {
        const m = String(p).match(new RegExp(`(?:^|\\s)${name}\\s+([-+0-9.,]+)`, 'i'));
        return m ? num(m[1], fallback) : fallback;
      };
      return {
        state: get('State', 1) !== 0,
        referenceLevel: get('ReferenceLevel', 0),
        referenceOffset: get('ReferenceOffset', 0),
        attenuation: get('Attenuation', 1),
      };
    },
    build: (v) => `State ${v.state ? 1 : 0} ReferenceLevel ${fmtNum(v.referenceLevel)} ReferenceOffset ${fmtNum(v.referenceOffset)} Attenuation ${fmtNum(v.attenuation)}`,
    fields: () => [
      { key: 'state', label: 'Attivo', type: 'toggle' },
      { key: 'referenceLevel', label: 'Livello di riferimento', type: 'number', step: 1, min: -100, max: 0 },
      { key: 'referenceOffset', label: 'Offset di riferimento', type: 'number', step: 1, min: -100, max: 100 },
      { key: 'attenuation', label: 'Intensit�', type: 'number', step: 0.05, min: 0, max: 1,
        slider: { min: 0, max: 1, step: 0.05 }, hint: '0 disattiva la compensazione, 1 applica l\'intensit� completa.' },
    ],
    note: 'Compensazione dinamica basata sul volume master di Windows. Direttiva reale del motore EqualizerAPO 1.4.2.',
  },

  Comment: {
    parse: (p) => ({ text: String(p) }),
    build: (v) => String(v.text || ''),
    fields: () => [{ key: 'text', label: 'Testo del commento', type: 'textarea' }],
  },
};

const COMMAND_BASES = Object.keys(COMMANDS);

function buildRaw(base, params) {
  if (base === 'Comment') return `# ${params || ''}`.trimEnd();
  return `${base}:${params ? ' ' + params : ''}`;
}

/* ============================================================
   Controlli dei campi
   ============================================================ */

function makeFieldControl(field, values, onChange) {
  const wrap = el('div', 'field');
  if (field.label) wrap.appendChild(el('span', 'field-label', field.label));

  const set = (patch) => onChange(patch);
  const value = values[field.key];

  switch (field.type) {
    case 'number': {
      const row = el('div', 'field-row');
      const input = document.createElement('input');
      input.type = 'number';
      input.value = value === '' || value == null ? '' : fmtNum(value);
      if (field.step != null) input.step = field.step;
      if (field.min != null) input.min = field.min;
      if (field.max != null) input.max = field.max;
      input.addEventListener('input', () => set({ [field.key]: input.value === '' ? '' : Number(input.value) }));
      row.appendChild(input);
      if (field.unit) row.appendChild(el('span', 'field-unit', field.unit));
      wrap.appendChild(row);

      if (field.slider) {
        const range = document.createElement('input');
        range.type = 'range';
        range.min = field.slider.min;
        range.max = field.slider.max;
        range.step = field.slider.step;
        range.value = num(value, 0);
        range.addEventListener('input', () => {
          input.value = fmtNum(range.value);
          set({ [field.key]: Number(range.value) });
        });
        wrap.appendChild(range);
      }
      break;
    }

    case 'text': {
      const input = document.createElement('input');
      input.type = 'text';
      input.value = value == null ? '' : value;
      input.addEventListener('input', () => set({ [field.key]: input.value }));
      wrap.appendChild(input);
      break;
    }

    case 'textarea': {
      const ta = document.createElement('textarea');
      ta.value = value == null ? '' : value;
      ta.addEventListener('input', () => set({ [field.key]: ta.value }));
      wrap.appendChild(ta);
      break;
    }

    case 'select': {
      const sel = document.createElement('select');
      for (const opt of field.options || []) {
        const o = document.createElement('option');
        o.value = opt.value;
        o.textContent = opt.label;
        sel.appendChild(o);
      }
      sel.value = value;
      sel.addEventListener('change', () => set({ [field.key]: sel.value }));
      wrap.appendChild(sel);
      break;
    }

    case 'toggle': {
      const sw = el('div', 'switch');
      for (const val of ['ON', 'OFF']) {
        const b = el('button', value === val ? `on ${val === 'ON' ? 'on-ok' : 'on-off'}` : '', val);
        b.type = 'button';
        b.addEventListener('click', () => {
          set({ [field.key]: val });
          sw.querySelectorAll('button').forEach((x) => {
            const active = x.textContent === val;
            x.className = active ? `on ${val === 'ON' ? 'on-ok' : 'on-off'}` : '';
          });
        });
        sw.appendChild(b);
      }
      wrap.appendChild(sw);
      break;
    }

    case 'channels': {
      const box = el('div', 'chips');
      const current = new Set(value || []);
      for (const id of CHANNEL_IDS) {
        const chip = el('button', current.has(id) ? 'chip on' : 'chip', id);
        chip.type = 'button';
        chip.title = id === 'all' ? 'Tutti i canali' : `Canale ${id}`;
        chip.addEventListener('click', () => {
          if (id === 'all') {
            const next = current.has('all') ? [] : ['all'];
            current.clear();
            next.forEach((x) => current.add(x));
          } else {
            current.delete('all');
            if (current.has(id)) current.delete(id); else current.add(id);
          }
          box.querySelectorAll('.chip').forEach((c) => {
            c.classList.toggle('on', current.has(c.textContent));
          });
          set({ [field.key]: [...current] });
        });
        box.appendChild(chip);
      }
      wrap.appendChild(box);
      break;
    }

    case 'stage': {
      const box = el('div', 'chips');
      const current = new Set(value || []);
      for (const id of ['pre-mix', 'post-mix', 'capture']) {
        const chip = el('button', current.has(id) ? 'chip on' : 'chip', id);
        chip.type = 'button';
        chip.addEventListener('click', () => {
          if (current.has(id)) current.delete(id); else current.add(id);
          chip.classList.toggle('on', current.has(id));
          set({ [field.key]: [...current] });
        });
        box.appendChild(chip);
      }
      wrap.appendChild(box);
      break;
    }

    case 'bands': {
      const box = el('div', 'bands');
      const bands = (value || []).map((b) => ({ ...b }));

      const draw = () => {
        box.innerHTML = '';
        bands.forEach((band, idx) => {
          const row = el('div', 'band');

          const fWrap = el('div', 'unit');
          const fIn = document.createElement('input');
          fIn.type = 'number'; fIn.value = fmtNum(band.f); fIn.step = 1;
          fIn.addEventListener('input', () => { band.f = Number(fIn.value); set({ [field.key]: bands }); });
          fWrap.appendChild(fIn);
          fWrap.appendChild(el('span', null, 'Hz'));

          const gWrap = el('div', 'unit');
          const gIn = document.createElement('input');
          gIn.type = 'number'; gIn.value = fmtNum(band.g); gIn.step = 0.5;
          gIn.addEventListener('input', () => { band.g = Number(gIn.value); set({ [field.key]: bands }); });
          gWrap.appendChild(gIn);
          gWrap.appendChild(el('span', null, 'dB'));

          const del = el('button', 'icon-btn', '✕');
          del.type = 'button';
          del.title = 'Rimuovi banda';
          del.addEventListener('click', () => {
            bands.splice(idx, 1);
            set({ [field.key]: bands });
            draw();
          });

          row.append(fWrap, gWrap, del);
          box.appendChild(row);
        });

        const add = el('button', 'btn ghost sm', '+ banda');
        add.type = 'button';
        add.addEventListener('click', () => {
          const last = bands[bands.length - 1] || { f: 100, g: 0 };
          const next = last.f >= 20000 ? 20000 : Math.max(1, Math.round(last.f * 2));
          bands.push({ f: next, g: 0 });
          set({ [field.key]: bands });
          draw();
        });
        box.appendChild(add);
      };
      draw();
      wrap.appendChild(box);
      break;
    }

    case 'path': {
      const input = document.createElement('input');
      input.type = 'text';
      input.value = value == null ? '' : value;
      const listId = `dl-${field.kind}-${Math.random().toString(36).slice(2, 8)}`;
      input.setAttribute('list', listId);
      const dl = document.createElement('datalist');
      dl.id = listId;
      input.addEventListener('input', () => set({ [field.key]: input.value }));
      loadFiles(field.kind).then((files) => {
        dl.innerHTML = '';
        for (const f of files) {
          const o = document.createElement('option');
          o.value = f;
          dl.appendChild(o);
        }
      }).catch(() => {});
      const row = el('div', 'field-row');
      row.appendChild(input);
      wrap.appendChild(row);
      wrap.appendChild(dl);
      break;
    }

    case 'note': {
      const note = el('div', 'editor-note', field.text || '');
      wrap.appendChild(note);
      break;
    }

    default:
      break;
  }

  if (field.hint) wrap.appendChild(el('span', 'hint', field.hint));
  return wrap;
}

function renderFields(container, fields, values, onChange) {
  container.innerHTML = '';
  const list = typeof fields === 'function' ? fields(values) : fields;
  container.className = list.length > 2 ? 'fields inline' : 'fields';

  for (const field of list) {
    if (!field) continue;
    const control = makeFieldControl(field, values, (patch) => {
      Object.assign(values, patch);
      onChange(values);
      if (field.rebuild) renderFields(container, fields, values, onChange);
    });
    container.appendChild(control);
  }
}

async function loadFiles(kind) {
  if (state.files[kind]) return state.files[kind];
  const res = await api(`/api/files?kind=${encodeURIComponent(kind)}`);
  state.files[kind] = res.files || [];
  return state.files[kind];
}

/* ============================================================
   Riepilogo e classi delle righe
   ============================================================ */

function badgeClass(line) {
  if (line.kind === 'comment') return 'b-comment';
  if (line.kind !== 'command') return 'b-unknown';
  if (!line.known) return 'b-unknown';
  return 'b-' + line.base.toLowerCase();
}

function badgeLabel(line) {
  if (line.kind === 'comment') return '#';
  if (line.kind === 'blank') return '';
  if (line.kind === 'other') return '?';
  return line.num ? `${line.base} ${line.num}` : line.base;
}

function summaryFor(line) {
  if (line.kind === 'blank') return 'riga vuota';
  if (line.kind === 'comment') return line.comment || '(commento vuoto)';
  if (line.kind === 'other') return line.raw.trim();
  if (!line.known) return line.params || '(nessun parametro)';

  switch (line.base) {
    case 'Preamp':
      return `${fmtDb(num(line.params))} dB`;
    case 'Channel':
      return line.params || 'all';
    case 'Delay':
      return line.params;
    case 'Filter': {
      const v = parseFilter(line.params);
      let s = `${v.on} · ${v.type} · ${fmtNum(v.fc)} Hz`;
      if (hasGain(v.type)) s += ` · ${fmtDb(v.gain)} dB`;
      if (hasQ(v.type) && v.q !== '') s += ` · Q ${fmtNum(v.q)}`;
      if (v.extra) s += ` · ${v.extra}`;
      return s;
    }
    case 'GraphicEQ': {
      const n = parseGraphicEQ(line.params).length;
      return `${n} band${n === 1 ? 'a' : 'e'}`;
    }
    case 'Copy':
      return line.params;
    case 'Include':
    case 'Convolution':
      return line.params || '(nessun file)';
    case 'Device':
      return line.params;
    case 'Stage':
      return line.params;
    case 'If':
    case 'ElseIf':
    case 'Eval':
      return line.params;
    case 'VSTPlugin': {
      const v = parseVst(line.params);
      return v.library + (v.chunk ? ' · stato salvato' : '');
    }
    case 'Else':
    case 'EndIf':
      return '';
    default:
      return line.params;
  }
}

function lineIssue(line) {
  if (line.kind === 'other') return 'riga ignorata';
  if (line.kind === 'command' && !line.known) return 'comando sconosciuto';
  if (line.kind === 'command' && line.base === 'Include' && line.params) {
    const files = (state.api && state.api.txtFiles) || [];
    const target = line.params.trim().replace(/^"|"$/g, '').toLowerCase();
    if (target && !files.some((f) => f.toLowerCase() === target)) return 'file mancante';
  }
  return '';
}

/* ============================================================
   Rendering del profilo
   ============================================================ */

function renderProfile() {
  const cur = state.current;
  $('#fileName').textContent = cur.name || '—';
  $('#fileMeta').textContent = [
    `${state.lines.length} righe`,
    humanSize(cur.size || 0),
    cur.encoding,
    cur.mtime ? `modificato ${fmtDate(cur.mtime)}` : '',
  ].filter(Boolean).join(' · ');

  renderLines();
  renderDiagnostics();
  renderAddPanel();
  updateDirty();
}

function renderLines() {
  const list = $('#lineList');
  list.innerHTML = '';
  if (!state.lines.length) {
    list.appendChild(el('div', 'diag-empty', 'File vuoto. Aggiungi un comando dal pannello a destra.'));
    return;
  }
  state.lines.forEach((line, i) => list.appendChild(buildLineRow(line, i)));
}

function buildLineRow(line, i) {
  const row = el('div', 'line');
  if (i === state.selected) row.classList.add('selected');
  if (i === state.open) row.classList.add('open');

  const main = el('div', 'line-main');
  main.appendChild(el('span', 'ln', String(i + 1)));

  const badge = el('span', `badge ${badgeClass(line)}`, badgeLabel(line));
  main.appendChild(badge);

  const summary = el('span', 'line-summary', summaryFor(line));
  if (line.kind === 'comment') summary.classList.add('comment');
  if (line.kind === 'blank') summary.classList.add('blank');
  main.appendChild(summary);

  const issue = lineIssue(line);
  if (issue) main.appendChild(el('span', 'line-warn', issue));

  const actions = el('span', 'line-actions');
  const mk = (label, title, fn) => {
    const b = el('button', 'icon-btn', label);
    b.type = 'button';
    b.title = title;
    b.addEventListener('click', (ev) => { ev.stopPropagation(); fn(); });
    return b;
  };
  actions.appendChild(mk('↑', 'Sposta su', () => moveLine(i, -1)));
  actions.appendChild(mk('↓', 'Sposta giù', () => moveLine(i, 1)));
  actions.appendChild(mk('⧉', 'Duplica', () => duplicateLine(i)));
  actions.appendChild(mk('✕', 'Elimina riga', () => deleteLine(i)));
  main.appendChild(actions);

  main.addEventListener('click', () => {
    state.selected = i;
    state.open = state.open === i ? null : i;
    renderLines();
  });

  row.appendChild(main);
  if (i === state.open) row.appendChild(buildLineEditor(line));
  return row;
}

function buildLineEditor(line) {
  const box = el('div', 'line-editor');

  if (line.kind === 'blank') {
    box.appendChild(el('div', 'editor-note', 'Riga vuota: serve solo a separare i blocchi.'));
    return box;
  }

  if (line.kind === 'other') {
    const ta = document.createElement('textarea');
    ta.value = line.raw;
    ta.addEventListener('input', () => {
      line.raw = ta.value;
      markDirty();
    });
    box.appendChild(el('div', 'editor-note',
      'Questa riga non ha il formato “Comando: parametri”, quindi EqualizerAPO la ignora. Puoi lasciarla com’è o correggerla.'));
    box.appendChild(ta);
    return box;
  }

  if (line.kind === 'comment') {
    const ta = document.createElement('textarea');
    ta.value = line.comment;
    ta.addEventListener('input', () => {
      line.comment = ta.value;
      line.raw = `${line.indent}#${ta.value ? ' ' + ta.value : ''}`;
      markDirty();
      updateSummary(line);
    });
    box.appendChild(ta);
    return box;
  }

  if (!line.known) {
    const ta = document.createElement('textarea');
    ta.value = line.params;
    ta.addEventListener('input', () => {
      line.params = ta.value;
      line.raw = paramsToRaw(line);
      markDirty();
      updateSummary(line);
    });
    box.appendChild(el('div', 'editor-note',
      `Comando non riconosciuto: EqualizerAPO lo ignora. Controlla il nome (forse “${line.cmdRaw}” non esiste).`));
    box.appendChild(ta);
    return box;
  }

  const def = COMMANDS[line.base];
  if (!def) return box;

  const values = def.parse(line.params);
  const fields = el('div', 'fields');

  const commit = () => {
    line.params = def.build(values);
    line.raw = paramsToRaw(line);
    markDirty();
    updateSummary(line);
    renderDiagnostics();
  };

  renderFields(fields, def.fields, values, commit);
  box.appendChild(fields);

  if (def.note) box.appendChild(el('div', 'editor-note', def.note.replace(/<[^>]+>/g, '')));

  const preview = el('div', 'preview');
  preview.appendChild(el('span', 'preview-label', 'riga'));
  const code = el('code', null, line.raw.trim());
  preview.appendChild(code);
  box.appendChild(preview);

  return box;
}

function updateSummary(line) {
  const i = state.lines.indexOf(line);
  if (i < 0) return;
  const row = $(`.line:nth-child(${i + 1})`, $('#lineList'));
  if (!row) return;
  const summary = $('.line-summary', row);
  if (summary) summary.textContent = summaryFor(line);
  const badge = $('.badge', row);
  if (badge) {
    badge.textContent = badgeLabel(line);
    badge.className = `badge ${badgeClass(line)}`;
  }
  const preview = $('.preview code', row);
  if (preview) preview.textContent = line.raw.trim();
}

function moveLine(i, delta) {
  const j = i + delta;
  if (j < 0 || j >= state.lines.length) return;
  [state.lines[i], state.lines[j]] = [state.lines[j], state.lines[i]];
  if (state.open === i) state.open = j;
  else if (state.open === j) state.open = i;
  state.selected = j;
  markDirty();
  renderLines();
  renderDiagnostics();
}

function duplicateLine(i) {
  const copy = parseLine(state.lines[i].raw);
  state.lines.splice(i + 1, 0, copy);
  state.selected = i + 1;
  state.open = i + 1;
  markDirty();
  renderLines();
  renderDiagnostics();
}

function deleteLine(i) {
  state.lines.splice(i, 1);
  state.selected = null;
  state.open = null;
  markDirty();
  renderLines();
  renderDiagnostics();
}

/* ============================================================
   Diagnostica
   ============================================================ */

function analyze() {
  const blocks = [];
  const issues = [];
  let globalPreamp = 0;
  let current = null;
  let preampCount = 0;

  const getBlock = (ch) => {
    let b = blocks.find((x) => x.ch === ch);
    if (!b) {
      b = { ch, preamp: 0, boost: 0, delay: 0, filters: 0 };
      blocks.push(b);
    }
    return b;
  };

  for (const line of state.lines) {
    if (line.kind !== 'command') continue;

    if (!line.known) {
      issues.push({ level: 'warn', text: `Comando sconosciuto alla riga ${state.lines.indexOf(line) + 1}: “${line.cmdRaw}” verrà ignorato.` });
      continue;
    }

    switch (line.base) {
      case 'Channel':
        current = getBlock(line.params.trim() || 'all');
        break;

      case 'Preamp': {
        const v = num(line.params);
        preampCount += 1;
        if (current) current.preamp += v; else globalPreamp += v;
        break;
      }

      case 'Filter': {
        const v = parseFilter(line.params);
        const b = current || getBlock('all');
        b.filters += 1;
        if (v.on === 'ON' && hasGain(v.type) && v.gain > 0) b.boost = Math.max(b.boost, v.gain);
        break;
      }

      case 'Delay': {
        const b = current || getBlock('all');
        b.delay = Math.max(b.delay, parseDelay(line.params).value);
        break;
      }

      case 'Include': {
        const files = (state.api && state.api.txtFiles) || [];
        const target = line.params.trim().replace(/^"|"$/g, '').toLowerCase();
        if (target && !files.some((f) => f.toLowerCase() === target)) {
          issues.push({ level: 'err', text: `Include: “${line.params}” non esiste nella cartella config.` });
        }
        break;
      }

      default:
        break;
    }
  }

  if (!blocks.length) getBlock('all');

  for (const b of blocks) {
    b.total = globalPreamp + b.preamp;
    b.peak = b.total + b.boost;
  }

  for (const b of blocks) {
    if (b.peak > 0.05) {
      const detail = b.boost > 0
        ? `preamp ${fmtDb(b.total)} dB + boost ${fmtDb(b.boost)} dB = ${fmtDb(b.peak)} dB`
        : `guadagno netto ${fmtDb(b.peak)} dB (preamp positivo)`;
      issues.push({
        level: 'err',
        text: `Canale ${b.ch}: ${detail}. Rischio clipping: abbassa il Preamp di almeno ${fmtNum(b.peak)} dB.`,
      });
    } else if (b.peak > -1 && b.boost > 0) {
      issues.push({
        level: 'warn',
        text: `Canale ${b.ch}: margine di soli ${fmtNum(-b.peak)} dB. Un boost di ${fmtNum(b.boost)} dB lo porta quasi a 0 dBFS.`,
      });
    }
  }

  if (preampCount === 0 && blocks.some((b) => b.boost > 0)) {
    issues.push({ level: 'warn', text: 'Ci sono filtri con guadagno positivo ma nessun Preamp: aggiungi un margine negativo.' });
  }

  if (globalPreamp <= -20) {
    issues.push({ level: 'info', text: `Preamp globale ${fmtDb(globalPreamp)} dB: molto basso, il volume complessivo ne risente.` });
  }

  const hasIf = state.lines.some((l) => l.kind === 'command' && l.base === 'If');
  const hasEndIf = state.lines.some((l) => l.kind === 'command' && l.base === 'EndIf');
  if (hasIf !== hasEndIf) {
    issues.push({ level: 'err', text: 'If senza EndIf (o viceversa): il blocco condizionale non è bilanciato.' });
  }

  if (state.graph) {
    for (const missing of state.graph.missing || []) {
      issues.push({ level: 'err', text: `Dipendenza ricorsiva mancante: ${missing}` });
    }
    for (const cycle of state.graph.cycles || []) {
      issues.push({ level: 'err', text: `Ciclo Include: ${cycle.join(' -> ')}` });
    }
    const external = state.graph.externalDependencies || [];
    if (external.length) {
      issues.push({ level: 'info', text: `${external.length} dipendenz${external.length === 1 ? 'a esterna' : 'e esterne'} non incorporabile nel pacchetto (VST o espressione dinamica).` });
    }
  }

  return { blocks, globalPreamp, issues };
}

function renderDiagnostics() {
  const box = $('#diagnostics');
  const pill = $('#diagPill');
  box.innerHTML = '';

  const { blocks, globalPreamp, issues } = analyze();
  const hasErr = issues.some((i) => i.level === 'err');
  const hasWarn = issues.some((i) => i.level === 'warn');

  pill.textContent = hasErr ? 'Rischio' : hasWarn ? 'Attenzione' : 'OK';
  pill.className = `pill ${hasErr ? 'err' : hasWarn ? 'warn' : 'ok'}`;

  if (globalPreamp) {
    const g = el('div', 'diag-block');
    const head = el('div', 'diag-block-head');
    head.appendChild(el('span', 'ch', 'globale'));
    head.appendChild(el('span', 'peak ok', `${fmtDb(globalPreamp)} dB`));
    g.appendChild(head);
    g.appendChild(el('div', 'diag-block-sub', 'preamp applicato prima dei canali'));
    box.appendChild(g);
  }

  for (const b of blocks) {
    if (!b.filters && !b.preamp && !b.delay) continue;
    const block = el('div', 'diag-block');
    const head = el('div', 'diag-block-head');
    head.appendChild(el('span', 'ch', b.ch));
    const cls = b.peak > 0.05 ? 'err' : b.peak > -1 ? 'warn' : 'ok';
    head.appendChild(el('span', `peak ${cls}`, `${fmtDb(b.peak)} dB`));
    block.appendChild(head);

    const bits = [];
    bits.push(`preamp ${fmtDb(b.total)}`);
    if (b.boost) bits.push(`boost ${fmtDb(b.boost)}`);
    if (b.delay) bits.push(`delay ${fmtNum(b.delay)} ms`);
    bits.push(`${b.filters} filtr${b.filters === 1 ? 'o' : 'i'}`);
    block.appendChild(el('div', 'diag-block-sub', bits.join(' · ')));
    box.appendChild(block);
  }

  for (const issue of issues) {
    const row = el('div', `issue ${issue.level}`);
    row.appendChild(el('span', 'ico', issue.level === 'err' ? '✕' : issue.level === 'warn' ? '⚠' : 'ℹ'));
    row.appendChild(el('span', null, issue.text));
    box.appendChild(row);
  }

  if (!blocks.length && !issues.length) {
    box.appendChild(el('div', 'diag-empty', 'Nessun comando da analizzare.'));
  }
}

/* ============================================================
   Pannello “Aggiungi comando”
   ============================================================ */

function buildAddSelect() {
  const sel = $('#addCmd');
  sel.innerHTML = '';
  for (const base of [...COMMAND_BASES.filter((b) => b !== 'Comment'), 'Comment']) {
    const o = document.createElement('option');
    o.value = base;
    o.textContent = base === 'Comment' ? 'Commento' : base;
    sel.appendChild(o);
  }
  sel.value = state.add.base;
}

function defaultAddValues(base) {
  const def = COMMANDS[base];
  if (!def) return {};
  return def.parse(DEFAULT_PARAMS[base] || '');
}

function renderAddPanel() {
  const base = state.add.base;
  const def = COMMANDS[base];
  const fieldsBox = $('#addFields');
  const preview = $('#addPreview');
  const hint = $('#addHint');

  const update = () => {
    const params = def ? def.build(state.add.values) : '';
    preview.textContent = buildRaw(base, params);
  };

  if (!def) { fieldsBox.innerHTML = ''; preview.textContent = '—'; return; }

  renderFields(fieldsBox, def.fields, state.add.values, update);
  update();

  hint.textContent = base === 'Include'
    ? 'Se il profilo attivo è config.txt, cambiare Include cambia il profilo caricato.'
    : base === 'Filter'
      ? 'La frequenza è in Hz. Q alto = intervento stretto.'
      : '';
}

function setAddCommand(base) {
  state.add.base = base;
  state.add.values = defaultAddValues(base);
  $('#addCmd').value = base;
  renderAddPanel();
}

function insertRaw(raw, atEnd = false) {
  const pos = atEnd || state.selected == null ? state.lines.length : state.selected + 1;
  const line = parseLine(raw);
  state.lines.splice(pos, 0, line);
  state.selected = pos;
  state.open = pos;
  markDirty();
  renderLines();
  renderDiagnostics();
  const row = $(`.line:nth-child(${pos + 1})`, $('#lineList'));
  if (row) row.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
}

function addFromPanel(afterSelection) {
  const base = state.add.base;
  const def = COMMANDS[base];
  const params = def.build(state.add.values);
  const raw = buildRaw(base, params);

  if (base === 'Include' && state.current.name === 'config.txt') {
    if (!confirm('Stai aggiungendo una riga Include a config.txt. Vuoi continuare?')) return;
  }

  if (afterSelection && state.selected == null) {
    toast('info', 'Nessuna riga selezionata', 'Il comando è stato aggiunto in fondo.');
  }
  insertRaw(raw, !afterSelection);
  toast('ok', afterSelection ? 'Comando inserito dopo la riga selezionata' : 'Comando aggiunto in fondo',
    raw.length > 70 ? raw.slice(0, 70) + '…' : raw);
}

/* ============================================================
   Salvataggio e caricamento
   ============================================================ */

function markDirty() {
  state.dirty = true;
  updateDirty();
}

function updateDirty() {
  $('#dirtyFlag').hidden = !state.dirty;
  $('#btnSave').classList.toggle('primary', true);
  $('#btnSave').textContent = state.dirty ? 'Salva *' : 'Salva';
}

async function refreshState() {
  state.api = await api('/api/state');
  renderTopbar();
  renderProfiles();
}

function renderTopbar() {
  const a = state.api;
  if (!a) return;
  $('#appVersion').textContent = `v${a.version || '-'}`;
  $('#activeName').textContent = a.active || 'nessuno';
  $('#activeChip').title = a.includes && a.includes.length
    ? `config.txt contiene: ${a.includes.join(', ')}`
    : 'config.txt non contiene nessun Include';

  const badge = $('#adminBadge');
  badge.textContent = a.isAdmin ? 'admin' : 'utente';
  badge.className = `state-badge ${a.isAdmin ? 'ok' : 'bad'}`;
  badge.title = a.isAdmin
    ? 'Permessi di amministratore: il salvataggio funziona.'
    : 'Senza permessi di amministratore non puoi scrivere in Program Files. Avvia con launch.bat.';

  const messages = [];
  if (!a.isAdmin) {
    messages.push('<b>Non sei amministratore.</b> Il salvataggio in Program Files fallirà: chiudi e riapri con <code>launch.bat</code>.');
  }
  if (a.editorRunning) {
    messages.push('<b>L’Editor di EqualizerAPO è aperto.</b> Se salvi da lì può sovrascrivere le modifiche fatte qui.');
  }
  const banner = $('#banner');
  if (messages.length) {
    banner.innerHTML = messages.join('<br>');
    banner.classList.toggle('err', !a.isAdmin);
    banner.hidden = false;
  } else {
    banner.hidden = true;
  }
}

async function openProfile(name, skipConfirm = false) {
  if (!name) return;
  if (state.dirty && !skipConfirm) {
    if (!confirm('Ci sono modifiche non salvate. Vuoi scartarle?')) return;
  }
  try {
    const [data, graph] = await Promise.all([
      api(`/api/profile?name=${encodeURIComponent(name)}`),
      api(`/api/profile/graph?name=${encodeURIComponent(name)}`).catch(() => null),
    ]);
    state.current = {
      name: data.name,
      encoding: data.encoding,
      newline: data.newline,
      mtime: data.mtime,
      size: data.size,
    };
    state.lines = parseLines(data.text);
    state.graph = graph;
    state.selected = null;
    state.open = null;
    state.dirty = false;
    renderProfile();
    switchTab('profile');
  } catch (err) {
    toast('err', 'Apertura non riuscita', err.message);
  }
}

async function saveProfile(force = false) {
  if (!state.current.name) return;
  const text = state.lines.map((l) => l.raw).join('\n');
  try {
    const res = await api('/api/profile/save', {
      method: 'POST',
      body: {
        name: state.current.name,
        text,
        mtime: state.current.mtime,
        encoding: state.current.encoding,
        force,
      },
    });
    state.current.mtime = res.mtime;
    state.current.size = res.size;
    state.dirty = false;
    updateDirty();
    renderProfile();
    toast('ok', 'Salvato', `${state.current.name}: EqualizerAPO ricarica la configurazione da solo.`);
    refreshState().catch(() => {});
  } catch (err) {
    if (err.status === 409 && !force) {
      if (confirm(`${err.message}\n\nForzare il salvataggio?`)) return saveProfile(true);
      return;
    }
    toast('err', 'Salvataggio non riuscito', err.message);
  }
}

async function activateProfile(name) {
  if (!confirm(`Attivare “${name}”?\n\nconfig.txt verrà aggiornato per includere questo profilo.`)) return;
  try {
    await api('/api/profile/activate', { method: 'POST', body: { name } });
    toast('ok', 'Profilo attivo', name);
    await refreshState();
    if (state.current.name === 'config.txt') {
      await openProfile('config.txt', true);
    }
    renderProfiles();
  } catch (err) {
    toast('err', 'Attivazione non riuscita', err.message);
  }
}

/* ============================================================
   Scheda Profili
   ============================================================ */

function renderProfiles() {
  const box = $('#profileCards');
  box.innerHTML = '';
  const profiles = (state.api && state.api.profiles) || [];

  for (const p of profiles) {
    const card = el('div', 'card profile-card' + (p.isActive ? ' active' : ''));
    const head = el('div', 'pc-head');
    head.appendChild(el('span', 'pc-name', p.name));
    if (p.isActive) head.appendChild(el('span', 'active-tag', 'attivo'));
    if (p.isMain) head.appendChild(el('span', 'main-tag', 'principale'));
    card.appendChild(head);
    card.appendChild(el('div', 'pc-meta', `${humanSize(p.size)} · ${fmtDate(p.mtime)}`));

    const actions = el('div', 'pc-actions');
    const mk = (label, cls, fn) => {
      const b = el('button', `btn ghost sm ${cls}`, label);
      b.type = 'button';
      b.addEventListener('click', fn);
      return b;
    };
    actions.appendChild(mk('Modifica', '', () => openProfile(p.name)));
    if (!p.isActive) actions.appendChild(mk('Attiva', '', () => activateProfile(p.name)));
    actions.appendChild(mk('Esporta', '', () => exportProfile(p.name)));
    actions.appendChild(mk('Duplica', '', () => duplicateProfile(p.name)));
    actions.appendChild(mk('Cronologia', '', () => showHistory(p.name)));
    if (!p.isMain) actions.appendChild(mk('Elimina', 'danger', () => deleteProfile(p.name)));

    card.appendChild(actions);
    box.appendChild(card);
  }

  if (!profiles.length) {
    box.appendChild(el('div', 'diag-empty', 'Nessun profilo .txt trovato nella cartella config.'));
  }
}

function duplicateProfile(name) {
  openModal('Duplica profilo', (body) => {
    body.appendChild(el('p', 'muted', `Copia di ${name}.`));
    const field = el('div', 'field');
    field.appendChild(el('span', 'field-label', 'Nuovo nome file'));
    const input = document.createElement('input');
    input.type = 'text';
    input.value = name.replace(/\.txt$/i, '') + '_copia.txt';
    field.appendChild(input);
    body.appendChild(field);
    const btn = el('button', 'btn primary', 'Crea copia');
    btn.addEventListener('click', async () => {
      try {
        await api('/api/profile/duplicate', { method: 'POST', body: { name, as: input.value } });
        closeModal();
        toast('ok', 'Profilo duplicato', input.value);
        await refreshState();
      } catch (err) {
        toast('err', 'Duplicazione non riuscita', err.message);
      }
    });
    body.appendChild(btn);
    input.focus();
    input.select();
  });
}

function newProfile() {
  openModal('Nuovo profilo', (body) => {
    body.appendChild(el('p', 'muted', 'Crea un file .txt nella cartella config con un Preamp iniziale.'));
    const field = el('div', 'field');
    field.appendChild(el('span', 'field-label', 'Nome file'));
    const input = document.createElement('input');
    input.type = 'text';
    input.value = 'nuovo_profilo.txt';
    field.appendChild(input);
    body.appendChild(field);
    const btn = el('button', 'btn primary', 'Crea');
    btn.addEventListener('click', async () => {
      try {
        const res = await api('/api/profile/create', { method: 'POST', body: { name: input.value } });
        closeModal();
        toast('ok', 'Profilo creato', res.name);
        await refreshState();
        await openProfile(res.name, true);
      } catch (err) {
        toast('err', 'Creazione non riuscita', err.message);
      }
    });
    body.appendChild(btn);
    input.focus();
    input.select();
  });
}

async function exportProfile(name = state.current.name) {
  if (!name) return;
  if (state.dirty && name === state.current.name) {
    toast('err', 'Esportazione fermata', 'Salva prima le modifiche del profilo corrente.');
    return;
  }
  try {
    const res = await fetch(`/api/package/export?name=${encodeURIComponent(name)}`);
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      throw new Error(data.error || `Errore HTTP ${res.status}`);
    }
    const blob = await res.blob();
    const disposition = res.headers.get('Content-Disposition') || '';
    const match = disposition.match(/filename="([^"]+)"/i);
    const filename = match ? match[1] : name.replace(/\.txt$/i, '') + '.apo-profile.zip';
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    link.click();
    URL.revokeObjectURL(url);
    toast('ok', 'Pacchetto creato', 'Include ricorsivi, risposte all\'impulso e checksum SHA-256 inclusi.');
  } catch (err) {
    toast('err', 'Esportazione non riuscita', err.message);
  }
}

async function importPackage(file, overwrite = false) {
  if (!file) return;
  try {
    const res = await fetch(`/api/package/import?overwrite=${overwrite ? 1 : 0}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/zip' },
      body: file,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      if (res.status === 409 && !overwrite && confirm(`${data.error}\n\nSovrascrivere creando prima un backup completo?`)) {
        return importPackage(file, true);
      }
      throw new Error(data.error || `Errore HTTP ${res.status}`);
    }
    state.files = {};
    await refreshState();
    toast('ok', 'Pacchetto importato', `${data.files.length} file verificati; profilo radice: ${data.root}`);
    await openProfile(data.root, true);
  } catch (err) {
    toast('err', 'Importazione non riuscita', err.message);
  } finally {
    $('#packageFile').value = '';
  }
}

function deleteProfile(name) {
  if (!confirm(`Eliminare “${name}”?\n\nIl file viene spostato nella cartella backups/_deleted, non cancellato.`)) return;
  api('/api/profile/delete', { method: 'POST', body: { name } })
    .then(async () => {
      toast('ok', 'Profilo eliminato', name);
      await refreshState();
      if (state.current.name === name) {
        await openProfile((state.api && state.api.active) || 'config.txt', true);
      }
    })
    .catch((err) => toast('err', 'Eliminazione non riuscita', err.message));
}

function showHistory(name) {
  openModal(`Cronologia — ${name}`, async (body) => {
    body.appendChild(el('div', 'diag-empty', 'Carico i backup…'));
    try {
      const res = await api(`/api/backups?name=${encodeURIComponent(name)}`);
      body.innerHTML = '';
      if (!res.backups.length) {
        body.appendChild(el('div', 'diag-empty', 'Nessun backup: verrà creato al primo salvataggio.'));
        return;
      }
      for (const b of res.backups) {
        const row = el('div', 'backup-row');
        row.appendChild(el('span', 'bname', b.file.replace(/^\d{8}-\d{6}(-\d+)?_/, '')));
        row.appendChild(el('span', 'bmeta', fmtDate(b.mtime)));
        row.appendChild(el('span', 'bmeta', humanSize(b.size)));
        const btn = el('button', 'btn ghost sm', 'Ripristina');
        btn.addEventListener('click', async () => {
          if (!confirm(`Ripristinare il backup del ${fmtDate(b.mtime)}?\n\nIl contenuto attuale viene salvato prima.`)) return;
          try {
            const r = await api('/api/profile/restore', { method: 'POST', body: { name, backup: b.file } });
            toast('ok', 'Backup ripristinato', name);
            closeModal();
            if (state.current.name === name) await openProfile(name, true);
            else { state.current.mtime = r.mtime; }
            refreshState().catch(() => {});
          } catch (err) {
            toast('err', 'Ripristino non riuscito', err.message);
          }
        });
        row.appendChild(btn);
        body.appendChild(row);
      }
    } catch (err) {
      body.innerHTML = '';
      body.appendChild(el('div', 'diag-empty', err.message));
    }
  });
}

/* ============================================================
   Scheda Comandi
   ============================================================ */

function renderCommandCats() {
  const box = $('#cmdCats');
  box.innerHTML = '';
  const cats = ['all', ...new Set(state.catalog.commands.map((c) => c.cat))];
  for (const cat of cats) {
    const chip = el('button', state.cmdCat === cat ? 'chip on' : 'chip', cat === 'all' ? 'Tutti' : cat);
    chip.type = 'button';
    chip.addEventListener('click', () => {
      state.cmdCat = cat;
      renderCommandCats();
      renderCommands();
    });
    box.appendChild(chip);
  }
}

function plain(html) {
  return String(html || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
}

function renderCommands() {
  const box = $('#commandList');
  if (!state.catalog) return;
  box.innerHTML = '';

  const q = ($('#cmdSearch').value || '').trim().toLowerCase();
  const cat = state.cmdCat || 'all';

  for (const cmd of state.catalog.commands) {
    if (cat !== 'all' && cmd.cat !== cat) continue;
    const hay = `${cmd.name} ${cmd.cat} ${cmd.syntax} ${cmd.summary} ${plain(cmd.details)}`.toLowerCase();
    if (q && !hay.includes(q)) continue;

    const card = document.createElement('details');
    card.className = 'card cmd-card';

    const summary = document.createElement('summary');
    summary.appendChild(el('span', 'cmd-name', cmd.name));
    summary.appendChild(el('span', 'cmd-cat', cmd.cat));
    summary.appendChild(el('span', 'cmd-syntax', cmd.syntax));
    card.appendChild(summary);

    const body = el('div', 'cmd-body');
    body.appendChild(el('div', 'summary', cmd.summary));

    const details = el('div', 'details');
    details.innerHTML = cmd.details || '';
    body.appendChild(details);

    if (cmd.warn) body.appendChild(el('div', 'cmd-warn', '⚠ ' + cmd.warn));

    const ex = el('div', 'cmd-example');
    ex.appendChild(el('pre', null, cmd.example));
    const copyBtn = el('button', 'btn ghost sm', 'Copia');
    copyBtn.type = 'button';
    copyBtn.addEventListener('click', () => copyText(cmd.example));
    ex.appendChild(copyBtn);
    body.appendChild(ex);

    const actions = el('div', 'cmd-actions');
    const useBtn = el('button', 'btn sm', 'Usa nel profilo');
    useBtn.type = 'button';
    useBtn.addEventListener('click', () => useCommand(cmd.id));
    actions.appendChild(useBtn);
    body.appendChild(actions);

    card.appendChild(body);
    box.appendChild(card);
  }

  if (!box.children.length) {
    box.appendChild(el('div', 'diag-empty', 'Nessun comando corrisponde alla ricerca.'));
  }
}

function useCommand(id) {
  const map = {
    preamp: 'Preamp', channel: 'Channel', filter: 'Filter', graphiceq: 'GraphicEQ',
    convolution: 'Convolution', delay: 'Delay', copy: 'Copy', include: 'Include',
    device: 'Device', stage: 'Stage', eval: 'Eval', if: 'If', vstplugin: 'VSTPlugin',
    loudnesscorrection: 'LoudnessCorrection',
    comment: 'Comment',
  };
  const base = map[id];
  const cmd = state.catalog.commands.find((c) => c.id === id);
  if (!base || !cmd) return;

  state.add.base = base;
  const first = cmd.example.split('\n')[0];
  if (base === 'Comment') {
    state.add.values = { text: first.replace(/^#\s?/, '') };
  } else {
    const def = COMMANDS[base];
    const params = first.replace(/^[^:]+:\s*/, '');
    state.add.values = def.parse(params);
  }
  $('#addCmd').value = base;
  renderAddPanel();
  switchTab('profile');
  const card = $('#addCard');
  card.scrollIntoView({ behavior: 'smooth', block: 'center' });
}

/* ============================================================
   Scheda Guida
   ============================================================ */

function renderGuide() {
  if (!state.catalog) return;

  const constTable = $('#exprConstants');
  constTable.innerHTML = '';
  for (const [name, desc] of state.catalog.expressions.constants) {
    const tr = document.createElement('tr');
    tr.appendChild(el('td', null, name));
    tr.appendChild(el('td', null, desc));
    constTable.appendChild(tr);
  }

  const fnTable = $('#exprFunctions');
  fnTable.innerHTML = '';
  for (const [name, desc] of state.catalog.expressions.functions) {
    const tr = document.createElement('tr');
    tr.appendChild(el('td', null, name));
    tr.appendChild(el('td', null, desc));
    fnTable.appendChild(tr);
  }

  const filterBody = $('#filterTypesBody');
  filterBody.innerHTML = '';
  for (const t of state.catalog.filterTypes) {
    const tr = document.createElement('tr');
    tr.appendChild(el('td', null, t.type));
    tr.appendChild(el('td', null, t.desc));
    tr.appendChild(el('td', null, t.fc));
    tr.appendChild(el('td', null, t.gain));
    tr.appendChild(el('td', null, t.q));
    tr.appendChild(el('td', null, t.use));
    filterBody.appendChild(tr);
  }

  const chBody = $('#channelsBody');
  chBody.innerHTML = '';
  for (const c of state.catalog.channels) {
    const tr = document.createElement('tr');
    tr.appendChild(el('td', null, c.id));
    tr.appendChild(el('td', null, c.name));
    tr.appendChild(el('td', null, c.note));
    chBody.appendChild(tr);
  }

  const recipes = $('#recipes');
  recipes.innerHTML = '';
  for (const r of state.catalog.recipes) {
    const wrap = el('div', 'recipe');
    wrap.appendChild(el('h3', null, r.title));
    wrap.appendChild(el('p', null, r.desc));
    wrap.appendChild(el('pre', null, r.code));
    const actions = el('div', 'recipe-actions');
    const copyBtn = el('button', 'btn ghost sm', 'Copia');
    copyBtn.type = 'button';
    copyBtn.addEventListener('click', () => copyText(r.code));
    actions.appendChild(copyBtn);
    wrap.appendChild(actions);
    recipes.appendChild(wrap);
  }
}

/* ============================================================
   Tab e modale
   ============================================================ */

function switchTab(name) {
  $$('.tab').forEach((t) => t.classList.toggle('active', t.dataset.tab === name));
  $$('.view').forEach((v) => v.classList.toggle('active', v.id === `view-${name}`));
}

function openModal(title, buildBody) {
  $('#modalTitle').textContent = title;
  const body = $('#modalBody');
  body.innerHTML = '';
  buildBody(body);
  $('#modal').hidden = false;
}

function closeModal() {
  $('#modal').hidden = true;
}

/* ============================================================
   Eventi e avvio
   ============================================================ */

function bindEvents() {
  $$('.tab').forEach((t) => t.addEventListener('click', () => switchTab(t.dataset.tab)));

  $('#btnSave').addEventListener('click', () => saveProfile(false));
  $('#btnReload').addEventListener('click', () => {
    if (state.current.name) openProfile(state.current.name);
  });
  $('#btnOpenFolder').addEventListener('click', () => api('/api/open', { method: 'POST', body: { target: 'folder' } }).catch(() => {}));
  $('#btnOpenEditor').addEventListener('click', () => api('/api/open', { method: 'POST', body: { target: 'editor' } }).catch((e) => toast('err', 'Apertura non riuscita', e.message)));
  $('#btnOpenFile').addEventListener('click', () => {
    if (!state.current.name) return;
    api('/api/open', { method: 'POST', body: { target: 'file', name: state.current.name } }).catch((e) => toast('err', 'Apertura non riuscita', e.message));
  });
  $('#btnHistory').addEventListener('click', () => {
    if (state.current.name) showHistory(state.current.name);
  });

  $('#addCmd').addEventListener('change', (ev) => setAddCommand(ev.target.value));
  $('#btnAddAppend').addEventListener('click', () => addFromPanel(false));
  $('#btnAddAfter').addEventListener('click', () => addFromPanel(true));
  $('#btnAddEnd').addEventListener('click', () => {
    state.lines.push(parseLine(''));
    state.selected = state.lines.length - 1;
    state.open = state.selected;
    markDirty();
    renderLines();
    renderDiagnostics();
  });

  $('#btnNewProfile').addEventListener('click', newProfile);
  $('#btnImportPackage').addEventListener('click', () => $('#packageFile').click());
  $('#packageFile').addEventListener('change', (ev) => importPackage(ev.target.files[0]));
  $('#btnExportProfile').addEventListener('click', () => exportProfile());
  $('#btnOpenBackups').addEventListener('click', () => api('/api/open', { method: 'POST', body: { target: 'backups' } }).catch(() => {}));

  $('#cmdSearch').addEventListener('input', renderCommands);

  $('#modalClose').addEventListener('click', closeModal);
  $('#modal').addEventListener('click', (ev) => { if (ev.target.id === 'modal') closeModal(); });
  document.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape') closeModal();
    if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === 's') {
      ev.preventDefault();
      saveProfile(false);
    }
    if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === 'r') {
      ev.preventDefault();
      if (state.current.name) openProfile(state.current.name);
    }
  });

  window.addEventListener('beforeunload', (ev) => {
    if (state.dirty) {
      ev.preventDefault();
      ev.returnValue = '';
    }
  });
}

async function init() {
  bindEvents();
  try {
    const res = await fetch('commands.json');
    state.catalog = await res.json();
  } catch (err) {
    toast('err', 'Catalogo non caricato', 'commands.json non leggibile.');
    state.catalog = { commands: [], filterTypes: [], channels: [], expressions: { constants: [], functions: [] }, recipes: [] };
  }

  buildAddSelect();
  renderCommandCats();
  renderCommands();
  renderGuide();

  try {
    await refreshState();
    const start = (state.api && state.api.active) || 'config.txt';
    await openProfile(start);
    const requestedTab = new URLSearchParams(location.search).get('tab');
    if (['profile', 'commands', 'profiles', 'guide'].includes(requestedTab)) switchTab(requestedTab);
  } catch (err) {
    toast('err', 'Connessione al server non riuscita', err.message);
  }

  setAddCommand('Preamp');
}

document.addEventListener('DOMContentLoaded', init);
