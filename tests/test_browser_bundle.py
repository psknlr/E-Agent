"""The browser export must preserve actual loader values and refusals."""

from __future__ import annotations

import dataclasses
import hashlib
import importlib.util
import json
from pathlib import Path
import subprocess
import sys

import pytest

from eagent.harness.toolloop import SYSTEM_PROMPT, reference_tools

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location("browser_bundle", ROOT / "scripts" / "build_browser_bundle.py")
builder = importlib.util.module_from_spec(spec)
spec.loader.exec_module(builder)


def bundle():
    return json.loads((ROOT / "web" / "reference-data.json").read_text())


def test_checked_in_bundle_is_current_deterministic_and_versioned():
    current = bundle()
    assert current["schema_version"] == 1
    assert current["system_prompt"] == SYSTEM_PROMPT
    assert builder.serialize(builder.build_bundle()) == (ROOT / "web" / "reference-data.json").read_text()
    payload = {key: value for key, value in current.items() if key != "bundle_digest"}
    assert hashlib.sha256(builder.canonical(payload).encode()).hexdigest() == current["bundle_digest"]
    assert (ROOT / "web" / "reference-data.json").stat().st_size < 1_000_000
    subprocess.run([sys.executable, str(ROOT / "scripts" / "build_browser_bundle.py"), "--check"], check=True)


def test_check_rejects_stale_bundle_without_modifying_it(tmp_path):
    output = tmp_path / "stale.json"
    output.write_text('{"stale":true}\n')
    result = subprocess.run([sys.executable, str(ROOT / "scripts" / "build_browser_bundle.py"),
                             "--check", "--out", str(output)], capture_output=True, text=True)
    assert result.returncode == 1
    assert "stale" in result.stderr
    assert output.read_text() == '{"stale":true}\n'


def test_every_exported_query_matches_the_actual_python_reader():
    current = bundle()
    actual = {tool.name: tool for tool in reference_tools(ROOT / "configs/references/kred_calibration/v0.1")}
    for name, queries in current["results"].items():
        for encoded_args, result in queries.items():
            if result["ok"]:
                assert result["value"] == actual[name].run(**json.loads(encoded_args))
                assert result["refusal"] == ""
            else:
                try:
                    actual[name].run(**json.loads(encoded_args))
                except Exception as exc:
                    assert str(exc) == result["refusal"]
                else:
                    raise AssertionError("Exported refusal did not occur in actual loader")


def test_export_has_every_valid_record_structure_and_endpoint():
    current = bundle()["results"]
    kinetics = current["list_kinetic_records"]["{}"]["value"]["label_ids"]
    structures = current["list_structure_entries"]["{}"]["value"]["entries"]
    constructs = current["list_activity_constructs"]["{}"]["value"]
    assert len(current["kinetic_record"]) == len(kinetics)
    assert len(current["structure_entry"]) == len(structures)
    assert len(current["activity_endpoint"]) == len(constructs["enzyme_ids"]) * len(constructs["substrate_ids"])
    assert {json.loads(key)["tier"] for key in current["list_kinetic_records"] if key != "{}"} == {
        "", "core", "secondary", "sensitivity", "nd"}


def test_withheld_bounds_censoring_and_independence_are_preserved():
    current = bundle()
    bounded = current["results"]["kinetic_record"][builder.canonical({
        "label_id": "PaHBDH_H150N_AAE_activity_only"})]["value"]
    assert bounded["km"] is None
    assert "bound" in bounded["refusals"]["km"].lower()
    endpoints = [outcome["value"] for outcome in current["results"]["activity_endpoint"].values()]
    censored = [row for row in endpoints if row.get("status") == "below_detection"]
    insoluble = [row for row in endpoints if row.get("status") == "not_assayed"]
    assert censored and insoluble
    for row in censored + insoluble:
        assert row["total_product_mM"] is None
        assert row["refusal"]
        citation_row = current["citation_rows"][row["cite"]["artifact"]][row["cite"]["row"]]
        assert citation_row["fields"]["total_product_mM"] is None
        assert citation_row["fields"]["product_r_mM_as_printed"] is None
    assert current["results"]["activity_independence_groups"]["{}"]["ok"]
    assert current["results"]["source_verification"]["{}"]["value"]["documents"]


def test_checked_in_agent_catalog_is_current_and_cannot_collide_with_reference_tools():
    from eagent.engine import AGENTS

    path = ROOT / "web" / "agent-catalog.json"
    catalog = json.loads(path.read_text())
    assert builder.serialize(builder.build_catalog()) == path.read_text()
    assert [agent["name"] for agent in catalog["agents"]] == sorted(AGENTS)
    assert len(catalog["pipeline"]) == 10
    reference_names = {schema["name"] for schema in bundle()["schemas"]} | {"calculate"}
    assert not reference_names & set(AGENTS), "a compute agent may not shadow a reference tool"


def test_check_rejects_a_stale_agent_catalog_without_modifying_it(tmp_path):
    stale = tmp_path / "stale-catalog.json"
    stale.write_text('{"stale":true}\n')
    result = subprocess.run([sys.executable, str(ROOT / "scripts" / "build_browser_bundle.py"),
                             "--check", "--catalog-out", str(stale)], capture_output=True, text=True)
    assert result.returncode == 1
    assert "agent catalog is stale" in result.stderr
    assert stale.read_text() == '{"stale":true}\n'


def test_checked_in_structure_pins_are_current_and_carry_the_manifest_digests():
    from eagent.eval.kred_complexes import load_bindings
    from eagent.eval.kred_coordinates import load_coordinates_manifest
    from eagent.eval.kred_reference import default_reference_dir, load_reference_set

    path = ROOT / "web" / "structure-pins.json"
    pins = json.loads(path.read_text())
    assert builder.serialize(builder.build_structure_pins()) == path.read_text()
    assert pins["schema_version"] == 1
    # The page downloads from one host only, and the pins say which.
    assert pins["hosts"] == ["files.rcsb.org"]
    directory = default_reference_dir()
    manifest = load_coordinates_manifest(directory)
    bindings = load_bindings(directory)
    assert sorted(pins["entries"]) == sorted(entry.pdb_id for entry in load_reference_set(directory).structures)
    for pdb_id, entry in pins["entries"].items():
        pinned = manifest["files"][pdb_id]
        assert (entry["url"], entry["sha256"], entry["bytes"]) == (pinned["url"], pinned["sha256"], pinned["bytes"])
        assert entry["url"] == f"https://files.rcsb.org/download/{pdb_id}.cif"
        binding = bindings.get(pdb_id)
        assert entry["binding"] == (binding.to_dict() if binding else None)
        # The page says a reaction site is rule-derived and unreviewed because the pin does.
        if entry["binding"]:
            assert entry["binding"]["review_status"] == "rule_derived_unreviewed"


def test_check_rejects_stale_structure_pins_without_modifying_them(tmp_path):
    stale = tmp_path / "stale-pins.json"
    current = json.loads((ROOT / "web" / "structure-pins.json").read_text())
    current["entries"]["6ZZO"]["sha256"] = "0" * 64
    stale.write_text(builder.serialize(current))
    before = stale.read_text()
    result = subprocess.run([sys.executable, str(ROOT / "scripts" / "build_browser_bundle.py"),
                             "--check", "--pins-out", str(stale)], capture_output=True, text=True)
    assert result.returncode == 1
    assert "structure pins is stale" in result.stderr
    assert stale.read_text() == before


# --- how a citation names what it points at ---------------------------------
#
# A citation ends at the first "]". The bundle used to spell a list item
# ``entries[0].pdb_id``, which no citation could carry, so a model that copied the
# path was refused for a number the tool had returned. One spelling is exported
# now (dots, and a list item by its number), and the rows list what else a
# citation may point at: whole parts of a row, and the texts a number is quoted
# from.


def citation_rows():
    for artifact, rows in bundle()["citation_rows"].items():
        for row_id, row in rows.items():
            yield artifact, row_id, row


def test_no_exported_name_holds_a_character_a_citation_cannot_carry():
    names = 0
    for artifact, row_id, row in citation_rows():
        for name in [*row["field_names"], *row["containers"], *row["fields"], *row["texts"]]:
            assert "[" not in name and "]" not in name, (artifact, row_id, name)
            names += 1
    assert names > 1000


def test_citable_is_the_one_rule_for_what_a_citation_can_carry():
    assert builder.citable("entries.2.pdb_id")
    assert builder.citable("ligand_rscc.0")
    assert builder.citable("coverage 0.8 at confidence 0.8")
    assert not builder.citable("entries[2].pdb_id")
    assert not builder.citable("entries[2")
    assert not builder.citable("2]")


def test_paths_name_a_list_item_by_its_number_and_leave_provenance_out():
    value = {"cite": {"artifact": "a", "row": "r", "sha256": "0"}, "n": 1, "none": None,
             "items": [{"x": 2.5, "note": "kcat 3 s-1"}, 7, []], "empty": {}, "text": "no number here"}
    assert [name for name, _ in builder.leaves(value)] == [
        "n", "none", "items.0.x", "items.0.note", "items.1", "text"]
    assert list(builder.container_paths(value)) == ["items", "items.0", "items.2", "empty"]
    assert list(builder.field_names(value)) == [name for name, _ in builder.leaves(value)]
    assert dict(builder.numeric_fields(value)) == {"n": 1, "none": None, "items.0.x": 2.5, "items.1": 7}


def test_a_bool_is_not_a_number_and_a_non_finite_number_stops_the_export():
    assert dict(builder.numeric_fields({"flag": True, "count": 3})) == {"count": 3}
    with pytest.raises(ValueError, match="non-finite"):
        list(builder.numeric_fields({"x": float("inf")}))


def test_a_text_is_kept_only_when_it_writes_a_number():
    assert builder.quotable("a distance of 2.36 Å")
    assert builder.quotable("the angle is 107 °")
    assert builder.quotable("a range of 105-107 degrees")
    assert builder.quotable("coverage .5")
    assert builder.quotable("１０７ °"), "a full-width digit is the digit it is, as the guard reads a reply"
    assert not builder.quotable("a note that writes no number")
    # The digits in an identifier are not a number written in the text.
    assert not builder.quotable("Ser148 binds the carbonyl of 6ZZO and 2a")
    assert not builder.quotable("")
    value = {"a": "kcat 3 s-1", "b": "no number", "c": ["Ser148", "about 0.5 mM"], "d": 4}
    assert list(builder.text_fields(value)) == [("a", "kcat 3 s-1"), ("c.1", "about 0.5 mM")]


def test_a_text_the_browser_could_not_hold_is_refused_at_build_time_not_clipped():
    assert len("1 " * 1500) > builder.MAX_TEXT_CHARS
    with pytest.raises(ValueError, match="longer than the 2000 characters"):
        list(builder.text_fields({"note": "1 " * 1500}))
    assert list(builder.text_fields({"note": "1" + " " * (builder.MAX_TEXT_CHARS - 1)}))


def test_every_stored_text_writes_a_number_fits_the_browser_and_belongs_to_the_row():
    texts = 0
    for artifact, row_id, row in citation_rows():
        for field, text in row["texts"].items():
            assert builder.quotable(text), (artifact, row_id, field)
            assert len(text) <= builder.MAX_TEXT_CHARS, (artifact, row_id, field)
            assert field in row["field_names"], (artifact, row_id, field)
            texts += 1
    assert texts > 100


def test_a_list_item_of_a_real_row_is_cited_by_its_number_and_the_list_is_a_container():
    current = bundle()
    value = current["results"]["structure_entry"][builder.canonical({"pdb_id": "6ZZO"})]["value"]
    assert len(value["ligand_rscc"]) >= 1
    row = current["citation_rows"][value["cite"]["artifact"]][value["cite"]["row"]]
    for index in range(len(value["ligand_rscc"])):
        assert f"ligand_rscc.{index}" in row["field_names"]
        assert row["fields"][f"ligand_rscc.{index}"] == value["ligand_rscc"][index]
    assert "ligand_rscc" in row["containers"]
    assert "ligand_rscc.0" not in row["containers"], "a number is a leaf, not a part of the row"
    assert "selection_notes" in row["texts"], "a number in a note is quoted from the note"
    # The listing of the audited structures names its entries the same way.
    listing = current["results"]["list_structure_entries"]["{}"]["value"]
    rows = current["citation_rows"][listing["cite"]["artifact"]][listing["cite"]["row"]]
    assert {f"entries.{index}.pdb_id" for index in range(len(listing["entries"]))} <= set(rows["field_names"])
    assert "entries" in rows["containers"]
    assert not [name for name in rows["field_names"] if name.startswith("entries[")]


def test_containers_are_listed_rather_than_inferred_because_a_key_may_hold_a_dot():
    row = bundle()["citation_rows"]["kred_activity"]["independence"]
    # ``groups_by_threshold`` is keyed by the identity thresholds, "0.40" among them:
    # splitting the leaf name at its dots would find a list item "0" that is not there.
    assert "groups_by_threshold.0.40.n_groups" in row["field_names"]
    assert "groups_by_threshold.0.40" in row["containers"]
    assert "groups_by_threshold.0" not in row["containers"]


def test_every_part_of_every_result_is_a_container_of_its_row():
    current = bundle()
    checked = 0
    for tool_name, queries in current["results"].items():
        for outcome in queries.values():
            value = outcome["value"]
            if not (outcome["ok"] and isinstance(value, dict) and isinstance(value.get("cite"), dict)):
                continue
            row = current["citation_rows"][value["cite"]["artifact"]][value["cite"]["row"]]
            assert set(builder.container_paths(value)) <= set(row["containers"]), (tool_name, value["cite"])
            assert set(builder.field_names(value)) <= set(row["field_names"]), (tool_name, value["cite"])
            checked += 1
    assert checked > 500


@pytest.fixture(scope="module")
def fresh():
    """A bundle built now by the builder itself, not the one read from disk."""
    return builder.build_bundle()


def test_the_builder_lists_the_parts_of_a_row_and_the_texts_a_number_is_quoted_from(fresh):
    row = fresh["citation_rows"]["kred_reference"]["6ZZO"]
    assert "ligand_rscc.0" in row["field_names"] and "ligand_rscc.0" in row["fields"]
    assert "ligand_rscc" in row["containers"] and "ligand_rscc.0" not in row["containers"]
    assert "selection_notes" in row["texts"] and builder.quotable(row["texts"]["selection_notes"])
    assert not [name for name in [*row["field_names"], *row["containers"]] if "[" in name or "]" in name]
    # A key may hold a dot, so the parts are exported rather than inferred from the leaf names.
    assert "groups_by_threshold.0.40" in fresh["citation_rows"]["kred_activity"]["independence"]["containers"]
    for rows in fresh["citation_rows"].values():
        for row in rows.values():
            assert isinstance(row["containers"], list) and isinstance(row["texts"], dict)


def test_a_field_name_no_citation_could_carry_stops_the_export(monkeypatch):
    real = builder.reference_tools

    def with_a_bracketed_name(directory):
        tools = []
        for tool in real(directory):
            if tool.name == "reference_summary":
                inner = tool.run
                tool = dataclasses.replace(tool, run=lambda: {**inner(), "odd[0]": 1})
            tools.append(tool)
        return tools

    monkeypatch.setattr(builder, "reference_tools", with_a_bracketed_name)
    with pytest.raises(ValueError, match=r"no citation could name: 'odd\[0\]'"):
        builder.build_bundle()


def test_the_prompt_the_page_sends_teaches_the_spelling_the_bundle_exports():
    # What the Python loop sends and what the page sends are one text; both teach it.
    for prompt in (SYSTEM_PROMPT, bundle()["system_prompt"]):
        flat = " ".join(prompt.split())
        assert "ligand_rscc.0" in flat and "entries.2.pdb_id" in flat
        assert "Never write a list item as [0]" in flat
        assert 'a citation ends at the first "]"' in flat
        assert "Copy the path from the result and add nothing in front of it" in flat
        assert "A number that appears only inside a text field, such as a note, is cited to that field" in flat
