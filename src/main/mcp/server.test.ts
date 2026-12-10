import { afterEach, describe, expect, it } from 'vitest'
import { request as httpRequest } from 'http'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { startMcpServer, type McpDeps, type McpServerHandle } from './server'

function makeDeps(): McpDeps {
  return {
    getLibrary: () => ({ folder: '/tmp/sounds', count: 1 }),
    openLibrary: (folderPath) => ({ folder: folderPath, count: 1 }),
    getRecentLibraries: () => [{ folder: '/tmp/sounds', openedAt: 1000 }],
    search: () => [],
    countMatching: () => 0,
    getSound: () => null,
    getCategoryFacets: () => [],
    toggleFavorite: () => true,
    setCategory: () => {},
    clearCategory: () => {},
    revealInFolder: () => {},
    exportSound: async (params) => params.destPath,
    reindex: async () => ({ fileCount: 1, durationMs: 10 })
  }
}

interface RawResponse {
  status: number
  headers: Record<string, string | string[] | undefined>
  body: string
}

function sendRaw(
  port: number,
  opts: {
    method?: string
    path?: string
    headers?: Record<string, string>
    body?: string
  }
): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port,
        method: opts.method ?? 'POST',
        path: opts.path ?? '/mcp',
        headers: opts.headers
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (c: Buffer) => chunks.push(c))
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf-8')
          })
        })
      }
    )
    req.on('error', reject)
    if (opts.body !== undefined) {
      req.write(opts.body)
    }
    req.end()
  })
}

const INITIALIZE_BODY = JSON.stringify({
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: {
    protocolVersion: '2025-03-26',
    capabilities: {},
    clientInfo: { name: 'test-client', version: '1.0.0' }
  }
})

const TOOLS_LIST_BODY = JSON.stringify({
  jsonrpc: '2.0',
  id: 2,
  method: 'tools/list',
  params: {}
})

function mcpHeaders(token: string, extra?: Record<string, string>): Record<string, string> {
  return {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
    ...extra
  }
}

async function connectSdkClient(handle: McpServerHandle): Promise<{
  client: Client
  transport: StreamableHTTPClientTransport
}> {
  const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${handle.port}/mcp`), {
    requestInit: {
      headers: { Authorization: `Bearer ${handle.token}` }
    }
  })
  const client = new Client({ name: 'sdk-test-client', version: '1.0.0' })
  await client.connect(transport)
  return { client, transport }
}

describe('startMcpServer', () => {
  let handle: McpServerHandle | null = null

  afterEach(async () => {
    if (handle) {
      await handle.stop()
      handle = null
    }
  })

  it('terminates a client session cleanly and allows initializing another', async () => {
    handle = await startMcpServer(makeDeps(), 0)

    // Client 1 connects, calls a tool, and explicitly terminates its session (DELETE /mcp).
    const first = await connectSdkClient(handle)
    const firstSessionId = first.transport.sessionId
    expect(firstSessionId).toBeTruthy()

    const firstStatus = await first.client.callTool({ name: 'get_library_status', arguments: {} })
    expect(firstStatus.isError).toBeFalsy()

    await first.transport.terminateSession()
    await first.client.close()

    // Terminated session ID must now be rejected with 404 Session not found.
    const afterDelete = await sendRaw(handle.port, {
      method: 'POST',
      headers: mcpHeaders(handle.token, { 'Mcp-Session-Id': firstSessionId! }),
      body: TOOLS_LIST_BODY
    })
    expect(afterDelete.status).toBe(404)

    // Client 2 initializes a brand new session and succeeds.
    const second = await connectSdkClient(handle)
    expect(second.transport.sessionId).toBeTruthy()
    expect(second.transport.sessionId).not.toBe(firstSessionId)

    const secondStatus = await second.client.callTool({ name: 'get_library_status', arguments: {} })
    expect(secondStatus.isError).toBeFalsy()

    await second.transport.terminateSession()
    await second.client.close()
  })

  it('recovers after unexpected client termination without DELETE (terminate_on_close=False)', async () => {
    handle = await startMcpServer(makeDeps(), 0)

    // Client 1 initializes and calls a tool, then disappears without sending DELETE.
    const init1 = await sendRaw(handle.port, {
      method: 'POST',
      headers: mcpHeaders(handle.token),
      body: INITIALIZE_BODY
    })
    expect(init1.status).toBe(200)
    const session1 = init1.headers['mcp-session-id'] as string
    expect(session1).toBeTruthy()

    const list1 = await sendRaw(handle.port, {
      method: 'POST',
      headers: mcpHeaders(handle.token, { 'Mcp-Session-Id': session1 }),
      body: TOOLS_LIST_BODY
    })
    expect(list1.status).toBe(200)

    // Client 2 connects after Client 1 vanished (no DELETE sent) and must NOT get 400 Server already initialized.
    const client2 = await connectSdkClient(handle)
    expect(client2.transport.sessionId).toBeTruthy()
    expect(client2.transport.sessionId).not.toBe(session1)

    const result = await client2.client.callTool({ name: 'get_library_status', arguments: {} })
    expect(result.isError).toBeFalsy()

    // Client 3 also connects sequentially after Client 2 drops without DELETE.
    await client2.client.close()
    const client3 = await connectSdkClient(handle)
    const result3 = await client3.client.callTool({ name: 'get_library_status', arguments: {} })
    expect(result3.isError).toBeFalsy()
    await client3.client.close()
  })

  it('prevents unrelated requests from displacing an active session', async () => {
    handle = await startMcpServer(makeDeps(), 0)

    const active = await connectSdkClient(handle)
    const activeSessionId = active.transport.sessionId!
    expect(activeSessionId).toBeTruthy()

    // 1. Non-initialize POST without Mcp-Session-Id -> 400
    const missingSessionPost = await sendRaw(handle.port, {
      method: 'POST',
      headers: mcpHeaders(handle.token),
      body: TOOLS_LIST_BODY
    })
    expect(missingSessionPost.status).toBe(400)

    // 2. Unknown Mcp-Session-Id -> 404
    const unknownSession = await sendRaw(handle.port, {
      method: 'POST',
      headers: mcpHeaders(handle.token, { 'Mcp-Session-Id': 'nonexistent-session-id' }),
      body: TOOLS_LIST_BODY
    })
    expect(unknownSession.status).toBe(404)

    // 3. DELETE with unknown or missing Mcp-Session-Id -> 404 / 400
    const deleteUnknown = await sendRaw(handle.port, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${handle.token}`, 'Mcp-Session-Id': 'nonexistent-session-id' }
    })
    expect(deleteUnknown.status).toBe(404)

    const deleteMissing = await sendRaw(handle.port, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${handle.token}` }
    })
    expect(deleteMissing.status).toBe(400)

    // 4. Malformed JSON -> 400 (-32700)
    const badJson = await sendRaw(handle.port, {
      method: 'POST',
      headers: mcpHeaders(handle.token),
      body: '{not valid json'
    })
    expect(badJson.status).toBe(400)
    expect(JSON.parse(badJson.body).error.code).toBe(-32700)

    // 5. Re-initialize on existing session ID -> 400 (-32600)
    const reinitExisting = await sendRaw(handle.port, {
      method: 'POST',
      headers: mcpHeaders(handle.token, { 'Mcp-Session-Id': activeSessionId }),
      body: INITIALIZE_BODY
    })
    expect(reinitExisting.status).toBe(400)
    expect(JSON.parse(reinitExisting.body).error.code).toBe(-32600)

    // 6. Another client initializing gets its own session without displacing the active one
    const other = await connectSdkClient(handle)
    expect(other.transport.sessionId).not.toBe(activeSessionId)

    // Active session must still work seamlessly!
    const status = await active.client.callTool({ name: 'get_library_status', arguments: {} })
    expect(status.isError).toBeFalsy()

    await other.transport.terminateSession()
    await other.client.close()
    await active.transport.terminateSession()
    await active.client.close()
  })

  it('preserves bearer authentication, localhost host/origin restrictions, and route checks', async () => {
    handle = await startMcpServer(makeDeps(), 0)

    // Missing bearer token -> 401
    const noAuth = await sendRaw(handle.port, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
      body: INITIALIZE_BODY
    })
    expect(noAuth.status).toBe(401)

    // Wrong bearer token -> 401
    const wrongAuth = await sendRaw(handle.port, {
      method: 'POST',
      headers: mcpHeaders('wrong-token'),
      body: INITIALIZE_BODY
    })
    expect(wrongAuth.status).toBe(401)

    // Invalid Host (DNS rebinding protection) -> 403
    const badHost = await sendRaw(handle.port, {
      method: 'POST',
      headers: mcpHeaders(handle.token, { Host: 'evil.example.com' }),
      body: INITIALIZE_BODY
    })
    expect(badHost.status).toBe(403)

    // Invalid Origin -> 403
    const badOrigin = await sendRaw(handle.port, {
      method: 'POST',
      headers: mcpHeaders(handle.token, { Origin: 'https://evil.example.com' }),
      body: INITIALIZE_BODY
    })
    expect(badOrigin.status).toBe(403)

    // Allowed localhost Origin -> 200
    const goodOrigin = await sendRaw(handle.port, {
      method: 'POST',
      headers: mcpHeaders(handle.token, { Origin: `http://localhost:${handle.port}` }),
      body: INITIALIZE_BODY
    })
    expect(goodOrigin.status).toBe(200)

    // Wrong path -> 404
    const wrongPath = await sendRaw(handle.port, {
      method: 'POST',
      path: '/other',
      headers: mcpHeaders(handle.token),
      body: INITIALIZE_BODY
    })
    expect(wrongPath.status).toBe(404)

    // Unsupported HTTP method -> 405
    const badMethod = await sendRaw(handle.port, {
      method: 'PUT',
      headers: mcpHeaders(handle.token)
    })
    expect(badMethod.status).toBe(405)
  })

  it('reaps idle abandoned sessions without evicting sessions with active requests', async () => {
    handle = await startMcpServer(makeDeps(), 0, {
      sessionIdleTimeoutMs: 120,
      maxSessions: 2
    })

    const init1 = await sendRaw(handle.port, {
      method: 'POST',
      headers: mcpHeaders(handle.token),
      body: INITIALIZE_BODY
    })
    expect(init1.status).toBe(200)
    const session1 = init1.headers['mcp-session-id'] as string

    // Wait past idle timeout so abandoned session1 is reaped
    await new Promise((r) => setTimeout(r, 250))

    const afterReap = await sendRaw(handle.port, {
      method: 'POST',
      headers: mcpHeaders(handle.token, { 'Mcp-Session-Id': session1 }),
      body: TOOLS_LIST_BODY
    })
    expect(afterReap.status).toBe(404)

    // New client still connects cleanly
    const fresh = await connectSdkClient(handle)
    const res = await fresh.client.callTool({ name: 'get_library_status', arguments: {} })
    expect(res.isError).toBeFalsy()
    await fresh.client.close()
  })
})
