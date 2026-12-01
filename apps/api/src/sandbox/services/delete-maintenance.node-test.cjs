// Isolated actual-service/repository tests. PG and Redis integration require explicit test URLs.
require('reflect-metadata')
require('ts-node').register({transpileOnly:true,compilerOptions:{module:'commonjs',target:'ES2022',experimentalDecorators:true,emitDecoratorMetadata:true}})
require('tsconfig-paths').register({baseUrl:process.cwd(),paths:require(process.cwd()+'/tsconfig.base.json').compilerOptions.paths})
const {test}=require('node:test'),assert=require('node:assert/strict')
const {assertRunnerDeleteAllowed,RunnerDeleteMaintenanceError,runnerDeleteMaintenanceKey}=require('../../common/errors/runner-delete-maintenance.error.ts')
const {SandboxService}=require('./sandbox.service.ts')
const {SandboxRepository}=require('../repositories/sandbox.repository.ts')
const {SandboxController}=require('../controllers/sandbox.controller.ts')
const {AllExceptionsFilter}=require('../../filters/all-exceptions.filter.ts')
const {SandboxEvents}=require('../constants/sandbox-events.constants.ts')
const START={id:'00000000-0000-4000-8000-000000000021',name:'isolated',runnerId:'00000000-0000-4000-8000-000000000031',state:'started',desiredState:'started',pending:false,backupState:'Completed',organizationId:'test-org'}
function deferred(){let resolve;const promise=new Promise(r=>resolve=r);return {promise,resolve}}
function fixture(redis, initial = START, concurrentUpdate = {}){
 const stats={writes:0,events:[],committed:false,validations:0}
 let row={...initial}
 const repo=Object.create(SandboxRepository.prototype)
 repo.emitUpdateEvents=()=>stats.events.push('repository-event');repo.invalidateLookupCacheOnUpdate=()=>{}
 Object.defineProperty(repo,'manager',{value:{transaction:async work=>{
  row = {...row, ...concurrentUpdate}
  const entity={...row,assertValid:()=>stats.validations++,enforceInvariants:()=>({})}
  const result=await work({findOne:async(_target,q)=>{
   assert.equal(q.lock.mode,'pessimistic_write')
   return Object.entries(q.where).every(([key,value])=>entity[key]===value) ? entity : null
  },update:async(_target,_id,patch)=>{stats.writes++;row={...row,...patch}}})
  stats.committed=true;return result
 }}})
 const service=Object.create(SandboxService.prototype)
 service.redis=redis;service.findOneByIdOrName=async()=>({...row});service.sandboxForkRepository={find:async()=>[]};service.sandboxRepository=repo
 service.eventEmitter={emit:name=>{if(name===SandboxEvents.DESTROYED)assert.equal(stats.committed,true,'DESTROYED must follow transaction commit');stats.events.push(name)}}
 return {service,repo,stats,row:()=>row}
}
test('only Redis explicit missing key allows DELETE; persistent/invalid/error leases fail closed',async()=>{
 for(const ttl of [-1,0,1,300000,-3,NaN,Infinity,undefined])await assert.rejects(assertRunnerDeleteAllowed({pttl:async()=>ttl},START.runnerId),RunnerDeleteMaintenanceError)
 await assertRunnerDeleteAllowed({pttl:async()=>-2},START.runnerId)
 await assert.rejects(assertRunnerDeleteAllowed({pttl:async()=>{throw Error('redis unavailable')}},START.runnerId),e=>e.getStatus()===503)
 await assertRunnerDeleteAllowed({pttl:async()=>{throw Error('must not be called')}},null)
})
test('unresponsive Redis has a bounded wait and no mutation or event',async()=>{
 const f=fixture({pttl:()=>new Promise(()=>{})});const start=Date.now()
 await assert.rejects(f.service.destroy(START.id),RunnerDeleteMaintenanceError)
 assert.ok(Date.now()-start<3500);assert.equal(f.stats.writes,0);assert.deepEqual(f.stats.events,[])
})
test('maintenance denial never mutates, validates or emits destruction',async()=>{
 for(const redis of [{pttl:async()=>300000},{pttl:async()=>-1},{pttl:async()=>{throw Error('offline')}}]){
  const f=fixture(redis);await assert.rejects(f.service.destroy(START.id),RunnerDeleteMaintenanceError)
  assert.deepEqual(f.row(),START);assert.deepEqual(f.stats,{writes:0,events:[],committed:false,validations:0})
 }
})
test('DELETE rechecks after row lock using fresh runner; rejected callback precedes all mutation/events',async()=>{
 let calls=0;const f=fixture({pttl:async()=>++calls===1?-2:300000})
 await assert.rejects(f.service.destroy(START.id),RunnerDeleteMaintenanceError)
 assert.equal(calls,2);assert.equal(f.stats.writes,0);assert.equal(f.stats.validations,0);assert.deepEqual(f.stats.events,[]);assert.deepEqual(f.row(),START)
})
test('normal deletion preserves soft-delete fields and emits DESTROYED only after commit',async()=>{
 const f=fixture({pttl:async()=>-2});const result=await f.service.destroy(START.id)
 assert.equal(result.desiredState,'destroyed');assert.equal(result.pending,true);assert.equal(result.backupState,'None');assert.match(result.name,/^DESTROYED_/)
 assert.equal(f.stats.writes,1);assert.ok(f.stats.events.includes(SandboxEvents.DESTROYED))
})

const stopped = {...START, state: 'stopped', desiredState: 'stopped', labels: {app_id: 'mine'}}
const expected = {state: 'stopped', desiredState: 'stopped', appId: 'mine'}
const availableRedis = {pttl: async () => -2}
for (const [name, change] of Object.entries({
  resumed: {state: 'started', desiredState: 'started'},
  resuming: {pending: true, desiredState: 'started'},
  relabeled: {labels: {app_id: 'other'}},
  unassigned: {labels: {}},
  reallocated: {organizationId: 'other-org'},
  archiving: {desiredState: 'archived'},
})) {
  test('guarded delete rejects a sandbox ' + name + ' before the row lock', async () => {
    const f = fixture(availableRedis, stopped, change)
    await assert.rejects(f.service.destroy(stopped.id, stopped.organizationId, expected), e => e.getStatus() === 409)
    assert.deepEqual(f.row(), {...stopped, ...change})
    assert.equal(f.stats.writes, 0)
    assert.deepEqual(f.stats.events, [])
  })
}

test('released workspace can be destroyed only while still bound to the selected app', async () => {
  const closed = {...stopped, labels: {closed_app_id: 'mine'}}
  const target = {...expected, appLabel: 'closed_app_id'}
  const staleUnassigned = fixture(availableRedis, {...stopped, labels: {}}, {labels: closed.labels})
  await assert.rejects(staleUnassigned.service.destroy(closed.id, closed.organizationId, {...expected, appId: null}),
    e => e.getStatus() === 409)
  assert.equal(staleUnassigned.stats.writes, 0)
  const valid = fixture(availableRedis, closed)
  await valid.service.destroy(closed.id, closed.organizationId, target)
  assert.equal(valid.stats.writes, 1)
  for (const labels of [{closed_app_id: 'other'}, {closed_app_id: 'mine', app_id: 'new-owner'}]) {
    const rebound = fixture(availableRedis, closed, {labels})
    await assert.rejects(rebound.service.destroy(closed.id, closed.organizationId, target), e => e.getStatus() === 409)
    assert.equal(rebound.stats.writes, 0)
  }
})

test('explicit null matches only a sandbox still without an app at commit', async () => {
  const unassigned = {...stopped, labels: {}}
  const target = {...expected, appId: null}
  const reassigned = fixture(availableRedis, unassigned, {labels: {app_id: 'new-app'}})
  await assert.rejects(reassigned.service.destroy(stopped.id, stopped.organizationId, target), e => e.getStatus() === 409)
  assert.equal(reassigned.stats.writes, 0)
  assert.deepEqual(reassigned.stats.events, [])

  for (const [row, condition] of [[unassigned, target], [stopped, expected]]) {
    const f = fixture(availableRedis, row)
    const result = await f.service.destroy(row.id, row.organizationId, condition)
    assert.equal(result.desiredState, 'destroyed')
    assert.equal(f.stats.writes, 1)
    assert.ok(f.stats.events.includes(SandboxEvents.DESTROYED))
  }
})

test('controller validation requires every delete condition, including an explicit appId', async () => {
  const {ValidationPipe} = require('@nestjs/common')
  const metatype = Reflect.getMetadata('design:paramtypes', SandboxController.prototype, 'deleteSandboxIfMatches')[2]
  const pipe = new ValidationPipe({transform: true})
  const validate = body => pipe.transform(body, {type: 'body', metatype})
  for (const key of Object.keys(expected)) {
    const partial = {...expected}
    delete partial[key]
    await assert.rejects(validate(partial), e => e.getStatus() === 400)
  }
  for (const invalid of [null, [], {state: 'invalid'}, {...expected, appId: false}, {...expected, desiredState: null}]) {
    await assert.rejects(validate(invalid), e => e.getStatus() === 400)
  }
  assert.equal((await validate({...expected, appId: null})).appId, null)
  assert.equal((await validate(expected)).appId, 'mine')
})

test('a name lookup cannot substitute a different physical sandbox for guarded delete', async () => {
  const f = fixture(availableRedis, stopped)
  await assert.rejects(f.service.destroy('different-id', stopped.organizationId, expected), e => e.getStatus() === 409)
  assert.equal(f.stats.writes, 0)
  assert.deepEqual(f.stats.events, [])
})
test('optional repository callback leaves existing callers unchanged',async()=>{
 const f=fixture({pttl:async()=>-2});await f.repo.updateWhere(START.id,{updateData:{name:'renamed'},whereCondition:{state:'started'}})
 assert.equal(f.row().name,'renamed');assert.equal(f.stats.writes,1)
})

test('PostgreSQL rechecks dashboard deletion after a competing resume or reassignment commits',
  {skip: !process.env.DSEC_TEST_DATABASE}, async () => {
    const {DataSource, EntitySchema} = require('typeorm')
    const {randomUUID} = require('node:crypto')
    const {setTimeout: delay} = require('node:timers/promises')
    const {Sandbox} = require('../entities/sandbox.entity.ts')
    const table = 'test_guarded_delete_' + randomUUID().replaceAll('-', '')
    const schema = new EntitySchema({
      name: 'Sandbox', target: Sandbox, tableName: table,
      columns: {
        id: {type: 'uuid', primary: true}, organizationId: {type: String}, name: {type: String},
        state: {type: String}, desiredState: {type: String}, pending: {type: Boolean},
        labels: {type: 'jsonb'}, backupState: {type: String},
      },
    })
    const db = await new DataSource({type: 'postgres', url: process.env.DSEC_TEST_DATABASE, entities: [schema]}).initialize()
    const events = []
    const emitter = {emit: name => events.push(name)}
    const repo = new SandboxRepository(db, emitter, {invalidate() {}})
    const service = Object.create(SandboxService.prototype)
    Object.assign(service, {
      sandboxRepository: repo, eventEmitter: emitter, redis: availableRedis, sandboxForkRepository: {find: async () => []},
      findOneByIdOrName: (id, organizationId) => db.manager.findOneByOrFail(Sandbox, {id, organizationId}),
      toSandboxDto: async sandbox => sandbox,
    })
    const deleteFromDashboard = () => SandboxController.prototype.deleteSandboxIfMatches.call(
      {sandboxService: service}, {organizationId: stopped.organizationId}, stopped.id, expected,
    )
    try {
      await db.query(`CREATE TABLE ${table} (
        id uuid PRIMARY KEY, "organizationId" text, name text, state text, "desiredState" text,
        pending boolean, labels jsonb, "backupState" text)`)
      const {id, organizationId, name, state, desiredState, pending, labels, backupState} = stopped
      await db.manager.insert(Sandbox, {id, organizationId, name, state, desiredState, pending, labels, backupState})
      for (const change of [{labels: {app_id: 'other'}}, {desiredState: 'started', pending: true}]) {
        await db.manager.update(Sandbox, id, {desiredState, pending, labels})
        const writer = db.createQueryRunner()
        await writer.connect()
        try {
          await writer.startTransaction()
          await writer.manager.update(Sandbox, id, change)
          const [{pid}] = await writer.query('SELECT pg_backend_pid() AS pid')
          const deletion = assert.rejects(deleteFromDashboard(), e => e.getStatus() === 409)
          // Wait until PostgreSQL itself reports our uncommitted UPDATE blocking the other transaction.
          try {
            const deadline = Date.now() + 5000
            while (true) {
              const [row] = await db.query(
                'SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))) AS blocked',
                [pid],
              )
              if (row.blocked) break
              assert.ok(Date.now() < deadline, 'conditional delete did not reach the locked row')
              await delay(10)
            }
          } finally {
            await writer.commitTransaction()
            await deletion
          }
          const result = await db.manager.findOneByOrFail(Sandbox, {id})
          assert.equal(result.desiredState, change.desiredState ?? desiredState)
          assert.deepEqual(result.labels, change.labels ?? labels)
          assert.deepEqual(events, [])
        } finally {
          if (writer.isTransactionActive) await writer.rollbackTransaction()
          await writer.release()
        }
      }
      await db.manager.update(Sandbox, id, {desiredState, pending, labels})
      await deleteFromDashboard()
      assert.equal((await db.manager.findOneByOrFail(Sandbox, {id})).desiredState, 'destroyed')
      assert.ok(events.includes(SandboxEvents.DESTROYED))
    } finally {
      try { await db.query(`DROP TABLE IF EXISTS ${table}`) } finally { await db.destroy() }
    }
  })

test('actual PostgreSQL row barrier and real Redis lease reject in-flight DELETE; HTTP returns 503/Retry-After then release/expiry restore deletion', {skip:!process.env.DSEC_TEST_DATABASE||!process.env.DSEC_TEST_REDIS},async()=>{
 const {Pool}=require('pg'),Redis=require('ioredis'),{Controller,Delete,Module}=require('@nestjs/common'),{NestFactory}=require('@nestjs/core')
 const pool=new Pool({connectionString:process.env.DSEC_TEST_DATABASE}),redis=new Redis(process.env.DSEC_TEST_REDIS)
 const key=runnerDeleteMaintenanceKey(START.runnerId),owner='isolated-maintenance-owner',other='wrong-owner'
 const table='delete_maintenance_test'
 let app
 try{
  await pool.query(`CREATE TABLE IF NOT EXISTS ${table}(id uuid PRIMARY KEY,name text,"runnerId" uuid,state text,"desiredState" text,pending boolean,"backupState" text,"organizationId" text)`)
  const reset=async()=>{await pool.query(`DELETE FROM ${table}`);await pool.query(`INSERT INTO ${table} VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,Object.values(START));await redis.del(key)}
  await reset()
  const stats={writes:0,events:[],committed:false};let beforeSelect,beforeWrite
  const repo=Object.create(SandboxRepository.prototype)
  repo.emitUpdateEvents=()=>stats.events.push('repository-event');repo.invalidateLookupCacheOnUpdate=()=>{}
  Object.defineProperty(repo,'manager',{value:{transaction:async work=>{
   const client=await pool.connect();await client.query('BEGIN')
   try{
    const result=await work({findOne:async()=>{
     beforeSelect?.resolve()
     const {rows}=await client.query(`SELECT * FROM ${table} WHERE id=$1 FOR UPDATE`,[START.id])
     return Object.assign(rows[0],{assertValid(){},enforceInvariants(){return {}}})
    },update:async(_target,_id,patch)=>{
     if(beforeWrite)await beforeWrite()
     await client.query(`UPDATE ${table} SET name=$1,"desiredState"=$2,pending=$3,"backupState"=$4 WHERE id=$5`,[patch.name,patch.desiredState,patch.pending,patch.backupState,START.id]);stats.writes++
    }})
    await client.query('COMMIT');stats.committed=true;return result
   }catch(e){await client.query('ROLLBACK');throw e}finally{client.release()}
  }}})
  const service=Object.create(SandboxService.prototype)
  service.redis=redis;service.findOneByIdOrName=async()=> (await pool.query(`SELECT * FROM ${table} WHERE id=$1`,[START.id])).rows[0]
  service.sandboxForkRepository={find:async()=>[]};service.sandboxRepository=repo;service.toSandboxDto=async value=>value
  service.eventEmitter={emit:name=>{assert.equal(stats.committed,true);stats.events.push(name)}}
  // Delayed DELETE passed the entry check, then waits for the maintenance row barrier.
  const gate=await pool.connect();await gate.query('BEGIN');await gate.query(`SELECT id FROM ${table} WHERE id=$1 FOR UPDATE`,[START.id])
  beforeSelect=deferred();const inFlight=service.destroy(START.id);const rejected=assert.rejects(inFlight,RunnerDeleteMaintenanceError)
  await beforeSelect.promise;await redis.set(key,owner,'PX',300000,'NX')
  const {rows}=await gate.query(`SELECT "desiredState" FROM ${table} WHERE id=$1`,[START.id]);assert.equal(rows[0].desiredState,'started')
  await gate.query('COMMIT');gate.release();await rejected
  assert.equal(stats.writes,0);assert.deepEqual(stats.events,[])
  // Actual HTTP Nest route delegates to the production controller method and production exception filter.
  class HttpController{async remove(){return SandboxController.prototype.deleteSandbox.call({sandboxService:service},{organizationId:'test-org'},START.id)}}
  Controller('sandbox')(HttpController);Delete(':id')(HttpController.prototype,'remove',Object.getOwnPropertyDescriptor(HttpController.prototype,'remove'))
  class TestModule{};Module({controllers:[HttpController]})(TestModule)
  app=await NestFactory.create(TestModule,{logger:false});app.useGlobalFilters(new AllExceptionsFilter({}));await app.listen(0,'127.0.0.1')
  const url=(await app.getUrl())+'/sandbox/'+START.id
  let response=await fetch(url,{method:'DELETE'});assert.equal(response.status,503);assert.ok(Number(response.headers.get('retry-after'))>0);assert.equal(stats.writes,0);assert.deepEqual(stats.events,[])
  await redis.persist(key);response=await fetch(url,{method:'DELETE'});assert.equal(response.status,503);assert.equal(response.headers.get('retry-after'),'30');assert.equal(stats.writes,0)
  const release="if redis.call('GET',KEYS[1])~=ARGV[1] then return 0 end; return redis.call('DEL',KEYS[1])"
  assert.equal(await redis.eval(release,1,key,other),0);assert.equal(await redis.pttl(key),-1)
  assert.equal(await redis.eval(release,1,key,owner),1)
  response=await fetch(url,{method:'DELETE'});assert.equal(response.status,200);assert.equal((await response.json()).desiredState,'destroyed');assert.equal(stats.writes,1);assert.ok(stats.events.includes(SandboxEvents.DESTROYED))
  await reset();stats.committed=false;stats.writes=0;stats.events=[]
  await redis.set(key,owner,'PX',20);await new Promise(r=>setTimeout(r,40));await service.destroy(START.id);assert.equal(stats.writes,1)
  // If a DELETE already passed the locked check, entry's row barrier must wait and detect its committed destruction.
  await reset();stats.committed=false;stats.writes=0;stats.events=[]
  const writing=deferred(),finishWrite=deferred();beforeWrite=async()=>{writing.resolve();await finishWrite.promise}
  const earlyDelete=service.destroy(START.id);await writing.promise;await redis.set(key,owner,'PX',300000,'NX')
  const lateGate=await pool.connect();await lateGate.query('BEGIN');let barrierFinished=false
  const observed=lateGate.query(`SELECT "desiredState" FROM ${table} WHERE id=$1 FOR UPDATE`,[START.id]).then(x=>{barrierFinished=true;return x})
  await new Promise(r=>setTimeout(r,20));assert.equal(barrierFinished,false,'entry barrier must wait for the in-flight writer')
  finishWrite.resolve();await earlyDelete
  assert.equal((await observed).rows[0].desiredState,'destroyed','entry must abort when earlier DELETE won')
  await lateGate.query('COMMIT');lateGate.release()

 }finally{if(app)await app.close();await redis.del(key);redis.disconnect();await pool.query(`DROP TABLE IF EXISTS ${table}`);await pool.end()}
})
