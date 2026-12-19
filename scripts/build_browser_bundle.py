"""Export deterministic browser evidence by running the actual reference readers.

Run this at build time; the published chat needs no Python process. Three files
are written: the reference bundle (what the stored-evidence tools return), the
agent catalog (which compute agents exist, what each wraps, and where each of
the ten pipeline interfaces can run) and the structure pins (where each audited
coordinate file is fetched from, the SHA-256 it must hash to, and the reaction
site its committed binding names). All are generated from code and committed
data, so the page cannot describe a capability or a file the project does not
have. --check refuses a stale checked-in copy of any of them without changing it.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import math
from pathlib import Path
import re
import sys
from typing import Any, Iterator

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "src"))

from eagent.engine import static_catalog
from eagent.errors import EAgentError
from eagent.harness.llm import _readable
from eagent.harness.toolloop import SYSTEM_PROMPT, reference_tools


def canonical(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"), allow_nan=False)


#: The longest string the browser holds to check a number quoted from it. Longer
#: text is refused here, at build time, rather than clipped there.
MAX_TEXT_CHARS = 2000


def leaves(value: Any, path: str = "") -> Iterator[tuple[str, Any]]:
    """Every leaf of a reader's result with the path a citation names it by.

    A path is written the way a model writes it into ``field=``: keys joined by
    dots and a list item by its number (``entries.2.pdb_id``, ``ligand_rscc.0``).
    A citation ends at the first ``]``, so a bracketed ``entries[2]`` could never
    be written inside one: the names exported here are the only ones a citation
    can carry, and ``web/reference-tools.js`` (``describe``) derives the same
    paths for a result computed in the browser. ``cite`` is provenance, not a
    field.
    """
    if isinstance(value, dict):
        for name, item in value.items():
            if name != "cite":
                yield from leaves(item, f"{path}.{name}" if path else name)
    elif isinstance(value, list):
        for index, item in enumerate(value):
            yield from leaves(item, f"{path}.{index}" if path else str(index))
    else:
        yield path, value


def container_paths(value: Any, path: str = "") -> Iterator[str]:
    """The paths of the dicts and lists inside a result, empty ones included.

    A citation may point at a whole part of a row (``ligands``) to back a claim
    that is not a number. They are listed rather than inferred from the leaf
    names because a key may itself hold a dot or a space.
    """
    if isinstance(value, (dict, list)):
        items = ([(name, item) for name, item in value.items() if name != "cite"]
                 if isinstance(value, dict) else [(str(index), item) for index, item in enumerate(value)])
        for name, item in items:
            here = f"{path}.{name}" if path else name
            if isinstance(item, (dict, list)):
                yield here
            yield from container_paths(item, here)


def numeric_fields(value: Any, path: str = "") -> Iterator[tuple[str, Any]]:
    for name, leaf in leaves(value, path):
        if leaf is None or isinstance(leaf, (int, float)) and not isinstance(leaf, bool):
            if leaf is not None and not math.isfinite(leaf):
                raise ValueError("A reference reader returned a non-finite numeric value")
            yield name, leaf


#: A number as written in text: not part of a longer token (Ser148, 6ZZO, 2a), with
#: ASCII digits and ASCII word characters only, as ``NUMBER_TOKEN`` in
#: ``web/reference-tools.js`` reads it.
NUMBER_TOKEN = re.compile(
    r"(?<![A-Za-z0-9_.])(?:[0-9]+(?:\.[0-9]+)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?(?![A-Za-z0-9_])")


def quotable(text: str) -> bool:
    """Whether a number could be quoted from this text: it writes one.

    The text is read as the guard reads a reply (``_readable``), so a full-width
    digit counts as the digit it is. ``describe`` in ``web/reference-tools.js``
    keeps exactly the texts for which this holds, and the bundle carries no
    other: a note without a number cannot back one.
    """
    return NUMBER_TOKEN.search(_readable(text)) is not None


def text_fields(value: Any, path: str = "") -> Iterator[tuple[str, str]]:
    """The strings a number could be quoted from."""
    for name, leaf in leaves(value, path):
        if isinstance(leaf, str) and quotable(leaf):
            if len(leaf) > MAX_TEXT_CHARS:
                raise ValueError(f"The text at {name!r} is longer than the {MAX_TEXT_CHARS} characters the browser holds")
            yield name, leaf


def field_names(value: Any, path: str = "") -> Iterator[str]:
    for name, _ in leaves(value, path):
        yield name


def citable(name: str) -> bool:
    """Whether a citation can carry this name: it may not hold the character that ends one."""
    return "]" not in name and "[" not in name


def build_bundle(root: Path = ROOT) -> dict[str, Any]:
    tools = reference_tools(root / "configs" / "references" / "kred_calibration" / "v0.1")
    by_name = {tool.name: tool for tool in tools}
    results: dict[str, dict[str, Any]] = {tool.name: {} for tool in tools}
    rows: dict[str, dict[str, Any]] = {}
    conflicts: set[tuple[str, str, str]] = set()

    def export(name: str, arguments: dict[str, str]) -> Any:
        try:
            value = by_name[name].run(**arguments)
            outcome = {"ok": True, "value": value, "refusal": ""}
        except EAgentError as exc:
            value = None
            outcome = {"ok": False, "value": None, "refusal": str(exc)}
        results[name][canonical(arguments)] = outcome
        if isinstance(value, dict) and isinstance(value.get("cite"), dict):
            citation = value["cite"]
            artifact, row_id = citation["artifact"], citation["row"]
            row = rows.setdefault(artifact, {}).setdefault(row_id, {
                "sha256": citation["sha256"], "fields": {}, "field_names": [], "containers": [], "texts": {}})
            names, parts = list(field_names(value)), list(container_paths(value))
            unciteable = [name for name in names + parts if not citable(name)]
            if unciteable:
                raise ValueError(f"{artifact} row {row_id} has a field no citation could name: {unciteable[0]!r}")
            row["field_names"] = sorted(set(row["field_names"]) | set(names))
            row["containers"] = sorted(set(row["containers"]) | set(parts))
            if row["sha256"] != citation["sha256"]:
                raise ValueError("One exported citation row has conflicting data versions")
            for field, text in text_fields(value):
                # Two results that share a row and disagree about a text leave
                # no text a number could be checked against.
                marker = (artifact, row_id, "text:" + field)
                if marker in conflicts:
                    continue
                if field in row["texts"] and row["texts"][field] != text:
                    del row["texts"][field]
                    conflicts.add(marker)
                else:
                    row["texts"][field] = text
            for field, number in numeric_fields(value):
                # Printed zeros on censored rows remain visible as source
                # metadata but cannot license a claimed point measurement.
                if value.get("status") in {"below_detection", "not_assayed"} and field.endswith("_as_printed"):
                    number = None
                marker = (artifact, row_id, field)
                if marker in conflicts:
                    continue
                if field in row["fields"] and row["fields"][field] != number:
                    del row["fields"][field]
                    conflicts.add(marker)
                else:
                    row["fields"][field] = number
        return value

    for tool in tools:
        if not tool.parameters:
            export(tool.name, {})
    kinetics = export("list_kinetic_records", {})
    export("list_kinetic_records", {"tier": ""})
    for tier in ("core", "secondary", "sensitivity", "nd"):
        export("list_kinetic_records", {"tier": tier})
    for label_id in kinetics["label_ids"]:
        export("kinetic_record", {"label_id": label_id})
    for entry in results["list_structure_entries"]["{}"]["value"]["entries"]:
        export("structure_entry", {"pdb_id": entry["pdb_id"]})
    constructs = results["list_activity_constructs"]["{}"]["value"]
    for enzyme_id in constructs["enzyme_ids"]:
        for substrate_id in constructs["substrate_ids"]:
            export("activity_endpoint", {"enzyme_id": enzyme_id, "substrate_id": substrate_id})
    digest = results["reference_summary"]["{}"]["value"]["cite"]["sha256"]
    bundle = {"format": "eagent.browser-reference-tools", "schema_version": 1,
              "system_prompt": SYSTEM_PROMPT, "reference_digest": digest,
              "source": "eagent.harness.toolloop.reference_tools",
              "schemas": [tool.schema() for tool in tools],
              "results": results, "citation_rows": rows}
    bundle["bundle_digest"] = hashlib.sha256(canonical(bundle).encode("utf-8")).hexdigest()
    return bundle


def build_catalog() -> dict[str, Any]:
    return static_catalog()


def build_structure_pins() -> dict[str, Any]:
    """What the browser needs to fetch a pinned coordinate file, check it, and find its reaction site.

    One entry per audited structure: the URL and SHA-256 from the coordinates
    manifest (the files themselves are not committed), the workbook's scoring
    chain and conformer, and the committed binding, which is rule-derived and
    says that no person has reviewed it.
    """
    from urllib.parse import urlparse

    from eagent.eval.kred_complexes import load_bindings
    from eagent.eval.kred_coordinates import load_coordinates_manifest
    from eagent.eval.kred_reference import default_reference_dir, load_reference_set

    directory = default_reference_dir()
    manifest = load_coordinates_manifest(directory)
    bindings = load_bindings(directory)
    entries: dict[str, Any] = {}
    for entry in load_reference_set(directory).structures:
        pin = manifest["files"][entry.pdb_id]
        binding = bindings.get(entry.pdb_id)
        entries[entry.pdb_id] = {
            "url": pin["url"], "sha256": pin["sha256"], "bytes": pin["bytes"],
            "retrieved_at": pin["retrieved_at"], "last_revision_date": pin["facts"].get("last_revision_date"),
            "enzyme": entry.enzyme, "variant": entry.variant, "lineage": entry.lineage, "role": entry.role,
            "resolution_A": entry.resolution_a, "scoring_chain": entry.scoring_chain,
            "altlocs": list(entry.altlocs), "reaction_ligand_ccds": list(entry.reaction_ligand_ccds),
            "selection_notes": entry.selection_notes,
            "binding": binding.to_dict() if binding else None,
        }
    hosts = sorted({urlparse(item["url"]).hostname for item in entries.values()})
    return {"schema_version": 1, "reference_version": manifest["version"], "hosts": hosts,
            "licence": manifest["licence"], "note": manifest["note"], "entries": entries}


def serialize(bundle: dict[str, Any]) -> str:
    return canonical(bundle) + "\n"


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true", help="verify the checked-in exports without writing")
    parser.add_argument("--out", type=Path, default=ROOT / "web" / "reference-data.json")
    parser.add_argument("--catalog-out", type=Path, default=ROOT / "web" / "agent-catalog.json")
    parser.add_argument("--pins-out", type=Path, default=ROOT / "web" / "structure-pins.json")
    args = parser.parse_args(argv)
    exports = [("reference bundle", args.out, serialize(build_bundle())),
               ("agent catalog", args.catalog_out, serialize(build_catalog())),
               ("structure pins", args.pins_out, serialize(build_structure_pins()))]
    if args.check:
        stale = [label for label, path, expected in exports
                 if not path.is_file() or path.read_text(encoding="utf-8") != expected]
        for label in stale:
            print(f"Browser {label} is stale; run scripts/build_browser_bundle.py", file=sys.stderr)
        if stale:
            return 1
        print("Browser reference bundle, agent catalog and structure pins match the actual code.")
        return 0
    for label, path, expected in exports:
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(expected, encoding="utf-8")
        print(f"Exported browser {label} ({len(expected.encode('utf-8'))} bytes).")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
