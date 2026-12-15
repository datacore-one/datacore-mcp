// src/__tests__/http-transport.test.ts
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { startHttpServer, type StartedHttpServer } from '../server.js'

interface JsonRpcResponse {
  jsonrpc: string
  id: number | string | null
  result?: Record<string, unknown>
  error?: { code: number; message: string }
}

async function parseMcpResponse(res: Response): Promise<JsonRpcResponse> {
  const contentType = res.headers.get('content-type') ?? ''
  const raw = await res.text()
  if (contentType.includes('text/event-stream')) {
    const dataLines = raw
      .split('\n')
      .filter(line => line.startsWith('data:'))
      .map(line => line.slice(5).trim())
      .filter(Boolean)
    expect(dataLines.length).toBeGreaterThan(0)
    return JSON.parse(dataLines[dataLines.length - 1]) as JsonRpcResponse
  }
  return JSON.parse(raw) as JsonRpcResponse
}

async function postMcp(
  url: string,
  body: Record<string, unknown>,
  token?: string,
): Promise<{ status: number; body: JsonRpcResponse }> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
  }
  if (token) {
    headers.Authorization = `Bearer ${token}`
  }
  const res = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  })
  return { status: res.status, body: await parseMcpResponse(res) }
}

describe('HTTP Streamable Transport (stateless per-request Server)', () => {
  let tmpDir: string
  let savedDatacorePath: string | undefined
  let savedCorePath: string | undefined
  let started: StartedHttpServer | null = null

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'datacore-mcp-http-'))
    savedDatacorePath = process.env.DATACORE_PATH
    savedCorePath = process.env.DATACORE_CORE_PATH
    delete process.env.DATACORE_PATH
    process.env.DATACORE_CORE_PATH = tmpDir
  })

  afterEach(async () => {
    if (started) {
      await started.close()
      started = null
    }
    if (savedDatacorePath !== undefined) process.env.DATACORE_PATH = savedDatacorePath
    else delete process.env.DATACORE_PATH
    if (savedCorePath !== undefined) process.env.DATACORE_CORE_PATH = savedCorePath
    else delete process.env.DATACORE_CORE_PATH
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  it('GET /health returns 200 { status: "ok" }', async () => {
    started = await startHttpServer({ host: '127.0.0.1', port: 0, tokenMap: new Map() })
    const res = await fetch(`http://127.0.0.1:${started.port}/health`)
    expect(res.status).toBe(200)
    const data = await res.json() as { status: string; version: string }
    expect(data.status).toBe('ok')
    expect(typeof data.version).toBe('string')
  }, 30000)

  it('returns 401 for unauthorized POST /mcp when token auth is enabled', async () => {
    const tokenMap = new Map([['valid-token-123', 'worker']])
    started = await startHttpServer({ host: '127.0.0.1', port: 0, tokenMap })

    const noAuth = await fetch(started.url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    })
    expect(noAuth.status).toBe(401)

    const wrongAuth = await fetch(started.url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        Authorization: 'Bearer wrong-token',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
    })
    expect(wrongAuth.status).toBe(401)

    const ok = await postMcp(
      started.url,
      { jsonrpc: '2.0', id: 3, method: 'tools/list', params: {} },
      'valid-token-123',
    )
    expect(ok.status).toBe(200)
    expect(ok.body.error).toBeUndefined()
    expect(Array.isArray(ok.body.result?.tools)).toBe(true)
  }, 30000)

  it('handles 5 sequential and 5 concurrent POST /mcp requests without crashing on the 2nd request', async () => {
    started = await startHttpServer({ host: '127.0.0.1', port: 0, tokenMap: new Map() })

    const requests: Array<Record<string, unknown>> = [
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'http-test', version: '1.0.0' },
        },
      },
      { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
      {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'datacore_date', arguments: { op: 'dow', date: '2026-12-14' } },
      },
      {
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'datacore_date', arguments: { op: 'today' } },
      },
      {
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: { name: 'datacore_date', arguments: { op: 'org-stamp', date: '2026-12-14' } },
      },
    ]

    // 5 sequential requests (previously crashed on request #2 with "Already connected to a transport")
    for (const req of requests) {
      const resp = await postMcp(started.url, req)
      expect(resp.status).toBe(200)
      expect(resp.body.jsonrpc).toBe('2.0')
      expect(resp.body.id).toBe(req.id)
      expect(resp.body.error).toBeUndefined()
      expect(resp.body.result).toBeDefined()
    }

    // Verify datacore_date payload on a fresh call
    const dateResp = await postMcp(started.url, {
      jsonrpc: '2.0',
      id: 99,
      method: 'tools/call',
      params: { name: 'datacore_date', arguments: { op: 'dow', date: '2026-12-14' } },
    })
    expect(dateResp.status).toBe(200)
    const content = dateResp.body.result?.content as Array<{ type: string; text: string }>
    expect(Array.isArray(content)).toBe(true)
    const lastText = content[content.length - 1]?.text ?? ''
    expect(lastText).toContain('Mon')

    // 5 concurrent requests in flight at once
    const concurrent = await Promise.all(
      requests.map((req, idx) =>
        postMcp(started!.url, { ...req, id: 100 + idx }),
      ),
    )
    for (let idx = 0; idx < concurrent.length; idx++) {
      expect(concurrent[idx].status).toBe(200)
      expect(concurrent[idx].body.jsonrpc).toBe('2.0')
      expect(concurrent[idx].body.id).toBe(100 + idx)
      expect(concurrent[idx].body.error).toBeUndefined()
      expect(concurrent[idx].body.result).toBeDefined()
    }
  }, 30000)

  it('returns a clean JSON-RPC error response without unhandled rejection when server creation throws', async () => {
    let calls = 0
    started = await startHttpServer({
      host: '127.0.0.1',
      port: 0,
      tokenMap: new Map(),
      createMcpServer: () => {
        calls += 1
        throw new Error('simulated server creation failure')
      },
    })

    const res = await fetch(started.url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    })
    expect(res.status).toBe(500)
    const body = await res.json() as JsonRpcResponse
    expect(body.jsonrpc).toBe('2.0')
    expect(body.error?.code).toBe(-32603)
    expect(calls).toBe(1)
  }, 30000)
})
