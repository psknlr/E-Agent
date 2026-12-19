/* Visual results in the conversation.
 *
 * When an agent looks at a structure, the person sees it: a 3D view appears in
 * the conversation as soon as the tool returns, while the model is still
 * working, and moves into the answer when the answer arrives. The view shows
 * what the tool read and measured: the same file, the same conformer and the
 * same atoms, with the tool's measurements drawn in.
 *
 * - Each card says where its coordinates came from and whether they are the
 *   file E-Agent audited (its SHA-256 pin), a file the RCSB has revised since,
 *   an entry nobody audited, or a file from this device.
 * - What the person measures by clicking is listed as theirs. It never enters
 *   the conversation and is never presented as the agent's.
 * - Switching the conformer recomputes the reaction geometry for that
 *   conformer, labelled as computed here and not cited in the answer.
 * - A structure is downloaded only when an agent asks for it while downloads
 *   are on, or when the person presses a button that names the host.
 *
 * Results of two compute agents are drawn as well: an alignment as aligned
 * text with identities marked, and a binomial interval on a 0-100 % scale.
 */
(function (scope) {
  'use strict';

  const MAX_LIVE_VIEWS = 3;
  const DOWNLOADS_KEY = 'eagent.structures.downloads';
  const AMINO = ['Ala', 'Arg', 'Asn', 'Asp', 'Cys', 'Gln', 'Glu', 'Gly', 'His', 'Ile', 'Leu', 'Lys', 'Met', 'Phe', 'Pro', 'Ser', 'Thr', 'Trp', 'Tyr', 'Val'];
  const AMINO_NAMES = AMINO.flatMap(name => [name, name.toUpperCase()]).join('|');
  // B/SER148, B/NAD301/C4N, Ser148, SER 148, Ser-148. One-letter forms (S148) are
  // not linked: they collide with atom names such as C5 and O8.
  const mentionPattern = () => new RegExp(`(?<![A-Za-z0-9_/])(?:([A-Za-z0-9]{1,4})/([A-Za-z]{1,3}[0-9][A-Za-z0-9]{0,9})(?:/[A-Za-z0-9']{1,6}(?:\\.[A-Za-z0-9])?)?|(${AMINO_NAMES})[- ]?([0-9]{1,4}))(?![A-Za-z0-9_/])`, 'g');
  const INTEGRITY = Object.freeze({
    verified: ['ok', 'PIN VERIFIED'],
    differs_from_pin: ['warn', 'DIFFERS FROM PIN'],
    unpinned: ['', 'NOT AUDITED'],
    unchecked: ['warn', 'NOT CHECKED'],
    local_file: ['', 'FILE ON THIS DEVICE'],
  });
  const KEYS = Object.freeze([['Drag', 'rotate'], ['Shift-drag or right-drag', 'move'], ['Click the view, then scroll; or pinch', 'zoom'],
    ['Click atoms', 'select 2 to 4 to measure'], ['Double-click an atom', 'centre on it'], ['Arrow keys', 'rotate (with Alt: move)'],
    ['+ and -', 'zoom'], ['0', 'reset the view'], ['Esc', 'clear the selection']]);
  const METHOD = {'X-RAY DIFFRACTION': 'X-ray', 'SOLUTION NMR': 'NMR', 'SOLID-STATE NMR': 'solid-state NMR', 'ELECTRON MICROSCOPY': 'EM',
    'NEUTRON DIFFRACTION': 'neutron', 'ELECTRON CRYSTALLOGRAPHY': 'electron crystallography'};

  const plainObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
  const finite = value => typeof value === 'number' && Number.isFinite(value);
  const bytesText = n => (n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : n >= 1024 ? `${Math.round(n / 1024)} KB` : `${n} bytes`);
  // One painted frame, so a status written just before a long step is seen during it.
  const nextFrame = () => new Promise(resolve => {
    const raf = typeof scope.requestAnimationFrame === 'function' ? scope.requestAnimationFrame.bind(scope) : null;
    if (raf) raf(() => setTimeout(resolve, 0)); else setTimeout(resolve, 0);
  });

  function create(options = {}) {
    const doc = options.document || scope.document;
    const S = options.structure || scope.EAgentStructure;
    const V = options.viewer || scope.EAgentStructureViewer;
    const T = options.tools || scope.EAgentStructureTools;
    if (!doc || !S || !V || !T) throw new Error('The structure view did not load. Reload the page.');
    const win = doc.defaultView || scope;
    const storage = options.storage || {get: () => null, set: () => {}};
    let downloads = storage.get(DOWNLOADS_KEY) !== 'off';
    // Records read from the public resources are drawn by their own module.
    // Without it the records still reach the model; only the pictures are gone.
    const framework = (() => {
      const maker = options.frameworkUI || (scope.EAgentFrameworkUI || null);
      if (!maker || typeof maker.create !== 'function') return null;
      try { return maker.create({document: doc}); } catch (_) { return null; }
    })();
    const loader = options.loader || T.createLoader({pins: options.pins, allowDownloads: () => downloads});
    const liveViews = new Set();
    const cards = new Set();
    let clock = 0;
    const reduced = () => Boolean(win.matchMedia && win.matchMedia('(prefers-reduced-motion: reduce)').matches);

    const make = (tag, className, text) => {
      const node = doc.createElement(tag);
      if (className) node.className = className;
      if (text !== undefined && text !== null) node.textContent = String(text);
      return node;
    };
    const button = (className, text, onClick, title) => {
      const node = make('button', className, text);
      node.type = 'button';
      if (title) node.title = title;
      if (onClick) node.addEventListener('click', onClick);
      return node;
    };
    const chip = (kind, text, title) => { const node = make('span', `chip ${kind}`.trim(), text); if (title) node.title = title; return node; };

    // ---- what an entry is, in one line -------------------------------------------------
    function entryLine(record) {
      const pin = record.pin, meta = record.structure.meta || {};
      const parts = [];
      if (pin && pin.enzyme) parts.push(pin.enzyme + (pin.variant ? (pin.variant === 'WT' ? ' (wild type)' : ` ${pin.variant}`) : ''));
      const method = meta.method ? (METHOD[meta.method.toUpperCase()] || meta.method) : '';
      if (finite(meta.resolution)) parts.push(`${method ? method + ' · ' : ''}${meta.resolution.toFixed(2)} Å`);
      else if (method) parts.push(method);
      if (meta.predicted) parts.push('predicted model');
      // The workbook judged the pinned file; another file of the same entry is not judged.
      if (pin && pin.role && record.source.integrity === 'verified') parts.push(`workbook role: ${pin.role.replace(/_/g, ' ')}`);
      return parts.join(' · ');
    }

    function residueIndex(structure, label) {
      const spec = S.parseResidueLabel(label);
      const found = spec ? S.findResidues(structure, spec) : [];
      return found.length === 1 ? found[0].index : null;
    }

    // ---- the structure card ---------------------------------------------------------------
    function structureCard(record, {value, view, args = {}, cite = null, origin = 'agent', label = ''}) {
      const structure = record.structure;
      const letters = structure.altlocs || [];
      const shown = {focus: (view && view.focus) || [], roles: (view && view.roles) || {}, centerAtoms: (view && view.centerAtoms) || []};
      const state = {
        mode: shown.focus.length ? 'focus' : 'whole', scheme: null, conformer: V.drawnConformer(structure, value.conformer),
        chosen: value.conformer, value, viewer: null, measurements: [], selection: null, seeded: false, parked: false, used: ++clock,
        destroyed: false, chain: null, aside: [],
      };
      // What the tool measured, by the atoms it measured them on.
      const seeds = ((view && view.measurements) || []).map(atoms => ({atoms, origin: 'agent', toolAtoms: atoms}));

      const root = make('section', 'sv-card');
      root.setAttribute('aria-label', `3D structure ${record.id}`);
      root.dataset.pdb = record.id;

      // Heading: what it is and where it came from.
      const head = make('header', 'sv-head');
      const titleRow = make('div', 'sv-title-row');
      const [kind, text] = INTEGRITY[record.source.integrity] || ['', record.source.integrity.toUpperCase()];
      titleRow.append(make('span', 'sv-kicker', label || (origin === 'person' ? 'STRUCTURE · OPENED BY YOU' : 'STRUCTURE · SHOWN BY THE AGENT')),
        make('strong', 'sv-id', record.id), make('span', 'sv-sub', entryLine(record)), chip(kind, text, value.source && value.source.integrity_note));
      head.append(titleRow);
      if (structure.meta && structure.meta.title) head.append(make('p', 'sv-entry-title', structure.meta.title));
      root.append(head);

      // Toolbar.
      const toolbar = make('div', 'sv-toolbar');
      toolbar.setAttribute('role', 'toolbar');
      toolbar.setAttribute('aria-label', `View controls for ${record.id}`);
      const segment = make('div', 'sv-segment');
      // "Reaction site" only when the view is centred there; a focus asked for
      // elsewhere is named for itself.
      const focusName = shown.centerAtoms.length && value.reaction_site && value.reaction_site.hydride_donor ? 'Reaction site' : value.focus ? `Around ${value.focus.residue}` : '';
      const focusButton = button('sv-seg', focusName || 'Focus', () => setMode('focus'));
      const wholeButton = button('sv-seg', 'Whole structure', () => setMode('whole'));
      if (focusName) segment.append(focusButton);
      segment.append(wholeButton);
      toolbar.append(segment);

      const schemeSelect = make('select', 'sv-select');
      schemeSelect.setAttribute('aria-label', 'Colour by');
      const bLabel = structure.meta && structure.meta.bColumn === 'plddt' ? 'pLDDT (model confidence)' : 'B-factor';
      for (const [name, label] of [['', 'Colour: automatic'], ['chain', 'Colour: chain'], ['ss', 'Colour: secondary structure'], ['bfactor', `Colour: ${bLabel}`], ['neutral', 'Colour: neutral']]) {
        const option = make('option', '', label);
        option.value = name;
        schemeSelect.append(option);
      }
      schemeSelect.addEventListener('change', () => { state.scheme = schemeSelect.value || null; touch(); if (state.viewer) state.viewer.setScheme(state.scheme); renderLegend(); });
      const schemeWrap = make('div', 'select-wrap sv-select-wrap');
      schemeWrap.append(schemeSelect);
      toolbar.append(schemeWrap);

      let conformerSelect = null;
      if (letters.length) {
        conformerSelect = make('select', 'sv-select');
        conformerSelect.setAttribute('aria-label', 'Conformer');
        if (value.conformer === null) {
          const none = make('option', '', `Conformer: none chosen (${letters[0]} drawn)`);
          none.value = '';
          conformerSelect.append(none);
        }
        for (const letter of letters) {
          const option = make('option', '', `Conformer ${letter}`);
          option.value = letter;
          conformerSelect.append(option);
        }
        conformerSelect.value = value.conformer || '';
        conformerSelect.addEventListener('change', () => setConformer(conformerSelect.value || null));
        const wrap = make('div', 'select-wrap sv-select-wrap');
        wrap.append(conformerSelect);
        toolbar.append(wrap);
      }

      const actions = make('div', 'sv-actions');
      actions.append(
        button('sv-tool', 'Reset', () => { touch(); if (state.viewer) state.viewer.reset(); }, 'Reset the view (0)'),
        button('sv-tool', 'PNG', () => exportPng(), 'Save this view as a PNG image'),
        button('sv-tool', 'Full screen', () => fullscreen(), 'Show this view full screen'));
      toolbar.append(actions);
      root.append(toolbar);

      // The view itself.
      const stage = make('div', 'sv-stage');
      const status = make('div', 'sv-status');
      status.hidden = true;
      stage.append(status);
      root.append(stage);
      const hint = make('p', 'sv-hint', 'Drag to rotate · click atoms to measure · click the view, then scroll to zoom');
      hint.setAttribute('role', 'status');
      root.append(hint);
      const legend = make('ul', 'sv-legend');
      legend.setAttribute('aria-label', 'Colour key');
      root.append(legend);

      // Panels.
      const panels = make('div', 'sv-panels');
      const left = make('div', 'sv-column'), right = make('div', 'sv-column');
      const geometry = make('section', 'sv-panel sv-geometry');
      const measures = make('section', 'sv-panel sv-measures');
      const pocket = make('details', 'sv-panel sv-pocket');
      const sequence = make('details', 'sv-panel sv-sequence');
      const notes = make('details', 'sv-panel sv-notes');
      left.append(geometry, measures);
      right.append(pocket);
      panels.append(left, right, sequence, notes);
      root.append(panels);

      const help = make('details', 'sv-help');
      help.append(make('summary', '', 'Controls'));
      const keys = make('dl', 'sv-keys');
      for (const [key, does] of KEYS) keys.append(make('dt', '', key), make('dd', '', does));
      help.append(keys);
      root.append(help);

      const source = make('footer', 'sv-source');
      root.append(source);

      // ---- rendering pieces -------------------------------------------------------------
      function renderSource() {
        source.textContent = '';
        const where = record.source.kind === 'file' ? `Read from ${record.source.name}, a file on this device` : `Downloaded from ${record.source.host}`;
        const sha = record.source.sha256;
        source.append(make('span', '', `${where} · ${bytesText(record.source.bytes)} · SHA-256 ${sha.slice(0, 12)}…${sha.slice(-6)}`));
        const note = value.source && value.source.integrity_note;
        if (note) source.append(make('span', `sv-integrity ${record.source.integrity}`, note));
        if (record.source.kind !== 'file') source.append(make('span', 'sv-licence', 'PDB data: CC0 (wwPDB). Read and drawn in this browser.'));
      }

      function renderGeometry() {
        geometry.textContent = '';
        const site = state.value.reaction_site;
        if (!site) { geometry.hidden = true; return; }
        geometry.hidden = false;
        geometry.append(make('h4', '', 'Reaction site'));
        if (site.binding_status) geometry.append(make('p', 'sv-caveat', 'Rule-derived from the coordinates and not reviewed by a person.'));
        if (finite(site.donor_to_carbonyl_carbon_angstrom)) {
          const list = make('dl', 'sv-facts');
          list.append(make('dt', '', 'Hydride donor C4N to carbonyl carbon'),
            make('dd', '', `${site.donor_to_carbonyl_carbon_angstrom.toFixed(3)} Å`),
            make('dt', 'sv-sub-dt', ''), make('dd', 'sv-meaning', 'A heavy-atom separation, not the path of the hydride.'),
            make('dt', '', 'Approach angle, donor to C=O'), make('dd', '', `${site.approach_angle_degrees.toFixed(2)}°`),
            make('dt', 'sv-sub-dt', ''), make('dd', 'sv-meaning', 'Small molecules approach at about 105-107°. That is an expectation, not a cutoff: this value is not judged against it.'));
          geometry.append(list);
          geometry.append(make('p', 'sv-atoms', `${site.hydride_donor} · ${site.carbonyl_carbon} · ${site.carbonyl_oxygen}`));
        } else if (site.not_measured) {
          geometry.append(make('p', 'sv-withheld', `Not measured: ${site.not_measured}`));
        }
        geometry.append(make('p', 'sv-conformer', conformerSentence()));
        if (cite && state.chosen !== value.conformer) {
          geometry.append(make('p', 'sv-caveat', `The numbers the tool returned for the answer are for ${value.conformer ? 'conformer ' + value.conformer : 'no chosen conformer'}. These are for ${state.chosen ? 'conformer ' + state.chosen : 'no chosen conformer'}, computed in this browser just now; they are not in the answer.`));
        }
      }

      function conformerSentence() {
        if (!letters.length) return 'The file has no alternate locations.';
        if (!state.chosen) return `No conformer is chosen, so residues with alternate locations are not measured. Conformer ${state.conformer} is drawn.`;
        const why = state.chosen === value.conformer && value.conformer_source ? ` (${value.conformer_source})` : ' (chosen here)';
        return `Conformer ${state.chosen}${why}, applied to the whole model.`;
      }

      function renderMeasures() {
        measures.textContent = '';
        measures.append(make('h4', '', 'Measurements'));
        if (!state.measurements.length && !state.aside.length) measures.append(make('p', 'sv-empty', 'None yet. Click two atoms for a distance, three for an angle, four for a dihedral.'));
        const list = make('ul', 'sv-measure-list');
        for (const m of state.measurements) {
          const tag = m.origin === 'user' ? 'yours' : m.recomputed ? 'recomputed' : 'tool';
          const item = make('li', `sv-measure ${m.origin}${m.recomputed ? ' recomputed' : ''}`);
          item.append(make('span', 'sv-measure-value', m.precise), make('span', 'sv-measure-atoms', m.labels.join(' · ')), make('span', 'sv-measure-origin', tag));
          list.append(item);
        }
        // Measurements that cannot be made in the conformer drawn now are listed
        // with the reason, not dropped: they come back with their conformer.
        for (const m of state.aside) {
          const item = make('li', `sv-measure ${m.origin} aside`);
          item.append(make('span', 'sv-measure-value', 'not shown'), make('span', 'sv-measure-atoms', `${m.labels.join(' · ')}: ${m.reason}`),
            make('span', 'sv-measure-origin', m.origin === 'user' ? 'yours' : 'tool'));
          list.append(item);
        }
        if (state.measurements.length || state.aside.length) measures.append(list);
        if (state.measurements.some(m => m.recomputed)) {
          const own = value.conformer ? `conformer ${value.conformer}` : 'no chosen conformer';
          measures.append(make('p', 'sv-caveat', `Measurements marked “recomputed” are the tool's, made again here in conformer ${state.conformer}; ${cite ? `the numbers the tool returned for the answer are for ${own}` : `the tool made them in ${own}`}.`));
        }
        const pending = make('div', 'sv-selection');
        pending.hidden = !state.selection || !state.selection.atoms.length;
        if (state.selection && state.selection.atoms.length) {
          const s = state.selection;
          pending.append(make('span', '', `Selected: ${s.labels.map((label, k) => `${k + 1} ${label}`).join(' · ')}`));
          if (s.preview) pending.append(make('strong', '', ` → ${s.preview.text}`));
          if (s.problem) pending.append(make('span', 'field-error', ` ${s.problem}`));
          const keep = button('sv-tool', 'Keep', () => { touch(); if (state.viewer) state.viewer.measureSelection(); });
          keep.disabled = !s.preview;
          pending.append(keep, button('sv-tool', 'Clear', () => { if (state.viewer) state.viewer.clearSelection(); }));
        }
        measures.append(pending);
        if (state.measurements.some(m => m.origin === 'user')) {
          measures.append(make('p', 'sv-caveat', 'Measurements marked “yours” were made here by clicking. They are not part of the answer, and no model has seen them.'));
        }
        if (state.measurements.length) measures.append(button('sv-tool sv-clear', 'Clear measurements', () => { if (state.viewer) state.viewer.clearMeasurements(); }));
      }

      function renderPocket() {
        pocket.textContent = '';
        const focus = state.value.focus;
        if (!focus || !focus.pocket) { pocket.hidden = true; return; }
        pocket.hidden = false;
        pocket.open = true;
        pocket.append(make('summary', '', `Within ${focus.pocket_radius_angstrom} Å of ${focus.residue} · ${focus.pocket.length}${focus.pocket_not_listed ? '+' : ''} residues`));
        const table = make('table', 'sv-table');
        const caption = make('caption', 'visually-hidden', `Residues with a heavy atom within ${focus.pocket_radius_angstrom} Å of ${focus.residue}`);
        const headRow = make('tr');
        headRow.append(make('th', '', 'Residue'), make('th', 'num', 'Closest (Å)'), make('th', '', ''));
        const thead = make('thead');
        thead.append(headRow);
        const tbody = make('tbody');
        for (const entry of focus.pocket) {
          const row = make('tr');
          const r = residueIndex(structure, entry.residue);
          const residue = r === null ? null : structure.residues[r];
          const name = residue ? `${entry.residue}${residue.kind === 'protein' ? '' : ' · ' + residue.kind}` : entry.residue;
          // Rounded from the reported value, as the labels in the view are.
          row.append(make('td', '', name), make('td', 'num', finite(entry.closest_angstrom) ? V.halfUp(entry.closest_angstrom, 2) : 'withheld'));
          const cell = make('td');
          if (r !== null) cell.append(button('sv-row-action', 'Show', () => { touch(); if (state.viewer) state.viewer.focusResidue(r); }, `Show ${entry.residue} in the view`));
          row.append(cell);
          tbody.append(row);
        }
        table.append(caption, thead, tbody);
        pocket.append(table);
        pocket.append(make('p', 'sv-caveat', 'A scope for looking, not a claim that any residue matters. Distances are between heavy atoms, in the conformer named above.'));
      }

      function renderSequence() {
        sequence.textContent = '';
        const chains = (structure.sequences || []).filter(item => item.positions.length);
        if (!chains.length) { sequence.hidden = true; return; }
        sequence.hidden = false;
        const focusResidue = state.value.focus ? residueIndex(structure, state.value.focus.residue) : null;
        const focusChain = focusResidue !== null ? structure.residues[focusResidue].chain : null;
        if (!state.chain || !chains.some(item => item.chain === state.chain)) {
          state.chain = (chains.find(item => item.chain === focusChain) || chains[0]).chain;
        }
        const current = chains.find(item => item.chain === state.chain);
        const observed = current.positions.filter(position => position.observed).length;
        const total = current.positions.filter(position => !position.gap).length;
        sequence.append(make('summary', '', `Sequence · chain ${current.chain} · ${observed} of ${total} residues have coordinates`));
        if (chains.length > 1) {
          const picker = make('div', 'sv-chains');
          for (const item of chains) {
            const pick = button('sv-seg', item.chain, () => { state.chain = item.chain; renderSequence(); sequence.open = true; });
            pick.setAttribute('aria-pressed', String(item.chain === state.chain));
            picker.append(pick);
          }
          sequence.append(picker);
        }
        const strip = make('div', 'sv-strip');
        strip.setAttribute('role', 'group');
        strip.setAttribute('aria-label', `Sequence of chain ${current.chain}; residues without coordinates are shown faded`);
        // Blocks of ten, each with its first number, wrap as a whole.
        let count = 0, block = null;
        for (const position of current.positions) {
          if (position.gap) {
            const gap = make('span', 'sv-res gap', `…${position.gap}…`);
            gap.title = `${position.gap} residue(s) missing from the numbering; their identity is not known`;
            (block || strip).append(gap);
            continue;
          }
          count += 1;
          const residue = position.residue >= 0 ? structure.residues[position.residue] : null;
          const code = S.ONE_LETTER[position.resname] || (position.resname && position.resname.length === 1 ? position.resname : 'X');
          const span = make('span', `sv-res${position.observed ? ' ss-' + ((residue && residue.ss) || 'C') : ' missing'}`, code);
          span.title = `${position.resname || '?'}${position.resseq === null ? '' : position.resseq}${position.icode || ''}${position.observed ? '' : ' · not in the model (no coordinates)'}`;
          if (position.observed && residue) span.dataset.r = String(residue.index);
          if (count % 10 === 1) {
            block = make('span', 'sv-block');
            strip.append(block);
            const tick = make('span', 'sv-tick', position.resseq === null ? '' : String(position.resseq));
            tick.setAttribute('aria-hidden', 'true');
            block.append(tick);
          }
          block.append(span);
        }
        strip.addEventListener('click', event => {
          const target = event.target && event.target.closest ? event.target.closest('[data-r]') : null;
          if (target && state.viewer) { touch(); state.viewer.focusResidue(Number(target.dataset.r)); }
        });
        sequence.append(strip);
        const keyLine = make('p', 'sv-caveat', structure.ssSource === 'file'
          ? 'Underline: helix (solid), strand (double); faded letters have no coordinates. Secondary structure as the file states it.'
          : 'Underline: helix (solid), strand (double); faded letters have no coordinates. Secondary structure assigned in this browser from backbone hydrogen bonds.');
        sequence.append(keyLine);
      }

      function renderNotes() {
        notes.textContent = '';
        const lines = [];
        const v = state.value;
        if (v.workbook_selection_notes) lines.push(`Workbook: ${v.workbook_selection_notes}`);
        if (v.focus && v.focus.chosen_as) lines.push(`Focus ${v.focus.residue}: ${v.focus.chosen_as}.`);
        if (v.model) lines.push(`${v.model.chains.length} polymer chain${v.model.chains.length === 1 ? '' : 's'}; ${v.model.waters} waters; ${v.model.models_in_file} model${v.model.models_in_file === 1 ? '' : 's'} in the file.`);
        if (v.entry && v.entry.last_revision) lines.push(`Last revised by the PDB on ${v.entry.last_revision}.`);
        for (const note of v.notes || []) lines.push(note);
        if (structure.meta && structure.meta.predicted) lines.push(structure.meta.bColumn === 'plddt' ? 'A predicted model: its B-factor column holds pLDDT, the model\'s own confidence, not an experimental B-factor.' : 'A predicted model; the file does not say what its B-factor column holds.');
        if (!lines.length) { notes.hidden = true; return; }
        notes.hidden = false;
        notes.append(make('summary', '', `Notes · ${lines.length}`));
        const list = make('ul', 'sv-note-list');
        for (const line of lines) list.append(make('li', '', line));
        notes.append(list);
      }

      function renderLegend() {
        legend.textContent = '';
        if (!state.viewer) return;
        for (const entry of state.viewer.legend()) {
          const item = make('li');
          if (entry.note) { item.className = 'sv-legend-note'; item.textContent = entry.note; }
          else if (entry.ramp) {
            const bar = make('span', 'sv-ramp');
            bar.style.background = `linear-gradient(90deg, ${entry.ramp[0]}, ${entry.ramp[1]})`;
            item.append(make('span', 'sv-ramp-end', entry.from), bar, make('span', 'sv-ramp-end', entry.to), make('span', '', entry.label.replace('A^2', 'Å²')));
          } else {
            const swatch = make('span', 'sv-swatch');
            swatch.style.background = entry.color;
            item.append(swatch, make('span', '', entry.label));
          }
          legend.append(item);
        }
      }

      function renderToolbar() {
        focusButton.setAttribute('aria-pressed', String(state.mode === 'focus'));
        wholeButton.setAttribute('aria-pressed', String(state.mode === 'whole'));
        schemeSelect.value = state.scheme || '';
      }

      // ---- the viewer --------------------------------------------------------------------
      function touch() { state.used = ++clock; }

      function viewerOptions() {
        const focusing = state.mode === 'focus' && shown.focus.length;
        return {
          structure, conformer: state.chosen, scheme: state.scheme || undefined,
          focus: focusing ? shown.focus : [], roles: focusing ? shown.roles : {}, centerAtoms: focusing ? shown.centerAtoms : [],
          onMeasure: (list, error, aside) => {
            state.measurements = list.map(m => ({atoms: m.atoms.slice(), labels: m.labels.slice(), text: m.text, precise: m.precise || m.text, origin: m.origin,
              conformer: m.conformer, toolAtoms: m.toolAtoms ? m.toolAtoms.slice() : undefined, recomputed: Boolean(m.recomputed)}));
            state.aside = (aside || []).map(m => ({atoms: m.atoms.slice(), toolAtoms: m.toolAtoms ? m.toolAtoms.slice() : undefined, origin: m.origin, labels: m.labels.slice(), reason: m.reason}));
            renderMeasures();
            if (error) setHint(`Not measured: ${error}`);
          },
          onSelect: selection => { touch(); state.selection = selection; renderMeasures(); },
          onHint: text => setHint(text),
        };
      }

      let hintTimer = null;
      function setHint(text) {
        hint.textContent = text;
        hint.classList.add('flash');
        if (hintTimer) clearTimeout(hintTimer);
        hintTimer = setTimeout(() => { hint.classList.remove('flash'); hint.textContent = 'Drag to rotate · click atoms to measure · click the view, then scroll to zoom'; }, 2600);
      }

      function start() {
        if (state.destroyed || state.viewer) return;
        makeRoom(api);
        status.hidden = true;
        stage.querySelectorAll('.sv-parked').forEach(node => node.remove());
        try {
          state.viewer = V.create(stage, viewerOptions());
        } catch (error) {
          status.hidden = false;
          status.textContent = `This browser could not draw the structure: ${error.message}`;
          return;
        }
        liveViews.add(api);
        state.parked = false;
        // Replayed from their source atoms: the viewer makes each in the conformer
        // drawn now, which may have changed while this view was parked.
        const replay = state.seeded ? [...state.measurements, ...state.aside].map(m => ({atoms: m.atoms, origin: m.origin, toolAtoms: m.toolAtoms})) : seeds;
        state.seeded = true;
        const seen = new Set();
        const unique = replay.filter(m => {
          const key = m.atoms.join(',');
          if (seen.has(key) || !m.atoms.length || m.atoms.some(a => !structure.atoms[a])) return false;
          seen.add(key);
          return true;
        });
        if (unique.length) state.viewer.measureAll(unique); else renderMeasures();
        renderLegend();
        renderToolbar();
        stage.dataset.renderer = state.viewer.kind;
      }

      // Older views give their drawing context back and leave a picture behind.
      function park() {
        if (!state.viewer) return;
        let picture = '';
        try { picture = state.viewer.snapshot(''); } catch (_) { picture = ''; }
        state.viewer.destroy();
        state.viewer = null;
        liveViews.delete(api);
        state.parked = true;
        const parked = make('div', 'sv-parked');
        if (picture) {
          const image = make('img');
          image.src = picture;
          image.alt = `A still picture of ${record.id} as it was last shown`;
          parked.append(image);
        }
        parked.append(button('notice-action sv-resume', 'Resume the 3D view', () => start()));
        stage.append(parked);
      }

      function setMode(mode) {
        if (mode === state.mode) return;
        touch();
        state.mode = mode;
        if (state.viewer) {
          const focusing = mode === 'focus';
          state.viewer.setFocus(focusing ? shown.focus : [], focusing ? shown.roles : {}, focusing ? shown.centerAtoms : []);
        }
        renderToolbar();
        renderLegend();
      }

      function setConformer(letter) {
        touch();
        state.chosen = letter;
        state.conformer = V.drawnConformer(structure, letter);
        const again = Object.assign({}, args);
        delete again.measure;
        if (letter) again.conformer = letter; else delete again.conformer;
        try { state.value = Object.assign({}, T.summarize(record, again).value, {source: value.source}); } catch (error) { setHint(error.message); }
        // A parked view resumes in the new conformer, so its measurements are
        // made again there rather than listed with the old conformer's numbers.
        if (state.viewer) state.viewer.setConformer(letter);
        else if (state.parked) start();
        renderGeometry();
        renderPocket();
        renderLegend();
      }

      function exportPng() {
        if (!state.viewer) return;
        touch();
        const caption = `${record.id}${state.conformer ? ' · conformer ' + state.conformer : ''} · E-Agent structure view · coordinates: wwPDB (CC0)`;
        const link = make('a');
        link.href = state.viewer.snapshot(caption);
        link.download = `eagent-${record.id}${state.conformer ? '-' + state.conformer : ''}.png`;
        link.click();
      }

      function fullscreen() {
        touch();
        if (doc.fullscreenElement === root) { doc.exitFullscreen && doc.exitFullscreen(); return; }
        if (root.requestFullscreen) root.requestFullscreen().catch(() => setHint('This browser did not allow full screen here.'));
        else setHint('This browser cannot show this view full screen.');
      }

      function focusResidue(r) {
        if (!structure.residues[r]) return false;
        if (!state.viewer) start();
        if (!state.viewer) return false;
        touch();
        root.scrollIntoView({behavior: reduced() ? 'auto' : 'smooth', block: 'nearest'});
        return state.viewer.focusResidue(r);
      }

      function destroy() {
        state.destroyed = true;
        if (state.viewer) state.viewer.destroy();
        state.viewer = null;
        liveViews.delete(api);
        cards.delete(api);
        if (hintTimer) clearTimeout(hintTimer);
      }

      const api = {
        element: root, record, id: record.id, structure,
        get used() { return state.used; },
        get live() { return Boolean(state.viewer); },
        get value() { return state.value; },
        get viewer() { return state.viewer; },
        focusChain: () => {
          const r = state.value.focus ? residueIndex(structure, state.value.focus.residue) : null;
          return r === null ? null : structure.residues[r].chain;
        },
        start, park, focusResidue, destroy, setMode, setConformer,
      };
      cards.add(api);
      renderSource();
      renderGeometry();
      renderMeasures();
      renderPocket();
      renderSequence();
      renderNotes();
      renderToolbar();
      return api;
    }

    // Keep at most MAX_LIVE_VIEWS drawing contexts: browsers allow only a few.
    function makeRoom(except) {
      const running = [...liveViews].filter(card => card !== except);
      while (running.length >= MAX_LIVE_VIEWS) {
        running.sort((a, b) => a.used - b.used);
        running.shift().park();
      }
    }

    // A card goes into the page first and starts drawing once it has a size.
    function begin(card) {
      const go = () => { if (card.element.isConnected) card.start(); };
      if (win.requestAnimationFrame) win.requestAnimationFrame(go); else setTimeout(go, 0);
      return card;
    }
    function mount(card, container) {
      container.append(card.element);
      return begin(card);
    }

    // ---- a button that downloads a structure because the person asked --------------------
    function consentButton(id, container, reason = '') {
      const pinned = loader.pin(id);
      const box = make('div', 'sv-consent');
      const size = pinned && finite(pinned.bytes) ? `about ${bytesText(pinned.bytes)} ` : '';
      const cached = loader.cached(id);
      const action = button('notice-action', cached ? `View ${id} in 3D` : `View ${id} in 3D · download ${size}from files.rcsb.org`);
      const note = make('p', 'sv-consent-note', reason || (cached ? 'Already loaded in this tab; nothing is downloaded.'
        : 'The download sends the ID and your IP address to the RCSB PDB, as any download does. Audited entries are checked against E-Agent\'s SHA-256 pin.'));
      const error = make('p', 'field-error');
      error.hidden = true;
      action.addEventListener('click', async () => {
        action.disabled = true;
        action.textContent = `Loading ${id}…`;
        error.hidden = true;
        const stop = loader.onProgress(({key, bytes}) => { if (key === id) action.textContent = `Loading ${id}… ${bytesText(bytes)} read`; });
        try {
          const record = await loader.load(id, {consent: true});
          action.textContent = `Drawing ${id}…`;
          await nextFrame();
          const {value, view} = T.summarize(record, {});
          const card = structureCard(record, {value, view, origin: 'person'});
          box.replaceWith(card.element);
          begin(card);
        } catch (failure) {
          action.disabled = false;
          action.textContent = `Try ${id} again`;
          error.textContent = failure.message;
          error.hidden = false;
        } finally {
          stop();
        }
      });
      box.append(action, note, error);
      container.append(box);
      return box;
    }

    // ---- compute results as pictures -------------------------------------------------------
    function alignmentCard(value) {
      if (typeof value.aligned_a !== 'string' || typeof value.aligned_b !== 'string' || value.aligned_a.length !== value.aligned_b.length) return null;
      const root = make('section', 'sv-card viz-card');
      root.setAttribute('aria-label', 'Sequence alignment');
      const head = make('header', 'sv-head');
      const row = make('div', 'sv-title-row');
      row.append(make('span', 'sv-kicker', 'ALIGNMENT · COMPUTED ON THIS DEVICE'), make('strong', 'sv-id', `${value.identical_columns} identical of ${value.aligned_pair_columns} aligned columns`),
        make('span', 'sv-sub', `${value.gap_columns} gap column${value.gap_columns === 1 ? '' : 's'} · ${value.method}`));
      head.append(row);
      root.append(head);
      const block = make('div', 'viz-alignment');
      block.setAttribute('role', 'img');
      const a = value.aligned_a, b = value.aligned_b, width = 60;
      let ia = 0, ib = 0;
      for (let start = 0; start < a.length; start += width) {
        const sa = a.slice(start, start + width), sb = b.slice(start, start + width);
        const fromA = ia + 1, fromB = ib + 1;
        ia += sa.replace(/-/g, '').length; ib += sb.replace(/-/g, '').length;
        const lineA = make('div', 'viz-line'), mid = make('div', 'viz-line viz-mid'), lineB = make('div', 'viz-line');
        lineA.append(make('span', 'viz-pos', String(fromA)));
        mid.append(make('span', 'viz-pos', ''));
        lineB.append(make('span', 'viz-pos', String(fromB)));
        for (let k = 0; k < sa.length; k += 1) {
          const same = sa[k] === sb[k] && sa[k] !== '-';
          const gap = sa[k] === '-' || sb[k] === '-';
          const cls = same ? 'viz-same' : gap ? 'viz-gap' : 'viz-diff';
          lineA.append(make('span', `viz-c ${cls}`, sa[k]));
          mid.append(make('span', 'viz-c', same ? '|' : gap ? ' ' : '·'));
          lineB.append(make('span', `viz-c ${cls}`, sb[k]));
        }
        lineA.append(make('span', 'viz-pos end', String(ia)));
        lineB.append(make('span', 'viz-pos end', String(ib)));
        block.append(lineA, mid, lineB);
      }
      block.setAttribute('aria-label', `Alignment of ${value.length_a} and ${value.length_b} residues: ${value.identical_columns} identical columns marked with a bar, mismatches with a dot, gaps with a dash.`);
      root.append(block);
      root.append(make('p', 'sv-caveat', '| identical · mismatch, - gap. Identity counts aligned columns only; read it with the coverage and the gaps.'));
      return root;
    }

    function intervalCard(value) {
      const p = value.proportion_percent, lo = value.lower_percent, hi = value.upper_percent;
      if (![p, lo, hi].every(finite)) return null;
      const root = make('section', 'sv-card viz-card');
      root.setAttribute('aria-label', 'Binomial interval');
      const head = make('header', 'sv-head');
      const row = make('div', 'sv-title-row');
      row.append(make('span', 'sv-kicker', 'INTERVAL · COMPUTED ON THIS DEVICE'),
        make('strong', 'sv-id', `${value.successes} of ${value.trials} · ${p.toFixed(1)}%`),
        make('span', 'sv-sub', `${finite(value.confidence_percent) ? value.confidence_percent.toFixed(0) + '% ' : ''}Wilson interval ${lo.toFixed(1)}% to ${hi.toFixed(1)}%`));
      head.append(row);
      root.append(head);
      const svgNS = 'http://www.w3.org/2000/svg';
      const svg = doc.createElementNS(svgNS, 'svg');
      svg.setAttribute('viewBox', '0 0 600 64');
      svg.setAttribute('class', 'viz-interval');
      svg.setAttribute('role', 'img');
      svg.setAttribute('aria-label', `Observed ${p.toFixed(1)} percent, interval from ${lo.toFixed(1)} to ${hi.toFixed(1)} percent, on a scale from 0 to 100 percent.`);
      const x = v => 20 + v / 100 * 560;
      const el = (name, attrs) => { const node = doc.createElementNS(svgNS, name); for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v)); svg.append(node); return node; };
      el('line', {x1: x(0), x2: x(100), y1: 30, y2: 30, class: 'viz-axis'});
      for (const tick of [0, 25, 50, 75, 100]) {
        el('line', {x1: x(tick), x2: x(tick), y1: 26, y2: 34, class: 'viz-axis'});
        el('text', {x: x(tick), y: 52, class: 'viz-tick', 'text-anchor': 'middle'}).textContent = `${tick}%`;
      }
      el('line', {x1: x(lo), x2: x(hi), y1: 30, y2: 30, class: 'viz-range'});
      el('line', {x1: x(lo), x2: x(lo), y1: 22, y2: 38, class: 'viz-range-end'});
      el('line', {x1: x(hi), x2: x(hi), y1: 22, y2: 38, class: 'viz-range-end'});
      el('circle', {cx: x(p), cy: 30, r: 5, class: 'viz-point'});
      el('text', {x: x(p), y: 15, class: 'viz-label', 'text-anchor': 'middle'}).textContent = `${p.toFixed(1)}%`;
      root.append(svg);
      if (value.note) root.append(make('p', 'sv-caveat', value.note));
      return root;
    }

    // ---- one run of the agent -----------------------------------------------------------------
    // Cards are shown as results arrive and move into the answer when it comes.
    function run(container, {label = ''} = {}) {
      const box = make('div', 'sv-run');
      const made = [];
      const entryBoxes = new Map();
      const ensure = () => { if (!box.isConnected && container) container.append(box); };

      function add(result) {
        if (!plainObject(result) || typeof result.tool !== 'string') return;
        try {
          if (result.tool === T.TOOL) addView(result);
          else if (result.tool === 'structure_entry' && result.ok && plainObject(result.value)) addEntry(result.value);
          else if (result.tool === 'list_structure_entries' && result.ok && plainObject(result.value) && Array.isArray(result.value.entries)) addList(result.value.entries);
          else if (result.tool === 'align_sequences' && result.ok && plainObject(result.value)) { const node = alignmentCard(result.value); if (node) { ensure(); box.append(node); } }
          else if (result.tool === 'wilson_interval' && result.ok && plainObject(result.value)) { const node = intervalCard(result.value); if (node) { ensure(); box.append(node); } }
          else if (framework) { const node = framework.card(result); if (node) { ensure(); box.append(node); } }
        } catch (error) {
          ensure();
          box.append(make('p', 'run-notice', `A result could not be drawn: ${error.message}`));
        }
      }

      function addView(result) {
        const id = result.arguments && typeof result.arguments.pdb_id === 'string' ? result.arguments.pdb_id.trim().toUpperCase() : '';
        if (!result.ok) {
          ensure();
          const notice = make('div', 'sv-refused');
          notice.append(make('p', 'field-error', `${T.TOOL} for ${id || 'a structure'}: ${result.refusal || 'refused'}`));
          box.append(notice);
          if (/^[0-9][A-Z0-9]{3}$/.test(id) && ['downloads_off', 'network', 'cancelled'].includes(result.refusal_kind)) consentButton(id, notice);
          return;
        }
        if (result.truncated) { ensure(); box.append(make('p', 'run-notice', `The result for ${id} was cut short to fit the agent loop, so it is not drawn.`)); return; }
        const cite = result.value && result.value.cite;
        const shown = cite ? loader.view(cite.row) : null;
        const record = shown ? loader.cached(shown.key) : null;
        if (!record) { ensure(); box.append(make('p', 'run-notice', `The view of ${id} is no longer in this tab; ask again to see it.`)); return; }
        ensure();
        // The placeholder for this entry gives way to the view, unless the person
        // already opened a view from it: that one is theirs and stays (removing
        // it would also leave its drawing context running unseen).
        const existing = entryBoxes.get(record.id);
        if (existing) {
          if (![...cards].some(card => existing.contains(card.element))) existing.remove();
          entryBoxes.delete(record.id);
        }
        const card = structureCard(record, {value: result.value, view: shown, args: result.arguments || {}, cite, origin: 'agent', label});
        made.push(card);
        mount(card, box);
      }

      function addEntry(value) {
        const id = typeof value.pdb_id === 'string' ? value.pdb_id.toUpperCase() : '';
        if (!/^[0-9][A-Z0-9]{3}$/.test(id) || entryBoxes.has(id) || made.some(card => card.id === id)) return;
        ensure();
        const holder = make('div', 'sv-entry');
        holder.append(make('span', 'sv-kicker', `STRUCTURE ${id}`));
        consentButton(id, holder);
        entryBoxes.set(id, holder);
        box.append(holder);
      }

      function addList(entries) {
        const ids = entries.map(entry => (entry && typeof entry.pdb_id === 'string' ? entry.pdb_id.toUpperCase() : '')).filter(id => /^[0-9][A-Z0-9]{3}$/.test(id));
        if (!ids.length) return;
        ensure();
        const holder = make('div', 'sv-entry-list');
        holder.append(make('span', 'sv-kicker', 'OPEN IN 3D'));
        const list = make('div', 'sv-chip-row');
        for (const entry of entries) {
          const id = entry && typeof entry.pdb_id === 'string' ? entry.pdb_id.toUpperCase() : '';
          if (!/^[0-9][A-Z0-9]{3}$/.test(id)) continue;
          const pick = button('sv-entry-pick', id, null, `${[entry.enzyme, entry.variant].filter(Boolean).join(' ')}: download from files.rcsb.org and view in 3D`);
          pick.addEventListener('click', () => {
            pick.disabled = true;
            const slot = make('div', 'sv-slot');
            holder.after(slot);
            open(id, slot).catch(error => { slot.append(make('p', 'field-error', `${id}: ${error.message}`)); }).finally(() => { pick.disabled = false; });
          });
          list.append(pick);
        }
        holder.append(list, make('p', 'sv-consent-note', 'Each opens a download from files.rcsb.org (the RCSB PDB), checked against E-Agent\'s SHA-256 pin.'));
        box.append(holder);
      }

      // Into the answer, after its text and before its trace; then residue names
      // in the answer become links into the view.
      function attach(article) {
        if (!article || !box.childNodes.length) { box.remove(); return; }
        const body = article.querySelector('.message-body');
        if (body && body.nextSibling) article.insertBefore(box, body.nextSibling);
        else article.append(box);
        const card = made[made.length - 1];
        if (card && body) linkMentions(body, card);
      }

      return {element: box, add, attach, cards: () => made.slice()};
    }

    // ---- residue names in an answer, linked to the view ------------------------------------------
    function linkMentions(body, card) {
      const structure = card.structure;
      const prefer = card.focusChain();
      const resolve = (chain, residueText, aminoName, number) => {
        if (chain) {
          const found = S.findResidues(structure, {chain, residue: residueText.toUpperCase()});
          return found.length === 1 ? found[0] : null;
        }
        const name = aminoName.toUpperCase(), resseq = Number(number);
        const found = structure.residues.filter(residue => residue.resname === name && residue.resseq === resseq && !residue.icode);
        if (!found.length) return null;
        return found.find(residue => residue.chain === prefer) || found[0];
      };
      let linked = 0;
      for (const node of [...body.childNodes]) {
        if (node.nodeType !== 3 || !node.nodeValue) continue;
        const text = node.nodeValue;
        const pattern = mentionPattern();
        const parts = [];
        let last = 0, match;
        while ((match = pattern.exec(text)) !== null && linked < 60) {
          const residue = resolve(match[1], match[2], match[3], match[4]);
          if (!residue) continue;
          parts.push(doc.createTextNode(text.slice(last, match.index)));
          const link = button('sv-mention', match[0], () => card.focusResidue(residue.index), `Show ${S.residueLabel(residue)} in the 3D view of ${card.id}`);
          parts.push(link);
          last = match.index + match[0].length;
          linked += 1;
        }
        if (!parts.length) continue;
        parts.push(doc.createTextNode(text.slice(last)));
        node.replaceWith(...parts);
      }
      return linked;
    }

    // ---- opened by the person ---------------------------------------------------------------------
    // A large entry takes a while to arrive and to read, so how far it has got
    // is shown until its view is mounted.
    async function open(idOrFile, container) {
      const byId = typeof idOrFile === 'string';
      const name = byId ? idOrFile.trim().toUpperCase() : String(idOrFile.name || 'structure').slice(0, 120);
      const status = make('p', 'sv-progress', `Loading ${name}…`);
      status.setAttribute('role', 'status');
      if (container) container.append(status);
      const stop = loader.onProgress(({key, bytes}) => { if (key === (byId ? name : `file:${name}`)) status.textContent = `Loading ${name}… ${bytesText(bytes)} read`; });
      try {
        const record = byId ? await loader.load(idOrFile, {consent: true}) : await loader.fromFile(idOrFile);
        status.textContent = `Drawing ${name}…`;
        await nextFrame();
        const {value, view} = T.summarize(record, {});
        const card = structureCard(record, {value, view, origin: 'person'});
        return mount(card, container);
      } finally {
        stop();
        status.remove();
      }
    }

    function setDownloads(on) {
      downloads = Boolean(on);
      storage.set(DOWNLOADS_KEY, downloads ? 'on' : 'off');
    }

    function reset() {
      for (const card of [...cards]) card.destroy();
    }

    return {
      loader, run, open, linkMentions, reset, consentButton,
      downloadsAllowed: () => downloads, setDownloads,
      liveCount: () => liveViews.size, cardCount: () => cards.size,
      alignmentCard, intervalCard,
    };
  }

  const api = {create, MAX_LIVE_VIEWS, mentionPattern};
  scope.EAgentVisuals = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : window);
