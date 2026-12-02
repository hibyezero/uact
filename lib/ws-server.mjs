import crypto from 'node:crypto';
import EventEmitter from 'node:events';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true });

export const WS_CLOSE = Object.freeze({
  NORMAL: 1000,
  GOING_AWAY: 1001,
  PROTOCOL_ERROR: 1002,
  INVALID_PAYLOAD: 1007,
  POLICY_VIOLATION: 1008,
  MESSAGE_TOO_BIG: 1009,
  AUTH_FAILED: 4001,
});

class ByteQueue {
  constructor() {
    this.chunks = [];
    this.offset = 0;
    this.length = 0;
  }

  push(buf) {
    if (!buf || buf.length === 0) return;
    this.chunks.push(buf);
    this.length += buf.length;
  }

  peekByte(index) {
    if (index < 0 || index >= this.length) return -1;
    let rem = index + this.offset;
    for (let i = 0; i < this.chunks.length; i++) {
      const c = this.chunks[i];
      if (rem < c.length) return c[rem];
      rem -= c.length;
    }
    return -1;
  }

  readBytes(count) {
    if (count === 0) return Buffer.alloc(0);
    if (count > this.length) return null;
    const first = this.chunks[0];
    const availFirst = first.length - this.offset;
    if (availFirst >= count) {
      const slice = first.subarray(this.offset, this.offset + count);
      this.offset += count;
      this.length -= count;
      if (this.offset === first.length) {
        this.chunks.shift();
        this.offset = 0;
      }
      return slice;
    }
    const out = Buffer.allocUnsafe(count);
    let written = 0;
    while (written < count) {
      const head = this.chunks[0];
      const avail = head.length - this.offset;
      const take = Math.min(avail, count - written);
      head.copy(out, written, this.offset, this.offset + take);
      written += take;
      this.offset += take;
      this.length -= take;
      if (this.offset === head.length) {
        this.chunks.shift();
        this.offset = 0;
      }
    }
    return out;
  }
}

export function encodeServerFrame(opcode, payloadBuf = Buffer.alloc(0)) {
  const len = payloadBuf.length;
  let header;
  if (len < 126) {
    header = Buffer.allocUnsafe(2);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = len;
  } else if (len <= 0xffff) {
    header = Buffer.allocUnsafe(4);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return len === 0 ? header : Buffer.concat([header, payloadBuf]);
}

export class WsConnection extends EventEmitter {
  constructor(socket, { maxMessageBytes = 4096, maxFragments = 256, maxSendQueue = 256 } = {}) {
    super();
    this.socket = socket;
    this.maxMessageBytes = maxMessageBytes;
    this.maxFragments = maxFragments;
    this.maxSendQueue = maxSendQueue;
    this.queue = new ByteQueue();
    this.closed = false;
    this.closeSent = false;
    this.closeTimer = null;

    // Fragment reassembly state
    this.fragOpcode = null;
    this.fragBuffers = [];
    this.fragBytes = 0;

    // Backpressure send queue
    this.sendQueue = [];
    this.draining = false;

    socket.on('data', (chunk) => this._onData(chunk));
    socket.on('drain', () => this._flushSendQueue());
    // http.Server upgrade sockets default to allowHalfOpen=true; close cleanly on peer FIN!
    socket.on('end', () => {
      try { socket.end(); } catch {}
      this._cleanup(WS_CLOSE.GOING_AWAY, 'peer fin');
    });
    socket.on('error', (err) => this._cleanup(WS_CLOSE.GOING_AWAY, err.message));
    socket.on('close', () => this._cleanup(WS_CLOSE.GOING_AWAY, 'socket closed'));
  }

  setMaxMessageBytes(bytes) {
    this.maxMessageBytes = bytes;
  }

  sendText(str) {
    if (this.closed || this.closeSent) return false;
    const payload = Buffer.from(String(str), 'utf8');
    return this._enqueueFrame(encodeServerFrame(0x1, payload));
  }

  close(code = WS_CLOSE.NORMAL, reason = '') {
    if (this.closed) return;
    if (!this.closeSent) {
      this.closeSent = true;
      const reasonBuf = Buffer.from(String(reason || ''), 'utf8').subarray(0, 120);
      const body = Buffer.allocUnsafe(2 + reasonBuf.length);
      body.writeUInt16BE(code, 0);
      reasonBuf.copy(body, 2);
      this._enqueueFrame(encodeServerFrame(0x8, body));
      const isErrorClose = code !== WS_CLOSE.NORMAL && code !== WS_CLOSE.GOING_AWAY;
      if (isErrorClose) {
        try { this.socket.end(); } catch {}
      }
      this.closeTimer = setTimeout(() => {
        try { this.socket.destroy(); } catch {}
      }, isErrorClose ? 300 : 1500);
      this.closeTimer.unref?.();
    }
  }

  _enqueueFrame(frameBuf) {
    if (this.closed) return false;
    if (this.sendQueue.length >= this.maxSendQueue) {
      this._failProtocol(WS_CLOSE.GOING_AWAY, 'send queue overflow');
      return false;
    }
    this.sendQueue.push(frameBuf);
    this._flushSendQueue();
    return true;
  }

  _flushSendQueue() {
    if (this.closed || this.draining) return;
    while (this.sendQueue.length > 0) {
      const buf = this.sendQueue.shift();
      let ok = false;
      try {
        ok = this.socket.write(buf);
      } catch {
        this._cleanup(WS_CLOSE.GOING_AWAY, 'write error');
        return;
      }
      if (!ok) {
        this.draining = true;
        this.socket.once('drain', () => {
          this.draining = false;
          this._flushSendQueue();
        });
        return;
      }
    }
  }

  _failProtocol(code, reason) {
    this.close(code, reason);
    try { this.socket.end(); } catch {}
  }

  _cleanup(code, reason) {
    if (this.closed) return;
    this.closed = true;
    if (this.closeTimer) clearTimeout(this.closeTimer);
    this.sendQueue.length = 0;
    this.fragBuffers.length = 0;
    this.emit('close', code, reason);
  }

  _onData(chunk) {
    if (this.closed) return;
    this.queue.push(chunk);
    while (!this.closed && this.queue.length >= 2) {
      const b0 = this.queue.peekByte(0);
      const b1 = this.queue.peekByte(1);
      const fin = (b0 & 0x80) !== 0;
      const rsv = b0 & 0x70;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      const lenCode = b1 & 0x7f;

      if (rsv !== 0) return this._failProtocol(WS_CLOSE.PROTOCOL_ERROR, 'non-zero RSV');
      if (!masked) return this._failProtocol(WS_CLOSE.PROTOCOL_ERROR, 'client frame must be masked');

      const isControl = (opcode & 0x08) !== 0;
      if (isControl && (!fin || lenCode > 125)) {
        return this._failProtocol(WS_CLOSE.PROTOCOL_ERROR, 'invalid control frame');
      }
      const validOpcode = opcode === 0x0 || opcode === 0x1 || opcode === 0x2 || opcode === 0x8 || opcode === 0x9 || opcode === 0xa;
      if (!validOpcode) {
        return this._failProtocol(WS_CLOSE.PROTOCOL_ERROR, `unsupported opcode ${opcode}`);
      }

      let headerLen = 2;
      if (lenCode === 126) headerLen = 4;
      else if (lenCode === 127) headerLen = 10;
      const fullHeaderLen = headerLen + 4; // + 4-byte mask key
      if (this.queue.length < fullHeaderLen) return;

      // Peek extended length before consuming or allocating
      let payloadLenBig;
      if (lenCode < 126) {
        payloadLenBig = BigInt(lenCode);
      } else if (lenCode === 126) {
        const hi = this.queue.peekByte(2);
        const lo = this.queue.peekByte(3);
        const v = (hi << 8) | lo;
        if (v < 126) return this._failProtocol(WS_CLOSE.PROTOCOL_ERROR, 'non-minimal 16-bit length');
        payloadLenBig = BigInt(v);
      } else {
        let v = 0n;
        for (let i = 0; i < 8; i++) {
          v = (v << 8n) | BigInt(this.queue.peekByte(2 + i));
        }
        if ((v >> 63n) !== 0n) return this._failProtocol(WS_CLOSE.PROTOCOL_ERROR, '64-bit length MSB must be 0');
        if (v <= 0xffffn) return this._failProtocol(WS_CLOSE.PROTOCOL_ERROR, 'non-minimal 64-bit length');
        payloadLenBig = v;
      }

      const limitBig = BigInt(this.maxMessageBytes);
      if (!isControl && payloadLenBig > limitBig) {
        return this._failProtocol(WS_CLOSE.MESSAGE_TOO_BIG, 'frame exceeds maxMessageBytes');
      }
      if (!isControl && BigInt(this.fragBytes) + payloadLenBig > limitBig) {
        return this._failProtocol(WS_CLOSE.MESSAGE_TOO_BIG, 'fragmented message exceeds maxMessageBytes');
      }

      const payloadLen = Number(payloadLenBig);
      if (this.queue.length < fullHeaderLen + payloadLen) return;

      // Consume header + mask + payload
      const hdr = this.queue.readBytes(fullHeaderLen);
      const mask = hdr.subarray(headerLen, fullHeaderLen);
      const rawPayload = this.queue.readBytes(payloadLen);
      const payload = Buffer.allocUnsafe(payloadLen);
      for (let i = 0; i < payloadLen; i++) {
        payload[i] = rawPayload[i] ^ mask[i & 3];
      }

      if (isControl) {
        this._handleControlFrame(opcode, payload);
        continue;
      }

      if (opcode === 0x0) {
        if (this.fragOpcode === null) {
          return this._failProtocol(WS_CLOSE.PROTOCOL_ERROR, 'unexpected continuation frame');
        }
        if (this.fragBuffers.length + 1 > this.maxFragments) {
          return this._failProtocol(WS_CLOSE.MESSAGE_TOO_BIG, 'too many fragments');
        }
        this.fragBuffers.push(payload);
        this.fragBytes += payload.length;
        if (fin) {
          const full = Buffer.concat(this.fragBuffers, this.fragBytes);
          const op = this.fragOpcode;
          this.fragOpcode = null;
          this.fragBuffers = [];
          this.fragBytes = 0;
          this._deliverData(op, full);
        }
      } else {
        if (this.fragOpcode !== null) {
          return this._failProtocol(WS_CLOSE.PROTOCOL_ERROR, 'interleaved data frame during fragmentation');
        }
        if (fin) {
          this._deliverData(opcode, payload);
        } else {
          this.fragOpcode = opcode;
          this.fragBuffers = [payload];
          this.fragBytes = payload.length;
        }
      }
    }
  }

  _handleControlFrame(opcode, payload) {
    if (opcode === 0x9) {
      // Ping -> Pong
      this._enqueueFrame(encodeServerFrame(0xa, payload));
    } else if (opcode === 0xa) {
      this.emit('pong', payload);
    } else if (opcode === 0x8) {
      let code = WS_CLOSE.NORMAL;
      if (payload.length === 1) {
        return this._failProtocol(WS_CLOSE.PROTOCOL_ERROR, 'invalid close payload length 1');
      }
      if (payload.length >= 2) {
        code = payload.readUInt16BE(0);
        const invalidCloseCode =
          code < 1000 ||
          code === 1004 ||
          code === 1005 ||
          code === 1006 ||
          code === 1015 ||
          (code >= 1016 && code < 3000) ||
          code >= 5000;
        if (invalidCloseCode) {
          return this._failProtocol(WS_CLOSE.PROTOCOL_ERROR, `invalid close code ${code}`);
        }
        try {
          UTF8_DECODER.decode(payload.subarray(2));
        } catch {
          return this._failProtocol(WS_CLOSE.INVALID_PAYLOAD, 'invalid UTF-8 in close reason');
        }
      }
      if (!this.closeSent) {
        this.close(code, '');
      }
      try { this.socket.end(); } catch {}
      this._cleanup(code, 'peer close');
    }
  }

  _deliverData(opcode, buf) {
    // A2: Drop data frames once close handshake has started
    if (this.closed || this.closeSent) return;
    if (opcode === 0x1) {
      let text;
      try {
        text = UTF8_DECODER.decode(buf);
      } catch {
        return this._failProtocol(WS_CLOSE.INVALID_PAYLOAD, 'invalid UTF-8 in text frame');
      }
      this.emit('message', text, false);
    } else {
      this.emit('message', buf, true);
    }
  }
}

function rejectUpgrade(socket, statusLine, msg) {
  try {
    socket.write(`HTTP/1.1 ${statusLine}\r\nConnection: close\r\nContent-Type: text/plain\r\nContent-Length: ${Buffer.byteLength(msg)}\r\n\r\n${msg}`);
  } catch {}
  try { socket.destroy(); } catch {}
}

export function attachUpgradeHandler(httpServer, {
  expectedPath = '/ext',
  getExpectedHost,
  allowedOrigins,
  maxUnauthConnections = 8,
  preAuthMaxBytes = 4096,
  onConnection,
}) {
  let unauthCount = 0;

  httpServer.on('upgrade', (req, socket, head) => {
    let urlObj;
    try {
      urlObj = new URL(req.url || '/', 'http://127.0.0.1');
    } catch {
      return rejectUpgrade(socket, '400 Bad Request', 'Malformed URL');
    }
    if (req.method !== 'GET' || urlObj.pathname !== expectedPath) {
      return rejectUpgrade(socket, '404 Not Found', 'Not Found');
    }

    const expectedHost = String(getExpectedHost() || '').toLowerCase();
    const reqHost = String(req.headers['host'] || '').toLowerCase();
    if (!expectedHost || reqHost !== expectedHost) {
      return rejectUpgrade(socket, '403 Forbidden', 'Forbidden Host');
    }

    const origin = String(req.headers['origin'] || '');
    if (!allowedOrigins.has(origin)) {
      return rejectUpgrade(socket, '403 Forbidden', 'Forbidden Origin');
    }

    const upgradeHdr = String(req.headers['upgrade'] || '').toLowerCase();
    const connHdr = String(req.headers['connection'] || '').toLowerCase();
    const wsVer = String(req.headers['sec-websocket-version'] || '').trim();
    const wsKey = String(req.headers['sec-websocket-key'] || '').trim();
    if (upgradeHdr !== 'websocket' || !connHdr.includes('upgrade') || wsVer !== '13' || !/^[A-Za-z0-9+/]{22}==$/.test(wsKey)) {
      return rejectUpgrade(socket, '400 Bad Request', 'Invalid WebSocket Upgrade headers');
    }

    if (unauthCount >= maxUnauthConnections) {
      return rejectUpgrade(socket, '429 Too Many Requests', 'Too many pending extension connections');
    }

    const accept = crypto.createHash('sha1').update(wsKey + WS_GUID).digest('base64');
    // Deliberately omit Sec-WebSocket-Extensions (ignore client's permessage-deflate offer cleanly without rejecting Chrome!)
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${accept}\r\n` +
      '\r\n',
    );

    unauthCount += 1;
    let countedAsUnauth = true;
    const markAuthed = () => {
      if (countedAsUnauth) {
        countedAsUnauth = false;
        unauthCount = Math.max(0, unauthCount - 1);
      }
    };

    const conn = new WsConnection(socket, { maxMessageBytes: preAuthMaxBytes });
    conn.on('close', markAuthed);
    // A3: Register application listeners BEFORE feeding buffered head bytes
    onConnection(conn, { origin, markAuthed });
    if (head && head.length > 0) {
      conn._onData(head);
    }
  });
}
