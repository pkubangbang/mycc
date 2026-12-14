# A tool to summarize extra-long content

The basic idea is that, split the content into equally-sized chunks that each can be stuffed into the llm's context about <60% full, and do a rolling summary. It takes **two turns of read** (`twoTurnSummary()` in `src/tools/read-read.ts`), thus the naming of "read_read".

## implementation details

1. A long content is given as a file, together with a constant CTL holding the context length of llm (`getTokenThreshold()`). The tool is `['main']`-scoped: only the lead produces `.mycc/longtext/` entries, so a teammate could only ever miss.
2. Find a proper integer N so that the content can be splited into N consecutive chunks (may or may not overlap with each other), with each chunk's length as large as possible but **less than 60% of CTL**: `maxChunkSize = floor(0.6 × CTL)`, `N = ceil(contentLength / maxChunkSize)`, then the content is cut into N equal slices. A `brief('info', 'read_read', 'split into N chunks, focus: …')` records the split.
3. **First turn**: prepare an empty buffer, push the first chunk with a summarize-for-`focus` system prompt, then each following chunk is sent together with the running summary (`Previous summary:\n<buffer>\n\nNext chunk:\n<chunk>`). After the first turn `buffer == RollingSummary(chunk1, chunk2, ..., chunkN)`.
4. **Second turn**: the same chunks are fed again, this time under a *refining* system prompt that states how many chunks will arrive and asks for anything the first pass missed (`Previous summary:\n<buffer>\n\nCurrent chunk:\n<chunk>`), so the model re-reads the source with the first-pass summary in hand instead of trusting it.
5. output the buffer as the result.
6. An abort signal is honoured before every chunk in both turns; an in-flight cancellation is rethrown (not returned as a string) so the loop's TOOL owner can turn it into STOP + wrap-up.

## Special notice

The second turn is what makes the result trustworthy: a single rolling pass converges on a summary of summaries, while the re-read lets the model catch details the first pass dropped.
