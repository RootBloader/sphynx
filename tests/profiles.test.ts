import assert from 'node:assert/strict';
import { test } from 'node:test';
import { hashPassword } from '../src/config/keys.ts';
import { bearer, testApp } from './helpers.ts';

test('PIN selects profile while storage stays shared across devices', async t => {
  const {app, ctx, db, config} = await testApp(t);
  config.pairing = {pin:'000001', profiles:[
    {id:'second',name:'Second',pinHash:await hashPassword('000002')},
  ]};
  ctx.tlsFingerprint = 'fixture';
  db.exec("INSERT INTO titles(id,media_type,tmdb_id,title) VALUES(1,'movie',42,'Film')");
  async function pair(pin: string) {
    const response = await app.inject({method:'POST', url:'/v1/connection/pair',payload:{pin}});
    assert.equal(response.statusCode,200,response.body);
    const {sessionToken,connectionId,profileId,profileName} = response.json();
    const headers = bearer(sessionToken);
    async function request(path:string,body?:object) {
      const res = await app.inject({url:'/v1/'+path,headers,method:!body?'GET':path.startsWith('watchlist')?'PUT':'POST',payload:body});
      assert.equal(res.statusCode,200,res.body);
      return res.json();
    }
    const status = await request('account/status');
    assert.equal(status.profileId,profileId);
    assert.equal(status.connectionId,connectionId);
    return {headers,request,connectionId,profileName,sessionToken};
  }
  const a = await pair('000001'), b = await pair('000002'), tv = await pair('000002');
  assert.equal(a.profileName,'Home');
  assert.equal(b.profileName,'Second');
  assert.notEqual(a.connectionId,b.connectionId);
  assert.equal(b.connectionId,tv.connectionId);
  assert.equal(ctx.services.connections.authenticate(b.sessionToken)?.connectionId,a.connectionId);
  const devices = () => db.all<{ n: number }>('SELECT count(*) n FROM device_sessions WHERE revoked_at IS NULL GROUP BY profile_id ORDER BY n').map(row => row.n);
  assert.deepEqual(devices(), [1, 2]);
  const url = '/v1/account/photo';
  // A 1 × 1 grayscale JPEG.
  const jpeg = '/9j/4AAQSkZJRgABAQAASABIAAD/4QBARXhpZgAATU0AKgAAAAgAAYdpAAQAAAABAAAAGgAAAAAAAqACAAQAAAAB' +
    'AAAAAaADAAQAAAABAAAAAQAAAAD/wAALCAABAAEBAREA/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL' +
    '/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRol' +
    'JicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWm' +
    'p6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/9sAQwACAgICAgIDAgID' +
    'BQMDAwUGBQUFBQYIBgYGBgYICggICAgICAoKCgoKCgoKDAwMDAwMDg4ODg4PDw8PDw8PDw8P/90ABAAB/9oACAEB' +
    'AAA/AOfr/9k=';
  assert.equal((await app.inject({ url })).statusCode, 401);
  const upload = (jpeg: string) => app.inject({ url, method: 'PUT', headers: b.headers, payload: { jpeg } });
  assert.equal((await upload('bad')).statusCode, 400);
  assert.equal((await upload(Buffer.alloc(524289).toString('base64'))).statusCode, 400);
  assert.equal((await upload(jpeg)).statusCode, 204);
  assert.deepEqual(await a.request('account/photo'), { jpeg: null });
  assert.deepEqual(await tv.request('account/photo'), { jpeg });
  assert.equal((await app.inject({ url, method: 'DELETE', headers: tv.headers })).statusCode, 204);
  assert.deepEqual(await b.request('account/photo'), { jpeg: null });

  const play = (positionSeconds:number,watchedAt:number,hidden=false) => ({
    updates:[{mediaKey:'movie:42',positionSeconds,durationSeconds:200,watchedAt,hidden}],
  });
  await a.request('watchlist/movie:42',{saved:true});
  assert.deepEqual((await tv.request('progress?since=0')).watchlistKeys,[]);
  const beforeSave = await tv.request('changes');
  await b.request('watchlist/movie:42',{saved:true});
  const afterSave = await tv.request('changes?progress=' + beforeSave.progress);
  assert.ok(afterSave.progress > beforeSave.progress);
  assert.equal((await tv.request('progress?since=0')).cursor, afterSave.progress);
  await b.request('progress',play(45,1));
  await a.request('progress',play(200,Date.now()+1000));
  assert.equal((await a.request('watchlist')).items.length,0);
  assert.equal((await tv.request('watchlist')).items.length,1);
  assert.equal((await tv.request('history')).items.length,0);
  assert.equal((await a.request('history')).items.length,1);
  assert.equal((await tv.request('progress')).records[0].positionSeconds,45);
  await tv.request('progress',play(45,2,true));
  assert.equal((await b.request('progress')).records[0].hidden,true);
  assert.equal((await a.request('progress')).records[0].hidden,false);

  // The reset is scoped to the session, including another device on that PIN.
  assert.equal((await upload(jpeg)).statusCode, 204);
  await b.request('progress', play(200, 3));
  await b.request('watchlist/movie:42', { saved: true });
  await b.request('progress', play(45, 4, true));
  const auth = ctx.services.connections.authenticate(b.sessionToken)!;
  const { connectionId: c, profileId: profile, sessionId: session } = auth;
  db.run("INSERT INTO notification_devices VALUES(:session,'test','fixture','UTC',1,1)", { session });
  db.run("INSERT INTO notification_inbox VALUES('event',:session,:c,:profile,1,'movie:42','Film',720,1)", { session, c, profile });
  for (const statement of [
    "INSERT INTO notification_settings(connection_id,profile_id,enabled,min_height,months) VALUES(:c,:profile,0,1080,3)",
    "INSERT OR REPLACE INTO notification_watches VALUES(:c,:profile,1,1,1,-1)",
    "INSERT INTO notification_receipts VALUES(:c,:profile,1,'movie:42','test',1,720)",
    "INSERT OR IGNORE INTO watchlist_bookmarks VALUES(:c,:profile,1)",
  ]) db.run(statement, { c, profile });
  const before = await a.request('progress');
  const reset = await tv.request('account/reset', { confirm: true, generation: 0 });
  assert.deepEqual(reset, { generation: 1 });
  assert.deepEqual(await a.request('progress'), before);
  assert.equal((await a.request('history')).items.length, 1);
  assert.deepEqual((await b.request('progress?since=9999999999999')).records, []);
  assert.equal((await b.request('progress')).generation, 1);
  assert.deepEqual((await b.request('watchlist')).items, []);
  assert.deepEqual((await b.request('history')).items, []);
  assert.equal((await b.request('account/notifications')).minHeight, 0);
  for (const table of ['watchlist_bookmarks', 'notification_watches', 'notification_receipts',
                       'notification_inbox', 'notification_settings', 'pending_discovery']) {
    assert.equal(db.get(`SELECT 1 FROM ${table} WHERE connection_id=:c AND profile_id=:profile`, { c, profile }), undefined, table);
  }
  assert.ok(db.get('SELECT 1 FROM notification_devices WHERE session_id=:session', { session }));
  assert.ok(db.get('SELECT 1 FROM titles WHERE id=1'));
  assert.deepEqual(await b.request('account/photo'), { jpeg });
  assert.deepEqual(devices(), [1, 2]);
  assert.equal((await pair('000002')).connectionId, b.connectionId);
  assert.equal(db.get('PRAGMA foreign_key_check'), undefined);
});
