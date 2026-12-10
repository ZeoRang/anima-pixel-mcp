```javascript
#!/usr/bin/env node
import http from 'node:http';
import crypto from 'node:crypto';

const PORT = Number(process.env.PORT || 3333);
const AUTH_TOKEN = (process.env.MCP_AUTH_TOKEN || '').trim();

function createRoomState(roomId = 'default') {
  return {
    roomId,
    latestEditorState: {
      gridSize: 16,
      frameCount: 1,
      fps: 8,
      tags: [{ name: 'idle', from: 0, to: 0 }],
      framesPreview: [],
      updatedAt: null
    },
    commandSeq: 0,
    pendingCommands: [],
    commandAcks: {},
    sseClients: new Set()
  };
}

const rooms = new Map();

function sanitizeRoomId(rawRoom) {
  const cleaned = String(rawRoom || 'default')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, '')
    .slice(0, 32);
  return cleaned || 'default';
}

function getRoom(rawRoom, urlObj = null, headers = {}) {
  const fromQuery = urlObj?.searchParams?.get('room');
  const fromHeader = headers['x-pixelforge-room'];
  const roomId = sanitizeRoomId(rawRoom || fromQuery || fromHeader || 'default');
  if (!rooms.has(roomId)) {
    rooms.set(roomId, createRoomState(roomId));
  }
  return rooms.get(roomId);
}

function corsHeaders(extra = {}) {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, Mcp-Session-Id, X-PixelForge-Room',
    'Access-Control-Expose-Headers': 'Mcp-Session-Id, X-PixelForge-Room',
    ...extra
  };
}

function sendJson(res, status, data, extraHeaders = {}) {
  res.writeHead(status, corsHeaders({ 'Content-Type': 'application/json; charset=utf-8', ...extraHeaders }));
  res.end(JSON.stringify(data));
}

function isAuthorized(req, urlObj) {
  if (!AUTH_TOKEN) return true;
  const authHeader = req.headers.authorization || '';
  const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  const queryToken = (urlObj.searchParams.get('token') || '').trim();
  return bearer === AUTH_TOKEN || queryToken === AUTH_TOKEN;
}

function broadcastCommand(room, command) {
  room.commandSeq += 1;
  const payload = {
    seq: room.commandSeq,
    room: room.roomId,
    id: `cmd_${room.commandSeq}_${Date.now()}`,
    timestamp: new Date().toISOString(),
    ...command
  };
  room.pendingCommands.push(payload);
  if (room.pendingCommands.length > 100) room.pendingCommands.shift();

  console.log(`[MCP -> Editor][sala:${room.roomId}] #${payload.seq} ${payload.tool || 'command'}`);

  const frame = `event: command\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const client of room.sseClients) {
    try {
      client.write(frame);
    } catch {
      room.sseClients.delete(client);
    }
  }
  return payload;
}

setInterval(() => {
  for (const room of rooms.values()) {
    for (const client of room.sseClients) {
      try {
        client.write(': keepalive\n\n');
      } catch {
        room.sseClients.delete(client);
      }
    }
  }
}, 8000);

const MCP_TOOLS = [
  {
    name: 'create_animation',
    description:
      'Cria uma nova animação 2D em pixel art (até 64x64) no Anima-Pixel. ' +
      'Você pode passar: (A) "frames" como array 3D [frameIndex][y][x] de strings "#RRGGBB" ou null; ' +
      '(B) "frames" como array de objetos { pixels: [{x, y, color}], rects: [{x, y, w, h, color}] }; ' +
      'ou (C) "archetype" ("slime", "knight", "coin", "flame") + "frameCount". ' +
      'Sempre informe "tags" (ex: [{"name":"run","from":0,"to":3}]) para atualizar a linha do tempo e exportação Godot 4.',
    inputSchema: {
      type: 'object',
      properties: {
        room: {
          type: 'string',
          description: 'Código opcional da sala isolada (padrão: "default").'
        },
        gridSize: {
          type: 'number',
          enum: [8, 16, 24, 32, 48, 64],
          description: 'Largura/altura do sprite em pixels (máx. 64).'
        },
        fps: {
          type: 'number',
          minimum: 1,
          maximum: 24,
          description: 'Velocidade de reprodução em FPS.'
        },
        tags: {
          type: 'array',
          description: 'Tags de animação (índices 0-based). Ex: [{"name":"run","from":0,"to":3}]',
          items: {
            type: 'object',
            properties: {
              name: { type: 'string' },
              from: { type: 'number', minimum: 0 },
              to: { type: 'number', minimum: 0 }
            },
            required: ['name', 'from', 'to']
          }
        },
        frames: {
          description:
            'Array de quadros. Aceita: 1) Array 3D [frame][y][x] com "#RRGGBB" ou null; ' +
            '2) Array de objetos { pixels: [{x,y,color}], rects: [{x,y,w,h,color}] }; ' +
            '3) Número inteiro (quando usado com archetype).'
        },
        archetype: {
          type: 'string',
          enum: ['slime', 'knight', 'coin', 'flame'],
          description: 'Opcional: modelo procedural caso não envie matriz customizada em frames.'
        },
        color: {
          type: 'string',
          description: 'Cor principal em #RRGGBB (usada com archetype).'
        },
        outline: {
          type: 'boolean',
          description: 'Se true, adiciona contorno escuro de 1px ao redor dos pixels desenhados.'
        }
      }
    }
  },
  {
    name: 'paint_pixels',
    description: 'Desenha pixels ou retângulos em um quadro específico (0-based) do editor Anima-Pixel.',
    inputSchema: {
      type: 'object',
      properties: {
        room: { type: 'string', description: 'Código opcional da sala isolada (padrão: "default").' },
        frameIndex: { type: 'number', minimum: 0, description: 'Índice do quadro (0-based).' },
        layerIndex: { type: 'number', minimum: 0, description: 'Índice da camada (0-based, padrão 0).' },
        clearFirst: { type: 'boolean', description: 'Se true, limpa a camada antes de pintar.' },
        rects: {
          type: 'array',
          description: 'Lista opcional de retângulos preenchidos.',
          items: {
            type: 'object',
            properties: {
              x: { type: 'number', minimum: 0, maximum: 63 },
              y: { type: 'number', minimum: 0, maximum: 63 },
              w: { type: 'number', minimum: 1, maximum: 64 },
              h: { type: 'number', minimum: 1, maximum: 64 },
              color: { type: ['string', 'null'] }
            },
            required: ['x', 'y', 'w', 'h', 'color']
          }
        },
        pixels: {
          type: 'array',
          description: 'Lista de pixels individuais.',
          items: {
            type: 'object',
            properties: {
              x: { type: 'number', minimum: 0, maximum: 63 },
              y: { type: 'number', minimum: 0, maximum: 63 },
              color: { type: ['string', 'null'] }
            },
            required: ['x', 'y', 'color']
          }
        }
      }
    }
  },
  {
    name: 'set_tags',
    description: 'Define ou atualiza as tags de animação no Anima-Pixel (ex: run de 0 a 3, idle de 0 a 1).',
    inputSchema: {
      type: 'object',
      properties: {
        room: { type: 'string', description: 'Código opcional da sala isolada (padrão: "default").' },
        tags: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              name: { type: 'string' },
              from: { type: 'number', minimum: 0 },
              to: { type: 'number', minimum: 0 }
            },
            required: ['name', 'from', 'to']
          }
        }
      },
      required: ['tags']
    }
  },
  {
    name: 'get_project_state',
    description: 'Retorna resolução, total de quadros, FPS, tags, status de comandos e contagem de pixels pintados por quadro.',
    inputSchema: {
      type: 'object',
      properties: {
        room: { type: 'string', description: 'Código opcional da sala isolada (padrão: "default").' }
      }
    }
  },
  {
    name: 'read_frame',
    description: 'Lê os pixels pintados (não-transparentes) e a grade ASCII visual de um quadro específico (0-based) para verificar o desenho.',
    inputSchema: {
      type: 'object',
      properties: {
        room: { type: 'string', description: 'Código opcional da sala isolada (padrão: "default").' },
        frameIndex: { type: 'number', minimum: 0, description: 'Índice do quadro (0-based).' }
      },
      required: ['frameIndex']
    }
  }
];

function buildFrameInspection(room, frameIndex) {
  const frames = Array.isArray(room.latestEditorState.framesPreview) ? room.latestEditorState.framesPreview : [];
  const idx = Math.max(0, Math.min(frames.length - 1, Number(frameIndex) || 0));
  const grid = frames[idx];
  if (!grid || !Array.isArray(grid)) {
    return {
      room: room.roomId,
      error: 'Ainda não há dados sincronizados do editor nesta sala. Certifique-se de que o editor HTML está conectado.'
    };
  }

  const size = grid.length;
  const nonEmptyPixels = [];
  const asciiRows = [];

  for (let y = 0; y < size; y++) {
    let rowStr = '';
    for (let x = 0; x < size; x++) {
      const c = grid[y]?.[x] || null;
      if (c) {
        nonEmptyPixels.push({ x, y, color: c });
        rowStr += '#';
      } else {
        rowStr += '.';
      }
    }
    asciiRows.push(`${String(y).padStart(2, '0')}: ${rowStr}`);
  }

  return {
    room: room.roomId,
    frameIndex: idx,
    gridSize: size,
    paintedPixelCount: nonEmptyPixels.length,
    asciiPreview: asciiRows.join('\n'),
    pixels: nonEmptyPixels.slice(0, 512)
  };
}

function handleMcpRpc(body, urlObj = null, headers = {}) {
  const { id = null, method, params = {} } = body || {};
  const args = params.arguments || {};
  const room = getRoom(args.room, urlObj, headers);

  if (method === 'initialize') {
    return {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'anima-pixel-mcp', version: '2.2.0' }
      }
    };
  }

  if (method === 'notifications/initialized' || method === 'ping') {
    return method === 'ping' ? { jsonrpc: '2.0', id, result: {} } : null;
  }

  if (method === 'tools/list') {
    return {
      jsonrpc: '2.0',
      id,
      result: { tools: MCP_TOOLS }
    };
  }

  if (method === 'tools/call') {
    const toolName = params.name;

    if (toolName === 'get_project_state') {
      const summary = {
        room: room.roomId,
        gridSize: room.latestEditorState.gridSize,
        frameCount: room.latestEditorState.frameCount,
        fps: room.latestEditorState.fps,
        tags: room.latestEditorState.tags,
        commandAcks: Object.values(room.commandAcks).slice(-10),
        paintedPixelsPerFrame: (room.latestEditorState.framesPreview || []).map((g, i) => {
          let count = 0;
          if (Array.isArray(g)) {
            for (const row of g) {
              if (Array.isArray(row)) count += row.filter(Boolean).length;
            }
          }
          return { frameIndex: i, paintedPixels: count };
        }),
        updatedAt: room.latestEditorState.updatedAt
      };
      return {
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: JSON.stringify(summary, null, 2) }]
        }
      };
    }

    if (toolName === 'read_frame') {
      const inspection = buildFrameInspection(room, args.frameIndex);
      return {
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: JSON.stringify(inspection, null, 2) }]
        }
      };
    }

    if (toolName === 'create_animation' || toolName === 'paint_pixels' || toolName === 'set_tags') {
      const dispatched = broadcastCommand(room, { tool: toolName, ...args });
      return {
        jsonrpc: '2.0',
        id,
        result: {
          content: [
            {
              type: 'text',
              text: `Comando "${toolName}" enfileirado na sala "${room.roomId}" (#${dispatched.seq}). Assim que o navegador estiver visível, o editor executará e enviará o estado atualizado para consulta via read_frame.`
            }
          ]
        }
      };
    }

    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Ferramenta desconhecida: ${toolName}` }
    };
  }

  return {
    jsonrpc: '2.0',
    id,
    error: { code: -32601, message: `Método MCP não suportado: ${method}` }
  };
}

const server = http.createServer((req, res) => {
  const urlObj = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  const room = getRoom(null, urlObj, req.headers);

  if (req.method === 'OPTIONS') {
    res.writeHead(204, corsHeaders({ 'X-PixelForge-Room': room.roomId }));
    res.end();
    return;
  }

  if (!isAuthorized(req, urlObj)) {
    sendJson(res, 401, { error: 'Unauthorized: informe Bearer token válido' });
    return;
  }

  if (req.method === 'GET' && urlObj.pathname === '/health') {
    sendJson(res, 200, {
      ok: true,
      server: 'anima-pixel-mcp',
      version: '2.2.0',
      room: room.roomId,
      latestSeq: room.commandSeq,
      activeRooms: rooms.size
    }, { 'X-PixelForge-Room': room.roomId });
    return;
  }

  if (req.method === 'GET' && urlObj.pathname === '/api/rooms') {
    const summary = Array.from(rooms.values()).map(r => ({
      roomId: r.roomId,
      commandSeq: r.commandSeq,
      pendingCommandsCount: r.pendingCommands.length,
      ackedCommandsCount: Object.keys(r.commandAcks).length,
      sseClientsCount: r.sseClients.size,
      gridSize: r.latestEditorState?.gridSize ?? 16,
      frameCount: r.latestEditorState?.frameCount ?? 1,
      updatedAt: r.latestEditorState?.updatedAt || null
    }));
    sendJson(res, 200, {
      ok: true,
      activeRooms: summary.length,
      rooms: summary
    }, { 'X-PixelForge-Room': room.roomId });
    return;
  }

  if (req.method === 'GET' && urlObj.pathname === '/api/commands') {
    const afterSeq = Number(urlObj.searchParams.get('after') || 0);
    const list = room.pendingCommands.filter(c => c.seq > afterSeq);
    sendJson(res, 200, { ok: true, room: room.roomId, latestSeq: room.commandSeq, commands: list }, { 'X-PixelForge-Room': room.roomId });
    return;
  }

  if (req.method === 'GET' && urlObj.pathname === '/mcp') {
    const sessionId = req.headers['mcp-session-id'] || crypto.randomUUID();
    res.writeHead(200, corsHeaders({
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'Mcp-Session-Id': sessionId,
      'X-PixelForge-Room': room.roomId
    }));
    res.write(': mcp-ready\n\n');
    const iv = setInterval(() => {
      try { res.write(': ping\n\n'); } catch { clearInterval(iv); }
    }, 8000);
    req.on('close', () => clearInterval(iv));
    return;
  }

  if (req.method === 'DELETE' && urlObj.pathname === '/mcp') {
    res.writeHead(200, corsHeaders({ 'X-PixelForge-Room': room.roomId }));
    res.end();
    return;
  }

  if (req.method === 'GET' && (urlObj.pathname === '/events' || urlObj.pathname === '/sse')) {
    res.writeHead(200, corsHeaders({
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-PixelForge-Room': room.roomId
    }));
    res.write(`event: connected\ndata: ${JSON.stringify({ ok: true, room: room.roomId, latestSeq: room.commandSeq })}\n\n`);
    room.sseClients.add(res);
    req.on('close', () => room.sseClients.delete(res));
    return;
  }

  let rawBody = '';
  req.on('data', chunk => {
    rawBody += chunk;
    if (rawBody.length > 4_000_000) req.destroy();
  });

  req.on('end', () => {
    let parsed = {};
    if (rawBody) {
      try {
        parsed = JSON.parse(rawBody);
      } catch {
        sendJson(res, 400, { error: 'JSON inválido' });
        return;
      }
    }

    const targetRoom = getRoom(parsed.room || parsed.arguments?.room, urlObj, req.headers);

    if (req.method === 'POST' && urlObj.pathname === '/api/state') {
      targetRoom.latestEditorState = { ...targetRoom.latestEditorState, ...parsed, updatedAt: new Date().toISOString() };
      sendJson(res, 200, { ok: true, room: targetRoom.roomId }, { 'X-PixelForge-Room': targetRoom.roomId });
      return;
    }

    if (req.method === 'POST' && urlObj.pathname === '/api/command-ack') {
      if (typeof parsed.seq === 'number') {
        targetRoom.commandAcks[parsed.seq] = {
          seq: parsed.seq,
          id: parsed.id || null,
          status: parsed.status || 'aplicado',
          detail: parsed.detail || '',
          ackedAt: new Date().toISOString()
        };
      }
      sendJson(res, 200, { ok: true, room: targetRoom.roomId }, { 'X-PixelForge-Room': targetRoom.roomId });
      return;
    }

    if (req.method === 'POST' && urlObj.pathname === '/api/command') {
      const cmd = broadcastCommand(targetRoom, parsed);
      sendJson(res, 200, { ok: true, room: targetRoom.roomId, command: cmd }, { 'X-PixelForge-Room': targetRoom.roomId });
      return;
    }

    if (req.method === 'POST' && urlObj.pathname === '/mcp') {
      const sessionId = req.headers['mcp-session-id'] || crypto.randomUUID();
      console.log(`[Claude -> MCP][sala:${targetRoom.roomId}] ${parsed.method || 'unknown'}`);
      const rpcResponse = handleMcpRpc(parsed, urlObj, req.headers);
      if (!rpcResponse) {
        res.writeHead(202, corsHeaders({ 'Mcp-Session-Id': sessionId, 'X-PixelForge-Room': targetRoom.roomId }));
        res.end();
        return;
      }
      sendJson(res, 200, rpcResponse, { 'Mcp-Session-Id': sessionId, 'X-PixelForge-Room': targetRoom.roomId });
      return;
    }

    sendJson(res, 404, { error: 'Rota não encontrada.' });
  });
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Anima-Pixel MCP v2.2.0 (Multi-Sala) ativo na porta ${PORT}`);
});
```
