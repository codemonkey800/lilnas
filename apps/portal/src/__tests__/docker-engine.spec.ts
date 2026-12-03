/**
 * @jest-environment node
 */
import http from 'http'
import type { AddressInfo } from 'net'

import {
  getContainerNetworkBytes,
  inspectContainer,
  listContainers,
  resolveEndpoint,
  startContainer,
  stopContainer,
} from 'src/utils/docker-engine'

describe('resolveEndpoint', () => {
  it('defaults to the local socket', () => {
    expect(resolveEndpoint('')).toEqual({ socketPath: '/var/run/docker.sock' })
  })

  it('reads a unix:// DOCKER_HOST', () => {
    expect(resolveEndpoint('unix:///tmp/docker.sock')).toEqual({
      socketPath: '/tmp/docker.sock',
    })
  })

  it('reads a tcp:// DOCKER_HOST, defaulting the port to 2375', () => {
    expect(resolveEndpoint('tcp://portal-docker-proxy:2375')).toEqual({
      host: 'portal-docker-proxy',
      port: 2375,
    })
    expect(resolveEndpoint('tcp://proxy')).toEqual({
      host: 'proxy',
      port: 2375,
    })
  })

  it('rejects other schemes', () => {
    expect(() => resolveEndpoint('ssh://host')).toThrow(
      'Unsupported DOCKER_HOST',
    )
  })
})

describe('Engine requests over DOCKER_HOST=tcp://', () => {
  const originalDockerHost = process.env.DOCKER_HOST
  const requests: string[] = []
  let server: http.Server

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      requests.push(`${req.method} ${req.url}`)
      const path = req.url ?? ''

      if (path === '/containers/json') {
        res.end(JSON.stringify([{ State: 'running', Labels: { a: 'b' } }]))
      } else if (path === '/containers/missing/json') {
        res.statusCode = 404
        res.end(JSON.stringify({ message: 'No such container: missing' }))
      } else if (path === '/containers/lilnas-browser/json') {
        res.end(JSON.stringify({ State: { Status: 'running', Running: true } }))
      } else if (path.startsWith('/containers/lilnas-browser/stats')) {
        res.end(
          JSON.stringify({
            networks: {
              eth0: { rx_bytes: 10, tx_bytes: 5 },
              eth1: { rx_bytes: 1, tx_bytes: 2 },
            },
          }),
        )
      } else if (path === '/containers/lilnas-browser/start') {
        res.statusCode = 204
        res.end()
      } else {
        // What the socket proxy answers for anything off its allow-list.
        res.statusCode = 403
        res.end('Forbidden')
      }
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    process.env.DOCKER_HOST = `tcp://127.0.0.1:${port}`
  })

  afterAll(async () => {
    if (originalDockerHost === undefined) {
      delete process.env.DOCKER_HOST
    } else {
      process.env.DOCKER_HOST = originalDockerHost
    }
    await new Promise(resolve => server.close(resolve))
  })

  beforeEach(() => {
    requests.length = 0
  })

  it('lists containers', async () => {
    await expect(listContainers()).resolves.toEqual([
      { State: 'running', Labels: { a: 'b' } },
    ])
    expect(requests).toEqual(['GET /containers/json'])
  })

  it('inspects a container, and maps 404 to null', async () => {
    await expect(inspectContainer('lilnas-browser')).resolves.toEqual({
      Status: 'running',
      Running: true,
    })
    await expect(inspectContainer('missing')).resolves.toBeNull()
  })

  it('sums network bytes from one-shot stats', async () => {
    await expect(getContainerNetworkBytes('lilnas-browser')).resolves.toBe(18)
    expect(requests).toEqual([
      'GET /containers/lilnas-browser/stats?stream=false&one-shot=true',
    ])
  })

  it('starts and stops by name', async () => {
    await startContainer('lilnas-browser')
    // The fake answers 403 here, like the proxy does for anything it blocks.
    await expect(stopContainer('lilnas-browser')).rejects.toMatchObject({
      statusCode: 403,
      message: 'Forbidden',
    })
    expect(requests).toEqual([
      'POST /containers/lilnas-browser/start',
      'POST /containers/lilnas-browser/stop?t=15',
    ])
  })
})
