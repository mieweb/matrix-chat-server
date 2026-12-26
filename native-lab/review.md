# Independent review of direct TypeScript federation

The reviewer examined both layers, including recovery, queue limits, host trust, package contents, guest activation and rollback. The author addressed the following findings before publication.

- A crashed worker can leave a 30-second queue lease. On restart the sender sweeps again after 31 seconds. A test advances the clock and verifies a second attempt without a client write.
- One workspace uses a bounded ledger. Its 500-event budget is divided among the rooms to account for two destinations. Active workspace admission precedes room installation.
- The intermediate build includes the native modules it imports. The final build omits the former Synapse lab provider, reference fixture and service installer.
- The prior lab also reported Matrix transport. The new deployment check requires the TypeScript implementation marker from each server and its comparison result.

The final review found no remaining blocker in these changes. The reviewers used local tests and a simulated service manager. Only live access to the existing guest can prove its transition and the shutdown of its former Synapse services. One guest shares a service account and three separate signing keys. Membership stays fixed. Expired data remains in storage.
