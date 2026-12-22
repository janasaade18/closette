"""Try one garment without the app.

    python try_one.py me.jpg top.png upper

Uses the engine set in TRYON_ENGINE and saves result.png.
"""

from __future__ import annotations

import argparse
import time
from pathlib import Path

from engines import RunOptions, build_engine
from imaging import CLOTH_TYPES, prepare_garment, prepare_person


def main() -> None:
    parser = argparse.ArgumentParser(description="Try one garment on a photo.")
    parser.add_argument("person", type=Path, help="full-body photo")
    parser.add_argument("garment", type=Path, help="garment picture")
    parser.add_argument("kind", choices=CLOTH_TYPES)
    parser.add_argument("--out", type=Path, default=Path("result.png"))
    parser.add_argument("--steps", type=int, default=50)
    args = parser.parse_args()

    engine = build_engine()
    print(f"Using {engine.describe()}")
    started = time.perf_counter()
    try:
        result = engine.run(
            prepare_person(args.person.read_bytes()),
            prepare_garment(args.garment.read_bytes()),
            args.kind,
            RunOptions(steps=args.steps),
        )
    except RuntimeError as exc:
        raise SystemExit(f"Try-on failed: {exc}") from exc
    result.save(args.out)
    print(f"Saved {args.out} in {time.perf_counter() - started:.0f} s")


if __name__ == "__main__":
    main()
