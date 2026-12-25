/**
 * Pure-Node non-recursive DNS NS delegation query (zero external packages).
 * Sends a real DNS NS query with RD=0 directly to parent TLD authoritative
 * nameservers over UDP/53 and parses NS RRs from BOTH Answer and Authority
 * (referral) sections, handling RFC 1035 name compression pointers.
 * Never touches recursive cache and needs no PowerShell.
 */
import dns from 'node:dns/promises';
import dgram from 'node:dgram';
import crypto from 'node:crypto';

function encodeName(name) {
  const parts = name.replace(/\.$/, '').split('.').filter(Boolean);
  const bufs = [];
  for (const p of parts) {
    const b = Buffer.from(p, 'ascii');
    if (b.length === 0 || b.length > 63) throw new Error('bad label length in ' + name);
    bufs.push(Buffer.from([b.length]), b);
  }
  bufs.push(Buffer.from([0]));
  return Buffer.concat(bufs);
}

function readName(msg, offset) {
  let pos = offset, end = null, hops = 0;
  const labels = [];
  while (pos < msg.length) {
    if (++hops > 128) throw new Error('DNS compression pointer loop');
    const len = msg[pos];
    if (len === 0) {
      if (end === null) end = pos + 1;
      break;
    }
    if ((len & 0xC0) === 0xC0) {
      if (end === null) end = pos + 2;
      pos = ((len & 0x3F) << 8) | msg[pos + 1];
      continue;
    }
    labels.push(msg.subarray(pos + 1, pos + 1 + len).toString('utf8'));
    pos += 1 + len;
  }
  if (end === null) end = pos;
  return { name: labels.join('.'), end };
}

export function parseNsResponse(msg) {
  if (msg.length < 12) throw new Error('short DNS packet');
  const flags = msg.readUInt16BE(2);
  const qd = msg.readUInt16BE(4), an = msg.readUInt16BE(6), ns = msg.readUInt16BE(8);
  const rcode = flags & 0x000F;
  let pos = 12;
  for (let i = 0; i < qd; i++) {
    const q = readName(msg, pos);
    pos = q.end + 4;
  }
  const out = [];
  const totalRr = an + ns;
  for (let i = 0; i < totalRr; i++) {
    const h = readName(msg, pos);
    const type = msg.readUInt16BE(h.end);
    const rdlen = msg.readUInt16BE(h.end + 8);
    const rstart = h.end + 10;
    if (type === 2 && rstart + rdlen <= msg.length) {
      out.push(readName(msg, rstart).name.toLowerCase().replace(/\.$/, ''));
    }
    pos = rstart + rdlen;
  }
  return { rcode, ns: [...new Set(out)].sort() };
}

export function queryNsNoRecursion(serverIp, domain, timeoutMs = 2500) {
  return new Promise((resolve) => {
    const sock = dgram.createSocket('udp4');
    const id = crypto.randomBytes(2).readUInt16BE(0);
    const header = Buffer.alloc(12);
    header.writeUInt16BE(id, 0);
    header.writeUInt16BE(0x0000, 2); // QR=0, RD=0 (strictly non-recursive)
    header.writeUInt16BE(1, 4); // QDCOUNT=1
    const question = Buffer.concat([encodeName(domain), (() => { const b = Buffer.alloc(4); b.writeUInt16BE(2, 0); b.writeUInt16BE(1, 2); return b; })()]);
    const packet = Buffer.concat([header, question]);
    let done = false;
    const finish = (val) => {
      if (done) return;
      done = true;
      try { sock.close(); } catch {}
      resolve(val);
    };
    const timer = setTimeout(() => finish({ serverIp, error: 'timeout', ns: [] }), timeoutMs);
    sock.on('message', (msg) => {
      clearTimeout(timer);
      try {
        if (msg.readUInt16BE(0) !== id) return;
        const parsed = parseNsResponse(msg);
        finish({ serverIp, ...parsed });
      } catch (e) {
        finish({ serverIp, error: String(e.message || e), ns: [] });
      }
    });
    sock.on('error', (e) => { clearTimeout(timer); finish({ serverIp, error: String(e.message || e), ns: [] }); });
    sock.send(packet, 53, serverIp);
  });
}

export async function queryDelegationNsAtParents(domainName) {
  const clean = domainName.replace(/\.$/, '').toLowerCase();
  const labels = clean.split('.');
  const tld = labels.slice(1).join('.') || clean;
  const tldNames = await dns.resolveNs(tld);
  const ipArrays = await Promise.allSettled(tldNames.map((n) => dns.resolve4(n)));
  const ips = [...new Set(ipArrays.flatMap((r) => (r.status === 'fulfilled' ? r.value : [])))].slice(0, 6);
  const results = await Promise.all(ips.map((ip) => queryNsNoRecursion(ip, clean)));
  const nonEmpty = results.filter((r) => !r.error && r.ns.length > 0);
  const best = nonEmpty[0] || results[0] || { ns: [] };
  return { domain: clean, tld, tldServersQueried: ips, ns: best.ns || [], rcode: best.rcode ?? null, raw: results.map((r) => ({ serverIp: r.serverIp, nsCount: (r.ns || []).length, rcode: r.rcode ?? null, error: r.error || null })) };
}
