# UX flow: configuration

Guided choices are the primary configuration surface.

## Product surfaces

- **preferences** persists the baseline-VRAM warning threshold;
- **configure llama path** selects, types, downloads, reuses, or removes a
  cached `llama-server` build;
- **guided run** records model scope, benchmark scope, target policy, run
  count, retention, and advanced sweep choices for the session;
- initial Guided Run setup hydrates missing hardware fields without replacing
  explicit local values.

The package has no parallel `config get/set/detect` command interface.

## Persistent files

`config.default.json` is the committed schema and default source.
`config.json` contains local overrides only. At runtime Node deep-merges the
local object over the defaults, then applies the current Guided Run session
choices.

The UI writes only fields it owns, preserving unrelated local keys. Contributors
and advanced users may edit `config.json` directly for options not yet exposed
by the UI; removing a local key restores the committed default.

## Recovery

- Reopen **configure llama path** after moving or replacing llama.cpp.
- Guided Run re-detects missing hardware values before planning.
- Open **help → doctor** for dependency, backend, and build diagnostics.
- If a manual `config.json` edit is invalid JSON, repair or remove that local
  file; `config.default.json` must not be edited.
