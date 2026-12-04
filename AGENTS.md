# Agent notes

- Never write to system partitions (`/system`, `/system_ext`, `/vendor`, `/product`, `/odm`, `/dev/block/*`,
  boot images): no `remount`, `dd`, flashing, overlay mounts. The module works only through `/data`, properties and the
  runtime firewall. Keep `skip_mount` and do not add `system/` or `system.prop`.
- On a test phone never start, resume or trigger an OTA download or install in the vivo updater.
- Do not run a real `guard.sh lift` on a phone unless its owner asks; `lift --dry-run` is safe. Test lifting on a copy
  of `guard.sh` with dummy property names and a harmless package.
- Commit messages: one Conventional Commits header line, no body, no trailers.
- Shell scripts must stay POSIX `sh` (Android `mksh`/toybox); check with `sh -n`. The zip is built by `build.py`.
- Releases: bump `version`/`versionCode` in `module/module.prop`, add a `## vX.Y` section to `CHANGELOG.md`, push
  tag `vX.Y`; `.github/workflows/release.yml` checks, builds and publishes.
