# aictl - Cross-platform AI Tool Context Control + Dashboard
# Copyright (c) 2026 Zvi Schneider. MIT License.
"""Kusto v2 backend schema, materialized views, provisioning, and strict writer (Layout 15)."""

from .layout import COMPATIBLE_SINCE, LAYOUT_VERSION, StoredLayout, V2LayoutError, assess, fingerprint
from .migrate import MigrationStep, build_migration_steps, run_migration
from .ops import V2OpsPublisher, catalog_content_hash
from .otel_sink import OtelV2Sink
from .queries import QUERIES_V2, QuerySpecV2
from .reader import KustoV2Reader
from .schema import LayoutStateV2, SchemaStatusV2, check_layout, ensure_schema
from .tables import RETENTION_CLASSES, RETENTION_DEFAULTS, TABLE_RETENTION_CLASS, TABLES, TableV2, tables_with_retention
from .views import VIEWS, MaterializedViewV2
from .writer import KustoV2Writer, content_blob_rows, sanitize_row

__all__ = [
    "COMPATIBLE_SINCE",
    "LAYOUT_VERSION",
    "QUERIES_V2",
    "KustoV2Reader",
    "KustoV2Writer",
    "LayoutStateV2",
    "MaterializedViewV2",
    "MigrationStep",
    "OtelV2Sink",
    "QuerySpecV2",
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
    "build_migration_steps",
    "catalog_content_hash",
    "check_layout",
    "content_blob_rows",
    "ensure_schema",
    "fingerprint",
    "run_migration",
    "sanitize_row",
    "tables_with_retention",
]
