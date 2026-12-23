"""Zero-dependency test runner for executing the contract suite inside Pyodide.

Discovers every `test_*` function across the contract test modules, injects the
`backend` and/or `font` parameters just like pytest does, and returns a JSON report.
"""

from __future__ import annotations

import importlib
import inspect
import json
import traceback
from typing import Any

from conftest import ContractBackend, set_active_backend


class SkipTest(Exception):
    """Raised by tests when an optional backend capability is not yet available."""


class BaselineGap(Exception):
    """Raised on Phase-0 JS baseline for known eager-recompose gaps fixed by counterpunch-core."""


TEST_MODULES = [
    "test_core_classes",
    "test_station_drawing_invariants",
    "test_automatic_recomposition",
    "test_kerning_and_features",
    "test_cloning_and_serialization",
    "test_repr_and_str",
    "test_pythonic_parity",
    "test_find_and_surface_parity",
    "test_deduplication_parity",
]


def run_all(backend: ContractBackend, module_filter: list[str] | None = None) -> dict[str, Any]:
    set_active_backend(backend)
    results: list[dict[str, Any]] = []
    passed = 0
    failed = 0
    skipped = 0

    modules = module_filter or TEST_MODULES
    for mod_name in modules:
        mod = importlib.import_module(mod_name)
        mod = importlib.reload(mod)
        for attr_name in sorted(dir(mod)):
            if not attr_name.startswith("test_"):
                continue
            fn = getattr(mod, attr_name)
            if not callable(fn):
                continue

            full_name = f"{mod_name}::{attr_name}"
            sig = inspect.signature(fn)
            kwargs: dict[str, Any] = {}
            if "backend" in sig.parameters:
                kwargs["backend"] = backend
            if "font" in sig.parameters:
                kwargs["font"] = backend.make_font()

            try:
                fn(**kwargs)
                passed += 1
                results.append({"name": full_name, "status": "passed"})
            except SkipTest as skip_exc:
                skipped += 1
                results.append(
                    {"name": full_name, "status": "skipped", "reason": str(skip_exc)}
                )
            except BaseException as exc:  # noqa: BLE001
                if type(exc).__name__ == "Skipped":
                    skipped += 1
                    results.append(
                        {"name": full_name, "status": "skipped", "reason": str(exc)}
                    )
                else:
                    failed += 1
                    results.append(
                        {
                            "name": full_name,
                            "status": "failed",
                            "error": f"{type(exc).__name__}: {exc}",
                            "traceback": traceback.format_exc(),
                        }
                    )

    return {
        "backend": backend.name,
        "passed": passed,
        "failed": failed,
        "skipped": skipped,
        "total": passed + failed + skipped,
        "results": results,
    }


def run_all_json(backend: ContractBackend, module_filter: list[str] | None = None) -> str:
    return json.dumps(run_all(backend, module_filter=module_filter))
