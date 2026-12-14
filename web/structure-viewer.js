/* An interactive 3D view of a structure read by web/structure.js.
 *
 * It draws what the reader read and nothing it did not:
 *
 * - The cartoon follows the C-alpha atoms and breaks wherever residues are
 *   missing. A gap is never bridged by an invented trace.
 * - One conformer is drawn, for the whole model: a ligand is never shown in
 *   one alternate location beside a residue in another.
 * - Colour never carries identity alone. Chains, ligand roles and residues are
 *   labelled in the view and named in the legend, and the B-factor column is
 *   called pLDDT when the file says that is what it holds.
 *
 * Two layers: buildScene turns a structure into primitives (ribbons, spheres,
 * cylinders, labels) and is pure, so it can be tested without a browser; the
 * view draws them with WebGL (GLSL ES 1.00, so WebGL 1 and 2 both work) or,
 * where WebGL is unavailable, with a 2D canvas.
 */
(function (scope) {
  'use strict';

  const Structure = () => scope.EAgentStructure;

  // ---- vectors ---------------------------------------------------------------
  const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
  const add = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
  const mul = (a, k) => [a[0] * k, a[1] * k, a[2] * k];
  const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  const norm = a => Math.hypot(a[0], a[1], a[2]);
  const unit = a => { const l = norm(a); return l > 1e-12 ? [a[0] / l, a[1] / l, a[2] / l] : [0, 0, 0]; };
  const lerp = (a, b, t) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
  const at = atom => [atom.x, atom.y, atom.z];
  // A decimal rounded half away from zero at its decimal digits, not at the
  // binary fraction nearest them: 2.995 gives "3.00", as a reader would.
  const halfUp = (x, places) => {
    const scaled = Math.round(Number(`${Math.abs(x)}e${places}`));
    return (Math.sign(x) * Number(`${scaled}e-${places}`)).toFixed(places);
  };
  const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));
  const smoothstep = (e0, e1, x) => { const t = clamp((x - e0) / (e1 - e0), 0, 1); return t * t * (3 - 2 * t); };
  const anyPerpendicular = d => unit(cross(d, Math.abs(d[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0]));
  const heavy = atom => atom.element !== 'H' && atom.element !== 'D';

  // ---- colour ------------------------------------------------------------------
  // Categorical slots are taken in a fixed order and never cycled: a fourth
  // chain is "other", grey, and named by its label. The light and dark sets
  // were each checked for colour-vision-deficiency separation against their
  // surface; neither is an automatic inversion of the other.
  const PALETTES = Object.freeze({
    light: {
      background: '#f4f6f0', ink: '#16221e', chains: ['#257de0', '#f47230', '#00b894'], other: '#a3aba6',
      helix: '#257de0', strand: '#f47230', coil: '#a3aba6', cartoon: '#c5ccc8', nucleic: '#7d8782',
      substrate: '#00b894', cofactor: '#f2a600', proteinC: '#8c9590', ligandC: '#66706b',
      N: '#3050f8', O: '#ff0d0d', S: '#c9a100', P: '#e8740c', water: '#f06b6b', missing: '#d9dedb',
      ramp: ['#84b9f3', '#0e3d7e'],
    },
    dark: {
      background: '#16221e', ink: '#eef3f0', chains: ['#338ced', '#e76624', '#00a888'], other: '#5f6b66',
      helix: '#338ced', strand: '#e76624', coil: '#5f6b66', cartoon: '#4e5b55', nucleic: '#8a9590',
      substrate: '#00a888', cofactor: '#d28e05', proteinC: '#b8c2bc', ligandC: '#d6dcd8',
      N: '#6b8cff', O: '#ff5a7a', S: '#e8c22a', P: '#ff9a40', water: '#ff8fa3', missing: '#2c3833',
      ramp: ['#1757ac', '#b6d5f8'],
    },
  });
  // The AlphaFold DB bands, so a pLDDT colour reads the way it reads everywhere else.
  const PLDDT_BANDS = Object.freeze([[90, '#0053d6', 'Very high (pLDDT > 90)'], [70, '#65cbf3', 'Confident (70-90)'],
    [50, '#ffdb13', 'Low (50-70)'], [-Infinity, '#ff7d45', 'Very low (< 50)']]);
  const ELEMENT = Object.freeze({F: '#4fc44f', CL: '#2fb82f', BR: '#a62929', I: '#940094', SE: '#e08a00', FE: '#e06633',
    ZN: '#7d80b0', MG: '#3dbf3d', MN: '#9c7ac7', CA: '#4f9f4f', NA: '#ab5cf2', K: '#8f40d4', CU: '#c88033', CO: '#f090a0',
    NI: '#50d050', B: '#ffb5b5', SI: '#f0c8a0', AS: '#bd80e3', H: '#d0d0d0', D: '#d0d0d0'});

  const hexRgb = value => { const n = parseInt(String(value).slice(1), 16); return [(n >> 16 & 255) / 255, (n >> 8 & 255) / 255, (n & 255) / 255]; };
  // Interpolation in OKLab (Ottosson 2020), so a ramp's middle is as far from
  // each end as it looks.
  const toLinear = c => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  const toGamma = c => (c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055);
  function oklab([r, g, b]) {
    const [lr, lg, lb] = [toLinear(r), toLinear(g), toLinear(b)];
    const l = Math.cbrt(0.4122214708 * lr + 0.5363325363 * lg + 0.0514459929 * lb);
    const m = Math.cbrt(0.2119034982 * lr + 0.6806995451 * lg + 0.1073969566 * lb);
    const s = Math.cbrt(0.0883024619 * lr + 0.2817188376 * lg + 0.6299787005 * lb);
    return [0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s, 1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s,
      0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s];
  }
  function fromOklab([L, a, b]) {
    const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3, m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
    const s = (L - 0.0894841775 * a - 1.2914855480 * b) ** 3;
    return [4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s, -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
      -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s].map(c => clamp(toGamma(clamp(c, 0, 1)), 0, 1));
  }
  const ramp = (from, to, t) => fromOklab(lerp(oklab(hexRgb(from)), oklab(hexRgb(to)), clamp(t, 0, 1)));
  const toHex = rgb => '#' + rgb.map(c => Math.round(clamp(c, 0, 1) * 255).toString(16).padStart(2, '0')).join('');

  // ---- what to draw ---------------------------------------------------------------
  const PROFILE = Object.freeze({H: [1.25, 0.32], E: [1.05, 0.3], C: [0.3, 0.3]});
  const ARROW = 1.7;
  const NUCLEIC_TUBE = [0.6, 0.6];
  // Past this many polymer residues the cartoon passes once through each
  // residue, except within NEAR_FOCUS Å of a focus, where it keeps its curves.
  const LARGE_POLYMER = 40000;
  // Past this many protein chains, chains are not labelled one by one.
  const CHAIN_LABELS = 120;
  // The most cartoon lines the 2D fallback paints in one frame.
  const CANVAS_SEGMENTS = 40000;
  const NEAR_FOCUS = 30;
  const PROTEIN_BACKBONE = new Set(['N', 'CA', 'C', 'O', 'OXT']);
  const NUCLEIC_BACKBONE = new Set(['P', 'OP1', 'OP2', 'OP3', 'O1P', 'O2P', 'O3P', "O5'", "C5'", "C4'", "O4'", "C3'", "O3'", "C2'", "O2'", "C1'"]);
  const SCHEMES = Object.freeze(['chain', 'ss', 'bfactor', 'neutral']);

  function percentile(sorted, q) {
    if (!sorted.length) return null;
    const position = (sorted.length - 1) * q, low = Math.floor(position), high = Math.ceil(position);
    return sorted[low] + (sorted[high] - sorted[low]) * (position - low);
  }

  // The conformer to draw. A file with alternate locations is drawn in one of
  // them: the one asked for, else the first letter in the file. Which one is
  // always stated by the caller beside the view.
  function drawnConformer(structure, wanted) {
    if (!structure.altlocs || !structure.altlocs.length) return null;
    return structure.altlocs.includes(wanted) ? wanted : structure.altlocs[0];
  }

  // The same atoms in another conformer: an atom with an alternate location is
  // replaced by its twin (same residue, same name) in that one. null when a
  // twin is missing, so a measurement is never made from a mix.
  function remapAtoms(structure, atoms, letter) {
    const out = [];
    for (const a of atoms) {
      const atom = structure.atoms[a];
      if (!atom) return null;
      if (!atom.altloc || atom.altloc === letter) { out.push(a); continue; }
      const twin = structure.residues[atom.residue].atoms.find(b => structure.atoms[b].name === atom.name && structure.atoms[b].altloc === letter);
      if (twin === undefined) return null;
      out.push(twin);
    }
    return out;
  }

  function residueB(structure, residue, conformer) {
    let total = 0, count = 0;
    for (const a of residue.atoms) {
      const atom = structure.atoms[a];
      if (!['N', 'CA', 'C', 'O'].includes(atom.name) || atom.b === null || (atom.altloc && atom.altloc !== conformer)) continue;
      total += atom.b; count += 1;
    }
    return count ? total / count : null;
  }

  // Cartoon colour per residue, and the legend that names each colour.
  function colouring(structure, scheme, palette, conformer) {
    const polymerChains = structure.chains.filter(chain => chain.residues.some(r => ['protein', 'nucleic'].includes(structure.residues[r].kind)));
    const slot = new Map(polymerChains.map((chain, k) => [chain.id, k < palette.chains.length ? palette.chains[k] : palette.other]));
    const legend = [];
    let colour;
    if (scheme === 'chain') {
      colour = residue => slot.get(residue.chain) || palette.other;
      polymerChains.slice(0, palette.chains.length).forEach(chain => legend.push({label: `Chain ${chain.id || '(blank)'}`, color: slot.get(chain.id)}));
      const rest = polymerChains.slice(palette.chains.length).map(chain => chain.id);
      if (rest.length) legend.push({label: `Other chains (${rest.slice(0, 6).join(', ')}${rest.length > 6 ? ', ...' : ''})`, color: palette.other});
    } else if (scheme === 'ss') {
      colour = residue => (residue.kind !== 'protein' ? palette.nucleic : residue.ss === 'H' ? palette.helix : residue.ss === 'E' ? palette.strand : palette.coil);
      const source = structure.ssSource === 'file' ? 'as the file states it' : 'assigned in this browser from backbone hydrogen bonds';
      legend.push({label: 'Helix', color: palette.helix}, {label: 'Strand', color: palette.strand}, {label: 'Coil', color: palette.coil},
        {note: `Secondary structure ${source}.`});
    } else if (scheme === 'bfactor') {
      const plddt = structure.meta && structure.meta.bColumn === 'plddt';
      const values = new Map();
      for (const residue of structure.residues) if (residue.kind === 'protein' || residue.kind === 'nucleic') values.set(residue.index, residueB(structure, residue, conformer));
      if (plddt) {
        colour = residue => { const v = values.get(residue.index); return v === null || v === undefined ? palette.missing : PLDDT_BANDS.find(([floor]) => v > floor)[1]; };
        for (const [, color, label] of PLDDT_BANDS) legend.push({label, color});
        legend.push({note: 'The file states that its B-factor column holds pLDDT, the model\'s own confidence per residue.'});
      } else {
        const sorted = [...values.values()].filter(v => v !== null).sort((a, b) => a - b);
        const low = percentile(sorted, 0.05), high = percentile(sorted, 0.95);
        const span = high !== null && high > low ? high - low : 1;
        colour = residue => { const v = values.get(residue.index); return v === null || v === undefined ? palette.missing : toHex(ramp(palette.ramp[0], palette.ramp[1], (v - low) / span)); };
        if (sorted.length) {
          legend.push({ramp: [palette.ramp[0], palette.ramp[1]], from: low.toFixed(1), to: high.toFixed(1),
            label: structure.meta && structure.meta.bColumn === 'unknown' ? 'B-factor column (the file does not say what it holds)' : 'B-factor, A^2 (backbone mean; 5th to 95th percentile)'});
        } else legend.push({note: 'The file has no B-factor values.'});
      }
    } else {
      colour = residue => (residue.kind === 'nucleic' ? palette.nucleic : palette.cartoon);
    }
    return {colour, legend};
  }

  // Frames along one continuous stretch of chain: a Catmull-Rom spline through
  // the C-alpha (or phosphorus) atoms, oriented by the carbonyl oxygens.
  // `samples` points are taken from each residue to the next; `close`, where
  // given, marks the residues that keep the full six because they are near what
  // the view is centred on.
  function cartoonFrames(structure, segment, colourOf, samples, close = null) {
    const n = segment.trace.length;
    const residues = segment.residues.map(r => structure.residues[r]);
    const codes = residues.map(residue => (segment.kind === 'protein' ? residue.ss || 'C' : 'N'));
    let points = segment.trace.map(a => at(structure.atoms[a]));
    // A strand's C-alpha trace zigzags with the pleat; its ribbon follows the mean.
    points = points.map((p, k) => (codes[k] === 'E' && k > 0 && k < n - 1 && codes[k - 1] === 'E' && codes[k + 1] === 'E'
      ? mul(add(add(points[k - 1], mul(p, 2)), points[k + 1]), 0.25) : p));
    // A residue without its orienting atom (a C-alpha-only model has none) takes
    // the guide before it; those at the start of the segment take the first one found.
    const guides = [];
    for (let k = 0; k < n; k += 1) {
      const orient = segment.orient[k];
      let g = orient >= 0 ? unit(sub(at(structure.atoms[orient]), points[k])) : null;
      const before = guides.length ? guides[guides.length - 1] : null;
      if (!g || norm(g) === 0) g = before;
      else if (before && dot(g, before) < 0) g = mul(g, -1);
      guides.push(g);
    }
    if (!guides[0]) {
      const first = guides.find(Boolean) || anyPerpendicular(unit(sub(points[Math.min(1, n - 1)], points[0])));
      for (let k = 0; k < n && !guides[k]; k += 1) guides[k] = first;
    }
    const profile = code => (code === 'N' ? NUCLEIC_TUBE : PROFILE[code] || PROFILE.C);
    const P = k => (k < 0 ? sub(mul(points[0], 2), points[Math.min(1, n - 1)]) : k >= n ? sub(mul(points[n - 1], 2), points[Math.max(n - 2, 0)]) : points[k]);
    const frames = [];
    const push = (k, t, shape, extra = {}) => {
      const p0 = P(k - 1), p1 = P(k), p2 = P(k + 1), p3 = P(k + 2);
      const t2 = t * t, t3 = t2 * t;
      const p = [0, 1, 2].map(i => 0.5 * (2 * p1[i] + (-p0[i] + p2[i]) * t + (2 * p0[i] - 5 * p1[i] + 4 * p2[i] - p3[i]) * t2 + (-p0[i] + 3 * p1[i] - 3 * p2[i] + p3[i]) * t3));
      let tangent = unit([0, 1, 2].map(i => 0.5 * ((-p0[i] + p2[i]) + 2 * (2 * p0[i] - 5 * p1[i] + 4 * p2[i] - p3[i]) * t + 3 * (-p0[i] + 3 * p1[i] - 3 * p2[i] + p3[i]) * t2)));
      if (norm(tangent) === 0) tangent = unit(sub(p2, p1));
      const guide = unit(lerp(guides[k], guides[Math.min(k + 1, n - 1)], t));
      let normal = unit(sub(guide, mul(tangent, dot(guide, tangent))));
      if (norm(normal) === 0) normal = anyPerpendicular(tangent);
      const binormal = cross(tangent, normal);
      const residue = residues[t < 0.5 ? k : Math.min(k + 1, n - 1)];
      frames.push({p, t: tangent, n: normal, b: binormal, w: shape[0], h: shape[1], c: colourOf(residue), residue: residue.index, ...extra});
    };
    if (n === 1) return frames;
    for (let k = 0; k < n - 1; k += 1) {
      const here = codes[k], there = codes[k + 1];
      const arrow = here === 'E' && there !== 'E';
      if (arrow) {
        // The arrowhead: a flat back face, then a taper to the coil.
        const strand = profile('E'), coil = profile(there);
        push(k, 0, strand);
        push(k, 0, strand, {flat: true});
        push(k, 0, [ARROW, strand[1]], {flat: true});
        const steps = close && close(k) ? 6 : samples;
        for (let s = 0; s < steps; s += 1) {
          const t = s / steps;
          push(k, t, [ARROW + (coil[0] - ARROW) * t, strand[1] + (coil[1] - strand[1]) * t]);
        }
        continue;
      }
      const a = profile(here), b = profile(there);
      const steps = close && close(k) ? 6 : samples;
      for (let s = 0; s < steps; s += 1) {
        const t = s / steps, mix = here === there ? 0 : smoothstep(0.25, 0.75, t);
        push(k, t, [a[0] + (b[0] - a[0]) * mix, a[1] + (b[1] - a[1]) * mix]);
      }
    }
    push(n - 2, 1, profile(codes[n - 1]));
    return frames;
  }

  function elementColour(element, palette) {
    if (element === 'N' || element === 'O' || element === 'S' || element === 'P') return palette[element];
    return ELEMENT[element] || '#c86fc8';
  }

  // Residues to draw atom by atom: the focus and its pocket, or every ligand.
  function detailResidues(structure, {focus, radius, conformer, extra}) {
    const S = Structure();
    const out = new Map();
    const add = (r, why) => { if (!out.has(r)) out.set(r, why); };
    if (focus && focus.length) {
      for (const r of focus) add(r, 'focus');
      for (const entry of S.neighbourhood(structure, focus, {radius, altloc: conformer, includeWater: true})) add(entry.residue, 'pocket');
    } else {
      for (const residue of structure.residues) if (residue.kind === 'ligand' || residue.kind === 'ion') add(residue.index, 'ligand');
    }
    for (const r of extra || []) add(r, 'extra');
    return out;
  }

  function buildScene(structure, options = {}, palette = PALETTES.dark) {
    const S = Structure();
    if (!S) throw new Error('The structure reader is not loaded.');
    const conformer = drawnConformer(structure, options.conformer);
    // Automatic colour: neutral round a focus; otherwise by chain, unless there
    // are more chains than colours could tell apart, when the secondary
    // structure is what a whole assembly can show.
    const polymerChainCount = () => structure.chains.filter(chain => chain.residues.some(r => ['protein', 'nucleic'].includes(structure.residues[r].kind))).length;
    const scheme = SCHEMES.includes(options.scheme) ? options.scheme
      : options.focus && options.focus.length ? 'neutral' : polymerChainCount() > CHAIN_LABELS ? 'ss' : 'chain';
    const focus = (options.focus || []).filter(r => Number.isInteger(r) && structure.residues[r]);
    const roles = options.roles || {};
    const keep = atom => heavy(atom) && (!atom.altloc || atom.altloc === conformer);
    let polymerResidues = 0;
    for (const residue of structure.residues) if (residue.kind === 'protein' || residue.kind === 'nucleic') polymerResidues += 1;
    // Fewer points along the cartoon as the polymer grows: an assembly of
    // hundreds of thousands of residues is drawn through its C-alpha atoms.
    const samples = polymerResidues > LARGE_POLYMER ? 1 : polymerResidues > 6000 ? 2 : polymerResidues > 2500 ? 3 : polymerResidues > 1200 ? 4 : 6;
    // Round a focus, where the view starts close in, the cartoon keeps its
    // curves: residues within 30 Å of the focus take the full six points.
    let close = null;
    if (samples < 6 && focus.length) {
      let x = 0, y = 0, z = 0, count = 0;
      for (const r of focus) for (const a of structure.residues[r].atoms) {
        const atom = structure.atoms[a];
        if (keep(atom)) { x += atom.x; y += atom.y; z += atom.z; count += 1; }
      }
      if (count) {
        x /= count; y /= count; z /= count;
        close = segment => k => {
          const atom = structure.atoms[segment.trace[k]];
          return (atom.x - x) ** 2 + (atom.y - y) ** 2 + (atom.z - z) ** 2 < NEAR_FOCUS * NEAR_FOCUS;
        };
      }
    }
    const {colour, legend} = colouring(structure, scheme, palette, conformer);
    const ribbons = [], spheres = [], cylinders = [], labels = [], lone = [];
    const pickable = [];
    for (const segment of S.segments(structure, conformer)) {
      if (segment.trace.length === 1) {
        const atom = structure.atoms[segment.trace[0]];
        spheres.push({p: at(atom), r: 0.45, c: colour(structure.residues[segment.residues[0]]), atom: atom.index});
        lone.push(segment.residues[0]);
      } else {
        ribbons.push({chain: segment.chain, kind: segment.kind, frames: cartoonFrames(structure, segment, colour, samples, close && close(segment))});
      }
      for (const a of segment.trace) pickable.push(a);
    }
    const detail = detailResidues(structure, {focus, radius: options.radius || 5, conformer, extra: options.extra});
    const atoms = [];
    for (const [r] of detail) for (const a of structure.residues[r].atoms) if (keep(structure.atoms[a])) atoms.push(a);
    const roleOf = r => (r === roles.substrate ? 'substrate' : r === roles.cofactor ? 'cofactor' : '');
    const showRoles = focus.length > 0;
    const carbon = atom => {
      const residue = structure.residues[atom.residue];
      const role = showRoles ? roleOf(residue.index) : '';
      if (role) return palette[role];
      return residue.kind === 'protein' || residue.kind === 'nucleic' ? palette.proteinC : palette.ligandC;
    };
    const atomColour = atom => (atom.element === 'C' ? carbon(atom) : elementColour(atom.element, palette));
    const kindOf = atom => structure.residues[atom.residue].kind;
    for (const a of atoms) {
      const atom = structure.atoms[a], kind = kindOf(atom);
      const radius = kind === 'water' ? 0.3 : kind === 'ion' ? 0.65 : kind === 'protein' || kind === 'nucleic' ? 0.14 : 0.27;
      spheres.push({p: at(atom), r: radius, c: kind === 'water' ? palette.water : atomColour(atom), atom: a});
      pickable.push(a);
    }
    for (const [a, b] of S.bonds(structure, atoms)) {
      const x = structure.atoms[a], y = structure.atoms[b];
      const polymer = ['protein', 'nucleic'].includes(kindOf(x)) && ['protein', 'nucleic'].includes(kindOf(y));
      const r = polymer ? 0.14 : 0.16;
      const p = at(x), q = at(y), mid = lerp(p, q, 0.5), cx = atomColour(x), cy = atomColour(y);
      if (cx === cy) cylinders.push({a: p, b: q, r, c: cx});
      else { cylinders.push({a: p, b: mid, r, c: cx}); cylinders.push({a: mid, b: q, r, c: cy}); }
    }
    // Labels name what colour alone would not.
    const centroidOf = list => {
      let x = 0, y = 0, z = 0;
      for (const a of list) { const atom = structure.atoms[a]; x += atom.x; y += atom.y; z += atom.z; }
      return [x / list.length, y / list.length, z / list.length];
    };
    const multipleChains = structure.chains.length > 1;
    const short = residue => `${multipleChains ? residue.chain + ' · ' : ''}${residue.resname}${residue.resseq}${residue.icode}`;
    const pocketLabels = [], ligandLabels = [];
    for (const [r, why] of detail) {
      const residue = structure.residues[r];
      const own = residue.atoms.filter(a => keep(structure.atoms[a]));
      if (!own.length) continue;
      if (residue.kind === 'ligand' || residue.kind === 'ion' || why === 'focus' || why === 'extra') {
        const role = showRoles ? roleOf(r) : '';
        ligandLabels.push({p: centroidOf(own), text: short(residue) + (role ? ` · ${role}` : ''), kind: role || (residue.kind === 'ion' ? 'ion' : 'ligand'),
          residue: r, atoms: own.length <= 40 ? own : undefined, weight: (role || why === 'focus' || why === 'extra' ? 1000 : 0) + own.length});
      } else if (residue.kind === 'protein' || residue.kind === 'nucleic') {
        // Named at its side chain, or a nucleotide at its base, away from the backbone.
        const backbone = residue.kind === 'protein' ? PROTEIN_BACKBONE : NUCLEIC_BACKBONE;
        const side = own.filter(a => !backbone.has(structure.atoms[a].name));
        pocketLabels.push({p: centroidOf(side.length ? side : own), text: S.residueName(residue) + (multipleChains ? ` (${residue.chain})` : ''), kind: 'residue', residue: r});
      }
    }
    // Many small ligands (glycerol, sulfate) would bury the view in names: the
    // largest twelve are named here, and every one is listed beside the view.
    ligandLabels.sort((x, y) => y.weight - x.weight);
    labels.push(...ligandLabels.slice(0, 12).map(({weight, ...label}) => label));
    if (focus.length) {
      // The nearest few residues are named; every one of them is listed beside the view.
      const distanceOf = new Map(S.neighbourhood(structure, focus, {radius: options.radius || 5, altloc: conformer}).map(e => [e.residue, e.distance]));
      pocketLabels.sort((x, y) => (distanceOf.get(x.residue) || 99) - (distanceOf.get(y.residue) || 99));
      labels.push(...pocketLabels.slice(0, options.residueLabels || 8));
    } else if (multipleChains) {
      // A chain's label sits on its outermost C-alpha, where it can be seen. An
      // assembly of more chains than can be told apart by name is not labelled
      // chain by chain; the legend says so, and pointing at a residue names it.
      const named = structure.chains.filter(chain => chain.residues.some(r => structure.residues[r].kind === 'protein'));
      if (named.length > CHAIN_LABELS) {
        legend.push({note: `${named.length} protein chains: too many to name each in the view. Point at a residue, or tap it, to see its chain.`});
      } else {
        const all = structure.atoms.filter(atom => atom.name === 'CA' && keep(atom));
        const middle = all.length ? centroidOf(all.map(atom => atom.index)) : [0, 0, 0];
        for (const chain of named) {
          const cas = chain.residues.map(r => structure.residues[r]).filter(residue => residue.kind === 'protein')
            .map(residue => residue.atoms.map(a => structure.atoms[a]).find(atom => atom.name === 'CA' && keep(atom))).filter(Boolean);
          if (!cas.length) continue;
          const far = cas.reduce((best, atom) => (norm(sub(at(atom), middle)) > norm(sub(at(best), middle)) ? atom : best), cas[0]);
          labels.push({p: at(far), text: `Chain ${chain.id}`, kind: 'chain'});
        }
      }
    }
    // Where to look. For a focus: centred on the atoms named as its centre (the
    // reaction centre) or on the focus residues, wide enough for the focus and
    // the first shell around it. Otherwise: the whole polymer.
    const lookAt = focus.length ? atoms : structure.atoms.filter(atom => atom.name === 'CA' && keep(atom)).map(atom => atom.index);
    const basis = lookAt.length ? lookAt : structure.atoms.filter(keep).map(atom => atom.index);
    const focusAtoms = atoms.filter(a => focus.includes(structure.atoms[a].residue));
    const centreAtoms = (options.centerAtoms || []).filter(a => structure.atoms[a] && keep(structure.atoms[a]));
    const center = centroidOf(centreAtoms.length ? centreAtoms : focusAtoms.length ? focusAtoms : basis.length ? basis : [0]);
    const reach = list => {
      let most = 0;
      for (const a of list) {
        const atom = structure.atoms[a];
        const d = Math.hypot(atom.x - center[0], atom.y - center[1], atom.z - center[2]);
        if (d > most) most = d;
      }
      return most;
    };
    const radius = !focus.length ? Math.max(4, reach(basis)) + 2
      : centreAtoms.length ? clamp(reach(centreAtoms) + 8, 9, 14) : clamp(reach(focusAtoms) + 5, 9, Math.max(9, reach(basis) + 1.5));
    const guard = new Set(centreAtoms);
    for (const r of [...focus, ...(showRoles && detail.has(roles.substrate) ? [roles.substrate] : [])]) {
      const own = structure.residues[r].atoms.filter(a => keep(structure.atoms[a]));
      if (own.length <= 40) for (const a of own) guard.add(a);
    }
    const roleLegend = [];
    if (showRoles) {
      // A role is in the legend only when its residue is drawn.
      if (detail.has(roles.substrate)) roleLegend.push({label: 'Substrate carbon', color: palette.substrate});
      if (detail.has(roles.cofactor)) roleLegend.push({label: 'Cofactor carbon', color: palette.cofactor});
      roleLegend.push({label: 'Protein carbon', color: palette.proteinC});
      if (detail.size && [...detail.keys()].some(r => structure.residues[r].kind === 'ligand' && !roleOf(r))) roleLegend.push({label: 'Other ligand carbon', color: palette.ligandC});
    } else if (atoms.length) roleLegend.push({label: 'Ligand carbon', color: palette.ligandC});
    if (atoms.length) {
      const elements = new Set(atoms.map(a => structure.atoms[a].element));
      for (const element of ['N', 'O', 'S', 'P']) if (elements.has(element)) roleLegend.push({label: {N: 'Nitrogen', O: 'Oxygen', S: 'Sulfur', P: 'Phosphorus'}[element], color: palette[element]});
      if ([...detail.keys()].some(r => structure.residues[r].kind === 'water')) roleLegend.push({label: 'Water oxygen', color: palette.water});
    }
    return {
      conformer, scheme, center, radius, focused: focus.length > 0, ribbons, spheres, cylinders, labels, pickable: [...new Set(pickable)],
      detail: [...detail.keys()], legend: [...legend, ...roleLegend], lone, guard: [...guard],
      orientation: principalAxes(structure, basis),
    };
  }

  // Principal axes of a set of atoms (Jacobi eigen-decomposition of the
  // covariance), largest first. The view starts with the largest spread across
  // the screen and the smallest along the line of sight.
  function principalAxes(structure, indices) {
    if (indices.length < 3) return [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
    const c = [0, 0, 0];
    for (const a of indices) { const atom = structure.atoms[a]; c[0] += atom.x; c[1] += atom.y; c[2] += atom.z; }
    c[0] /= indices.length; c[1] /= indices.length; c[2] /= indices.length;
    const m = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
    for (const a of indices) {
      const atom = structure.atoms[a], d = [atom.x - c[0], atom.y - c[1], atom.z - c[2]];
      for (let i = 0; i < 3; i += 1) for (let j = 0; j < 3; j += 1) m[i][j] += d[i] * d[j];
    }
    const v = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
    for (let sweep = 0; sweep < 32; sweep += 1) {
      let off = 0;
      for (let p = 0; p < 2; p += 1) for (let q = p + 1; q < 3; q += 1) off += m[p][q] * m[p][q];
      if (off < 1e-18) break;
      for (let p = 0; p < 2; p += 1) {
        for (let q = p + 1; q < 3; q += 1) {
          if (Math.abs(m[p][q]) < 1e-15) continue;
          const theta = (m[q][q] - m[p][p]) / (2 * m[p][q]);
          const t = Math.sign(theta || 1) / (Math.abs(theta) + Math.sqrt(theta * theta + 1));
          const cs = 1 / Math.sqrt(t * t + 1), sn = t * cs;
          for (let k = 0; k < 3; k += 1) {
            const mkp = m[k][p], mkq = m[k][q];
            m[k][p] = cs * mkp - sn * mkq; m[k][q] = sn * mkp + cs * mkq;
          }
          for (let k = 0; k < 3; k += 1) {
            const mpk = m[p][k], mqk = m[q][k];
            m[p][k] = cs * mpk - sn * mqk; m[q][k] = sn * mpk + cs * mqk;
          }
          for (let k = 0; k < 3; k += 1) {
            const vkp = v[k][p], vkq = v[k][q];
            v[k][p] = cs * vkp - sn * vkq; v[k][q] = sn * vkp + cs * vkq;
          }
        }
      }
    }
    const order = [0, 1, 2].sort((i, j) => m[j][j] - m[i][i]);
    const axes = order.map(i => unit([v[0][i], v[1][i], v[2][i]]));
    if (dot(cross(axes[0], axes[1]), axes[2]) < 0) axes[2] = mul(axes[2], -1);
    return axes;
  }

  // ---- quaternions ([x, y, z, w]) ---------------------------------------------------
  const quat = {
    identity: () => [0, 0, 0, 1],
    axisAngle(axis, angle) { const n = unit(axis), s = Math.sin(angle / 2); return [n[0] * s, n[1] * s, n[2] * s, Math.cos(angle / 2)]; },
    mul: (a, b) => [a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1], a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0],
      a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3], a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2]],
    normalize(q) { const l = Math.hypot(...q) || 1; return q.map(x => x / l); },
    // Row-major 3x3.
    matrix([x, y, z, w]) {
      return [1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w),
        2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w),
        2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y)];
    },
    // The rotation taking the rows of a row-major matrix (an orthonormal basis) onto x, y and z.
    fromBasis(axes) {
      const [r0, r1, r2] = axes;
      const m00 = r0[0], m01 = r0[1], m02 = r0[2], m10 = r1[0], m11 = r1[1], m12 = r1[2], m20 = r2[0], m21 = r2[1], m22 = r2[2];
      const trace = m00 + m11 + m22;
      let q;
      if (trace > 0) { const s = Math.sqrt(trace + 1) * 2; q = [(m21 - m12) / s, (m02 - m20) / s, (m10 - m01) / s, 0.25 * s]; }
      else if (m00 > m11 && m00 > m22) { const s = Math.sqrt(1 + m00 - m11 - m22) * 2; q = [0.25 * s, (m01 + m10) / s, (m02 + m20) / s, (m21 - m12) / s]; }
      else if (m11 > m22) { const s = Math.sqrt(1 + m11 - m00 - m22) * 2; q = [(m01 + m10) / s, 0.25 * s, (m12 + m21) / s, (m02 - m20) / s]; }
      else { const s = Math.sqrt(1 + m22 - m00 - m11) * 2; q = [(m02 + m20) / s, (m12 + m21) / s, 0.25 * s, (m10 - m01) / s]; }
      return quat.normalize(q);
    },
  };

  // ---- triangles --------------------------------------------------------------------
  // Meshes are split into chunks of at most 65535 vertices so 16-bit indices
  // work on every WebGL implementation.
  class Mesh {
    constructor() { this.chunks = []; this.open(); }
    open() { this.current = {v: new Float32Array(9 * 8192), i: new Uint16Array(3 * 16384), nv: 0, ni: 0}; this.chunks.push(this.current); }
    reserve(vertices, indices) {
      if (vertices > 65535) throw new Error('one primitive exceeds a mesh chunk');
      if (this.current.nv + vertices > 65535) this.open();
      const chunk = this.current;
      if ((chunk.nv + vertices) * 9 > chunk.v.length) { const v = new Float32Array(Math.max(chunk.v.length * 2, (chunk.nv + vertices) * 9)); v.set(chunk.v); chunk.v = v; }
      if (chunk.ni + indices > chunk.i.length) { const i = new Uint16Array(Math.max(chunk.i.length * 2, chunk.ni + indices)); i.set(chunk.i); chunk.i = i; }
      return chunk.nv;
    }
    vertex(p, n, c) {
      const chunk = this.current, o = chunk.nv * 9;
      chunk.v[o] = p[0]; chunk.v[o + 1] = p[1]; chunk.v[o + 2] = p[2];
      chunk.v[o + 3] = n[0]; chunk.v[o + 4] = n[1]; chunk.v[o + 5] = n[2];
      chunk.v[o + 6] = c[0]; chunk.v[o + 7] = c[1]; chunk.v[o + 8] = c[2];
      chunk.nv += 1;
    }
    triangle(a, b, c) { const chunk = this.current; chunk.i[chunk.ni] = a; chunk.i[chunk.ni + 1] = b; chunk.i[chunk.ni + 2] = c; chunk.ni += 3; }
  }

  function icosphere(level) {
    const t = (1 + Math.sqrt(5)) / 2;
    const verts = [[-1, t, 0], [1, t, 0], [-1, -t, 0], [1, -t, 0], [0, -1, t], [0, 1, t], [0, -1, -t], [0, 1, -t], [t, 0, -1], [t, 0, 1], [-t, 0, -1], [-t, 0, 1]].map(unit);
    let faces = [[0, 11, 5], [0, 5, 1], [0, 1, 7], [0, 7, 10], [0, 10, 11], [1, 5, 9], [5, 11, 4], [11, 10, 2], [10, 7, 6], [7, 1, 8],
      [3, 9, 4], [3, 4, 2], [3, 2, 6], [3, 6, 8], [3, 8, 9], [4, 9, 5], [2, 4, 11], [6, 2, 10], [8, 6, 7], [9, 8, 1]];
    for (let l = 0; l < level; l += 1) {
      const cache = new Map(), next = [];
      const mid = (a, b) => {
        const key = a < b ? `${a},${b}` : `${b},${a}`;
        if (!cache.has(key)) { cache.set(key, verts.length); verts.push(unit(add(verts[a], verts[b]))); }
        return cache.get(key);
      };
      for (const [a, b, c] of faces) { const ab = mid(a, b), bc = mid(b, c), ca = mid(c, a); next.push([a, ab, ca], [b, bc, ab], [c, ca, bc], [ab, bc, ca]); }
      faces = next;
    }
    return {verts, faces};
  }
  const SPHERES = [icosphere(1), icosphere(2)];

  function tessellate(scene) {
    const mesh = new Mesh();
    const rgb = new Map();
    const colourOf = value => { if (!rgb.has(value)) rgb.set(value, hexRgb(value)); return rgb.get(value); };
    const frameCount = scene.ribbons.reduce((total, ribbon) => total + ribbon.frames.length, 0);
    const ring = frameCount > 200000 ? 6 : frameCount > 60000 ? 8 : 12;
    for (const ribbon of scene.ribbons) {
      const frames = ribbon.frames;
      if (frames.length < 2) continue;
      // Rings in batches that fit a chunk; each batch repeats the ring it ends on.
      let start = 0;
      const perBatch = Math.floor(60000 / ring) - 2;
      while (start < frames.length - 1) {
        const end = Math.min(frames.length - 1, start + perBatch);
        const count = end - start + 1;
        const capStart = start === 0, capEnd = end === frames.length - 1;
        const base = mesh.reserve(count * ring + (capStart ? ring + 1 : 0) + (capEnd ? ring + 1 : 0), (count - 1) * ring * 6 + (capStart ? ring * 3 : 0) + (capEnd ? ring * 3 : 0));
        for (let f = start; f <= end; f += 1) {
          const frame = frames[f], c = colourOf(frame.c);
          for (let j = 0; j < ring; j += 1) {
            const angle = 2 * Math.PI * j / ring, cos = Math.cos(angle), sin = Math.sin(angle);
            const p = add(frame.p, add(mul(frame.n, frame.w * cos), mul(frame.b, frame.h * sin)));
            const normal = frame.flat ? mul(frame.t, -1) : unit(add(mul(frame.n, frame.h * cos), mul(frame.b, frame.w * sin)));
            mesh.vertex(p, normal, c);
          }
        }
        for (let f = 0; f < count - 1; f += 1) {
          for (let j = 0; j < ring; j += 1) {
            const a = base + f * ring + j, b = base + f * ring + (j + 1) % ring, c = a + ring, d = b + ring;
            mesh.triangle(a, c, b); mesh.triangle(b, c, d);
          }
        }
        let next = base + count * ring;
        const cap = (frame, outward, first) => {
          const c = colourOf(frame.c), centre = next;
          mesh.vertex(frame.p, outward, c);
          for (let j = 0; j < ring; j += 1) {
            const angle = 2 * Math.PI * j / ring;
            mesh.vertex(add(frame.p, add(mul(frame.n, frame.w * Math.cos(angle)), mul(frame.b, frame.h * Math.sin(angle)))), outward, c);
          }
          for (let j = 0; j < ring; j += 1) {
            const a = centre + 1 + j, b = centre + 1 + (j + 1) % ring;
            if (first) mesh.triangle(centre, b, a); else mesh.triangle(centre, a, b);
          }
          next += ring + 1;
        };
        if (capStart) cap(frames[0], mul(frames[0].t, -1), true);
        if (capEnd) cap(frames[frames.length - 1], frames[frames.length - 1].t, false);
        start = end;
      }
    }
    for (const sphere of scene.spheres) {
      const shape = sphere.r >= 0.25 ? SPHERES[1] : SPHERES[0];
      const base = mesh.reserve(shape.verts.length, shape.faces.length * 3), c = colourOf(sphere.c);
      for (const v of shape.verts) mesh.vertex(add(sphere.p, mul(v, sphere.r)), v, c);
      for (const [a, b, d] of shape.faces) mesh.triangle(base + a, base + b, base + d);
    }
    const tube = (a, b, r, c, sides = 10) => {
      const axis = sub(b, a), length = norm(axis);
      if (length < 1e-6) return;
      const d = mul(axis, 1 / length), u = anyPerpendicular(d), w = cross(d, u);
      const base = mesh.reserve(sides * 2, sides * 6), rgbc = colourOf(c);
      for (const end of [a, b]) {
        for (let j = 0; j < sides; j += 1) {
          const angle = 2 * Math.PI * j / sides, n = add(mul(u, Math.cos(angle)), mul(w, Math.sin(angle)));
          mesh.vertex(add(end, mul(n, r)), n, rgbc);
        }
      }
      for (let j = 0; j < sides; j += 1) {
        const p = base + j, q = base + (j + 1) % sides;
        mesh.triangle(p, q, p + sides); mesh.triangle(q, q + sides, p + sides);
      }
    };
    for (const cylinder of scene.cylinders) {
      if (!cylinder.dashed) { tube(cylinder.a, cylinder.b, cylinder.r, cylinder.c); continue; }
      const length = norm(sub(cylinder.b, cylinder.a)), dash = 0.28, gap = 0.2;
      for (let s = 0; s < length; s += dash + gap) {
        tube(lerp(cylinder.a, cylinder.b, s / length), lerp(cylinder.a, cylinder.b, Math.min(1, (s + dash) / length)), cylinder.r, cylinder.c, 6);
      }
    }
    return mesh.chunks.filter(chunk => chunk.ni > 0);
  }

  // ---- WebGL ---------------------------------------------------------------------------
  const VERTEX = `
attribute vec3 aPos; attribute vec3 aNormal; attribute vec3 aColor;
uniform mat3 uRot; uniform vec3 uCenter; uniform vec3 uOffset; uniform mat4 uProj;
varying vec3 vNormal; varying vec3 vColor; varying vec3 vView;
void main() {
  vec3 p = uRot * (aPos - uCenter) + uOffset;
  vView = -p; vNormal = uRot * aNormal; vColor = aColor;
  gl_Position = uProj * vec4(p, 1.0);
}`;
  const FRAGMENT = `
precision mediump float;
varying vec3 vNormal; varying vec3 vColor; varying vec3 vView;
uniform vec3 uFog; uniform vec2 uFogRange;
void main() {
  vec3 n = normalize(vNormal);
  vec3 v = normalize(vView);
  if (dot(n, v) < 0.0) n = -n;
  vec3 l = normalize(vec3(0.35, 0.45, 1.0));
  float diffuse = max(dot(n, l), 0.0);
  float rim = pow(1.0 - max(dot(n, v), 0.0), 3.0);
  float specular = pow(max(dot(n, normalize(l + v)), 0.0), 48.0);
  vec3 colour = vColor * (0.34 + 0.66 * diffuse) + vec3(0.22) * specular - vec3(0.06) * rim;
  float fog = clamp((length(vView) - uFogRange.x) / max(uFogRange.y - uFogRange.x, 0.001), 0.0, 1.0);
  gl_FragColor = vec4(mix(colour, uFog, fog * 0.78), 1.0);
}`;

  function glRenderer(canvas) {
    const options = {antialias: true, alpha: false, depth: true, preserveDrawingBuffer: false, powerPreference: 'default'};
    let gl = null;
    try { gl = canvas.getContext('webgl2', options) || canvas.getContext('webgl', options) || canvas.getContext('experimental-webgl', options); } catch (_) { gl = null; }
    if (!gl) return null;
    let program = null, attributes = {}, uniforms = {}, buffers = [];
    function compile(type, source) {
      const shader = gl.createShader(type);
      gl.shaderSource(shader, source);
      gl.compileShader(shader);
      if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS) && !gl.isContextLost()) throw new Error('WebGL shader: ' + gl.getShaderInfoLog(shader));
      return shader;
    }
    function init() {
      program = gl.createProgram();
      gl.attachShader(program, compile(gl.VERTEX_SHADER, VERTEX));
      gl.attachShader(program, compile(gl.FRAGMENT_SHADER, FRAGMENT));
      gl.linkProgram(program);
      if (!gl.getProgramParameter(program, gl.LINK_STATUS) && !gl.isContextLost()) throw new Error('WebGL program: ' + gl.getProgramInfoLog(program));
      attributes = {pos: gl.getAttribLocation(program, 'aPos'), normal: gl.getAttribLocation(program, 'aNormal'), color: gl.getAttribLocation(program, 'aColor')};
      uniforms = Object.fromEntries(['uRot', 'uCenter', 'uOffset', 'uProj', 'uFog', 'uFogRange'].map(name => [name, gl.getUniformLocation(program, name)]));
      gl.enable(gl.DEPTH_TEST);
      gl.disable(gl.CULL_FACE);
    }
    init();
    // Buffers by layer: the structure ('base') and what is drawn over it ('overlay').
    const layers = {base: [], overlay: []};
    function upload(chunks, _scene, layer = 'base') {
      for (const buffer of layers[layer]) { gl.deleteBuffer(buffer.vertices); gl.deleteBuffer(buffer.indices); }
      layers[layer] = chunks.map(chunk => {
        const vertices = gl.createBuffer(), indices = gl.createBuffer();
        gl.bindBuffer(gl.ARRAY_BUFFER, vertices);
        gl.bufferData(gl.ARRAY_BUFFER, chunk.v.subarray(0, chunk.nv * 9), gl.STATIC_DRAW);
        gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, indices);
        gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, chunk.i.subarray(0, chunk.ni), gl.STATIC_DRAW);
        return {vertices, indices, count: chunk.ni};
      });
      buffers = [...layers.base, ...layers.overlay];
    }
    function draw(view) {
      gl.viewport(0, 0, canvas.width, canvas.height);
      const bg = view.background;
      gl.clearColor(bg[0], bg[1], bg[2], 1);
      gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
      if (!buffers.length) return;
      gl.useProgram(program);
      const r = view.rotation;
      // WebGL takes column-major matrices; r is row-major.
      gl.uniformMatrix3fv(uniforms.uRot, false, new Float32Array([r[0], r[3], r[6], r[1], r[4], r[7], r[2], r[5], r[8]]));
      gl.uniform3fv(uniforms.uCenter, new Float32Array(view.center));
      gl.uniform3fv(uniforms.uOffset, new Float32Array(view.offset));
      gl.uniformMatrix4fv(uniforms.uProj, false, new Float32Array(view.projection));
      gl.uniform3fv(uniforms.uFog, new Float32Array(bg));
      gl.uniform2fv(uniforms.uFogRange, new Float32Array(view.fog));
      for (const buffer of buffers) {
        gl.bindBuffer(gl.ARRAY_BUFFER, buffer.vertices);
        gl.enableVertexAttribArray(attributes.pos);
        gl.vertexAttribPointer(attributes.pos, 3, gl.FLOAT, false, 36, 0);
        gl.enableVertexAttribArray(attributes.normal);
        gl.vertexAttribPointer(attributes.normal, 3, gl.FLOAT, false, 36, 12);
        gl.enableVertexAttribArray(attributes.color);
        gl.vertexAttribPointer(attributes.color, 3, gl.FLOAT, false, 36, 24);
        gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, buffer.indices);
        gl.drawElements(gl.TRIANGLES, buffer.count, gl.UNSIGNED_SHORT, 0);
      }
    }
    return {
      kind: 'webgl', gl, upload, draw,
      restore() { buffers = []; layers.base = []; layers.overlay = []; init(); },
      lost: () => gl.isContextLost(),
      release() {
        for (const buffer of buffers) { gl.deleteBuffer(buffer.vertices); gl.deleteBuffer(buffer.indices); }
        buffers = []; layers.base = []; layers.overlay = [];
        const extension = gl.getExtension('WEBGL_lose_context');
        if (extension) extension.loseContext();
      },
    };
  }

  // Without WebGL the same scene is drawn flat: the cartoon as a line along its
  // frames, atoms as discs and bonds as lines, painted back to front.
  function canvasRenderer(canvas) {
    const context = canvas.getContext('2d');
    if (!context) return null;
    let scene = null;
    return {
      kind: 'canvas',
      upload(_, s) { scene = s; },
      draw(view) {
        const {width, height} = canvas;
        context.fillStyle = toHex(view.background);
        context.fillRect(0, 0, width, height);
        if (!scene) return;
        const items = [];
        const scale = view.pixelsPerAngstrom;
        // A 2D canvas paints each line on its own, so a large cartoon is drawn
        // through every few frames rather than every one.
        const frames = scene.ribbons.reduce((total, ribbon) => total + ribbon.frames.length, 0);
        const stride = Math.max(1, Math.ceil(frames / CANVAS_SEGMENTS));
        for (const ribbon of scene.ribbons) {
          const last = ribbon.frames.length - 1;
          for (let f = 0; f < last; f += stride) {
            const g = Math.min(last, f + stride);
            const a = view.project(ribbon.frames[f].p), b = view.project(ribbon.frames[g].p);
            if (a && b) items.push({z: (a.z + b.z) / 2, line: [a, b], width: Math.max(1, ribbon.frames[g].w * scale * 0.9), color: ribbon.frames[g].c});
          }
        }
        for (const cylinder of scene.cylinders) {
          const a = view.project(cylinder.a), b = view.project(cylinder.b);
          if (a && b) items.push({z: (a.z + b.z) / 2, line: [a, b], width: Math.max(1, cylinder.r * 2 * scale), color: cylinder.c, dashed: cylinder.dashed});
        }
        for (const sphere of scene.spheres) {
          const p = view.project(sphere.p);
          if (p) items.push({z: p.z, disc: p, radius: Math.max(1, sphere.r * scale), color: sphere.c});
        }
        items.sort((x, y) => y.z - x.z);
        context.lineCap = 'round';
        for (const item of items) {
          context.globalAlpha = 1 - 0.7 * clamp((item.z - view.fog[0]) / Math.max(view.fog[1] - view.fog[0], 0.001), 0, 1);
          if (item.line) {
            context.strokeStyle = item.color;
            context.lineWidth = item.width;
            context.setLineDash(item.dashed ? [4, 3] : []);
            context.beginPath(); context.moveTo(item.line[0].x, item.line[0].y); context.lineTo(item.line[1].x, item.line[1].y); context.stroke();
          } else {
            context.fillStyle = item.color;
            context.beginPath(); context.arc(item.disc.x, item.disc.y, item.radius, 0, 2 * Math.PI); context.fill();
          }
        }
        context.globalAlpha = 1;
        context.setLineDash([]);
      },
      restore() {}, lost: () => false, release() { scene = null; },
    };
  }

  // ---- the view --------------------------------------------------------------------------
  function cssColour(value) {
    const text = String(value || '').trim();
    if (/^#[0-9a-f]{6}$/i.test(text)) return hexRgb(text);
    const match = /^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)/i.exec(text);
    return match ? [Number(match[1]) / 255, Number(match[2]) / 255, Number(match[3]) / 255] : null;
  }
  const luminance = ([r, g, b]) => 0.2126 * toLinear(r) + 0.7152 * toLinear(g) + 0.0722 * toLinear(b);

  function create(host, options = {}) {
    const S = Structure();
    const structure = options.structure;
    if (!S || !structure) throw new Error('A parsed structure is required.');
    const doc = host.ownerDocument;
    const win = doc.defaultView || scope;
    const canvas = doc.createElement('canvas');
    canvas.className = 'sv-canvas';
    canvas.tabIndex = 0;
    canvas.setAttribute('role', 'img');
    const overlay = doc.createElement('div');
    overlay.className = 'sv-overlay';
    overlay.setAttribute('aria-hidden', 'true');
    const tooltip = doc.createElement('div');
    tooltip.className = 'sv-tooltip';
    tooltip.hidden = true;
    host.classList.add('sv-host');
    host.append(canvas, overlay, tooltip);

    // `conformer` is what is drawn; `chosen` is the conformer someone chose, or
    // null, when a residue with alternate locations is drawn but not measured.
    const chosenOf = letter => ((structure.altlocs || []).includes(letter) ? letter : null);
    const state = {
      conformer: drawnConformer(structure, options.conformer), chosen: chosenOf(options.conformer), scheme: options.scheme || null, focus: options.focus || [],
      roles: options.roles || {}, radius: options.radius || 5, centerAtoms: options.centerAtoms || [], extra: [], selection: [], measurements: [], aside: [],
      rotation: quat.identity(), pan: [0, 0], distance: 50, scene: null, palette: null, dirty: true, frame: 0, hover: null,
    };
    const reduced = () => Boolean(win.matchMedia && win.matchMedia('(prefers-reduced-motion: reduce)').matches);
    let renderer = options.renderer === 'canvas' ? null : glRenderer(canvas);
    if (!renderer) renderer = canvasRenderer(canvas);
    if (!renderer) throw new Error('This browser can draw neither WebGL nor a 2D canvas.');
    const listeners = [];
    const listen = (target, type, handler, opts) => { target.addEventListener(type, handler, opts); listeners.push([target, type, handler, opts]); };

    function theme() {
      const style = win.getComputedStyle ? win.getComputedStyle(host) : null;
      const declared = style && style.getPropertyValue('--viewer-bg');
      const background = cssColour(declared) || cssColour(style && style.backgroundColor) || hexRgb(PALETTES.dark.background);
      const palette = luminance(background) > 0.4 ? PALETTES.light : PALETTES.dark;
      return {palette, background};
    }

    // The view is drawn in two layers: the structure, made again only when what
    // it shows changes, and the measurements over it, made again with each
    // one. A large assembly takes seconds to make; a measurement does not.
    let base = null;
    function rebuild(keepCamera = true) {
      const {palette, background} = theme();
      state.palette = palette;
      state.background = background;
      const options = {conformer: state.conformer, scheme: state.scheme, focus: state.focus, roles: state.roles,
        radius: state.radius, extra: state.extra, centerAtoms: state.centerAtoms};
      const key = JSON.stringify([options, palette === PALETTES.light ? 'light' : 'dark']);
      if (!base || base.key !== key) {
        base = {key, scene: buildScene(structure, options, palette)};
        renderer.upload(renderer.kind === 'webgl' ? tessellate(base.scene) : null, base.scene, 'base');
      }
      // Measurements are drawn as dashed lines between the atoms of the drawn conformer.
      const lines = [];
      for (const measurement of state.measurements) {
        const points = measurement.atoms.map(a => at(structure.atoms[a]));
        for (let k = 1; k < points.length; k += 1) lines.push({a: points[k - 1], b: points[k], r: 0.055, c: palette.ink, dashed: true});
      }
      const scene = Object.assign({}, base.scene, {cylinders: base.scene.cylinders.concat(lines)});
      state.scene = scene;
      renderer.upload(renderer.kind === 'webgl' ? tessellate({ribbons: [], spheres: [], cylinders: lines}) : null, scene, 'overlay');
      if (!keepCamera) fit(true);
      labelNodes();
      request();
    }

    function fit(orient) {
      const scene = state.scene;
      if (orient) state.rotation = quat.fromBasis(scene.orientation);
      state.center = scene.center.slice();
      state.pan = [0, 0];
      const width = host.clientWidth || canvas.width || 1, height = canvas.clientHeight || host.clientHeight || canvas.height || 1;
      const aspect = clamp(width / height, 0.2, 5);
      const half = 35 * Math.PI / 360;
      const horizontal = Math.atan(Math.tan(half) * aspect);
      state.distance = scene.radius / Math.sin(Math.min(half, horizontal)) * 1.02;
      request();
    }

    // Camera: a point p is drawn at R (p - center) + (pan, -distance).
    function viewMatrix() {
      const rotation = quat.matrix(state.rotation);
      const aspect = Math.max(0.01, canvas.width / Math.max(1, canvas.height));
      // Around a focus the view is a slab: what lies in front of the pocket or far
      // behind it is cut away rather than drawn over it.
      const scene = state.scene, depth = scene.focused ? scene.radius + 0.5 : scene.radius * 2.2;
      const near = Math.max(0.5, state.distance - depth), far = state.distance + (scene.focused ? scene.radius + 10 : scene.radius * 2.2);
      const f = 1 / Math.tan(35 * Math.PI / 360);
      const projection = [f / aspect, 0, 0, 0, 0, f, 0, 0, 0, 0, (far + near) / (near - far), -1, 0, 0, 2 * far * near / (near - far), 0];
      const offset = [state.pan[0], state.pan[1], -state.distance];
      const fog = scene.focused ? [state.distance - scene.radius * 0.1, state.distance + scene.radius + 8] : [state.distance - scene.radius * 0.25, state.distance + scene.radius * 1.2];
      const project = p => {
        const d = sub(p, state.center);
        const x = rotation[0] * d[0] + rotation[1] * d[1] + rotation[2] * d[2] + offset[0];
        const y = rotation[3] * d[0] + rotation[4] * d[1] + rotation[5] * d[2] + offset[1];
        const z = rotation[6] * d[0] + rotation[7] * d[1] + rotation[8] * d[2] + offset[2];
        if (-z < near * 0.999) return null;
        return {x: (x * f / aspect / -z * 0.5 + 0.5) * canvas.width, y: (0.5 - y * f / -z * 0.5) * canvas.height, z: -z};
      };
      const pixelsPerAngstrom = canvas.height * f / 2 / state.distance;
      return {rotation, projection, offset, center: state.center, fog, background: state.background, project, pixelsPerAngstrom, near, f, aspect};
    }

    // Labels in priority order: a lower one that would overlap a higher one, or
    // cover the atoms the view is about, moves aside; a residue or chain name
    // with nowhere to go is hidden until the view turns enough to make room.
    const PRIORITY = {measure: 0, substrate: 1, cofactor: 1, ligand: 2, ion: 3, residue: 4, chain: 5};
    const MOVABLE = new Set(['substrate', 'cofactor', 'ligand', 'ion']);
    // Where a label may go, best first, around the box of what it names: a name
    // above it, a measurement below it, either beside it when that is taken.
    function spots(entry, x, y, box) {
      const w = entry.width, h = entry.height, kind = entry.label.kind;
      const above = [x - w / 2, box[1] - h - 3], below = [x - w / 2, box[3] + 3];
      const right = [box[2] + 5, y - h / 2], left = [box[0] - w - 5, y - h / 2];
      const corners = [[box[2] + 3, box[1] - h - 2], [box[0] - w - 3, box[1] - h - 2], [box[2] + 3, box[3] + 2], [box[0] - w - 3, box[3] + 2]];
      if (entry.below) return [below, above, right, left, ...corners];
      if (MOVABLE.has(kind)) return [above, below, right, left, ...corners];
      return kind === 'chain' ? [above, below, right, left] : [above, below];
    }
    let labelSpans = [];
    function labelNodes() {
      overlay.textContent = '';
      labelSpans = state.scene.labels.map(label => {
        const span = doc.createElement('span');
        span.className = `sv-label sv-${label.kind}`;
        span.textContent = label.text;
        overlay.append(span);
        return {span, label, priority: PRIORITY[label.kind] === undefined ? 6 : PRIORITY[label.kind]};
      });
      for (const measurement of state.measurements) {
        const span = doc.createElement('span');
        span.className = 'sv-label sv-measure';
        span.textContent = measurement.text;
        overlay.append(span);
        labelSpans.push({span, label: {p: measurement.anchor, atoms: measurement.atoms}, priority: 0, below: true});
      }
      state.selection.forEach((a, k) => {
        const span = doc.createElement('span');
        span.className = 'sv-pick';
        span.textContent = String(k + 1);
        overlay.append(span);
        labelSpans.push({span, label: {p: at(structure.atoms[a])}, pick: true, priority: -1});
      });
      labelSpans.sort((x, y) => x.priority - y.priority);
    }

    let scheduled = false;
    function request() {
      if (scheduled) return;
      scheduled = true;
      (win.requestAnimationFrame || (fn => setTimeout(fn, 16)))(() => { scheduled = false; draw(); });
    }
    function draw() {
      if (!state.scene || renderer.lost()) return;
      const dpr = Math.min(win.devicePixelRatio || 1, 2);
      const width = Math.max(1, Math.round(host.clientWidth * dpr)), height = Math.max(1, Math.round((canvas.clientHeight || host.clientHeight) * dpr));
      if (canvas.width !== width || canvas.height !== height) { canvas.width = width; canvas.height = height; }
      const view = viewMatrix();
      renderer.draw(view);
      const placed = [], guards = [];
      const hits = (list, box) => list.some(other => box[0] < other[2] && box[2] > other[0] && box[1] < other[3] && box[3] > other[1]);
      const screen = a => { const q = view.project(at(structure.atoms[a])); return q ? [q.x / dpr, q.y / dpr] : null; };
      // An atom drawn as a ball is about 0.3 Å across; this keeps a little clear round it.
      const margin = Math.max(3, 0.45 * view.pixelsPerAngstrom / dpr);
      const guarded = new Set(state.scene.guard || []);
      for (const m of state.measurements) for (const a of m.atoms) guarded.add(a);
      for (const a of guarded) {
        const q = screen(a);
        if (q) guards.push([q[0] - margin, q[1] - margin, q[0] + margin, q[1] + margin]);
      }
      const cssWidth = canvas.width / dpr, cssHeight = canvas.height / dpr;
      for (const entry of labelSpans) {
        const {span, label, pick, below} = entry;
        const p = view.project(label.p);
        let visible = Boolean(p) && p.x >= 0 && p.y >= 0 && p.x <= canvas.width && p.y <= canvas.height && p.z < view.fog[1] + state.scene.radius;
        if (visible && pick) span.style.transform = `translate(${(p.x / dpr).toFixed(1)}px, ${(p.y / dpr).toFixed(1)}px) translate(-50%, -50%)`;
        else if (visible) {
          if (entry.width === undefined) { entry.width = span.offsetWidth || 8 * (span.textContent || '').length; entry.height = span.offsetHeight || 16; }
          const x = p.x / dpr, y = p.y / dpr;
          let box = [x, y, x, y];
          if (label.atoms) {
            for (const a of label.atoms) {
              const q = screen(a);
              if (q) box = [Math.min(box[0], q[0]), Math.min(box[1], q[1]), Math.max(box[2], q[0]), Math.max(box[3], q[1])];
            }
            box = [box[0] - margin, box[1] - margin, box[2] + margin, box[3] + margin];
          }
          const area = ([sx, sy]) => [sx - 2, sy - 1, sx + entry.width + 2, sy + entry.height + 1];
          // A label near an edge slides along it rather than be cut off.
          const within = ([sx, sy]) => [clamp(sx, 2, Math.max(2, cssWidth - entry.width - 2)), clamp(sy, 1, Math.max(1, cssHeight - entry.height - 1))];
          const candidates = spots(entry, x, y, box).map(within);
          // First a place clear of other labels and of the atoms the view is
          // about; a measurement or a ligand's name then settles for one clear of
          // other labels only, rather than be hidden.
          let spot = candidates.find(s => { const b = area(s); return !hits(placed, b) && !hits(guards, b); });
          if (!spot && (below || MOVABLE.has(label.kind))) spot = candidates.find(s => !hits(placed, area(s)));
          if (spot) {
            placed.push(area(spot));
            span.style.transform = `translate(${spot[0].toFixed(1)}px, ${spot[1].toFixed(1)}px)`;
          } else visible = false;
          entry.spot = visible ? spot : null;
        }
        span.hidden = !visible;
      }
      state.frame += 1;
    }

    // ---- picking: the atom drawn nearest the pointer, within 12 px ----
    // The projection of view.project, written out so that a large assembly's
    // hundreds of thousands of atoms are tested without making an object each.
    function pick(clientX, clientY) {
      const rect = canvas.getBoundingClientRect();
      const dpr = canvas.width / Math.max(1, rect.width);
      const x = (clientX - rect.left) * dpr, y = (clientY - rect.top) * dpr;
      const view = viewMatrix();
      const [r0, r1, r2, r3, r4, r5, r6, r7, r8] = view.rotation, [cx, cy, cz] = view.center, [ox, oy, oz] = view.offset;
      const sx = view.f / view.aspect * 0.5 * canvas.width, sy = view.f * 0.5 * canvas.height, nearest = view.near * 0.999;
      const limit = 12 * dpr;
      let best = -1, bestZ = 0, bestD = 0;
      for (const a of state.scene.pickable) {
        const atom = structure.atoms[a];
        const dx = atom.x - cx, dy = atom.y - cy, dz = atom.z - cz;
        const depth = -(r6 * dx + r7 * dy + r8 * dz + oz);
        if (depth < nearest) continue;
        const px = ((r0 * dx + r1 * dy + r2 * dz + ox) / depth) * sx + 0.5 * canvas.width;
        const py = 0.5 * canvas.height - ((r3 * dx + r4 * dy + r5 * dz + oy) / depth) * sy;
        const d = Math.hypot(px - x, py - y);
        if (d > limit) continue;
        if (best < 0 || depth < bestZ - 1.5 || (Math.abs(depth - bestZ) <= 1.5 && d < bestD)) { best = a; bestZ = depth; bestD = d; }
      }
      return best < 0 ? null : best;
    }
    function describe(a) {
      const atom = structure.atoms[a], residue = structure.residues[atom.residue];
      const lines = [S.atomLabel(structure, atom)];
      const ss = residue.kind === 'protein' ? {H: 'helix', E: 'strand', C: 'coil'}[residue.ss] : residue.kind;
      lines.push(`${S.residueName(residue)} · ${ss || residue.kind}`);
      const facts = [];
      if (atom.b !== null) facts.push(`${structure.meta && structure.meta.bColumn === 'plddt' ? 'pLDDT' : 'B'} ${atom.b.toFixed(1)}`);
      if (atom.occupancy !== null && atom.occupancy !== 1) facts.push(`occupancy ${atom.occupancy.toFixed(2)}`);
      if (facts.length) lines.push(facts.join(' · '));
      return lines;
    }

    // ---- measurements: two atoms a distance, three an angle, four a dihedral ----
    // "reported" is the value at the precision the structure tool reports it
    // (distances to 0.001 Å, angles to 0.01°), and the short label is rounded
    // from that, so the view never disagrees with a number cited from the tool.
    function measure(atoms) {
      const points = atoms.map(a => structure.atoms[a]);
      if (state.chosen === null) {
        // As the structure tool: with no conformer chosen, a residue with
        // alternate locations is drawn in one of them but not measured.
        for (const atom of points) {
          const residue = structure.residues[atom.residue];
          if (S.hasAltloc(structure, residue)) throw new Error(`${S.residueLabel(residue)} has alternate locations; choose a conformer to measure it`);
        }
      }
      const labels = points.map(atom => S.atomLabel(structure, atom));
      let value, kind, anchor, places;
      if (atoms.length === 2) { value = S.distance(points[0], points[1]); kind = 'distance'; places = 3; anchor = lerp(at(points[0]), at(points[1]), 0.5); }
      else if (atoms.length === 3) {
        value = S.angle(points[0], points[1], points[2]); kind = 'angle'; places = 2;
        anchor = lerp(at(points[1]), lerp(at(points[0]), at(points[2]), 0.5), 0.35);
      }
      else { value = S.dihedral(points[0], points[1], points[2], points[3]); kind = 'dihedral'; places = 2; anchor = lerp(at(points[1]), at(points[2]), 0.5); }
      const reported = Number(value.toFixed(places));
      const unit = kind === 'distance' ? ' Å' : kind === 'angle' ? '°' : '° dihedral';
      const text = halfUp(reported, kind === 'distance' ? 2 : 1) + unit;
      return {atoms: [...atoms], labels, kind, value, reported, text, precise: reported.toFixed(places) + unit, anchor, conformer: state.conformer};
    }
    function report(problem) {
      if (typeof options.onMeasure === 'function') options.onMeasure(state.measurements.slice(), problem, state.aside.slice());
    }
    // A measurement made from its source: the tool's from the atoms the tool
    // measured (`toolAtoms`), a person's from the atoms they clicked, each in
    // the conformer drawn now. A tool measurement made from other atoms than the
    // tool's is marked recomputed: its number is not the one the tool returned.
    function remake(item) {
      const origin = item.origin === 'user' ? 'user' : 'agent';
      const source = origin === 'agent' && item.toolAtoms ? item.toolAtoms : item.atoms;
      const atoms = remapAtoms(structure, source, state.conformer);
      if (!atoms) throw new Error(`not every atom is modelled in conformer ${state.conformer}`);
      const m = measure(atoms);
      m.origin = origin;
      if (origin === 'agent') {
        m.toolAtoms = source.slice();
        m.recomputed = atoms.some((a, k) => a !== source[k]);
      }
      return m;
    }
    function setAside(item, reason) {
      const source = item.toolAtoms || item.atoms;
      return {atoms: item.atoms.slice(), toolAtoms: item.toolAtoms ? item.toolAtoms.slice() : undefined, origin: item.origin === 'user' ? 'user' : 'agent',
        labels: source.map(a => S.atomLabel(structure, structure.atoms[a])), reason};
    }
    function addMeasurement(atoms, origin = 'user') {
      try {
        const m = remake({atoms, origin, toolAtoms: origin === 'user' ? undefined : atoms});
        state.measurements.push(m);
        rebuild();
        report();
        return m;
      } catch (error) {
        report(error.message);
        return null;
      }
    }
    function selection() {
      let preview = null, problem = '';
      if (state.selection.length >= 2) { try { preview = measure(state.selection); } catch (error) { problem = error.message; } }
      return {atoms: state.selection.slice(), labels: state.selection.map(i => S.atomLabel(structure, structure.atoms[i])), preview, problem};
    }
    function select(a) {
      if (a === null) return;
      const index = state.selection.indexOf(a);
      if (index >= 0) state.selection.splice(index, 1);
      else state.selection.push(a);
      if (state.selection.length > 4) state.selection = state.selection.slice(-4);
      if (typeof options.onSelect === 'function') options.onSelect(selection());
      labelNodes();
      request();
    }

    // ---- input ----
    const pointers = new Map();
    let gesture = null;
    function rotateBy(dx, dy) {
      const angle = Math.hypot(dx, dy) * 0.008;
      if (!angle) return;
      state.rotation = quat.normalize(quat.mul(quat.axisAngle([dy, dx, 0], angle), state.rotation));
      request();
    }
    function panBy(dx, dy) {
      const view = viewMatrix(), scale = 1 / view.pixelsPerAngstrom * (canvas.width / Math.max(1, canvas.getBoundingClientRect().width));
      state.pan[0] += dx * scale; state.pan[1] -= dy * scale;
      request();
    }
    function zoomBy(factor) {
      state.distance = clamp(state.distance * factor, 3, Math.max(60, state.scene.radius * 12));
      request();
    }
    listen(canvas, 'pointerdown', event => {
      canvas.setPointerCapture && canvas.setPointerCapture(event.pointerId);
      pointers.set(event.pointerId, {x: event.clientX, y: event.clientY});
      gesture = {startX: event.clientX, startY: event.clientY, time: Date.now(), moved: false,
        pan: event.button === 2 || event.button === 1 || event.shiftKey || event.ctrlKey || event.metaKey, pinch: pointers.size === 2 ? null : undefined};
      hoverAt = null;
      tooltip.hidden = true;
    });
    // What the pointer rests on is looked up once a frame, however often it moves.
    let hoverAt = null, hoverPending = false;
    function hover() {
      hoverPending = false;
      if (!hoverAt || !state.scene) return;
      const {clientX, clientY} = hoverAt;
      const a = pick(clientX, clientY);
      if (a === null) { tooltip.hidden = true; return; }
      const rect = host.getBoundingClientRect();
      tooltip.textContent = '';
      for (const line of describe(a)) { const row = doc.createElement('div'); row.textContent = line; tooltip.append(row); }
      tooltip.style.transform = `translate(${Math.round(clientX - rect.left + 14)}px, ${Math.round(clientY - rect.top + 14)}px)`;
      tooltip.hidden = false;
    }
    listen(canvas, 'pointermove', event => {
      if (!pointers.has(event.pointerId)) {
        if (event.pointerType === 'mouse' && state.scene) {
          hoverAt = {clientX: event.clientX, clientY: event.clientY};
          if (!hoverPending) { hoverPending = true; (win.requestAnimationFrame || (fn => setTimeout(fn, 16)))(hover); }
        }
        return;
      }
      const previous = pointers.get(event.pointerId);
      pointers.set(event.pointerId, {x: event.clientX, y: event.clientY});
      if (!gesture) return;
      if (Math.hypot(event.clientX - gesture.startX, event.clientY - gesture.startY) > 4) gesture.moved = true;
      if (pointers.size === 2) {
        const [p, q] = [...pointers.values()];
        const spread = Math.hypot(p.x - q.x, p.y - q.y), middle = {x: (p.x + q.x) / 2, y: (p.y + q.y) / 2};
        if (gesture.pinch) {
          zoomBy(gesture.pinch.spread / Math.max(spread, 1));
          panBy(middle.x - gesture.pinch.middle.x, middle.y - gesture.pinch.middle.y);
        }
        gesture.pinch = {spread, middle};
        gesture.moved = true;
        return;
      }
      const dx = event.clientX - previous.x, dy = event.clientY - previous.y;
      if (gesture.pan) panBy(dx, dy); else rotateBy(dx, dy);
    });
    const release = event => {
      pointers.delete(event.pointerId);
      if (gesture && !gesture.moved && pointers.size === 0 && event.type === 'pointerup' && Date.now() - gesture.time < 500 && state.scene) {
        select(pick(event.clientX, event.clientY));
      }
      if (pointers.size === 0) gesture = null;
    };
    listen(canvas, 'pointerup', release);
    listen(canvas, 'pointercancel', release);
    listen(canvas, 'pointerleave', () => { hoverAt = null; tooltip.hidden = true; });
    listen(canvas, 'contextmenu', event => event.preventDefault());
    listen(canvas, 'dblclick', event => {
      const a = pick(event.clientX, event.clientY);
      if (a !== null) centreOn(at(structure.atoms[a]));
    });
    // The page scrolls past the view; the view zooms once it has focus, or with Ctrl.
    listen(canvas, 'wheel', event => {
      if (doc.activeElement !== canvas && !event.ctrlKey && !event.metaKey) {
        if (typeof options.onHint === 'function') options.onHint('Click the view, then scroll to zoom.');
        return;
      }
      event.preventDefault();
      zoomBy(Math.exp(clamp(event.deltaY, -120, 120) * (event.deltaMode === 1 ? 0.05 : 0.0015)));
    }, {passive: false});
    listen(canvas, 'keydown', event => {
      const step = event.shiftKey ? 24 : 12;
      const keys = {ArrowLeft: () => (event.altKey ? panBy(-step, 0) : rotateBy(-step, 0)), ArrowRight: () => (event.altKey ? panBy(step, 0) : rotateBy(step, 0)),
        ArrowUp: () => (event.altKey ? panBy(0, -step) : rotateBy(0, -step)), ArrowDown: () => (event.altKey ? panBy(0, step) : rotateBy(0, step)),
        '+': () => zoomBy(0.88), '=': () => zoomBy(0.88), '-': () => zoomBy(1.14), _: () => zoomBy(1.14), 0: () => fit(true), Home: () => fit(true),
        Escape: () => clearSelection()};
      const action = keys[event.key];
      if (!action) return;
      event.preventDefault();
      action();
    });
    function clearSelection() { state.selection = []; labelNodes(); request(); if (typeof options.onSelect === 'function') options.onSelect(selection()); }

    function centreOn(point) {
      const from = state.center.slice(), fromPan = state.pan.slice();
      if (reduced()) { state.center = point; state.pan = [0, 0]; request(); return; }
      const started = Date.now();
      const step = () => {
        const t = smoothstep(0, 1, (Date.now() - started) / 320);
        state.center = lerp(from, point, t);
        state.pan = [fromPan[0] * (1 - t), fromPan[1] * (1 - t)];
        draw();
        if (t < 1) (win.requestAnimationFrame || (fn => setTimeout(fn, 16)))(step);
      };
      step();
    }

    const resize = () => request();
    let observer = null;
    if (win.ResizeObserver) { observer = new win.ResizeObserver(resize); observer.observe(host); } else listen(win, 'resize', resize);
    const scheme = win.matchMedia ? win.matchMedia('(prefers-color-scheme: light)') : null;
    const themeChanged = () => rebuild();
    if (scheme && scheme.addEventListener) scheme.addEventListener('change', themeChanged);
    listen(canvas, 'webglcontextlost', event => { event.preventDefault(); });
    listen(canvas, 'webglcontextrestored', () => { renderer.restore(); base = null; rebuild(); });

    function describeView() {
      const scene = state.scene;
      const parts = [`${structure.id}: ${structure.summary.chains.length} chain${structure.summary.chains.length === 1 ? '' : 's'}`];
      if (state.conformer) parts.push(`conformer ${state.conformer}`);
      const named = scene.labels.filter(label => label.kind !== 'residue' && label.kind !== 'chain').map(label => label.text);
      if (named.length) parts.push('shown: ' + named.slice(0, 6).join(', '));
      if (state.measurements.length) parts.push('measured: ' + state.measurements.map(m => `${m.labels.join(' to ')} ${m.text}`).join('; '));
      canvas.setAttribute('aria-label', `Interactive 3D view of ${parts.join('; ')}. Drag to rotate, scroll to zoom after clicking, Shift-drag to pan; arrow keys rotate.`);
    }

    rebuild(false);
    fit(true);
    describeView();

    const api = {
      kind: renderer.kind,
      canvas,
      get conformer() { return state.conformer; },
      get scheme() { return state.scene.scheme; },
      legend: () => state.scene.legend.slice(),
      detail: () => state.scene.detail.slice(),
      measurements: () => state.measurements.slice(),
      // Every measurement is made again in the new conformer. One that cannot
      // be made there is set aside with the reason, and made again when a
      // conformer it can be made in comes back.
      setConformer(letter) {
        const next = drawnConformer(structure, letter), chosen = chosenOf(letter);
        if (next === state.conformer && chosen === state.chosen) return;
        state.conformer = next;
        state.chosen = chosen;
        const all = [...state.measurements, ...state.aside];
        state.measurements = [];
        state.aside = [];
        for (const item of all) {
          try { state.measurements.push(remake(item)); } catch (error) { state.aside.push(setAside(item, error.message)); }
        }
        state.selection = [];
        rebuild();
        describeView();
        report();
      },
      setScheme(name) { state.scheme = SCHEMES.includes(name) ? name : null; rebuild(); },
      setFocus(residues, roles, centerAtoms) {
        state.focus = residues || [];
        if (roles) state.roles = roles;
        state.centerAtoms = centerAtoms || [];
        state.extra = [];
        rebuild(false);
        fit(true);
        describeView();
      },
      focusResidue(r) {
        const residue = structure.residues[r];
        if (!residue) return false;
        if (!state.scene.detail.includes(r)) { state.extra = [...state.extra, r]; rebuild(); }
        const own = residue.atoms.map(a => structure.atoms[a]).filter(atom => heavy(atom) && (!atom.altloc || atom.altloc === state.conformer));
        if (own.length) centreOn(mul(own.reduce((s, atom) => add(s, at(atom)), [0, 0, 0]), 1 / own.length));
        return true;
      },
      measure: (atoms, origin = 'agent') => addMeasurement(atoms, origin === 'user' ? 'user' : 'agent'),
      // Several at once, drawn with one rebuild. Each item is {atoms, origin,
      // toolAtoms}, made in the conformer drawn now; one that cannot be made
      // there is set aside and reported through onMeasure, not drawn.
      measureAll(list) {
        const made = [];
        for (const item of list || []) {
          const toolAtoms = item.origin === 'user' ? undefined : (item.toolAtoms || item.atoms);
          try {
            const m = remake({atoms: item.atoms, origin: item.origin, toolAtoms});
            state.measurements.push(m);
            made.push(m);
          } catch (error) { state.aside.push(setAside({atoms: item.atoms, origin: item.origin, toolAtoms}, error.message)); }
        }
        if (made.length) { rebuild(); describeView(); }
        report();
        return made;
      },
      measureSelection() {
        if (state.selection.length < 2) return null;
        const m = addMeasurement(state.selection.slice(), 'user');
        state.selection = [];
        labelNodes();
        request();
        if (typeof options.onSelect === 'function') options.onSelect(selection());
        return m;
      },
      clearMeasurements() { state.measurements = []; state.aside = []; state.selection = []; rebuild(); report(); },
      clearSelection,
      reset() { fit(true); },
      zoom: factor => zoomBy(factor),
      rotate: (dx, dy) => rotateBy(dx, dy),
      // A PNG of the view with its labels and a line saying what it shows.
      snapshot(caption = '') {
        draw();
        const out = doc.createElement('canvas');
        out.width = canvas.width; out.height = canvas.height + Math.round(28 * Math.min(win.devicePixelRatio || 1, 2));
        const context = out.getContext('2d');
        if (!context) return canvas.toDataURL('image/png');
        const dpr = Math.min(win.devicePixelRatio || 1, 2);
        context.fillStyle = toHex(state.background);
        context.fillRect(0, 0, out.width, out.height);
        context.drawImage(canvas, 0, 0);
        // The labels as they stand on screen: the ones shown, where they are shown.
        const palette = state.palette, background = toHex(state.background);
        context.textAlign = 'left';
        context.textBaseline = 'middle';
        for (const entry of labelSpans) {
          if (entry.pick || entry.span.hidden || !entry.spot) continue;
          const kind = entry.below ? 'measure' : entry.label.kind;
          const text = entry.span.textContent;
          const x = entry.spot[0] * dpr, y = entry.spot[1] * dpr, w = entry.width * dpr, h = entry.height * dpr;
          context.font = kind === 'measure' || kind === 'chain' ? `600 ${Math.round(11 * dpr)}px ui-monospace, SFMono-Regular, Menlo, monospace`
            : `${kind === 'residue' ? 500 : 600} ${Math.round((kind === 'residue' ? 10.5 : 11) * dpr)}px system-ui, sans-serif`;
          context.globalAlpha = 0.85;
          context.fillStyle = background;
          context.beginPath();
          if (context.roundRect) context.roundRect(x, y, w, h, 5 * dpr); else context.rect(x, y, w, h);
          context.fill();
          context.globalAlpha = 0.3;
          context.strokeStyle = palette.ink;
          context.lineWidth = dpr;
          if (kind === 'measure' && context.setLineDash) context.setLineDash([3 * dpr, 2 * dpr]);
          context.stroke();
          if (context.setLineDash) context.setLineDash([]);
          context.globalAlpha = 1;
          if (kind === 'substrate' || kind === 'cofactor') { context.fillStyle = palette[kind]; context.fillRect(x, y, 3 * dpr, h); }
          context.fillStyle = palette.ink;
          const width = context.measureText(text).width;
          context.fillText(text, x + Math.max(6 * dpr, (w - width) / 2), y + h / 2);
        }
        context.textAlign = 'left';
        context.textBaseline = 'middle';
        context.fillStyle = state.palette.ink;
        context.fillText(caption, 10 * dpr, canvas.height + 14 * dpr);
        return out.toDataURL('image/png');
      },
      render: () => draw(),
      frames: () => state.frame,
      destroy() {
        for (const [target, type, handler, opts] of listeners) target.removeEventListener(type, handler, opts);
        if (observer) observer.disconnect();
        if (scheme && scheme.removeEventListener) scheme.removeEventListener('change', themeChanged);
        renderer.release();
        canvas.remove(); overlay.remove(); tooltip.remove();
        host.classList.remove('sv-host');
      },
    };
    return api;
  }

  const api = {create, buildScene, tessellate, cartoonFrames, principalAxes, drawnConformer, remapAtoms, halfUp, PALETTES, PLDDT_BANDS, SCHEMES, quat, ramp, toHex};
  scope.EAgentStructureViewer = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : window);
