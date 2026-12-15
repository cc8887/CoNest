/** Redirects the compiled Runtime's Live WebSocket to a loopback fixture for native voice testing. */
const { dirname, join } = require('node:path')
const { registerHooks } = require('node:module')
const { pathToFileURL } = require('node:url')

const loopback = new URL(process.env.CONEST_MOCK_LIVE_URL)
if (loopback.protocol !== 'ws:' || loopback.hostname !== '127.0.0.1' || loopback.pathname !== '/v1/live/sessions') {
  throw new Error('The mock GPT-Live endpoint must be local')
}

const runtime = pathToFileURL(join(__dirname, '../lib/index.js')).href
const transport = pathToFileURL(join(dirname(require.resolve('ws')), 'wrapper.mjs')).href
const replacement = `data:text/javascript,${encodeURIComponent(`
  import { WebSocket as Client, WebSocketServer } from ${JSON.stringify(transport)};
  export { WebSocketServer };
  export class WebSocket extends Client {
    constructor(address, options, ...rest) {
      const redirected = address === 'wss://api.openai.com/v1/live/sessions';
      super(redirected ? ${JSON.stringify(loopback.href)} : address, redirected ? { ...options, agent: undefined } : options, ...rest);
    }
  }
`)}`

registerHooks({ resolve(specifier, context, next) {
  if (specifier === 'ws' && context.parentURL === runtime) return { url: replacement, shortCircuit: true }
  return next(specifier, context)
} })
