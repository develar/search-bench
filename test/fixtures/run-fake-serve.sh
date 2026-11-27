#!/bin/sh
# `accio serve` for the tests: the fake ignores the `serve` argument.
exec bun "$(dirname "$0")/fake-serve.mjs"
