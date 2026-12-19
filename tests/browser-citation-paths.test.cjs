"use strict";

// What a citation can point at, and what a number written beside one is checked
// against. These pin the failure that refused a whole correct answer: a model
// that wrote every citation the way the prompt told it to was told 37 of them
// were broken, because the published bundle spelled list items one way
// (entries[0].pdb_id) and a citation, which ends at its first "]", can only
// carry the other (entries.0.pdb_id), because a number the page's own notes
// print could not be quoted, and because five citations with a wrong prefix said
// only that they were broken.

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
if (!globalThis.crypto) globalThis.crypto = crypto.webcrypto;
const Reference = require("../web/reference-tools.js");

const project = path.resolve(__dirname, "..");
const bundle = JSON.parse(fs.readFileSync(path.join(project, "web/reference-data.json"), "utf8"));
const recorded = JSON.parse(fs.readFileSync(path.join(__dirname, "fixtures/guard/6ZZO-structure-view.json"), "utf8"));
const replyOf = require("./fixtures/guard/minimax-m3-6zzo-reply.cjs");
const plain = (value) => JSON.parse(JSON.stringify(value));
const digest = "ab".repeat(32);

// A runtime holding one computed result, cited with the guard's own spelling.
function holding(value, { artifact = "framework_record", row = "row-1", reference = bundle } = {}) {
  const tools = Reference.create(reference);
  tools.registerComputed(artifact, row, Reference.describe(value, digest));
  const cite = (field, method = "read") => `[cite artifact=${artifact} sha256=${digest} row=${row} field=${field} method=${method}]`;
  return { tools, cite, check: (text) => tools.inspect(text) };
}

// ---- the page's recorded failure ---------------------------------------------
function recordedRun() {
  const tools = Reference.create(bundle);
  const { cite, ...value } = recorded;
  tools.registerComputed(cite.artifact, cite.row, Reference.describe(value, cite.sha256));
  return { tools, reply: replyOf({ reference: bundle.reference_digest, view: recorded }) };
}

test("the 6ZZO answer the page refused is refused for the five citations that are wrong, and for nothing else", () => {
  const { tools, reply } = recordedRun();
  const report = tools.inspect(reply);
  // The page refused this with "4 verified, 0 declared but unchecked, 0 uncited,
  // 37 broken citation(s)". 32 of the 37 were not the model's: list items the
  // bundle named with brackets, two whole lists, and three numbers written in
  // notes that nothing could check them against.
  assert.deepEqual(report.uncited_quantities, []);
  assert.deepEqual(report.verified_quantities, ["1.28 Å", "3.449 Å", "81.61 °", "2.36 Å", "107 °", "0.986", "0.909", "0.5"]);
  assert.equal(report.broken_citations.length, 5);
  assert.equal(report.summary, "8 verified, 0 declared but unchecked, 0 uncited, 5 broken citation(s)");
  // The five wrote model.ligands where the result holds ligands. Each says so.
  for (const message of report.broken_citations) assert.match(message, /there is no field “model\.ligands[^”]*”; did you mean “ligands[^”]*”\?/, message);
  assert.deepEqual(report.broken_citations.map((message) => /did you mean “([^”]+)”/.exec(message)[1]).sort(),
    ["ligands", "ligands", "ligands.0.residue", "ligands.4.lowest_occupancy", "ligands.4.residue"]);
});

test("the same answer, with the prefix the five citations did not need, passes whole", () => {
  const { tools, reply } = recordedRun();
  const report = tools.inspect(reply.replaceAll("field=model.ligands", "field=ligands"));
  assert.equal(report.clean, true, report.summary + JSON.stringify(report.broken_citations));
  assert.equal(report.summary, "13 verified, 0 declared but unchecked, 0 uncited, 0 broken citation(s)".replace("13", String(report.verified_quantities.length)));
  assert.deepEqual(report.uncited_quantities, []);
});

// ---- one spelling, which a citation can carry ---------------------------------
test("no name the bundle offers for citation holds a character that ends one", () => {
  let names = 0, containers = 0;
  for (const artifact of Object.values(bundle.citation_rows)) {
    for (const row of Object.values(artifact)) {
      for (const name of [...row.field_names, ...row.containers]) {
        assert.doesNotMatch(name, /[\[\]]/, `${name} cannot be written inside a citation`);
        names += name === name ? 1 : 0;
      }
      containers += row.containers.length;
    }
  }
  assert.ok(names > 8000 && containers > 700, "it checked the whole bundle, not a sample");
});

test("a list item is cited by its number, and the bracketed spelling is told how to be written", () => {
  const { check, cite } = holding({ entries: [{ pdb_id: "1IPF", resolution: 2.0 }, { pdb_id: "2AE2", resolution: 1.5 }] });
  assert.equal(check(`The second entry is resolved to 1.5 Å ${cite("entries.1.resolution")}.`).clean, true);
  assert.equal(check(`The first entry is 1IPF ${cite("entries.0.pdb_id")}.`).clean, true);
  const bracketed = check(`The second entry is resolved to 1.5 Å ${cite("entries[1].resolution")}.`);
  assert.equal(bracketed.clean, false);
  assert.match(bracketed.broken_citations.join(), /a citation ends at the first “\]”, so write a list item by its number after a dot \(entries\.0\), never in brackets/);
  assert.deepEqual(bracketed.uncited_quantities, ["1.5 Å"], "the number is left without a citation, which is what it is");
});

// ---- parts of a result --------------------------------------------------------
test("a citation may name a part of a result for a claim that is not a number", () => {
  const { check, cite } = holding({ ligands: [{ residue: "A/NAD301" }, { residue: "B/NAD301" }], notes: [] });
  assert.equal(check(`NAD is modelled in every chain ${cite("ligands")}.`).clean, true);
  assert.equal(check(`The first ligand is NAD ${cite("ligands.0")}.`).clean, true);
  assert.equal(check(`There are none ${cite("notes")}.`).clean, true, "an empty list is a part of the result too");
  assert.match(check(`NAD is modelled ${cite("ligand")}.`).broken_citations.join(), /there is no field “ligand”; did you mean “ligands”\?/);
});

test("a number is backed by a part of a result only when exactly one number is in it", () => {
  const { check, cite } = holding({ score: { value: 0.91 }, pair: { low: 0.1, high: 0.9 }, nothing: { label: "none" } });
  assert.equal(check(`The score is 0.91 ${cite("score")}.`).clean, true, "one number under it: that one");
  const wrong = check(`The score is 0.5 ${cite("score")}.`);
  assert.match(wrong.broken_citations.join(), /“score\.value” is 0\.91 in the reference, not 0\.5/);
  const several = check(`The bound is 0.9 ${cite("pair")}.`);
  assert.equal(several.clean, false);
  assert.match(several.broken_citations.join(), /“pair” holds 2 values \(“pair\.low”, “pair\.high”\); cite the one this number came from/);
  assert.match(check(`The count is 3 ${cite("nothing")}.`).broken_citations.join(), /“nothing” holds no number, so it backs none/);
});

test("a whole list of one number backs it, and the 6ZZO ligand RSCC is such a list", () => {
  const tools = Reference.create(bundle);
  const row = bundle.citation_rows.kred_reference["6ZZO"];
  assert.equal(row.fields["ligand_rscc.0"], 0.909);
  assert.ok(row.containers.includes("ligand_rscc"));
  const cite = (field) => `[cite artifact=kred_reference sha256=${bundle.reference_digest} row=6ZZO field=${field} method=read]`;
  assert.equal(tools.inspect(`The ligand RSCC is 0.909 ${cite("ligand_rscc")}.`).clean, true);
  assert.equal(tools.inspect(`The ligand RSCC is 0.909 ${cite("ligand_rscc.0")}.`).clean, true);
  assert.equal(tools.inspect(`The ligand RSCC is 0.91 ${cite("ligand_rscc")}.`).clean, true, "rounded at the author's precision, as for any field");
  assert.equal(tools.inspect(`The ligand RSCC is 0.9 ${cite("ligand_rscc")}.`).clean, true);
  assert.equal(tools.inspect(`The ligand RSCC is 0.808 ${cite("ligand_rscc")}.`).clean, false);
});

test("a withheld value still backs no number, whether it is named or contained", () => {
  const { check, cite } = holding({ measured: null, group: { only: null } });
  assert.match(check(`It is 0 mM ${cite("measured")}.`).broken_citations.join(), /“measured” is withheld in the reference \(it holds no value\), so it backs no number/);
  assert.match(check(`It is 0 mM ${cite("group")}.`).broken_citations.join(), /“group\.only” is withheld/);
});

// ---- a number quoted from text ------------------------------------------------
const NOTE = "B302 alt A preferred conditionally; alt B Ser148 clash 2.36 A. Shared EDS fit, each occupancy 0.5. Not an NADH Michaelis complex.";
const ANGLE = "donor-C=O angle; the small-molecule expectation is 105-107 degrees (Burgi, Dunitz and Shefter, J. Am. Chem. Soc. 95 (1973) 5065), an expectation and not a cutoff";

test("a number a note writes is backed as a quotation of it", () => {
  const { check, cite } = holding({ note: NOTE, angle: ANGLE });
  for (const quoted of ["2.36 Å", "2.36 A", "2.36 angstroms", "0.5", "0.50 "].slice(0, 4)) {
    const report = check(`${quoted} ${cite("note")}`);
    assert.equal(report.clean, true, quoted + JSON.stringify(report.broken_citations));
  }
  // A range writes its unit once, after its second number, and it is the unit of both.
  for (const quoted of ["107 °", "107 degrees", "105 degrees", "105°"]) {
    assert.equal(check(`${quoted} ${cite("angle")}`).clean, true, quoted);
  }
  assert.equal(check(`105 Å ${cite("angle")}`).clean, false, "the unit of the range is degrees");
  assert.equal(check(`105 ${cite("angle")}`).clean, true, "with no unit written there is none to compare");
});

test("a quotation is not a rounding, a longer number, another unit or another number", () => {
  const { check, cite } = holding({ note: NOTE, angle: ANGLE });
  const refused = (text) => { const report = check(text); assert.equal(report.clean, false, text); return report.broken_citations.join(); };
  assert.match(refused(`2.4 Å ${cite("note")}`), /is text, which backs a number only as a quotation: it must write 2\.4 Å itself, to no more digits than it gives, and never as a zero/);
  refused(`2.360 Å ${cite("note")}`);
  refused(`2.3 Å ${cite("note")}`);
  refused(`2.36 nm ${cite("note")}`);
  refused(`2.36 percent ${cite("note")}`);
  refused(`3 Å ${cite("note")}`);
  // An identifier is not a number, whatever digits it holds.
  refused(`148 Å ${cite("note")}`);
  refused(`302 Å ${cite("note")}`);
  // A dash between two numbers is not a minus on the second.
  refused(`-107 degrees ${cite("angle")}`);
  // The note writes 95 and 1973 in a reference: they are numbers it writes, so they are quotable, as numbers.
  assert.equal(check(`1973 ${cite("angle")}`).clean, true);
});

test("a number a sentence writes with no unit does not back the same number written with one", () => {
  // "a score of 2.36" says nothing about angstroms. Only a unit the sentence itself
  // wrote straight after the number can be the unit of the quotation.
  const { check, cite } = holding({ bare: "the score was 2.36 overall for this pose" });
  assert.equal(check(`2.36 ${cite("bare")}`).clean, true, "the number the sentence writes, as written");
  for (const unit of ["Å", "mM", "degrees", "%"]) {
    const report = check(`2.36 ${unit} ${cite("bare")}`);
    assert.equal(report.clean, false, unit);
    assert.match(report.broken_citations.join(), /must write 2\.36 \S+ itself/, unit);
  }
});

test("a zero is never quoted: an absent value is not a measured zero", () => {
  const { check, cite } = holding({ note: "0 mM product at the detection limit; 0/0 records; 0.0 stands for nothing found" });
  for (const text of [`0 mM ${cite("note")}`, `0.0 mM ${cite("note")}`, `0 ${cite("note")}`, `0.00 ${cite("note")}`]) {
    assert.equal(check(text).clean, false, text);
  }
});

test("a sign is part of the number, and a typographic minus is a minus", () => {
  const { check, cite } = holding({ note: "the shift was -3.5 mM at the limit and +2.0 mM above it", value: -3.2 });
  assert.equal(check(`-3.5 mM ${cite("note")}`).clean, true);
  assert.equal(check(`\u22123.5 mM ${cite("note")}`).clean, true, "U+2212 reads as the minus it is");
  assert.equal(check(`3.5 mM ${cite("note")}`).clean, false, "the sign cannot be dropped");
  assert.equal(check(`+2.0 mM ${cite("note")}`).clean, true);
  assert.equal(check(`2.0 mM ${cite("note")}`).clean, true, "an unsigned number is the positive one");
  assert.equal(check(`-2.0 mM ${cite("note")}`).clean, false);
  // The same for a number the result holds.
  assert.equal(check(`-3.2 mM ${cite("value")}`).clean, true);
  assert.equal(check(`\u22123.2 mM ${cite("value")}`).clean, true);
  assert.equal(check(`3.2 mM ${cite("value")}`).clean, false, "without the minus it contradicts the value");
});

test("a text with no number in it cannot back one, and the bundle keeps no such text", () => {
  const { check, cite } = holding({ words: "no digit here", id: "Ser148 and 6ZZO and 2a" });
  assert.match(check(`3 Å ${cite("words")}`).broken_citations.join(), /“words” holds no number, so it backs none/);
  assert.match(check(`148 Å ${cite("id")}`).broken_citations.join(), /“id” holds no number, so it backs none/);
  assert.deepEqual(Object.keys(Reference.describe({ words: "no digit here", id: "Ser148 and 6ZZO and 2a", dated: "2024-01-31" }, digest).texts), ["dated"]);
  for (const artifact of Object.values(bundle.citation_rows)) {
    for (const row of Object.values(artifact)) {
      for (const text of Object.values(row.texts)) assert.match(text, /(?<![A-Za-z0-9_.])\d/, "every text kept writes a number: " + text.slice(0, 60));
    }
  }
});

test("a number quoted from text still has to sit beside its citation, and one citation backs one number", () => {
  const { check, cite } = holding({ note: NOTE });
  const two = check(`2.36 Å and 0.5 Å ${cite("note")}`);
  assert.deepEqual(two.uncited_quantities, ["2.36 Å"], "the first number has another quantity between it and the citation");
  assert.equal(check(`The clash is 2.36 Å ${cite("note")} and the occupancy 0.5 ${cite("note")}.`).clean, true);
  assert.equal(check(`The clash is 2.36 Å, and nothing cites it.`).clean, false);
});

// ---- saying what to write -----------------------------------------------------
test("a field the row does not have is answered with the nearest field it does", () => {
  const { tools } = recordedRun();
  const cite = (field) => `[cite artifact=browser_structure sha256=${recorded.cite.sha256} row=${recorded.cite.row} field=${field} method=read]`;
  const said = (field) => tools.inspect(`The pocket is 3.1 Å wide ${cite(field)}.`).broken_citations.join();
  // A prefix the result does not have.
  assert.match(said("model.focus.pocket_radius_angstrom"), /there is no field “model\.focus\.pocket_radius_angstrom”; did you mean “focus\.pocket_radius_angstrom”\?/);
  // The front of a path left off.
  assert.match(said("pocket.2.closest_angstrom"), /did you mean “focus\.pocket\.2\.closest_angstrom”\?/);
  // The right name spelled a little differently.
  assert.match(said("entry.resolution_angstroms"), /did you mean “entry\.resolution_angstrom”\?/);
  assert.match(said("Entry.Resolution_Angstrom"), /did you mean “entry\.resolution_angstrom”\?/);
  // Nothing near it: the fields it does have, from the top.
  assert.match(said("zzz"), /there is no field “zzz”; its fields begin “pdb_id”, “shown_to_user”, “source”/);
  // Every message names the citation it is about.
  assert.match(said("zzz"), new RegExp(`^3\\.1 Å|browser_structure row ${recorded.cite.row}: there is no field`));
});

test("a suggestion is never applied: the reply is refused as written", () => {
  const { tools } = recordedRun();
  const reply = `Its resolution is 1.28 Å [cite artifact=browser_structure sha256=${recorded.cite.sha256} row=${recorded.cite.row} field=model.entry.resolution_angstrom method=read].`;
  const report = tools.inspect(reply);
  assert.equal(report.clean, false);
  assert.deepEqual(report.verified_quantities, []);
  assert.match(report.broken_citations[0], /did you mean “entry\.resolution_angstrom”/);
});

test("an artifact, a row and a digest that are not there each say which", () => {
  const tools = Reference.create(bundle);
  const say = (artifact, row, sha = bundle.reference_digest) => tools.inspect(`3 records [cite artifact=${artifact} sha256=${sha} row=${row} field=x method=read]`).broken_citations.join();
  assert.match(say("kred_refrence", "structures"), /kred_refrence row structures: there is no artifact “kred_refrence”; did you mean “kred_reference”\?/);
  assert.match(say("nothing_like_it", "structures"), /there is no artifact “nothing_like_it”; the artifacts are “kred_activity”, “kred_reference”/);
  assert.match(say("kred_reference", "structurez"), /kred_reference row structurez: there is no such row; did you mean “structures”\?/);
  assert.match(say("kred_reference", "zzzzzzzz"), /kred_reference row zzzzzzzz: there is no such row; the rows of kred_reference include /);
  assert.match(say("kred_reference", "6ZZ0"), /did you mean “6ZZO”/, "a zero for the letter O: the entries one character away are offered, nearest first");
  assert.match(say("kred_reference", "structures", "ab".repeat(32)), /kred_reference row structures: the digest abababababab… is not that row’s; copy the sha256 from the result’s own "cite"/);
  assert.match(say("engine_compute", "never-ran"), /engine_compute row never-ran: there is no such row in this run; cite the row in the "cite" of a result you were given/);
  assert.match(tools.inspect(`3 records [cite artifact=kred_reference sha256=${bundle.reference_digest} row=structures field=entries method=rad]`).broken_citations.join(),
    /kred_reference row structures, field “entries”: an uncomputed derivation must first use calculate/);
});

// ---- the one description every result is given -------------------------------
test("a bundle published before containers and texts existed still loads and cites its leaves", () => {
  const old = plain(bundle);
  for (const artifact of Object.values(old.citation_rows)) for (const row of Object.values(artifact)) { delete row.containers; delete row.texts; }
  const tools = Reference.create(old);
  const cite = (field) => `[cite artifact=kred_reference sha256=${bundle.reference_digest} row=6ZZO field=${field} method=read]`;
  assert.equal(tools.inspect(`The cofactor RSCC is 0.986 ${cite("cofactor_rscc")}.`).clean, true);
  assert.match(tools.inspect(`The ligand RSCC is 0.909 ${cite("ligand_rscc")}.`).broken_citations.join(), /there is no field “ligand_rscc”; did you mean “ligand_rscc\.0”\?/);
  assert.equal(tools.inspect(`The clash is 2.36 Å ${cite("selection_notes")}.`).clean, false, "with no text kept there is nothing to quote");
  const malformed = plain(bundle);
  malformed.citation_rows.kred_reference["6ZZO"].containers = [7];
  assert.throws(() => Reference.create(malformed), /citation index is invalid/);
  malformed.citation_rows.kred_reference["6ZZO"].containers = [];
  malformed.citation_rows.kred_reference["6ZZO"].texts = { selection_notes: 4 };
  assert.throws(() => Reference.create(malformed), /citation index is invalid/);
});

test("describe names every leaf by its dotted path and keeps what a citation may point at", () => {
  const value = { a: 1, b: { c: "x 2.5 y", d: [2, { e: null }], f: "no digit" }, cite: { row: "skipped 7" }, empty: [], none: {}, flag: true, nan: Number.NaN };
  const row = Reference.describe(value, digest);
  assert.equal(row.sha256, digest);
  assert.deepEqual(plain(row.fields), { a: 1, "b.d.0": 2, "b.d.1.e": null });
  assert.deepEqual(row.field_names, ["a", "b.c", "b.d.0", "b.d.1.e", "b.f", "flag", "nan"]);
  assert.deepEqual(row.containers, ["b", "b.d", "b.d.1", "empty", "none"]);
  assert.deepEqual(plain(row.texts), { "b.c": "x 2.5 y" });
  assert.ok(Object.isFrozen(Reference.describe) === false);
});

test("a text too long to keep is left out of the row, and is not the reason the row is refused", () => {
  const long = "the shift was 2.5 " + "x".repeat(2100);
  const row = Reference.describe({ long, short: "the shift was 2.5" }, digest);
  assert.deepEqual(Object.keys(row.texts), ["short"], "no clipped copy of it is kept either");
  assert.ok(row.field_names.includes("long"), "the field can still be cited, for a claim that is not a number");
  const tools = Reference.create(bundle);
  assert.doesNotThrow(() => tools.registerComputed("framework_record", "long-1", row));
  const text = `The shift was 2.5 mM [cite artifact=framework_record sha256=${digest} row=long-1 field=long method=read].`;
  assert.match(tools.inspect(text).broken_citations.join(), /“long” holds no number, so it backs none/);
});

test("every instruction the page gives a model about citing teaches the same way to write a path", () => {
  // The prompt is what keeps a model from writing the path the wrong way at all; the
  // correction turn only repairs it afterwards. Each says a list item is written by
  // its number, that nothing goes in front of the path, and not to use brackets.
  const catalog = JSON.parse(fs.readFileSync(path.join(project, "web/agent-catalog.json"), "utf8"));
  const teaching = {
    "the reference tools": bundle.system_prompt,
    "the compute agents": require("../web/agents.js").addendum(catalog),
    "the structure view": require("../web/structure-agent.js").ADDENDUM,
    "the framework tools": require("../web/framework-tools.js").ADDENDUM,
  };
  for (const [name, text] of Object.entries(teaching)) {
    const flat = String(text).replace(/\s+/g, " ");
    assert.match(flat, /list item (?:by its number|as \[0\])/, name + ": a list item is written by its number");
    assert.match(flat, /nothing in front of it/, name + ": the path is copied as it is");
    assert.match(flat, /never (?:in brackets|ligands\[0\])|Never write a list item as \[0\]/, name + ": and never in brackets");
  }
  const flat = (text) => String(text).replace(/\s+/g, " ");
  assert.match(flat(bundle.system_prompt), /A number that appears only inside a text field, such as a note, is cited to that field/);
  assert.match(flat(teaching["the structure view"]), /A number the result gives only inside a note or a sentence is cited to that field/);
});

test("a computed row is bounded in its parts as it is in its leaves", () => {
  const tools = Reference.create(bundle);
  const row = (changes) => ({ sha256: digest, fields: {}, field_names: [], ...changes });
  assert.doesNotThrow(() => tools.registerComputed("framework_record", "ok-1", row({ containers: Array.from({ length: 8000 }, (_, i) => `c${i}`), texts: { t: "3 mM" } })));
  assert.throws(() => tools.registerComputed("framework_record", "big-1", row({ containers: Array.from({ length: 8001 }, (_, i) => `c${i}`) })), /bounded finite numeric fields/);
  assert.throws(() => tools.registerComputed("framework_record", "big-2", row({ texts: Object.fromEntries(Array.from({ length: 2001 }, (_, i) => [`t${i}`, "3"])) })), /bounded finite/);
  assert.throws(() => tools.registerComputed("framework_record", "big-3", row({ texts: { t: "3".repeat(2001) } })), /bounded finite/);
  assert.throws(() => tools.registerComputed("framework_record", "bad-1", row({ containers: [3] })), /bounded finite/);
  assert.throws(() => tools.registerComputed("framework_record", "bad-2", row({ texts: { t: 3 } })), /bounded finite/);
  assert.throws(() => tools.registerComputed("framework_record", "bad-3", row({ texts: [] })), /bounded finite/);
});

test("what the page computes in the browser is described by the same function as the bundle's rows", () => {
  // Every stored result that carries a citation, described here, must agree with
  // the row the builder (Python) made for it: the same leaves, parts and texts.
  // Two results may share a row; the row then holds both, except that a text
  // they disagree about is left out.
  const rows = {};
  for (const [name, byArguments] of Object.entries(bundle.results)) {
    for (const outcome of Object.values(byArguments)) {
      const value = outcome.value;
      if (!value || typeof value !== "object" || !value.cite || typeof value.cite !== "object") continue;
      const { artifact, row, sha256 } = value.cite;
      const described = Reference.describe(value, sha256);
      const here = (rows[`${artifact}\u0000${row}`] ||= { artifact, row, names: new Set(), containers: new Set(), texts: new Map(), tools: new Set(), fields: new Map() });
      here.tools.add(name);
      for (const field of described.field_names) here.names.add(field);
      for (const part of described.containers) here.containers.add(part);
      for (const [field, text] of Object.entries(described.texts)) {
        if (here.texts.has(field) && here.texts.get(field) !== text) here.texts.set(field, null); else if (!here.texts.has(field)) here.texts.set(field, text);
      }
      for (const [field, number] of Object.entries(described.fields)) here.fields.set(field, [...(here.fields.get(field) || []), number]);
    }
  }
  const compared = Object.values(rows);
  assert.ok(compared.length > 100, "the stored results carry citable rows");
  for (const here of compared) {
    const stored = bundle.citation_rows[here.artifact][here.row];
    const label = `${here.artifact} ${here.row} (${[...here.tools].join(", ")})`;
    assert.deepEqual([...here.names].sort(), stored.field_names, `${label}: leaves`);
    assert.deepEqual([...here.containers].sort(), stored.containers, `${label}: parts`);
    const texts = Object.fromEntries([...here.texts].filter(([, text]) => text !== null).sort(([a], [b]) => (a < b ? -1 : 1)));
    assert.deepEqual(Object.keys(stored.texts).sort(), Object.keys(texts).sort(), `${label}: texts`);
    for (const [field, text] of Object.entries(texts)) assert.equal(stored.texts[field], text, `${label}: ${field}`);
    // A number stored for a leaf is the number the result holds; a printed value
    // the audit censors is stored as withheld, and two results that disagree store none.
    for (const [field, numbers] of here.fields) {
      if (!(field in stored.fields)) { assert.ok(new Set(numbers).size > 1, `${label}: ${field} is missing without a conflict`); continue; }
      const censored = stored.fields[field] === null && field.endsWith("_as_printed");
      assert.ok(censored || numbers.every((number) => number === stored.fields[field]), `${label}: ${field}`);
    }
  }
});
