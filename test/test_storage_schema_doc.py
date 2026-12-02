# aictl - Cross-platform AI Tool Context Control + Dashboard
# Copyright (c) 2026 Zvi Schneider. MIT License.
"""docs/storage-schema.md is the contract for KQL against a Layout 15 aictl database."""

from __future__ import annotations

from pathlib import Path

import pytest

from aictl.stores.kusto import layout as L
from aictl.stores.kusto.tables import RETENTION_DEFAULTS, TABLES
from aictl.stores.kusto.views import VIEWS

DOC = Path(__file__).resolve().parents[1] / "docs" / "storage-schema.md"
TEXT = DOC.read_text(encoding="utf-8")


def test_the_doc_states_the_current_layout():
    assert f"`LAYOUT_VERSION = {L.LAYOUT_VERSION}`" in TEXT
    assert f"`COMPATIBLE_SINCE = {L.COMPATIBLE_SINCE}`" in TEXT
    assert f"`{len(TABLES)}` shared physical tables" in TEXT
    assert f"`{len(VIEWS)}` native views" in TEXT
    assert f"`{L.fingerprint()}`" in TEXT


@pytest.mark.parametrize("name", sorted(TABLES))
def test_every_table_is_documented(name):
    assert f"`{name}`" in TEXT


@pytest.mark.parametrize("name", sorted(VIEWS))
def test_every_materialized_view_is_documented(name):
    assert f"`{name}`" in TEXT


@pytest.mark.parametrize("cls", sorted(RETENTION_DEFAULTS))
def test_every_retention_class_is_documented(cls):
    assert f"`{cls}`" in TEXT
