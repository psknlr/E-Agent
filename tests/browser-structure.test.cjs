// The browser's coordinate reader against E-Agent's own Python reader.
//
// web/structure.js is a port of src/eagent/science/structure_io.py and the
// measurement helpers of geometry.py, so the test is parity: the committed
// excerpts of five RCSB entries are read by both, atom by atom, and the
// reaction geometry of every committed binding is measured by both. Python is
// run here, not remembered, so a change to either side shows up as a failure.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { execFileSync } = require('node:child_process');
const S = require('../web/structure.js');

const project = path.join(__dirname, '..');
const FIXTURES = path.join(project, 'tests/fixtures/kred');
const EXCERPTS = ['1IPF', '1ZK4', '2AE2', '6ZZO', '6ZZP'];
const CACHE = path.join(project, '.cache/kred_coordinates');
const python = (args, input) => execFileSync(process.env.PYTHON || 'python3', args, {
  input, encoding: 'utf8', maxBuffer: 1 << 28, env: { ...process.env, PYTHONPATH: path.join(project, 'src') },
});

let nativeCache = null;
function native() {
  if (nativeCache) return nativeCache;
  const request = {
    files: EXCERPTS.map((id) => [id, path.join(FIXTURES, `${id}_excerpt.cif`)]),
    pockets: [['6ZZO', 'B', 'AAE', 302, 4.5, 'A'], ['6ZZP', 'A', 'QT8', 302, 5.0, 'B'], ['1IPF', 'A', 'TNE', 262, 4.0, null]],
  };
  nativeCache = JSON.parse(python(['-I', path.join(project, 'tests/fixtures/structure_native.py')], JSON.stringify(request)));
  return nativeCache;
}
const read = (id) => S.parse(fs.readFileSync(path.join(FIXTURES, `${id}_excerpt.cif`), 'utf8'), { filename: `${id}_excerpt.cif`, id });
const atomRows = (structure) => structure.atoms.map((atom) => [S.atomLabel(structure, atom), atom.element, atom.x, atom.y, atom.z, atom.occupancy, atom.b, atom.het]);

test('the browser script loads as a classic script and as a module', () => {
  const context = vm.createContext({});
  vm.runInContext(fs.readFileSync(path.join(project, 'web/structure.js'), 'utf8'), context);
  assert.equal(typeof context.EAgentStructure.parse, 'function');
  assert.equal(typeof S.parse, 'function');
});

test('every atom of every committed excerpt is read exactly as the Python reader reads it', () => {
  const expected = native().files;
  for (const id of EXCERPTS) {
    const structure = read(id);
    assert.deepEqual(atomRows(structure), expected[id].atoms, id);
    assert.deepEqual(structure.parseNotes, expected[id].notes, id);
    assert.deepEqual(structure.modelsPresent, expected[id].models, id);
  }
});

test('the PDB-format reader agrees with read_pdb on what write_pdb wrote', () => {
  const expected = native().files;
  for (const id of EXCERPTS) {
    const structure = S.parse(expected[id].pdb_text, { filename: `${id}.pdb`, id });
    assert.equal(structure.format, 'pdb');
    assert.deepEqual(atomRows(structure), expected[id].pdb_atoms, id);
    // Written from the mmCIF, so nothing is lost on the way: same atoms, same places.
    assert.deepEqual(atomRows(structure).map((row) => row.slice(0, 5)), expected[id].atoms.map((row) => row.slice(0, 5)), id);
  }
});

test('the reaction geometry of every committed binding matches the Python measurement, conformer by conformer', () => {
  const expected = native().files;
  let measured = 0;
  for (const id of EXCERPTS) {
    const structure = read(id);
    for (const pose of expected[id].reaction) {
      const altloc = pose.conformer;
      const plain = (label) => label.replace(/\.[A-Za-z0-9]$/, '');
      const donor = S.resolveAtom(structure, plain(pose.donor), altloc);
      const carbon = S.resolveAtom(structure, plain(pose.carbon), altloc);
      const oxygen = S.resolveAtom(structure, plain(pose.oxygen), altloc);
      for (const found of [donor, carbon, oxygen]) assert.equal(found.error, undefined, `${id}: ${found.error}`);
      assert.equal(S.atomLabel(structure, donor.atom), pose.donor);
      assert.equal(S.atomLabel(structure, carbon.atom), pose.carbon);
      assert.equal(S.atomLabel(structure, oxygen.atom), pose.oxygen);
      assert.ok(Math.abs(S.distance(donor.atom, carbon.atom) - pose.distance) < 1e-12, `${id}/${altloc} distance`);
      assert.ok(Math.abs(S.angle(donor.atom, carbon.atom, oxygen.atom) - pose.angle) < 1e-9, `${id}/${altloc} angle`);
      measured += 1;
    }
  }
  // 1IPF, 1ZK4, 6ZZO (A) and 6ZZP (A and B): 2AE2 binds a product and has no carbonyl.
  assert.equal(measured, 5);
  assert.deepEqual(expected['2AE2'].reaction, []);
});

test('a disordered residue is not measured until a conformer is chosen, and then only in that conformer', () => {
  const structure = read('6ZZP');
  const refused = S.resolveAtom(structure, 'A/QT8302/CAE', null);
  assert.match(refused.error, /alternate locations \(A, B\); choose a conformer/);
  const a = S.resolveAtom(structure, 'A/QT8302/CAE', 'A').atom;
  const b = S.resolveAtom(structure, 'A/QT8302/CAE', 'B').atom;
  assert.equal(a.altloc, 'A');
  assert.equal(b.altloc, 'B');
  assert.notDeepEqual([a.x, a.y, a.z], [b.x, b.y, b.z]);
  // An explicit location in the label wins over the conformer.
  assert.equal(S.resolveAtom(structure, 'A/QT8302/CAE.B', 'A').atom, b);
  // A residue with no alternate locations needs no choice.
  assert.equal(S.resolveAtom(structure, 'A/NAD301/C4N', null).atom.name, 'C4N');
  assert.match(S.resolveAtom(structure, 'A/NAD301/XX9', 'A').error, /has no atom XX9/);
  assert.match(S.resolveAtom(structure, 'A/NAD999/C4N', 'A').error, /no residue A\/NAD999/);
  assert.match(S.resolveAtom(structure, 'NAD301', 'A').error, /not an atom label/);
});

test('a component name that ends in digits is matched against the residues, not split by pattern', () => {
  // AC0 1260: "AC01260" also reads as AC012 60 or AC 01260 to a pattern.
  const structure = read('1ZK4');
  const found = S.resolveAtom(structure, 'A/AC01260/C7', null);
  assert.equal(found.error, undefined);
  assert.equal(found.residue.resname, 'AC0');
  assert.equal(found.residue.resseq, 1260);
  assert.equal(S.findResidues(structure, S.parseResidueLabel('A/NAP1270'))[0].resname, 'NAP');
  assert.equal(S.findResidues(structure, S.parseResidueLabel('A:1270'))[0].resname, 'NAP');
});

test('a pocket is the residues the Python shell finds, in the same conformer', () => {
  const expected = native().pockets;
  const cases = [['6ZZO', 'B/AAE302', 4.5, 'A'], ['6ZZP', 'A/QT8302', 5.0, 'B'], ['1IPF', 'A/TNE262', 4.0, null]];
  cases.forEach(([id, label, radius, altloc], k) => {
    const structure = read(id);
    const centre = S.findResidues(structure, S.parseResidueLabel(label)).map((residue) => residue.index);
    const shell = S.neighbourhood(structure, centre, { radius, altloc });
    assert.deepEqual(shell.map((entry) => S.residueLabel(structure.residues[entry.residue])).sort(), expected[k], `${id} ${label}`);
    for (let i = 1; i < shell.length; i += 1) assert.ok(shell[i - 1].distance <= shell[i].distance, 'nearest first');
  });
});

test('element inference from PDB name padding matches structure_io, hydrogens and metals included', () => {
  const names = [' CA ', 'CA  ', 'ZN  ', 'FE1 ', 'HG21', 'HO12', ' HD1', '1HB ', ' OG ', 'CL  ', ' C4N', 'MG  ', 'SE  ', ' SE ', 'NA  ', ' N  '];
  const expected = JSON.parse(python(['-I', '-c', [
    'import json, sys', 'from eagent.science.structure_io import _element_from_pdb_name as f',
    'print(json.dumps([f(n) for n in json.load(sys.stdin)]))'].join('\n')], JSON.stringify(names)));
  assert.deepEqual(names.map(S.elementFromPdbName), expected);
  assert.deepEqual(expected.slice(0, 5), ['C', 'CA', 'ZN', 'FE', 'H']);
  assert.throws(() => S.elementFromPdbName('    '), /empty atom name/);
  assert.throws(() => S.elementFromPdbName(' 12 '), /cannot infer an element/);
});

test('mmCIF tokens match the Python tokenizer, quotes, text fields, comments and line endings included', () => {
  const text = [
    "data_X", "# a comment", "_struct.title 'it''s a test'", "_a.b \"C4'\" 'O5' '' x#y", "loop_", "_c.d", "_c.e",
    "'a b' \"c d\"", ";first line", "  second line", "; tail_token 'q r'", "plain\tvalue # trailing", "'#not a comment' z",
  ].join('\r\n') + '\n_f.g h\vnext\x85after';
  const expected = JSON.parse(python(['-I', '-c', [
    'import json, sys', 'from eagent.science.structure_io import _cif_tokens',
    'print(json.dumps(_cif_tokens(sys.stdin.read())))'].join('\n')], text));
  const { values, quoted } = S.cifTokens(text);
  assert.deepEqual(values.map((value, k) => [value, quoted[k]]), expected);
  assert.throws(() => S.cifTokens("_a.b 'open"), /unterminated ' quoted value/);
  assert.throws(() => S.cifTokens('_a.b\n;never closed\n'), /unterminated ';' multiline value/);
});

const ATOM_SITE_HEAD = ['data_TEST', 'loop_', '_atom_site.group_PDB', '_atom_site.id', '_atom_site.type_symbol', '_atom_site.label_atom_id',
  '_atom_site.label_alt_id', '_atom_site.label_comp_id', '_atom_site.label_asym_id', '_atom_site.label_seq_id', '_atom_site.Cartn_x',
  '_atom_site.Cartn_y', '_atom_site.Cartn_z', '_atom_site.occupancy', '_atom_site.B_iso_or_equiv', '_atom_site.auth_seq_id',
  '_atom_site.auth_comp_id', '_atom_site.auth_asym_id', '_atom_site.auth_atom_id', '_atom_site.pdbx_PDB_model_num'];
const row = (serial, element, name, comp, seq, x, y, z, { group = 'ATOM', alt = '.', occ = '1.00', b = '20.0', model = 1 } = {}) =>
  `${group} ${serial} ${element} ${name} ${alt} ${comp} A ${seq} ${x} ${y} ${z} ${occ} ${b} ${seq} ${comp} A ${name} ${model}`;

test('files the reader cannot trust are refused with the reason, never partly read', () => {
  const ok = [...ATOM_SITE_HEAD, row(1, 'C', 'CA', 'ALA', 1, '1.0', '2.0', '3.0')].join('\n');
  assert.equal(S.parse(ok, { filename: 'x.cif' }).atoms.length, 1);
  const refusals = [
    [ok.replace('_atom_site.type_symbol\n', '').replace(' C CA ', ' CA '), /no _atom_site.type_symbol/],
    [ok + '\nATOM 2 C', /not a whole number of rows/],
    [ok.replace('3.0', 'nan'), /Cartn_z is not a number/],
    [ok.replace('3.0', '1e999'), /Cartn_z is not a finite number/],
    [ok.replace(' 20.0 1 ALA', ' 20.0 x ALA'), /residue sequence number is not an integer/],
    [ok.replace('ATOM 1', 'ANISOU 1'), /unexpected group_PDB value/],
    ['data_X\n_entry.id X\n', /no '_atom_site' loop_/],
    ['', /empty/],
  ];
  for (const [text, reason] of refusals) assert.throws(() => S.parse(text, { filename: 'x.cif' }), reason);
  assert.throws(() => S.parse('ATOM      1  CA  ALA A   1       1.000   2.000   3.000  1.00 20.00           C\n', { filename: 'x.cif' }),
    /named as mmCIF but its content reads as PDB/);
  assert.throws(() => S.parse('ATOM      1  CA  ALA A   1       1.000   2.000', { filename: 'x.pdb' }), /at least 54/);
  assert.throws(() => S.parse('hello', {}), /neither mmCIF nor PDB/);
  assert.throws(() => S.parse(ok, { filename: 'x.cif', model: 2 }), /model 2 is not present/);
});

test('occupancy and B-factor stay absent when the file has none, and the first model is the one read', () => {
  const text = [...ATOM_SITE_HEAD,
    row(1, 'C', 'CA', 'ALA', 1, '1.0', '2.0', '3.0', { occ: '?', b: '.' }),
    row(2, 'C', 'CA', 'ALA', 1, '9.0', '9.0', '9.0', { model: 2 })].join('\n');
  const first = S.parse(text, { filename: 'x.cif' });
  assert.equal(first.atoms.length, 1);
  assert.equal(first.atoms[0].occupancy, null);
  assert.equal(first.atoms[0].b, null);
  assert.deepEqual(first.modelsPresent, [1, 2]);
  assert.equal(S.parse(text, { filename: 'x.cif', model: 2 }).atoms[0].x, 9);
});

test('entry facts, deposited sequence and unobserved residues come from the file and say so', () => {
  const head = ['data_1ABC', '_entry.id 1ABC', '_struct.title', ';Crystal structure of', ' a test enzyme', ';',
    '_exptl.method \'X-RAY DIFFRACTION\'', '_refine.ls_d_res_high 1.85',
    'loop_', '_pdbx_poly_seq_scheme.asym_id', '_pdbx_poly_seq_scheme.mon_id', '_pdbx_poly_seq_scheme.pdb_seq_num',
    '_pdbx_poly_seq_scheme.auth_mon_id', '_pdbx_poly_seq_scheme.pdb_strand_id', '_pdbx_poly_seq_scheme.pdb_ins_code',
    'A MET 1 ? A .', 'A ALA 2 ALA A .', 'A GLY 3 GLY A .', 'A SER 4 ? A .'];
  const text = [...head, ...ATOM_SITE_HEAD.slice(1),
    row(1, 'N', 'N', 'ALA', 2, '0.0', '0.0', '0.0'), row(2, 'C', 'CA', 'ALA', 2, '1.458', '0.0', '0.0'), row(3, 'C', 'C', 'ALA', 2, '2.0', '1.4', '0.0'),
    row(4, 'N', 'N', 'GLY', 3, '3.3', '1.5', '0.0'), row(5, 'C', 'CA', 'GLY', 3, '3.9', '2.8', '0.0'), row(6, 'C', 'C', 'GLY', 3, '5.4', '2.8', '0.0')].join('\n');
  const structure = S.parse(text, { filename: 'x.cif' });
  assert.equal(structure.id, '1ABC');
  assert.equal(structure.meta.title, 'Crystal structure of a test enzyme');
  assert.equal(structure.meta.method, 'X-RAY DIFFRACTION');
  assert.equal(structure.meta.resolution, 1.85);
  assert.equal(structure.meta.bColumn, 'bfactor');
  const [chain] = structure.sequences;
  assert.equal(chain.source, 'file');
  assert.deepEqual(chain.positions.map((p) => [p.resname, p.resseq, p.observed]), [['MET', 1, false], ['ALA', 2, true], ['GLY', 3, true], ['SER', 4, false]]);
  assert.equal(structure.residues[chain.positions[1].residue].resname, 'ALA');
});

test('a predicted model says its B-factor column is pLDDT', () => {
  const text = ['data_AF', 'loop_', '_ma_qa_metric.id', '_ma_qa_metric.name', '_ma_qa_metric.mode', '_ma_qa_metric.type',
    '1 pLDDT local pLDDT', ...ATOM_SITE_HEAD.slice(1), row(1, 'C', 'CA', 'ALA', 1, '1.0', '2.0', '3.0', { b: '91.2' })].join('\n');
  const structure = S.parse(text, { filename: 'model.cif' });
  assert.equal(structure.meta.predicted, true);
  assert.equal(structure.meta.bColumn, 'plddt');
  assert.equal(structure.atoms[0].b, 91.2);
  const pdb = 'TITLE     ALPHAFOLD MONOMER V2.0 PREDICTION FOR TEST\nATOM      1  CA  ALA A   1       1.000   2.000   3.000  1.00 91.20           C\n';
  assert.equal(S.parse(pdb, { filename: 'model.pdb' }).meta.bColumn, 'plddt');
});

// ---- secondary structure on ideal geometry (NeRF: Parsons et al., J. Comput. Chem. 26, 1063, 2005)
const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const unit = (a) => { const n = Math.hypot(...a); return a.map((v) => v / n); };
function place(a, b, c, length, bondAngle, torsion) {
  const bc = unit(sub(c, b)), n = unit(cross(sub(b, a), bc)), m = cross(n, bc);
  const t = bondAngle * Math.PI / 180, p = torsion * Math.PI / 180;
  const d = [-length * Math.cos(t), length * Math.sin(t) * Math.cos(p), length * Math.sin(t) * Math.sin(p)];
  return [0, 1, 2].map((k) => c[k] + bc[k] * d[0] + m[k] * d[1] + n[k] * d[2]);
}
function backbone(torsions) {
  const residues = [];
  torsions.forEach(([phi, psi], i) => {
    let N = [0, 0, 0], CA = [1.458, 0, 0], C = place([0, 1, 0], N, CA, 1.525, 111.2, -60);
    if (i) {
      const prev = residues[i - 1];
      N = place(prev.N, prev.CA, prev.C, 1.329, 116.2, prev.psi);
      CA = place(prev.CA, prev.C, N, 1.458, 121.7, 180);
      C = place(prev.C, N, CA, 1.525, 111.2, phi);
    }
    residues.push({ N, CA, C, O: place(N, CA, C, 1.231, 120.5, psi + 180), psi });
  });
  return residues;
}
function pdbText(chains) {
  const lines = [];
  let serial = 1;
  for (const [chain, residues, shift = [0, 0, 0]] of chains) {
    residues.forEach((residue, k) => {
      for (const [name, element] of [['N', 'N'], ['CA', 'C'], ['C', 'C'], ['O', 'O']]) {
        const [x, y, z] = residue[name].map((v, q) => v + shift[q]);
        lines.push(`ATOM  ${String(serial++).padStart(5)} ${(' ' + name).padEnd(4)} ALA ${chain}${String(k + 1).padStart(4)}    ${x.toFixed(3).padStart(8)}${y.toFixed(3).padStart(8)}${z.toFixed(3).padStart(8)}  1.00 20.00          ${element.padStart(2)}`);
      }
    });
  }
  return lines.join('\n') + '\nEND\n';
}
const ss = (structure) => structure.chains.map((chain) => chain.residues.map((r) => structure.residues[r].ss).join('')).join('|');

test('with no secondary structure in the file, an ideal helix and ideal sheets are assigned by their hydrogen bonds', () => {
  const helix = S.parse(pdbText([['A', backbone(Array(16).fill([-57, -47]))]]), { filename: 'helix.pdb' });
  assert.equal(helix.ssSource, 'computed');
  // DSSP: two consecutive i -> i+4 turns make residues i..i+3 helical, so the
  // first acceptor and the last donor are not.
  assert.equal(ss(helix), 'CHHHHHHHHHHHHHHC');
  const strand = [-139, 135];
  const hairpin = S.parse(pdbText([['A', backbone([...Array(6).fill(strand), [60, -120], [-80, 0], ...Array(6).fill(strand)])]]), { filename: 'hairpin.pdb' });
  assert.equal(ss(hairpin), 'CEEEEECCEEEEEC', 'antiparallel ladder across a type II\' turn');
  // Two copies of one strand side by side, 4.7 A apart and offset 2 A along it.
  const one = backbone(Array(8).fill([-119, 113]));
  const axis = unit(sub(one[7].CA, one[0].CA));
  let side = sub(one[2].O, one[2].C);
  const along = side[0] * axis[0] + side[1] * axis[1] + side[2] * axis[2];
  side = unit(side.map((v, k) => v - along * axis[k]));
  const sheet = S.parse(pdbText([['A', one], ['B', one, axis.map((v, k) => -2.0 * v + 4.7 * side[k])]]), { filename: 'sheet.pdb' });
  assert.equal(ss(sheet), 'CEEEEEEC|CEEEEEEC', 'parallel ladder between chains');
  // The pairing is real: N-H...O=C across the strands in both directions, at
  // hydrogen-bond length (each strand's N to the other's O).
  const n = sheet.atoms.filter((atom) => atom.name === 'N'), o = sheet.atoms.filter((atom) => atom.name === 'O');
  const pairs = n.flatMap((a) => o.filter((b) => b.chain !== a.chain && S.distance(a, b) < 3.5).map((b) => a.chain + b.chain));
  assert.ok(pairs.filter((pair) => pair === 'AB').length >= 3 && pairs.filter((pair) => pair === 'BA').length >= 3, pairs.join());
  // A file that states its secondary structure is believed, and says so.
  const stated = S.parse('HELIX    1   1 ALA A    3  ALA A    8  1                                   6\n' + pdbText([['A', backbone(Array(16).fill([-57, -47]))]]), { filename: 'h.pdb' });
  assert.equal(stated.ssSource, 'file');
  assert.equal(ss(stated), 'CCHHHHHHCCCCCCCC');
});

test('covalent bonds join the residues of one conformer and never two', () => {
  const structure = read('6ZZP');
  const all = structure.atoms.map((atom) => atom.index);
  const bonds = S.bonds(structure, all);
  const byAtom = new Map();
  for (const [a, b] of bonds) {
    const x = structure.atoms[a], y = structure.atoms[b];
    assert.ok(!(x.altloc && y.altloc && x.altloc !== y.altloc), `${S.atomLabel(structure, x)}-${S.atomLabel(structure, y)} joins two conformers`);
    assert.ok(S.distance(x, y) < 2.1, 'no bond longer than the radii allow between C, N, O, P and S');
    for (const k of [a, b]) byAtom.set(k, (byAtom.get(k) || 0) + 1);
  }
  // The nicotinamide ring is closed: C4N has two ring neighbours.
  const c4n = S.resolveAtom(structure, 'A/NAD301/C4N', null).atom;
  assert.equal(byAtom.get(c4n.index), 2);
  // Every protein residue with N, CA, C and O has its three backbone bonds.
  for (const residue of structure.residues.filter((r) => r.kind === 'protein')) {
    const atom = (name) => residue.atoms.map((a) => structure.atoms[a]).find((x) => x.name === name && (!x.altloc || x.altloc === 'A'));
    for (const [p, q] of [['N', 'CA'], ['CA', 'C'], ['C', 'O']]) {
      const x = atom(p), y = atom(q);
      if (x && y) assert.ok(bonds.some(([a, b]) => (a === x.index && b === y.index) || (a === y.index && b === x.index)), `${S.residueLabel(residue)} ${p}-${q}`);
    }
  }
});

test('residues are classified, and the cartoon trace breaks wherever residues are missing', () => {
  const structure = read('1IPF');
  assert.deepEqual(structure.summary.kinds, { protein: 18, nucleic: 0, ligand: 2, ion: 0, water: 0 });
  assert.deepEqual(structure.residues.filter((r) => r.kind === 'ligand').map((r) => r.resname).sort(), ['NDP', 'TNE']);
  const segments = S.segments(structure);
  assert.ok(segments.length > 1, 'an excerpt is many pieces');
  for (const segment of segments) {
    for (let k = 1; k < segment.trace.length; k += 1) {
      assert.ok(S.distance(structure.atoms[segment.trace[k - 1]], structure.atoms[segment.trace[k]]) <= 4.3, 'no step across a gap');
    }
  }
  assert.equal(segments.reduce((total, segment) => total + segment.residues.length, 0), 18);
});

test('geometry helpers match geometry.py, sign of the dihedral included', () => {
  const points = [[1.1, 0.2, -0.3], [0, 0, 0], [0.1, 1.4, 0.2], [-0.9, 1.9, 1.1], [2, -1, 0.5]];
  const expected = JSON.parse(python(['-I', '-c', [
    'import json, sys', 'from eagent.science.geometry import angle, dihedral, distance, centroid', 'p = json.load(sys.stdin)',
    'print(json.dumps([distance(p[0], p[1]), angle(p[0], p[1], p[2]), dihedral(p[0], p[1], p[2], p[3]), dihedral(p[3], p[2], p[1], p[4]), list(centroid(p))]))'].join('\n')],
  JSON.stringify(points)));
  const actual = [S.distance(points[0], points[1]), S.angle(points[0], points[1], points[2]), S.dihedral(points[0], points[1], points[2], points[3]),
    S.dihedral(points[3], points[2], points[1], points[4]), S.centroid(points)];
  for (let k = 0; k < 4; k += 1) assert.ok(Math.abs(actual[k] - expected[k]) < 1e-12, `${k}: ${actual[k]} vs ${expected[k]}`);
  actual[4].forEach((v, k) => assert.ok(Math.abs(v - expected[4][k]) < 1e-12));
  assert.throws(() => S.angle([0, 0, 0], [0, 0, 0], [1, 0, 0]), /coincident/);
  assert.throws(() => S.dihedral([0, 0, 0], [1, 0, 0], [2, 0, 0], [3, 1, 0]), /collinear/);
});

test('every cached full entry is read as Python reads it, and the browser assignment agrees with the deposited one', { skip: fs.existsSync(CACHE) ? false : 'no .cache/kred_coordinates' }, () => {
  const files = fs.readdirSync(CACHE).filter((name) => name.endsWith('.cif')).sort();
  const expected = JSON.parse(python(['-I', '-c', [
    'import json, sys', 'from eagent.science.structure_io import read_mmcif',
    'out = {}',
    'for f in json.load(sys.stdin):',
    '    s = read_mmcif(f)',
    '    out[f] = [s.n_atoms(), len(s.residues()), [c.chain_id for c in s.chains], list(s.parse_notes)]',
    'print(json.dumps(out))'].join('\n')], JSON.stringify(files.map((name) => path.join(CACHE, name)))));
  let agree = 0, total = 0;
  for (const name of files) {
    const structure = S.parse(fs.readFileSync(path.join(CACHE, name), 'utf8'), { filename: name });
    const [atoms, residues, chains, notes] = expected[path.join(CACHE, name)];
    assert.deepEqual([structure.atoms.length, structure.residues.length, structure.chains.map((c) => c.id), structure.parseNotes], [atoms, residues, chains, notes], name);
    assert.equal(structure.ssSource, 'file', name);
    const protein = structure.residues.filter((r) => r.kind === 'protein');
    const deposited = protein.map((r) => r.ss);
    for (const residue of protein) residue.ss = 'C';
    S.assignSecondaryStructure(structure);
    protein.forEach((residue, k) => { total += 1; if (residue.ss === deposited[k]) agree += 1; });
  }
  // The deposited helix records run about a residue past each end of the
  // DSSP helix; the rest agrees.
  assert.ok(agree / total > 0.88, `Q3 ${(100 * agree / total).toFixed(1)}%`);
});
