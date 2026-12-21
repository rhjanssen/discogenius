import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {test} from 'node:test';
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
