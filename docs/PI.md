# Pi and persistent sessions

## Compaction transaction

1. Prepare a prefix-preserving checkpoint prompt.
2. Report preparation, admission, GPU queue ownership, restore, prefill and
   checkpoint generation as separate timed phases.
3. Validate required sections, the completion marker and finish status.
4. Flush cache state, commit the transcript generation, then retire old snapshots.

Failure retains the original transcript. The widget updates in place; the durable
compaction entry records total time. Rates use a three-second window. Editor input
is preserved. Buffered tool arguments report generation usage before application.
