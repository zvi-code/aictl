# aictl - Cross-platform AI Tool Context Control + Dashboard
# Copyright (c) 2026 Zvi Schneider. MIT License.
"""Kusto v2 backend schema, materialized views, provisioning, and strict writer (Layout 15)."""

from .layout import COMPATIBLE_SINCE, LAYOUT_VERSION, StoredLayout, V2LayoutError, assess, fingerprint
from .ops import V2OpsPublisher, catalog_content_hash
from .otel_sink import OtelV2Sink
from .schema import LayoutStateV2, SchemaStatusV2, check_layout, ensure_schema
from .tables import RETENTION_CLASSES, RETENTION_DEFAULTS, TABLE_RETENTION_CLASS, TABLES, TableV2, tables_with_retention
from .views import VIEWS, MaterializedViewV2
from .writer import KustoV2Writer, content_blob_rows, sanitize_row

__all__ = [
    "COMPATIBLE_SINCE",
    "LAYOUT_VERSION",
    "KustoV2Writer",
    "LayoutStateV2",
    "MaterializedViewV2",
    "OtelV2Sink",
    "RETENTION_CLASSES",
    "RETENTION_DEFAULTS",
    "SchemaStatusV2",
    "StoredLayout",
    "TABLE_RETENTION_CLASS",
    "TABLES",
    "TableV2",
    "V2LayoutError",
    "V2OpsPublisher",
    "VIEWS",
    "assess",
    "catalog_content_hash",
    "check_layout",
    "content_blob_rows",
    "ensure_schema",
    "fingerprint",
    "sanitize_row",
    "tables_with_retention",
]
