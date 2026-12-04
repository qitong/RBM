"""Install the listen guard for ``python -m uvicorn`` started in this directory.

``python -m`` puts the working directory on ``sys.path``, so this runs before
Uvicorn's parent binds. The installed ``.pth`` covers the ``uvicorn`` console
script, whose working directory is not this package.
"""

from src.trial.bind import install_server_bind_guard

install_server_bind_guard()
