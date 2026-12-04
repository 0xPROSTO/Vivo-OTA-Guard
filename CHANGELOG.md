# Changelog

## v1.0

First release.

- **Server override.** Points the vivo updater's update servers (checks, early access, beta) at `127.0.0.1` through
  its own debug mode (`persist.sys.u.debug`, `persist.sys.u.server.addr`). Stored in `/data/property`, so it keeps
  working after a reboot even without root.
- **Network block.** `iptables`/`ip6tables` `REJECT` for the updater's uid, put back whenever root returns:
  `service.sh` for regular root, `late-load.sh` and a `late-load.d` hook for temporary root.
- **WebUI.** Status of root, the override (in memory and on disk), the network block with a rejected-packet counter,
  restore after reboot, the OTA folders, `update_engine` and the updater version; deleting downloaded update files;
  stopping an `update_engine` job or resetting an already written slot.
- **Lifting** only through seven confirmations of six kinds. Lifting checks that the blocks are gone before it
  removes the module; if something fails, the module stays.
- Nothing is written to system partitions and nothing is mounted.

Verified on vivo X300, firmware 17.1.13.6, Updater 4.9.32.1.

**Install:** download `ZeroXWare-OTA-Guard-v1.0.zip` below and install it from KernelSU, Magisk or APatch.
Protection is on right after the install, no reboot needed.
