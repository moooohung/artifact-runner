# Reviewed sealed overlays

This is a manually dispatched, main-only transport for sealed bytes. The approved table is empty by default. A review of an exact SHA-256, byte count and expiry is recorded on main in the table before publication can be considered. The staged asset is independently checked against that entry and is not opened or executed.

A publish request first checks the **existing** `renderer-publish` environment using the run's scoped GitHub token. The environment must require reviewers, forbid self-review and include at least one explicitly configured individual reviewer. An unconfigured, missing or unreadable environment cannot schedule the publication job. An administrator should also disable protection-rule bypass when provisioning this environment.

After the protected job starts, the transport rechecks the exact environment ID and requires an approval receipt for that environment from a configured individual other than the dispatcher. The receipt must come from this run's review history. Reruns cannot publish because that API's history is keyed by run ID; start a new dispatch and review instead. Neither repository nor organization configuration variables serve as approval. The gate does not provision an environment, change variables, or create a delivery release.

Reviewers should check this run's immutable requested digest and the verified candidate step before approving. A clean static check or a draft review does not itself authorize publication.
