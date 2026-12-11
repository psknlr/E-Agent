/* Coordinate files in the browser, read by the rules of E-Agent's own reader.
 *
 * This is a port of src/eagent/science/structure_io.py and the measurement
 * helpers of src/eagent/science/geometry.py, not a second opinion about them.
 * The rules that make a number trustworthy are the same here as there:
 *
 * - A row the reader cannot interpret is an error naming the row, never a
 *   dropped atom. A dropped row is usually the cofactor, which sits at the end
 *   of the atom list.
 * - Author numbering (auth_*) is preferred to label_*, because the literature,
 *   the catalytic template and every mutation name use it.
 * - mmCIF must carry type_symbol: an element is not guessed from an unpadded
 *   name, which cannot tell calcium from C-alpha. A PDB file without element
 *   columns has its element inferred from the name padding, and says so.
 * - Occupancy and B-factor stay absent when the file has none; they are never
 *   defaulted to 1 and 0.
 * - An atom modelled in two places is one atom. Measuring it waits until a
 *   conformer is chosen, and the choice applies to the whole model, protein
 *   and ligand together, because their alternate positions move together.
 * - The first model of an ensemble is read and the others are named.
 *
 * What this file adds is what a viewer needs and the Python reader does not
 * do: the entry's title, method and resolution, its secondary structure, its
 * full sequence with the residues that were never observed, covalent bonds
 * for drawing, and a residue classification (protein, nucleic acid, ligand,
 * ion, water). Each of those says where it came from: secondary structure is
 * read from the file when the file has it, and is otherwise assigned here by
 * a hydrogen-bond criterion and labelled as assigned here.
 */
(function (scope) {
  'use strict';

  class StructureParseError extends Error {
    constructor(message) { super(message); this.name = 'StructureParseError'; }
  }
  class GeometryError extends Error {
    constructor(message) { super(message); this.name = 'GeometryError'; }
  }

  // ---- constants mirrored from structure_io.py ------------------------------
  const WATER = new Set(['HOH', 'DOD', 'WAT', 'H2O', 'SOL', 'TIP', 'TIP3', 'TIP4', 'T3P', 'TP3']);
  const TWO_LETTER_ELEMENTS = new Set([
    'AG', 'AL', 'AR', 'AS', 'AU', 'BA', 'BE', 'BI', 'BR', 'CA', 'CD', 'CE',
    'CL', 'CO', 'CR', 'CS', 'CU', 'DY', 'ER', 'EU', 'FE', 'GA', 'GD', 'GE',
    'HG', 'HO', 'IN', 'IR', 'KR', 'LA', 'LI', 'LU', 'MG', 'MN', 'MO', 'NA',
    'NB', 'ND', 'NE', 'NI', 'OS', 'PB', 'PD', 'PR', 'PT', 'RB', 'RE', 'RH',
    'RU', 'SB', 'SC', 'SE', 'SI', 'SM', 'SN', 'SR', 'TA', 'TB', 'TC', 'TE',
    'TI', 'TL', 'TM', 'XE', 'YB', 'ZN', 'ZR',
  ]);
  const CIF_NULL = new Set(['.', '?']);

  // ---- constants this file adds ---------------------------------------------
  const AMINO = new Set(['ALA', 'ARG', 'ASN', 'ASP', 'CYS', 'GLN', 'GLU', 'GLY', 'HIS', 'ILE', 'LEU', 'LYS', 'MET', 'PHE',
    'PRO', 'SER', 'THR', 'TRP', 'TYR', 'VAL', 'SEC', 'PYL', 'MSE', 'ASX', 'GLX', 'UNK']);
  const ONE_LETTER = {ALA: 'A', ARG: 'R', ASN: 'N', ASP: 'D', CYS: 'C', GLN: 'Q', GLU: 'E', GLY: 'G', HIS: 'H', ILE: 'I',
    LEU: 'L', LYS: 'K', MET: 'M', PHE: 'F', PRO: 'P', SER: 'S', THR: 'T', TRP: 'W', TYR: 'Y', VAL: 'V', SEC: 'U', PYL: 'O',
    MSE: 'M', DA: 'A', DC: 'C', DG: 'G', DT: 'T', DU: 'U', A: 'A', C: 'C', G: 'G', U: 'U', T: 'T'};
  // Residue names as a person writes them ("Ser148"), for labels.
  const TITLE_CASE = name => name.length === 3 ? name[0] + name.slice(1).toLowerCase() : name;
  const NUCLEIC = new Set(['A', 'C', 'G', 'U', 'T', 'I', 'DA', 'DC', 'DG', 'DT', 'DU', 'DI']);
  // Elements drawn without covalent bonds: a metal's contacts are coordination,
  // and drawing them as bonds would assert a chemistry the file does not state.
  const METALS = new Set(['LI', 'NA', 'K', 'RB', 'CS', 'BE', 'MG', 'CA', 'SR', 'BA', 'AL', 'GA', 'IN', 'TL', 'SN', 'PB', 'BI',
    'SC', 'TI', 'V', 'CR', 'MN', 'FE', 'CO', 'NI', 'CU', 'ZN', 'Y', 'ZR', 'NB', 'MO', 'TC', 'RU', 'RH', 'PD', 'AG', 'CD',
    'HF', 'TA', 'W', 'RE', 'OS', 'IR', 'PT', 'AU', 'HG', 'LA', 'CE', 'PR', 'ND', 'PM', 'SM', 'EU', 'GD', 'TB', 'DY', 'HO',
    'ER', 'TM', 'YB', 'LU', 'U']);
  // Covalent radii in angstroms (Cordero et al., Dalton Trans. 2008, 2832).
  const COVALENT = {H: 0.31, D: 0.31, B: 0.84, C: 0.76, N: 0.71, O: 0.66, F: 0.57, SI: 1.11, P: 1.07, S: 1.05, CL: 1.02,
    AS: 1.19, SE: 1.20, BR: 1.20, I: 1.39};
  // Van der Waals radii in angstroms (Bondi 1964; Mantina et al. 2009 where Bondi has none).
  const VDW = {H: 1.10, D: 1.10, C: 1.70, N: 1.55, O: 1.52, F: 1.47, P: 1.80, S: 1.80, CL: 1.75, BR: 1.85, I: 1.98, SE: 1.90,
    NA: 2.27, MG: 1.73, K: 2.75, CA: 2.31, MN: 2.0, FE: 2.0, CO: 2.0, NI: 1.63, CU: 1.40, ZN: 1.39};
  const BOND_TOLERANCE = 0.45;
  const MIN_BOND = 0.4;
  // A trans peptide puts consecutive C-alpha atoms 3.8 A apart, a cis one 2.9 A.
  // Past this the chain is broken: residues are missing, and nothing is drawn across the gap.
  const MAX_CA_STEP = 4.3;
  const MAX_P_STEP = 7.5;

  const isHeavy = element => element !== 'H' && element !== 'D';
  const own = (object, key) => Object.prototype.hasOwnProperty.call(object, key);

  // ---- PDB element inference (structure_io._element_from_pdb_name) ----------
  function elementFromPdbName(rawNameField) {
    const padded = String(rawNameField).padEnd(4).slice(0, 4);
    const head = padded.slice(0, 2).trim().toUpperCase();
    const stripped = padded.trim();
    if (!stripped) throw new StructureParseError('atom record has an empty atom name field');
    // A two-letter element fills at most three columns ("ZN  ", "FE1 "); a fourth
    // non-blank character marks a hydrogen such as "HG21", which is not mercury.
    if (padded[0] !== ' ' && padded[3] === ' ' && /^[A-Z]+$/.test(head) && TWO_LETTER_ELEMENTS.has(head)) return head;
    for (const ch of stripped) if (/[A-Za-z]/.test(ch)) return ch.toUpperCase();
    throw new StructureParseError(`cannot infer an element from atom name ${JSON.stringify(rawNameField)}; supply the element columns (77-78) or use mmCIF, which carries type_symbol`);
  }

  // Python's float() accepts surrounding whitespace, a sign, exponents, "inf"
  // and "nan". Coordinates must be finite here: an infinite or undefined
  // position is not a position, and every measurement from it would be one too.
  function number(token, what, where) {
    const text = typeof token === 'string' ? token.trim() : '';
    if (!/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(text)) throw new StructureParseError(`${where}: ${what} is not a number: ${JSON.stringify(token)}`);
    const value = Number(text);
    if (!Number.isFinite(value)) throw new StructureParseError(`${where}: ${what} is not a finite number: ${JSON.stringify(token)}`);
    return value;
  }
  function integer(token, what, where) {
    const text = typeof token === 'string' ? token.trim() : '';
    if (!/^[+-]?\d+$/.test(text)) throw new StructureParseError(`${where}: ${what} is not an integer: ${JSON.stringify(token)}`);
    return Number(text);
  }

  // ---- mmCIF tokens (structure_io._cif_tokens) --------------------------------
  const LINE_BREAKS = new Set(['\n', '\r', '\v', '\f', '\x1c', '\x1d', '\x1e', '\x85', '\u2028', '\u2029']);
  const stripBreak = line => (line.endsWith('\r\n') ? line.slice(0, -2) : line.length && LINE_BREAKS.has(line[line.length - 1]) ? line.slice(0, -1) : line);
  // The whole text is read once. Whitespace is a space or a tab; a quote closes
  // a quoted value only when whitespace or the end of the line follows it; a line
  // that starts with ";" opens a text field that the next such line closes; "#"
  // at the start of a token comments out the rest of the line.
  function cifTokens(text) {
    const values = [], quoted = [];
    const n = text.length;
    let pos = 0, line = 1;
    // Line breaks are those of Python's str.splitlines(), which the reader ported here uses.
    const isBreak = index => LINE_BREAKS.has(text[index]);
    const endOfLine = index => index >= n || isBreak(index);
    const nextLine = index => {
      while (index < n && !isBreak(index)) index += 1;
      if (index < n && text[index] === '\r' && text[index + 1] === '\n') index += 2;
      else if (index < n) index += 1;
      return index;
    };
    let lineStart = true;
    while (pos < n) {
      const ch = text[pos];
      if (lineStart && ch === ';') {
        // A text field: this line after the ";" and every line up to the closing ";".
        const opened = line;
        const parts = [];
        let start = pos + 1;
        let cursor = nextLine(pos);
        parts.push(stripBreak(text.slice(start, cursor)));
        line += 1;
        let closed = false;
        while (cursor < n) {
          if (text[cursor] === ';') { closed = true; break; }
          const after = nextLine(cursor);
          parts.push(stripBreak(text.slice(cursor, after)));
          cursor = after;
          line += 1;
        }
        if (!closed) throw new StructureParseError(`mmCIF line ${opened}: unterminated ';' multiline value`);
        values.push(parts.join('\n').trim());
        quoted.push(true);
        pos = cursor + 1; // the rest of the closing line holds further tokens
        lineStart = false;
        continue;
      }
      if (isBreak(pos)) {
        pos = nextLine(pos);
        line += 1;
        lineStart = true;
        continue;
      }
      lineStart = false;
      if (ch === ' ' || ch === '\t') { pos += 1; continue; }
      if (ch === '#') {
        while (pos < n && !isBreak(pos)) pos += 1;
        continue;
      }
      if (ch === '\'' || ch === '"') {
        let index = pos + 1;
        let closed = false;
        while (!endOfLine(index)) {
          if (text[index] === ch && (endOfLine(index + 1) || text[index + 1] === ' ' || text[index + 1] === '\t')) { closed = true; break; }
          index += 1;
        }
        if (!closed) throw new StructureParseError(`mmCIF line ${line}: unterminated ${ch} quoted value`);
        values.push(text.slice(pos + 1, index));
        quoted.push(true);
        pos = index + 1;
        continue;
      }
      let index = pos;
      while (index < n && text[index] !== ' ' && text[index] !== '\t' && !isBreak(index)) index += 1;
      values.push(text.slice(pos, index));
      quoted.push(false);
      pos = index;
    }
    return {values, quoted};
  }

  function isCifKeyword(value, isQuoted) {
    if (isQuoted) return false;
    const low = value.toLowerCase();
    return value.startsWith('_') || low === 'loop_' || low === 'stop_' || low.startsWith('data_')
      || low.startsWith('save_') || low.startsWith('global_');
  }

  // The _atom_site loop (structure_io._extract_atom_site_loop) and the named
  // categories (structure_io.mmcif_categories), from one pass over the tokens.
  // Categories come back as {tags, values, width}: a loop keeps its rows flat,
  // and a single-value category is one row.
  function readCif(text, wanted) {
    const {values: tokens, quoted} = cifTokens(text);
    const n = tokens.length;
    let atomSite = null;
    const categories = Object.create(null);
    let i = 0;
    while (i < n) {
      const value = tokens[i], isQuoted = quoted[i];
      if (!isQuoted && value.toLowerCase() === 'loop_') {
        i += 1;
        const tags = [];
        while (i < n && !quoted[i] && tokens[i].startsWith('_')) { tags.push(tokens[i]); i += 1; }
        const start = i;
        while (i < n && !isCifKeyword(tokens[i], quoted[i])) i += 1;
        if (!tags.length) continue;
        const category = tags[0].split('.', 1)[0].toLowerCase();
        const count = i - start;
        if (tags[0].toLowerCase().startsWith('_atom_site.')) {
          if (atomSite) continue; // the first coordinate loop is the one read
          if (!count) throw new StructureParseError('mmCIF: the _atom_site loop_ declares tags but holds no rows');
          if (count % tags.length !== 0) {
            throw new StructureParseError(`mmCIF: the _atom_site loop_ has ${count} values for ${tags.length} tags, which is not a whole number of rows. Refusing to parse a truncated atom list.`);
          }
          atomSite = {tags, values: tokens.slice(start, i), width: tags.length};
          continue;
        }
        if (!wanted.has(category)) continue;
        if (count % tags.length !== 0) {
          throw new StructureParseError(`mmCIF: the ${category} loop_ has ${count} values for ${tags.length} tags, which is not a whole number of rows`);
        }
        const names = tags.map(tag => (tag.includes('.') ? tag.slice(tag.indexOf('.') + 1) : tag));
        const existing = categories[category];
        if (existing && existing.tags.join('\u0000') === names.join('\u0000')) existing.values.push(...tokens.slice(start, i));
        else if (!existing) categories[category] = {tags: names, values: tokens.slice(start, i), width: names.length};
        continue;
      }
      if (!isQuoted && value.startsWith('_') && value.includes('.')) {
        // A tag and its value. A tag followed by a keyword has no value, and the
        // keyword is read as what it is rather than swallowed as the value.
        const hasValue = i + 1 < n && !isCifKeyword(tokens[i + 1], quoted[i + 1]);
        const dot = value.indexOf('.');
        const category = value.slice(0, dot).toLowerCase(), item = value.slice(dot + 1);
        if (wanted.has(category) && hasValue) {
          let row = categories[category];
          if (!row) { row = {tags: [], values: [], width: 0, single: true}; categories[category] = row; }
          if (row.single) { row.tags.push(item); row.values.push(tokens[i + 1]); row.width = row.tags.length; }
        }
        i += hasValue ? 2 : 1;
        continue;
      }
      i += 1;
    }
    if (!atomSite) throw new StructureParseError("mmCIF: no '_atom_site' loop_ found; this file carries no coordinates this reader can interpret");
    return {atomSite, categories};
  }

  // Rows of a category as objects keyed by item name (CIF nulls kept as written).
  function rows(category) {
    if (!category) return [];
    const out = [];
    for (let k = 0; k + category.width <= category.values.length; k += category.width) {
      const row = Object.create(null);
      for (let t = 0; t < category.width; t += 1) row[category.tags[t]] = category.values[k + t];
      out.push(row);
    }
    return out;
  }
  const cifValue = value => (value === undefined || CIF_NULL.has(value) ? null : value);

  const WANTED = new Set(['_entry', '_struct', '_exptl', '_refine', '_reflns', '_em_3d_reconstruction', '_struct_conf',
    '_struct_sheet_range', '_pdbx_poly_seq_scheme', '_entity', '_chem_comp', '_ma_qa_metric', '_ma_qa_metric_global',
    '_ma_model_list', '_pdbx_database_status', '_pdbx_audit_revision_history']);

  function parseMmcif(text, {id = null, model = null} = {}) {
    if (typeof text !== 'string') throw new StructureParseError('mmCIF: expected the file contents as text');
    const {atomSite, categories} = readCif(text, WANTED);
    const index = new Map(atomSite.tags.map((tag, k) => [tag.toLowerCase(), k]));
    const col = (...names) => {
      for (const name of names) {
        const k = index.get(`_atom_site.${name.toLowerCase()}`);
        if (k !== undefined) return k;
      }
      return null;
    };
    const iX = col('Cartn_x'), iY = col('Cartn_y'), iZ = col('Cartn_z');
    const missing = [['Cartn_x', iX], ['Cartn_y', iY], ['Cartn_z', iZ]].filter(([, k]) => k === null).map(([name]) => '_atom_site.' + name);
    if (missing.length) throw new StructureParseError(`mmCIF: the _atom_site loop_ is missing required tag(s): ${missing.join(', ')}`);
    const iEl = col('type_symbol');
    if (iEl === null) {
      throw new StructureParseError('mmCIF: the _atom_site loop_ has no _atom_site.type_symbol. The element cannot be inferred from an unpadded mmCIF atom name without confusing e.g. calcium with C-alpha, so this file is rejected rather than guessed at.');
    }
    const iGroup = col('group_PDB'), iSerial = col('id');
    const iNameAuth = col('auth_atom_id'), iNameLabel = col('label_atom_id');
    const iAlt = col('label_alt_id', 'auth_alt_id', 'pdbx_label_alt_id');
    const iCompAuth = col('auth_comp_id'), iCompLabel = col('label_comp_id');
    const iAsymAuth = col('auth_asym_id'), iAsymLabel = col('label_asym_id');
    const iSeqAuth = col('auth_seq_id'), iSeqLabel = col('label_seq_id');
    const iIcode = col('pdbx_PDB_ins_code'), iOcc = col('occupancy'), iB = col('B_iso_or_equiv'), iModel = col('pdbx_PDB_model_num');
    if (iNameAuth === null && iNameLabel === null) throw new StructureParseError('mmCIF: the _atom_site loop_ carries neither auth_atom_id nor label_atom_id; atoms cannot be named');
    if (iCompAuth === null && iCompLabel === null) throw new StructureParseError('mmCIF: the _atom_site loop_ carries neither auth_comp_id nor label_comp_id; residues cannot be identified');
    if (iAsymAuth === null && iAsymLabel === null) throw new StructureParseError('mmCIF: the _atom_site loop_ carries neither auth_asym_id nor label_asym_id; chains cannot be identified');
    if (iSeqAuth === null && iSeqLabel === null) throw new StructureParseError('mmCIF: the _atom_site loop_ carries neither auth_seq_id nor label_seq_id; residues cannot be numbered');
    const notes = [];
    if (iSeqAuth === null) notes.push('numbering: auth_seq_id is absent; label_seq_id was used instead. label_seq_id is an entity-local 1..n index and is NOT the published author numbering -- every residue number derived from this structure must be treated as provisional.');
    if (iAsymAuth === null) notes.push('numbering: auth_asym_id is absent; label_asym_id was used as the chain identifier and will not match chain names in the literature');

    const {values, width} = atomSite;
    const at = (row, k) => (k === null ? null : cifValue(values[row * width + k]));
    const atoms = [], modelsPresent = [];
    const total = values.length / width;
    for (let row = 0; row < total; row += 1) {
      const where = `mmCIF _atom_site row ${row + 1}`;
      const group = (at(row, iGroup) || 'ATOM').toUpperCase();
      if (group !== 'ATOM' && group !== 'HETATM') throw new StructureParseError(`${where}: unexpected group_PDB value ${JSON.stringify(group)}; expected ATOM or HETATM`);
      const x = number(values[row * width + iX], 'Cartn_x', where);
      const y = number(values[row * width + iY], 'Cartn_y', where);
      const z = number(values[row * width + iZ], 'Cartn_z', where);
      const element = at(row, iEl);
      if (!element) throw new StructureParseError(`${where}: _atom_site.type_symbol is null; the element is required and is not inferred`);
      const name = at(row, iNameAuth) || at(row, iNameLabel);
      if (!name) throw new StructureParseError(`${where}: atom has no usable atom id`);
      const resname = at(row, iCompAuth) || at(row, iCompLabel);
      if (!resname) throw new StructureParseError(`${where}: atom has no usable component id`);
      const chain = at(row, iAsymAuth) || at(row, iAsymLabel);
      if (!chain) throw new StructureParseError(`${where}: atom has no usable chain id`);
      let seq = at(row, iSeqAuth);
      if (seq === null) seq = at(row, iSeqLabel);
      if (seq === null) throw new StructureParseError(`${where}: both auth_seq_id and label_seq_id are null, so this atom cannot be assigned to a numbered residue`);
      const resseq = integer(seq, 'residue sequence number', where);
      const serialToken = at(row, iSerial);
      const serial = serialToken ? integer(serialToken, 'atom id', where) : row + 1;
      const occToken = at(row, iOcc), bToken = at(row, iB), modelToken = at(row, iModel);
      const modelNumber = modelToken ? integer(modelToken, 'pdbx_PDB_model_num', where) : 1;
      if (!modelsPresent.includes(modelNumber)) modelsPresent.push(modelNumber);
      atoms.push({
        serial, name: name.trim(), element: element.trim().toUpperCase(), resname: resname.trim(), chain: chain.trim(),
        resseq, icode: (at(row, iIcode) || '').trim(), altloc: (at(row, iAlt) || '').trim(), x, y, z,
        occupancy: occToken ? number(occToken, 'occupancy', where) : null,
        b: bToken ? number(bToken, 'B_iso_or_equiv', where) : null,
        het: group === 'HETATM', model: modelNumber, inferred: false,
      });
    }
    if (!atoms.length) throw new StructureParseError('mmCIF: the _atom_site loop_ produced no atoms');
    const meta = mmcifMeta(categories);
    const structure = assemble(atoms, {id: id || meta.entry || 'inline', format: 'mmcif', modelsPresent, model, notes, meta});
    applyFileSecondaryStructure(structure, mmcifHelices(categories), mmcifSheets(categories));
    structure.sequences = mmcifSequences(categories, structure);
    finish(structure);
    return structure;
  }

  function mmcifMeta(categories) {
    const first = name => rows(categories[name])[0] || {};
    const methods = rows(categories._exptl).map(row => cifValue(row.method)).filter(Boolean);
    const resolutionToken = cifValue(first('_refine').ls_d_res_high) || cifValue(first('_em_3d_reconstruction').resolution)
      || cifValue(first('_reflns').d_resolution_high);
    let resolution = null;
    if (resolutionToken && /^\d+(?:\.\d+)?$/.test(resolutionToken.trim())) resolution = Number(resolutionToken);
    const names = Object.create(null);
    for (const row of rows(categories._chem_comp)) {
      const comp = cifValue(row.id), name = cifValue(row.name);
      if (comp && name) names[comp] = name.replace(/\s+/g, ' ').trim();
    }
    const entities = rows(categories._entity).map(row => ({id: cifValue(row.id), type: cifValue(row.type), description: cifValue(row.pdbx_description)}));
    // ModelCIF (AlphaFold DB and others) declares its per-residue quality metric;
    // when it is pLDDT, the B-factor column holds pLDDT, not a B-factor.
    const metric = rows(categories._ma_qa_metric).map(row => `${row.name || ''} ${row.mode || ''} ${row.type || ''}`).join(' ');
    const predicted = /plddt/i.test(metric) || rows(categories._ma_model_list).length > 0;
    const revisions = rows(categories._pdbx_audit_revision_history).map(row => cifValue(row.revision_date)).filter(Boolean).sort();
    const title = cifValue(first('_struct').title);
    return {
      entry: cifValue(first('_entry').id), title: title ? title.replace(/\s+/g, ' ').trim() : null, method: methods.join(' + ') || null,
      resolution, chemNames: names, entities, predicted, bColumn: /plddt/i.test(metric) ? 'plddt' : predicted ? 'unknown' : 'bfactor',
      lastRevision: revisions.length ? revisions[revisions.length - 1] : null,
    };
  }

  const confRange = row => ({
    chain: cifValue(row.beg_auth_asym_id) || cifValue(row.beg_label_asym_id),
    begin: cifValue(row.beg_auth_seq_id), beginIcode: cifValue(row.pdbx_beg_PDB_ins_code) || '',
    end: cifValue(row.end_auth_seq_id), endIcode: cifValue(row.pdbx_end_PDB_ins_code) || '',
    endChain: cifValue(row.end_auth_asym_id) || cifValue(row.end_label_asym_id),
  });
  function mmcifHelices(categories) {
    return rows(categories._struct_conf).filter(row => /^HELX/i.test(row.conf_type_id || '')).map(confRange);
  }
  // Strands come from _struct_sheet_range, and from _struct_conf rows typed STRN
  // where a program wrote them there instead.
  function mmcifSheets(categories) {
    const strands = rows(categories._struct_conf).filter(row => /^STRN/i.test(row.conf_type_id || '')).map(confRange);
    return strands.concat(rows(categories._struct_sheet_range).map(confRange));
  }

  // The deposited sequence of each polymer chain, with each position marked as
  // observed (it has coordinates) or not. Positions the model never placed are
  // part of the protein and are shown as gaps, not interpolated and not dropped.
  function mmcifSequences(categories, structure) {
    const scheme = rows(categories._pdbx_poly_seq_scheme);
    if (!scheme.length) return sequencesFromResidues(structure);
    const byChain = new Map();
    for (const row of scheme) {
      const chain = cifValue(row.pdb_strand_id) || cifValue(row.asym_id);
      if (!chain) continue;
      const numberToken = cifValue(row.pdb_seq_num) || cifValue(row.auth_seq_num);
      const resseq = numberToken && /^[+-]?\d+$/.test(numberToken) ? Number(numberToken) : null;
      const icode = cifValue(row.pdb_ins_code) || '';
      const mon = cifValue(row.mon_id) || '?';
      const observedName = cifValue(row.auth_mon_id) || cifValue(row.pdb_mon_id);
      if (!byChain.has(chain)) byChain.set(chain, []);
      byChain.get(chain).push({resname: mon, resseq, icode, observed: false, declared: Boolean(observedName), residue: -1});
    }
    // Whether a position is observed is decided by the coordinates themselves.
    for (const [chain, positions] of byChain) {
      const lookup = residueLookup(structure, chain);
      for (const position of positions) {
        if (position.resseq === null) continue;
        const found = lookup.get(`${position.resseq}|${position.icode}|${position.resname}`);
        if (found !== undefined) { position.observed = true; position.residue = found; }
      }
    }
    return [...byChain].map(([chain, positions]) => ({chain, source: 'file', positions}));
  }

  function residueLookup(structure, chain) {
    const lookup = new Map();
    const entry = structure.chains.find(item => item.id === chain);
    for (const r of entry ? entry.residues : []) {
      const residue = structure.residues[r];
      lookup.set(`${residue.resseq}|${residue.icode}|${residue.resname}`, r);
    }
    return lookup;
  }

  // Without a deposited sequence (a PDB file, or a model with none), the chain
  // is what was observed, and a jump in author numbering is a gap of unknown
  // content: its length is known only if the numbering is sequential.
  function sequencesFromResidues(structure) {
    const out = [];
    for (const chain of structure.chains) {
      const polymer = chain.residues.filter(r => ['protein', 'nucleic'].includes(structure.residues[r].kind));
      if (!polymer.length) continue;
      const positions = [];
      let previous = null;
      for (const r of polymer) {
        const residue = structure.residues[r];
        if (previous !== null && residue.resseq - previous.resseq > 1 && !residue.icode) {
          positions.push({resname: null, resseq: null, icode: '', observed: false, declared: false, residue: -1, gap: residue.resseq - previous.resseq - 1});
        }
        positions.push({resname: residue.resname, resseq: residue.resseq, icode: residue.icode, observed: true, declared: true, residue: r});
        previous = residue;
      }
      out.push({chain: chain.id, source: 'observed residues', positions});
    }
    return out;
  }

  // ---- PDB format (structure_io.read_pdb) -------------------------------------
  function parsePdb(text, {id = null, model = null} = {}) {
    if (typeof text !== 'string') throw new StructureParseError('PDB: expected the file contents as text');
    const atoms = [], notes = [], modelsPresent = [], helices = [], sheets = [];
    let currentModel = 1, seenModel = false, inferredCount = 0;
    const meta = {entry: null, title: null, method: null, resolution: null, chemNames: Object.create(null), entities: [],
      predicted: false, bColumn: 'bfactor', lastRevision: null};
    const titleParts = [];
    const lines = text.split(/\r\n|\r|\n/);
    for (let k = 0; k < lines.length; k += 1) {
      const raw = lines[k];
      const lineno = k + 1;
      const record = raw.slice(0, 6).trim().toUpperCase();
      if (record === 'HEADER') { meta.entry = raw.slice(62, 66).trim() || meta.entry; continue; }
      if (record === 'TITLE') { titleParts.push(raw.slice(10, 80).trim()); continue; }
      if (record === 'EXPDTA') { meta.method = raw.slice(10, 79).trim() || null; continue; }
      if (record === 'REMARK') {
        const resolution = /^REMARK\s+2\s+RESOLUTION\.\s+(\d+(?:\.\d+)?)\s+ANGSTROMS/i.exec(raw);
        if (resolution) meta.resolution = Number(resolution[1]);
        if (/ALPHAFOLD/i.test(raw)) meta.predicted = true;
        continue;
      }
      if (record === 'HETNAM') {
        const comp = raw.slice(11, 14).trim();
        const name = raw.slice(15, 70).trim();
        if (comp && name) {
          // A continuation line carries on the name; a hyphen at a line end joins without a space.
          const before = raw.slice(8, 10).trim() && meta.chemNames[comp] ? meta.chemNames[comp] : '';
          meta.chemNames[comp] = (before ? before + (before.endsWith('-') ? '' : ' ') : '') + name.replace(/\s+/g, ' ').trim();
        }
        continue;
      }
      if (record === 'HELIX') {
        helices.push({chain: raw[19] ? raw[19].trim() : '', begin: raw.slice(21, 25).trim(), beginIcode: (raw[25] || '').trim(),
          endChain: raw[31] ? raw[31].trim() : '', end: raw.slice(33, 37).trim(), endIcode: (raw[37] || '').trim()});
        continue;
      }
      if (record === 'SHEET') {
        sheets.push({chain: raw[21] ? raw[21].trim() : '', begin: raw.slice(22, 26).trim(), beginIcode: (raw[26] || '').trim(),
          endChain: raw[32] ? raw[32].trim() : '', end: raw.slice(33, 37).trim(), endIcode: (raw[37] || '').trim()});
        continue;
      }
      if (record === 'MODEL') {
        seenModel = true;
        const token = raw.slice(10, 14).trim() || raw.slice(6).trim();
        currentModel = integer(token, 'MODEL number', `line ${lineno}`);
        if (!modelsPresent.includes(currentModel)) modelsPresent.push(currentModel);
        continue;
      }
      if (record !== 'ATOM' && record !== 'HETATM') continue;
      if (raw.length < 54) throw new StructureParseError(`line ${lineno}: ${record} record is ${raw.length} characters long; coordinates require at least 54. Refusing to guess the missing fields.`);
      if (!seenModel && !modelsPresent.length) modelsPresent.push(currentModel);
      const where = `line ${lineno}`;
      const serialToken = raw.slice(6, 11).trim();
      let serial;
      if (/^\d+$/.test(serialToken)) serial = Number(serialToken);
      else {
        serial = -(atoms.length + 1);
        notes.push(`${where}: atom serial ${JSON.stringify(serialToken)} is not a decimal integer (overflow past 99999?); a negative placeholder was used and serial numbers in this structure are not file-faithful`);
      }
      const nameField = raw.slice(12, 16);
      const resname = raw.slice(17, 20).trim();
      if (!resname) throw new StructureParseError(`${where}: ${record} record has no residue name`);
      const occToken = raw.length >= 55 ? raw.slice(54, 60).trim() : '';
      const bToken = raw.length >= 61 ? raw.slice(60, 66).trim() : '';
      const elToken = raw.length >= 77 ? raw.slice(76, 78).trim() : '';
      let element;
      if (elToken) element = elToken.toUpperCase();
      else { element = elementFromPdbName(nameField); inferredCount += 1; }
      atoms.push({
        serial, name: nameField.trim(), element, resname, chain: raw.slice(21, 22).trim(),
        resseq: integer(raw.slice(22, 26).trim(), 'residue sequence number', where), icode: raw.slice(26, 27).trim(),
        altloc: raw.slice(16, 17).trim(),
        x: number(raw.slice(30, 38).trim(), 'x coordinate', where), y: number(raw.slice(38, 46).trim(), 'y coordinate', where),
        z: number(raw.slice(46, 54).trim(), 'z coordinate', where),
        occupancy: occToken ? number(occToken, 'occupancy', where) : null,
        b: bToken ? number(bToken, 'B-factor/pLDDT', where) : null,
        het: record === 'HETATM', model: currentModel, inferred: !elToken,
      });
    }
    if (!atoms.length) throw new StructureParseError('no ATOM or HETATM records found; this is not a usable coordinate file');
    if (inferredCount) notes.push(`elements: ${inferredCount} atom(s) had no element column and the element was inferred from the atom-name padding; mmCIF carries type_symbol explicitly and should be preferred`);
    meta.title = titleParts.join(' ').replace(/\s+/g, ' ').trim() || null;
    if (/ALPHAFOLD/i.test(meta.title || '')) meta.predicted = true;
    if (meta.predicted) meta.bColumn = 'plddt';
    const structure = assemble(atoms, {id: id || meta.entry || 'inline', format: 'pdb', modelsPresent: modelsPresent.length ? modelsPresent : [1], model, notes, meta});
    applyFileSecondaryStructure(structure, helices, sheets);
    structure.sequences = sequencesFromResidues(structure);
    finish(structure);
    return structure;
  }

  // ---- assembly (structure_io._assemble) --------------------------------------
  function assemble(allAtoms, {id, format, modelsPresent, model, notes, meta}) {
    const selected = model === null || model === undefined ? modelsPresent[0] : model;
    if (model !== null && model !== undefined && !modelsPresent.includes(model)) {
      throw new StructureParseError(`model ${model} is not present; file has [${modelsPresent.join(', ')}]`);
    }
    const atoms = allAtoms.filter(atom => atom.model === selected);
    if (!atoms.length) throw new StructureParseError(`model ${selected} contains no atoms`);
    const parseNotes = [...notes];
    const chains = [], chainById = new Map(), residues = [], residueByKey = new Map();
    const split = new Set(), authorNames = new Map();
    let lastKey = null;
    atoms.forEach((atom, index) => {
      atom.index = index;
      const key = `${atom.chain}\u0000${atom.resseq}\u0000${atom.icode}\u0000${atom.resname}`;
      let chain = chainById.get(atom.chain);
      if (!chain) { chain = {id: atom.chain, residues: []}; chainById.set(atom.chain, chain); chains.push(chain); }
      let r = residueByKey.get(key);
      if (r === undefined) {
        r = residues.length;
        residues.push({index: r, chain: atom.chain, resname: atom.resname, resseq: atom.resseq, icode: atom.icode, atoms: [], het: false, kind: '', ss: ''});
        residueByKey.set(key, r);
        chain.residues.push(r);
      } else if (lastKey !== key) split.add(residueLabel(residues[r]));
      residues[r].atoms.push(index);
      atom.residue = r;
      const author = `${atom.chain}/${atom.resseq}${atom.icode}`;
      if (!authorNames.has(author)) authorNames.set(author, new Set());
      authorNames.get(author).add(atom.resname);
      lastKey = key;
    });
    for (const residue of residues) {
      const het = residue.atoms.map(a => atoms[a].het);
      residue.het = het.every(Boolean);
      if (het.some(Boolean) && !residue.het) parseNotes.push(`records: residue ${residueLabel(residue)} mixes ATOM and HETATM records; it is treated as polymer, which may be wrong`);
    }
    if (split.size) {
      const shown = [...split].sort().slice(0, 5).join(', ');
      parseNotes.push(`ordering: atoms of ${split.size} residue(s) are not contiguous in the file (${shown}); they were merged, but a non-contiguous residue usually means the file was concatenated or hand-edited`);
    }
    const reused = [...authorNames].filter(([, names]) => names.size > 1);
    if (reused.length) {
      const shown = reused.slice(0, 5).map(([author, names]) => `${author}=[${[...names].sort().join(', ')}]`).join('; ');
      parseNotes.push(`numbering: ${reused.length} author position(s) carry more than one component name (${shown}); a (chain, resseq, icode) handle is therefore ambiguous in this structure`);
    }
    return {id, format, atoms, residues, chains, modelsPresent, model: selected, parseNotes, meta, ssSource: 'none', sequences: []};
  }

  const residueLabel = residue => `${residue.chain}/${residue.resname}${residue.resseq}${residue.icode}`;
  const atomLabel = (structure, atom) => `${residueLabel(structure.residues[atom.residue])}/${atom.name}${atom.altloc ? '.' + atom.altloc : ''}`;
  const residueName = residue => `${TITLE_CASE(residue.resname)}${residue.resseq}${residue.icode}`;

  // ---- residue kinds ------------------------------------------------------------
  function atomNamed(structure, residue, name) {
    for (const a of residue.atoms) if (structure.atoms[a].name.toUpperCase() === name) return structure.atoms[a];
    return null;
  }
  const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);

  function classify(structure) {
    const {residues} = structure;
    const hasBackbone = residue => atomNamed(structure, residue, 'N') && atomNamed(structure, residue, 'CA') && atomNamed(structure, residue, 'C');
    const hasNucleotide = residue => atomNamed(structure, residue, 'P') && (atomNamed(structure, residue, "C4'") || atomNamed(structure, residue, "C1'"));
    for (const chain of structure.chains) {
      const list = chain.residues;
      list.forEach((r, position) => {
        const residue = residues[r];
        const name = residue.resname.toUpperCase();
        if (WATER.has(name)) { residue.kind = 'water'; return; }
        const neighbours = [list[position - 1], list[position + 1]].filter(index => index !== undefined).map(index => residues[index]);
        if (hasBackbone(residue)) {
          // A HETATM residue with a backbone is polymer only when it is in the chain:
          // peptide-bonded to a neighbour. A free amino acid is a ligand.
          const bonded = neighbours.some(other => {
            const c1 = atomNamed(structure, residue, 'C'), n2 = atomNamed(structure, other, 'N');
            const n1 = atomNamed(structure, residue, 'N'), c2 = atomNamed(structure, other, 'C');
            return (c1 && n2 && dist(c1, n2) <= 1.75) || (n1 && c2 && dist(n1, c2) <= 1.75);
          });
          if (!residue.het || bonded) { residue.kind = 'protein'; return; }
        }
        if (hasNucleotide(residue) || (NUCLEIC.has(name) && atomNamed(structure, residue, 'P'))) {
          const bonded = neighbours.some(other => {
            const o3 = atomNamed(structure, other, "O3'"), p = atomNamed(structure, residue, 'P');
            const o3b = atomNamed(structure, residue, "O3'"), p2 = atomNamed(structure, other, 'P');
            return (o3 && p && dist(o3, p) <= 1.9) || (o3b && p2 && dist(o3b, p2) <= 1.9);
          });
          if (!residue.het || bonded) { residue.kind = 'nucleic'; return; }
        }
        const heavy = residue.atoms.filter(a => isHeavy(structure.atoms[a].element));
        if (residue.het && heavy.length === 1 && (METALS.has(structure.atoms[heavy[0]].element) || ['F', 'CL', 'BR', 'I'].includes(structure.atoms[heavy[0]].element))) {
          residue.kind = 'ion'; return;
        }
        // An ATOM record of a polymer residue that lacks the atoms tested above
        // (a 5' nucleotide has no phosphate; a truncated residue no C-alpha) is
        // still polymer. Everything else recorded as HETATM is a ligand.
        if (!residue.het && AMINO.has(name)) residue.kind = 'protein';
        else if (!residue.het && (NUCLEIC.has(name) || atomNamed(structure, residue, "C4'"))) residue.kind = 'nucleic';
        else residue.kind = 'ligand';
      });
    }
  }

  // ---- secondary structure --------------------------------------------------------
  function findResidue(structure, chainId, seqToken, icode) {
    if (seqToken === null || seqToken === undefined || !/^[+-]?\d+$/.test(String(seqToken).trim())) return -1;
    const resseq = Number(String(seqToken).trim());
    const chain = structure.chains.find(item => item.id === chainId);
    if (!chain) return -1;
    for (let k = 0; k < chain.residues.length; k += 1) {
      const residue = structure.residues[chain.residues[k]];
      if (residue.kind === 'protein' && residue.resseq === resseq && residue.icode === (icode || '')) return k;
    }
    return -1;
  }

  // A range from the file names its first and last residue by author number.
  // An end the model never placed falls back to the nearest observed residue
  // inside the range, so a helix with an unobserved terminus is still drawn
  // over the residues that were observed, and over no others.
  function markRange(structure, range, code) {
    if (range.endChain && range.chain && range.endChain !== range.chain) return false;
    const chain = structure.chains.find(item => item.id === range.chain);
    if (!chain) return false;
    let start = findResidue(structure, range.chain, range.begin, range.beginIcode);
    let end = findResidue(structure, range.chain, range.end, range.endIcode);
    const begin = Number(range.begin), finish = Number(range.end);
    if ((start < 0 || end < 0) && Number.isFinite(begin) && Number.isFinite(finish)) {
      const inside = chain.residues.map((r, k) => [k, structure.residues[r]])
        .filter(([, residue]) => residue.kind === 'protein' && residue.resseq >= begin && residue.resseq <= finish).map(([k]) => k);
      if (!inside.length) return false;
      if (start < 0) start = inside[0];
      if (end < 0) end = inside[inside.length - 1];
    }
    if (start < 0 || end < 0 || end < start) return false;
    for (let k = start; k <= end; k += 1) {
      const residue = structure.residues[chain.residues[k]];
      if (residue.kind === 'protein') residue.ss = code;
    }
    return true;
  }

  function applyFileSecondaryStructure(structure, helices, sheets) {
    classify(structure);
    for (const residue of structure.residues) if (residue.kind === 'protein') residue.ss = 'C';
    let marked = 0;
    for (const range of helices) if (markRange(structure, range, 'H')) marked += 1;
    for (const range of sheets) if (markRange(structure, range, 'E')) marked += 1;
    if (marked) structure.ssSource = 'file';
  }

  // When the file states no secondary structure, it is assigned here from
  // backbone hydrogen bonds by the Kabsch-Sander criterion (Biopolymers 22,
  // 2577, 1983): an electrostatic energy below -0.5 kcal/mol is a bond. Helices
  // are runs of i -> i+4 (alpha) and i -> i+3 (3-10) turns, strands are ladders
  // of two or more bridges. This is a simplification of DSSP: no pi-helices, no
  // bends and no beta bulges, which is enough to draw a cartoon and is labelled
  // as assigned in the browser wherever it is shown.
  function assignSecondaryStructure(structure) {
    const chainsOfProtein = [];
    const backbone = [];
    for (const chain of structure.chains) {
      const list = chain.residues.filter(r => structure.residues[r].kind === 'protein');
      if (list.length) chainsOfProtein.push(list);
    }
    for (const list of chainsOfProtein) {
      let previous = null;
      for (const r of list) {
        const residue = structure.residues[r];
        const n = atomNamed(structure, residue, 'N'), ca = atomNamed(structure, residue, 'CA');
        const c = atomNamed(structure, residue, 'C'), o = atomNamed(structure, residue, 'O');
        const entry = {r, n, ca, c, o, h: null, index: backbone.length, previous: null};
        if (previous && previous.c && previous.o && n && dist(previous.c, n) < 2.5 && residue.resname.toUpperCase() !== 'PRO') {
          const dx = previous.c.x - previous.o.x, dy = previous.c.y - previous.o.y, dz = previous.c.z - previous.o.z;
          const length = Math.hypot(dx, dy, dz) || 1;
          entry.h = {x: n.x + dx / length, y: n.y + dy / length, z: n.z + dz / length};
        }
        if (previous && previous.c && n && dist(previous.c, n) < 2.5) entry.previous = previous.index;
        backbone.push(entry);
        previous = entry;
      }
    }
    const count = backbone.length;
    if (!count) return false;
    // acceptor (C=O of a) -> donor (N-H of d)
    const bonds = new Map();
    const key = (a, d) => a * count + d;
    const cell = 9.0;
    const grid = new Map();
    const cellKey = (x, y, z) => `${Math.floor(x / cell)},${Math.floor(y / cell)},${Math.floor(z / cell)}`;
    backbone.forEach(entry => {
      if (!entry.ca) return;
      const k = cellKey(entry.ca.x, entry.ca.y, entry.ca.z);
      if (!grid.has(k)) grid.set(k, []);
      grid.get(k).push(entry);
    });
    const energy = (acceptor, donor) => {
      const rON = dist(acceptor.o, donor.n), rCH = dist(acceptor.c, donor.h), rOH = dist(acceptor.o, donor.h), rCN = dist(acceptor.c, donor.n);
      if (Math.min(rON, rCH, rOH, rCN) < 0.5) return -9.9;
      return 0.084 * 332 * (1 / rON + 1 / rCH - 1 / rOH - 1 / rCN);
    };
    for (const donor of backbone) {
      if (!donor.h || !donor.n || !donor.ca) continue;
      const cx = Math.floor(donor.ca.x / cell), cy = Math.floor(donor.ca.y / cell), cz = Math.floor(donor.ca.z / cell);
      for (let i = -1; i <= 1; i += 1) for (let j = -1; j <= 1; j += 1) for (let k = -1; k <= 1; k += 1) {
        for (const acceptor of grid.get(`${cx + i},${cy + j},${cz + k}`) || []) {
          if (acceptor === donor || !acceptor.c || !acceptor.o || dist(acceptor.ca, donor.ca) > 9.0) continue;
          if (acceptor.index === donor.previous) continue;
          if (energy(acceptor, donor) < -0.5) bonds.set(key(acceptor.index, donor.index), true);
        }
      }
    }
    const hbond = (a, d) => a >= 0 && d >= 0 && a < count && d < count && bonds.has(key(a, d));
    // Two entries are consecutive in the chain only when the peptide bond is there.
    const next = index => (index + 1 < count && backbone[index + 1].previous === index ? index + 1 : -1);
    const step = (index, n) => { let at = index; for (let s = 0; s < n && at >= 0; s += 1) at = next(at); return at; };
    const codes = new Array(count).fill('C');
    const turn = (n, i) => { const j = step(i, n); return j >= 0 && hbond(i, j); };
    // Bridges, then ladders: a bridge is part of a strand only beside another of the same kind.
    const prev = index => (backbone[index].previous === null ? -1 : backbone[index].previous);
    // Bridge partners are found through the same 9 A grid: both of a bridge's
    // hydrogen bonds need their C-alpha atoms closer than that.
    const bridges = [];
    for (let i = 0; i < count; i += 1) {
      const ca = backbone[i].ca;
      if (!ca) continue;
      const cx = Math.floor(ca.x / cell), cy = Math.floor(ca.y / cell), cz = Math.floor(ca.z / cell);
      for (let a = -1; a <= 1; a += 1) for (let b = -1; b <= 1; b += 1) for (let c = -1; c <= 1; c += 1) {
        for (const partner of grid.get(`${cx + a},${cy + b},${cz + c}`) || []) {
          const j = partner.index;
          if (j < i + 3 || dist(ca, partner.ca) > 9.0) continue;
          const ip = prev(i), inx = next(i), jp = prev(j), jn = next(j);
          const parallel = (hbond(ip, j) && hbond(j, inx)) || (hbond(jp, i) && hbond(i, jn));
          const anti = (hbond(i, j) && hbond(j, i)) || (hbond(ip, jn) && hbond(jp, inx));
          if (parallel) bridges.push({i, j, type: 'p'});
          if (anti) bridges.push({i, j, type: 'a'});
        }
      }
    }
    const bridgeSet = new Set(bridges.map(b => `${b.i},${b.j},${b.type}`));
    for (const b of bridges) {
      const neighbours = b.type === 'p'
        ? [[next(b.i), next(b.j)], [prev(b.i), prev(b.j)]]
        : [[next(b.i), prev(b.j)], [prev(b.i), next(b.j)]];
      if (neighbours.some(([i, j]) => i >= 0 && j >= 0 && (bridgeSet.has(`${i},${j},${b.type}`) || bridgeSet.has(`${j},${i},${b.type}`)))) {
        codes[b.i] = 'E';
        codes[b.j] = 'E';
      }
    }
    // DSSP's priorities: an alpha helix (two consecutive i -> i+4 turns) takes
    // its residues from anything; a 3-10 helix only from residues that are
    // nothing else, all three of them.
    const span = (i, n) => { const out = []; for (let s = 0, at = i; s < n && at >= 0; s += 1, at = next(at)) out.push(at); return out; };
    for (let i = 0; i < count; i += 1) {
      const previousIndex = backbone[i].previous;
      if (previousIndex === null || !turn(4, previousIndex) || !turn(4, i)) continue;
      for (const at of span(i, 4)) codes[at] = 'H';
    }
    for (let i = 0; i < count; i += 1) {
      const previousIndex = backbone[i].previous;
      if (previousIndex === null || !turn(3, previousIndex) || !turn(3, i)) continue;
      const residues = span(i, 3);
      if (residues.length === 3 && residues.every(at => codes[at] === 'C' || codes[at] === 'G')) for (const at of residues) codes[at] = 'G';
    }
    backbone.forEach((entry, index) => { structure.residues[entry.r].ss = codes[index] === 'G' ? 'H' : codes[index]; });
    return true;
  }

  // Runs shorter than a cartoon can show are drawn as coil, whatever their source.
  function tidySecondaryStructure(structure) {
    for (const chain of structure.chains) {
      const list = chain.residues.filter(r => structure.residues[r].kind === 'protein');
      let start = 0;
      while (start < list.length) {
        const code = structure.residues[list[start]].ss;
        let end = start;
        while (end + 1 < list.length && structure.residues[list[end + 1]].ss === code) end += 1;
        const length = end - start + 1;
        if ((code === 'H' && length < 3) || (code === 'E' && length < 2)) {
          for (let k = start; k <= end; k += 1) structure.residues[list[k]].ss = 'C';
        }
        start = end + 1;
      }
    }
  }

  function finish(structure) {
    const hasProtein = structure.residues.some(residue => residue.kind === 'protein');
    if (hasProtein && structure.ssSource !== 'file') {
      if (assignSecondaryStructure(structure)) structure.ssSource = 'computed';
    }
    if (hasProtein) tidySecondaryStructure(structure);
    structure.altlocs = [...new Set(structure.atoms.map(atom => atom.altloc).filter(Boolean))].sort();
    structure.summary = summarize(structure);
  }

  function summarize(structure) {
    const kinds = {protein: 0, nucleic: 0, ligand: 0, ion: 0, water: 0};
    for (const residue of structure.residues) kinds[residue.kind] = (kinds[residue.kind] || 0) + 1;
    return {
      atoms: structure.atoms.length, residues: structure.residues.length, chains: structure.chains.map(chain => chain.id),
      kinds, altlocs: structure.altlocs, models: structure.modelsPresent, model: structure.model,
    };
  }

  // ---- reading any file -------------------------------------------------------------
  // The format comes from the name when there is one (like read_structure) and
  // from the content otherwise; a name and a content that disagree are refused,
  // because a .cif that holds PDB records is a provenance problem to show.
  function sniff(text) {
    const head = text.slice(0, 4096);
    if (/^\s*data_/m.test(head) || /^loop_/m.test(head) || /^_atom_site\./m.test(text.slice(0, 200000))) return 'mmcif';
    if (/^(?:HEADER|ATOM  |HETATM|MODEL |REMARK|CRYST1|TITLE )/m.test(head)) return 'pdb';
    return '';
  }
  function parse(text, {filename = '', id = null, model = null, format = ''} = {}) {
    if (typeof text !== 'string' || !text.trim()) throw new StructureParseError('the coordinate file is empty');
    const lower = String(filename).toLowerCase();
    const named = /\.(?:cif|mmcif)$/.test(lower) ? 'mmcif' : /\.(?:pdb|ent)$/.test(lower) ? 'pdb' : '';
    const seen = sniff(text);
    const chosen = format || named || seen;
    if (!chosen) throw new StructureParseError('the file is neither mmCIF nor PDB format; name it .cif or .pdb');
    if (named && seen && named !== seen) throw new StructureParseError(`the file is named as ${named === 'mmcif' ? 'mmCIF' : 'PDB'} but its content reads as ${seen === 'mmcif' ? 'mmCIF' : 'PDB'}; refusing to guess which it is`);
    return chosen === 'mmcif' ? parseMmcif(text, {id, model}) : parsePdb(text, {id, model});
  }

  // ---- conformers (kred_complexes.select_conformer) ------------------------------------
  // The atoms of one conformer: every atom without an alternate location, and
  // the atoms of the chosen one. null keeps the file as it is; a measurement on
  // a disordered residue must then refuse, because "the first listed" is a
  // choice nobody made.
  function conformerAtoms(structure, altloc) {
    if (altloc === null || altloc === undefined) return structure.atoms.map(atom => atom.index);
    return structure.atoms.filter(atom => !atom.altloc || atom.altloc === altloc).map(atom => atom.index);
  }
  function hasAltloc(structure, residue) {
    return residue.atoms.some(a => structure.atoms[a].altloc);
  }

  // ---- geometry (geometry.py) ---------------------------------------------------------
  const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
  const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  const norm = a => Math.sqrt(dot(a, a));
  const point = value => (Array.isArray(value) ? value : [value.x, value.y, value.z]);
  const degrees = radians => radians * 180 / Math.PI;

  function distance(a, b) {
    const pa = point(a), pb = point(b);
    return Math.sqrt((pa[0] - pb[0]) ** 2 + (pa[1] - pb[1]) ** 2 + (pa[2] - pb[2]) ** 2);
  }
  function angle(a, b, c) {
    const v1 = sub(point(a), point(b)), v2 = sub(point(c), point(b));
    const n1 = norm(v1), n2 = norm(v2);
    if (n1 === 0 || n2 === 0) throw new GeometryError('angle is undefined: two of the three points are coincident');
    return degrees(Math.acos(Math.max(-1, Math.min(1, dot(v1, v2) / (n1 * n2)))));
  }
  function dihedral(a, b, c, d) {
    const pa = point(a), pb = point(b), pc = point(c), pd = point(d);
    const b1 = sub(pb, pa), b2 = sub(pc, pb), b3 = sub(pd, pc);
    const nb2 = norm(b2);
    if (nb2 === 0) throw new GeometryError('dihedral is undefined: the central atoms b and c are coincident');
    const n1 = cross(b1, b2), n2 = cross(b2, b3);
    if (norm(n1) === 0 || norm(n2) === 0) throw new GeometryError('dihedral is undefined: three consecutive points are collinear');
    const m1 = cross(n1, [b2[0] / nb2, b2[1] / nb2, b2[2] / nb2]);
    return degrees(Math.atan2(dot(m1, n2), dot(n1, n2)));
  }
  function centroid(points) {
    if (!points.length) throw new GeometryError('centroid of an empty atom set is undefined');
    const sum = [0, 0, 0];
    for (const item of points) { const p = point(item); sum[0] += p[0]; sum[1] += p[1]; sum[2] += p[2]; }
    return sum.map(value => value / points.length);
  }

  // ---- selections ------------------------------------------------------------------------
  // An atom is named as structure_io's Atom.label() names it: chain/resname
  // resseq icode/atom, with ".altloc" for a disordered atom. "B/NAD301/C4N".
  // The residue part cannot be split by pattern alone, because a component
  // name may end in digits: "AC01260" is AC0 1260. It is matched against the
  // residues the structure has, whose labels are built the same way.
  const ATOM_LABEL = /^([A-Za-z0-9]{1,4})\/([A-Za-z0-9-]{2,14})\/([A-Za-z0-9'"*]{1,6})(?:\.([A-Za-z0-9]))?$/;
  const RESIDUE_LABEL = /^([A-Za-z0-9]{1,4})\/([A-Za-z0-9-]{2,14})$/;
  const RESIDUE_SHORT = /^([A-Za-z0-9]{1,4}):(-?\d{1,6})([A-Za-z]?)$/;

  function parseAtomLabel(text) {
    const match = ATOM_LABEL.exec(String(text).trim());
    if (!match) return null;
    return {chain: match[1], residue: match[2].toUpperCase(), name: match[3].toUpperCase(), altloc: match[4] || ''};
  }
  // "B/NAD301" (as residueLabel writes it) or "B:301" (chain and number only).
  function parseResidueLabel(text) {
    const value = String(text).trim();
    let match = RESIDUE_LABEL.exec(value);
    if (match) return {chain: match[1], residue: match[2].toUpperCase()};
    match = RESIDUE_SHORT.exec(value);
    if (match) return {chain: match[1], resseq: Number(match[2]), icode: match[3].toUpperCase()};
    return null;
  }

  function findResidues(structure, spec) {
    if (!spec) return [];
    return structure.residues.filter(residue => residue.chain === spec.chain && (spec.residue !== undefined
      ? `${residue.resname}${residue.resseq}${residue.icode}`.toUpperCase() === spec.residue
      : residue.resseq === spec.resseq && residue.icode.toUpperCase() === (spec.icode || '')));
  }

  // One atom for a measurement, or a reason it cannot be one. A residue with
  // alternate locations is measurable only once a conformer is chosen.
  function resolveAtom(structure, text, altloc) {
    const spec = parseAtomLabel(text);
    if (!spec) return {error: `${JSON.stringify(String(text).slice(0, 40))} is not an atom label such as B/NAD301/C4N`};
    const matches = findResidues(structure, spec);
    if (!matches.length) return {error: `no residue ${spec.chain}/${spec.residue} in this structure`};
    if (matches.length > 1) return {error: `${spec.chain}/${spec.residue} names ${matches.length} residues in this structure; it is ambiguous`};
    const residue = matches[0];
    const wanted = spec.altloc || altloc || '';
    if (!spec.altloc && (altloc === null || altloc === undefined || altloc === '') && hasAltloc(structure, residue)) {
      const letters = [...new Set(residue.atoms.map(a => structure.atoms[a].altloc).filter(Boolean))].sort();
      return {error: `${residueLabel(residue)} has alternate locations (${letters.join(', ')}); choose a conformer before measuring it`};
    }
    const candidates = residue.atoms.map(a => structure.atoms[a]).filter(atom => atom.name.toUpperCase() === spec.name);
    if (!candidates.length) return {error: `${residueLabel(residue)} has no atom ${spec.name}`};
    const chosen = candidates.find(atom => !atom.altloc) || candidates.find(atom => atom.altloc === wanted);
    if (!chosen) return {error: `${residueLabel(residue)}/${spec.name} has no atom in alternate location ${wanted}`};
    return {atom: chosen, residue};
  }

  // ---- neighbourhoods ----------------------------------------------------------------------
  function grid(points, cell) {
    const cells = new Map();
    const key = (x, y, z) => `${Math.floor(x / cell)},${Math.floor(y / cell)},${Math.floor(z / cell)}`;
    points.forEach(atom => {
      const k = key(atom.x, atom.y, atom.z);
      if (!cells.has(k)) cells.set(k, []);
      cells.get(k).push(atom);
    });
    return {
      near(atom, radius) {
        const out = [];
        const span = Math.ceil(radius / cell);
        const cx = Math.floor(atom.x / cell), cy = Math.floor(atom.y / cell), cz = Math.floor(atom.z / cell);
        for (let i = -span; i <= span; i += 1) for (let j = -span; j <= span; j += 1) for (let k = -span; k <= span; k += 1) {
          for (const other of cells.get(`${cx + i},${cy + j},${cz + k}`) || []) out.push(other);
        }
        return out;
      },
    };
  }

  // Residues with a heavy atom within `radius` of the given residues' heavy
  // atoms, nearest first, in one conformer. Like geometry.pocket_shell, this
  // is a scope for looking, not a claim that a residue matters.
  function neighbourhood(structure, residueIndices, {radius = 5.0, altloc = null, includeWater = true} = {}) {
    const keep = new Set(conformerAtoms(structure, altloc));
    const centre = new Set(residueIndices);
    const centreAtoms = [];
    for (const r of residueIndices) for (const a of structure.residues[r].atoms) {
      const atom = structure.atoms[a];
      if (keep.has(a) && isHeavy(atom.element)) centreAtoms.push(atom);
    }
    const others = structure.atoms.filter(atom => keep.has(atom.index) && isHeavy(atom.element) && !centre.has(atom.residue));
    const index = grid(others, Math.max(radius, 2));
    const best = new Map();
    for (const atom of centreAtoms) {
      for (const other of index.near(atom, radius)) {
        const d = dist(atom, other);
        if (d > radius) continue;
        const residue = structure.residues[other.residue];
        if (!includeWater && residue.kind === 'water') continue;
        const current = best.get(other.residue);
        if (!current || d < current.distance) best.set(other.residue, {residue: other.residue, distance: d, atom: other.index, partner: atom.index});
      }
    }
    return [...best.values()].sort((a, b) => a.distance - b.distance || a.residue - b.residue);
  }

  // ---- covalent bonds for drawing ------------------------------------------------------------
  // Distance-based: two atoms are bonded when they are closer than the sum of
  // their covalent radii plus 0.45 A. Atoms in different alternate locations
  // are never bonded, and metals are drawn without bonds (see METALS).
  // The search reaches 2.7 A, past the longest bond the rule allows between the
  // elements of biomolecules (S-S 2.55 A, C-I 2.60 A).
  const BOND_SEARCH = 2.7;
  function bonds(structure, atomIndices) {
    const atoms = atomIndices.map(a => structure.atoms[a]).filter(atom => !METALS.has(atom.element));
    const index = grid(atoms, BOND_SEARCH);
    const out = [];
    for (const atom of atoms) {
      const ra = COVALENT[atom.element] || 0.77;
      for (const other of index.near(atom, BOND_SEARCH)) {
        if (other.index <= atom.index) continue;
        if (atom.altloc && other.altloc && atom.altloc !== other.altloc) continue;
        if (!isHeavy(atom.element) && !isHeavy(other.element)) continue;
        const d = dist(atom, other);
        const limit = ra + (COVALENT[other.element] || 0.77) + BOND_TOLERANCE;
        if (d >= MIN_BOND && d <= limit) out.push([atom.index, other.index]);
      }
    }
    return out;
  }

  // Continuous stretches of a polymer chain, split wherever residues are missing.
  // The cartoon is drawn over each stretch and never across a gap.
  function segments(structure, altloc = null) {
    const out = [];
    const pick = (residue, name) => {
      let fallback = null;
      for (const a of residue.atoms) {
        const atom = structure.atoms[a];
        if (atom.name.toUpperCase() !== name) continue;
        if (!atom.altloc || atom.altloc === altloc) return atom;
        if (!fallback) fallback = atom;
      }
      return altloc === null || altloc === undefined ? fallback : null;
    };
    for (const chain of structure.chains) {
      let current = null;
      let previousTrace = null;
      for (const r of chain.residues) {
        const residue = structure.residues[r];
        const protein = residue.kind === 'protein', nucleic = residue.kind === 'nucleic';
        const trace = protein ? pick(residue, 'CA') : nucleic ? (pick(residue, 'P') || pick(residue, "C4'")) : null;
        if (!trace) { current = null; previousTrace = null; continue; }
        const limit = protein ? MAX_CA_STEP : MAX_P_STEP;
        const kind = protein ? 'protein' : 'nucleic';
        if (!current || current.kind !== kind || !previousTrace || dist(previousTrace, trace) > limit) {
          current = {chain: chain.id, kind, residues: [], trace: [], orient: []};
          out.push(current);
        }
        current.residues.push(r);
        current.trace.push(trace.index);
        const side = protein ? pick(residue, 'O') : (pick(residue, "C1'") || null);
        current.orient.push(side ? side.index : -1);
        previousTrace = trace;
      }
    }
    return out;
  }

  function vdwRadius(element) { return VDW[element] || 1.7; }

  const api = {
    StructureParseError, GeometryError, WATER, TWO_LETTER_ELEMENTS, METALS, ONE_LETTER, AMINO,
    parse, parseMmcif, parsePdb, cifTokens, readCif, elementFromPdbName, sniff,
    conformerAtoms, hasAltloc, distance, angle, dihedral, centroid, isHeavy, vdwRadius,
    residueLabel, atomLabel, residueName, parseAtomLabel, parseResidueLabel, findResidues, resolveAtom,
    neighbourhood, bonds, segments, assignSecondaryStructure,
  };
  scope.EAgentStructure = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : window);
