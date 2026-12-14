/** Where the API listens on the instance, and the CloudFront origin's port. */
export const API_PORT = 8080

export type ApiBoot = {
  /** The stack's region, and the artifact bucket and the jar's key in it. */
  region: string
  bucket: string
  key: string
}

const SAFE = /^[A-Za-z0-9._/-]+$/

/**
 * The instance's first-boot script (cloud-init runs it as root): install Corretto 21, copy the jar from the artifact
 * bucket, and run it as a systemd service under a user of its own.
 *
 * The instance has no public address until its Elastic IP is attached, a few seconds after it starts, so each step
 * that needs the network is tried 30 times, 10 s apart (at least five minutes in all). The jar's key names its
 * content, so a new jar is a new script, and the stack replaces the instance rather than changing one in place.
 */
export function apiUserData(boot: ApiBoot): string {
  for (const [name, value] of Object.entries(boot)) {
    if (!SAFE.test(value))
      throw new Error(`user data: ${name} "${value}" holds a character the script cannot take`)
  }
  return `#!/bin/bash
set -euo pipefail

retry() {
  for attempt in $(seq 1 30); do
    "$@" && return 0
    echo "attempt $attempt failed: $*" >&2
    sleep 10
  done
  return 1
}

retry dnf install -y java-21-amazon-corretto-headless
id prskill >/dev/null 2>&1 || useradd --system --no-create-home --shell /sbin/nologin prskill
install -d -m 0755 /opt/prskill
retry aws s3 cp 's3://${boot.bucket}/${boot.key}' /opt/prskill/api.jar --region '${boot.region}' --only-show-errors
chmod 0644 /opt/prskill/api.jar

cat > /etc/systemd/system/prskill-api.service <<'UNIT'
[Unit]
Description=pr-skill research API
Wants=network-online.target
After=network-online.target

[Service]
User=prskill
ExecStart=/usr/bin/java -XX:MaxRAMPercentage=60 -jar /opt/prskill/api.jar --server.port=${API_PORT}
Restart=always
RestartSec=5
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true

[Install]
WantedBy=multi-user.target
UNIT

systemctl daemon-reload
systemctl enable --now prskill-api.service
`
}
