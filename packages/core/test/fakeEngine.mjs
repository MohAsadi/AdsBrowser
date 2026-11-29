import { createServer } from 'node:http';
const a = process.argv.find((x) => x.startsWith('--remote-debugging-port='));
const port = Number(a.split('=')[1]);
createServer((req, res) => {
  if (req.url === '/json/version') {
    res.setHeader('content-type', 'application/json');
    return res.end(JSON.stringify({ Browser: 'Fake/1.0', webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser/fake` }));
  }
  res.statusCode = 404; res.end();
}).listen(port, '127.0.0.1');
