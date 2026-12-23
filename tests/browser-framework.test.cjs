"use strict";

// The framework tools read public enzymology resources live, so every test
// here answers for the resource itself: no request leaves this process. What
// is checked is what the module promises — that a record says exactly what
// its resource said, that a resource which cannot be reached produces a
// refusal and never a record, and that a prediction is never dressed as a
// measurement.

const assert = require("node:assert/strict");
const { webcrypto } = require("node:crypto");
const test = require("node:test");

if (!globalThis.crypto) globalThis.crypto = webcrypto;

const F = require("../web/framework-tools.js");
const UI = require("../web/framework-ui.js");

// ---- a document just rich enough for the cards ---------------------------

class Node {
  constructor(tag, namespace = null) {
    this.tagName = tag; this.namespaceURI = namespace; this.children = [];
    this.attributes = {}; this.className = ""; this.textContent = "";
    this.listeners = {};
  }
  setAttribute(name, value) { this.attributes[name] = String(value); if (name === "class") this.className = String(value); }
  getAttribute(name) { return this.attributes[name] === undefined ? null : this.attributes[name]; }
  append(...nodes) { this.children.push(...nodes); }
  addEventListener(name, fn) { this.listeners[name] = fn; }
  get text() {
    return [this.textContent, ...this.children.map((child) => child.text)].filter(Boolean).join(" ");
  }
  find(predicate, out = []) {
    if (predicate(this)) out.push(this);
    for (const child of this.children) child.find(predicate, out);
    return out;
  }
  byClass(name) { return this.find((node) => String(node.className).split(/\s+/).includes(name)); }
  byTag(name) { return this.find((node) => node.tagName === name); }
}
const documentShim = {
  createElement: (tag) => new Node(tag),
  createElementNS: (ns, tag) => new Node(tag, ns),
};

// ---- what each resource answers ------------------------------------------

const uniprotEntryBody = {
  entryType: "UniProtKB reviewed (Swiss-Prot)",
  primaryAccession: "P16152",
  uniProtkbId: "CBR1_HUMAN",
  organism: { scientificName: "Homo sapiens", taxonId: 9606 },
  proteinExistence: "1: Evidence at protein level",
  proteinDescription: {
    recommendedName: { fullName: { value: "Carbonyl reductase [NADPH] 1" }, ecNumbers: [{ value: "1.1.1.184" }] },
  },
  sequence: { value: "MSSGIHVALVTGGNKGIGLAIVRDLCRLFSGDVVLTARDVTRGQAAVQQLQAEGLSPRFHQLDIDDLQSIRALRDFLRKEYGGLDVLVNNAGIAFKVADPTPFHIQAEVTMKTNFFGTRDVCTELLPLIKPQGRVVNVSSIMSVRALKSCSPELQQKFRSETITEEELVGLMNKFVEDTKKGVHQKEGWPSSAYGVTKIGVTVLSRIHARKLSEQRKGDKILLNACCPGWVRTDMAGPKATKSPEEGAETPVYLALLPPDAEGPHGQFVSEKRVEQW", length: 277 },
  comments: [
    { commentType: "CATALYTIC ACTIVITY",
      reaction: { name: "a secondary alcohol + NADP(+) = a ketone + NADPH + H(+)", ecNumber: "1.1.1.184",
        reactionCrossReferences: [{ database: "Rhea", id: "RHEA:19257" }, { database: "ChEBI", id: "CHEBI:35681" }],
        evidences: [{ evidenceCode: "ECO:0000269", source: "PubMed", id: "15799708" }] } },
    { commentType: "COFACTOR", cofactors: [{ name: "NADP(+)", cofactorCrossReference: { database: "ChEBI", id: "CHEBI:58349" } }] },
  ],
  features: [
    { type: "Active site", location: { start: { value: 194 }, end: { value: 194 } }, description: "Proton acceptor",
      evidences: [{ evidenceCode: "ECO:0000250" }] },
    { type: "Binding site", location: { start: { value: 63 }, end: { value: 64 } }, description: "",
      featureCrossReferences: [{ database: "ChEBI", id: "CHEBI:58349" }],
      evidences: [{ evidenceCode: "ECO:0000269", source: "PubMed", id: "15799708" }] },
    { type: "Site", location: { start: { value: 139 }, end: { value: 139 } }, description: "Important for substrate specificity" },
    { type: "Helix", location: { start: { value: 10 }, end: { value: 20 } } },
  ],
  uniProtKBCrossReferences: [
    { database: "PDB", id: "1WMA", properties: [{ key: "Method", value: "X-ray" }, { key: "Resolution", value: "1.24 A" }, { key: "Chains", value: "A=2-277" }] },
    { database: "InterPro", id: "IPR002347", properties: [{ key: "EntryName", value: "SDR_fam" }] },
  ],
};

const searchBody = {
  results: [
    { entryType: "UniProtKB reviewed (Swiss-Prot)", primaryAccession: "P16152", uniProtkbId: "CBR1_HUMAN",
      organism: { scientificName: "Homo sapiens", taxonId: 9606 }, sequence: { length: 277 },
      proteinDescription: { recommendedName: { fullName: { value: "Carbonyl reductase [NADPH] 1" }, ecNumbers: [{ value: "1.1.1.184" }] } } },
    { entryType: "UniProtKB unreviewed (TrEMBL)", primaryAccession: "A0A2N0UT10", uniProtkbId: "A0A2N0UT10_9FIRM",
      organism: { scientificName: "Ruminococcus bromii", taxonId: 40518 }, sequence: { length: 258 },
      proteinDescription: { submissionNames: [{ fullName: { value: "SDR family oxidoreductase" } }] } },
  ],
};

const interproBody = {
  count: 3,
  results: [
    { metadata: { accession: "PF00106", name: "short chain dehydrogenase", source_database: "pfam", type: "domain", integrated: "IPR002347" },
      proteins: [{ accession: "p16152", protein_length: 277, entry_protein_locations: [{ fragments: [{ start: 8, end: 190 }] }] }] },
    { metadata: { accession: "IPR036291", name: "NAD(P)-binding domain superfamily", source_database: "interpro", type: "homologous_superfamily" },
      proteins: [{ accession: "p16152", protein_length: 277, entry_protein_locations: [{ fragments: [{ start: 4, end: 250 }] }] }] },
    { metadata: { accession: "PS00061", name: "ADH_SHORT", source_database: "profile", type: "active_site" },
      proteins: [{ accession: "p16152", protein_length: 277, entry_protein_locations: [{ fragments: [{ start: 190, end: 198 }] }] }] },
  ],
};

const sifts = {
  P16152: [
    { pdb_id: "1wma", chain_id: "A", experimental_method: "X-ray diffraction", resolution: 1.24, unp_start: 2, unp_end: 277, coverage: 0.996 },
    { pdb_id: "3bhj", chain_id: "A", experimental_method: "X-ray diffraction", resolution: 1.8, unp_start: 3, unp_end: 276, coverage: 0.98 },
  ],
};

const alphafoldMeta = [{
  entryId: "AF-P16152-F1", uniprotAccession: "P16152", uniprotDescription: "Carbonyl reductase [NADPH] 1",
  organismScientificName: "Homo sapiens", latestVersion: 6, modelCreatedDate: "2025-08-01T00:00:00Z", toolUsed: "AlphaFold2",
  globalMetricValue: 97.75, uniprotStart: 1, uniprotEnd: 277,
  pdbUrl: "https://alphafold.ebi.ac.uk/files/AF-P16152-F1-model_v6.pdb",
  cifUrl: "https://alphafold.ebi.ac.uk/files/AF-P16152-F1-model_v6.cif",
}];

// Three residues of a model file: a confident one, then two far below the band.
function modelFile(values) {
  const lines = ["HEADER    ALPHAFOLD MONOMER"];
  values.forEach((value, index) => {
    const position = String(index + 1).padStart(4, " ");
    const score = value.toFixed(2).padStart(6, " ");
    lines.push(`ATOM  ${String(index * 2 + 1).padStart(5, " ")}  N   ALA A${position}      11.000  12.000  13.000  1.00${score}           N  `);
    lines.push(`ATOM  ${String(index * 2 + 2).padStart(5, " ")}  CA  ALA A${position}      11.000  12.000  13.000  1.00${score}           C  `);
  });
  lines.push("END");
  return lines.join("\n");
}

const rheaBody = {
  count: 1,
  results: [{ id: "19257", equation: "a secondary alcohol + NADP(+) = a ketone + NADPH + H(+)", status: "approved",
    chebiid: "CHEBI:35681;CHEBI:58349;CHEBI:17087", ec: "1.1.1.184;1.1.1.189" }],
};

// ---- a client that answers from a table, and records what was asked ------

function stubClient(routes, options = {}) {
  const asked = [];
  const client = F.createClient(Object.assign({
    allowDownloads: () => options.downloads !== false,
    fetch: async (url) => {
      asked.push(url);
      const hit = Object.entries(routes).find(([fragment]) => url.includes(fragment));
      if (!hit) return { ok: false, status: 404, async text() { return ""; } };
      const answer = hit[1];
      if (answer instanceof Error) throw answer;
      if (typeof answer === "number") return { ok: false, status: answer, async text() { return ""; } };
      const body = typeof answer === "string" ? answer : JSON.stringify(answer);
      return { ok: true, status: 200, async text() { return body; } };
    },
    now: () => new Date("2026-12-19T09:30:00.000Z"),
  }, options.client || {}));
  return { client, asked };
}

// A registry just like the composed reference tools, so compose() is real.
function baseTools(extra = {}) {
  const rows = new Map();
  return Object.assign({
    systemPrompt: "BASE",
    names: ["reference_summary"],
    toolNames: () => ["reference_summary"],
    schemas: () => [{ name: "reference_summary", description: "", parameters: {} }],
    execute: async (call) => ({ tool: call.interface, ok: false, refusal: "not here" }),
    registerComputed: (artifact, row, entry) => { rows.set(`${artifact}/${row}`, entry); },
    plan: () => ({ calls: [], notes: ["base found nothing"] }),
    rows,
  }, extra);
}

const run = (tools, name, args, signal) => tools.execute({ interface: name, rationale: "test", arguments: args, signal });

// ---- the module's shape ---------------------------------------------------

test("every framework tool is declared once, with a schema the loop can show", () => {
  assert.equal(new Set(F.TOOLS).size, F.TOOLS.length);
  assert.equal(F.SCHEMAS.length, F.TOOLS.length);
  for (const schema of F.SCHEMAS) {
    assert.ok(schema.description.length > 80, `${schema.name} needs a description the model can choose on`);
    assert.ok(Object.keys(schema.parameters).length >= 1);
    assert.match(schema.runs, /browser/);
  }
});

test("the addendum names every claim kind and forbids promoting one", () => {
  for (const kind of F.CLAIM_KINDS) assert.ok(F.ADDENDUM.includes(kind), `${kind} is not explained to the model`);
  assert.match(F.ADDENDUM, /Never promote a kind/);
  assert.match(F.ADDENDUM, /no score and no ranking/);
  assert.match(F.ADDENDUM, /Never supply a record/);
});

test("the addendum says what the stored reference tools cover, so a question about another enzyme class does not start there", () => {
  const flat = F.ADDENDUM.replace(/\s+/g, " ");
  assert.match(flat, /read one set: ketoreductase \(KRED\) structures and kinetics/);
  assert.match(flat, /They hold nothing about any other enzyme class/);
  assert.match(flat, /begin with uniprot_search rather than spending calls on them/);
  // The names are the stored tools' own: none is invented, and none is left out (the list_* tools are one name).
  const stored = require("../web/reference-data.json").schemas.map((schema) => schema.name);
  assert.ok(stored.length >= 11);
  for (const name of stored.filter((name) => !name.startsWith("list_"))) assert.ok(flat.includes(name), `${name} is a stored tool the sentence leaves out`);
  assert.match(flat, /the list_\* tools/);
});

test("composing adds every tool and shadows none", () => {
  const { client } = stubClient({});
  const tools = F.compose({ tools: baseTools(), client });
  assert.deepEqual(tools.toolNames(), ["reference_summary", ...F.TOOLS]);
  assert.equal(tools.schemas().length, 1 + F.TOOLS.length);
  assert.ok(tools.systemPrompt.startsWith("BASE"));
  assert.ok(tools.systemPrompt.includes("FRAMEWORK TOOLS"));
});

test("a tool that would shadow an existing one is refused outright", () => {
  const { client } = stubClient({});
  assert.throws(() => F.compose({ tools: baseTools({ toolNames: () => ["uniprot_entry"] }), client }), /shadow/);
});

// ---- UniProtKB ------------------------------------------------------------

test("a UniProtKB entry keeps its evidence codes and says which are experimental", async () => {
  const { client } = stubClient({ "/uniprotkb/P16152.json": uniprotEntryBody });
  const tools = F.compose({ tools: baseTools(), client });
  const result = await run(tools, "uniprot_entry", { accession: "p16152" });
  assert.ok(result.ok, result.refusal);
  const value = result.value;
  assert.equal(value.claim_kind, "curated_annotation");
  assert.match(value.claim, /ECO:0000269/);
  assert.equal(value.entry.length, 277);
  assert.deepEqual(value.entry.ec_numbers, ["1.1.1.184"]);
  const active = value.sites.find((site) => site.type === "active site");
  assert.equal(active.start, 194);
  assert.equal(active.residue, "Y");
  assert.equal(active.experimentally_evidenced, false, "ECO:0000250 is inferred, not measured");
  const binding = value.sites.find((site) => site.type === "binding site");
  assert.equal(binding.experimentally_evidenced, true);
  assert.equal(value.catalytic_activities[0].rhea[0], "RHEA:19257");
  assert.equal(value.cofactors[0].chebi, "CHEBI:58349");
  assert.equal(value.pdb_entries[0].pdb_id, "1WMA");
});

test("a structural feature that is not a site is left out rather than renamed", async () => {
  const { client } = stubClient({ "/uniprotkb/P16152.json": uniprotEntryBody });
  const tools = F.compose({ tools: baseTools(), client });
  const result = await run(tools, "uniprot_entry", { accession: "P16152" });
  assert.ok(result.value.sites.every((site) => site.type !== "helix"));
  assert.equal(result.value.counts.sites, 3);
});

test("the sequence is withheld unless it is asked for", async () => {
  const { client } = stubClient({ "/uniprotkb/P16152.json": uniprotEntryBody });
  const tools = F.compose({ tools: baseTools(), client });
  const quiet = await run(tools, "uniprot_entry", { accession: "P16152" });
  assert.equal(quiet.value.entry.sequence, undefined);
  const asked = await run(tools, "uniprot_entry", { accession: "P16152", include_sequence: "true" });
  assert.equal(asked.value.entry.sequence.length, 277);
});

test("a search returns candidates in the resource's order and refuses to call it a ranking", async () => {
  const { client, asked } = stubClient({ "/uniprotkb/search": searchBody });
  const tools = F.compose({ tools: baseTools(), client });
  const result = await run(tools, "uniprot_search", { query: "ec:1.1.1.184", size: "2", reviewed_only: "true" });
  assert.ok(result.ok, result.refusal);
  assert.equal(result.value.candidates.length, 2);
  assert.equal(result.value.candidates[0].accession, "P16152");
  assert.equal(result.value.candidates[1].reviewed, false);
  assert.equal(result.value.candidates[1].protein_name, "SDR family oxidoreductase");
  assert.match(result.value.note, /not a ranking of how well/);
  assert.match(decodeURIComponent(asked[0]), /\(ec:1\.1\.1\.184\) AND \(reviewed:true\)/);
});

test("a query with characters that could reshape the request is refused before it is sent", async () => {
  const { client, asked } = stubClient({ "/uniprotkb/search": searchBody });
  const tools = F.compose({ tools: baseTools(), client });
  const result = await run(tools, "uniprot_search", { query: "ec:1.1.1.1 & <script>" });
  assert.equal(result.ok, false);
  assert.equal(result.refusal_kind, "bad_argument");
  assert.equal(asked.length, 0, "nothing may be sent for a refused query");
});

// ---- InterPro -------------------------------------------------------------

test("InterPro signatures keep their type, database and coordinates", async () => {
  const { client } = stubClient({ "/interpro/api/": interproBody });
  const tools = F.compose({ tools: baseTools(), client });
  const result = await run(tools, "interpro_domains", { accession: "P16152" });
  assert.ok(result.ok, result.refusal);
  assert.equal(result.value.protein_length, 277);
  assert.equal(result.value.matched_entries, 3);
  assert.equal(result.value.entries[0].accession, "IPR036291");
  assert.equal(result.value.entries[0].type, "homologous_superfamily");
  assert.equal(result.value.covered_residues.residues, 247);
  assert.match(result.value.claim, /does not say the region is active/);
});

test("a type filter keeps only what it names, and an unknown type is refused", async () => {
  const { client } = stubClient({ "/interpro/api/": interproBody });
  const tools = F.compose({ tools: baseTools(), client });
  const kept = await run(tools, "interpro_domains", { accession: "P16152", types: "domain" });
  assert.deepEqual(kept.value.entries.map((entry) => entry.accession), ["PF00106"]);
  const refused = await run(tools, "interpro_domains", { accession: "P16152", types: "motif" });
  assert.equal(refused.ok, false);
  assert.match(refused.refusal, /"motif" is not one/);
});

// ---- PDBe -----------------------------------------------------------------

test("mapped structures are experimental records that point at the 3D view", async () => {
  const { client } = stubClient({ "/pdbe/api/mappings/": sifts });
  const tools = F.compose({ tools: baseTools(), client });
  const result = await run(tools, "pdbe_structures", { accession: "P16152" });
  assert.ok(result.ok, result.refusal);
  assert.equal(result.value.claim_kind, "experimental_record");
  assert.equal(result.value.experimental_structures, 2);
  assert.equal(result.value.structures[0].pdb_id, "1WMA");
  assert.equal(result.value.highest_resolution.pdb_id, "1WMA");
  assert.match(result.value.note, /structure_view/);
});

test("no mapped structure sends the model to the prediction, labelled as one", async () => {
  const { client } = stubClient({ "/pdbe/api/mappings/": { P16152: [] } });
  const tools = F.compose({ tools: baseTools(), client });
  const result = await run(tools, "pdbe_structures", { accession: "P16152" });
  assert.ok(result.ok);
  assert.equal(result.value.experimental_structures, 0);
  assert.match(result.value.note, /not a structure anyone solved/);
});

// ---- AlphaFold ------------------------------------------------------------

test("per-residue confidence is read from the alpha carbons, once per residue", () => {
  const residues = F.readPlddt(modelFile([95.5, 42.25, 61]));
  assert.deepEqual(residues, [{ position: 1, plddt: 95.5 }, { position: 2, plddt: 42.25 }, { position: 3, plddt: 61 }]);
});

test("stretches below the confident band are grouped, longest first", () => {
  const spans = F.lowSpans([
    { position: 1, plddt: 95 }, { position: 2, plddt: 40 }, { position: 3, plddt: 55 },
    { position: 4, plddt: 80 }, { position: 5, plddt: 30 },
  ]);
  assert.deepEqual(spans, [
    { start: 2, end: 3, residues: 2, lowest_plddt: 40 },
    { start: 5, end: 5, residues: 1, lowest_plddt: 30 },
  ]);
});

test("a very confident model is still labelled a prediction, and never a measurement", async () => {
  const { client } = stubClient({
    "/api/prediction/": alphafoldMeta,
    "model_v6.pdb": modelFile([98, 97.5, 96, 99, 98.5]),
  });
  const tools = F.compose({ tools: baseTools(), client });
  const result = await run(tools, "alphafold_model", { accession: "P16152", positions: "2,9" });
  assert.ok(result.ok, result.refusal);
  assert.equal(result.value.claim_kind, "predicted_model");
  assert.match(result.value.claim, /Nobody measured it/);
  assert.equal(result.value.confidence.residues_scored, 5);
  assert.equal(result.value.confidence.mean_plddt, 97.8);
  assert.equal(result.value.confidence.bands[0].band, "very high");
  assert.equal(result.value.confidence.bands[0].residues, 5);
  assert.equal(result.value.below_confident.residues, 0);
  assert.equal(result.value.at_positions[0].band, "very high");
  assert.equal(result.value.at_positions[1].plddt, null);
  assert.match(result.value.at_positions[1].note, /not in the model/);
  assert.match(result.value.note, /not accuracy/);
});

test("a model file with no readable confidence is a refusal, not an empty record", async () => {
  const { client } = stubClient({ "/api/prediction/": alphafoldMeta, "model_v6.pdb": "HEADER\nEND\n" });
  const tools = F.compose({ tools: baseTools(), client });
  const result = await run(tools, "alphafold_model", { accession: "P16152" });
  assert.equal(result.ok, false);
  assert.equal(result.value, null);
  assert.equal(result.refusal_kind, "unreadable");
});

test("a model file served from somewhere else is not fetched", async () => {
  const meta = [Object.assign({}, alphafoldMeta[0], { pdbUrl: "https://example.invalid/model.pdb" })];
  const { client, asked } = stubClient({ "/api/prediction/": meta });
  const tools = F.compose({ tools: baseTools(), client });
  const result = await run(tools, "alphafold_model", { accession: "P16152" });
  assert.equal(result.ok, false);
  assert.match(result.refusal, /will not fetch/);
  assert.equal(asked.length, 1);
});

// ---- Rhea -----------------------------------------------------------------

test("a reaction says it is about chemistry and not about any protein", async () => {
  const { client, asked } = stubClient({ "/rhea?query=": rheaBody });
  const tools = F.compose({ tools: baseTools(), client });
  const result = await run(tools, "rhea_reaction", { query: "1.1.1.184" });
  assert.ok(result.ok, result.refusal);
  assert.equal(result.value.claim_kind, "reaction_annotation");
  assert.match(result.value.claim, /says nothing about any protein/);
  assert.equal(result.value.reactions[0].rhea_id, "RHEA:19257");
  assert.deepEqual(result.value.reactions[0].ec_numbers, ["1.1.1.184", "1.1.1.189"]);
  assert.equal(result.value.reactions[0].participants_chebi.length, 3);
  assert.match(decodeURIComponent(asked[0]), /query=ec:1\.1\.1\.184/);
});

// ---- conservation ---------------------------------------------------------

test("conservation needs the aligner and says so rather than guessing", async () => {
  const { client, asked } = stubClient({ "/uniprotkb/": uniprotEntryBody });
  const tools = F.compose({ tools: baseTools(), client });
  const result = await run(tools, "conservation_profile", { accessions: "P16152,P07327" });
  assert.equal(result.ok, false);
  assert.equal(result.refusal_kind, "no_engine");
  assert.equal(asked.length, 0, "no sequence is fetched when it could not be used");
});

test("each homolog is aligned to the reference and read back onto its numbering", async () => {
  const sequences = { P16152: "MKTAY", P07327: "MKTGY", Q9BTZ2: "MGTAY" };
  const { client } = stubClient({ "/uniprotkb/": null }, {
    client: {
      fetch: async (url) => {
        const accession = Object.keys(sequences).find((key) => url.includes(key));
        if (!accession) return { ok: false, status: 404, async text() { return ""; } };
        return { ok: true, status: 200, async text() { return JSON.stringify({ primaryAccession: accession, sequence: { value: sequences[accession], length: sequences[accession].length } }); } };
      },
    },
  });
  const aligned = [];
  const tools = F.compose({
    tools: baseTools({
      toolNames: () => ["reference_summary", "align_sequences"],
      execute: async (call) => {
        aligned.push(call.arguments);
        return { tool: "align_sequences", ok: true, value: {
          aligned_a: call.arguments.sequence_a, aligned_b: call.arguments.sequence_b,
          identical_columns: [...call.arguments.sequence_a].filter((residue, index) => residue === call.arguments.sequence_b[index]).length,
          aligned_pair_columns: call.arguments.sequence_a.length,
        } };
      },
    }),
    client,
  });
  const result = await run(tools, "conservation_profile", { accessions: "P16152, P07327 ,Q9BTZ2", positions: "2,4" });
  assert.ok(result.ok, result.refusal);
  assert.equal(result.value.claim_kind, "computed_here");
  assert.equal(aligned.length, 2);
  assert.equal(result.value.reference.accession, "P16152");
  assert.equal(result.value.homologs.length, 2);
  assert.equal(result.value.homologs[0].identity_percent, 80);
  const byPosition = Object.fromEntries(result.value.profile.map((column) => [column.position, column]));
  assert.equal(byPosition[2].residue, "K");
  assert.equal(byPosition[2].identity_percent, 50);
  assert.deepEqual(byPosition[2].replacements, [{ residue: "G", homologs: 1 }]);
  assert.equal(byPosition[4].identity_percent, 50);
  assert.match(result.value.claim, /only the homologs named/);
  assert.match(result.value.method, /not a profile from a curated multiple alignment/);
});

test("a gap in a homolog is counted as a gap, never as a difference", () => {
  const columns = F.profileFrom({ accession: "X", sequence: "MKTAY" }, [
    { aligned_reference: "MKTAY", aligned_homolog: "MK-AY" },
  ]);
  assert.equal(columns[2].homologs_gapped, 1);
  assert.equal(columns[2].homologs_aligned, 0);
  assert.equal(columns[2].identity_percent, null);
  assert.equal(columns[0].identity_percent, 100);
});

test("one accession, or nine, is refused with the reason", async () => {
  const { client } = stubClient({});
  const tools = F.compose({ tools: baseTools({ toolNames: () => ["align_sequences"] }), client });
  const lonely = await run(tools, "conservation_profile", { accessions: "P16152" });
  assert.match(lonely.refusal, /at least two/);
  const crowd = await run(tools, "conservation_profile", { accessions: Array.from({ length: 9 }, (_, index) => `P1615${index}`).join(",") });
  assert.match(crowd.refusal, /At most 8/);
});

// ---- failing loudly -------------------------------------------------------

test("a resource that cannot be reached produces a refusal naming it, and no record", async () => {
  const { client } = stubClient({ "/uniprotkb/P16152.json": new Error("connection reset") });
  const tools = F.compose({ tools: baseTools(), client });
  const result = await run(tools, "uniprot_entry", { accession: "P16152" });
  assert.equal(result.ok, false);
  assert.equal(result.value, null);
  assert.equal(result.refusal_kind, "unreachable");
  assert.match(result.refusal, /UniProtKB could not be reached/);
});

test("a resource with no such entry says so, and is not confused with a failure", async () => {
  const { client } = stubClient({ "/uniprotkb/P16152.json": 404 });
  const tools = F.compose({ tools: baseTools(), client });
  const result = await run(tools, "uniprot_entry", { accession: "P16152" });
  assert.equal(result.refusal_kind, "not_found");
  assert.match(result.refusal, /holds no such entry/);
});

test("a server error carries its status through", async () => {
  const { client } = stubClient({ "/interpro/api/": 503 });
  const tools = F.compose({ tools: baseTools(), client });
  const result = await run(tools, "interpro_domains", { accession: "P16152" });
  assert.equal(result.refusal_kind, "http_error");
  assert.match(result.refusal, /InterPro answered HTTP 503/);
});

test("an answer that is not JSON is a refusal, not a half-read record", async () => {
  const { client } = stubClient({ "/uniprotkb/P16152.json": "<html>maintenance</html>" });
  const tools = F.compose({ tools: baseTools(), client });
  const result = await run(tools, "uniprot_entry", { accession: "P16152" });
  assert.equal(result.refusal_kind, "unreadable");
  assert.match(result.refusal, /not JSON/);
});

test("JSON of a shape this page does not know is refused rather than half-read", async () => {
  const { client } = stubClient({ "/uniprotkb/P16152.json": { unexpected: true } });
  const tools = F.compose({ tools: baseTools(), client });
  const result = await run(tools, "uniprot_entry", { accession: "P16152" });
  assert.equal(result.refusal_kind, "unreadable");
});

test("with downloads off nothing is asked, and the refusal says how to turn them on", async () => {
  const { client, asked } = stubClient({ "/uniprotkb/P16152.json": uniprotEntryBody }, { downloads: false });
  const tools = F.compose({ tools: baseTools(), client });
  const result = await run(tools, "uniprot_entry", { accession: "P16152" });
  assert.equal(result.refusal_kind, "downloads_off");
  assert.match(result.refusal, /Turn them on/);
  assert.equal(asked.length, 0);
});

test("a host outside the list is never read", async () => {
  const { client, asked } = stubClient({});
  await assert.rejects(() => client.json("example.invalid", "/anything"), /not a host this page reads from/);
  assert.equal(asked.length, 0);
});

test("a body past the ceiling is refused instead of being read into the tab", async () => {
  const { client } = stubClient({ "/uniprotkb/P16152.json": "x".repeat(64) }, { client: { maxBytes: 16 } });
  const tools = F.compose({ tools: baseTools(), client });
  const result = await run(tools, "uniprot_entry", { accession: "P16152" });
  assert.equal(result.refusal_kind, "too_large");
});

test("the same URL is read once per tab", async () => {
  const { client, asked } = stubClient({ "/uniprotkb/P16152.json": uniprotEntryBody });
  const tools = F.compose({ tools: baseTools(), client });
  await run(tools, "uniprot_entry", { accession: "P16152" });
  await run(tools, "uniprot_entry", { accession: "P16152" });
  assert.equal(asked.length, 1);
  assert.equal(client.cached(), 1);
});

// ---- arguments ------------------------------------------------------------

test("an accession that is not one is refused before anything is fetched", async () => {
  const { client, asked } = stubClient({ "/uniprotkb/": uniprotEntryBody });
  const tools = F.compose({ tools: baseTools(), client });
  const result = await run(tools, "uniprot_entry", { accession: "not-an-accession" });
  assert.equal(result.refusal_kind, "bad_argument");
  assert.match(result.refusal, /uniprot_search/);
  assert.equal(asked.length, 0);
});

test("an isoform suffix is read as its parent accession", async () => {
  const { client, asked } = stubClient({ "/uniprotkb/P16152.json": uniprotEntryBody });
  const tools = F.compose({ tools: baseTools(), client });
  const result = await run(tools, "uniprot_entry", { accession: "P16152-2" });
  assert.ok(result.ok, result.refusal);
  assert.match(asked[0], /P16152\.json/);
});

test("an argument the tool does not have is named, with the ones it does", async () => {
  const { client } = stubClient({});
  const tools = F.compose({ tools: baseTools(), client });
  const result = await run(tools, "uniprot_entry", { acc: "P16152" });
  assert.match(result.refusal, /no argument "acc"/);
  assert.match(result.refusal, /accession, include_sequence/);
});

test("a non-string argument and an over-long one are both refused", async () => {
  const { client } = stubClient({});
  const tools = F.compose({ tools: baseTools(), client });
  assert.match((await run(tools, "uniprot_entry", { accession: 16152 })).refusal, /must be strings/);
  assert.match((await run(tools, "uniprot_search", { query: "a".repeat(600) })).refusal, /character limit/);
});

test("a size outside the range is refused with the range", async () => {
  const { client } = stubClient({ "/uniprotkb/search": searchBody });
  const tools = F.compose({ tools: baseTools(), client });
  assert.match((await run(tools, "uniprot_search", { query: "ec:1.1.1.1", size: "99" })).refusal, /from 1 to 25/);
});

// ---- citation -------------------------------------------------------------

test("every record is registered as a computed row and carries its own citation", async () => {
  const { client } = stubClient({ "/uniprotkb/P16152.json": uniprotEntryBody });
  const base = baseTools();
  const tools = F.compose({ tools: base, client });
  const result = await run(tools, "uniprot_entry", { accession: "P16152" });
  const cite = result.value.cite;
  assert.equal(cite.artifact, "framework_record");
  assert.equal(cite.method, "read");
  assert.match(cite.sha256, /^[0-9a-f]{64}$/);
  const row = base.rows.get(`framework_record/${cite.row}`);
  assert.ok(row, "the row the citation names must exist");
  assert.equal(row.sha256, cite.sha256);
  assert.equal(row.fields["entry.length"], 277);
  assert.ok(row.field_names.includes("sites.0.start"));
  assert.ok(!row.field_names.includes("cite"), "provenance is not a field a number can cite");
});

test("framework_record is a computed artifact the citation guard knows", () => {
  const tools = require("../web/reference-tools.js");
  assert.ok(String(tools.create.toString()).length > 0);
  const source = require("node:fs").readFileSync(require("node:path").join(__dirname, "../web/reference-tools.js"), "utf8");
  assert.match(source, /COMPUTED_ARTIFACTS = Object\.freeze\(\[[^\]]*'framework_record'/);
});

// ---- fitting --------------------------------------------------------------

test("a record too large for the loop is shortened, and counts what it left out", () => {
  const value = { claim_kind: "curated_annotation", items: Array.from({ length: 400 }, (_, index) => ({ index, text: "a".repeat(60) })) };
  const fitted = F.fit(value, 2000);
  assert.ok(JSON.stringify(fitted).length <= 2200);
  assert.ok(fitted.items.length < 400);
  assert.equal(fitted.items.length + fitted.items_not_listed, 400);
  assert.match(fitted.shortened, /fewer items are listed/);
});

test("a record that cannot be shortened enough is refused rather than cut mid-record", () => {
  assert.throws(() => F.fit({ text: "a".repeat(9000) }, 1000), /too large to pass on/);
});

// ---- the router without a model -------------------------------------------

test("an accession or an EC number in the question picks the tool that reads it", () => {
  const found = F.planFramework("What does P16152 look like, and what is its domain architecture?");
  assert.deepEqual(found.calls.map((call) => call.interface), ["uniprot_entry", "interpro_domains"]);
  const reaction = F.planFramework("Which reviewed enzymes carry EC 1.1.1.184?");
  assert.deepEqual(reaction.calls.map((call) => call.interface), ["rhea_reaction", "uniprot_search"]);
  const nothing = F.planFramework("make me an enzyme");
  assert.equal(nothing.calls.length, 0);
  assert.match(nothing.notes[0], /No UniProtKB accession/);
});

test("the composed router keeps what the tools underneath it found", () => {
  const { client } = stubClient({});
  const tools = F.compose({ tools: baseTools({ plan: () => ({ calls: [{ interface: "reference_summary" }], notes: ["base note"] }) }), client });
  const plan = tools.plan("tell me about P16152");
  assert.deepEqual(plan.calls.map((call) => call.interface), ["reference_summary", "uniprot_entry"]);
  assert.ok(plan.notes.includes("base note"));
});

// ---- the cards ------------------------------------------------------------

const cards = () => UI.create({ document: documentShim });

test("a failed result and an unknown kind draw nothing", () => {
  const ui = cards();
  assert.equal(ui.card({ ok: false, value: null, visual: { kind: "confidence" } }), null);
  assert.equal(ui.card({ ok: true, value: {}, visual: { kind: "nothing-like-this" } }), null);
  assert.equal(ui.card(null), null);
});

test("the confidence card says PREDICTED MODEL on its face and offers the numbers as a table", async () => {
  const { client } = stubClient({ "/api/prediction/": alphafoldMeta, "model_v6.pdb": modelFile([98, 60, 55, 97, 96]) });
  const tools = F.compose({ tools: baseTools(), client });
  const result = await run(tools, "alphafold_model", { accession: "P16152" });
  const node = cards().card(result);
  assert.ok(node);
  assert.match(node.text, /PREDICTED MODEL/);
  assert.match(node.text, /AlphaFold DB/);
  assert.match(node.text, /very high ≥ 90/);
  assert.equal(node.byTag("polyline").length, 1);
  assert.equal(node.byClass("fw-span").length, 1, "the stretch below 70 is marked once");
  const table = node.byClass("fw-table")[0];
  assert.ok(table, "a chart always has a table behind it");
  assert.match(table.text, /Stretches below pLDDT 70/);
  assert.match(node.byTag("svg")[0].getAttribute("aria-label"), /Per-residue predicted confidence/);
});

test("a line breaks where the data has a hole instead of being drawn through it", () => {
  const bins = UI.reduceSeries([{ position: 1, value: 90 }, { position: 2, value: 80 }, { position: 9, value: 70 }], 1, 9, 9);
  assert.equal(bins[0].value, 90);
  assert.equal(bins[4], null);
  const runs = UI.pathRuns(bins, (column) => column, (value) => value);
  assert.equal(runs.length, 2, "two runs, because the middle is empty");
});

test("a column that holds several residues keeps the lowest, so a dip is never averaged away", () => {
  const bins = UI.reduceSeries([{ position: 1, value: 95 }, { position: 2, value: 30 }], 1, 2, 1);
  assert.equal(bins[0].value, 30);
  assert.equal(bins[0].highest, 95);
  assert.equal(bins[0].count, 2);
});

test("overlapping domains are stacked into lanes, and what will not fit is reported", () => {
  const items = Array.from({ length: 10 }, (_, index) => ({ start: 1 + index, end: 100 }));
  const laid = UI.laneLayout(items, { gap: 2, maxLanes: 3 });
  assert.equal(laid.lanes, 3);
  assert.equal(laid.rows.length, 3);
  assert.equal(laid.dropped, 7);
  const tidy = UI.laneLayout([{ start: 1, end: 10 }, { start: 30, end: 40 }], { gap: 2 });
  assert.equal(tidy.lanes, 1);
});

test("the residue axis always carries the first and the last residue", () => {
  assert.deepEqual(UI.ticksFor(277).at(0), 1);
  assert.deepEqual(UI.ticksFor(277).at(-1), 277);
  assert.deepEqual(UI.ticksFor(1), [1]);
});

test("the domain card draws one block per signature, in fixed categorical slots", async () => {
  const { client } = stubClient({ "/interpro/api/": interproBody });
  const tools = F.compose({ tools: baseTools(), client });
  const node = cards().card(await run(tools, "interpro_domains", { accession: "P16152" }));
  assert.ok(node);
  assert.match(node.text, /CURATED ANNOTATION/);
  assert.equal(node.byClass("fw-block").length, 3);
  const blocks = node.byClass("fw-block");
  assert.equal(blocks.filter((block) => String(block.className).includes("fw-slot-2")).length, 1, "a domain always takes the same slot");
  assert.equal(blocks.filter((block) => String(block.className).includes("fw-slot-3")).length, 1, "a homologous superfamily always takes the same slot");
  assert.equal(blocks.filter((block) => String(block.className).includes("fw-slot-0")).length, 1, "an unclassified signature takes the hatched slot");
  assert.ok(node.byClass("fw-legend").length, "more than one type means a legend");
  assert.ok(node.byTag("title").length >= 3, "every block names itself on hover");
});

test("the site card marks inferred evidence differently from measured evidence", async () => {
  const { client } = stubClient({ "/uniprotkb/P16152.json": uniprotEntryBody });
  const tools = F.compose({ tools: baseTools(), client });
  const node = cards().card(await run(tools, "uniprot_entry", { accession: "P16152" }));
  assert.ok(node);
  const active = node.byClass("fw-site-active")[0];
  assert.ok(active);
  assert.ok(!String(active.className).includes("evidenced"), "ECO:0000250 is not experimental evidence");
  const binding = node.byClass("fw-site-bar")[0];
  assert.ok(String(binding.className).includes("evidenced"));
  assert.match(node.text, /A filled mark carries experimental evidence/);
});

test("the coverage card names every entry and what it covers", async () => {
  const { client } = stubClient({ "/pdbe/api/mappings/": sifts });
  const tools = F.compose({ tools: baseTools(), client });
  const node = cards().card(await run(tools, "pdbe_structures", { accession: "P16152" }));
  assert.ok(node);
  assert.match(node.text, /EXPERIMENTAL RECORD/);
  assert.match(node.text, /1WMA/);
  assert.match(node.text, /1.24 Å/);
  assert.equal(node.byClass("fw-block").length, 2);
});

test("the candidate card links each accession and refuses to present the order as a ranking", async () => {
  const { client } = stubClient({ "/uniprotkb/search": searchBody });
  const tools = F.compose({ tools: baseTools(), client });
  const node = cards().card(await run(tools, "uniprot_search", { query: "ec:1.1.1.184" }));
  assert.ok(node);
  const links = node.byTag("a").filter((link) => /uniprot\.org\/uniprotkb\//.test(link.getAttribute("href") || ""));
  assert.equal(links.length, 2);
  assert.equal(links[0].getAttribute("rel"), "noopener noreferrer nofollow");
  assert.match(node.text, /not a ranking of how well any of these would work/);
});

test("the reaction card shows the equation and says what kind of claim it is", async () => {
  const { client } = stubClient({ "/rhea?query=": rheaBody });
  const tools = F.compose({ tools: baseTools(), client });
  const node = cards().card(await run(tools, "rhea_reaction", { query: "1.1.1.184" }));
  assert.ok(node);
  assert.match(node.text, /NOT ABOUT ANY PROTEIN/);
  assert.match(node.text, /a secondary alcohol \+ NADP\(\+\) = a ketone/);
  assert.match(node.text, /RHEA:19257/);
});

test("the conservation card names the homologs it used and lists the variable positions", async () => {
  const sequences = { P16152: "MKTAY", P07327: "MKTGY" };
  const { client } = stubClient({}, {
    client: {
      fetch: async (url) => {
        const accession = Object.keys(sequences).find((key) => url.includes(key));
        return accession
          ? { ok: true, status: 200, async text() { return JSON.stringify({ primaryAccession: accession, sequence: { value: sequences[accession], length: 5 } }); } }
          : { ok: false, status: 404, async text() { return ""; } };
      },
    },
  });
  const tools = F.compose({
    tools: baseTools({
      toolNames: () => ["align_sequences"],
      execute: async (call) => ({ tool: "align_sequences", ok: true, value: {
        aligned_a: call.arguments.sequence_a, aligned_b: call.arguments.sequence_b,
        identical_columns: 4, aligned_pair_columns: 5 } }),
    }),
    client,
  });
  const node = cards().card(await run(tools, "conservation_profile", { accessions: "P16152,P07327" }));
  assert.ok(node);
  assert.match(node.text, /COMPUTED ON THIS DEVICE/);
  assert.match(node.text, /across 1 homolog/);
  assert.match(node.text, /Most variable positions/);
});
