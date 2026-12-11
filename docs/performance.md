# Inline spell-checking performance

## Input, scanning, and painting

Pi owns the draft, cursor, and undo. Tyop wraps editor rendering; it does not intercept keys or replace the editor's change handler. When the bounded text sample changes, Tyop sends a snapshot to a Node worker. The worker does Hunspell initialization and scanning off the editor thread. The first eligible check starts immediately; later scan starts are spaced at least 30 ms apart for the same checker revision. New edits replace the pending snapshot without postponing its deadline, so checking progresses during continuous typing. The editor keeps at most one scan in flight and one replaceable next snapshot; a superseded result never replaces current marks.

The worker keeps an LRU cache of up to 4,096 dictionary verdicts across drafts, including rejected words. Keys preserve case and normalize curly apostrophes; tokens longer than 128 UTF-16 units bypass the cache. Personal words are checked first and do not enter that cache. Replacing the active dictionary set replaces the worker and its cache. Cursor movement and edits beyond the checked prefix do not start scans if the sample is unchanged.

While a scan runs, the editor retains old marks only where it can prove that text and scanner context still match. Ambiguous changes, such as an edited Markdown delimiter, wait for current results rather than showing misplaced marks. Completion normally requests a redraw only when visible marks change. Pi still handles terminal writes, and Tyop may rebuild its visual map for an in-prefix edit. Tyop verifies rendered row text before painting; a mismatch skips that row rather than dropping valid marks on its neighbors. If the checked lines could contain a collapsed paste marker, Tyop bypasses the cached map: Pi can change its wrapping without changing the raw text. A [regression test](../test/editor.test.ts) exercises that transition with Pi's `CustomEditor`. The scanner checks at most 8,192 UTF-16 units and returns at most 256 marks; drafts over 32,768 units are not decorated.

## Editor extension compatibility

Tyop can compose with extensions that delegate to the existing editor factory and keep the returned editor. If another extension replaces that factory without delegating, Tyop stops decorating the old editor and ignores its pending scan result. To enable underlines on the replacement, run `/tyop on` with an empty draft; recreating an editor with a live draft could lose cursor or mode state. A custom editor that changes row geometry may still render normally without underlines on mismatched rows.

A Pi-supported decoration hook could remove the duplicate wrapping and make composition less dependent on editor internals. The useful contract would be a styler called after Pi computes layout, with the visible rows and their source spans (including collapsed paste markers) for that frame. Stylers could add or combine terminal attributes without changing row text, width, or ownership of the editor. This is a proposed contract, not a Pi API Tyop currently uses.

## Measure it

Run `pnpm run bench:editor` to compare bare and decorated Pi editors under stable renders, paced typing, and a burst without yielding. It uses a warm worker/cache, processes coalesced redraw requests, and counts work through settle. Key p95 measures input handling plus synchronous rendering, not terminal latency. Worker scan time is reported separately from round-trip time. Visual-map and paint times overlap, process CPU includes all threads and GC, and timer lateness is only a coarse measure of main-thread delay. No terminal I/O is measured.

In five alternating local macOS arm64/Node 26 runs, the paced typing case for edits near the start of an 8,164-unit draft went from 27 to 13 scans and from 199 to 175 ms median process CPU with the 30 ms cadence. Visual-map builds stayed at 27; median settle after the last input frame rose from about 2 to 12 ms. Process CPU for edits at the tail of that draft was effectively unchanged. Use `pnpm run bench:editor --uncapped-scans` for the comparison without the 30 ms spacing; both variants still allow only one scan in flight.
