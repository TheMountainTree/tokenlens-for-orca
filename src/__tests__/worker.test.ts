import { assert, describe, mockHost, mountWorker, test } from 'orca/testing'
import * as workerMod from '../worker'

describe('Worker integration with Orca mockHost', () => {
  test('activates cleanly, responds to panel RPCs, and produces zero host refusals', async () => {
    const host = mockHost({
      results: {
        'workspace.readContext': {
          workspaceId: 'ws-1',
          branch: 'main',
          displayName: 'orca_ws',
          terminals: [{ id: 'term-1', title: 'Agent' }]
        },
        'workspace.list': {
          workspaces: [
            {
              id: 'ws-1',
              kind: 'folder',
              name: 'orca_ws',
              path: 'F:\\AI_Data\\orca_ws',
              branch: 'main',
              hostId: 'local'
            }
          ],
          truncated: false
        },
        'agents.list': {
          agents: []
        },
        'agent.listSessions': {
          sessions: [],
          truncated: false
        },
        'terminal.focus': {
          focused: true
        }
      }
    })

    const worker = await mountWorker(workerMod, { host })
    try {
      const snap = await worker.request('powertools.getSnapshot', {
        scope: 'workspace',
        agentFilter: 'all'
      })

      assert.equal(snap.focusedWorkspace?.name, 'orca_ws')
      assert.equal(snap.settings.currency, 'USD')
      assert.ok(host.callsOf('statusBar.update').length >= 2)

      const reads = host.callsOf('agent.listSessions').length
      for (const agentFilter of ['codex', 'antigravity', 'all'] as const) {
        const filtered = await worker.request('powertools.getSnapshot', { scope: 'all', agentFilter })
        assert.equal(filtered.agentFilter, agentFilter)
        assert.equal(filtered.scope, 'all')
        const reopened = await worker.request('powertools.getSnapshot', {})
        assert.equal(reopened.scope, 'all')
        assert.equal(reopened.agentFilter, agentFilter)
        assert.equal(reopened.updatedAt, filtered.updatedAt)
      }
      assert.equal(host.callsOf('agent.listSessions').length, reads)

      const focusRes = await worker.request('powertools.focusTerminal', { terminalId: 'term-1' })
      assert.deepEqual(focusRes, { focused: true })

      const cmdRes = await worker.command('powertools.refresh')
      assert.equal(typeof cmdRes, 'string')

      await worker.emit('workspace.changed', {
        context: {
          workspaceId: 'ws-1',
          branch: 'main',
          displayName: 'orca_ws',
          terminals: []
        }
      })

      assert.deepEqual(worker.refusals, [])
    } finally {
      await worker.deactivate()
    }
  })
})

test('prioritizes live sessions in the focused workspace', () => {
  const priority = workerMod.sessionPriorities({
    focusedWorkspace: { id: 'here', name: 'here', path: null, branch: null },
    workspaces: [],
    liveAgents: [{ agent: 'codex', sessionId: 'current', terminalId: null, title: null, state: 'working' }],
    historySessions: ['other', 'current', 'local'].map(sessionId => ({
      sessionId, agent: 'codex', title: '', running: sessionId === 'other',
      workspaceId: sessionId === 'other' ? 'there' : 'here'
    }))
  })
  assert.ok(priority.get('current')! > priority.get('local')!)
  assert.ok(priority.get('local')! > priority.get('other')!)
})
