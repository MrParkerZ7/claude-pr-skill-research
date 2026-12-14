import { describe, expect, it } from 'vitest'
import { API_PORT, apiUserData } from './userData.ts'

describe('apiUserData', () => {
  const script = apiUserData({
    region: 'ap-southeast-1',
    bucket: 'artifacts-1a2b3c',
    key: 'api/0123456789abcdef.jar',
  })

  it('is a bash script that stops at the first failure', () => {
    expect(script.startsWith('#!/bin/bash\nset -euo pipefail\n')).toBe(true)
  })

  it('installs Java 21 and copies the jar from the artifact bucket, in the stack region', () => {
    expect(script).toContain('retry dnf install -y java-21-amazon-corretto-headless\n')
    expect(script).toContain(
      "retry aws s3 cp 's3://artifacts-1a2b3c/api/0123456789abcdef.jar' /opt/prskill/api.jar --region 'ap-southeast-1' --only-show-errors\n",
    )
  })

  it('tries each network step again for five minutes, then fails the boot', () => {
    expect(script).toContain('retry() {\n  for attempt in $(seq 1 30); do\n    "$@" && return 0\n')
    expect(script).toContain('    sleep 10\n  done\n  return 1\n}\n')
  })

  it('runs the API as a service of its own user, on the origin port, restarted when it stops', () => {
    expect(script).toContain('useradd --system --no-create-home --shell /sbin/nologin prskill')
    expect(script).toContain('User=prskill\n')
    expect(script).toContain(`-jar /opt/prskill/api.jar --server.port=${API_PORT}\n`)
    expect(script).toContain('Restart=always\n')
    expect(script).toContain(
      'NoNewPrivileges=true\nProtectSystem=strict\nProtectHome=true\nPrivateTmp=true\n',
    )
    expect(script.endsWith('systemctl enable --now prskill-api.service\n')).toBe(true)
  })

  it.each([
    { region: 'ap-southeast-1', bucket: "artifacts'; reboot; '", key: 'api/x.jar' },
    { region: 'ap-southeast-1', bucket: 'artifacts', key: 'api/$(reboot).jar' },
    { region: 'ap-southeast-1', bucket: 'artifacts', key: '' },
    { region: "x'; reboot; '", bucket: 'artifacts', key: 'api/x.jar' },
  ])('refuses a value the script cannot quote safely: %j', (boot) => {
    expect(() => apiUserData(boot)).toThrow(/holds a character the script cannot take/)
  })
})
