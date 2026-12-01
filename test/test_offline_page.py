"""The page an offline copy of a session is written into: GET /offline.html."""

from __future__ import annotations

import io
from email.message import Message

from aictl.dashboard import http_assets
from aictl.dashboard.web_server import _SERVED_WHILE_STARTING, GET_ROUTES, _DashboardHandler

TEMPLATE = (
    '<meta name="aictl-version" content="%%AICTL_VERSION%%">'
    "<script>%%TOOL_COLORS_JS%%</script><script>%%TOOL_ICONS_JS%%</script><script>%%TAXONOMY_JS%%</script>"
    "<!--aictl-offline-data--><script type=\"module\">app()</script>"
)


class _Page(_DashboardHandler):
    """A handler that writes into memory instead of a socket."""

    def __init__(self):  # noqa: D107 - no socket
        self.headers = Message()
        self.sent_headers: dict[str, str] = {}
        self.command = "GET"
        self.status = 0
        self.wfile = io.BytesIO()

    def send_response(self, code, message=None):
        self.status = code

    def send_header(self, key, value):
        self.sent_headers[key] = value

    def end_headers(self):
        pass


def test_the_offline_page_has_a_route_served_while_the_daemon_starts():
    assert GET_ROUTES["/offline.html"] == "_serve_offline_html"
    assert "/offline.html" in _SERVED_WHILE_STARTING


def test_the_offline_page_carries_the_registry_and_the_version(monkeypatch):
    asked = []
    monkeypatch.setattr(http_assets, "_load_template", lambda name="index.html": asked.append(name) or TEMPLATE)
    monkeypatch.setattr("aictl.mutation_ledger._aictl_version", lambda: "9.8.7")
    page = _Page()
    page._serve_offline_html()
    body = page.wfile.getvalue().decode()
    assert asked == ["offline.html"]
    assert page.status == 200 and page.sent_headers["Content-Type"].startswith("text/html")
    assert "%%" not in body
    assert 'content="9.8.7"' in body and "window.COLORS" in body and "window.VENDOR_LABELS" in body
    # The place the saved copy goes stays for the browser to fill.
    assert "<!--aictl-offline-data-->" in body


def test_each_page_template_is_read_from_its_own_file(tmp_path, monkeypatch):
    dist = tmp_path / "dist"
    dist.mkdir()
    (dist / "index.html").write_text("index", encoding="utf-8")
    (dist / "offline.html").write_text("offline", encoding="utf-8")
    monkeypatch.setattr(http_assets, "__file__", str(tmp_path / "http_assets.py"))
    monkeypatch.setattr(http_assets, "_TEMPLATES", {})
    assert http_assets._load_template() == "index"
    assert http_assets._load_template("offline.html") == "offline"
    assert http_assets._load_template() == "index"
