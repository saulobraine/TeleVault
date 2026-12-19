'use strict';

// Permanent cross-check: every IPC channel the renderer calls must exist in the
// preload bridge AND be registered in the main process; every invoke channel
// exposed by the preload must have a caller (or be on the known-dead list).
// This is the test that would have caught the missing 'pausarPasta' /
// 'criarPastaDrive' preload entries before they shipped.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

function walk(dir, exts) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full, exts));
    else if (exts.includes(path.extname(entry.name))) out.push(full);
  }
  return out;
}

// Replace string/template contents with empty quotes so property scans do not
// match words inside literals (e.g. the 'televault.files.viewMode' storage key).
function blankStrings(src) {
  return src
    .replace(/'(?:\\.|[^'\\\n])*'/g, "''")
    .replace(/"(?:\\.|[^"\\\n])*"/g, '""')
    .replace(/`(?:\\.|[^`\\])*`/g, '``');
}

// Split the argument list starting at src[openParen] on top-level commas.
function splitTopLevelArgs(src, openParen) {
  const segments = [];
  let depth = 0;
  let start = openParen + 1;
  let quote = null;
  for (let i = openParen; i < src.length; i += 1) {
    const ch = src[i];
    if (quote) {
      if (ch === '\\') i += 1;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') { quote = ch; continue; }
    if (ch === '(' || ch === '[' || ch === '{') depth += 1;
    else if (ch === ')' || ch === ']' || ch === '}') {
      depth -= 1;
      if (depth === 0) { segments.push(src.slice(start, i)); return segments; }
    } else if (ch === ',' && depth === 1) {
      segments.push(src.slice(start, i));
      start = i + 1;
    }
  }
  return segments;
}

function channelLiterals(segment) {
  return [...segment.matchAll(/'([A-Za-z0-9_]+)'|"([A-Za-z0-9_]+)"/g)].map((m) => m[1] || m[2]);
}

// --- preload surface -------------------------------------------------------
const preloadSrc = read('preload.ts');
const invokeChannels = new Set();
{
  const block = preloadSrc.match(/INVOKE_CHANNELS\s*=\s*Object\.freeze\(\[([\s\S]*?)\]\)/);
  assert.ok(block, 'INVOKE_CHANNELS block found in preload.ts');
  for (const ch of channelLiterals(block[1])) invokeChannels.add(ch);
}
const preloadMethods = new Set(invokeChannels);
for (const m of preloadSrc.matchAll(/\bapi\.([A-Za-z0-9_]+)\s*=/g)) preloadMethods.add(m[1]);
for (const m of preloadSrc.matchAll(/^\s+([A-Za-z0-9_]+):\s*'/gm)) preloadMethods.add(m[1]); // EVENT_BINDINGS keys

// --- main registered surface ----------------------------------------------
const MAIN_PATTERNS = [
  /\bregister\(\s*'([A-Za-z0-9_]+)'/g,
  /registerEnveloped\(\s*(?:ipc|ipcMain)\s*,\s*'([A-Za-z0-9_]+)'/g,
  /\bipc\.handle\(\s*'([A-Za-z0-9_]+)'/g,
  /\bipcMain\.handle\(\s*'([A-Za-z0-9_]+)'/g,
  /\bipc\.on\(\s*'([A-Za-z0-9_]+)'/g,
  /\bipcMain\.on\(\s*'([A-Za-z0-9_]+)'/g,
];
const mainChannels = new Set();
for (const file of walk(path.join(ROOT, 'src', 'main'), ['.ts'])) {
  if (file.endsWith('.d.ts')) continue;
  const src = fs.readFileSync(file, 'utf8');
  for (const re of MAIN_PATTERNS) for (const m of src.matchAll(re)) mainChannels.add(m[1]);
}

// --- renderer called surface ----------------------------------------------
function analyzeRendererSources(entries) {
  const calledSet = new Set();
  const dynamicSites = [];
  const resolved = new Map();
  for (const { file, src } of entries) {
    for (const m of src.matchAll(/_ipc\.call\b/g)) {
      const openParen = src.indexOf('(', m.index);
      if (openParen === -1) continue;
      const segments = splitTopLevelArgs(src, openParen);
      const literals = segments[1] ? channelLiterals(segments[1]) : [];
      if (literals.length) literals.forEach((ch) => calledSet.add(ch));
      else {
        const rawVar = (segments[1] || '').trim();
        const varName = /^[A-Za-z_$][\w$]*$/.test(rawVar) ? rawVar : null;
        dynamicSites.push({ file, varName, kind: 'call', line: src.slice(0, m.index).split('\n').length });
      }
    }
    const blanked = blankStrings(src);
    for (const m of blanked.matchAll(/_ipc\.raw\.([A-Za-z0-9_]+)/g)) calledSet.add(m[1]);
    for (const m of blanked.matchAll(/_ipc\.raw\[([A-Za-z0-9_]+)\]/g)) {
      dynamicSites.push({ file, varName: m[1], kind: 'raw', line: src.slice(0, m.index).split('\n').length });
    }
    for (const m of blanked.matchAll(/\bapi\.([A-Za-z0-9_]+)\s*\(/g)) calledSet.add(m[1]);
    for (const m of blanked.matchAll(/televault\?\.\s*([A-Za-z0-9_]+)/g)) calledSet.add(m[1]);
    for (const m of blanked.matchAll(/\bextra\?\.\s*([A-Za-z0-9_]+)/g)) calledSet.add(m[1]);
  }
  // Bind each dynamic variable to the string literals that can reach it:
  // _ipc.call sites resolve assignments in the same file, raw[] sites resolve
  // the parameter union type. Unresolvable sites stay empty and are flagged
  // by unboundDynamicSites instead of passing silently.
  const srcByFile = new Map(entries.map((e) => [e.file, e.src]));
  const unionByVar = new Map();
  for (const { src } of entries) {
    for (const m of src.matchAll(/([A-Za-z_$][\w$]*)\s*:\s*((?:'[\w]+'\s*\|\s*)+)'([\w]+)'/g)) {
      const set = unionByVar.get(m[1]) || new Set();
      for (const lit of channelLiterals(m[2])) set.add(lit);
      set.add(m[3]);
      unionByVar.set(m[1], set);
    }
  }
  const assignmentLiterals = (file, varName) => {
    const out = new Set();
    if (!varName) return out;
    const src = srcByFile.get(file) || '';
    const patterns = [
      new RegExp(`(?:const|let|var)\\s+${varName}\\s*=(?![=>])[^;]*`, 'g'),
      new RegExp(`(?<![\\w$.])${varName}\\s*=(?![=>])[^;]*`, 'g'),
    ];
    for (const re of patterns) for (const m of src.matchAll(re)) for (const lit of channelLiterals(m[0])) out.add(lit);
    return out;
  };
  for (const site of dynamicSites) {
    const key = `${site.kind}:${site.file}:${site.varName}`;
    if (!site.varName) { resolved.set(key, new Set()); continue; }
    if (site.kind === 'raw') {
      const union = unionByVar.get(site.varName);
      resolved.set(key, union && union.size ? new Set(union) : assignmentLiterals(site.file, site.varName));
    } else {
      resolved.set(key, assignmentLiterals(site.file, site.varName));
    }
  }
  return { called: calledSet, dynamicSites, resolved };
}

function resolvedFor(analysisData, kind, file) {
  const out = new Set();
  for (const site of analysisData.dynamicSites.filter((s) => s.kind === kind && s.file === file)) {
    for (const ch of analysisData.resolved.get(`${site.kind}:${site.file}:${site.varName}`) || []) out.add(ch);
  }
  return out;
}

function unboundDynamicSites(analysisData) {
  return analysisData.dynamicSites.filter((site) => !site.varName || !(analysisData.resolved.get(`${site.kind}:${site.file}:${site.varName}`) || new Set()).size);
}

const realEntries = [];
for (const file of walk(path.join(ROOT, 'renderer'), ['.ts'])) {
  if (file.endsWith('.d.ts') || file.includes(`${path.sep}types${path.sep}`)) continue;
  realEntries.push({ file: path.relative(ROOT, file), src: fs.readFileSync(file, 'utf8') });
}
const analysis = analyzeRendererSources(realEntries);
const called = analysis.called;
const dynamicCallSites = analysis.dynamicSites.filter((s) => s.kind === 'call').map((s) => `${s.file}:${s.line}`);
const dynamicRawSites = analysis.dynamicSites.filter((s) => s.kind === 'raw').map((s) => `${s.file} (${s.varName})`);

// Bridges/listeners that are exposed on the preload api but are not invoke
// channels with a same-named main handler: webUtils path lookup, the startup
// ready signal (wire name 'renderer-startup-ready') and event subscriptions
// (wire names are the pushed event channels).
const NOT_INVOKE_CHANNELS = new Set([
  'getPathForFile',
  'rendererStartupReady',
  'aoErro',
  'aoIntegridade',
  'aoMudarEstado',
  'aoAvisoPerfilAntigo',
  'aoAbrirArquivoNoTeleVault',
]);

// No known gaps: retentarParteTransferencia já existe nos 3 lados (preload
// invoke list + register em ipc-handlers + chamador em transfers-view), então
// os conjuntos KNOWN_MISSING saíram — um canal novo sem um dos lados falha aqui.
const KNOWN_MISSING_PRELOAD = new Set();
const KNOWN_MISSING_MAIN = new Set();

// Channels exposed in preload invoke list with no renderer caller. This list
// must stay empty: a new dead channel fails here until it is wired or removed
// from all three sides. Round 2026-12-11 (Fiscalizacao-CanaisIPC): removidos
// autoStartApply, autoStartState, nvmeCacheStats e pararReconexao do preload,
// dos registers em ipc-handlers e dos handlers em system-actions/drive-actions
// após prova process-wide de zero chamador renderer (pararReconexao era
// duplicata morta do vivo stopReconnect, chamado por auth-view).
const EXPECTED_DEAD_CHANNELS = [];

// Dynamic dispatch sites (channel name held in a variable). Each entry names
// the channels the variable can carry; the test verifies the variable still
// resolves to channels that exist on both sides.
const DYNAMIC_CALL_ALLOW = {
  // files-view _clearNvmeCache picks 'nvmeCacheClear' | 'limparPrevias' by raw api shape.
  'renderer\\modules\\files-view.ts': ['limparPrevias', 'nvmeCacheClear'],
  // transfers-view _togglePauseAll picks 'pausarTransferencia' | 'retomarTransferencia'.
  'renderer\\modules\\transfers-view.ts': ['pausarTransferencia', 'retomarTransferencia'],
};
const DYNAMIC_RAW_ALLOW = {
  // transfers-view onOpenTarget dispatches raw[method] with the
  // 'openDriveFile' | 'openDriveFolder' union from transfers-renderers.
  'renderer\\modules\\transfers-view.ts': ['openDriveFile', 'openDriveFolder'],
};

// Recorded in main with no preload entry (owner: main). Empty since the
// 2026-12-11 cleanup removed the four dead registrations above.
const KNOWN_MAIN_ONLY = new Set();

test('todo canal registrado no main está exposto no preload (exceto mortos conhecidos do main)', () => {
  const mainOnly = [...mainChannels.keys()]
    .filter((ch) => !preloadMethods.has(ch) && !KNOWN_MAIN_ONLY.has(ch))
    .sort();
  assert.deepEqual(mainOnly, [], `canais registrados no main sem entrada no preload: ${mainOnly.join(', ')}`);
});

test('canais chamados pela UI existem no preload', () => {
  const missing = [...called]
    .filter((ch) => !preloadMethods.has(ch) && !NOT_INVOKE_CHANNELS.has(ch) && !KNOWN_MISSING_PRELOAD.has(ch))
    .sort();
  assert.deepEqual(missing, [], `canais sem entrada no preload: ${missing.join(', ')}`);
});

test('canais chamados pela UI estão registrados no main', () => {
  const missing = [...called]
    .filter((ch) => !mainChannels.has(ch) && !NOT_INVOKE_CHANNELS.has(ch) && !KNOWN_MISSING_MAIN.has(ch))
    .sort();
  assert.deepEqual(missing, [], `canais sem registro no main: ${missing.join(', ')}`);
});

test('canais mortos do preload são exatamente os conhecidos', () => {
  const dynamicChannels = new Set([...Object.values(DYNAMIC_CALL_ALLOW).flat(), ...Object.values(DYNAMIC_RAW_ALLOW).flat()]);
  const dead = [...invokeChannels].filter((ch) => !called.has(ch) && !dynamicChannels.has(ch)).sort();
  assert.deepEqual(dead, [...EXPECTED_DEAD_CHANNELS].sort(), `canais mortos divergem: ${dead.join(', ')}`);
});

test('sites dinâmicos de chamada são exatamente os allowlisted', () => {
  const callFiles = [...new Set(dynamicCallSites.map((site) => site.split(':')[0]))].sort();
  assert.deepEqual(callFiles, Object.keys(DYNAMIC_CALL_ALLOW).sort(), `sites _ipc.call dinâmicos: ${dynamicCallSites.join(', ')}`);
  const rawFiles = [...new Set(dynamicRawSites.map((site) => site.split(' (')[0]))].sort();
  assert.deepEqual(rawFiles, Object.keys(DYNAMIC_RAW_ALLOW).sort(), `sites raw[] dinâmicos: ${dynamicRawSites.join(', ')}`);
  for (const [file, channels] of Object.entries({ ...DYNAMIC_CALL_ALLOW, ...DYNAMIC_RAW_ALLOW })) {
    for (const ch of channels) {
      assert.ok(preloadMethods.has(ch), `${file}: canal dinâmico ${ch} ausente do preload`);
      assert.ok(mainChannels.has(ch), `${file}: canal dinâmico ${ch} ausente do main`);
    }
  }
});
test('dinâmico sintético sem literal no sítio é sinalizado como não resolvido (falha ruidosa)', () => {
  const synthetic = analyzeRendererSources([
    { file: 'synthetic.ts', src: 'function f(m) { return this._ipc.call(null, m, 1); }' },
  ]);
  const unbound = unboundDynamicSites(synthetic);
  assert.equal(unbound.length, 1, 'variável sem valor literal no código deve ser sinalizada');
  assert.equal(unbound[0].file, 'synthetic.ts');
});

test('dinâmico sintético com atribuição ternária literal resolve os canais', () => {
  const synthetic = analyzeRendererSources([
    { file: 'synthetic.ts', src: "function f(flag) { const m = flag ? 'estado' : 'letras'; return this._ipc.call(null, m); }" },
  ]);
  assert.deepEqual(unboundDynamicSites(synthetic), []);
  assert.deepEqual([...resolvedFor(synthetic, 'call', 'synthetic.ts')].sort(), ['estado', 'letras']);
});

test('sites dinâmicos reais resolvem exatamente os canais do allowlist', () => {
  const unbound = unboundDynamicSites(analysis).map((s) => `${s.kind}:${s.file}:${s.varName}`);
  assert.deepEqual(unbound, [], `variáveis dinâmicas sem literais resolvidos: ${unbound.join(', ')}`);
  for (const [file, channels] of Object.entries(DYNAMIC_CALL_ALLOW)) {
    assert.deepEqual([...resolvedFor(analysis, 'call', file)].sort(), [...channels].sort(), `${file}: literais resolvidos divergem do allowlist`);
  }
  for (const [file, channels] of Object.entries(DYNAMIC_RAW_ALLOW)) {
    assert.deepEqual([...resolvedFor(analysis, 'raw', file)].sort(), [...channels].sort(), `${file}: literais resolvidos divergem do allowlist`);
  }
});
