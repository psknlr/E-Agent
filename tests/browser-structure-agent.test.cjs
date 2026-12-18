// structure_view: the tool that shows a PDB entry in 3D and measures it in the
// browser. The loader is driven with a fake fetch serving the committed
// excerpts, under pins built from the real web/structure-pins.json with the
// excerpts' own digests, so every integrity state can be reached without the
// network. Reaction geometry is compared with E-Agent's Python reader, run
// here, and every number the tool returns must pass, or fail, the same numeric
// guard a model's answer passes through.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
if (!globalThis.crypto) globalThis.crypto = crypto.webcrypto;
require('../web/structure.js');
const T = require('../web/structure-agent.js');
const Reference = require('../web/reference-tools.js');

const project = path.join(__dirname, '..');
const FIXTURES = path.join(project, 'tests/fixtures/kred');
const CACHE = path.join(project, '.cache/kred_coordinates');
const EXCERPTS = ['1IPF', '1ZK4', '2AE2', '6ZZO', '6ZZP'];
const PINS = JSON.parse(fs.readFileSync(path.join(project, 'web/structure-pins.json'), 'utf8'));
const bundle = JSON.parse(fs.readFileSync(path.join(project, 'web/reference-data.json'), 'utf8'));
const excerpt = (id) => fs.readFileSync(path.join(FIXTURES, `${id}_excerpt.cif`));
const sha256 = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');

// The real pins, with each excerpt standing in for its full file.
function pinsFor(ids, changes = {}) {
  const entries = {};
  for (const id of ids) entries[id] = { ...PINS.entries[id], sha256: sha256(excerpt(id)), bytes: excerpt(id).length, ...(changes[id] || {}) };
  return { schema_version: 1, hosts: PINS.hosts, entries };
}
function fakeFetch(files, log = []) {
  return async (url, options) => {
    log.push({ url, options });
    const id = /\/download\/(\w{4})\.cif$/.exec(url)[1];
    if (typeof files[id] === 'number') return new Response('no', { status: files[id] });
    if (files[id] instanceof Error) throw files[id];
    if (!files[id]) return new Response('not found', { status: 404 });
    return new Response(files[id], { status: 200 });
  };
}
const loaderFor = (ids, options = {}) => {
  const log = [];
  const files = Object.fromEntries(ids.map((id) => [id, excerpt(id)]));
  const loader = T.createLoader({ pins: pinsFor(ids), fetch: fakeFetch({ ...files, ...(options.files || {}) }, log), ...options.loader });
  return { loader, log };
};
const fileLike = (name, bytes) => ({ name, size: bytes.length, arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) });
const rejects = async (promise, kind) => {
  await assert.rejects(promise, (error) => { assert.equal(error.kind, kind, error.message); return true; });
};

// A synthetic mmCIF entry: `chains` chains of three alanines, and ligands given
// atom by atom ([name, element, altloc, x, y, z]).
function syntheticCif({ chains = 1, ligands = [], names = {}, title = 'Synthetic complex' } = {}) {
  const ids = Array.from({ length: chains }, (_, i) => (i < 26 ? String.fromCharCode(65 + i) : `C${i}`));
  const lines = ['data_9XYZ', '_entry.id 9XYZ', `_struct.title '${title}'`];
  if (Object.keys(names).length) {
    lines.push('loop_', '_chem_comp.id', '_chem_comp.name');
    for (const [comp, name] of Object.entries(names)) lines.push(`${comp} '${name}'`);
  }
  lines.push('loop_', ...['group_PDB', 'id', 'type_symbol', 'label_atom_id', 'label_alt_id', 'label_comp_id', 'label_asym_id', 'label_seq_id',
    'Cartn_x', 'Cartn_y', 'Cartn_z', 'occupancy', 'B_iso_or_equiv', 'auth_seq_id', 'auth_asym_id', 'pdbx_PDB_model_num'].map((field) => `_atom_site.${field}`));
  let serial = 1;
  ids.forEach((chain, c) => {
    for (let r = 1; r <= 3; r += 1) {
      for (const [name, element, dx, dy] of [['N', 'N', -1.2, 0.5], ['CA', 'C', 0, 0], ['C', 'C', 1.2, 0.5], ['O', 'O', 1.3, 1.7], ['CB', 'C', 0, -1.5]]) {
        lines.push(`ATOM ${serial++} ${element} ${name} . ALA ${chain} ${r} ${(c * 20 + r * 3.8 + dx).toFixed(3)} ${dy.toFixed(3)} ${(c * 0.5).toFixed(3)} 1.00 20.00 ${r} ${chain} 1`);
      }
    }
  });
  for (const ligand of ligands) {
    for (const [name, element, altloc, x, y, z] of ligand.atoms) {
      lines.push(`HETATM ${serial++} ${element} ${name} ${altloc || '.'} ${ligand.comp} ${ligand.chain} . ${x.toFixed(3)} ${y.toFixed(3)} ${z.toFixed(3)} ${altloc ? '0.50' : '1.00'} 20.00 ${ligand.seq} ${ligand.chain} 1`);
    }
  }
  return Buffer.from(lines.join('\n') + '\n');
}
const ring = (count, [x, y, z], altloc = '') => Array.from({ length: count }, (_, a) => [`C${a + 1}`, 'C', altloc, x + Math.cos(a) * 1.4, y + Math.sin(a) * 1.4, z]);

let nativeCache = null;
function native() {
  if (nativeCache) return nativeCache;
  const request = { files: EXCERPTS.map((id) => [id, path.join(FIXTURES, `${id}_excerpt.cif`)]) };
  nativeCache = JSON.parse(execFileSync(process.env.PYTHON || 'python3', ['-I', path.join(project, 'tests/fixtures/structure_native.py')], {
    input: JSON.stringify(request), encoding: 'utf8', maxBuffer: 1 << 28, env: { ...process.env, PYTHONPATH: path.join(project, 'src') },
  }));
  return nativeCache;
}

test('the tool script loads as a classic script after the structure reader, and as a module', () => {
  const context = vm.createContext({});
  vm.runInContext(fs.readFileSync(path.join(project, 'web/structure.js'), 'utf8'), context);
  vm.runInContext(fs.readFileSync(path.join(project, 'web/structure-agent.js'), 'utf8'), context);
  assert.equal(typeof context.EAgentStructureTools.createLoader, 'function');
  assert.equal(context.EAgentStructureTools.TOOL, 'structure_view');
  assert.equal(T.ARTIFACT, 'browser_structure');
});

test('a pinned file that hashes to its pin is verified, downloaded anonymously once, and reused', async () => {
  const { loader, log } = loaderFor(['6ZZO']);
  const record = await loader.load(' 6zzo ');
  assert.equal(record.id, '6ZZO');
  assert.equal(record.source.integrity, 'verified');
  assert.equal(record.source.sha256, sha256(excerpt('6ZZO')));
  assert.equal(record.pin.binding.review_status, 'rule_derived_unreviewed');
  assert.equal(log.length, 1);
  assert.equal(log[0].url, 'https://files.rcsb.org/download/6ZZO.cif');
  assert.equal(log[0].options.credentials, 'omit');
  assert.equal(log[0].options.referrerPolicy, 'no-referrer');
  assert.equal(log[0].options.redirect, 'error');
  assert.equal(await loader.load('6ZZO'), record);
  assert.equal(loader.cached('6ZZO'), record);
  assert.equal(log.length, 1, 'a structure already loaded is not fetched again');
});

test('loads of one entry at the same time share one request', async () => {
  const { loader, log } = loaderFor(['6ZZP']);
  const [a, b] = await Promise.all([loader.load('6ZZP'), loader.load('6zzp')]);
  assert.equal(a, b);
  assert.equal(log.length, 1);
});

test('nothing is downloaded until the list of pins has settled', async () => {
  let settle;
  const pins = new Promise((resolve) => { settle = resolve; });
  const log = [];
  const loader = T.createLoader({ pins, fetch: fakeFetch({ '6ZZO': excerpt('6ZZO') }, log) });
  const loading = loader.load('6ZZO');
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(log.length, 0, 'a file is never called unaudited only because the pins were still loading');
  settle(pinsFor(['6ZZO']));
  assert.equal((await loading).source.integrity, 'verified');
  assert.equal(log.length, 1);
});

test('each integrity state is reported, and only a verified pinned file gets its reaction site', async () => {
  const differs = T.createLoader({ pins: pinsFor(['6ZZO'], { '6ZZO': { sha256: 'f'.repeat(64) } }), fetch: fakeFetch({ '6ZZO': excerpt('6ZZO') }) });
  const revised = await differs.load('6ZZO');
  assert.equal(revised.source.integrity, 'differs_from_pin');
  const { value, view } = T.summarize(revised);
  assert.equal(value.source.integrity, 'differs_from_pin');
  assert.match(value.source.integrity_note, /not the pinned file/);
  assert.match(value.reaction_site.not_measured, /derived from the pinned file, and this file differs from it/);
  assert.equal(value.conformer, null, 'the workbook conformer is not applied to another file');
  assert.deepEqual(view.roles, {});
  assert.deepEqual(view.measurements, []);

  const unpinned = await T.createLoader({ pins: pinsFor(['6ZZP']), fetch: fakeFetch({ '6ZZO': excerpt('6ZZO') }) }).load('6ZZO');
  assert.equal(unpinned.source.integrity, 'unpinned');
  assert.equal(unpinned.pin, null);
  assert.equal(T.summarize(unpinned).value.reaction_site, undefined);

  const offline = T.createLoader({ pins: Promise.reject(new Error('offline')), fetch: fakeFetch({ '6ZZO': excerpt('6ZZO') }) });
  const unchecked = await offline.load('6ZZO');
  assert.equal(unchecked.source.integrity, 'unchecked');
  assert.match(offline.pinProblem, /did not load \(offline\)/);
  assert.match(T.summarize(unchecked).value.source.integrity_note, /^Not checked against E-Agent's pins: The list of pinned files did not load/);

  for (const pins of [{ schema_version: 2, entries: {} }, { schema_version: 1, entries: [] }, 'pins']) {
    const malformed = T.createLoader({ pins, fetch: fakeFetch({ '6ZZO': excerpt('6ZZO') }) });
    assert.equal((await malformed.load('6ZZO')).source.integrity, 'unchecked');
    assert.match(malformed.pinProblem, /malformed/);
  }
});

test('with downloads turned off an agent cannot fetch, and a person\'s own request still can', async () => {
  let allowed = false;
  const { loader, log } = loaderFor(['6ZZO'], { loader: { allowDownloads: () => allowed } });
  await rejects(loader.load('6ZZO'), 'downloads_off');
  assert.equal(log.length, 0);
  const record = await loader.load('6ZZO', { consent: true });
  assert.equal(record.source.integrity, 'verified');
  assert.equal(log.length, 1);
  // Once loaded, the structure is shown again without a request.
  assert.equal(await loader.load('6ZZO'), record);
  allowed = true;
});

test('failed downloads are refused with a kind the page can act on', async () => {
  const { loader } = loaderFor([], { files: { '1ABC': 500, '2ABC': new TypeError('Failed to fetch'), '3ABC': Buffer.from([0xff, 0xfe, 0x41]) } });
  await rejects(loader.load('9ZZZ'), 'not_found');
  await rejects(loader.load('1ABC'), 'http');
  await rejects(loader.load('2ABC'), 'network');
  await rejects(loader.load('3ABC'), 'unreadable');
  await rejects(loader.load('12'), 'argument');
  await rejects(loader.load('ABCD'), 'argument');
  const small = T.createLoader({ pins: pinsFor(['6ZZO']), fetch: fakeFetch({ '6ZZO': excerpt('6ZZO') }), maxBytes: 1000 });
  await rejects(small.load('6ZZO'), 'too_large');
  // A refused load is not remembered: the next request tries again.
  const { loader: retry, log } = loaderFor(['6ZZO'], { files: { '6ZZO': 503 } });
  await rejects(retry.load('6ZZO'), 'http');
  await rejects(retry.load('6ZZO'), 'http');
  assert.equal(log.length, 2);
});

test('a download that stalls is stopped and refused as a network failure; only the person\'s cancel is a cancel', async () => {
  const abortError = () => new DOMException('This operation was aborted', 'AbortError');
  // No answer at all, and an answer whose body stops arriving; both honour the abort as a browser's fetch does.
  const silent = async (url, options) => new Promise((_, reject) => options.signal.addEventListener('abort', () => reject(abortError())));
  const stalled = async (url, options) => new Response(new ReadableStream({
    start(stream) {
      stream.enqueue(new TextEncoder().encode('data_6ZZO\n'));
      options.signal.addEventListener('abort', () => stream.error(abortError()));
    },
  }), { status: 200 });
  for (const [fetch, message] of [[silent, /files\.rcsb\.org did not answer within 30 ms for 6ZZO/], [stalled, /The download of 6ZZO from files\.rcsb\.org stalled: nothing arrived for 30 ms/]]) {
    const loader = T.createLoader({ pins: pinsFor(['6ZZO']), fetch, timeoutMs: 30 });
    await assert.rejects(loader.load('6ZZO'), (error) => {
      assert.equal(error.kind, 'network', error.message);
      assert.match(error.message, message);
      return true;
    });
  }
  const controller = new AbortController();
  const loading = T.createLoader({ pins: pinsFor(['6ZZO']), fetch: stalled, timeoutMs: 60000 }).load('6ZZO', { signal: controller.signal });
  setTimeout(() => controller.abort(), 20);
  await rejects(loading, 'cancelled');
  // Through the tool, the refusal carries its kind, so the page can offer the download again.
  const tools = T.compose({ tools: Reference.create(bundle), loader: T.createLoader({ pins: pinsFor(['6ZZO']), fetch: stalled, timeoutMs: 30 }) });
  const result = await tools.execute({ interface: 'structure_view', arguments: { pdb_id: '6ZZO' } });
  assert.equal(result.ok, false);
  assert.equal(result.refusal_kind, 'network');
});

test('a file from this device is verified only if it hashes to the pin of the entry it names', async () => {
  const { loader } = loaderFor(['6ZZO', '1ZK4']);
  await loader.ready;
  const same = await loader.fromFile(fileLike('6ZZO.cif', excerpt('6ZZO')));
  assert.equal(same.source.kind, 'file');
  assert.equal(same.source.integrity, 'verified');
  assert.match(same.key, /^file:[0-9a-f]{16}$/);
  assert.match(T.summarize(same).value.source.integrity_note, /hashes to the SHA-256 pinned/);
  assert.equal(typeof T.summarize(same).value.reaction_site.donor_to_carbonyl_carbon_angstrom, 'number');

  const edited = await loader.fromFile(fileLike('mine.cif', Buffer.concat([excerpt('1ZK4'), Buffer.from('# edited on this device\n')])));
  assert.equal(edited.id, '1ZK4', 'the entry is the one the file names, not its file name');
  assert.equal(edited.source.integrity, 'local_file');
  const { value } = T.summarize(edited);
  assert.match(value.source.integrity_note, /names 1ZK4, an entry E-Agent audited, but its SHA-256 differs from the pinned file/);
  assert.match(value.reaction_site.not_measured, /this file differs from it/);
  assert.equal(value.conformer, null);

  const { loader: other } = loaderFor(['6ZZO']);
  const unaudited = await other.fromFile(fileLike('1zk4.cif', excerpt('1ZK4')));
  assert.equal(unaudited.source.integrity, 'local_file');
  assert.match(T.summarize(unaudited).value.source.integrity_note, /E-Agent has no pin for 1ZK4/);
  await rejects(T.createLoader({ maxBytes: 8 }).fromFile(fileLike('big.cif', Buffer.alloc(64))), 'too_large');
  await rejects(other.fromFile(fileLike('bad.cif', Buffer.from([0xc3, 0x28]))), 'unreadable');
  await rejects(other.fromFile(fileLike('empty.cif', Buffer.from('data_x\n#\n'))), 'unreadable');
});

test('the reaction site of every audited excerpt is the geometry E-Agent\'s Python reader measures', async () => {
  const expected = native().files;
  const { loader } = loaderFor(EXCERPTS);
  let compared = 0;
  for (const id of EXCERPTS) {
    const record = await loader.load(id);
    const binding = record.pin.binding;
    const reaction = expected[id].reaction;
    if (!reaction.length) {
      // An incomplete binding is reported, not measured.
      const site = T.summarize(record).value.reaction_site;
      assert.ok(site.not_measured, id);
      assert.equal(site.donor_to_carbonyl_carbon_angstrom, undefined, id);
      if (binding.failures.length) assert.equal(site.not_measured, binding.failures.join('; '), id);
      continue;
    }
    for (const [k, native] of reaction.entries()) {
      // The first conformer the workbook names is the default; each one can be asked for.
      const args = k === 0 ? {} : { conformer: native.conformer };
      const { value, view } = T.summarize(record, args);
      const site = value.reaction_site;
      assert.equal(value.conformer, native.conformer, id);
      assert.equal(site.hydride_donor, native.donor, id);
      assert.equal(site.carbonyl_carbon, native.carbon, id);
      assert.equal(site.carbonyl_oxygen, native.oxygen, id);
      assert.equal(site.donor_to_carbonyl_carbon_angstrom, Number(native.distance.toFixed(3)), id);
      assert.equal(site.approach_angle_degrees, Number(native.angle.toFixed(2)), id);
      assert.match(site.binding_status, /not reviewed by a person \(review_status rule_derived_unreviewed\)/);
      assert.match(site.distance_meaning, /not the path of the hydride/);
      assert.match(site.angle_meaning, /an expectation and not a cutoff/);
      assert.equal(view.measurements.length, 2);
      assert.deepEqual(view.centerAtoms, view.measurements[0]);
      compared += 1;
    }
  }
  assert.ok(compared >= 4, `compared ${compared} reaction sites`);
});

test('a residue with alternate locations is not measured until a conformer is named', async () => {
  const unpinned = await T.createLoader({ pins: pinsFor([]), fetch: fakeFetch({ '6ZZO': excerpt('6ZZO') }) }).load('6ZZO');
  const { value } = T.summarize(unpinned, { measure: 'B/NAD301/C4N-B/AAE302/C5', focus: 'B/AAE302' });
  assert.equal(value.conformer, null);
  assert.match(value.measurements[0].refusal, /alternate locations/);
  assert.equal(value.measurements[0].distance_angstrom, undefined);
  assert.ok(value.focus.pocket.length > 0);
  for (const entry of value.focus.pocket) {
    assert.equal(entry.closest_angstrom, null, `${entry.residue} is withheld: the focus itself is disordered`);
    assert.match(entry.withheld, /no conformer chosen/);
  }
  const named = T.summarize(unpinned, { measure: 'B/NAD301/C4N-B/AAE302/C5', conformer: 'B' }).value;
  assert.equal(named.conformer, 'B');
  assert.equal(named.conformer_source, 'requested');
  assert.equal(typeof named.measurements[0].distance_angstrom, 'number');
  assert.throws(() => T.summarize(unpinned, { conformer: 'C' }), /Conformer C is not in 6ZZO; its alternate locations are A, B/);
  assert.throws(() => T.summarize(unpinned, { focus: 'B/XYZ999' }), /no residue B\/XYZ999/);
  assert.throws(() => T.summarize(unpinned, { focus: 'not a residue' }), /not a residue label/);
});

test('one measurement stays in one conformer, whatever alternate location a label names', async () => {
  const { loader } = loaderFor(['6ZZP']);
  const record = await loader.load('6ZZP');
  const inA = T.summarize(record, { conformer: 'A', measure: 'A/NAD301/C4N-A/QT8302/CAE' }).value.measurements[0];
  assert.equal(typeof inA.distance_angstrom, 'number');
  // Naming the result's own conformer is the same measurement.
  const suffixed = T.summarize(record, { conformer: 'A', measure: 'A/NAD301/C4N-A/QT8302/CAE.A' }).value.measurements[0];
  assert.equal(suffixed.distance_angstrom, inA.distance_angstrom);
  // Naming the other one is refused, not measured in it under conformer A's name.
  const { value, view } = T.summarize(record, { conformer: 'A', measure: 'A/NAD301/C4N-A/QT8302/CAE.B; A/QT8302/CAE.A-A/QT8302/CAE.B' });
  for (const entry of value.measurements) {
    assert.match(entry.refusal, /is in alternate location B, but this result is for conformer A; one measurement is never made across conformers/);
    assert.equal(entry.distance_angstrom, undefined);
  }
  assert.equal(view.measurements.length, value.reaction_site.donor_to_carbonyl_carbon_angstrom === undefined ? 0 : 2, 'a refused measurement is not drawn');

  // With no conformer chosen, a suffix does not make a disordered residue measurable.
  const unpinned = await T.createLoader({ pins: pinsFor([]), fetch: fakeFetch({ '6ZZO': excerpt('6ZZO') }) }).load('6ZZO');
  for (const measure of ['B/AAE302/C5.A-B/AAE302/O8.B', 'B/NAD301/C4N-B/AAE302/C5.A', 'B/NAD301/C4N.A-B/AAE302/C5.A-B/AAE302/O8.A']) {
    const none = T.summarize(unpinned, { measure }).value;
    assert.equal(none.conformer, null);
    assert.match(none.measurements[0].refusal, /B\/AAE302 has alternate locations \(A, B\); choose a conformer before measuring it/, measure);
  }
});

test('a focus asked for away from the reaction site is where the view centres', async () => {
  const { loader } = loaderFor(['6ZZO']);
  const record = await loader.load('6ZZO');
  const site = T.summarize(record);
  assert.equal(site.value.focus.chosen_as, 'the substrate named by the committed binding');
  assert.deepEqual(site.view.centerAtoms, site.view.measurements[0], 'the reaction centre, when the view is on the substrate');
  const elsewhere = T.summarize(record, { focus: 'B/ILE101' });
  assert.equal(elsewhere.value.focus.residue, 'B/ILE101');
  assert.equal(elsewhere.value.focus.chosen_as, 'requested');
  assert.deepEqual(elsewhere.view.focus, [record.structure.residues.find((r) => r.chain === 'B' && r.resseq === 101).index]);
  assert.deepEqual(elsewhere.view.centerAtoms, [], 'centred on the residue asked for, not 12 Å away on the reaction centre');
  // The reaction site is still measured and drawn: it is part of the result.
  assert.equal(elsewhere.value.reaction_site.donor_to_carbonyl_carbon_angstrom, site.value.reaction_site.donor_to_carbonyl_carbon_angstrom);
  assert.equal(elsewhere.view.measurements.length, 2);
  // Asking for the substrate by name is the reaction-site view.
  assert.deepEqual(T.summarize(record, { focus: 'B/AAE302' }).view.centerAtoms, site.view.centerAtoms);
});

test('a ligand modelled in two alternate locations is counted once, and the largest ligand is the one with most heavy atoms', async () => {
  const { loader } = loaderFor(['6ZZO']);
  const record = await loader.load('6ZZO');
  const S = globalThis.EAgentStructure;
  const residue = record.structure.residues.find((r) => S.residueLabel(r) === 'B/AAE302');
  const heavy = residue.atoms.map((a) => record.structure.atoms[a]).filter((atom) => S.isHeavy(atom.element));
  const names = new Set(heavy.map((atom) => atom.name));
  assert.ok(heavy.length > names.size, 'the excerpt models some AAE302 atoms twice');
  const listed = T.summarize(record).value.ligands.find((entry) => entry.residue === 'B/AAE302');
  assert.equal(listed.heavy_atoms, names.size);
  assert.deepEqual(listed.alternate_locations, ['A', 'B']);

  // Five atoms modelled twice (ten records) is a smaller ligand than seven atoms modelled once.
  const file = syntheticCif({ ligands: [
    { comp: 'TWO', chain: 'A', seq: 401, atoms: [...ring(5, [0, 20, 0], 'A'), ...ring(5, [0.3, 20, 0], 'B')] },
    { comp: 'ONE', chain: 'A', seq: 402, atoms: ring(7, [0, -20, 0]) },
  ] });
  const synthetic = await T.createLoader({ pins: pinsFor([]), fetch: fakeFetch({ '9XYZ': file }) }).load('9XYZ');
  const { value } = T.summarize(synthetic);
  assert.equal(value.focus.residue, 'A/ONE402');
  assert.equal(value.focus.chosen_as, 'the largest ligand');
  assert.deepEqual(value.ligands.map((entry) => [entry.residue, entry.heavy_atoms]), [['A/ONE402', 7], ['A/TWO401', 5]]);
});

test('a result fits the agent loop with its citation, however many chains the entry has', async () => {
  const file = syntheticCif({ chains: 130, title: 'A very long title '.repeat(60) });
  const loader = T.createLoader({ pins: pinsFor([]), fetch: fakeFetch({ '9XYZ': file }) });
  const tools = T.compose({ tools: Reference.create(bundle), loader });
  const result = await tools.execute({ interface: 'structure_view', arguments: { pdb_id: '9XYZ' } });
  assert.equal(result.ok, true, result.refusal);
  assert.ok(Buffer.byteLength(JSON.stringify(result.value)) < 8000);
  assert.match(result.value.cite.row, /^structure-9XYZ-/);
  const { model, entry } = result.value;
  assert.equal(model.polymer_chains, 130);
  assert.equal(model.chains.length, T.LIMITS.chains);
  assert.equal(model.chains_not_listed, 130 - T.LIMITS.chains);
  assert.equal(entry.title.length, 300);
  assert.ok(entry.title.endsWith('…'), 'a clipped title says it is clipped');
});

test('a result too large for the agent loop is shortened, least useful lists first, counted, and said to be', () => {
  const value = {
    pdb_id: '9XYZ',
    model: { polymer_chains: 30, chains: Array.from({ length: 24 }, (_, k) => ({ chain: `C${k}`, residues_observed: 300 })), chains_not_listed: 6 },
    ligands: Array.from({ length: 16 }, (_, k) => ({ residue: `A/L${k}`, name: `${'n'.repeat(119)}…`, heavy_atoms: 6 })),
    ligands_not_listed: 44,
    focus: { residue: 'A/L0', pocket: Array.from({ length: 16 }, (_, k) => ({ residue: `A/ALA${k}`, closest_angstrom: 3.5 + k / 10 })), pocket_not_listed: 9 },
    measurements: [{ atoms: ['A/L0/C1', 'A/L1/C1'], distance_angstrom: 3.123 }],
    notes: Array.from({ length: 12 }, (_, k) => `${k} ${'x'.repeat(318)}`),
  };
  const before = Buffer.byteLength(JSON.stringify(value));
  assert.ok(before > T.RESULT_BUDGET, `the test value is ${before} bytes`);
  const fitted = T.fitResult(JSON.parse(JSON.stringify(value)));
  assert.ok(Buffer.byteLength(JSON.stringify(fitted)) <= T.RESULT_BUDGET);
  assert.equal(fitted.ligands.length + fitted.ligands_not_listed, 60);
  assert.equal(fitted.focus.pocket.length + fitted.focus.pocket_not_listed, 25);
  assert.equal(fitted.model.chains.length + fitted.model.chains_not_listed, 30);
  assert.equal(fitted.ligands.length, 8, 'the first cut halves the ligand list');
  assert.match(fitted.shortened, /^To fit the agent loop, fewer ligands/);
  assert.deepEqual(fitted.measurements, value.measurements, 'measurements asked for are never dropped');
  // A result that fits is returned as it is, and one that cannot be made to fit is refused.
  const small = { pdb_id: '6ZZO', ligands: [] };
  assert.equal(T.fitResult(small), small);
  assert.equal(small.shortened, undefined);
  assert.throws(() => T.fitResult({ measurements: [{ refusal: 'x'.repeat(9000) }] }), (error) => error.kind === 'too_large');
});

test('measurement labels split on hyphens only after an atom name, so negative residue numbers survive', () => {
  assert.deepEqual(T.splitMeasures('B/NAD301/C4N-B/AAE302/C5; B/NAD301/C4N-B/AAE302/C5-B/AAE302/O8'),
    [['B/NAD301/C4N', 'B/AAE302/C5'], ['B/NAD301/C4N', 'B/AAE302/C5', 'B/AAE302/O8']]);
  assert.deepEqual(T.splitMeasures('A/MET-1/CA-A/GLY2/N'), [['A/MET-1/CA', 'A/GLY2/N']]);
  assert.deepEqual(T.splitMeasures('B/NAD301/C4N - B/AAE302/C5.A'), [['B/NAD301/C4N', 'B/AAE302/C5.A']]);
  assert.deepEqual(T.splitMeasures('A/NAD301/C4N,A/QT8302/CAE'), [['A/NAD301/C4N', 'A/QT8302/CAE']]);
});

test('measurements are made, refused or capped as asked, and every number is rounded as reported', async () => {
  const { loader } = loaderFor(['6ZZO']);
  const record = await loader.load('6ZZO');
  const measure = [
    'B/NAD301/C4N-B/AAE302/C5', 'B/NAD301/C4N-B/AAE302/C5-B/AAE302/O8', 'B/NAD301/C4N-B/AAE302/C5-B/AAE302/O8-B/AAE302/C4',
    'B/NAD301/C4N-B/XYZ1/C1', 'B/NAD301/C4N', 'B/NAD301/C4N-B/NAD301/C4N', 'B/NAD301/C4N-B/AAE302/C5', 'B/NAD301/C4N-B/AAE302/O8',
  ].join('; ');
  const { value, view } = T.summarize(record, { measure });
  assert.equal(value.measurements.length, T.LIMITS.measurements);
  assert.match(value.notes[0], /Only the first 6 measurements were made/);
  const [distance, angle, dihedral, missing, single] = value.measurements;
  assert.equal(distance.distance_angstrom, value.reaction_site.donor_to_carbonyl_carbon_angstrom);
  assert.equal(angle.angle_degrees, value.reaction_site.approach_angle_degrees);
  assert.ok(Number.isFinite(dihedral.dihedral_degrees) && Math.abs(dihedral.dihedral_degrees) <= 180);
  for (const [number, places] of [[distance.distance_angstrom, 3], [angle.angle_degrees, 2], [dihedral.dihedral_degrees, 2]]) {
    assert.equal(number, Number(number.toFixed(places)));
  }
  // Every distance is reported to the same precision, so one atom pair never carries two numbers.
  for (const entry of value.focus.pocket) assert.equal(entry.closest_angstrom, Number(entry.closest_angstrom.toFixed(3)));
  assert.match(missing.refusal, /B\/XYZ1/);
  assert.ok(single.refusal);
  // The view draws what was measured, and only that: the reaction site plus the measurements that succeeded.
  assert.equal(view.measurements.length, 2 + value.measurements.filter((m) => !m.refusal).length);
});

test('the local router opens a structure only when asked to see one by its ID', () => {
  const pins = PINS.entries;
  assert.deepEqual(T.planStructures('Show 6ZZO in 3D', pins).calls.map((call) => call.arguments), [{ pdb_id: '6ZZO' }]);
  assert.deepEqual(T.planStructures('Visualize 6ZZP conformer B and measure A/NAD301/C4N-A/QT8302/CAE', pins).calls[0].arguments,
    { pdb_id: '6ZZP', measure: 'A/NAD301/C4N-A/QT8302/CAE', conformer: 'B' });
  assert.deepEqual(T.planStructures('Show the pocket around B/AAE302 in 6ZZO', pins).calls[0].arguments, { pdb_id: '6ZZO', focus: 'B/AAE302' });
  assert.deepEqual(T.planStructures('Show 6ZZO in 3D at 10:30', pins).calls[0].arguments, { pdb_id: '6ZZO' }, 'a time is not a residue');
  const none = T.planStructures('show the structure of 2026', pins);
  assert.deepEqual(none.calls, [], 'an all-digit token is a number unless it is an audited entry');
  assert.match(none.notes[0], /name its four-character PDB ID/);
  assert.deepEqual(T.planStructures('What is 6ZZO?', pins), { calls: [], notes: [] }, 'naming an entry is not asking to see it');
  const many = T.planStructures('Show 6ZZO, 6ZZP and 1IPF in 3D', pins);
  assert.deepEqual(many.calls.map((call) => call.arguments.pdb_id), ['6ZZO', '6ZZP']);
  assert.match(many.notes[0], /Only the first 2 structures/);
});

test('the composed tools offer structure_view, register what it returns, and the guard checks numbers cited from it', async () => {
  const { loader } = loaderFor(['6ZZO']);
  const tools = T.compose({ tools: Reference.create(bundle), loader });
  assert.ok(tools.toolNames().includes('structure_view'));
  assert.ok(tools.schemas().some((schema) => schema.name === 'structure_view' && schema.parameters.pdb_id));
  assert.ok(tools.systemPrompt.startsWith(bundle.system_prompt));
  assert.ok(tools.systemPrompt.includes('STRUCTURE VIEW'));
  assert.ok(tools.systemPrompt.includes('never call an angle good or bad'));
  assert.throws(() => T.compose({ tools, loader }), /would shadow an existing tool/);

  const result = await tools.execute({ interface: 'structure_view', arguments: { pdb_id: '6ZZO', measure: 'B/TYR161/OH-B/AAE302/O8' }, rationale: 'show it' });
  assert.equal(result.ok, true, result.refusal);
  assert.equal(result.executor, 'browser-js');
  assert.ok(Buffer.byteLength(JSON.stringify(result.value)) < 8000, 'a result fits the agent loop without truncation');
  const { cite } = result.value;
  assert.equal(cite.artifact, 'browser_structure');
  assert.match(cite.row, /^structure-6ZZO-[0-9a-f]{16}$/);
  const withoutCite = { ...result.value };
  delete withoutCite.cite;
  assert.equal(cite.sha256, sha256(Buffer.from(T.canonical(withoutCite))), 'the digest is of the result itself');
  assert.deepEqual(loader.view(cite.row).focus, T.summarize(await loader.load('6ZZO'), { measure: 'B/TYR161/OH-B/AAE302/O8' }).view.focus);

  const again = await tools.execute({ interface: 'structure_view', arguments: { pdb_id: '6ZZO', measure: 'B/TYR161/OH-B/AAE302/O8' } });
  assert.deepEqual(again.value.cite, cite, 'the same view gives the same row');

  const c = (field, changes = {}) => {
    const value = { ...cite, field, ...changes };
    return `[cite artifact=${value.artifact} sha256=${value.sha256} row=${value.row} field=${value.field} method=read]`;
  };
  const site = result.value.reaction_site;
  const d = site.donor_to_carbonyl_carbon_angstrom, a = site.approach_angle_degrees, tyr = result.value.measurements[0].distance_angstrom;
  let report = tools.inspect(`C4N is ${d.toFixed(2)} Å ${c('reaction_site.donor_to_carbonyl_carbon_angstrom')} from C5, at ${a.toFixed(1)}° ${c('reaction_site.approach_angle_degrees')}; Tyr161 OH is ${tyr.toFixed(2)} Å ${c('measurements.0.distance_angstrom')} from O8.`);
  assert.equal(report.clean, true, report.summary);
  assert.equal(report.verified_quantities.length, 3);

  report = tools.inspect(`C4N is ${(d + 0.4).toFixed(2)} Å ${c('reaction_site.donor_to_carbonyl_carbon_angstrom')} from C5.`);
  assert.equal(report.clean, false, 'a number that disagrees with the cited field is refused');
  report = tools.inspect(`The angle is ${a.toFixed(2)} Å ${c('reaction_site.approach_angle_degrees')}.`);
  assert.equal(report.clean, false, 'an angle field does not back a distance');
  report = tools.inspect(`C4N is ${d.toFixed(2)} Å ${c('reaction_site.donor_to_carbonyl_carbon_angstrom', { row: 'structure-6ZZO-0000000000000000' })}.`);
  assert.equal(report.clean, false, 'a row this page did not compute is refused');
  report = tools.inspect(`C4N is ${d.toFixed(2)} Å ${c('reaction_site.not_a_field_angstrom')}.`);
  assert.equal(report.clean, false);
  report = tools.inspect(`C4N is ${d.toFixed(2)} Å from C5.`);
  assert.equal(report.clean, false, 'an uncited distance is refused');
});

test('the composed tool refuses bad calls with a reason, and reports why a download did not happen', async () => {
  const { loader } = loaderFor(['6ZZO'], { loader: { allowDownloads: () => false } });
  const tools = T.compose({ tools: Reference.create(bundle), loader });
  const call = (args) => tools.execute({ interface: 'structure_view', arguments: args });
  assert.equal((await call({})).refusal, 'structure_view requires pdb_id.');
  assert.equal((await call({ pdb_id: '6ZZO', colour: 'red' })).refusal, 'The tool received an unsupported argument.');
  assert.equal((await call({ pdb_id: 6 })).refusal, 'Tool arguments must be strings.');
  const off = await call({ pdb_id: '6ZZO' });
  assert.equal(off.ok, false);
  assert.equal(off.refusal_kind, 'downloads_off');
  assert.equal(off.value, null);
  // Other tools still run through the composed executor.
  const calc = await tools.execute({ interface: 'calculate', arguments: { expression: '1+1' } });
  assert.equal(calc.ok, true);
  assert.equal(calc.value.value, 2);
});

test('asking to see an entry opens it, however the asking is phrased, and only where an entry is named', async () => {
  const { loader } = loaderFor(['6ZZO', '6ZZP']);
  await loader.ready;
  const tools = T.compose({ tools: Reference.create(bundle), loader });
  const viewed = (text) => tools.plan(text).calls.filter((call) => call.interface === 'structure_view').map((call) => call.arguments.pdb_id);
  for (const text of ['What does 6ZZP look like?', 'draw 6ZZP', 'picture of 6ZZP', 'open 6ZZP', 'show me 6zzp', 'visualise 6ZZP',
    'display 6ZZP', 'view 6ZZP', 'render 6ZZP',
    // A question about a site or a pocket in a named entry is asking to see it.
    "what's the angle at the reaction site of 6ZZP?", 'which residues line the pocket of 6ZZP?']) {
    assert.deepEqual(viewed(text), ['6ZZP'], text);
  }
  assert.deepEqual(viewed('show 6ZZO in 3D, conformer B'), ['6ZZO']);
  assert.deepEqual(tools.plan('show 6ZZO in 3D, conformer B').calls.find((call) => call.interface === 'structure_view').arguments.conformer, 'B');
  // The same words with no entry named open nothing.
  for (const text of ['what does the data look like?', 'draw me a conclusion', 'open the panel']) assert.deepEqual(viewed(text), [], text);
  // Asking what this can do says the 3D view is here, and still opens nothing.
  const help = tools.plan('what can you do?');
  assert.deepEqual(help.calls, []);
  assert.match(help.notes.join('\n'), /show a PDB entry as an interactive 3D structure/);
  assert.match(help.notes.join('\n'), /in 3D/);
});

test('the composed plan adds structure views to the other routers\' calls', async () => {
  const { loader } = loaderFor(['6ZZO']);
  await loader.ready;
  const tools = T.compose({ tools: Reference.create(bundle), loader });
  const plan = tools.plan('Show 6ZZO in 3D');
  assert.ok(plan.calls.some((call) => call.interface === 'structure_view' && call.arguments.pdb_id === '6ZZO'));
  const plain = tools.plan('hello there');
  assert.ok(!plain.calls.some((call) => call.interface === 'structure_view'));
});

// The full coordinate files are not committed; where they have been fetched,
// every audited entry is checked end to end as the page would load it.
test('every audited entry in the coordinate cache loads verified and gives a result that fits the agent loop', { skip: !fs.existsSync(CACHE) && 'the coordinate cache is not present' }, async () => {
  const ids = Object.keys(PINS.entries).filter((id) => fs.existsSync(path.join(CACHE, `${id}.cif`)));
  const files = Object.fromEntries(ids.map((id) => [id, fs.readFileSync(path.join(CACHE, `${id}.cif`))]));
  const loader = T.createLoader({ pins: PINS, fetch: fakeFetch(files) });
  const tools = T.compose({ tools: Reference.create(bundle), loader });
  for (const id of ids) {
    const result = await tools.execute({ interface: 'structure_view', arguments: { pdb_id: id } });
    if (!result.ok) {
      // Refused only where the binding names a disordered residue and no conformer.
      assert.match(result.refusal, /alternate locations/, id);
      continue;
    }
    assert.equal(result.value.source.integrity, 'verified', id);
    assert.ok(Buffer.byteLength(JSON.stringify(result.value)) < 8000, id);
  }
});

// ---- large entries: read as they arrive ------------------------------------------
// A body served in pieces, `chunk` bytes at a time, `delay` ms apart, as a
// large download arrives; `cancelled` is set when the reader stops it.
function streamed(bytes, { chunk = 1024, delay = 0, headers = {} } = {}) {
  const state = { cancelled: false, served: 0 };
  const fetch = async () => new Response(new ReadableStream({
    async pull(stream) {
      if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
      if (state.served >= bytes.length) { stream.close(); return; }
      stream.enqueue(new Uint8Array(bytes.subarray(state.served, state.served + chunk)));
      state.served += chunk;
    },
    cancel() { state.cancelled = true; },
  }, { highWaterMark: 0 }), { status: 200, headers });
  return { fetch, state };
}
// Comment lines make a file of any size that is still the same entry.
const grown = (bytes, size) => Buffer.concat([Buffer.from(('#' + ' '.repeat(99) + '\n').repeat(Math.ceil(size / 101))), bytes]);

test('SHA-256 is worked out piece by piece as a file arrives, and is the digest of the whole file', () => {
  let seed = 7;
  const random = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
  const lengths = [0, 1, 3, 55, 56, 57, 63, 64, 65, 119, 120, 127, 128, 129, 1000, 4096, 65537];
  for (const length of lengths) {
    const bytes = crypto.randomBytes(length);
    for (let trial = 0; trial < 4; trial += 1) {
      const hash = T.sha256();
      for (let at = 0; at < length;) {
        const size = trial === 0 ? length || 1 : 1 + Math.floor(random() * (trial === 1 ? 3 : 200));
        hash.update(bytes.subarray(at, at + size));
        at += size;
      }
      assert.equal(hash.hex(), sha256(bytes), `${length} bytes, trial ${trial}`);
    }
  }
  assert.equal(T.sha256().hex(), 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
});

test('a download is read as it arrives: verified against its pin, its progress reported, and a slow line is not a stalled one', async () => {
  const id = '6ZZO';
  const { fetch, state } = streamed(excerpt(id), { chunk: 512, delay: 12 });
  const loader = T.createLoader({ pins: pinsFor([id]), fetch, timeoutMs: 80 });
  const seen = [];
  const stop = loader.onProgress((report) => seen.push(report));
  const started = Date.now();
  const record = await loader.load(id);
  stop();
  // Thirty-odd pieces 12 ms apart take several times the 80 ms the line may be silent for.
  assert.ok(Date.now() - started > 160, `${Date.now() - started} ms`);
  assert.equal(record.source.integrity, 'verified');
  assert.equal(record.source.bytes, excerpt(id).length);
  assert.equal(record.source.sha256, sha256(excerpt(id)));
  assert.equal(state.cancelled, false);
  assert.ok(seen.length > 20);
  assert.ok(seen.every((report) => report.key === id));
  assert.ok(seen.every((report, k) => k === 0 || report.bytes > seen[k - 1].bytes), 'progress only grows');
  assert.equal(seen[seen.length - 1].bytes, excerpt(id).length);
});

test('a file over the limit is refused as it is read, and the download is stopped; too large is said before anything else', async () => {
  const limit = 1024 * 1024;
  const big = grown(excerpt('6ZZO'), 2 * limit);
  const over = (loader) => assert.rejects(loader.load('6ZZO'), (error) => {
    assert.equal(error.kind, 'too_large', error.message);
    assert.match(error.message, /^The file served for 6ZZO is larger than the 1 MB of text this page reads; it was not read\. An entry this large needs a structure viewer on a desktop computer\.$/);
    return true;
  });
  const { fetch, state } = streamed(big, { chunk: 64 * 1024 });
  await over(T.createLoader({ pins: pinsFor(['6ZZO']), fetch, maxBytes: limit }));
  assert.equal(state.cancelled, true, 'the rest of the file is not downloaded');
  assert.ok(state.served < 1.2 * limit, `${state.served} bytes served`);
  // Read to the limit, the same file is still the entry.
  const record = await T.createLoader({ pins: pinsFor(['6ZZO']), fetch: streamed(big, { chunk: 64 * 1024 }).fetch, maxBytes: 3 * limit }).load('6ZZO');
  assert.equal(record.structure.atoms.length, 205);
  assert.equal(record.source.integrity, 'differs_from_pin');
  // Too large, whatever else is wrong with the file: not text, not a structure.
  for (const body of [Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.alloc(2 * limit, 0x41)]), Buffer.alloc(2 * limit, 0x41)]) {
    await over(T.createLoader({ pins: pinsFor(['6ZZO']), fetch: streamed(body, { chunk: 64 * 1024 }).fetch, maxBytes: limit }));
  }
  // A declared size over the limit is refused before any of it is read.
  const declared = T.createLoader({ pins: pinsFor(['6ZZO']), fetch: streamed(big, { headers: { 'content-length': String(big.length) } }).fetch, maxBytes: limit });
  await assert.rejects(declared.load('6ZZO'), (error) => error.kind === 'too_large' && /^The file of 6ZZO is larger than the 1 MB/.test(error.message));
  // Under the limit, text that is not UTF-8 is refused as unreadable, wherever the bad byte is.
  for (const body of [Buffer.from([0xff, 0x41]), Buffer.concat([excerpt('6ZZO'), Buffer.from([0xc3])]), Buffer.concat([grown(Buffer.alloc(0), 300000), Buffer.from([0x80]), excerpt('6ZZO')])]) {
    await assert.rejects(T.createLoader({ pins: pinsFor(['6ZZO']), fetch: streamed(body, { chunk: 4096 }).fetch }).load('6ZZO'), (error) => {
      assert.equal(error.kind, 'unreadable');
      assert.equal(error.message, 'The file served for 6ZZO is not UTF-8 text.');
      return true;
    });
  }
});

test('loaded entries are kept, most recently used first, up to the atoms the page holds', async () => {
  const ids = ['6ZZO', '1ZK4', '2AE2'];
  const log = [];
  const files = Object.fromEntries(ids.map((id) => [id, excerpt(id)]));
  // 205, 183 and 212 atoms; room for 6ZZO and 2AE2 together.
  const loader = T.createLoader({ pins: pinsFor(ids), fetch: fakeFetch(files, log), cacheAtoms: 205 + 212 });
  const kept = () => loader.records().map((record) => record.id);
  await loader.load('6ZZO');
  await loader.load('1ZK4');
  assert.deepEqual(kept(), ['6ZZO', '1ZK4']);
  await loader.load('6ZZO');
  assert.equal(log.length, 2, 'a kept entry is not downloaded again');
  await loader.load('2AE2');
  assert.deepEqual(kept(), ['6ZZO', '2AE2'], 'the least recently used goes first');
  assert.equal(loader.cached('1ZK4'), null);
  await loader.load('1ZK4');
  assert.equal(log.length, 4);
  assert.deepEqual(kept(), ['2AE2', '1ZK4']);
  // An entry larger than the whole allowance is still kept while it is the newest.
  const small = T.createLoader({ pins: pinsFor(ids), fetch: fakeFetch(files), cacheAtoms: 1 });
  await small.load('6ZZO');
  assert.deepEqual(small.records().map((record) => record.id), ['6ZZO']);
  await small.load('1ZK4');
  assert.deepEqual(small.records().map((record) => record.id), ['1ZK4']);
  assert.equal(T.CACHE_ATOMS, 4000000);
  assert.equal(T.MAX_BYTES, 320 * 1024 * 1024);
});

test('a file from this device is read as a stream where it can be, its progress reported under its name', async () => {
  const bytes = excerpt('6ZZO');
  const { loader } = loaderFor(['6ZZO']);
  const seen = [];
  loader.onProgress((report) => seen.push(report));
  let at = 0;
  const file = { name: '6ZZO.cif', size: bytes.length, stream: () => new ReadableStream({
    pull(stream) {
      if (at >= bytes.length) { stream.close(); return; }
      stream.enqueue(new Uint8Array(bytes.subarray(at, at + 1000)));
      at += 1000;
    },
  }) };
  const record = await loader.fromFile(file);
  assert.equal(record.source.integrity, 'verified');
  assert.equal(record.source.bytes, bytes.length);
  assert.ok(seen.length >= 16 && seen.every((report) => report.key === 'file:6ZZO.cif'));
  assert.equal(seen[seen.length - 1].bytes, bytes.length);
  await rejects(loader.fromFile({ name: 'x.cif', size: 3 }), 'argument');
});

test('with no residue asked for and no ligand to centre on, the result says the view is the whole model, not a site', async () => {
  const loader = T.createLoader({ pins: { schema_version: 1, hosts: PINS.hosts, entries: {} } });
  const bare = T.summarize(await loader.fromFile(fileLike('9xyz.cif', syntheticCif({ chains: 2 })))).value;
  assert.equal(bare.focus, undefined);
  assert.ok(bare.notes.includes('No residue was asked for and the file holds no ligand, so the view shows the whole model, not a site.'));
  const ions = T.summarize(await loader.fromFile(fileLike('9xyz.cif', syntheticCif({ ligands: [{ comp: 'ZN', chain: 'A', seq: 401, atoms: [['ZN', 'ZN', '', 1, 2, 3]] }] })))).value;
  assert.equal(ions.focus, undefined);
  assert.ok(ions.notes.includes('No residue was asked for and the file holds no ligand other than ions, so the view shows the whole model, not a site.'));
  const ligand = T.summarize(await loader.fromFile(fileLike('9xyz.cif', syntheticCif({ ligands: [{ comp: 'LIG', chain: 'A', seq: 401, atoms: ring(6, [3, 3, 3]) }] })))).value;
  assert.equal(ligand.focus.residue, 'A/LIG401');
  assert.ok(!(ligand.notes || []).some((note) => /No residue was asked for/.test(note)));
});
