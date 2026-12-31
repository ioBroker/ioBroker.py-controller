/**
 * Unit tests for the download of uv.
 *
 * Runs against the built output and a server on this machine, on whatever port is free.
 */

import assert from 'node:assert/strict';
import http from 'node:http';

import { fetchBuffer } from '../build/uv.js';

describe('downloading', () => {
    let server;
    let url;

    before(done => {
        server = http.createServer((req, res) => {
            if (req.url === '/silent') {
                // Accepts the connection, sends the beginning and then nothing any more.
                res.writeHead(200, { 'content-length': 1000 });
                res.write('x');
            } else if (req.url === '/slow') {
                let sent = 0;
                const timer = setInterval(() => {
                    res.write('x');
                    if (++sent === 5) {
                        clearInterval(timer);
                        res.end();
                    }
                }, 50);
            } else {
                res.writeHead(404).end();
            }
        });
        server.listen(0, '127.0.0.1', () => {
            url = `http://127.0.0.1:${server.address().port}`;
            done();
        });
    });

    after(() => {
        server.closeAllConnections();
        server.close();
    });

    it('gives up on a server that goes silent', async () => {
        await assert.rejects(fetchBuffer(`${url}/silent`, 200), { name: 'TimeoutError' });
    });

    it('lets a slow one finish', async () => {
        assert.equal((await fetchBuffer(`${url}/slow`, 20_000)).toString(), 'xxxxx');
    });

    it('names the address and the status when there is nothing to download', async () => {
        await assert.rejects(fetchBuffer(`${url}/missing`, 20_000), /\/missing: HTTP 404$/);
    });
});
