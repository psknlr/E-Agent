/* Framework tools: the public enzymology resources, offered to the model as tools.
 *
 * E-Agent's stored reference set is small and audited. Designing an enzyme
 * needs more than that: a scaffold to start from, the family it belongs to,
 * a structure or a model of it, the reaction written down exactly, and some
 * idea of which positions tolerate change. Those live in resources that are
 * already the field's frameworks — UniProtKB, InterPro, the PDB through
 * PDBe's SIFTS mapping, AlphaFold DB, Rhea — and every one of them answers a
 * browser directly. This module offers each as a tool the model may choose,
 * and composes them with the tools already registered, so one question can
 * walk the whole path: find a scaffold, read it, see its domains, find or
 * predict its structure, show it in 3D, and measure what is conserved.
 *
 * The one rule that governs all of it is the rule the connector registry
 * exists to enforce: a record says exactly what its resource says, and no
 * more. So every result carries a claim_kind, and the model is told what each
 * kind licenses:
 *
 *   experimental_record  somebody determined this by experiment.
 *   curated_annotation   a curator recorded this about this protein; the
 *                        evidence code says whether an experiment backs it.
 *   reaction_annotation  this defines a chemical transformation. It says
 *                        nothing whatever about any particular protein.
 *   predicted_model      a model predicted this. Nobody measured it.
 *   computed_here        this browser computed it from the inputs named.
 *
 * What this module will not do:
 *
 * - It does not score or rank a design. There is no weighted total anywhere:
 *   the evidence is returned, and the reasoning is the model's, in the open,
 *   where the reader can disagree with it.
 * - It does not fill a gap. A resource that is unreachable, that has no entry,
 *   or that answers with something this code does not recognise produces a
 *   refusal naming the resource — never a plausible record.
 * - It does not promote a prediction. An AlphaFold model is labelled a model
 *   in the result, in the citation and on the chart, at every confidence.
 * - It downloads nothing while downloads are turned off, and nothing from a
 *   host outside its own list.
 */
(function (scope) {
  'use strict';

  const ARTIFACT = 'framework_record';
  const HOST = Object.freeze({
    uniprot: 'rest.uniprot.org',
    ebi: 'www.ebi.ac.uk',
    alphafold: 'alphafold.ebi.ac.uk',
    rhea: 'www.rhea-db.org',
  });
  const HOSTS = Object.freeze(Object.values(HOST));
  // A request is abandoned when nothing arrives for this long, not after a
  // fixed time: the EBI is slow under load and a slow answer is not a failure.
  const TIMEOUT_MS = 45000;
  // One JSON answer. A UniProt entry with every feature is tens of kilobytes;
  // a search page of 25 is a few hundred. An AlphaFold coordinate file is far
  // larger, so it has its own ceiling.
  const MAX_BYTES = 8 * 1024 * 1024;
  const MAX_MODEL_BYTES = 96 * 1024 * 1024;
  // The agent loop passes on at most 8000 bytes and cuts a longer result off
  // mid-text, citation and all. A record is fitted under this before its cite
  // (about 150 bytes) is added.
  const RESULT_BUDGET = 7400;
  const LIMITS = Object.freeze({
    features: 40, candidates: 25, domains: 30, structures: 20, reactions: 12,
    cross_references: 24, catalytic_activities: 8, cofactors: 8, spans: 12,
    positions: 24, profile: 60, homologs: 8, sequence: 20000,
  });

  const CLAIM = Object.freeze({
    experimental_record: 'An experiment determined this. It does not say the protein works in your conditions.',
    curated_annotation: 'A curator recorded this about this protein. Read its evidence code: an ECO:0000269 is experimental, an ECO:0000250 or ECO:0000256 is inferred and nobody measured it here.',
    reaction_annotation: 'This defines a chemical transformation. It says nothing about any protein, and naming it is not evidence that any enzyme catalyses it.',
    predicted_model: 'A model predicted this. Nobody measured it. A high confidence score is still a prediction.',
    computed_here: 'This browser computed it from the inputs named, which are listed so the arithmetic can be repeated.',
  });
  const CLAIM_KINDS = Object.freeze(Object.keys(CLAIM));

  // UniProt's own accession grammar, so a typo is refused here rather than
  // fetched as a 404 we would have to interpret.
  const ACCESSION = /^(?:[OPQ][0-9][A-Z0-9]{3}[0-9]|[A-NR-Z][0-9](?:[A-Z][A-Z0-9]{2}[0-9]){1,2})$/;
  const EC = /^[0-9]+\.(?:[0-9]+|-)\.(?:[0-9]+|-)\.(?:[0-9]+|-)$/;
  const PDB_ID = /^[0-9][A-Za-z0-9]{3}$/;
  const RHEA_ID = /^(?:RHEA:)?[0-9]{3,6}$/i;
  // A free-text query is passed to a resource's own search, so it is held to a
  // character set that cannot change the shape of the URL or the query.
  const QUERY = /^[A-Za-z0-9 ():."'*+/,_\-\u00C0-\u024F]{2,200}$/;
  const RESIDUE_LIST = /^[0-9]{1,6}(?:\s*,\s*[0-9]{1,6})*$/;
  const AA = /^[ACDEFGHIKLMNPQRSTVWYBXZUO]+$/;

  // AlphaFold's published confidence bands. They are the model's own scale and
  // are named, never implied by a colour alone.
  const PLDDT_BANDS = Object.freeze([
    {name: 'very high', min: 90, meaning: 'the backbone is expected to be accurate'},
    {name: 'confident', min: 70, meaning: 'the backbone is probably about right'},
    {name: 'low', min: 50, meaning: 'treat the position with caution'},
    {name: 'very low', min: 0, meaning: 'often disordered; do not design into it on this evidence'},
  ]);
  const PLDDT_DESIGN_FLOOR = 70;

  const SCHEMAS = Object.freeze([
    Object.freeze({
      name: 'uniprot_search',
      description: 'Find candidate enzyme scaffolds in UniProtKB. Search by EC number, activity, family and organism or taxon — for example ec:1.1.1.184 AND reviewed:true, or "carbonyl reductase" AND taxonomy_name:"gut metagenome". '
        + 'Returns the accessions, names, organisms, lengths and EC numbers of the matches, with whether each is reviewed (Swiss-Prot) and what evidence there is that the protein exists. Use it first when the user has a reaction or an organism but no accession.',
      parameters: {
        query: 'UniProtKB query. Fields: ec:, taxonomy_name:, organism_name:, family:, keyword:, reviewed:true, length:[200 TO 400]. Words may be joined with AND, OR, NOT.',
        size: 'Optional number of matches to return, 1 to 25 (default 10).',
        reviewed_only: 'Optional "true" to return only reviewed Swiss-Prot entries (default false; the query may say so instead).',
      },
      runs: 'in this browser (JavaScript); one request to rest.uniprot.org',
    }),
    Object.freeze({
      name: 'uniprot_entry',
      description: 'Read one UniProtKB entry: its sequence, length, organism, EC numbers, catalytic activities with their Rhea reactions, cofactors, and the active, binding and other sites a curator recorded, each with the evidence code behind it. '
        + 'Also lists the PDB entries and InterPro families cross-referenced from it. This is the scaffold\'s own record; call it before proposing any substitution in it.',
      parameters: {
        accession: 'UniProtKB accession, e.g. P16152.',
        include_sequence: 'Optional "true" to include the full one-letter sequence in the result (default false: the length and composition come back either way).',
      },
      runs: 'in this browser (JavaScript); one request to rest.uniprot.org',
    }),
    Object.freeze({
      name: 'interpro_domains',
      description: 'The domain and family architecture of a protein, from InterPro: which Pfam, CDD, PANTHER, SUPERFAMILY and other signatures match it and over which residues. '
        + 'Use it to see what a scaffold is built from, where a catalytic domain starts and ends, and which stretches are linkers nobody has assigned.',
      parameters: {
        accession: 'UniProtKB accession, e.g. P16152.',
        types: 'Optional comma-separated entry types to keep: family, domain, homologous_superfamily, repeat, site, conserved_site, binding_site, active_site, ptm (default: all).',
      },
      runs: 'in this browser (JavaScript); one request to www.ebi.ac.uk',
    }),
    Object.freeze({
      name: 'pdbe_structures',
      description: 'The experimentally determined PDB structures of a protein, from PDBe\'s SIFTS mapping: entry id, chain, method, resolution, and the residues of the UniProt sequence each one covers. '
        + 'Use it to find out whether a scaffold has a real structure before falling back on a prediction; pass a pdb_id it returns to structure_view to show that structure in this chat.',
      parameters: {
        accession: 'UniProtKB accession, e.g. P16152.',
      },
      runs: 'in this browser (JavaScript); one request to www.ebi.ac.uk',
    }),
    Object.freeze({
      name: 'alphafold_model',
      description: 'The AlphaFold DB predicted model for a protein, with its per-residue confidence (pLDDT) read from the model file. Returns the mean confidence, how much of the chain falls in each published band, and every stretch below the confident band. '
        + 'A prediction, never a measurement: use it to say which regions are reliable enough to design into, and say in your answer that it is a model.',
      parameters: {
        accession: 'UniProtKB accession, e.g. P16152.',
        positions: 'Optional comma-separated residue numbers to report the confidence of, e.g. "148,193,194".',
      },
      runs: 'in this browser (JavaScript); two requests to alphafold.ebi.ac.uk',
    }),
    Object.freeze({
      name: 'rhea_reaction',
      description: 'The reaction itself, from Rhea: the balanced equation, its participants as ChEBI identifiers, its direction and the EC numbers it is linked to. Search by EC number, Rhea id or the name of a compound. '
        + 'A Rhea reaction defines a transformation and says nothing about any protein: use it to state the chemistry exactly, never as evidence that a particular enzyme performs it.',
      parameters: {
        query: 'EC number (1.1.1.184), Rhea id (RHEA:19257), or a compound or reaction name.',
        size: 'Optional number of reactions to return, 1 to 12 (default 5).',
      },
      runs: 'in this browser (JavaScript); one request to www.rhea-db.org',
    }),
    Object.freeze({
      name: 'conservation_profile',
      description: 'How conserved each position of a scaffold is across homologs you name. Fetches each sequence from UniProtKB, aligns every homolog to the first accession with the project\'s own aligner running on this device, and reports, per position of that reference, the residue, the fraction of homologs carrying it and which residues replace it. '
        + 'Use it to separate the positions that never change from the ones that vary. It needs the compute engine, and it describes only the homologs you gave it.',
      parameters: {
        accessions: 'Two to eight UniProtKB accessions separated by commas. The first is the reference whose numbering is reported.',
        positions: 'Optional comma-separated reference positions to report in full, e.g. "148,193,194". Default: the most and least conserved positions.',
      },
      runs: 'in this browser (JavaScript and the compute engine); one request per accession to rest.uniprot.org',
    }),
  ]);
  const TOOLS = Object.freeze(SCHEMAS.map(schema => schema.name));

  const ADDENDUM = [
    '',
    'FRAMEWORK TOOLS (public enzymology resources)',
    `These tools read public resources live: ${TOOLS.join(', ')}. They cover what the stored reference set does not:`,
    'finding a scaffold, reading its record, its domains, its structures, a predicted model of it, the reaction itself, and conservation.',
    'Choose among them. A design question is usually several in order: uniprot_search to find scaffolds, uniprot_entry to read one,',
    'interpro_domains for its architecture, pdbe_structures for a real structure (then structure_view to show it) or alphafold_model',
    'when there is none, rhea_reaction to state the chemistry, conservation_profile to see which positions move.',
    '- The stored reference tools (reference_summary, the list_* tools, kinetic_record, structure_entry, audit_verdict, activity_endpoint,',
    '  activity_summary, activity_independence_groups, source_verification) read one set: ketoreductase (KRED) structures and kinetics.',
    '  They hold nothing about any other enzyme class. For a glycosyltransferase, a P450, a lipase or any other family, begin with',
    '  uniprot_search rather than spending calls on them.',
    '- Quote a number from one of these only with a citation straight after it:',
    `  [cite artifact=${ARTIFACT} sha256=<digest> row=<row> field=<field path> method=read]`,
    '  using the digest and row in that result\'s own "cite", and for field the path of the number in the result',
    '  (entry.length, confidence.mean_plddt, structures.0.resolution_angstrom, profile.0.identity_percent).',
    '  Copy the path from the result as it is, with nothing in front of it, and write a list item by its number, never in brackets.',
    '- Every result carries claim_kind. It limits what the record licenses you to say:',
    `  experimental_record — ${CLAIM.experimental_record}`,
    `  curated_annotation — ${CLAIM.curated_annotation}`,
    `  reaction_annotation — ${CLAIM.reaction_annotation}`,
    `  predicted_model — ${CLAIM.predicted_model}`,
    `  computed_here — ${CLAIM.computed_here}`,
    '- Never promote a kind. A Rhea reaction is not evidence about a protein. An AlphaFold model is not a structure anyone solved,',
    '  at any pLDDT. An annotation inferred from similarity is not a measurement. Say which it is whenever you use it.',
    '- These tools return evidence, not a verdict. There is no score and no ranking: weigh the evidence in your answer, in the open,',
    '  and say what would decide between the options you could not separate.',
    '- A refusal is a result. If a resource is unreachable or holds no such entry, say so and name the resource. Never supply a record',
    '  from memory in its place, and never describe a field a result does not contain. A list with a *_not_listed count beside it was',
    '  shortened: never say the resource holds only what is listed.',
    '- Propose a substitution only against a position you have read. Give its residue and number from the entry or the profile, say what',
    '  the evidence for the position is, and say what would test the proposal.',
  ].join('\n');

  const own = (object, key) => Object.prototype.hasOwnProperty.call(object, key);
  const plainObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
  const clone = value => JSON.parse(JSON.stringify(value));
  const finite = value => typeof value === 'number' && Number.isFinite(value);
  const round = (value, places) => (finite(value) ? Number(value.toFixed(places)) : null);
  const sizeOf = value => new TextEncoder().encode(JSON.stringify(value)).length;
  const clip = (text, limit) => (text === null || text === undefined || text === '' ? null
    : String(text).length > limit ? String(text).slice(0, limit - 1) + '\u2026' : String(text));
  const canonical = value => {
    if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
    if (plainObject(value)) return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}';
    return JSON.stringify(value);
  };
  const hex = buffer => [...new Uint8Array(buffer)].map(byte => byte.toString(16).padStart(2, '0')).join('');

  async function sha256(text) {
    const subtle = scope.crypto && scope.crypto.subtle;
    if (!subtle) throw new Refusal('This browser cannot hash a result, so it cannot be cited.', 'no_crypto');
    return hex(await subtle.digest('SHA-256', new TextEncoder().encode(text)));
  }

  // What a citation to this result can point at is described by the one function
  // the guard itself reads (reference-tools.js describe): every leaf by its dotted
  // path, the numbers as values, the parts a citation may name whole, and the text
  // a number may be quoted from. "cite" is provenance.
  function rowFor(value, digest) {
    const reference = scope.EAgentBrowserTools || (typeof require === 'function' ? require('./reference-tools.js') : null);
    if (!reference || typeof reference.describe !== 'function') throw new Error('The reference tools are not loaded, so this result cannot be made citable.');
    return reference.describe(value, digest);
  }

  class Refusal extends Error {
    constructor(message, kind = 'refused') { super(message); this.name = 'Refusal'; this.kind = kind; }
  }

  // The longest list anywhere in a record, so fitting shortens what is
  // actually large rather than a list chosen in advance.
  function longestList(value) {
    let best = null;
    (function walk(node) {
      if (plainObject(node)) {
        for (const [key, item] of Object.entries(node)) {
          if (Array.isArray(item) && (!best || item.length > best.list.length)) best = {holder: node, key, list: item};
          walk(item);
        }
      } else if (Array.isArray(node)) node.forEach(walk);
    })(value);
    return best;
  }

  function fit(value, budget = RESULT_BUDGET) {
    const cut = new Set();
    for (let guard = 0; guard < 256 && sizeOf(value) > budget; guard += 1) {
      const found = longestList(value);
      if (!found || !found.list.length) break;
      const keep = Math.floor(found.list.length / 2);
      found.holder[`${found.key}_not_listed`] = (found.holder[`${found.key}_not_listed`] || 0) + found.list.length - keep;
      found.holder[found.key] = found.list.slice(0, keep);
      cut.add(found.key);
    }
    if (cut.size) value.shortened = `To fit the agent loop, fewer ${[...cut].join(', ')} are listed than were found; each *_not_listed field counts those left out.`;
    if (sizeOf(value) > budget) throw new Refusal('This record is too large to pass on even with its lists shortened; ask for fewer items.', 'too_large');
    return value;
  }

  // ---- argument checking -------------------------------------------------

  function accessionOf(args, key = 'accession') {
    const text = String(args[key] === undefined ? '' : args[key]).trim().toUpperCase();
    if (!text) throw new Refusal(`This tool requires ${key}.`, 'bad_argument');
    const bare = text.includes('-') ? text.split('-', 1)[0] : text;
    if (!ACCESSION.test(bare)) throw new Refusal(`"${clip(text, 40)}" is not a UniProtKB accession (P16152 is one). Use uniprot_search to find one.`, 'bad_argument');
    return bare;
  }
  function flag(args, key) {
    if (!own(args, key)) return false;
    const text = String(args[key]).trim().toLowerCase();
    if (['true', 'yes', '1'].includes(text)) return true;
    if (['', 'false', 'no', '0'].includes(text)) return false;
    throw new Refusal(`${key} is true or false.`, 'bad_argument');
  }
  function count(args, key, fallback, low, high) {
    if (!own(args, key) || String(args[key]).trim() === '') return fallback;
    const value = Number(String(args[key]).trim());
    if (!Number.isInteger(value) || value < low || value > high) throw new Refusal(`${key} is a whole number from ${low} to ${high}.`, 'bad_argument');
    return value;
  }
  function positionsOf(args, key = 'positions') {
    if (!own(args, key) || String(args[key]).trim() === '') return [];
    const text = String(args[key]).trim();
    if (!RESIDUE_LIST.test(text)) throw new Refusal(`${key} is residue numbers separated by commas, e.g. "148,193".`, 'bad_argument');
    const seen = [];
    for (const piece of text.split(',')) {
      const value = Number(piece.trim());
      if (value >= 1 && !seen.includes(value)) seen.push(value);
    }
    if (seen.length > LIMITS.positions) throw new Refusal(`At most ${LIMITS.positions} positions at a time.`, 'bad_argument');
    return seen;
  }

  // ---- reading a resource ------------------------------------------------

  function createClient({fetch: fetchImpl = null, allowDownloads = () => true, timeoutMs = TIMEOUT_MS,
    maxBytes = MAX_BYTES, maxModelBytes = MAX_MODEL_BYTES, now = () => new Date()} = {}) {
    const doFetch = fetchImpl || (scope.fetch ? scope.fetch.bind(scope) : null);
    const cache = new Map();

    async function read(host, path, {signal, accept = 'application/json', limit = maxBytes, resource = host} = {}) {
      if (!HOSTS.includes(host)) throw new Refusal(`${host} is not a host this page reads from.`, 'no_network');
      if (!doFetch) throw new Refusal('This page cannot make network requests here.', 'no_network');
      if (!allowDownloads()) {
        throw new Refusal(`Downloads are turned off in this tab, so ${resource} was not asked. Turn them on to read it.`, 'downloads_off');
      }
      const url = `https://${host}${path}`;
      if (cache.has(url)) return cache.get(url);
      const controller = typeof AbortController === 'function' ? new AbortController() : null;
      const abort = () => controller && controller.abort();
      let timedOut = false, timer = null;
      // The clock starts again whenever a piece arrives, so a slow answer is
      // not a stalled one; only silence ends the read.
      const wait = () => { clearTimeout(timer); timer = setTimeout(() => { timedOut = true; abort(); }, timeoutMs); };
      const seconds = Math.round(timeoutMs / 1000);
      if (signal) signal.addEventListener('abort', abort, {once: true});
      wait();
      let response;
      try {
        response = await doFetch(url, {method: 'GET', mode: 'cors', credentials: 'omit', referrerPolicy: 'no-referrer',
          cache: 'default', redirect: 'follow', headers: {Accept: accept}, signal: controller ? controller.signal : undefined});
      } catch (error) {
        clearTimeout(timer);
        if (signal) signal.removeEventListener('abort', abort);
        if (signal && signal.aborted) throw new Refusal('The request was cancelled.', 'cancelled');
        if (timedOut) throw new Refusal(`${resource} sent nothing for ${seconds} s, so the request was abandoned.`, 'timeout');
        throw new Refusal(`${resource} could not be reached (${error && error.message ? error.message : 'network error'}).`, 'unreachable');
      }
      if (response.status === 404) {
        clearTimeout(timer);
        if (signal) signal.removeEventListener('abort', abort);
        throw new Refusal(`${resource} holds no such entry.`, 'not_found');
      }
      if (!response.ok) {
        clearTimeout(timer);
        if (signal) signal.removeEventListener('abort', abort);
        throw new Refusal(`${resource} answered HTTP ${response.status}.`, 'http_error');
      }
      let text = '';
      try {
        if (response.body && typeof response.body.getReader === 'function') {
          const reader = response.body.getReader(), decoder = new TextDecoder();
          let bytes = 0;
          for (;;) {
            const {done, value} = await reader.read();
            if (done) break;
            wait();
            bytes += value.byteLength;
            if (bytes > limit) { try { await reader.cancel(); } catch (_) { /* already gone */ } throw new Refusal(`${resource} sent more than ${Math.round(limit / 1048576)} MB; it was not read.`, 'too_large'); }
            text += decoder.decode(value, {stream: true});
          }
          text += decoder.decode();
        } else {
          text = await response.text();
          if (new TextEncoder().encode(text).length > limit) throw new Refusal(`${resource} sent more than ${Math.round(limit / 1048576)} MB; it was not read.`, 'too_large');
        }
      } catch (error) {
        if (error instanceof Refusal) throw error;
        if (signal && signal.aborted) throw new Refusal('The request was cancelled.', 'cancelled');
        if (timedOut) throw new Refusal(`${resource} stopped sending for ${seconds} s, so the request was abandoned.`, 'timeout');
        throw new Refusal(`${resource} stopped sending (${error && error.message ? error.message : 'network error'}).`, 'unreachable');
      } finally {
        clearTimeout(timer);
        if (signal) signal.removeEventListener('abort', abort);
      }
      cache.set(url, text);
      return text;
    }

    async function json(host, path, options = {}) {
      const text = await read(host, path, options);
      try { return JSON.parse(text); } catch (_) {
        throw new Refusal(`${options.resource || host} answered with something that is not JSON.`, 'unreadable');
      }
    }

    return {
      read, json, hosts: HOSTS,
      modelBytes: maxModelBytes,
      retrievedAt: () => now().toISOString(),
      cached: () => cache.size,
      forget: () => cache.clear(),
    };
  }

  // ---- UniProtKB ---------------------------------------------------------

  const ENTRY_FIELDS = ['accession', 'id', 'protein_name', 'organism_name', 'organism_id', 'ec', 'length', 'sequence',
    'ft_act_site', 'ft_binding', 'ft_site', 'cc_cofactor', 'cc_catalytic_activity', 'xref_pdb', 'xref_interpro',
    'protein_existence', 'reviewed', 'cc_subunit', 'ft_domain'].join(',');
  const SEARCH_FIELDS = ['accession', 'id', 'protein_name', 'organism_name', 'organism_id', 'length', 'ec', 'reviewed', 'protein_existence'].join(',');

  const evidenceOf = node => {
    const codes = (node && Array.isArray(node.evidences) ? node.evidences : []).map(e => e && e.evidenceCode).filter(Boolean);
    return [...new Set(codes)].slice(0, 4);
  };
  const experimental = codes => codes.some(code => code === 'ECO:0000269' || code === 'ECO:0007744' || code === 'ECO:0000305');
  const nameOf = description => {
    if (!plainObject(description)) return null;
    const recommended = description.recommendedName && description.recommendedName.fullName;
    if (recommended && recommended.value) return clip(recommended.value, 140);
    const submitted = Array.isArray(description.submissionNames) && description.submissionNames[0] && description.submissionNames[0].fullName;
    if (submitted && submitted.value) return clip(submitted.value, 140);
    const alternative = Array.isArray(description.alternativeNames) && description.alternativeNames[0] && description.alternativeNames[0].fullName;
    return alternative && alternative.value ? clip(alternative.value, 140) : null;
  };
  const ecNumbersOf = description => {
    const out = [];
    const take = holder => { for (const ec of (holder && Array.isArray(holder.ecNumbers) ? holder.ecNumbers : [])) if (ec && ec.value && !out.includes(ec.value)) out.push(ec.value); };
    if (plainObject(description)) {
      take(description.recommendedName);
      for (const alternative of (Array.isArray(description.alternativeNames) ? description.alternativeNames : [])) take(alternative);
      for (const submitted of (Array.isArray(description.submissionNames) ? description.submissionNames : [])) take(submitted);
    }
    return out.slice(0, 8);
  };
  const composition = sequence => {
    const counts = Object.create(null);
    for (const residue of sequence) counts[residue] = (counts[residue] || 0) + 1;
    return counts;
  };

  function readEntry(json, accession, {sequence: wantSequence = false, retrieved = ''} = {}) {
    if (!plainObject(json) || typeof json.primaryAccession !== 'string') {
      throw new Refusal('UniProtKB answered with a record this page does not recognise.', 'unreadable');
    }
    const sequence = plainObject(json.sequence) && typeof json.sequence.value === 'string' ? json.sequence.value : '';
    const length = plainObject(json.sequence) && finite(json.sequence.length) ? json.sequence.length : (sequence ? sequence.length : null);
    const organism = plainObject(json.organism) ? json.organism : {};
    const reviewed = typeof json.entryType === 'string' && /reviewed/i.test(json.entryType) && !/unreviewed/i.test(json.entryType);

    const sites = [];
    for (const feature of (Array.isArray(json.features) ? json.features : [])) {
      if (!plainObject(feature) || !plainObject(feature.location)) continue;
      const type = String(feature.type || '');
      if (!/^(Active site|Binding site|Site|Domain)$/i.test(type)) continue;
      const start = feature.location.start && finite(feature.location.start.value) ? feature.location.start.value : null;
      const end = feature.location.end && finite(feature.location.end.value) ? feature.location.end.value : null;
      if (start === null) continue;
      const codes = evidenceOf(feature);
      const ligand = plainObject(feature.ligand) && feature.ligand.name ? clip(feature.ligand.name, 60) : null;
      const chebi = (Array.isArray(feature.featureCrossReferences) ? feature.featureCrossReferences : [])
        .filter(x => plainObject(x) && x.database === 'ChEBI').map(x => x.id).slice(0, 2);
      sites.push({
        type: type.toLowerCase(), start, end: end === null ? start : end,
        residue: start !== null && end === start && sequence ? (sequence[start - 1] || null) : null,
        description: clip(feature.description, 90), ligand, chebi: chebi.length ? chebi : undefined,
        evidence: codes, experimentally_evidenced: experimental(codes),
      });
    }
    sites.sort((a, b) => a.start - b.start);

    const activities = [], cofactors = [];
    for (const comment of (Array.isArray(json.comments) ? json.comments : [])) {
      if (!plainObject(comment)) continue;
      if (comment.commentType === 'CATALYTIC ACTIVITY' && plainObject(comment.reaction)) {
        const rhea = (Array.isArray(comment.reaction.reactionCrossReferences) ? comment.reaction.reactionCrossReferences : [])
          .filter(x => plainObject(x) && x.database === 'Rhea').map(x => x.id);
        const codes = evidenceOf(comment.reaction);
        activities.push({equation: clip(comment.reaction.name, 180), ec: comment.reaction.ecNumber || null,
          rhea: rhea.slice(0, 2), evidence: codes, experimentally_evidenced: experimental(codes)});
      } else if (comment.commentType === 'COFACTOR') {
        for (const cofactor of (Array.isArray(comment.cofactors) ? comment.cofactors : [])) {
          if (plainObject(cofactor) && cofactor.name) cofactors.push({name: clip(cofactor.name, 60), chebi: plainObject(cofactor.cofactorCrossReference) ? cofactor.cofactorCrossReference.id || null : null});
        }
      }
    }

    const pdb = [], interpro = [];
    for (const xref of (Array.isArray(json.uniProtKBCrossReferences) ? json.uniProtKBCrossReferences : [])) {
      if (!plainObject(xref)) continue;
      if (xref.database === 'PDB') {
        const properties = Object.create(null);
        for (const property of (Array.isArray(xref.properties) ? xref.properties : [])) if (plainObject(property) && property.key) properties[property.key] = property.value;
        pdb.push({pdb_id: String(xref.id || '').toUpperCase(), method: properties.Method || null,
          resolution: typeof properties.Resolution === 'string' ? properties.Resolution : null, chains: clip(properties.Chains, 40)});
      } else if (xref.database === 'InterPro') {
        interpro.push({interpro_id: xref.id, name: clip((Array.isArray(xref.properties) && xref.properties[0] && xref.properties[0].value) || '', 80)});
      }
    }

    const value = {
      claim_kind: 'curated_annotation',
      claim: CLAIM.curated_annotation,
      source: {resource: 'UniProtKB', accession, url: `https://www.uniprot.org/uniprotkb/${accession}`, retrieved_at: retrieved},
      entry: {
        accession, entry_name: typeof json.uniProtkbId === 'string' ? json.uniProtkbId : null,
        protein_name: nameOf(json.proteinDescription),
        organism: clip(organism.scientificName, 90), taxon_id: finite(organism.taxonId) ? organism.taxonId : null,
        reviewed, protein_existence: clip(json.proteinExistence, 50),
        length, ec_numbers: ecNumbersOf(json.proteinDescription),
      },
      catalytic_activities: activities.slice(0, LIMITS.catalytic_activities),
      cofactors: cofactors.slice(0, LIMITS.cofactors),
      sites: sites.slice(0, LIMITS.features),
      pdb_entries: pdb.slice(0, LIMITS.cross_references),
      interpro_entries: interpro.slice(0, LIMITS.cross_references),
      counts: {sites: sites.length, pdb_entries: pdb.length, interpro_entries: interpro.length, catalytic_activities: activities.length},
    };
    if (sites.length > LIMITS.features) value.sites_not_listed = sites.length - LIMITS.features;
    if (pdb.length > LIMITS.cross_references) value.pdb_entries_not_listed = pdb.length - LIMITS.cross_references;
    if (wantSequence && sequence) value.entry.sequence = sequence.slice(0, LIMITS.sequence);
    const visual = {kind: 'features', accession, length, sequence_known: Boolean(sequence), sites: sites.slice(0, 200)};
    return {value, visual, sequence};
  }

  function readSearch(json, query, {retrieved = ''} = {}) {
    if (!plainObject(json) || !Array.isArray(json.results)) {
      throw new Refusal('UniProtKB answered with a search result this page does not recognise.', 'unreadable');
    }
    const candidates = json.results.slice(0, LIMITS.candidates).map(entry => {
      const organism = plainObject(entry.organism) ? entry.organism : {};
      return {
        accession: typeof entry.primaryAccession === 'string' ? entry.primaryAccession : null,
        entry_name: typeof entry.uniProtkbId === 'string' ? entry.uniProtkbId : null,
        protein_name: nameOf(entry.proteinDescription),
        organism: clip(organism.scientificName, 90), taxon_id: finite(organism.taxonId) ? organism.taxonId : null,
        length: plainObject(entry.sequence) && finite(entry.sequence.length) ? entry.sequence.length : null,
        ec_numbers: ecNumbersOf(entry.proteinDescription),
        reviewed: typeof entry.entryType === 'string' && /reviewed/i.test(entry.entryType) && !/unreviewed/i.test(entry.entryType),
        protein_existence: clip(entry.proteinExistence, 50),
      };
    }).filter(row => row.accession);
    const value = {
      claim_kind: 'curated_annotation',
      claim: 'These are entries UniProtKB holds. A match means the query found the entry, nothing more: it is not evidence that any of these proteins suits your reaction, '
        + 'and an unreviewed entry may never have been looked at by a person. Read a candidate with uniprot_entry before you propose anything in it.',
      source: {resource: 'UniProtKB search', query: clip(query, 200), url: `https://www.uniprot.org/uniprotkb?query=${encodeURIComponent(query)}`, retrieved_at: retrieved},
      returned: candidates.length,
      reviewed_returned: candidates.filter(row => row.reviewed).length,
      candidates,
      note: candidates.length ? 'Ordered as UniProtKB returned them. That order is its relevance ranking, not a ranking of how well each one would work.'
        : 'No entry matched. Widen the query, or check the EC number and the organism name.',
    };
    const visual = {kind: 'candidates', query: clip(query, 120), rows: candidates.slice(0, LIMITS.candidates)};
    return {value, visual};
  }

  // ---- InterPro ----------------------------------------------------------

  const INTERPRO_TYPES = Object.freeze(['family', 'domain', 'homologous_superfamily', 'repeat', 'site', 'conserved_site', 'binding_site', 'active_site', 'ptm', 'unknown']);

  function readDomains(json, accession, {types = [], retrieved = ''} = {}) {
    if (!plainObject(json) || !Array.isArray(json.results)) {
      throw new Refusal('InterPro answered with a result this page does not recognise.', 'unreadable');
    }
    let length = null;
    const entries = [];
    for (const row of json.results) {
      if (!plainObject(row) || !plainObject(row.metadata)) continue;
      const protein = Array.isArray(row.proteins) ? row.proteins[0] : null;
      if (plainObject(protein) && finite(protein.protein_length)) length = protein.protein_length;
      const fragments = [];
      for (const location of (plainObject(protein) && Array.isArray(protein.entry_protein_locations) ? protein.entry_protein_locations : [])) {
        for (const fragment of (plainObject(location) && Array.isArray(location.fragments) ? location.fragments : [])) {
          if (plainObject(fragment) && finite(fragment.start) && finite(fragment.end)) fragments.push({start: fragment.start, end: fragment.end});
        }
      }
      if (!fragments.length) continue;
      const type = String(row.metadata.type || 'unknown').toLowerCase().replace(/[\s-]+/g, '_');
      if (types.length && !types.includes(type)) continue;
      entries.push({
        accession: clip(row.metadata.accession, 40), name: clip(row.metadata.name, 110),
        type: INTERPRO_TYPES.includes(type) ? type : 'unknown',
        database: clip(row.metadata.source_database, 30),
        integrated: row.metadata.integrated || null,
        fragments: fragments.slice(0, 8),
        residues: fragments.reduce((total, fragment) => total + (fragment.end - fragment.start + 1), 0),
      });
    }
    entries.sort((a, b) => (a.fragments[0].start - b.fragments[0].start) || (a.accession < b.accession ? -1 : 1));
    const kept = entries.slice(0, LIMITS.domains);
    const value = {
      claim_kind: 'curated_annotation',
      claim: CLAIM.curated_annotation + ' A signature match places a region in a family; it does not say the region is active in this protein.',
      source: {resource: 'InterPro', accession, url: `https://www.ebi.ac.uk/interpro/protein/UniProt/${accession}/`, retrieved_at: retrieved},
      protein_length: length,
      matched_entries: entries.length,
      entries: kept,
      covered_residues: coverage(entries, length),
    };
    if (entries.length > kept.length) value.entries_not_listed = entries.length - kept.length;
    if (!entries.length) value.note = types.length ? 'No signature of the requested types matches this protein.' : 'InterPro lists no signature for this protein.';
    const visual = {kind: 'domains', accession, length, entries: entries.slice(0, 80)};
    return {value, visual};
  }

  function coverage(entries, length) {
    if (!finite(length) || length <= 0 || !entries.length) return null;
    const covered = new Uint8Array(length + 1);
    for (const entry of entries) for (const fragment of entry.fragments) {
      for (let position = Math.max(1, fragment.start); position <= Math.min(length, fragment.end); position += 1) covered[position] = 1;
    }
    let total = 0;
    for (let position = 1; position <= length; position += 1) total += covered[position];
    return {residues: total, percent: round(total / length * 100, 1)};
  }

  // ---- PDBe SIFTS --------------------------------------------------------

  function readStructures(json, accession, {retrieved = ''} = {}) {
    if (!plainObject(json)) throw new Refusal('PDBe answered with a result this page does not recognise.', 'unreadable');
    const rows = Array.isArray(json[accession]) ? json[accession] : (Array.isArray(json[accession.toLowerCase()]) ? json[accession.toLowerCase()] : []);
    const structures = rows.filter(plainObject).map(row => ({
      pdb_id: String(row.pdb_id || '').toUpperCase(),
      chain: clip(row.chain_id, 8),
      method: clip(row.experimental_method, 40),
      resolution_angstrom: finite(row.resolution) ? round(row.resolution, 2) : null,
      covers_uniprot_residues: finite(row.unp_start) && finite(row.unp_end) ? {start: row.unp_start, end: row.unp_end} : null,
      coverage_fraction: finite(row.coverage) ? round(row.coverage, 3) : null,
    })).filter(row => PDB_ID.test(row.pdb_id));
    const kept = structures.slice(0, LIMITS.structures);
    const best = structures.filter(row => finite(row.resolution_angstrom)).sort((a, b) => a.resolution_angstrom - b.resolution_angstrom)[0] || null;
    const value = {
      claim_kind: 'experimental_record',
      claim: CLAIM.experimental_record + ' A structure is of the construct that was crystallised, which may be a fragment or a mutant.',
      source: {resource: 'PDBe SIFTS', accession, url: `https://www.ebi.ac.uk/pdbe/entry/search/index?uniprot_accession:${accession}`, retrieved_at: retrieved},
      experimental_structures: structures.length,
      structures: kept,
      highest_resolution: best ? {pdb_id: best.pdb_id, resolution_angstrom: best.resolution_angstrom, method: best.method} : null,
      note: structures.length
        ? 'Pass one of these pdb_id values to structure_view to show it in this chat. Resolution describes the diffraction data, not how good a scaffold the protein is.'
        : 'No experimental structure maps to this accession. alphafold_model has a prediction, which is not a structure anyone solved.',
    };
    if (structures.length > kept.length) value.structures_not_listed = structures.length - kept.length;
    const visual = {kind: 'coverage', accession, entries: structures.slice(0, 40)};
    return {value, visual};
  }

  // ---- AlphaFold DB ------------------------------------------------------

  // pLDDT is written in the B-factor column of the model file, one value per
  // atom and the same for every atom of a residue; the alpha carbon is read.
  function readPlddt(text) {
    const residues = [];
    let seen = null;
    for (const line of text.split('\n')) {
      if (!line.startsWith('ATOM')) continue;
      if (line.slice(12, 16).trim() !== 'CA') continue;
      const position = Number.parseInt(line.slice(22, 26).trim(), 10);
      const value = Number.parseFloat(line.slice(60, 66).trim());
      if (!Number.isInteger(position) || !finite(value)) continue;
      if (position === seen) continue;
      seen = position;
      residues.push({position, plddt: round(value, 2)});
    }
    return residues;
  }

  const bandOf = value => (PLDDT_BANDS.find(band => value >= band.min) || PLDDT_BANDS[PLDDT_BANDS.length - 1]).name;

  function lowSpans(residues, floor = PLDDT_DESIGN_FLOOR) {
    const spans = [];
    let open = null;
    for (const residue of residues) {
      if (residue.plddt < floor) {
        if (open && residue.position === open.end + 1) { open.end = residue.position; open.lowest = Math.min(open.lowest, residue.plddt); }
        else { open = {start: residue.position, end: residue.position, lowest: residue.plddt}; spans.push(open); }
      } else open = null;
    }
    return spans.map(span => ({start: span.start, end: span.end, residues: span.end - span.start + 1, lowest_plddt: round(span.lowest, 2)}))
      .sort((a, b) => b.residues - a.residues);
  }

  function readModel(meta, residues, accession, {positions = [], retrieved = ''} = {}) {
    if (!plainObject(meta) || typeof meta.uniprotAccession !== 'string') {
      throw new Refusal('AlphaFold DB answered with a record this page does not recognise.', 'unreadable');
    }
    if (!residues.length) throw new Refusal('The AlphaFold model file carried no per-residue confidence this page could read.', 'unreadable');
    const values = residues.map(residue => residue.plddt);
    const mean = values.reduce((total, value) => total + value, 0) / values.length;
    const sorted = [...values].sort((a, b) => a - b);
    const counts = Object.create(null);
    for (const band of PLDDT_BANDS) counts[band.name] = 0;
    for (const value of values) counts[bandOf(value)] += 1;
    const bands = PLDDT_BANDS.map(band => ({band: band.name, at_least: band.min, means: band.meaning,
      residues: counts[band.name], percent: round(counts[band.name] / values.length * 100, 1)}));
    const spans = lowSpans(residues);
    const asked = positions.map(position => {
      const found = residues.find(residue => residue.position === position);
      return found ? {position, plddt: found.plddt, band: bandOf(found.plddt)}
        : {position, plddt: null, band: null, note: 'This position is not in the model.'};
    });
    const value = {
      claim_kind: 'predicted_model',
      claim: CLAIM.predicted_model,
      source: {resource: 'AlphaFold DB', accession, url: `https://alphafold.ebi.ac.uk/entry/${accession}`,
        model_url: typeof meta.cifUrl === 'string' ? meta.cifUrl : null, retrieved_at: retrieved},
      model: {
        entry_id: clip(meta.entryId, 40), version: finite(meta.latestVersion) ? meta.latestVersion : null,
        created: clip(meta.modelCreatedDate, 30), predicted_by: clip(meta.toolUsed, 40),
        organism: clip(meta.organismScientificName, 90), description: clip(meta.uniprotDescription, 140),
        covers_uniprot_residues: finite(meta.uniprotStart) && finite(meta.uniprotEnd) ? {start: meta.uniprotStart, end: meta.uniprotEnd} : null,
      },
      confidence: {
        scale: 'pLDDT, 0 to 100, the model\'s own estimate of how right its local backbone is',
        residues_scored: values.length,
        mean_plddt: round(mean, 2),
        median_plddt: round(sorted[Math.floor(sorted.length / 2)], 2),
        lowest_plddt: round(sorted[0], 2), highest_plddt: round(sorted[sorted.length - 1], 2),
        global_metric_reported: finite(meta.globalMetricValue) ? round(meta.globalMetricValue, 2) : null,
        bands,
      },
      below_confident: {
        floor: PLDDT_DESIGN_FLOOR,
        residues: values.filter(value => value < PLDDT_DESIGN_FLOOR).length,
        spans: spans.slice(0, LIMITS.spans),
      },
      at_positions: asked,
      note: 'Confidence is not accuracy and it is not stability. A very high pLDDT says the fold is probably right, not that a substitution there will be tolerated.',
    };
    if (spans.length > LIMITS.spans) value.below_confident.spans_not_listed = spans.length - LIMITS.spans;
    if (!asked.length) delete value.at_positions;
    const visual = {kind: 'confidence', accession, mean: round(mean, 2), bands,
      residues: residues.slice(0, 6000), spans: spans.slice(0, 40), marked: positions.slice(0, LIMITS.positions),
      model_url: typeof meta.cifUrl === 'string' ? meta.cifUrl : null};
    return {value, visual};
  }

  // ---- Rhea --------------------------------------------------------------

  function readReaction(json, query, {retrieved = ''} = {}) {
    if (!plainObject(json) || !Array.isArray(json.results)) {
      throw new Refusal('Rhea answered with a result this page does not recognise.', 'unreadable');
    }
    const reactions = json.results.filter(plainObject).map(row => {
      const chebi = String(row.chebiid || row['chebi-id'] || '').split(/[;,\s]+/).filter(piece => /^CHEBI:\d+$/i.test(piece));
      const ec = String(row.ec || '').split(/[;,\s]+/).filter(piece => EC.test(piece));
      return {
        rhea_id: row.id ? `RHEA:${String(row.id).replace(/^RHEA:/i, '')}` : null,
        equation: clip(row.equation, 220),
        status: clip(row.status, 30),
        participants_chebi: [...new Set(chebi.map(piece => piece.toUpperCase()))].slice(0, 12),
        ec_numbers: [...new Set(ec)].slice(0, 8),
      };
    }).filter(row => row.rhea_id && row.equation);
    const value = {
      claim_kind: 'reaction_annotation',
      claim: CLAIM.reaction_annotation,
      source: {resource: 'Rhea', query: clip(query, 120), url: `https://www.rhea-db.org/rhea?query=${encodeURIComponent(query)}`, retrieved_at: retrieved},
      matched: finite(json.count) ? json.count : reactions.length,
      reactions: reactions.slice(0, LIMITS.reactions),
      note: reactions.length
        ? 'An equation is the transformation, written in the direction Rhea stores it. Linking an EC number to it does not make any one enzyme do it.'
        : 'Rhea has no reaction for this query. Try the EC number, a Rhea id, or a participant\'s name.',
    };
    const visual = {kind: 'reactions', query: clip(query, 120), reactions: reactions.slice(0, LIMITS.reactions)};
    return {value, visual};
  }

  // ---- conservation, computed here ---------------------------------------

  // Every homolog is aligned to the reference by the project's own aligner,
  // and each alignment is read back onto the reference's own numbering. What
  // is reported is therefore about the sequences given, and nothing else.
  function profileFrom(reference, alignments) {
    const columns = reference.sequence.split('').map((residue, index) => ({
      position: index + 1, residue, same: 0, different: 0, gap: 0, replacements: Object.create(null),
    }));
    for (const alignment of alignments) {
      const a = alignment.aligned_reference, b = alignment.aligned_homolog;
      let index = 0;
      for (let column = 0; column < a.length; column += 1) {
        if (a[column] === '-') continue;
        const slot = columns[index];
        index += 1;
        if (!slot) continue;
        const other = b[column];
        if (other === '-') slot.gap += 1;
        else if (other === slot.residue) slot.same += 1;
        else { slot.different += 1; slot.replacements[other] = (slot.replacements[other] || 0) + 1; }
      }
    }
    return columns.map(slot => {
      const compared = slot.same + slot.different;
      return {
        position: slot.position, residue: slot.residue,
        homologs_aligned: compared, homologs_gapped: slot.gap,
        identity_percent: compared ? round(slot.same / compared * 100, 1) : null,
        replacements: Object.entries(slot.replacements).sort((a, b) => b[1] - a[1]).slice(0, 4).map(([residue, times]) => ({residue, homologs: times})),
      };
    });
  }

  function summarizeProfile(columns, {reference, homologs, positions, retrieved}) {
    const scored = columns.filter(column => column.identity_percent !== null);
    const invariant = scored.filter(column => column.identity_percent === 100);
    const variable = [...scored].sort((a, b) => a.identity_percent - b.identity_percent || a.position - b.position);
    const asked = positions.map(position => columns.find(column => column.position === position)
      || {position, residue: null, identity_percent: null, note: 'This position is past the end of the reference sequence.'});
    const chosen = asked.length ? asked : variable.slice(0, Math.min(LIMITS.profile / 2, 20))
      .concat(invariant.slice(0, Math.min(LIMITS.profile / 2, 10)))
      .sort((a, b) => a.position - b.position);
    const value = {
      claim_kind: 'computed_here',
      claim: CLAIM.computed_here + ' It describes only the homologs named; a position invariant among eight sequences may vary among eight hundred.',
      source: {resource: 'UniProtKB sequences, aligned in this browser', accession: reference.accession,
        url: `https://www.uniprot.org/uniprotkb/${reference.accession}`, retrieved_at: retrieved},
      reference: {accession: reference.accession, length: reference.sequence.length},
      homologs: homologs.map(homolog => ({accession: homolog.accession, length: homolog.length,
        identity_percent: homolog.identity_percent, aligned_columns: homolog.aligned_columns})),
      method: 'Each homolog was aligned to the reference pairwise with the project\'s Needleman-Wunsch implementation (affine gaps), and read back onto the reference numbering. This is not a profile from a curated multiple alignment.',
      scored_positions: scored.length,
      invariant_positions: invariant.length,
      profile: chosen.slice(0, LIMITS.profile),
      note: 'Identity here counts the homologs you named. A low value means these sequences differ at that position, not that a substitution is safe.',
    };
    const visual = {kind: 'conservation', accession: reference.accession, length: reference.sequence.length,
      columns: columns.slice(0, 6000), marked: positions.slice(0, LIMITS.positions),
      homologs: homologs.map(homolog => homolog.accession)};
    return {value, visual};
  }

  // ---- the tools ---------------------------------------------------------

  function compose({tools, client}) {
    if (!tools || typeof tools.execute !== 'function' || typeof tools.registerComputed !== 'function' || typeof tools.toolNames !== 'function') {
      throw new Error('The reference tools cannot register computed results; reload the page.');
    }
    if (!client || typeof client.json !== 'function' || typeof client.read !== 'function') {
      throw new Error('The framework tools need a resource client.');
    }
    const existing = tools.toolNames();
    for (const name of TOOLS) if (existing.includes(name)) throw new Error(`${name} would shadow an existing tool.`);

    async function cite(value) {
      const digest = await sha256(canonical(value));
      const row = `framework-${digest.slice(0, 24)}`;
      tools.registerComputed(ARTIFACT, row, rowFor(value, digest));
      value.cite = {artifact: ARTIFACT, method: 'read', row, sha256: digest};
      return value;
    }

    // ---- each tool, as the loop calls it ----------------------------------

    async function uniprotSearch(args, signal) {
      const query = String(args.query === undefined ? '' : args.query).trim();
      if (!query) throw new Refusal('uniprot_search requires query.', 'bad_argument');
      if (!QUERY.test(query)) throw new Refusal('A UniProtKB query may hold letters, digits, spaces and : ( ) . " \' * + / , - only.', 'bad_argument');
      const size = count(args, 'size', 10, 1, LIMITS.candidates);
      const full = flag(args, 'reviewed_only') && !/reviewed\s*:/i.test(query) ? `(${query}) AND (reviewed:true)` : query;
      const retrieved = client.retrievedAt();
      const json = await client.json(HOST.uniprot,
        `/uniprotkb/search?query=${encodeURIComponent(full)}&size=${size}&fields=${encodeURIComponent(SEARCH_FIELDS)}`,
        {signal, resource: 'UniProtKB'});
      return readSearch(json, full, {retrieved});
    }

    async function uniprotEntry(args, signal) {
      const accession = accessionOf(args);
      const retrieved = client.retrievedAt();
      const json = await client.json(HOST.uniprot, `/uniprotkb/${encodeURIComponent(accession)}.json?fields=${encodeURIComponent(ENTRY_FIELDS)}`,
        {signal, resource: 'UniProtKB'});
      return readEntry(json, accession, {sequence: flag(args, 'include_sequence'), retrieved});
    }

    async function interproDomains(args, signal) {
      const accession = accessionOf(args);
      let types = [];
      if (own(args, 'types') && String(args.types).trim()) {
        types = String(args.types).toLowerCase().split(',').map(piece => piece.trim().replace(/[\s-]+/g, '_')).filter(Boolean);
        const unknown = types.filter(type => !INTERPRO_TYPES.includes(type));
        if (unknown.length) throw new Refusal(`types may name ${INTERPRO_TYPES.join(', ')}; "${clip(unknown[0], 40)}" is not one.`, 'bad_argument');
      }
      const retrieved = client.retrievedAt();
      const json = await client.json(HOST.ebi, `/interpro/api/entry/all/protein/uniprot/${encodeURIComponent(accession)}/?page_size=100`,
        {signal, resource: 'InterPro'});
      return readDomains(json, accession, {types, retrieved});
    }

    async function pdbeStructures(args, signal) {
      const accession = accessionOf(args);
      const retrieved = client.retrievedAt();
      const json = await client.json(HOST.ebi, `/pdbe/api/mappings/best_structures/${encodeURIComponent(accession)}`,
        {signal, resource: 'PDBe'});
      return readStructures(json, accession, {retrieved});
    }

    async function alphafoldModel(args, signal) {
      const accession = accessionOf(args);
      const positions = positionsOf(args);
      const retrieved = client.retrievedAt();
      const listed = await client.json(HOST.alphafold, `/api/prediction/${encodeURIComponent(accession)}`, {signal, resource: 'AlphaFold DB'});
      const meta = Array.isArray(listed) ? listed[0] : listed;
      if (!plainObject(meta)) throw new Refusal('AlphaFold DB has no model for this accession.', 'not_found');
      const url = typeof meta.pdbUrl === 'string' ? meta.pdbUrl : '';
      const path = url.startsWith(`https://${HOST.alphafold}/`) ? url.slice(`https://${HOST.alphafold}`.length) : '';
      if (!path) throw new Refusal('AlphaFold DB named a model file this page will not fetch.', 'unreadable');
      const text = await client.read(HOST.alphafold, path, {signal, accept: 'text/plain', limit: client.modelBytes, resource: 'AlphaFold DB'});
      return readModel(meta, readPlddt(text), accession, {positions, retrieved});
    }

    async function rheaReaction(args, signal) {
      const raw = String(args.query === undefined ? '' : args.query).trim();
      if (!raw) throw new Refusal('rhea_reaction requires query.', 'bad_argument');
      if (!QUERY.test(raw)) throw new Refusal('A Rhea query may hold letters, digits, spaces and : ( ) . " \' * + / , - only.', 'bad_argument');
      const size = count(args, 'size', 5, 1, LIMITS.reactions);
      const query = EC.test(raw) ? `ec:${raw}` : (RHEA_ID.test(raw) ? raw.toUpperCase().replace(/^RHEA:/, '') : raw);
      const retrieved = client.retrievedAt();
      const json = await client.json(HOST.rhea,
        `/rhea?query=${encodeURIComponent(query)}&columns=rhea-id,equation,chebi-id,ec&format=json&limit=${size}`,
        {signal, resource: 'Rhea'});
      return readReaction(json, query, {retrieved});
    }

    async function conservationProfile(args, signal) {
      const text = String(args.accessions === undefined ? '' : args.accessions).trim();
      if (!text) throw new Refusal('conservation_profile requires accessions.', 'bad_argument');
      const accessions = [];
      for (const piece of text.split(',')) {
        const one = accessionOf({accession: piece}, 'accession');
        if (!accessions.includes(one)) accessions.push(one);
      }
      if (accessions.length < 2) throw new Refusal('Give at least two different accessions: the reference first, then its homologs.', 'bad_argument');
      if (accessions.length > LIMITS.homologs) throw new Refusal(`At most ${LIMITS.homologs} accessions at a time.`, 'bad_argument');
      if (!tools.toolNames().includes('align_sequences')) {
        throw new Refusal('conservation_profile needs the compute engine, which is not running in this tab. Turn it on, or ask for the sequences and align them yourself.', 'no_engine');
      }
      const positions = positionsOf(args);
      const retrieved = client.retrievedAt();

      const sequences = [];
      for (const accession of accessions) {
        const json = await client.json(HOST.uniprot, `/uniprotkb/${encodeURIComponent(accession)}.json?fields=accession,sequence`, {signal, resource: 'UniProtKB'});
        const sequence = plainObject(json) && plainObject(json.sequence) && typeof json.sequence.value === 'string' ? json.sequence.value.toUpperCase() : '';
        if (!sequence || !AA.test(sequence)) throw new Refusal(`UniProtKB returned no usable sequence for ${accession}.`, 'unreadable');
        if (sequence.length > 2400) throw new Refusal(`${accession} is ${sequence.length} residues; the aligner on this device takes 2400 at a time.`, 'too_large');
        sequences.push({accession, sequence});
      }
      const reference = sequences[0], alignments = [], homologs = [];
      for (const homolog of sequences.slice(1)) {
        const result = await tools.execute({interface: 'align_sequences', rationale: `conservation of ${reference.accession}`,
          arguments: {sequence_a: reference.sequence, sequence_b: homolog.sequence}, signal});
        if (!result || !result.ok || !plainObject(result.value) || typeof result.value.aligned_a !== 'string' || typeof result.value.aligned_b !== 'string') {
          throw new Refusal(`The aligner could not align ${homolog.accession} to ${reference.accession}${result && result.refusal ? ` (${clip(result.refusal, 120)})` : ''}.`, 'align_failed');
        }
        alignments.push({aligned_reference: result.value.aligned_a, aligned_homolog: result.value.aligned_b});
        homologs.push({accession: homolog.accession, length: homolog.sequence.length,
          identity_percent: finite(result.value.identity_percent) ? round(result.value.identity_percent, 1)
            : (finite(result.value.identical_columns) && finite(result.value.aligned_pair_columns) && result.value.aligned_pair_columns
              ? round(result.value.identical_columns / result.value.aligned_pair_columns * 100, 1) : null),
          aligned_columns: finite(result.value.aligned_pair_columns) ? result.value.aligned_pair_columns : null});
      }
      return summarizeProfile(profileFrom(reference, alignments), {reference, homologs, positions, retrieved});
    }

    const RUN = Object.freeze({
      uniprot_search: uniprotSearch, uniprot_entry: uniprotEntry, interpro_domains: interproDomains,
      pdbe_structures: pdbeStructures, alphafold_model: alphafoldModel, rhea_reaction: rheaReaction,
      conservation_profile: conservationProfile,
    });

    async function run(name, call) {
      const started = Date.now();
      const schema = SCHEMAS.find(entry => entry.name === name);
      const args = call.arguments === undefined ? {} : call.arguments;
      const result = {tool: name, arguments: {}, rationale: typeof call.rationale === 'string' ? call.rationale : '',
        ok: false, value: null, refusal: '', truncated: false, elapsed_ms: 0, executor: 'browser-js'};
      try {
        if (!plainObject(args)) throw new Refusal('Tool arguments must be an object.', 'bad_argument');
        const unsupported = Object.keys(args).filter(key => !own(schema.parameters, key));
        if (unsupported.length) throw new Refusal(`${name} has no argument "${clip(unsupported[0], 40)}". It takes ${Object.keys(schema.parameters).join(', ')}.`, 'bad_argument');
        if (Object.values(args).some(value => typeof value !== 'string')) throw new Refusal('Tool arguments must be strings.', 'bad_argument');
        if (Object.values(args).some(value => value.length > 512)) throw new Refusal('Tool argument exceeds the character limit.', 'bad_argument');
        result.arguments = clone(args);
        const {value, visual} = await RUN[name](args, call.signal || null);
        result.value = await cite(fit(value));
        if (visual) result.visual = visual;
        result.ok = true;
      } catch (error) {
        result.ok = false;
        result.value = null;
        result.refusal = error instanceof Error ? error.message : `${name} refused the request.`;
        result.refusal_kind = error && error.kind ? error.kind : 'failed';
      }
      result.elapsed_ms = Date.now() - started;
      return result;
    }

    async function execute(call) {
      const name = call && typeof call.interface === 'string' ? call.interface : '';
      if (TOOLS.includes(name)) return run(name, call);
      return tools.execute(call);
    }

    function plan(text) {
      const base = typeof tools.plan === 'function' ? tools.plan(text) : {calls: [], notes: []};
      const found = planFramework(text);
      if (!found.calls.length) return {calls: base.calls, notes: [...base.notes, ...(base.calls.length ? [] : found.notes)]};
      return {calls: [...base.calls, ...found.calls], notes: [...(base.calls.length ? base.notes : []), ...found.notes]};
    }

    return Object.assign({}, tools, {
      systemPrompt: tools.systemPrompt + '\n' + ADDENDUM,
      names: [...(tools.names || tools.toolNames()), ...TOOLS],
      toolNames: () => [...tools.toolNames(), ...TOOLS],
      schemas: () => [...tools.schemas(), ...SCHEMAS.map(clone)],
      execute,
      plan,
      frameworkClient: client,
    });
  }

  // Without a model, the page still matches an accession or an EC number in
  // the question to the tool that reads it, and says why it ran.
  function planFramework(text) {
    const calls = [], notes = [];
    if (typeof text !== 'string' || !text.trim()) return {calls, notes};
    const words = text.toUpperCase();
    const accessions = [...new Set((words.match(/\b[A-Z0-9]{6,10}\b/g) || []).filter(word => ACCESSION.test(word)))].slice(0, 2);
    const ecs = [...new Set(text.match(/\b[0-9]+\.[0-9]+\.[0-9]+\.(?:[0-9]+|-)\b/g) || [])].slice(0, 1);
    for (const accession of accessions) {
      calls.push({interface: 'uniprot_entry', arguments: {accession}, rationale: `${accession} is a UniProtKB accession.`});
      if (/\bDOMAIN|FAMILY|ARCHITECTURE|PFAM|INTERPRO\b/.test(words)) {
        calls.push({interface: 'interpro_domains', arguments: {accession}, rationale: 'The question asks about domains or families.'});
      }
      if (/\bSTRUCTURE|PDB|CRYSTAL|FOLD\b/.test(words)) {
        calls.push({interface: 'pdbe_structures', arguments: {accession}, rationale: 'The question asks about structures.'});
      }
      if (/\bALPHAFOLD|PREDICT|PLDDT|CONFIDENCE|DISORDER\b/.test(words)) {
        calls.push({interface: 'alphafold_model', arguments: {accession}, rationale: 'The question asks about a predicted model or its confidence.'});
      }
    }
    for (const ec of ecs) {
      calls.push({interface: 'rhea_reaction', arguments: {query: ec}, rationale: `${ec} is an EC number, so the reaction can be read from Rhea.`});
      if (!accessions.length) calls.push({interface: 'uniprot_search', arguments: {query: `ec:${ec} AND reviewed:true`, size: '10'}, rationale: `Looking for reviewed scaffolds with EC ${ec}.`});
    }
    if (!calls.length) {
      notes.push('No UniProtKB accession (P16152) or EC number (1.1.1.184) was found in the question, so no public resource was read. This mode matches ids; it does not interpret free text the way a model does.');
    }
    return {calls, notes};
  }

  const api = {ARTIFACT, HOST, HOSTS, TOOLS, SCHEMAS, ADDENDUM, LIMITS, CLAIM, CLAIM_KINDS, PLDDT_BANDS, PLDDT_DESIGN_FLOOR,
    RESULT_BUDGET, TIMEOUT_MS, MAX_BYTES, MAX_MODEL_BYTES, Refusal, compose, createClient, planFramework,
    readEntry, readSearch, readDomains, readStructures, readModel, readReaction, readPlddt, lowSpans, bandOf,
    profileFrom, summarizeProfile, coverage, canonical, rowFor, sha256, fit};
  scope.EAgentFrameworkTools = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : window);
