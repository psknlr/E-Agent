"use strict";

// The reply MiniMax-M3 gave to "List the audited structures and inspect 6ZZO.
// What evidence and limitations are recorded for its cofactor and ligand?", as a
// page run in the browser received it, with its citations as the model wrote
// them. It is rebuilt from the transcript that run produced: the numbers, the
// citations and the order are the recorded ones, and the guard of the time read
// this text as "4 verified, 0 declared but unchecked, 0 uncited, 37 broken
// citation(s)" -- the same count, and the same kinds, as the recording. The list
// of audited entries follows one pattern, so it is generated; the rest is
// written out. The page refused the whole answer because of those citations, not
// because of anything the model said about the structure.
//
// `reference` is the digest of the reference set the page published (every
// kred_reference row is cited with it) and `view` is the structure_view result
// the model was given (6ZZO-structure-view.json beside this file).
module.exports = function reply({ reference, view }) {
  const ref = (row, field) => `[cite artifact=kred_reference sha256=${reference} row=${row} field=${field} method=read]`;
  const bs = (field) => `[cite artifact=browser_structure sha256=${view.cite.sha256} row=${view.cite.row} field=${field} method=read]`;
  const E = (index, field = "pdb_id") => ref("structures", `entries.${index}.${field}`);
  return `Audited structures in the reference set (enzyme — PDB entry, variant):
- TR-II — 1IPF ${E(0)} (WT); 2AE2 ${E(1)} (WT).
- PaHBDH — 6ZZO ${E(2)} (WT); 6ZZP ${E(3)} (WT).
- AbHBDH — 6ZZQ ${E(4)} (WT); 6ZZS ${E(5)} (WT).
- SmBdh — 6XEW ${E(6)} (WT).
- LbADH — 1ZK4 ${E(7)} (WT); 1ZJY ${E(8)} (G37D ${E(8, "variant")}); 1ZJZ ${E(9)} (G37D ${E(9, "variant")}); 1ZK0 ${E(10)} (G37D ${E(10, "variant")}); 1ZK1 ${E(11)} (G37D ${E(11, "variant")}).
- LkKRED — 4RF2 ${E(12)} (WT); 4RF4 ${E(13)} (WT); 4RF3 ${E(14)} (A94F ${E(14, "variant")}); 4RF5 ${E(15)} (E145S ${E(15, "variant")}).
- Ssal-KRED — 1Y1P ${E(16)} (WT).
- TeSADH — 7UUT ${E(17)} (I86A ${E(17, "variant")}); 7UTC ${E(18)} (C295A ${E(18, "variant")}).

Inspection of 6ZZO ${ref("6ZZO", "pdb_id")}, the WT PaHBDH entry, is shown in the interactive view in conformer A.

Recorded evidence:
- The deposited coordinates are experimentally determined by X-ray diffraction, not a predicted model, at 1.28 Å ${bs("entry.resolution_angstrom")} ${bs("entry.predicted_model")}. The served mmCIF passed the recorded integrity check against E-Agent’s coordinate pin ${bs("source.integrity")}.
- Cofactor evidence: the audit records the cofactor state as NAD+ ${ref("6ZZO", "cofactor_state")} and the experimental state as ‘substrate + NAD+’ ${ref("6ZZO", "experimental_state")}. NAD is modelled in every chain, beginning with NAD301 in chain A ${bs("model.ligands.0.residue")} ${bs("model.ligands")}. The recorded cofactor RSCC is 0.986 ${ref("6ZZO", "cofactor_rscc")}.
- Ligand evidence: the audit identifies the bound reaction ligand as acetoacetate ${ref("6ZZO", "bound_reaction_ligand")} with CCD AAE ${ref("6ZZO", "reaction_ligand_ccds")}. The deposited model labels AAE302 as acetoacetic acid and includes it in every chain ${bs("model.ligands.4.residue")} ${bs("model.ligands")}. The recorded ligand RSCC is 0.909 ${ref("6ZZO", "ligand_rscc")}.
- The inspected pose gives a donor-to-carbonyl-carbon separation of 3.449 Å ${bs("reaction_site.donor_to_carbonyl_carbon_angstrom")} and a donor–C=O approach angle of 81.61° ${bs("reaction_site.approach_angle_degrees")}.

Recorded limitations:
- The audit assigns this entry the role ‘pose_candidate’ ${ref("6ZZO", "role")} and permits its geometry only as a ‘conditional_pose_reference’ ${ref("6ZZO", "geometry_use")}. It is therefore a candidate pose, not an established catalytically competent complex.
- The ligand is split between alternate locations A and B. The notes say B302 ${ref("6ZZO", "selection_notes")} alt A is preferred only conditionally, while alt B has a Ser148 ${ref("6ZZO", "selection_notes")} clash of 2.36 Å ${ref("6ZZO", "selection_notes")}; they share an EDS fit and each has occupancy 0.5 ${ref("6ZZO", "selection_notes")} ${bs("model.ligands.4.lowest_occupancy")}. Thus the displayed alternate is a conditional choice within a partially occupied, shared-density model.
- The entry explicitly is not an NADH Michaelis complex ${ref("6ZZO", "selection_notes")}. It is a substrate-bound NAD+ structure, so it does not itself show hydride transfer, a transition state, or product formation.
- The reaction site is rule-derived from the coordinates and has not been reviewed by a person ${bs("reaction_site.binding_status")}. The separation is a heavy-atom separation, not the path of the hydride ${bs("reaction_site.distance_meaning")}; the stated 105–107° expectation is not a cutoff ${bs("reaction_site.angle_meaning")}. The geometry therefore cannot be scored as a pass or fail. The displayed pocket list is also explicitly a scope for looking, not evidence that any listed residue is functionally important ${bs("focus.pocket_definition")}.`;
};
