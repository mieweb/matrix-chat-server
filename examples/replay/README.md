# Replay a synthetic SuperChat scenario

Use `replayArchive(chat, input, sessionFor)` from `archive.mjs` with an in-process test server. Pass a parsed `superchat/v1` archive or its JSON text. Map each actor alias to an authorized test session with `sessionFor(id)`. The default passes the alias straight to the example identity fixture. Never expose this shortcut as a public login.

The result contains `roomId`, `events`, projected `messages` and a portable `archive` reconstructed from paginated Matrix history. A send’s reference is its one-based position among all archive actions. The destination assigns fresh event IDs and timestamps. The test room’s topic stores synthetic actor aliases and names. Credentials stay out of the archive.

Use `exportArchive(events)` only for a complete replay room in forward order. It rejects redactions and contexts that a linear archive cannot preserve. Import validates the scenario before writing but a transport failure can leave a partially populated test room.

Run `npm test` for local fixtures. Set `SUPERCHAT_SAMPLES` to the absolute path of a trusted `examples/superchat-lab/samples.mjs` from [the reference checkout](https://github.com/mieweb/ui/tree/20bf36ed22abf67d224ba0e071805d79fe25aa0e/examples/superchat-lab) to run the five external round trips as well. The test imports that module as JavaScript.
