# Diagnostics stay on the device until the user sends them

Obsidian's developer policies say that plugins in the community directory must not include client-side telemetry.
Slide Ink therefore never sends usage or error data by itself.
It keeps a small activity log on each device, and the user can attach it to a report.

The log and the report never contain file names, folder names, vault names, links, slide text, recognized text, ink strokes or note content.
Errors use an allowlist: only the error name, an errno-style code if present, cleaned Slide Ink stack frames, and sanitized messages for engine errors (`TypeError`, `ReferenceError`, `RangeError`) are stored. Free-text messages from other errors and `SyntaxError` are never kept.
The user sees the exact report before saving or copying it, and can remove the log and device details from it.

A report can be saved to `Slide Ink/reports/` in the vault (where it may sync to other devices) or copied to the clipboard.
It can also be opened as a prefilled GitHub issue in the browser. Nothing is posted until the user submits it there, and the report window says that GitHub issues are public.
The activity log itself is stored per device with Obsidian's local storage, so it does not sync or cause conflicts.
