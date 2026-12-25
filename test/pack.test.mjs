import { test } from 'node:test'
import { execFileSync } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

test('the tarball mounts on an existing Fastify host without a second listener or network dependency', async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'embedded-host-'))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  const [packed] = JSON.parse(
    execFileSync('npm', ['pack', '--ignore-scripts', '--json', '--pack-destination', cwd], {
      encoding: 'utf8',
    }),
  )
  await writeFile(join(cwd, 'package.json'), JSON.stringify({ private: true, type: 'module' }))
  const install = (...packages) =>
    execFileSync(
      'npm',
      ['install', '--no-audit', '--no-fund', '--ignore-scripts', '--prefer-offline', ...packages],
      { cwd },
    )
  const compile = async (source) => {
    await writeFile(join(cwd, 'host.ts'), source)
    execFileSync(
      process.execPath,
      [
        fileURLToPath(import.meta.resolve('typescript/bin/tsc')),
        '--noEmit',
        '--strict',
        '--exactOptionalPropertyTypes',
        '--skipLibCheck',
        'false',
        '--target',
        'es2023',
        '--module',
        'nodenext',
        'host.ts',
      ],
      { cwd, stdio: 'inherit' },
    )
  }
  const setup = `
    import { createMatrixServer, createMemoryStorage } from '@mieweb/matrix-chat-server'
    const chat = createMatrixServer({
      serverName: 'hospital.example.org', storage: createMemoryStorage(),
      identity: { authenticate: (id: string) => ({ id }), isActive: () => true },
    })
  `
  // Compile the packed declarations before installing the optional Fastify peer.
  install('./' + packed.filename, '@types/node@24.19.5', 'hono@5.0.5')
  await compile(
    setup +
      `
    import { Hono } from 'hono'
    new Hono().all('/_matrix/*', (c) => chat.handle(c.req.raw))
  `,
  )
  install('fastify@5.12.10')
  await compile(
    setup +
      `
    import Fastify, { type FastifyPluginAsync } from 'fastify'
    const plugin: FastifyPluginAsync = chat.fastify()
    await Fastify().register(chat.fastify())
    // @ts-expect-error A plugin cannot be mounted onto a host without route().
    await chat.fastify()({}, {})
  `,
  )
  execFileSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      String.raw`
    import assert from 'node:assert/strict'
    import {Socket,Server} from 'node:net'
    import Fastify from 'fastify'
    const connections=[]
    for (const [type,method] of [[Socket,'connect'],[Server,'listen']]){
      type.prototype[method]=()=>{connections.push(method);throw new Error('Unexpected network activity')}
    }
    const {createMatrixServer,createMemoryStorage}=await import('@mieweb/matrix-chat-server')
    const chat=createMatrixServer({
      serverName:'hospital.example.org',federation:false,storage:createMemoryStorage(),
      identity:{authenticate:s=>s==='existing-session'?{id:'123'}:null,isActive:id=>id==='123'}
    })
    const app=Fastify()
    app.get('/health',()=>({ok:true}))
    await app.register(chat.fastify())
    const get=(url,token)=>app.inject({method:'GET',url,headers:token?{authorization:'Bearer '+token}:{}})
    assert.deepEqual((await get('/health')).json(),{ok:true})
    assert.deepEqual((await get('/_matrix/client/versions')).json().versions,[])
    const url='/_matrix/client/v3/account/whoami'
    for(const [token,code] of [[undefined,'M_MISSING_TOKEN'],['invalid','M_UNKNOWN_TOKEN']]){
      const r=await get(url,token)
      assert.equal(r.statusCode,401)
      assert.equal(r.json().errcode,code)
    }
    await assert.rejects(chat.exchange('forged'))
    const session=await chat.exchange('existing-session')
    const r=await get(url,session.access_token)
    assert.equal(r.statusCode,200)
    assert.deepEqual(r.json(),{user_id:'@123:hospital.example.org',device_id:session.device_id})
    assert.equal(r.headers['cache-control'],'no-store')
    assert.equal((await get('/_matrix/federation/v1/version')).statusCode,404)
    assert.equal(app.server.listening,false)
    assert.deepEqual(connections,[])
    await app.close()
  `,
    ],
    { cwd, timeout: 20000 },
  )
})
