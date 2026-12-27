#!/usr/bin/env python3
"""
Mathematical 100% UI Coverage & Anti-Hallucination Verifier
Asserts that every non-test UI file under client/src/ (100% of .tsx files across
pages, components, hooks, lib, and root entries; 100% of .css files; root .ts
entries; and shared *Style*.ts UI token modules) exists on disk and is assigned
to EXACTLY ONE bounded micro-package (1..25 files) in
specs/001-macos-sequoia-ui/package-manifest.json.
"""
import json
import sys
from collections import Counter
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
MANIFEST_PATH = ROOT / "specs/001-macos-sequoia-ui/package-manifest.json"
MAX_FILES_PER_PACKAGE = 25


def is_non_test(p: Path) -> bool:
    return ".test." not in p.name and "__tests__" not in p.parts


def collect_disk_universe(root: Path) -> dict[str, list[str]]:
    src = root / "client/src"
    css = sorted(p.relative_to(root).as_posix() for p in src.rglob("*.css") if is_non_test(p))
    entries = sorted(p.relative_to(root).as_posix() for p in src.glob("*.ts*") if is_non_test(p))
    comps = sorted(
        p.relative_to(root).as_posix()
        for p in (src / "components").rglob("*.tsx")
        if is_non_test(p)
    )
    pages = sorted(
        p.relative_to(root).as_posix()
        for p in (src / "pages").rglob("*.tsx")
        if is_non_test(p)
    )
    entry_set = set(entries)
    comp_set = set(comps)
    page_set = set(pages)
    shared_tsx = sorted(
        p.relative_to(root).as_posix()
        for p in src.rglob("*.tsx")
        if is_non_test(p)
        and p.relative_to(root).as_posix() not in (entry_set | comp_set | page_set)
    )
    style_ts = sorted(
        {
            p.relative_to(root).as_posix()
            for p in src.rglob("*Style*.ts")
            if is_non_test(p)
        }
        | {
            p.relative_to(root).as_posix()
            for p in (src / "lib/ui").rglob("*.ts")
            if (src / "lib/ui").exists() and is_non_test(p)
        }
    )
    return {
        "css": css,
        "entries": entries,
        "components": comps,
        "pages": pages,
        "shared_tsx": shared_tsx,
        "style_ts": style_ts,
    }


def main() -> int:
    if not MANIFEST_PATH.exists():
        print(f"FAIL: Missing manifest {MANIFEST_PATH}", file=sys.stderr)
        return 1

    manifest = json.loads(MANIFEST_PATH.read_text(encoding="utf-8"))
    disk = collect_disk_universe(ROOT)
    disk_all = (
        set(disk["css"])
        | set(disk["entries"])
        | set(disk["components"])
        | set(disk["pages"])
        | set(disk["shared_tsx"])
        | set(disk["style_ts"])
    )

    assigned_list: list[str] = []
    oversized: list[tuple[str, int]] = []
    for pkg in manifest.get("packages", []):
        files = pkg.get("files", [])
        if not files or len(files) > MAX_FILES_PER_PACKAGE:
            oversized.append((pkg["id"], len(files)))
        assigned_list.extend(files)

    counts = Counter(assigned_list)
    duplicates = sorted(f for f, c in counts.items() if c > 1)
    assigned_set = set(assigned_list)
    missing = sorted(disk_all - assigned_set)
    phantoms = sorted(assigned_set - disk_all)

    errors = []
    if missing:
        errors.append(f"Unassigned UI files ({len(missing)}): {missing[:15]}")
    if duplicates:
        errors.append(f"Duplicate file assignments ({len(duplicates)}): {duplicates[:15]}")
    if phantoms:
        errors.append(f"Hallucinated/non-existent files ({len(phantoms)}): {phantoms[:15]}")
    if oversized:
        errors.append(f"Packages outside 1..{MAX_FILES_PER_PACKAGE} file bound: {oversized}")

    screen_inv = manifest.get("screenInventory", [])
    screen_files = [s.get("file") for s in screen_inv]
    if sorted(screen_files) != disk["pages"]:
        errors.append(
            f"screenInventory drift: manifest has {len(screen_files)} entries vs {len(disk['pages'])} disk pages"
        )

    comp_inv = manifest.get("componentInventory", [])
    comp_total = sum(int(g.get("fileCount", 0)) for g in comp_inv)
    if comp_total != len(disk["components"]):
        errors.append(
            f"componentInventory drift: sum={comp_total} vs {len(disk['components'])} disk components"
        )

    if errors:
        for e in errors:
            print(f"FAIL: {e}", file=sys.stderr)
        return 1

    print(
        f"PASS: 100.00% verified UI coverage — "
        f"{len(assigned_set)}/{len(disk_all)} files "
        f"(Pages: {len(disk['pages'])}, Components: {len(disk['components'])}, "
        f"SharedTSX: {len(disk['shared_tsx'])}, StyleTS: {len(disk['style_ts'])}, "
        f"CSS: {len(disk['css'])}, Entries: {len(disk['entries'])}) "
        f"across {len(manifest['packages'])} bounded micro-packages (0 missing, 0 duplicates, 0 phantoms)."
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
