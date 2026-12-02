"""Every Layout 15 table belongs to a named ingestion traffic group."""

import pytest

from aictl.health import TRAFFIC_LABELS, logical_table, traffic_group
from aictl.stores.kusto.tables import TABLES


@pytest.mark.parametrize("table", sorted(TABLES))
def test_every_table_has_a_named_group_other_than_the_catch_all(table):
    group = traffic_group(table)
    assert group in TRAFFIC_LABELS
    assert group != "other", f"{table} is in no traffic group: add it to the group map in aictl/health.py"
    assert logical_table(table) == table


def test_a_table_outside_the_store_is_other():
    assert traffic_group("no_such_table") == "other"
