"""Read coordinate files natively and print what the browser reader must match.

Reads a JSON object on stdin:

    {"files": [[pdb_id, path], ...],
     "pockets": [[pdb_id, chain, resname, resseq, radius, altloc or null], ...]}

and writes, for each file, every atom (label, element, coordinates, occupancy,
B-factor, HETATM flag), the parse notes and the models present; the same file
written back out as PDB text by ``write_pdb``, so the browser's PDB reader can
be checked on it too; the reaction geometry of each conformer that the
committed binding for that entry names; and the residues of each requested
pocket. The Node test computes the same in the browser code and compares.
"""

import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "src"))

from eagent.eval.kred_complexes import load_bindings, select_conformer  # noqa: E402
from eagent.eval.kred_reference import default_reference_dir  # noqa: E402
from eagent.science.geometry import (  # noqa: E402
    burgi_dunitz_angle, hydride_transfer_distance, pocket_shell,
)
from eagent.science.structure_io import read_pdb, read_structure, write_pdb  # noqa: E402


def atoms_of(structure):
    return [[a.label(), a.element, a.x, a.y, a.z, a.occupancy, a.bfactor_or_plddt, a.is_hetatm]
            for a in structure.atoms()]


def residue(structure, spec):
    for res in structure.residues():
        if (res.chain, res.resname, res.resseq, res.icode.strip()) == \
                (spec["chain"], spec["resname"], spec["resseq"], spec.get("icode", "")):
            return res
    raise LookupError(f"{spec} is not in {structure.structure_id}")


def reaction(structure, binding):
    out = []
    for conformer in list(binding.conformers) or [None]:
        model = select_conformer(structure, conformer)
        cofactor = residue(model, binding.cofactor)
        substrate = residue(model, binding.substrate)
        donor = cofactor.atom(binding.cofactor_atoms["hydride_donor_C4"])
        carbon = substrate.atom(binding.substrate_atoms["electrophile"])
        oxygen = substrate.atom(binding.substrate_atoms["carbonyl_O"])
        out.append({"conformer": conformer,
                    "donor": donor.label(), "carbon": carbon.label(), "oxygen": oxygen.label(),
                    "distance": hydride_transfer_distance(donor, carbon),
                    "angle": burgi_dunitz_angle(donor, carbon, oxygen)})
    return out


def main() -> None:
    request = json.load(sys.stdin)
    bindings = load_bindings(default_reference_dir())
    structures, out = {}, {"files": {}, "pockets": []}
    for pid, path in request.get("files", []):
        structure = read_structure(path, structure_id=pid)
        structures[pid] = structure
        pdb_text = write_pdb(structure)
        binding = bindings.get(pid)
        out["files"][pid] = {
            "atoms": atoms_of(structure),
            "notes": list(structure.parse_notes),
            "models": list(structure.models_present),
            "pdb_text": pdb_text,
            "pdb_atoms": atoms_of(read_pdb(pdb_text, structure_id=pid)),
            "reaction": reaction(structure, binding) if binding and binding.complete else [],
        }
    for pid, chain, resname, resseq, radius, altloc in request.get("pockets", []):
        model = select_conformer(structures[pid], altloc)
        centre = residue(model, {"chain": chain, "resname": resname, "resseq": resseq})
        shell = pocket_shell(model, centre.atoms, 0.0, radius, include_water=True, include_hetatm=True)
        out["pockets"].append(sorted(str(r) for r in shell))
    json.dump(out, sys.stdout)


if __name__ == "__main__":
    main()
