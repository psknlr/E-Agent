/* structure_view: a PDB entry shown in 3D in the chat, and measured where it is shown.
 *
 * The model names an entry; this page downloads its mmCIF from the RCSB PDB,
 * checks it, reads it with the browser port of E-Agent's structure reader and
 * returns what the model may cite: chains, ligands, the pocket around a focus
 * residue, and the distances, angles and dihedrals asked for. The person sees
 * the same structure, in the same conformer, with the same measurements drawn.
 *
 * What it promises and what it does not:
 *
 * - A file E-Agent audited is checked against the SHA-256 in its coordinate
 *   manifest. A mismatch is reported, not hidden: the RCSB revises entries,
 *   and a revised file is not the file that was audited.
 * - A residue with alternate locations is measured only in a named conformer,
 *   applied to the whole model (kred_complexes.select_conformer). With none
 *   chosen, its distances are withheld rather than taken from the first listed.
 * - The reaction geometry of an audited entry comes from its committed
 *   binding, which is rule-derived and has not been reviewed by a person; the
 *   result says so. The donor-to-carbonyl distance is a heavy-atom separation,
 *   not the hydride's path, and no angle is judged against a cutoff.
 * - Nothing is downloaded when downloads are turned off, and a structure
 *   already loaded in this tab is reused without a new request.
 */
(function (scope) {
  'use strict';

  const ARTIFACT = 'browser_structure';
  const TOOL = 'structure_view';
  const HOST = 'files.rcsb.org';
  const PDB_ID = /^[0-9][A-Za-z0-9]{3}$/;
  // The largest entry this page reads, as text. A large assembly takes a few
  // hundred bytes of memory per atom once read; past this the tab would run
  // out of memory before it could show anything. The largest entries in the
  // archive (over three million atoms) are refused with the reason.
  const MAX_BYTES = 320 * 1024 * 1024;
  // A download is stopped when nothing arrives for this long, not after a
  // fixed time: a large entry takes minutes on a slow line and is not stalled.
  const TIMEOUT_MS = 60000;
  // Loaded entries are kept for the tab up to this many atoms in all; past it
  // the least recently used are let go (a view that shows one keeps it).
  const CACHE_ATOMS = 4000000;
  const POCKET_RADIUS = 4.5;
  const LIMITS = Object.freeze({pocket: 16, ligands: 16, chains: 24, measurements: 6, notes: 4});
  // The agent loop passes on a result of at most 8000 bytes and cuts a longer
  // one off mid-text, citation and all. A view is fitted under this before its
  // cite (about 150 bytes) is added.
  const RESULT_BUDGET = 7600;
  const BURGI_DUNITZ_LITERATURE = '105-107 degrees (Burgi, Dunitz and Shefter, J. Am. Chem. Soc. 95 (1973) 5065)';
  const Structure = () => scope.EAgentStructure;
  const Reference = () => scope.EAgentBrowserTools;

  const SCHEMA = Object.freeze({
    name: TOOL,
    description: 'Show a PDB entry to the user as an interactive 3D structure in this chat, and measure it in this browser. '
      + 'Downloads the entry\'s mmCIF from files.rcsb.org (checked against the pinned SHA-256 for the audited KRED entries), reads it with E-Agent\'s structure reader, '
      + 'and returns its chains, ligands, the residues around a focus residue and any distances, angles or dihedrals you ask for, each citable. '
      + 'Atom labels are chain/residue/atom as in B/NAD301/C4N; a residue with alternate locations is measured only in a named conformer.',
    parameters: {
      pdb_id: 'Four-character PDB ID, e.g. 6ZZO.',
      focus: 'Optional residue to centre the view on and list the pocket of: chain/resname+number (B/AAE302) or chain:number (B:302). Default: the reaction site of an audited KRED entry, else its largest ligand.',
      measure: 'Optional measurements separated by ";": two atom labels joined by "-" give a distance, three an angle, four a dihedral. Example: "B/NAD301/C4N-B/AAE302/C5; B/NAD301/C4N-B/AAE302/C5-B/AAE302/O8".',
      conformer: 'Optional alternate-location letter (A, B, ...) applied to the whole model. Default: the workbook\'s selection for an audited entry; otherwise none, and residues with alternate locations are not measured.',
    },
    runs: 'in this browser (JavaScript); downloads one public file from files.rcsb.org',
  });

  const ADDENDUM = [
    '',
    'STRUCTURE VIEW',
    `${TOOL} shows a PDB entry to the user as an interactive 3D view in this chat and measures it in this browser. Call it when`,
    'seeing a structure, a binding pocket or a distance would help the user understand your answer, and say what the view shows.',
    '- Quote a number from it only with a citation placed straight after it:',
    `  [cite artifact=${ARTIFACT} sha256=<digest> row=<row> field=<field path> method=read]`,
    '  using the digest and row in that result\'s own "cite" and, for field, the path of the number in the result',
    '  (reaction_site.donor_to_carbonyl_carbon_angstrom, measurements.0.distance_angstrom, focus.pocket.2.closest_angstrom).',
    '  Copy the path from the result as it is, with nothing in front of it: keys joined by dots and a list item by its number',
    '  (ligands.0.residue, never ligands[0] and never a prefix the result does not have). A number the result gives only inside',
    '  a note or a sentence is cited to that field, and written as the sentence writes it.',
    '  A field ending _angstrom backs a number written with Å or A, one ending _degrees a number written with ° or degrees.',
    '- The donor-to-carbonyl-carbon distance is a heavy-atom separation, not the path of the hydride. The 105-107 degree',
    '  Burgi-Dunitz value is a small-molecule expectation, not a cutoff: never call an angle good or bad against it.',
    '- A reaction site reported for an audited entry is rule-derived from the coordinates and has not been reviewed by a',
    '  person; say so when you use it. Name the conformer whenever you quote a measurement of a residue with alternate locations.',
    '- If the source integrity is differs_from_pin, say that the file now served is not the one E-Agent audited.',
    '- If it refuses (downloads turned off, no such entry, an atom that is not there), report the refusal. Do not describe',
    '  anything in the structure that the result does not contain. A list with a *_not_listed count beside it was',
    '  shortened: never say the structure holds only what is listed.',
  ].join('\n');

  const own = (object, key) => Object.prototype.hasOwnProperty.call(object, key);
  const plainObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
  const clone = value => JSON.parse(JSON.stringify(value));
  const round = (value, places) => (value === null || value === undefined ? null : Number(value.toFixed(places)));
  const canonical = value => {
    if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
    if (plainObject(value)) return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}';
    return JSON.stringify(value);
  };
  const hex = buffer => [...new Uint8Array(buffer)].map(byte => byte.toString(16).padStart(2, '0')).join('');
  const sizeOf = value => new TextEncoder().encode(JSON.stringify(value)).length;
  // Free text from a file (titles, component names, notes) is clipped, and says so.
  const clip = (text, limit) => (text === null || text === undefined || text === '' ? null : String(text).length > limit ? String(text).slice(0, limit - 1) + '…' : String(text));

  // What a citation to this result can point at is described by the one function
  // the guard itself reads (reference-tools.js describe): every leaf by its dotted
  // path, the numbers as values, the parts a citation may name whole, and the text
  // a number may be quoted from. "cite" is provenance.
  function rowFor(value, sha256) {
    const reference = scope.EAgentBrowserTools || (typeof require === 'function' ? require('./reference-tools.js') : null);
    if (!reference || typeof reference.describe !== 'function') throw new Error('The reference tools are not loaded, so this result cannot be made citable.');
    return reference.describe(value, sha256);
  }

  class Refusal extends Error {
    constructor(message, kind = 'refused') { super(message); this.name = 'StructureRefusal'; this.kind = kind; }
  }

  function normalizeId(text) {
    const id = String(text === undefined || text === null ? '' : text).trim().toUpperCase();
    if (!PDB_ID.test(id)) throw new Refusal(`${JSON.stringify(String(text).slice(0, 12))} is not a four-character PDB ID such as 6ZZO.`, 'argument');
    return id;
  }

  // ---- SHA-256 (FIPS 180-4), fed as the bytes arrive ----------------------------
  // WebCrypto digests only a whole buffer. A file is hashed here piece by piece
  // as it is read, so it never has to be held whole to be checked against its pin.
  const SHA_K = new Int32Array([
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2]);
  function sha256() {
    const state = new Int32Array([0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]);
    const w = new Int32Array(64), tail = new Uint8Array(64);
    let fill = 0, length = 0, digest = null;
    function blocks(bytes, start, end) {
      let h0 = state[0], h1 = state[1], h2 = state[2], h3 = state[3], h4 = state[4], h5 = state[5], h6 = state[6], h7 = state[7];
      for (let p = start; p < end; p += 64) {
        for (let i = 0; i < 16; i += 1) {
          const j = p + 4 * i;
          w[i] = (bytes[j] << 24) | (bytes[j + 1] << 16) | (bytes[j + 2] << 8) | bytes[j + 3];
        }
        for (let i = 16; i < 64; i += 1) {
          const x = w[i - 15], y = w[i - 2];
          const s0 = ((x >>> 7) | (x << 25)) ^ ((x >>> 18) | (x << 14)) ^ (x >>> 3);
          const s1 = ((y >>> 17) | (y << 15)) ^ ((y >>> 19) | (y << 13)) ^ (y >>> 10);
          w[i] = (w[i - 16] + s0 + w[i - 7] + s1) | 0;
        }
        let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
        for (let i = 0; i < 64; i += 1) {
          const t1 = (h + (((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7))) + ((e & f) ^ (~e & g)) + SHA_K[i] + w[i]) | 0;
          const t2 = ((((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10))) + ((a & b) ^ (a & c) ^ (b & c))) | 0;
          h = g; g = f; f = e; e = (d + t1) | 0; d = c; c = b; b = a; a = (t1 + t2) | 0;
        }
        h0 = (h0 + a) | 0; h1 = (h1 + b) | 0; h2 = (h2 + c) | 0; h3 = (h3 + d) | 0;
        h4 = (h4 + e) | 0; h5 = (h5 + f) | 0; h6 = (h6 + g) | 0; h7 = (h7 + h) | 0;
      }
      state[0] = h0; state[1] = h1; state[2] = h2; state[3] = h3; state[4] = h4; state[5] = h5; state[6] = h6; state[7] = h7;
    }
    return {
      update(bytes) {
        if (digest !== null) throw new Error('this digest is finished');
        length += bytes.length;
        let offset = 0;
        if (fill) {
          offset = Math.min(64 - fill, bytes.length);
          tail.set(bytes.subarray(0, offset), fill);
          fill += offset;
          if (fill < 64) return this;
          blocks(tail, 0, 64);
          fill = 0;
        }
        const whole = offset + (bytes.length - offset - ((bytes.length - offset) % 64));
        if (whole > offset) blocks(bytes, offset, whole);
        if (whole < bytes.length) { tail.set(bytes.subarray(whole), 0); fill = bytes.length - whole; }
        return this;
      },
      hex() {
        if (digest === null) {
          const pad = new Uint8Array(fill + 9 <= 64 ? 64 : 128);
          pad.set(tail.subarray(0, fill));
          pad[fill] = 0x80;
          const bits = length * 8, high = Math.floor(bits / 0x100000000), low = bits % 0x100000000;
          for (let k = 0; k < 4; k += 1) {
            pad[pad.length - 8 + k] = (high >>> (24 - 8 * k)) & 0xff;
            pad[pad.length - 4 + k] = (low >>> (24 - 8 * k)) & 0xff;
          }
          blocks(pad, 0, pad.length);
          digest = Array.from(state, word => (word >>> 0).toString(16).padStart(8, '0')).join('');
        }
        return digest;
      },
    };
  }

  // ---- loading ------------------------------------------------------------------
  const megabytes = bytes => `${Math.round(bytes / (1024 * 1024))} MB`;
  const overLimit = (what, maxBytes) => new Refusal(`${what} is larger than the ${megabytes(maxBytes)} of text this page reads; it was not read. An entry this large needs a structure viewer on a desktop computer.`, 'too_large');

  // Pieces of a body as they arrive: a stream where there is one, otherwise the
  // whole body as one piece.
  function piecesOf(source) {
    if (source.body && typeof source.body.getReader === 'function') {
      const stream = source.body.getReader();
      return {next: async () => { const {done, value} = await stream.read(); return done ? null : value; }, cancel: () => stream.cancel().catch(() => {})};
    }
    if (typeof source.stream === 'function') {
      const stream = source.stream().getReader();
      return {next: async () => { const {done, value} = await stream.read(); return done ? null : value; }, cancel: () => stream.cancel().catch(() => {})};
    }
    let given = false;
    return {next: async () => { if (given) return null; given = true; return new Uint8Array(await source.arrayBuffer()); }, cancel: () => {}};
  }

  // A file read as it arrives: each piece is counted against the limit, hashed,
  // decoded and handed to the structure reader, so a file of hundreds of
  // megabytes is never held whole, as bytes or as text. A problem the reader
  // finds is kept until the whole file is read, so a file is refused for the
  // first of these that is true of it, as it would be were it read whole: too
  // large, not UTF-8 text, not a structure.
  async function readStructure(source, {maxBytes, signal, filename, id, what, onBytes}) {
    const pieces = piecesOf(source);
    const hash = sha256();
    const decoder = new TextDecoder('utf-8', {fatal: true});
    const reader = Structure().reader({filename, id});
    let total = 0, notText = false, problem = null;
    const feed = text => {
      if (problem || !text) return;
      try { reader.push(text); } catch (error) { problem = error; }
    };
    for (;;) {
      if (signal && signal.aborted) { pieces.cancel(); throw new Refusal('The download was cancelled.', 'cancelled'); }
      const bytes = await pieces.next();
      if (!bytes) break;
      total += bytes.byteLength;
      if (total > maxBytes) { pieces.cancel(); throw overLimit(what, maxBytes); }
      hash.update(bytes);
      if (!notText) {
        let text = '';
        try { text = decoder.decode(bytes, {stream: true}); } catch (_) { notText = true; }
        feed(text);
      }
      if (onBytes) onBytes(total);
    }
    if (signal && signal.aborted) throw new Refusal('The download was cancelled.', 'cancelled');
    if (!notText) {
      let text = '';
      try { text = decoder.decode(); } catch (_) { notText = true; }
      feed(text);
    }
    if (notText) throw new Refusal(`${what} is not UTF-8 text.`, 'unreadable');
    let structure = null;
    if (!problem) { try { structure = reader.finish(); } catch (error) { problem = error; } }
    if (problem) throw new Refusal(`The file could not be read as a structure: ${problem.message}`, 'unreadable');
    return {structure, sha: hash.hex(), bytes: total};
  }

  // `pins` is the parsed structure-pins.json, or a promise of it. Until it has
  // settled nothing is downloaded, so a file is never called unaudited only
  // because the list of audited files was still loading.
  function createLoader({pins = null, fetch: fetchImpl = null, allowDownloads = () => true, maxBytes = MAX_BYTES, timeoutMs = TIMEOUT_MS, cacheAtoms = CACHE_ATOMS, now = () => new Date()} = {}) {
    const doFetch = fetchImpl || (scope.fetch ? scope.fetch.bind(scope) : null);
    const pending = new Map(), loaded = new Map(), views = new Map(), listeners = new Set(), watchers = new Set();
    let entries = null, hosts = [HOST], pinProblem = 'No list of pinned files was given.';
    const ready = Promise.resolve(pins).then(value => {
      if (value === null || value === undefined) return;
      if (!plainObject(value) || value.schema_version !== 1 || !plainObject(value.entries)) { pinProblem = 'The list of pinned files is malformed.'; return; }
      entries = value.entries;
      if (Array.isArray(value.hosts) && value.hosts.length) hosts = value.hosts.filter(host => typeof host === 'string');
      pinProblem = '';
    }, error => { pinProblem = `The list of pinned files did not load (${error && error.message ? error.message : 'error'}).`; });
    const pin = id => (entries && own(entries, id) ? entries[id] : null);

    // How far a read has got, for a page that shows it: {key, bytes}.
    const progress = key => bytes => {
      for (const watcher of watchers) { try { watcher({key, bytes}); } catch (_) { /* a watcher cannot stop a load */ } }
    };
    // The most recently used entries are kept, up to CACHE_ATOMS atoms in all.
    function touch(record) {
      if (record && loaded.get(record.key) === record) { loaded.delete(record.key); loaded.set(record.key, record); }
      return record;
    }
    function remember(record) {
      loaded.delete(record.key);
      loaded.set(record.key, record);
      let atoms = 0;
      for (const kept of loaded.values()) atoms += kept.structure.atoms.length;
      for (const [key, kept] of loaded) {
        if (atoms <= cacheAtoms || kept === record) break;
        loaded.delete(key);
        atoms -= kept.structure.atoms.length;
      }
      for (const listener of listeners) { try { listener(record); } catch (_) { /* a listener cannot stop a load */ } }
      return record;
    }

    async function download(id, signal) {
      if (!doFetch) throw new Refusal('This page cannot make network requests here.', 'no_network');
      if (!hosts.includes(HOST)) throw new Refusal(`${HOST} is not a host this page downloads structures from.`, 'no_network');
      const url = `https://${HOST}/download/${id}.cif`;
      const controller = typeof AbortController === 'function' ? new AbortController() : null;
      const abort = () => controller && controller.abort();
      // A stalled download is stopped, and reported as the network failure it
      // is; only the person's own cancel is a cancellation. The clock starts
      // again whenever a piece arrives.
      let timedOut = false, timer = null;
      const wait = () => { clearTimeout(timer); timer = setTimeout(() => { timedOut = true; abort(); }, timeoutMs); };
      const seconds = timeoutMs >= 1000 ? `${Math.round(timeoutMs / 1000)} s` : `${timeoutMs} ms`;
      if (signal) signal.addEventListener('abort', abort, {once: true});
      wait();
      let response;
      try {
        response = await doFetch(url, {method: 'GET', mode: 'cors', credentials: 'omit', referrerPolicy: 'no-referrer', cache: 'default', redirect: 'error', signal: controller ? controller.signal : undefined});
      } catch (error) {
        clearTimeout(timer);
        if (signal) signal.removeEventListener('abort', abort);
        if (signal && signal.aborted) throw new Refusal('The download was cancelled.', 'cancelled');
        if (timedOut) throw new Refusal(`${HOST} did not answer within ${seconds} for ${id}. A file opened in the Structures panel can still be shown.`, 'network');
        throw new Refusal(`Could not reach ${HOST} for ${id} (${error && error.message ? error.message : 'network error'}). A file opened in the Structures panel can still be shown.`, 'network');
      }
      try {
        if (response.status === 404) throw new Refusal(`The RCSB PDB has no entry ${id} (HTTP 404).`, 'not_found');
        if (!response.ok) throw new Refusal(`${HOST} answered HTTP ${response.status} for ${id}.`, 'http');
        // A compressed transfer declares its compressed size, so this is only a first check; the limit is applied to what is read.
        const declared = Number(response.headers && response.headers.get && response.headers.get('content-length'));
        if (Number.isFinite(declared) && declared > maxBytes) throw overLimit(`The file of ${id}`, maxBytes);
        const report = progress(id);
        let read;
        try {
          read = await readStructure(response, {maxBytes, signal: controller ? controller.signal : signal, filename: `${id}.cif`, id,
            what: `The file served for ${id}`, onBytes: bytes => { wait(); report(bytes); }});
        } catch (error) {
          if (error instanceof Refusal && (error.kind === 'too_large' || error.kind === 'unreadable')) throw error;
          if (signal && signal.aborted) throw new Refusal('The download was cancelled.', 'cancelled');
          if (timedOut) throw new Refusal(`The download of ${id} from ${HOST} stalled: nothing arrived for ${seconds}.`, 'network');
          if (error instanceof Refusal) throw error;
          throw new Refusal(`The download of ${id} from ${HOST} broke off (${error && error.message ? error.message : 'network error'}).`, 'network');
        }
        const {structure, sha, bytes} = read;
        const pinned = pin(id);
        const integrity = !entries ? 'unchecked' : !pinned ? 'unpinned' : pinned.sha256 === sha ? 'verified' : 'differs_from_pin';
        return {key: id, id, structure, pin: integrity === 'verified' || integrity === 'differs_from_pin' ? pinned : null,
          source: {kind: 'rcsb', host: HOST, url, bytes, sha256: sha, integrity, pin_problem: entries ? '' : pinProblem,
            pinned_sha256: pinned ? pinned.sha256 : null, pinned_bytes: pinned ? pinned.bytes : null, pinned_at: pinned ? pinned.retrieved_at : null,
            retrieved_at: now().toISOString()}};
      } finally {
        clearTimeout(timer);
        if (signal) signal.removeEventListener('abort', abort);
        // A body refused unread (an error page, a size over the limit) is not
        // left downloading; after a whole read this does nothing.
        abort();
      }
    }

    // `consent` is a person's explicit request (a button they pressed); a
    // download an agent asks for needs the setting to be on.
    function load(idText, {signal = null, consent = false} = {}) {
      let id;
      try { id = normalizeId(idText); } catch (error) { return Promise.reject(error); }
      if (loaded.has(id)) return Promise.resolve(touch(loaded.get(id)));
      if (pending.has(id)) return pending.get(id);
      if (!consent && !allowDownloads()) {
        return Promise.reject(new Refusal(`Downloading structures is turned off in this browser, so ${id} was not fetched. The person can turn it on in the Structures panel, or open a file there.`, 'downloads_off'));
      }
      const promise = ready.then(() => download(id, signal)).then(remember);
      pending.set(id, promise);
      promise.then(() => pending.delete(id), () => pending.delete(id));
      return promise;
    }

    async function fromFile(file) {
      if (!file || (typeof file.arrayBuffer !== 'function' && typeof file.stream !== 'function')) throw new Refusal('No file was given.', 'argument');
      const name = String(file.name || 'structure').slice(0, 120);
      if (file.size > maxBytes) throw overLimit(name, maxBytes);
      await ready;
      const {structure, sha, bytes} = await readStructure(file, {maxBytes, signal: null, filename: name, id: null, what: name, onBytes: progress(`file:${name}`)});
      const named = structure.meta && structure.meta.entry ? String(structure.meta.entry).toUpperCase() : '';
      const id = PDB_ID.test(named) ? named : name.replace(/\.[^.]*$/, '').slice(0, 40) || 'file';
      const pinned = PDB_ID.test(id) ? pin(id) : null;
      // A file from this device is the person's own. If it names an audited ID
      // and hashes to that pin, it is that file; if it hashes to something else,
      // it is not, and the audited reaction site is not applied to it.
      const same = Boolean(pinned && pinned.sha256 === sha);
      const record = {key: `file:${sha.slice(0, 16)}`, id, structure, pin: pinned || null, source: {kind: 'file', name, bytes, sha256: sha,
        integrity: same ? 'verified' : 'local_file', pinned_sha256: pinned ? pinned.sha256 : null, pinned_at: pinned ? pinned.retrieved_at : null, retrieved_at: now().toISOString()}};
      return remember(record);
    }

    return {
      load, fromFile, pin, ready,
      get pins() { return entries || {}; },
      get pinProblem() { return pinProblem; },
      hosts: () => hosts.slice(),
      cached: key => touch(loaded.get(String(key)) || loaded.get(String(key).toUpperCase()) || null),
      records: () => [...loaded.values()],
      allowDownloads: () => Boolean(allowDownloads()),
      onLoad(listener) { listeners.add(listener); return () => listeners.delete(listener); },
      onProgress(watcher) { watchers.add(watcher); return () => watchers.delete(watcher); },
      // What a tool result showed, by its citation row, so the page draws the same view.
      remember: (row, view) => { views.set(row, view); if (views.size > 200) views.delete(views.keys().next().value); },
      view: row => views.get(row) || null,
    };
  }

  // ---- what the model is told ----------------------------------------------------------
  function ligandsOf(structure) {
    return structure.residues.filter(residue => residue.kind === 'ligand' || residue.kind === 'ion');
  }
  // Heavy atoms by name: an atom modelled in two alternate locations is one atom.
  function heavyAtomCount(structure, residue) {
    const S = Structure();
    return new Set(residue.atoms.map(a => structure.atoms[a]).filter(atom => S.isHeavy(atom.element)).map(atom => atom.name)).size;
  }

  // Lists are shortened, least useful first, until the result fits; the
  // result counts what each list left out and says that it was shortened.
  function fitResult(value) {
    if (sizeOf(value) <= RESULT_BUDGET) return value;
    const cut = new Set();
    const shorten = (holder, key, countKey, keep, what) => {
      if (!holder || !Array.isArray(holder[key]) || holder[key].length <= keep) return;
      holder[countKey] = (holder[countKey] || 0) + holder[key].length - keep;
      holder[key] = holder[key].slice(0, keep);
      cut.add(what);
    };
    const steps = [
      () => shorten(value, 'ligands', 'ligands_not_listed', 8, 'ligands'),
      () => shorten(value.focus, 'pocket', 'pocket_not_listed', 8, 'pocket residues'),
      () => shorten(value.model, 'chains', 'chains_not_listed', 8, 'chains'),
      () => shorten(value, 'ligands', 'ligands_not_listed', 2, 'ligands'),
      () => shorten(value.focus, 'pocket', 'pocket_not_listed', 4, 'pocket residues'),
      () => shorten(value.model, 'chains', 'chains_not_listed', 0, 'chains'),
      () => shorten(value, 'notes', 'notes_not_listed', 1, 'notes'),
      () => shorten(value, 'ligands', 'ligands_not_listed', 0, 'ligands'),
      () => shorten(value.focus, 'pocket', 'pocket_not_listed', 0, 'pocket residues'),
    ];
    for (const step of steps) {
      step();
      if (cut.size) value.shortened = `To fit the agent loop, fewer ${[...cut].join(', ')} are listed than were found; each *_not_listed field counts those left out.`;
      if (sizeOf(value) <= RESULT_BUDGET) return value;
    }
    throw new Refusal('This view\'s result is too large to pass on even with its lists shortened; ask for fewer measurements.', 'too_large');
  }

  function resolveResidue(structure, text) {
    const S = Structure();
    const spec = S.parseResidueLabel(text);
    if (!spec) throw new Refusal(`${JSON.stringify(String(text).slice(0, 40))} is not a residue label such as B/AAE302 or B:302.`, 'argument');
    const matches = S.findResidues(structure, spec);
    if (!matches.length) throw new Refusal(`There is no residue ${String(text).trim()} in ${structure.id}.`, 'argument');
    if (matches.length > 1) throw new Refusal(`${String(text).trim()} names ${matches.length} residues in ${structure.id} (${matches.slice(0, 4).map(S.residueLabel).join(', ')}); name the component too, as chain/resname+number.`, 'argument');
    return matches[0];
  }

  function bindingResidue(structure, spec) {
    if (!spec) return null;
    const S = Structure();
    return S.findResidues(structure, {chain: spec.chain, residue: `${spec.resname}${spec.resseq}${spec.icode || ''}`.toUpperCase()})[0] || null;
  }

  function conformerFor(structure, args, pinned) {
    const letters = structure.altlocs || [];
    if (own(args, 'conformer') && String(args.conformer).trim()) {
      const letter = String(args.conformer).trim();
      if (!letters.includes(letter)) {
        throw new Refusal(letters.length ? `Conformer ${letter} is not in ${structure.id}; its alternate locations are ${letters.join(', ')}.` : `${structure.id} has no alternate locations, so no conformer applies.`, 'argument');
      }
      return {letter, source: 'requested'};
    }
    const named = pinned && pinned.binding && Array.isArray(pinned.binding.conformers) ? pinned.binding.conformers.filter(letter => letters.includes(letter)) : [];
    if (named.length) return {letter: named[0], source: named.length > 1 ? `the workbook names ${named.join(' and ')}; ${named[0]} is shown` : 'the workbook\'s selection'};
    return {letter: null, source: letters.length ? 'none chosen; residues with alternate locations are not measured' : 'the file has no alternate locations'};
  }

  // "B/NAD301/C4N-B/AAE302/C5; ..." into lists of labels. A hyphen ends a label
  // only after its atom name: a residue number can be negative (A/MET-1/CA).
  function splitLabels(part) {
    const labels = [];
    let current = '', slashes = 0;
    const flush = () => { if (current.trim()) labels.push(current.trim()); current = ''; slashes = 0; };
    for (const ch of String(part)) {
      if (ch === ',' || /\s/.test(ch)) { if (slashes >= 2 || !current.trim()) flush(); else current += ch; continue; }
      if (ch === '-' && (slashes >= 2 || !current.trim())) { flush(); continue; }
      if (ch === '/') slashes += 1;
      current += ch;
    }
    flush();
    return labels;
  }
  function splitMeasures(text) {
    return String(text).split(';').map(part => part.trim()).filter(Boolean).map(splitLabels).filter(labels => labels.length);
  }

  function measureAtoms(structure, labels, conformer) {
    const S = Structure();
    if (labels.length < 2 || labels.length > 4) return {atoms: labels, refusal: 'A measurement takes two atoms (distance), three (angle) or four (dihedral).'};
    const found = labels.map(label => S.resolveAtom(structure, label, conformer));
    const failed = found.find(item => item.error);
    if (failed) return {atoms: labels, refusal: failed.error};
    // One result is one conformer. A label's ".B" names an alternate location
    // and resolves to that atom whatever conformer is chosen, so it is checked
    // here: it must be the conformer this result is for, and with none chosen
    // a residue with alternate locations is not measured, suffix or not.
    for (const [k, item] of found.entries()) {
      if (conformer === null || conformer === undefined || conformer === '') {
        if (S.hasAltloc(structure, item.residue)) {
          const letters = [...new Set(item.residue.atoms.map(a => structure.atoms[a].altloc).filter(Boolean))].sort();
          return {atoms: labels, refusal: `${S.residueLabel(item.residue)} has alternate locations (${letters.join(', ')}); choose a conformer before measuring it`};
        }
      } else if (item.atom.altloc && item.atom.altloc !== conformer) {
        return {atoms: labels, refusal: `${labels[k]} is in alternate location ${item.atom.altloc}, but this result is for conformer ${conformer}; one measurement is never made across conformers`};
      }
    }
    const atoms = found.map(item => item.atom);
    const names = atoms.map(atom => S.atomLabel(structure, atom));
    try {
      if (atoms.length === 2) return {atoms: names, distance_angstrom: round(S.distance(atoms[0], atoms[1]), 3), indices: atoms.map(a => a.index)};
      if (atoms.length === 3) return {atoms: names, angle_degrees: round(S.angle(atoms[0], atoms[1], atoms[2]), 2), indices: atoms.map(a => a.index)};
      return {atoms: names, dihedral_degrees: round(S.dihedral(atoms[0], atoms[1], atoms[2], atoms[3]), 2), indices: atoms.map(a => a.index)};
    } catch (error) {
      return {atoms: names, refusal: error.message};
    }
  }

  function integrityNote(source, id) {
    const when = String(source.pinned_at || '').slice(0, 10);
    if (source.integrity === 'verified') return source.kind === 'file' ? 'This file from the device hashes to the SHA-256 pinned in E-Agent\'s coordinate manifest.' : `SHA-256 matches the pin in E-Agent's coordinate manifest${when ? ` (retrieved ${when})` : ''}.`;
    if (source.integrity === 'differs_from_pin') return 'The file served now is not the pinned file: the RCSB revises entries, so atoms, numbering and the reaction site may differ from what E-Agent audited. Everything here describes the file served now; the audited reaction site is not applied to it.';
    if (source.integrity === 'local_file') {
      return source.pinned_sha256
        ? `A file opened on this device. It names ${id}, an entry E-Agent audited, but its SHA-256 differs from the pinned file, so the audited reaction site is not applied to it.`
        : `A file opened on this device. E-Agent has no pin for ${id}, so the file was not checked against one.`;
    }
    if (source.integrity === 'unchecked') return `Not checked against E-Agent's pins: ${source.pin_problem || 'the list of pinned files was not available'}.`;
    return 'Not one of E-Agent\'s audited entries; its SHA-256 is recorded so this exact file can be identified.';
  }

  // Everything the model may cite about one view, and what the page needs to draw it.
  function summarize(record, args = {}) {
    const S = Structure();
    const {structure, source} = record;
    const pinned = record.pin;
    // The committed reaction site and conformer were derived from the pinned
    // bytes; they are applied only to those bytes.
    const audited = Boolean(pinned) && source.integrity === 'verified';
    const binding = audited && pinned.binding ? pinned.binding : null;
    const conformer = conformerFor(structure, args, audited ? pinned : null);
    const notes = [];

    // The focus: asked for, else the reaction site, else the largest ligand.
    let focus = null, focusWhy = '';
    const substrate = binding ? bindingResidue(structure, binding.substrate) : null;
    const cofactor = binding ? bindingResidue(structure, binding.cofactor) : null;
    if (own(args, 'focus') && String(args.focus).trim()) { focus = resolveResidue(structure, args.focus); focusWhy = 'requested'; }
    else if (substrate) { focus = substrate; focusWhy = 'the substrate named by the committed binding'; }
    else if (cofactor) { focus = cofactor; focusWhy = 'the cofactor named by the committed binding'; }
    else {
      const chain = pinned ? pinned.scoring_chain : null;
      const candidates = ligandsOf(structure).filter(residue => residue.kind === 'ligand');
      const preferred = candidates.filter(residue => !chain || residue.chain === chain);
      const pool = preferred.length ? preferred : candidates;
      const size = new Map(pool.map(residue => [residue.index, heavyAtomCount(structure, residue)]));
      focus = pool.slice().sort((x, y) => size.get(y.index) - size.get(x.index))[0] || null;
      focusWhy = focus ? 'the largest ligand' + (chain && focus.chain === chain ? ` in the workbook's scoring chain ${chain}` : '') : '';
    }

    const polymerChains = structure.chains.filter(chain => chain.residues.some(r => ['protein', 'nucleic'].includes(structure.residues[r].kind)));
    const value = {
      pdb_id: record.id,
      shown_to_user: 'An interactive 3D view of this structure is shown in the chat, in the conformer named here, with these measurements drawn.',
      source: {host: source.host || null, url: source.url || null, file: source.name || null, bytes: source.bytes, sha256: source.sha256,
        integrity: source.integrity, integrity_note: integrityNote(source, record.id)},
      entry: {title: clip(structure.meta.title, 300), method: structure.meta.method, resolution_angstrom: structure.meta.resolution,
        last_revision: structure.meta.lastRevision, predicted_model: Boolean(structure.meta.predicted)},
      model: {
        polymer_chains: polymerChains.length,
        chains: polymerChains.slice(0, LIMITS.chains).map(chain => {
          const sequence = (structure.sequences || []).find(item => item.chain === chain.id);
          const observed = chain.residues.filter(r => ['protein', 'nucleic'].includes(structure.residues[r].kind)).length;
          const entryOut = {chain: chain.id, residues_observed: observed};
          if (sequence && sequence.source === 'file') entryOut.residues_deposited = sequence.positions.length;
          return entryOut;
        }),
        waters: structure.summary.kinds.water,
        alternate_locations: structure.altlocs.slice(),
        models_in_file: structure.modelsPresent.length,
      },
      conformer: conformer.letter,
      conformer_source: conformer.source,
      secondary_structure: structure.ssSource === 'file' ? 'as stated in the file' : structure.ssSource === 'computed' ? 'assigned in this browser from backbone hydrogen bonds (Kabsch-Sander)' : 'none',
    };
    if (polymerChains.length > LIMITS.chains) value.model.chains_not_listed = polymerChains.length - LIMITS.chains;
    if (structure.meta.predicted) {
      value.entry.b_factor_column = structure.meta.bColumn === 'plddt' ? 'pLDDT (the model\'s own per-residue confidence), not a B-factor' : 'not stated by the file';
    }
    const ligands = ligandsOf(structure);
    const heavy = new Map(ligands.map(residue => [residue.index, heavyAtomCount(structure, residue)]));
    value.ligands = ligands.slice().sort((x, y) => (x.kind === y.kind ? heavy.get(y.index) - heavy.get(x.index) : x.kind === 'ligand' ? -1 : 1)).slice(0, LIMITS.ligands).map(residue => {
      const atoms = residue.atoms.map(a => structure.atoms[a]).filter(atom => S.isHeavy(atom.element));
      const letters = [...new Set(atoms.map(atom => atom.altloc).filter(Boolean))].sort();
      let lowest = null;
      for (const atom of atoms) if (atom.occupancy !== null && (lowest === null || atom.occupancy < lowest)) lowest = atom.occupancy;
      const out = {residue: S.residueLabel(residue), name: clip(structure.meta.chemNames[residue.resname], 120), heavy_atoms: heavy.get(residue.index)};
      if (letters.length) out.alternate_locations = letters;
      if (lowest !== null && lowest < 1) out.lowest_occupancy = round(lowest, 2);
      return out;
    });
    if (ligands.length > LIMITS.ligands) value.ligands_not_listed = ligands.length - LIMITS.ligands;

    const view = {focus: [], roles: {}, centerAtoms: [], conformer: conformer.letter, measurements: []};
    if (focus) {
      view.focus.push(focus.index);
      const focusDisordered = S.hasAltloc(structure, focus);
      const pocket = S.neighbourhood(structure, [focus.index], {radius: POCKET_RADIUS, altloc: conformer.letter, includeWater: false});
      value.focus = {residue: S.residueLabel(focus), chosen_as: focusWhy, name: clip(structure.meta.chemNames[focus.resname], 120),
        pocket_radius_angstrom: POCKET_RADIUS, pocket_definition: 'residues with a heavy atom within the radius of a heavy atom of the focus, in the conformer named; waters omitted. A scope for looking, not a claim that a residue matters.'};
      value.focus.pocket = pocket.slice(0, LIMITS.pocket).map(entry => {
        const residue = structure.residues[entry.residue];
        const withheld = conformer.letter === null && (focusDisordered || S.hasAltloc(structure, residue));
        // Distances are reported to 0.001 Å throughout, as measurements are: the
        // same atom pair must not carry two different numbers in one result.
        return withheld ? {residue: S.residueLabel(residue), closest_angstrom: null, withheld: 'alternate locations and no conformer chosen'} : {residue: S.residueLabel(residue), closest_angstrom: round(entry.distance, 3)};
      });
      if (pocket.length > LIMITS.pocket) value.focus.pocket_not_listed = pocket.length - LIMITS.pocket;
    } else {
      // Nothing to centre on is said, so the whole model in view is not read as a choice of site.
      notes.push(ligands.length ? 'No residue was asked for and the file holds no ligand other than ions, so the view shows the whole model, not a site.'
        : 'No residue was asked for and the file holds no ligand, so the view shows the whole model, not a site.');
    }

    if (binding) {
      const site = {binding_status: 'rule-derived from the pinned coordinates; not reviewed by a person (review_status ' + binding.review_status + ')'};
      const complete = substrate && cofactor && binding.substrate_atoms && binding.cofactor_atoms && binding.substrate_atoms.electrophile && binding.substrate_atoms.carbonyl_O && binding.cofactor_atoms.hydride_donor_C4;
      if (complete) {
        const label = (residue, atom) => `${S.residueLabel(residue)}/${atom}`;
        const donorLabel = label(cofactor, binding.cofactor_atoms.hydride_donor_C4), carbonLabel = label(substrate, binding.substrate_atoms.electrophile), oxygenLabel = label(substrate, binding.substrate_atoms.carbonyl_O);
        const d = measureAtoms(structure, [donorLabel, carbonLabel], conformer.letter);
        const a = measureAtoms(structure, [donorLabel, carbonLabel, oxygenLabel], conformer.letter);
        if (d.refusal || a.refusal) site.not_measured = d.refusal || a.refusal;
        else {
          Object.assign(site, {hydride_donor: d.atoms[0], carbonyl_carbon: d.atoms[1], carbonyl_oxygen: a.atoms[2],
            donor_to_carbonyl_carbon_angstrom: d.distance_angstrom, approach_angle_degrees: a.angle_degrees,
            distance_meaning: 'heavy-atom C4N to carbonyl-carbon separation, not the path of the hydride',
            angle_meaning: `donor-C=O angle; the small-molecule expectation is ${BURGI_DUNITZ_LITERATURE}, an expectation and not a cutoff`});
          view.measurements.push(d.indices, a.indices);
          // The view centres on the reaction centre only when that is what it
          // focuses on; a focus asked for elsewhere is centred on itself.
          if (focus === substrate || focus === cofactor) view.centerAtoms = d.indices;
        }
        view.roles = {substrate: substrate.index, cofactor: cofactor.index};
        if (!view.focus.includes(cofactor.index) && focus === substrate) view.focus.push(cofactor.index);
      } else {
        site.not_measured = (binding.failures && binding.failures.length ? binding.failures.join('; ') : 'the committed binding names no complete reaction site');
        if (cofactor) view.roles.cofactor = cofactor.index;
      }
      if (binding.conformers && binding.conformers.length > 1) site.other_conformers = binding.conformers.filter(letter => letter !== conformer.letter);
      value.reaction_site = site;
      if (pinned.selection_notes) value.workbook_selection_notes = pinned.selection_notes;
    } else if (pinned && pinned.binding && !audited) {
      value.reaction_site = {not_measured: 'E-Agent\'s reaction site for this entry was derived from the pinned file, and this file differs from it, so the site is not applied here.'};
    }

    const requested = own(args, 'measure') && String(args.measure).trim() ? splitMeasures(args.measure) : [];
    if (requested.length > LIMITS.measurements) notes.push(`Only the first ${LIMITS.measurements} measurements were made.`);
    if (requested.length) {
      value.measurements = requested.slice(0, LIMITS.measurements).map(labels => {
        const result = measureAtoms(structure, labels, conformer.letter);
        if (result.indices) view.measurements.push(result.indices);
        const {indices, ...out} = result;
        return out;
      });
    }
    notes.push(...structure.parseNotes.slice(0, LIMITS.notes).map(note => clip(note, 320)));
    if (structure.modelsPresent.length > 1) notes.push(`The file holds ${structure.modelsPresent.length} models; model ${structure.model} is shown and measured.`);
    if (notes.length) value.notes = notes;
    return {value: fitResult(value), view};
  }

  // ---- routing a question without a model ----------------------------------------------------
  // Like the other routers, a keyword match: it runs the view only when the
  // message asks to see a structure and names its PDB ID, and passes on only
  // labels the user wrote. An ID that is all digits is read as a number unless
  // it is an audited entry.
  const SEE = /\b(?:3-?d|three[- ]dimensional|visuali[sz]\w*|viewer|render\w*)\b|\b(?:show|view|display|see|look\s+at|picture|draw|open)\b[^.?!\n]{0,80}\b(?:structures?|pocket|active[- ]sites?|binding[- ]sites?|reaction[- ]sites?|fold|cofactor|ligand|substrate)\b/i;
  // "What does 6ZZO look like" asks to see it, and so does "draw 6ZZO", but
  // only where an entry is named: on its own, each is about something else.
  const SEE_NAMED = /\blooks?\s+like\b|\bwhat\s+(?:it|this|that)\s+looks\b|\b(?:draw|picture|visuali[sz]e|open|show|display|view|render)\b|\b(?:active|binding|reaction|catalytic)[-\s]?sites?\b|\bpocket\b/i;
  const ID_TOKEN = /(?<![A-Za-z0-9_/.:-])([0-9][A-Za-z0-9]{3})(?![A-Za-z0-9_/])/g;
  const ATOM_TOKEN = /(?<![A-Za-z0-9_/])([A-Za-z0-9]{1,4}\/[A-Za-z]{1,3}[0-9][A-Za-z0-9]{0,9}\/[A-Za-z0-9']{1,6}(?:\.[A-Za-z0-9])?)(?![A-Za-z0-9_/])/g;
  const RESIDUE_TOKEN = /(?<![A-Za-z0-9_/])([A-Za-z0-9]{1,4}\/[A-Za-z]{1,3}[0-9][A-Za-z0-9]{0,9}|[A-Za-z]{1,4}:-?\d{1,5}[A-Za-z]?)(?![A-Za-z0-9_/:])/;
  const CONFORMER_TOKEN = /\b(?:conformer|alt(?:ernate)?(?:\s+location)?|altloc)\s+([A-Za-z0-9])\b/i;
  const MAX_PLANNED_VIEWS = 2;

  function planStructures(text, pins) {
    const calls = [], notes = [];
    if (typeof text !== 'string' || !text.trim()) return {calls, notes};
    const audited = new Set(Object.keys(pins || {}));
    const ids = [...new Set([...text.matchAll(ID_TOKEN)].map(match => match[1].toUpperCase()))]
      .filter(id => audited.has(id) || /[A-Z]/.test(id));
    if (!SEE.test(text) && !(ids.length && SEE_NAMED.test(text))) {
      // A question about what this can do is told that the view is here too.
      if (Reference() && typeof Reference().asksWhatItCanDo === 'function' && Reference().asksWhatItCanDo(text)) {
        notes.push(`It can also show a PDB entry as an interactive 3D structure, drawn and measured in this browser: “show ${[...audited][0] || '6ZZO'} in 3D”, `
          + '“show the pocket around B/AAE302 in 6ZZO”, or “show 6ZZP in 3D, conformer B”.');
      }
      return {calls, notes};
    }
    if (!ids.length) {
      notes.push('To see a structure in 3D, name its four-character PDB ID, for example “show 6ZZO in 3D”.');
      return {calls, notes};
    }
    const args = {};
    if (ids.length === 1) {
      const residue = RESIDUE_TOKEN.exec(text.replace(ATOM_TOKEN, ' '));
      if (residue) args.focus = residue[1];
      const clauses = text.split(/;|\band\b|\bthen\b|\n/i).map(clause => [...clause.matchAll(ATOM_TOKEN)].map(match => match[1]))
        .filter(labels => labels.length >= 2 && labels.length <= 4);
      if (clauses.length) args.measure = clauses.slice(0, LIMITS.measurements).map(labels => labels.join('-')).join('; ');
      const conformer = CONFORMER_TOKEN.exec(text);
      if (conformer) args.conformer = conformer[1].toUpperCase();
    }
    for (const id of ids.slice(0, MAX_PLANNED_VIEWS)) {
      const extra = [args.focus ? `focus ${args.focus}` : '', args.measure ? 'the measurements written in it' : '', args.conformer ? `conformer ${args.conformer}` : ''].filter(Boolean);
      calls.push({interface: TOOL, arguments: Object.assign({pdb_id: id}, ids.length === 1 ? args : {}),
        rationale: `The message asks to see ${id} in 3D${extra.length ? ', with ' + extra.join(', ') : ''}.`});
    }
    if (ids.length > MAX_PLANNED_VIEWS) notes.push(`Only the first ${MAX_PLANNED_VIEWS} structures named were opened.`);
    return {calls, notes};
  }

  // ---- the tool ----------------------------------------------------------------------------
  function compose({tools, loader}) {
    if (!tools || typeof tools.execute !== 'function' || typeof tools.registerComputed !== 'function' || typeof tools.toolNames !== 'function') {
      throw new Error('The reference tools cannot register computed results; reload the page.');
    }
    if (!loader || typeof loader.load !== 'function') throw new Error('The structure loader is missing; reload the page.');
    if (tools.toolNames().includes(TOOL)) throw new Error(`${TOOL} would shadow an existing tool.`);
    const digest = async text => {
      const subtle = scope.crypto && scope.crypto.subtle;
      if (!subtle) throw new Refusal('This browser cannot compute SHA-256 here (it needs a secure context).', 'no_crypto');
      return hex(await subtle.digest('SHA-256', new TextEncoder().encode(text)));
    };

    async function view(call) {
      const started = Date.now();
      const args = call.arguments === undefined ? {} : call.arguments;
      const result = {tool: TOOL, arguments: {}, rationale: typeof call.rationale === 'string' ? call.rationale : '', ok: false, value: null,
        refusal: '', truncated: false, elapsed_ms: 0, executor: 'browser-js'};
      try {
        if (!plainObject(args)) throw new Refusal('Tool arguments must be an object.');
        if (Object.keys(args).some(key => !own(SCHEMA.parameters, key))) throw new Refusal('The tool received an unsupported argument.');
        if (Object.values(args).some(value => typeof value !== 'string')) throw new Refusal('Tool arguments must be strings.');
        if (Object.values(args).some(value => value.length > 512)) throw new Refusal('Tool argument exceeds the character limit.');
        result.arguments = clone(args);
        if (!own(args, 'pdb_id')) throw new Refusal(`${TOOL} requires pdb_id.`);
        const record = await loader.load(args.pdb_id, {signal: call.signal || null});
        const {value, view: shown} = summarize(record, args);
        const sha = await digest(canonical(value));
        const row = `structure-${record.id}-${sha.slice(0, 16)}`;
        tools.registerComputed(ARTIFACT, row, rowFor(value, sha));
        loader.remember(row, Object.assign({key: record.key}, shown));
        result.value = Object.assign(value, {cite: {artifact: ARTIFACT, method: 'read', row, sha256: sha}});
        result.ok = true;
      } catch (error) {
        result.ok = false;
        result.value = null;
        result.refusal = error instanceof Error ? error.message : 'The structure view refused the request.';
        if (error && error.kind) result.refusal_kind = error.kind;
      }
      result.elapsed_ms = Date.now() - started;
      return result;
    }

    async function execute(call) {
      const name = call && typeof call.interface === 'string' ? call.interface : '';
      if (name === TOOL) return view(call);
      return tools.execute(call);
    }

    // The other routers' "could not match" note is dropped once this one has
    // found something, as the compute router does.
    function plan(text) {
      const base = typeof tools.plan === 'function' ? tools.plan(text) : {calls: [], notes: []};
      const found = planStructures(text, loader.pins);
      if (!found.calls.length) return {calls: base.calls, notes: [...base.notes, ...(base.calls.length ? [] : found.notes)]};
      return {calls: [...base.calls, ...found.calls], notes: [...(base.calls.length ? base.notes : []), ...found.notes]};
    }

    return Object.assign({}, tools, {
      systemPrompt: tools.systemPrompt + '\n' + ADDENDUM,
      names: [...(tools.names || tools.toolNames()), TOOL],
      toolNames: () => [...tools.toolNames(), TOOL],
      schemas: () => [...tools.schemas(), clone(SCHEMA)],
      execute,
      plan,
      structureLoader: loader,
    });
  }

  const api = {ARTIFACT, TOOL, HOST, SCHEMA, ADDENDUM, LIMITS, RESULT_BUDGET, MAX_BYTES, CACHE_ATOMS, Refusal, compose, createLoader, summarize, fitResult, planStructures, normalizeId, splitMeasures, splitLabels, canonical, rowFor, sha256};
  scope.EAgentStructureTools = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : window);
