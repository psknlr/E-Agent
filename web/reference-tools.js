/* Browser evidence tools over build-time exports from E-Agent's actual readers. */
(function (scope) {
  'use strict';

  const own = (value, key) => Object.prototype.hasOwnProperty.call(value, key);
  const clone = value => JSON.parse(JSON.stringify(value));
  const plainObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
  const canonical = args => JSON.stringify(Object.fromEntries(Object.keys(args).sort().map(key => [key, args[key]])));
  // Citations to these artifacts are checked against results computed in this
  // browser during the current run, not against the published bundle. A page
  // registers a row only after computing it; the model can only name one.
  const COMPUTED_ARTIFACTS = Object.freeze(['browser_calculation', 'engine_compute', 'browser_structure', 'framework_record']);
  const MAX_COMPUTED_ROWS = 500, MAX_COMPUTED_FIELDS = 2000;
  // A part of a result is a path too, and a result of two thousand leaves nested a few deep holds more parts than leaves.
  const MAX_COMPUTED_CONTAINERS = 4 * MAX_COMPUTED_FIELDS;
  const calculateSchema = {
    name: 'calculate', description: 'Compute a finite arithmetic expression locally; no code execution or network.',
    parameters: {expression: 'Arithmetic expression using numbers, + - * / % ^, parentheses, pi, e and approved math functions.'}
  };
  // A number followed by one of these units is a measurement the model must cite.
  // The pattern is case-insensitive so "NM" and "Percent" are caught, but a
  // single-letter unit is a unit only in capitals: angstrom is written "A" and
  // molar "M". A lowercase letter after a number is an identifier (substrate
  // "2a" in the reference set), and reading it as "2 angstroms" refused every
  // sentence that named one. The angstrom sign, the degree sign and the micro
  // sign are units too. A number may follow a hyphen ("80-95 percent" holds a
  // quantity); only a letter, digit, underscore or point before it makes it part
  // of a longer token. This must stay in step with MEASUREMENT_PATTERN in
  // src/eagent/harness/llm.py.
  const UNITS = '(%|per\\s?cent|pct\\b|angstroms?|Å|A\\b|nm|kcal\\/mol|kJ\\/mol|s-1|s\\^-1|\\/s|mM|[uµμ]M|nM|M\\b|pLDDT|ee\\b|kcat|Km|degrees?|deg\\b|°)';
  const measurement = () => new RegExp('(?<![\\w.])([+-]?(?:\\d+(?:\\.\\d*)?|\\.\\d+)(?:e[+-]?\\d+)?)\\s*' + UNITS, 'gi');

  const quantities = text => [...text.matchAll(measurement())].filter(match => !/^[amå]$/.test(match[2]));

  // The text as a person reads it. Full-width digits and signs, the angstrom and
  // micro signs and superscript forms become the characters the patterns know,
  // and so do the digits of other scripts. Without this, "９９．９％" and "٩٩ %" are
  // the same claim as "99.9 %" that no pattern sees. The minus sign (U+2212) that
  // typesetting puts before a negative number is a minus: read as no sign at all,
  // "−3.2" would be the claim "3.2" and contradict the value it quotes.
  function readable(text) {
    return text.normalize('NFKC').replace(/\u2212/g, '-').replace(/\p{Nd}/gu, char => {
      const point = char.codePointAt(0);
      if (point < 128) return char;
      // Decimal digits come in unbroken runs of ten, zero first.
      let first = point;
      while (first > 128 && point - first < 100 && /\p{Nd}/u.test(String.fromCodePoint(first - 1))) first -= 1;
      return String((point - first) % 10);
    });
  }

  // What a unit is a unit of, written in prose and named in a field. A number may
  // be backed by a computed field only when the two agree: a fraction does not
  // back a percentage, and a distance in angstroms does not back one in
  // nanometres. Computed fields carry their unit in their name (distance_angstrom,
  // identity_percent_over_aligned_columns, angle_degrees); a field with none is a
  // count, a fraction or a score.
  const UNIT_WORDS = Object.freeze({percent: 'a percentage', angstrom: 'in angstroms', degrees: 'in degrees'});
  function proseUnit(unit) {
    const text = unit.toLowerCase().replace(/\s+/g, '');
    if (text === '%' || text === 'percent' || text === 'pct') return 'percent';
    if (text === 'a' || text === 'å' || text.startsWith('angstrom')) return 'angstrom';
    if (text === '°' || text === 'deg' || text.startsWith('degree')) return 'degrees';
    return text;
  }
  function fieldUnit(name) {
    const parts = String(name).toLowerCase().split(/[._]/);
    return parts.includes('percent') ? 'percent' : parts.includes('angstrom') ? 'angstrom' : parts.includes('degrees') ? 'degrees' : '';
  }
  // Why a computed field cannot back a number written with this unit; empty when it can.
  // Fields of a calculation are unitless by construction; the engine and the
  // structure view name the unit of every measured field.
  const UNIT_CHECKED = Object.freeze(['engine_compute', 'browser_structure']);
  function unitProblem(artifact, field, unit) {
    if (!UNIT_CHECKED.includes(artifact)) return '';
    const wanted = proseUnit(unit), have = fieldUnit(field);
    if (wanted === have) return '';
    return `${field} is ${have ? UNIT_WORDS[have] : 'a count, fraction or score with no unit'}, so it cannot back a number written in ${unit}`
      + (wanted === 'percent' && !have ? '; cite the field ending _percent' : '') + '.';
  }

  // A calculation of a bare number (87.5, -3, pi) restates it; nothing was derived.
  const bareNumber = source => /^[()+\-\s]*(?:(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?|pi|e)[()\s]*$/i.test(source);

  function bounded(value) {
    if (!Number.isFinite(value) || Math.abs(value) > 1e100) throw new Error('Arithmetic must remain finite and within the magnitude limit.');
    return Object.is(value, -0) ? 0 : value;
  }

  function arithmetic(source) {
    if (typeof source !== 'string' || !source.trim() || source.length > 512) throw new Error('expression must contain at most 512 characters.');
    const tokens = [];
    const tokenPattern = /(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?|[A-Za-z_][A-Za-z_0-9]*|\*\*|[()+\-*/%^,]/y;
    let offset = 0;
    while (offset < source.length) {
      if (/\s/.test(source[offset])) { offset += 1; continue; }
      tokenPattern.lastIndex = offset;
      const token = tokenPattern.exec(source);
      if (!token) throw new Error('The arithmetic expression contains an unsupported token.');
      tokens.push(token[0]); offset = tokenPattern.lastIndex;
      if (tokens.length > 128) throw new Error('The arithmetic expression has too many tokens.');
    }
    let position = 0, depth = 0, operations = 0;
    const functions = Object.freeze({
      abs: [1, 1, Math.abs], sqrt: [1, 1, Math.sqrt], log: [1, 1, Math.log],
      log10: [1, 1, Math.log10], exp: [1, 1, Math.exp], floor: [1, 1, Math.floor],
      ceil: [1, 1, Math.ceil], round: [1, 1, Math.round], sin: [1, 1, Math.sin],
      cos: [1, 1, Math.cos], tan: [1, 1, Math.tan],
      min: [1, 16, Math.min], max: [1, 16, Math.max], pow: [2, 2, Math.pow]
    });
    function checked(value) {
      if (++operations > 128) throw new Error('The arithmetic operation limit was reached.');
      return bounded(value);
    }
    function nested(run) {
      if (++depth > 32) throw new Error('The arithmetic expression is nested too deeply.');
      try { return run(); } finally { depth -= 1; }
    }
    function expect(token) {
      if (tokens[position++] !== token) throw new Error('The arithmetic expression is malformed.');
    }
    function primary() {
      const token = tokens[position++];
      if (token === '(') { const value = nested(sum); expect(')'); return value; }
      if (token && /^(?:\d|\.\d)/.test(token)) return bounded(Number(token));
      if (token === 'pi') return Math.PI;
      if (token === 'e') return Math.E;
      if (!token || !own(functions, token)) throw new Error('Only approved arithmetic functions and constants are allowed.');
      expect('(');
      const args = [];
      if (tokens[position] !== ')') {
        args.push(nested(sum));
        while (tokens[position] === ',') { position += 1; args.push(nested(sum)); }
      }
      expect(')');
      const [minimum, maximum, fn] = functions[token];
      if (args.length < minimum || args.length > maximum) throw new Error('The arithmetic function has the wrong number of arguments.');
      return checked(fn(...args));
    }
    function power() {
      const left = primary();
      if (tokens[position] === '^' || tokens[position] === '**') {
        position += 1;
        const right = nested(unary);
        if (Math.abs(right) > 1000) throw new Error('The arithmetic exponent is outside the supported range.');
        return checked(Math.pow(left, right));
      }
      return left;
    }
    function unary() {
      if (tokens[position] === '+' || tokens[position] === '-') {
        const sign = tokens[position++];
        return checked((sign === '-' ? -1 : 1) * nested(unary));
      }
      return power();
    }
    function product() {
      let value = unary();
      while (['*', '/', '%'].includes(tokens[position])) {
        const operator = tokens[position++], right = unary();
        if ((operator === '/' || operator === '%') && right === 0) throw new Error('Division by zero is undefined.');
        value = checked(operator === '*' ? value * right : operator === '/' ? value / right : value % right);
      }
      return value;
    }
    function sum() {
      let value = product();
      while (tokens[position] === '+' || tokens[position] === '-') {
        const operator = tokens[position++], right = product();
        value = checked(operator === '+' ? value + right : value - right);
      }
      return value;
    }
    const value = sum();
    if (position !== tokens.length) throw new Error('The arithmetic expression contains trailing input.');
    return bounded(value);
  }

  // Exact IEEE-754 scaling keeps Python's ties-to-even rounding for citations.
  function rounded(value, decimals) {
    const buffer = new ArrayBuffer(8), view = new DataView(buffer);
    view.setFloat64(0, value, false);
    const bits = view.getBigUint64(0, false), negative = (bits >> 63n) !== 0n;
    const exponent = Number((bits >> 52n) & 2047n);
    const fraction = bits & ((1n << 52n) - 1n);
    let numerator = exponent ? fraction | (1n << 52n) : fraction;
    if (decimals >= 0) numerator *= 10n ** BigInt(decimals);
    const shift = exponent ? exponent - 1075 : -1074;
    let denominator = 1n;
    if (shift < 0) denominator <<= BigInt(-shift); else numerator <<= BigInt(shift);
    if (decimals < 0) denominator *= 10n ** BigInt(-decimals);
    let quotient = numerator / denominator;
    const remainder = numerator % denominator;
    if (remainder * 2n > denominator || remainder * 2n === denominator && quotient % 2n) quotient += 1n;
    return (negative ? -1 : 1) * Number(quotient) / (10 ** decimals);
  }

  function agrees(cited, stored) {
    if (typeof stored !== 'number' || !Number.isFinite(stored)) return false;
    const number = Number(cited), components = cited.toLowerCase().split('e');
    const decimals = (components[0].includes('.') ? components[0].split('.')[1].length : 0) - Number(components[1] || 0);
    if (!Number.isFinite(number)) return false;
    // "0e5" is zero to the nearest hundred thousand: at that precision every
    // smaller number rounds to it, so it says nothing about the value.
    if (number === 0 && Number(components[1] || 0) > 0) return false;
    if (Math.abs(decimals) > 100) return Math.abs(number - stored) <= Math.max(Number.MIN_VALUE, 1e-9 * Math.max(Math.abs(number), Math.abs(stored)));
    const actual = rounded(stored, decimals);
    return Math.abs(actual - number) <= Math.max(1e-9 * Math.max(Math.abs(actual), Math.abs(number)), 10 ** -(decimals + 6));
  }

  // ---- what a citation can point at -------------------------------------------
  // A result is named for citation by the paths of its leaves: its keys from the
  // top, joined by dots, with a list item by its number (entries.2.pdb_id,
  // ligand_rscc.0). A citation ends at the first "]", so a bracketed item such as
  // entries[2] could never be written inside one, and no name here holds a
  // bracket. Beside the leaves go the parts of a result a citation may point at
  // whole (ligands), the numbers (null where a value is withheld) and the text
  // that writes a number, which is all a number can be quoted from.
  // scripts/build_browser_bundle.py derives the same for the stored results, and
  // tests/browser-tools.test.cjs holds the two equal; a result computed in this
  // browser is described here, by the one function every computed tool uses.
  const MAX_TEXT_CHARS = 2000;
  function describe(value, sha256) {
    const fields = {}, names = [], containers = [], texts = {};
    (function walk(node, path) {
      const parts = Array.isArray(node) ? node.map((item, index) => [String(index), item])
        : plainObject(node) ? Object.entries(node).filter(([name]) => name !== 'cite') : null;
      if (!parts) {
        names.push(path);
        if (typeof node === 'number' && Number.isFinite(node)) fields[path] = node;
        else if (node === null) fields[path] = null;
        else if (typeof node === 'string' && node.length <= MAX_TEXT_CHARS && numbersWritten(node).length) texts[path] = node;
        return;
      }
      for (const [name, item] of parts) {
        const here = path ? `${path}.${name}` : name;
        if (Array.isArray(item) || plainObject(item)) containers.push(here);
        walk(item, here);
      }
    })(value, '');
    return {sha256, fields, field_names: names, containers, texts};
  }

  // ---- a number quoted from text -------------------------------------------------
  // Some of what the readers return is a sentence (a note on a selection, what a
  // measure means) and a number written there can only be checked against that
  // sentence. It is checked as a quotation: the number is written there, to no
  // more digits than the text gives, with its unit where the model wrote one. It
  // is never a zero, because a zero concentration is a detection limit and an
  // absent value is not a zero, and no sentence about either backs one.
  //
  // A digit inside a longer token (Ser148, 6ZZO, 2a) is not a number there, and a
  // hyphen is a minus only when it stands alone before the digits, not the dash in
  // "105-107". A range writes its unit once, after its second number ("105-107
  // degrees"), and it is the unit of both.
  const NUMBER_TOKEN = /(?<![\w.])(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?(?!\w)/g;
  const UNIT_AFTER = new RegExp('^\\s{0,2}' + UNITS, 'i');
  function numbersWritten(text) {
    const plain = readable(text), found = [];
    for (const match of plain.matchAll(NUMBER_TOKEN)) {
      const before = plain[match.index - 1], earlier = plain[match.index - 2];
      const signed = (before === '-' || before === '+') && (earlier === undefined || /[\s(\[=:,;/]/.test(earlier));
      const unit = UNIT_AFTER.exec(plain.slice(match.index + match[0].length));
      found.push({text: (signed ? before : '') + match[0], unit: unit && !/^[amå]$/.test(unit[1]) ? unit[1] : '',
        start: match.index, end: match.index + match[0].length});
    }
    for (let index = found.length - 2; index >= 0; index -= 1) {
      const here = found[index], next = found[index + 1];
      if (!here.unit && next.unit && /^\s*(?:[-\u2013\u2014]|to)\s*$/i.test(plain.slice(here.end, next.start - (/^[-+]/.test(next.text) ? 1 : 0)))) here.unit = next.unit;
    }
    return found;
  }
  const decimalPlaces = digits => (digits.split(/e/i)[0].split('.')[1] || '').length;
  function quotedIn(text, written, unit) {
    const number = Number(written);
    if (!Number.isFinite(number) || number === 0) return false;
    return numbersWritten(text).some(item => Number(item.text) === number && decimalPlaces(written) <= decimalPlaces(item.text)
      && (!unit || (item.unit !== '' && proseUnit(item.unit) === proseUnit(unit))));
  }

  // ---- naming the field a citation should have used -----------------------------
  // A citation to a field the row does not have is refused with the nearest names
  // that it does, so the next attempt can be right. Nothing here is ever applied: a
  // guess at what was meant is a suggestion in a message, not a repair of the answer.
  function editDistance(a, b) {
    if (Math.abs(a.length - b.length) > 2) return 3;
    let row = Array.from({length: b.length + 1}, (_, index) => index);
    for (let i = 1; i <= a.length; i += 1) {
      const next = [i];
      for (let j = 1; j <= b.length; j += 1) next.push(Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)));
      row = next;
    }
    return row[b.length];
  }
  const quoted = list => list.map(name => `“${name}”`).join(', ');
  const listed = (list, count = 4) => quoted(list.slice(0, count)) + (list.length > count ? `, and ${list.length - count} more` : '');
  function nearestNames(known, field) {
    const parts = field.split('.');
    // A prefix the result does not have: model.ligands.0.residue is ligands.0.residue here.
    for (let drop = 1; drop < parts.length; drop += 1) {
      const rest = parts.slice(drop).join('.');
      if (known.includes(rest)) return [rest];
    }
    // The front of a path left off: pocket.2.closest_angstrom is focus.pocket.2.closest_angstrom.
    const longer = known.filter(name => name.endsWith('.' + field)).sort();
    if (longer.length) return longer.slice(0, 3);
    // The right name spelled a little differently: resolution_a is resolution_A.
    return known.map(name => [editDistance(name.toLowerCase(), field.toLowerCase()), name]).filter(([distance]) => distance <= 2)
      .sort((a, b) => a[0] - b[0] || (a[1] < b[1] ? -1 : 1)).slice(0, 3).map(([, name]) => name);
  }

  // ---- routing a question to the stored tools without a model ---------------
  // This is a keyword lookup, not language understanding: it matches ids and
  // words in the question to the tools that can answer them, and it says why
  // each tool ran. It never invents an argument; every id it offers comes from
  // the exported tool data itself.
  const MAX_LOCAL_CALLS = 8;
  const MAX_ID_WORDS = 6;
  const MAX_NAMED_RECORDS = 4;
  const ARITHMETIC_TOKEN = /(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?|\*\*|[()+\-*\/%^,]|(?:abs|sqrt|log10|log|exp|floor|ceil|round|sin|cos|tan|min|max|pow)(?=\s*\()|pi(?![A-Za-z0-9_])/y;
  const escapeRegExp = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const unique = list => [...new Set(list)];

  // Maximal runs of arithmetic tokens. A number or name glued to letters
  // ("6ZZO", "2a", "api") is part of a word, not an operand.
  function arithmeticRuns(text) {
    const runs = [];
    let current = '', index = 0;
    const flush = () => { const run = current.replace(/^[\s,]+|[\s,]+$/g, ''); if (run) runs.push(run); current = ''; };
    while (index < text.length) {
      if (/\s/.test(text[index])) { current += text[index++]; continue; }
      ARITHMETIC_TOKEN.lastIndex = index;
      const match = ARITHMETIC_TOKEN.exec(text);
      const end = match ? index + match[0].length : index;
      const word = match && /^[A-Za-z]/.test(match[0]), number = match && /^[\d.]/.test(match[0]);
      const glued = match && ((word && index > 0 && /[A-Za-z0-9_]/.test(text[index - 1]))
        || (number && ((index > 0 && /[A-Za-z_]/.test(text[index - 1])) || /[A-Za-z_]/.test(text[end] || ''))));
      if (match && !glued) { current += match[0]; index = end; }
      else { flush(); index = match ? end : index + 1; }
    }
    flush();
    return runs;
  }

  // ---- which stored ids a question names ------------------------------------
  // Only the letters and digits of an id carry its meaning, so "ssal kred",
  // "Ssal_KRED" and "Ssal-KRED" are one id and a question need not be typed in
  // the data's own punctuation. Two rules keep this from guessing: the longest
  // id wins where two overlap, so "Ort-EZM-20_1" is never read as
  // "Ort-EZM-20"; and where two real ids differ only in their separators
  // ("Ort-RDM-23-2" and "Ort-RDM-23_2"), a loose spelling matches neither and
  // is reported as ambiguous instead.
  const WORD = /[A-Za-z0-9]+/g;
  const flatten = value => value.toLowerCase().replace(/[^a-z0-9]+/g, '');
  function namedIds(text, groups) {
    const index = new Map();
    for (const kind of Object.keys(groups)) {
      for (const id of groups[kind]) {
        const flat = flatten(id);
        if (!flat) continue;
        if (!index.has(flat)) index.set(flat, []);
        index.get(flat).push({kind, id});
      }
    }
    const words = [...text.matchAll(WORD)];
    const found = Object.fromEntries(Object.keys(groups).map(kind => [kind, []]));
    const ambiguous = [];
    let consumed = -1;
    for (let start = 0; start < words.length; start += 1) {
      if (start <= consumed) continue;
      for (let size = Math.min(MAX_ID_WORDS, words.length - start); size >= 1; size -= 1) {
        const end = start + size - 1;
        const span = text.slice(words[start].index, words[end].index + words[end][0].length);
        // Only a separator may stand between the words of one id.
        if (/[^A-Za-z0-9\-_ ]/.test(span)) continue;
        const candidates = index.get(flatten(span));
        if (!candidates) continue;
        const exact = candidates.filter(entry => entry.id.toLowerCase() === span.toLowerCase());
        const byKind = new Map();
        for (const entry of (exact.length ? exact : candidates)) byKind.set(entry.kind, [...(byKind.get(entry.kind) || []), entry.id]);
        for (const kind of byKind.keys()) {
          const list = byKind.get(kind);
          if (list.length === 1) found[kind].push(list[0]);
          else ambiguous.push({written: span, candidates: list});
        }
        consumed = end;
        break;
      }
    }
    for (const kind of Object.keys(found)) found[kind] = unique(found[kind]);
    return {found, ambiguous};
  }

  // "What can you do?" is the first thing most people type, and it names no id
  // and no tool. It is answered by saying what this can answer, built from the
  // tools and ids that are actually here.
  const CAPABILITY = /\bwhat\s+(?:can|could|should)\s+(?:you|i|we|this|it)\b|\bwhat\s+(?:do|does)\s+(?:you|this|it)\s+(?:do|know|offer|have)\b|\bwhat\s+(?:tools?|agents?|data|questions?)\b[^.?!]{0,30}\b(?:are|do|can|is)\b|\bhow\s+do\s+i\s+(?:use|start|begin)\b|\bwhat\s+are\s+you\s+for\b|\bcapabilit\w*|\bget\s+started\b|\bwhere\s+do\s+i\s+start\b/i;
  const asksWhatItCanDo = text => typeof text === 'string' && (CAPABILITY.test(text) || /^\s*(?:help|\?+)[\s!?.]*$/i.test(text));

  // A substitution named on its own ("the N145A variant", "the wild type"):
  // the records whose own id carries it as one of its parts. The code is never
  // turned into a record that does not exist.
  const MUTATION = /(?<![A-Za-z0-9])([A-Za-z]\d{1,4}[A-Za-z])(?![A-Za-z0-9])/g;
  const idParts = id => id.split(/[^A-Za-z0-9]+/).filter(Boolean).map(part => part.toLowerCase());
  function recordsNaming(text, labelIds) {
    const codes = unique([...text.matchAll(MUTATION)].map(match => match[1].toLowerCase()));
    if (/\bwild[\s-]?types?\b|\bwt\b/i.test(text)) codes.push('wt');
    const named = [];
    for (const code of codes) {
      const matches = labelIds.filter(id => idParts(id).includes(code));
      if (matches.length) named.push({code, matches});
    }
    return named;
  }

  function arithmeticExpression(text) {
    const keyword = /\b(?:calculat\w*|comput\w*|evaluat\w*|calc|what\s+is|how\s+much|result\s+of)\b|=/i.test(text);
    const whole = text.trim().replace(/[\s?=.!]+$/g, '');
    let best = '';
    for (const run of arithmeticRuns(text)) {
      if (!/[-+*\/%^(]/.test(run.replace(/^[+-]\s*/, '')) || !/\d|pi/.test(run)) continue;
      if (/^\d{4}-\d{1,2}-\d{1,2}$|^\d{1,2}[-\/]\d{1,2}[-\/]\d{2,4}$/.test(run)) continue;
      // A bare "2024-10-10" is a date, not a sum, unless the user asked to calculate.
      if (!(keyword || /[*\/%^(]/.test(run) || whole === run)) continue;
      try { arithmetic(run); } catch (_) { continue; }
      if (run.length > best.length) best = run;
    }
    return best;
  }

  // A model's reply can be long and need not be well formed, so nothing that reads
  // it may take more than linear time in its length. Citations are found by
  // looking for the next "]" rather than with a pattern that can back up over the
  // rest of the text, and a citation longer than any real one is malformed.
  const MAX_CITATION_CHARS = 500;

  // Where every "[cite ...]" sits in the text, well formed or not.
  function citationSpans(text) {
    const spans = [], opener = /\[cite(?=[\s\]])/gi;
    let found;
    while ((found = opener.exec(text)) !== null) {
      const close = text.indexOf(']', found.index);
      if (close < 0) break; // nothing later can be closed either
      spans.push({start: found.index, end: close + 1, body: text.slice(found.index + 5, close)});
      opener.lastIndex = close + 1;
    }
    return spans;
  }

  function parseCitations(text, spans = citationSpans(text)) {
    const citations = [], problems = [];
    for (const span of spans) {
      const whole = text.slice(span.start, span.end);
      if (span.body.length > MAX_CITATION_CHARS) {
        problems.push(`${whole.slice(0, 80)}…]: malformed citation; longer than any citation can be.`);
        continue;
      }
      const fields = Object.create(null);
      let duplicate = false;
      for (const pair of span.body.matchAll(/(\w+)\s*=\s*(?:"([^"]*)"|(\S+?))(?=\s+\w+\s*=|\s*$)/g)) {
        const key = pair[1].toLowerCase();
        if (own(fields, key)) duplicate = true;
        fields[key] = (pair[2] ?? pair[3]).trim();
      }
      const missing = ['artifact', 'sha256', 'row', 'field', 'method'].filter(key => !fields[key]);
      if (duplicate || missing.length || !/^[0-9a-f]{12,64}$/i.test(fields.sha256 || '')) {
        // A citation ends at the first "]", so a field written entries[0] cuts it short
        // there and leaves the method outside it: say what to write instead.
        const bracket = span.body.includes('[') ? '; a citation ends at the first “]”, so write a list item by its number after a dot (entries.0), never in brackets' : '';
        problems.push(`${whole}: malformed citation${missing.length ? '; missing ' + missing.join(', ') : ''}${bracket}.`);
        continue;
      }
      citations.push({...fields, sha256: fields.sha256.toLowerCase(), start: span.start, end: span.end});
    }
    return {citations, problems};
  }

  function create(bundle) {
    if (!plainObject(bundle) || bundle.schema_version !== 1 || bundle.format !== 'eagent.browser-reference-tools'
        || typeof bundle.system_prompt !== 'string' || !Array.isArray(bundle.schemas)
        || !plainObject(bundle.results) || !plainObject(bundle.citation_rows)
        || !/^[0-9a-f]{64}$/.test(bundle.reference_digest || '') || !/^[0-9a-f]{64}$/.test(bundle.bundle_digest || '')) {
      throw new Error('The browser reference bundle is invalid or has an unsupported version.');
    }
    if (COMPUTED_ARTIFACTS.some(name => own(bundle.citation_rows, name))) {
      throw new Error('The browser citation index may not define an artifact that is computed in the browser.');
    }
    for (const artifact of Object.values(bundle.citation_rows)) {
      if (!plainObject(artifact)) throw new Error('The browser citation index is invalid.');
      for (const row of Object.values(artifact)) {
        // containers and texts are optional: a bundle published before they existed
        // still loads, and then only leaves can be cited.
        if (!plainObject(row) || !/^[0-9a-f]{64}$/.test(row.sha256 || '') || !plainObject(row.fields)
            || !Array.isArray(row.field_names) || row.field_names.some(name => typeof name !== 'string')
            || (row.containers !== undefined && (!Array.isArray(row.containers) || row.containers.some(name => typeof name !== 'string')))
            || (row.texts !== undefined && (!plainObject(row.texts) || Object.values(row.texts).some(text => typeof text !== 'string')))) {
          throw new Error('The browser citation index is invalid.');
        }
      }
    }
    // The snapshot and per-session computations never expose mutable source rows.
    const data = clone(bundle), schemaList = [...data.schemas, clone(calculateSchema)];
    const schemaMap = new Map(schemaList.map(schema => [schema.name, schema]));
    const computed = Object.fromEntries(COMPUTED_ARTIFACTS.map(name => [name, Object.create(null)]));
    api.systemPrompt = data.system_prompt;

    // Make a result computed in this browser citable. The row is immutable: the
    // same computation always gives the same digest and so the same row, and a
    // different result under an existing row id is refused rather than replaced.
    function registerComputed(artifact, row, entry) {
      if (!COMPUTED_ARTIFACTS.includes(artifact)) throw new Error('Not a computed artifact.');
      if (typeof row !== 'string' || !/^[A-Za-z0-9_-]{1,96}$/.test(row)) throw new Error('A computed row id is a short identifier.');
      if (!plainObject(entry) || !/^[0-9a-f]{64}$/.test(entry.sha256 || '') || !plainObject(entry.fields)
          || !Array.isArray(entry.field_names) || entry.field_names.some(name => typeof name !== 'string')
          || Object.values(entry.fields).some(value => value !== null && !(typeof value === 'number' && Number.isFinite(value)))
          || Object.keys(entry.fields).length > MAX_COMPUTED_FIELDS || entry.field_names.length > MAX_COMPUTED_FIELDS
          || (entry.literal !== undefined && typeof entry.literal !== 'boolean')
          || (entry.containers !== undefined && (!Array.isArray(entry.containers) || entry.containers.length > MAX_COMPUTED_CONTAINERS
            || entry.containers.some(name => typeof name !== 'string')))
          || (entry.texts !== undefined && (!plainObject(entry.texts) || Object.keys(entry.texts).length > MAX_COMPUTED_FIELDS
            || Object.values(entry.texts).some(text => typeof text !== 'string' || text.length > MAX_TEXT_CHARS)))) {
        throw new Error('A computed row needs a SHA-256 and bounded finite numeric fields.');
      }
      const rows = computed[artifact];
      if (own(rows, row)) {
        if (rows[row].sha256 !== entry.sha256) throw new Error('A different result already holds this computed row.');
        return;
      }
      if (Object.keys(rows).length >= MAX_COMPUTED_ROWS) throw new Error('Too many computed rows in one run.');
      // A row that only restates a number cannot verify it, so the guard counts a
      // number it backs as declared, not verified.
      rows[row] = {sha256: entry.sha256, fields: clone(entry.fields), field_names: [...entry.field_names],
        containers: [...(entry.containers || [])], texts: clone(entry.texts || {}), literal: entry.literal === true};
    }

    async function execute(call) {
      const started = Date.now();
      const name = typeof call?.interface === 'string' ? call.interface : '';
      const args = call?.arguments === undefined ? {} : call.arguments;
      const rationale = typeof call?.rationale === 'string' ? call.rationale : '';
      const result = {tool: name, arguments: {}, rationale,
        ok: false, value: null, refusal: '', truncated: false, elapsed_ms: 0};
      try {
        if (!schemaMap.has(name)) throw new Error('No such browser tool is registered.');
        if (!plainObject(args)) throw new Error('Tool arguments must be an object.');
        const parameters = schemaMap.get(name).parameters;
        if (Object.keys(args).some(key => !own(parameters, key))) throw new Error('The tool received an unsupported argument.');
        if (Object.values(args).some(value => typeof value !== 'string')) throw new Error('Tool arguments must be strings.');
        if (Object.values(args).some(value => value.length > 512)) throw new Error('Tool argument exceeds the character limit.');
        result.arguments = clone(args);
        if (name === 'calculate') {
          if (!own(args, 'expression')) throw new Error('calculate requires expression.');
          const value = arithmetic(args.expression);
          if (!scope.crypto?.subtle) throw new Error('Secure calculation hashing is unavailable in this browser.');
          const payload = JSON.stringify({expression: args.expression, value});
          const digest = [...new Uint8Array(await scope.crypto.subtle.digest('SHA-256', new TextEncoder().encode(payload)))]
            .map(byte => byte.toString(16).padStart(2, '0')).join('');
          const row = 'calculation-' + digest.slice(0, 16);
          registerComputed('browser_calculation', row, {sha256: digest, fields: {value}, field_names: ['value'], literal: bareNumber(args.expression)});
          result.value = {expression: args.expression, value, computed: true,
            method: 'bounded arithmetic parser; no scientific measurement',
            cite: {artifact: 'browser_calculation', sha256: digest, row, field: 'value', method: 'read'}};
          result.ok = true;
        } else {
          if (!own(data.results, name)) throw new Error('No data was exported for this tool.');
          const key = canonical(args), exported = data.results[name];
          if (!own(exported, key)) throw new Error(missingArgument(name, args));
          Object.assign(result, clone(exported[key]));
        }
      } catch (error) {
        result.refusal = error instanceof Error ? error.message : 'The browser tool refused the request.';
      }
      result.elapsed_ms = Date.now() - started;
      return result;
    }

    // Why a citation could not be followed to a row, in words that say what to write
    // instead. Each says which citation it is about: a list of refusals that all read
    // alike cannot be acted on.
    function unknownRow(citation, row) {
      const where = `${citation.artifact} row ${citation.row}`;
      if (row) return `${where}: the digest ${citation.sha256.slice(0, 12)}… is not that row’s; copy the sha256 from the result’s own "cite".`;
      const isComputed = COMPUTED_ARTIFACTS.includes(citation.artifact);
      if (!isComputed && !own(data.citation_rows, citation.artifact)) {
        const artifacts = [...Object.keys(data.citation_rows), ...COMPUTED_ARTIFACTS], near = nearestNames(artifacts, citation.artifact);
        return `${where}: there is no artifact “${citation.artifact}”; ` + (near.length ? `did you mean ${quoted(near)}?` : `the artifacts are ${listed(artifacts, 8)}.`);
      }
      const rows = Object.keys(isComputed ? computed[citation.artifact] : data.citation_rows[citation.artifact]), near = nearestNames(rows, citation.row);
      if (near.length) return `${where}: there is no such row${isComputed ? ' in this run' : ''}; did you mean ${quoted(near)}?`;
      return `${where}: there is no such row` + (isComputed
        ? ' in this run; cite the row in the "cite" of a result you were given.'
        : `; the rows of ${citation.artifact} include ${listed(rows, 6)}.`);
    }
    function absentField(citation, row) {
      const where = `${citation.artifact} row ${citation.row}`;
      const near = nearestNames([...row.field_names, ...(row.containers || [])], citation.field);
      if (near.length) return `${where}: there is no field “${citation.field}”; did you mean ${quoted(near)}?`;
      return `${where}: there is no field “${citation.field}”; its fields begin ${listed([...new Set(row.field_names.map(name => name.split('.')[0]))], 8)}.`;
    }

    // Whether a number written beside a citation of this field is backed by what the
    // row holds there; '' when it is, and why not when it is not. A number is backed
    // by a number the row holds at that field (or the only value under it, when the
    // field names a part of the row), to the rounding it was written at. A null
    // there is a value the reference withholds and backs none. Failing a number,
    // the text there backs it as a quotation (see quotedIn).
    function backs(citation, row, written, unit) {
      const field = citation.field, prefix = field + '.', parts = new Set(row.containers || []);
      let name = field;
      if (!own(row.fields, name) && parts.has(field)) {
        const under = Object.keys(row.fields).filter(key => key.startsWith(prefix));
        if (under.length > 1) return `“${field}” holds ${under.length} values (${listed(under, 3)}); cite the one this number came from.`;
        if (under.length === 1) name = under[0];
      }
      if (own(row.fields, name)) {
        const stored = row.fields[name];
        if (stored === null) return `“${name}” is withheld in the reference (it holds no value), so it backs no number.`;
        if (!agrees(written, stored)) return `“${name}” is ${stored} in the reference, not ${written}.`;
        return unit ? unitProblem(citation.artifact, name, unit) : '';
      }
      const texts = row.texts || {};
      const sentences = own(texts, field) ? [texts[field]]
        : parts.has(field) ? Object.keys(texts).filter(key => key.startsWith(prefix)).map(key => texts[key]) : [];
      if (sentences.some(sentence => quotedIn(sentence, written, unit))) return '';
      return sentences.length
        ? `“${field}” is text, which backs a number only as a quotation: it must write ${written}${unit ? ' ' + unit : ''} itself, to no more digits than it gives, and never as a zero.`
        : `“${field}” holds no number, so it backs none.`;
    }

    function inspect(text) {
      const report = {clean: false, fully_verified: false, summary: '', uncited_quantities: [],
        cited_quantities: [], verified_quantities: [], declared_quantities: [], broken_citations: []};
      if (typeof text !== 'string') { report.broken_citations.push('Model output must be text.'); text = ''; }
      text = readable(text);
      const spans = citationSpans(text);
      const parsed = parseCitations(text, spans);
      report.broken_citations.push(...parsed.problems);
      const validRows = new Map();
      for (const citation of parsed.citations) {
        let row;
        if (COMPUTED_ARTIFACTS.includes(citation.artifact)) row = own(computed[citation.artifact], citation.row) ? computed[citation.artifact][citation.row] : null;
        else if (own(data.citation_rows, citation.artifact) && own(data.citation_rows[citation.artifact], citation.row)) {
          row = data.citation_rows[citation.artifact][citation.row];
        }
        const method = citation.method.split(':', 1)[0].trim().toLowerCase();
        if (!row || !row.sha256.startsWith(citation.sha256)) {
          report.broken_citations.push(unknownRow(citation, row));
        } else if (!row.field_names.includes(citation.field) && !(row.containers || []).includes(citation.field)) {
          report.broken_citations.push(absentField(citation, row));
        } else if (!['read', 'rounded'].includes(method)) {
          report.broken_citations.push(`${citation.artifact} row ${citation.row}, field “${citation.field}”: an uncomputed derivation must first use calculate.`);
        } else validRows.set(citation, row);
      }
      for (const old of text.matchAll(/\[(?:artifact|table|file|record|evidence):[^\]]{1,300}\]/gi)) {
        report.broken_citations.push(`${old[0]}: legacy citation does not identify a version, row and field.`);
      }
      // A number counts as verified when its source can be checked against the
      // number, and as declared when it cannot: a calculation of a bare number
      // only restates what the model already wrote.
      const accept = (token, row) => (row.literal ? report.declared_quantities : report.verified_quantities).push(token);
      const measuredCitations = new Set();
      const found = quantities(text);
      let inside = 0, next = 0;
      found.forEach((match, position) => {
        const end = match.index + match[0].length;
        // Row IDs, hashes and field names describe provenance; their digits
        // are not measurements in the model's prose.
        while (inside < spans.length && spans[inside].end <= match.index) inside += 1;
        if (inside < spans.length && match.index >= spans[inside].start) return;
        // A quantity is backed by the first citation after it, unless another
        // quantity comes first.
        while (next < parsed.citations.length && parsed.citations[next].start < end) next += 1;
        const citation = parsed.citations[next], following = found[position + 1];
        const token = `${match[1]} ${match[2]}`;
        if (!citation || (following && following.index + following[0].length <= citation.start)) {
          report.uncited_quantities.push(token); return;
        }
        report.cited_quantities.push(token);
        measuredCitations.add(citation);
        const row = validRows.get(citation);
        if (!row) return;
        const problem = backs(citation, row, match[1], match[2]);
        if (problem) { report.broken_citations.push(`${token}: ${problem}`); return; }
        accept(token, row);
      });
      // Arithmetic and record counts may be unitless. Validate a cited plain
      // number too, without treating every uncited conversational number as a
      // claimed experimental measurement.
      let previousEnd = 0;
      for (const citation of parsed.citations) {
        const segment = text.slice(previousEnd, citation.start);
        previousEnd = citation.end;
        if (measuredCitations.has(citation) || !validRows.has(citation)) continue;
        const direct = segment.match(/(?<![\w.+-])([+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?)\s*(?:(?:records?|enzymes?|constructs?|entries|samples?|lineages?|groups?|items?|structures?|pairs?)\s*)?$/i);
        if (!direct) continue;
        const number = direct[1], row = validRows.get(citation);
        report.cited_quantities.push(number);
        const problem = backs(citation, row, number, '');
        if (problem) report.broken_citations.push(`${number}: ${problem}`);
        else accept(number, row);
      }
      report.clean = report.uncited_quantities.length === 0 && report.broken_citations.length === 0;
      report.fully_verified = report.clean && report.declared_quantities.length === 0;
      report.summary = `${report.verified_quantities.length} verified, ${report.declared_quantities.length} declared but unchecked, `
        + `${report.uncited_quantities.length} uncited, ${report.broken_citations.length} broken citation(s)`;
      return report;
    }

    // The ids the exported tools can answer for, read from the exported
    // argument keys so a router can only ever offer what execute() can serve.
    function argumentValues(tool, field) {
      const values = [];
      for (const key of own(data.results, tool) ? Object.keys(data.results[tool]) : []) {
        try { const value = JSON.parse(key)[field]; if (typeof value === 'string' && value) values.push(value); } catch (_) { /* Not an argument key. */ }
      }
      return unique(values);
    }
    // A tool serves only the exact ids it exported, and nothing here quietly
    // substitutes another. But a caller who wrote one the way a person would —
    // the wrong case, a hyphen for an underscore — is told which id that is,
    // so the next call can be right instead of the question ending here.
    const SUGGESTED_VALUES = 8;
    function missingArgument(tool, args) {
      const meant = [], choices = [];
      for (const field of Object.keys(args)) {
        const values = argumentValues(tool, field), given = String(args[field]);
        if (!values.length || values.includes(given)) continue;
        const same = values.filter(value => flatten(value) === flatten(given));
        if (same.length === 1) meant.push(`${field} “${given}” is written “${same[0]}” here`);
        else if (same.length > 1) meant.push(`${field} “${given}” could be ${same.map(value => `“${value}”`).join(' or ')}, which differ only in punctuation`);
        else choices.push(`${field} takes ${values.slice(0, SUGGESTED_VALUES).map(value => `“${value}”`).join(', ')}`
          + (values.length > SUGGESTED_VALUES ? `, and ${values.length - SUGGESTED_VALUES} more that the list_ tools enumerate` : ''));
      }
      const detail = [...meant, ...choices].join('; ');
      return 'The requested ID, tier or argument combination is not in the curated reference set'
        + (detail ? `: ${detail}.` : '.') + (meant.length ? ` Call ${tool} again with the exact id.` : '');
    }

    const ids = () => ({pdb_ids: argumentValues('structure_entry', 'pdb_id'), label_ids: argumentValues('kinetic_record', 'label_id'),
      enzyme_ids: argumentValues('activity_endpoint', 'enzyme_id'), substrate_ids: argumentValues('activity_endpoint', 'substrate_id'),
      tiers: argumentValues('list_kinetic_records', 'tier')});

    function plan(text) {
      const calls = [], notes = [], advice = [];
      if (typeof text !== 'string' || !text.trim()) return {calls, notes: ['Enter a question or an id.']};
      const lower = text.toLowerCase(), known = ids();
      const add = (name, args, why) => {
        if (calls.some(call => call.interface === name && canonical(call.arguments) === canonical(args))) return;
        if (calls.length >= MAX_LOCAL_CALLS) { if (!notes.length) notes.push(`Only the first ${MAX_LOCAL_CALLS} lookups were run.`); return; }
        calls.push({interface: name, arguments: args, rationale: why});
      };
      const example = known.enzyme_ids.includes('Ssal-KRED') ? 'Ssal-KRED' : known.enzyme_ids[0];

      const expression = arithmeticExpression(text);
      if (expression) add('calculate', {expression}, `The message contains the arithmetic expression “${expression}”.`);

      // One scan over every kind of id, so the longest id in the text wins:
      // "6ZZO_PaHBDH_AAE" is that kinetic record, not the entry 6ZZO inside it.
      const named = namedIds(text, {pdb: known.pdb_ids, label: known.label_ids, enzyme: known.enzyme_ids, substrate: known.substrate_ids});
      const pdbIds = named.found.pdb;
      const structures = /\b(?:structures?|pdb|crystal|entr(?:y|ies)|coordinates|resolution|apo|holo)\b/.test(lower);
      if (structures && (/\b(?:list|show|enumerate|available|which|all|audited|have|hold)\b/.test(lower) || !pdbIds.length)) {
        add('list_structure_entries', {}, 'The message asks about the audited structures.');
      }
      for (const id of pdbIds) add('structure_entry', {pdb_id: id}, `“${id}” is an audited structure id named in the message.`);

      // A record is named by its id, or by the substitution it carries.
      const labels = [...named.found.label];
      for (const id of labels) add('kinetic_record', {label_id: id}, `“${id}” is a kinetic record id named in the message.`);
      const kinetics = /\b(?:kinetics?|kcat|km|turnover|michaelis|catalytic efficienc\w*|specific activity|rate constant|how fast)\b|\bkcat\s*\/\s*km\b/.test(lower);
      if (!labels.length) {
        for (const {code, matches} of recordsNaming(text, known.label_ids)) {
          if (matches.length > MAX_NAMED_RECORDS) {
            advice.push(`“${code.toUpperCase()}” names ${matches.length} kinetic records (${matches.slice(0, 3).join(', ')}, …); name one of them to see its numbers.`);
            continue;
          }
          for (const id of matches) {
            labels.push(id);
            add('kinetic_record', {label_id: id}, `“${code.toUpperCase()}” is the substitution the record ${id} is named for.`);
          }
        }
      }
      // A tier named on its own — "what is in the sensitivity tier" — is a question
      // about those records, and needs no kinetics word beside it.
      const tier = known.tiers.find(name => new RegExp('\\b' + escapeRegExp(name) + '\\b').test(lower)) || '';
      if (!labels.length && (kinetics || (tier && /\btiers?\b|\brecords?\b/.test(lower)))) {
        add('list_kinetic_records', {tier}, tier ? `The message asks about the ${tier}-tier kinetic records.` : 'The message asks about the kinetic records.');
      }

      const enzymes = named.found.enzyme, substrates = named.found.substrate;
      // "Active site" is a part of a structure, not a measured activity.
      const activity = /\b(?:activity|activities|orthologs?|constructs?|enantio\w*|ee|conversion|convert\w*|censor\w*|detection limit|selectivit\w*|substrate scope|works? on|accepts?|product)\b|\bactive\b(?!\s*[-\s]?sites?\b)/.test(lower);
      // An independence question is answered by its own tool, not by the generic activity summary too.
      const independence = /\bindependen\w*/.test(lower);
      // Asking which construct is "best" is a real question with no single
      // number behind it; it is answered with the measured endpoints and with
      // what this project refuses to do, never with a ranking.
      const ranking = /\b(?:best|better|top|rank\w*|recommend\w*|most (?:active|promising|suitable|selective)|which (?:one |enzyme |construct |ortholog )?(?:should|would|do you)|pick|choose|shortlist)\b/.test(lower);
      if (enzymes.length) {
        for (const enzyme of enzymes.slice(0, 2)) {
          for (const substrate of substrates.length ? substrates : known.substrate_ids) {
            add('activity_endpoint', {enzyme_id: enzyme, substrate_id: substrate},
              `“${enzyme}” is an ortholog id and ${substrates.length ? `“${substrate}” a substrate id` : 'no substrate was named, so every substrate is shown'}.`);
          }
        }
      } else if (substrates.length) {
        // In this data a substrate id is an activity question, whatever words
        // surround it. There are too many construct-substrate pairs to read
        // out, so the constructs and the whole data set are what can be shown.
        add('list_activity_constructs', {}, `“${substrates[0]}” is a substrate id and no construct was named, so the constructs with activity data are listed.`);
        add('activity_summary', {}, 'The message asks about activity on a substrate, so the ortholog data set is summarised.');
        advice.push(`Name a construct as well — “${example} on ${substrates[0]}” — for one measured endpoint with its detection limit and censoring.`);
      } else if (activity && !independence) {
        if (/\b(?:constructs?|list|which)\b/.test(lower)) add('list_activity_constructs', {}, 'The message asks which constructs have activity data.');
        else add('activity_summary', {}, 'The message asks about the ortholog activity data.');
      }
      if (independence) {
        if (activity || enzymes.length) add('activity_independence_groups', {}, 'The message asks about independence of the soluble orthologs.');
        else add('reference_summary', {}, 'The message asks about independence, which the reference summary reports.');
      }
      if (ranking && (activity || kinetics || enzymes.length || substrates.length)) {
        add('activity_independence_groups', {}, 'A question about which construct to pick is bounded by how few independent groups the soluble orthologs form.');
        advice.push('Nothing here ranks constructs by one number: the axes carry different units, and this project holds no calibration that maps a weighted total onto the probability that an enzyme turns over a substrate. '
          + 'What it can show is each measured endpoint, what an absent value means, and how independent the soluble orthologs are.');
      }
      if (ranking && structures) {
        advice.push('Each entry is listed with its resolution, method and audited verdict; nothing here orders them, '
          + 'and a finer resolution does not by itself make an entry the right one for a measurement.');
      }
      if (/\b(?:audit|eligib\w*|calibrat\w*|verdict|trust\w*|reliab\w*)\b/.test(lower)) add('audit_verdict', {}, 'The message asks for the audit or calibration verdict.');
      if (/\b(?:summar(?:y|ies|i[sz]\w*)|overview|reference set|how many|counts?|everything you (?:know|have|hold))\b/.test(lower)) add('reference_summary', {}, 'The message asks for an overview of the reference set.');
      if (/\b(?:source verification|verif(?:y|ied|ication)|printed table|cross[\s-]?check\w*|provenance|trust\w*|reliab\w*)\b|\bmatch(?:es|ed)?\s+(?:the\s+)?(?:printed\s+|published\s+|original\s+)?(?:sources?|tables?|papers?)\b/.test(lower)) {
        add('source_verification', {}, 'The message asks whether the numbers match their sources.');
      }

      for (const {written, candidates} of named.ambiguous) {
        advice.push(`“${written}” could be ${candidates.slice(0, 3).join(' or ')}; these differ only in their punctuation, so write one of them exactly.`);
      }
      if (!calls.length) {
        notes.push((asksWhatItCanDo(text) ? 'This runs without a model: it matches the words and ids in your question to the stored tools, and says why each one ran. It can show'
          : 'I could not match this to a stored tool. This looks words and ids up directly; it does not interpret free text the way a model does. It can show')
          + ` an audited structure (“tell me about ${known.pdb_ids[0] || '6ZZO'}”, “list the structures”), one construct on one substrate (“${example} on ${known.substrate_ids[0] || '2a'}”),`
          + ' the kinetic records (“core kinetic records”, or a substitution such as “N145A”), the ortholog activity data and how independent the soluble orthologs are,'
          + ' the audit and calibration verdict, whether the numbers match their printed sources, and arithmetic such as (2.5 + 3.5) * 4.');
      }
      return {calls, notes: [...notes, ...advice]};
    }

    return {systemPrompt: data.system_prompt, bundleDigest: data.bundle_digest,
      names: schemaList.map(schema => schema.name), toolNames: () => schemaList.map(schema => schema.name),
      schemas: () => clone(schemaList), execute, inspect, guard: inspect, ids, plan, registerComputed, describe};
  }

  const api = {create, systemPrompt: '', fieldUnit, asksWhatItCanDo, namedIds, describe};
  scope.EAgentBrowserTools = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : window);
