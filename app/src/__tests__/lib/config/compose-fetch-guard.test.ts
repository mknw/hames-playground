/**
 * The gateway runs the two web servers that take an address from images built
 * here, which hold redirects to the requested host (#754). The rule itself is
 * tested inside the images by `scripts/check-fetch-redirects.sh`; this pins that
 * the catalog still runs those images and still passes them the switch.
 *
 * MUTATION: point `fetch` or `web_search` back at its upstream image in
 * `configs/custom-catalog.yaml`.
 */

import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { parse } from 'yaml'

const REPO = path.resolve(__dirname, '../../../../..')
const read = (file: string) => readFileSync(path.join(REPO, file), 'utf8')

const catalog = parse(read('configs/custom-catalog.yaml')) as {
  registry: Record<string, { image: string; env?: { name: string; value: string }[] }>
}

describe.each([
  ['fetch', 'fetch', 'mcp_server_fetch'],
  ['web_search', 'web-search', 'duckduckgo_mcp_server.server'],
])('the %s server', (server, name, module) => {
  it('runs the guarded image, with its redirect switch', () => {
    expect(catalog.registry[server].image).toBe(`hames-mcp-${name}:local`)
    expect(catalog.registry[server].env).toContainEqual({
      name: 'FETCH_REDIRECTS',
      value: `{{${server}.redirects}}`,
    })
  })

  it('builds that image from a digest-pinned upstream, with the guard as its entrypoint', () => {
    const dockerfile = read(`docker/fetch-guard/Dockerfile.${name}`)
    // Every instruction: a second ENTRYPOINT wins, in any case or indentation. The
    // image test starts the server itself and would not see that, nor a wrong
    // module here.
    const lines = dockerfile.split('\n').filter((line) => line.trim() && !line.startsWith('#'))
    expect(lines).toEqual([
      expect.stringMatching(/^FROM \S+@sha256:[0-9a-f]{64}$/),
      'COPY redirect_guard.py /app/redirect_guard.py',
      `ENTRYPOINT ["python", "/app/redirect_guard.py", "${module}"]`,
    ])
  })

  it('leaves the switch unset in the shipped gateway configs, which keeps the rule', () => {
    for (const file of ['configs/mcp-config.yaml', 'configs/template.mcp-config.yaml']) {
      const config = parse(read(file)) as Record<string, Record<string, unknown>>
      expect(config[server], file).not.toHaveProperty('redirects')
    }
  })
})
