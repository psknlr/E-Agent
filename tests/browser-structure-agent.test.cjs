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
