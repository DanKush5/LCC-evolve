// mock-llama.mjs - Test helper for mocking llama-server
// Provides startMockLlama() for imports and CLI mode for direct execution

import http from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';
import { createHash } from 'node:crypto';

const __dirname = dirname(fileURLToPath(import.meta.url));

// Global state for CLI stats
let globalStats = {
  requests: 0,
  errors: 0,
  maxInFlight: 0,
  lastParams: null
};

// Parse CLI flags
function parseArgs(args) {
  const flags = {
    port: 8000,
    host: '127.0.0.1',
    context: 4096,
    parallel: 8,
    ubatch: 2048,
    batch: 1024
  };
  
  for (const arg of args) {
    if (arg.startsWith('--port=')) {
      flags.port = parseInt(arg.split('=')[1], 10);
    } else if (arg.startsWith('--host=')) {
      flags.host = arg.split('=')[1];
    } else if (arg.startsWith('-c=')) {
      flags.context = parseInt(arg.split('=')[1], 10);
    } else if (arg.startsWith('-np=')) {
      flags.parallel = parseInt(arg.split('=')[1], 10);
    } else if (arg.startsWith('-ub=')) {
      flags.ubatch = parseInt(arg.split('=')[1], 10);
    } else if (arg.startsWith('-b=')) {
      flags.batch = parseInt(arg.split('=')[1], 10);
    } else if (arg.startsWith('-')) {
      // Ignore unknown flags silently per spec
    }
  }
  
  return flags;
}

// Calculate prompt tokens from message contents
function calculateTokens(messages) {
  let totalChars = 0;
  for (const msg of messages) {
    if (msg.content) {
      totalChars += msg.content.length;
    }
    if (msg.role === 'tool' && msg.tool_calls) {
      for (const tc of msg.tool_calls) {
        if (tc.function?.arguments) {
          totalChars += tc.function.arguments.length;
        }
      }
    }
  }
  return Math.floor(totalChars / 3.5);
}

// Calculate simulated tokens/s based on parallel, ubatch, and concurrent requests
function calculateTokensPerSecond(parallel, ubatch, concurrent) {
  // Default peak: parallel 8 / ubatch 2048
  // Scale based on concurrent in-flight requests
  const baseRate = parallel * ubatch / 1000; // ~16 tokens/s at default
  const loadFactor = Math.min(concurrent / parallel, 1.0); // Cap at 1.0
  return baseRate * loadFactor;
}

// Calculate simulated latency in ms
function calculateLatency(parallel, ubatch, concurrent, tokens) {
  const tokensPerSecond = calculateTokensPerSecond(parallel, ubatch, concurrent);
  const latencyMs = (tokens / tokensPerSecond) * 1000;
  return Math.max(latencyMs, 1); // Minimum 1ms
}

// Create the mock server
export function startMockLlama(options = {}) {
  const {
    port = 8000,
    host = '127.0.0.1',
    context = parseInt(process.env.LC_MOCK_CONTEXT || '4096', 10),
    parallel = parseInt(process.env.LC_MOCK_PARALLEL || '8', 10),
    ubatch = parseInt(process.env.LC_MOCK_UBATCH || '2048', 10),
    batch = parseInt(process.env.LC_MOCK_BATCH || '1024', 10),
    failAboveContext = process.env.LC_MOCK_FAIL_ABOVE_CTX === 'true'
  } = options;
  
  const inFlight = new Map();
  let requestId = 0;
  
  // Store per-request data for stats
  const requestMap = new Map();
  
  const server = http.createServer((req, res) => {
    globalStats.requests++;
    
    const requestIdStr = ++requestId;
    const startTime = Date.now();
    const reqId = `req-${requestIdStr}`;
    
    // Health endpoint for CLI mode
    if (req.url === '/health' || req.url === '/healthz') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ status: 'healthy', requestId: reqId }));
      return;
    }
    
    inFlight.set(reqId, { startTime, parallel, ubatch, batch });
    globalStats.maxInFlight = Math.max(globalStats.maxInFlight, inFlight.size);
    
    requestMap.set(reqId, {
      params: req.headers,
      body: null,
      startTime
    });
    
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      globalStats.lastParams = { ...req.headers, method: req.method, url: req.url };
      
      // Chat completions endpoint
      if (!req.url.startsWith('/v1/chat/completions')) {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Not found' } }));
        return;
      }
      
      let bodyObj;
      try {
        bodyObj = JSON.parse(body);
      } catch (e) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Invalid JSON' } }));
        globalStats.errors++;
        finishRequest(reqId, res, { status: 'error', message: 'Invalid JSON' });
        return;
      }
      
      // Calculate prompt tokens
      const promptTokens = calculateTokens(bodyObj.messages || []);
      
      // Check context limits per slot
      const totalContext = promptTokens + 100; // Assume 100 tokens overhead
      if (totalContext > context) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          error: { message: `exceeds-context: ${totalContext} > ${context}` }
        }));
        globalStats.errors++;
        finishRequest(reqId, res, { 
          status: 'error', 
          message: `exceeds-context: ${totalContext} > ${context}`,
          timings: { simulated_ms: 0 }
        });
        return;
      }
      
      // Calculate simulated latency and timings
      const concurrent = inFlight.size;
      const latencyMs = calculateLatency(parallel, ubatch, concurrent, promptTokens);
      
      // Use scaled-down sleep (total <= 50ms)
      const actualDelay = Math.min(latencyMs, 50);
      new Promise(resolve => setTimeout(resolve, actualDelay)).then(() => {
        const endTime = Date.now();
        const simulatedMs = endTime - startTime;
        
        // Generate mock response
        const mockResponse = {
          id: reqId,
          object: 'chat.completion',
          created: 1000000000,
          model: 'mock-llama',
          choices: [
            {
              index: 0,
              message: {
                role: 'assistant',
                content: 'This is a mock response from llama-server'
              },
              finish_reason: 'stop'
            }
          ],
          usage: {
            prompt_tokens: promptTokens,
            completion_tokens: 10,
            total_tokens: promptTokens + 10
          },
          timings: {
            simulated_ms: simulatedMs,
            tokens_per_second: calculateTokensPerSecond(parallel, ubatch, concurrent)
          }
        };
        
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(mockResponse));
        
        finishRequest(reqId, res, {
          status: 'ok',
          message: mockResponse.choices[0].message.content,
          timings: { simulated_ms: simulatedMs }
        });
        
        inFlight.delete(reqId);
      });
    });
  });
  
  return new Promise((resolve, reject) => {
    server.listen(port, host, () => {
      const addr = server.address();
      resolve({
        server,
        url: `http://${addr.address || host}:${addr.port}`,
        port: addr.port,
        close: () => server.close()
      });
    }).on('error', reject);
  });
}

// Helper to finish a request with stats
function finishRequest(reqId, res, result) {
  globalStats.lastParams = result.params || null;
  res.writeHead(result.status === 'error' ? 400 : 200, { 'content-type': 'application/json' });
  res.end(JSON.stringify(result));
}

// CLI entry point
if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2);
  const flags = parseArgs(args);
  
  startMockLlama({
    port: flags.port,
    host: flags.host,
    context: flags.context,
    parallel: flags.parallel,
    ubatch: flags.ubatch,
    batch: flags.batch
  }).then(({ url, close }) => {
    // Keep server running until interrupted
    process.on('SIGINT', () => {
      close();
      process.exit(0);
    });
  }).catch(err => {
    process.exit(1);
  });
}

export { globalStats };
