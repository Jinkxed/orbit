# Should Settings load on demand?

Keep Settings in the initial renderer. In a December 2026 experiment, the median first editable frame
arrived 3.5 ms earlier with a split, within the spread of repeated trials. Opening Settings then cost
9.9 ms more on a fresh load and 12.6 ms more after a reload. The split would also need a recovery
path for failed imports. Revisit if the work before first input grows materially or the code needed
only by Settings grows substantially.

## What changed in the production build

Two snapshots built against the same dependencies without fixtures produced the following uncompressed
entry sizes. The prototype moved Settings behind React lazy loading and left navigation, link handling
and subscriptions in the shell.

| Entry | Earlier build | Current baseline | Settings prototype |
| --- | ---: | ---: | ---: |
| JavaScript, bytes | 1,486,585 | 1,928,420 | 1,739,246 |
| CSS, bytes | 312,490 | 448,732 | 442,031 |

Group the entry chunk's Rollup `renderedLength` by source directory in `generateBundle`. The largest
increases were Settings (124 kB), Agents (117 kB), dependencies (97 kB), Board (59 kB) and shared code
(55 kB). Other modules shrank. The totals include shared imports and vary with tree shaking.
The largest CSS source increases were Agents (18.7 kB), Settings (16.8 kB), Board (6.1 kB) and
threads (5.2 kB). The output also contains repeated styles from composed modules. As a diagnostic,
splitting the emitted text at closing braces and counting repeated byte-identical fragments gave
59.5 kB in the earlier build and 114.6 kB in the baseline. Cascade order and media queries matter.
Those counts do not estimate safe savings.

## Renderer trials

Use Electron 45.8.2, a fresh temporary profile, a 1280 × 820 window with background throttling disabled
and identical synthetic sessions from the in-memory bridge. Serve each production bundle from its local
files. Alternate builds in pairs, reversing pair order. For each arm measure six fresh partitions and
one reload per partition. Cold here means a new window and partition. The OS file cache remains warm.
These measurements exclude native app startup, database reads, providers and transport.

Record navigation to an enabled Home message field, insert a character, verify the value and wait for
a frame followed by a timer. Measure the gear click through the first Settings frame the same way.
Use Electron request callbacks for local file service and the Chromium Performance domain for script
and layout work. Values below are milliseconds, shown as median [minimum–maximum]. Phases overlap.

| Measurement | Current cold | Split cold | Current warm | Split warm |
| --- | ---: | ---: | ---: | ---: |
| Slower entry file request | 1.16 [0.72–3.02] | 0.75 [0.68–1.48] | 0.80 [0.75–1.04] | 0.81 [0.73–0.83] |
| Script through first input | 36.4 [34.8–39.8] | 35.6 [33.3–39.4] | 15.4 [15.0–17.6] | 14.8 [14.6–15.2] |
| Layout | 8.2 [7.8–9.5] | 8.4 [7.7–9.6] | 3.2 [2.9–3.7] | 3.0 [2.9–3.2] |
| Home ready | 63.2 [58.9–71.5] | 60.6 [57.5–67.2] | 26.0 [24.1–35.5] | 24.5 [23.3–25.0] |
| Input to next frame | 25.2 [23.1–27.2] | 24.7 [22.8–25.9] | 17.2 [6.4–20.9] | 17.6 [17.3–18.1] |
| Navigation through first input | 88.7 [82.0–98.6] | 85.2 [80.6–92.4] | 42.2 [41.4–47.4] | 41.9 [41.2–42.6] |
| First Settings visit | 29.3 [27.4–32.8] | 39.2 [37.9–40.5] | 21.9 [21.7–25.2] | 34.5 [33.0–37.6] |

In two additional Chromium traces per arm, cold background parsing took 16.4–17.2 ms for the
baseline and 15.2–15.5 ms for the split. Neither emitted a background parse event on reload.
Module evaluation took 8.6–8.8 ms versus 7.4–9.1 ms cold and 3.2–3.3 ms versus 2.9–3.0 ms warm.
File request durations include scheduling and caching. They cannot isolate physical disk latency.

Both builds opened a pending Release notes destination on launch, returned to Home, opened General
with Enter on the focused gear and took a subsequent Appearance link once. Bridge change subscriptions
rose from 19 to 23 in Settings and returned to 19 on Back. The split requested one Settings script
across all three visits. Blocking all requests for that script left an empty window. A reload after
restoring access recovered navigation. A future split should offer retry within the window and count
loads and subscriptions in tests. Keep wall-clock samples diagnostic.
