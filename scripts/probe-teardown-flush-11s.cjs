(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const openDb = () => new Promise((res, rej) => {
    const r = indexedDB.open('cinema-db');
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
  const db = await openDb();
  const ep10Key = [...(await new Promise((res) => {
    const tx = db.transaction('kv', 'readonly');
    tx.objectStore('kv').getAllKeys().onsuccess = (e) => res(e.target.result);
  }))].find((k) => String(k).endsWith('siuhtl|1|10') && !String(k).includes('preferred'));
  const readEp10 = () => new Promise((res) => {
    const tx = db.transaction('kv', 'readonly');
    const rq = tx.objectStore('kv').get(ep10Key);
    rq.onsuccess = () => res(rq.result ? rq.result.value : null);
  });
  const delEp10 = () => new Promise((res) => {
    const tx = db.transaction('kv', 'readwrite');
    tx.objectStore('kv').delete(ep10Key).onsuccess = () => res('deleted');
  });
  const log = [];
  const stamp = (label, rec) => log.push(label + ' @' + Date.now() + ' pos=' + (rec ? rec.positionSec : 'ABSENT'));
  stamp('boot', await readEp10());
  if (location.hash.includes('player')) {
    history.back();
    await sleep(1500);
    stamp('after-old-teardown', await readEp10());
  }
  await delEp10();
  const t0 = Date.now();
  location.hash = '#/player/lw:lr-content-%2F%2Fcom.android.externalstorage.documents%2Ftree%2Fprimary%253amovies%252fpeanutac-6it1bk:%E5%A3%AB%E5%85%B5%E7%AA%81%E5%87%BB%20s01~siuhtl?local=1&work=lw:lr-content-//com.android.externalstorage.documents/tree/primary%253amovies%252fpeanutac-6it1bk:%E5%A3%AB%E5%85%B5%E7%AA%81%E5%87%BB+s01~siuhtl&ep=1|10&file=8127433d-3bb0-464a-9df0-284b9d4fef83';
  let lastRec = undefined;
  while (Date.now() - t0 < 11000) {
    await sleep(250);
    const r = await readEp10();
    if (r !== lastRec) { stamp('watch@' + ((Date.now() - t0) / 1000).toFixed(2), r); lastRec = r; }
  }
  const leaveEpoch = Date.now();
  stamp('LEAVE@11s', await readEp10());
  history.back();
  while (Date.now() - leaveEpoch < 3000) {
    await sleep(250);
    const r = await readEp10();
    if (r !== lastRec) { stamp('post@' + ((Date.now() - leaveEpoch) / 1000).toFixed(2), r); lastRec = r; }
  }
  stamp('final', await readEp10());
  return JSON.stringify({ log });
})()
