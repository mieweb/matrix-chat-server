### Fastify membership under concurrent sample setup

This local reproduction used the packed TypeScript server, Fastify with MIE ChimeraDB, Hono with SQLite and Meteor with MongoDB. Each run used fresh disposable databases.

**Sequencing writes on the lab’s shared ChimeraDB collection reduced initial membership failures from 10 of 42 to 0 of 42 in this run.** Only the lab collection adapter changed between runs. All ten background sample setups completed after the change. Four extra batches of eight brought the total to 74 successful creates and 14 successful setups, with no recorded database aborts.

| Membership creates in parallel | Requests per run | HTTP 503s before | HTTP 503s after |
| --- | ---: | ---: | ---: |
| 1, 2 or 4 | 14 | 0 | 0 |
| 6 | 12 | 3 | 0 |
| 8 | 16 | 7 | 0 |
| **Total** | **42** | **10** | **0** |

In a separate control, 22 individual creates overlapped sample preparation without a failure before the fix. The concurrent batches amplified the contention.

ChimeraDB aborted writes to its shared `oplog_clock` while independent workspaces were active. Eleven operations reached the ninth explicit abort, exhausting the initial attempt and eight guarded retries. All ten failed membership requests succeeded on their first retry. One concurrent sample setup also failed, ending the run. The first three failures occurred while finalizing an already committed room journal. A successful HTTP retry alone does not establish that no extra room was created.

#### How to reproduce

Use a disposable checkout of `bb90e9ce64dc` for the baseline and `8ff617a` for the updated lab. Use the regular three-host test prerequisites, including the sample library. Save [`pressure.patch`](pressure.patch) in each checkout and run these commands from its root.

```sh
git apply --check pressure.patch
git apply pressure.patch
MATRIX_LAB_PRESSURE=1 sh test/with-document-dbs.sh --native-three
```

The test-only patch runs the matched 42 requests against fresh loopback databases. It reports status counts per batch and fails on an unsuccessful initial create or setup. Exact failure counts vary with scheduling. The separate diagnostic instrumentation used for the abort counts is omitted.

1. Run two batches at each concurrency of 1, 2, 4, 6 and 8. Before each batch, sequentially import one independent one-message conversation per concurrent create through Fastify. Use a separate workspace for each create.
2. Start another Fastify workspace in the background. Use a one-message import for batches of 1 or 2. For larger batches, open all seven samples and allow setup to run for 300 ms.
3. Send **Create test room** concurrently for the first room in each imported workspace through the Fastify network endpoint. Retry each failed create once. Await the background setup before starting the next batch.
