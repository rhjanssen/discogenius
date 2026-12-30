import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {mock,test} from 'node:test';
import http from 'node:http';
import {decodeArtworkImage,decodeImage,fetchArtworkWithFallbacks,setArtworkHttpFetcher} from './media-cover-image.js';
import {resolveFfmpegBinary} from '../mediafiles/audioUtils.js';

test('large valid JPEG uses bounded native RGBA without raising the JS decoder budget',async()=>{
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'discogenius-large-jpeg-'));
  try {
    const file=path.join(directory,'large.jpg');
    execFileSync(resolveFfmpegBinary(),['-v','error','-f','lavfi','-i','color=c=orange:s=6000x4000','-frames:v','1','-threads','1','-pix_fmt','yuvj444p',file],{windowsHide:true,timeout:30_000});
    const bytes=fs.readFileSync(file);
    assert.throws(()=>decodeImage(bytes,'.jpg'),/maxMemoryUsageInMB limit exceeded/);
    const decoded=await decodeArtworkImage(bytes,'.jpg');
    assert.equal(decoded?.width,6000);assert.equal(decoded?.height,4000);
    assert.equal(decoded?.data.length,6000*4000*4);
    assert.equal(decoded?.data[3],255);
    assert.ok(decoded!.data[0]>decoded!.data[2],'decoded orange pixels survive');
    assert.deepEqual(fs.readFileSync(file),bytes,'native decoding does not change the original');
  } finally {fs.rmSync(directory,{recursive:true,force:true});}
});

test('JPEG native fallback does not bypass corrupt input or byte limits',async()=>{
  await assert.rejects(decodeArtworkImage(Buffer.from('not a jpeg'),'.jpg'));
  await assert.rejects(decodeArtworkImage(Buffer.alloc(33*1024*1024),'.jpg'),/32 MiB/);
});

test('fetchArtworkWithFallbacks blocks private/loopback hosts and cancels non-OK bodies',async()=>{
  let hitLocal = false;
  const server = http.createServer((_req, res) => {
    hitLocal = true;
    res.writeHead(200, { 'content-type': 'image/jpeg' });
    res.end('nope');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const port = (server.address() as { port: number }).port;
    setArtworkHttpFetcher(null);
    assert.equal(await fetchArtworkWithFallbacks(`http://127.0.0.1:${port}/cover.jpg`), null);
    assert.equal(await fetchArtworkWithFallbacks('http://169.254.169.254/latest/meta-data/'), null);
    assert.equal(hitLocal, false, 'SSRF protection must block loopback before connecting');

    let cancelled = false;
    setArtworkHttpFetcher(async (url) => ({
      url: new URL(url),
      response: new Response(
        new ReadableStream({
          cancel() { cancelled = true; },
        }),
        { status: 404 },
      ),
    }));
    assert.equal(await fetchArtworkWithFallbacks('https://example.com/missing.jpg'), null);
    assert.equal(cancelled, true, 'non-OK artwork response body must be cancelled');
  } finally {
    setArtworkHttpFetcher(null);
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('artwork is recognised by its bytes, and an answer that is no image is skipped', async () => {
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
  const answers: Record<string, Response> = {
    'https://art.example/mislabelled.jpg': new Response(png, { headers: { 'content-type': 'image/jpeg' } }),
    'https://art.example/empty.jpg': new Response('', { headers: { 'content-type': 'image/jpeg' } }),
    'https://art.example/error.jpg': new Response('<html>Not here</html>'),
  };
  setArtworkHttpFetcher(async (url) => ({ url: new URL(url), response: answers[url] }));
  try {
    assert.deepEqual(await fetchArtworkWithFallbacks('https://art.example/mislabelled.jpg'), { bytes: png, extension: '.png' });
    assert.equal(await fetchArtworkWithFallbacks('https://art.example/empty.jpg'), null);
    assert.equal(await fetchArtworkWithFallbacks('https://art.example/error.jpg'), null);
  } finally {
    setArtworkHttpFetcher(null);
  }
});

test('a cover the host does not have is not requested again, a failing host is', async () => {
  const requests: string[] = [];
  setArtworkHttpFetcher(async (url) => {
    requests.push(url);
    return { url: new URL(url), response: new Response(null, { status: url.includes('absent') ? 404 : 503 }) };
  });
  try {
    for (const url of ['https://art.example/absent', 'https://art.example/absent', 'https://art.example/down', 'https://art.example/down']) {
      assert.equal(await fetchArtworkWithFallbacks(url), null);
    }
    assert.deepEqual(requests, ['https://art.example/absent', 'https://art.example/down', 'https://art.example/down']);
  } finally {
    setArtworkHttpFetcher(null);
  }
});

test('a host that does not answer is left alone for five minutes, other hosts are not', async () => {
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
  const asked: string[] = [];
  let down = true;
  setArtworkHttpFetcher(async (url) => {
    asked.push(String(url));
    if (down && String(url).includes('down.example')) throw new Error('timeout');
    return { url: new URL(url), response: new Response(png) };
  });
  mock.timers.enable({ apis: ['Date'], now: Date.now() });
  try {
    for (const n of [1, 2, 3, 4, 5]) assert.equal(await fetchArtworkWithFallbacks(`https://down.example/${n}.png`), null);
    assert.deepEqual(asked, [1, 2, 3].map((n) => `https://down.example/${n}.png`));
    assert.ok(await fetchArtworkWithFallbacks('https://up.example/1.png'));

    down = false;
    mock.timers.tick(5 * 60_000 + 1);
    assert.ok(await fetchArtworkWithFallbacks('https://down.example/4.png'), 'asked again after the pause');
  } finally {
    mock.timers.reset();
    setArtworkHttpFetcher(null);
  }
});

test('a scan that is too large to load is replaced by the smaller copy of the same host', async () => {
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
  const asked: string[] = [];
  setArtworkHttpFetcher(async (url) => {
    asked.push(String(url));
    const tooLarge = /\/front$|\/origin\.jpg$/u.test(String(url));
    return { url: new URL(url), response: new Response(png, { headers: tooLarge ? { 'content-length': String(35 * 1024 * 1024) } : {} }) };
  });
  try {
    for (const [original, smaller] of [
      ['https://coverartarchive.org/release-group/a/front', 'https://coverartarchive.org/release-group/a/front-1200'],
      ['https://resources.tidal.com/images/a/b/c/d/e/origin.jpg', 'https://resources.tidal.com/images/a/b/c/d/e/1280x1280.jpg'],
    ]) {
      assert.ok(await fetchArtworkWithFallbacks(original));
      assert.deepEqual(asked.splice(0), [original, smaller]);
    }
  } finally {
    setArtworkHttpFetcher(null);
  }
});
