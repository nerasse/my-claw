# Guided installation on a dedicated VPS

The guided installation is an optional path alongside the native installer and Compose. A paired phone talks directly to one personal server. There is no MyClaw Cloud account, control plane, VPN or credential relay. An existing installation can still pair normally.

**Experimental.** Test this on a blank machine with an independent provider console. Never run it on a shared server. It installs system packages, can enable Docker and exposes a public HTTPS endpoint. The compatibility checks catch common conflicts. They cannot prove that a machine is unused.

## Build the server package

From a clean source checkout use Node 24, Git with `archive --mtime` support and tar.

```sh
node scripts/pack-guided.mjs
GUIDED_E2E=1 node --test tests-e2e/guided/*.node.mjs
```

The package contains a fixed list of inputs from one committed tree, including the installer modules. Review both before building. The packer refuses local changes to the installer, except Windows line endings. A new server version does not require updating a second version constant. The revision is a SHA-256 of the normalized Docker context. The same source can be built from a shallow checkout. Docker still fetches base images and dependencies. Keep a record of the built image IDs.

Give the app builder `dist/my-claw-guided.tar.gz` and its verified SHA-256. A digest only authenticates a download if obtained independently from a trusted source. Android sends the embedded archive over the SSH session the user approved. `check.sh` emits one machine-readable line. `receive.sh` checks the archive before extraction, rechecks the approved plan, uses a temporary systemd unit to deploy, then returns the one-use invitation on the original connection. The app can retry the diagnostic if it loses contact. The last successful mobile package is accessible in `/opt/myclaw-easy-tools/current`.

### Retrying an interrupted installation

Check the same server and SSH fingerprint again. A running deployment must finish before another attempt. The phone uploads its signed build's package again. The receiver verifies the upload and compares it with any cached copy for that digest. Incomplete uploads never become active. A retry of the same package reuses one release directory, the running services, the data volumes and the existing HTTPS configuration. Older installer versions can have their own directories.

An unclaimed first login can receive a new invitation for the same device. The code itself is single-use. After a device has connected to chat, use that device to invite another phone. Do not reset the server or remove its volumes to retry pairing.

## Manual equivalent

Use a fresh Ubuntu 24.04 or Debian 13 amd64 VPS with systemd, Python 3, at least 4 GB RAM and 30 GB disk. Ensure the distribution package repositories are enabled. Use a single public IPv4 assigned to the host, or a name with one A record and no AAAA or CDN. NAT hosts are not supported. Permit SSH and TCP 80/443 at the provider. Keep all other ports private.

Transfer the package via verified SSH. As administrator, verify it against the locally reviewed checksum before extracting it in a new private directory. Keep this directory for maintenance. Replace the sample name with the real hostname or IPv4.

```bash
umask 077
tar --no-same-owner -xzf my-claw-guided.tar.gz
HOST=assistant.example.org
bash run.sh inspect "$HOST"
bash https.sh plan --host "$HOST"
```

Proceed only after `EASY1 OK` and a review of the proposed changes. The next command authorizes installation and accepts the [Let's Encrypt terms](https://letsencrypt.org/repository/). The certificate exposes the hostname or IP publicly.

```bash
bash run.sh apply "$HOST" --yes
bash run.sh status "$HOST"
bash run.sh pair "$HOST"
```

Keep the pairing link secret. Use its code on the phone within ten minutes. Invite later devices from an existing device. Check connectivity on cellular data as well as local status. If the certificate request fails, check provider firewall settings, DNS, IPv4 ownership and ACME rate limits before retrying.

## Runtime and data

The project uses a local Docker daemon and a fixed project name. The engine is published on loopback, normally 18080. The browser has no published port. Both use a read-only root filesystem, UID 1000 and the same persistent profile. The agent has tools and network access. Chromium uses the upstream container's no-sandbox configuration. Never share this profile among unrelated people or give the agent the Docker socket, host credentials or recovery files.

Nginx listens on the host network for HTTP-01 challenges on 80 and HTTPS/WSS on 443. Certbot checks renewal every six hours. The proxy watches for changed certificate targets. Monitor expiry independently, especially with short-lived IP certificates. Run `bash https.sh renew --host "$HOST" --yes` for an immediate check. The engine owner manifest, Compose descriptor and TLS state live under `/opt/myclaw-easy` and `/opt/myclaw-easy-https`. Changed ownership or missing volumes stop automated recovery.

## Backups, upgrades and removal

Install `age` and prepare a private backup directory. Backups briefly stop both services, include the complete home volume including tokens, and exclude temporary files, images and TLS state. Copy archives off the host. Store the decryption key separately. For noninteractive copies supply `--recipient` with a public age X25519 key. Without it, age prompts for a passphrase.

```bash
mkdir -m 700 /srv/myclaw-backups
archive="/srv/myclaw-backups/profile-$(date -u +%Y%m%dT%H%M%SZ).tar.age"
bash install.sh backup --archive "$archive" --yes
bash run.sh status "$HOST"
```

Restore a trusted archive on an empty destination with the original package, Docker and age. Use `bash images.sh --yes`, then `bash install.sh restore --host "$HOST" --archive "$archive" --yes` before any apply. Add `--identity /absolute/path/to/key` for an age key file with mode 0600. Reapply HTTPS. Keep the original host stopped when enabling the replacement to avoid duplicate schedules. A partial restore is quarantined.

For an upgrade, use the reviewed new package, build with `bash images.sh --yes`, then run `bash install.sh update --archive "$newArchive" --yes` with a new filename. A new copy of the profile is activated after a cold backup. A failed activation attempts to restore the prior profile. Verify status and keep the previous package and volumes until the new version is accepted. Monitor disk usage. Changing the engine under an identical version is refused.

Remove public ingress before stopping the engine.

```bash
bash https.sh uninstall --host "$HOST" --yes
bash install.sh uninstall --yes
```

This leaves images, data, certificates, tools, system packages and state for recovery. Never run a global Docker cleanup to remove a single installation.

## Protect a dedicated VPS from Android

The guided Android build recommends protection during setup. Pairing alone leaves the
existing SSH policy unchanged. A working chat and a valid HTTPS certificate do not
confirm that the firewall, SSH restrictions or scheduled backups are active.

- **New installation or interrupted setup.** Choose **Install and protect** or
  **Resume and protect**. The phone keeps its verified administrator connection
  briefly through pairing. To defer, choose **Protect later** and confirm the warning.
- **Already paired.** Open **Settings → My VPS** on the connected Android profile.
  Verify the server address and compare its SSH fingerprint with the one in your
  provider's console before entering the current SSH password. Use root or a user
  with passwordless sudo. This path requires a working Guided installation with
  the host management tools. It reuses the installed tools, volumes and pairing.
  It does not reapply the installer, request a new invitation or replace an
  existing enrollment. Leave a key-only server on its existing policy.

The phone runs the bundled `check.sh HOST protection` probe for this second path.
Only a resumed installation may skip the Buildx check. Compose, the local Docker
endpoint and the container inventory are still checked. The phone separately
requires a ready manifest and recognized management files. Older installers can
require an accessible pairing page for their health check. Do not reopen pairing
or disable a firewall to get past a failed check.

The recovery check uses a local text console with a login session registered by systemd-logind.
Use the provider's virtual screen or serial console. A web terminal that connects through SSH
cannot confirm independent recovery. If your provider offers only SSH, defer protection
and secure the host separately. Check the provider firewall independently.

1. Keep the provider console open. The phone creates a maintenance key and verifies
   a separate SSH login as `myclaw-admin`. Save the console password and age backup
   identity securely outside the phone and VPS. The password grants console
   administrator access. Keep both secrets out of the assistant.
2. Sign in as `myclaw-admin` in the provider console. Run
   `sudo /usr/local/sbin/myclaw-guided` and wait for **Recovery verified**.
   Type `exit` to end the login session. Leave the console available.
3. Confirm in the app only after successful recovery verification. If interrupted,
   keep the recovery kit. Check access from the console and allow any rollback to
   complete before trying again. An open console login can delay account removal.
   Avoid deleting the profile, server state or data volumes to retry.

The trial turns off root and password SSH, enables an nftables input filter allowing SSH on the chosen port, HTTP, HTTPS, loopback and network essentials, and checks SSH again from a new connection. Existing authorized keys of other users remain valid. This filter does not restrict outbound traffic or Docker forwarding. A systemd timer schedules recovery ten minutes after enrollment if the phone fails to confirm. It removes the managed configuration, not packages or an existing installation. Check access independently after a failure. Never depend on this timer as the sole recovery mechanism.

The maintenance key has a forced command with a fixed set of operations. It cannot retrieve the console password or decrypt backups. Confirmation enables unattended distribution upgrades and a daily encrypted cold backup at 03:15 UTC. The last seven managed archives stay in `/var/backups/myclaw-guided`. Copy backups off the VPS and test restores with the saved identity. Protecting the host does not install new versions of MyClaw.

To recover after losing the phone, sign in at the provider console, use `sudo -i`, revoke the phone key in `/home/myclaw-admin/.ssh/authorized_keys` and revoke the device in MyClaw. For another phone use a paired device or the console's normal device invitation command. Review any local changes before removing protection. Keep an independent administrator login working throughout. Disable `myclaw-backup.timer` before uninstalling the server. Keep the backup archives and identity. To return to a clean machine, restore to a fresh VPS, verify access and release the old VPS with the provider.
