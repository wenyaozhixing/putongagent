/**
 * Minimal RFC6455 WebSocket server — the only thing Node does not give us.
 *
 * Only what the Browser Bridge extension needs: one client per connection,
 * text frames in/out, fragmentation, ping/pong, close. No extensions, no
 * compression, no client role (Node has a global WebSocket client already).
 *
 * Cost: ~130 lines of protocol so the tool ships with zero dependencies.
 */
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";

const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const OP = { CONT: 0x0, TEXT: 0x1, BINARY: 0x2, CLOSE: 0x8, PING: 0x9, PONG: 0xa };

export function acceptKey(key) {
  return createHash("sha1").update(key + GUID).digest("base64");
}

export class WsConnection extends EventEmitter {
  constructor(socket, req) {
    super();
    this.socket = socket;
    this.req = req;
    this.open = true;
    this._buf = Buffer.alloc(0);
    this._fragments = [];
    this._fragOp = 0;
    socket.on("data", (chunk) => this._onData(chunk));
    socket.on("close", () => this._closed());
    socket.on("error", () => this._closed());
  }

  _closed() {
    if (!this.open) return;
    this.open = false;
    this.emit("close");
  }

  _onData(chunk) {
    this._buf = this._buf.length ? Buffer.concat([this._buf, chunk]) : chunk;
    for (;;) {
      const buf = this._buf;
      if (buf.length < 2) return;
      const fin = (buf[0] & 0x80) !== 0;
      const opcode = buf[0] & 0x0f;
      const masked = (buf[1] & 0x80) !== 0;
      let len = buf[1] & 0x7f;
      let offset = 2;
      if (len === 126) {
        if (buf.length < offset + 2) return;
        len = buf.readUInt16BE(offset);
        offset += 2;
      } else if (len === 127) {
        if (buf.length < offset + 8) return;
        const big = buf.readBigUInt64BE(offset);
        if (big > 64n * 1024n * 1024n) return this.close(1009, "frame too large");
        len = Number(big);
        offset += 8;
      }
      let mask = null;
      if (masked) {
        if (buf.length < offset + 4) return;
        mask = buf.subarray(offset, offset + 4);
        offset += 4;
      }
      if (buf.length < offset + len) return;
      let payload = Buffer.from(buf.subarray(offset, offset + len));
      if (mask) for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
      this._buf = buf.subarray(offset + len);

      if (opcode === OP.PING) { this._send(OP.PONG, payload); continue; }
      if (opcode === OP.PONG) continue;
      if (opcode === OP.CLOSE) { this.close(1000); continue; }
      if (opcode === OP.CONT) {
        this._fragments.push(payload);
        if (!fin) continue;
        payload = Buffer.concat(this._fragments);
        this._fragments = [];
        const op = this._fragOp || OP.TEXT;
        this._fragOp = 0;
        this._deliver(op, payload);
        continue;
      }
      if (!fin) { this._fragOp = opcode; this._fragments = [payload]; continue; }
      this._deliver(opcode, payload);
    }
  }

  _deliver(opcode, payload) {
    if (opcode === OP.TEXT) this.emit("message", payload.toString("utf8"));
    else if (opcode === OP.BINARY) this.emit("binary", payload);
  }

  _send(opcode, payload) {
    if (!this.open) return;
    const len = payload.length;
    let header;
    if (len < 126) {
      header = Buffer.from([0x80 | opcode, len]);
    } else if (len < 65536) {
      header = Buffer.alloc(4);
      header[0] = 0x80 | opcode;
      header[1] = 126;
      header.writeUInt16BE(len, 2);
    } else {
      header = Buffer.alloc(10);
      header[0] = 0x80 | opcode;
      header[1] = 127;
      header.writeBigUInt64BE(BigInt(len), 2);
    }
    try { this.socket.write(Buffer.concat([header, payload])); } catch { this._closed(); }
  }

  send(text) { this._send(OP.TEXT, Buffer.from(String(text), "utf8")); }

  ping() { this._send(OP.PING, Buffer.alloc(0)); }

  close(code = 1000, reason = "") {
    if (!this.open) return;
    const body = Buffer.alloc(2 + Buffer.byteLength(reason));
    body.writeUInt16BE(code, 0);
    body.write(reason, 2);
    this._send(OP.CLOSE, body);
    this.open = false;
    try { this.socket.end(); } catch { /* ignore */ }
    this.emit("close");
  }
}

/** Attach to an http.Server: upgrade requests on `path` become WsConnections. */
export function attachWebSocket(server, { path = "/ext", verify } = {}) {
  const wss = new EventEmitter();
  server.on("upgrade", (req, socket) => {
    const pathname = (req.url ?? "/").split("?")[0];
    if (pathname !== path) {
      socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
      socket.destroy();
      return;
    }
    const key = req.headers["sec-websocket-key"];
    if (!key || (req.headers.upgrade ?? "").toLowerCase() !== "websocket") {
      socket.write("HTTP/1.1 400 Bad Request\r\n\r\n");
      socket.destroy();
      return;
    }
    const origin = req.headers.origin;
    if (verify && !verify({ req, origin })) {
      socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
      socket.destroy();
      return;
    }
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\n" +
        "Upgrade: websocket\r\n" +
        "Connection: Upgrade\r\n" +
        `Sec-WebSocket-Accept: ${acceptKey(key)}\r\n\r\n`,
    );
    wss.emit("connection", new WsConnection(socket, req));
  });
  return wss;
}
