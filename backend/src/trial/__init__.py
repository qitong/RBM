"""Authenticated entry for a future synthetic trial process.

The existing FastAPI app stays open for the local loopback demo and GitHub Pages checks.
It does not listen off loopback. This package is a separate process: it refuses a
non-loopback bind unless a password is present in the environment, and it never
writes that password down.
"""
