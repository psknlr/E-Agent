// The 3D viewer's scene: what is drawn, how it is coloured and named, and the
// mesh limits WebGL needs. Drawing itself needs a browser; everything that
// decides what is drawn is plain code and is checked here, on the committed
// excerpts and on small synthetic chains built to have gaps and many chains.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const S = require('../web/structure.js');
const V = require('../web/structure-viewer.js');

const project = path.join(__dirname, '..');
const FIXTURES = path.join(project, 'tests/fixtures/kred');
const read = (id) => S.parse(fs.readFileSync(path.join(FIXTURES, `${id}_excerpt.cif`), 'utf8'), { filename: `${id}_excerpt.cif`, id });
const residueOf = (structure, chain, resname, resseq) => structure.residues.find((r) => r.chain === chain && r.resname === resname && r.resseq === resseq);
const atomOf = (structure, residue, name, altloc = null) => residue.atoms.map((a) => structure.atoms[a]).find((atom) => atom.name === name && (!atom.altloc || atom.altloc === altloc));
const distance = (a, b) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);

// Backbone atoms along a line, 3.8 Å per residue; `skip` leaves a residue out
// and moves the rest `jump` Å further on, as an unmodelled loop would.
function synthetic(chains, { length = 12, skip = null, jump = 0 } = {}) {
  const lines = [];
  let serial = 1;
  const line = (name, chain, resseq, x, y, z, element) => lines.push('ATOM  ' + String(serial++).padStart(5) + ' ' + (` ${name}`).padEnd(4) + ' ALA ' + chain
    + String(resseq).padStart(4) + '    ' + [x, y, z].map((v) => v.toFixed(3).padStart(8)).join('') + '  1.00 20.00          ' + element.padStart(2));
  chains.split('').forEach((chain, c) => {
    for (let k = 1; k <= length; k += 1) {
      if (chain === 'A' && k === skip) continue;
      const x = 3.8 * k + (chain === 'A' && skip !== null && k > skip ? jump : 0), y = 25 * c;
      line('N', chain, k, x - 1.2, y + 0.5, 0, 'N');
      line('CA', chain, k, x, y, 0, 'C');
      line('C', chain, k, x + 1.2, y + 0.5, 0, 'C');
      line('O', chain, k, x + 1.2, y + 1.7, 0.3 * (k % 2 ? 1 : -1), 'O');
    }
  });
  return S.parse(lines.join('\n') + '\nEND\n', { filename: 'synthetic.pdb', id: 'SYNT' });
}

test('the viewer loads as a classic script after the structure reader, and as a module', () => {
  const context = vm.createContext({});
  vm.runInContext(fs.readFileSync(path.join(project, 'web/structure.js'), 'utf8'), context);
  vm.runInContext(fs.readFileSync(path.join(project, 'web/structure-viewer.js'), 'utf8'), context);
  assert.equal(typeof context.EAgentStructureViewer.buildScene, 'function');
  assert.equal(typeof V.create, 'function');
});

test('a ribbon never bridges a gap in the chain: an unmodelled stretch breaks it', () => {
  const structure = synthetic('A', { length: 12, skip: 6, jump: 8 });
  const scene = V.buildScene(structure, { scheme: 'chain' });
  assert.equal(scene.ribbons.length, 2, 'residues 1-5 and 7-12 are two ribbons');
  for (const ribbon of scene.ribbons) {
    const numbers = [...new Set(ribbon.frames.map((frame) => structure.residues[frame.residue].resseq))];
    assert.ok(numbers.every((n) => n < 6) || numbers.every((n) => n > 6), `one ribbon holds ${numbers.join(',')}`);
  }
  for (const id of ['1IPF', '6ZZO', '6ZZP']) {
    // Excerpts keep only the residues near the site, so they are full of gaps.
    const excerpt = read(id);
    const drawn = V.buildScene(excerpt, {});
    for (const ribbon of drawn.ribbons) {
      const residues = [...new Set(ribbon.frames.map((frame) => frame.residue))].map((r) => excerpt.residues[r]);
      for (let k = 1; k < residues.length; k += 1) {
        const a = atomOf(excerpt, residues[k - 1], 'CA', drawn.conformer), b = atomOf(excerpt, residues[k], 'CA', drawn.conformer);
        assert.ok(distance(a, b) <= 4.3, `${id}: ${S.residueLabel(residues[k - 1])} to ${S.residueLabel(residues[k])} is ${distance(a, b).toFixed(2)} Å`);
      }
    }
  }
});

test('chains take the categorical colours in a fixed order, and a fourth chain on is "other", never a new hue', () => {
  const structure = synthetic('ABCDE', { length: 6 });
  for (const [name, palette] of Object.entries(V.PALETTES)) {
    const scene = V.buildScene(structure, { scheme: 'chain' }, palette);
    assert.deepEqual(scene.legend.map((entry) => entry.label), ['Chain A', 'Chain B', 'Chain C', 'Other chains (D, E)'], name);
    assert.deepEqual(scene.legend.map((entry) => entry.color), [...palette.chains, palette.other], name);
    for (const ribbon of scene.ribbons) {
      const expected = { A: palette.chains[0], B: palette.chains[1], C: palette.chains[2] }[ribbon.chain] || palette.other;
      assert.ok(ribbon.frames.every((frame) => frame.c === expected), `${name}: chain ${ribbon.chain}`);
    }
    // With multiple chains and no focus, each chain is named in the view.
    assert.deepEqual(scene.labels.filter((label) => label.kind === 'chain').map((label) => label.text), ['Chain A', 'Chain B', 'Chain C', 'Chain D', 'Chain E']);
  }
  // Colour follows the chain, not its rank: the same chain keeps its colour in a smaller structure.
  const fewer = V.buildScene(synthetic('AB', { length: 6 }), { scheme: 'chain' });
  assert.deepEqual(fewer.legend.map((entry) => entry.color), V.PALETTES.dark.chains.slice(0, 2));
});

test('a focus is drawn atom by atom with its pocket, and the substrate and cofactor are named, coloured and kept clear', () => {
  const structure = read('6ZZO');
  const substrate = residueOf(structure, 'B', 'AAE', 302), cofactor = residueOf(structure, 'B', 'NAD', 301);
  const donor = atomOf(structure, cofactor, 'C4N'), carbon = atomOf(structure, substrate, 'C5', 'A');
  const scene = V.buildScene(structure, { focus: [substrate.index], roles: { substrate: substrate.index, cofactor: cofactor.index }, centerAtoms: [donor.index, carbon.index], conformer: 'A' });
  assert.equal(scene.focused, true);
  assert.equal(scene.conformer, 'A');
  assert.equal(scene.scheme, 'neutral');
  assert.ok(scene.detail.includes(substrate.index) && scene.detail.includes(cofactor.index));
  const labels = scene.legend.map((entry) => entry.label);
  assert.deepEqual(labels.slice(0, 3), ['Substrate carbon', 'Cofactor carbon', 'Protein carbon']);
  const names = scene.labels.map((label) => label.text);
  assert.ok(names.includes('AAE302 · substrate') && names.includes('NAD301 · cofactor'), names.join(' | '));
  // Labels may not cover the reaction centre or the substrate.
  const drawnSubstrate = substrate.atoms.filter((a) => S.isHeavy(structure.atoms[a].element) && (!structure.atoms[a].altloc || structure.atoms[a].altloc === 'A'));
  for (const a of [donor.index, carbon.index, ...drawnSubstrate]) assert.ok(scene.guard.includes(a), structure.atoms[a].name);
  const substrateLabel = scene.labels.find((label) => label.kind === 'substrate');
  assert.deepEqual([...substrateLabel.atoms].sort((x, y) => x - y), drawnSubstrate.sort((x, y) => x - y));
  // Only the conformer drawn is drawn: no atom of the other alternate location.
  const drawnAtoms = new Set(scene.spheres.map((sphere) => sphere.atom));
  assert.ok(![...drawnAtoms].some((a) => structure.atoms[a].altloc && structure.atoms[a].altloc !== 'A'));
  // The substrate's carbons wear its role colour, and other carbons do not.
  const colourOf = new Map(scene.spheres.map((sphere) => [sphere.atom, sphere.c]));
  assert.equal(colourOf.get(carbon.index), V.PALETTES.dark.substrate);
  assert.equal(colourOf.get(donor.index), V.PALETTES.dark.cofactor);
  // The view is centred on the reaction centre.
  const middle = [0, 1, 2].map((k) => ([donor, carbon].reduce((sum, atom) => sum + [atom.x, atom.y, atom.z][k], 0) / 2));
  scene.center.forEach((value, k) => assert.ok(Math.abs(value - middle[k]) < 1e-9));
});

test('a role colour is in the key only when that residue is drawn, and never outside a focus', () => {
  const structure = read('6ZZO');
  const substrate = residueOf(structure, 'B', 'AAE', 302), cofactor = residueOf(structure, 'B', 'NAD', 301);
  const far = structure.residues.filter((r) => r.kind === 'protein').map((r) => r.index)
    .find((r) => !V.buildScene(structure, { focus: [substrate.index], conformer: 'A' }).detail.includes(r));
  assert.ok(Number.isInteger(far), 'the excerpt has a residue outside the drawn pocket');
  const away = V.buildScene(structure, { focus: [substrate.index], roles: { substrate: substrate.index, cofactor: far }, conformer: 'A' });
  assert.ok(away.legend.some((entry) => entry.label === 'Substrate carbon'));
  assert.ok(!away.legend.some((entry) => entry.label === 'Cofactor carbon'), 'a cofactor that is not drawn has no key entry');
  const whole = V.buildScene(structure, { roles: { substrate: substrate.index, cofactor: cofactor.index } });
  assert.equal(whole.focused, false);
  assert.ok(!whole.legend.some((entry) => /Substrate|Cofactor/.test(entry.label)));
  assert.ok(whole.labels.every((label) => !/substrate|cofactor/.test(label.text)));
});

test('secondary structure and B-factor colourings say what they show', () => {
  const structure = read('6ZZP');
  const ss = V.buildScene(structure, { scheme: 'ss' });
  assert.deepEqual(ss.legend.slice(0, 3).map((entry) => entry.label), ['Helix', 'Strand', 'Coil']);
  assert.match(ss.legend[3].note, /^Secondary structure (as the file states it|assigned in this browser)/);
  const b = V.buildScene(structure, { scheme: 'bfactor' });
  const ramp = b.legend.find((entry) => entry.ramp);
  assert.ok(ramp, 'a B-factor ramp has its ends');
  assert.ok(Number(ramp.from) < Number(ramp.to));
  assert.match(ramp.label, /B-factor/);
});

test('which conformer is drawn: the one named, else the first in the file, else none', () => {
  const disordered = read('6ZZO'), ordered = read('1IPF');
  assert.equal(V.drawnConformer(disordered, 'B'), 'B');
  assert.equal(V.drawnConformer(disordered, null), 'A');
  assert.equal(V.drawnConformer(disordered, 'Q'), 'A');
  assert.equal(V.drawnConformer(ordered, 'A'), null);
});

test('meshes are cut into chunks that 16-bit indices can address', () => {
  const spheres = Array.from({ length: 1500 }, (_, k) => ({ p: [k * 0.1, 0, 0], r: 0.3, c: '#ffffff', atom: k }));
  const cylinders = Array.from({ length: 2000 }, (_, k) => ({ a: [k, 0, 0], b: [k, 1, 0], r: 0.14, c: '#808080' }));
  const scene = V.buildScene(read('6ZZP'), {});
  const chunks = V.tessellate({ ...scene, spheres: [...scene.spheres, ...spheres], cylinders: [...scene.cylinders, ...cylinders] });
  assert.ok(chunks.length > 1, 'this many primitives needs more than one chunk');
  let vertices = 0;
  for (const chunk of chunks) {
    assert.ok(chunk.nv > 0 && chunk.nv <= 65535, `${chunk.nv} vertices`);
    let highest = 0;
    for (let k = 0; k < chunk.ni; k += 1) highest = Math.max(highest, chunk.i[k]);
    assert.ok(highest < chunk.nv, 'every index names a vertex of its own chunk');
    assert.equal(chunk.ni % 3, 0);
    vertices += chunk.nv;
  }
  assert.ok(vertices > 65535);
});

test('a short label is rounded from the reported value, half away from zero at its decimal digits', () => {
  assert.equal(V.halfUp(2.995, 2), '3.00', 'the tool reports 2.995 Å, an answer may say 3.00 Å, and the view agrees');
  assert.equal(V.halfUp(1.005, 2), '1.01');
  assert.equal(V.halfUp(3.449, 2), '3.45');
  assert.equal(V.halfUp(81.61, 1), '81.6');
  assert.equal(V.halfUp(-120.25, 1), '-120.3');
  assert.equal(V.halfUp(-0.04, 1), '0.0');
  assert.equal(V.halfUp(179.95, 1), '180.0');
});

// Just enough of a page for the viewer to run with its 2D-canvas renderer. No
// frame is ever drawn (requestAnimationFrame never calls back): these tests are
// about what is measured, not how it looks.
function fakeHost() {
  const noop = () => {};
  class Node {
    constructor(tag) {
      Object.assign(this, { tagName: tag.toUpperCase(), children: [], parent: null, style: {}, attributes: {}, dataset: {}, hidden: false, className: '', textContent: '', width: 800, height: 450 });
      this.classList = { add: noop, remove: noop, toggle: noop, contains: () => false };
    }
    append(...nodes) { for (const node of nodes) { node.parent = this; this.children.push(node); } }
    remove() { if (this.parent) this.parent.children = this.parent.children.filter((child) => child !== this); this.parent = null; }
    setAttribute(name, value) { this.attributes[name] = String(value); }
    getAttribute(name) { return this.attributes[name]; }
    addEventListener() {} removeEventListener() {} setPointerCapture() {} releasePointerCapture() {} focus() {}
    get clientWidth() { return 800; } get clientHeight() { return 450; } get offsetWidth() { return 60; } get offsetHeight() { return 16; }
    getBoundingClientRect() { return { left: 0, top: 0, right: 800, bottom: 450, width: 800, height: 450 }; }
    getContext(kind) { return kind === '2d' ? new Proxy({ measureText: () => ({ width: 10 }) }, { get: (target, key) => (key in target ? target[key] : noop), set: () => true }) : null; }
    toDataURL() { return 'data:image/png;base64,'; }
  }
  const win = { devicePixelRatio: 1, requestAnimationFrame: () => 0, cancelAnimationFrame: noop, addEventListener: noop, removeEventListener: noop,
    getComputedStyle: () => ({ getPropertyValue: () => '', backgroundColor: '' }), matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop }) };
  const doc = { defaultView: win, activeElement: null, createElement: (tag) => new Node(tag), createTextNode: (text) => ({ textContent: text }) };
  const host = new Node('div');
  host.ownerDocument = doc;
  return host;
}

// 6ZZP: NAD301 is ordered; every atom of QT8302 is modelled in A and in B.
function site() {
  const structure = read('6ZZP');
  const nad = residueOf(structure, 'A', 'NAD', 301), qt8 = residueOf(structure, 'A', 'QT8', 302);
  const c4n = atomOf(structure, nad, 'C4N'), c5n = atomOf(structure, nad, 'C5N');
  const caeA = atomOf(structure, qt8, 'CAE', 'A'), caeB = atomOf(structure, qt8, 'CAE', 'B');
  return { structure, c4n, c5n, caeA, caeB, inA: Number(distance(c4n, caeA).toFixed(3)), inB: Number(distance(c4n, caeB).toFixed(3)) };
}

test('an atom is carried into another conformer by its twin, or not at all', () => {
  const { structure, c4n, caeA, caeB } = site();
  assert.deepEqual(V.remapAtoms(structure, [c4n.index, caeB.index], 'A'), [c4n.index, caeA.index]);
  assert.deepEqual(V.remapAtoms(structure, [c4n.index, caeA.index], 'A'), [c4n.index, caeA.index]);
  assert.deepEqual(V.remapAtoms(structure, [caeA.index, c4n.index], 'B'), [caeB.index, c4n.index]);
  // C2 is modelled only in B: it has no twin in A, so nothing is measured from a mix.
  const het = (serial, name, alt, x) => 'HETATM' + String(serial).padStart(5) + ' ' + ` ${name}`.padEnd(4) + alt + 'LIG A 401    '
    + [x, 0, 0].map((v) => v.toFixed(3).padStart(8)).join('') + '  0.50 20.00          ' + ' C';
  const partial = S.parse([het(1, 'C1', 'A', 0), het(2, 'C1', 'B', 0.3), het(3, 'C2', 'B', 1.5), 'END'].join('\n') + '\n', { filename: 'partial.pdb', id: 'PART' });
  const [, c1B, c2B] = partial.atoms.map((atom) => atom.index);
  assert.equal(V.remapAtoms(partial, [c1B, c2B], 'A'), null);
  assert.deepEqual(V.remapAtoms(partial, [c1B, c2B], 'B'), [c1B, c2B]);
});

test('the tool\'s measurement is made again in each conformer, marked recomputed away from its own, and set aside where it cannot be made', () => {
  const { structure, c4n, caeA, caeB, inA, inB } = site();
  assert.notEqual(inA, inB);
  const reports = [];
  const viewer = V.create(fakeHost(), { structure, conformer: 'B', renderer: 'canvas', onMeasure: (list, problem, aside) => reports.push({ list, problem, aside }) });
  viewer.measureAll([{ atoms: [c4n.index, caeB.index], origin: 'agent' }]);
  let [m] = viewer.measurements();
  assert.equal(m.reported, inB);
  assert.equal(m.origin, 'agent');
  assert.equal(m.recomputed, false, 'in its own conformer it is the tool\'s number');

  viewer.setConformer('A');
  [m] = viewer.measurements();
  assert.deepEqual(m.atoms, [c4n.index, caeA.index]);
  assert.equal(m.reported, inA);
  assert.equal(m.recomputed, true, 'the tool did not return this number');
  assert.deepEqual(m.toolAtoms, [c4n.index, caeB.index]);
  assert.equal(m.conformer, 'A');

  // None chosen: conformer A is drawn, and the disordered residue is not measured.
  viewer.setConformer(null);
  assert.equal(viewer.conformer, 'A');
  assert.deepEqual(viewer.measurements(), []);
  const { aside } = reports.at(-1);
  assert.equal(aside.length, 1);
  assert.equal(aside[0].origin, 'agent');
  assert.deepEqual(aside[0].labels, ['A/NAD301/C4N', 'A/QT8302/CAE.B']);
  assert.match(aside[0].reason, /A\/QT8302 has alternate locations; choose a conformer to measure it/);

  // Its own conformer back: the tool's number is back, unmarked.
  viewer.setConformer('B');
  [m] = viewer.measurements();
  assert.equal(m.reported, inB);
  assert.equal(m.recomputed, false);
  assert.deepEqual(reports.at(-1).aside, []);
  viewer.clearMeasurements();
  assert.deepEqual(reports.at(-1), { list: [], problem: undefined, aside: [] });
  viewer.destroy();
});

test('with no conformer chosen, an atom of a residue with alternate locations is not measured', () => {
  const { structure, c4n, c5n, caeA } = site();
  const reports = [];
  const viewer = V.create(fakeHost(), { structure, conformer: null, renderer: 'canvas', onMeasure: (list, problem) => reports.push({ list, problem }) });
  assert.equal(viewer.conformer, 'A', 'conformer A is drawn');
  assert.equal(viewer.measure([c4n.index, caeA.index], 'user'), null);
  assert.match(reports.at(-1).problem, /A\/QT8302 has alternate locations; choose a conformer to measure it/);
  const ordered = viewer.measure([c4n.index, c5n.index], 'user');
  assert.equal(ordered.reported, Number(distance(c4n, c5n).toFixed(3)), 'an ordered residue is measured as drawn');
  assert.equal(ordered.recomputed, undefined, 'a person\'s measurement is never the tool\'s');
  // Choosing the drawn conformer makes it measurable, with nothing redrawn.
  viewer.setConformer('A');
  assert.ok(viewer.measure([c4n.index, caeA.index], 'user'));
  viewer.destroy();
});

test('a view made again in another conformer replays every measurement in that conformer', () => {
  // As a parked card resumes after its conformer was changed: the replay
  // carries the atoms each measurement was made on, and the tool's own atoms.
  const { structure, c4n, caeA, caeB, inA } = site();
  const viewer = V.create(fakeHost(), { structure, conformer: 'A', renderer: 'canvas' });
  viewer.measureAll([
    { atoms: [c4n.index, caeB.index], origin: 'agent', toolAtoms: [c4n.index, caeB.index] },
    { atoms: [c4n.index, caeB.index], origin: 'user' },
  ]);
  const [tool, mine] = viewer.measurements();
  assert.deepEqual(tool.atoms, [c4n.index, caeA.index]);
  assert.equal(tool.reported, inA);
  assert.equal(tool.recomputed, true);
  assert.deepEqual(mine.atoms, [c4n.index, caeA.index]);
  assert.equal(mine.origin, 'user');
  viewer.destroy();
});
