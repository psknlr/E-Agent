/* What the framework tools found, drawn in the conversation.
 *
 * A record read from UniProtKB, InterPro, PDBe, AlphaFold DB or Rhea is not
 * just text for the model: it is a picture of a protein, and the person asking
 * about an enzyme understands it faster as one. So each result is drawn as it
 * arrives — the sites along the chain, the domains that make it up, which
 * residues an experimental structure actually covers, how confident a
 * predicted model is at every position, and how conserved each position is
 * among the homologs named.
 *
 * The drawing obeys the same rule the records do. A chart says what its
 * record says:
 *
 * - Every card is headed with where the data came from and what kind of claim
 *   it is. A predicted model says PREDICTED MODEL on its face, at every
 *   confidence, and its chart is a confidence chart, not a structure.
 * - Nothing is interpolated. A position the resource does not cover is a gap
 *   in the line, not a line drawn through it.
 * - Colour never carries meaning alone: every band, lane and series is named
 *   in text as well, each chart has a table behind it, and the categorical
 *   colours are checked for contrast and for colour-vision separation in both
 *   the light and the dark palette.
 * - No chart ranks anything. There is no score here, and no axis whose units
 *   this page invented.
 */
(function (scope) {
  'use strict';

  const W = 720, H = 168;
  const PAD = Object.freeze({left: 46, right: 58, top: 14, bottom: 26});
  const SVG_NS = 'http://www.w3.org/2000/svg';
  // One lane per overlapping run, so nothing is drawn on top of anything else.
  const LANE_H = 18, LANE_GAP = 6, MAX_LANES = 8;
  const TRACK_MIN = 3;
  // InterPro entry type -> the fixed categorical slot it is drawn in. The
  // order never changes with the data, so a filter cannot repaint a type.
  const TYPE_SLOT = Object.freeze({
    family: 1, domain: 2, homologous_superfamily: 3, repeat: 4,
    site: 0, conserved_site: 0, binding_site: 0, active_site: 0, ptm: 0, unknown: 0,
  });
  const TYPE_LABEL = Object.freeze({
    family: 'family', domain: 'domain', homologous_superfamily: 'homologous superfamily',
    repeat: 'repeat', site: 'site', conserved_site: 'conserved site', binding_site: 'binding site',
    active_site: 'active site', ptm: 'PTM', unknown: 'unclassified',
  });
  const SITE_SHAPE = Object.freeze({
    'active site': 'diamond', 'binding site': 'bar', site: 'tick', domain: 'bar',
  });
  const KIND_LABEL = Object.freeze({
    experimental_record: 'EXPERIMENTAL RECORD',
    curated_annotation: 'CURATED ANNOTATION',
    reaction_annotation: 'REACTION — NOT ABOUT ANY PROTEIN',
    predicted_model: 'PREDICTED MODEL — NOT A MEASUREMENT',
    computed_here: 'COMPUTED ON THIS DEVICE',
  });

  const finite = value => typeof value === 'number' && Number.isFinite(value);
  const plainObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
  const clamp = (value, low, high) => Math.min(high, Math.max(low, value));

  // ---- geometry, with no DOM in it ---------------------------------------

  const scale = (domainLow, domainHigh, rangeLow, rangeHigh) => value => {
    if (domainHigh === domainLow) return (rangeLow + rangeHigh) / 2;
    return rangeLow + (clamp(value, Math.min(domainLow, domainHigh), Math.max(domainLow, domainHigh)) - domainLow) / (domainHigh - domainLow) * (rangeHigh - rangeLow);
  };

  // A series drawn at one point per pixel column. Positions the data does not
  // hold break the path rather than being bridged, and each column keeps the
  // lowest value in it so a single bad residue is never averaged away.
  function reduceSeries(points, from, to, columns) {
    if (!points.length || columns < 1) return [];
    const bins = new Array(columns).fill(null);
    for (const point of points) {
      if (!finite(point.position) || !finite(point.value)) continue;
      if (point.position < from || point.position > to) continue;
      const index = to === from ? 0 : Math.min(columns - 1, Math.floor((point.position - from) / (to - from + 1) * columns));
      const bin = bins[index];
      if (!bin) bins[index] = {position: point.position, value: point.value, lowest: point.value, highest: point.value, count: 1};
      else {
        bin.count += 1;
        bin.lowest = Math.min(bin.lowest, point.value);
        bin.highest = Math.max(bin.highest, point.value);
        bin.value = bin.lowest;
      }
    }
    return bins.map((bin, index) => (bin ? Object.assign({column: index}, bin) : null));
  }

  // Broken into runs so a gap in the data is a gap in the line.
  function pathRuns(bins, x, y) {
    const runs = [];
    let run = null;
    bins.forEach(bin => {
      if (!bin) { run = null; return; }
      if (!run) { run = []; runs.push(run); }
      run.push(`${x(bin.column).toFixed(1)},${y(bin.value).toFixed(1)}`);
    });
    return runs.filter(points => points.length).map(points => points.join(' '));
  }

  // Stack items into as few lanes as will hold them without overlap.
  function laneLayout(items, {gap = 6, maxLanes = MAX_LANES} = {}) {
    const lanes = [];
    const placed = [];
    for (const item of items) {
      if (!finite(item.start) || !finite(item.end)) continue;
      let index = lanes.findIndex(end => item.start > end + gap);
      if (index === -1) {
        if (lanes.length >= maxLanes) { placed.push(Object.assign({}, item, {lane: null})); continue; }
        lanes.push(-Infinity);
        index = lanes.length - 1;
      }
      lanes[index] = item.end;
      placed.push(Object.assign({}, item, {lane: index}));
    }
    return {rows: placed.filter(item => item.lane !== null), lanes: lanes.length, dropped: placed.filter(item => item.lane === null).length};
  }

  // Round ticks for a 1..length residue axis.
  function ticksFor(length, wanted = 6) {
    if (!finite(length) || length < 2) return [1];
    const raw = length / wanted;
    const magnitude = Math.pow(10, Math.floor(Math.log10(raw)));
    const step = [1, 2, 5, 10].map(factor => factor * magnitude).find(value => value >= raw) || magnitude * 10;
    const out = [1];
    for (let value = step; value < length; value += step) if (value > 1) out.push(value);
    out.push(length);
    return [...new Set(out)];
  }

  const pct = value => (finite(value) ? `${value.toFixed(value >= 10 ? 0 : 1)}%` : '—');

  // ---- the cards ---------------------------------------------------------

  function create({document: documentRef = (typeof document !== 'undefined' ? document : null)} = {}) {
    const doc = documentRef;
    if (!doc) throw new Error('The framework cards need a document.');

    const make = (tag, className, text) => {
      const node = doc.createElement(tag);
      if (className) node.className = className;
      if (text !== undefined && text !== null) node.textContent = String(text);
      return node;
    };
    const svgEl = (parent, name, attrs, text) => {
      const node = doc.createElementNS(SVG_NS, name);
      for (const [key, value] of Object.entries(attrs || {})) node.setAttribute(key, String(value));
      if (text !== undefined && text !== null) node.textContent = String(text);
      if (parent) parent.append(node);
      return node;
    };

    function shell(kicker, title, subtitle, label) {
      const root = make('section', 'sv-card viz-card fw-card');
      root.setAttribute('aria-label', label || title);
      const head = make('header', 'sv-head');
      const row = make('div', 'sv-title-row');
      row.append(make('span', 'sv-kicker', kicker));
      row.append(make('strong', 'sv-id', title));
      if (subtitle) row.append(make('span', 'sv-sub', subtitle));
      head.append(row);
      root.append(head);
      return root;
    }

    function provenance(value) {
      const source = plainObject(value) && plainObject(value.source) ? value.source : {};
      const line = make('p', 'fw-source');
      const name = source.resource || 'a public resource';
      const what = source.accession || source.query || '';
      line.append(make('span', 'fw-source-name', what ? `${name} · ${what}` : name));
      if (typeof source.url === 'string' && /^https:\/\//.test(source.url)) {
        const link = make('a', 'fw-source-link', 'open');
        link.setAttribute('href', source.url);
        link.setAttribute('target', '_blank');
        link.setAttribute('rel', 'noopener noreferrer nofollow');
        line.append(link);
      }
      if (typeof source.retrieved_at === 'string' && source.retrieved_at) {
        line.append(make('span', 'fw-source-when', `read ${source.retrieved_at.slice(0, 16).replace('T', ' ')} UTC`));
      }
      return line;
    }

    const caveat = (root, value) => {
      if (plainObject(value) && typeof value.claim === 'string' && value.claim) root.append(make('p', 'sv-caveat', value.claim));
      if (plainObject(value) && typeof value.shortened === 'string' && value.shortened) root.append(make('p', 'sv-caveat', value.shortened));
    };

    // A table behind every chart, so the numbers are readable without colour
    // and without a pointer.
    function tableView(root, caption, headers, rows) {
      if (!rows.length) return;
      const box = make('details', 'fw-table');
      box.append(make('summary', '', `${caption} (${rows.length} row${rows.length === 1 ? '' : 's'})`));
      const table = make('table', 'fw-grid');
      const head = make('thead'), headRow = make('tr');
      for (const header of headers) headRow.append(make('th', '', header));
      head.append(headRow);
      const body = make('tbody');
      for (const row of rows.slice(0, 200)) {
        const line = make('tr');
        for (const cell of row) line.append(make('td', '', cell === null || cell === undefined ? '—' : cell));
        body.append(line);
      }
      table.append(head, body);
      box.append(table);
      root.append(box);
    }

    function legend(root, items) {
      if (items.length < 2) return;
      const box = make('ul', 'fw-legend');
      for (const item of items) {
        const entry = make('li', 'fw-legend-item');
        const swatch = make('span', `fw-swatch fw-slot-${item.slot}`);
        swatch.setAttribute('aria-hidden', 'true');
        entry.append(swatch, make('span', 'fw-legend-label', item.label));
        if (finite(item.count)) entry.append(make('span', 'fw-legend-count', String(item.count)));
        box.append(entry);
      }
      root.append(box);
    }

    // ---- the sequence axis shared by every track and line chart ----------

    function axis(svg, length, {y = H - PAD.bottom + 1, label = 'residue'} = {}) {
      const x = scale(1, Math.max(2, length), PAD.left, W - PAD.right);
      svgEl(svg, 'line', {x1: PAD.left, x2: W - PAD.right, y1: y, y2: y, class: 'viz-axis'});
      for (const tick of ticksFor(length)) {
        const at = x(tick);
        svgEl(svg, 'line', {x1: at, x2: at, y1: y, y2: y + 4, class: 'viz-axis'});
        svgEl(svg, 'text', {x: at, y: y + 16, class: 'viz-tick', 'text-anchor': tick === 1 ? 'start' : (tick === length ? 'end' : 'middle')}, String(tick));
      }
      svgEl(svg, 'text', {x: W - PAD.right, y: y + 16, class: 'fw-axis-name', 'text-anchor': 'start', dx: 8}, label);
      return x;
    }

    function chart(label) {
      const svg = doc.createElementNS(SVG_NS, 'svg');
      svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
      svg.setAttribute('class', 'fw-chart');
      svg.setAttribute('role', 'img');
      svg.setAttribute('preserveAspectRatio', 'xMidYMid meet');
      svg.setAttribute('aria-label', label);
      return svg;
    }

    // A crosshair and a readout that follows the pointer. The chart is
    // readable without it: the table view holds the same numbers.
    function hover(root, svg, bins, {x, y, format}) {
      const readout = make('p', 'fw-readout');
      readout.setAttribute('aria-live', 'off');
      readout.textContent = format(null);
      const line = svgEl(svg, 'line', {x1: 0, x2: 0, y1: PAD.top, y2: H - PAD.bottom, class: 'fw-crosshair', opacity: 0});
      const dot = svgEl(svg, 'circle', {cx: 0, cy: 0, r: 4.5, class: 'fw-cursor', opacity: 0});
      const columns = bins.filter(Boolean);
      if (!columns.length || typeof svg.addEventListener !== 'function') { root.append(readout); return; }
      const move = event => {
        const box = typeof svg.getBoundingClientRect === 'function' ? svg.getBoundingClientRect() : null;
        if (!box || !box.width) return;
        const local = (event.clientX - box.left) / box.width * W;
        let best = columns[0];
        for (const bin of columns) if (Math.abs(x(bin.column) - local) < Math.abs(x(best.column) - local)) best = bin;
        line.setAttribute('x1', x(best.column)); line.setAttribute('x2', x(best.column));
        line.setAttribute('opacity', 1);
        dot.setAttribute('cx', x(best.column)); dot.setAttribute('cy', y(best.value));
        dot.setAttribute('opacity', 1);
        readout.textContent = format(best);
      };
      const leave = () => { line.setAttribute('opacity', 0); dot.setAttribute('opacity', 0); readout.textContent = format(null); };
      svg.addEventListener('pointermove', move);
      svg.addEventListener('pointerleave', leave);
      root.append(readout);
    }

    // ---- predicted-model confidence --------------------------------------

    function confidenceCard(value, visual) {
      const residues = (visual.residues || []).filter(row => plainObject(row) && finite(row.position) && finite(row.plddt));
      if (residues.length < 2) return null;
      const from = residues[0].position, to = residues[residues.length - 1].position;
      const root = shell('ALPHAFOLD · ' + KIND_LABEL.predicted_model, `${visual.accession} · mean pLDDT ${visual.mean}`,
        `${residues.length} residues modelled`, `Predicted model confidence for ${visual.accession}`);
      root.append(provenance(value));

      const svg = chart(`Per-residue predicted confidence for ${visual.accession}, from residue ${from} to ${to}. `
        + (visual.bands || []).map(band => `${band.percent}% ${band.band}`).join(', ') + '.');
      // At most one column per residue, so a short chain is drawn as one line
      // and not as a row of isolated points; a column still breaks where the
      // model has no residue at all. The x axis is in columns, not pixels, so
      // the last residue lands at the right-hand edge.
      const columns = Math.max(2, Math.min(Math.round(W - PAD.left - PAD.right), to - from + 1));
      const x = scale(0, columns - 1, PAD.left, W - PAD.right);
      const atColumn = position => x((position - from) / Math.max(1, to - from) * (columns - 1));
      const y = scale(0, 100, H - PAD.bottom, PAD.top);
      // The published bands, as quiet rules with their names at the right.
      for (const edge of [50, 70, 90]) {
        svgEl(svg, 'line', {x1: PAD.left, x2: W - PAD.right, y1: y(edge), y2: y(edge), class: 'fw-rule'});
        svgEl(svg, 'text', {x: PAD.left - 8, y: y(edge) + 4, class: 'viz-tick', 'text-anchor': 'end'}, String(edge));
      }
      for (const band of [{at: 95, name: 'very high'}, {at: 80, name: 'confident'}, {at: 60, name: 'low'}, {at: 25, name: 'very low'}]) {
        svgEl(svg, 'text', {x: W - PAD.right + 8, y: y(band.at) + 4, class: 'fw-band-name'}, band.name);
      }
      const bins = reduceSeries(residues.map(row => ({position: row.position, value: row.plddt})), from, to, columns);
      for (const run of pathRuns(bins, x, y)) svgEl(svg, 'polyline', {points: run, class: 'fw-line', fill: 'none'});
      // Everything below the confident band, marked once, named in words.
      const spanY = H - PAD.bottom - 4;
      for (const span of (visual.spans || []).slice(0, 40)) {
        if (!finite(span.start) || !finite(span.end)) continue;
        const left = atColumn(span.start), right = atColumn(span.end);
        svgEl(svg, 'line', {x1: left, x2: Math.max(right, left + TRACK_MIN), y1: spanY, y2: spanY, class: 'fw-span'});
      }
      for (const position of (visual.marked || [])) {
        const found = residues.find(row => row.position === position);
        if (!found) continue;
        const at = atColumn(position);
        svgEl(svg, 'circle', {cx: at, cy: y(found.plddt), r: 4.5, class: 'fw-mark'});
        svgEl(svg, 'text', {x: at, y: y(found.plddt) - 10, class: 'viz-label', 'text-anchor': 'middle'}, `${position}`);
      }
      axis(svg, Math.max(2, to - from + 1), {label: `residue ${from}–${to}`});
      root.append(svg);
      hover(root, svg, bins, {x, y, format: bin => (bin
        ? `residue ${Math.round(from + bin.column / Math.max(1, columns - 1) * (to - from))} · pLDDT ${bin.value.toFixed(1)}${bin.count > 1 ? ` (lowest of ${bin.count})` : ''}`
        : 'Point at the line to read a residue. The line breaks where the model has no residue.')});
      // The bands are named, not coloured: the line is one hue, and the only
      // coloured mark on the chart is the strip under the stretches below 70.
      const bandList = make('ul', 'fw-bands');
      for (const band of (visual.bands || [])) {
        const item = make('li', 'fw-band');
        item.append(make('span', 'fw-band-key', `${band.band} ≥ ${band.at_least}`));
        item.append(make('span', 'fw-band-count', `${band.residues} residue${band.residues === 1 ? '' : 's'} · ${band.percent}%`));
        bandList.append(item);
      }
      if ((visual.bands || []).length) root.append(bandList);
      if ((visual.spans || []).length) {
        root.append(make('p', 'fw-readout fw-span-key', `The amber strip under the line marks every stretch below pLDDT 70: ${visual.spans.length === 1 ? 'one' : visual.spans.length} of them, the longest ${visual.spans[0].residues} residue${visual.spans[0].residues === 1 ? '' : 's'} from ${visual.spans[0].start} to ${visual.spans[0].end}.`));
      }
      tableView(root, 'Stretches below pLDDT 70', ['from', 'to', 'residues', 'lowest pLDDT'],
        (visual.spans || []).map(span => [span.start, span.end, span.residues, span.lowest_plddt]));
      caveat(root, value);
      return root;
    }

    // ---- conservation ----------------------------------------------------

    function conservationCard(value, visual) {
      const columnsIn = (visual.columns || []).filter(column => plainObject(column) && finite(column.position) && finite(column.identity_percent));
      if (columnsIn.length < 2) return null;
      const from = columnsIn[0].position, to = columnsIn[columnsIn.length - 1].position;
      const homologs = (visual.homologs || []).length;
      const root = shell('CONSERVATION · ' + KIND_LABEL.computed_here,
        `${visual.accession} · ${columnsIn.filter(column => column.identity_percent === 100).length} of ${columnsIn.length} positions invariant`,
        `across ${homologs} homolog${homologs === 1 ? '' : 's'}`, `Conservation profile for ${visual.accession}`);
      root.append(provenance(value));

      const svg = chart(`Per-position identity across ${homologs} homologs of ${visual.accession}, residues ${from} to ${to}.`);
      const columns = Math.max(2, Math.min(Math.round(W - PAD.left - PAD.right), to - from + 1));
      const x = scale(0, columns - 1, PAD.left, W - PAD.right);
      const atColumn = position => x((position - from) / Math.max(1, to - from) * (columns - 1));
      const y = scale(0, 100, H - PAD.bottom, PAD.top);
      for (const edge of [0, 50, 100]) {
        svgEl(svg, 'line', {x1: PAD.left, x2: W - PAD.right, y1: y(edge), y2: y(edge), class: 'fw-rule'});
        svgEl(svg, 'text', {x: PAD.left - 8, y: y(edge) + 4, class: 'viz-tick', 'text-anchor': 'end'}, `${edge}%`);
      }
      const bins = reduceSeries(columnsIn.map(column => ({position: column.position, value: column.identity_percent})), from, to, columns);
      for (const run of pathRuns(bins, x, y)) svgEl(svg, 'polyline', {points: run, class: 'fw-line', fill: 'none'});
      for (const position of (visual.marked || [])) {
        const found = columnsIn.find(column => column.position === position);
        if (!found) continue;
        const at = atColumn(position);
        svgEl(svg, 'circle', {cx: at, cy: y(found.identity_percent), r: 4.5, class: 'fw-mark'});
        svgEl(svg, 'text', {x: at, y: y(found.identity_percent) - 10, class: 'viz-label', 'text-anchor': 'middle'}, `${found.residue || ''}${position}`);
      }
      axis(svg, Math.max(2, to - from + 1), {label: `residue ${from}–${to}`});
      root.append(svg);
      const at = index => columnsIn[Math.min(columnsIn.length - 1, Math.round(index / Math.max(1, columns - 1) * (columnsIn.length - 1)))];
      hover(root, svg, bins, {x, y, format: bin => {
        if (!bin) return 'Point at the line to read a position. Identity counts only the homologs named above.';
        const column = at(bin.column);
        const swaps = (column.replacements || []).map(swap => `${swap.residue}×${swap.homologs}`).join(' ');
        return `${column.residue}${column.position} · ${pct(column.identity_percent)} identical${swaps ? ` · replaced by ${swaps}` : ''}`;
      }});
      const variable = [...columnsIn].sort((a, b) => a.identity_percent - b.identity_percent).slice(0, 30);
      tableView(root, 'Most variable positions', ['position', 'residue', 'identity', 'replaced by'],
        variable.map(column => [column.position, column.residue, pct(column.identity_percent),
          (column.replacements || []).map(swap => `${swap.residue}×${swap.homologs}`).join(' ') || '—']));
      caveat(root, value);
      return root;
    }

    // ---- domain architecture ---------------------------------------------

    function domainCard(value, visual) {
      const length = finite(visual.length) ? visual.length : null;
      const entries = (visual.entries || []).filter(entry => plainObject(entry) && Array.isArray(entry.fragments) && entry.fragments.length);
      if (!length || !entries.length) return null;
      const root = shell('INTERPRO · ' + KIND_LABEL.curated_annotation, `${visual.accession} · ${entries.length} signature${entries.length === 1 ? '' : 's'}`,
        `${length} residues`, `Domain architecture of ${visual.accession}`);
      root.append(provenance(value));

      const items = entries.map(entry => ({
        start: Math.min(...entry.fragments.map(fragment => fragment.start)),
        end: Math.max(...entry.fragments.map(fragment => fragment.end)),
        entry,
      })).sort((a, b) => a.start - b.start || a.end - b.end);
      const {rows, lanes, dropped} = laneLayout(items, {gap: Math.max(2, Math.round(length / 90))});
      const height = PAD.top + lanes * (LANE_H + LANE_GAP) + 30;
      const svg = chart(`${entries.length} InterPro signatures along ${length} residues of ${visual.accession}.`);
      svg.setAttribute('viewBox', `0 0 ${W} ${height}`);
      const x = scale(1, length, PAD.left, W - PAD.right);
      svgEl(svg, 'line', {x1: PAD.left, x2: W - PAD.right, y1: PAD.top - 6, y2: PAD.top - 6, class: 'fw-chain'});
      for (const row of rows) {
        const top = PAD.top + row.lane * (LANE_H + LANE_GAP);
        const slot = TYPE_SLOT[row.entry.type] === undefined ? 0 : TYPE_SLOT[row.entry.type];
        for (const fragment of row.entry.fragments) {
          const left = x(fragment.start), right = Math.max(x(fragment.end), x(fragment.start) + TRACK_MIN);
          const mark = svgEl(svg, 'rect', {x: left + 1, y: top, width: Math.max(TRACK_MIN, right - left - 2), height: LANE_H,
            rx: 4, class: `fw-block fw-slot-${slot}`});
          svgEl(mark, 'title', {}, `${row.entry.accession} ${row.entry.name || ''} · ${TYPE_LABEL[row.entry.type] || row.entry.type} · ${row.entry.database || ''} · ${fragment.start}–${fragment.end}`);
        }
        const width = x(row.end) - x(row.start);
        const name = row.entry.name || row.entry.accession;
        if (width > 110) {
          svgEl(svg, 'text', {x: x(row.start) + 8, y: top + LANE_H - 5, class: 'fw-block-label'},
            name.length > Math.floor(width / 6.6) ? name.slice(0, Math.max(4, Math.floor(width / 6.6) - 1)) + '…' : name);
        } else {
          svgEl(svg, 'text', {x: Math.min(W - PAD.right, x(row.end)) + 6, y: top + LANE_H - 5, class: 'fw-block-label outside'},
            row.entry.accession);
        }
      }
      const base = PAD.top + lanes * (LANE_H + LANE_GAP);
      const axisX = scale(1, length, PAD.left, W - PAD.right);
      svgEl(svg, 'line', {x1: PAD.left, x2: W - PAD.right, y1: base, y2: base, class: 'viz-axis'});
      for (const tick of ticksFor(length)) {
        svgEl(svg, 'line', {x1: axisX(tick), x2: axisX(tick), y1: base, y2: base + 4, class: 'viz-axis'});
        svgEl(svg, 'text', {x: axisX(tick), y: base + 16, class: 'viz-tick', 'text-anchor': tick === 1 ? 'start' : (tick === length ? 'end' : 'middle')}, String(tick));
      }
      root.append(svg);
      if (dropped) root.append(make('p', 'fw-readout', `${dropped} further signature${dropped === 1 ? '' : 's'} overlap too densely to draw; the table below lists every one.`));
      const present = [];
      for (const entry of entries) {
        const label = TYPE_LABEL[entry.type] || entry.type;
        const found = present.find(item => item.label === label);
        if (found) found.count += 1;
        else present.push({slot: TYPE_SLOT[entry.type] === undefined ? 0 : TYPE_SLOT[entry.type], label, count: 1});
      }
      legend(root, present);
      tableView(root, 'Signatures', ['accession', 'name', 'type', 'database', 'residues'],
        entries.map(entry => [entry.accession, entry.name, TYPE_LABEL[entry.type] || entry.type, entry.database,
          entry.fragments.map(fragment => `${fragment.start}–${fragment.end}`).join(', ')]));
      caveat(root, value);
      return root;
    }

    // ---- curated sites along the chain -----------------------------------

    function featureCard(value, visual) {
      const length = finite(visual.length) ? visual.length : null;
      const sites = (visual.sites || []).filter(site => plainObject(site) && finite(site.start));
      if (!length || !sites.length) return null;
      const experimental = sites.filter(site => site.experimentally_evidenced).length;
      const root = shell('UNIPROTKB · ' + KIND_LABEL.curated_annotation, `${visual.accession} · ${sites.length} recorded site${sites.length === 1 ? '' : 's'}`,
        `${experimental} with experimental evidence · ${length} residues`, `Recorded sites of ${visual.accession}`);
      root.append(provenance(value));

      const height = 118;
      const svg = chart(`${sites.length} curated sites along ${length} residues of ${visual.accession}; ${experimental} carry experimental evidence.`);
      svg.setAttribute('viewBox', `0 0 ${W} ${height}`);
      const x = scale(1, length, PAD.left, W - PAD.right);
      const chainY = 52;
      svgEl(svg, 'rect', {x: PAD.left, y: chainY - 5, width: W - PAD.right - PAD.left, height: 10, rx: 5, class: 'fw-chain-bar'});
      const labelled = [];
      for (const site of sites) {
        const end = finite(site.end) ? site.end : site.start;
        const left = x(site.start), right = Math.max(x(end), left + TRACK_MIN);
        const shape = SITE_SHAPE[site.type] || 'tick';
        const evidenced = site.experimentally_evidenced ? ' evidenced' : '';
        let mark;
        if (shape === 'bar') {
          mark = svgEl(svg, 'rect', {x: left, y: chainY - 5, width: Math.max(TRACK_MIN, right - left), height: 10, rx: 4, class: `fw-site-bar${evidenced}`});
        } else if (shape === 'diamond') {
          mark = svgEl(svg, 'path', {d: `M ${left} ${chainY - 15} L ${left + 7} ${chainY} L ${left} ${chainY + 15} L ${left - 7} ${chainY} Z`, class: `fw-site-active${evidenced}`});
        } else {
          mark = svgEl(svg, 'line', {x1: left, x2: left, y1: chainY - 11, y2: chainY + 11, class: `fw-site-tick${evidenced}`});
        }
        svgEl(mark, 'title', {}, `${site.type} ${site.start}${end !== site.start ? `–${end}` : ''}${site.residue ? ` (${site.residue})` : ''}`
          + `${site.description ? ` · ${site.description}` : ''}${site.ligand ? ` · ${site.ligand}` : ''} · ${site.experimentally_evidenced ? 'experimental evidence' : 'inferred, not measured here'}`);
        if (site.type === 'active site' && labelled.every(at => Math.abs(at - left) > 34) && labelled.length < 8) {
          labelled.push(left);
          svgEl(svg, 'text', {x: left, y: chainY - 20, class: 'viz-label', 'text-anchor': 'middle'}, `${site.residue || ''}${site.start}`);
        }
      }
      for (const tick of ticksFor(length)) {
        svgEl(svg, 'line', {x1: x(tick), x2: x(tick), y1: chainY + 24, y2: chainY + 28, class: 'viz-axis'});
        svgEl(svg, 'text', {x: x(tick), y: chainY + 40, class: 'viz-tick', 'text-anchor': tick === 1 ? 'start' : (tick === length ? 'end' : 'middle')}, String(tick));
      }
      svgEl(svg, 'line', {x1: PAD.left, x2: W - PAD.right, y1: chainY + 24, y2: chainY + 24, class: 'viz-axis'});
      root.append(svg);
      root.append(make('p', 'fw-readout', 'Diamond: active site. Bar: binding site or domain. Tick: other recorded site. A filled mark carries experimental evidence; an outline is inferred and nobody measured it here.'));
      tableView(root, 'Recorded sites', ['type', 'position', 'residue', 'description', 'evidence'],
        sites.map(site => [site.type, finite(site.end) && site.end !== site.start ? `${site.start}–${site.end}` : site.start,
          site.residue, site.description || site.ligand, (site.evidence || []).join(' ') || '—']));
      caveat(root, value);
      return root;
    }

    // ---- what an experimental structure covers ---------------------------

    function coverageCard(value, visual) {
      const entries = (visual.entries || []).filter(entry => plainObject(entry) && plainObject(entry.covers_uniprot_residues));
      if (!entries.length) return null;
      const length = Math.max(...entries.map(entry => entry.covers_uniprot_residues.end));
      const rows = entries.slice(0, 12);
      const height = PAD.top + rows.length * (LANE_H + LANE_GAP) + 30;
      const root = shell('PDBe SIFTS · ' + KIND_LABEL.experimental_record, `${visual.accession} · ${entries.length} experimental structure${entries.length === 1 ? '' : 's'}`,
        `mapped onto residues 1–${length}`, `Experimental structures of ${visual.accession}`);
      root.append(provenance(value));

      const svg = chart(`${entries.length} PDB entries and the residues of ${visual.accession} each one covers.`);
      svg.setAttribute('viewBox', `0 0 ${W} ${height}`);
      const x = scale(1, length, PAD.left, W - PAD.right);
      rows.forEach((entry, index) => {
        const top = PAD.top + index * (LANE_H + LANE_GAP);
        const span = entry.covers_uniprot_residues;
        svgEl(svg, 'line', {x1: PAD.left, x2: W - PAD.right, y1: top + LANE_H / 2, y2: top + LANE_H / 2, class: 'fw-rule'});
        const left = x(span.start), right = Math.max(x(span.end), left + TRACK_MIN);
        const mark = svgEl(svg, 'rect', {x: left, y: top + 3, width: Math.max(TRACK_MIN, right - left), height: LANE_H - 6, rx: 4, class: 'fw-block fw-slot-2'});
        svgEl(mark, 'title', {}, `${entry.pdb_id} chain ${entry.chain} · ${entry.method || 'method not stated'}`
          + `${finite(entry.resolution_angstrom) ? ` · ${entry.resolution_angstrom} Å` : ''} · residues ${span.start}–${span.end}`);
        svgEl(svg, 'text', {x: PAD.left - 8, y: top + LANE_H - 5, class: 'fw-lane-name', 'text-anchor': 'end'}, entry.pdb_id);
        svgEl(svg, 'text', {x: Math.min(W - 4, right + 6), y: top + LANE_H - 5, class: 'fw-block-label outside'},
          finite(entry.resolution_angstrom) ? `${entry.resolution_angstrom} Å` : (entry.method || ''));
      });
      const base = PAD.top + rows.length * (LANE_H + LANE_GAP);
      svgEl(svg, 'line', {x1: PAD.left, x2: W - PAD.right, y1: base, y2: base, class: 'viz-axis'});
      for (const tick of ticksFor(length)) {
        svgEl(svg, 'line', {x1: x(tick), x2: x(tick), y1: base, y2: base + 4, class: 'viz-axis'});
        svgEl(svg, 'text', {x: x(tick), y: base + 16, class: 'viz-tick', 'text-anchor': tick === 1 ? 'start' : (tick === length ? 'end' : 'middle')}, String(tick));
      }
      root.append(svg);
      if (entries.length > rows.length) root.append(make('p', 'fw-readout', `${entries.length - rows.length} further entries are in the table below.`));
      tableView(root, 'PDB entries', ['entry', 'chain', 'method', 'resolution', 'covers'],
        entries.map(entry => [entry.pdb_id, entry.chain, entry.method,
          finite(entry.resolution_angstrom) ? `${entry.resolution_angstrom} Å` : '—',
          `${entry.covers_uniprot_residues.start}–${entry.covers_uniprot_residues.end}`]));
      caveat(root, value);
      return root;
    }

    // ---- candidate scaffolds ---------------------------------------------

    function candidatesCard(value, visual) {
      const rows = (visual.rows || []).filter(plainObject);
      const root = shell('UNIPROTKB SEARCH · ' + KIND_LABEL.curated_annotation,
        `${rows.length} candidate${rows.length === 1 ? '' : 's'}`, visual.query, `Candidate scaffolds for ${visual.query}`);
      root.append(provenance(value));
      if (!rows.length) {
        root.append(make('p', 'fw-readout', 'Nothing matched. Widen the query, or check the EC number and the organism name.'));
        caveat(root, value);
        return root;
      }
      const table = make('table', 'fw-grid fw-candidates');
      const head = make('thead'), headRow = make('tr');
      for (const header of ['accession', 'protein', 'organism', 'length', 'EC', 'record']) headRow.append(make('th', '', header));
      head.append(headRow);
      const body = make('tbody');
      for (const row of rows) {
        const line = make('tr');
        const first = make('td');
        const link = make('a', 'fw-source-link', row.accession);
        link.setAttribute('href', `https://www.uniprot.org/uniprotkb/${encodeURIComponent(row.accession)}`);
        link.setAttribute('target', '_blank');
        link.setAttribute('rel', 'noopener noreferrer nofollow');
        first.append(link);
        line.append(first);
        line.append(make('td', '', row.protein_name || '—'));
        line.append(make('td', 'fw-organism', row.organism || '—'));
        line.append(make('td', 'fw-number', finite(row.length) ? String(row.length) : '—'));
        const ecNumbers = row.ec_numbers || [];
        line.append(make('td', 'fw-ec', ecNumbers.length
          ? ecNumbers.slice(0, 2).join(', ') + (ecNumbers.length > 2 ? ` +${ecNumbers.length - 2}` : '')
          : '—'));
        line.append(make('td', '', row.reviewed ? 'reviewed' : 'unreviewed'));
        body.append(line);
      }
      table.append(head, body);
      root.append(table);
      root.append(make('p', 'fw-readout', 'In the order UniProtKB returned them. That is its relevance ranking of the text query, not a ranking of how well any of these would work.'));
      caveat(root, value);
      return root;
    }

    // ---- the reaction itself ---------------------------------------------

    function reactionCard(value, visual) {
      const reactions = (visual.reactions || []).filter(plainObject);
      const root = shell('RHEA · ' + KIND_LABEL.reaction_annotation,
        `${reactions.length} reaction${reactions.length === 1 ? '' : 's'}`, visual.query, `Reactions matching ${visual.query}`);
      root.append(provenance(value));
      if (!reactions.length) {
        root.append(make('p', 'fw-readout', 'Rhea has no reaction for this query. Try the EC number, a Rhea id, or a participant\'s name.'));
        caveat(root, value);
        return root;
      }
      const list = make('ul', 'fw-reactions');
      for (const reaction of reactions) {
        const item = make('li', 'fw-reaction');
        item.append(make('span', 'fw-reaction-id', reaction.rhea_id));
        item.append(make('span', 'fw-equation', reaction.equation));
        const tail = make('span', 'fw-reaction-tail');
        if ((reaction.ec_numbers || []).length) tail.append(make('span', 'fw-chip', `EC ${reaction.ec_numbers.join(', ')}`));
        for (const chebi of (reaction.participants_chebi || []).slice(0, 6)) tail.append(make('span', 'fw-chip', chebi));
        item.append(tail);
        list.append(item);
      }
      root.append(list);
      caveat(root, value);
      return root;
    }

    const BY_KIND = {
      confidence: confidenceCard, conservation: conservationCard, domains: domainCard,
      features: featureCard, coverage: coverageCard, candidates: candidatesCard, reactions: reactionCard,
    };

    // The one entry point: a tool result in, an element or null out.
    function card(result) {
      if (!plainObject(result) || result.ok !== true || !plainObject(result.value) || !plainObject(result.visual)) return null;
      const build = BY_KIND[result.visual.kind];
      if (!build) return null;
      return build(result.value, result.visual) || null;
    }

    return {card, make, kinds: Object.keys(BY_KIND)};
  }

  const api = {create, scale, reduceSeries, pathRuns, laneLayout, ticksFor, TYPE_SLOT, TYPE_LABEL, KIND_LABEL,
    SITE_SHAPE, W, H, PAD, LANE_H, LANE_GAP, MAX_LANES};
  scope.EAgentFrameworkUI = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : window);
