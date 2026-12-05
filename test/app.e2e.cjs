/**
 * Native Node E2E for the compiled Nest app.
 *
 * Why not the original Jest scaffold: `ai@7` is ESM-only and Jest's
 * CommonJS/ts-jest runtime cannot require it. Node 24 can require ESM from
 * CJS, so we test the same `dist/app.module.js` that production runs.
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');
const { Test } = require('@nestjs/testing');
const { AppModule } = require('../dist/app.module.js');

let app;

before(async () => {
  const moduleFixture = await Test.createTestingModule({ imports: [AppModule] }).compile();
  app = moduleFixture.createNestApplication();
  await app.init();
});

after(async () => {
  await app.close();
});

test('GET / returns the app hello', async () => {
  const response = await request(app.getHttpServer()).get('/').expect(200);
  assert.equal(response.text, 'Hello World!');
});

test('POST /task-specs/compile compiles a real spec behind JWT', async () => {
  const login = await request(app.getHttpServer())
    .post('/auth/login')
    .send({ username: 'admin', password: '123456' })
    .expect(201);
  assert.ok(login.body.accessToken);
  const response = await request(app.getHttpServer())
    .post('/task-specs/compile')
    .set('Authorization', `Bearer ${login.body.accessToken}`)
    .send({
      name: '差旅报销',
      description: '回答差旅报销问题',
      allowedTools: ['search', 'read_document'],
      slots: [{ name: 'city', description: '城市', required: true }],
      steps: [{ id: 'retrieve', tool: 'search', description: '检索' }],
      guards: { requireCitation: true, refuseWithoutEvidence: true, maxToolCalls: 4 },
    })
    .expect(201);
  assert.equal(response.body.spec.name, '差旅报销');
  assert.equal(response.body.plan.length, 1);
  assert.equal(response.body.warnings.length, 0);
  assert.match(response.body.prompt, /只能使用允许的工具/);
});
