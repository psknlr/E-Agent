# Framework tools: the public resources, offered to the model

E-Agent's stored reference set is small and audited. Designing an enzyme needs
more than it holds: a scaffold to start from, the family it belongs to, a
structure or a model of it, the reaction written down exactly, and some idea of
which positions tolerate change. Those live in resources that are already the
field's frameworks, and every one of them answers a browser directly.

So the page offers each as a tool the model may choose. One question can walk
the whole path — find a scaffold, read it, see its domains, find or predict its
structure, show it in 3D, measure what is conserved — and every step is drawn
in the conversation as it returns.

Nothing here is a backend. The requests go from your browser to the resource;
no key, no account, nothing from your conversation beyond the identifier being
looked up.

## The seven tools

| Tool | Resource | What it returns | Claim kind |
| --- | --- | --- | --- |
| `uniprot_search` | UniProtKB | Candidate scaffolds for an EC number, an activity, a family or an organism: accession, name, organism, length, EC, whether the entry is reviewed | `curated_annotation` |
| `uniprot_entry` | UniProtKB | One entry: sequence, length, organism, EC numbers, catalytic activities with their Rhea reactions, cofactors, and the active, binding and other sites a curator recorded — each with its evidence code | `curated_annotation` |
| `interpro_domains` | InterPro | The domain and family architecture: which Pfam, CDD, PANTHER, SUPERFAMILY and other signatures match, and over which residues | `curated_annotation` |
| `pdbe_structures` | PDBe SIFTS | The experimentally determined PDB entries for a protein, with method, resolution and the residues each covers | `experimental_record` |
| `alphafold_model` | AlphaFold DB | The predicted model and its per-residue confidence (pLDDT), read from the model file: the mean, the four published bands, and every stretch below the confident band | `predicted_model` |
| `rhea_reaction` | Rhea | The balanced equation, its ChEBI participants and the EC numbers it is linked to | `reaction_annotation` |
| `conservation_profile` | UniProtKB + this device | Per position of a reference accession: the residue, the fraction of the homologs you named that carry it, and which residues replace it. Sequences come from UniProtKB; the alignments are the project's own Needleman–Wunsch running as WebAssembly on your CPU | `computed_here` |

They compose with the tools already there. `pdbe_structures` hands a `pdb_id` to
[`structure_view`](WEB_CHAT.md#see-a-structure-in-3d), which shows that entry in
3D and measures it. `conservation_profile` calls `align_sequences`, one of the
[compute agents](ENGINE.md), so the alignment is the project's own code and not
a second implementation.

## Claim kinds

The one rule that governs all of it is the rule the connector registry exists to
enforce: **a record says exactly what its resource says, and no more.** Rhea
defines a reaction and says nothing about any protein; UniProt records that
somebody curated something, and its evidence code says whether an experiment
backs it; AlphaFold predicts. Conflating those is the failure mode this project
is built to prevent, so every result carries a `claim_kind`, and the model is
told in its system prompt what each one licenses:

| Kind | What it licenses |
| --- | --- |
| `experimental_record` | An experiment determined this. It does not say the protein works in your conditions. |
| `curated_annotation` | A curator recorded this about this protein. Read its evidence code: an `ECO:0000269` is experimental, an `ECO:0000250` or `ECO:0000256` is inferred and nobody measured it. |
| `reaction_annotation` | This defines a chemical transformation. It says nothing about any protein, and naming it is not evidence that any enzyme catalyses it. |
| `predicted_model` | A model predicted this. Nobody measured it. A high confidence score is still a prediction. |
| `computed_here` | This browser computed it from the inputs named, which are listed so the arithmetic can be repeated. |

The system prompt adds: *never promote a kind.* An AlphaFold model is not a
structure anyone solved, at any pLDDT. An annotation inferred from similarity is
not a measurement.

## What these tools will not do

- **They do not score or rank a design.** There is no weighted total anywhere,
  not even inside a sort key. The evidence comes back; the reasoning is the
  model's, in the open, where you can disagree with it. A `uniprot_search`
  result says in as many words that the order is UniProtKB's relevance ranking
  of a text query, not a ranking of how well any candidate would work.
- **They do not fill a gap.** A resource that is unreachable, that holds no such
  entry, or that answers with something the parser does not recognise produces a
  refusal naming the resource. The model is told that a refusal is a result and
  that it may not supply a record from memory in its place.
- **They do not interpolate.** A position a resource does not cover is a gap in
  the chart, not a line drawn through it.
- **They do not invent a host.** Only `rest.uniprot.org`, `www.ebi.ac.uk`,
  `alphafold.ebi.ac.uk` and `www.rhea-db.org` are read, and a URL served from
  anywhere else — even one a resource itself names — is refused.

## Limits

| | |
| --- | --- |
| Silence before a request is abandoned | 120 s for a provider call, 45 s for a resource; the clock restarts whenever bytes arrive, so a slow answer is not a stalled one |
| One JSON answer | 8 MB |
| One AlphaFold model file | 96 MB |
| Result passed to the model | fitted under 7400 bytes; the longest list is halved until it fits and a `*_not_listed` count records what went |
| Accessions in one conservation profile | 2 to 8, each at most 2400 residues |
| Same URL in one tab | read once |

Downloads obey the same switch the structure views do — *Let agents download
public structures* in the **Structures** panel. With it off, nothing is
requested and the refusal says so.

## Citations

Every record is registered as a computed row under the `framework_record`
artifact and comes back with its own `cite`. A number quoted from one is cited
like any other number in E-Agent:

```
[cite artifact=framework_record sha256=<digest> row=<row> field=<field path> method=read]
```

where the field path is the number's path in the result —
`entry.length`, `confidence.mean_plddt`, `structures.0.resolution_angstrom`,
`profile.0.identity_percent`. The citation guard checks the number the model
wrote against the number in the row, so a figure that contradicts the record is
caught before you read it. A list item is written by its number
(`structures.0.resolution_angstrom`), never in brackets, because a citation ends
at the first `]`; a citation to a field the record does not have is refused with
the nearest names it does have.

## What you see

Each result is drawn as a card as soon as it returns, while the model is still
working:

- **Candidates** — a table of scaffolds, each accession a link, with the note
  about what the order is and is not.
- **Recorded sites** — the chain as a bar with every curated site on it. A
  diamond is an active site, a bar a binding site or domain, a tick any other
  recorded site. A filled mark carries experimental evidence; an outline is
  inferred. Active sites are labelled on the chart.
- **Domain architecture** — one block per signature, stacked into lanes so
  nothing overlaps, coloured by entry type in a fixed order, with a legend and
  the full list in a table.
- **Experimental structures** — one lane per PDB entry, each bar covering the
  residues of the UniProt sequence that entry actually holds, labelled with its
  resolution.
- **Predicted confidence** — pLDDT per residue as a line on the full 0–100
  scale, with the published band boundaries drawn as rules and named down the
  right, an amber strip under every stretch below 70, and the stretch table
  behind it. The card is headed **PREDICTED MODEL — NOT A MEASUREMENT**.
- **Conservation** — identity per position of the reference, with the positions
  you asked about marked by residue and number, and the most variable positions
  in a table with what replaces them.
- **Reaction** — the equation, its Rhea id, its EC numbers and its ChEBI
  participants.

Colour never carries meaning alone. Every band, lane and series is named in
text, each chart has a table behind it, and the categorical colours were checked
with the data-visualisation validator against the chart surface in both the
light and the dark palette: all inside the lightness band, above the chroma
floor, at least 3:1 contrast, and the closest adjacent pair 17.2 ΔE under
deuteranopia. The unclassified slot is hatched rather than coloured, so it reads
in print and under forced colours.

## Asking for them

A model chooses these tools itself; its system prompt tells it when each one
fits and in what order they usually go. Ask in the ordinary way:

- “Find reviewed carbonyl reductases with EC 1.1.1.184 and compare their lengths.”
- “What does UniProt record about P16152, and which of its sites were actually measured?”
- “Does P16152 have an experimental structure? Show me the best one in 3D.”
- “Which parts of the AlphaFold model of P16152 are too uncertain to design into?”
- “Across P16152, O75828 and Q3SZD7, which positions never change?”

**Run in browser** (no model, no key) matches an accession or an EC number in
your question to the tool that reads it: a UniProt accession fetches the entry,
and adding “domains”, “structure” or “confidence” to the question adds that
tool. It matches identifiers; it does not interpret free text the way a model
does.
