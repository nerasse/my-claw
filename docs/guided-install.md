# Guided installation on a dedicated VPS

The guided installation is an optional path alongside the native installer and Compose. A paired phone talks directly to one personal server. There is no MyClaw Cloud account, control plane, VPN or credential relay. An existing installation can still pair normally.

**Experimental.** Test this on a blank machine with an independent provider console. Never run it on a shared server. It installs system packages, can enable Docker and exposes a public HTTPS endpoint. The compatibility checks catch common conflicts. They cannot prove that a machine is unused.

## Native diagnostics

The verified guided archive includes a standalone Python program for a pinned, administrator-authorized SSH session. It runs with isolated Python from stdin and accepts the same hostname as the original installation. No resident root API, shell supplied by the agent, service-owned Python module or pairing token is used for administration. These checks do not change the installation.

The fixed response is `CARE1 services https appUpdates disk reboot linux last`. Services cover the native user units, loopback listeners and a 401 for anonymous health requests. HTTPS checks the local nginx route with certificate validation for the original hostname and the renewal units. It cannot verify public routing or predict the next renewal. App updates indicate a running, enabled timer. Disk requires 1 GiB free on each checked filesystem. The reboot field is based on the distribution marker, not a running-kernel comparison. Linux scheduling and evidence of a recent successful run are independent. Unknown is never a successful check.

Mismatched or unsafe native installation records stop with status 45. A public binding on a known private port or a successful anonymous health request stops with 46. Other failures are reduced to status words. Output contains no host, process details, paths, credentials or invitation.

## Native Linux updates

Only a receiver with `# native-care-v1` accepts the optional fourth argument `care`. After deployment, before requesting a short-lived invitation, it runs the verified helper in install mode. Older clients still receive just the invitation. Existing paired installations can run `health` or `enable` using the same fixed program from a new pinned SSH connection. Neither action runs setup or pairs a device.

The helper takes the native installation lock and checks available space, private services, authenticated engine activity, browser pages, saved work, downloads and VNC connections. It reads service data only as the unprivileged user. Unknown activity defers a change. Initial setup has no paired device to ask yet and requires an unclaimed configuration. The service user's view of activity is advisory. It never grants privileges.

On Debian 13 or Ubuntu 24.04 the helper inspects the actual APT timers, schedule, origins and index metadata. A recognized active policy stays untouched. An inactive timer, explicit opt-out, unsupported sources or custom policy may require administrator review. Before activation it refreshes indexes, simulates any missing dependencies and rejects package replacements, removals or unrelated upgrades. A temporary `99myclaw-pending` fragment keeps the package's own post-install scripts from scheduling upgrades before a successful `unattended-upgrade --dry-run`. Installation of missing packages runs in a separate systemd unit. An interrupted attempt can leave the exact pause fragment in place. Retry on the same host when APT is idle. No package lock is deleted or package rollback attempted.

The helper never runs a full upgrade, adds an automatic reboot or edits SSH, network policy or credentials. Subsequent unattended runs follow the distribution's schedule and allowed origins, which may include the base release. They can restart services independently of MyClaw activity. An active policy does not prove that patches were installed. A recent successful distribution stamp is reported separately, including successful runs with no eligible packages. See [Debian unattended-upgrade](https://manpages.debian.org/trixie/unattended-upgrades/unattended-upgrade.8.en.html) and [Ubuntu automatic updates](https://ubuntu.com/server/docs/how-to/software/automatic-updates/).

## Native installation progress

The receiver sends optional `MCSTEP1 <phase>` lines on SSH stderr. The ordered vocabulary is `verify`, `initialize`, `packages`, `download`, `start`, `https`, `updates` and `pair`. A milestone means the step has started. Retries can skip work. No elapsed time or number of events proves success. The exit code and the original stdout receipt remain authoritative.

The systemd unit appends only fixed step names in the receiver's private staging directory. The receiver filters and relays them. A lost SSH connection can remove that directory without interrupting deployment. There is no progress endpoint, persistent status log or change to the pairing protocol. Clients without progress support can ignore stderr.

## Native mode on Android

The native choice uses the regular Linux layout. It needs a dedicated, fresh Debian 13 or Ubuntu 24.04 x86-64 host with systemd, Python 3 and a directly assigned public IPv4. A single A record without AAAA is also supported. Plan for 4 GB RAM and 30 GB disk. The fresh probe requires 2,900 MiB available and 10 GiB free under /opt. SSH and TCP 80/443 must be reachable. No provider API, firewall rules or SSH settings are changed.

1. The phone pins the SSH host key, asks for credentials, runs the read-only native probe and presents the plan before any install. It refuses common conflicts, including Docker, existing MyClaw layouts and web servers. It cannot certify that a machine is disposable. There is no in-place Docker conversion.
2. The receiver verifies the approved mode, address and uploaded bytes. A transient systemd service runs the reviewed package. It prepares the upstream Linux layout, installs dependencies from the frozen Bun lockfile and calls `packaging/install.sh --user myclaw --guided-source` followed by the normal unprivileged `update.sh --activate`. Package repositories, GitHub, npm, PyPI, runtime and browser downloads must be reachable. The APK digest covers the uploaded source, not these external services or every transitive download.
3. The assistant runs as the dedicated Linux user `myclaw` under systemd with linger. Its shell runs on the host. The assistant can access that user's home, configuration, tokens, browser profile, release tree and workspaces. It has no automatic sudo or root grant. There are no container resource limits. The upstream update timer stays enabled. The updater refuses older payloads missing the loopback option before switching releases. This compatibility check depends on the shipped TypeScript adapter path and must follow future refactors.
4. The channel listens on 127.0.0.1:18080. The browser and desktop stay local. The distribution nginx service uses the same proxy template as Docker, with a private challenge directory. TCP 80 serves the ACME challenge and TCP 443 serves HTTPS and WSS. Certbot uses a dedicated Python environment and a system timer every six hours, including for [short-lived IP certificates](https://letsencrypt.org/2026/03/11/shorter-certs-certbot/). The installer tests the trusted connection and expects anonymous health to return 401 before requesting a one-use invitation through the standard CLI.
5. After interruption, wait for the transient job to finish, then use the same address, fingerprint and native mode. The receiver checks the cached bundle under `/opt/myclaw-native`. A prepared tree is activated as its service user without another root installation. HTTPS state lives under `/etc/myclaw-native-https`. A connected device must invite other devices. Foreign or altered state may require manual recovery. This is checkpointed setup, not an OS snapshot or a complete rollback.

Before an initial deployment or unfinished installation the SSH receiver waits up to 15 minutes for
`cloud-init status --wait --format json`, then checks the approved plan again. Absent or disabled
cloud-init and completed boots with recoverable warnings are supported. A ready installation does
not rerun this first-boot gate. The deployment itself still has a 40-minute systemd deadline.
One known image requests an SSH reload during `bootcmd` before the daemon starts. Setup accepts
that specific exit 1 only when the root-private boot configuration matches all three provider
commands, every stage finished, no other error occurred, SSH started after the failed stage,
the service is active and `sshd -t` succeeds. It never runs the boot commands or edits SSH.
The historical cloud-init error stays visible. Other failed boots still stop deployment.
Package operations retry lock contention for up to 180 seconds per command. They never delete locks,
force through an interrupted transaction or reset cloud-init. A disconnected phone can retry.

| Native exit | Next action |
|---|---|
| 40 | Boot is still running or its status is unknown. Wait and check again. |
| 41 | Another package transaction is busy. Wait and check again. |
| 42 | Package state needs attention. Have an administrator inspect `dpkg --audit`. |
| 43 | The provider's provisioning failed. Check `cloud-init status --long` privately with the provider before retrying. |
| 44 | The owner, state files, device configuration or installation layout disagree. Preserve the server and ask for help. |

The receiver checks the service account and its UID before reusing a setup. It reads device
history as that account. A device that connected once ends first pairing (exit 38), even if later
disabled. The receiver stops before saving the upload or starting a job. The CLI repeats its own
check at pairing time. An unused invitation does not block a retry.

The root installer prepares the release in a private directory. Only after the runtime checks
succeed does it move the tree to `pending` under `/opt/myclaw-native`. A retry can complete the
`prepared` marker and publish by rename to `/opt/my-claw`. Existing prepared installations are
supported. A visible tree without its checkpoint is never replaced automatically. A crash before
`pending` may repeat package work or leave private staging files. There is no filesystem rollback.

Native mode does not include Docker-specific protection, automatic OS patching, backups, privileged administration tools or removal of host changes. Do not apply the Compose maintenance or removal instructions below to it. Rebuilding the disposable host discards all its data.

For a local smoke test, mount the built archive read-only as `/input/my-claw-guided.tar.gz` and `tests-e2e/guided/native-engine.sh` as a read-only script in a disposable Linux engine image with the matching `/app/node_modules`, jq and Bun. Run the script as a non-root user with `--network none`. It checks the real loopback socket, CLI, first pairing, replay rejection and authenticated chat handshake. It does not install system packages or contact a certificate authority.

## Build the server package

From a clean source checkout use Node 24, Git with `archive --mtime` support and tar.

```sh
node scripts/pack-guided.mjs
GUIDED_E2E=1 node --test tests-e2e/guided/*.node.mjs
```

The package contains a fixed list of inputs from one committed tree, including the installer modules. Review both before building. The packer refuses local changes to the installer, except Windows line endings. A new server version does not require updating a second version constant. The revision is a SHA-256 of the normalized Docker context. The same source can be built from a shallow checkout. Docker still fetches base images and dependencies. Keep a record of the built image IDs.

Give the app builder `dist/my-claw-guided.tar.gz` and its verified SHA-256. A digest only authenticates a download if obtained independently from a trusted source. Android sends the embedded archive over the SSH session the user approved. Use the root-level `check.sh` and `receive.sh` for Docker or the pair under `native/` for native mode. Both check the plan again before deploying and return the invitation outside the systemd journal.

## Docker mode

The remaining instructions cover the container installation. The last successful Docker package is accessible in `/opt/myclaw-easy-tools/current`.

### Retrying an interrupted installation

Check the same server and SSH fingerprint again. A running deployment must finish before another attempt. The phone uploads its signed build's package again. The receiver verifies the upload and compares it with any cached copy for that digest. Incomplete uploads never become active. A retry of the same package reuses one release directory, the running services, the data volumes and the existing HTTPS configuration. Older installer versions can have their own directories.

An unclaimed first login can receive a new invitation for the same device. The code itself is single-use. After a device has connected to chat, use that device to invite another phone. Do not reset the server or remove its volumes to retry pairing.

## Manual equivalent for Docker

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
