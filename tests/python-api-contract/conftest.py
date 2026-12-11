"""Environment-agnostic backend abstraction and pytest fixtures for the contract suite.

Two backends are supported:
  1. Pyodide + babelfont-model.ts (Phase 0 baseline, invoked via runner.py).
  2. Native CPython `counterpunch-py` (Phase 2+, invoked directly via `pytest`).
"""

from __future__ import annotations

from dataclasses import dataclass, field
import json
from typing import Any, Callable

from fixtures import make_contract_font_dict


@dataclass
class ContractBackend:
    name: str
    make_font_from_dict: Callable[[dict], Any]
    capabilities: dict[str, bool] = field(default_factory=dict)

    def make_font(self, data: dict | None = None) -> Any:
        return self.make_font_from_dict(data if data is not None else make_contract_font_dict())

    def supports(self, capability: str) -> bool:
        return bool(self.capabilities.get(capability, False))


_ACTIVE_BACKEND: ContractBackend | None = None


def set_active_backend(backend: ContractBackend) -> None:
    global _ACTIVE_BACKEND
    _ACTIVE_BACKEND = backend


def get_active_backend() -> ContractBackend:
    if _ACTIVE_BACKEND is not None:
        return _ACTIVE_BACKEND

    # Auto-detect native `counterpunch` wheel when running under CPython pytest.
    try:
        import counterpunch  # type: ignore[import-not-found]
    except ImportError as exc:
        raise RuntimeError(
            "No Python API contract backend configured. "
            "Install `counterpunch` (Phase 2+) or run via run_pyodide_baseline.mjs."
        ) from exc

    def _from_dict(data: dict) -> Any:
        return counterpunch.Font.from_json_string(json.dumps(data), automatics=True)

    return ContractBackend(
        name="counterpunch-py",
        make_font_from_dict=_from_dict,
        capabilities={
            "cow_copy": True,
            "compile": True,
            "shape": True,
            "eager_recompose_all_edits": True,
        },
    )


try:
    import pytest  # type: ignore[import-not-found]

    @pytest.fixture
    def backend() -> ContractBackend:
        return get_active_backend()

    @pytest.fixture
    def font(backend: ContractBackend) -> Any:
        return backend.make_font()
except ImportError:
    # Running inside Pyodide where pytest is not bundled; runner.py injects fixtures.
    pass
