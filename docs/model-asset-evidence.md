# Offline model asset evidence (not a release approval)

The existing Daily report model gate stays unchanged: 14 nonempty models, at
most 307,200 bytes each; its archive and privacy checks still apply. This
separate tool collects review evidence. It does not change or call any workflow,
read report or history files, transfer artifacts, or extend deployment limits.

From the repository, give it only the public **assets directory** of a finished
build. Do not point it at a build still being written or use private report
data. Node.js and its built-in modules are the only dependencies.

```sh
node tools/model-asset-evidence.mjs path/to/dist/assets
node tools/model-asset-evidence.mjs path/to/second/dist/assets --expect <independently-reviewed-sha256>
node --test tools/model-asset-evidence.test.mjs
```

The report includes raw model bytes, largest size, empty and oversized counts,
and every model's filename, byte count and SHA-256. The inventory digest covers
the UTF-8 JSON encoding of its version and sorted rows: same-size substitutions,
renames, and additions change it. The expected digest must come from a separate
trusted review of the exact build, not from the directory currently being
checked. A matching digest confirms equality of these model files only. The
eight-character filename is checked for shape; it is not used as a digest.

Exit code 0 means local checks pass; 1 returns evidence but fails the file
limits, unique content, or expected inventory check; 2 means the inventory
could not be inspected as requested. A known digest cannot approve more or
larger files. This diagnostic is not a substitute for checking the actual
archives, their public/private split, provenance or publishing policy.

## Expanded package review

A local comparison counted 14 legacy models (3,207,310 bytes, largest 276,284)
and 30 expanded models (6,123,619 bytes, largest 389,292). Two expanded models
exceeded the single-file limit (389,292 and 366,360 bytes). These are on-disk
model bytes, not download bytes, memory use, or performance measurements.

Before proposing any exception, pin the exact asset inventory and matching
build. Compare cold/warm transferred bytes on the same routes, peak browser
memory on the same device/settings, and median and p95 gaps between submitted
frames for comparable desktop and mobile gameplay. Record the original route,
both routes into the expansion and the return/revisit. Report the instrumentation
and any samples that could not run. This change supplies package evidence only;
it has no expanded allowlist or approved runtime budget.

Run all repository tests locally with `npm test`. The inventory rechecks filenames before final file metadata; the filesystem is not snapshotted, so inspect only a completed build that is no longer changing.
