// Integration test for the odb2kicad-wasm JS wrapper
// Tests both convertOdb() and convertOdbArchive() APIs.

import { readFileSync, writeFileSync, readdirSync, statSync, existsSync, mkdtempSync, mkdirSync } from 'fs';
import { join, relative, dirname, sep } from 'path';
import { tmpdir } from 'os';
import { fileURLToPath, pathToFileURL } from 'url';
import { strict as assert } from 'assert';
import { execSync } from 'child_process';
import { zipSync } from 'fflate';

const __dirname = dirname(fileURLToPath(import.meta.url));

// import() needs a file:// URL; a bare path such as C:\... is rejected on Windows
const importDist = (name) => import(pathToFileURL(join(__dirname, '..', 'dist', name)).href);

// Import from dist/ (the built package)
const { convertOdb, convertOdbArchive } = await importDist('index.mjs');

// The native CLI, built in odb2kicad/build (odb2kicad.exe on Windows)
const nativeBin = join(__dirname, '..', '..', 'odb2kicad', 'build', process.platform === 'win32' ? 'odb2kicad.exe' : 'odb2kicad');
const python = process.env.PYTHON || (process.platform === 'win32' ? 'python' : 'python3');

// Recursively load all files from a directory
function loadDir(dir, base = dir) {
  let files = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    // job paths always use '/', whatever the host separator is
    const rel = relative(base, full).split(sep).join('/');
    const st = statSync(full);
    if (st.isDirectory()) {
      files = files.concat(loadDir(full, base));
    } else {
      // compressed ODB++ files (<name>.z, UNIX compress) are bytes, everything else text
      files.push({ path: rel, content: /\.z$/i.test(rel) ? new Uint8Array(readFileSync(full)) : readFileSync(full, 'utf-8') });
    }
  }
  return files;
}

const samplesDir = join(__dirname, '..', '..', 'samples');

// --- Test 1: Simple ODB++ sample (odb-output) ---
console.log('--- Test 1: odb-output (simple) ---');
{
  const files = loadDir(join(samplesDir, 'odb-output'));
  console.log(`  Loaded ${files.length} files`);

  const result = await convertOdb(files);

  assert.equal(result.success, true, 'conversion should succeed');
  assert.ok(result.kicadPcb, 'kicadPcb should be present');
  assert.ok(result.kicadPcb.includes('kicad_pcb'), 'output should contain kicad_pcb');
  assert.ok(result.kicadPcb.includes('(net '), 'output should contain net definitions');
  assert.ok(
    result.kicadPcb.includes('(module ') || result.kicadPcb.includes('(footprint '),
    'output should contain footprints'
  );

  console.log(`  PASS: ${result.kicadPcb.length} chars, ${result.kicadPcb.split('\n').length} lines`);
}

// --- Test 2: Kitchen-sink ODB++ sample ---
console.log('--- Test 2: odb-kitchen-sink ---');
{
  const files = loadDir(join(samplesDir, 'odb-kitchen-sink'));
  console.log(`  Loaded ${files.length} files`);

  const result = await convertOdb(files);

  assert.equal(result.success, true, 'conversion should succeed');
  assert.ok(result.kicadPcb.includes('kicad_pcb'), 'output should contain kicad_pcb');
  assert.ok(result.kicadPcb.includes('(net '), 'output should contain net definitions');
  assert.ok(
    result.kicadPcb.includes('(segment ') || result.kicadPcb.includes('(gr_line '),
    'output should contain traces/graphics'
  );

  console.log(`  PASS: ${result.kicadPcb.length} chars, ${result.kicadPcb.split('\n').length} lines`);
}

// --- Test 3: Verify WASM output matches native CLI ---
console.log('--- Test 3: WASM vs native parity ---');
{
  const files = loadDir(join(samplesDir, 'odb-output'));
  const result = await convertOdb(files);

  // Run native CLI for comparison (no output arg = writes to stdout)
  const nativeOutput = execSync(
    `"${nativeBin}" "${join(samplesDir, 'odb-output')}"`,
    { encoding: 'utf-8' }
  );

  assert.equal(result.kicadPcb, nativeOutput, 'WASM output should be byte-identical to native CLI');
  console.log('  PASS: WASM output is byte-identical to native CLI');
}

// --- Test 4: Error handling — empty directory ---
console.log('--- Test 4: Error handling ---');
{
  const result = await convertOdb([]);
  assert.equal(result.success, false, 'empty input should fail');
  assert.ok(result.error, 'error message should be present');
  console.log(`  PASS: Error for empty input: "${result.error}"`);
}

// --- Test 5: Multiple conversions (tests MEMFS cleanup) ---
console.log('--- Test 5: Multiple sequential conversions ---');
{
  const files = loadDir(join(samplesDir, 'odb-output'));

  const r1 = await convertOdb(files);
  const r2 = await convertOdb(files);

  assert.equal(r1.success, true);
  assert.equal(r2.success, true);
  assert.equal(r1.kicadPcb, r2.kicadPcb, 'repeated conversions should produce identical output');
  console.log('  PASS: Two sequential conversions produce identical output');
}

// === Archive extraction tests ===

// Zip a sample directory with fflate (already a dependency), so the test does not
// need the zip CLI. Entries are prefixed with the directory name, as `zip -r` writes them.
function zipDir(name) {
  const tree = {};
  for (const f of loadDir(join(samplesDir, name))) {
    tree[`${name}/${f.path}`] = new Uint8Array(readFileSync(join(samplesDir, name, f.path)));
  }
  return zipSync(tree);
}

// Create test archives (tgz and zip) from sample directories
const tmpDir = mkdtempSync(join(tmpdir(), 'odb2kicad-wasm-test-'));
execSync(`tar czf "${join(tmpDir, 'odb-output.tgz')}" -C "${samplesDir}" odb-output`);
execSync(`tar czf "${join(tmpDir, 'odb-kitchen-sink.tgz')}" -C "${samplesDir}" odb-kitchen-sink`);
writeFileSync(join(tmpDir, 'odb-output.zip'), zipDir('odb-output'));
writeFileSync(join(tmpDir, 'odb-kitchen-sink.zip'), zipDir('odb-kitchen-sink'));

// Get reference output from directory-based conversion
const refSimple = await convertOdb(loadDir(join(samplesDir, 'odb-output')));
const refKitchen = await convertOdb(loadDir(join(samplesDir, 'odb-kitchen-sink')));

// --- Test 6: .tgz archive (simple) ---
console.log('--- Test 6: .tgz archive (odb-output) ---');
{
  const buf = readFileSync(join(tmpDir, 'odb-output.tgz'));
  const result = await convertOdbArchive(buf);

  assert.equal(result.success, true, 'tgz conversion should succeed');
  assert.ok(result.kicadPcb.includes('kicad_pcb'), 'output should contain kicad_pcb');
  assert.equal(result.kicadPcb, refSimple.kicadPcb, 'tgz output should match directory-based output');
  console.log(`  PASS: ${result.kicadPcb.length} chars, identical to directory conversion`);
}

// --- Test 7: .zip archive (simple) ---
console.log('--- Test 7: .zip archive (odb-output) ---');
{
  const buf = readFileSync(join(tmpDir, 'odb-output.zip'));
  const result = await convertOdbArchive(buf);

  assert.equal(result.success, true, 'zip conversion should succeed');
  assert.ok(result.kicadPcb.includes('kicad_pcb'), 'output should contain kicad_pcb');
  assert.equal(result.kicadPcb, refSimple.kicadPcb, 'zip output should match directory-based output');
  console.log(`  PASS: ${result.kicadPcb.length} chars, identical to directory conversion`);
}

// --- Test 8: .tgz archive (kitchen-sink) ---
console.log('--- Test 8: .tgz archive (odb-kitchen-sink) ---');
{
  const buf = readFileSync(join(tmpDir, 'odb-kitchen-sink.tgz'));
  const result = await convertOdbArchive(buf);

  assert.equal(result.success, true, 'tgz kitchen-sink should succeed');
  assert.equal(result.kicadPcb, refKitchen.kicadPcb, 'tgz kitchen-sink should match directory-based output');
  console.log(`  PASS: ${result.kicadPcb.length} chars, identical to directory conversion`);
}

// --- Test 9: .zip archive (kitchen-sink) ---
console.log('--- Test 9: .zip archive (odb-kitchen-sink) ---');
{
  const buf = readFileSync(join(tmpDir, 'odb-kitchen-sink.zip'));
  const result = await convertOdbArchive(buf);

  assert.equal(result.success, true, 'zip kitchen-sink should succeed');
  assert.equal(result.kicadPcb, refKitchen.kicadPcb, 'zip kitchen-sink should match directory-based output');
  console.log(`  PASS: ${result.kicadPcb.length} chars, identical to directory conversion`);
}

// --- Test 10: Invalid archive ---
console.log('--- Test 10: Invalid archive ---');
{
  const buf = new Uint8Array([0xDE, 0xAD, 0xBE, 0xEF]);
  const result = await convertOdbArchive(buf);

  assert.equal(result.success, false, 'invalid archive should fail');
  assert.ok(result.error, 'error message should be present');
  console.log(`  PASS: Error for invalid archive: "${result.error}"`);
}

// --- Test 11: Empty ArrayBuffer ---
console.log('--- Test 11: Empty ArrayBuffer ---');
{
  const result = await convertOdbArchive(new ArrayBuffer(0));

  assert.equal(result.success, false, 'empty buffer should fail');
  assert.ok(result.error, 'error message should be present');
  console.log(`  PASS: Error for empty buffer: "${result.error}"`);
}

// --- Test 12: DNP footprints (odb-dnp: R1 has .no_pop, R2 a 'Config' field 'Rev B; DNP') ---
console.log('--- Test 12: DNP footprints (odb-dnp) ---');
{
  const result = await convertOdb(loadDir(join(samplesDir, 'odb-dnp')));

  assert.equal(result.success, true, 'conversion should succeed');
  const dnp = result.kicadPcb.split('\n').filter((l) => l.includes('(attr smd dnp)')).length;
  assert.equal(dnp, 2, 'both the .no_pop footprint and the Config DNP footprint should be dnp');
  assert.ok(!refSimple.kicadPcb.includes(' dnp)'), 'a board without DNP footprints should have no dnp attr');
  console.log(`  PASS: ${dnp} dnp footprints, none on odb-output`);
}

// --- Test 13: failure reasons: a code and a reason for each kind of bad input ---
console.log('--- Test 13: Failure reasons ---');
{
  const matrix = 'STEP {\n NAME=PCB\n}\nLAYER {\n ROW=1\n NAME=TOP\n TYPE=SIGNAL\n}\n';
  const cases = [
    ['not an array', () => convertOdb('matrix/matrix'), 'bad-input'],
    ['no files', () => convertOdb([]), 'not-odb'],
    ['no matrix', () => convertOdb([{ path: 'gerbers/top.gbr', content: 'G04*' }]), 'not-odb'],
    ['empty matrix', () => convertOdb([{ path: 'matrix/matrix', content: 'STEP {\n NAME=PCB\n}\n' }]), 'bad-matrix'],
    ['no step', () => convertOdb([{ path: 'matrix/matrix', content: matrix }]), 'no-step'],
    ['no layers', () => convertOdb([{ path: 'matrix/matrix', content: matrix }, { path: 'steps/pcb/profile', content: '' }]), 'no-layers'],
    ['bad archive', () => convertOdbArchive(new Uint8Array([0xDE, 0xAD, 0xBE, 0xEF])), 'archive'],
    ['not a buffer', () => convertOdbArchive('x'), 'bad-input'],
  ];
  for (const [name, run, code] of cases) {
    const r = await run();
    assert.equal(r.success, false, `${name} should fail`);
    assert.equal(r.code, code, `${name}: code ${r.code} (${r.error})`);
    assert.ok(r.error && r.error.length > 10, `${name}: a reason`);
    console.log(`  PASS: ${name}: ${r.code}: ${r.error}`);
  }
  // the module still converts after the failures
  const ok = await convertOdb(loadDir(join(samplesDir, 'odb-output')));
  assert.equal(ok.success, true, 'a good board still converts after failures');
}

// --- Test 14: a job with two steps ---
console.log('--- Test 14: Multi-step job ---');
{
  const layerRow = (row, type, name) => `LAYER {\n ROW=${row}\n CONTEXT=BOARD\n TYPE=${type}\n NAME=${name}\n POLARITY=POSITIVE\n}\n`;
  const step = (name, x) => [
    { path: `steps/${name}/stephdr`, content: 'UNITS=MM\n' },
    { path: `steps/${name}/profile`, content: 'UNITS=MM\nS P 0\nOB 0 0 I\nOS 0 20\nOS 40 20\nOS 40 0\nOS 0 0\nOE\nSE\n' },
    { path: `steps/${name}/layers/top/features`, content: `UNITS=MM\n$0 r1000\nP ${x} 5 0 P 0 0\n` },
    { path: `steps/${name}/layers/bot/features`, content: `UNITS=MM\n$0 r1000\nP ${x} 5 0 P 0 0\n` },
  ];
  const files = [
    { path: 'misc/info', content: 'JOB_NAME=two\nUNITS=MM\n' },
    { path: 'matrix/matrix', content: 'STEP {\n COL=2\n NAME=FLEX\n}\nSTEP {\n COL=1\n NAME=PCB\n}\n' + layerRow(1, 'SIGNAL', 'TOP') + layerRow(2, 'SIGNAL', 'BOT') },
    ...step('pcb', 5), ...step('flex', 7),
  ];
  const first = await convertOdb(files);
  assert.equal(first.success, true, first.error);
  assert.deepEqual(first.steps, ['PCB', 'FLEX'], 'steps in COL order');
  assert.equal(first.step, 'PCB', 'the first step by COL is converted by default');
  assert.ok(first.report.some((l) => l.startsWith('info: the job has 2 steps')), 'the report names the steps');
  const flex = await convertOdb(files, { step: 'flex' });
  assert.equal(flex.success, true, flex.error);
  assert.equal(flex.step, 'FLEX');
  assert.notEqual(flex.kicadPcb, first.kicadPcb, 'the other step is another board');
  const none = await convertOdb(files, { step: 'nope' });
  assert.equal(none.success, false);
  assert.equal(none.code, 'no-step');
  const one = await convertOdb(loadDir(join(samplesDir, 'odb-output')));
  assert.equal(one.steps.length, 1, 'a one-step job lists its one step');
  assert.ok(one.report.some((l) => l.startsWith('info: ODB++ version 8.1')), 'the report gives the ODB++ version');
  assert.ok(one.report.some((l) => /^info: matrix row \d+ F\.CU \(SIGNAL\) -> F\.Cu$/.test(l)), 'the report lists the matrix rows');
  assert.ok(/\(generator "odb2kicad\/[\d.]+ odb\+\+:v8\.1"\)/.test(one.kicadPcb), 'the generator names the ODB++ version');
  assert.equal(one.steps[0].toLowerCase(), 'pcb');
  console.log(`  PASS: steps ${first.steps.join(', ')}; default ${first.step}; { step: 'flex' } converts ${flex.step}; unknown step: ${none.code}`);
}

// --- Test 15: a 10-copper-layer job with compressed files, text and drill tools matches the native CLI ---
console.log('--- Test 15: synthetic multilayer job (compressed .z files) vs native ---');
{
  const synth = join(__dirname, '..', '..', 'test', 'synthetic_odb.py');
  execSync(`"${python}" -I "${synth}" "${join(tmpDir, 'ml')}" --variant multilayer`);
  const dir = join(tmpDir, 'ml', 'synthetic-multilayer');
  const files = loadDir(dir);
  const z = files.filter((f) => f.content instanceof Uint8Array).length;
  assert.equal(z, 5, 'the fixture holds compressed files');
  const result = await convertOdb(files);
  assert.equal(result.success, true, result.error);
  const nativeOutput = execSync(`"${nativeBin}" "${dir}"`, { encoding: 'utf-8', maxBuffer: 256 * 1024 * 1024 });
  assert.equal(result.kicadPcb === nativeOutput, true, 'WASM output should be byte-identical to native CLI on the multilayer job');
  assert.ok(/\(footprint "[^"]*" \(layer "B\.Cu"\)/.test(result.kicadPcb), 'bottom components (components.z) are read');
  assert.ok(/\(\d+ "In8\.Cu" signal\)/.test(result.kicadPcb), 'ten copper layers');
  // the same job as a .tgz: the archive path keeps the compressed files as bytes too
  execSync(`tar czf "${join(tmpDir, 'multilayer.tgz')}" -C "${join(tmpDir, 'ml')}" synthetic-multilayer`);
  const fromTgz = await convertOdbArchive(new Uint8Array(readFileSync(join(tmpDir, 'multilayer.tgz'))));
  assert.equal(fromTgz.success, true, fromTgz.error);
  assert.equal(fromTgz.kicadPcb === result.kicadPcb, true, 'the archive converts to the same board');
  console.log(`  PASS: ${files.length} files (${z} compressed), ${result.kicadPcb.length} chars, identical to native and to its .tgz`);
}

// --- Test 16: a panel step (STEP-REPEAT) places its step, the same as the native CLI ---
console.log('--- Test 16: Panel step (STEP-REPEAT) vs native ---');
{
  const layerRow = (row, type, name) => `LAYER {\n ROW=${row}\n CONTEXT=BOARD\n TYPE=${type}\n NAME=${name}\n POLARITY=POSITIVE\n}\n`;
  const files = [
    { path: 'misc/info', content: 'JOB_NAME=panel\nUNITS=MM\n' },
    { path: 'matrix/matrix', content: 'STEP {\n COL=1\n NAME=PCB\n}\nSTEP {\n COL=2\n NAME=PANEL\n}\n' + layerRow(1, 'COMPONENT', 'COMP_+_TOP') + layerRow(2, 'SIGNAL', 'TOP') },
    { path: 'steps/pcb/stephdr', content: 'UNITS=MM\nX_DATUM=3\nY_DATUM=4\n' },
    { path: 'steps/pcb/profile', content: 'UNITS=MM\nS P 0\nOB 0 0 I\nOS 0 20\nOS 40 20\nOS 40 0\nOS 0 0\nOE\nSE\n' },
    { path: 'steps/pcb/layers/top/features', content: 'UNITS=MM\n$0 r1000\nP 10 5 0 P 0 0\nL 10 5 20 5 0 P 0\n' },
    { path: 'steps/pcb/layers/comp_+_top/components', content: 'UNITS=MM\nCMP 0 10 5 0 N R1 pkg\nTOP 0 10 5 0 N 0 0 1\n' },
    { path: 'steps/pcb/netlists/cadnet/netlist', content: 'UNITS=MM\n$0 N1\n0 0.5 10 5 T 1 1 e e s\n' },
    { path: 'steps/panel/stephdr', content: 'UNITS=MM\nSTEP-REPEAT {\n NAME=PCB\n X=100\n Y=50\n DX=40\n DY=30\n NX=2\n NY=2\n ANGLE=90\n MIRROR=NO\n}\n' },
  ];
  const panel = await convertOdb(files, { step: 'panel' });
  assert.equal(panel.success, true, panel.error);
  assert.equal(panel.step, 'PANEL');
  assert.equal((panel.kicadPcb.match(/\(footprint /g) || []).length, 4, 'four copies of R1');
  assert.ok(panel.kicadPcb.includes('(at 101 -43 -90)'), 'the first copy turned 90 deg about the datum');
  assert.ok(panel.kicadPcb.includes('"Board_4-N1"'), 'each copy has its own nets');
  assert.ok(panel.report.some((l) => l.startsWith('info: panel PANEL: step PCB placed 2 x 2')), 'the report says what was placed');
  const dir = mkdtempSync(join(tmpdir(), 'odb2kicad-panel-'));
  for (const f of files) {
    mkdirSync(dirname(join(dir, f.path)), { recursive: true });
    writeFileSync(join(dir, f.path), f.content);
  }
  const nativeOutput = execSync(`"${nativeBin}" --step panel "${dir}"`, { encoding: 'utf-8' });
  assert.equal(panel.kicadPcb === nativeOutput, true, 'WASM output should be byte-identical to native CLI on a panel');
  console.log('  PASS: 2 x 2 copies at 90 deg, nets Board_<n>-, identical to native');
}

// --- Test 17: Mentor-style named attribute keys (",ID=7" among the numbered ones) convert ---
// The 0.4.0 WASM aborted here ("Aborted()"): the reader threw on the key and a build without
// exception support turns any throw into an abort. The native CLI skipped the key.
console.log('--- Test 17: named attribute keys and a remaining throw do not abort ---');
{
  const base = loadDir(join(samplesDir, 'odb-output'));
  const feat = 'steps/pcb/layers/f.cu/features';
  const edit = (fn) => base.map((f) => (f.path === feat ? { path: f.path, content: fn(f.content) } : f));
  const writeJob = (files) => {
    const dir = mkdtempSync(join(tmpdir(), 'odb2kicad-job-'));
    for (const f of files) {
      mkdirSync(dirname(join(dir, f.path)), { recursive: true });
      writeFileSync(join(dir, f.path), f.content);
    }
    return dir;
  };

  const named = edit((c) => c.replace(/;0=0,1\n/, ';0=0,1,ID=7,UID=8\n'));
  assert.ok(named.find((f) => f.path === feat).content.includes(',ID=7'), 'the fixture carries a named key');
  const ok = await convertOdb(named);
  assert.equal(ok.success, true, ok.error);
  const nativeNamed = execSync(`"${nativeBin}" "${writeJob(named)}"`, { encoding: 'utf-8' });
  assert.equal(ok.kicadPcb === nativeNamed, true, 'WASM output should be byte-identical to native CLI');

  // a number too large for a double still throws inside the reader: the WASM reports it like the
  // native CLI does, and the same module keeps working (no reset, no reload)
  const huge = edit((c) => c.replace(/^\$0 \S+/m, '$0 r' + '9'.repeat(400)));
  const bad = await convertOdb(huge);
  assert.equal(bad.success, false);
  assert.equal(bad.code, 'internal', `not a crash: ${bad.code}: ${bad.error}`);
  assert.match(bad.error, /converter failed: stod/);
  const after = await convertOdb(base);
  assert.equal(after.success, true, 'the next conversion works on the same module');
  console.log(`  PASS: named keys read, identical to native; "${bad.error}" reported, module still usable`);
}

// --- Test 18: the raw module (what the browser demo calls) returns errors instead of aborting ---
console.log('--- Test 18: raw module: an error string, not an abort ---');
{
  const initModule = (await importDist('odb2kicad_wasm.mjs')).default;
  const M = await initModule();
  const files = loadDir(join(samplesDir, 'odb-output'));
  const write = (fn) => {
    for (const f of files) {
      const full = '/odb/' + f.path;
      const parts = full.split('/').slice(1, -1);
      for (let i = 1; i <= parts.length; i++) try { M.FS.mkdir('/' + parts.slice(0, i).join('/')); } catch (_) {}
      M.FS.writeFile(full, fn(f));
    }
  };
  write((f) => (f.path.endsWith('f.cu/features') ? f.content.replace(/^\$0 \S+/m, '$0 r' + '9'.repeat(400)) : f.content));
  const raw = M.convertOdb('/odb');
  assert.match(raw, /^ERROR: internal: the converter failed: stod/);
  write((f) => f.content);
  assert.ok(M.convertOdb('/odb').startsWith('(kicad_pcb'), 'the same instance converts the next job');
  console.log(`  PASS: "${raw.slice(0, 60)}", then a clean conversion on the same instance`);
}

// --- Test 19: a made-up rigid-flex job (INCH, ;ID= attributes, inner-face parts) as a .tgz matches native ---
console.log('--- Test 19: made-up rigid-flex job (.tgz) vs native ---');
{
  const rows = [['COMP_+_LEFT', 'COMPONENT'], ['COMP_+_TOP', 'COMPONENT'], ['SMT', 'SOLDER_MASK'], ['TOP', 'SIGNAL'], ['FLEX_1', 'SIGNAL'],
    ['FLEX_2', 'POWER_GROUND'], ['BOTTOM', 'SIGNAL'], ['SMB', 'SOLDER_MASK'], ['COMP_+_BOT', 'COMPONENT'], ['DRL', 'DRILL'], ['DRL_FLEX', 'DRILL'],
    ['ASSEMT', 'DOCUMENT'], ['ASSEMB', 'DOCUMENT']];
  const span = { DRL: ['TOP', 'BOTTOM'], DRL_FLEX: ['FLEX_1', 'FLEX_2'] };
  const matrix = 'STEP {\n COL=1\n NAME=RF\n}\n' + rows.map(([name, type], i) => `LAYER {\n ROW=${i + 1}\n CONTEXT=${type === 'DOCUMENT' ? 'MISC' : 'BOARD'}\n` +
    ` TYPE=${type}\n NAME=${name}\n POLARITY=POSITIVE\n START_NAME=${span[name]?.[0] ?? ''}\n END_NAME=${span[name]?.[1] ?? ''}\n}\n`).join('');
  let uid = 1000;
  const id = (attr = '') => `;${attr}${attr ? ',' : ''}ID=${uid++}`;   // a named key after the numbered ones, or alone
  const features = (syms, body) => `UNITS=INCH\n${syms.map((s, i) => `$${i} ${s}\n`).join('')}@0 .smd\n@1 .drill\n${body.join('\n')}\n`;
  // 40 x 12 two-pin parts at multiples of 30 deg: top and bottom on the rigid ends, left on the flex middle
  const parts = [];
  for (let i = 0; i < 40; i++) {
    for (let j = 0; j < 12; j++) {
      parts.push({ x: 0.2 + 0.14 * i, y: 0.2 + 0.14 * j, rot: 30 * ((i + j) % 12), side: i > 12 && i < 27 ? 'left' : j % 2 ? 'bot' : 'top' });
    }
  }
  const pins = (p) => [-0.03, 0.03].map((d) => {
    const a = (p.rot * Math.PI) / 180, dx = p.side === 'bot' ? -d : d;
    return [(p.x + dx * Math.cos(a)).toFixed(6), (p.y - dx * Math.sin(a)).toFixed(6)];
  });
  const flashes = (bottom) => parts.filter((p) => (p.side === 'bot') === bottom)
    .flatMap((p) => pins(p).map(([x, y]) => `P ${x} ${y} 0 P 0 8 ${p.rot}.0 ${id('0')}`));
  const components = (side) => 'UNITS=INCH\n@0 .comp_mount_type\n' + parts.filter((p) => p.side === side).map((p, k) => {
    const m = side === 'bot' ? 'M' : 'N';
    return `CMP 0 ${p.x.toFixed(6)} ${p.y.toFixed(6)} ${p.rot}.0 ${m} ${side[0].toUpperCase()}${k + 1} CHIP ${id('0=1')}\n` +
      pins(p).map(([x, y], n) => `TOP ${n} ${x} ${y} ${p.rot}.0 ${m} 1 ${n} ${n + 1}\n`).join('');
  }).join('');
  const vias = Array.from({ length: 39 }, (_, i) => `${(0.27 + 0.14 * i).toFixed(4)} 0.13`);
  const viaPads = () => vias.map((v) => `P ${v} 2 P 0 0 ${id()}`);
  const holes = (odd) => vias.filter((_, i) => i % 2 === odd).map((v) => `P ${v} 0 P 1 0 ${id('1=2')}`);
  const traces = (y) => Array.from({ length: 11 }, (_, i) => `L 0.1 ${(y + 0.14 * i).toFixed(4)} 5.8 ${(y + 0.14 * i).toFixed(4)} 1 P 0 ${id()}`);
  const dash = (i) => {
    const x = (i % 500) * 0.01, y = (Math.floor(i / 500) * 0.009).toFixed(3);
    return `L ${x.toFixed(3)} ${y} ${(x + 0.005).toFixed(3)} ${y} 0 P 0 ${id()}`;
  };
  const files = {
    'matrix/matrix': matrix,
    'misc/info': 'JOB_NAME=rigid_flex\nODB_VERSION_MAJOR=8\nODB_VERSION_MINOR=1\nODB_SOURCE=made-up\nUNITS=INCH\n',
    'steps/rf/stephdr': 'UNITS=INCH\nX_DATUM=0\nY_DATUM=0\n',
    'steps/rf/attrlist': 'UNITS=INCH\n.board_thickness=0.05\n',
    // two rigid ends joined by a narrower flex, one corner an arc
    'steps/rf/profile': 'UNITS=INCH\nS P 0\nOB 0 0 I\nOS 0 2\nOS 2 2\nOS 2 1.9\nOS 4 1.9\nOS 4 2\nOS 5.8 2\nOC 6 1.8 5.8 1.8 Y\nOS 6 0\nOS 0 0\nOE\nSE\n',
    'steps/rf/eda/data': 'HDR made-up CAD\nUNITS=INCH\nLYR top bottom\nNET $NONE$;;ID=1\nNET N1;;ID=2\nPKG CHIP 0.06 -0.05 -0.02 0.05 0.02;;ID=3\nRC -0.05 -0.02 0.1 0.04\n' +
      'PIN 1 S -0.03 0 0 E S;;ID=4\nRC -0.045 -0.015 0.03 0.03\nPIN 2 S 0.03 0 0 E S;;ID=5\nRC 0.015 -0.015 0.03 0.03\n',
    'steps/rf/layers/top/features': features(['rect30x24', 'r5', 'r16'], [...flashes(false), ...traces(0.27), ...viaPads()]),
    'steps/rf/layers/flex_1/features': features(['r8', 'r5', 'r16'], [...traces(0.24), ...viaPads()]),
    'steps/rf/layers/flex_2/features': features(['r8', 'r5', 'r16'], [`S P 0 ${id()}`, 'OB 0.05 0.05 I', 'OS 0.05 1.85', 'OS 5.75 1.85', 'OS 5.75 0.05', 'OS 0.05 0.05', 'OE',
      'OB 3 1 H', 'OC 3 1 3.1 1 Y', 'OE', 'SE', ...viaPads()]),
    'steps/rf/layers/bottom/features': features(['rect30x24', 'r5', 'r16'], [...flashes(true), ...traces(0.27), ...viaPads()]),
    'steps/rf/layers/smt/features': features(['rect34x28'], flashes(false)),
    'steps/rf/layers/smb/features': features(['rect34x28'], flashes(true)),
    'steps/rf/layers/drl/features': features(['r8'], holes(0)),
    'steps/rf/layers/drl_flex/features': features(['r6'], holes(1)),
    'steps/rf/layers/comp_+_top/components': components('top'),
    'steps/rf/layers/comp_+_bot/components': components('bot'),
    'steps/rf/layers/comp_+_left/components': components('left'),
    // one drawing over the 100000-feature limit (left out), one under it (drawn on a User layer)
    'steps/rf/layers/assemt/features': features(['r2'], Array.from({ length: 100001 }, (_, i) => dash(i))),
    'steps/rf/layers/assemb/features': features(['r4'], [`L 0.1 0.1 5.9 0.1 0 P 0 ${id()}`, `A 1 1 1.2 1 1.1 1 0 P 0 Y ${id()}`]),
  };
  const dir = join(tmpDir, 'rf', 'rigid_flex');
  for (const [k, v] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, k)), { recursive: true });
    writeFileSync(join(dir, k), v);
  }
  const nativeOutput = execSync(`"${nativeBin}" "${dir}"`,
    { encoding: 'utf-8', maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
  execSync(`tar czf "${join(tmpDir, 'rigid_flex.tgz')}" -C "${join(tmpDir, 'rf')}" rigid_flex`);
  const result = await convertOdbArchive(readFileSync(join(tmpDir, 'rigid_flex.tgz')));
  assert.equal(result.success, true, result.error);
  assert.equal(result.kicadPcb === nativeOutput, true, 'WASM output should be byte-identical to native CLI');
  assert.ok(result.report.some((l) => l.includes('ASSEMT')), 'the report names the document layer left out');
  assert.ok(result.kicadPcb.includes('"ASSEMB"'), 'the smaller document layer is drawn');
  assert.ok(result.kicadPcb.includes('(thickness 1.27)'), 'the board thickness is read');
  assert.ok(result.kicadPcb.includes('"In2.Cu"') && result.kicadPcb.includes('(via blind'), 'four copper layers, blind vias on the flex pair');
  for (const side of ['top', 'left', 'bot']) {
    const got = result.kicadPcb.match(new RegExp(`"Reference" "${side[0].toUpperCase()}\\d+"`, 'g'))?.length;
    assert.equal(got, parts.filter((p) => p.side === side).length, `every comp_+_${side} part is placed`);
  }
  console.log(`  PASS: ${parts.length} parts, ${result.kicadPcb.length} chars, identical to native, ${result.report.length} report lines`);
}

console.log('\nAll tests PASSED');
