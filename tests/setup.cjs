// Test preload: Next.js resolves 'server-only' to an empty module on the server.
// Do the same here without enabling the whole react-server condition.
const Module = require('node:module');

const empty = require('node:path').join(process.cwd(), 'node_modules', 'server-only', 'empty.js');
const resolve = Module._resolveFilename;
Module._resolveFilename = function (request, ...rest) {
  return request === 'server-only' ? empty : resolve.call(this, request, ...rest);
};
