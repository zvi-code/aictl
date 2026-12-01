"""Session investigations: a stored report about one session, computed from its stored rows.

``analyzers`` holds the catalogue (one analyzer makes one section), ``engine`` runs them against the store with a
watermark per section so that a re-run recomputes only what changed, ``storage`` writes and reads the three tables
(investigations, investigation_sections, investigation_items) and ``routes`` serves them.
"""
