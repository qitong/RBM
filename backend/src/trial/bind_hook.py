"""Import side effect for the site .pth.

Uvicorn's parent binds the listen socket before it imports the application when
``--reload`` or ``--workers`` is set. Importing this module installs the guard
first, so that bind is refused before a socket is opened.
"""

from src.trial.bind import install_server_bind_guard

install_server_bind_guard()
