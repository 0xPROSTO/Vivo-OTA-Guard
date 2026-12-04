# ZeroXWare OTA Guard

A root module for vivo phones that keeps the system updater (`com.bbk.updater`) from finding and downloading new
firmware, including updates vivo pushes without asking.

It writes nothing to system partitions and mounts nothing: everything lives in `/data/adb`, `/data/property` and the
runtime firewall.

> **Lift protection before you remove root for good.** The server override is meant to outlive root. Without root
> there is no way to undo it short of a factory reset. See [Lifting protection](#lifting-protection).

<table>
  <tr>
    <td align="center">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/status-dark.png">
        <img src="docs/screenshots/status-light.png" width="180" alt="Protection status: root, server override, network block, restore after reboot">
      </picture>
    </td>
    <td align="center">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/updates-dark.png">
        <img src="docs/screenshots/updates-light.png" width="180" alt="Updates: downloaded files and a running update_engine job, with delete and stop buttons">
      </picture>
    </td>
    <td align="center">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/lift-plan-dark.png">
        <img src="docs/screenshots/lift-plan-light.png" width="180" alt="Lifting, step 1 of 7: the exact plan and three check boxes">
      </picture>
    </td>
    <td align="center">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/lift-hold-dark.png">
        <img src="docs/screenshots/lift-hold-light.png" width="180" alt="Lifting, step 2 of 7: hold the button for 5 seconds">
      </picture>
    </td>
  </tr>
  <tr>
    <td align="center"><sub>Protection status</sub></td>
    <td align="center"><sub>An update caught in time</sub></td>
    <td align="center"><sub>Lifting, step 1 of 7</sub></td>
    <td align="center"><sub>Lifting, step 2 of 7</sub></td>
  </tr>
</table>

<sub>Screenshots from the [WebUI demo](#webui-demo), so the data is made up.</sub>

## Why turning off auto download is not enough

- **Silent downloads.** Besides the user's *Auto download* switch, the update server can mark a package for silent
  download (`way=4`, `AssistantBean.isSilent()` in the updater). Such a package downloads whatever the switch says.
- **Smart installation.** With *Smart installation* on, a downloaded update is installed overnight on its own.
- **No way back.** Once an A/B update starts downloading through `update_engine`, the updater offers no cancel, and a
  locked bootloader does not let you roll the firmware back. A new build may also break your root.
- **DNS blocking does not work.** The updater resolves its hosts through its own HttpDNS and connects to IP addresses
  directly, so hosts files, Private DNS and ad blockers miss it.

## What the module does

| Layer | Needs root | After a reboot | What it covers |
| --- | --- | --- | --- |
| 1. Server override | once, to set it | keeps working, even with no root | update checks, early access, beta |
| 2. Network block | yes | restored when root is back | everything the updater sends, incl. its self-update and CDN |
| 3. Watch and clean up | yes | — | downloaded files, a running or finished `update_engine` job |

### 1. Server override (survives without root)

The updater has a debug mode. With `persist.sys.u.debug=true` it takes the base address of its update servers from
`persist.sys.u.server.addr` (`UToolsUtils.checkDeMode` → `getProxyValue` → `getServerAddress`). The module sets that
address to `https://127.0.0.1/`, so update checks, early-access queries and beta queries fail on the phone itself.
The updater's self-update uses a separate host that this override does not reach; layer 2 covers it.

`persist.*` properties are stored in `/data/property/persistent_properties`, so the override keeps working after a
reboot even when root is gone: a temporary root that was not restored yet, or root removed altogether. Root is needed
to set the properties, and to remove them: `adb shell` cannot change `persist.sys.*`.

### 2. Network block (root)

An `iptables`/`ip6tables` `REJECT` rule for the updater's uid. It closes everything the override does not reach: the
updater's self-update host and the download CDN. Firewall rules live until reboot, so the module puts the rule back
whenever root is available again:

- `service.sh` — regular root (KernelSU, Magisk, APatch);
- `late-load.sh` and `/data/adb/late-load.d/70-zeroxware-ota-guard.sh` — temporary-root setups that run a
  `late-load` stage when root is restored after a reboot.

Applying is idempotent and serialized with a lock, so several hooks running at once change nothing.

### 3. Watch and clean up

The WebUI lists files in `/data/ota_package/OTAPackage` and `/data/ota_package/VGCPackage` and can delete them while
`update_engine` is idle. If `update_engine` is busy, it can cancel the job (`update_engine_client --cancel`) or, when
an update is already written to the other slot, reset it (`--reset_status`) so the current firmware keeps booting.

## Requirements

- A vivo phone with `com.bbk.updater`. Verified on Updater 4.9.32.1 (vivo X300, firmware 17.1.13.6). On other updater
  versions the network block still works; the WebUI warns that the server override needs re-checking.
- KernelSU (or a fork), Magisk or APatch. The WebUI opens from KernelSU/APatch managers; with Magisk use KsuWebUI or
  MMRL.

## Install

Download `ZeroXWare-OTA-Guard-<version>.zip` from [Releases](https://github.com/0xPROSTO/Vivo-OTA-Guard/releases)
(or build it, see below) and install it from your root manager. Protection is on as soon as the install finishes;
no reboot needed.

## WebUI

- **Protection:** root and its type; the server override and whether it is saved to disk; the network block for
  IPv4/IPv6 with a rejected-packet counter; whether the module re-applied its blocks in this boot, when, from which
  hook, and what failed.
- **Updates:** the OTA folders with a delete button, the `update_engine` state with a stop button, the updater version
  and its auto-download and smart-install settings.
- **Module log** and **Apply again**.
- **Danger zone:** lifting protection.

The module description in the manager list shows a one-line status as of the last apply, and the manager's *Action*
button re-applies everything and prints a summary.

## Lifting protection

From the WebUI, through seven confirmations of six kinds: three check boxes next to the exact plan
(`lift --dry-run`), holding a button for 5 seconds, a slider dragged to the edge, a phrase typed by hand (the field
rejects paste), a sum to solve, *Are you sure?* with a countdown and shuffled buttons, and *Really, really sure?* with
four shuffled buttons where any wrong answer cancels.

Lifting first removes the firewall rules and deletes both properties from memory and from disk (`resetprop -p -d`),
then checks that they are really gone. Only then does it remove the boot hook, the module's state and the module
itself. If a check fails, the module stays so you can try again.

Removing the module from the manager list does **not** lift protection: the server override, the boot hook (which
does nothing without the module) and `/data/adb/zeroxware_ota_guard` stay. To lift after that, install the module
again and use the button, or do it by hand as root:

```sh
su -c 'resetprop -p -d persist.sys.u.server.addr; resetprop -p -d persist.sys.u.debug;
       rm -f /data/adb/late-load.d/70-zeroxware-ota-guard.sh; rm -rf /data/adb/zeroxware_ota_guard'
```

The firewall rule disappears with the next reboot.

## Command line

```sh
su -c 'sh /data/adb/modules/zeroxware_ota_guard/bin/guard.sh summary'
```

| Command | What it does |
| --- | --- |
| `status` | state as `key=value` lines (used by the WebUI) |
| `summary` | the same as readable text |
| `apply [reason]` | sets the override, the network block and the boot hook; records the result |
| `ota-clean` | deletes files from `/data/ota_package/{OTAPackage,VGCPackage}` while `update_engine` is idle |
| `ue-stop` | cancels a running `update_engine` job or resets an already written slot |
| `lift --dry-run` | prints what lifting would do |
| `lift --yes` | lifts everything and removes the module, with no confirmations |

Without root, check the override with `adb shell getprop persist.sys.u.debug` (`true`) and
`adb shell getprop persist.sys.u.server.addr` (`https://127.0.0.1/`).

## What it touches

| Where | What |
| --- | --- |
| `/data/adb/modules/zeroxware_ota_guard` | the module |
| `/data/adb/zeroxware_ota_guard` | last result, log and lock |
| `/data/adb/late-load.d/70-zeroxware-ota-guard.sh` | boot hook, only if `late-load.d` exists |
| `persist.sys.u.debug`, `persist.sys.u.server.addr` | the server override |
| `iptables`/`ip6tables` `OUTPUT` | one `REJECT` rule for the updater's uid |

## Build

```sh
python build.py
```

The zip lands in `build/`, with LF line endings and unix permissions.

Releases are built by GitHub Actions: bump `version` and `versionCode` in `module/module.prop`, add a matching
`## vX.Y` section to [CHANGELOG.md](CHANGELOG.md), then push a `vX.Y` tag.

## WebUI demo

Without the KernelSU bridge the page runs on made-up data and executes nothing:

```sh
python -m http.server --bind 127.0.0.1 --directory module/webroot
```

Add `#ota` to the address and reload for a downloaded update and a running download, or `#bad` for restore errors.

## Disclaimer

Not affiliated with vivo. Blocking system updates also blocks security patches. Use at your own risk.

## License

Copyright (C) 2026 ZeroX

This program is free software: you can redistribute it and/or modify it under the terms of the GNU General Public
License version 3 as published by the Free Software Foundation. It is distributed WITHOUT ANY WARRANTY. See
[LICENSE](LICENSE) for the full text.
