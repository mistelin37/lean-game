'use strict';
// Minimal download helper used when the main server's TLS trust store rejects
// the certificate chain. Runs under `node --use-system-ca` on Windows.
const https = require('https');
const fs = require('fs');
const url = process.argv[2];
const outPath = process.argv[3];
if (!url || !outPath) { console.error('usage: download_worker.js <url> <output>'); process.exit(2); }
function get(u, redirects) {
  return new Promise((resolve, reject) => {
    const req = https.get(u, { headers: { 'User-Agent': 'lean-game' } }, res => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && redirects > 0) {
        res.resume();
        resolve(get(new URL(res.headers.location, u).toString(), redirects - 1));
        return;
      }
      if (res.statusCode !== 200) { res.resume(); reject(new Error('HTTP ' + res.statusCode)); return; }
      const total = Number(res.headers['content-length'] || 0);
      const out = fs.createWriteStream(outPath);
      let got = 0, last = 0;
      res.on('data', chunk => {
        got += chunk.length;
        if (got - last >= 1048576) {
          last = got;
          // 同时写 stdout 与状态文件；状态文件路径由父进程通过环境变量传入，
          // 这样父进程即使无法创建 stdio 管道也能观察进度。
          console.log(JSON.stringify({ type:'progress', downloaded:got, total }));
          if (process.env.LEAN_GAME_PROGRESS_FILE) {
            try { fs.writeFileSync(process.env.LEAN_GAME_PROGRESS_FILE, JSON.stringify({ type:'progress', downloaded:got, total })); } catch (e) {}
          }
        }
      });
      res.pipe(out);
      out.on('finish', () => {
        console.log(JSON.stringify({ type:'done', downloaded:got, total }));
        if (process.env.LEAN_GAME_PROGRESS_FILE) {
          try { fs.writeFileSync(process.env.LEAN_GAME_PROGRESS_FILE, JSON.stringify({ type:'done', downloaded:got, total })); } catch (e) {}
        }
        resolve();
      });
      out.on('error', reject);
    });
    req.on('error', reject);
    req.setTimeout(120000, () => req.destroy(new Error('download timed out')));
  });
}
get(url, 8).then(() => process.exit(0)).catch(e => { console.error(String(e && e.message || e)); process.exit(1); });
